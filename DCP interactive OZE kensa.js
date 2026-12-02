/* ============================================================================
   DCP interactive — OZE inline kensa link (phase P4)
   Plan + API: docs/kensa-interactive-oze-plan.md (3.4, 4.1, 4.5, 5)
   Loaded by "DCP interactive.html" AFTER the backend and the OZE add-ons, only when the page is not ?filter=SCNA.
   The backend file is not changed by this add-on.

   1. Run: the OZE run (localStorage <prefix>ozeRun, the same one the box-ID print uses) is created as soon as the
      背番号 is known, so the inline kensa can follow it; Run_ID now goes into EVERY press record (before: only when a
      label was printed), so the kensa tablet can read the cutter's final numbers. A cleared run (submit / reset)
      is not re-created for the same 背番号 until the item changes.
   2. Live count -> POST /api/oze-kensa/live on every change (checked every 2 s) and every 30 s:
      pieces = Process Quantity, cutterNG = Total_NG, good = Final Quantity, lots, worker; null at submit / reset.
   3. Inline kensa in session for this machine (SSE 'oze_inline' on /sse/factory/<factory>, + the live reply, + a 30 s poll):
      the 検査 checkbox card and the print buttons are hidden, a note 「ラベルは検査が印刷します」 takes the print
      button's place, and printLabel() refuses (the kensa tablet prints, P5). Back to normal when no kensa session
      exists any more. (A stopped kensa tablet keeps it hidden: "continue where kensa left off" is phase P6.)
   ============================================================================ */
(function () {
  'use strict';

  var qs = new URLSearchParams(location.search);
  var FACTORY = (qs.get('filter') || '').trim();
  if (!FACTORY || FACTORY === 'SCNA' || window.SCNA) return;

  function machines() {
    try { if (typeof groupedMachines !== 'undefined' && groupedMachines.length) return groupedMachines.slice(); } catch (e) { }
    return (qs.get('machine') || '').split(',');
  }
  var UNIT = machines().map(function (m) { return String(m || '').trim().toUpperCase(); }).filter(Boolean)
    .filter(function (m, i, a) { return a.indexOf(m) === i; }).sort().join(',');
  if (!UNIT) return;

  var K = window.DCPOzeKensa = { unit: UNIT, view: null, active: false };

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function server() {
    try { if (typeof serverURL !== 'undefined' && serverURL) return serverURL; } catch (e) { }
    return window.serverURL || 'https://kurachi.onrender.com';
  }
  function prefix() { try { return (typeof uniquePrefix !== 'undefined' && uniquePrefix) ? uniquePrefix : 'dcp-'; } catch (e) { return 'dcp-'; } }
  function isJa() { try { return (typeof getCurrentLanguage === 'function' ? getCurrentLanguage() : 'ja') === 'ja'; } catch (e) { return true; } }
  function tr(ja, en) { return isJa() ? ja : en; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function int(v) { var n = parseInt(v, 10); return isFinite(n) && n > 0 ? n : 0; }
  function toast(msg) {
    if (typeof window.showAppToast === 'function') window.showAppToast(msg, 4500);
    else if (typeof window.showToast === 'function') window.showToast(msg, 4500);
  }
  var fetchNative = (window.fetch && window.fetch.bind(window)) || null;
  function post(path, body) {
    return fetchNative(server() + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; });
  }

  /* ====================================================================== */
  /* 1. Run                                                                  */
  /* ====================================================================== */
  var RUN_KEY = function () { return prefix() + 'ozeRun'; };
  var SUPPRESS_KEY = function () { return prefix() + 'ozeKensaSuppress'; };
  function sebanggo() { return ($('sub-dropdown') || {}).value || ''; }
  function hinban() { return ($('product-number') || {}).value || ''; }
  function readRun() { try { return JSON.parse(localStorage.getItem(RUN_KEY()) || 'null'); } catch (e) { return null; } }
  function ensureRun() {
    var seb = sebanggo();
    var sup = localStorage.getItem(SUPPRESS_KEY());
    if (!seb) { if (sup) localStorage.removeItem(SUPPRESS_KEY()); return null; }
    if (sup && sup === seb) return null;               // just submitted / reset: wait for the next item
    if (sup) localStorage.removeItem(SUPPRESS_KEY());
    var run = readRun();
    if (run && run.runId && (!run.背番号 || run.背番号 === seb)) {
      if (!run.背番号) { run.背番号 = seb; localStorage.setItem(RUN_KEY(), JSON.stringify(run)); }
      return run;
    }
    // same shape the backend's getOzeRun() keeps, so its prints join this run
    run = { runId: 'run-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10), 背番号: seb,
      startedAt: new Date().toISOString(), boxIds: [], prints: [], spare: [] };
    try { localStorage.setItem(RUN_KEY(), JSON.stringify(run)); } catch (e) { }
    return run;
  }
  // submit / reset clear the run: tell kensa the run ended, and do not re-create it for the same item
  var origClear = window.clearOzeRun;
  window.clearOzeRun = function () {
    var run = readRun(), seb = sebanggo() || (run && run.背番号) || '';
    if (typeof origClear === 'function') origClear.apply(this, arguments);
    try { if (seb) localStorage.setItem(SUPPRESS_KEY(), seb); } catch (e) { }
    lastSent = ''; sendLive(null);
  };
  // Run_ID (+ the inline kensa seen in this run) in every press record
  var origPayload = window.getOzeRunPayload;
  window.getOzeRunPayload = function () {
    var out = typeof origPayload === 'function' ? (origPayload.apply(this, arguments) || {}) : {};
    var run = readRun();
    if (run && run.runId && !out.Run_ID) out.Run_ID = run.runId;
    if (run && run.runId && run.inlineKensa) out.Inline_Kensa = run.inlineKensa;
    return out;
  };

  /* ====================================================================== */
  /* 2. Live count                                                           */
  /* ====================================================================== */
  function liveSource(pieces) {
    try {
      var cs = (window.DCPNC && window.DCPNC.cycleStatus) || {};
      if (Object.keys(cs).some(function (m) { return cs[m] && cs[m].auto; })) return 'listener';
    } catch (e) { }
    return pieces > 0 ? 'manual' : 'none';
  }
  function lots() {
    try {
      var recs = typeof window.getAllLotRecords === 'function' ? window.getAllLotRecords() : [];
      return (recs || []).filter(function (r) { return r && r.lotNumber; }).slice(-20)
        .map(function (r) { return { machine: r.machine || '', lotNumber: r.lotNumber, pieces: int(r.pieces) }; });
    } catch (e) { return []; }
  }
  function buildLive() {
    var run = ensureRun();
    if (!run) return null;
    var pieces = int(($('ProcessQuantity') || {}).value), ng = int(($('Total_NG') || {}).value), good = int(($('total') || {}).value);
    return { runId: run.runId, 背番号: run.背番号, 品番: hinban(), worker: ($('Machine Operator') || {}).value || '',
      pieces: pieces, cutterNG: ng, good: good, source: liveSource(pieces), lots: lots() };
  }
  var lastSent = '', lastSentAt = 0, sending = false;
  function sendLive(live) {
    if (!fetchNative) return;
    var key = JSON.stringify(live);
    lastSent = key; lastSentAt = Date.now();
    sending = true;
    post('/api/oze-kensa/live', { factory: FACTORY, machines: UNIT, live: live })
      .then(function (v) { if (v) applyView(v); })
      .catch(function () { lastSent = ''; })               // retry on the next tick
      .then(function () { sending = false; });
  }
  function tick() {
    if (sending) return;
    var live = buildLive();
    if (!live) { if (lastSent && lastSent !== 'null') sendLive(null); return; }
    var key = JSON.stringify(live);
    if (key !== lastSent || Date.now() - lastSentAt > 30000) sendLive(live);
  }

  /* ====================================================================== */
  /* 3. Inline kensa in session -> kensa prints, 検査 hidden                 */
  /* ====================================================================== */
  function injectCss() {
    var st = document.createElement('style');
    st.textContent =
      'body.oze-inline-kensa #prodPrintLabelButton, body.oze-inline-kensa #kensaPrintLabelButton,' +
      'body.oze-inline-kensa #kensaCard.oze-k-hide, body.oze-inline-kensa #kensaTabBtn.oze-k-hide { display:none !important; }' +
      '#ozeInlineKensaNote { display:none; border-radius:14px; border:1.5px solid #bfe6d4; background:#E7F5EF; color:#136b49;' +
      ' padding:12px 14px; font-weight:800; align-items:center; gap:10px; line-height:1.35; }' +
      'body.oze-inline-kensa #ozeInlineKensaNote { display:flex; }' +
      '#ozeInlineKensaNote .ik-ico { font-size:1.6rem; }' +
      '#ozeInlineKensaNote small { display:block; font-weight:700; color:#3f7a62; font-size:.8rem; }' +
      '#ozeInlineKensaNote.stale { border-color:#f2cd8b; background:#FBF0DC; color:#8a5a06; }' +
      '#ozeInlineKensaNote.stale small { color:#8a5a06; }';
    document.head.appendChild(st);
  }
  function ensureNote() {
    var note = $('ozeInlineKensaNote');
    if (note) return note;
    var pl = $('prodPrintLabelButton');
    if (!pl || !pl.parentNode) return null;
    note = document.createElement('div');
    note.id = 'ozeInlineKensaNote';
    pl.parentNode.insertBefore(note, pl.nextSibling);
    return note;
  }
  function renderNote() {
    var note = ensureNote(), k = K.view && K.view.kensa;
    if (!note || !k) return;
    var who = (k.workers || []).join(', ');
    note.classList.toggle('stale', !!k.stale);
    note.innerHTML = '<span class="ik-ico">' + (k.stale ? '⏸' : '🔍') + '</span><span>' +
      (k.stale ? esc(tr('検査タブレットが止まっています', 'The kensa tablet has stopped'))
        : esc(tr('ラベルは検査が印刷します', 'Kensa prints the labels'))) +
      '<small>' + esc(tr('インライン検査', 'Inline kensa')) + (who ? ': ' + esc(who) : '') + '</small></span>';
  }
  function setActive(on) {
    var card = $('kensaCard'), tab = $('kensaTabBtn'), cb = $('enable-inputs');
    if (on) {
      // the 検査 checkbox hides, unless this tablet is already inspecting (then it stays as it is)
      var keep = cb && cb.checked;
      [card, tab].forEach(function (el) { if (el) el.classList.toggle('oze-k-hide', !keep); });
      var run = ensureRun(), k = K.view && K.view.kensa;
      if (run && k && (!run.inlineKensa || run.inlineKensa.sessionId !== k.sessionId)) {
        run.inlineKensa = { sessionId: k.sessionId, workers: k.workers || [], since: new Date().toISOString() };
        try { localStorage.setItem(RUN_KEY(), JSON.stringify(run)); } catch (e) { }
      }
    } else {
      [card, tab].forEach(function (el) { if (el) el.classList.remove('oze-k-hide'); });
    }
    if (on !== K.active) {
      K.active = on;
      document.body.classList.toggle('oze-inline-kensa', on);
      if (!on && K._wasActive) toast(tr('検査タブレットが終了しました。ラベル印刷はこのタブレットに戻りました。', 'The kensa tablet ended. Label printing is back on this tablet.'));
      if (on) K._wasActive = true;
    }
    renderNote();
  }
  function applyView(v) {
    if (!v || v.type !== 'oze_inline' || v.unit !== UNIT) return;
    K.view = v;
    setActive(!!v.kensa);                    // open session (fresh or stale) = kensa owns printing
  }
  // printLabel() is a global function of the backend: refuse while kensa owns printing
  function guardPrint() {
    if (typeof window.printLabel !== 'function' || window.printLabel.__ozeKensaGuard) return;
    var orig = window.printLabel;
    var guarded = function () {
      if (K.active) { toast(tr('インライン検査中です。ラベルは検査タブレットが印刷します。', 'Inline kensa is running: the kensa tablet prints the labels.')); return Promise.resolve(); }
      return orig.apply(this, arguments);
    };
    guarded.__ozeKensaGuard = true;
    window.printLabel = guarded;
    try { printLabel = guarded; } catch (e) { }   // the global binding used by the button handlers
  }
  // D7 / D11: 検査 checkbox ON and no inline kensa -> the box gets a kensa stage (kind 'dcp') with the inspector
  // in 検査者; the server answers the layout (saiPending for new staff, else final) and the label shows the mark.
  // Server unreachable -> no stage, no mark: the label stays a plain press label (never a wrong 検査済).
  var MARKS_KEY = function () { return prefix() + 'ozeKensaMarks'; };
  function readMarks() { try { return JSON.parse(localStorage.getItem(MARKS_KEY()) || '{}') || {}; } catch (e) { return {}; } }
  function saveMark(boxId, mark) {
    var m = readMarks(); m[boxId] = mark;
    var k = Object.keys(m); if (k.length > 60) k.slice(0, k.length - 60).forEach(function (x) { delete m[x]; });
    try { localStorage.setItem(MARKS_KEY(), JSON.stringify(m)); } catch (e) { }
  }
  function kensaOn() { var cb = $('enable-inputs'); return !!(cb && cb.checked); }
  function inspectors() {
    return String((($('Kensa Name') || {}).value) || '').split(/[,、，]/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 2);
  }
  function dcpStage(body) {
    if (K.active || !kensaOn()) return null;
    var w = inspectors(); if (!w.length) return null;
    var run = body.runId || 'norun';
    var q = int(body.qtyLabel);
    return { stageUid: 'kst-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), process: 'kensa', kind: 'dcp',
      workers: w, sessionId: ('dcp-' + run).slice(0, 64), machine: UNIT, qtyIn: q, ngTotal: 0, defects: [], qtyOut: q };
  }
  function wrapPrintPath() {
    if (typeof window.postOzeBox === 'function' && !window.postOzeBox.__ozeKensa) {
      var origPost = window.postOzeBox;
      var p = async function (body) {
        var st = body && !body.stage ? dcpStage(body) : null;
        if (!st) return origPost.apply(this, arguments);
        var res = await fetchNative(server() + '/api/oze-boxes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({}, body, { stage: st })),
          signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var doc = await res.json();
        if (!doc || !doc.boxId) throw new Error('no boxId');
        saveMark(doc.boxId, doc.layout === 'saiPending' ? '再検査待ち' : doc.layout === 'final' ? '検査済' : '');
        return doc.boxId;
      };
      p.__ozeKensa = true;
      window.postOzeBox = p;
      try { postOzeBox = p; } catch (e) { }
    }
    if (typeof window.sendBrotherPrint === 'function' && !window.sendBrotherPrint.__ozeKensa) {
      var origSend = window.sendBrotherPrint;
      var sp = function (query) {
        try {
          var m = /(?:^|&)barcode_barcode=([^&]*)/.exec(query || '');
          var qr = m ? decodeURIComponent(m[1]) : '';
          var boxId = qr.split(',')[2] || '';
          var mark = boxId ? readMarks()[boxId] : '';
          if (mark) {
            query = query.replace(/&text_setsubi=([^&]*)/, function (all, v) {
              var name = ''; try { name = decodeURIComponent(v); } catch (e) { name = v; }
              if (name.indexOf(mark) === 0) return all;
              return '&text_setsubi=' + encodeURIComponent(mark + ' ' + name);
            });
          }
        } catch (e) { console.warn('[DCP OZE kensa] mark not added', e); }
        return origSend.call(this, query);
      };
      sp.__ozeKensa = true;
      window.sendBrotherPrint = sp;
      try { sendBrotherPrint = sp; } catch (e) { }
    }
  }
  function startSse() {
    try {
      var src = new EventSource(server() + '/sse/factory/' + encodeURIComponent(FACTORY));
      src.onmessage = function (ev) {
        if (ev.data.indexOf('oze_inline') < 0) return;
        try { applyView(JSON.parse(ev.data)); } catch (e) { }
      };
    } catch (e) { console.warn('[DCP OZE kensa] SSE failed', e); }
  }
  function poll() {
    if (!fetchNative) return;
    fetchNative(server() + '/api/oze-kensa/unit?factory=' + encodeURIComponent(FACTORY) + '&machines=' + encodeURIComponent(UNIT), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (v) { if (v) applyView(v); }).catch(function () { });
  }

  function init() {
    injectCss(); guardPrint(); wrapPrintPath();
    poll(); startSse();
    setInterval(tick, 2000);
    setInterval(poll, 30000);
    setTimeout(tick, 1500);
  }
  K.tick = tick; K.applyView = applyView; K.ensureRun = ensureRun;
  if (document.readyState === 'complete') init(); else window.addEventListener('load', init);
})();
