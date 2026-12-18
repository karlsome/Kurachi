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
      (+ cycles: the listener readings the count was made from, so kensa can count on while this tablet sleeps)
      pieces = Process Quantity, cutterNG = Total_NG, good = Final Quantity, lots, worker; null at submit / reset.
      Sent only once DCP's scan workflow is complete (Step 3: sent to the machine / トムソンボード), the same point
      where a DCP reload keeps the job. Before that (scanning, or a reload that restarts at Step 1 with the 背番号
      still in the dropdown) kensa is told "nothing running" (+ ended:reset for a run left behind), once, after the
      page has restored its state.
   3. Inline kensa in session for this machine (SSE 'oze_inline' on /sse/factory/<factory>, + the live reply, + a 30 s poll):
      the 検査 checkbox card and the print buttons are hidden, a note 「ラベルは検査が印刷します」 takes the print
      button's place, and printLabel() refuses (the kensa tablet prints, P5). Back to normal when no kensa session
      exists any more.
   4. P5: 検査 checkbox ON + 検査者 (no inline kensa) -> the box gets a kensa stage and the label 検査済 / 再検査待ち.
   5. P6 teleport + DCP kensa (OZE only):
      - kensa tablet 「切断者に引き継ぐ」, or 「検査の続きから再開」 here when it has stopped (stale) -> server writes kensa's
        partial record; the 'handover' in the oze_inline view turns 検査 ON here (inspector = toWorker or the operator,
        start time = now), adds kensa's boxes to this run (not re-boxed, not reprintable here) and its NG (not boxable).
      - Kensa defects = the 不良管理 kensa list as tiles (counter-1..12 hidden and left at 0, so Total_NG stays the
        press NG); sent as Oze_Kensa in the press payload -> /submitToDCP writes Defects, Kensa_Type teleport|dcp and
        Process_Quantity = run good - what inline kensa already recorded for this run (server side).
      - Pair pages: the 検査 card is shown too (the page hides it on grouped machines).
   6. Hand-over both ways (2026-12-08):
      - The defects kensa records of this run already hold (server runTaken, sent with the hand-over) show in the tiles:
        tile = carried + counted here, − only takes back what was counted here. The record still holds only this
        tablet's own defects (one record per inspector).
      - 「検査タブレットに戻す」 on the Kensa tab: POST /api/oze-kensa/handback saves this tablet's part as its own kensaDB
        record now, 検査 goes off here, and the next kensa session on this machine continues the run after it.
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
  // submit / reset clear the run: tell kensa the run ended (and why), and do not re-create it for the same item.
  // A successful /submitToDCP for this run (in the last 2 min) = 'submit'; anything else (Reset button, new item) = 'reset'.
  var lastSubmitOkAt = 0;
  var fetchBefore = window.fetch;
  window.fetch = function (input, init) {
    var p = fetchBefore.apply(this, arguments);
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (/\/submitToDCP(\?|$)/.test(url) && init && String(init.method || '').toUpperCase() === 'POST') {
        p.then(function (r) { if (r && r.ok) lastSubmitOkAt = Date.now(); }).catch(function () { });
      }
    } catch (e) { }
    return p;
  };
  var origClear = window.clearOzeRun;
  window.clearOzeRun = function () {
    var run = readRun(), seb = sebanggo() || (run && run.背番号) || '';
    // the submit must belong to this run (after it started) and be recent; used once
    var started = run && run.startedAt ? Date.parse(run.startedAt) || 0 : 0;
    var submitted = lastSubmitOkAt > 0 && lastSubmitOkAt >= started && Date.now() - lastSubmitOkAt < 120000;
    var ended = run && run.runId ? { reason: submitted ? 'submit' : 'reset', runId: run.runId } : null;
    if (ended) lastSubmitOkAt = 0;
    if (typeof origClear === 'function') origClear.apply(this, arguments);
    try { if (seb) localStorage.setItem(SUPPRESS_KEY(), seb); } catch (e) { }
    try { localStorage.removeItem(DK_KEY()); } catch (e) { }
    renderDefects();
    lastSent = ''; sendLive(null, ended);
  };
  // Run_ID (+ the inline kensa seen in this run) in every press record
  var origPayload = window.getOzeRunPayload;
  window.getOzeRunPayload = function () {
    var out = typeof origPayload === 'function' ? (origPayload.apply(this, arguments) || {}) : {};
    var run = readRun();
    if (run && run.runId && !out.Run_ID) out.Run_ID = run.runId;
    if (run && run.runId && run.inlineKensa) out.Inline_Kensa = run.inlineKensa;
    if (run && run.runId && kensaOn() && K.dyn) {
      var st = dkState();
      out.Oze_Kensa = { runId: run.runId, defects: dkPayload(), corrections: dkCorrections(), handover: st.handover || null };
    }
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
  // scan finished (Step 3 done): only then does the product count as running for kensa
  function scanDone() { try { return typeof window.isScanWorkflowComplete !== 'function' || window.isScanWorkflowComplete(); } catch (e) { return true; } }
  function buildLive() {
    if (!scanDone()) return null;
    var run = ensureRun();
    if (!run) return null;
    var pieces = int(($('ProcessQuantity') || {}).value), ng = int(($('Total_NG') || {}).value), good = int(($('total') || {}).value);
    var live = { runId: run.runId, 背番号: run.背番号, 品番: hinban(), worker: ($('Machine Operator') || {}).value || '',
      pieces: pieces, cutterNG: ng, good: good, source: liveSource(pieces), lots: lots() };
    // listener readings behind this count (DCP interactive OZE.js): kensa counts on from them while this tablet sleeps
    var basis = window.DCPNC && window.DCPNC.liveBasis;
    // machines without a live count (miniPC broken / off): kensa says the count comes with DCP's typed shots
    try { var man = window.DCPNC && typeof window.DCPNC.manualMachines === 'function' ? window.DCPNC.manualMachines() : []; if (man.length) live.manual = man; } catch (e) { }
    if (live.source === 'listener' && Array.isArray(basis) && basis.length) live.cycles = basis.map(function (b) { return { machine: b.machine, total: b.total, pc: b.pc, ip: b.ip, port: b.port }; });
    // spare added here that no DCP label used: the inline kensa takes it into its next label (handed ones stay listed,
    // so kensa can tell "handed to kensa" from "removed here")
    var sp = (Array.isArray(run.spare) ? run.spare : []).filter(function (x) { return x && x.id && int(x.pieces) > 0 && (!x.used || x.toKensa); });
    if (sp.length) live.spare = sp.map(function (x) { return { id: x.id, pieces: int(x.pieces), lotNumber: x.lotNumber || '', prodDate: x.prodDate || null, sourceBoxId: x.sourceBoxId || null, worker: x.worker || '', at: x.at || '' }; });
    return live;
  }
  var lastSent = '', lastSentAt = 0, sending = false;
  function sendLive(live, ended) {
    if (!fetchNative) return;
    var key = JSON.stringify(live);
    lastSent = key; lastSentAt = Date.now();
    sending = true;
    var body = { factory: FACTORY, machines: UNIT, live: live };
    if (!live && ended) body.ended = ended;
    post('/api/oze-kensa/live', body)
      .then(function (v) { if (v) applyView(v); })
      .catch(function () { lastSent = ''; })               // retry on the next tick
      .then(function () { sending = false; });
  }
  var readyAt = 0;      // the backend restores the dropdown / step ~2 s after load: decide nothing before that
  function tick() {
    if (sending || !readyAt || Date.now() < readyAt) return;
    // a new scan has started (Step 0-3 not done): the "do not re-create" block from the last submit / reset is over,
    // so finishing Step 3 again for the SAME 背番号 starts a new run (2026-12-15: OZNC10 reset 4PM, rescanned 4PM ->
    // no run ever, kensa stuck on "waiting for the cutter")
    if (!scanDone()) { try { localStorage.removeItem(SUPPRESS_KEY()); } catch (e) { } }
    var live = buildLive();
    if (!live) {
      // also right after a load (lastSent ''): the server may still hold a run this page no longer has
      if (lastSent !== 'null') {
        var run = readRun();
        sendLive(null, run && run.runId && !scanDone() ? { reason: 'reset', runId: run.runId } : null);
      }
      return;
    }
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
      '#ozeInlineKensaNote .ik-ico { display:flex; } #ozeInlineKensaNote .ik-ico svg { width:26px; height:26px; stroke:currentColor; stroke-width:1.8; fill:none; stroke-linecap:round; stroke-linejoin:round; }' +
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
    note.innerHTML = '<span class="ik-ico"><svg viewBox="0 0 24 24">' + (k.stale
      ? '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>'
      : '<path d="M9 3h6"/><path d="M10 3v6L5 18a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3L14 9V3"/>') + '</svg></span><span>' +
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
      if (!on && K._wasActive && Date.now() - (K._handoverAt || 0) > 10000) toast(tr('検査タブレットが終了しました。ラベル印刷はこのタブレットに戻りました。', 'The kensa tablet ended. Label printing is back on this tablet.'));
      if (on) K._wasActive = true;
    }
    renderNote();
  }
  function applyView(v) {
    if (!v || v.type !== 'oze_inline' || v.unit !== UNIT) return;
    K.view = v;
    // the server lost our live count (Render restart / deploy) or holds an old one: send it again on the next tick,
    // not after 30 s (meanwhile the kensa tablet would think this run had ended)
    if (lastSent && lastSent !== 'null' && (!v.live || !v.live.runId || v.live.runId !== (readRun() || {}).runId)) lastSent = '';
    if (v.handover && !v.kensa) applyHandover(v.handover);
    syncSpareWithKensa(v);
    setActive(!!v.kensa);                    // open session (fresh or stale) = kensa owns printing
    renderResume();
    renderDefects();                         // the give-back button follows the kensa session
  }
  // DCP spare <-> inline kensa: kensa lists the spare it took in its snapshot (dcpSpare [{id, boxId, printed}]).
  // Taken -> 「→ 検査」 here (used, so no DCP label and no leftover warning at submit; boxId = kensa's box once printed).
  // No open kensa session any more (ended / handed over) or kensa dropped it, before it went into a kensa label
  // -> back to waiting here, so DCP's next label (or its submit check) sees it again.
  function syncSpareWithKensa(v) {
    var run = readRun();
    if (!run || !run.runId || !Array.isArray(run.spare) || !run.spare.length) return;
    var k = v.kensa, snap = k && k.snapshot;
    if (k && (!snap || snap.runId !== run.runId)) return;          // kensa is on another run (or has not said yet): leave it
    var taken = {};
    ((snap && snap.dcpSpare) || []).forEach(function (x) { if (x && x.id) taken[x.id] = x; });
    var changed = false;
    run.spare.forEach(function (s) {
      if (!s || !s.id) return;
      var t = taken[s.id];
      if (t && (!s.used || s.toKensa)) {
        var box = t.printed ? (t.boxId || null) : null;
        if (!s.toKensa || !s.used || (s.kensaPrinted || false) !== !!t.printed || (s.boxId || null) !== box) {
          s.used = true; s.toKensa = true; s.kensaPrinted = !!t.printed; s.boxId = box; changed = true;
        }
      } else if (!t && s.toKensa && !s.kensaPrinted) {
        s.used = false; s.toKensa = false; s.boxId = null; delete s.kensaPrinted; changed = true;
      }
    });
    if (!changed) return;
    try { localStorage.setItem(RUN_KEY(), JSON.stringify(run)); } catch (e) { }
    try { if (typeof window.ozeRefreshSpareField === 'function') window.ozeRefreshSpareField(); } catch (e) { }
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
  // Templates with a "mark" text field: 再検査待ち prints large there (sample6 on the black bar, SRS3 in the SRS cell)
  var MARK_FIELD_TEMPLATES = ['sample6.lbx', 'SRS3.lbx'];
  function markToSetsubi(query) {
    var m = /(?:^|&)text_mark=([^&]*)/.exec(query || '');
    if (!m) return query;
    var mark = ''; try { mark = decodeURIComponent(m[1]); } catch (e) { mark = m[1]; }
    query = query.replace(/(^|&)text_mark(box)?=[^&]*/g, '').replace(/^&/, '');
    if (!mark) return query;
    return query.replace(/(^|&)text_setsubi=([^&]*)/, function (all, pre, v) {
      var name = ''; try { name = decodeURIComponent(v); } catch (e) { name = v; }
      if (name.indexOf(mark) === 0) return all;
      return pre + 'text_setsubi=' + encodeURIComponent(mark + (name ? ' ' + name : ''));
    });
  }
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
  // 保留品 on the DCP print dialog: only when DCP's own 検査 does the inspection (no inline kensa tablet active)
  window.ozeDcpKensaCanHold = function () { return !K.active && kensaOn() && inspectors().length > 0; };
  function dcpStage(body) {
    if (K.active || !kensaOn()) return null;
    var w = inspectors(); if (!w.length) return null;
    var run = body.runId || 'norun';
    var q = int(body.qtyLabel);
    if (body.holdInfo) {   // 保留品: no NG in it (NG since the last box stays for the next normal box), not good either
      var hi = body.holdInfo;
      return { stageUid: 'kst-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), process: 'kensa', kind: 'dcp',
        workers: w, sessionId: ('dcp-' + run).slice(0, 64), machine: UNIT, qtyIn: q, ngTotal: 0, defects: [], qtyOut: q,
        hold: true, holdReason: hi.reason, holdReasonText: hi.reasonText || '', holdNote: hi.note || '' };
    }
    var st = dkState(), since = [], prev = st.ngAtLastBox || {};
    dkPayload().forEach(function (d) { var c = d.count - int(prev[d.id]); if (c > 0) since.push({ id: d.id, jp: d.jp, en: d.en, count: c }); });
    var ngBox = since.reduce(function (n, d) { return n + d.count; }, 0);
    st.ngAtLastBox = {}; dkPayload().forEach(function (d) { st.ngAtLastBox[d.id] = d.count; }); dkSave(st);
    return { stageUid: 'kst-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), process: 'kensa', kind: 'dcp',
      workers: w, sessionId: ('dcp-' + run).slice(0, 64), machine: UNIT, qtyIn: q + ngBox, ngTotal: ngBox, defects: since, qtyOut: q };
  }
  function wrapPrintPath() {
    if (typeof window.postOzeBox === 'function' && !window.postOzeBox.__ozeKensa) {
      var origPost = window.postOzeBox;
      var p = async function (body) {
        var st = body && !body.stage ? dcpStage(body) : null;
        if (!st) { var b0 = Object.assign({}, body); delete b0.holdInfo; return origPost.call(this, b0); }
        var send = Object.assign({}, body, { stage: st }); delete send.holdInfo;
        var res = await fetchNative(server() + '/api/oze-boxes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(send),
          signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var doc = await res.json();
        if (!doc || !doc.boxId) throw new Error('no boxId');
        saveMark(doc.boxId, doc.layout === 'saiPending' ? '再検査待ち' : doc.layout === 'final' ? '検査済' : doc.layout === 'hold' ? '保留品' : '');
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
          var fm = /(?:^|&)filename=([^&]*)/.exec(query || '');
          var tplName = ''; try { tplName = fm ? decodeURIComponent(fm[1]) : ''; } catch (e) { }
          if (mark === '再検査待ち' && MARK_FIELD_TEMPLATES.indexOf(tplName) >= 0 && !/(?:^|&)text_mark=/.test(query)) {
            query += '&text_mark=' + encodeURIComponent(mark) + '&text_markbox=%20';   // own field + sign/hanko box
          } else if (mark === '保留品' && MARK_FIELD_TEMPLATES.indexOf(tplName) >= 0 && !/(?:^|&)text_mark=/.test(query)) {
            query += '&text_mark=' + encodeURIComponent(mark);                          // own field, no sign box
          } else if (mark) {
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
    // Smooth Print uses the tablet's own .lbx, which may have no "mark" field: put the mark back in front of the box ID
    if (typeof window.sendSmoothPrint === 'function' && !window.sendSmoothPrint.__ozeKensa) {
      var origSmooth = window.sendSmoothPrint;
      var ss = function (query) { return origSmooth.call(this, markToSetsubi(query)); };
      ss.__ozeKensa = true;
      window.sendSmoothPrint = ss;
      try { sendSmoothPrint = ss; } catch (e) { }
    }
  }
  /* ====================================================================== */
  /* 5. P6: DCP kensa defects, teleport, dead tablet, pair pages             */
  /* ====================================================================== */
  // state per run: { runId, counts:{id:n}, handover, appliedAt, ngAtLastBox }
  var DK_KEY = function () { return prefix() + 'ozeKensaDcp'; };
  function dkState() {
    var run = readRun(), st = null;
    try { st = JSON.parse(localStorage.getItem(DK_KEY()) || 'null'); } catch (e) { }
    var rid = run && run.runId || '';
    if (!st || st.runId !== rid) st = { runId: rid, counts: {}, handover: null, appliedAt: 0, ngAtLastBox: {} };
    if (!st.carried) st.carried = {};
    return st;
  }
  function dkSave(st) { try { localStorage.setItem(DK_KEY(), JSON.stringify(st)); } catch (e) { } }
  var dkList = [], dkListFor = '', dkLoading = false;
  function dkPayload() {
    var c = dkState().counts || {};
    return dkList.filter(function (d) { return int(c[d.id]) > 0; }).map(function (d) { return { id: d.id, jp: d.jp, en: d.en, count: int(c[d.id]) }; });
  }
  function dkTotal() { return dkPayload().reduce(function (n, d) { return n + d.count; }, 0); }
  // − on a carried tile below this tablet's own count = counts[id] < 0: a correction of an earlier inspector's record,
  // sent as corrections; the server lowers that defect there. Those pieces are good again (boxable here).
  function rawInt(v) { var n = parseInt(v, 10); return isFinite(n) ? n : 0; }
  function dkCorrections() {
    var c = dkState().counts || {}, names = {};
    dkList.forEach(function (d) { names[d.id] = d; });
    return Object.keys(c).filter(function (id) { return rawInt(c[id]) < 0; }).map(function (id) {
      var d = names[id] || {}; return { id: id, jp: d.jp || id, en: d.en || '', count: -rawInt(c[id]) };
    });
  }
  function dkCorrectionTotal() { return dkCorrections().reduce(function (n, d) { return n + d.count; }, 0); }
  // defects earlier kensa records of this run hold (shown in the tiles, never sent again)
  function dkCarriedTotal() { var c = dkState().carried || {}; return Object.keys(c).reduce(function (n, k) { return n + int(c[k]); }, 0); }
  function carriedFrom(rt) {
    var out = {};
    ((rt && rt.defects) || []).forEach(function (d) { if (d && d.id && int(d.count)) out[d.id] = int(d.count); });
    return out;
  }
  // NG the run's earlier kensa records took (not boxable here)
  function dkTakenNg(st) {
    if (st.takenNg != null) return int(st.takenNg);
    return st.handover ? int(st.handover.ngTaken) : 0;
  }
  function loadDefects() {
    var seb = sebanggo(), model = (($('model') || {}).value || '').trim();
    // 背番号 / 品番 too, so a 品番 with its own 不良管理 setting gets that list
    var parts = [];
    if (model) parts.push('model=' + encodeURIComponent(model));
    if (seb) parts.push('背番号=' + encodeURIComponent(seb));
    if (hinban()) parts.push('品番=' + encodeURIComponent(hinban()));
    var key = parts.join('&');
    if (!key || key === dkListFor || dkLoading || !fetchNative) return;
    dkLoading = true;
    fetchNative(server() + '/resolvedDefectList?process=kensaDB&' + key, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var items = j && Array.isArray(j.items) ? j.items.filter(function (d) { return d && d.id; }) : null;
        if (items && items.length) { dkList = items; dkListFor = key; K.dyn = true; renderDefects(); }
      })
      .catch(function () { })
      .then(function () { dkLoading = false; });
  }
  function counterBlock() { var g = document.querySelector('#kensaCard .kensa-counter-grid'); return g ? g.parentNode : null; }
  function renderDefects() {
    var old = counterBlock();
    if (!old || !K.dyn) return;
    old.style.display = 'none';
    var box = $('ozeKensaDefects');
    if (!box) {
      box = document.createElement('div'); box.id = 'ozeKensaDefects';
      old.parentNode.insertBefore(box, old);
      box.addEventListener('click', function (ev) {
        if (ev.target.closest('#ozeKensaGiveBack')) return;
        var tile = ev.target.closest('[data-dk]'); if (!tile) return;
        if (!kensaOn()) return toast(tr('「検査」にチェックしてください', 'Tick 検査 first'));
        var st = dkState(), id = tile.getAttribute('data-dk'), minus = !!ev.target.closest('.dk-minus');
        st.counts[id] = Math.max(-int((st.carried || {})[id]), rawInt(st.counts[id]) + (minus ? -1 : 1));
        dkSave(st); renderDefects();
      });
    }
    document.body.classList.add('oze-k-dyn');
    var cutterNg = $('Total_NG'), cutterGood = $('total');
    [cutterNg, cutterGood].forEach(function (el) { var g = el && el.closest('.form-group'); if (g) g.classList.add('oze-k-cutterfield'); });
    var st0 = dkState(), c = st0.counts || {}, cc = st0.carried || {}, h = st0.handover, rt = h && h.runTaken;
    var carried = dkCarriedTotal();
    box.innerHTML = '<div class="dk-nums" id="ozeKensaQty">' + qtyCards() + '</div>' +
      '<div class="dk-head"><span>' + esc(tr('検査不良', 'Kensa defects')) + '</span><small>' + esc(tr('タップ = +1', 'tap = +1')) + '</small></div>' +
      (h ? '<div class="dk-ho">' + esc(tr('インライン検査から引き継ぎ', 'Taken over from inline kensa')) + ' · ' +
        esc(tr('検査済み', 'already inspected')) + ' ' + int(rt ? rt.qty : h.qtyTaken) + ' · ' + esc(tr('不良', 'NG')) + ' ' + int(rt ? rt.ng : h.ngTaken) + '</div>'
        : carried ? '<div class="dk-ho">' + esc(tr('前の検査分を含む', 'Includes the earlier kensa parts')) + ' · ' + esc(tr('不良', 'NG')) + ' ' + carried + '</div>' : '') +
      '<div class="dk-grid">' + dkList.map(function (d) {
        var own = rawInt(c[d.id]), n = Math.max(0, own + int(cc[d.id]));
        return '<div class="dk-tile' + (n ? ' on' : '') + '" data-dk="' + esc(d.id) + '">' +
          (n ? '<button type="button" class="dk-minus" aria-label="minus">−</button>' : '') +
          '<div class="dk-n">' + n + '</div><div class="dk-name">' + esc(isJa() ? d.jp : (d.en || d.jp)) + '</div>' +
          (int(cc[d.id]) ? '<div class="dk-from">' + esc(tr('引継', 'carried')) + ' ' + int(cc[d.id]) +
            (own < 0 ? ' ' + esc(tr('(訂正 −', '(fixed −')) + (-own) + ')' : '') + '</div>' : '') + '</div>';
      }).join('') + '</div>' +
      (canGiveBack() ? '<button type="button" id="ozeKensaGiveBack">' + esc(tr('検査タブレットに戻す', 'Give back to the kensa tablet')) +
        '<small>' + esc(tr('ここまでの検査を記録して、続きは検査タブレットで', 'Saves the kensa done here; the kensa tablet continues')) + '</small></button>' : '');
    var gb = $('ozeKensaGiveBack'); if (gb) gb.onclick = giveBack;
  }
  // the same three cards as the kensa tablet, for the whole run: received = the cutter's good so far (Final Quantity),
  // kensa NG = the tiles (carried + here − corrections), good = received − NG
  function kensaNgShown() { return Math.max(0, dkTotal() + dkCarriedTotal() - dkCorrectionTotal()); }
  // 保留品 boxes printed on this tablet in this run: neither good nor NG
  function holdShown() {
    var r = readRun(); if (!r || !Array.isArray(r.prints)) return 0;
    return r.prints.reduce(function (n, p) { return n + (p && p.hold ? int(p.qty) : 0); }, 0);
  }
  function qtyCards() {
    var rec = int(($('total') || {}).value), ng = kensaNgShown(), hold = holdShown();
    return '<div class="dk-num"><div class="lbl">' + esc(tr('受入数', 'Received')) + '</div><div class="val">' + rec + '</div></div>' +
      '<div class="dk-num ng"><div class="lbl">' + esc(tr('検査不良', 'Kensa NG')) + '</div><div class="val">' + ng + '</div></div>' +
      '<div class="dk-num good"><div class="lbl">' + esc(tr('良品', 'Good')) + '</div><div class="val">' + Math.max(0, rec - ng - hold) + '</div>' +
      (hold ? '<div style="font-size:12px;font-weight:700;color:#6B21A8;margin-top:2px;">' + esc(tr('保留品 ', 'On hold ')) + hold + '</div>' : '') + '</div>';
  }
  // NG can never be more than the pieces: kensa NG (tiles) > cutter good + all spare of this run (boxed or waiting) -> stop
  function ngOverInfo() {
    if (!kensaOn() || !K.dyn) return null;
    var run = readRun() || {}, sp = (run.spare || []).filter(function (x) { return x && int(x.pieces) > 0; })
      .reduce(function (n, x) { return n + int(x.pieces); }, 0);
    var rec = int(($('total') || {}).value), ng = kensaNgShown();
    return ng > rec + sp ? { ng: ng, have: rec + sp, spare: sp } : null;
  }
  async function blockNgOver() {
    var o = ngOverInfo(); if (!o) return false;
    var html = esc(tr('不良 ' + o.ng + ' 個に対して、受入は ' + o.have + ' 個です（予備 ' + o.spare + ' 個を含む）。不良が受入より多いことはありえません。予備を使った場合は予備を入力してください。そうでなければ不良の数を直してください。',
      'NG ' + o.ng + ' pcs but only ' + o.have + ' pcs received (incl. ' + o.spare + ' spare). There cannot be more NG than pieces. If spare was used, enter it; otherwise correct the defect counts.'));
    if (typeof window.ozeDialog === 'function') await window.ozeDialog(tr('検査不良が受入数より多いです', 'Kensa NG is larger than received'), html, [{ label: tr('戻る', 'Back'), value: 'back', kind: 'primary' }]);
    else toast(tr('検査不良が受入数より多いです', 'Kensa NG is larger than received'));
    return true;
  }
  // DCP submit: the page asks ozeCheckBoxesBeforeSubmit() before sending; the NG check goes first
  function wrapSubmitCheck() {
    if (typeof window.ozeCheckBoxesBeforeSubmit !== 'function' || window.ozeCheckBoxesBeforeSubmit.__ozeKensa) return;
    var orig = window.ozeCheckBoxesBeforeSubmit;
    var w = async function () {
      if (await blockNgOver()) return false;
      return orig.apply(this, arguments);
    };
    w.__ozeKensa = true;
    window.ozeCheckBoxesBeforeSubmit = w;
  }
  function updateQty() { var q = $('ozeKensaQty'); if (q && K.dyn) { var h = qtyCards(); if (q.innerHTML !== h) q.innerHTML = h; } }
  // good pieces still to box = cutter good - kensa NG (here + taken over); used by the box dialog and the submit check
  function wrapGood() {
    if (typeof window.ozeGoodNow !== 'function' || window.ozeGoodNow.__ozeKensa) return;
    var orig = window.ozeGoodNow;
    var g = function () {
      var n = orig.apply(this, arguments), st = dkState();
      var ng = (kensaOn() && K.dyn ? dkTotal() - dkCorrectionTotal() : 0) + dkTakenNg(st);
      return Math.max(0, n - ng);
    };
    g.__ozeKensa = true;
    window.ozeGoodNow = g;
    try { ozeGoodNow = g; } catch (e) { }
  }
  function hhmm() { var d = new Date(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
  // the server's handover for this unit -> 検査 ON here, kensa's boxes join this run
  function applyHandover(h) {
    var run = ensureRun();
    if (!h || !h.at || !run) return;
    if (h.runId && h.runId !== run.runId) return;
    var st = dkState();
    if (st.appliedAt === h.at) return;
    st.handover = h; st.appliedAt = h.at;
    if (h.runTaken) { st.carried = carriedFrom(h.runTaken); st.takenNg = int(h.runTaken.ng); }
    else { delete st.takenNg; }
    dkSave(st);
    try {
      var r = readRun() || run;
      r.prints = r.prints || []; r.boxIds = r.boxIds || [];
      (h.boxes || []).forEach(function (b) {
        if (!b.boxId || r.boxIds.indexOf(b.boxId) >= 0) return;
        r.boxIds.push(b.boxId);
        r.prints.push({ boxId: b.boxId, qty: int(b.qty), full: null, partial: false, sparePieces: 0, at: new Date(h.at).toISOString(), query: null, byKensa: true });
      });
      r.lastQuery = null;                                // the last print is kensa's: not reprintable from here
      r.goodAtLastPrint = r.prints.reduce(function (n, p) { return n + Math.max(0, int(p.qty) - int(p.sparePieces)); }, 0);
      localStorage.setItem(RUN_KEY(), JSON.stringify(r));
    } catch (e) { console.warn('[DCP OZE kensa] handover boxes not added', e); }
    var cb = $('enable-inputs'), name = $('Kensa Name'), ks = $('KStart Time');
    if (name && h.toWorker) name.value = h.toWorker;
    if (ks && (!ks.value || !cb || !cb.checked)) ks.value = hhmm();
    [$('kensaCard'), $('kensaTabBtn')].forEach(function (el) { if (el) el.classList.remove('oze-k-hide'); });
    if (cb && !cb.checked) {
      cb.checked = true;
      try { if (typeof window.toggleInputs === 'function') window.toggleInputs(); } catch (e) { console.warn(e); }
    }
    fixPair(); renderDefects(); loadDefects();
    K._handoverAt = Date.now();
    toast(tr('検査を引き継ぎました。残りはこのタブレットで検査してください。', 'Kensa handed over: inspect the rest on this tablet.'));
  }
  // 「検査タブレットに戻す」: this tablet's kensa part becomes its own record, the kensa tablet continues the run
  function canGiveBack() {
    var run = readRun();
    return !!(kensaOn() && K.dyn && !K.active && run && run.runId && scanDone() && !(K.view && K.view.kensa));
  }
  function jstDate() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
  var givingBack = false;
  async function giveBack() {
    if (givingBack || !canGiveBack()) return;
    if (await blockNgOver()) return;
    var w = inspectors();
    if (!w.length) return toast(tr('検査者を入力してください', 'Enter the inspector first'));
    var run = readRun(), st = dkState();
    var unboxed = 0;
    try { if (typeof window.ozeBoxedPieces === 'function' || typeof ozeBoxedPieces === 'function') unboxed = Math.max(0, window.ozeGoodNow() - ozeBoxedPieces(run)); } catch (e) { }
    var html = esc(tr('このタブレットの検査分を記録して、検査を検査タブレットに戻します。', 'The kensa done on this tablet is saved, and kensa goes back to the kensa tablet.')) +
      '<br><br>' + esc(tr('検査者', 'Inspector')) + ': <b>' + esc(w.join(', ')) + '</b><br>' +
      esc(tr('このタブレットの不良', 'NG on this tablet')) + ' <b>' + dkTotal() + '</b>' +
      (unboxed ? ' · ' + esc(tr('箱に入っていない良品', 'Good not boxed')) + ' <b>' + unboxed + '</b> (' + esc(tr('検査タブレットが箱に入れます', 'the kensa tablet boxes them')) + ')' : '');
    var go = typeof window.ozeDialog === 'function'
      ? await window.ozeDialog(tr('検査タブレットに戻しますか？', 'Give kensa back to the kensa tablet?'), html,
        [{ label: tr('戻す', 'Give back'), value: 'go', kind: 'primary' }, { label: tr('キャンセル', 'Cancel'), value: 'no', kind: 'plain' }])
      : 'go';
    if (go !== 'go') return;
    if (!st.giveBackUid) { st.giveBackUid = 'gb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); dkSave(st); }
    var seen = {}, lotList = lots().map(function (l) { return l.lotNumber; }).filter(function (v) { if (!v || seen[v]) return false; seen[v] = 1; return true; });
    var body = {
      factory: FACTORY, machines: UNIT, runId: run.runId, submitUid: st.giveBackUid,
      goodNow: int(($('total') || {}).value), unboxed: unboxed,
      handover: st.handover ? { kensaRecordId: st.handover.kensaRecordId, by: st.handover.by, at: st.handover.at } : null,
      record: {
        品番: hinban() || sebanggo(), 背番号: sebanggo(), モデル: (($('model') || {}).value || '').trim(), Worker_Name: w.join(', '),
        Date: jstDate(), Time_start: (($('KStart Time') || {}).value || '').trim() || hhmm(), Time_end: hhmm(),
        Defects: dkPayload(), Carried_Corrections: dkCorrections(), 製造ロット: jstDate().replace(/-/g, ''), 材料ロット: lotList.join(','), Comment: ''   // 製造ロット = cutting date (yyyymmdd); material lots separately
      }
    };
    givingBack = true;
    try {
      var res = await fetchNative(server() + '/api/oze-kensa/handback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      var j = await res.json().catch(function () { return {}; });
      if (res.ok && j.handback) {
        var ns = dkState();
        ns.counts = {}; ns.ngAtLastBox = {}; ns.handover = null; delete ns.giveBackUid;
        ns.carried = carriedFrom(j.handback.runTaken); ns.takenNg = int(j.handback.runTaken && j.handback.runTaken.ng);
        ns.gaveBackAt = j.handback.at;
        dkSave(ns);
        var cb = $('enable-inputs');
        if (cb && cb.checked) {
          cb.checked = false;
          try { if (typeof window.toggleInputs === 'function') window.toggleInputs(); } catch (e) { console.warn(e); }
        }
        fixPair(); renderDefects();
        toast(tr('検査を検査タブレットに戻しました。検査タブレットで検査を始めてください。', 'Kensa is back on the kensa tablet: start kensa there.'));
        poll();
        return;
      }
      if (res.status === 409 && j.conflict === 'active') toast(tr('検査タブレットはもう検査中です', 'A kensa tablet is already inspecting'));
      else if (res.status === 409 && j.runChanged) toast(tr('切断機は別の品番です', 'The cutter is on another run'));
      else toast(tr('戻せませんでした: ', 'Could not give back: ') + (j.error || res.status));
    } catch (e) { toast(tr('戻せませんでした (通信エラー)', 'Could not give back (network error)')); }
    finally { givingBack = false; }
  }
  // 「検査の続きから再開」: the kensa tablet stopped (stale) -> the server closes it from its last snapshot
  function ensureResume() {
    var b = $('ozeKensaResume');
    if (b) return b;
    b = document.createElement('button');
    b.id = 'ozeKensaResume'; b.type = 'button';
    b.addEventListener('click', resumeDead);
    document.body.appendChild(b);
    return b;
  }
  function renderResume() {
    var b = ensureResume(), k = K.view && K.view.kensa;
    var on = !!(k && k.stale);
    b.style.display = on ? '' : 'none';
    if (on) b.innerHTML = '▶ ' + esc(tr('検査の続きから再開', 'Continue where kensa left off')) +
      '<small>' + esc(tr('検査タブレットが止まっています', 'The kensa tablet has stopped')) + ((k.workers || []).length ? ' · ' + esc(k.workers.join(', ')) : '') + '</small>';
  }
  async function resumeDead() {
    var k = K.view && K.view.kensa; if (!k) return;
    var s = k.snapshot || {};
    var html = esc(tr('検査タブレットの最後の記録で検査を締めて、残りをこのタブレットで検査します。', 'Kensa is closed with the kensa tablet\'s last saved state; inspect the rest on this tablet.')) +
      '<br><br>' + esc(tr('検査者', 'Inspector')) + ': <b>' + esc((k.workers || []).join(', ')) + '</b><br>' +
      esc(tr('受入', 'Received')) + ' <b>' + int(s.received) + '</b> · ' + esc(tr('不良', 'NG')) + ' <b>' + int(s.ngTotal) + '</b>';
    var go = typeof window.ozeDialog === 'function'
      ? await window.ozeDialog(tr('検査の続きから再開しますか？', 'Continue where kensa left off?'), html,
        [{ label: tr('再開する', 'Continue'), value: 'go', kind: 'primary' }, { label: tr('キャンセル', 'Cancel'), value: 'no', kind: 'plain' }])
      : 'go';
    if (go !== 'go') return;
    try {
      var res = await fetchNative(server() + '/api/oze-kensa/handover', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ by: 'deadTablet', factory: FACTORY, machines: UNIT, toWorker: (($('Machine Operator') || {}).value || '').trim() }) });
      var j = await res.json().catch(function () { return {}; });
      if (res.ok && j.handover) { applyView(Object.assign({}, K.view, { kensa: null, handover: j.handover })); poll(); return; }
      if (res.status === 409 && j.ageMs != null) return toast(tr('検査タブレットはまだ動いています', 'The kensa tablet is still running'));
      toast(tr('再開できませんでした: ', 'Could not continue: ') + (j.error || res.status));
      poll();
    } catch (e) { toast(tr('再開できませんでした (通信エラー)', 'Could not continue (network error)')); }
  }
  // pair pages: the page hides the 検査 card on grouped machines; OZE shows it (same placement as a single machine)
  function fixPair() {
    var grouped = false;
    try { grouped = typeof isGroupedMachinePage !== 'undefined' && !!isGroupedMachinePage; } catch (e) { }
    if (!grouped) return;
    var card = $('kensaCard'), tab = $('kensaTabBtn'), panel = $('panel-kensa'), prod = $('panel-2'), home = $('kensaCardHome'), cb = $('enable-inputs'), f = $('kensa-fields-container');
    if (!card || !tab || !panel || !prod) return;
    if (card.style.display === 'none') card.style.display = '';
    var on = !!(cb && cb.checked);
    if (f) f.style.display = on ? 'flex' : 'none';
    if (on) { if (card.parentElement !== panel) panel.insertBefore(card, panel.firstChild); tab.style.display = ''; }
    else { if (home && card.parentElement !== prod) prod.insertBefore(card, home); tab.style.display = 'none'; }
  }
  function p6Css() {
    var st = document.createElement('style');
    st.textContent =
      '#ozeKensaResume { position:fixed; left:50%; bottom:18px; transform:translateX(-50%); z-index:9000; border:0; border-radius:16px;' +
      ' background:#e0900e; color:#fff; font-weight:900; font-size:1.15rem; padding:14px 26px; box-shadow:0 8px 24px rgba(0,0,0,.25); text-align:center; }' +
      '#ozeKensaResume small { display:block; font-weight:700; font-size:.78rem; opacity:.9; }' +
      '#ozeKensaDefects { margin-top:10px; }' +
      '#ozeKensaDefects .dk-nums { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:14px; }' +
      '#ozeKensaDefects .dk-num { border-radius:12px; padding:12px 10px; background:#fff; border:1px solid #e4e7ec; text-align:center; }' +
      '#ozeKensaDefects .dk-num .lbl { font-size:.8rem; font-weight:800; color:#667085; }' +
      '#ozeKensaDefects .dk-num .val { font-size:2.2rem; font-weight:900; line-height:1.15; font-variant-numeric:tabular-nums; color:#101828; }' +
      '#ozeKensaDefects .dk-num.ng { background:#FDECEC; border-color:#f4c7c9; } #ozeKensaDefects .dk-num.ng .val { color:#E5484D; }' +
      '#ozeKensaDefects .dk-num.good { background:#E7F5EF; border-color:#bfe6d4; } #ozeKensaDefects .dk-num.good .val { color:#12805c; }' +
      '#ozeKensaDefects .dk-head { display:flex; align-items:baseline; gap:8px; font-weight:800; margin-bottom:8px; }' +
      '#ozeKensaDefects .dk-head small { font-weight:700; color:#98a2b3; font-size:.8rem; }' +
      '#ozeKensaDefects .dk-ho { background:#E7F5EF; color:#136b49; border-radius:10px; padding:8px 10px; font-weight:800; font-size:.85rem; margin-bottom:8px; }' +
      '#ozeKensaDefects .dk-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(140px,1fr)); gap:10px; }' +
      '#ozeKensaDefects .dk-tile { position:relative; min-height:104px; border-radius:12px; border:1.5px solid #F4C9CB; background:#FFF8F8; cursor:pointer; user-select:none;' +
      ' display:flex; flex-direction:column; align-items:center; justify-content:center; gap:4px; padding:10px 10px 12px; text-align:center; box-shadow:0 1px 2px rgba(229,72,77,.08); }' +
      '#ozeKensaDefects .dk-tile:active { transform:scale(.97); background:#FDE7E8; }' +
      '#ozeKensaDefects .dk-tile.on { border-color:#E5484D; background:#FDECEC; box-shadow:0 2px 8px rgba(229,72,77,.18); }' +
      '#ozeKensaDefects .dk-n { font-size:1.7rem; font-weight:900; line-height:1.1; color:#EBA9AC; font-variant-numeric:tabular-nums; }' +
      '#ozeKensaDefects .dk-tile.on .dk-n { color:#E5484D; }' +
      '#ozeKensaDefects .dk-name { font-size:.9rem; font-weight:800; line-height:1.25; color:#7A2E31; overflow-wrap:anywhere; max-width:100%; }' +
      '#ozeKensaDefects .dk-tile.on .dk-name { color:#B42318; }' +
      '#ozeKensaDefects .dk-from { font-size:.72rem; font-weight:800; color:#8a5a06; }' +
      '#ozeKensaDefects .dk-minus { position:absolute; top:6px; right:6px; width:30px; height:30px; border-radius:8px; border:1px solid #F4C9CB; background:#fff;' +
      ' font-size:1.1rem; font-weight:900; color:#E5484D; line-height:1; padding:0; }' +
      '#ozeKensaGiveBack { display:block; width:100%; margin-top:12px; border:1.5px solid #e0900e; border-radius:14px; background:#FBF0DC;' +
      ' color:#8a5a06; font-weight:900; font-size:1.05rem; padding:12px 14px; text-align:center; }' +
      '#ozeKensaGiveBack small { display:block; font-weight:700; font-size:.78rem; }' +
      '.oze-k-dyn .oze-k-cutterfield { display:none !important; }';
    document.head.appendChild(st);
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
    injectCss(); p6Css(); guardPrint(); wrapPrintPath(); wrapGood(); wrapSubmitCheck();
    poll(); startSse();
    setInterval(tick, 2000);
    setInterval(function () { if (!K.active) fixPair(); loadDefects(); updateQty(); }, 2000);
    var cb = $('enable-inputs');
    if (cb) cb.addEventListener('change', function () { setTimeout(function () { fixPair(); renderDefects(); }, 0); });
    setTimeout(function () { fixPair(); loadDefects(); }, 800);
    setInterval(poll, 30000);
    readyAt = Date.now() + 3000;
    setTimeout(tick, 3100);
  }
  K.tick = tick; K.applyView = applyView; K.ensureRun = ensureRun; K.dkState = dkState; K.renderDefects = renderDefects; K.fixPair = fixPair;
  if (document.readyState === 'complete') init(); else window.addEventListener('load', init);
})();
