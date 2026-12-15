/* ============================================================================
   DCP interactive: 初物 / 終物 checks per machine (OZE 小瀬, or tablets whose machines are all
   setsubiDB machineType "CNC"). Loaded after "DCP interactive OZE.js"; never on ?filter=SCNA.

   - Grouped tablet (e.g. OZNC24,OZNC26): the two 初物 / 終物 buttons are replaced by one button per
     machine (row 1: 初物 per machine, row 2: 終物 per machine), red until that machine's photo exists.
     Single machine: the normal buttons stay; the photo is recorded for that machine.
   - The photo itself is still taken by the backend's own flow (hatsumonoButton / atomonoButton);
     cycleCheckDB.put is wrapped so the photo is ALSO stored as '<imgId>@<machine>' (same IndexedDB,
     so the backend's reset / submit clear() removes it too).
   - Live count (OZE add-on, window.DCPNC.runCycles): a running machine that reaches 3 cycles in this run
     without its 初物 photo gets a pop-up (with a "take it now" button) and is paused through the listener's
     pause-only command  /request?checkPause=1&reason=first_check  (no leader call, no TV alert).
     The pause is released when that machine's 初物 photo is taken, or after a reset / submit (no job open and nothing
     counting any more); never by a reload while the job is still open.
   - A photo that is already taken opens read-only (photo + machine / cycle / time). Retaking it needs the
     leader QR (window.verifyLeaderUI); the leader is stored on the record as editedBy. This also covers the
     normal buttons and the 画像 tab's 編集 on every DCP tablet (not only 小瀬 / CNC).
   - No lot: a machine with no material lot scanned in this job (window.isMachineLotScanned) is "not used":
     its 初物 / 終物 buttons are disabled, the 画像 tab shows it with a "not used" symbol, submit does not need its
     photos, and its cycles are not counted (OZE add-on). If it still cycles while the job is counting, a pop-up asks
     to scan its lot and the machine is paused (pause-only command, reason=no_lot). The pause is released when its lot
     is scanned, or after submit / reset (no job counting any more). The listener has one pause switch: while the
     初物 reason still holds for that machine the switch stays on (and the other way round).
   - Submit: blocked until every running machine (not blocked by its checklist, not stopped as broken down, with a
     scanned lot) has 初物 and 終物.
     The images sent carry cycleMachine / cycleKind / cycleNo / timeStamp; the server builds
       Cycle_Checks: { first: [{ machine, image, timeStamp, cycleNo }], last: [ ... ] }
     and keeps 初物チェック画像 / 終物チェック画像 (first machine's photo) for old reports.
   ============================================================================ */
(function () {
  'use strict';
  var Q = new URLSearchParams(location.search);
  var FACTORY = Q.get('filter') || '';
  if (FACTORY === 'SCNA') return;

  function pageMachines() {
    try { if (typeof groupedMachines !== 'undefined' && groupedMachines.length) return groupedMachines.slice(); } catch (e) { }
    return String(Q.get('machine') || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }
  var MACHINES = pageMachines();
  if (!MACHINES.length) return;
  var MACHINE_KEY = MACHINES.join(',');
  function isCncTablet() {
    try { return localStorage.getItem('DCP_machineType_' + (typeof selectedMachine !== 'undefined' ? selectedMachine : MACHINE_KEY)) === 'CNC'; } catch (e) { return false; }
  }
  function enabled() { return FACTORY === '小瀬' || isCncTablet(); }

  var FIRST_AT = 3;                          // cycles in this run before the 初物 check is required
  var KINDS = { first: { imgId: 'hatsumonoPic', btn: 'hatsumonoButton', label: '初物チェック' },
                last: { imgId: 'atomonoPic', btn: 'atomonoButton', label: '終物チェック' } };
  var GROUPED = MACHINES.length > 1;

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function lang() { try { return typeof getCurrentLanguage === 'function' ? getCurrentLanguage() : 'ja'; } catch (e) { return 'ja'; } }
  function tr(ja, en, pt) { var l = lang(); return l === 'ja' ? ja : (l === 'pt' && pt) ? pt : en; }
  function prefix() { try { return (typeof uniquePrefix !== 'undefined' && uniquePrefix) ? uniquePrefix : 'dcp-'; } catch (e) { return 'dcp-'; } }
  function lsGet(k, d) { try { var v = localStorage.getItem(prefix() + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(prefix() + k, JSON.stringify(v)); } catch (e) { } }
  function NC() { return window.DCPNC || null; }
  function runCycles(m) { var nc = NC(); return nc && typeof nc.runCycles === 'function' ? nc.runCycles(m) : null; }
  function counting() { var nc = NC(); return !!(nc && typeof nc.counting === 'function' && nc.counting()); }
  function checklistBlocked() {
    try { return GROUPED && typeof window.getChecklistBlockedMachines === 'function' ? window.getChecklistBlockedMachines() || [] : []; }
    catch (e) { return []; }
  }
  // stopped by the leader as broken down (or reported broken in the planner): "DCP interactive machine breakdown.js"
  function brokenDown() { try { return window.DCPBreakdown ? window.DCPBreakdown.stopped() : []; } catch (e) { return []; } }
  // no material lot scanned for this machine in this job = not used (only while a job is open)
  function lotScanned(m) { try { return typeof window.isMachineLotScanned !== 'function' || window.isMachineLotScanned(m); } catch (e) { return true; } }
  function jobOpen() { return !!String((($('sub-dropdown') || {}).value) || '').trim(); }
  // only the CNC cutters of the OZE add-on (lots are scanned per machine there); never on press tablets
  function noLot() {
    var nc = NC(), cnc = nc && nc.machines || [];
    if (!jobOpen() || !cnc.length || pressMode()) return [];
    return MACHINES.filter(function (m) { return cnc.indexOf(m) >= 0 && !lotScanned(m); });
  }
  function blocked() { return checklistBlocked().concat(brokenDown()).concat(noLot()); }
  function activeMachines() { var b = blocked(); return MACHINES.filter(function (m) { return b.indexOf(m) < 0; }); }
  function db() { try { return typeof cycleCheckDB !== 'undefined' ? cycleCheckDB : null; } catch (e) { return null; } }

  /* ---------- per-machine photos (IndexedDB records '<imgId>@<machine>') ---------- */
  var have = { first: {}, last: {} };      // kind -> machine -> { timeStamp, cycleNo }
  var shots = {};                           // '<imgId>@<machine>' -> { url, ts }  (preview for the 画像 tab)
  var shotsSig = '';
  // submitted: the backend empties the photo store at once (reset follows a few seconds later): keep what we knew
  function submitted() { return !!window.__dcpSubmittedAt; }
  function refreshHave() {
    var d = db(); if (!d || submitted()) return Promise.resolve();
    return d.getAll().then(function (recs) {
      var h = { first: {}, last: {} }, seen = {};
      (recs || []).forEach(function (r) {
        if (!r || typeof r.id !== 'string' || r.id.indexOf('@') < 0) return;
        var parts = r.id.split('@'), kind = parts[0] === KINDS.first.imgId ? 'first' : parts[0] === KINDS.last.imgId ? 'last' : '';
        if (kind && r.blob) {
          h[kind][parts[1]] = { timeStamp: r.timestamp, cycleNo: r.cycleNo == null ? null : r.cycleNo };
          seen[r.id] = true;
          if (!shots[r.id] || shots[r.id].ts !== r.timestamp) {
            try { if (shots[r.id]) URL.revokeObjectURL(shots[r.id].url); } catch (e) { }
            try { shots[r.id] = { url: URL.createObjectURL(r.blob), ts: r.timestamp }; } catch (e) { }
          }
        }
      });
      Object.keys(shots).forEach(function (id) { if (!seen[id]) { try { URL.revokeObjectURL(shots[id].url); } catch (e) { } delete shots[id]; } });
      var sig = Object.keys(shots).sort().map(function (id) { return id + ':' + shots[id].ts; }).join('|');
      if (sig !== shotsSig) { shotsSig = sig; setTimeout(redrawGallery, 0); }
      // a single-machine tablet whose photo was taken before this add-on existed: the backend's photo counts for it
      if (!GROUPED) (recs || []).forEach(function (r) {
        ['first', 'last'].forEach(function (k) { if (r && r.id === KINDS[k].imgId && r.blob && !h[k][MACHINES[0]]) h[k][MACHINES[0]] = { timeStamp: r.timestamp, cycleNo: null, legacy: true }; });
      });
      have = h;
    }).catch(function () { });
  }
  function done(kind, m) { return !!have[kind][m]; }

  // which machine the next backend capture belongs to
  var pending = null;   // { kind, machine }
  function wrapDbPut() {
    var d = db(); if (!d || d.__ccWrapped) return;
    var orig = d.put.bind(d);
    d.put = function (rec) {
      var p = orig(rec);
      try {
        var kind = rec && rec.id === KINDS.first.imgId ? 'first' : rec && rec.id === KINDS.last.imgId ? 'last' : '';
        if (kind && rec.blob) {
          var m = pending && pending.kind === kind ? pending.machine : (!GROUPED ? MACHINES[0] : null);
          var editor = pending && pending.kind === kind ? pending.leader || null : null;
          pending = null;
          if (m) {
            var cyc = runCycles(m);
            p = p.then(function () {
              return orig({ id: rec.id + '@' + m, blob: rec.blob, timestamp: rec.timestamp || new Date().toISOString(), machine: m, cycleNo: cyc, editedBy: editor });
            }).then(function () {
              console.log('[DCP cycle checks]', KINDS[kind].label, m, 'saved (cycle', cyc, ')');
              return refreshHave().then(function () { renderButtons(); tick(); });
            });
          }
        }
      } catch (e) { console.warn('[DCP cycle checks] put hook', e); }
      return p;
    };
    d.__ccWrapped = true;
  }
  function capture(kind, m, leader) {
    var b = $(KINDS[kind].btn);
    if (!b) return;
    pending = { kind: kind, machine: m, leader: leader || null };
    allowRetake = kind;
    try { b.click(); } finally { allowRetake = null; }    // the backend's own photo flow (option modal / camera)
  }
  // a taken photo: show it; a new one only with the leader QR
  function tapCheck(kind, m) { if (done(kind, m)) openView(kind, m); else capture(kind, m); }

  /* ---------- read-only view of a taken photo; 編集 needs the leader QR ---------- */
  var allowRetake = null;      // kind whose button click is a leader-approved (or first) capture
  function labelTrue(kind) { var el = $(KINDS[kind].btn === 'hatsumonoButton' ? 'hatsumonoLabel' : 'atomonoLabel'); return !!el && String(el.textContent || '').trim().toUpperCase() === 'TRUE'; }
  function photoUrl(kind, m) {
    var s = m ? shots[KINDS[kind].imgId + '@' + m] : null;
    if (s) return s.url;
    var img = $(KINDS[kind].imgId);
    return img ? img.getAttribute('src') || '' : '';
  }
  function closeView() { var el = $('ccView'); if (el) el.remove(); }
  function openView(kind, m) {
    closeView();
    var info = (m && have[kind][m]) || null, url = photoUrl(kind, m);
    var meta = [m || '', info && info.cycleNo != null ? tr(info.cycleNo + 'サイクル目', 'cycle ' + info.cycleNo, 'ciclo ' + info.cycleNo) : '', info ? hhmm(info.timeStamp) : ''].filter(Boolean).join(' · ');
    var el = document.createElement('div'); el.id = 'ccView';
    el.innerHTML = '<div class="cc-vbox" role="dialog" aria-modal="true">' +
      '<div class="cc-vhead"><span class="cc-vtag ' + kind + '">' + esc(kind === 'first' ? tr('初物', 'FIRST', 'PRIMEIRO') : tr('終物', 'LAST', 'ÚLTIMO')) + '</span>' +
      '<div><h3>' + esc(kindTitle(kind)) + '</h3>' + (meta ? '<small>' + esc(meta) + '</small>' : '') + '</div></div>' +
      '<div class="cc-vimg">' + (url ? '<img src="' + esc(url) + '" alt="">' : '<span>' + esc(tr('画像がありません', 'No image', 'Sem imagem')) + '</span>') + '</div>' +
      '<p class="cc-vnote">' + esc(tr('閲覧のみ。撮り直すにはリーダーのQRが必要です。', 'View only. Retaking it needs the leader QR.', 'Somente visualização. Para refazer, é preciso o QR do líder.')) + '</p>' +
      '<div class="cc-vbtns"><button type="button" class="cc-vedit">' + PEN_SVG + ' ' + esc(tr('編集', 'Edit', 'Editar')) + '</button>' +
      '<button type="button" class="cc-vclose">' + esc(tr('閉じる', 'Close', 'Fechar')) + '</button></div></div>';
    el.addEventListener('click', function (ev) {
      if (ev.target === el || ev.target.closest('.cc-vclose')) { closeView(); return; }
      if (ev.target.closest('.cc-vedit')) {
        if (typeof window.verifyLeaderUI !== 'function') {
          if (typeof showAlert === 'function') showAlert(tr('リーダー認証が利用できません', 'Leader verification is not available', 'Verificação do líder indisponível'));
          return;
        }
        closeView();
        window.verifyLeaderUI(function (ld) {
          var who = ld ? { username: ld.username || '', name: ld.leaderName || '' } : null;
          console.log('[DCP cycle checks] retake', KINDS[kind].label, m || '', 'approved by', who && who.name);
          capture(kind, m || (GROUPED ? null : MACHINES[0]), who);
        }, tr('リーダー認証', 'Leader verification', 'Verificação do líder'),
          tr('{0} を撮り直すにはリーダーのQRをスキャン', 'Scan the leader QR to retake {0}', 'Escaneie o QR do líder para refazer {0}').replace('{0}', kindTitle(kind) + (m ? ' ' + m : '')));
      }
    });
    document.body.appendChild(el);
  }
  // the normal 初物 / 終物 buttons (also clicked by the 画像 tab's 編集): once taken, view only
  function guardButtons() {
    if (window.__ccGuard) return; window.__ccGuard = true;
    document.addEventListener('click', function (ev) {
      var t = ev.target && ev.target.closest && ev.target.closest('#hatsumonoButton, #atomonoButton');
      if (!t) return;
      var kind = t.id === 'hatsumonoButton' ? 'first' : 'last';
      if (allowRetake === kind || !labelTrue(kind)) return;
      ev.stopImmediatePropagation(); ev.preventDefault();
      openView(kind, GROUPED ? null : (MACHINES[0] || null));
    }, true);
  }

  /* ---------- buttons: one per machine on a grouped tablet ---------- */
  var CHECK_SVG = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M9 12l2 2 4-4" /></svg>';
  var UNUSED_SVG = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M5.6 5.6l12.8 12.8" /></svg>';   // "not used" 
  function injectStyles() {
    if ($('ccStyles')) return;
    var st = document.createElement('style'); st.id = 'ccStyles';
    st.textContent =
      'body.cc-grouped #hatsumonoButton, body.cc-grouped #atomonoButton { display: none !important; }' +
      '#ccGrid { display: none; grid-template-columns: 1fr 1fr; gap: 0; margin-top: 0; }' +
      '#ccGrid .cc-col.first { padding-right: 18px; border-right: 1.5px solid var(--border, #E5E7EB); }' +
      '#ccGrid .cc-col.last { padding-left: 18px; }' +
      'body.cc-grouped #ccGrid { display: grid; }' +
      '#ccGrid .cc-col { display: flex; flex-direction: column; gap: 10px; min-width: 0; }' +
      '#ccGrid .cc-head { display: flex; align-items: center; gap: 8px; font-weight: 800; font-size: .95rem; color: var(--text-main, #111827); padding: 2px 2px 0; }' +
      '#ccGrid .cc-head .cc-tag { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: .78rem; font-weight: 800; letter-spacing: .02em; }' +
      '#ccGrid .cc-col.first .cc-tag { background: #E0EAFF; color: #2E6FF2; } #ccGrid .cc-col.last .cc-tag { background: #EDE9FE; color: #6D28D9; }' +
      '#ccGrid .cc-head .cc-count { margin-left: auto; font-size: .8rem; font-weight: 700; color: var(--text-soft, #6B7280); }' +
      '#ccGrid .prod-check-btn small.cc-cyc { color: var(--text-soft); }' +
      '#ccGrid .prod-check-btn.cc-unused { background: #F2F4F7 !important; border: 1.5px dashed #D0D5DD !important; color: #98A2B3 !important; cursor: default; }' +
      '#ccGrid .prod-check-btn.cc-unused .check-ico { background: #E4E7EC !important; color: #98A2B3 !important; }' +
      '#ccPrompt, #ccLotPrompt { position: fixed; inset: 0; z-index: 2147483000; background: rgba(16,24,40,.55); display: flex; align-items: center; justify-content: center; padding: 16px; }' +
      '#ccPrompt .cc-box, #ccLotPrompt .cc-box { background: #fff; border-radius: 18px; max-width: 520px; width: 100%; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.3); text-align: center; border-top: 6px solid #E5484D; }' +
      '#ccPrompt .cc-ico, #ccLotPrompt .cc-ico { width: 64px; height: 64px; margin: 0 auto 10px; border-radius: 50%; background: #FDECEC; color: #E5484D; display: flex; align-items: center; justify-content: center; }' +
      '#ccPrompt .cc-ico svg, #ccLotPrompt .cc-ico svg { width: 34px; height: 34px; stroke: currentColor; stroke-width: 2; fill: none; stroke-linecap: round; stroke-linejoin: round; }' +
      '#ccPrompt h3, #ccLotPrompt h3 { margin: 0 0 8px; font-size: 1.35rem; font-weight: 800; color: #111827; }' +
      '#ccPrompt p, #ccLotPrompt p { margin: 0 0 16px; color: #4B5563; font-weight: 600; line-height: 1.5; }' +
      '#ccPrompt .cc-btns, #ccLotPrompt .cc-btns { display: grid; gap: 10px; }' +
      '#ccPrompt button, #ccLotPrompt button { min-height: 56px; border-radius: 12px; font: inherit; font-size: 1.05rem; font-weight: 800; cursor: pointer; border: 1.5px solid #D0D5DD; background: #fff; color: #344054; }' +
      '#ccPrompt button.cc-go, #ccLotPrompt button.cc-go { background: #E5484D; border-color: #E5484D; color: #fff; }' +
      '#ccLotPrompt { z-index: 2147483001; } #ccLotPrompt .cc-box { border-top-color: #F79009; } #ccLotPrompt .cc-ico { background: #FEF0C7; color: #B54708; } #ccLotPrompt button.cc-go { background: #F79009; border-color: #F79009; }' +
      '#ccView { position: fixed; inset: 0; z-index: 100200; background: rgba(16,24,40,.6); display: flex; align-items: center; justify-content: center; padding: 16px; }' +
      '#ccView .cc-vbox { background: #fff; border-radius: 18px; width: 100%; max-width: 640px; max-height: 94vh; display: flex; flex-direction: column; padding: 20px; box-shadow: 0 20px 50px rgba(0,0,0,.3); }' +
      '#ccView .cc-vhead { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; }' +
      '#ccView .cc-vhead h3 { margin: 0; font-size: 1.2rem; font-weight: 800; color: #111827; }' +
      '#ccView .cc-vhead small { display: block; margin-top: 2px; font-size: .9rem; font-weight: 700; color: #667085; }' +
      '#ccView .cc-vtag { padding: 4px 12px; border-radius: 999px; font-size: .8rem; font-weight: 800; background: #E0EAFF; color: #2E6FF2; }' +
      '#ccView .cc-vtag.last { background: #EDE9FE; color: #6D28D9; }' +
      '#ccView .cc-vimg { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; background: #F2F4F7; border-radius: 12px; overflow: hidden; }' +
      '#ccView .cc-vimg img { max-width: 100%; max-height: 62vh; object-fit: contain; display: block; }' +
      '#ccView .cc-vimg span { padding: 40px; color: #98A2B3; font-weight: 700; }' +
      '#ccView .cc-vnote { margin: 12px 2px 14px; font-size: .88rem; font-weight: 600; color: #667085; }' +
      '#ccView .cc-vbtns { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }' +
      '#ccView .cc-vbtns button { min-height: 54px; border-radius: 12px; font: inherit; font-size: 1.02rem; font-weight: 800; cursor: pointer; border: 1.5px solid #D0D5DD; background: #fff; color: #344054; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }' +
      '#ccView .cc-vbtns .cc-vclose { background: #111827; border-color: #111827; color: #fff; }';
    document.head.appendChild(st);
  }
  function ensureGrid() {
    var grid = $('ccGrid');
    if (grid) return grid;
    var orig = document.querySelector('.prod-check-grid');
    if (!orig) return null;
    grid = document.createElement('div'); grid.id = 'ccGrid'; grid.className = 'prod-check-grid';
    orig.parentNode.insertBefore(grid, orig.nextSibling);
    grid.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-cc-kind]'); if (!b) return;
      tapCheck(b.getAttribute('data-cc-kind'), b.getAttribute('data-cc-m'));
    });
    return grid;
  }
  function renderButtons() {
    if (!enabled() || !GROUPED) { document.body.classList.remove('cc-grouped'); return; }
    var grid = ensureGrid(); if (!grid) return;
    document.body.classList.add('cc-grouped');
    var b = blocked(), html = '';
    ['first', 'last'].forEach(function (kind) {
      var title = kind === 'first' ? tr('初物チェック', 'First Cycle Check', 'Verificação do 1º ciclo') : tr('終物チェック', 'Last Cycle Check', 'Verificação do último ciclo');
      var tag = kind === 'first' ? tr('初物', 'FIRST', 'PRIMEIRO') : tr('終物', 'LAST', 'ÚLTIMO');
      var need = MACHINES.filter(function (m) { return b.indexOf(m) < 0; });
      var got = need.filter(function (m) { return done(kind, m); }).length;
      html += '<div class="cc-col ' + kind + '"><div class="cc-head"><span class="cc-tag">' + esc(tag) + '</span>' + esc(title) +
        '<span class="cc-count">' + got + ' / ' + need.length + '</span></div>';
      var nl = noLot();
      MACHINES.forEach(function (m) {
        var off = b.indexOf(m) >= 0, d = done(kind, m), info = have[kind][m];
        var sub = off ? (brokenDown().indexOf(m) >= 0 ? tr('故障で停止中', 'stopped: broken down', 'parada: quebrada')
            : checklistBlocked().indexOf(m) >= 0 ? tr('チェックリストで停止中', 'stopped by checklist', 'parada pelo checklist')
            : nl.indexOf(m) >= 0 ? tr('ロットなし', 'no lot', 'sem lote') : '')
          : d ? (info && info.cycleNo != null ? tr('撮影済み · {0} サイクル目', 'done · cycle {0}', 'feito · ciclo {0}').replace('{0}', info.cycleNo) : tr('撮影済み', 'done', 'feito'))
          : tr('未撮影', 'not taken', 'não feito');
        var unused = off && !d && nl.indexOf(m) >= 0;
        html += '<button type="button" class="prod-check-btn' + (unused ? ' cc-unused' : d || off ? ' done' : '') + '" data-cc-kind="' + kind + '" data-cc-m="' + esc(m) + '"' +
          (off ? ' disabled' + (unused ? '' : ' style="opacity:.45"') : '') + '>' +
          '<span class="check-ico">' + (unused ? UNUSED_SVG : CHECK_SVG) + '</span>' +
          '<span class="check-txt">' + esc(title) + ' ' + esc(m) + '<small class="cc-cyc">' + esc(sub) + '</small></span></button>';
      });
      html += '</div>';
    });
    grid.innerHTML = html;
  }

  /* ---------- 3 cycles without 初物: pop-up + pause-only command ---------- */
  var paused = lsGet('ccPaused', {});          // machine -> true while WE hold a first_check pause
  var lotPaused = lsGet('ccLotPaused', {});    // machine -> true while WE hold a no_lot pause
  function savePaused() { lsSet('ccPaused', paused); lsSet('ccLotPaused', lotPaused); }
  function listenerBase(m) {
    var nc = NC(), st = nc && nc.cycleStatus && nc.cycleStatus[m];
    return st && st.ip && st.port ? 'http://' + st.ip + ':' + st.port : null;
  }
  function canPause(m) { var nc = NC(), st = nc && nc.cycleStatus && nc.cycleStatus[m]; return !!(st && st.checkPause) && !overridden(m); }

  /* ---------- master unlock (U on the miniPC keyboard) ----------
     The listener clears every pause and sets master_unlock_at. For the rest of this job (same product) this tablet
     does not pause that machine again (初物 / no lot); the reminders still show. A new product or reset ends it. */
  var override = lsGet('ccOverride', {});      // machine -> product it was master-unlocked for
  var masterSeen = lsGet('ccMasterSeen', {});  // machine -> last master_unlock_at seen
  function overridden(m) { return !!override[m]; }
  function noteMasterUnlock() {
    var nc = NC(), prod = scannedProduct(), changed = false;
    MACHINES.forEach(function (m) {
      var st = nc && nc.cycleStatus && nc.cycleStatus[m], at = st && st.masterUnlockAt;
      if (!at || masterSeen[m] === at) return;
      var first = masterSeen[m] === undefined;
      masterSeen[m] = at; changed = true;
      if (first) return;   // first time this tablet sees the listener: not a new unlock
      override[m] = prod || '*';
      delete paused[m]; delete lotPaused[m]; savePaused();
      console.log('[DCP cycle checks]', m, 'master unlock on the miniPC: no more pauses for this job');
    });
    Object.keys(override).forEach(function (m) {
      if ((!prod && Date.now() - LOADED_AT > 15000) || (prod && override[m] !== '*' && override[m] !== prod)) { delete override[m]; changed = true; }
    });
    if (changed) { lsSet('ccMasterSeen', masterSeen); lsSet('ccOverride', override); }
  }
  function sendPause(m, on, why) {
    var base = listenerBase(m);
    if (!base) return Promise.resolve(false);
    var url = base + '/request?checkPause=' + (on ? 1 : 0) + '&reason=' + (why === 'lot' ? 'no_lot' : 'first_check') + '&machine=' + encodeURIComponent(m) +
      '&factory=' + encodeURIComponent(FACTORY);
    var f = window.__dcpNativeFetch || fetch;
    return f(url, { cache: 'no-store', signal: AbortSignal.timeout(4000) })
      .then(function (r) { return r.ok; }).catch(function () { return false; });
  }
  var busy = {}, pausedThisLoad = {}, lotPausedThisLoad = {};
  // why: 'first' (初物 missing) or 'lot' (no lot scanned). One switch on the listener: releasing one reason while the
  // other still holds only forgets this reason (the switch stays on).
  function setPause(m, on, why) {
    var map = why === 'lot' ? lotPaused : paused, other = why === 'lot' ? paused : lotPaused;
    if (!on && other[m]) { delete map[m]; savePaused(); return; }
    if (busy[m]) return;
    busy[m] = true;
    sendPause(m, on, why).then(function (ok) {
      busy[m] = false;
      if (!ok) { console.warn('[DCP cycle checks] pause ' + (on ? 'on' : 'off') + ' failed for', m, '(retry on next poll)'); return; }
      if (on) { map[m] = true; (why === 'lot' ? lotPausedThisLoad : pausedThisLoad)[m] = true; } else delete map[m];
      savePaused();
      console.log('[DCP cycle checks]', m, on ? (why === 'lot' ? 'paused until its lot is scanned' : 'paused until its 初物チェック') : 'pause released (' + (why || 'first') + ')');
    });
  }

  /* ---------- press (non-CNC) tablets: time based reminder ----------
     The timer starts when the Params tab is finished (scan complete + params confirmed, other tabs unlocked).
     Start time is kept in localStorage, so a page reload continues it. After 7 minutes the reminder pops up,
     then again every minute until every running machine has its 初物 photo. No machine is paused. */
  var FIRST_AFTER_MS = 7 * 60 * 1000, REMIND_EVERY_MS = 60 * 1000;
  var LOADED_AT = Date.now();
  function pressMode() { try { return typeof window.isPressMachine === 'function' && window.isPressMachine(); } catch (e) { return false; } }
  function scannedProduct() { return String((($('sub-dropdown') || {}).value) || '').trim(); }
  function paramsFinished() {
    try {
      if (!scannedProduct()) return false;
      if (typeof window.isScanComplete === 'function' && !window.isScanComplete()) return false;
      if (typeof window.isChecklistLocked === 'function' && window.isChecklistLocked()) return false;
      if (typeof window.getParamsConfirmedKey !== 'function') return false;
      return localStorage.getItem(window.getParamsConfirmedKey()) === 'true';
    } catch (e) { return false; }
  }
  var emptySince = 0;
  function firstTimer() {
    var t = lsGet('ccFirstTimer', null), product = scannedProduct();
    if (!product) {
      // reset / submit empties the product; while the page is still restoring itself it may be empty for a moment
      if (!emptySince) emptySince = Date.now();
      if (t && Date.now() - LOADED_AT > 15000 && Date.now() - emptySince > 8000) { lsSet('ccFirstTimer', null); t = null; }
      return null;
    }
    emptySince = 0;
    if (t && t.product === product) return t;
    if (!paramsFinished()) return null;
    t = { product: product, at: Date.now() };
    lsSet('ccFirstTimer', t);
    console.log('[DCP cycle checks] params finished: 初物 reminder in 7 min for', product);
    return t;
  }
  function timerMinutes() { var t = firstTimer(); return t ? Math.floor((Date.now() - t.at) / 60000) : 0; }

  var promptShownFor = '', promptClosedAt = 0, promptShownAt = 0;
  // a CNC machine whose miniPC gives no live count (broken / off): 初物 reminder is time based, like a press
  function manualM(m) { var nc = NC(); try { return !!(nc && typeof nc.manual === 'function' && nc.manual(m)); } catch (e) { return false; } }
  function due() {
    if (!enabled()) return [];
    var t = firstTimer(), timeUp = !!t && Date.now() - t.at >= FIRST_AFTER_MS;
    if (pressMode()) {
      if (!timeUp) return [];
      return activeMachines().filter(function (m) { return !done('first', m); });
    }
    var out = timeUp ? activeMachines().filter(function (m) { return manualM(m) && !done('first', m); }) : [];
    if (counting()) out = out.concat(activeMachines().filter(function (m) { var c = runCycles(m); return !manualM(m) && c != null && c >= FIRST_AT && !done('first', m); }));
    return out;
  }
  /* ---------- a machine cycling with no lot scanned: pop-up + pause-only (reason no_lot) ---------- */
  var lotShownFor = '', lotClosedAt = 0;
  // 「この機械は使わない」: no more reminders for that machine in this job (it stays paused while it has no lot)
  var lotUnused = lsGet('ccLotUnused', {});   // machine -> product it was declared unused for
  function lotDue() {
    if (!counting() || pressMode()) return [];
    var b = checklistBlocked().concat(brokenDown());
    return noLot().filter(function (m) { var c = runCycles(m); return b.indexOf(m) < 0 && c != null && c > 0; });
  }
  function lotTick() {
    var list = lotDue(), nc = NC();
    list.forEach(function (m) {
      if (!canPause(m)) return;
      var st = nc.cycleStatus[m];
      if (!lotPaused[m] || !lotPausedThisLoad[m] || (st && st.reachable && !st.checkPaused)) setPause(m, true, 'lot');
    });
    // release: its lot is scanned, or no job is counting any more (submit / reset). Not while the page restores itself.
    Object.keys(lotPaused).forEach(function (m) {
      if (list.indexOf(m) >= 0) return;
      if (lotScanned(m) && jobOpen()) setPause(m, false, 'lot');
      else if (!counting() && Date.now() - LOADED_AT > 15000) setPause(m, false, 'lot');
    });
    var prod = String((($('sub-dropdown') || {}).value) || '').trim(), changed = false;
    Object.keys(lotUnused).forEach(function (m) { if ((!prod && Date.now() - LOADED_AT > 15000) || (prod && lotUnused[m] !== prod) || (prod && lotScanned(m))) { delete lotUnused[m]; changed = true; } });
    if (changed) lsSet('ccLotUnused', lotUnused);
    list = list.filter(function (m) { return !lotUnused[m]; });
    var key = list.join(',');
    if (!list.length) { closeLotPrompt(); lotShownFor = ''; return; }
    if ($('mbModal') || $('shotLeaderQr') || $('step2Modal') && $('step2Modal').style.display === 'block') { closeLotPrompt(); return; }
    if ($('ccLotPrompt') && key === lotShownFor) return;
    if (!$('ccLotPrompt') && key === lotShownFor && Date.now() - lotClosedAt < 120000) return;
    showLotPrompt(list);
  }
  function closeLotPrompt() { var el = $('ccLotPrompt'); if (el) el.remove(); }
  function showLotPrompt(list) {
    closeLotPrompt();
    var cyc = $('dcpNcCycleDone'); if (cyc) cyc.remove();
    lotShownFor = list.join(',');
    var anyPaused = list.some(canPause);
    var names = list.length > 1 ? list.slice(0, -1).join(', ') + tr(' と ', ' and ', ' e ') + list[list.length - 1] : list[0];
    var el = document.createElement('div'); el.id = 'ccLotPrompt'; el.className = 'cc-prompt';
    el.innerHTML = '<div class="cc-box">' +
      '<div class="cc-ico"><svg viewBox="0 0 24 24"><path d="M3 7l9-4 9 4-9 4z"/><path d="M3 7v10l9 4 9-4V7"/><path d="M12 11v10"/></svg></div>' +
      '<h3>' + esc(tr('ロットがスキャンされていません', 'No lot scanned', 'Nenhum lote escaneado')) + ' · ' + esc(names) + '</h3>' +
      '<p>' + esc((anyPaused
        ? tr('{0} は材料ロットがスキャンされていないため停止しました。今すぐ {0} のロットをスキャンしてください。スキャンするまでカウントされません。',
          '{0} {has} been stopped because no material lot is scanned for it. Please scan the lot for {0} now. Nothing is counted until it is scanned.',
          '{0} {foi} porque nenhum lote de material foi escaneado. Escaneie agora o lote de {0}. Nada é contado até escanear.')
        : tr('{0} は材料ロットがスキャンされていません。今すぐ {0} のロットをスキャンしてください。スキャンするまでカウントされません。',
          'No material lot is scanned for {0}. Please scan the lot for {0} now. Nothing is counted until it is scanned.',
          'Nenhum lote de material foi escaneado para {0}. Escaneie agora o lote de {0}. Nada é contado até escanear.'))
        .split('{0}').join(names).replace('{has}', list.length > 1 ? 'have' : 'has').replace('{foi}', list.length > 1 ? 'foram paradas' : 'foi parada')) + '</p>' +
      '<div class="cc-btns">' +
      (typeof window.triggerMaterialScan === 'function' ? '<button type="button" class="cc-go" data-cc-scan="1">' + esc(tr('今すぐロットをスキャン', 'Scan the lot now', 'Escanear o lote agora')) + '</button>' : '') +
      list.map(function (m) {
        return '<button type="button" data-cc-unused="' + esc(m) + '">' + esc(tr('この機械は使わない', 'Machine not used', 'Máquina não usada')) + (list.length > 1 ? ' ' + esc(m) : '') + '</button>';
      }).join('') +
      '<button type="button" data-cc-close="1">' + esc(tr('閉じる', 'Close', 'Fechar')) + '</button></div></div>';
    el.addEventListener('click', function (ev) {
      var un = ev.target.closest('[data-cc-unused]');
      if (un) {
        var m = un.getAttribute('data-cc-unused');
        lotUnused[m] = String((($('sub-dropdown') || {}).value) || '').trim(); lsSet('ccLotUnused', lotUnused);
        console.log('[DCP cycle checks]', m, 'declared not used: no lot reminders for this job');
        closeLotPrompt(); lotClosedAt = Date.now(); lotTick(); return;
      }
      if (ev.target.closest('[data-cc-scan]')) { closeLotPrompt(); lotClosedAt = Date.now(); try { window.triggerMaterialScan(); } catch (e) { } return; }
      if (ev.target.closest('[data-cc-close]')) { closeLotPrompt(); lotClosedAt = Date.now(); }
    });
    document.body.appendChild(el);
    try { var snd = $('alert-sound'); if (snd) { snd.muted = false; snd.volume = 1; snd.currentTime = 0; snd.play().catch(function () { }); setTimeout(function () { try { snd.pause(); } catch (e) { } }, 1500); } } catch (e) { }
  }

  function tick() {
    if (!enabled() || submitted()) return;
    try { noteMasterUnlock(); } catch (e) { console.warn('[DCP cycle checks] master unlock', e); }
    try { lotTick(); } catch (e) { console.warn('[DCP cycle checks] no-lot check', e); }
    var list = due(), nc = NC();
    // pause each due machine: once per page load (a reload re-sends it), and again if the listener restarted and lost it
    list.forEach(function (m) {
      if (!canPause(m)) return;
      var st = nc.cycleStatus[m];
      if (!paused[m] || !pausedThisLoad[m] || (st && st.reachable && !st.checkPaused)) setPause(m, true, 'first');
    });
    // release when that machine's 初物 photo exists, or after a reset / submit (no job open, nothing counting).
    // Never because the page is still loading, a reload with the job still open, or the checklist: a reload must
    // not resume a machine that is waiting (e.g. for the leader). A failed release stays in 'paused' and is
    // retried on the next poll.
    var noJob = !jobOpen() && !counting() && Date.now() - LOADED_AT > 15000;
    Object.keys(paused).forEach(function (m) {
      if (done('first', m) || noJob) setPause(m, false, 'first');
    });
    // pop-up: shown when a machine becomes due; after "close" again 2 minutes later while still due
    var key = list.join(',');
    if (!list.length) { closePrompt(); promptShownFor = ''; return; }
    // the leader is stopping a broken machine (QR scanner / stop dialog open): wait, don't cover it
    if ($('mbModal') || $('shotLeaderQr')) { closePrompt(); return; }
    if (pressMode() || list.some(manualM)) {
      // time based: every minute until done (closing it only hides it until the next minute)
      if ($('ccPrompt') && key === promptShownFor) return;
      if (!$('ccPrompt') && key === promptShownFor && Date.now() - Math.max(promptShownAt, promptClosedAt) < REMIND_EVERY_MS) return;
      return showPrompt(list);
    }
    if ($('ccPrompt') && key === promptShownFor) return;
    if (!$('ccPrompt') && key === promptShownFor && Date.now() - promptClosedAt < 120000) return;
    showPrompt(list);
  }
  function closePrompt() { var el = $('ccPrompt'); if (el) el.remove(); }
  function showPrompt(list) {
    closePrompt();
    var cyc = $('dcpNcCycleDone'); if (cyc) cyc.remove();
    promptShownFor = list.join(',');
    promptShownAt = Date.now();
    var anyPaused = list.some(canPause), timed = pressMode() || list.every(manualM);
    var names = list.length > 1 ? list.slice(0, -1).join(', ') + tr(' と ', ' and ', ' e ') + list[list.length - 1] : list[0];
    var el = document.createElement('div'); el.id = 'ccPrompt';
    el.innerHTML = '<div class="cc-box">' +
      '<div class="cc-ico"><svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg></div>' +
      '<h3>' + esc(tr('初物チェックをしてください', 'Please do the first cycle check now', 'Faça agora a verificação do 1º ciclo')) + '</h3>' +
      '<p>' + esc((timed
        ? tr('生産開始から {2} 分が経過しましたが、{0} の初物チェックがまだ実施されていません。{0} の初物チェックを実施してください。',
          '{2} minutes have passed since production started, but the first cycle check for {0} has not been done yet. Please complete the first cycle check for {0}.',
          'Já se passaram {2} minutos desde o início da produção, mas a verificação do 1º ciclo de {0} ainda não foi feita. Faça a verificação do 1º ciclo de {0}.')
        : anyPaused
        ? tr('{0} は初物チェックが未実施のため停止しています。{0} の初物チェックを実施してください。',
          '{0} {has} been stopped because the first cycle check has not been done yet. Please complete the first cycle check for {0}.',
          '{0} {foi} porque a verificação do 1º ciclo ainda não foi feita. Faça a verificação do 1º ciclo de {0}.')
        : tr('{0} は {1} サイクルに達しましたが、初物チェックが未実施です。{0} の初物チェックを実施してください。',
          '{0} {has} reached {1} cycles, but the first cycle check has not been done yet. Please complete the first cycle check for {0}.',
          '{0} chegou a {1} ciclos, mas a verificação do 1º ciclo ainda não foi feita. Faça a verificação do 1º ciclo de {0}.'))
        .split('{0}').join(names).replace('{1}', FIRST_AT).replace('{2}', timerMinutes()).replace('{has}', list.length > 1 ? 'have' : 'has').replace('{foi}', list.length > 1 ? 'foram paradas' : 'foi parada')) + '</p>' +
      '<div class="cc-btns">' + list.map(function (m) {
        return '<button type="button" class="cc-go" data-cc-now="' + esc(m) + '">' + esc(tr('今すぐ初物チェック', 'First cycle check now', 'Verificar 1º ciclo agora')) + (GROUPED ? ' ' + esc(m) : '') + '</button>';
      }).join('') +
      '<button type="button" data-cc-close="1">' + esc(tr('閉じる', 'Close', 'Fechar')) + '</button></div></div>';
    el.addEventListener('click', function (ev) {
      var now = ev.target.closest('[data-cc-now]');
      if (now) { closePrompt(); promptClosedAt = Date.now(); capture('first', now.getAttribute('data-cc-now')); return; }
      if (ev.target.closest('[data-cc-close]')) { closePrompt(); promptClosedAt = Date.now(); }
    });
    document.body.appendChild(el);
    try { var snd = $('alert-sound'); if (snd) { snd.muted = false; snd.volume = 1; snd.currentTime = 0; snd.play().catch(function () { }); setTimeout(function () { try { snd.pause(); } catch (e) { } }, 1500); } } catch (e) { }
  }

  /* ---------- submit: every running machine needs 初物 and 終物 ---------- */
  function missing() {
    var out = [];
    activeMachines().forEach(function (m) {
      if (!done('first', m)) out.push(tr('初物チェック', 'First cycle check', 'Verificação do 1º ciclo') + ' ' + m);
      if (!done('last', m)) out.push(tr('終物チェック', 'Last cycle check', 'Verificação do último ciclo') + ' ' + m);
    });
    return out;
  }
  document.addEventListener('click', function (ev) {
    if (!enabled() || !ev.target.closest || !ev.target.closest('#submit')) return;
    var miss = missing();
    if (!miss.length) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    var msg = tr('写真がありません: ', 'Photos missing: ', 'Fotos faltando: ') + miss.join(' / ');
    if (typeof showAlert === 'function') showAlert(msg); else alert(msg);
  }, true);

  // the images of the submit: one per machine and kind, with machine / cycle number / time
  function blobToB64(blob) {
    return new Promise(function (res, rej) { var r = new FileReader(); r.onloadend = function () { res(String(r.result).split(',')[1]); }; r.onerror = rej; r.readAsDataURL(blob); });
  }
  async function patchImages(bodyStr) {
    var d = db(); if (!d) return bodyStr;
    var recs = await d.getAll();
    var per = (recs || []).filter(function (r) { return r && typeof r.id === 'string' && r.id.indexOf('@') > 0 && r.blob; });
    var body = JSON.parse(bodyStr);
    var imgs = Array.isArray(body.images) ? body.images : [];
    var base = imgs.find(function (x) { return x && (x.label === KINDS.first.label || x.label === KINDS.last.label); }) || {};
    var act = activeMachines(), out = [], i = 0;
    for (var k = 0; k < 2; k++) {
      var kind = k ? 'last' : 'first';
      for (var j = 0; j < MACHINES.length; j++) {
        var m = MACHINES[j];
        if (act.indexOf(m) < 0) continue;
        var r = per.find(function (x) { return x.id === KINDS[kind].imgId + '@' + m; });
        if (!r) continue;
        out.push({
          base64: await blobToB64(r.blob), label: KINDS[kind].label, id: KINDS[kind].imgId + '-' + m + '-' + Date.now() + '-' + (i++),
          imgId: KINDS[kind].imgId, factory: base.factory || body.工場 || FACTORY, machine: base.machine || body.設備 || MACHINE_KEY,
          worker: base.worker || body.Worker_Name || '', date: base.date || body.Date || '', sebanggo: base.sebanggo || body.背番号 || '',
          timestamp: Date.now() + i,
          cycleMachine: m, cycleKind: kind, cycleNo: r.cycleNo == null ? null : r.cycleNo, timeStamp: r.timestamp || null,
          editedBy: r.editedBy || null
        });
      }
    }
    if (!out.length) return bodyStr;   // nothing per machine (old photos only): leave the backend's images
    body.images = imgs.filter(function (x) { return !(x && (x.label === KINDS.first.label || x.label === KINDS.last.label)); }).concat(out);
    return JSON.stringify(body);
  }
  var prevFetch = window.fetch;
  window.fetch = async function (input, init) {
    try {
      var url = (typeof input === 'string') ? input : (input && input.url) || '';
      if (enabled() && /\/submitToDCP(\?|$)/.test(url) && init && String(init.method || '').toUpperCase() === 'POST' && typeof init.body === 'string') {
        init = Object.assign({}, init, { body: await patchImages(init.body) });
      }
    } catch (e) { console.error('[DCP cycle checks] submit patch failed (sending original):', e); }
    return prevFetch.apply(this, arguments.length > 1 ? [input, init] : [input]);
  };

  /* ---------- 画像 tab: one 初物 / 終物 card per machine on a grouped tablet ---------- */
  // The page draws one 初物 and one 終物 card (the last photo taken, whatever machine). On a grouped tablet each
  // section is redrawn after every page render with a card per machine: its own photo (tap = preview, 編集 = retake
  // for that machine), a red "not taken" card that takes it for that machine, or a grey card for a stopped machine.
  var PEN_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
  var CAM_SVG = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" style="stroke:var(--red);" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
  function kindTitle(kind) { return kind === 'first' ? tr('初物チェック', 'First Cycle Check', 'Verificação do 1º ciclo') : tr('終物チェック', 'Last Cycle Check', 'Verificação do último ciclo'); }
  function hhmm(ts) { var d = new Date(ts); return isNaN(d) ? '' : ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  function galleryCard(kind, m, isBlocked) {
    var key = kind + '|' + m, info = have[kind][m], shot = shots[KINDS[kind].imgId + '@' + m];
    if (info && shot) {
      var sub = [info.cycleNo != null ? tr(info.cycleNo + 'サイクル目', 'cycle ' + info.cycleNo, 'ciclo ' + info.cycleNo) : '', hhmm(info.timeStamp)].filter(Boolean).join(' · ');
      return '<div class="gallery-thumb cc-gthumb" data-cc-prev="' + esc(key) + '">' +
        '<span class="cc-gdot ok"></span>' +
        '<button type="button" class="thumb-edit-btn" data-cc-cap="' + esc(key) + '">' + PEN_SVG + ' ' + esc(tr('編集', 'Edit', 'Editar')) + '</button>' +
        '<img src="' + shot.url + '" alt="' + esc(m) + '">' +
        '<span class="thumb-tag cc-gtag"><b>' + esc(m) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span></div>';
    }
    if (isBlocked && noLot().indexOf(m) >= 0) {
      return '<div class="gallery-thumb cc-gblocked cc-gunused" title="' + esc(tr('ロットなし', 'No lot', 'Sem lote')) + '"><b>' + esc(m) + '</b>' +
        '<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/></svg></div>';
    }
    if (isBlocked) {
      return '<div class="gallery-thumb cc-gblocked"><b>' + esc(m) + '</b><small>' + esc(tr('対象外（停止中）', 'Not needed (stopped)', 'Não necessário (parada)')) + '</small></div>';
    }
    return '<div class="gallery-thumb empty cc-gempty" data-cc-cap="' + esc(key) + '">' +
      '<span class="cc-gdot"></span>' + CAM_SVG +
      '<b>' + esc(m) + '</b><small>' + esc(tr('未撮影', 'Not captured', 'Não capturada')) + '</small><small class="cc-gtap">' + esc(tr('タップで撮影', 'Tap to capture', 'Toque para capturar')) + '</small></div>';
  }
  var gallerySig = '';
  function patchGallery() {
    if (!enabled() || !GROUPED) return;
    var g = $('imageGallery'); if (!g) return;
    var b = blocked();
    [['first', 'hatsumono'], ['last', 'atomono']].forEach(function (k) {
      var kind = k[0], anyCard = g.querySelector('[data-capture="' + k[1] + '"]'), sec = anyCard && anyCard.closest('.gallery-section');
      if (!sec) return;
      var row = sec.querySelector('.image-gallery'), head = sec.querySelector('.gallery-section-head');
      var need = MACHINES.filter(function (m) { return b.indexOf(m) < 0; });
      var got = need.filter(function (m) { return done(kind, m); }).length;
      if (row) row.innerHTML = MACHINES.map(function (m) { return galleryCard(kind, m, b.indexOf(m) >= 0); }).join('');
      if (head) {
        var c = head.querySelector('.cc-gcount');
        if (!c) { c = document.createElement('span'); c.className = 'gallery-count cc-gcount'; head.appendChild(c); }
        c.textContent = got + '/' + need.length;
        c.classList.toggle('cc-gdone', got === need.length && need.length > 0);
      }
    });
    g.querySelectorAll('[data-cc-prev]').forEach(function (el) {
      el.onclick = function () {
        var kv = el.getAttribute('data-cc-prev').split('|');
        openView(kv[0], kv[1]);
      };
    });
    g.querySelectorAll('[data-cc-cap]').forEach(function (el) {
      el.onclick = function (ev) { ev.stopPropagation(); var kv = el.getAttribute('data-cc-cap').split('|'); tapCheck(kv[0], kv[1]); };
    });
  }
  function redrawGallery() {
    if (typeof window.renderImageGallery === 'function') { try { window.renderImageGallery(); return; } catch (e) { } }
    patchGallery();
  }
  function watchGallery() {
    var g = $('imageGallery');
    if (!g) return;
    // the page replaces the gallery's children on every render: redo the check sections right after
    new MutationObserver(function () { patchGallery(); }).observe(g, { childList: true });
    var st = document.createElement('style');
    st.textContent =
      '.cc-gdot{position:absolute;top:6px;right:6px;width:12px;height:12px;border-radius:50%;background:var(--red);border:2px solid #fff;z-index:2}' +
      '.cc-gdot.ok{background:var(--brand)}' +
      '.cc-gtag{display:flex;flex-direction:column;align-items:center;line-height:1.25}.cc-gtag b{font-weight:900}.cc-gtag small{font-size:.72rem;font-weight:700;opacity:.9}' +
      '.image-gallery .gallery-thumb.cc-gempty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;border:1px dashed var(--red) !important;background:var(--red-soft) !important;cursor:pointer;color:var(--red);text-align:center;padding:8px}' +
      '.cc-gempty .cc-gtap{font-size:.68rem !important;opacity:.85}' +
      '.cc-gempty b{margin-top:4px;font-weight:900;font-size:.95rem}.cc-gempty small{font-weight:700;font-size:.75rem}' +
      '.image-gallery .gallery-thumb.cc-gblocked{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;border:1px dashed var(--border-strong,#D0D5DD);background:var(--bg-subtle,#F2F4F7);color:var(--text-soft,#98A2B3);text-align:center;padding:8px}' +
      '.cc-gblocked b{font-weight:900;color:var(--text-muted,#667085)}.cc-gblocked small{font-weight:700;font-size:.75rem}' +
      '.gallery-section-head .gallery-count.cc-gcount{background:var(--red-soft);color:var(--red)}.gallery-section-head .gallery-count.cc-gcount.cc-gdone{background:var(--brand-soft,#E7F5EF);color:var(--brand,#1F9D6B)}';
    document.head.appendChild(st);
    patchGallery();
  }

  /* ---------- start ---------- */
  function start() {
    injectStyles(); guardButtons();
    if (!enabled()) { setTimeout(start, 3000); return; }   // the setsubiDB machine type may arrive a moment later
    injectStyles(); wrapDbPut(); watchGallery();
    // a capture started from the normal buttons on a single-machine tablet belongs to that machine
    ['first', 'last'].forEach(function (kind) {
      var b = $(KINDS[kind].btn);
      if (b) b.addEventListener('click', function () { if (!pending || pending.kind !== kind) pending = GROUPED ? null : { kind: kind, machine: MACHINES[0] }; }, true);
    });
    refreshHave().then(function () { renderButtons(); tick(); });
    document.addEventListener('dcp-nc-poll', function () {
      renderButtons(); tick();
      var sig = blocked().join(',');
      if (sig !== gallerySig) { gallerySig = sig; redrawGallery(); }
    });
    document.addEventListener('dcp-machine-stops', function () { renderButtons(); tick(); redrawGallery(); });
    setInterval(function () { refreshHave().then(function () { renderButtons(); tick(); }); }, 5000);
    window.__dcpCycleChecks = { have: function () { return have; }, due: due, paused: function () { return paused; }, missing: missing, capture: capture,
      noLot: noLot, lotDue: lotDue, lotPaused: function () { return lotPaused; } };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
