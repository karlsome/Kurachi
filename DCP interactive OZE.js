/* ============================================================================
   DCP interactive OZE add-on (non-SCNA AOL cutters: OZNC.. and NCC01)
   Loaded by "DCP interactive.html" AFTER "DCP interactive backend.js", only when the page is not
   ?filter=SCNA. It does nothing unless one of the page's machines is an AOL cutter.
   The backend and the SCNA add-on are not changed by this file; printing is not touched.

   1. Send to machine from JSON (freyaAdmin2 masterDB > item > NC programs, Mongo ncProgramsDB)
      The backend still fires  :5000/request?filename=<背番号>.pce&mode=mass&machine=<m>  (no-cors).
      Here that request is rerouted per machine:
        - /api/nc-programs/resolve picks the machine's own version, else its machine type's program;
        - the listener must announce nc_json_upload_v1 on /state;
        - then ?program_id=<id> is sent with a readable (CORS) reply and a green / red result card;
        - no program, old listener or lookup failure: the original request (old Xiao send) unchanged.
      A red card (not for "machine busy") offers the old Xiao send.
   2. Live cycle count (listener cycles_total, live_cycle_count_v1)
        - reading taken when a lot is added to a machine (the backend's lotsByMachine);
        - the ショット数 keypad of a lot is pre-filled with (reading at the next lot - reading at this lot), still editable;
        - Lot_Details in the submit get countSource / shotsAuto / cyclesTotalStart / cyclesTotalEnd;
        - Process Quantity shows the closed lots + the open lot's cycles x pcPerCycle while running.
   ============================================================================ */
(function () {
  'use strict';

  var AOL_RE = /^(OZNC\d+|NCC01)$/i;
  var factory = '';
  try { factory = new URLSearchParams(location.search).get('filter') || ''; } catch (e) { }
  if (factory === 'SCNA') return;

  function pageMachines() {
    try { if (typeof groupedMachines !== 'undefined' && groupedMachines.length) return groupedMachines.slice(); } catch (e) { }
    try {
      var m = new URLSearchParams(location.search).get('machine') || '';
      return m.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    } catch (e) { return []; }
  }
  var AOL_MACHINES = pageMachines().filter(function (m) { return AOL_RE.test(m); });
  if (!AOL_MACHINES.length) return;

  var NC = window.DCPNC = { machines: AOL_MACHINES, cycleStatus: {} };

  /* ---------- helpers ---------- */
  function prefix() { try { return (typeof uniquePrefix !== 'undefined' && uniquePrefix) ? uniquePrefix : 'dcp-'; } catch (e) { return 'dcp-'; } }
  function lsGet(k, d) { try { var v = localStorage.getItem(prefix() + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(prefix() + k, JSON.stringify(v)); } catch (e) { } }
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function isJa() { try { return (typeof getCurrentLanguage === 'function' ? getCurrentLanguage() : 'ja') === 'ja'; } catch (e) { return true; } }
  function tr(ja, en) { return isJa() ? ja : en; }
  function server() {
    try { if (typeof serverURL !== 'undefined' && serverURL) return serverURL; } catch (e) { }
    return window.serverURL || 'https://kurachi.onrender.com';
  }
  function toast(msg) {
    if (typeof origToast === 'function') origToast(msg, 4000);
    else if (typeof window.showAppToast === 'function') window.showAppToast(msg, 4000);
  }
  function overlay(id, innerHtml) {
    var old = $(id); if (old) old.remove();
    var el = document.createElement('div');
    el.id = id;
    el.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.72);z-index:100200;display:flex;' +
      'align-items:center;justify-content:center;padding:16px;font-family:inherit;';
    el.innerHTML = '<div style="background:#fff;border-radius:16px;max-width:520px;width:100%;max-height:90vh;' +
      'overflow:auto;padding:22px;box-shadow:0 12px 40px rgba(0,0,0,.35);">' + innerHtml + '</div>';
    document.body.appendChild(el);
    return el;
  }
  function btnCss(bg, fg, border) {
    return 'display:block;width:100%;padding:14px;margin-top:10px;border-radius:12px;font-size:1rem;font-weight:700;' +
      'cursor:pointer;background:' + bg + ';color:' + fg + ';border:1.5px solid ' + (border || bg) + ';';
  }

  function listenerIP(machine) {
    try {
      if (typeof groupedMachineIPs !== 'undefined' && groupedMachineIPs[machine]) return groupedMachineIPs[machine];
      var m = ($('process') || {}).value, ip = ($('ipInfo') || {}).value;
      if (m && ip) {
        var ms = m.split(',').map(function (x) { return x.trim(); });
        var ips = ip.split(',').map(function (x) { return x.replace(/"/g, '').trim(); });
        var idx = ms.indexOf(machine);
        if (idx >= 0 && ips[idx]) return ips[idx];
        if (ms.length === 1 && ips[0]) return ips[0];
      }
    } catch (e) { }
    return '';
  }

  var origFetch = window.fetch.bind(window);

  // /state of one machine's listener -> { reachable, auto, total, log, json, ip, port }
  async function fetchListenerState(machine, ipOverride) {
    var ip = ipOverride || listenerIP(machine);
    var none = { reachable: false, auto: false, total: null, log: false, json: false };
    if (!ip) return none;
    var ports = [5000, 8766];
    try { var po = JSON.parse(localStorage.getItem('ncListenerPorts') || '{}'); if (po && po[machine]) ports = [parseInt(po[machine], 10)]; } catch (e) { }
    for (var i = 0; i < ports.length; i++) {
      try {
        var res = await origFetch('http://' + ip + ':' + ports[i] + '/state', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
        if (!res.ok) continue;
        var st = await res.json();
        var caps = Array.isArray(st.capabilities) ? st.capabilities : [];
        var auto = caps.indexOf('live_cycle_count_v1') >= 0 && st.cnc_online === true &&
          typeof st.cycles_total === 'number' && isFinite(st.cycles_total);
        return {
          reachable: true, auto: auto, total: auto ? st.cycles_total : null,
          log: auto && caps.indexOf('cycle_log_v1') >= 0, json: caps.indexOf('nc_json_upload_v1') >= 0,
          checkPause: caps.indexOf('check_pause_v1') >= 0, checkPaused: st.check_pause_active === true,
          maintenanceMode: caps.indexOf('maintenance_mode_v1') >= 0, maintenance: st.maintenance === true,
          masterUnlockAt: st.master_unlock_at || null,
          ip: ip, port: ports[i]
        };
      } catch (e) { /* try the mirror port */ }
    }
    return none;
  }

  /* ====================================================================== */
  /* 1. Send to machine from JSON                                            */
  /* ====================================================================== */

  var NC_RE = /:5000\/request\?/;

  function parseNcUrl(url) {
    try {
      var u = new URL(url, location.href);
      if (u.searchParams.get('program_id') || u.searchParams.get('callStop') != null) return null;
      var machine = u.searchParams.get('machine') || '';
      var f = u.searchParams.get('filename') || '';
      if (!AOL_RE.test(machine) || !f) return null;
      return { u: u, machine: machine, sebanggo: f.replace(/\.pce$/i, '') };
    } catch (e) { return null; }
  }

  async function resolveProgram(sebanggo, machine) {
    try {
      var res = await origFetch(server() + '/api/nc-programs/resolve?sebanggo=' + encodeURIComponent(sebanggo) +
        '&machine=' + encodeURIComponent(machine), { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      var j = await res.json();
      return j && j.program && j.program._id ? j : null;
    } catch (e) { console.warn('[DCP NC] program lookup failed, using the old send:', e); return null; }
  }

  var resultSeq = 0;
  function resultCard(ok, title, detail, onLegacy) {
    var el = overlay('dcpNcResult' + (++resultSeq),
      '<div style="text-align:center;">' +
      '<div style="font-size:3rem;line-height:1;">' + (ok ? '✅' : '❌') + '</div>' +
      '<h3 style="margin:8px 0 4px;font-size:1.25rem;color:' + (ok ? '#047857' : '#B91C1C') + ';">' + esc(title) + '</h3>' +
      '<p style="margin:0;color:#4B5563;font-size:.95rem;word-break:break-word;">' + detail + '</p></div>' +
      '<button type="button" data-ok="1" style="' + btnCss(ok ? '#059669' : '#DC2626', '#fff') + '">OK</button>' +
      (onLegacy ? '<button type="button" data-legacy="1" style="' + btnCss('#F3F4F6', '#374151', '#D1D5DB') + '">' +
        esc(tr('従来の送信', 'Legacy send to machine')) + '</button>' : ''));
    el.addEventListener('click', function (ev) {
      var b = ev.target.closest('button'); if (!b) return;
      el.remove();
      if (b.getAttribute('data-legacy') && onLegacy) onLegacy();
    });
    if (ok) setTimeout(function () { if (el.parentNode) el.remove(); }, 6000);
  }

  // The old request (listener opens <背番号>_<type>.pce in Xiao). Its reply cannot be read (no-cors).
  function legacySend(originalUrl, init) {
    origFetch(originalUrl, Object.assign({}, init || {}, { method: 'GET', mode: 'no-cors' })).catch(function () { });
    toast(tr('従来の方法で送信しました', 'Sent with the legacy method'));
  }

  var inFlight = 0;
  function releaseCooldown(machine) {
    try {
      if (machine && typeof machineSendCooldownEndTime !== 'undefined') machineSendCooldownEndTime[machine] = 0;
      if (inFlight === 0 && typeof sendToMachineCooldownEndTime !== 'undefined') sendToMachineCooldownEndTime = 0;
      if (typeof updateSendToMachineCooldownUI === 'function') updateSendToMachineCooldownUI();
    } catch (e) { }
  }

  // Step 3 send that failed: lock the tabs again (back to Step 3) until a resend works or a legacy send is made
  function failedSend(step3) {
    if (step3 && typeof window.reopenStep3AfterFailedSend === 'function') window.reopenStep3AfterFailedSend();
  }

  async function sendProgram(p, init, resolved) {
    var prog = resolved.program;
    var step3 = typeof window.isRecentStep3Send === 'function' && window.isRecentStep3Send(60000);
    var label = esc(p.machine) + ' · ' + esc(prog.fileName || prog.displayName || '') +
      (resolved.source === 'machine' ? ' <small>(' + esc(tr('この機械専用', 'machine-specific')) + ')</small>' : '');
    var u = new URL(p.u.toString());
    ['filename', 'mode', 'machine'].forEach(function (k) { u.searchParams.delete(k); });
    u.searchParams.set('program_id', prog._id);
    var original = p.u.toString();
    var legacy = function () {
      legacySend(original, init);
      if (step3 && typeof window.completeStep3AfterLegacySend === 'function') window.completeStep3AfterLegacySend();
    };
    try {
      var res = await origFetch(u.toString(), { method: 'GET', mode: 'cors', cache: 'no-store' });
      var body = null;
      try { body = await res.json(); } catch (e) { }
      if (res.ok && body && body.ok && body.upload && body.upload.machine_confirmed === true) {
        resultCard(true, tr('送信完了', 'Sent to machine'), label + '<br>' + esc(body.upload.points) + ' pts');
        return new Response('', { status: 200 });
      }
      var busy = body && (body.status === 'machine_busy' || body.status === 'busy');
      var title = busy ? tr('機械が動作中です', 'Machine is busy')
        : (res.ok && body && body.ok) ? tr('機械の確認が取れませんでした', 'Not confirmed by the machine')
        : tr('送信失敗', 'Send failed');
      failedSend(step3);
      resultCard(false, title, label + '<br>' + esc((body && (body.error || body.failed_step)) || ('HTTP ' + res.status)), busy ? null : legacy);
      return new Response('', { status: 200 });
    } catch (e) {
      failedSend(step3);
      resultCard(false, tr('送信失敗', 'Send failed'), label + '<br>' + esc(tr('ミニPCに接続できません', 'Cannot reach the mini PC')), legacy);
      return new Response('', { status: 200 });
    }
  }

  async function routeNcRequest(p, input, init) {
    var resolved = await resolveProgram(p.sebanggo, p.machine);
    if (!resolved) return origFetch(input, init);              // no program -> old Xiao send
    var st = await fetchListenerState(p.machine, p.u.hostname);
    if (!st.json) {                                             // old listener (or unreachable): old send
      console.warn('[DCP NC] listener of ' + p.machine + ' has no JSON upload; using the old send');
      toast(tr(p.machine + ': 従来の方法で送信しました(確認なし)', p.machine + ': sent with the legacy method (not confirmed)'));
      return origFetch(input, init);
    }
    inFlight++;
    try { return await sendProgram(p, init, resolved); }
    finally { inFlight--; suppressSentUntil = Date.now() + 4000; releaseCooldown(p.machine); }
  }

  /* ====================================================================== */
  /* 2. Live cycle count                                                     */
  /* ====================================================================== */

  var MARKS_KEY = 'ncCycleMarks';   // { machine: [ { lotNumber, ts, start, end, offered, source, at } ] }
  var LOTS_KEY_SUFFIX = 'lotsByMachine';
  var pendingStart = {};             // machine|lot -> promise of the start reading

  function marks() { var m = lsGet(MARKS_KEY, {}); return (m && typeof m === 'object') ? m : {}; }
  function readLots() { var l = lsGet(LOTS_KEY_SUFFIX, {}); return (l && typeof l === 'object') ? l : {}; }
  function findMark(all, machine, lot) {
    var list = all[machine] || [];
    for (var i = list.length - 1; i >= 0; i--) if (list[i].lotNumber === lot) return { list: list, i: i };
    return null;
  }

  // A lot was added to a machine (record pushed by the backend): take the listener reading now.
  function markLotStart(machine, lot, ts) {
    if (!AOL_RE.test(machine)) return;
    var all = marks();
    var list = all[machine] || (all[machine] = []);
    if (list.some(function (x) { return x.lotNumber === lot && x.ts === ts; })) return;
    list.push({ lotNumber: lot, ts: ts, start: null, end: null, offered: null, source: null, at: new Date(ts || Date.now()).toISOString() });
    lsSet(MARKS_KEY, all);
    var key = machine + '|' + lot;
    pendingStart[key] = fetchListenerState(machine).then(function (st) {
      var a = marks(), f = findMark(a, machine, lot);
      if (f && f.list[f.i].start == null && st.auto) { f.list[f.i].start = st.total; lsSet(MARKS_KEY, a); }
      return st.auto ? st.total : null;
    }).catch(function () { return null; }).finally(function () { delete pendingStart[key]; });
  }

  // Watch the backend's lotsByMachine writes: a new open record = a new lot on that machine.
  var lotsKey = function () { return prefix() + LOTS_KEY_SUFFIX; };
  var knownLotTs = {};
  function scanLots(lots) {
    Object.keys(lots || {}).forEach(function (m) {
      (lots[m] || []).forEach(function (r) {
        var k = m + '|' + r.lotNumber + '|' + r.ts;
        if (knownLotTs[k]) return;
        knownLotTs[k] = true;
        if (r.open && r.shots == null) markLotStart(m, r.lotNumber, r.ts);
      });
    });
  }
  function seedKnownLots() {
    var lots = readLots();
    Object.keys(lots).forEach(function (m) { (lots[m] || []).forEach(function (r) { knownLotTs[m + '|' + r.lotNumber + '|' + r.ts] = true; }); });
    // Open lots that never got a mark (page opened before this add-on existed) get one now, healed from the log later.
    var all = marks(), changed = false;
    Object.keys(lots).forEach(function (m) {
      if (!AOL_RE.test(m)) return;
      (lots[m] || []).forEach(function (r) {
        if (!r.open || findMark(all, m, r.lotNumber)) return;
        (all[m] || (all[m] = [])).push({ lotNumber: r.lotNumber, ts: r.ts, start: null, end: null, offered: null, source: null, at: new Date(r.ts || Date.now()).toISOString() });
        changed = true;
      });
    });
    if (changed) lsSet(MARKS_KEY, all);
  }
  var origRemoveItem = Storage.prototype.removeItem;
  Storage.prototype.removeItem = function (k) {
    origRemoveItem.apply(this, arguments);
    try { if (this === window.localStorage && k === lotsKey()) { knownLotTs = {}; lsSet(MARKS_KEY, {}); lsSet('ncCountFrom', null); } } catch (e) { }
  };
  var origSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    origSetItem.apply(this, arguments);
    try {
      if (this === window.localStorage && k === lotsKey()) {
        var parsed = JSON.parse(v || '{}');
        if (!parsed || !Object.keys(parsed).length) { knownLotTs = {}; lsSet(MARKS_KEY, {}); lsSet('ncCountFrom', null); }   // reset / submit
        else scanLots(parsed);
      }
    } catch (e) { }
  };

  async function fetchCycleLog(st, afterN) {
    try {
      var res = await origFetch('http://' + st.ip + ':' + st.port + '/cycles?after=' + afterN, { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (!res.ok) return null;
      var body = await res.json();
      return Array.isArray(body.cycles) ? body.cycles : null;
    } catch (e) { return null; }
  }

  // Missing start readings (listener unreachable when the lot was added) are rebuilt from the timestamped cycle log.
  var healing = {};
  async function healStartReadings(machine, st) {
    if (healing[machine] || !st || !st.auto || !st.log) return;
    var all = marks(), list = all[machine] || [];
    if (!list.some(function (x) { return x.start == null && x.at && !pendingStart[machine + '|' + x.lotNumber]; })) return;
    healing[machine] = true;
    try {
      var log = await fetchCycleLog(st, 0);
      if (!log || !log.length) return;
      log = log.slice().sort(function (a, b) { return a.n - b.n; });
      all = marks(); list = all[machine] || [];
      var changed = false;
      list.forEach(function (mk) {
        if (mk.start != null || !mk.at) return;
        var t = Date.parse(mk.at);
        if (!isFinite(t)) return;
        var before = null;
        for (var i = 0; i < log.length; i++) { if (Date.parse(log[i].ts) <= t) before = log[i]; else break; }
        var start = null;
        if (before) start = before.n;
        else if (log[0].n >= 1 && Date.parse(log[0].ts) > t) start = log[0].n - 1;
        if (start == null || start > st.total) return;
        mk.start = start; mk.healed = true; changed = true;
      });
      if (changed) lsSet(MARKS_KEY, all);
    } catch (e) { console.warn('[DCP NC] start reading backfill skipped:', e); }
    finally { healing[machine] = false; }
  }

  // End reading of a lot: stored end > next lot's start (waits for a reading still on its way) > fresh reading
  async function lotEndReading(machine, lot) {
    var f = findMark(marks(), machine, lot);
    if (!f) return null;
    var p = pendingStart[machine + '|' + lot];
    if (p) await p;
    f = findMark(marks(), machine, lot);
    if (!f || f.list[f.i].start == null) return null;
    var m = f.list[f.i];
    if (m.end != null) return m.end;
    var next = f.list[f.i + 1];
    if (next) {
      var pn = pendingStart[machine + '|' + next.lotNumber];
      if (pn) await pn;
      var f2 = findMark(marks(), machine, next.lotNumber);
      return f2 ? f2.list[f2.i].start : null;
    }
    var st = await fetchListenerState(machine);
    return st.auto ? st.total : null;
  }

  // The backend's ショット数 keypad (#lpModal with #lpDisplay): offer the auto count, keep manual entry.
  function enhanceShotsPrompt() {
    var ov = $('lpModal');
    var card = ov && ov.firstElementChild;
    var disp = card && card.querySelector('#lpDisplay');
    var okBtn = card && card.querySelector('#lpOk');
    if (!disp || !okBtn || card.__ncCount) return;
    card.__ncCount = true;
    var divs = card.querySelectorAll('div');
    var machine = '', lot = '';
    for (var i = 0; i < divs.length; i++) {
      var t = (divs[i].textContent || '').trim();
      if (!machine && t && divs[i].children.length === 0 && !/^Lot:/.test(t)) machine = t;
      var lm = /^Lot:\s*(.+)$/.exec(t);
      if (lm && divs[i].children.length === 0) lot = lm[1].trim();
    }
    if (!machine || !lot || !AOL_RE.test(machine)) return;

    lotEndReading(machine, lot).then(function (end) {
      if (end == null || !document.body.contains(card)) return;
      var f = findMark(marks(), machine, lot);
      if (!f) return;
      var offered = end - f.list[f.i].start;
      if (!(offered >= 0)) return;   // counter went backwards: manual
      // Fill the box with the machine's count; the keypad stays so a legacy / wrong value can be corrected.
      if (disp.value) return;   // the worker already started typing before the reading arrived: leave it
      var keys = card.querySelector('#lpKeys');
      var note = document.createElement('div');
      note.style.cssText = 'margin:-4px 0 10px;font-size:.85rem;font-weight:700;color:#027A48;text-align:center;';
      note.textContent = '✓ ' + tr('機械から自動入力 (' + offered + ') — 必要なら修正', 'Auto-filled from the machine (' + offered + ') — edit if needed');
      disp.parentNode.insertBefore(note, disp.nextSibling);
      disp.value = String(offered);
      disp.style.borderColor = '#29C36A';
      disp.style.background = '#ECFDF3';
      var untouched = true;
      // First digit typed replaces the auto value (instead of appending to it); ⌫ / C edit it as usual
      keys.addEventListener('click', function (e) {
        var btn = e.target.closest && e.target.closest('button');
        if (!btn) return;
        if (untouched && /^\d$/.test(btn.textContent)) disp.value = '';
        untouched = false;
        disp.style.borderColor = '#2E6FF2';
        disp.style.background = '';
      }, true);
      okBtn.addEventListener('click', function () {
        try {
          var v = parseInt(disp.value, 10) || 0;
          var all = marks(), ff = findMark(all, machine, lot);
          if (!ff) return;
          var m = ff.list[ff.i];
          m.end = end; m.offered = offered;
          m.source = v === offered ? 'auto-confirmed' : 'manual';
          lsSet(MARKS_KEY, all);
        } catch (e) { }
      }, true);
    }).catch(function (e) { console.warn('[DCP NC] shots prompt enhancement skipped:', e); });
  }

  function cycleLotInfo(machine, lot) {
    var f = findMark(marks(), machine, lot);
    if (!f) return AOL_RE.test(machine || '') ? { countSource: 'manual' } : {};
    var m = f.list[f.i];
    var info = { countSource: m.source || 'manual' };
    if (m.offered != null) info.shotsAuto = m.offered;
    if (m.start != null) info.cyclesTotalStart = m.start;
    if (m.end != null) info.cyclesTotalEnd = m.end;
    return info;
  }
  function patchSubmit(bodyStr) {
    try {
      var b = JSON.parse(bodyStr);
      if (!Array.isArray(b.Lot_Details)) return bodyStr;
      b.Lot_Details.forEach(function (l) { if (l && AOL_RE.test(l.machine || '')) Object.assign(l, cycleLotInfo(l.machine, l.lotNumber)); });
      return JSON.stringify(b);
    } catch (e) { return bodyStr; }
  }

  function lotPcPerCycle(machine, lot) {
    var list = readLots()[machine] || [];
    for (var i = list.length - 1; i >= 0; i--) if (list[i].lotNumber === lot && list[i].pcPerCycle != null) return list[i].pcPerCycle;
    return null;
  }

  // Process Quantity while running = pieces of the closed lots + the open lot of each measurable machine.
  // When nothing is open (all lots closed, e.g. at submit) the backend's own value stays.
  function updateLiveQty() {
    var pq = $('ProcessQuantity');
    if (!pq || document.activeElement === pq) return;
    if (!lsGet('ncCountFrom', null)) { NC.liveBasis = null; return; }   // not counting before the Params tab is finished
    var all = marks(), lots = readLots(), openPieces = 0, any = false, basis = [];
    NC.machines.forEach(function (m) {
      var ms = all[m] || [];
      var cur = ms[ms.length - 1];
      var st = NC.cycleStatus[m];
      if (!cur || cur.end != null || cur.start == null || !st || !st.auto) return;
      var rec = (lots[m] || []).filter(function (r) { return r.lotNumber === cur.lotNumber; }).pop();
      if (!rec || !rec.open) return;
      var pc = lotPcPerCycle(m, cur.lotNumber);
      if (pc == null) return;
      var cycles = st.total - cur.start;
      if (!(cycles >= 0)) return;
      openPieces += cycles * pc; any = true;
      basis.push({ machine: m, total: st.total, pc: pc, ip: st.ip || null, port: st.port || null });
    });
    // The listener readings this count was made from: the inline kensa tablet keeps counting from them
    // (reading the same listeners) while this tablet sleeps. Set before the "unchanged" return below.
    NC.liveBasis = any ? basis : null;
    if (!any) return;
    var closed = 0;
    Object.keys(lots).forEach(function (m) {
      (lots[m] || []).forEach(function (r) { if (r.shots != null && r.pieces != null) closed += r.pieces; });
    });
    var v = String(closed + openPieces);
    if (pq.value === v) return;
    pq.value = v;
    pq.readOnly = true;
    try { pq.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) { }
  }

  // "Cycle recorded" pop-up: closes itself after 5 s (tap closes it sooner). One at a time, newest wins.
  var sessionCycles = {};   // machine -> cycles seen by this page (used when no lot reading exists)
  var cycleTimer = null;
  function lotCycles(m, total) {
    var ms = marks()[m] || [], cur = ms[ms.length - 1];
    if (cur && cur.end == null && cur.start != null && total >= cur.start) return total - cur.start;
    return null;
  }
  function showCycleRecorded(m, count) {
    if (document.getElementById('ccPrompt') || document.getElementById('ccLotPrompt')) return;   // the cycle checks add-on's requests stay in front
    var old = document.getElementById('dcpNcCycleDone');
    if (old) old.remove();
    if (cycleTimer) clearTimeout(cycleTimer);
    var many = NC.machines.length > 1;
    var el = overlay('dcpNcCycleDone',
      '<div style="position:relative;text-align:center;">' +
      '<button type="button" data-close="1" aria-label="Close" style="position:absolute;top:-10px;right:-10px;width:40px;height:40px;border:none;border-radius:50%;background:#F3F4F6;color:#4B5563;font-size:1.4rem;line-height:1;cursor:pointer;">✕</button>' +
      '<div style="width:64px;height:64px;margin:0 auto;border-radius:50%;background:#DCFCE7;color:#16A34A;display:flex;align-items:center;justify-content:center;font-size:2.2rem;font-weight:800;">✓</div>' +
      '<h3 style="margin:12px 0 2px;font-size:1.3rem;color:#065F46;">' + esc(tr('サイクルを記録しました', 'Cycle recorded')) + '</h3>' +
      (many ? '<div style="color:#6B7280;font-size:.9rem;">' + esc(m) + '</div>' : '') +
      '<div style="margin-top:10px;color:#374151;font-size:1.05rem;">' + esc(tr('現在のカウント', 'Current count')) + ': ' +
      '<b style="font-size:1.6rem;color:#111827;">' + esc(count) + '</b></div>' +
      '<div style="margin-top:16px;height:4px;border-radius:2px;background:#E5E7EB;overflow:hidden;">' +
      '<div id="dcpNcCycleBar" style="height:100%;width:100%;background:#16A34A;transition:width 5s linear;"></div></div></div>');
    el.addEventListener('click', function () { el.remove(); });
    requestAnimationFrame(function () { requestAnimationFrame(function () { var b = document.getElementById('dcpNcCycleBar'); if (b) b.style.width = '0%'; }); });
    cycleTimer = setTimeout(function () { if (el.parentNode) el.remove(); }, 5000);
  }
  // Cycles count only once the Params tab is finished (scan complete + params confirmed, i.e. Production and the
  // other tabs are unlocked) and the machine is not blocked by its checklist (crossed out on a grouped tablet).
  // Cycles before that are ignored: no pop-up, not added to the count.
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
  function machineBlocked(m) {
    try { return NC.machines.length > 1 && typeof window.getChecklistBlockedMachines === 'function' && window.getChecklistBlockedMachines().indexOf(m) >= 0; }
    catch (e) { return false; }
  }
  function hasLot(m) { try { return typeof window.isMachineLotScanned !== 'function' || window.isMachineLotScanned(m); } catch (e) { return true; } }
  var sessionProduct = '';
  function noticeCycles(m, st) {
    var prev = NC.cycleStatus[m];
    if (!st.auto || !prev || !prev.auto || prev.total == null || !(st.total > prev.total)) return;
    var product = paramsFinished() ? scannedProduct() : '';
    if (product !== sessionProduct) { sessionProduct = product; sessionCycles = {}; }   // new run (or reset): count from 0
    if (!product || machineBlocked(m)) return;
    if (!hasLot(m)) return;   // no lot scanned for this machine: its cycles are not counted (cycle checks add-on pauses it)
    var from = lsGet('ncCountFrom', null);
    if (!from || from.product !== product) return;   // params just finished: counting starts at this reading
    sessionCycles[m] = (sessionCycles[m] || 0) + (st.total - prev.total);
    var c = lotCycles(m, st.total);
    showCycleRecorded(m, c != null ? c : sessionCycles[m]);
  }
  window.__dcpShowCycleRecorded = showCycleRecorded;   // test hook

  // Counting starts when the Params tab is finished: at that moment every open lot's start reading moves to the
  // counter value then, so cycles made before (setup / params) are not counted and the first pop-up shows 1.
  // Done once per run (flag in localStorage, so a page reload does not restart the count); the flag is cleared
  // only with the lots (reset / submit), and a new product starts a new count.
  var COUNT_FROM_KEY = 'ncCountFrom';
  function startCountingIfReady(states) {
    var pf = paramsFinished(), flag = lsGet(COUNT_FROM_KEY, null);
    if (!pf) return;   // may be false for a moment while the page restores itself: keep the flag
    var product = scannedProduct();
    if (flag && flag.product === product) return;
    var all = marks(), nowIso = new Date().toISOString(), done = [];
    NC.machines.forEach(function (m) {
      var st = states[m];
      if (!st || !st.auto) return;
      (all[m] || []).forEach(function (mk) {
        if (mk.end != null) return;
        mk.start = st.total; mk.at = nowIso;
      });
      done.push(m + '=' + st.total);
    });
    if (!done.length) return;   // listener not reachable yet: try again on the next poll
    lsSet(MARKS_KEY, all);
    var totals = {};
    NC.machines.forEach(function (m) { if (states[m] && states[m].auto) totals[m] = states[m].total; });
    lsSet(COUNT_FROM_KEY, { product: product, at: nowIso, totals: totals });
    console.log('[DCP NC] params finished: counting cycles from', done.join(', '));
  }

  // a machine whose listener answered only after Params was finished counts from its first reading
  function fillCountBase(states) {
    var flag = lsGet(COUNT_FROM_KEY, null), changed = false;
    if (!flag || flag.product !== scannedProduct()) return;
    flag.totals = flag.totals || {};
    NC.machines.forEach(function (m) { if (flag.totals[m] == null && states[m] && states[m].auto) { flag.totals[m] = states[m].total; changed = true; } });
    if (changed) lsSet(COUNT_FROM_KEY, flag);
  }
  // cycles of machine m in this run (since the Params tab was finished, or since its first lot when that came later:
  // cycles made with no lot are not counted); null = no live count / not counting yet
  NC.runCycles = function (m) {
    var flag = lsGet(COUNT_FROM_KEY, null), st = NC.cycleStatus[m];
    if (!flag || !flag.totals || flag.totals[m] == null || !st || !st.auto || st.total == null) return null;
    var base = flag.totals[m], first = (marks()[m] || [])[0];
    if (first && first.start != null && first.start > base) base = first.start;
    return Math.max(0, st.total - base);
  };
  // no live count from a machine (miniPC broken / off, or the machine offline) for 15 s: manual mode for that machine
  // (shots typed at each lot change / submit, as before the miniPC existed)
  var noLiveSince = {};
  function trackLive(m, st) { if (st && st.auto) delete noLiveSince[m]; else if (!noLiveSince[m]) noLiveSince[m] = Date.now(); }
  NC.manual = function (m) { var t = noLiveSince[m]; return !!t && Date.now() - t > 15000; };
  NC.manualMachines = function () { return NC.machines.filter(NC.manual); };
  function updateManualNote() {
    var card = $('prodInfoCard');
    if (!card || !card.parentNode) return;
    var note = $('ncManualNote');
    if (!note) {
      note = document.createElement('div'); note.id = 'ncManualNote';
      note.style.cssText = 'display:none;align-items:center;gap:10px;margin:10px 0;padding:10px 14px;border-radius:12px;' +
        'border:1.5px solid #F2CD8B;background:#FBF0DC;color:#8A5A06;font-weight:800;font-size:.9rem;line-height:1.35;';
      card.parentNode.insertBefore(note, card.nextSibling);
    }
    var list = NC.manualMachines(), job = !!scannedProduct() && (typeof window.isScanWorkflowComplete !== 'function' || window.isScanWorkflowComplete());
    if (!list.length || !job) { note.style.display = 'none'; return; }
    var txt = list.join(', ') + ': ' + tr('ミニPC未接続 — 自動カウントなし。ロット交換・送信時にショット数を入力してください。',
      'mini PC not connected — no automatic count. Enter the shot count at each lot change and at submit.');
    if (note.__txt !== txt) {
      note.__txt = txt;
      note.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="flex:none">' +
        '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><path d="M4 3l16 16"/></svg><span>' + esc(txt) + '</span>';
    }
    note.style.display = 'flex';
  }
  NC.counting = function () { var f = lsGet(COUNT_FROM_KEY, null); return !!(f && f.product && f.product === scannedProduct()); };

  // Compact counts in the production tab's product card (right of 背番号 / 品番), same place and style as DCP SCNA:
  //   OZNC04: 120 cc: 30     this run's pieces / cycles of each machine on auto count (closed lots + the open lot)
  //   S: 5 To: 21            pending spare pieces, To = next box (good not yet in a label + spare); red when more than 収容数
  //   OZNC08: manual         machines without a live count
  // OZE boxes are not split per machine, so the machine rows are the whole run (SCNA's are since the last box).
  function updateCountCell() {
    var card = $('prodInfoCard');
    if (!card) return;
    var cell = $('ozeCountCell');
    if (!cell) {
      cell = document.createElement('div');
      cell.id = 'ozeCountCell';
      cell.style.cssText = 'display:flex;flex-direction:column;justify-content:space-between;align-self:stretch;gap:6px;margin-left:auto;' +
        'text-align:right;font-size:.8rem;font-weight:800;line-height:1.35;white-space:nowrap;';
      cell.innerHTML = '<div id="ozeCountRows" style="color:#101828;"></div><div id="ozeManualRows" style="color:#B54708;"></div>';
      card.appendChild(cell);
    }
    var counting = !!lsGet('ncCountFrom', null), all = marks(), lots = readLots(), rows = [], manual = [];
    NC.machines.forEach(function (m) {
      var st = NC.cycleStatus[m];
      if (!st || !st.auto) { if (st) manual.push(m + ': manual'); return; }
      if (!counting) return;
      var cycles = 0, pieces = 0;
      (lots[m] || []).forEach(function (r) { if (r.shots != null && r.pieces != null) { cycles += r.shots; pieces += r.pieces; } });
      var ms = all[m] || [], cur = ms[ms.length - 1];
      if (cur && cur.end == null && cur.start != null) {
        var rec = (lots[m] || []).filter(function (r) { return r.lotNumber === cur.lotNumber; }).pop();
        var pc = lotPcPerCycle(m, cur.lotNumber), c = st.total - cur.start;
        if (rec && rec.open && pc != null && c >= 0) { cycles += c; pieces += c * pc; }
      }
      var row = m + ': ' + pieces + ' cc: ' + cycles;
      if (!pieces && !cycles) {   // say why it sits at 0 although the listener is online
        if (!ms.length) row += ' (no lot)';
        else if (ms.some(function (x) { return x.start == null; })) row += ' (no start reading)';
      }
      rows.push(row);
    });
    var html = rows.map(esc).join('<br>');
    if (rows.length) {
      try {
        if (typeof getOzeRun === 'function' && typeof ozeSebanggo === 'function') {
          var run = getOzeRun(ozeSebanggo());
          var spare = ozePendingSpare(run).reduce(function (n, x) { return n + (parseInt(x.pieces, 10) || 0); }, 0);
          var good = parseInt((($('total') || {}).value || ''), 10) || 0;
          var to = Math.max(0, good - ozeBoxedPieces(run)) + spare;
          var cap = parseInt((($('収容数') || {}).value || ''), 10) || 0;
          html += '<br>' + esc('S: ' + spare + ' ') + (cap && to > cap ? '<span style="color:#B42318;">' : '<span>') + esc('To: ' + to) + '</span>';
        }
      } catch (e) { }
    }
    $('ozeCountRows').innerHTML = html;
    $('ozeManualRows').innerHTML = manual.map(esc).join('<br>');
  }

  function poll() {
    var states = {};
    Promise.all(NC.machines.map(function (m) {
      return fetchListenerState(m).then(function (st) {
        states[m] = st;
        try { noticeCycles(m, st); } catch (e) { }
        trackLive(m, st);
        NC.cycleStatus[m] = { auto: st.auto, total: st.total, at: Date.now(), reachable: st.reachable,
          ip: st.ip || null, port: st.port || null, checkPause: !!st.checkPause, checkPaused: !!st.checkPaused,
          maintenanceMode: !!st.maintenanceMode, maintenance: !!st.maintenance, masterUnlockAt: st.masterUnlockAt || null };
        return healStartReadings(m, st);
      });
    })).then(function () { try { startCountingIfReady(states); fillCountBase(states); } catch (e) { } }).then(updateLiveQty)
      .then(function () { try { updateCountCell(); } catch (e) { } try { updateManualNote(); } catch (e) { } })
      .then(function () { try { document.dispatchEvent(new CustomEvent('dcp-nc-poll')); } catch (e) { } }).catch(function () { });
  }

  /* ====================================================================== */
  /* Hooks                                                                   */
  /* ====================================================================== */

  window.fetch = async function (input, init) {
    try {
      var url = (typeof input === 'string') ? input : (input && input.url) || '';
      if (typeof input === 'string' && NC_RE.test(url)) {
        var p = parseNcUrl(input);
        if (p) return await routeNcRequest(p, input, init);
      } else if (/\/submitToDCP(\?|$)/.test(url) && init && String(init.method || '').toUpperCase() === 'POST' && typeof init.body === 'string') {
        init = Object.assign({}, init, { body: patchSubmit(init.body) });
      }
    } catch (e) { console.error('[DCP NC] fetch hook failed (sending original):', e); }
    return origFetch(input, init);
  };

  // The backend says "送信完了" the moment a no-cors request is fired. The JSON send shows its real result card.
  // Only around a JSON send: the old Xiao send keeps the backend's toast as before.
  var FALSE_SENT_RE = /に送信しました|Sent to |Enviado para |送信完了|Send to machine completed/;
  var origToast = null;
  var suppressSentUntil = 0;
  function wrapSentToast() {
    var orig = window.showAppToast;
    if (typeof orig !== 'function' || orig.__dcpnc) return;
    origToast = orig;
    var wrapped = function (msg) {
      if ((inFlight > 0 || Date.now() < suppressSentUntil) && FALSE_SENT_RE.test(String(msg || ''))) return;
      return orig.apply(this, arguments);
    };
    wrapped.__dcpnc = true;
    window.showAppToast = wrapped;
  }

  function init() {
    try {
      seedKnownLots();
      wrapSentToast();
      new MutationObserver(function () { try { enhanceShotsPrompt(); } catch (e) { } }).observe(document.body, { childList: true });
      poll();
      setInterval(poll, 3000);
      console.log('[DCP NC] add-on active for', NC.machines.join(', '));
    } catch (e) { console.error('[DCP NC] init failed:', e); }
  }
  if (document.readyState === 'complete') init(); else window.addEventListener('load', init);

  NC.cycleLotInfo = cycleLotInfo;
  NC.marks = marks;
})();
