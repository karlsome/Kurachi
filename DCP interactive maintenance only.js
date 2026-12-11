/* ============================================================================
   DCP interactive: maintenance with no production run (never on ?filter=SCNA).

   - The Maintenance tab is never locked (window.DCP_MAINT_ALWAYS_OPEN, read by goToTab):
     repairs are often done before the checklist / product scan.
   - "No run" = no product chosen and the 3-step scan not done (e.g. before the first scan,
     or right after a submit). Then:
       * a 「保全記録を保存」 card shows under the records: it uploads only the maintenance
         records (+ photos) to /submitMaintenanceOnly → submittedDB.maintenanceSubmitted
         { 工場, 設備, Date, Worker_Name, Maintenance_Data, source:"DCP", createdAt }.
         pressDB is never touched, so approvals / analytics / live counts only see runs.
         The worker is the tablet operator; if none is set, the worker list opens first.
       * Machine broken down is hidden (there is no run to take a machine out of).
   - During a run nothing changes: the records go with the normal submit into pressDB.
   ============================================================================ */
(function () {
  'use strict';
  var Q = new URLSearchParams(location.search);
  if ((Q.get('filter') || '') === 'SCNA') return;
  window.DCP_MAINT_ALWAYS_OPEN = true;

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function lang() { try { return typeof getCurrentLanguage === 'function' ? getCurrentLanguage() : 'ja'; } catch (e) { return 'ja'; } }
  var TEXT = {
    ja: {
      no_run: '生産中ではありません', no_run_sub: 'この保全記録だけを保存できます（製品なし）',
      save: '保全記録を保存', title: '保全記録を保存', records: '{0} 件の記録', worker: '作業者',
      pick_worker: '名前を選ぶ', change: '変更', machine: '設備', cancel: 'キャンセル', saving: '保存中…',
      saved: '保全記録を保存しました', failed: '保存できませんでした。通信を確認してもう一度お試しください。',
      timer_running: 'タイマーを止めてから保存してください', no_server: 'サーバーに接続できません',
      need_worker: '作業者を選んでください'
    },
    en: {
      no_run: 'No production in progress', no_run_sub: 'You can save just these maintenance records (no products)',
      save: 'Save maintenance', title: 'Save maintenance', records: '{0} record(s)', worker: 'Worker',
      pick_worker: 'Choose name', change: 'Change', machine: 'Machine', cancel: 'Cancel', saving: 'Saving...',
      saved: 'Maintenance saved', failed: 'Could not save. Check the connection and try again.',
      timer_running: 'Stop the timer before saving', no_server: 'Cannot reach the server',
      need_worker: 'Choose the worker'
    },
    pt: {
      no_run: 'Nenhuma produção em andamento', no_run_sub: 'Você pode salvar só estes registros de manutenção (sem produtos)',
      save: 'Salvar manutenção', title: 'Salvar manutenção', records: '{0} registro(s)', worker: 'Operador',
      pick_worker: 'Escolher nome', change: 'Trocar', machine: 'Máquina', cancel: 'Cancelar', saving: 'Salvando...',
      saved: 'Manutenção salva', failed: 'Não foi possível salvar. Verifique a conexão e tente de novo.',
      timer_running: 'Pare o timer antes de salvar', no_server: 'Sem conexão com o servidor',
      need_worker: 'Escolha o operador'
    },
    vi: {
      no_run: 'Không có sản xuất đang chạy', no_run_sub: 'Có thể lưu riêng các bản ghi bảo trì này (không có sản phẩm)',
      save: 'Lưu bảo trì', title: 'Lưu bảo trì', records: '{0} bản ghi', worker: 'Công nhân',
      pick_worker: 'Chọn tên', change: 'Đổi', machine: 'Máy', cancel: 'Hủy', saving: 'Đang lưu...',
      saved: 'Đã lưu bảo trì', failed: 'Không lưu được. Kiểm tra kết nối và thử lại.',
      timer_running: 'Hãy dừng hẹn giờ trước khi lưu', no_server: 'Không kết nối được máy chủ',
      need_worker: 'Hãy chọn công nhân'
    }
  };
  function T(k, a) { var d = TEXT[lang()] || TEXT.ja; var v = d[k] != null ? d[k] : TEXT.ja[k]; return a != null ? String(v).replace('{0}', a) : v; }
  function srv() { try { return typeof serverURL !== 'undefined' && serverURL ? serverURL : ''; } catch (e) { return ''; } }
  function log(action, status, data) { try { if (typeof logTabletAction === 'function') logTabletAction(action, status, data || {}); } catch (e) { } }
  function toast(msg) { if (typeof window.showAppToast === 'function') window.showAppToast(msg); else if (typeof showAlert === 'function') showAlert(msg); }
  function records() { try { return typeof maintenanceRecords !== 'undefined' && Array.isArray(maintenanceRecords) ? maintenanceRecords : []; } catch (e) { return []; } }
  function bp() { try { return typeof breakPrefix !== 'undefined' ? breakPrefix : (window.breakPrefix || ''); } catch (e) { return window.breakPrefix || ''; } }
  function timerRunning() { try { return parseInt(localStorage.getItem(bp() + 'activeMaintStart') || '0', 10) > 0; } catch (e) { return false; } }
  function worker() { var el = $('Machine Operator'); return el ? String(el.value || '').trim() : ''; }
  function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

  // A run is in progress once a product is chosen or the 3-step scan is done
  function runInProgress() {
    var sd = $('sub-dropdown');
    if (sd && sd.value) return true;
    try { return typeof window.isScanComplete === 'function' && window.isScanComplete(); } catch (e) { return false; }
  }
  window.isDcpRunInProgress = runInProgress;

  /* ---------- styles ---------- */
  function injectStyles() {
    if ($('moStyles')) return;
    var st = document.createElement('style'); st.id = 'moStyles';
    st.textContent = [
      // Maintenance tab never looks locked
      '.tab-bar.locked-checklist .tab-btn#maintenanceTabBtn,.tab-bar.locked-scan .tab-btn#maintenanceTabBtn,.tab-bar.locked-params .tab-btn#maintenanceTabBtn{opacity:1;pointer-events:auto;}',
      '.tab-bar.locked-checklist .tab-btn#maintenanceTabBtn .tab-icon::after,.tab-bar.locked-scan .tab-btn#maintenanceTabBtn .tab-icon::after,.tab-bar.locked-params .tab-btn#maintenanceTabBtn .tab-icon::after{content:none;}',
      // No run: no machine to take out of a run
      'body.dcp-no-run #mbBox{display:none!important;}',
      '#moCard{display:none;margin:0 0 16px;padding:16px;border-radius:var(--btn-radius,8px);border:1px solid var(--border-strong,#D6DAE3);background:var(--bg-subtle,#F7F8FB);}',
      'body.dcp-no-run #moCard.has-records{display:block;}',
      '#moCard .mo-t{font-weight:800;color:var(--text-main,#0F172A);font-size:.95rem;letter-spacing:-.01em;}',
      '#moCard .mo-s{color:var(--text-soft,#64748B);font-size:.8rem;font-weight:600;margin:2px 0 12px;}',
      '#moSaveBtn{width:100%;min-height:56px;border:1px solid var(--brand,#1F9D6B);border-radius:var(--btn-radius,8px);background:var(--brand,#1F9D6B);color:#fff;font:inherit;font-size:1rem;font-weight:700;cursor:pointer;touch-action:manipulation;display:flex;align-items:center;justify-content:center;gap:8px;}',
      '#moSaveBtn:hover{background:var(--brand-hover,#178A5C);}',
      '#moSaveBtn:active{transform:translateY(1px);}',
      '#moSaveBtn svg{width:20px;height:20px;}',
      '#moModal{position:fixed;inset:0;z-index:100260;background:rgba(16,24,40,.45);display:flex;align-items:center;justify-content:center;padding:20px;}',
      '#moModal .mo-box{background:var(--bg-surface,#fff);border:1px solid var(--border,#E6E8EF);border-radius:var(--card-radius,12px);max-width:560px;width:100%;max-height:calc(100vh - 40px);overflow:auto;padding:20px;box-shadow:var(--shadow-pop,0 12px 32px rgba(16,24,40,.14));box-sizing:border-box;}',
      '#moModal h3{margin:0 0 6px;padding-bottom:12px;border-bottom:1px solid var(--border,#E6E8EF);font-size:1rem;font-weight:800;letter-spacing:-.01em;color:var(--text-main,#0F172A);}',
      '#moModal .mo-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid var(--border,#E6E8EF);}',
      '#moModal .mo-lbl{width:90px;flex:none;font-weight:700;color:var(--text-muted,#475569);font-size:.85rem;}',
      '#moModal .mo-val{flex:1;min-width:0;font-weight:700;color:var(--text-main,#0F172A);font-size:1rem;}',
      '#moModal .mo-val.empty{color:var(--red,#E5484D);}',
      '#moModal .mo-mini{min-height:44px;padding:0 16px;border-radius:var(--btn-radius,8px);border:1px solid var(--border-strong,#D6DAE3);background:var(--bg-surface,#fff);color:var(--text-main,#0F172A);font:inherit;font-weight:700;cursor:pointer;}',
      '#moModal ul{margin:6px 0 0;padding:0;list-style:none;}',
      '#moModal li{padding:10px 12px;margin-top:6px;border-radius:var(--btn-radius,8px);background:var(--bg-subtle,#F7F8FB);border:1px solid var(--border,#E6E8EF);font-size:.9rem;color:var(--text-main,#0F172A);}',
      '#moModal li b{margin-right:8px;color:var(--text-muted,#475569);}',
      '#moModal .mo-btns{display:grid;grid-template-columns:1fr 2fr;gap:10px;margin-top:18px;}',
      '#moModal .mo-btns button{min-height:56px;border-radius:var(--btn-radius,8px);font:inherit;font-size:1rem;font-weight:700;cursor:pointer;border:1px solid var(--border-strong,#D6DAE3);background:var(--bg-surface,#fff);color:var(--text-main,#0F172A);}',
      '#moModal .mo-btns .mo-ok{background:var(--brand,#1F9D6B);border-color:var(--brand,#1F9D6B);color:#fff;}',
      '#moModal .mo-btns .mo-ok:disabled{background:var(--bg-inset,#EEF1F6);border-color:var(--bg-inset,#EEF1F6);color:var(--text-soft,#64748B);cursor:not-allowed;}'
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ---------- card under the records ---------- */
  var SAVE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M5 20h14"/></svg>';
  function ensureCard() {
    var card = $('moCard'); if (card) return card;
    var list = $('maintenance-records-container'); if (!list) return null;
    card = document.createElement('div'); card.id = 'moCard';
    list.parentNode.insertBefore(card, list.nextSibling);
    card.addEventListener('click', function (ev) { if (ev.target.closest('#moSaveBtn')) openConfirm(); });
    return card;
  }
  var lastSig = '';
  function refresh() {
    var noRun = !runInProgress();
    document.body.classList.toggle('dcp-no-run', noRun);
    var card = ensureCard(); if (!card) return;
    var n = records().length;
    card.classList.toggle('has-records', n > 0);
    var sig = lang() + '|' + n;
    if (sig === lastSig) return;
    lastSig = sig;
    card.innerHTML = '<div class="mo-t">' + esc(T('no_run')) + '</div><div class="mo-s">' + esc(T('no_run_sub')) + '</div>' +
      '<button type="button" id="moSaveBtn">' + SAVE_ICON + '<span>' + esc(T('save')) + ' (' + esc(T('records', n)) + ')</span></button>';
  }

  /* ---------- confirm ---------- */
  function openConfirm() {
    if (runInProgress()) { refresh(); return; }
    if (timerRunning()) { toast(T('timer_running')); return; }
    var recs = records(); if (!recs.length) return;
    var old = $('moModal'); if (old) old.remove();
    var w = worker();
    var machine = ($('process') && $('process').value) || Q.get('machine') || '';
    var el = document.createElement('div'); el.id = 'moModal';
    el.innerHTML = '<div class="mo-box"><h3>' + esc(T('title')) + '</h3>' +
      '<div class="mo-row"><div class="mo-lbl">' + esc(T('machine')) + '</div><div class="mo-val">' + esc(machine) + '</div></div>' +
      '<div class="mo-row"><div class="mo-lbl">' + esc(T('worker')) + '</div><div class="mo-val' + (w ? '' : ' empty') + '">' + esc(w || T('need_worker')) + '</div>' +
      '<button type="button" class="mo-mini" data-mo="worker">' + esc(w ? T('change') : T('pick_worker')) + '</button></div>' +
      '<div class="mo-row" style="border:none;display:block"><div class="mo-lbl" style="width:auto">' + esc(T('records', recs.length)) + '</div><ul>' +
      recs.map(function (r) { return '<li><b>' + esc((r.startTime || '') + '–' + (r.endTime || '')) + '</b>' + esc(r.comment || '') + '</li>'; }).join('') + '</ul></div>' +
      '<div class="mo-btns"><button type="button" data-mo="cancel">' + esc(T('cancel')) + '</button>' +
      '<button type="button" class="mo-ok" data-mo="ok"' + (w ? '' : ' disabled') + '>' + esc(T('save')) + '</button></div></div>';
    document.body.appendChild(el);
    el.addEventListener('click', function (ev) {
      var a = ev.target.closest('[data-mo]'); if (!a) return;
      var act = a.getAttribute('data-mo');
      if (act === 'cancel') { el.remove(); return; }
      if (act === 'worker') { el.remove(); pickWorker(openConfirm); return; }
      if (act === 'ok' && worker()) { a.disabled = true; a.textContent = T('saving'); save(el); }
    });
  }

  // The tablet's own worker list (sets the operator); reopen the confirm once a name is chosen
  function pickWorker(then) {
    var input = $('Machine Operator');
    if (!input || typeof openWorkerModal !== 'function') { then(); return; }
    var done = false;
    function onChange() { if (done) return; done = true; input.removeEventListener('change', onChange); setTimeout(then, 50); }
    input.addEventListener('change', onChange);
    openWorkerModal(0);
    // Closed without choosing: stop listening
    var modal = $('workerNameModal');
    if (!modal) return;            // can't tell when it closes: keep listening for the name
    var iv = setInterval(function () {
      if (done) { clearInterval(iv); return; }
      if (modal.style.display === 'none') { clearInterval(iv); input.removeEventListener('change', onChange); if (worker()) { done = true; then(); } }
    }, 400);
  }

  /* ---------- upload ---------- */
  async function photoPayload(recs) {
    var out = [];
    for (var i = 0; i < recs.length; i++) {
      var r = recs[i];
      var photos = Array.isArray(r.photos) ? r.photos : [];
      for (var j = 0; j < photos.length; j++) {
        var p = photos[j];
        try {
          var b64 = typeof getMaintenancePhotoBase64 === 'function' ? await getMaintenancePhotoBase64(p) : p.base64;
          if (!b64 || !p.id || !p.timestamp) continue;
          var dataUrl = b64.indexOf('data:') === 0 ? b64 : 'data:image/jpeg;base64,' + b64;
          if (typeof compressBase64Image === 'function') dataUrl = await compressBase64Image(dataUrl, 1024, 0.8);
          out.push({ base64: dataUrl.split(',')[1] || dataUrl, id: p.id, timestamp: p.timestamp, maintenanceRecordId: r.id });
        } catch (e) { console.warn('[DCP maintenance only] photo skipped:', e); }
      }
    }
    return out;
  }
  function minutesOf(r) {
    try { if (typeof calculateDuration === 'function') return calculateDuration(r.startTime, r.endTime) || 0; } catch (e) { }
    return 0;
  }
  async function save(modalEl) {
    var url = srv();
    if (!url) { toast(T('no_server')); modalEl.remove(); return; }
    var recs = records().slice();
    try {
      var images = await photoPayload(recs);
      var total = recs.reduce(function (a, r) { return a + minutesOf(r); }, 0);
      var body = {
        工場: ($('selected工場') && $('selected工場').value) || Q.get('filter') || '',
        設備: ($('process') && $('process').value) || Q.get('machine') || '',
        Date: ymd(new Date()),
        Worker_Name: worker(),
        Maintenance_Data: {
          // same fields the normal submit sends (blade fields included)
          records: recs.map(function (r) {
            var o = { id: r.id, startTime: r.startTime, endTime: r.endTime, comment: r.comment, timestamp: r.timestamp };
            if (r.type) o.type = r.type;
            if (Array.isArray(r.blades)) o.blades = r.blades;
            if (Array.isArray(r.machines)) o.machines = r.machines;
            else if (r.machine) o.machines = [r.machine];
            return o;
          }),
          totalMinutes: total,
          totalHours: Math.round(total / 60 * 100) / 100
        },
        maintenanceImages: images
      };
      var res = await fetch(url + '/submitMaintenanceOnly', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.success) throw new Error(data.error || ('HTTP ' + res.status));
      clearSaved(recs);
      log('Maintenance saved (no run)', 'Completed', { records: recs.length, photos: images.length, worker: body.Worker_Name, insertedId: data.insertedId });
      modalEl.remove();
      toast(T('saved'));
    } catch (e) {
      console.error('[DCP maintenance only] save failed:', e);
      log('Maintenance saved (no run)', 'Failed', { error: String(e && e.message || e), records: recs.length });
      modalEl.remove();
      if (typeof showAlert === 'function') showAlert(T('failed')); else toast(T('failed'));
    }
  }
  // Drop the saved records (only those, by id) and their photo blobs
  function clearSaved(saved) {
    var ids = saved.map(function (r) { return r.id; });
    var list = records();
    for (var i = list.length - 1; i >= 0; i--) if (ids.indexOf(list[i].id) >= 0) list.splice(i, 1);
    saved.forEach(function (r) {
      (r.photos || []).forEach(function (p) { try { if (typeof maintenanceDB !== 'undefined' && p && p.id) maintenanceDB.deletePhoto(p.id); } catch (e) { } });
    });
    try { if (typeof saveMaintenanceRecords === 'function') saveMaintenanceRecords(); } catch (e) { }
    try { if (typeof renderMaintenanceRecords === 'function') renderMaintenanceRecords(); } catch (e) { }
    try { if (typeof calculateTotalMachineTroubleTime === 'function') calculateTotalMachineTroubleTime(); } catch (e) { }
    lastSig = '';
    refresh();
  }

  /* ---------- start ---------- */
  function start() {
    injectStyles();
    refresh();
    setInterval(refresh, 1500);   // cheap: a class toggle + a count
    document.addEventListener('languageChanged', function () { lastSig = ''; refresh(); });
    if (typeof window.updateTabLock === 'function') window.updateTabLock();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 900); }); else setTimeout(start, 900);
})();
