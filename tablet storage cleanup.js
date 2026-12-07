/* ============================================================================
   Tablet storage clean-up (DCP interactive + Kensa interactive OZE), window.FreyaStorage
   Photos are kept in IndexedDB until a page submits / resets. A page that is left alone keeps them for ever, and a
   tablet that runs several machine pages fills up. This finds those leftovers.

   - Every page registers itself (register(key)); its last activity (load, taps, visible again) goes into
     localStorage 'freyaTabletActivity' { key: ms }. Pages from before this script: the newest photo timestamp counts.
   - sweep(): only at a quiet moment (no job in progress on this page: after submit / reset, or before starting new).
     Other pages' photos unused for more than 3 days -> a pop-up lists them: 削除する / あとで (あとで = not again today).
     Empty leftover stores are removed without asking. This page's own data is never touched here.
   - askOwn(): this page itself still has a job whose last activity is more than 3 days old (page opened again):
     pop-up 続ける / 削除して新しく始める. Never while the job is in use (a younger job is left alone).
   Kinds found:
     DCP    IndexedDB '<page>_<工場>_<設備>_materialLabelDB' / cycleCheckDB / maintenanceDB / checklistPhotosDB
     kensa  IndexedDB 'ozeKensaPhotos' records { page: <localStorage key of that kensa page> }
   ============================================================================ */
(function () {
  'use strict';
  var DAYS = 3, STALE_MS = DAYS * 86400000, REG = 'freyaTabletActivity', SNOOZE = 'freyaStorageSnooze';
  var DCP_SUFFIX = ['materialLabelDB', 'cycleCheckDB', 'maintenanceDB', 'checklistPhotosDB'];
  var KENSA_DB = 'ozeKensaPhotos';
  var myKey = '', regBefore = null, lastTouch = 0;

  function lang() { try { var l = localStorage.getItem('appLanguage'); return l === 'en' || l === 'pt' ? l : 'ja'; } catch (e) { return 'ja'; } }
  function tr(ja, en, pt) { var l = lang(); return l === 'ja' ? ja : l === 'pt' ? pt : en; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function reg() { try { return JSON.parse(localStorage.getItem(REG) || '{}') || {}; } catch (e) { return {}; } }
  function setReg(r) { try { localStorage.setItem(REG, JSON.stringify(r)); } catch (e) { } }
  function today() { var d = new Date(Date.now() + 9 * 3600000); return d.toISOString().slice(0, 10); }   // JST
  function tsOf(v) { if (typeof v === 'number' && isFinite(v)) return v; var n = Date.parse(v); return isNaN(n) ? 0 : n; }
  function fmtDate(ms) { var d = new Date(ms + 9 * 3600000); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' + ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2); }
  function daysAgo(ms) { return Math.max(0, Math.floor((Date.now() - ms) / 86400000)); }
  function mb(bytes) { return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'; }
  function sizeOf(rec) {
    var n = 0;
    Object.keys(rec || {}).forEach(function (k) {
      var v = rec[k];
      if (v && typeof Blob !== 'undefined' && v instanceof Blob) n += v.size;
      else if (typeof v === 'string' && v.length > 200) n += Math.round(v.length * 0.75);
      else if (Array.isArray(v)) v.forEach(function (x) { n += sizeOf(x); });
    });
    return n;
  }

  /* ---------------- activity ---------------- */
  function touch() {
    if (!myKey) return;
    var now = Date.now(); if (now - lastTouch < 60000) return; lastTouch = now;
    var r = reg(); r[myKey] = now; setReg(r);
  }
  function register(key) {
    if (myKey) return;
    myKey = key;
    regBefore = reg()[key] || null;     // the last activity BEFORE this load (for askOwn)
    touch();
    ['pointerdown', 'keydown'].forEach(function (ev) { document.addEventListener(ev, touch, { passive: true, capture: true }); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') touch(); });
    setInterval(function () { if (document.visibilityState === 'visible') touch(); }, 5 * 60000);
  }

  /* ---------------- IndexedDB reading ---------------- */
  // a store another tab is deleting (or holding) can make open() wait for ever: give up after 3 s and skip it
  function openExisting(name) {
    return new Promise(function (res) {
      var aborted = false, done = false, req;
      function finish(db) { if (done) { if (db) db.close(); return; } done = true; res(db); }
      setTimeout(function () { finish(null); }, 3000);
      try { req = indexedDB.open(name); } catch (e) { return finish(null); }
      req.onupgradeneeded = function (e) { aborted = true; try { e.target.transaction.abort(); } catch (x) { } };   // did not exist
      req.onsuccess = function (e) { var db = e.target.result; if (aborted) { db.close(); return finish(null); } finish(db); };
      req.onerror = function () { finish(null); };
      req.onblocked = function () { finish(null); };
    });
  }
  function readAll(db) {
    var names = Array.prototype.slice.call(db.objectStoreNames);
    if (!names.length) return Promise.resolve([]);
    return new Promise(function (res) {
      var out = [], tx;
      try { tx = db.transaction(names, 'readonly'); } catch (e) { return res([]); }
      names.forEach(function (n) { var q = tx.objectStore(n).getAll(); q.onsuccess = function () { (q.result || []).forEach(function (r) { out.push({ store: n, rec: r }); }); }; });
      tx.oncomplete = function () { res(out); }; tx.onerror = function () { res(out); }; tx.onabort = function () { res(out); };
    });
  }
  function deleteDb(name) {
    return new Promise(function (res) {
      try { var q = indexedDB.deleteDatabase(name); q.onsuccess = q.onerror = function () { res(); }; q.onblocked = function () { res(); }; } catch (e) { res(); }
    });
  }
  async function listDbNames() {
    try { if (indexedDB.databases) return (await indexedDB.databases()).map(function (d) { return d.name; }).filter(Boolean); } catch (e) { }
    return null;    // browser cannot list: only the kensa store (known name) is looked at
  }
  function dcpLabel(prefix) {
    var parts = prefix.replace(/_$/, '').split('_');
    var machine = parts.pop() || '?', factory = parts.pop() || '';
    var page = ''; try { page = decodeURIComponent(parts.join('_')).replace(/\.html$/, ''); } catch (e) { page = parts.join('_'); }
    return { title: (/kensa/i.test(page) ? page : 'DCP') + (factory ? ' · ' + factory : '') + ' · ' + machine, page: page };
  }
  function kensaLabel(page) {
    var p = String(page).split(':'), mode = p[0] || '';
    var m = /Solo/.test(mode) ? tr('検査のみ', 'Kensa only', 'Só inspeção') : /Sai/.test(mode) ? tr('再検査', 'Re-inspection', 'Reinspeção') : tr('インライン検査', 'Inline kensa', 'Inspeção em linha');
    return m + (p[1] ? ' · ' + p[1] : '') + (p[2] ? ' · ' + p[2] : '');
  }

  // every page's photos on this tablet: [{ key, label, last, count, bytes, empty, remove() }]
  async function collect() {
    var r = reg(), groups = {}, names = await listDbNames();
    (names || []).forEach(function (n) {
      DCP_SUFFIX.forEach(function (suf) {
        if (n.length > suf.length && n.slice(-suf.length) === suf) {
          var prefix = n.slice(0, -suf.length), key = 'dcp:' + prefix;
          (groups[key] = groups[key] || { key: key, kind: 'dcp', prefix: prefix, dbs: [] }).dbs.push(n);
        }
      });
    });
    var out = [];
    for (var k in groups) {
      var g = groups[k], count = 0, bytes = 0, last = r[k] || 0, newest = 0;
      for (var i = 0; i < g.dbs.length; i++) {
        var db = await openExisting(g.dbs[i]); if (!db) continue;
        var recs = await readAll(db); db.close();
        recs.forEach(function (x) {
          if (x.store === 'draft' && !(x.rec && x.rec.photos && x.rec.photos.length)) return;
          count++; bytes += sizeOf(x.rec);
          newest = Math.max(newest, tsOf(x.rec && (x.rec.timestamp || x.rec.savedAt || x.rec.ts)));
        });
      }
      last = Math.max(last, newest);
      out.push({ key: k, kind: 'dcp', label: dcpLabel(g.prefix).title, last: last, newest: newest, count: count, bytes: bytes, empty: count === 0,
        remove: (function (dbs) { return async function () { for (var j = 0; j < dbs.length; j++) await deleteDb(dbs[j]); }; })(g.dbs) });
    }
    if (!names || names.indexOf(KENSA_DB) >= 0) {
      var kdb = await openExisting(KENSA_DB);
      if (kdb) {
        var krecs = await readAll(kdb); kdb.close();
        var byPage = {};
        krecs.forEach(function (x) { var p = (x.rec && x.rec.page) || '?'; (byPage[p] = byPage[p] || []).push(x.rec); });
        Object.keys(byPage).forEach(function (page) {
          var key = 'kensa:' + page, list = byPage[page], bytes = 0, newest = 0;
          list.forEach(function (x) { bytes += sizeOf(x); newest = Math.max(newest, tsOf(x.savedAt)); });
          out.push({ key: key, kind: 'kensa', label: kensaLabel(page), last: Math.max(r[key] || 0, newest), newest: newest, count: list.length, bytes: bytes, empty: false,
            remove: async function () {
              var db = await openExisting(KENSA_DB); if (!db) return;
              await new Promise(function (res) {
                var tx = db.transaction('photos', 'readwrite'), st = tx.objectStore('photos');
                list.forEach(function (x) { st.delete(x.id); });
                tx.oncomplete = tx.onerror = tx.onabort = function () { res(); };
              });
              db.close();
              // that page's saved state must not point at the deleted photos
              try { var s = JSON.parse(localStorage.getItem(page) || 'null'); if (s && Array.isArray(s.photos)) { s.photos = []; localStorage.setItem(page, JSON.stringify(s)); } } catch (e) { }
            } });
        });
      }
    }
    return out;
  }

  /* ---------------- pop-up (same look on both pages; line icons, no emojis) ---------------- */
  function styles() {
    if (document.getElementById('fsStyles')) return;
    var st = document.createElement('style'); st.id = 'fsStyles';
    st.textContent =
      '#fsModal{position:fixed;inset:0;z-index:100250;background:rgba(16,24,40,.6);display:flex;align-items:center;justify-content:center;padding:16px;font-family:inherit}' +
      '#fsModal .fs-box{background:#fff;border-radius:18px;width:100%;max-width:600px;max-height:92vh;overflow:auto;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.3);border-top:6px solid #E0900E}' +
      '#fsModal .fs-head{display:flex;gap:14px;align-items:flex-start;margin-bottom:14px}' +
      '#fsModal .fs-ico{flex:0 0 52px;height:52px;border-radius:50%;background:#FBF0DC;color:#C77D06;display:flex;align-items:center;justify-content:center}' +
      '#fsModal .fs-ico svg{width:28px;height:28px;stroke:currentColor;stroke-width:2;fill:none;stroke-linecap:round;stroke-linejoin:round}' +
      '#fsModal h3{margin:2px 0 6px;font-size:1.25rem;font-weight:800;color:#111827}' +
      '#fsModal p{margin:0;color:#4B5563;font-weight:600;line-height:1.5;font-size:.95rem}' +
      '#fsModal .fs-list{margin:14px 0 18px;border:1px solid #E5E7EB;border-radius:12px;overflow:hidden}' +
      '#fsModal .fs-row{display:flex;justify-content:space-between;gap:12px;padding:12px 14px;border-top:1px solid #EEF0F3;align-items:center}' +
      '#fsModal .fs-row:first-child{border-top:0}' +
      '#fsModal .fs-row b{font-weight:800;color:#111827;font-size:.95rem}' +
      '#fsModal .fs-row small{display:block;color:#6B7280;font-weight:700;font-size:.8rem;margin-top:2px}' +
      '#fsModal .fs-row .fs-age{flex:0 0 auto;padding:3px 10px;border-radius:999px;background:#FDECEC;color:#D92D20;font-weight:800;font-size:.78rem}' +
      '#fsModal .fs-row .fs-val{font-weight:800;color:#111827}' +
      '#fsModal .fs-total{font-size:.85rem;font-weight:700;color:#6B7280;margin:-8px 2px 16px}' +
      '#fsModal .fs-btns{display:grid;grid-template-columns:1fr 1fr;gap:10px}' +
      '#fsModal button{min-height:54px;border-radius:12px;font:inherit;font-size:1.02rem;font-weight:800;cursor:pointer;border:1.5px solid #D0D5DD;background:#fff;color:#344054}' +
      '#fsModal button.fs-danger{background:#E5484D;border-color:#E5484D;color:#fff}' +
      '#fsModal button.fs-primary{background:#111827;border-color:#111827;color:#fff}';
    document.head.appendChild(st);
  }
  var ICON_BOX = '<svg viewBox="0 0 24 24"><path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/></svg>';
  var ICON_CLOCK = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  function popup(html, buttons) {
    styles();
    return new Promise(function (res) {
      var old = document.getElementById('fsModal'); if (old) old.remove();
      var el = document.createElement('div'); el.id = 'fsModal';
      el.innerHTML = '<div class="fs-box" role="dialog" aria-modal="true">' + html + '<div class="fs-btns">' + buttons.map(function (b, i) {
        return '<button type="button" class="' + (b.cls || '') + '" data-i="' + i + '">' + esc(b.label) + '</button>';
      }).join('') + '</div></div>';
      el.addEventListener('click', function (ev) {
        var b = ev.target.closest('button[data-i]'); if (!b) return;
        el.remove(); res(buttons[+b.getAttribute('data-i')].value);
      });
      document.body.appendChild(el);
    });
  }

  /* ---------------- other pages' leftovers (quiet moments only) ---------------- */
  var sweeping = false;
  async function sweep(opts) {
    opts = opts || {};
    if (sweeping || !window.indexedDB) return { found: 0 };
    sweeping = true;
    try {
      var all = await collect(), now = Date.now(), r = reg(), changed = false;
      // empty stores of other pages not used for 3+ days: nothing to lose, removed without asking
      // (a page used lately may be open in another tab: deleting its store would have to wait for that tab)
      for (var i = 0; i < all.length; i++) if (all[i].empty && all[i].key !== myKey && now - (r[all[i].key] || 0) > STALE_MS) await all[i].remove();
      // forget activity of pages that have no data and were not used for a month
      var withData = {}; all.forEach(function (x) { if (!x.empty) withData[x.key] = true; });
      Object.keys(r).forEach(function (k) { if (k !== myKey && !withData[k] && now - r[k] > 30 * 86400000) { delete r[k]; changed = true; } });
      if (changed) setReg(r);
      var stale = all.filter(function (x) { return !x.empty && x.key !== myKey && x.last && now - x.last > STALE_MS; })
        .sort(function (a, b) { return a.last - b.last; });
      if (!stale.length) return { found: 0 };
      if (!opts.force && localStorage.getItem(SNOOZE) === today()) return { found: stale.length, snoozed: true };
      var total = stale.reduce(function (n, x) { return n + x.bytes; }, 0), photos = stale.reduce(function (n, x) { return n + x.count; }, 0);
      var html = '<div class="fs-head"><div class="fs-ico">' + ICON_BOX + '</div><div>' +
        '<h3>' + esc(tr('使われていない古いデータがあります', 'Old data left on this tablet', 'Dados antigos neste tablet')) + '</h3>' +
        '<p>' + esc(tr('次の画面は' + DAYS + '日以上使われていません。写真はこのタブレットの中だけにあり、送信されていません。削除するとタブレットの容量が空きます。',
          'These pages have not been used for more than ' + DAYS + ' days. Their photos are only on this tablet and were never sent. Deleting them frees the tablet\'s storage.',
          'Estas telas não são usadas há mais de ' + DAYS + ' dias. As fotos estão só neste tablet e não foram enviadas. Excluir libera espaço no tablet.')) + '</p></div></div>' +
        '<div class="fs-list">' + stale.map(function (x) {
          return '<div class="fs-row"><div><b>' + esc(x.label) + '</b><small>' +
            esc(tr('最終使用 ', 'Last used ', 'Último uso ') + fmtDate(x.last) + ' · ' + tr('写真 ' + x.count + '枚', x.count + ' photo(s)', x.count + ' foto(s)') + ' · ' + mb(x.bytes)) +
            '</small></div><span class="fs-age">' + esc(tr(daysAgo(x.last) + '日前', daysAgo(x.last) + ' days ago', 'há ' + daysAgo(x.last) + ' dias')) + '</span></div>';
        }).join('') + '</div>' +
        '<div class="fs-total">' + esc(tr('合計 ', 'Total ', 'Total ') + tr(photos + '枚', photos + ' photo(s)', photos + ' foto(s)') + ' · ' + mb(total)) + '</div>';
      var v = await popup(html, [
        { label: tr('あとで', 'Later', 'Depois'), value: 'later' },
        { label: tr('削除する', 'Delete', 'Excluir'), value: 'delete', cls: 'fs-danger' }
      ]);
      if (v === 'delete') {
        for (var j = 0; j < stale.length; j++) await stale[j].remove();
        var r2 = reg(); stale.forEach(function (x) { delete r2[x.key]; }); setReg(r2);
        console.log('[FreyaStorage] deleted leftovers of', stale.length, 'page(s),', photos, 'photo(s)');
        return { found: stale.length, deleted: true };
      }
      try { localStorage.setItem(SNOOZE, today()); } catch (e) { }
      return { found: stale.length, deleted: false };
    } catch (e) {
      console.warn('[FreyaStorage] sweep failed', e);
      return { found: 0, error: true };
    } finally { sweeping = false; }
  }

  /* ---------------- this page's own unsent job from more than 3 days ago ---------------- */
  // last = when this page was last used before this load (or the page's own fallback, e.g. newest photo)
  function ownLast(fallback) { return Math.max(regBefore || 0, fallback || 0); }
  function isStale(last) { return !!last && Date.now() - last > STALE_MS; }
  async function askOwn(o) {
    var last = o.last;
    var html = '<div class="fs-head"><div class="fs-ico">' + ICON_CLOCK + '</div><div>' +
      '<h3>' + esc(tr('前回の未送信データがあります', 'Unsent data from an earlier day', 'Dados não enviados de outro dia')) + '</h3>' +
      '<p>' + esc(tr('この画面には ' + fmtDate(last) + '（' + daysAgo(last) + '日前）から送信されていないデータが残っています。続けますか？ それとも削除して新しく始めますか？',
        'This page still holds data from ' + fmtDate(last) + ' (' + daysAgo(last) + ' days ago) that was never submitted. Continue it, or delete it and start new?',
        'Esta tela ainda tem dados de ' + fmtDate(last) + ' (há ' + daysAgo(last) + ' dias) que não foram enviados. Continuar ou excluir e começar de novo?')) + '</p></div></div>' +
      ((o.rows || []).length ? '<div class="fs-list">' + o.rows.map(function (r) { return '<div class="fs-row"><b>' + esc(r[0]) + '</b><span class="fs-val">' + esc(r[1]) + '</span></div>'; }).join('') + '</div>' : '<div style="height:14px"></div>');
    return popup(html, [
      { label: tr('続ける', 'Continue', 'Continuar'), value: 'continue', cls: 'fs-primary' },
      { label: tr('削除して新しく始める', 'Delete and start new', 'Excluir e começar de novo'), value: 'clear', cls: 'fs-danger' }
    ]);
  }

  window.FreyaStorage = { register: register, touch: touch, sweep: sweep, askOwn: askOwn, ownLast: ownLast, isStale: isStale, collect: collect, STALE_DAYS: DAYS };
})();
