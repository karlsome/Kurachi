/* ============================================================================
   DCP interactive: blade replacement (刃物交換) on CNC tablets.
   Loaded after "DCP interactive backend.js"; never on ?filter=SCNA.

   - Text follows the tablet's language dropdown (ja / en / pt / vi, i18n.js appLanguage + languageChanged).
   - Maintenance tab gets a 「刃物交換」 button (only when every machine of the tablet is
     setsubiDB machineType "CNC", same rule as isPressMachine()).
   - It opens a step-by-step picker (a tap only highlights, OK moves on, Back goes back):
     machine (paired tablets only, e.g. OZNC04,OZNC06) → heads (SP4 / SP6 / SP3, one or more) →
     one step per head to pick its blade from Sasaki_Coating_MasterDB.NCBladeDB (thumbnail cards,
     preloaded in the background when the tablet opens).
     SP4 starts on E21-1 and SP6 on Z045a; SP3 has no default.
   - 「開始」 saves the choice (localStorage, reload proof) and starts the normal maintenance timer. When the
     timer ends, showQuickMaintenanceReasonModal skips the reason list and saves the record as
       { comment: "刃物交換", type: "bladeReplacement", blades: [{ head, bladeId, bladeName }], machines? }
   - The 刃物交換 quick reason after a normal timer opens the same picker in "save" mode (time already measured).
   - Record shape is the one pressDB was standardized to on 2026-12-08 (freyaAdmin2 Equipment History reads it).
   - Blade change mode: while the 刃物交換 timer runs, the chosen machine's miniPC listener is put in blade change
     mode (/request?maintenance=1&reason=blade_change): no pause, a cancel mid-cut is not locked / no leader call,
     test cuts are not counted. Ended when the timer ends; the listener also ends it by itself 60 min after the start.
   ============================================================================ */
(function () {
  'use strict';
  var Q = new URLSearchParams(location.search);
  if ((Q.get('filter') || '') === 'SCNA') return;

  var HEADS = ['SP4', 'SP6', 'SP3'];
  var HEAD_DEFAULT = { SP4: 'E21-1', SP6: 'Z045a' };
  // Other repair kinds: the saved comment (value) stays Japanese; other: true = typed at the end
  var REPAIRS = [
    { value: 'ベルト', ja: 'ベルト', en: 'Belt', pt: 'Correia', vi: 'Băng tải' },
    { value: 'バキューム', ja: 'バキューム', en: 'Vacuum', pt: 'Vácuo', vi: 'Hút chân không' },
    { value: '配管・エアー', ja: '配管・エアー', en: 'Pipe / air', pt: 'Tubulação / ar', vi: 'Ống / khí' },
    { value: '機械に送信できない', ja: '機械に送信できない', en: 'Cannot send to machine', pt: 'Não envia para a máquina', vi: 'Không gửi được tới máy' },
    { value: '清掃', ja: '清掃', en: 'Cleaning', pt: 'Limpeza', vi: 'Vệ sinh' },
    { value: 'その他', ja: 'その他', en: 'Other', pt: 'Outro', vi: 'Khác', other: true }
  ];

  // ── text, in the language of the tablet's dropdown (i18n.js: appLanguage) ──────
  var TEXT = {
    ja: {
      title: '刃物交換', button: '刃物交換',
      step: 'ステップ {n}',
      q_machine: 'どの機械の刃物を交換しましたか？', q_machine_sub: '1台または両方を選んでください',
      q_heads: 'どのヘッドを交換しましたか？', q_heads_sub: '複数選択できます',
      q_blade: '{head} に付けた刃物は？', q_blade_sub: '使用した刃物をタップしてください',
      head_SP4: 'フルカット', head_SP6: 'ハーフカット', head_SP3: 'パンチ刃', head_name_SP3: 'SP3（パンチ刃）',
      loading: '読み込み中...', no_blades: '刃物マスタを読み込めません',
      ok: 'OK', start: '開始', save: '保存', cancel: 'キャンセル', back: '戻る',
      overlay: '刃物交換',
      hint_blade: '刃物を交換した時', other_repair: 'その他の修理（タイマー）', hint_other: 'ベルト・バキューム・配管・送信など',
      hint_broken: '長時間の停止・リーダー承認', add_manual_link: 'タイマーを忘れた場合：手動で追加',
      r_title: 'その他の修理', q_r_machine: 'どの機械を修理しますか？', q_r_machine_sub: '1台または両方を選んでください', q_repair: '何を修理しますか？', q_repair_sub: '1つ選んでからタイマーを開始します', r_other_sub: '終わったら内容を入力', overlay_repair: '修理'
    },
    en: {
      title: 'Blade replacement', button: 'Blade replacement',
      step: 'Step {n}',
      q_machine: 'Which machine got the new blade?', q_machine_sub: 'Choose one or both',
      q_heads: 'Which heads were replaced?', q_heads_sub: 'You can choose more than one',
      q_blade: 'Which blade did you put on {head}?', q_blade_sub: 'Tap the blade you used',
      head_SP4: 'Full cut', head_SP6: 'Half cut', head_SP3: 'Punch blade', head_name_SP3: 'SP3 (punch blade)',
      loading: 'Loading...', no_blades: 'Could not load the blade list',
      ok: 'OK', start: 'Start timer', save: 'Save', cancel: 'Cancel', back: 'Back',
      overlay: 'Blade replacement',
      hint_blade: 'When you changed a blade', other_repair: 'Other repair (timer)', hint_other: 'Belt, vacuum, pipe, sending...',
      hint_broken: 'Long stop, leader QR', add_manual_link: 'Forgot the timer? Add manually',
      r_title: 'Other repair', q_r_machine: 'Which machine are you repairing?', q_r_machine_sub: 'Choose one or both', q_repair: 'What are you repairing?', q_repair_sub: 'Choose one, then start the timer', r_other_sub: 'Type it when you finish', overlay_repair: 'Repair'
    },
    pt: {
      title: 'Troca de lâmina', button: 'Troca de lâmina',
      step: 'Etapa {n}',
      q_machine: 'Em qual máquina a lâmina foi trocada?', q_machine_sub: 'Escolha uma ou as duas',
      q_heads: 'Quais cabeçotes foram trocados?', q_heads_sub: 'Pode escolher mais de um',
      q_blade: 'Qual lâmina foi colocada no {head}?', q_blade_sub: 'Toque na lâmina usada',
      head_SP4: 'Corte total', head_SP6: 'Meio corte', head_SP3: 'Lâmina de punção', head_name_SP3: 'SP3 (lâmina de punção)',
      loading: 'Carregando...', no_blades: 'Não foi possível carregar a lista de lâminas',
      ok: 'OK', start: 'Iniciar timer', save: 'Salvar', cancel: 'Cancelar', back: 'Voltar',
      overlay: 'Troca de lâmina',
      hint_blade: 'Quando trocou uma lâmina', other_repair: 'Outro reparo (timer)', hint_other: 'Correia, vácuo, tubulação, envio...',
      hint_broken: 'Parada longa, QR do líder', add_manual_link: 'Esqueceu o timer? Adicionar manualmente',
      r_title: 'Outro reparo', q_r_machine: 'Qual máquina está consertando?', q_r_machine_sub: 'Escolha uma ou as duas', q_repair: 'O que está consertando?', q_repair_sub: 'Escolha um e inicie o timer', r_other_sub: 'Digite ao terminar', overlay_repair: 'Reparo'
    },
    vi: {
      title: 'Thay lưỡi dao', button: 'Thay lưỡi dao',
      step: 'Bước {n}',
      q_machine: 'Đã thay lưỡi dao ở máy nào?', q_machine_sub: 'Chọn một hoặc cả hai',
      q_heads: 'Đã thay đầu dao nào?', q_heads_sub: 'Có thể chọn nhiều',
      q_blade: 'Lưỡi dao nào đã lắp vào {head}?', q_blade_sub: 'Chạm vào lưỡi dao đã dùng',
      head_SP4: 'Cắt đứt', head_SP6: 'Cắt nửa', head_SP3: 'Lưỡi đột', head_name_SP3: 'SP3 (lưỡi đột)',
      loading: 'Đang tải...', no_blades: 'Không tải được danh sách lưỡi dao',
      ok: 'OK', start: 'Bắt đầu', save: 'Lưu', cancel: 'Hủy', back: 'Quay lại',
      overlay: 'Thay lưỡi dao',
      hint_blade: 'Khi thay lưỡi dao', other_repair: 'Sửa chữa khác (hẹn giờ)', hint_other: 'Băng tải, hút, ống, gửi dữ liệu...',
      hint_broken: 'Dừng lâu, cần QR tổ trưởng', add_manual_link: 'Quên bấm giờ? Thêm thủ công',
      r_title: 'Sửa chữa khác', q_r_machine: 'Đang sửa máy nào?', q_r_machine_sub: 'Chọn một hoặc cả hai', q_repair: 'Đang sửa gì?', q_repair_sub: 'Chọn một rồi bắt đầu hẹn giờ', r_other_sub: 'Nhập khi xong', overlay_repair: 'Sửa chữa'
    }
  };
  function lang() {
    try { if (typeof getCurrentLanguage === 'function') return getCurrentLanguage(); } catch (e) { }
    try { return localStorage.getItem('appLanguage') || 'ja'; } catch (e) { return 'ja'; }
  }
  function T(key, vars) {
    var dict = TEXT[lang()] || TEXT.ja;
    var str = (key in dict) ? dict[key] : TEXT.ja[key];
    if (vars) Object.keys(vars).forEach(function (k) { str = str.replace('{' + k + '}', vars[k]); });
    return str;
  }
  function headHint(h) { return T('head_' + h) || ''; }
  function headName(h) { return h === 'SP3' ? T('head_name_SP3') : h; }
  var BLADE_CACHE_KEY = 'DCP_NCBladeDB';

  function prefix() { return window.breakPrefix || 'kurachi_'; }
  function pendingKey() { return prefix() + 'pendingBladeReplacement'; }

  function machinesOfTablet() {
    try { if (typeof tabletMachineNames === 'function') return tabletMachineNames(); } catch (e) { }
    return String(Q.get('machine') || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }

  function isBladePickerTablet() {
    try { return typeof isPressMachine === 'function' ? !isPressMachine() : true; } catch (e) { return false; }
  }

  // ── pending choice (between 開始 and the end of the timer) ─────────────────────
  function readPending() {
    try {
      var raw = localStorage.getItem(pendingKey());
      if (!raw) return null;
      var p = JSON.parse(raw);
      return p && Array.isArray(p.blades) && p.blades.length ? p : null;
    } catch (e) { return null; }
  }
  // Only one choice can wait for the timer: a new blade choice drops an older repair choice and vice versa
  function writePending(p) { try { localStorage.setItem(pendingKey(), JSON.stringify(p)); localStorage.removeItem(repairKey()); } catch (e) { } }
  function clearPending() { try { localStorage.removeItem(pendingKey()); } catch (e) { } updateOverlayInfo(); }
  // Other repair: kind (+ machine on a paired tablet) chosen before the timer
  function repairKey() { return prefix() + 'pendingRepair'; }
  function readPendingRepair() { try { var r = localStorage.getItem(repairKey()); return r ? JSON.parse(r) : null; } catch (e) { return null; } }
  function writePendingRepair(p) { try { localStorage.setItem(repairKey(), JSON.stringify(p)); localStorage.removeItem(pendingKey()); } catch (e) { } }
  function clearPendingRepair() { try { localStorage.removeItem(repairKey()); } catch (e) { } updateOverlayInfo(); }
  function repairLabel(value) {
    var r = REPAIRS.find(function (x) { return x.value === value; });
    return r ? (r[lang()] || r.ja) : value;
  }

  function bladeSummaryText(rec) {
    if (!rec) return '';
    var parts = (rec.blades || []).map(function (b) { return b.head + ' ' + (b.bladeName || '—'); });
    var txt = parts.join(', ');
    if (rec.machines && rec.machines.length) txt = rec.machines.join(', ') + ': ' + txt;
    return txt;
  }

  // ── NCBladeDB (cached for offline) ─────────────────────────────────────────────
  var bladeList = null;
  function readCachedBlades() {
    try { var c = JSON.parse(localStorage.getItem(BLADE_CACHE_KEY) || 'null'); return Array.isArray(c) ? c : null; } catch (e) { return null; }
  }
  function loadBlades() {
    var url = (window.serverURL || 'https://kurachi.onrender.com') + '/queries';
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dbName: 'Sasaki_Coating_MasterDB', collectionName: 'NCBladeDB', query: {} })
    })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (list) {
        if (!Array.isArray(list)) throw new Error('bad response');
        var slim = list.filter(function (b) { return b && b.name && !b._archived; }).map(function (b) {
          return { id: String((b._id && b._id.$oid) || b._id || ''), name: String(b.name), imageURL: b.imageURL || '' };
        }).sort(function (a, b) { return a.name.localeCompare(b.name, 'ja', { numeric: true }); });
        try { localStorage.setItem(BLADE_CACHE_KEY, JSON.stringify(slim)); } catch (e) { }
        bladeList = slim;
        preloadThumbs(slim);
        return slim;
      })
      .catch(function (err) {
        console.warn('NCBladeDB load failed, using cache', err);
        bladeList = readCachedBlades() || [];
        preloadThumbs(bladeList);
        return bladeList;
      });
  }

  // Pictures are fetched once in the background so the blade step shows them at once
  var preloaded = {};
  function preloadThumbs(list) {
    (list || []).forEach(function (b) {
      if (!b.imageURL || preloaded[b.imageURL]) return;
      var img = new Image();
      img.decoding = 'async';
      img.src = b.imageURL;
      preloaded[b.imageURL] = img;
    });
  }

  // ── styles ─────────────────────────────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById('brp-styles')) return;
    var css = [
      // ── pickers: same look as the DCP cards / modals (design tokens from DCP interactive.html) ──
      '.brp-overlay{position:fixed;inset:0;background:rgba(16,24,40,.45);z-index:10001;display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box;font-family:inherit;}',
      '.brp-sheet{background:var(--bg-surface,#fff);border:1px solid var(--border,#E6E8EF);border-radius:var(--card-radius,12px);width:100%;max-width:760px;max-height:calc(100vh - 40px);display:flex;flex-direction:column;overflow:hidden;box-shadow:var(--shadow-pop,0 12px 32px rgba(16,24,40,.14));}',
      '.brp-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid var(--border,#E6E8EF);}',
      '.brp-stepno{font-size:.75rem;font-weight:700;color:var(--text-soft,#64748B);margin-bottom:2px;}',
      '.brp-title{font-size:1rem;font-weight:800;letter-spacing:-.01em;color:var(--text-main,#0F172A);}',
      '.brp-x{width:44px;height:44px;flex:none;border:1px solid var(--border-strong,#D6DAE3);background:var(--bg-surface,#fff);border-radius:var(--btn-radius,8px);display:flex;align-items:center;justify-content:center;color:var(--text-muted,#475569);cursor:pointer;}',
      '.brp-x svg{width:20px;height:20px;}',
      '.brp-body{flex:1 1 auto;overflow-y:auto;padding:20px;-webkit-overflow-scrolling:touch;}',
      '.brp-q{font-size:1.15rem;font-weight:800;letter-spacing:-.01em;color:var(--text-main,#0F172A);margin-bottom:16px;line-height:1.3;}',
      '.brp-q span{display:block;font-size:.85rem;font-weight:600;color:var(--text-soft,#64748B);margin-top:4px;}',
      '.brp-grid{display:grid;gap:12px;}',
      '.brp-grid-2{grid-template-columns:repeat(2,1fr);}',
      '.brp-grid-3{grid-template-columns:repeat(3,1fr);}',
      '.brp-grid-blades{grid-template-columns:repeat(auto-fill,minmax(160px,1fr));}',
      '.brp-card{position:relative;min-height:96px;border:1px solid var(--border-strong,#D6DAE3);background:var(--bg-surface,#fff);border-radius:var(--btn-radius,8px);padding:14px;font-family:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;color:var(--text-main,#0F172A);-webkit-tap-highlight-color:transparent;touch-action:manipulation;transition:background .18s ease,border-color .18s ease;}',
      '.brp-card:active{transform:translateY(1px);}',
      '.brp-card .brp-big{font-size:1.5rem;font-weight:800;letter-spacing:-.01em;}',
      '.brp-card .brp-small{font-size:.75rem;color:var(--text-soft,#64748B);font-weight:600;}',
      '.brp-card.on{border-color:var(--brand,#1F9D6B);background:var(--brand-soft,#E7F5EF);color:var(--brand,#1F9D6B);box-shadow:inset 0 0 0 1px var(--brand,#1F9D6B);}',
      '.brp-card.on .brp-small{color:var(--brand,#1F9D6B);}',
      '.brp-tick{position:absolute;top:8px;right:8px;width:24px;height:24px;border-radius:50%;background:var(--brand,#1F9D6B);color:#fff;display:none;align-items:center;justify-content:center;}',
      '.brp-tick svg{width:14px;height:14px;}',
      '.brp-card.on .brp-tick{display:flex;}',
      '.brp-blade{padding:10px;justify-content:flex-start;}',
      '.brp-thumb{display:block;width:100%;aspect-ratio:5/3;border-radius:6px;background:var(--bg-inset,#EEF1F6);overflow:hidden;}',
      '.brp-thumb img{width:100%;height:100%;object-fit:contain;display:block;}',
      '.brp-bname{font-size:1rem;font-weight:800;}',
      '.brp-empty{padding:16px;color:var(--text-soft,#64748B);font-size:.95rem;}',
      '.brp-foot{border-top:1px solid var(--border,#E6E8EF);padding:14px 20px;display:flex;flex-direction:column;gap:10px;background:var(--bg-surface,#fff);}',
      '.brp-summary{font-size:.85rem;color:var(--text-muted,#475569);font-weight:700;min-height:1.2em;}',
      '.brp-summary:empty{display:none;}',
      '.brp-actions{display:flex;gap:10px;}',
      '.brp-btn{flex:1;min-height:56px;border-radius:var(--btn-radius,8px);font-family:inherit;font-size:1rem;font-weight:700;letter-spacing:-.01em;cursor:pointer;border:1px solid transparent;touch-action:manipulation;line-height:1.2;}',
      '.brp-btn:active{transform:translateY(1px);}',
      '.brp-cancel{flex:0 0 32%;background:var(--bg-surface,#fff);color:var(--text-main,#0F172A);border-color:var(--border-strong,#D6DAE3);}',
      '.brp-go{background:var(--brand,#1F9D6B);color:#fff;}',
      '.brp-go:disabled{background:var(--bg-inset,#EEF1F6);color:var(--text-soft,#64748B);cursor:not-allowed;transform:none;}',
      // ── maintenance tab buttons (non-CNC fallback look) ──
      '#bladeReplacementButton{min-height:56px;font-size:1.05rem;margin-bottom:12px;display:flex;align-items:center;justify-content:center;gap:8px;width:100%;border-radius:var(--btn-radius,8px);border:1px solid var(--blue,#2E6FF2);background:var(--blue,#2E6FF2);color:#fff;font-weight:700;font-family:inherit;cursor:pointer;touch-action:manipulation;}',
      // ── CNC layout: Production-tab style action cards ──
      '#brpActionGrid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;margin-bottom:12px;}',
      'body.brp-cnc-layout #bladeReplacementButton,body.brp-cnc-layout #maintenanceStartButton{display:grid!important;grid-template-columns:auto 1fr;grid-template-rows:auto auto;align-content:center;align-items:center;column-gap:14px;row-gap:2px;text-align:left;justify-items:start;height:auto!important;min-height:120px;margin:0!important;padding:16px 18px;border-radius:var(--btn-radius,8px);font-size:1.05rem!important;font-weight:700;width:100%;}',
      'body.brp-cnc-layout #bladeReplacementButton svg,body.brp-cnc-layout #maintenanceStartButton svg{grid-row:1 / 3;width:28px;height:28px;margin:0!important;stroke-width:1.7;}',
      'body.brp-cnc-layout #maintenanceStartButton{background:var(--bg-surface,#fff);border:1px solid var(--border-strong,#D6DAE3);color:var(--text-main,#0F172A);}',
      'body.brp-cnc-layout #maintenanceStartButton:hover{background:var(--bg-subtle,#F7F8FB);border-color:var(--brand,#1F9D6B);}',
      'body.brp-cnc-layout #maintenanceStartButton svg{stroke:var(--brand,#1F9D6B);}',
      'body.brp-cnc-layout #bladeReplacementButton:hover{background:var(--blue-hover,#1F5DD8);border-color:var(--blue-hover,#1F5DD8);}',
      '.brp-hint{font-size:.75rem;font-weight:600;line-height:1.3;}',
      'body.brp-cnc-layout #bladeReplacementButton .brp-hint{color:rgba(255,255,255,.85);}',
      'body.brp-cnc-layout #maintenanceStartButton .brp-hint{color:var(--text-soft,#64748B);}',
      'body.brp-cnc-layout #mbBox{margin-bottom:4px;}',
      'body.brp-cnc-layout #add-maintenance-btn{background:none!important;border:none!important;box-shadow:none!important;min-height:44px;width:100%;color:var(--text-soft,#64748B);font-size:.85rem;font-weight:700;text-decoration:underline;text-underline-offset:3px;margin-bottom:12px!important;}',
      '#maintenanceBladeInfo{margin:6px 0 0;font-size:1.15rem;font-weight:800;color:#fff;background:rgba(255,255,255,.15);padding:8px 16px;border-radius:8px;}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'brp-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  var ICON_CUT = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>';
  var ICON_X = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
  var ICON_TICK = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  // ── picker (step by step, like the rest of DCP) ────────────────────────────────
  // Steps: [machine (paired tablets only)] → heads → one blade step per chosen head.
  // A tap only highlights; OK moves on. The last OK starts the timer ('start') or saves ('save').
  // opts.mode: 'start' | 'save' (time already measured: opts.startStr / opts.endStr)
  function openPicker(opts) {
    opts = opts || {};
    injectStyles();
    var machines = machinesOfTablet();
    var needMachine = machines.length > 1;
    var state = {
      machines: needMachine ? [] : machines.slice(),
      heads: [],          // chosen heads, in HEADS order
      blade: {},          // head -> blade name
      step: 0
    };

    function steps() {
      var list = [];
      if (needMachine) list.push({ kind: 'machine' });
      list.push({ kind: 'heads' });
      state.heads.forEach(function (h) { list.push({ kind: 'blade', head: h }); });
      return list;
    }

    var ov = document.createElement('div');
    ov.className = 'brp-overlay';
    ov.id = 'bladeReplacementPicker';
    ov.innerHTML =
      '<div class="brp-sheet" role="dialog" aria-modal="true">' +
      '  <div class="brp-head"><div><div class="brp-stepno"></div><div class="brp-title"></div></div>' +
      '    <button type="button" class="brp-x" data-act="close" aria-label="close">' + ICON_X + '</button></div>' +
      '  <div class="brp-body"></div>' +
      '  <div class="brp-foot"><div class="brp-summary"></div>' +
      '    <div class="brp-actions">' +
      '      <button type="button" class="brp-btn brp-cancel" data-act="back"></button>' +
      '      <button type="button" class="brp-btn brp-go" data-act="ok"></button>' +
      '    </div></div>' +
      '</div>';
    document.body.appendChild(ov);
    var body = ov.querySelector('.brp-body');
    var okBtn = ov.querySelector('[data-act="ok"]');
    var backBtn = ov.querySelector('[data-act="back"]');
    var stepNo = ov.querySelector('.brp-stepno');
    var titleEl = ov.querySelector('.brp-title');
    var summary = ov.querySelector('.brp-summary');

    function bladeByName(name) { return (bladeList || []).find(function (b) { return b.name === name; }) || null; }
    function current() { return steps()[state.step]; }

    // Whole step is drawn once; taps only toggle classes (pictures never reload)
    function renderStep() {
      var list = steps();
      var st = list[state.step];
      // Only the current number: the total grows once the heads are chosen
      stepNo.textContent = T('step', { n: state.step + 1 });
      titleEl.textContent = T('title');
      var html = '';
      if (st.kind === 'machine') {
        html += '<div class="brp-q">' + esc(T('q_machine')) + '<span>' + esc(T('q_machine_sub')) + '</span></div><div class="brp-grid brp-grid-2">';
        machines.forEach(function (m) {
          html += '<button type="button" class="brp-card' + (state.machines.indexOf(m) >= 0 ? ' on' : '') + '" data-machine="' + esc(m) + '">' +
            '<span class="brp-tick">' + ICON_TICK + '</span><span class="brp-big">' + esc(m) + '</span></button>';
        });
        html += '</div>';
      } else if (st.kind === 'heads') {
        html += '<div class="brp-q">' + esc(T('q_heads')) + '<span>' + esc(T('q_heads_sub')) + '</span></div><div class="brp-grid brp-grid-3">';
        HEADS.forEach(function (h) {
          html += '<button type="button" class="brp-card' + (state.heads.indexOf(h) >= 0 ? ' on' : '') + '" data-head="' + h + '">' +
            '<span class="brp-tick">' + ICON_TICK + '</span><span class="brp-big">' + h + '</span>' +
            (headHint(h) ? '<span class="brp-small">' + esc(headHint(h)) + '</span>' : '') + '</button>';
        });
        html += '</div>';
      } else {
        var h = st.head;
        if (!state.blade[h] && HEAD_DEFAULT[h] && bladeByName(HEAD_DEFAULT[h])) state.blade[h] = HEAD_DEFAULT[h];
        html += '<div class="brp-q">' + esc(T('q_blade', { head: headName(h) })) + '<span>' + esc(T('q_blade_sub')) + '</span></div>';
        if (bladeList === null) {
          html += '<div class="brp-empty">' + esc(T('loading')) + '</div>';
        } else if (!bladeList.length) {
          html += '<div class="brp-empty">' + esc(T('no_blades')) + '</div>';
        } else {
          html += '<div class="brp-grid brp-grid-blades">';
          bladeList.forEach(function (b) {
            html += '<button type="button" class="brp-card brp-blade' + (state.blade[h] === b.name ? ' on' : '') + '" data-blade="' + esc(b.name) + '">' +
              '<span class="brp-tick">' + ICON_TICK + '</span>' +
              '<span class="brp-thumb">' + (b.imageURL ? '<img src="' + esc(b.imageURL) + '" alt="" loading="lazy" decoding="async" width="200" height="120">' : '') + '</span>' +
              '<span class="brp-bname">' + esc(b.name) + '</span></button>';
          });
          html += '</div>';
        }
      }
      body.innerHTML = html;
      body.scrollTop = 0;
      updateFooter();
    }

    function stepDone(st) {
      if (st.kind === 'machine') return state.machines.length > 0;
      if (st.kind === 'heads') return state.heads.length > 0;
      return Boolean(state.blade[st.head]);
    }

    function choiceSoFar() {
      return {
        machines: needMachine ? state.machines : [],
        blades: state.heads.filter(function (h) { return state.blade[h]; }).map(function (h) { return { head: h, bladeName: state.blade[h] }; })
      };
    }

    function updateFooter() {
      var list = steps();
      var st = list[state.step];
      var last = state.step === list.length - 1 && st.kind === 'blade';
      okBtn.disabled = !stepDone(st);
      okBtn.textContent = last ? T(opts.mode === 'save' ? 'save' : 'start') : T('ok');
      backBtn.textContent = state.step === 0 ? T('cancel') : T('back');
      var parts = [];
      if (needMachine && state.machines.length) parts.push(state.machines.join(', '));
      var chosen = choiceSoFar().blades.map(function (b) { return b.head + ' ' + b.bladeName; });
      if (chosen.length) parts.push(chosen.join(', '));
      else if (state.heads.length) parts.push(state.heads.join(', '));
      summary.textContent = parts.join('  ·  ');
    }

    function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }

    function toggleCard(card, on) { card.classList.toggle('on', on); }

    ov.addEventListener('click', function (e) {
      var t = e.target.closest('button');
      if (!t || !ov.contains(t)) return;
      var act = t.dataset.act;
      if (act === 'close') { close(); return; }
      if (act === 'back') {
        if (state.step === 0) { close(); return; }
        state.step--;
        renderStep();
        return;
      }
      if (act === 'ok') {
        if (!stepDone(current())) return;
        if (state.step < steps().length - 1) { state.step++; renderStep(); return; }
        finish();
        return;
      }
      if (t.dataset.machine) {
        var m = t.dataset.machine, i = state.machines.indexOf(m);
        if (i >= 0) state.machines.splice(i, 1); else state.machines.push(m);
        state.machines.sort(function (a, b) { return machines.indexOf(a) - machines.indexOf(b); });
        toggleCard(t, i < 0);
        updateFooter();
        return;
      }
      if (t.dataset.head) {
        var hd = t.dataset.head, j = state.heads.indexOf(hd);
        if (j >= 0) state.heads.splice(j, 1); else state.heads.push(hd);
        state.heads.sort(function (a, b) { return HEADS.indexOf(a) - HEADS.indexOf(b); });
        toggleCard(t, j < 0);
        updateFooter();
        return;
      }
      if (t.dataset.blade) {
        var head = current().head;
        state.blade[head] = t.dataset.blade;
        body.querySelectorAll('[data-blade]').forEach(function (c) { toggleCard(c, c === t); });
        updateFooter();
      }
    });

    function finish() {
      var choice = {
        blades: state.heads.map(function (h) {
          var b = bladeByName(state.blade[h]);
          return { head: h, bladeId: b ? b.id : '', bladeName: state.blade[h] };
        }),
        machines: needMachine ? state.machines.slice() : [],
        chosenAt: new Date().toISOString()
      };
      writePending(choice);
      if (typeof logTabletAction === 'function') {
        logTabletAction('Blade replacement chosen', opts.mode === 'save' ? 'Completed' : 'in-progress', { summary: bladeSummaryText(choice) });
      }
      close();
      if (opts.mode === 'save') {
        // Same path as the end of the timer: pending choice -> photo prompt -> record
        if (typeof showQuickMaintenanceReasonModal === 'function') showQuickMaintenanceReasonModal(opts.startStr, opts.endStr);
      } else {
        startTimerDirect();
        updateOverlayInfo();
        syncBladeMode();
      }
    }

    // Dropdown changed while the picker is open: redraw the step in the new language
    function onLang() { if (ov.parentNode) renderStep(); else document.removeEventListener('languageChanged', onLang); }
    document.addEventListener('languageChanged', onLang);

    renderStep();
    if (bladeList === null || !bladeList.length) {
      loadBlades().then(function () {
        if (ov.parentNode && current().kind === 'blade') renderStep();
      });
    }
  }

  // ── Other repair: choose what (and which machine) before the timer starts ─────
  var bypassStart = false;
  function startTimerDirect() {
    var startBtn = document.getElementById('maintenanceStartButton');
    if (!startBtn) return;
    bypassStart = true;
    try { startBtn.click(); } finally { bypassStart = false; }
  }
  function openRepairPicker() {
    injectStyles();
    var machines = machinesOfTablet();
    var needMachine = machines.length > 1;
    var state = { machines: needMachine ? [] : machines.slice(), reason: '', step: 0 };
    var kinds = needMachine ? ['machine', 'reason'] : ['reason'];

    var ov = document.createElement('div');
    ov.className = 'brp-overlay';
    ov.id = 'repairPicker';
    ov.innerHTML =
      '<div class="brp-sheet" role="dialog" aria-modal="true">' +
      '  <div class="brp-head"><div><div class="brp-stepno"></div><div class="brp-title"></div></div>' +
      '    <button type="button" class="brp-x" data-act="close" aria-label="close">' + ICON_X + '</button></div>' +
      '  <div class="brp-body"></div>' +
      '  <div class="brp-foot"><div class="brp-summary"></div>' +
      '    <div class="brp-actions">' +
      '      <button type="button" class="brp-btn brp-cancel" data-act="back"></button>' +
      '      <button type="button" class="brp-btn brp-go" data-act="ok"></button>' +
      '    </div></div>' +
      '</div>';
    document.body.appendChild(ov);
    var body = ov.querySelector('.brp-body');
    var okBtn = ov.querySelector('[data-act="ok"]');
    var backBtn = ov.querySelector('[data-act="back"]');

    function kind() { return kinds[state.step]; }
    function render() {
      ov.querySelector('.brp-stepno').textContent = T('step', { n: state.step + 1 });
      ov.querySelector('.brp-title').textContent = T('r_title');
      var html = '';
      if (kind() === 'machine') {
        html += '<div class="brp-q">' + esc(T('q_r_machine')) + '<span>' + esc(T('q_r_machine_sub')) + '</span></div><div class="brp-grid brp-grid-2">';
        machines.forEach(function (m) {
          html += '<button type="button" class="brp-card' + (state.machines.indexOf(m) >= 0 ? ' on' : '') + '" data-machine="' + esc(m) + '">' +
            '<span class="brp-tick">' + ICON_TICK + '</span><span class="brp-big">' + esc(m) + '</span></button>';
        });
      } else {
        html += '<div class="brp-q">' + esc(T('q_repair')) + '<span>' + esc(T('q_repair_sub')) + '</span></div><div class="brp-grid brp-grid-3">';
        REPAIRS.forEach(function (r) {
          html += '<button type="button" class="brp-card' + (state.reason === r.value ? ' on' : '') + '" data-reason="' + esc(r.value) + '">' +
            '<span class="brp-tick">' + ICON_TICK + '</span><span class="brp-bname">' + esc(r[lang()] || r.ja) + '</span>' +
            (r.other ? '<span class="brp-small">' + esc(T('r_other_sub')) + '</span>' : '') + '</button>';
        });
      }
      body.innerHTML = html + '</div>';
      foot();
    }
    function done() { return kind() === 'machine' ? state.machines.length > 0 : !!state.reason; }
    function foot() {
      var last = state.step === kinds.length - 1;
      okBtn.disabled = !done();
      okBtn.textContent = last ? T('start') : T('ok');
      backBtn.textContent = state.step === 0 ? T('cancel') : T('back');
      var parts = [];
      if (needMachine && state.machines.length) parts.push(state.machines.join(', '));
      if (state.reason) parts.push(repairLabel(state.reason));
      ov.querySelector('.brp-summary').textContent = parts.join('  ·  ');
    }
    function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); document.removeEventListener('languageChanged', onLang); }
    function onLang() { if (ov.parentNode) render(); }
    document.addEventListener('languageChanged', onLang);

    ov.addEventListener('click', function (e) {
      var t = e.target.closest('button');
      if (!t || !ov.contains(t)) return;
      var act = t.dataset.act;
      if (act === 'close') { close(); return; }
      if (act === 'back') { if (state.step === 0) close(); else { state.step--; render(); } return; }
      if (act === 'ok') {
        if (!done()) return;
        if (state.step < kinds.length - 1) { state.step++; render(); return; }
        var r = REPAIRS.find(function (x) { return x.value === state.reason; }) || {};
        writePendingRepair({ reason: state.reason, other: !!r.other, machines: needMachine ? state.machines.slice() : [], chosenAt: new Date().toISOString() });
        if (typeof logTabletAction === 'function') {
          logTabletAction('Other repair chosen', 'in-progress', { reason: state.reason, machines: needMachine ? state.machines : [] });
        }
        close();
        startTimerDirect();
        updateOverlayInfo();
        return;
      }
      if (t.dataset.machine) {
        var m = t.dataset.machine, i = state.machines.indexOf(m);
        if (i >= 0) state.machines.splice(i, 1); else state.machines.push(m);
        state.machines.sort(function (a, b) { return machines.indexOf(a) - machines.indexOf(b); });
        t.classList.toggle('on', i < 0);
        foot();
        return;
      }
      if (t.dataset.reason) {
        state.reason = t.dataset.reason;
        body.querySelectorAll('[data-reason]').forEach(function (c) { c.classList.toggle('on', c === t); });
        foot();
      }
    });
    render();
  }
  // CNC tablets: a tap on "Other repair" opens the picker instead of starting the timer at once.
  // Capture phase on document runs before the button's own listener.
  document.addEventListener('click', function (e) {
    if (bypassStart || !e.target || !e.target.closest) return;
    var b = e.target.closest('#maintenanceStartButton');
    if (!b || !isBladePickerTablet()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openRepairPicker();
  }, true);

  // ── timer overlay shows what is being replaced ────────────────────────────────
  function updateOverlayInfo() {
    var ov = document.getElementById('maintenanceOverlay');
    if (!ov) return;
    var el = document.getElementById('maintenanceBladeInfo');
    var p = readPending();
    var rp = p ? null : readPendingRepair();
    if (!p && !rp) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('p');
      el.id = 'maintenanceBladeInfo';
      var timer = document.getElementById('maintenanceTimerDisplay');
      if (timer) timer.parentNode.insertBefore(el, timer); else ov.appendChild(el);
    }
    el.textContent = p ? T('overlay') + ': ' + bladeSummaryText(p)
      : T('overlay_repair') + ': ' + repairLabel(rp.reason) + (rp.machines && rp.machines.length ? ' (' + rp.machines.join(', ') + ')' : '');
  }

  // ── button on the maintenance tab ──────────────────────────────────────────────
  function ensureButton() {
    var anchor = document.getElementById('maintenanceStartButton');
    if (!anchor) return null;
    var btn = document.getElementById('bladeReplacementButton');
    if (!btn) {
      injectStyles();
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'bladeReplacementButton';
      btn.innerHTML = ICON_CUT + '<span class="brp-btn-label"></span>';
      btn.addEventListener('click', function () { openPicker({ mode: 'start' }); });
      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    }
    btn.querySelector('.brp-btn-label').textContent = T('button');
    return btn;
  }
  function refreshButton() {
    var btn = ensureButton();
    if (btn) btn.style.display = isBladePickerTablet() ? '' : 'none';
    applyLayout();
  }

  // ── CNC maintenance tab layout ─────────────────────────────────────────────────
  // Blade replacement (most used) → Other repair (the normal timer) → Machine broken down,
  // each with a one-line hint; Add Manually becomes a small "forgot the timer?" link.
  // Press tablets keep the original layout.
  var layoutBusy = false;
  // Only touch the DOM when something differs, so the layout watcher never feeds itself
  function setText(el, txt) { if (el && txt != null && el.textContent !== txt) el.textContent = txt; }
  function hintEl(id) {
    var el = document.getElementById(id);
    if (!el) { el = document.createElement('span'); el.id = id; el.className = 'brp-hint'; }
    return el;
  }
  function applyLayout() {
    if (layoutBusy) return;
    var startBtn = document.getElementById('maintenanceStartButton');
    var bladeBtn = document.getElementById('bladeReplacementButton');
    var addBtn = document.getElementById('add-maintenance-btn');
    if (!startBtn || !bladeBtn) return;
    var parent = startBtn.parentNode;
    var cnc = isBladePickerTablet();
    layoutBusy = true;
    try {
      var startLabel = startBtn.querySelector('[data-i18n="maintenance_start_btn"]');
      var mbBox = document.getElementById('mbBox');
      var mbBtn = document.getElementById('mbBtn');
      if (!cnc) {
        document.body.classList.remove('brp-cnc-layout');
        var g = document.getElementById('brpActionGrid');
        if (g) { while (g.firstChild) g.parentNode.insertBefore(g.firstChild, g); g.remove(); }
        if (typeof _t === 'function') { setText(startLabel, _t('maintenance_start_btn')); setText(addBtn, _t('maintenance_add_manual')); }
        return;
      }
      document.body.classList.add('brp-cnc-layout');
      // order: [blade | other repair] side by side, broken down, add-manually link
      var grid = document.getElementById('brpActionGrid');
      if (!grid) {
        grid = document.createElement('div'); grid.id = 'brpActionGrid';
        startBtn.parentNode.insertBefore(grid, startBtn);
      }
      if (bladeBtn.parentNode !== grid || grid.firstChild !== bladeBtn) grid.insertBefore(bladeBtn, grid.firstChild);
      if (startBtn.parentNode !== grid || bladeBtn.nextSibling !== startBtn) grid.insertBefore(startBtn, bladeBtn.nextSibling);
      parent = grid.parentNode;
      if (mbBox && grid.nextSibling !== mbBox) parent.insertBefore(mbBox, grid.nextSibling);
      var afterBroken = mbBox || grid;
      if (addBtn && afterBroken.nextSibling !== addBtn) parent.insertBefore(addBtn, afterBroken.nextSibling);
      // labels + hints in the dropdown's language
      var hb = hintEl('brpHintBlade'); setText(hb, T('hint_blade')); if (hb.parentNode !== bladeBtn) bladeBtn.appendChild(hb);
      setText(startLabel, T('other_repair'));
      var ho = hintEl('brpHintOther'); setText(ho, T('hint_other')); if (ho.parentNode !== startBtn) startBtn.appendChild(ho);
      if (mbBtn) { var hm = hintEl('brpHintBroken'); setText(hm, T('hint_broken')); if (hm.parentNode !== mbBtn) mbBtn.appendChild(hm); }
      setText(addBtn, T('add_manual_link'));
    } finally {
      layoutBusy = false;
    }
  }
  // The broken-down box is added (and redrawn) by its own script: keep the order and hints
  function watchLayout() {
    var startBtn = document.getElementById('maintenanceStartButton');
    if (!startBtn || typeof MutationObserver === 'undefined') return;
    new MutationObserver(function () { if (!layoutBusy) applyLayout(); })
      .observe(startBtn.closest('.glass-card') || startBtn.parentNode, { childList: true, subtree: true });
  }

  // ── blade change mode on the miniPC listener ────────────────────────────────────
  var BLADE_MODE_MAX_MS = 60 * 60 * 1000;   // same as the listener's MAINTENANCE_MAX_MINUTES
  function bladeModeKey() { return prefix() + 'bladeModeOn'; }
  function readBladeModeOn() { try { return JSON.parse(localStorage.getItem(bladeModeKey()) || '{}') || {}; } catch (e) { return {}; } }
  function writeBladeModeOn(v) { try { localStorage.setItem(bladeModeKey(), JSON.stringify(v)); } catch (e) { } }
  function maintStart() { try { return parseInt(localStorage.getItem(prefix() + 'activeMaintStart') || '', 10) || 0; } catch (e) { return 0; } }
  // machines that should be in blade change mode now: a blade choice is waiting for a running timer
  function bladeModeWanted() {
    var p = readPending(), start = maintStart();
    if (!p || !start) return [];
    return p.machines && p.machines.length ? p.machines : machinesOfTablet();
  }
  var bladeModeBusy = {};
  function sendBladeMode(st, m, on, minutes) {
    var url = 'http://' + st.ip + ':' + st.port + '/request?maintenance=' + (on ? 1 : 0) + '&reason=blade_change' +
      (on ? '&minutes=' + minutes : '') + '&machine=' + encodeURIComponent(m);
    var f = window.__dcpNativeFetch || fetch;
    bladeModeBusy[m] = true;
    return f(url, { cache: 'no-store', signal: AbortSignal.timeout(4000) })
      .then(function (r) { return r.ok; }).catch(function () { return false; })
      .then(function (ok) { bladeModeBusy[m] = false; return ok; });
  }
  function syncBladeMode() {
    var nc = window.DCPNC;
    if (!nc || !nc.cycleStatus || !isBladePickerTablet()) return;
    var want = bladeModeWanted(), start = maintStart(), onFor = readBladeModeOn();
    machinesOfTablet().forEach(function (m) {
      var st = nc.cycleStatus[m];
      if (bladeModeBusy[m] || !st || !st.reachable || !st.maintenanceMode || !st.ip || !st.port) return;
      var left = BLADE_MODE_MAX_MS - (Date.now() - start);
      if (want.indexOf(m) >= 0) {
        // (re)send while the listener is not in the mode: first start, or the listener restarted. Not after the
        // listener's own 60 min limit (it ended the mode on purpose).
        if (st.maintenance || left < 60000) return;
        sendBladeMode(st, m, true, Math.max(1, Math.floor(left / 60000))).then(function (ok) {
          if (!ok) return;
          var o = readBladeModeOn(); o[m] = start; writeBladeModeOn(o);
          console.log('[blade replacement]', m, 'blade change mode on (no pause, no cancel lock, cuts not counted)');
        });
      } else if (onFor[m]) {
        if (!st.maintenance) { var o0 = readBladeModeOn(); delete o0[m]; writeBladeModeOn(o0); return; }
        sendBladeMode(st, m, false).then(function (ok) {
          if (!ok) return;
          var o = readBladeModeOn(); delete o[m]; writeBladeModeOn(o);
          console.log('[blade replacement]', m, 'blade change mode off');
        });
      }
    });
  }
  document.addEventListener('dcp-nc-poll', function () { try { syncBladeMode(); } catch (e) { console.warn('[blade replacement] blade mode', e); } });

  window.isBladePickerTablet = isBladePickerTablet;
  window.openBladeReplacementPicker = openPicker;
  window.readPendingRepair = readPendingRepair;
  window.clearPendingRepair = clearPendingRepair;
  window.openRepairPicker = openRepairPicker;
  window.readPendingBladeReplacement = readPending;
  window.clearPendingBladeReplacement = clearPending;
  window.bladeSummaryText = bladeSummaryText;
  window.refreshBladeReplacementButton = refreshButton;

  document.addEventListener('languageChanged', function () { refreshButton(); updateOverlayInfo(); });

  function init() {
    refreshButton();
    watchLayout();
    updateOverlayInfo();
    if (isBladePickerTablet()) loadBlades();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
