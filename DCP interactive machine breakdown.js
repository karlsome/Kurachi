/* ============================================================================
   DCP interactive: "machine broken down" (OZE 小瀬, or tablets whose machines are all setsubiDB "CNC").
   Loaded BEFORE "DCP interactive cycle checks.js"; never on ?filter=SCNA.

   - Maintenance tab gets a 「機械故障で停止」 button: pick the machine (grouped tablets) → leader QR → reason + comment.
     The machine is then out of this run: no 初物 pop-up / pause for it, its 初物 / 終物 are not required
     at submit, its buttons show 「停止中」. A 「再開」 (leader QR again) brings it back.
   - A maintenance record ([OZNC26] 刃折れ …) is started at the stop; its end time follows the clock while
     the machine is stopped and is fixed at 再開.
   - freyaAdmin2 planner breakdowns (productionPlansDB unavailableEquipment, exact machine name) stop that
     machine automatically on a grouped tablet (no leader needed: the admin reported it).
   - Every stop / resume goes to tabletLogDB (logTabletAction) and, at submit, into
     pressDB Cycle_Checks.stopped [{ machine, reason, comment, source, timeStamp, cycleNo, approvedBy,
     resumedAt, resumedBy }] (body field Cycle_Checks_Stopped, see server.js /submitToDCP).
   - Stopping never sends a Resume to the machine (a first_check pause is released only by its 初物 photo).
   - The list lives in localStorage (reload proof) and is cleared by resetForm (reset / submit).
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
  var MACHINE_KEY = MACHINES.join(','), GROUPED = MACHINES.length > 1;
  function isCncTablet() {
    try { return localStorage.getItem('DCP_machineType_' + (typeof selectedMachine !== 'undefined' ? selectedMachine : MACHINE_KEY)) === 'CNC'; } catch (e) { return false; }
  }
  function enabled() { return FACTORY === '小瀬' || isCncTablet(); }

  var REASONS = [
    { key: 'blade', ja: '刃折れ', en: 'Broken blade', pt: 'Lâmina quebrada' },
    { key: 'mechanical', ja: '機械故障', en: 'Mechanical failure', pt: 'Falha mecânica' },
    { key: 'electrical', ja: '電気・センサー異常', en: 'Electrical / sensor issue', pt: 'Problema elétrico / sensor' },
    { key: 'tooling', ja: '金型・治具不良', en: 'Tooling / mold defect', pt: 'Defeito de ferramenta / molde' },
    { key: 'other', ja: 'その他', en: 'Other', pt: 'Outro' }
  ];

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function lang() { try { return typeof getCurrentLanguage === 'function' ? getCurrentLanguage() : 'ja'; } catch (e) { return 'ja'; } }
  function tr(ja, en, pt) { var l = lang(); return l === 'ja' ? ja : (l === 'pt' && pt) ? pt : en; }
  function prefix() { try { return (typeof uniquePrefix !== 'undefined' && uniquePrefix) ? uniquePrefix : 'dcp-'; } catch (e) { return 'dcp-'; } }
  function lsGet(k, d) { try { var v = localStorage.getItem(prefix() + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(prefix() + k, JSON.stringify(v)); } catch (e) { } }
  function hhmm(d) { d = d || new Date(); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
  function reasonLabel(key, fallback) { var r = REASONS.find(function (x) { return x.key === key; }); return r ? tr(r.ja, r.en, r.pt) : (fallback || key || ''); }
  function runCycles(m) { var nc = window.DCPNC; try { return nc && typeof nc.runCycles === 'function' ? nc.runCycles(m) : null; } catch (e) { return null; } }
  function srv() { try { return typeof serverURL !== 'undefined' && serverURL ? serverURL : ''; } catch (e) { return ''; } }
  function log(action, status, data) { try { if (typeof logTabletAction === 'function') logTabletAction(action, status, data || {}); } catch (e) { } }

  /* ---------- state ---------- */
  var stops = lsGet('ccStops', []);           // every stop of this run, resumed ones included (history)
  function save() { lsSet('ccStops', stops); }
  function active(m) { return stops.find(function (s) { return s.machine === m && !s.resumedAt; }) || null; }
  function stoppedMachines() { return MACHINES.filter(function (m) { return !!active(m); }); }

  /* ---------- maintenance record of a tablet stop ---------- */
  function maintRecords() { try { return typeof maintenanceRecords !== 'undefined' ? maintenanceRecords : null; } catch (e) { return null; } }
  function refreshMaint() {
    try { if (typeof saveMaintenanceRecords === 'function') saveMaintenanceRecords(); } catch (e) { }
    try { if (typeof renderMaintenanceRecords === 'function') renderMaintenanceRecords(); } catch (e) { }
    try { if (typeof calculateTotalMachineTroubleTime === 'function') calculateTotalMachineTroubleTime(); } catch (e) { }
  }
  function addMaint(s) {
    var recs = maintRecords(); if (!recs) return null;
    var id = Date.now();
    recs.push({
      id: id, startTime: hhmm(new Date(s.timeStamp)), endTime: hhmm(), photos: [], timestamp: s.timeStamp, machine: s.machine,
      comment: '[' + s.machine + '] ' + tr('機械故障で停止', 'Machine broken down', 'Máquina quebrada') + ': ' + reasonLabel(s.reason, s.reasonText) +
        (s.comment ? ' - ' + s.comment : '') + (s.approvedBy ? ' (' + tr('承認', 'approved by', 'aprovado por') + ' ' + s.approvedBy.name + ')' : '')
    });
    refreshMaint();
    return id;
  }
  function touchMaint() {    // the end time of an open stop follows the clock
    var recs = maintRecords(); if (!recs) return;
    var now = hhmm(), changed = false;
    stops.forEach(function (s) {
      if (s.resumedAt || !s.maintId) return;
      var r = recs.find(function (x) { return x.id === s.maintId; });
      if (r && r.endTime !== now) { r.endTime = now; changed = true; }
    });
    if (changed) refreshMaint();
  }

  /* ---------- stop / resume ---------- */
  function stopMachine(m, reason, reasonText, comment, leader) {
    if (active(m)) return;
    var s = {
      id: 'st-' + Date.now(), machine: m, reason: reason, reasonText: reasonText || '', comment: comment || '', source: 'tablet',
      timeStamp: new Date().toISOString(), cycleNo: runCycles(m),
      approvedBy: leader ? { username: leader.username || '', name: leader.leaderName || '' } : null
    };
    s.maintId = addMaint(s);
    stops.push(s); save();
    log('Machine Breakdown: ' + m, reasonLabel(reason, reasonText) + (s.cycleNo != null ? ' / cycle ' + s.cycleNo : '') + ' / leader ' + (s.approvedBy ? s.approvedBy.name : '-'),
      { event: 'machine_stopped', machine: m, reason: reason, reasonText: s.reasonText, comment: s.comment, cycleNo: s.cycleNo, approvedBy: s.approvedBy, source: 'tablet' });
    changed();
  }
  function resumeMachine(m, leader) {
    var s = active(m); if (!s) return;
    s.resumedAt = new Date().toISOString();
    s.resumedBy = leader ? { username: leader.username || '', name: leader.leaderName || '' } : null;
    s.resumeCycleNo = runCycles(m);
    if (s.maintId) {
      var recs = maintRecords(), r = recs && recs.find(function (x) { return x.id === s.maintId; });
      if (r) { r.endTime = hhmm(); refreshMaint(); }
    }
    save();
    log('Machine Breakdown resumed: ' + m, (s.resumedBy ? 'leader ' + s.resumedBy.name : '-') + (s.source === 'planner' ? ' / planner breakdown' : ''),
      { event: 'machine_resumed', machine: m, source: s.source, resumedBy: s.resumedBy, cycleNo: s.resumeCycleNo });
    changed();
  }
  function changed() {
    render();
    document.dispatchEvent(new CustomEvent('dcp-machine-stops'));
  }

  /* ---------- freyaAdmin2 planner breakdowns ---------- */
  function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function checkPlanner() {
    if (!GROUPED || !srv() || !enabled()) return;      // single machine: the tablet IS that machine, never switch it off silently
    var tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    // nearest plan before tomorrow = today's plan, or the last one before it (a breakdown stays until repaired)
    var url = srv() + '/api/production-plans/unavailable-carry?factory=' + encodeURIComponent(FACTORY) + '&date=' + ymd(tomorrow);
    fetch(url, { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      var map = j && j.data && j.data.unavailableEquipment;
      if (!map || typeof map !== 'object') return;
      var added = false;
      MACHINES.forEach(function (m) {
        var e = map[m];
        if (!e || !e.isUnavailable) return;
        // once per run: a leader may have resumed it here already
        if (stops.some(function (s) { return s.machine === m && s.source === 'planner'; }) || active(m)) return;
        var s = { id: 'pl-' + Date.now() + '-' + m, machine: m, reason: 'planner', reasonText: e.reason || '', comment: '', source: 'planner',
          timeStamp: new Date().toISOString(), cycleNo: runCycles(m), approvedBy: e.reportedBy ? { username: '', name: e.reportedBy } : null, reportedAt: e.updatedAt || null };
        stops.push(s); added = true;
        log('Machine Breakdown (planner): ' + m, (e.reason || '-') + ' / reported by ' + (e.reportedBy || '-'),
          { event: 'machine_stopped', machine: m, source: 'planner', reason: e.reason || '', reportedBy: e.reportedBy || '', reportedAt: e.updatedAt || null });
      });
      if (added) { save(); changed(); }
    }).catch(function () { });
  }

  /* ---------- UI: Maintenance tab ---------- */
  var WRENCH = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.3L3 18l3 3 6.4-6.3a4 4 0 0 0 5.3-5.4l-2.7 2.7-2-2 2.7-2.7z"/><path d="M4 4l16 16"/></svg>';
  function injectStyles() {
    if ($('mbStyles')) return;
    var st = document.createElement('style'); st.id = 'mbStyles';
    st.textContent =
      // Same look as the Production tab (DCP interactive.html design tokens)
      '#mbBox { margin-bottom: 14px; }' +
      '#mbBtn { width: 100%; min-height: 64px; display: grid; grid-template-columns: auto 1fr; grid-template-rows: auto auto; column-gap: 12px; row-gap: 2px; align-items: center; align-content: center; justify-items: start; text-align: left; padding: 14px 18px; border-radius: var(--btn-radius, 8px); border: 1px solid var(--border-strong, #D6DAE3); background: var(--bg-surface, #fff); color: var(--red, #E5484D); font: inherit; font-size: 1rem; font-weight: 700; cursor: pointer; touch-action: manipulation; }' +
      '#mbBtn:hover { border-color: var(--red, #E5484D); background: var(--bg-subtle, #F7F8FB); }' +
      '#mbBtn:active { transform: translateY(1px); }' +
      '#mbBtn svg { grid-row: 1 / 3; width: 26px; height: 26px; }' +
      '#mbBtn .brp-hint { color: var(--text-soft, #64748B); }' +
      '#mbList { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }' +
      '#mbList .mb-row { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: var(--btn-radius, 8px); border: 1px solid var(--red, #E5484D); background: var(--red-soft, #FCEBEC); }' +
      '#mbList .mb-row.done { border-color: var(--border-strong, #D6DAE3); background: var(--bg-subtle, #F7F8FB); }' +
      '#mbList .mb-m { font-weight: 800; font-size: 1rem; color: var(--text-main, #0F172A); }' +
      '#mbList .mb-t { flex: 1; min-width: 0; font-size: .82rem; color: var(--text-muted, #475569); line-height: 1.4; }' +
      '#mbList .mb-tag { display: inline-block; padding: 2px 8px; border-radius: var(--r-pill, 6px); font-size: .7rem; font-weight: 800; background: var(--red, #E5484D); color: #fff; margin-left: 6px; vertical-align: 2px; }' +
      '#mbList .mb-row.done .mb-tag { background: var(--text-soft, #64748B); }' +
      '#mbList button { min-height: 44px; padding: 0 18px; border-radius: var(--btn-radius, 8px); border: 1px solid var(--brand, #1F9D6B); background: var(--brand, #1F9D6B); color: #fff; font: inherit; font-weight: 700; cursor: pointer; }' +
      '#mbModal { position: fixed; inset: 0; z-index: 100250; background: rgba(16,24,40,.45); display: flex; align-items: center; justify-content: center; padding: 20px; }' +
      '#mbModal .mb-box { background: var(--bg-surface, #fff); border: 1px solid var(--border, #E6E8EF); border-radius: var(--card-radius, 12px); max-width: 560px; width: 100%; max-height: calc(100vh - 40px); overflow: auto; padding: 20px; box-shadow: var(--shadow-pop, 0 12px 32px rgba(16,24,40,.14)); box-sizing: border-box; }' +
      '#mbModal h3 { margin: 0 0 14px; padding-bottom: 12px; border-bottom: 1px solid var(--border, #E6E8EF); font-size: 1rem; font-weight: 800; letter-spacing: -.01em; color: var(--text-main, #0F172A); }' +
      '#mbModal .mb-sub { margin: 0 0 14px; color: var(--text-soft, #64748B); font-weight: 600; font-size: .85rem; }' +
      '#mbModal .mb-lbl { font-weight: 700; color: var(--text-muted, #475569); margin: 14px 0 8px; font-size: .85rem; }' +
      '#mbModal .mb-chips { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; }' +
      '#mbModal .mb-chip { min-height: 52px; border-radius: var(--btn-radius, 8px); border: 1px solid var(--border-strong, #D6DAE3); background: var(--bg-surface, #fff); color: var(--text-main, #0F172A); font: inherit; font-weight: 700; font-size: .95rem; cursor: pointer; padding: 6px 10px; touch-action: manipulation; }' +
      '#mbModal .mb-chip.on { border-color: var(--brand, #1F9D6B); background: var(--brand-soft, #E7F5EF); color: var(--brand, #1F9D6B); box-shadow: inset 0 0 0 1px var(--brand, #1F9D6B); }' +
      '#mbModal .mb-chip:disabled { opacity: .45; cursor: not-allowed; }' +
      '#mbModal textarea { width: 100%; min-height: 70px; border-radius: var(--btn-radius, 8px); border: 1px solid var(--border-strong, #D6DAE3); padding: 10px 12px; font: inherit; font-size: 1rem; box-sizing: border-box; }' +
      '#mbModal .mb-btns { display: grid; grid-template-columns: 1fr 2fr; gap: 10px; margin-top: 18px; }' +
      '#mbModal .mb-btns button { min-height: 56px; border-radius: var(--btn-radius, 8px); font: inherit; font-size: 1rem; font-weight: 700; cursor: pointer; border: 1px solid var(--border-strong, #D6DAE3); background: var(--bg-surface, #fff); color: var(--text-main, #0F172A); }' +
      '#mbModal .mb-btns .mb-ok { background: var(--red, #E5484D); border-color: var(--red, #E5484D); color: #fff; }' +
      '#mbModal .mb-btns .mb-ok.mb-next { background: var(--brand, #1F9D6B); border-color: var(--brand, #1F9D6B); }' +
      '#mbModal .mb-btns .mb-ok:disabled { background: var(--bg-inset, #EEF1F6); border-color: var(--bg-inset, #EEF1F6); color: var(--text-soft, #64748B); cursor: not-allowed; }' +
      '#mbModal .mb-leader { font-size: .85rem; color: var(--brand, #1F9D6B); font-weight: 700; }' +
      '#mbModal .mb-big { grid-template-columns: repeat(2, 1fr); gap: 12px; margin: 6px 0 4px; }' +
      '#mbModal .mb-big .mb-chip { min-height: 96px; font-size: 1.5rem; font-weight: 800; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }' +
      '#mbModal .mb-big .mb-chip small { font-size: .75rem; font-weight: 600; }' +
      '#mbModal .mb-fixed { display: inline-block; padding: 8px 16px; border-radius: var(--btn-radius, 8px); background: var(--bg-subtle, #F7F8FB); border: 1px solid var(--border-strong, #D6DAE3); color: var(--text-main, #0F172A); font-weight: 800; font-size: 1.15rem; }';
    document.head.appendChild(st);
  }
  function ensureBox() {
    var box = $('mbBox'); if (box) return box;
    var anchor = $('maintenanceStartButton'); if (!anchor) return null;
    box = document.createElement('div'); box.id = 'mbBox';
    anchor.parentNode.insertBefore(box, anchor);
    box.addEventListener('click', function (ev) {
      if (ev.target.closest('#mbBtn')) return startStop();
      var r = ev.target.closest('[data-mb-resume]'); if (r) return startResume(r.getAttribute('data-mb-resume'));
    });
    return box;
  }
  function render() {
    var box = ensureBox(); if (!box) return;
    if (!enabled()) { box.style.display = 'none'; return; }
    box.style.display = '';
    var html = '<button type="button" id="mbBtn">' + WRENCH + '<span>' + esc(tr('機械故障で停止', 'Machine broken down', 'Máquina quebrada')) + '</span></button>';
    if (stops.length) {
      html += '<div id="mbList">' + stops.map(function (s) {
        var on = !s.resumedAt;
        var when = hhmm(new Date(s.timeStamp));
        var why = s.source === 'planner' ? tr('生産計画で故障登録', 'reported in the production plan', 'registrada no plano de produção') + (s.reasonText ? ': ' + s.reasonText : '')
          : reasonLabel(s.reason, s.reasonText) + (s.comment ? ' - ' + s.comment : '');
        var meta = when + (s.cycleNo != null ? ' · ' + tr('{0} サイクル目', 'cycle {0}', 'ciclo {0}').replace('{0}', s.cycleNo) : '') +
          (s.approvedBy && s.approvedBy.name ? ' · ' + (s.source === 'planner' ? tr('報告', 'reported by', 'por') : tr('承認', 'approved by', 'aprovado por')) + ' ' + s.approvedBy.name : '') +
          (s.resumedAt ? ' · ' + tr('再開', 'resumed', 'retomada') + ' ' + hhmm(new Date(s.resumedAt)) : '');
        return '<div class="mb-row' + (on ? '' : ' done') + '"><div class="mb-t"><span class="mb-m">' + esc(s.machine) + '</span>' +
          '<span class="mb-tag">' + esc(on ? tr('停止中', 'STOPPED', 'PARADA') : tr('再開済み', 'RESUMED', 'RETOMADA')) + '</span><br>' + esc(why) + '<br>' + esc(meta) + '</div>' +
          (on ? '<button type="button" data-mb-resume="' + esc(s.machine) + '">' + esc(tr('再開', 'Resume', 'Retomar')) + '</button>' : '') + '</div>';
      }).join('') + '</div>';
    }
    box.innerHTML = html;
  }

  function leader(then, title, sub) {
    if (typeof window.verifyLeaderUI !== 'function') {
      if (typeof showAlert === 'function') showAlert(tr('リーダー認証が利用できません', 'Leader verification is not available', 'Verificação do líder indisponível'));
      return;
    }
    window.verifyLeaderUI(then, title, sub);
  }
  // Machine first (grouped tablets), then the leader QR, then reason + comment for that machine
  function startStop() {
    var free = MACHINES.filter(function (m) { return !active(m); });
    if (!free.length) { if (typeof showAlert === 'function') showAlert(tr('すべての設備が停止中です', 'All machines are already stopped', 'Todas as máquinas já estão paradas')); return; }
    if (GROUPED) openMachinePick(free, leaderForStop);
    else leaderForStop(free[0]);
  }
  function leaderForStop(m) {
    leader(function (ld) { openStopModal(ld, m); },
      tr('リーダー認証', 'Leader verification', 'Verificação do líder'),
      tr('{0} を故障で停止するにはリーダーのQRをスキャン', 'Scan the leader QR to stop {0} (broken down)', 'Escaneie o QR do líder para parar {0} (quebrada)').replace('{0}', m));
  }
  // Big cards; a tap only highlights, OK goes on to the leader QR
  function openMachinePick(free, then) {
    var old = $('mbModal'); if (old) old.remove();
    var chosen = '';
    var el = document.createElement('div'); el.id = 'mbModal';
    el.innerHTML = '<div class="mb-box">' +
      '<h3>' + esc(tr('どの機械が故障しましたか？', 'Which machine broke down?', 'Qual máquina quebrou?')) + '</h3>' +
      '<p class="mb-sub">' + esc(tr('機械を選んでからリーダーのQRをスキャンします', 'Choose the machine, then scan the leader QR', 'Escolha a máquina e depois escaneie o QR do líder')) + '</p>' +
      '<div class="mb-chips mb-big">' +
      MACHINES.map(function (m) { var off = free.indexOf(m) < 0; return '<button type="button" class="mb-chip" data-v="' + esc(m) + '"' + (off ? ' disabled' : '') + '>' + esc(m) + (off ? '<small>' + esc(tr('停止中', 'stopped', 'parada')) + '</small>' : '') + '</button>'; }).join('') + '</div>' +
      '<div class="mb-btns"><button type="button" data-mb="cancel">' + esc(tr('キャンセル', 'Cancel', 'Cancelar')) + '</button>' +
      '<button type="button" class="mb-ok mb-next" data-mb="ok" disabled>OK</button></div></div>';
    document.body.appendChild(el);
    var ok = el.querySelector('[data-mb="ok"]');
    el.addEventListener('click', function (ev) {
      var c = ev.target.closest('.mb-chip');
      if (c && !c.disabled) {
        chosen = c.getAttribute('data-v');
        el.querySelectorAll('.mb-chip').forEach(function (b) { b.classList.toggle('on', b === c); });
        ok.disabled = false;
        return;
      }
      var a = ev.target.closest('[data-mb]'); if (!a) return;
      if (a.getAttribute('data-mb') === 'cancel') { el.remove(); return; }
      if (!chosen) return;
      el.remove();
      then(chosen);
    });
  }
  function startResume(m) {
    leader(function (ld) { resumeMachine(m, ld); },
      tr('リーダー認証', 'Leader verification', 'Verificação do líder'),
      tr('{0} を再開するにはリーダーのQRをスキャン', 'Scan the leader QR to resume {0}', 'Escaneie o QR do líder para retomar {0}').replace('{0}', m));
  }
  function openStopModal(ld, machine) {
    var old = $('mbModal'); if (old) old.remove();
    if (active(machine)) { if (typeof showAlert === 'function') showAlert(tr('{0} は停止中です', '{0} is already stopped', '{0} já está parada').replace('{0}', machine)); return; }
    var pick = { machine: machine, reason: '' };
    var el = document.createElement('div'); el.id = 'mbModal';
    el.innerHTML = '<div class="mb-box">' +
      '<h3>' + esc(tr('機械故障で停止', 'Machine broken down', 'Máquina quebrada')) + '</h3>' +
      '<p class="mb-sub">' + esc(tr('停止した設備は、この生産で初物・終物チェックが不要になり、一時停止もされません。保全記録も自動で追加されます。',
        'The stopped machine needs no first / last cycle check in this run and is not paused. A maintenance record is added.',
        'A máquina parada não precisa das verificações do 1º / último ciclo nesta produção e não é pausada. Um registro de manutenção é adicionado.')) + '</p>' +
      '<div class="mb-leader">' + esc(tr('承認: ', 'Approved by: ', 'Aprovado por: ') + (ld && ld.leaderName || '')) + '</div>' +
      '<div class="mb-lbl">' + esc(tr('設備', 'Machine', 'Máquina')) + '</div><div class="mb-fixed">' + esc(machine) + '</div>' +
      '<div class="mb-lbl">' + esc(tr('理由', 'Reason', 'Motivo')) + '</div><div class="mb-chips" data-g="reason">' +
      REASONS.map(function (r) { return '<button type="button" class="mb-chip" data-v="' + r.key + '">' + esc(tr(r.ja, r.en, r.pt)) + '</button>'; }).join('') + '</div>' +
      '<div class="mb-lbl">' + esc(tr('コメント', 'Comment', 'Comentário')) + '</div><textarea id="mbComment" placeholder="' + esc(tr('状況を入力（「その他」は必須）', 'What happened ("Other" needs a comment)', 'O que aconteceu ("Outro" precisa de comentário)')) + '"></textarea>' +
      '<div class="mb-btns"><button type="button" data-mb="cancel">' + esc(tr('キャンセル', 'Cancel', 'Cancelar')) + '</button>' +
      '<button type="button" class="mb-ok" data-mb="ok" disabled>' + esc(tr('停止する', 'Stop machine', 'Parar máquina')) + '</button></div></div>';
    document.body.appendChild(el);
    var ok = el.querySelector('[data-mb="ok"]'), cm = el.querySelector('#mbComment');
    function valid() { return pick.machine && pick.reason && (pick.reason !== 'other' || cm.value.trim()); }
    function upd() {
      el.querySelectorAll('[data-g] .mb-chip').forEach(function (b) { b.classList.toggle('on', pick[b.parentNode.getAttribute('data-g')] === b.getAttribute('data-v')); });
      ok.disabled = !valid();
    }
    cm.addEventListener('input', upd);
    el.addEventListener('click', function (ev) {
      var c = ev.target.closest('.mb-chip');
      if (c && !c.disabled) { pick[c.parentNode.getAttribute('data-g')] = c.getAttribute('data-v'); upd(); return; }
      var a = ev.target.closest('[data-mb]'); if (!a) return;
      if (a.getAttribute('data-mb') === 'cancel') { el.remove(); return; }
      if (!valid()) return;
      var r = REASONS.find(function (x) { return x.key === pick.reason; });
      stopMachine(pick.machine, pick.reason, r ? r.ja : '', cm.value.trim(), ld);
      el.remove();
    });
    upd();
  }

  /* ---------- submit: send the stop history ---------- */
  var prevFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      var url = (typeof input === 'string') ? input : (input && input.url) || '';
      if (stops.length && /\/submitToDCP(\?|$)/.test(url) && init && String(init.method || '').toUpperCase() === 'POST' && typeof init.body === 'string') {
        touchMaint();
        var body = JSON.parse(init.body);
        body.Cycle_Checks_Stopped = stops.map(function (s) {
          return { machine: s.machine, reason: s.source === 'planner' ? (s.reasonText || 'planner') : (s.reasonText || s.reason), comment: s.comment || '', source: s.source,
            timeStamp: s.timeStamp, cycleNo: s.cycleNo == null ? null : s.cycleNo, approvedBy: s.approvedBy ? s.approvedBy.name : null,
            resumedAt: s.resumedAt || null, resumedBy: s.resumedBy ? s.resumedBy.name : null };
        });
        init = Object.assign({}, init, { body: JSON.stringify(body) });
      }
    } catch (e) { console.error('[DCP machine breakdown] submit patch failed (sending original):', e); }
    return prevFetch.apply(this, arguments.length > 1 ? [input, init] : [input]);
  };

  /* ---------- reset / submit end the run: forget the stops ---------- */
  function wrapReset() {
    var orig = window.resetForm;
    if (typeof orig !== 'function' || orig.__mbWrapped) return;
    var w = function () { stops = []; try { localStorage.removeItem(prefix() + 'ccStops'); } catch (e) { } return orig.apply(this, arguments); };
    w.__mbWrapped = true;
    window.resetForm = w;
  }

  window.DCPBreakdown = {
    stopped: stoppedMachines,
    info: function (m) { return active(m); },
    list: function () { return stops.slice(); },
    stop: stopMachine, resume: resumeMachine, checkPlanner: checkPlanner
  };

  function start() {
    if (!enabled()) { setTimeout(start, 3000); return; }
    injectStyles(); wrapReset(); render();
    checkPlanner();
    setInterval(checkPlanner, 5 * 60 * 1000);
    setInterval(touchMaint, 20000);
    document.addEventListener('languageChanged', render);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 800); }); else setTimeout(start, 800);
})();
