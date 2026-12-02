/* ============================================================================
   Kensa interactive OZE — 小瀬 inspection tablet (phase P3: inline mode)
   Plan + API contract: docs/kensa-interactive-oze-plan.md (sections 3.4, 4.1, 5)

   Link: Kensa interactive OZE.html?filter=小瀬&machine=OZNC02   (or machine=OZNC04,OZNC06 for a pair)
   The inline inspector sits next to the cutter and follows its session:
     - product + live count from the cutter (SSE 'oze_inline' on /sse/factory/<factory>; GET /api/oze-kensa/unit as poll);
       until DCP sends live counts (P4) the product falls back to the machine's running 背番号 ('machine_state')
       and 受入数 can be typed;
     - kensa session on the server (start / heartbeat every 20 s + on change), so the cutter knows an inspector is here
       and a dead tablet's work can be continued on DCP (P6);
     - defects = 不良管理 kensa list (/resolvedDefectList?process=kensaDB), not counter-1..12;
     - 初物 photo optional; submit -> POST /api/oze-kensa/submit.
   Not in P3: label printing (P5), hand-over button (P6), solo / sai (P7), break / maintenance / call leader.
   SCNA is refused: SCNA has its own page ("Kensa interactive.html").
   ============================================================================ */
(function () {
  'use strict';

  /* ---------------- config ---------------- */
  var qs = new URLSearchParams(location.search);
  var FACTORY = (qs.get('filter') || '').trim();
  var MACHINE_PARAM = (qs.get('machine') || '').trim();
  var SERVER = (qs.get('server') || 'https://kurachi.onrender.com').replace(/\/+$/, '');
  //var SERVER = 'http://localhost:3000';
  var UNIT = MACHINE_PARAM.split(',').map(function (m) { return m.trim().toUpperCase(); }).filter(Boolean)
    .filter(function (m, i, a) { return a.indexOf(m) === i; }).sort().join(',');
  var UNIT_MACHINES = UNIT ? UNIT.split(',') : [];
  var LS_KEY = 'ozeKensaInline:' + FACTORY + ':' + UNIT;
  var RECENT_KEY = 'ozeKensaRecentWorkers:' + FACTORY;
  var HEARTBEAT_MS = 20000, POLL_MS = 15000, MAX_WORKERS = 2;

  /* ---------------- text (ja / en) ---------------- */
  var TXT = {
    title: ['インライン検査', 'Inline inspection'],
    pickTitle: ['検査者を選んでください', 'Choose the inspector'],
    pickLead: ['名前をタップ（2人まで）', 'Tap your name (up to 2)'],
    search: ['名前で検索', 'Search name'],
    start: ['開始', 'Start'],
    selected: ['選択: {0}', 'Selected: {0}'],
    newbie: ['新人', 'New'],
    noWorkers: ['作業者が見つかりません', 'No workers found'],
    qty: ['数量', 'Quantity'],
    received: ['受入数', 'Received'],
    kensaNg: ['検査不良', 'Kensa NG'],
    good: ['良品', 'Good'],
    srcLive: ['切断機からリアルタイム', 'live from the cutter'],
    srcManual: ['手入力', 'typed'],
    srcFinal: ['切断の提出データ', 'from the cutter\'s submit'],
    srcWait: ['切断機の数待ち', 'waiting for the cutter'],
    manual: ['受入数（手入力）', 'Received (typed)'],
    cutterPieces: ['切断 {0} 個', 'Cut {0}'],
    cutterNg: ['切断不良 {0}', 'Cutter NG {0}'],
    cutterWorker: ['切断者 {0}', 'Cutter {0}'],
    lots: ['ロット {0}', 'Lots {0}'],
    defects: ['不良', 'Defects'],
    defectsSub: ['タップで +1', 'tap = +1'],
    defectsNone: ['製品が決まると不良リストが表示されます', 'The defect list appears once the product is known'],
    defectsFail: ['不良リストを読み込めません（再試行中）', 'Could not load the defect list (retrying)'],
    info: ['検査情報', 'Inspection'],
    startTime: ['開始時間', 'Start time'],
    date: ['日付', 'Date'],
    photo: ['初物チェック写真', 'First-piece photo'],
    optional: ['任意', 'optional'],
    take: ['撮影', 'Take photo'],
    retake: ['撮り直し', 'Retake'],
    comment: ['コメント', 'Comment'],
    submit: ['提出', 'Submit'],
    changeWorker: ['検査者を変更', 'Change inspector'],
    reset: ['リセット', 'Reset'],
    waitingProduct: ['切断機の作業開始を待っています…', 'Waiting for the cutter to start…'],
    model: ['モデル {0}', 'Model {0}'],
    capacity: ['収容数 {0}', 'Box qty {0}'],
    linkOk: ['接続中', 'Online'],
    linkBad: ['オフライン', 'Offline'],
    runChanged: ['切断機は次の製品（{0}）を始めました。先にこの検査を提出してください。', 'The cutter started the next product ({0}). Submit this inspection first.'],
    runEnded: ['切断は提出済みです。検査を終えたら提出してください。', 'The cutter has submitted. Submit when your inspection is done.'],
    noLive: ['切断機のリアルタイム数がありません。受入数を手入力してください。', 'No live count from the cutter. Type the received quantity.'],
    lockedTitle: ['切断者に引き継がれました', 'Taken over by the cutter'],
    lockedText: ['{0} にこの検査は切断機のタブレット（検査タブ）に引き継がれました。ここまでの検査は保存済みです。', 'At {0} this inspection was continued on the cutter\'s tablet (Kensa tab). Your work so far is saved.'],
    closedTitle: ['この検査は終了しています', 'This inspection is closed'],
    closedText: ['状態: {0}。新しく始めてください。', 'Status: {0}. Please start again.'],
    startNew: ['新しく始める', 'Start again'],
    busyTitle: ['別の検査タブレットが使用中です', 'Another inspection tablet is in use'],
    busyText: ['{0} がこの機械で検査中です。', '{0} is inspecting on this machine.'],
    retry: ['再試行', 'Retry'],
    staleTitle: ['止まった検査があります', 'A stopped inspection is open'],
    staleText: ['{0} の検査（良品 {1}）が途中で止まっています。このタブレットで続けますか？', '{0}\'s inspection (good {1}) stopped part-way. Continue it on this tablet?'],
    continueIt: ['続きから再開', 'Continue it'],
    cancel: ['キャンセル', 'Cancel'],
    ok: ['OK', 'OK'],
    yes: ['はい', 'Yes'],
    blockedTitle: ['リンクが正しくありません', 'Wrong link'],
    blockedNoMachine: ['URL に filter と machine が必要です（例: ?filter=小瀬&machine=OZNC02）。', 'The URL needs filter and machine (e.g. ?filter=小瀬&machine=OZNC02).'],
    blockedScna: ['SCNA は「Kensa interactive.html」を使ってください。', 'SCNA uses "Kensa interactive.html".'],
    confirmSubmit: ['提出しますか？', 'Submit?'],
    sumProduct: ['製品', 'Product'],
    sumInspector: ['検査者', 'Inspector'],
    sumTime: ['時間', 'Time'],
    sumPhoto: ['初物写真', 'First-piece photo'],
    photoYes: ['あり', 'yes'],
    photoNo: ['なし', 'none'],
    cutterRunning: ['切断機はまだ動いています。今の数で提出しますか？', 'The cutter is still running. Submit with the current numbers?'],
    ngOver: ['検査不良が受入数より多いです', 'Kensa NG is larger than received'],
    noProduct: ['製品がまだ決まっていません', 'The product is not known yet'],
    submitted: ['提出しました', 'Submitted'],
    submittedSai: ['提出しました（新人のため再検査が必要です）', 'Submitted (new staff: needs re-inspection)'],
    submitFail: ['提出できませんでした: {0}', 'Submit failed: {0}'],
    saving: ['保存中…', 'Saving…'],
    resetTitle: ['リセットしますか？', 'Reset?'],
    resetText: ['この検査の不良数・写真・コメントを消して、検査を終了します（提出されません）。', 'Clears this inspection\'s defects, photo and comment and ends it (nothing is submitted).'],
    changeBlocked: ['不良を入力済みです。提出してから検査者を変更してください。', 'Defects are already counted. Submit first, then change the inspector.'],
    sessionFail: ['サーバーに接続できません。再試行中…', 'Cannot reach the server. Retrying…'],
    newbieNote: ['新人のため、ラベルは「再検査待ち」になります', 'New staff: labels print as 再検査待ち']
  };
  function lang() { try { return localStorage.getItem('appLanguage') === 'en' ? 'en' : 'ja'; } catch (e) { return 'ja'; } }
  function t(key) {
    var v = TXT[key]; var s = v ? v[lang() === 'en' ? 1 : 0] : key;
    for (var i = 1; i < arguments.length; i++) s = s.split('{' + (i - 1) + '}').join(String(arguments[i]));
    return s;
  }

  /* ---------------- helpers ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function uid(p) { return (p + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10)).slice(0, 48); }
  function jstNow() { return new Date(Date.now() + 9 * 3600 * 1000); }
  function jstDate() { return jstNow().toISOString().slice(0, 10); }
  function jstHM() { return jstNow().toISOString().slice(11, 16); }
  function num(v) { var n = parseInt(v, 10); return isFinite(n) && n > 0 ? n : 0; }
  async function api(method, path, body, timeoutMs) {
    var opt = { method: method, headers: { 'Content-Type': 'application/json' }, cache: 'no-store' };
    if (body !== undefined) opt.body = JSON.stringify(body);
    try { opt.signal = AbortSignal.timeout(timeoutMs || 15000); } catch (e) { }
    var res = await fetch(SERVER + path, opt);
    var j = null; try { j = await res.json(); } catch (e) { }
    return { status: res.status, ok: res.ok, body: j || {} };
  }
  function toast(msg, ms) {
    var el = $('toast'); el.textContent = msg; el.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(function () { el.classList.remove('show'); }, ms || 3200);
  }
  function busy(on, text) { $('busyText').textContent = text || '…'; $('busy').classList.toggle('show', !!on); }
  // modal(title, bodyHtml, [{label, kind, value}]) -> Promise(value)
  function modal(title, bodyHtml, buttons) {
    return new Promise(function (resolve) {
      $('mdlTitle').textContent = title; $('mdlBody').innerHTML = bodyHtml || '';
      var box = $('mdlBtns'); box.innerHTML = '';
      buttons.forEach(function (b) {
        var el = document.createElement('button');
        el.type = 'button'; el.className = 'btn block ' + (b.kind || 'ghost'); el.textContent = b.label;
        el.onclick = function () { $('mdl').classList.remove('show'); resolve(b.value); };
        box.appendChild(el);
      });
      $('mdl').classList.add('show');
    });
  }

  /* ---------------- state ---------------- */
  // persisted per tablet + unit; the server copy is the session snapshot
  var S = {
    sessionId: '', workers: [], needsSai: false,
    runId: '', 背番号: '', 品番: '', モデル: '', 収容数: 0, productName: '',
    timeStart: '', date: '', comment: '',
    defects: {},            // id -> count
    manualReceived: null,   // typed 受入数 (null = use live)
    lastLive: null,         // last live block of OUR run (kept when the cutter moves on)
    finalPress: null,       // { id, total, ng, pieces } from the cutter's submitted press record
    photo: '',              // base64 jpeg (no data: prefix)
    submitUid: ''
  };
  var view = { live: null, kensa: null, handover: null, machineSeb: {} };  // latest server view (not persisted)
  var defectList = [], defectListFor = '', defectListFailed = false;
  var linkOk = null, phase = 'boot', hbTimer = null, pollTimer = null, saveTimer = null, sseSrc = null;

  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) { console.warn('[OZE kensa] save failed', e); }
  }
  function load() {
    try { var v = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); if (v && typeof v === 'object') Object.assign(S, v); } catch (e) { }
  }
  function clearRun(keepWorkers) {
    var w = S.workers, n = S.needsSai;
    S = {
      sessionId: '', workers: keepWorkers ? w : [], needsSai: keepWorkers ? n : false,
      runId: '', 背番号: '', 品番: '', モデル: '', 収容数: 0, productName: '', timeStart: '', date: '', comment: '',
      defects: {}, manualReceived: null, lastLive: null, finalPress: null, photo: '', submitUid: ''
    };
    defectList = []; defectListFor = '';
    save();
  }

  /* ---------------- numbers ---------------- */
  function ngTotal() { var s = 0; Object.keys(S.defects).forEach(function (k) { s += num(S.defects[k]); }); return s; }
  function receivedInfo() {
    if (S.finalPress && S.finalPress.total != null) return { qty: S.finalPress.total, src: 'final' };
    if (S.manualReceived != null) return { qty: num(S.manualReceived), src: 'manual' };
    if (S.lastLive && S.lastLive.source !== 'none') return { qty: num(S.lastLive.good), src: 'live' };
    return { qty: 0, src: 'wait' };
  }
  function goodQty() { return Math.max(0, receivedInfo().qty - ngTotal()); }
  function defectsPayload() {
    var byId = {}; defectList.forEach(function (d) { byId[d.id] = d; });
    return Object.keys(S.defects).filter(function (id) { return num(S.defects[id]) > 0; }).map(function (id) {
      var d = byId[id] || {}; return { id: id, jp: d.jp || (S._defectNames && S._defectNames[id] && S._defectNames[id].jp) || id, en: d.en || (S._defectNames && S._defectNames[id] && S._defectNames[id].en) || '', count: num(S.defects[id]) };
    });
  }
  function lotNumbers() {
    var lots = (S.lastLive && S.lastLive.lots) || [];
    return lots.map(function (l) { return l.lotNumber; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; });
  }
  function snapshot() {
    return {
      runId: S.runId, 背番号: S.背番号, 品番: S.品番, モデル: S.モデル, workers: S.workers, timeStart: S.timeStart, date: S.date,
      received: receivedInfo().qty, good: goodQty(), ngTotal: ngTotal(), defects: defectsPayload(), boxes: [], spare: 0,
      lots: lotNumbers(), comment: S.comment
    };
  }

  /* ---------------- product (masterDB) + defect list ---------------- */
  async function loadProduct(seb) {
    try {
      var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 背番号: seb } });
      var doc = Array.isArray(r.body) ? r.body[0] : null;
      if (doc && S.背番号 === seb) {
        S.品番 = S.品番 || doc.品番 || ''; S.モデル = doc.モデル || ''; S.収容数 = num(doc.収容数); S.productName = doc.品名 || doc.製品名 || '';
        save(); render();
      }
    } catch (e) { console.warn('[OZE kensa] product lookup failed', e); }
  }
  async function loadDefects() {
    if (!S.背番号 || defectListFor === S.背番号) return;
    var seb = S.背番号;
    try {
      var r = await api('GET', '/resolvedDefectList?process=kensaDB&' + (S.モデル ? 'model=' + encodeURIComponent(S.モデル) : '背番号=' + encodeURIComponent(seb)));
      if (!r.ok || !Array.isArray(r.body.items)) throw new Error('HTTP ' + r.status);
      if (S.背番号 !== seb) return;
      defectList = r.body.items.map(function (d) { return { id: String(d.id), jp: d.jp || d.id, en: d.en || d.jp || d.id }; });
      defectListFor = seb; defectListFailed = false;
      // keep the names of what is counted, so a reload without the list still submits names
      S._defectNames = {}; defectList.forEach(function (d) { S._defectNames[d.id] = { jp: d.jp, en: d.en }; }); save();
    } catch (e) {
      console.warn('[OZE kensa] defect list failed', e); defectListFailed = true;
      setTimeout(loadDefects, 8000);
    }
    render();
  }
  function setProduct(seb, hinban) {
    if (!seb || seb === S.背番号) { if (hinban && !S.品番) { S.品番 = hinban; save(); } return; }
    if (S.背番号 && ngTotal() > 0) return;     // never switch product under counted defects
    S.背番号 = seb; S.品番 = hinban || ''; S.モデル = ''; S.収容数 = 0; S.productName = '';
    defectList = []; defectListFor = '';
    if (!S.timeStart) S.timeStart = jstHM();
    if (!S.date) S.date = jstDate();
    save(); loadProduct(seb).then(loadDefects); scheduleHeartbeat();
  }

  /* ---------------- live link (cutter -> kensa) ---------------- */
  function applyView(v) {
    if (!v || v.unit !== UNIT) return;
    view.live = v.live || null; view.kensa = v.kensa || null; view.handover = v.handover || null;
    // our session closed elsewhere (handover): the heartbeat answers 409 closed -> lock screen; ask now instead of in 20 s
    if (phase === 'main' && S.sessionId && v.kensa && v.kensa.sessionId !== S.sessionId) heartbeat();
    if (phase === 'main' && S.sessionId && !v.kensa && v.handover) heartbeat();
    var L = view.live;
    if (phase === 'main' && L) {
      // adopt the cutter's run, unless we already count another product
      if (!S.runId && L.runId && (!S.背番号 || S.背番号 === L.背番号 || ngTotal() === 0)) S.runId = L.runId;
      var ours = S.runId ? L.runId === S.runId : (!S.背番号 || S.背番号 === L.背番号);
      if (ours) { S.lastLive = L; setProduct(L.背番号, L.品番); }
      save();
    }
    if (phase === 'main' && !L && S.runId && !S.finalPress) fetchFinalPress();
    render();
  }
  function applyMachineState(msg) {
    (msg.machines || []).forEach(function (m) {
      var id = String(m.equipment || '').toUpperCase();
      if (UNIT_MACHINES.indexOf(id) >= 0) view.machineSeb[id] = { seb: m.sebanggo || '', hinban: m.hinban || '', mode: m.mode || '' };
    });
    // fallback product while the cutter sends no live count (before P4 / OZMANAS)
    if (phase === 'main' && !view.live && !S.背番号) {
      for (var i = 0; i < UNIT_MACHINES.length; i++) {
        var ms = view.machineSeb[UNIT_MACHINES[i]];
        if (ms && ms.seb) { setProduct(ms.seb, ms.hinban); break; }
      }
    }
    render();
  }
  function startSse() {
    try {
      if (sseSrc) sseSrc.close();
      sseSrc = new EventSource(SERVER + '/sse/factory/' + encodeURIComponent(FACTORY));
      sseSrc.onmessage = function (ev) {
        var d; try { d = JSON.parse(ev.data); } catch (e) { return; }
        if (d.type === 'oze_inline') applyView(d);
        else if (d.type === 'machine_state') applyMachineState(d);
      };
      sseSrc.onerror = function () { /* EventSource reconnects by itself; the poll covers the gap */ };
    } catch (e) { console.warn('[OZE kensa] SSE failed', e); }
  }
  async function poll() {
    try {
      var r = await api('GET', '/api/oze-kensa/unit?factory=' + encodeURIComponent(FACTORY) + '&machines=' + encodeURIComponent(UNIT), undefined, 10000);
      setLink(r.ok);
      if (r.ok) applyView(r.body);
    } catch (e) { setLink(false); }
  }
  // the cutter's submitted press record of our run gives the final numbers (needs Run_ID in pressDB, P4)
  var _fpBusy = false, _fpLast = 0;
  async function fetchFinalPress() {
    if (_fpBusy || !S.runId || Date.now() - _fpLast < 30000) return; _fpBusy = true; _fpLast = Date.now();
    try {
      var r = await api('POST', '/queries', { dbName: 'submittedDB', collectionName: 'pressDB', query: { Run_ID: S.runId } });
      var doc = Array.isArray(r.body) ? r.body[0] : null;
      if (doc) {
        S.finalPress = { id: String(doc._id || ''), total: num(doc.Total), ng: num(doc.Total_NG), pieces: num(doc.Process_Quantity) };
        save(); render(); scheduleHeartbeat();
      }
    } catch (e) { console.warn('[OZE kensa] press record lookup failed', e); }
    _fpBusy = false;
  }

  /* ---------------- kensa session (server) ---------------- */
  function setLink(ok) {
    if (linkOk === ok) return; linkOk = ok;
    var el = $('hLink'); el.classList.toggle('ok', ok === true); el.classList.toggle('bad', ok === false);
    $('hLinkText').textContent = ok ? t('linkOk') : t('linkBad');
  }
  async function startSession(takeOver) {
    if (!S.sessionId) { S.sessionId = uid('ksi'); save(); }
    try {
      var r = await api('POST', '/api/oze-kensa/session', {
        action: 'start', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, workers: S.workers, snapshot: snapshot(), takeOver: !!takeOver
      });
      setLink(true);
      if (r.status === 201 || r.status === 200) {
        if (r.body.adoptedSessionId) adoptSession(r.body);
        if (r.body.kensa) S.needsSai = !!r.body.kensa.needsSai;
        save(); showMain(); applyView(r.body); startHeartbeat(); return;
      }
      if (r.status === 409 && r.body.closed) return showClosed(r.body);
      if (r.status === 409 && r.body.conflict === 'active') return showBusy(r.body.session);
      if (r.status === 409 && r.body.conflict === 'stale') return askTakeOver(r.body.session);
      toast(t('submitFail', r.body.error || r.status));
      setTimeout(function () { startSession(takeOver); }, 8000);
    } catch (e) {
      setLink(false); toast(t('sessionFail'));
      if (S.sessionId && phase !== 'main') showMain();       // keep working offline; heartbeat retries
      setTimeout(function () { if (phase !== 'locked') startSession(takeOver); }, 8000);
    }
  }
  // a stale session's work continues on this tablet under that session's id
  function adoptSession(v) {
    var k = v.kensa || {}, s = k.snapshot || {};
    S.sessionId = v.adoptedSessionId;
    S.runId = s.runId || S.runId; S.timeStart = s.timeStart || S.timeStart; S.date = s.date || S.date; S.comment = s.comment || S.comment;
    if (s.背番号) { S.背番号 = s.背番号; S.品番 = s.品番 || ''; S.モデル = s.モデル || ''; defectListFor = ''; loadProduct(S.背番号).then(loadDefects); }
    S.defects = {}; S._defectNames = {};
    (s.defects || []).forEach(function (d) { S.defects[d.id] = num(d.count); S._defectNames[d.id] = { jp: d.jp, en: d.en }; });
    if (s.received && (!view.live || view.live.source === 'none')) S.manualReceived = s.received;
    save();
  }
  function startHeartbeat() {
    clearInterval(hbTimer); hbTimer = setInterval(heartbeat, HEARTBEAT_MS);
    clearInterval(pollTimer); pollTimer = setInterval(poll, POLL_MS);
  }
  function scheduleHeartbeat() { clearTimeout(saveTimer); saveTimer = setTimeout(heartbeat, 1000); }
  var _hbBusy = false;
  async function heartbeat() {
    if (phase !== 'main' || !S.sessionId || _hbBusy) return; _hbBusy = true;
    try {
      var r = await api('POST', '/api/oze-kensa/session', { action: 'heartbeat', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, snapshot: snapshot() }, 10000);
      setLink(true);
      if (r.ok) applyView(r.body);
      else if (r.status === 409 && r.body.closed) showClosed(r.body);
      else if (r.status === 404) { S.sessionId = ''; save(); startSession(false); }   // server lost it (should not happen): start again
    } catch (e) { setLink(false); }
    _hbBusy = false;
  }

  /* ---------------- screens ---------------- */
  function show(id) {
    ['scrWorker', 'scrLock', 'scrMain'].forEach(function (s) { $(s).classList.toggle('show', s === id); });
  }
  function showMain() { phase = 'main'; show('scrMain'); render(); }
  function lockScreen(icon, title, text, buttons) {
    phase = 'locked'; show('scrLock');
    clearInterval(hbTimer); clearInterval(pollTimer);
    $('lkIcon').textContent = icon; $('lkTitle').textContent = title; $('lkText').textContent = text;
    var box = $('lkBtns'); box.innerHTML = '';
    buttons.forEach(function (b) {
      var el = document.createElement('button'); el.type = 'button'; el.className = 'btn block ' + (b.kind || 'ghost');
      el.textContent = b.label; el.onclick = b.onClick; box.appendChild(el);
    });
  }
  function showClosed(body) {
    var h = body.handover;
    var restart = function () { clearRun(true); S.sessionId = ''; save(); startSession(false); };
    if (body.status === 'handedOver' && h) {
      var at = h.at ? new Date(h.at + 9 * 3600 * 1000).toISOString().slice(11, 16) : '';
      lockScreen('🤝', t('lockedTitle'), t('lockedText', at), [{ label: t('startNew'), kind: 'primary', onClick: restart }]);
    } else {
      lockScreen('🔒', t('closedTitle'), t('closedText', body.status || '?'), [{ label: t('startNew'), kind: 'primary', onClick: restart }]);
    }
  }
  function showBusy(sess) {
    lockScreen('⛔', t('busyTitle'), t('busyText', (sess && sess.workers || []).join(', ') || '?'), [
      { label: t('retry'), kind: 'primary', onClick: function () { startSession(false); } },
      { label: t('changeWorker'), kind: 'ghost', onClick: function () { showWorkerStep(); } }
    ]);
  }
  function askTakeOver(sess) {
    var s = (sess && sess.snapshot) || {};
    lockScreen('⏸', t('staleTitle'), t('staleText', (sess && sess.workers || []).join(', ') || '?', s.good || 0), [
      { label: t('continueIt'), kind: 'primary', onClick: function () { startSession(true); } },
      { label: t('retry'), kind: 'ghost', onClick: function () { startSession(false); } }
    ]);
  }

  /* ---------------- worker step ---------------- */
  var allWorkers = [], pick = [];
  function recent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; } }
  function addRecent(names) {
    var r = names.concat(recent().filter(function (n) { return names.indexOf(n) < 0; })).slice(0, 8);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(r)); } catch (e) { }
  }
  async function showWorkerStep() {
    phase = 'worker'; show('scrWorker'); pick = S.workers.slice(); renderWorkers();
    if (!allWorkers.length) {
      try {
        var r = await api('GET', '/api/oze-kensa/workers?factory=' + encodeURIComponent(FACTORY));
        if (r.ok && Array.isArray(r.body)) allWorkers = r.body;
        setLink(r.ok);
      } catch (e) { setLink(false); }
      renderWorkers();
    }
  }
  function renderWorkers() {
    var term = ($('wSearch').value || '').trim().toLowerCase();
    var rec = recent();
    var list = allWorkers.slice().sort(function (a, b) {
      var ra = rec.indexOf(a.name), rb = rec.indexOf(b.name);
      if (ra >= 0 || rb >= 0) return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
      return a.name.localeCompare(b.name, 'ja');
    }).filter(function (w) { return !term || w.name.toLowerCase().indexOf(term) >= 0; });
    var box = $('wNames');
    box.innerHTML = list.length ? '' : '<div class="muted-note">' + esc(t('noWorkers')) + '</div>';
    list.forEach(function (w) {
      var el = document.createElement('button'); el.type = 'button';
      el.className = 'name' + (pick.indexOf(w.name) >= 0 ? ' sel' : '') + (rec.indexOf(w.name) >= 0 ? ' recent' : '');
      el.innerHTML = '<span>' + esc(w.name) + '</span>' + (w.needsSaiKensa ? '<span class="nb">' + esc(t('newbie')) + '</span>' : '');
      el.onclick = function () {
        var i = pick.indexOf(w.name);
        if (i >= 0) pick.splice(i, 1); else { if (pick.length >= MAX_WORKERS) pick.shift(); pick.push(w.name); }
        renderWorkers();
      };
      box.appendChild(el);
    });
    $('wSel').textContent = pick.length ? t('selected', pick.join(', ')) : '';
    $('wStart').disabled = !pick.length;
  }
  async function confirmWorkers() {
    var changed = S.workers.join('|') !== pick.join('|');
    if (changed && S.sessionId) {
      // a session is tied to its inspectors (new-staff rule): end the old empty one, start a new one
      try { await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'inspector changed' }); } catch (e) { }
      S.sessionId = '';
    }
    S.workers = pick.slice(); addRecent(S.workers);
    S.needsSai = allWorkers.some(function (w) { return S.workers.indexOf(w.name) >= 0 && w.needsSaiKensa; });
    save(); startSession(false);
  }

  /* ---------------- render ---------------- */
  function render() {
    document.documentElement.lang = lang();
    $('hLang').textContent = lang() === 'en' ? '日本語' : 'EN';
    $('hTitle').textContent = t('title');
    $('hMachine').textContent = UNIT || '—';
    if (linkOk !== null) $('hLinkText').textContent = linkOk ? t('linkOk') : t('linkBad');
    // static labels
    [['wTitle', 'pickTitle'], ['wLead', 'pickLead'], ['wStart', 'start'], ['nTitle', 'qty'], ['lReceived', 'received'], ['lNg', 'kensaNg'],
     ['lGood', 'good'], ['lManual', 'manual'], ['dTitle', 'defects'], ['dSub', 'defectsSub'], ['iTitle', 'info'], ['lStart', 'startTime'],
     ['lDate', 'date'], ['lPhoto', 'photo'], ['lOpt', 'optional'], ['lComment', 'comment'], ['btnSubmit', 'submit'], ['btnWorker', 'changeWorker'],
     ['btnReset', 'reset']].forEach(function (p) { $(p[0]).textContent = t(p[1]); });
    $('wSearch').placeholder = t('search');
    var wc = $('hWorker');
    if (S.workers.length && phase === 'main') {
      wc.style.display = ''; wc.innerHTML = '👤 ' + esc(S.workers.join(', ')) + (S.needsSai ? ' <span class="newbie">' + esc(t('newbie')) + '</span>' : '');
    } else wc.style.display = 'none';
    if (phase === 'worker') renderWorkers();
    if (phase !== 'main') return;

    // product
    if (S.背番号) {
      var meta = [S.品番, S.productName, S.モデル ? t('model', S.モデル) : '', S.収容数 ? t('capacity', S.収容数) : ''].filter(Boolean);
      $('pBox').innerHTML = '<div class="seban">' + esc(S.背番号) + '</div><div class="meta">' + meta.map(esc).join('<br>') + '</div>';
    } else {
      $('pBox').innerHTML = '<span class="empty">' + esc(t('waitingProduct')) + '</span>';
    }
    // numbers
    var rc = receivedInfo(), ng = ngTotal();
    $('vReceived').textContent = rc.qty; $('vNg').textContent = ng; $('vGood').textContent = goodQty();
    $('vSrc').textContent = t(rc.src === 'live' ? 'srcLive' : rc.src === 'manual' ? 'srcManual' : rc.src === 'final' ? 'srcFinal' : 'srcWait');
    var L = S.lastLive, parts = [];
    if (L && L.source !== 'none') { parts.push(t('cutterPieces', L.pieces)); parts.push(t('cutterNg', L.cutterNG)); }
    if (L && L.worker) parts.push(t('cutterWorker', L.worker));
    if (lotNumbers().length) parts.push(t('lots', lotNumbers().join(', ')));
    if (S.needsSai) parts.push('⚠ ' + t('newbieNote'));
    $('cutterLine').textContent = parts.join('   ·   ');
    var showManual = !S.finalPress && (!L || L.source === 'none' || S.manualReceived != null);
    $('manualRow').classList.toggle('show', showManual);
    var mi = $('manualInput'); if (document.activeElement !== mi) mi.value = S.manualReceived != null ? S.manualReceived : '';
    // banners
    var bn = $('bnRun'), msg = '', kind = 'warn';
    var live = view.live;
    if (S.runId && live && live.runId && live.runId !== S.runId) msg = t('runChanged', live.背番号 || '?');
    else if (!S.runId && live && S.背番号 && live.背番号 && live.背番号 !== S.背番号) msg = t('runChanged', live.背番号);
    else if (S.runId && !live && S.lastLive) { msg = t('runEnded'); kind = 'ok'; }
    bn.textContent = msg;
    bn.className = 'banner ' + kind + (msg ? ' show' : '');
    var bi = $('bnInfo'), info = (S.背番号 && !S.finalPress && (!L || L.source === 'none') && S.manualReceived == null) ? t('noLive') : '';
    bi.textContent = info; bi.classList.toggle('show', !!info);
    // defects
    var grid = $('dGrid');
    if (!S.背番号) grid.innerHTML = '<div class="muted-note">' + esc(t('defectsNone')) + '</div>';
    else if (!defectList.length) grid.innerHTML = '<div class="muted-note">' + esc(defectListFailed ? t('defectsFail') : '…') + '</div>';
    else {
      grid.innerHTML = '';
      defectList.forEach(function (d) {
        var c = num(S.defects[d.id]);
        var el = document.createElement('div'); el.className = 'dtile' + (c ? ' has' : ''); el.dataset.id = d.id;
        el.innerHTML = '<button class="dminus" type="button" aria-label="-1">−</button><div class="dcount">' + c + '</div><div class="dname">' +
          esc(lang() === 'en' ? (d.en || d.jp) : d.jp) + '</div>';
        el.onclick = function (ev) {
          if (ev.target.classList.contains('dminus')) { S.defects[d.id] = Math.max(0, c - 1); if (!S.defects[d.id]) delete S.defects[d.id]; }
          else S.defects[d.id] = c + 1;
          save(); render(); scheduleHeartbeat();
        };
        grid.appendChild(el);
      });
    }
    // info
    if (document.activeElement !== $('fStart')) $('fStart').value = S.timeStart || '';
    if (document.activeElement !== $('fDate')) $('fDate').value = S.date || '';
    if (document.activeElement !== $('fComment')) $('fComment').value = S.comment || '';
    var img = $('photoImg');
    if (S.photo) { img.src = 'data:image/jpeg;base64,' + S.photo; img.classList.add('show'); $('photoDel').style.display = ''; }
    else { img.removeAttribute('src'); img.classList.remove('show'); $('photoDel').style.display = 'none'; }
    $('photoBtnText').textContent = S.photo ? t('retake') : t('take');
  }

  /* ---------------- photo (optional) ---------------- */
  function readPhoto(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        var max = 1280, w = im.naturalWidth, h = im.naturalHeight, k = Math.min(1, max / Math.max(w, h));
        var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.75).split(',')[1]);
      };
      im.onerror = function (e) { URL.revokeObjectURL(url); reject(e); };
      im.src = url;
    });
  }

  /* ---------------- submit / reset ---------------- */
  async function submit() {
    if (!S.背番号) return toast(t('noProduct'));
    var rc = receivedInfo(), ng = ngTotal();
    if (ng > rc.qty) {
      var go = await modal(t('ngOver'), '', [{ label: t('ok'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
      if (!go) return;
    }
    var live = view.live;
    if (live && (!S.runId || live.runId === S.runId) && !S.finalPress) {
      var go2 = await modal(t('cutterRunning'), '', [{ label: t('yes'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
      if (!go2) return;
    }
    var end = jstHM();
    var rows = [[t('sumProduct'), S.背番号 + (S.品番 ? ' / ' + S.品番 : '')], [t('sumInspector'), S.workers.join(', ')],
      [t('received'), rc.qty], [t('kensaNg'), ng], [t('good'), goodQty()], [t('sumTime'), (S.timeStart || '?') + ' – ' + end],
      [t('sumPhoto'), S.photo ? t('photoYes') : t('photoNo')]];
    var html = '<table class="sumtable">' + rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</table>' +
      (S.needsSai ? '<div>⚠ ' + esc(t('newbieNote')) + '</div>' : '');
    var ok = await modal(t('confirmSubmit'), html, [{ label: t('submit'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;

    if (!S.submitUid) { S.submitUid = uid('kso'); save(); }
    var start = S.timeStart || end;
    var mins = (function () {
      var a = start.split(':'), b = end.split(':'); var d = (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1]); return d < 0 ? d + 1440 : d;
    })();
    var good = goodQty();
    var body = {
      品番: S.品番 || S.背番号, 背番号: S.背番号, モデル: S.モデル, 工場: FACTORY, Worker_Name: S.workers.join(', '),
      Date: S.date || jstDate(), Time_start: start, Time_end: end, 設備: UNIT, machines: UNIT,
      Process_Quantity: rc.qty, Total: good, Remaining_Quantity: 0, Defects: defectsPayload(), Total_NG: ng,
      Cycle_Time: good > 0 ? Math.round((mins * 60 / good) * 100) / 100 : 0,
      製造ロット: lotNumbers().join(', '), Comment: S.comment || '', Spare: 0,
      Kensa_Type: 'inline', Session_ID: S.sessionId, Submit_UID: S.submitUid, Box_IDs: [],
      Source_Run_ID: S.runId || null, Source_Press_ID: (S.finalPress && S.finalPress.id) || null
    };
    if (S.photo) body.images = [{ base64: S.photo, label: '初物チェック', sebanggo: S.背番号, date: body.Date, worker: body.Worker_Name, factory: FACTORY, machine: UNIT }];
    busy(true, t('saving'));
    try {
      var r = await api('POST', '/api/oze-kensa/submit', body, 60000);
      busy(false);
      if (r.status === 201 || r.status === 200) {
        toast(r.body.Needs_SaiKensa ? t('submittedSai') : t('submitted'), 4500);
        clearRun(true); S.sessionId = ''; save();
        startSession(false);                 // stay at the machine with the same inspector(s)
        return;
      }
      toast(t('submitFail', r.body.error || r.status), 6000);
    } catch (e) {
      busy(false); toast(t('submitFail', e.message || e), 6000);
    }
  }
  async function reset() {
    var ok = await modal(t('resetTitle'), esc(t('resetText')), [{ label: t('reset'), kind: 'danger', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;
    try { if (S.sessionId) await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'reset' }); } catch (e) { }
    clearRun(true); S.sessionId = ''; save();
    startSession(false);
  }

  /* ---------------- wiring ---------------- */
  function wire() {
    $('hLang').onclick = function () { try { localStorage.setItem('appLanguage', lang() === 'en' ? 'ja' : 'en'); } catch (e) { } render(); };
    $('wSearch').oninput = renderWorkers;
    $('wStart').onclick = confirmWorkers;
    $('btnSubmit').onclick = submit;
    $('btnReset').onclick = reset;
    $('btnWorker').onclick = function () { if (ngTotal() > 0) return toast(t('changeBlocked'), 4500); showWorkerStep(); };
    $('manualInput').oninput = function () {
      var v = this.value.trim(); S.manualReceived = v === '' ? null : num(v); save(); render(); scheduleHeartbeat();
    };
    $('fStart').onchange = function () { S.timeStart = this.value; save(); scheduleHeartbeat(); };
    $('fDate').onchange = function () { S.date = this.value; save(); scheduleHeartbeat(); };
    $('fComment').oninput = function () { S.comment = this.value; save(); scheduleHeartbeat(); };
    $('photoBtn').onclick = function () { $('photoInput').click(); };
    $('photoDel').onclick = function () { S.photo = ''; save(); render(); };
    $('photoInput').onchange = async function () {
      var f = this.files && this.files[0]; this.value = '';
      if (!f) return;
      try { S.photo = await readPhoto(f); save(); render(); } catch (e) { toast('photo error'); }
    };
    setInterval(function () { $('hClock').textContent = jstHM(); }, 1000);
    $('hClock').textContent = jstHM();
    window.addEventListener('online', function () { heartbeat(); poll(); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { heartbeat(); poll(); } });
  }

  function init() {
    wire();
    if (!FACTORY || !UNIT) {
      return lockScreen('⚠️', t('blockedTitle'), t('blockedNoMachine'), []);
    }
    if (FACTORY.toUpperCase() === 'SCNA') {
      return lockScreen('⚠️', t('blockedTitle'), t('blockedScna'), []);
    }
    document.title = t('title') + ' ' + UNIT;
    load();
    startSse();
    poll();
    if (S.背番号) { defectListFor = ''; loadProduct(S.背番号).then(loadDefects); }
    if (S.workers.length) {
      // reload: same tablet, same session id -> the server answers 200 (or closed / conflict)
      startSession(false);
    } else {
      showWorkerStep();
    }
  }

  // for headless tests / debugging
  window.OZK = { state: function () { return S; }, view: function () { return view; }, phase: function () { return phase; }, snapshot: snapshot, render: render };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
