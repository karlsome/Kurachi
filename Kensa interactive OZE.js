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
     - defect photos optional (検査 tab 不良写真を撮影, up to 10; shown in 画像 like DCP's gallery); submit -> POST /api/oze-kensa/submit.
   P5 labels: kensa prints every box of the run (DCP does not while this session exists). Box ID from
     POST /api/oze-boxes with a kensa stage; the server answers the layout (final = 検査済, saiPending = 再検査待ち for
     new staff). Same .lbx and fields as DCP's print; the mark + box ID go into text_setsubi, QR = 品番,qty,boxId.
     Print route like DCP: the cutter's miniPC :5002/print (printer = setsubiDB labelPrinterIP), else Smooth Print.
   P6: hand-over to the cutter (切断者に引き継ぐ).
   P7 box modes (one box at a time, same box ID, POST /api/oze-boxes/:boxId/stage):
     solo  ?filter=小瀬&machine=検査テーブル1            (a machine name with 検査 = solo; or &mode=solo)
       scan a box (QR 品番,qty,boxId) not inspected yet -> defects -> 検査完了・印刷 (検査済 / 再検査待ち by the flag);
       old stock without a box ID (QR 品番,収容数) gets a new box ID. One product per session, several boxes.
     sai   ...&mode=sai
       only boxes waiting for 再検査 (list shown); every piece checked; NG refilled from spare (lot + qty, or a scanned
       spare box); full -> final label, short -> 予備 (spare) label. Submit -> Kensa_Type sai (server adds parents, Missed_By).
   Not yet: break / maintenance / call leader.
   SCNA is refused: SCNA has its own page ("Kensa interactive.html").
   ============================================================================ */
(function () {
  'use strict';

  /* ---------------- config ---------------- */
  var qs = new URLSearchParams(location.search);
  var FACTORY = (qs.get('filter') || '').trim();
  var MACHINE_PARAM = (qs.get('machine') || '').trim();
  // Server address comes from config.js (?server= still overrides).
  var SERVER = (qs.get('server') || window.serverURL || 'https://kurachi.onrender.com').replace(/\/+$/, '');
  var UNIT = MACHINE_PARAM.split(',').map(function (m) { return m.trim().toUpperCase(); }).filter(Boolean)
    .filter(function (m, i, a) { return a.indexOf(m) === i; }).sort().join(',');
  var UNIT_MACHINES = UNIT ? UNIT.split(',') : [];
  var MODE_PARAM = (qs.get('mode') || '').trim().toLowerCase();
  var MODE = MODE_PARAM === 'sai' ? 'sai' : MODE_PARAM === 'solo' ? 'solo' : MODE_PARAM === 'inline' ? 'inline'
    : (/検査/.test(MACHINE_PARAM) ? 'solo' : 'inline');
  // solo and sai = CONTINUOUS kensa without a cutter: the inspector scans cutting labels (solo) / 再検査待ち labels (sai),
  //   each label counts up the total inspected under its production lot, defects are counted for the whole inspection,
  //   labels print like inline (new box IDs) and there is one submit.
  // SOLO = that continuous flow (both modes); SAI = the sai variant of it.
  // BOXMODE = the old box-by-box flow (one box at a time, same box ID): no longer used by any mode, its code is kept below.
  var SAI = MODE === 'sai';
  var SOLO = MODE === 'solo' || SAI;
  var BOXMODE = false;
  var NOLINK = MODE !== 'inline';      // solo / sai: no cutter link
  // a kensa link of 3+ cutter machines (e.g. OZNC04,OZNC06,OZNC07,OZNC08 = two DCP tablets): at session start the inspector
  // ticks the machines that are running; the kensa follows every DCP tablet inside them (one lane per tablet) and writes
  // one kensaDB record per cutter run. UNIT / UNIT_MACHINES become the ticked machines; LINK_* stay the link's.
  var LINK_UNIT = UNIT, LINK_MACHINES = UNIT_MACHINES.slice();
  var MULTI = !NOLINK && LINK_MACHINES.length > 2;
  // PRESS = an inline kensa beside a machine that is NOT a CNC (setsubiDB machineType, the same rule as DCP: CNC only when
  //   every machine of the link is "CNC"; e.g. OZMANAS). Linked to the press's DCP run like inline (product, run, material
  //   lots, DCP does not print), but the press sends no count: kensa counts itself. Printing a box adds its good pieces,
  //   the Total inspected card corrects (+ / -), 製造ロット = today. The DCP tablet offline / not running never stops kensa:
  //   a warning, a kanban (背番号) scan starts the product, labels get the last material lots the DCP sent.
  var PRESS_KEY = 'ozeKensaMachineType:' + FACTORY + ':' + UNIT;
  function pressCached() {
    try { var c = localStorage.getItem(PRESS_KEY); if (c === 'press') return true; if (c === 'CNC') return false; } catch (e) { }
    return UNIT_MACHINES.length > 0 && UNIT_MACHINES.every(function (m) { return m === 'OZMANAS' || m === 'KUNTAI'; });   // before any answer: DCP's name rule
  }
  var PRESS = MODE === 'inline' && !MULTI && pressCached();
  function setSelection(list) {
    var sel = (list || []).map(function (m) { return String(m || '').trim().toUpperCase(); })
      .filter(function (m, i, a) { return m && LINK_MACHINES.indexOf(m) >= 0 && a.indexOf(m) === i; }).sort();
    if (!sel.length) sel = LINK_MACHINES.slice();
    UNIT = sel.join(','); UNIT_MACHINES = sel;
    return sel;
  }
  var FROM_INLINE = qs.get('from') === 'inline';   // solo opened with 検査のみで使う on the inline page
  var LS_KEY = (SAI ? 'ozeKensaSai:' : SOLO ? 'ozeKensaSolo:' : 'ozeKensaInline:') + FACTORY + ':' + UNIT;
  var RECENT_KEY = 'ozeKensaRecentWorkers:' + FACTORY;
  var HEARTBEAT_MS = 20000, POLL_MS = 15000, MAX_WORKERS = 2;
  // no count from the DCP tablet for this long -> a leader may enter received by hand, and a submit is "count pending"
  var DCP_SILENT_MS = Math.max(10000, parseInt(qs.get('silentMs'), 10) || 300000);
  // the machine's IP (= its miniPC, the print PC) — same Apps Script lookup DCP interactive uses
  var IP_URL = 'https://script.google.com/macros/s/AKfycbyC6-KiT3xwGiahhzhB-L-OOL8ufG0WqnT5mjEelGBKGnbiqVAS6qjT78FlzBUHqTn3Gg/exec';
  var PRINT_PORT = 5002;

  /* ---------------- text (ja / en) ---------------- */
  var TXT = {
    title: ['インライン検査', 'Inline inspection'],
    titleSolo: ['単独検査', 'Solo inspection'],
    mpTitle: ['動いている機械を選んでください', 'Choose the machines that are running'],
    mpText: ['選んだ機械の切断数だけが、この検査に入ります（1〜4台）。', 'Only the selected machines count into this inspection (1 to 4).'],
    mpRunning: ['加工中 {0}', 'Cutting {0}'],
    mpIdle: ['待機', 'Idle'],
    mpNeed: ['機械を1台以上選んでください', 'Choose at least one machine'],
    mpOk: ['この機械で開始', 'Start with these'],
    mpSolo: ['単独検査（箱をスキャン）', 'Solo kensa (scan boxes)'],
    mpMixed: ['背番号が違う機械が選ばれています（{0}）。同じ背番号の機械だけを選んでください。', 'The selected machines cut different 背番号 ({0}). Choose machines with one 背番号 only.'],
    laneMismatch: ['{0} は別の製品（{1}）です。この検査には入りません。', '{0} is on another product ({1}): not counted here.'],
    laneNext: ['{0} は次の製品（{1}）を始めました。この検査を提出すると数え始めます。', '{0} started its next run ({1}): it counts here after this inspection is submitted.'],
    laneReset: ['{0} の切断はリセットされました', '{0}: the cutter run was reset'],
    laneEnded: ['{0} 提出済み', '{0}: submitted'],
    laneEndCheck: ['{0} 提出を確認中', '{0}: checking its submit'],
    laneQuiet: ['{0} の切断タブレットを待っています', '{0}: waiting for its cutter tablet'],
    laneLine: ['{0}: 加工 {1} / 切断不良 {2}', '{0}: cut {1} / cutter NG {2}'],
    hoMulti: ['複数の切断タブレットの検査では引き継ぎはできません。提出してください。', 'Hand-over is not available when kensa covers several cutter tablets: submit instead.'],
    multiSaved: ['{0} 件の記録を保存しました', 'Saved {0} records'],
    titleSai: ['再検査', 'Re-inspection (sai)'],
    boxCardTitle: ['箱', 'Box'],
    tabImages: ['画像', 'Images'],
    gTitle: ['撮影画像', 'Captured photos'],
    gSub: ['検査中に撮った不良写真（任意）はここに集約されます。サムネイルをタップで拡大', 'Defect photos taken while inspecting (optional) are collected here. Tap a thumbnail to enlarge'],
    photoEmpty: ['まだ写真がありません。検査タブの「不良写真を撮影」で撮れます', 'No photos yet. Take them with "Defect photo" on the Inspect tab'],
    defPhoto: ['不良写真', 'Defect photos'],
    defPhotoBtn: ['不良写真を撮影', 'Take defect photo'],
    defPhotoCount: ['{0}枚', '{0}'],
    defPhotoMax: ['不良写真は{0}枚までです', 'Up to {0} defect photos'],
    defPhotoDel: ['この写真を削除しますか？', 'Delete this photo?'],
    photoDelete: ['削除', 'Delete'],
    sumTitle: ['データ概要', 'Data summary'],
    editBtn: ['編集', 'Edit'],
    fixBtn: ['修正', 'Fix'],
    needFix: ['提出前に確認してください', 'Check before submitting'],
    readyToSubmit: ['提出できます', 'Ready to submit'],
    sbTitle: ['製品情報', 'Product info'],
    lblSeban: ['背番号', 'Product Code'], lblHinban: ['品番', 'Product No.'], lblName: ['品名', 'Product name'], lblModel: ['モデル', 'Model'],
    lblCap: ['収容数', 'Box capacity'], lblMaterial: ['材料', 'Material'], lblColor: ['材料色', 'Material color'],
    lblMachine: ['設備', 'Machine'], lblMode: ['検査モード', 'Inspection mode'], lblLink: ['接続', 'Connection'], lblLots: ['ロット', 'Lots'],
    lblWorker: ['検査者', 'Inspector'], lblGood: ['良品', 'Good'], lblDefects: ['不良', 'Defects'], noDefects: ['不良なし', 'No defects'],
    lblBoxesDone: ['完了した箱', 'Finished boxes'], lblOpenBox: ['検査中の箱', 'Box in progress'],
    tabWorker: ['検査者', 'Inspector'], tabBox: ['箱', 'Box'], tabKensa: ['検査', 'Inspect'], tabLabel: ['ラベル', 'Labels'], tabSubmit: ['提出', 'Submit'],
    lockWorker: ['先に検査者を選んで「次へ」を押してください', 'Choose the inspector and press Next first'],
    lockBox: ['先に箱をスキャンしてください', 'Scan a box first'],
    lockScan: ['先に製品をスキャンしてください', 'Scan the product first'],
    tabProduct: ['製品', 'Product'], scanProduct: ['製品をスキャン', 'Scan the product'],
    scanProductTitle: ['背番号 または 切断ラベルのQRをスキャン', 'Scan a 背番号 or a cutting label QR'],
    soloHint: ['背番号（かんばん）または切断ラベルのQRをスキャンしてください', 'Scan a 背番号 (kanban) or a cutting label QR'],
    soloLbl: ['検査総数', 'Total inspected'], soloTotalTitle: ['検査した総数', 'Total inspected'],
    srcTap: ['タップしてラベルをスキャン', 'tap to scan labels'],
    needTotal: ['ラベルをスキャンして検査総数を入れてください', 'Scan labels to count the total inspected'],
    lblCap: ['収容数', 'Box quantity'],
    srcSum: ['ロットの合計（タップでスキャン・修正）', 'sum of the lots (tap to scan / edit)'],
    scanSaiLabel: ['再検査待ちラベルをスキャン', 'Scan a 再検査待ち label'], saiHint: ['再検査待ちの箱ラベルをスキャンしてください', 'Scan the label of a box waiting for re-inspection'],
    scanCountTitle: ['切断ラベルをスキャン（検査総数に加算）', 'Scan cutting labels (adds to the total)'], scanCountSai: ['再検査待ちラベルをスキャン（検査総数に加算）', 'Scan 再検査待ち labels (adds to the total)'],
    tabProgress: ['進捗', 'Progress'], pcsN: ['{0}個', '{0} pcs'], prMat: ['材料ロット: {0}', 'Material lots: {0}'],
    lotRow: ['製造ロット別の数', 'Count by lot'], lotUnknown: ['ロット不明', 'no lot'], lotBoxes: ['{0}箱', '{0} boxes'],
    lotAdded: ['+{0} → ロット {1}: {2} · 検査総数 {3}', '+{0} → lot {1}: {2} · total {3}'],
    lotAsk: ['製造ロット（加工日 例: 20261216）を入力', 'Type the lot = cutting date (e.g. 20261216)'],
    lotBadDate: ['製造ロットは加工日です（例: 20261216）', 'The lot is the cutting date (e.g. 20261216)'], lotNeeded: ['ロットがないため加算していません', 'Not counted: a lot is needed'],
    lotQtyTitle: ['数量を入力', 'Enter the quantity'],
    srcKensa: ['検査で数えた数（ラベル＋修正）', 'counted at kensa (labels + corrections)'],
    pressOffline: ['{0} の切断タブレットがオフライン、または稼働していません。検査はそのまま続けられます（ラベルには最後の材料ロットが入ります）。', 'The {0} DCP tablet is offline or not running. Kensa can go on (labels get the last material lots it sent).'],
    pressMoved: ['{0} は別の製品（{1}）に移りました。この検査はそのまま続けられます（材料ロットは前のまま）。', '{0} moved to another product ({1}). This inspection goes on with the last material lots.'],
    pressNoLots: ['材料ロット不明：切断タブレットからまだ届いていません（このまま印刷・提出できます）', 'Material lots unknown: nothing from the DCP tablet yet (you can still print and submit)'],
    wcScanT: ['かんばん（背番号）をスキャンして始める', 'Scan a kanban (背番号) to start'],
    wcScanS: ['切断タブレットを待たずに検査を始めます', 'Start without waiting for the DCP tablet'],
    pressAdjTitle: ['検査総数を修正', 'Correct the total inspected'],
    pressAdjSub: ['ラベルを印刷すると箱の良品数が自動で加算されます。ここは修正用です。', 'Printing a label adds the good pieces of the box automatically. This is for corrections.'],
    pressAdjNow: ['今までの修正: {0} 個', 'Corrections so far: {0}'],
    pressAdd: ['＋ 数を足す', '+ Add pieces'], pressMinus: ['− 数を引く', '- Remove pieces'],
    pressAddTitle: ['検査済みで箱に入れていない良品の数', 'Inspected good pieces not in a box'],
    pressMinusTitle: ['引く数', 'Pieces to remove'], pressMinusOver: ['引けるのは {0} 個までです', 'You can remove at most {0}'],
    pressLeftTitle: ['箱に入れていない良品はありますか？', 'Any good pieces not in a box?'],
    pressLeftText: ['検査した良品でラベルを印刷していないものがあれば、その数を入力してください（検査総数に入り、在庫か箱にします）。', 'If inspected good pieces have no label yet, enter how many (they go into the total, then into a box or 在庫).'],
    pressLeftNone: ['ありません', 'None'], pressLeftEnter: ['数を入力', 'Enter quantity'],
    zeroTitle: ['検査総数が 0 です', 'The total inspected is 0'], zeroText: ['このまま提出しますか？', 'Submit anyway?'],
    scanCountSub: ['切断ラベルのQRコードをカメラに向けてください（新しいラベルも旧ラベルも可）', 'Point the camera at the QR code on the cutting label (new or old label)'],
    scanCountSubSai: ['再検査待ちラベルのQRコードをカメラに向けてください', 'Point the camera at the QR code on the 再検査待ち label'],
    lotEditBtn: ['ロットを修正・手入力', 'Edit lots / add by hand'], lotEditTitle: ['ロット別の数', 'Count by lot'], lotNone: ['まだ加算されていません', 'Nothing counted yet'],
    lotAddBtn: ['＋ 手入力で追加', '+ Add by hand'], lotAddSub: ['数量、次に製造ロットを入力します', 'Asks the quantity, then the lot'], lotScanBtn: ['ラベルをスキャン', 'Scan labels'],
    lotMinusTitle: ['ロット {0} から減らす数（現在 {1}）', 'Take off lot {0} (now {1})'], lotMinusOver: ['このロットは {0} しかありません', 'This lot only has {0}'],
    srcManual: ['手入力', 'Added by hand'], srcMinus: ['修正（マイナス）', 'Correction (minus)'],
    srcNoneSai: ['なし（再検査待ちラベルをスキャンすると加算されます）', 'None (each 再検査待ち label scanned is added)'],
    srcAdded: ['+{0} → 検査総数 {1}', '+{0} → total inspected {1}'], srcOldLabel: ['旧ラベル（ボックスIDなし）', 'Old label (no box ID)'],
    srcBoxes: ['加算の履歴', 'What was counted'], srcBoxesSum: ['{0}箱 · ラベル合計 {1}', '{0} boxes · label total {1}'],
    srcNone: ['なし（切断ラベルをスキャンすると、箱が記録され検査総数に加算されます）', 'None (each cutting label scanned is recorded and added to the total inspected)'],
    srcDup: ['この箱はスキャン済みです', 'This box is already scanned'],
    srcUsedTitle: ['この箱は別の検査で使用済みです', 'This box was already used in another inspection'],
    srcUsed: ['前回: {0}', 'Last time: {0}'], srcUseAnyway: ['それでも追加', 'Add anyway'],
    changeProduct: ['製品を変更', 'Change product'], changeProductAsk: ['入力した不良・総数・スキャンした箱は消えます。', 'The defects, total and scanned boxes entered so far are cleared.'],
    lockProduct: ['切断機の製品を待っています', 'Waiting for the cutter\'s product'],
    toKensa: ['検査へ →', 'Inspect →'],
    scanBox: ['箱のQRをスキャン', 'Scan the box QR'],
    scanPh: ['QR / ボックスID / 背番号', 'QR / box ID / 背番号'],
    scanTitle: ['箱ラベルのQRをスキャン', 'Scan the box label QR'],
    scanSpareTitle: ['予備箱のラベルをスキャン', 'Scan the spare box label'],
    scanManualPh: ['手入力: 品番,数量,ボックスID', 'Type: part no.,qty,box ID'],
    scanNoCam: ['カメラを使えません。手入力してください。', 'Cannot use the camera. Type it instead.'],
    noBox: ['箱をスキャンしてください', 'Scan a box'],
    dropBox: ['この箱をやめる', 'Put this box back'],
    dropAsk: ['この箱の不良・予備の入力を消しますか？', 'Clear the defects / spare entered for this box?'],
    finishBox: ['検査完了・ラベル印刷', 'Done · print label'],
    finishSai: ['再検査完了・ラベル印刷', 'Done · print label'],
    boxQty: ['箱の数量 {0} 個', 'Box qty {0} pcs'],
    boxLots: ['ロット: {0}', 'Lots: {0}'],
    boxLegacy: ['ボックスIDなし（在庫）: 印刷時に新しいIDを付けます', 'No box ID (old stock): a new ID is given when printed'],
    hPress: ['生産 {0} · {1} · {2} 個', 'Made {0} · {1} · {2} pcs'],
    hKensa: ['検査 {0} · {1} · 不良 {2}', 'Inspected {0} · {1} · NG {2}'],
    notFound: ['ボックスが見つかりません: {0}', 'Box not found: {0}'],
    voidedBox: ['このIDは無効です。ラベルを捨ててください: {0}', 'This box ID is voided. Throw the label away: {0}'],
    voidLabel: ['ラベル無効化 (余分なラベル)', 'Void a label (printed too many)'],
    voidLabelSub: ['QRをスキャン', 'scan its QR'],
    notQr: ['箱ラベルのQRではありません', 'This is not a box label QR'],
    otherFactory: ['他の工場の箱です', 'This box belongs to another factory'],
    stDone: ['この箱は検査済みです', 'This box is already inspected'],
    stSaiPending: ['この箱は再検査待ちです（再検査で検査してください）', 'This box waits for re-inspection (sai)'],
    stSpare: ['この箱は予備箱です', 'This box is a spare box'],
    stNone: ['この箱はまだ検査されていません（再検査の対象外）', 'This box is not inspected yet (not for sai)'],
    saiNeedsId: ['再検査はボックスIDのある箱だけです', 'Sai needs a box with a box ID'],
    otherProduct: ['別の品番です（{0}）。先に提出してください。', 'Different product ({0}). Submit first.'],
    finishFirst: ['先にこの箱を完了するか、やめてください', 'Finish or put back the current box first'],
    unknownPart: ['品番 {0} がマスターにありません', 'Part {0} is not in the master'],
    inQty: ['受入', 'In'],
    spareQty: ['予備', 'Spare'],
    outQty: ['箱の数', 'Box qty'],
    boxDone: ['完了した箱', 'Finished boxes'],
    confirmBox: ['この箱を完了しますか？', 'Finish this box?'],
    willSai: ['ラベル: 再検査待ち（新人）', 'Label: 再検査待ち (new staff)'],
    willFinal: ['ラベル: 検査済', 'Label: 検査済'],
    willSpare: ['予備が足りないため、この箱は「予備」になります（後で補充）', 'Not enough spare: this box becomes a spare box (fill it later)'],
    overFull: ['箱の数 {0} が収容数 {1} を超えます', 'Box qty {0} is more than the box capacity {1}'],
    stageFail: ['保存できませんでした: {0}', 'Could not save: {0}'],
    spareTitle: ['予備で補充', 'Refill from spare'],
    spareNeed: ['不足 {0} 個', '{0} pcs missing'],
    spareOk: ['満箱', 'Full'],
    spareLot: ['ロットで追加', 'Add by lot'],
    spareBox: ['予備箱をスキャン', 'Scan a spare box'],
    spareLotTitle: ['予備を追加（ロット）', 'Add spare (lot)'],
    spareLotNo: ['ロット番号', 'Lot number'],
    spareQtyIn: ['数量', 'Quantity'],
    spareAdd: ['追加', 'Add'],
    spareSelf: ['同じ箱は予備にできません', 'The same box cannot be its own spare'],
    spareTake: ['この箱から使う数', 'Pieces taken from this box'],
    spareNone: ['予備はまだありません', 'No spare added'],
    spareAddBtn: ['予備を追加', 'Add spare'],
    spareHow: ['予備を追加', 'Add spare'],
    scanSpareSub: ['予備箱ラベルのQRコードをカメラに向けてください（新しいラベルも旧ラベルも可）', 'Point the camera at the QR code on the spare box label (new or old label)'],
    enterManually: ['手動で入力', 'Enter manually'],
    spareQtyTitle: ['予備の数量', 'Spare quantity'],
    spareLotPick: ['予備のロット番号', 'Spare lot number'],
    spareDate: ['予備の加工日 (ラベルの日付)', 'Spare production date (on its label)'],
    spareDateSub: ['{0} 個 · 例 20261211', '{0} pcs · e.g. 20261211'],
    spareDateBad: ['日付を8桁で入力してください (例 20261211)', 'Enter the date as 8 digits (e.g. 20261211)'],
    spareLotPickSub: ['{0} 個', '{0} pcs'],
    spareOtherLot: ['他のロット（入力）', 'Other lot (type it)'],
    spareScanQr: ['ラベルのQRをスキャン', 'Scan the label QR'],
    spareScanSub: ['新しいラベル（ボックスID付き）も旧ラベルも使えます', 'New label (with box ID) or old label'],
    spareByLot: ['ロット番号で追加', 'Add by lot number'],
    spareByLotSub: ['ロット番号をスキャンまたは入力', 'Scan or type the lot number'],
    spareLegacyTitle: ['旧ラベル {0} 個: ロット番号を入力', 'Old label, {0} pcs: enter the lot number'],
    spareOtherProduct: ['別の品番です（{0}）。予備には使えません。', 'Different product ({0}): cannot be used as spare.'],
    spareKpi: ['予備', 'Spare'],
    spareWillUse: ['次のラベル印刷で使用', 'used on the next label'],
    spareUsedN: ['使用済み {0}', '{0} used'],
    spareHistTitle: ['予備の履歴', 'Spare history'],
    spareHistTap: ['タップで履歴', 'Tap for history'],
    spareNextBox: ['次の箱', 'Next box'],
    spareNoId: ['IDなし', 'No ID'],
    spareFromBox: ['元の箱 {0}', 'From box {0}'],
    spareGoesNext: ['次の箱に入る: {0} 個', 'Goes into the next box: {0} pcs'],
    spareUsedTotal: ['ラベル済み: {0} 個', 'On printed labels: {0} pcs'],
    spareNotCounted: ['予備は受入数に含まれません', 'Spare is not part of the received count'],
    spareDelRow: ['削除 {0} 個 · {1}', 'Remove {0} pcs · {1}'],
    spareAddMore: ['＋ 予備を追加', '+ Add spare'],
    pcs: ['個', 'pcs'],
    spareRow: ['ロット {0} · {1} 個', 'Lot {0} · {1} pcs'],
    spareRowBox: ['{0}（ロット {1}）· {2} 個', '{0} (lot {1}) · {2} pcs'],
    spareRemove: ['この予備を取り消しますか？', 'Remove this spare?'],
    spareNotPrinted: ['予備 {0} 個がまだラベルに入っていません', '{0} spare pcs are not on a label yet'],
    pendTitle: ['再検査待ちの箱', 'Boxes waiting for sai'],
    pendNone: ['再検査待ちの箱はありません', 'No box is waiting'],
    pendBy: ['検査: {0}', 'by {0}'],
    sumIn: ['受入合計', 'Total in'],
    noneDone: ['完了した箱がありません', 'No finished box yet'],
    openBoxSubmit: ['作業中の箱があります。この箱は提出に含まれません。', 'A box is still open: it is not part of this submit.'],
    pickTitle: ['検査者確認', 'Inspector check'],
    pickLead: ['検査者を選択してください / Select Inspector(s)', 'Select inspector(s)'],
    confirmPre: ['検査を続ける検査者は', 'Continue inspecting as'],
    confirmPost: ['ですか？', '?'],
    changeBtn: ['変更', 'Change'],
    yes: ['はい', 'Yes'],
    slotPh: ['検査者 {0} を選択...', 'Select inspector {0}...'],
    addWorker: ['検査者を追加 (Add Inspector)', 'Add inspector'],
    start: ['次へ', 'Next'],
    pickModal: ['検査者を選択', 'Select Inspector'],
    recentHdr: ['最近使用 / Recent', 'Recent'],
    allHdr: ['すべての作業者 / All Workers', 'All workers'],
    manualName: ['手動入力', 'Manual entry'],
    manualPh: ['名前を入力', 'Type a name'],
    close: ['閉じる', 'Close'],
    dupWorker: ['{0} は既に選択されています', '{0} is already selected'],
    needWorker: ['検査者を選択してください', 'Select an inspector'],
    newbie: ['新人', 'New'],
    noWorkers: ['作業者が見つかりません', 'No workers found'],
    qty: ['数量', 'Quantity'],
    received: ['受入数', 'Received'],
    kensaNg: ['検査不良', 'Kensa NG'],
    good: ['良品', 'Good'],
    srcLive: ['切断機からリアルタイム', 'live from the cutter'],
    srcDcp: ['DCPで入力', 'entered on DCP'],
    srcFinal: ['切断の提出データ', 'from the cutter\'s submit'],
    srcLeader: ['手入力（リーダー承認）', 'entered by hand (leader approved)'],
    manualBtn: ['受入数を手入力（リーダー承認）', 'Enter received by hand (leader)'],
    manualBtnSub: ['DCPから{0}分以上更新がありません', 'No count from DCP for {0}+ min'],
    manualEdit: ['手入力の受入数を変更（リーダー承認）', 'Change the hand-entered received (leader)'],
    leaderScan: ['リーダーのQRコードをスキャン', 'Scan the leader\'s QR code'],
    leaderNo: ['リーダーとして確認できません: {0}', 'Not a leader: {0}'],
    leaderFail: ['リーダー確認に失敗しました（通信）', 'Leader check failed (network)'],
    manualSeb: ['背番号を入力', 'Enter the 背番号'],
    manualSebNo: ['背番号 {0} が見つかりません', '背番号 {0} not found'],
    manualQty: ['受入数（この検査で受け取った数）', 'Received (pieces this inspection got)'],
    manualSet: ['受入数 {0}（{1} 承認）', 'Received {0} (approved by {1})'],
    dcpBack: ['DCPの数が戻りました。DCPの数を使います。', 'DCP is counting again: its count is used.'],
    pendingToast: ['提出しました。受入数は切断側の提出後に自動で確定します。', 'Submitted. Received is finalised automatically once the cutter submits.'],
    srcWait: ['切断機の数待ち', 'waiting for the cutter'],
    srcMachine: ['機械から（カッターのタブレット休止中）', 'from the machine (cutter tablet asleep)'],
    kpOk: ['確認', 'OK'],
    kpLive: ['クリア', 'Clear'],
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
    wcSub: ['{0} からの信号がまだ届いていません', 'No signal from {0} yet'],
    wcSolo: ['検査のみで使う', 'Use kensa only'],
    wcSoloSub: ['切断機とつながずに、箱ラベルをスキャンして検査します', 'Inspect boxes by scanning their label, without the cutter'],
    wcWait: ['CNCを待ち続ける', 'Keep waiting for the CNC'],
    wcWaitSub: ['切断機が始まると、自動でここに表示されます', 'This page continues by itself when the cutter starts'],
    wcWaiting: ['待機中です。切断機が始まると自動で続きます。', 'Waiting. The page continues by itself when the cutter starts.'],
    wcSwitch: ['検査のみに切り替える', 'Switch to kensa only'],
    wcSoloConfirm: ['検査のみ（ソロ検査）に切り替えますか？', 'Switch to kensa only (solo)?'],
    wcSoloConfirmText: ['このタブレットは切断機とのリンクを外し、箱ラベルをスキャンして検査します。切断機側はラベル印刷が使えるようになります。', 'This tablet leaves the cutter link and inspects boxes by scanning their label. The cutter tablet gets its own label printing back.'],
    backInline: ['インライン検査に戻る（切断機を待つ）', 'Back to inline kensa (wait for the cutter)'],
    backInlineBusy: ['先にこの箱を終えるか提出してください', 'Finish or submit the boxes here first'],
    model: ['モデル {0}', 'Model {0}'],
    capacity: ['収容数 {0}', 'Box qty {0}'],
    linkOk: ['接続中', 'Online'],
    linkBad: ['オフライン', 'Offline'],
    runChanged: ['切断機は次の製品（{0}）を始めました。先にこの検査を提出してください。', 'The cutter started the next product ({0}). Submit this inspection first.'],
    runEnded: ['切断は提出済みです。検査を終えたら提出してください。', 'The cutter has submitted. Submit when your inspection is done.'],
    runEndCheck: ['切断側の提出を確認しています…', 'Checking that the cutter has submitted…'],
    cutterQuiet: ['切断タブレットからの更新を待っています（提出はまだ確認できていません）', 'Waiting for the cutter tablet (its submit is not confirmed)'],
    cutterNotConfirmed: ['切断側の提出がまだ確認できません。今の数で提出しますか？', 'The cutter\'s submit is not confirmed yet. Submit with the current numbers?'],
    spareFromDcp: ['DCPから', 'From DCP'],
    spareFromDcpToast: ['DCPで予備 {0} 個が追加されました（次のラベルで使用）', 'DCP added {0} spare pcs (used on the next label)'],
    runReset: ['切断側でリセットされました（提出なし）。検査した分は提出できます。リセットする場合は、ラベルと数量を確認してください。', 'The cutter was reset without submitting. You can still submit what you inspected; if you reset too, check the labels and quantity first.'],
    noLive: ['DCPタブレットの数を待っています。受入数はDCPから自動で入ります。', 'Waiting for the count from the DCP tablet. Received comes from DCP automatically.'],
    manualMc: ['{0}: ミニPC未接続のため自動カウントなし。受入数はDCPでショット数が入力されたとき（ロット交換・送信）に増えます。', '{0}: mini PC not connected, no automatic count. Received goes up when DCP enters the shot count (lot change / submit).'],
    lockedTitle: ['切断者に引き継がれました', 'Taken over by the cutter'],
    lockedText: ['{0} にこの検査は切断機のタブレット（検査タブ）に引き継がれました。ここまでの検査は保存済みです。', 'At {0} this inspection was continued on the cutter\'s tablet (Kensa tab). Your work so far is saved.'],
    closedTitle: ['この検査は終了しています', 'This inspection is closed'],
    closedText: ['状態: {0}。新しく始めてください。', 'Status: {0}. Please start again.'],
    startNew: ['新しく始める', 'Start again'],
    dcpHoldTitle: ['切断者のタブレットで検査中です', 'The cutter\'s tablet is inspecting'],
    dcpHoldText: ['この品番の検査は切断機のタブレット（検査タブ）で続いています。切断機のタブレットで「検査タブレットに戻す」を押すと、ここで自動的に続きから始まります。', 'This run is being inspected on the cutter\'s tablet (Kensa tab). Press 「検査タブレットに戻す」 there and this tablet continues automatically.'],
    startAnyway: ['このまま開始（両方で検査）', 'Start anyway (both inspect)'],
    handbackToast: ['切断者のタブレットから検査が戻りました。続きから検査してください。', 'Kensa is back from the cutter\'s tablet: continue from where it left off.'],
    carriedLine: ['前の検査分: 受入 {0} · 不良 {1}', 'Earlier kensa parts: received {0} · NG {1}'],
    carriedUnboxed: ['切断者が箱に入れていない良品 {0}', 'Good not boxed by the cutter {0}'],
    carriedTile: ['引継 {0}', 'carried {0}'],
    carriedFix: ['(訂正 −{0})', '(fixed −{0})'],
    sumThisPart: ['この提出分', 'This record'],
    thisPartText: ['受入 {0} · 不良 {1} · 良品 {2}', 'received {0} · NG {1} · good {2}'],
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
    sumPhoto: ['不良写真', 'Defect photos'],
    photoYes: ['あり', 'yes'],
    photoNo: ['なし', 'none'],
    cutterRunning: ['切断機はまだ動いています。今の数で提出しますか？', 'The cutter is still running. Submit with the current numbers?'],
    ngOver: ['検査不良が受入数より多いです', 'Kensa NG is larger than received'],
    ngOverText: ['不良 {0} 個に対して、受入は {1} 個です（予備 {2} 個を含む）。不良が受入より多いことはありえません。予備を使った場合は「予備を追加」で入力してください（DCP側の予備はDCPで入力）。そうでなければ不良の数を直してください。',
      'NG {0} pcs but only {1} pcs received (incl. {2} spare). There cannot be more NG than pieces. If spare was used, add it with 「予備を追加」 (or on DCP for the cutter\'s spare); otherwise correct the defect counts.'],
    back: ['戻る', 'Back'],
    noProduct: ['製品がまだ決まっていません', 'The product is not known yet'],
    submitted: ['提出しました', 'Submitted'],
    submittedSai: ['提出しました（新人のため再検査が必要です）', 'Submitted (new staff: needs re-inspection)'],
    submitFail: ['提出できませんでした: {0}', 'Submit failed: {0}'],
    saving: ['保存中…', 'Saving…'],
    resetTitle: ['リセットしますか？', 'Reset?'],
    resetText: ['この検査の不良数・写真・コメントを消して、検査を終了します（提出されません）。', 'Clears this inspection\'s defects, photo and comment and ends it (nothing is submitted).'],
    changeBlocked: ['不良またはラベルが入力済みです。提出してから検査者を変更してください。', 'Defects or labels already recorded. Submit first, then change the inspector.'],
    resetBoxes: ['印刷済みのラベル {0} 枚はそのまま残ります（箱の記録は消えません）。', 'The {0} printed labels stay valid (the box records are kept).'],
    sessionFail: ['サーバーに接続できません。再試行中…', 'Cannot reach the server. Retrying…'],
    newbieNote: ['新人のため、ラベルは「再検査待ち」になります', 'New staff: labels print as 再検査待ち'],
    labels: ['ラベル', 'Labels'],
    labelsSub: ['{0} 箱 · {1} 個', '{0} boxes · {1} pcs'],
    printLabel: ['ラベル印刷', 'Print label'],
    printing: ['印刷中…', 'Printing…'],
    printOk: ['✓ 印刷しました', '✓ Printed'],
    printErr: ['✕ 印刷エラー', '✕ Print error'],
    noBoxes: ['まだ印刷していません', 'Nothing printed yet'],
    boxTitle: ['ラベル印刷', 'Print label'],
    boxInfo: ['未箱詰めの良品: {0} 個 · 収容数 {1}', 'Good not boxed yet: {0} pcs · box qty {1}'],
    full: ['満箱', 'Full box'],
    fullSub: ['{0} 個', '{0} pcs'],
    partial: ['部分箱（数を入力）', 'Partial box (enter qty)'],
    partialSub: ['満箱にならない時', 'when the box is not full'],
    reprint: ['再印刷', 'Reprint'],
    reprintSub: ['同じボックスIDで', 'same box ID'],
    qtyTitle: ['部分箱の数', 'Partial box quantity'],
    sebQty: ['{0} の箱の数量', 'Quantity in the box ({0})'],
    hold: ['保留品（数を入力）', 'On hold (enter qty)'],
    holdSub: ['確認待ちの箱 · 良品にも不良にも入りません', 'box held for a check · not good, not NG'],
    holdTitle: ['保留品の数', 'On-hold quantity'],
    holdReason: ['保留の理由', 'Reason for the hold'],
    holdOtherPh: ['理由を入力', 'Type the reason'],
    holdOk: ['保留品ラベルを印刷', 'Print the on-hold label'],
    holdOver: ['保留品が箱に入っていない良品 ({0} 個) より多いです', 'More than the good pieces not in a box ({0})'],
    holdN: ['保留品 {0} 個', 'On hold {0} pcs'],
    holdRow: ['保留品', 'On hold'],
    layHold: ['保留品', 'On hold'],
    stHold: ['この箱は保留品です', 'This box is on hold'],
    qtyOk: ['この数で印刷', 'Print this quantity'],
    overGood: ['箱の合計が良品数より {0} 個多くなります', 'Boxes would hold {0} pcs more than the good count'],
    noCapacity: ['収容数がマスターにありません。部分箱で数を入力してください。', 'No box qty in the master. Use partial and enter the quantity.'],
    noIdPrinted: ['ボックスIDなしで印刷しました（サーバー未接続）', 'Printed without a box ID (server unreachable)'],
    printerError: ['プリンターのエラー: {0}', 'Printer error: {0}'],
    layFinal: ['検査済', 'Inspected'],
    laySai: ['再検査待ち', 'Re-inspection'],
    laySpare: ['予備', 'Spare'],
    layNone: ['IDなし', 'no ID'],
    reprintPick: ['再印刷する箱', 'Box to reprint'],
    leftTitle: ['箱に入っていない良品があります', 'Good pieces not in a box'],
    leftText: ['良品 {0} 個のうち {1} 個が未箱詰めです。', '{1} of {0} good pieces are not in a box.'],
    leftPrint: ['部分箱 {0} 個を印刷', 'Print a partial box of {0}'],
    leftKeep: ['在庫として残す', 'Keep as stock (在庫)'],
    back: ['戻る', 'Back'],
    overTitle: ['ラベルが良品より多いです', 'More labelled than good'],
    overText: ['箱の合計 {0} 個 > 良品 {1} 個。不良数と箱を確認してください。', 'Boxes {0} pcs > good {1} pcs. Check the defects and boxes.'],
    submitAnyway: ['このまま提出', 'Submit anyway'],
    sumBoxes: ['ラベル', 'Labels'],
    handover: ['切断者に引き継ぐ', 'Hand over to the cutter'],
    hoTitle: ['切断者に引き継ぎますか？', 'Hand over to the cutter?'],
    hoText: ['ここまでの検査を記録し、残りは切断機のタブレット（検査タブ）で続けます。<br><br>受入 <b>{0}</b> · 不良 <b>{1}</b> · ラベル <b>{2}</b> 箱<br>未箱詰めの良品 <b>{3}</b> 個は切断者が箱詰めします。',
      'What you inspected so far is recorded; the rest continues on the cutter tablet (Kensa tab).<br><br>Received <b>{0}</b> · NG <b>{1}</b> · labels <b>{2}</b> boxes<br>The <b>{3}</b> good pieces not boxed yet go to the cutter.'],
    hoGo: ['引き継ぐ', 'Hand over'],
    hoBlockedNext: ['切断機はもう次の製品（{0}）を始めています。引き継ぎはできません。この検査を提出してください。', 'The cutter has already started the next product ({0}). Hand-over is not possible: submit this inspection.'],
    hoBlockedEnded: ['切断機はこの製品を提出（またはリセット）しました。引き継ぎはできません。この検査を提出してください。', 'The cutter has submitted (or reset) this product. Hand-over is not possible: submit this inspection.'],
    hoFail: ['引き継ぎに失敗しました: {0}', 'Hand-over failed: {0}']
  };
  var TXT_PT = {   // Portuguese (same language option as DCP interactive); a missing key falls back to English
    title: 'Inspeção em linha', titleSolo: 'Inspeção avulsa', titleSai: 'Reinspeção (sai)',
    boxCardTitle: 'Caixa',
    tabImages: 'Imagens', gTitle: 'Fotos tiradas', gSub: 'As fotos de defeitos tiradas na inspeção (opcional) ficam aqui. Toque na miniatura para ampliar',
    photoEmpty: 'Ainda não há fotos. Tire com "Foto de defeito" na aba Inspeção', photoDelete: 'Excluir',
    defPhoto: 'Fotos de defeitos', defPhotoBtn: 'Tirar foto de defeito', defPhotoCount: '{0}', defPhotoMax: 'Até {0} fotos de defeitos',
    defPhotoDel: 'Excluir esta foto?', sumPhoto: 'Fotos de defeitos',
    sumTitle: 'Resumo dos dados', editBtn: 'Editar', fixBtn: 'Corrigir', needFix: 'Verifique antes de enviar', readyToSubmit: 'Pronto para enviar',
    sbTitle: 'Informações do produto',
    lblSeban: 'Código do Produto', lblHinban: 'Nº do Produto', lblName: 'Nome do produto', lblModel: 'Modelo', lblCap: 'Capacidade da caixa',
    lblMaterial: 'Material', lblColor: 'Cor do material', lblMachine: 'Máquina', lblMode: 'Modo de inspeção', lblLink: 'Conexão', lblLots: 'Lotes',
    lblWorker: 'Inspetor', lblGood: 'Boas', lblDefects: 'Defeitos', noDefects: 'Sem defeitos', lblBoxesDone: 'Caixas concluídas', lblOpenBox: 'Caixa em andamento',
    tabWorker: 'Inspetor', tabBox: 'Caixa', tabKensa: 'Inspeção', tabLabel: 'Etiquetas', tabSubmit: 'Enviar',
    lockScan: 'Leia o produto primeiro', tabProduct: 'Produto', scanProduct: 'Ler o produto', scanProductTitle: 'Leia um 背番号 ou o QR da etiqueta de corte',
    soloHint: 'Leia um 背番号 (kanban) ou o QR da etiqueta de corte', soloLbl: 'Total inspecionado', soloTotalTitle: 'Total inspecionado',
    srcTap: 'toque para ler etiquetas', needTotal: 'Leia etiquetas para contar o total inspecionado', lblCap: 'Qtd por caixa',
    srcSum: 'soma dos lotes (toque para ler / corrigir)', scanSaiLabel: 'Ler etiqueta 再検査待ち', saiHint: 'Leia a etiqueta de uma caixa aguardando reinspeção',
    scanCountTitle: 'Leia etiquetas de corte (soma ao total)', scanCountSai: 'Leia etiquetas 再検査待ち (soma ao total)',
    tabProgress: 'Progresso', pcsN: '{0} pçs', prMat: 'Lotes de material: {0}',
    lotRow: 'Contagem por lote', lotUnknown: 'sem lote', lotBoxes: '{0} caixas', lotAdded: '+{0} → lote {1}: {2} · total {3}',
    lotAsk: 'Digite o lote = data do corte (ex.: 20261216)', lotBadDate: 'O lote é a data do corte (ex.: 20261216)', lotNeeded: 'Não contado: é preciso um lote', lotQtyTitle: 'Digite a quantidade',
    srcKensa: 'contado na inspeção (etiquetas + correções)',
    pressOffline: 'O tablet DCP de {0} está offline ou parado. A inspeção continua (as etiquetas recebem os últimos lotes de material).',
    pressMoved: '{0} passou para outro produto ({1}). Esta inspeção continua com os últimos lotes de material.',
    pressNoLots: 'Lotes de material desconhecidos: nada do tablet DCP ainda (pode imprimir e enviar)',
    wcScanT: 'Ler um kanban (背番号) para começar', wcScanS: 'Começar sem esperar o tablet DCP',
    pressAdjTitle: 'Corrigir o total inspecionado', pressAdjSub: 'Imprimir uma etiqueta soma as peças boas da caixa. Isto é para correções.',
    pressAdjNow: 'Correções até agora: {0}', pressAdd: '+ Somar peças', pressMinus: '- Tirar peças',
    pressAddTitle: 'Peças boas inspecionadas fora de caixa', pressMinusTitle: 'Peças a tirar', pressMinusOver: 'Pode tirar no máximo {0}',
    pressLeftTitle: 'Há peças boas fora de caixa?', pressLeftText: 'Se peças boas inspecionadas ainda não têm etiqueta, digite quantas (entram no total, depois em caixa ou 在庫).',
    pressLeftNone: 'Nenhuma', pressLeftEnter: 'Digitar quantidade',
    zeroTitle: 'O total inspecionado é 0', zeroText: 'Enviar mesmo assim?', scanCountSub: 'Aponte a câmera para o QR da etiqueta de corte (nova ou antiga)', scanCountSubSai: 'Aponte a câmera para o QR da etiqueta 再検査待ち',
    lotEditBtn: 'Corrigir lotes / adicionar à mão', lotEditTitle: 'Contagem por lote', lotNone: 'Nada contado ainda',
    lotAddBtn: '+ Adicionar à mão', lotAddSub: 'Pede a quantidade e depois o lote', lotScanBtn: 'Ler etiquetas',
    lotMinusTitle: 'Tirar do lote {0} (agora {1})', lotMinusOver: 'Este lote só tem {0}', srcManual: 'Adicionado à mão', srcMinus: 'Correção (menos)',
    srcNoneSai: 'Nenhuma (cada etiqueta 再検査待ち lida é somada)', srcAdded: '+{0} → total inspecionado {1}', srcOldLabel: 'Etiqueta antiga (sem ID de caixa)',
    srcBoxes: 'O que foi contado', srcBoxesSum: '{0} caixas · total das etiquetas {1}', srcNone: 'Nenhuma (cada etiqueta de corte lida é registrada e somada ao total inspecionado)',
    srcDup: 'Esta caixa já foi lida', srcUsedTitle: 'Esta caixa já foi usada em outra inspeção', srcUsed: 'Última vez: {0}', srcUseAnyway: 'Adicionar assim mesmo',
    changeProduct: 'Trocar produto', changeProductAsk: 'Os defeitos, o total e as caixas lidas serão apagados.',
    lockWorker: 'Escolha o inspetor e toque em Próximo primeiro', lockBox: 'Leia uma caixa primeiro', lockProduct: 'Aguardando o produto do cortador',
    toKensa: 'Inspecionar →',
    scanBox: 'Ler o QR da caixa', scanPh: 'QR / ID da caixa / 背番号', scanTitle: 'Leia o QR da etiqueta da caixa', scanSpareTitle: 'Leia a etiqueta da caixa reserva',
    scanManualPh: 'Digite: nº da peça,qtd,ID da caixa', scanNoCam: 'Não foi possível usar a câmera. Digite o código.',
    noBox: 'Leia uma caixa', dropBox: 'Devolver esta caixa', dropAsk: 'Apagar os defeitos / reservas desta caixa?',
    finishBox: 'Concluir · imprimir etiqueta', finishSai: 'Concluir · imprimir etiqueta',
    boxQty: 'Qtd da caixa {0} pçs', boxLots: 'Lotes: {0}', boxLegacy: 'Sem ID (estoque antigo): um novo ID é dado ao imprimir',
    hPress: 'Feita {0} · {1} · {2} pçs', hKensa: 'Inspecionada {0} · {1} · NG {2}',
voidedBox: 'Este ID de caixa foi anulado. Jogue a etiqueta fora: {0}', voidLabel: 'Anular etiqueta (impressa a mais)', voidLabelSub: 'escaneie o QR',
        notFound: 'Caixa não encontrada: {0}', notQr: 'Este não é o QR de uma etiqueta de caixa', otherFactory: 'Esta caixa é de outra fábrica',
    stDone: 'Esta caixa já foi inspecionada', stSaiPending: 'Esta caixa aguarda reinspeção (sai)', stSpare: 'Esta caixa é uma caixa reserva',
    stNone: 'Esta caixa ainda não foi inspecionada (não é para sai)', saiNeedsId: 'A reinspeção precisa de uma caixa com ID',
    otherProduct: 'Produto diferente ({0}). Envie primeiro.', finishFirst: 'Conclua ou devolva a caixa atual primeiro',
    unknownPart: 'A peça {0} não está no cadastro',
    inQty: 'Entrada', spareQty: 'Reserva', outQty: 'Qtd da caixa', boxDone: 'Caixas concluídas', confirmBox: 'Concluir esta caixa?',
    willSai: 'Etiqueta: 再検査待ち (funcionário novo)', willFinal: 'Etiqueta: 検査済',
    willSpare: 'Reserva insuficiente: esta caixa vira caixa reserva (completar depois)',
    overFull: 'Qtd {0} é maior que a capacidade da caixa {1}', stageFail: 'Não foi possível salvar: {0}',
    spareTitle: 'Completar com reserva', spareNeed: 'Faltam {0} pçs', spareOk: 'Completa', spareLot: 'Adicionar por lote', spareBox: 'Ler uma caixa reserva',
    spareLotTitle: 'Adicionar reserva (lote)', spareLotNo: 'Número do lote', spareQtyIn: 'Quantidade', spareAdd: 'Adicionar',
    spareSelf: 'A mesma caixa não pode ser sua própria reserva', spareTake: 'Peças tiradas desta caixa', spareNone: 'Nenhuma reserva adicionada',
    spareAddBtn: 'Adicionar reserva', spareHow: 'Adicionar reserva',
    scanSpareSub: 'Aponte a câmera para o QR da etiqueta da caixa reserva (nova ou antiga)', enterManually: 'Digitar manualmente',
    spareQtyTitle: 'Quantidade da reserva', spareLotPick: 'Número do lote da reserva',
    spareDate: 'Data de produção da reserva (na etiqueta)', spareDateSub: '{0} pçs · ex. 20261211', spareDateBad: 'Digite a data com 8 dígitos (ex. 20261211)', spareLotPickSub: '{0} pçs', spareOtherLot: 'Outro lote (digitar)', spareScanQr: 'Ler o QR da etiqueta', spareScanSub: 'Etiqueta nova (com ID da caixa) ou antiga',
    spareByLot: 'Adicionar por número de lote', spareByLotSub: 'Leia ou digite o número do lote', spareLegacyTitle: 'Etiqueta antiga, {0} pçs: digite o lote',
    spareOtherProduct: 'Produto diferente ({0}): não pode ser usado como reserva.', spareKpi: 'Reserva', spareWillUse: 'usada na próxima etiqueta',
    spareUsedN: '{0} usadas', spareHistTitle: 'Histórico da reserva', spareHistTap: 'Toque para ver o histórico', spareNextBox: 'Próxima caixa', spareNoId: 'Sem ID',
    spareFromBox: 'Da caixa {0}', spareGoesNext: 'Vai para a próxima caixa: {0} pçs', spareUsedTotal: 'Em etiquetas impressas: {0} pçs',
    spareNotCounted: 'A reserva não entra na quantidade recebida', spareDelRow: 'Remover {0} pçs · {1}', spareAddMore: '+ Adicionar reserva', pcs: 'pçs', spareRow: 'Lote {0} · {1} pçs', spareRowBox: '{0} (lote {1}) · {2} pçs', spareRemove: 'Remover esta reserva?', spareNotPrinted: '{0} pçs de reserva ainda sem etiqueta',
    pendTitle: 'Caixas aguardando reinspeção', pendNone: 'Nenhuma caixa aguardando', pendBy: 'por {0}', sumIn: 'Total de entrada',
    noneDone: 'Nenhuma caixa concluída ainda', openBoxSubmit: 'Ainda há uma caixa aberta: ela não entra neste envio.',
    pickTitle: 'Confirmação do inspetor', pickLead: 'Selecione o(s) inspetor(es)', confirmPre: 'Continuar a inspeção como', confirmPost: '?',
    changeBtn: 'Alterar', yes: 'Sim', slotPh: 'Selecione o inspetor {0}...', addWorker: 'Adicionar inspetor', start: 'Próximo',
    pickModal: 'Selecionar inspetor', recentHdr: 'Recentes', allHdr: 'Todos os trabalhadores', manualName: 'Entrada manual', manualPh: 'Digite um nome',
    close: 'Fechar', dupWorker: '{0} já foi selecionado', needWorker: 'Selecione um inspetor',
    newbie: 'Novo', noWorkers: 'Nenhum trabalhador encontrado',
    qty: 'Quantidade', received: 'Recebido', kensaNg: 'NG da inspeção', good: 'Boas',
    srcLive: 'ao vivo do cortador', srcDcp: 'digitado no DCP', srcFinal: 'do envio do cortador', srcLeader: 'digitado à mão (líder aprovou)',
    manualBtn: 'Digitar recebido à mão (líder)', manualBtnSub: 'Sem contagem do DCP há {0}+ min', manualEdit: 'Mudar o recebido digitado (líder)',
    leaderScan: 'Escaneie o QR do líder', leaderNo: 'Não é líder: {0}', leaderFail: 'Falha ao verificar o líder (rede)',
    manualSeb: 'Digite o 背番号', manualSebNo: '背番号 {0} não encontrado', manualQty: 'Recebido (peças desta inspeção)',
    manualSet: 'Recebido {0} (aprovado por {1})', dcpBack: 'O DCP voltou a contar: a contagem dele é usada.',
    pendingToast: 'Enviado. O recebido é confirmado automaticamente quando o cortador enviar.', srcWait: 'aguardando o cortador', srcMachine: 'da máquina (tablet do cortador inativo)',
    kpOk: 'Confirmar', kpLive: 'Limpar', cutterPieces: 'Cortadas {0}', cutterNg: 'NG do cortador {0}', cutterWorker: 'Cortador {0}', lots: 'Lotes {0}',
    defects: 'Defeitos', defectsSub: 'toque = +1', defectsNone: 'A lista de defeitos aparece quando o produto é conhecido',
    defectsFail: 'Não foi possível carregar a lista de defeitos (tentando de novo)',
    info: 'Inspeção', startTime: 'Hora de início', date: 'Data', photo: 'Foto da primeira peça', optional: 'opcional',
    take: 'Tirar foto', retake: 'Tirar de novo', comment: 'Comentário', submit: 'Enviar', changeWorker: 'Trocar inspetor', reset: 'Reiniciar',
    waitingProduct: 'Aguardando o cortador começar…', wcSub: 'Nenhum sinal de {0} ainda', wcSolo: 'Usar só inspeção',
    wcSoloSub: 'Inspecionar caixas lendo a etiqueta, sem o cortador', wcWait: 'Continuar aguardando o CNC', wcWaitSub: 'A página continua sozinha quando o cortador começar',
    wcWaiting: 'Aguardando. A página continua sozinha quando o cortador começar.', wcSwitch: 'Mudar para só inspeção',
    wcSoloConfirm: 'Mudar para só inspeção (solo)?', wcSoloConfirmText: 'Este tablet sai da ligação com o cortador e inspeciona caixas lendo a etiqueta. O tablet do cortador volta a imprimir etiquetas.',
    backInline: 'Voltar à inspeção em linha (aguardar o cortador)', backInlineBusy: 'Termine ou envie as caixas primeiro', model: 'Modelo {0}', capacity: 'Qtd da caixa {0}', linkOk: 'Online', linkBad: 'Offline',
    runChanged: 'O cortador começou o próximo produto ({0}). Envie esta inspeção primeiro.',
    runEnded: 'O cortador já enviou. Envie quando terminar sua inspeção.',
    runEndCheck: 'Verificando se o cortador enviou…',
    cutterQuiet: 'Aguardando o tablet do cortador (o envio ainda não foi confirmado)',
    cutterNotConfirmed: 'O envio do cortador ainda não foi confirmado. Enviar com os números atuais?',
    spareFromDcp: 'Do DCP', spareFromDcpToast: 'O DCP adicionou {0} pçs de reserva (usadas na próxima etiqueta)',
    runReset: 'O cortador foi reiniciado sem enviar. Você ainda pode enviar o que inspecionou; se reiniciar também, confira as etiquetas e a quantidade antes.',
    noLive: 'Aguardando a contagem do tablet DCP. O recebido vem do DCP automaticamente.',
    manualMc: '{0}: mini PC desconectado, sem contagem automática. O recebido aumenta quando o DCP digita as batidas (troca de lote / envio).',
    lockedTitle: 'Assumida pelo cortador',
    lockedText: 'Às {0} esta inspeção continuou no tablet do cortador (aba Inspeção). Seu trabalho até aqui foi salvo.',
    closedTitle: 'Esta inspeção está encerrada', closedText: 'Situação: {0}. Comece de novo.', startNew: 'Começar de novo',
    dcpHoldTitle: 'O tablet do cortador está inspecionando',
    dcpHoldText: 'Este item está sendo inspecionado no tablet do cortador (aba Inspeção). Aperte 「検査タブレットに戻す」 lá e este tablet continua automaticamente.',
    startAnyway: 'Começar assim mesmo (os dois inspecionam)',
    handbackToast: 'A inspeção voltou do tablet do cortador: continue de onde parou.',
    carriedLine: 'Partes anteriores: recebido {0} · NG {1}', carriedUnboxed: 'Boas não encaixotadas pelo cortador {0}', carriedTile: 'anterior {0}', carriedFix: '(corrigido −{0})', sumThisPart: 'Este registro', thisPartText: 'recebido {0} · NG {1} · boas {2}',
    busyTitle: 'Outro tablet de inspeção está em uso', busyText: '{0} está inspecionando nesta máquina.', retry: 'Tentar de novo',
    staleTitle: 'Há uma inspeção parada em aberto', staleText: 'A inspeção de {0} (boas {1}) parou no meio. Continuar neste tablet?',
    continueIt: 'Continuar', cancel: 'Cancelar', ok: 'OK',
    mpTitle: 'Escolha as máquinas em funcionamento', mpText: 'Só as máquinas escolhidas contam nesta inspeção (1 a 4).',
    mpRunning: 'Cortando {0}', mpIdle: 'Parada', mpNeed: 'Escolha pelo menos uma máquina', mpOk: 'Começar com estas', mpSolo: 'Inspeção solo (ler caixas)',
    mpMixed: 'As máquinas escolhidas cortam 背番号 diferentes ({0}). Escolha só máquinas com um 背番号.',
    laneMismatch: '{0} está em outro produto ({1}): não conta aqui.', laneNext: '{0} começou o próximo ({1}): conta aqui depois de enviar esta inspeção.',
    laneReset: '{0}: o corte foi reiniciado', laneEnded: '{0}: enviado', laneEndCheck: '{0}: verificando o envio', laneQuiet: '{0}: aguardando o tablet do cortador',
    laneLine: '{0}: cortado {1} / NG do corte {2}', hoMulti: 'Não é possível passar quando a inspeção cobre vários tablets de corte: envie.', multiSaved: '{0} registros salvos',
    blockedTitle: 'Link errado', blockedNoMachine: 'A URL precisa de filter e machine (ex.: ?filter=小瀬&machine=OZNC02).',
    blockedScna: 'A SCNA usa "Kensa interactive.html".',
    confirmSubmit: 'Enviar?', sumProduct: 'Produto', sumInspector: 'Inspetor', sumTime: 'Horário',
    photoYes: 'sim', photoNo: 'nenhuma', cutterRunning: 'O cortador ainda está funcionando. Enviar com os números atuais?',
    ngOver: 'O NG da inspeção é maior que o recebido', back: 'Voltar',
    ngOverText: 'NG {0} pçs, mas só {1} pçs recebidas (incl. {2} da reserva). Não pode haver mais NG que peças. Se usou reserva, adicione em 「予備を追加」 (ou no DCP para a reserva do cortador); senão corrija os defeitos.', noProduct: 'O produto ainda não é conhecido',
    submitted: 'Enviado', submittedSai: 'Enviado (funcionário novo: precisa de reinspeção)', submitFail: 'Falha no envio: {0}', saving: 'Salvando…',
    resetTitle: 'Reiniciar?', resetText: 'Apaga os defeitos, a foto e o comentário desta inspeção e a encerra (nada é enviado).',
    changeBlocked: 'Já há defeitos ou etiquetas registrados. Envie primeiro e depois troque o inspetor.',
    resetBoxes: 'As {0} etiquetas impressas continuam válidas (os registros das caixas são mantidos).',
    sessionFail: 'Não foi possível conectar ao servidor. Tentando de novo…', newbieNote: 'Funcionário novo: etiquetas saem como 再検査待ち',
    labels: 'Etiquetas', labelsSub: '{0} caixas · {1} pçs', printLabel: 'Imprimir etiqueta', printing: 'Imprimindo…', printOk: '✓ Impresso',
    printErr: '✕ Erro de impressão', noBoxes: 'Nada impresso ainda', boxTitle: 'Imprimir etiqueta',
    boxInfo: 'Boas ainda fora de caixa: {0} pçs · qtd da caixa {1}', full: 'Caixa cheia', fullSub: '{0} pçs',
    hold: 'Em espera (digite a qtd)', holdSub: 'caixa retida para verificação · nem boa, nem NG', holdTitle: 'Quantidade em espera',
    holdReason: 'Motivo da espera', holdOtherPh: 'Digite o motivo', holdOk: 'Imprimir etiqueta de espera',
    holdOver: 'Mais que as peças boas fora de caixa ({0})', holdN: 'Em espera {0} pçs', holdRow: 'Em espera', layHold: 'Em espera', stHold: 'Esta caixa está em espera',
    partial: 'Caixa parcial (digite a qtd)', partialSub: 'quando a caixa não está cheia', reprint: 'Reimprimir', reprintSub: 'mesmo ID da caixa',
    qtyTitle: 'Quantidade da caixa parcial', sebQty: 'Quantidade na caixa ({0})', qtyOk: 'Imprimir esta quantidade',
    overGood: 'As caixas teriam {0} pçs a mais que as boas',
    noCapacity: 'Sem quantidade por caixa no cadastro. Use parcial e digite a quantidade.',
    noIdPrinted: 'Impresso sem ID da caixa (servidor inacessível)', printerError: 'Erro da impressora: {0}',
    layFinal: 'Inspecionada', laySai: 'Reinspeção', laySpare: 'Reserva', layNone: 'sem ID', reprintPick: 'Caixa para reimprimir',
    leftTitle: 'Peças boas fora de caixa', leftText: '{1} de {0} peças boas não estão em caixa.', leftPrint: 'Imprimir caixa parcial de {0}',
    leftKeep: 'Manter como estoque (在庫)', back: 'Voltar',
    overTitle: 'Mais etiquetado que boas', overText: 'Caixas {0} pçs > boas {1} pçs. Confira os defeitos e as caixas.', submitAnyway: 'Enviar mesmo assim',
    sumBoxes: 'Etiquetas', handover: 'Passar para o cortador', hoTitle: 'Passar para o cortador?',
    hoText: 'O que você inspecionou até aqui fica registrado; o restante continua no tablet do cortador (aba Inspeção).<br><br>Recebido <b>{0}</b> · NG <b>{1}</b> · etiquetas <b>{2}</b> caixas<br>As <b>{3}</b> peças boas ainda fora de caixa vão para o cortador.',
    hoGo: 'Passar', hoFail: 'Falha ao passar: {0}',
    hoBlockedNext: 'O cortador já começou o próximo produto ({0}). Não é possível passar: envie esta inspeção.',
    hoBlockedEnded: 'O cortador já enviou (ou reiniciou) este produto. Não é possível passar: envie esta inspeção.'
  };
  // same setting as DCP interactive (localStorage appLanguage: ja | en | pt)
  function lang() { try { var l = localStorage.getItem('appLanguage'); return l === 'en' || l === 'pt' ? l : 'ja'; } catch (e) { return 'ja'; } }
  function t(key) {
    var v = TXT[key], L = lang();
    var s = !v ? key : L === 'ja' ? v[0] : L === 'pt' ? (TXT_PT[key] || v[1]) : v[1];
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

  /* ---------------- number keypad (tap field -> keypad, like DCP) ---------------- */
  // kpOpts.text: lot-number mode (keeps the string, "-" key in place of C); kpOpts.suggest: the shown value is replaced by the first key
  var kpDone = null, kpVal = '', kpOpts = {}, kpCancel = null;
  function kpShow() { $('kpDisp').textContent = kpVal; $('kpDisp').style.color = kpOpts.suggest ? 'var(--text-soft)' : ''; }
  function kpClose() {
    var c = kpCancel; kpCancel = null;
    $('kp').classList.remove('show'); kpDone = null; document.removeEventListener('keydown', kpKey, true);
    if (c) c();
  }
  function kpPress(k) {
    var sug = kpOpts.suggest; kpOpts.suggest = false;
    if (k === 'C') kpVal = '';
    else if (k === 'B') kpVal = sug ? '' : kpVal.slice(0, -1);
    else if (kpOpts.text && (/^[0-9]$/.test(k) || k === '-')) kpVal = sug ? k : kpVal.length < 24 ? kpVal + k : kpVal;
    else if (/^[0-9]$/.test(k)) kpVal = sug ? k : kpVal.length < 6 ? (kpVal === '0' ? '' : kpVal) + k : kpVal;
    kpShow();
  }
  function kpOk() {
    var cb = kpDone, v = kpVal, text = kpOpts.text; kpCancel = null; kpClose();
    if (cb) cb(text ? (v.trim() || null) : v === '' ? null : num(v));
  }
  function kpKey(e) {
    if (!$('kp').classList.contains('show')) return;
    if (/^[0-9]$/.test(e.key) || (kpOpts.text && e.key === '-')) kpPress(e.key);
    else if (e.key === 'Backspace') kpPress('B');
    else if (e.key === 'Delete' || e.key === 'c' || e.key === 'C') kpPress('C');
    else if (e.key === 'Enter') kpOk();
    else if (e.key === 'Escape') kpClose();
    else return;
    e.preventDefault(); e.stopPropagation();
  }
  // done(value | null); null = cleared (back to the cutter's count)
  // opts: { text, suggest, onCancel, noLive }
  function openKeypad(title, current, done, opts) {
    kpOpts = Object.assign({}, opts || {}); kpCancel = kpOpts.onCancel || null;
    kpDone = done; kpVal = current != null ? String(current) : '';
    if (kpVal === '') kpOpts.suggest = false;
    var ck = $('kpGrid').querySelector('.kp-c');
    ck.setAttribute('data-k', kpOpts.text ? '-' : 'C'); ck.textContent = kpOpts.text ? '-' : 'C'; ck.style.color = kpOpts.text ? 'var(--text-main)' : '';
    $('kpTitle').textContent = title; $('kpOk').textContent = t('kpOk'); $('kpLive').textContent = t('kpLive');
    $('kpLive').style.display = current != null && !kpOpts.noLive ? '' : 'none';
    kpShow(); $('kp').classList.add('show');
    document.addEventListener('keydown', kpKey, true);
  }
  function wireKeypad() {
    $('kpGrid').onclick = function (ev) { var b = ev.target.closest('[data-k]'); if (b) kpPress(b.getAttribute('data-k')); };
    $('kpOk').onclick = kpOk;
    $('kpX').onclick = kpClose;
    $('kpLive').onclick = function () { kpVal = ''; kpOk(); };
    $('kp').onclick = function (ev) { if (ev.target === this) kpClose(); };
  }

  /* ---------------- state ---------------- */
  // persisted per tablet + unit; the server copy is the session snapshot
  var S = {
    sessionId: '', workers: [], needsSai: false,
    runId: '', 背番号: '', 品番: '', モデル: '', 収容数: 0, productName: '',
    timeStart: '', date: '', comment: '',
    defects: {},            // id -> count
    lastLive: null,         // last live block of OUR run (kept when the cutter moves on)
    finalPress: null,       // { id, total, ng, pieces } from the cutter's submitted press record
    photo: '',              // (old) single photo, moved into photos on load
    photos: [],             // defect photos [{ id, at }] (the jpeg itself is in IndexedDB 'ozeKensaPhotos'), optional, up to MAX_PHOTOS
    submitUid: '',
    label: null,            // masterDB fields used on the label (R/L, 材料, 色, SRS, labelTemplate)
    boxes: [],              // printed boxes: { boxId, qty, partial, layout, query, at, reprints } (+ box modes: qtyIn, ng, defects, spare)
    box: null,              // box modes: the box being inspected
    ngAtLastBox: {},        // defect counts when the previous box was printed (per-box NG)
    keptStock: 0,           // good pieces left unboxed as 在庫 at submit
    spare: [],              // inline: spare added, not yet on a label { lotNumber, sourceBoxId, qty, at, fromDcp? }
    spareUsed: 0,           // inline: spare pieces already put on printed labels
    dcpSpareSeen: [],       // inline: ids of the cutter's spare already taken (never taken twice)
    sel: [],                // MULTI: the machines ticked at session start
    lanes: {},              // MULTI: per cutter tablet (unit) -> { runId, lastLive, finalPress, taken, dcpAt }
    soloTotal: 0,           // solo: total inspected, typed by the inspector
    sources: []             // solo: scanned cutting-label boxes this inspection took from { boxId, qty, lots[] }
  };
  var view = { live: null, ended: null, kensa: null, handover: null, machineSeb: {}, parts: {}, mismatch: {} };  // latest server view (not persisted)
  var defectList = [], defectListFor = '', defectListFailed = false;
  var linkOk = null, phase = 'boot', hbTimer = null, pollTimer = null, saveTimer = null, sseSrc = null;

  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) { console.warn('[OZE kensa] save failed', e); }
  }
  function load() {
    try { var v = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); if (v && typeof v === 'object') Object.assign(S, v); } catch (e) { }
    if (!Array.isArray(S.photos)) S.photos = [];
    if (S.photo) { S.photos.unshift({ b64: S.photo, at: '' }); S.photo = ''; }     // moved into IndexedDB by loadPhotos()
    if (!Array.isArray(S.sources)) S.sources = [];
    if (SOLO && S.box) S.box = null;       // a box left open by the old box-by-box solo
  }
  function clearRun(keepWorkers) {
    var w = S.workers, n = S.needsSai;
    dropPhotos((S.photos || []).map(function (p) { return p && p.id; }));   // submitted / reset / closed: the jpegs go too
    S = {
      sessionId: '', workers: keepWorkers ? w : [], needsSai: keepWorkers ? n : false,
      runId: '', 背番号: '', 品番: '', モデル: '', 収容数: 0, productName: '', timeStart: '', date: '', comment: '',
      defects: {}, lastLive: null, finalPress: null, photo: '', photos: [], submitUid: '',
      label: null, boxes: [], ngAtLastBox: {}, keptStock: 0, box: null, spare: [], spareUsed: 0, dcpSpareSeen: [],
      sel: S.sel || [], lanes: {}, soloTotal: 0, sources: []
    };
    defectList = []; defectListFor = '';
    save();
  }

  /* ---------------- numbers ---------------- */
  // a run inspected in parts (kensa submitted while the cutter kept cutting): what earlier submits already took
  var OFFS_KEY = LS_KEY + ':submittedPerRun';
  function runOffsets() { try { return JSON.parse(localStorage.getItem(OFFS_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function runOffset() {
    if (!S.runId) return 0;
    var server = S.taken && S.taken.runId === S.runId ? num(S.taken.qty) : 0;
    return Math.max(num(runOffsets()[S.runId]), server);
  }
  // what earlier kensa records of our run hold (inline parts, the cutter's part given back, earlier submits): received
  // starts after them, their defects show in the tiles. Asked once per run (and again when the run comes back from DCP).
  function carried() {
    if (MULTI) {
      var all = {};
      laneList().forEach(function (x) { var tk = x.l.taken; if (tk && tk.runId === x.l.runId) Object.keys(tk.byId || {}).forEach(function (id) { all[id] = num(all[id]) + num(tk.byId[id]); }); });
      return all;
    }
    return S.taken && S.taken.runId === S.runId ? (S.taken.byId || {}) : {};
  }
  // earlier kensa records of our run(s) hold something (mid-run submit, hand-over parts)
  function takenQty() {
    if (MULTI) return laneList().reduce(function (n, x) { var tk = x.l.taken; return n + (tk && tk.runId === x.l.runId ? num(tk.qty) : 0); }, 0);
    return S.taken && S.taken.runId === S.runId ? num(S.taken.qty) : 0;
  }
  function hasTaken() { return MULTI ? !!(takenQty() || carriedNg()) : !!(S.taken && S.taken.runId === S.runId && (num(S.taken.qty) || carriedNg())); }
  function carriedNg() { var c = carried(); return Object.keys(c).reduce(function (n, k) { return n + num(c[k]); }, 0); }
  function setTaken(rt) {
    if (!rt || !rt.runId) return;
    var byId = {};
    (rt.defects || []).forEach(function (d) {
      if (!d || !d.id || !num(d.count)) return;
      byId[d.id] = num(d.count);
      S._defectNames = S._defectNames || {};
      if (!S._defectNames[d.id]) S._defectNames[d.id] = { jp: d.jp, en: d.en };
    });
    S.taken = { runId: rt.runId, qty: num(rt.qty), ng: num(rt.ng), byId: byId };
  }
  var _takenBusy = '';
  async function fetchTaken(force) {
    if (NOLINK || !S.runId || _takenBusy === S.runId || (!force && S.taken && S.taken.runId === S.runId)) return;
    var rid = S.runId; _takenBusy = rid;
    try {
      var r = await api('GET', '/api/oze-kensa/run-taken?factory=' + encodeURIComponent(FACTORY) + '&runId=' + encodeURIComponent(rid), undefined, 10000);
      if (r.ok && S.runId === rid) { setTaken(r.body); save(); render(); scheduleHeartbeat(); }
    } catch (e) { }
    _takenBusy = '';
  }
  // the cutter's tablet gave the run back (start reply of our session): continue after its part
  function applyHandback(hb) {
    if (!hb || !hb.runId) return;
    if (!S.runId) S.runId = hb.runId;
    if (S.runId !== hb.runId) return;
    if (S.handbackAt === hb.at) return;
    S.handbackAt = hb.at;
    S.carriedUnboxed = num(hb.unboxed);
    if (hb.runTaken) setTaken(hb.runTaken);
    save();
    toast(t('handbackToast'), 5000);
  }
  function addRunOffset(runId, qty) {
    if (!runId || !qty) return;
    var o = runOffsets(); o[runId] = num(o[runId]) + qty;
    var keys = Object.keys(o); if (keys.length > 20) keys.slice(0, keys.length - 20).forEach(function (k) { delete o[k]; });
    try { localStorage.setItem(OFFS_KEY, JSON.stringify(o)); } catch (e) { }
  }
  /* ---------------- DCP silent: leader-approved received + count pending ---------------- */
  function liveOurs() {
    if (MULTI) return laneList().some(function (x) { return laneLiveOurs(x.u, x.l); });
    var L = view.live; return !!(L && L.runId && (!S.runId || L.runId === S.runId));
  }
  // local time of the last count DCP sent for our run (from the server's stamp), else when our session began
  function dcpSilentMs() {
    if (S.finalPress) return 0;
    return Date.now() - Math.max(num(S.dcpAt), num(S.sessionAt));
  }
  function dcpSilent() { return !NOLINK && !PRESS && phase === 'main' && !S.finalPress && dcpSilentMs() >= DCP_SILENT_MS; }
  function manualActive() {
    var m = S.manualRecv; if (!m || NOLINK || PRESS || S.finalPress) return false;
    return !(num(S.dcpAt) > (Date.parse(m.at) || 0));
  }
  // a submit while DCP is silent (or our run is no longer live and not proven submitted): the server finalises received later
  function countPending() {
    if (MULTI) { var rcm = receivedInfo(); return (rcm.lanes || []).some(function (x) { return lanePending(x.u, x.l, x); }); }
    if (NOLINK || PRESS || !S.runId || S.finalPress || cutterReset()) return false;     // press: kensa's own count, nothing to wait for
    var src = receivedInfo().src;
    return dcpSilent() || src === 'leader' || src === 'machine' || !liveOurs();
  }
  async function manualReceived() {
    var code = await scanDialog(t('leaderScan'), { noTyped: true });
    if (!code || typeof code !== 'string') return;
    var leader = '';
    busy(true, '…');
    try {
      var r = await api('POST', '/verifyLeader', { username: code }, 10000);
      busy(false);
      if (!r.ok || !r.body || !r.body.authorized) return toast(t('leaderNo', (r.body && r.body.error) || code), 5000);
      leader = ((r.body.lastName || '') + ' ' + (r.body.firstName || '')).trim() || code;
    } catch (e) { busy(false); return toast(t('leaderFail'), 5000); }
    if (!S.背番号) {
      setTimeout(function () { var i = $('mrSeb'); if (i) i.focus(); }, 50);
      var go = await modal(t('manualSeb'), '<input id="mrSeb" type="text" autocomplete="off" autocapitalize="characters" style="width:100%;font-size:1.4rem;padding:12px;border-radius:12px;border:1.5px solid var(--border);box-sizing:border-box">',
        [{ label: t('ok'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
      var seb = go ? String((($('mrSeb') || {}).value) || '').trim() : '';
      if (!seb) return;
      busy(true, '…');
      var m = null;
      try { var q = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 背番号: seb } }); m = Array.isArray(q.body) ? q.body[0] : null; } catch (e) { }
      busy(false);
      if (!m) return toast(t('manualSebNo', seb), 5000);
      setProduct(seb, m.品番 || '');
    }
    var cur = S.manualRecv ? num(S.manualRecv.qty) : null;
    var qty = await new Promise(function (res) { openKeypad(t('manualQty'), cur, function (v) { res(v); }, { noLive: true, onCancel: function () { res(null); } }); });
    if (qty == null || qty === '') return;
    S.manualRecv = { qty: num(qty), leader: leader, at: new Date().toISOString(), reason: 'dcpSilent' };
    save(); render(); scheduleHeartbeat();
    toast(t('manualSet', num(qty), leader), 4000);
  }
  function renderManualBtn() {
    var b = $('btnManualRecv');
    if (!b) {
      var row = $('numsRow'); if (!row || !row.parentNode) return;
      b = document.createElement('button'); b.type = 'button'; b.id = 'btnManualRecv'; b.className = 'btn ghost block manual-recv';
      row.parentNode.insertBefore(b, row.nextSibling);
      b.onclick = manualReceived;
    }
    var show = !NOLINK && phase === 'main' && (dcpSilent() || manualActive());
    b.style.display = show ? '' : 'none';
    if (show) b.innerHTML = esc(t(S.manualRecv && manualActive() ? 'manualEdit' : 'manualBtn')) +
      '<small>' + esc(t('manualBtnSub', Math.round(DCP_SILENT_MS / 60000))) + '</small>';
  }
  function ngTotal() { var s = 0; Object.keys(S.defects).forEach(function (k) { s += num(S.defects[k]); }); return s; }
  // − on a carried count (an earlier inspector's defect of this run) = S.defects[id] below 0: sent as Carried_Corrections,
  // the server lowers it in that earlier record. Those pieces are good again, so they can be boxed here.
  function raw(v) { var n = parseInt(v, 10); return isFinite(n) ? n : 0; }
  function correctionTotal() { var s = 0; Object.keys(S.defects).forEach(function (k) { var v = raw(S.defects[k]); if (v < 0) s -= v; }); return s; }
  function correctionsPayload() {
    var byId = {}; defectList.forEach(function (d) { byId[d.id] = d; });
    return Object.keys(S.defects).filter(function (id) { return raw(S.defects[id]) < 0; }).map(function (id) {
      var d = byId[id] || {}, nm = (S._defectNames && S._defectNames[id]) || {};
      return { id: id, jp: d.jp || nm.jp || id, en: d.en || nm.en || '', count: -raw(S.defects[id]) };
    });
  }
  function srcKey(src) { return src === 'soloSum' ? 'srcSum' : src === 'soloWait' ? 'srcTap' : src === 'kensa' ? 'srcKensa' : src === 'leader' ? 'srcLeader' : src === 'machine' ? 'srcMachine' : src === 'live' ? 'srcLive' : src === 'dcp' ? 'srcDcp' : src === 'final' ? 'srcFinal' : 'srcWait'; }
  function receivedInfo() {
    if (SOLO) return { qty: soloTotal(), whole: soloTotal(), src: soloTotal() ? 'soloSum' : 'soloWait' };
    if (PRESS) { var pq = pressCount(); return { qty: pq, whole: pq, src: 'kensa' }; }
    if (MULTI) return multiReceived();
    var off = runOffset();
    // whole = the run's good count from the cutter (DCP), before what earlier parts already took (off).
    // It can drop below off when DCP adds 切断不良 after a hand-over: the run then shows that lower number.
    if (S.finalPress && S.finalPress.total != null) return { qty: Math.max(0, S.finalPress.total - off), whole: num(S.finalPress.total), src: 'final' };
    // a leader's number (DCP silent): used until DCP counts again after it was entered
    if (manualActive()) return { qty: num(S.manualRecv.qty), whole: num(S.manualRecv.qty) + off, src: 'leader' };
    // the DCP tablet is the only count source (machine count, or 加工数 typed on DCP); kensa never types it
    if (S.lastLive && S.lastLive.source === 'listener' && mc.extra > 0 && mcBasis()) { var w1 = num(S.lastLive.good) + mc.extra; return { qty: Math.max(0, w1 - off), whole: w1, src: 'machine' }; }
    if (S.lastLive && S.lastLive.source !== 'none') return { qty: Math.max(0, num(S.lastLive.good) - off), whole: num(S.lastLive.good), src: S.lastLive.source === 'manual' ? 'dcp' : 'live' };
    return { qty: 0, whole: off, src: 'wait' };
  }
  /* ---------------- counting on while the cutter tablet sleeps ----------------
     DCP sends, with each count, the listener readings (cycles_total per machine) it made that count from. While that
     tablet sleeps nothing new comes, but the machines keep cutting: this tablet reads the same listeners and adds
     (reading now - DCP's reading) x pcPerCycle. Only after a machine has been ahead of DCP's reading for MC_WAIT_MS
     without a new count from DCP (an awake DCP sends within a few seconds). DCP's next count replaces it (same math). */
  var MC_WAIT_MS = 10000, MC_POLL_MS = 3000;
  var mc = { key: '', extra: 0, aheadSince: 0, busy: false, checkedAt: 0 };
  // only while DCP's run is still the live one (after its submit / reset the machines already cut the next product)
  function mcBasis() {
    var L = S.lastLive, V = view.live;
    if (!V || !L || V.runId !== L.runId) return null;
    return L.source === 'listener' && Array.isArray(L.cycles) && L.cycles.length ? L.cycles : null;
  }
  // a new count from DCP already holds every cycle up to its readings: start over
  function mcSync() {
    var b = mcBasis(), key = b ? JSON.stringify(b) : '';
    if (key !== mc.key) { mc.key = key; mc.extra = 0; mc.aheadSince = 0; mc.checkedAt = 0; }
  }
  async function mcReadTotal(c) {
    try {
      var res = await fetch('http://' + c.ip + ':' + (c.port || 5000) + '/state', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      var st = await res.json(), caps = Array.isArray(st.capabilities) ? st.capabilities : [];
      return caps.indexOf('live_cycle_count_v1') >= 0 && st.cnc_online === true && typeof st.cycles_total === 'number' && isFinite(st.cycles_total) ? st.cycles_total : null;
    } catch (e) { return null; }
  }
  async function mcPoll() {
    if (MULTI) return mcPollMulti();
    if (mc.busy) return;
    mcSync();
    var b = mcBasis();
    if (NOLINK || phase !== 'main' || S.finalPress || !b) { if (mc.extra) { mc.extra = 0; render(); } mc.aheadSince = 0; return; }
    mc.busy = true;
    try {
      var key = mc.key, totals = await Promise.all(b.map(mcReadTotal));
      if (key !== mc.key) return;                      // DCP sent a new count meanwhile
      var extra = 0;
      b.forEach(function (c, i) { var d = totals[i] == null ? 0 : totals[i] - c.total; if (d > 0) extra += d * c.pc; });   // unreachable / went backwards: nothing added
      if (!extra) mc.aheadSince = 0; else if (!mc.aheadSince) mc.aheadSince = Date.now();
      var use = extra && Date.now() - mc.aheadSince >= MC_WAIT_MS ? extra : 0;
      // the machines may already be cutting DCP's next item (a missed SSE): ask the server before counting on, then every 15 s
      if (use && Date.now() - mc.checkedAt > 15000) {
        await poll();
        mcSync();
        if (key !== mc.key || !mcBasis()) return;      // DCP sent a new count, or its run is no longer ours
        mc.checkedAt = Date.now();
      }
      if (use !== mc.extra) { mc.extra = use; save(); render(); scheduleHeartbeat(); }
    } finally { mc.busy = false; }
  }
  // press: total inspected = good pieces in printed boxes (without the spare that went in) + hold + NG + hand corrections
  function pressAdjTotal() { return (S.pressAdj || []).reduce(function (n, x) { return n + (Number(x.qty) || 0); }, 0); }
  function pressCount() { return Math.max(0, boxedQty() - num(S.spareUsed) + holdQty() + ngTotal() + pressAdjTotal()); }
  // the press's DCP tablet sends nothing (offline, or no run on it): kensa goes on, with a warning
  function pressOffline() { return PRESS && linkOk !== false && (!view.live || Date.now() - num(view.liveAt) > 90000); }
  // material lots for a label: the last ones the DCP sent for this product (also after its tablet went quiet)
  function pressBoxLots() { return (S.pressLots || []).slice(); }
  // 保留品 (hold): pieces put in a hold box at kensa. Not good and not NG: received = good + NG + hold.
  function holdBoxes() { return (S.boxes || []).filter(function (b) { return b && b.hold; }); }
  function holdQty() { return holdBoxes().reduce(function (n, b) { return n + num(b.qty); }, 0); }
  function goodQty() { return Math.max(0, receivedInfo().qty - ngTotal() - holdQty()); }
  function defectsPayload() {
    var byId = {}; defectList.forEach(function (d) { byId[d.id] = d; });
    return Object.keys(S.defects).filter(function (id) { return num(S.defects[id]) > 0; }).map(function (id) {
      var d = byId[id] || {}; return { id: id, jp: d.jp || (S._defectNames && S._defectNames[id] && S._defectNames[id].jp) || id, en: d.en || (S._defectNames && S._defectNames[id] && S._defectNames[id].en) || '', count: num(S.defects[id]) };
    });
  }
  // material lots: inline = what the cutter scanned on DCP (live); solo / sai = the material lots of the scanned boxes
  function materialLots() {
    if (PRESS) return (S.pressLotsAll || []).slice();
    if (!SOLO) return lotNumbers();
    var out = []; (S.sources || []).forEach(function (x) { out = out.concat(x.lots || []); });
    return out.filter(function (v, i, a) { return v && a.indexOf(v) === i; });
  }
  // cutting dates (yyyymmdd), oldest first
  function seizoLots() {
    if (!SOLO) return [cleanDate(S.date) || cleanDate(jstDate())];
    return lotGroups().map(function (g) { return g.lot; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; }).sort();
  }
  function seizoLot() { return seizoLots()[0] || cleanDate(S.date) || cleanDate(jstDate()); }
  function lotNumbers(onlyLane) {
    if (SOLO) return lotGroups().map(function (g) { return g.lot; }).filter(Boolean);     // production lots of the counted labels
    if (PRESS) return (S.pressLotsAll || []).slice();
    var lots = (S.lastLive && S.lastLive.lots) || [];
    if (MULTI) { lots = []; laneList().forEach(function (x) { if ((!onlyLane || onlyLane === x.u) && x.l.lastLive) lots = lots.concat(x.l.lastLive.lots || []); }); }
    return lots.map(function (l) { return l.lotNumber; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; });
  }

  /* ---- pieces per material lot in each box (inline, cutter link) ----------------------------------------------
     Same idea as DCP interactive SCNA (sliceBox): each machine's cutter pieces are a line in lot order; every box
     takes the next pieces of that line (oldest first), the rest waits for the next box.
       made per machine  = (cycles total now - first total seen in this run) x pieces per cycle   (live.cycles)
       lot sizes         = closed lots' pieces (live.lots); the newest lot of a machine is open: it takes the rest
       box takes qtyIn (good + its NG - spare) split over the machines by what each made since the last box
     An estimate (pieces from several machines mix on the table): saved with approx: true.
     State: S.lotBase / S.lotPos, keyed '<runId>|<machine>' (kept in localStorage with S). */
  function noteCycles(L) {
    if (!L || !L.runId || !Array.isArray(L.cycles)) return;
    S.lotBase = S.lotBase || {};
    L.cycles.forEach(function (c) {
      if (!c || !c.machine || c.total == null || !isFinite(Number(c.total))) return;
      var k = L.runId + '|' + c.machine;
      if (S.lotBase[k] == null || Number(c.total) < S.lotBase[k]) S.lotBase[k] = Number(c.total);   // smaller = counter reset / earlier reading
    });
  }
  // [{ L (live block), runId }] of the cutter run(s) behind this kensa
  function liveBlocks() {
    if (MULTI) return laneList().map(function (x) { return x.l.lastLive; }).filter(function (L) { return L && L.runId; });
    return S.lastLive && S.lastLive.runId ? [S.lastLive] : [];
  }
  // split n over keys by weight (largest remainder, whole pieces)
  function splitWhole(n, items) {
    var tw = items.reduce(function (a, x) { return a + x.w; }, 0);
    if (!(tw > 0)) items.forEach(function (x) { x.w = 1; }), tw = items.length;
    var out = items.map(function (x) { var e = n * x.w / tw; return { x: x, n: Math.floor(e), r: e - Math.floor(e) }; });
    var left = n - out.reduce(function (a, o) { return a + o.n; }, 0);
    out.slice().sort(function (a, b) { return b.r - a.r; }).forEach(function (o) { if (left > 0) { o.n++; left--; } });
    return out.map(function (o) { return { x: o.x, n: o.n }; });
  }
  // plan for a box of qtyIn cutter pieces, goodCut of them good. Returns null when there is no lot to give.
  // { lots: [{ lotNumber, machine, pieces }], moves: { key: newPos } } (moves are applied after the box is saved)
  function lotPiecesForBox(qtyIn, goodCut) {
    var blocks = liveBlocks(), mach = [];
    blocks.forEach(function (L) {
      var byM = {};
      (L.lots || []).forEach(function (l) {
        if (!l || !l.lotNumber) return;
        var m = l.machine || (UNIT_MACHINES.length === 1 ? UNIT_MACHINES[0] : '');
        (byM[m] = byM[m] || []).push(l);
      });
      Object.keys(byM).forEach(function (m) {
        var k = L.runId + '|' + m, c = (L.cycles || []).filter(function (x) { return x && x.machine === m; })[0];
        var base = S.lotBase && S.lotBase[k], made = null;
        if (c && c.total != null && base != null && num(c.pc) > 0) made = Math.max(0, (Number(c.total) - base) * num(c.pc));
        mach.push({ k: k, m: m, lots: byM[m], made: made, pos: num(S.lotPos && S.lotPos[k]) });
      });
    });
    if (!mach.length || !(qtyIn > 0)) return null;
    // weight: pieces each machine made since its last box (all unknown -> equal)
    var known = mach.every(function (x) { return x.made != null; });
    mach.forEach(function (x) { x.w = known ? Math.max(0, x.made - x.pos) : 1; });
    var share = splitWhole(qtyIn, mach);
    var take = {}, moves = {};
    share.forEach(function (o) {
      var x = o.x, from = x.pos, n = o.n, at = 0;
      moves[x.k] = from + n;
      x.lots.forEach(function (l, i) {
        var size = i === x.lots.length - 1 ? Infinity : num(l.pieces);    // newest lot is open: no end
        var a = Math.max(from, at), b = Math.min(from + n, at + size);
        if (b > a) { var key = x.m + '|' + l.lotNumber; take[key] = (take[key] || 0) + (b - a); }
        at += size;
      });
    });
    var parts = Object.keys(take).map(function (key) { var i = key.indexOf('|'); return { machine: key.slice(0, i), lotNumber: key.slice(i + 1), w: take[key] }; });
    if (!parts.length) return null;
    var good = splitWhole(Math.max(0, goodCut), parts);
    return { lots: good.map(function (g) { return { lotNumber: g.x.lotNumber, machine: g.x.machine || null, pieces: g.n }; }), moves: moves };
  }
  function snapshot() {
    return {
      runId: S.runId, 背番号: S.背番号, 品番: S.品番, モデル: S.モデル, workers: S.workers, timeStart: S.timeStart, date: S.date,
      received: receivedInfo().qty, good: goodQty(), hold: holdQty(), ngTotal: ngTotal(), defects: defectsPayload(), corrections: correctionsPayload(),
      boxes: (S.boxes || []).filter(function (b) { return b.boxId; }).map(function (b) { return { boxId: b.boxId, qty: b.qty, partial: !!b.partial, layout: b.layout }; }),
      spare: S.keptStock || 0, carriedUnboxed: num(S.carriedUnboxed),
      lots: lotNumbers(), comment: S.comment,
      dcpSpare: dcpSpareTaken(),
      lanes: MULTI ? laneList().map(function (x) { return { unit: x.u, runId: x.l.runId }; }) : []
    };
  }
  // the cutter's spare we took: waiting for our next label (printed false) or in a printed box -> DCP shows 「→ 検査」
  function dcpSpareTaken() {
    var out = [];
    (S.spare || []).forEach(function (x) { if (x && x.fromDcp) out.push({ id: x.fromDcp, boxId: null, printed: false }); });
    (S.boxes || []).forEach(function (b) { (b.spare || []).forEach(function (x) { if (x && x.fromDcp) out.push({ id: x.fromDcp, boxId: b.boxId || null, printed: true }); }); });
    return out;
  }
  // spare added on the cutter tablet (live.spare): it goes into OUR next label, like spare added here. Removed on DCP
  // before it went into one of our labels -> removed here too. Each id is taken once (S.dcpSpareSeen).
  function syncDcpSpare(L) {
    var list;
    if (MULTI) {
      // every lane's cutter spare at once (removing one lane's spare must not drop another lane's)
      if (!S.sessionId) return;
      list = [];
      laneList().forEach(function (x) { var P = view.parts[x.u], LL = P && P.live; if (LL && LL.runId === x.l.runId && Array.isArray(LL.spare)) list = list.concat(LL.spare); });
    } else {
      if (!S.sessionId || !L || !S.runId || L.runId !== S.runId) return;
      list = Array.isArray(L.spare) ? L.spare : [];
    }
    var ids = {}, added = 0, changed = false;
    if (!Array.isArray(S.dcpSpareSeen)) S.dcpSpareSeen = [];
    list.forEach(function (x) {
      if (!x || !x.id) return;
      ids[x.id] = true;
      if (S.dcpSpareSeen.indexOf(x.id) >= 0) return;
      S.dcpSpareSeen.push(x.id);
      S.spare = (S.spare || []).concat([{ lotNumber: String(x.lotNumber || '').slice(0, 60), sourceBoxId: x.sourceBoxId || null, qty: num(x.pieces), prodDate: x.prodDate || null,
        at: x.at || new Date().toISOString(), fromDcp: x.id, worker: x.worker || '' }]);
      added += num(x.pieces); changed = true;
    });
    if (!_printBusy) {
      var before = (S.spare || []).length;
      S.spare = (S.spare || []).filter(function (x) { return !x.fromDcp || ids[x.fromDcp]; });
      if (S.spare.length !== before) changed = true;
    }
    if (!changed) return;
    save(); scheduleHeartbeat();
    if (added) toast(t('spareFromDcpToast', added), 5000);
  }

  /* ---------------- product (masterDB) + defect list ---------------- */
  async function loadProduct(seb) {
    try {
      var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 背番号: seb } });
      var doc = Array.isArray(r.body) ? r.body[0] : null;
      if (doc && S.背番号 === seb) {
        S.品番 = S.品番 || doc.品番 || ''; S.モデル = doc.モデル || ''; S.収容数 = num(doc.収容数); S.productName = doc.品名 || doc.製品名 || '';
        S.label = { RL: doc['R/L'] || '', 材料: doc.材料 || '', 色: doc.色 || '', SRS: doc.SRS || '', labelTemplate: doc.labelTemplate || '' };
        S.imageURL = doc.imageURL || '';
        save(); render();
      }
    } catch (e) { console.warn('[OZE kensa] product lookup failed', e); }
  }
  async function loadDefects() {
    if (!S.背番号 || defectListFor === S.背番号) return;
    var seb = S.背番号;
    try {
      // 背番号 / 品番 too, so a 品番 with its own 不良管理 setting gets that list
      var r = await api('GET', '/resolvedDefectList?process=kensaDB&背番号=' + encodeURIComponent(seb) +
        (S.モデル ? '&model=' + encodeURIComponent(S.モデル) : '') + (S.品番 ? '&品番=' + encodeURIComponent(S.品番) : ''));
      if (!r.ok || !Array.isArray(r.body.items)) throw new Error('HTTP ' + r.status);
      if (S.背番号 !== seb) return;
      defectList = r.body.items.map(function (d) { return { id: String(d.id), jp: d.jp || d.id, en: d.en || d.jp || d.id, pt: d.pt || '' }; });
      defectListFor = seb; defectListFailed = false;
      // keep the names of what is counted, so a reload without the list still submits names
      S._defectNames = {}; defectList.forEach(function (d) { S._defectNames[d.id] = { jp: d.jp, en: d.en, pt: d.pt }; }); save();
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
    if (NOLINK) { view.live = null; view.ended = null; view.kensa = v.kensa || null; view.handover = null; render(); return; }   // solo / sai: no cutter link
    view.live = v.live || null; view.ended = v.ended || null; view.kensa = v.kensa || null; view.handover = v.handover || null;
    // when the DCP tablet last sent (server stamps): a press kensa warns once it is quiet
    view.liveAt = view.live ? Date.now() - Math.max(0, num(v.serverNow) && num(view.live.at) ? num(v.serverNow) - num(view.live.at) : 0) : 0;
    // locked because the cutter's tablet holds the kensa: it gave the run back (or no longer holds it) -> continue here
    if (phase === 'locked' && (lockKind === 'handover' || lockKind === 'dcp') && !v.kensa && !BOXMODE &&
        (v.handback || (lockKind === 'dcp' && !v.handover))) {
      var lk = lockKind; lockKind = '';
      if (lk === 'handover') { clearRun(true); S.sessionId = ''; save(); }
      startSession(false);
      return;
    }
    if (!view.live) mcSync();
    // our session closed elsewhere (handover): the heartbeat answers 409 closed -> lock screen; ask now instead of in 20 s
    if (phase === 'main' && S.sessionId && v.kensa && v.kensa.sessionId !== S.sessionId) heartbeat();
    if (phase === 'main' && S.sessionId && !v.kensa && v.handover) heartbeat();
    if (BOXMODE) { render(); return; }      // solo / sai: no cutter link
    if (MULTI) { applyParts(v); return; }
    var L = view.live;
    // nothing left of the old run (all of it submitted, no defects, no labels): just follow the cutter to its next run
    if (phase === 'main' && L && S.runId && L.runId && L.runId !== S.runId && ngTotal() === 0 && !(S.boxes || []).length && receivedInfo().qty === 0) {
      S.runId = ''; S.lastLive = null; S.finalPress = null; mcSync();
      if (S.背番号 !== L.背番号) { S.背番号 = ''; S.品番 = ''; S.label = null; defectList = []; defectListFor = ''; }
    }
    if (phase === 'main' && L) {
      // adopt the cutter's run, unless we already count another product
      // press: never another product's run once something is done here (the 背番号 may come from a kanban scan)
      if (!S.runId && L.runId && (!S.背番号 || S.背番号 === L.背番号 || (PRESS ? nothingDone() : ngTotal() === 0))) S.runId = L.runId;
      var ours = S.runId ? L.runId === S.runId : (!S.背番号 || S.背番号 === L.背番号);
      if (ours) {
        var had = manualActive();
        S.lastLive = L; noteCycles(L); mcSync(); setProduct(L.背番号, L.品番); syncDcpSpare(L);
        if (L.at && v.serverNow) {
          var at = Date.now() - Math.max(0, v.serverNow - L.at);
          if (at > num(S.dcpAt)) S.dcpAt = at;
        }
        if (had && !manualActive()) toast(t('dcpBack'), 5000);
      }
      save();
    }
    // press: material lots of every DCP run of OUR product (its next run of the same 背番号 too); the last ones go on the labels
    if (PRESS && phase === 'main' && L && S.背番号 && L.背番号 === S.背番号) {
      var ln = (L.lots || []).map(function (l) { return l && l.lotNumber; }).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
      var chg = false;
      if (ln.length && JSON.stringify(ln) !== JSON.stringify(S.pressLots || [])) { S.pressLots = ln; chg = true; }
      ln.forEach(function (x) { S.pressLotsAll = S.pressLotsAll || []; if (S.pressLotsAll.indexOf(x) < 0) { S.pressLotsAll.push(x); chg = true; } });
      if (L.runId && (S.pressRuns || []).indexOf(L.runId) < 0) { S.pressRuns = (S.pressRuns || []).concat([L.runId]).slice(-20); chg = true; }
      if (chg) save();
    }
    // the cutter's run was reset before anything happened here (e.g. DCP reloaded mid-scan and starts again at Step 1):
    // release the product and wait for the cutter again. With work done here it stays (banner: the cutter reset).
    if (phase === 'main' && !L && cutterReset() && ngTotal() === 0 && !(S.boxes || []).length && !(S.photos || []).length &&
        !(S.spare || []).length && receivedInfo().qty === 0) {
      S.runId = ''; S.lastLive = null; S.finalPress = null; mcSync();
      S.背番号 = ''; S.品番 = ''; S.モデル = ''; S.label = null; defectList = []; defectListFor = '';
      save(); scheduleHeartbeat();
    }
    if (phase === 'main' && S.runId) fetchTaken(false);
    // our run is over (DCP submitted / reset, maybe already on its next item): its submitted press record has the final count.
    // Until it is found (and after) nothing of DCP's next run is counted here: that run is followed only after this one is submitted.
    if (phase === 'main' && S.runId && !S.finalPress && !cutterReset() && (!L || (L.runId && L.runId !== S.runId))) fetchFinalPress(cutterSaidSubmit() && Date.now() - _fpLast > 5000);   // a reset run has no press record
    render();
  }
  /* ---------------- MULTI: one lane per cutter tablet ---------------- */
  // a cutter tablet counts here when at least one of its machines is ticked
  function unitIn(big, small) { var b = String(big || '').split(','), sm = String(small || '').split(',').filter(Boolean); return sm.some(function (m) { return b.indexOf(m) >= 0; }); }
  function laneList() {
    var out = [], L = S.lanes || {};
    Object.keys(L).sort().forEach(function (u) { if (L[u] && L[u].runId) out.push({ u: u, l: L[u] }); });
    return out;
  }
  function laneLiveOurs(u, l) { var P = view.parts[u], LL = P && P.live; return !!(LL && LL.runId && LL.runId === l.runId); }
  function laneReset(u, l) { var P = view.parts[u], e = P && P.ended; return !!(e && e.reason === 'reset' && l.runId && e.runId === l.runId && !laneLiveOurs(u, l)); }
  function laneSaidSubmit(u, l) { var P = view.parts[u], e = P && P.ended; return !!(e && e.reason === 'submit' && l.runId && e.runId === l.runId); }
  function laneOff(l) { var srv = l.taken && l.taken.runId === l.runId ? num(l.taken.qty) : 0; return Math.max(num(runOffsets()[l.runId]), srv); }
  function laneRecv(u, l) {
    var off = laneOff(l), m = mcl[u];
    if (l.finalPress && l.finalPress.total != null) return { qty: Math.max(0, l.finalPress.total - off), whole: num(l.finalPress.total), src: 'final' };
    if (l.lastLive && l.lastLive.source === 'listener' && m && m.extra > 0 && mcBasisLane(u)) { var w = num(l.lastLive.good) + m.extra; return { qty: Math.max(0, w - off), whole: w, src: 'machine' }; }
    if (l.lastLive && l.lastLive.source !== 'none') return { qty: Math.max(0, num(l.lastLive.good) - off), whole: num(l.lastLive.good), src: l.lastLive.source === 'manual' ? 'dcp' : 'live' };
    return { qty: 0, whole: off, src: 'wait' };
  }
  function multiReceived() {
    var lanes = laneList().map(function (x) { var r = laneRecv(x.u, x.l); r.u = x.u; r.l = x.l; return r; });
    var qty = 0, whole = 0;
    lanes.forEach(function (r) { qty += r.qty; whole += r.whole; });
    if (manualActive()) {
      // a leader's total (DCP silent): split over the lanes by what each counted so far (else all on the first)
      var mq = num(S.manualRecv.qty), base = lanes.reduce(function (n, r) { return n + r.qty; }, 0);
      var shares = splitBy(mq, lanes.map(function (r) { return base ? r.qty : 1; }));
      lanes.forEach(function (r, i) { r.qty = shares[i]; r.src = 'leader'; });
      return { qty: mq, whole: mq + (whole - qty), src: 'leader', lanes: lanes };
    }
    var srcs = lanes.map(function (r) { return r.src; }).filter(function (x) { return x !== 'wait'; });
    var src = !srcs.length ? 'wait' : srcs.every(function (x) { return x === 'final'; }) ? 'final' : srcs.indexOf('machine') >= 0 ? 'machine' : srcs.indexOf('live') >= 0 ? 'live' : srcs.indexOf('dcp') >= 0 ? 'dcp' : 'final';
    return { qty: qty, whole: whole, src: src, lanes: lanes };
  }
  // n split by weights, whole numbers (largest remainder); no weight -> all on the first
  function splitBy(n, weights) {
    var tot = weights.reduce(function (a, w) { return a + Math.max(0, w); }, 0), out = weights.map(function () { return 0; });
    if (!weights.length) return out;
    if (!tot) { out[0] = n; return out; }
    var rem = [], used = 0;
    weights.forEach(function (w, i) { var ex = n * Math.max(0, w) / tot; out[i] = Math.floor(ex); used += out[i]; rem.push({ i: i, r: ex - out[i] }); });
    rem.sort(function (a, b) { return b.r - a.r || a.i - b.i; });
    for (var k = 0; k < n - used; k++) out[rem[k % rem.length].i]++;
    return out;
  }
  function lanePending(u, l, r) {
    if (l.finalPress || laneReset(u, l)) return false;
    return dcpSilent() || r.src === 'leader' || r.src === 'machine' || !laneLiveOurs(u, l);
  }
  function nothingDone() { return ngTotal() === 0 && !(S.boxes || []).length && !(S.photos || []).length && !(S.spare || []).length && receivedInfo().qty === 0 && !hasTaken(); }
  function applyParts(v) {
    var parts = {};
    (v.parts || []).forEach(function (p) { if (p && p.unit && unitIn(UNIT, p.unit)) parts[p.unit] = p; });   // ticked machines only
    view.parts = parts; view.mismatch = {}; view.next = {};
    if (phase !== 'main') { render(); return; }
    if (!S.lanes || typeof S.lanes !== 'object') S.lanes = {};
    Object.keys(parts).sort().forEach(function (u) {
      var P = parts[u], L = P.live, l = S.lanes[u];
      if (L && L.runId) {
        // the lane's old run left nothing here: follow its next run
        if (l && l.runId && l.runId !== L.runId && laneRecv(u, l).qty === 0 && !laneOff(l)) { delete S.lanes[u]; l = null; mclReset(u); }
        if (!l || !l.runId) {
          if (S.背番号 && L.背番号 && L.背番号 !== S.背番号) {
            if (nothingDone()) { S.lanes = {}; S.背番号 = ''; S.品番 = ''; S.label = null; defectList = []; defectListFor = ''; }
            else { view.mismatch[u] = L.背番号; return; }
          }
          S.lanes[u] = l = { runId: L.runId, lastLive: null, finalPress: null, taken: null, dcpAt: 0 };
          scheduleHeartbeat();               // the covered DCP learns our run on it (spare marks) without waiting 20 s
        }
        if (l.runId === L.runId) {
          l.lastLive = L; noteCycles(L); mclSync(u); setProduct(L.背番号, L.品番);
          if (L.at && v.serverNow) { var at = Date.now() - Math.max(0, v.serverNow - L.at); if (at > num(l.dcpAt)) l.dcpAt = at; }
        } else view.next[u] = L.背番号 || '?';
      }
      // the lane's run was reset before anything was taken from it: drop it
      if (l && l.runId && !laneLiveOurs(u, l) && laneReset(u, l) && laneRecv(u, l).qty === 0 && !laneOff(l)) { delete S.lanes[u]; mclReset(u); }
    });
    if (!laneList().length && S.背番号 && nothingDone() && Object.keys(parts).every(function (u) { return !parts[u].live; })) {
      S.背番号 = ''; S.品番 = ''; S.モデル = ''; S.label = null; defectList = []; defectListFor = '';
    }
    // DCP silent = the quietest lane still cutting for us
    var had = manualActive(), act = laneList().filter(function (x) { return !x.l.finalPress; });
    S.dcpAt = act.length ? Math.min.apply(null, act.map(function (x) { return num(x.l.dcpAt); })) : num(S.dcpAt);
    if (had && !manualActive()) toast(t('dcpBack'), 5000);
    syncDcpSpare(null);
    save();
    laneList().forEach(function (x) {
      fetchTakenLane(x.u, false);
      if (!x.l.finalPress && !laneReset(x.u, x.l) && !laneLiveOurs(x.u, x.l)) fetchFinalPressLane(x.u, laneSaidSubmit(x.u, x.l) && Date.now() - num(_fpLane[x.u]) > 5000);
    });
    render();
  }
  var _takenLaneBusy = {};
  async function fetchTakenLane(u, force) {
    var l = S.lanes[u]; if (!l || !l.runId || _takenLaneBusy[u] === l.runId || (!force && l.taken && l.taken.runId === l.runId)) return;
    var rid = l.runId; _takenLaneBusy[u] = rid;
    try {
      var r = await api('GET', '/api/oze-kensa/run-taken?factory=' + encodeURIComponent(FACTORY) + '&runId=' + encodeURIComponent(rid), undefined, 10000);
      var l2 = S.lanes[u];
      if (r.ok && l2 && l2.runId === rid) {
        var byId = {};
        (r.body.defects || []).forEach(function (d) {
          if (!d || !d.id || !num(d.count)) return;
          byId[d.id] = num(d.count); S._defectNames = S._defectNames || {};
          if (!S._defectNames[d.id]) S._defectNames[d.id] = { jp: d.jp, en: d.en };
        });
        l2.taken = { runId: rid, qty: num(r.body.qty), ng: num(r.body.ng), byId: byId };
        save(); render(); scheduleHeartbeat();
      }
    } catch (e) { }
    _takenLaneBusy[u] = '';
  }
  var _fpLane = {}, _fpLaneBusy = {};
  async function fetchFinalPressLane(u, force) {
    var l = S.lanes[u]; if (!l || !l.runId || _fpLaneBusy[u] || (!force && Date.now() - num(_fpLane[u]) < 30000)) return;
    _fpLaneBusy[u] = true; _fpLane[u] = Date.now();
    var rid = l.runId;
    try {
      var r = await api('POST', '/queries', { dbName: 'submittedDB', collectionName: 'pressDB', query: { Run_ID: rid } });
      var doc = Array.isArray(r.body) ? r.body[0] : null, l2 = S.lanes[u];
      if (doc && l2 && l2.runId === rid) {
        l2.finalPress = { id: String(doc._id || ''), total: num(doc.Total), ng: num(doc.Total_NG), pieces: num(doc.Process_Quantity) };
        save(); render(); scheduleHeartbeat();
      }
    } catch (e) { console.warn('[OZE kensa] press record lookup failed', e); }
    _fpLaneBusy[u] = false;
  }
  // count-on from the miniPCs while a lane's DCP tablet sleeps (same rules as one cutter, per lane)
  var mcl = {};
  function mclReset(u) { mcl[u] = { key: '', extra: 0, aheadSince: 0, busy: false, checkedAt: 0 }; }
  function mcBasisLane(u) {
    var l = S.lanes[u], P = view.parts[u], V = P && P.live, L = l && l.lastLive;
    if (!V || !L || V.runId !== L.runId) return null;
    return L.source === 'listener' && Array.isArray(L.cycles) && L.cycles.length ? L.cycles : null;
  }
  function mclSync(u) {
    if (!mcl[u]) mclReset(u);
    var b = mcBasisLane(u), key = b ? JSON.stringify(b) : '';
    if (key !== mcl[u].key) { mcl[u].key = key; mcl[u].extra = 0; mcl[u].aheadSince = 0; mcl[u].checkedAt = 0; }
  }
  async function mcPollMulti() {
    if (NOLINK || phase !== 'main') return;
    var lanes = laneList();
    for (var i = 0; i < lanes.length; i++) {
      var u = lanes[i].u, l = lanes[i].l;
      mclSync(u);
      var m = mcl[u], b = mcBasisLane(u);
      if (m.busy) continue;
      if (l.finalPress || !b) { if (m.extra) { m.extra = 0; render(); } m.aheadSince = 0; continue; }
      m.busy = true;
      try {
        var key = m.key, totals = await Promise.all(b.map(mcReadTotal));
        if (key !== m.key) continue;
        var extra = 0;
        b.forEach(function (c, k) { var d = totals[k] == null ? 0 : totals[k] - c.total; if (d > 0) extra += d * c.pc; });
        if (!extra) m.aheadSince = 0; else if (!m.aheadSince) m.aheadSince = Date.now();
        var use = extra && Date.now() - m.aheadSince >= MC_WAIT_MS ? extra : 0;
        if (use && Date.now() - m.checkedAt > 15000) {
          await poll(); mclSync(u);
          if (key !== m.key || !mcBasisLane(u)) continue;
          m.checkedAt = Date.now();
        }
        if (use !== m.extra) { m.extra = use; save(); render(); scheduleHeartbeat(); }
      } finally { m.busy = false; }
    }
  }
  // the machine picker (session start): the link's machines, live ones pre-ticked; any 1-4 of them
  async function pickMachines() {
    var parts = [];
    try {
      var r = await api('GET', '/api/oze-kensa/unit?factory=' + encodeURIComponent(FACTORY) + '&machines=' + encodeURIComponent(LINK_UNIT) + '&parts=1', undefined, 8000);
      if (r.ok && Array.isArray(r.body.parts)) parts = r.body.parts.filter(function (p) { return p && p.unit && unitIn(LINK_UNIT, p.unit); });
    } catch (e) { }
    var liveOf = {};
    parts.forEach(function (p) { if (p.live && p.live.runId) p.unit.split(',').forEach(function (m) { liveOf[m] = p; }); });
    var pre = {};
    if (Object.keys(liveOf).length) Object.keys(liveOf).forEach(function (m) { pre[m] = true; });
    else ((S.sel && S.sel.length ? S.sel : LINK_MACHINES)).forEach(function (m) { pre[m] = true; });
    var sel = Object.keys(pre);
    var partner = function (m) { return [m]; };   // any 1-4 machines
    // built from the current ticks every time the picker (re)opens, with its tap handler
    var pickerHtml = function () {
      return '<div style="margin-bottom:10px">' + esc(t('mpText')) + '</div><div id="mpGrid" style="display:grid;grid-template-columns:1fr 1fr;gap:10px">' +
        LINK_MACHINES.map(function (m) {
          var p = liveOf[m], on = sel.indexOf(m) >= 0;
          return '<button type="button" class="btn mp-btn' + (on ? ' primary' : ' ghost') + '" data-m="' + esc(m) + '" style="padding:14px 10px;text-align:left;line-height:1.3">' +
            '<b style="font-size:1.15rem">' + esc(m) + '</b><br><small>' + esc(p ? t('mpRunning', p.live.背番号 || '') : t('mpIdle')) + '</small></button>';
        }).join('') + '</div>';
    };
    // tap handler on the pop-up body (always there), set before it opens: no gap where a tap is lost
    var onTap = function (ev) {
      var bt = ev.target.closest('[data-m]'), g = $('mpGrid'); if (!bt || !g) return;
      var m = bt.getAttribute('data-m'), on = sel.indexOf(m) < 0;
      partner(m).forEach(function (x) { var i = sel.indexOf(x); if (on && i < 0) sel.push(x); if (!on && i >= 0) sel.splice(i, 1); });
      g.querySelectorAll('[data-m]').forEach(function (el) { var y = sel.indexOf(el.getAttribute('data-m')) >= 0; el.classList.toggle('primary', y); el.classList.toggle('ghost', !y); });
    };
    while (true) {
      $('mdlBody').onclick = onTap;
      var ok = await modal(t('mpTitle'), pickerHtml(), [{ label: t('mpOk'), kind: 'primary', value: true }, { label: t('mpSolo'), value: 'solo' },
        { label: t('cancel'), value: false }]);
      $('mdlBody').onclick = null;
      if (!ok) return null;
      if (ok === 'solo') return 'solo';
      if (!sel.length) { toast(t('mpNeed'), 3000); continue; }
      // one 背番号 per kensa: the ticked machines' cutters must all be on the same product
      var sebs = {};
      parts.forEach(function (p) { if (p.live && p.live.背番号 && p.unit.split(',').some(function (m) { return sel.indexOf(m) >= 0; })) sebs[p.live.背番号] = (sebs[p.live.背番号] || []).concat([p.unit]); });
      if (Object.keys(sebs).length > 1) {
        await modal(t('mpTitle'), esc(t('mpMixed', Object.keys(sebs).map(function (k) { return sebs[k].join(' / ') + ' = ' + k; }).join('、'))), [{ label: t('back'), kind: 'primary', value: true }]);
        continue;
      }
      break;
    }
    var out = [];
    sel.forEach(function (m) { partner(m).forEach(function (x) { if (out.indexOf(x) < 0) out.push(x); }); });
    return out.sort();
  }

  // the cutter ended our run with Reset (no press record), not Submit
  function cutterReset() { var e = view.ended; return !!(e && e.reason === 'reset' && S.runId && e.runId === S.runId); }
  // the cutter says it submitted our run (still only a claim: the press record with our Run_ID is the proof, S.finalPress)
  function cutterSaidSubmit() { var e = view.ended; return !!(e && e.reason === 'submit' && S.runId && e.runId === S.runId); }
  function applyMachineState(msg) {
    if (NOLINK) return;
    (msg.machines || []).forEach(function (m) {
      var id = String(m.equipment || '').toUpperCase();
      if (UNIT_MACHINES.indexOf(id) >= 0) view.machineSeb[id] = { seb: m.sebanggo || '', hinban: m.hinban || '', mode: m.mode || '' };
    });
    // (no product from the machine state any more: the cutter's scan may not be finished; kensa follows DCP's live run only)
    if (false && phase === 'main' && !view.live && !S.背番号) {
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
      var r = await api('GET', '/api/oze-kensa/unit?factory=' + encodeURIComponent(FACTORY) + '&machines=' + encodeURIComponent(UNIT) + (MULTI ? '&parts=1' : ''), undefined, 10000);
      setLink(r.ok);
      if (r.ok) applyView(r.body);
    } catch (e) { setLink(false); }
  }
  // the cutter's submitted press record of our run gives the final numbers (needs Run_ID in pressDB, P4)
  var _fpBusy = false, _fpLast = 0;
  async function fetchFinalPress(force) {
    if (_fpBusy || !S.runId || (!force && Date.now() - _fpLast < 30000)) return; _fpBusy = true; _fpLast = Date.now();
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
    if ($('sidebar').classList.contains('open')) renderSidebar();
  }
  async function startSession(takeOver, force) {
    if (!S.sessionId) { S.sessionId = uid('ksi'); save(); }
    try {
      var r = await api('POST', '/api/oze-kensa/session', {
        action: 'start', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, workers: S.workers, snapshot: snapshot(), takeOver: !!takeOver, force: !!force,
        multi: MULTI, linkMachines: MULTI ? LINK_UNIT : undefined, kind: MODE
      });
      setLink(true);
      if (r.status === 201 || r.status === 200) {
        lockKind = '';
        if (!S.sessionAt) S.sessionAt = Date.now();
        if (r.body.adoptedSessionId) adoptSession(r.body);
        if (r.body.handbackForYou) applyHandback(r.body.handbackForYou);
        if (r.body.kensa) S.needsSai = !SAI && !!r.body.kensa.needsSai;   // sai always prints the final label
        save(); showMain(); applyView(r.body); startHeartbeat(); return;
      }
      if (r.status === 409 && r.body.closed) return showClosed(r.body);
      if (r.status === 409 && r.body.conflict === 'active') return showBusy(r.body.session);
      if (r.status === 409 && r.body.conflict === 'dcp') return showDcpHold();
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
    if (s.carriedUnboxed) S.carriedUnboxed = num(s.carriedUnboxed);
    if (s.背番号) { S.背番号 = s.背番号; S.品番 = s.品番 || ''; S.モデル = s.モデル || ''; defectListFor = ''; loadProduct(S.背番号).then(loadDefects); }
    S.defects = {}; S._defectNames = {};
    (s.defects || []).forEach(function (d) { S.defects[d.id] = num(d.count); S._defectNames[d.id] = { jp: d.jp, en: d.en, pt: d.pt || ((S._defectNames[d.id] || {}).pt) || '' }; });
    (s.corrections || []).forEach(function (d) { S.defects[d.id] = -num(d.count); S._defectNames[d.id] = S._defectNames[d.id] || { jp: d.jp, en: d.en }; });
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
  // scrLock = full screen (tabs hidden); scrWorker / scrMain = the tabs (inspector tab / work tabs)
  function show(id) {
    $('scrLock').classList.toggle('show', id === 'scrLock');
    $('tabBar').classList.toggle('hide', id === 'scrLock');
    $('tabView').classList.toggle('hide', id === 'scrLock');
    if (id === 'scrWorker') curTab = 'worker';
    if (id === 'scrMain' && curTab === 'worker') curTab = defaultTab();
    renderTabs();
  }
  function showMain() { phase = 'main'; show('scrMain'); render(); }

  /* ---------------- progressive tabs ---------------- */
  // inline: 検査者 → 検査 → ラベル → 提出;  solo / sai: 検査者 → 箱 → 検査 → ラベル → 提出
  var TABS = NOLINK ? ['worker', 'box', 'kensa', 'progress', 'label', 'images', 'submit'] : ['worker', 'kensa', 'label', 'images', 'submit'];
  var curTab = 'worker';
  function defaultTab() { return BOXMODE ? (S.box ? 'kensa' : 'box') : SOLO ? (S.背番号 ? 'kensa' : 'box') : 'kensa'; }
  // why a tab is locked (text key), '' = open
  function tabLock(id) {
    if (id === 'worker') return '';
    if (phase !== 'main') return 'lockWorker';
    if (BOXMODE) return (id === 'kensa' || id === 'label') && !S.box ? 'lockBox' : '';
    if (SOLO) return id !== 'box' && !S.背番号 ? 'lockScan' : '';
    // inline: nothing to label, photograph or submit until the cutter (DCP) tells the product; 検査 shows the waiting card.
    // (The inspector tab stays open: 検査者を変更 / leaving the machine work from there.)
    return (id === 'label' || id === 'images' || id === 'submit') && !S.背番号 ? 'lockProduct' : '';
  }
  function tabDone(id) {
    if (phase !== 'main') return false;
    if (id === 'worker') return S.workers.length > 0;
    if (id === 'box') return SOLO ? !!S.背番号 : !!S.box;
    if (id === 'progress') return SOLO && soloTotal() > 0;
    if (id === 'label') return S.boxes.length > 0;
    if (id === 'images') return S.photos.length > 0;
    return false;
  }
  function goTab(id, fromUser) {
    if (TABS.indexOf(id) < 0) return false;
    var why = tabLock(id);
    if (why) { if (fromUser) toast(t(why), 3000); return false; }
    curTab = id; renderTabs();
    return true;
  }
  function renderTabs() {
    var bar = $('tabBar'); if (!bar) return;
    // the open tab got locked (box finished / dropped, inspector step): move to the first sensible open one
    if (tabLock(curTab)) curTab = phase === 'main' ? defaultTab() : 'worker';
    if (tabLock(curTab)) curTab = 'worker';
    var idx = Math.max(0, TABS.indexOf(curTab)), act = null;
    bar.querySelectorAll('.tab-btn').forEach(function (b) {
      var id = b.getAttribute('data-tab');
      b.classList.toggle('active', id === curTab);
      b.classList.toggle('locked', !!tabLock(id));
      b.classList.toggle('done', tabDone(id));
      if (id === curTab) act = b;
    });
    $('tabPanels').style.transform = 'translate3d(' + (-idx * 100 / TABS.length) + '%, 0, 0)';
    var ind = $('tabInd');
    if (act && act.offsetWidth) { ind.style.left = act.offsetLeft + 'px'; ind.style.width = act.offsetWidth + 'px'; }
    [['tbWorker', 'tabWorker'], ['tbBox', SOLO ? 'tabProduct' : 'tabBox'], ['tbKensa', 'tabKensa'], ['tbProgress', 'tabProgress'], ['tbLabel', 'tabLabel'], ['tbImages', 'tabImages'], ['tbSubmit', 'tabSubmit']].forEach(function (p) {
      var el = $(p[0]); if (el) el.textContent = t(p[1]);
    });
  }
  // keep only this mode's tabs + panels, size the sliding strip
  function setupTabs() {
    document.querySelectorAll('[data-modes="box"]').forEach(function (el) { if (!NOLINK) el.style.display = 'none'; });   // hidden, not removed: wire() still binds its buttons
    var n = TABS.length;
    $('tabPanels').style.width = (n * 100) + '%';
    document.querySelectorAll('.tab-panel').forEach(function (p) { p.style.flex = '0 0 ' + (100 / n) + '%'; p.style.width = (100 / n) + '%'; });
    $('tabBar').querySelectorAll('.tab-btn').forEach(function (b) {
      b.onclick = function () {
        var id = b.getAttribute('data-tab');
        if (id === 'worker' && phase === 'main') return changeWorker();
        goTab(id, true);
      };
    });
    window.addEventListener('resize', renderTabs);
    // the strip only moves by transform: if the browser scrolls the viewport itself (focus / scrollIntoView on another tab), undo it
    $('tabView').addEventListener('scroll', function () { if (this.scrollLeft || this.scrollTop) { this.scrollLeft = 0; this.scrollTop = 0; } });
  }
  function changeWorker() { if (ngTotal() > 0 || S.boxes.length) return toast(t('changeBlocked'), 4500); showWorkerStep(); }

  // line icons for the lock screen (no emojis: same stroke style as the tab icons)
  var LOCK_ICONS = {
    lock: '<path d="M7 11V8a5 5 0 0 1 10 0v3"/><rect x="5" y="11" width="14" height="10" rx="2"/>',
    alert: '<path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4"/><path d="M12 17.5v.01"/>',
    block: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
    pause: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
    handover: '<path d="M3 12h13"/><path d="m12 7 5 5-5 5"/><path d="M21 5v14"/>'
  };
  var lockKind = '';
  function lockScreen(icon, title, text, buttons) {
    phase = 'locked'; show('scrLock'); lockKind = '';
    clearInterval(hbTimer); clearInterval(pollTimer);
    $('lkIcon').innerHTML = LOCK_ICONS[icon] ? '<svg viewBox="0 0 24 24">' + LOCK_ICONS[icon] + '</svg>' : ''; $('lkTitle').textContent = title; $('lkText').textContent = text;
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
      lockScreen('handover', t('lockedTitle'), t('lockedText', at), [{ label: t('startNew'), kind: 'primary', onClick: restart }]);
      lockKind = 'handover';        // DCP's 「検査タブレットに戻す」 wakes this screen (applyView)
    } else {
      lockScreen('lock', t('closedTitle'), t('closedText', body.status || '?'), [{ label: t('startNew'), kind: 'primary', onClick: restart }]);
    }
  }
  // the cutter's tablet inspects this run (handed over): wait for 「検査タブレットに戻す」 there (applyView restarts us)
  function showDcpHold() {
    lockScreen('handover', t('dcpHoldTitle'), t('dcpHoldText'), [
      { label: t('retry'), kind: 'primary', onClick: function () { startSession(false); } },
      { label: t('startAnyway'), kind: 'ghost', onClick: function () { startSession(false, true); } }
    ]);
    lockKind = 'dcp';
    if (!sseSrc) startSse();
  }
  function showBusy(sess) {
    lockScreen('block', t('busyTitle'), t('busyText', (sess && sess.workers || []).join(', ') || '?'), [
      { label: t('retry'), kind: 'primary', onClick: function () { startSession(false); } },
      { label: t('changeWorker'), kind: 'ghost', onClick: function () { showWorkerStep(); } }
    ]);
  }
  function askTakeOver(sess) {
    var s = (sess && sess.snapshot) || {};
    lockScreen('pause', t('staleTitle'), t('staleText', (sess && sess.workers || []).join(', ') || '?', s.good || 0), [
      { label: t('continueIt'), kind: 'primary', onClick: function () { startSession(true); } },
      { label: t('retry'), kind: 'ghost', onClick: function () { startSession(false); } }
    ]);
  }

  /* ---------------- worker step (same flow + look as DCP interactive step 0) ---------------- */
  // confirm state (inspectors known: はい / 変更) or select state (one tap field per inspector, + add, 次へ);
  // names come from a picker modal with 最近使用 and すべての作業者 sections, 手動入力 and 閉じる.
  var allWorkers = [], pick = [], slotIdx = 0, wState = 'select';
  function recent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; } }
  function addRecent(names) {
    var r = names.concat(recent().filter(function (n) { return names.indexOf(n) < 0; })).slice(0, 8);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(r)); } catch (e) { }
  }
  function removeRecent(name) {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent().filter(function (n) { return n !== name; }))); } catch (e) { }
  }
  function isNewbie(name) { return allWorkers.some(function (w) { return w.name === name && w.needsSaiKensa; }); }
  async function loadWorkers() {
    if (allWorkers.length) return;
    try {
      var r = await api('GET', '/api/oze-kensa/workers?factory=' + encodeURIComponent(FACTORY));
      if (r.ok && Array.isArray(r.body)) allWorkers = r.body;
      setLink(r.ok);
    } catch (e) { setLink(false); }
  }
  async function showWorkerStep() {
    phase = 'worker'; show('scrWorker');
    pick = S.workers.length ? S.workers.slice() : [''];
    wState = S.workers.length ? 'confirm' : 'select';
    render();
    await loadWorkers();
    renderWorkers();
  }
  function renderWorkers() {
    $('wTitle').textContent = t('pickTitle');
    $('wConfirm').classList.toggle('show', wState === 'confirm');
    $('wSelect').classList.toggle('show', wState === 'select');
    $('wConfirmPre').textContent = t('confirmPre'); $('wConfirmPost').textContent = t('confirmPost');
    $('wCurrent').textContent = S.workers.join('\n');
    $('wChange').textContent = t('changeBtn'); $('wYes').textContent = t('yes');
    $('wLead').textContent = t('pickLead'); $('wAddText').textContent = t('addWorker'); $('wStart').textContent = t('start');
    if (!pick.length) pick = [''];
    var box = $('wSlots'); box.innerHTML = '';
    pick.forEach(function (name, i) {
      var row = document.createElement('div'); row.className = 'wslot';
      var f = document.createElement('button'); f.type = 'button'; f.className = 'tap-field' + (name ? '' : ' empty');
      f.innerHTML = name ? esc(name) + (isNewbie(name) ? ' <span class="nb">' + esc(t('newbie')) + '</span>' : '') : esc(t('slotPh', i + 1));
      f.onclick = function () { openPicker(i); };
      row.appendChild(f);
      if (pick.length > 1) {
        var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'rm'; rm.textContent = '✕';
        rm.onclick = function () { pick.splice(i, 1); renderWorkers(); };
        row.appendChild(rm);
      }
      box.appendChild(row);
    });
    $('wAdd').style.display = pick.length >= MAX_WORKERS ? 'none' : '';
    if ($('wModal').classList.contains('show')) renderPicker();
  }
  function openPicker(i) {
    slotIdx = i; $('wManualRow').style.display = 'none'; $('wManualInput').value = '';
    $('wModal').classList.add('show'); renderPicker();
    loadWorkers().then(renderPicker);
  }
  function closePicker() { $('wModal').classList.remove('show'); }
  function choose(name) {
    name = String(name || '').trim(); if (!name) return;
    var dup = pick.some(function (n, j) { return j !== slotIdx && n && n.toLowerCase() === name.toLowerCase(); });
    if (dup) return toast(t('dupWorker', name), 3000);
    pick[slotIdx] = name; closePicker(); renderWorkers();
  }
  function renderPicker() {
    $('wPickTitle').textContent = t('pickModal'); $('wManualBtn').textContent = t('manualName'); $('wClose').textContent = t('close');
    $('wManualInput').placeholder = t('manualPh');
    var taken = pick.filter(function (n, j) { return n && j !== slotIdx; });
    var cell = function (name, withDelete) {
      var b = '<button type="button" class="worker-name-btn' + (taken.indexOf(name) >= 0 ? ' is-disabled-selected' : '') + '" data-name="' + esc(name) + '"><span>' + esc(name) + '</span>' +
        (isNewbie(name) ? '<span class="nb">' + esc(t('newbie')) + '</span>' : '') + '</button>';
      return '<div class="wcell">' + b + (withDelete ? '<button type="button" class="delete-recent-btn" data-del="' + esc(name) + '">×</button>' : '') + '</div>';
    };
    var names = allWorkers.map(function (w) { return w.name; }).sort(function (a, b) { return a.localeCompare(b, 'ja'); });
    var rec = recent().filter(function (n) { return !allWorkers.length || names.indexOf(n) >= 0; });
    var html = '';
    if (rec.length) html += '<div class="worker-section recent-section"><div class="worker-section-header">' + esc(t('recentHdr')) + '</div><div class="worker-names-grid">' + rec.map(function (n) { return cell(n, true); }).join('') + '</div></div>';
    html += '<div class="worker-section"><div class="worker-section-header">' + esc(t('allHdr')) + '</div><div class="worker-names-grid">' +
      (names.length ? names.map(function (n) { return cell(n, false); }).join('') : '<div class="muted-note">' + esc(allWorkers.length ? t('noWorkers') : '…') + '</div>') + '</div></div>';
    $('wNames').innerHTML = html;
  }
  async function confirmWorkers() {
    var names = pick.map(function (n) { return String(n || '').trim(); }).filter(Boolean);
    if (!names.length) return toast(t('needWorker'), 3000);
    pick = names;
    var changed = S.workers.join('|') !== pick.join('|');
    if (changed && S.sessionId) {
      // a session is tied to its inspectors (new-staff rule): end the old empty one, start a new one
      try { await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'inspector changed' }); } catch (e) { }
      S.sessionId = '';
    }
    S.workers = pick.slice(); addRecent(S.workers);
    S.needsSai = allWorkers.some(function (w) { return S.workers.indexOf(w.name) >= 0 && w.needsSaiKensa; });
    // MULTI: which of the link's machines are running (only before anything was inspected)
    if (MULTI && (!S.sessionId || nothingDone())) {
      var ms = await pickMachines();
      if (!ms) { save(); return; }
      if (ms === 'solo') return openSolo();
      if (S.sessionId && ms.join(',') !== UNIT) {
        try { await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'machines changed' }); } catch (e) { }
        S.sessionId = ''; S.lanes = {};
      }
      S.sel = setSelection(ms);
      document.title = t(titleKey()) + ' ' + UNIT;
      try { $('hMachine').textContent = UNIT; } catch (e) { }
    }
    save(); startSession(false);
  }

  /* ---------------- render ---------------- */
  function titleKey() { return MODE === 'sai' ? 'titleSai' : MODE === 'solo' ? 'titleSolo' : 'title'; }
  function render() { renderPage(); if (phase === 'main') renderSummary(); syncQuickPrint(); renderTabs(); }

  /* ---------------- info sidebar (DCP 製品情報) ---------------- */
  function toggleSidebar(open) {
    if (open === undefined) open = !$('sidebar').classList.contains('open');
    $('sidebar').classList.toggle('open', open); $('sbBack').classList.toggle('open', open);
    if (open) renderSidebar();
  }
  function renderSidebar() {
    var row = function (k, v) { return '<div><label>' + esc(t(k)) + '</label><p>' + esc(v == null || v === '' ? '—' : v) + '</p></div>'; };
    var L = S.label || {};
    $('sbRows').innerHTML = row('lblSeban', S.背番号) + row('lblHinban', S.品番) + row('lblName', S.productName) + row('lblModel', S.モデル) +
      row('lblCap', S.収容数 || '') + row('lblMaterial', L.材料) + row('lblColor', L.色) + '<div><label>R/L</label><p>' + esc(L.RL || '—') + '</p></div>';
    var lots = BOXMODE ? ((S.box && S.box.lots) || []) : lotNumbers();
    $('sbRows2').innerHTML = row('lblMachine', UNIT) + row('lblMode', t(titleKey())) + row('startTime', S.timeStart) + row('date', S.date) +
      row('lblLots', lots.join(', ')) + row('lblLink', linkOk === null ? '' : linkOk ? t('linkOk') : t('linkBad'));
    var img = $('sbImage');
    if (S.imageURL) { if (img.getAttribute('src') !== S.imageURL) img.src = S.imageURL; img.classList.add('show'); $('sbNoImage').style.display = 'none'; }
    else { img.removeAttribute('src'); img.classList.remove('show'); $('sbNoImage').style.display = ''; }
    sidebarButtons();
  }

  /* ---------------- sidebar bottom: 設定 (label printer) + もっと見る (same as DCP interactive) ---------------- */
  var PSET_TEXT = {
    settings: { ja: '設定', en: 'Settings', pt: 'Configurações' },
    title: { ja: 'ラベルプリンター', en: 'Label printer', pt: 'Impressora de etiquetas' },
    printPC: { ja: '印刷PC', en: 'Print PC', pt: 'PC de impressão' },
    current: { ja: '使用中のプリンター', en: 'Printer in use', pt: 'Impressora em uso' },
    none: { ja: '未設定 (Smooth Printで印刷)', en: 'Not set (prints with Smooth Print)', pt: 'Não definida (imprime com Smooth Print)' },
    fromMaster: { ja: '設備マスターの設定', en: 'from the equipment master', pt: 'do cadastro do equipamento' },
    found: { ja: '見つかったプリンター (タップして選択)', en: 'Printers found (tap to choose)', pt: 'Impressoras encontradas (toque para escolher)' },
    scanning: { ja: 'ネットワークのプリンターを探しています', en: 'Looking for printers on the network', pt: 'Procurando impressoras na rede' },
    noneFound: { ja: 'ブラザープリンターが見つかりません。電源とネットワークを確認してください。', en: 'No Brother printer found. Check its power and network.', pt: 'Nenhuma impressora Brother encontrada. Verifique energia e rede.' },
    pcNo: { ja: '印刷PCに接続できないため、探せません。手動で入力するか、印刷PCを確認してください。', en: 'Cannot search: the print PC is not reachable. Enter the IP manually or check the print PC.', pt: 'Não é possível procurar: PC de impressão inacessível. Digite o IP ou verifique o PC.' },
    searching: { ja: '検索中', en: 'Searching', pt: 'Procurando' },
    testPrint: { ja: 'テスト印刷', en: 'Test print', pt: 'Impressão de teste' },
    testPrinting: { ja: '印刷中', en: 'Printing', pt: 'Imprimindo' },
    testOk: { ja: 'テストラベルを印刷しました', en: 'Test label printed', pt: 'Etiqueta de teste impressa' },
    testPrinterErr: { ja: 'プリンターのエラー', en: 'Printer error', pt: 'Erro da impressora' },
    testNoPrinter: { ja: '印刷PCからプリンターに届きません', en: 'The print PC cannot reach the printer', pt: 'O PC de impressão não alcança a impressora' },
    testPcNo: { ja: '印刷PCに接続できません', en: 'Cannot reach the print PC', pt: 'Não é possível alcançar o PC de impressão' },
    testOld: { ja: '印刷PCのスクリプトが古いです (更新してください)', en: 'The print PC script is old (update it)', pt: 'O script do PC de impressão é antigo (atualize)' },
    rescan: { ja: 'もう一度探す', en: 'Search again', pt: 'Procurar novamente' },
    manual: { ja: 'IPを手動で入力', en: 'Enter IP manually', pt: 'Digitar IP manualmente' },
    printerIP: { ja: 'プリンターのIPアドレス', en: 'Printer IP address', pt: 'Endereço IP da impressora' },
    method: { ja: '印刷方法', en: 'Print method', pt: 'Método de impressão' },
    auto: { ja: '自動: 印刷PC → だめならSmooth Print', en: 'Auto: print PC, then Smooth Print if it fails', pt: 'Automático: PC de impressão, depois Smooth Print' },
    smooth: { ja: 'Smooth Printのみ', en: 'Smooth Print only', pt: 'Somente Smooth Print' },
    save: { ja: '保存', en: 'Save', pt: 'Salvar' },
    clear: { ja: '設定を消す', en: 'Clear', pt: 'Limpar' },
    close: { ja: '閉じる', en: 'Close', pt: 'Fechar' },
    saved: { ja: 'プリンターを設定しました', en: 'Printer saved', pt: 'Impressora salva' },
    badIP: { ja: 'IPアドレスの形式が正しくありません', en: 'The IP address is not valid', pt: 'Endereço IP inválido' },
    selected: { ja: '選択中', en: 'Selected', pt: 'Selecionada' },
    ready: { ja: '準備OK', en: 'Ready', pt: 'Pronta' },
    moreBtn: { ja: 'もっと見る', en: 'More info', pt: 'Mais informações' },
    moreTitle: { ja: '品目情報', en: 'Product info', pt: 'Informações do produto' },
    moreLoading: { ja: '読み込み中…', en: 'Loading…', pt: 'Carregando…' },
    moreNone: { ja: '品目が選択されていません', en: 'No product selected', pt: 'Nenhum produto selecionado' },
    moreFail: { ja: '読み込み失敗: ', en: 'Failed to load: ', pt: 'Falha ao carregar: ' },
    moreShowEmpty: { ja: '空欄の項目を表示 ({0})', en: 'Show empty fields ({0})', pt: 'Mostrar campos vazios ({0})' },
    moreHideEmpty: { ja: '空欄の項目を隠す', en: 'Hide empty fields', pt: 'Ocultar campos vazios' }
  };
  // defect name in the tablet language (pt -> Portuguese, else English; then Japanese)
  function dName(d) {
    d = d || {}; var L = lang();
    if (L === 'pt') return d.pt || d.en || d.jp;
    if (L === 'en') return d.en || d.jp;
    return d.jp;
  }
  function pst(k) { var e = PSET_TEXT[k] || {}; return e[lang()] || e.en || k; }
  // tablet's own printer choice (survives Reset); else setsubiDB labelPrinterIP of the unit
  var PSET_KEY = 'ozeKensaLabelPrint_' + (UNIT || MACHINE_PARAM);
  function pset() {
    var v = {}; try { v = JSON.parse(localStorage.getItem(PSET_KEY) || '{}') || {}; } catch (e) { }
    return { method: v.method === 'smooth' ? 'smooth' : 'auto', printerIP: v.printerIP || '', printerModel: v.printerModel || '' };
  }
  function savePset(v) { try { localStorage.setItem(PSET_KEY, JSON.stringify(v)); } catch (e) { } }
  function chosenPrinterIP() { return pset().printerIP || printer.ip; }
  async function printPCFetch(path, ms) {
    var host = await pickHost();
    if (!IP_RE.test(host)) throw new Error('no print PC');
    var res = await fetch('http://' + host + ':' + PRINT_PORT + path, { cache: 'no-store', signal: AbortSignal.timeout(ms) });
    if (res.status === 404) { var e404 = new Error('404'); e404.status = 404; throw e404; }
    return res.json();
  }
  function scanStyles() {
    if ($('ozkScanStyles')) return;
    var st = document.createElement('style'); st.id = 'ozkScanStyles';
    st.textContent =
      '.oze-radar{position:relative;width:30px;height:30px;flex-shrink:0;}' +
      '.oze-radar span{position:absolute;inset:0;border-radius:50%;border:2px solid var(--kensa,#E0900E);opacity:0;animation:ozeRadar 1.8s ease-out infinite;}' +
      '.oze-radar span:nth-child(2){animation-delay:.6s;}.oze-radar span:nth-child(3){animation-delay:1.2s;}' +
      '.oze-radar::after{content:"";position:absolute;left:50%;top:50%;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:var(--kensa,#E0900E);}' +
      '@keyframes ozeRadar{0%{transform:scale(.3);opacity:.9;}100%{transform:scale(1.25);opacity:0;}}' +
      '.oze-dots i{font-style:normal;animation:ozeDot 1.2s infinite;opacity:.2;}.oze-dots i:nth-child(2){animation-delay:.2s;}.oze-dots i:nth-child(3){animation-delay:.4s;}' +
      '@keyframes ozeDot{0%,60%,100%{opacity:.2;}30%{opacity:1;}}' +
      '.oze-scan-bar{height:4px;border-radius:2px;background:var(--bg-subtle,#F2F4F7);overflow:hidden;margin-top:12px;}' +
      '.oze-scan-bar div{width:35%;height:100%;border-radius:2px;background:var(--kensa,#E0900E);animation:ozeBar 1.4s ease-in-out infinite;}' +
      '@keyframes ozeBar{0%{transform:translateX(-100%);}100%{transform:translateX(290%);}}' +
      '.oze-scan-bar-fixed div{animation:none;transform:none;transition:width .6s ease;}' +
      '.oze-skel div{height:14px;border-radius:6px;background:linear-gradient(90deg,var(--bg-subtle,#F2F4F7) 25%,var(--border,#E4E7EC) 50%,var(--bg-subtle,#F2F4F7) 75%);background-size:200% 100%;animation:ozeShimmer 1.3s linear infinite;}' +
      '.oze-skel div:first-child{width:45%;height:18px;margin-bottom:8px;}.oze-skel div:last-child{width:70%;}' +
      '@keyframes ozeShimmer{0%{background-position:200% 0;}100%{background-position:-200% 0;}}' +
      '.oze-spin{display:inline-block;width:14px;height:14px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;vertical-align:-2px;margin-right:6px;animation:ozeSpin .8s linear infinite;}' +
      '@keyframes ozeSpin{to{transform:rotate(360deg);}}' +
      '#ozkMoreInfo .mi-card{background:var(--bg-surface,#fff);border-radius:16px;width:100%;max-width:720px;max-height:90vh;display:flex;flex-direction:column;box-sizing:border-box;box-shadow:var(--shadow-pop,0 20px 50px rgba(0,0,0,.25));overflow:hidden}' +
      '#ozkMoreInfo .mi-top{display:flex;align-items:flex-start;gap:12px;padding:18px 18px 14px 22px;border-bottom:1px solid var(--border,#E4E7EC)}' +
      '#ozkMoreInfo .mi-top h3{margin:0;font-size:1.15rem;font-weight:900;color:var(--text-main,#101828)}' +
      '#ozkMoreInfo .mi-subt{margin-top:3px;font-size:.85rem;font-weight:700;color:var(--text-muted,#475467);overflow-wrap:anywhere}' +
      '#ozkMoreInfo .mi-x{margin-left:auto;flex:0 0 44px;width:44px;height:44px;border-radius:12px;border:1px solid var(--border,#E4E7EC);background:var(--bg-surface,#fff);font-size:1.5rem;line-height:1;color:var(--text-muted,#475467);cursor:pointer}' +
      '#ozkMiBody{overflow:auto;flex:1;padding:16px 22px 6px;-webkit-overflow-scrolling:touch}' +
      '#ozkMoreInfo .mi-foot{padding:12px 22px 18px;border-top:1px solid var(--border,#E4E7EC)}' +
      '.ozk-mi-img{position:relative;display:flex;align-items:center;justify-content:center;margin:0 0 14px;padding:8px;border:1px solid var(--border,#E4E7EC);border-radius:12px;background:var(--bg-subtle,#F8F9FB);cursor:zoom-in}' +
      '.ozk-mi-img img{display:block;max-width:100%;max-height:220px;object-fit:contain;border-radius:8px}' +
      '.ozk-zoom{position:absolute;right:8px;bottom:8px;width:34px;height:34px;border-radius:10px;background:rgba(16,24,40,.6);display:flex;align-items:center;justify-content:center;pointer-events:none}' +
      '.ozk-zoom svg{width:18px;height:18px;stroke:#fff;fill:none;stroke-width:2;stroke-linecap:round}' +
      '.ozk-mi-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));column-gap:22px}' +
      '.ozk-mi-f{display:flex;flex-direction:column;gap:2px;padding:10px 0;border-bottom:1px solid var(--border,#EEF0F3);min-width:0}' +
      '.ozk-mi-f .k{font-size:.72rem;font-weight:800;color:var(--text-soft,#98A2B3);letter-spacing:.03em;overflow-wrap:anywhere}' +
      '.ozk-mi-f .v{font-size:.98rem;font-weight:800;color:var(--text-main,#101828);overflow-wrap:anywhere;white-space:pre-wrap}' +
      '.ozk-mi-f.is-empty{display:none}.ozk-mi-grid.show-empty .ozk-mi-f.is-empty{display:flex}.ozk-mi-f.is-empty .v{color:var(--text-soft,#98A2B3);font-weight:700}' +
      '.ozk-mi-head{grid-column:1/-1;margin:14px 0 2px;padding-left:10px;border-left:3px solid var(--kensa,#E0900E);font-size:.85rem;font-weight:900;color:var(--text-main,#101828)}' +
      '.ozk-mi-empty-btn{margin:12px 0 4px;padding:10px 14px;border-radius:10px;border:1px dashed var(--border-strong,#D0D5DD);background:none;font:inherit;font-weight:800;font-size:.85rem;color:var(--text-muted,#475467);cursor:pointer;width:100%}';
    document.head.appendChild(st);
  }

  function openPrinterSettings() {
    if ($('ozkSettingsModal')) return;
    scanStyles();
    var ov = document.createElement('div');
    ov.id = 'ozkSettingsModal';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(16,24,40,.45);display:flex;align-items:center;justify-content:center;z-index:200;padding:20px;';
    var card = 'border:1px solid var(--border);border-radius:12px;padding:14px 16px;';
    ov.innerHTML =
      '<div style="background:var(--bg-surface);border:1px solid var(--border);border-radius:14px;box-shadow:var(--shadow-pop);color:var(--text-main);width:min(560px,100%);max-height:92vh;overflow:auto;padding:22px;display:flex;flex-direction:column;gap:14px;">' +
      '<div><div style="font-size:20px;font-weight:800;">' + esc(pst('title')) + '</div>' +
      '<div id="ozkSetSub" style="font-size:13px;color:var(--text-soft);margin-top:2px;"></div></div>' +
      '<div id="ozkSetCurrent" style="' + card + '"></div>' +
      '<div><div style="font-weight:700;margin-bottom:8px;">' + esc(pst('found')) + ' <span id="ozkSetCount" style="font-weight:500;color:var(--text-soft);"></span></div>' +
      '<div id="ozkSetList" style="display:flex;flex-direction:column;gap:10px;max-height:45vh;overflow-y:auto;padding-right:4px;"></div></div>' +
      '<button type="button" id="ozkSetRescan" class="btn ghost block">' + esc(pst('rescan')) + '</button>' +
      '<button type="button" id="ozkSetManualBtn" style="background:none;border:none;color:var(--blue);font-weight:700;font-size:15px;cursor:pointer;padding:4px;">' + esc(pst('manual')) + ' ›</button>' +
      '<div id="ozkSetManual" style="display:none;' + card + '">' +
      '<label style="display:block;font-weight:700;">' + esc(pst('printerIP')) + '</label>' +
      '<input id="ozkSetPrinterIP" type="text" inputmode="decimal" autocomplete="off" placeholder="192.168.0.153" ' +
      'style="width:100%;box-sizing:border-box;font-size:20px;padding:10px 12px;margin-top:6px;border:1px solid var(--border);border-radius:10px;background:var(--bg-surface);color:var(--text-main);">' +
      '<label style="display:block;font-weight:700;margin-top:14px;">' + esc(pst('method')) + '</label>' +
      '<div style="display:flex;flex-direction:column;gap:8px;margin-top:6px;">' +
      ['auto', 'smooth'].map(function (m) {
        return '<label style="display:flex;gap:10px;align-items:center;padding:10px 12px;border:1px solid var(--border);border-radius:10px;cursor:pointer;">' +
          '<input type="radio" name="ozkSetMethod" value="' + m + '" style="width:20px;height:20px;accent-color:var(--kensa);"> ' + esc(pst(m)) + '</label>';
      }).join('') + '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px;">' +
      '<button type="button" id="ozkSetClear" class="btn ghost block">' + esc(pst('clear')) + '</button>' +
      '<button type="button" id="ozkSetSave" class="btn primary block">' + esc(pst('save')) + '</button></div>' +
      '<div id="ozkSetMsg" style="margin-top:8px;font-size:14px;min-height:18px;"></div></div>' +
      '<button type="button" id="ozkSetClose" class="btn ghost block">' + esc(pst('close')) + '</button></div>';
    document.body.appendChild(ov);
    var closed = false;
    var close = function () { closed = true; ov.remove(); };
    $('ozkSetClose').onclick = close;
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    var found = [], testMsg = '';

    function renderSub() {
      // grouped unit: the print PC is the first machine's miniPC that answers (see pickHost)
      $('ozkSetSub').textContent = (UNIT || '—') + ' · ' + pst('printPC') + ': ' + (hostMachine() || '—') + (printer.host ? ' (' + printer.host + ')' : '');
    }
    function renderCurrent() {
      var set = pset(), ip = chosenPrinterIP(), fromMaster = !set.printerIP && ip;
      var info = found.filter(function (p) { return p.ip === ip; })[0];
      var cur = $('ozkSetCurrent');
      cur.style.background = ip ? 'rgba(22,163,74,.08)' : ''; cur.style.borderColor = ip ? '#16A34A' : ''; cur.style.borderWidth = ip ? '2px' : '';
      cur.innerHTML = '<div style="font-size:13px;color:' + (ip ? '#15803D' : 'var(--text-soft)') + ';">' + (ip ? '✓ ' : '') + esc(pst('current')) + '</div>' +
        (ip ? '<div style="font-size:20px;font-weight:800;margin-top:2px;color:#15803D;">' + esc(info ? info.model : (set.printerModel || 'Brother')) + ' · ' + esc(ip) + '</div>' +
          (fromMaster ? '<div style="font-size:13px;color:var(--text-soft);">' + esc(pst('fromMaster')) + '</div>' : '') +
          '<button type="button" id="ozkSetTestPrint" class="btn ghost block" style="margin-top:12px;min-height:46px;">' + esc(pst('testPrint')) + '</button>' +
          '<div id="ozkSetTestMsg" style="font-size:14px;margin-top:6px;">' + testMsg + '</div>'
          : '<div style="font-size:17px;font-weight:700;color:#B45309;margin-top:2px;">' + esc(pst('none')) + '</div>') +
        (set.method === 'smooth' ? '<div style="font-size:13px;color:#B45309;margin-top:4px;">' + esc(pst('smooth')) + '</div>' : '');
      var tb = $('ozkSetTestPrint'); if (tb) tb.onclick = function () { testPrint(ip, tb); };
      $('ozkSetPrinterIP').value = set.printerIP || '';
      ov.querySelectorAll('input[name="ozkSetMethod"]').forEach(function (r) { r.checked = r.value === set.method; });
    }
    async function testPrint(ip, btn) {
      btn.disabled = true; btn.innerHTML = '<span class="oze-spin"></span> ' + esc(pst('testPrinting'));
      var ok = false, text = '';
      try {
        var j = await printPCFetch('/testprint?printer=' + encodeURIComponent(ip) + '&machine=' + encodeURIComponent(UNIT || ''), 20000);
        ok = !!j.ok;
        text = ok ? pst('testOk') : (j.printerError ? pst('testPrinterErr') + ': ' + (j.error || '') : pst('testNoPrinter'));
      } catch (e) { text = e && e.status === 404 ? pst('testOld') : pst('testPcNo'); }
      testMsg = '<span style="color:' + (ok ? '#15803D' : '#DC2626') + ';font-weight:700;">' + (ok ? '✓' : '✕') + ' ' + esc(text) + '</span>';
      btn.disabled = false; btn.innerHTML = esc(pst('testPrint'));
      var m = $('ozkSetTestMsg'); if (m) m.innerHTML = testMsg;
    }
    function choose(p) {
      testMsg = '';
      savePset(Object.assign(pset(), { printerIP: p.ip, printerModel: p.model || '', method: 'auto' }));
      toast(pst('saved'), 2000);
      renderCurrent(); renderList();
    }
    function renderList() {
      var ip = chosenPrinterIP(), list = $('ozkSetList');
      list.innerHTML = '';
      found.forEach(function (p) {
        var b = document.createElement('button'), sel = p.ip === ip;
        b.type = 'button';
        b.style.cssText = card + 'text-align:left;background:' + (sel ? 'rgba(22,163,74,.08)' : 'var(--bg-surface)') + ';color:var(--text-main);cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:10px;' +
          (sel ? 'border:2px solid var(--brand);' : '');
        var sub = [p.ip, p.serial ? 'S/N ' + p.serial : '', p.location || p.node].filter(Boolean).map(esc).join(' · ');
        b.innerHTML = '<span><span style="display:block;font-size:18px;font-weight:800;">' + esc(p.model || 'Brother') + '</span>' +
          '<span style="display:block;font-size:13px;color:var(--text-soft);">' + sub + '</span></span>' +
          '<span style="font-size:13px;font-weight:700;white-space:nowrap;color:' + (sel ? 'var(--brand)' : (/ready|待機|印刷可/i.test(p.status || '') ? '#16A34A' : 'var(--text-soft)')) + ';">' +
          (sel ? '✓ ' + esc(pst('selected')) : esc(/ready/i.test(p.status || '') ? pst('ready') : (p.status || ''))) + '</span>';
        b.onclick = function () { choose(p); };
        list.appendChild(b);
      });
    }
    async function scan() {
      var list = $('ozkSetList');
      $('ozkSetRescan').disabled = true;
      list.innerHTML = '<div class="oze-scan-box" style="' + card + '"><div style="display:flex;align-items:center;gap:12px;">' +
        '<span class="oze-radar"><span></span><span></span><span></span></span>' +
        '<span style="font-weight:700;">' + esc(pst('scanning')) + '<span class="oze-dots"><i>.</i><i>.</i><i>.</i></span></span></div>' +
        '<div class="oze-scan-bar"><div></div></div></div>' +
        [0, 1].map(function () { return '<div class="oze-skel" style="' + card + '"><div></div><div></div></div>'; }).join('');
      $('ozkSetCount').textContent = '';
      $('ozkSetRescan').innerHTML = '<span class="oze-spin"></span> ' + esc(pst('searching'));
      var scanBox = list.querySelector('.oze-scan-box'), bar = list.querySelector('.oze-scan-bar');
      var showFound = function (printers, running) {
        found = Array.isArray(printers) ? printers : [];
        $('ozkSetCount').textContent = found.length || !running ? '(' + found.length + ')' : '';
        if (!found.length) { if (!running) list.innerHTML = '<div style="' + card + 'color:#B45309;">' + esc(pst('noneFound')) + '</div>'; return; }
        renderList();
        if (running && scanBox) list.appendChild(scanBox);
      };
      var setBar = function (p) {
        if (!bar || typeof p !== 'number') return;
        bar.classList.add('oze-scan-bar-fixed');
        bar.firstElementChild.style.width = Math.round(Math.max(0.04, Math.min(1, p)) * 100) + '%';
      };
      try {
        var r = null;
        try { r = await printPCFetch('/discover/progress?start=1', 8000); } catch (e) { if (!IP_RE.test(printer.host)) throw e; r = null; }
        renderSub();
        if (r && r.ok && r.id != null) {
          var id = r.id, t0 = Date.now();
          while (r.running && Date.now() - t0 < 90000 && !closed) {
            showFound(r.printers, true); setBar(r.progress);
            await new Promise(function (res) { setTimeout(res, 800); });
            try { r = await printPCFetch('/discover/progress?id=' + encodeURIComponent(id), 8000); } catch (e) { continue; }
            if (!r || !r.ok) break;
          }
          if (closed) return;
          showFound(r && r.ok ? r.printers : found, false);
        } else {
          r = await printPCFetch('/discover', 45000);
          showFound(r.printers, false);
        }
      } catch (e) {
        found = [];
        list.innerHTML = '<div style="' + card + 'color:#DC2626;">' + esc(pst('pcNo')) + '</div>';
      }
      if (closed) return;
      $('ozkSetRescan').disabled = false; $('ozkSetRescan').textContent = pst('rescan');
      renderSub(); renderCurrent();
    }
    $('ozkSetRescan').onclick = scan;
    $('ozkSetManualBtn').onclick = function () { var m = $('ozkSetManual'); m.style.display = m.style.display === 'none' ? 'block' : 'none'; };
    $('ozkSetSave').onclick = function () {
      var ip = String($('ozkSetPrinterIP').value || '').trim();
      if (ip && !IP_RE.test(ip)) { $('ozkSetMsg').innerHTML = '<span style="color:#DC2626;">✕ ' + esc(pst('badIP')) + '</span>'; return; }
      var method = (ov.querySelector('input[name="ozkSetMethod"]:checked') || {}).value === 'smooth' ? 'smooth' : 'auto';
      var info = found.filter(function (p) { return p.ip === ip; })[0];
      savePset({ method: method, printerIP: ip, printerModel: info ? info.model : '' });
      $('ozkSetMsg').innerHTML = '<span style="color:#16A34A;">✓ ' + esc(pst('saved')) + '</span>';
      renderCurrent(); renderList();
    };
    $('ozkSetClear').onclick = function () { savePset({ method: 'auto', printerIP: '', printerModel: '' }); $('ozkSetMsg').textContent = ''; renderCurrent(); renderList(); };
    renderSub(); renderCurrent(); scan();
  }

  // もっと見る: every masterDB field of the current product (DCP's "More info")
  function miFields(obj) {
    var html = '', empty = 0;
    Object.keys(obj).filter(function (k) { return k !== '_id'; }).forEach(function (k) {
      var v = obj[k];
      if (v !== null && typeof v === 'object' && !(Array.isArray(v) && !v.some(function (x) { return x !== null && typeof x === 'object'; }))) {
        (Array.isArray(v) ? v : [v]).forEach(function (x, i) {
          var head = k + (Array.isArray(v) ? ' ' + (i + 1) : '');
          if (x !== null && typeof x === 'object') { var sub = miFields(x); html += '<div class="ozk-mi-head">' + esc(head) + '</div>' + sub.html; empty += sub.empty; }
          else html += '<div class="ozk-mi-f"><span class="k">' + esc(head) + '</span><span class="v">' + esc(x) + '</span></div>';
        });
        return;
      }
      var txt = Array.isArray(v) ? v.join(', ') : v === null || v === undefined ? '' : String(v);
      if (txt.trim() === '') { empty++; html += '<div class="ozk-mi-f is-empty"><span class="k">' + esc(k) + '</span><span class="v">—</span></div>'; }
      else html += '<div class="ozk-mi-f"><span class="k">' + esc(k) + '</span><span class="v">' + esc(txt) + '</span></div>';
    });
    return { html: html, empty: empty };
  }
  async function openMoreInfo() {
    scanStyles();
    var ov = $('ozkMoreInfo');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'ozkMoreInfo';
      ov.style.cssText = 'position:fixed;inset:0;background:rgba(16,24,40,.45);display:flex;align-items:center;justify-content:center;z-index:200;padding:16px;';
      ov.innerHTML = '<div class="mi-card"><div class="mi-top"><div style="min-width:0"><h3 id="ozkMiTitle"></h3><div class="mi-subt" id="ozkMiSub"></div></div>' +
        '<button type="button" class="mi-x" id="ozkMiX" aria-label="close">&times;</button></div>' +
        '<div id="ozkMiBody"></div><div class="mi-foot"><button type="button" id="ozkMiClose" class="btn primary block"></button></div></div>';
      document.body.appendChild(ov);
      $('ozkMiClose').onclick = $('ozkMiX').onclick = function () { ov.style.display = 'none'; };
      ov.addEventListener('click', function (e) { if (e.target === ov) ov.style.display = 'none'; });
    }
    ov.style.display = 'flex';
    $('ozkMiTitle').textContent = pst('moreTitle'); $('ozkMiClose').textContent = pst('close'); $('ozkMiSub').textContent = '';
    var body = $('ozkMiBody');
    var note = function (text, color) { return '<p style="text-align:center;color:' + (color || '#6B7280') + ';margin:20px 0">' + esc(text) + '</p>'; };
    if (!S.背番号) { body.innerHTML = note(pst('moreNone')); return; }
    body.innerHTML = note(pst('moreLoading'));
    try {
      var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 背番号: S.背番号 } });
      var rec = Array.isArray(r.body) ? r.body[0] : null;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (!rec) { body.innerHTML = note(pst('moreNone')); return; }
      if (rec.品名) $('ozkMiTitle').textContent = rec.品名;
      $('ozkMiSub').textContent = [rec.背番号, rec.品番].filter(Boolean).join('  ·  ');
      var copy = Object.assign({}, rec); delete copy.imageURL;
      var f = miFields(copy);
      body.innerHTML = (rec.imageURL ? '<div class="ozk-mi-img"><img src="' + esc(rec.imageURL) + '" alt="">' + ZOOM_ICON + '</div>' : '') +
        '<div class="ozk-mi-grid">' + f.html + '</div>' +
        (f.empty ? '<button type="button" class="ozk-mi-empty-btn">' + esc(pst('moreShowEmpty').replace('{0}', f.empty)) + '</button>' : '');
      body.scrollTop = 0;
      var box = body.querySelector('.ozk-mi-img');
      if (box) box.onclick = function () { openPreview(rec.imageURL, rec.品番 || rec.背番号 || ''); };
      var eb = body.querySelector('.ozk-mi-empty-btn');
      if (eb) eb.onclick = function () {
        var on = body.querySelector('.ozk-mi-grid').classList.toggle('show-empty');
        eb.textContent = on ? pst('moreHideEmpty') : pst('moreShowEmpty').replace('{0}', f.empty);
      };
    } catch (e) { body.innerHTML = note(pst('moreFail') + (e && e.message), '#DC2626'); }
  }
  var ZOOM_ICON = '<span class="ozk-zoom"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5M11 8v6M8 11h6"/></svg></span>';
  // full-screen image preview (same as DCP interactive's #imgPreviewModal)
  function openPreview(src, title) {
    if (!src) return;
    $('imgPreviewTarget').src = src;
    var tl = $('imgPreviewTitle'); tl.textContent = title || ''; tl.style.display = title ? '' : 'none';
    $('imgPreviewModal').classList.add('open');
  }
  function wirePreview() {
    var m = $('imgPreviewModal');
    $('imgPreviewClose').onclick = function () { m.classList.remove('open'); };
    m.addEventListener('click', function (e) { if (e.target === m) m.classList.remove('open'); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && m.classList.contains('open')) m.classList.remove('open'); });
    // tap to preview: sidebar product image, product thumbnail, 初物 photo
    $('sbImage').onclick = function () { openPreview(this.getAttribute('src'), S.品番 || S.背番号 || ''); };
    document.addEventListener('click', function (e) {
      var th = e.target.closest && e.target.closest('img.prod-info-thumb');
      if (th) openPreview(th.getAttribute('src'), S.品番 || S.背番号 || '');
    });
  }
  // the two buttons sit together at the bottom of the sidebar
  function sidebarButtons() {
    var side = $('sidebar'); if (!side) return;
    if (!$('ozkSettingsBtn')) {
      var a = document.createElement('button'); a.type = 'button'; a.id = 'ozkSettingsBtn'; a.className = 'btn ghost block';
      a.style.cssText = 'margin-top:auto;'; a.onclick = openPrinterSettings; side.appendChild(a);
      var b = document.createElement('button'); b.type = 'button'; b.id = 'ozkMoreInfoBtn'; b.className = 'btn ghost block';
      b.style.cssText = 'margin-top:-10px;'; b.onclick = openMoreInfo; side.appendChild(b);
    }
    $('ozkSettingsBtn').textContent = pst('settings');
    $('ozkMoreInfoBtn').textContent = pst('moreBtn');
  }

  /* ---------------- submit tab (DCP 提出: check card + summary with 編集) ---------------- */
  function renderSummary() {
    var issues = [];
    var edit = function (tab) { return '<button type="button" class="row-edit-btn" data-go="' + tab + '">' + esc(t('editBtn')) + '</button>'; };
    var row = function (k, valHtml, btn) { return '<div class="summary-row"><span class="lbl">' + esc(t(k)) + '</span><span class="val">' + valHtml + (btn || '') + '</span></div>'; };
    var counted = function (defs) {
      return Object.keys(defs || {}).filter(function (id) { return num(defs[id]) > 0; }).map(function (id) {
        var d = defectList.filter(function (x) { return x.id === id; })[0] || (S._defectNames || {})[id] || {};
        return { name: dName(d) || id, count: num(defs[id]) };
      });
    };
    var defectsBlock = function (ng, items, btn) {
      var h = '<div class="summary-row summary-defects"><div class="summary-defects__head"><span class="lbl">' + esc(t('lblDefects')) + '</span><span class="val">' +
        '<span class="summary-defects__ng' + (ng > 0 ? ' has-ng' : '') + '">NG ' + ng + '</span>' + (btn || '') + '</span></div>';
      h += items.length ? '<ul class="summary-defects__list">' + items.map(function (d) { return '<li><span>' + esc(d.name) + '</span><b>' + d.count + '</b></li>'; }).join('') + '</ul>'
        : '<div class="summary-defects__none">' + esc(t('noDefects')) + '</div>';
      return h + '</div>';
    };
    var html = row('lblSeban', esc(S.背番号 || '—')) + row('lblHinban', esc(S.品番 || '—')) +
      row('lblWorker', esc(S.workers.join(', ') || '—') + (S.needsSai ? ' <span class="lay saiPending">' + esc(t('newbie')) + '</span>' : ''),
        '<button type="button" class="row-edit-btn" id="btnWorker">' + esc(t('editBtn')) + '</button>') +
      row('lblMachine', esc(UNIT));
    if (SOLO && lotGroups().length) html += row('lotRow', lotGroups().map(function (g) { return esc(lotName(g.lot)) + ' <b>' + g.qty + '</b>'; }).join('<br>'), edit('progress'));
    if (BOXMODE) {
      var tin = 0, tng = 0, tout = 0, all = {};
      S.boxes.forEach(function (b) {
        tin += num(b.qtyIn); tng += num(b.ng); tout += num(b.qty);
        (b.defects || []).forEach(function (d) { all[d.id] = num(all[d.id]) + num(d.count); if (!(S._defectNames || {})[d.id]) { S._defectNames = S._defectNames || {}; S._defectNames[d.id] = { jp: d.jp, en: d.en }; } });
      });
      html += row('lblBoxesDone', esc(t('labelsSub', S.boxes.length, tout)), edit('label')) + row('sumIn', tin) + defectsBlock(tng, counted(all), '');
      if (S.box) html += row('lblOpenBox', esc(S.box.boxId || t('layNone')), edit('kensa'));
      if (!S.boxes.length) issues.push({ text: t('noneDone'), tab: S.box ? 'kensa' : 'box' });
      if (S.box) issues.push({ text: t('openBoxSubmit'), tab: 'kensa', warn: true });
    } else {
      var rc = receivedInfo(), ng = ngTotal(), rv = runView();
      html += row('received', rv.received + ' <small>(' + esc(t(srcKey(rc.src))) + ')</small>', '') +
        defectsBlock(rv.ng, counted(rv.perDefect), edit('kensa')) +
        row('lblGood', '<span style="color:var(--brand)">' + rv.good + '</span>') +
        (rv.hold ? row('holdRow', '<span class="lay hold">' + esc(t('holdN', rv.hold)) + '</span> <small>(' + holdBoxes().length + ')</small>', edit('label')) : '') +
        (rv.hasEarlier ? row('sumThisPart', esc(t('thisPartText', rc.qty, ng, goodQty())) + (correctionTotal() ? ' · ' + esc(t('carriedFix', correctionTotal())) : '')) : '') +
        (spareTotal() || num(S.spareUsed) ? row('spareKpi', esc(t('spareUsedN', num(S.spareUsed))) + (spareTotal() ? ' · ' + esc(t('spareWillUse')) + ' ' + spareTotal() : ''), edit('kensa')) : '') +
        row('sumBoxes', esc(S.boxes.length ? t('labelsSub', goodBoxCount(), boxedQty()) : t('noBoxes')), edit('label'));
      if (!S.背番号) issues.push({ text: t('noProduct'), tab: SOLO ? 'box' : 'kensa' });
      else if (SOLO && !soloTotal()) issues.push({ text: t('needTotal'), tab: 'kensa' });
      else if (ngOverInfo()) issues.push({ text: t('ngOver'), tab: 'kensa' });
      if (spareTotal()) issues.push({ text: t('spareNotPrinted', spareTotal()), tab: 'label', warn: true });
    }
    html += row('sumPhoto', esc(S.photos.length ? t('defPhotoCount', S.photos.length) : t('photoNo')), edit('images'));
    $('sumRows').innerHTML = html;
    var hard = issues.filter(function (i) { return !i.warn; });
    $('submitCheck').innerHTML = issues.length
      ? '<div class="validation-errors-card"><h4>' + esc(t('needFix')) + '</h4><ul class="validation-list">' + issues.map(function (i) {
          return '<li class="validation-item' + (i.warn ? ' warn' : '') + '" data-go="' + i.tab + '"><span>' + esc(i.text) + '</span><span class="fix-btn">' + esc(t('fixBtn')) + '</span></li>';
        }).join('') + '</ul></div>'
      : '<div class="validation-success-card"><span class="success-checkmark">✓</span><p>' + esc(t('readyToSubmit')) + '</p></div>';
    if (!hard.length && issues.length) $('submitCheck').firstChild.style.background = 'var(--amber-soft)';
  }
  // the 検査 tab's print button mirrors the ラベル tab's one (same action, same state)
  function syncQuickPrint() {
    var a = $('btnPrint'), q = $('btnPrintQuick'); if (!q) return;
    q.className = a.className; q.disabled = a.disabled;
    $('btnPrintQuickText').textContent = $('btnPrintText').textContent;
    var tk = $('btnToKensa'); if (tk) { tk.textContent = t('toKensa'); tk.style.display = (SOLO ? S.背番号 : S.box) ? '' : 'none'; }
  }
  function renderPage() {
    document.documentElement.lang = lang();
    if ($('hLang').value !== lang()) $('hLang').value = lang();
    $('hTitle').textContent = t(titleKey());
    $('hMachine').textContent = UNIT || '—';
    if (linkOk !== null) $('hLinkText').textContent = linkOk ? t('linkOk') : t('linkBad');
    // static labels
    [['nTitle', 'qty'], ['lReceived', 'received'], ['lNg', 'kensaNg'],
     ['lGood', 'good'], ['dTitle', 'defects'], ['dSub', 'defectsSub'], ['iTitle', 'sumTitle'], ['lStart', 'startTime'],
     ['lDate', 'date'], ['lComment', 'comment'], ['btnSubmit', 'submit'],
     ['btnReset', 'reset'], ['gTitle', 'gTitle'], ['gSub', 'gSub'], ['btnDefPhotoText', 'defPhotoBtn'], ['lDefPhotoOpt', 'optional'],
     ['sbTitle', 'sbTitle'], ['sbWorkerL', 'lblWorker']].forEach(function (p) { $(p[0]).textContent = t(p[1]); });
    $('hWorker').innerHTML = S.workers.length ? esc(S.workers.join(', ')) + (S.needsSai ? ' <span class="newbie">' + esc(t('newbie')) + '</span>' : '') : '—';
    renderSidebar();
    if (phase === 'worker') renderWorkers();
    if (phase !== 'main') return;

    // product
    if (S.背番号) {
      // same as DCP's Production product card: thumbnail + 背番号 / 品番; tap the text = 製品情報 sidebar
      var key = S.背番号 + '|' + S.品番 + '|' + (S.imageURL || '') + '|' + lang();
      if ($('pBox').getAttribute('data-k') !== key) {
        $('pBox').setAttribute('data-k', key);
        var prow = function (k, v) { return '<div class="prod-info-row"><span class="prod-info-label">' + esc(t(k)) + '</span><span class="prod-info-value">' + esc(v || '—') + '</span></div>'; };
        $('pBox').innerHTML = (S.imageURL ? '<img class="prod-info-thumb" src="' + esc(S.imageURL) + '" alt="">' : '<div class="prod-info-thumb none"></div>') +
          '<div class="prod-info-text" id="pInfoText">' + prow('lblSeban', S.背番号) + prow('lblHinban', S.品番) + '</div>';
        $('pInfoText').onclick = function () { toggleSidebar(true); };
      }
    } else {
      $('pBox').removeAttribute('data-k');
      $('pBox').innerHTML = '<span class="empty">' + esc(t(SOLO ? 'soloHint' : 'waitingProduct')) + '</span>';
    }
    if (BOXMODE) renderBoxPart();
    else {
      if (SOLO) { renderSoloPart(); renderProgress(); }
      // numbers
      var rc = receivedInfo(), ng = ngTotal();
      renderManualBtn();
      var rv = runView();
      $('vReceived').textContent = rv.received; $('vNg').textContent = rv.ng; $('vGood').textContent = rv.good;
      if ($('vGoodSub')) $('vGoodSub').textContent = rv.hold ? t('holdN', rv.hold) : '';
      renderInlineSpare();
      $('vSrc').textContent = t(srcKey(rc.src));
      $('vSrc').classList.toggle('est', rc.src === 'machine');
      if (SOLO) { $('lReceived').textContent = t('soloLbl'); $('vReceived').parentNode.classList.add('tap'); }
      if (PRESS) { $('lReceived').textContent = t('soloLbl'); $('vReceived').parentNode.classList.toggle('tap', !!S.背番号); }
      var L = S.lastLive, parts = [];
      if (MULTI) {
        laneList().forEach(function (x) { var LL = x.l.lastLive; if (LL && LL.source !== 'none') parts.push(t('laneLine', x.u, LL.pieces, LL.cutterNG) + (LL.worker ? ' (' + LL.worker + ')' : '')); });
        L = null;
      }
      if (L && L.source !== 'none') { parts.push(t('cutterPieces', L.pieces)); parts.push(t('cutterNg', L.cutterNG)); }
      if (L && L.worker) parts.push(t('cutterWorker', L.worker));
      if (SOLO) { if (lotGroups().length) parts.push(lotLine()); }
      else if (lotNumbers().length) parts.push(t('lots', lotNumbers().join(', ')));
      if (S.needsSai) parts.push(t('newbieNote'));
      if (hasTaken()) parts.push(t('carriedLine', takenQty(), carriedNg()));
      if (num(S.carriedUnboxed)) parts.push(t('carriedUnboxed', num(S.carriedUnboxed)));
      $('cutterLine').textContent = parts.join('   ·   ');
      // banners
      var bn = $('bnRun'), msg = '', kind = 'warn';
      var live = view.live;
      if (MULTI) {
        var msgs = [], allOk = true;
        Object.keys(view.mismatch || {}).forEach(function (u) { msgs.push(t('laneMismatch', u, view.mismatch[u])); allOk = false; });
        Object.keys(view.next || {}).forEach(function (u) { msgs.push(t('laneNext', u, view.next[u])); allOk = false; });
        laneList().forEach(function (x) {
          if (laneLiveOurs(x.u, x.l) || !x.l.lastLive) return;
          if (laneReset(x.u, x.l)) { msgs.push(t('laneReset', x.u)); allOk = false; }
          else if (x.l.finalPress) msgs.push(t('laneEnded', x.u));
          else if (laneSaidSubmit(x.u, x.l)) { msgs.push(t('laneEndCheck', x.u)); allOk = false; }
          else { msgs.push(t('laneQuiet', x.u)); allOk = false; }
        });
        msg = msgs.join(' / '); kind = allOk ? 'ok' : 'warn';
        live = null;
      }
      else if (PRESS) {
        // press: the DCP tablet never stops kensa. Its next run of the same product just brings new lots (no banner).
        if (live && S.背番号 && live.背番号 && live.背番号 !== S.背番号) msg = t('pressMoved', UNIT, live.背番号);
        else if (pressOffline()) msg = t('pressOffline', UNIT);
        else if (S.背番号 && !materialLots().length) msg = t('pressNoLots');
      }
      else if (S.runId && live && live.runId && live.runId !== S.runId) msg = t('runChanged', live.背番号 || '?');
      else if (!S.runId && live && S.背番号 && live.背番号 && live.背番号 !== S.背番号) msg = t('runChanged', live.背番号);
      else if (S.runId && !live && S.lastLive && cutterReset()) { msg = t('runReset'); kind = 'warn'; }
      // 「提出済み」 only with the proof (the cutter's press record of our run). No live count alone is not a submit:
      // the server may have restarted, or the cutter tablet reloaded / lost its connection.
      else if (S.runId && !live && S.lastLive && S.finalPress) { msg = t('runEnded'); kind = 'ok'; }
      else if (S.runId && !live && S.lastLive && cutterSaidSubmit()) msg = t('runEndCheck');
      else if (S.runId && !live && S.lastLive) msg = t('cutterQuiet');
      bn.textContent = msg;
      bn.className = 'banner ' + kind + (msg ? ' show' : '');
      // a cutter whose miniPC is broken / off: no live count, received comes with the shots typed on DCP
      var man = L && Array.isArray(L.manual) && L.manual.length && (!S.runId || L.runId === S.runId) ? L.manual.join(', ') : '';
      if (MULTI) man = laneList().map(function (x) { var LL = x.l.lastLive; return LL && Array.isArray(LL.manual) ? LL.manual.join(', ') : ''; }).filter(Boolean).join(', ');
      var anyLive = MULTI ? laneList().some(function (x) { return x.l.lastLive && x.l.lastLive.source !== 'none'; }) : !!(L && L.source !== 'none');
      var bi = $('bnInfo'), info = NOLINK || PRESS || !S.背番号 || (!MULTI && S.finalPress) ? '' : man ? t('manualMc', man) : !anyLive ? t('noLive') : '';
      bi.textContent = info; bi.classList.toggle('show', !!info);
    }
    renderWaitCard();
    // defects
    var grid = $('dGrid');
    if (BOXMODE && !S.box) grid.innerHTML = '<div class="muted-note">' + esc(t('noBox')) + '</div>';
    else if (!S.背番号) grid.innerHTML = '<div class="muted-note">' + esc(t('defectsNone')) + '</div>';
    else if (!defectList.length) grid.innerHTML = '<div class="muted-note">' + esc(defectListFailed ? t('defectsFail') : '…') + '</div>';
    else {
      grid.innerHTML = '';
      defectList.forEach(function (d) {
        var c = raw(S.defects[d.id]), cr = num(shownCarried()[d.id]), shown = Math.max(0, c + cr);
        var el = document.createElement('div'); el.className = 'dtile' + (shown ? ' has' : ''); el.dataset.id = d.id;
        // carried = earlier kensa parts of this run; − below this tablet's own count lowers the carried part (correction)
        el.innerHTML = (shown ? '<button class="dminus" type="button" aria-label="-1">−</button>' : '') + '<div class="dcount">' + shown + '</div><div class="dname">' +
          esc(dName(d)).replace(/\//g, '/<wbr>') + '</div>' + (cr ? '<div class="dcarried">' + esc(t('carriedTile', cr)) + (c < 0 ? ' ' + esc(t('carriedFix', -c)) : '') + '</div>' : '');
        el.onclick = function (ev) {
          if (ev.target.classList.contains('dminus')) { S.defects[d.id] = Math.max(-cr, c - 1); if (!S.defects[d.id]) delete S.defects[d.id]; }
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
    renderPhotos();
    // labels
    $('bTitle').textContent = t('labels');
    $('bSub').textContent = S.boxes.length ? t('labelsSub', goodBoxCount(), boxedQty()) : '';
    if (!$('btnPrint').classList.contains('printing') && !$('btnPrint').classList.contains('ok') && !$('btnPrint').classList.contains('err')) $('btnPrintText').textContent = t('printLabel');
    $('btnPrint').disabled = !S.背番号;
    $('btnHandover').textContent = t('handover');
    var hoWhy = handoverBlocked();
    $('btnHandover').disabled = !!hoWhy;
    $('hoNote').textContent = hoWhy; $('hoNote').style.display = hoWhy ? '' : 'none';
    $('boxEmpty').textContent = S.boxes.length ? '' : t('noBoxes');
    if ($('btnVoidLabelText')) $('btnVoidLabelText').textContent = t('voidLabel');
    if (BOXMODE) {
      $('bTitle').textContent = t('boxDone');
      var bsum = S.boxes.reduce(function (n, b) { return n + num(b.qty); }, 0);
      $('bSub').textContent = S.boxes.length ? t('labelsSub', S.boxes.length, bsum) : '';
      if (!$('btnPrint').classList.contains('printing') && !$('btnPrint').classList.contains('ok') && !$('btnPrint').classList.contains('err')) $('btnPrintText').textContent = t(MODE === 'sai' ? 'finishSai' : 'finishBox');
      $('btnPrint').disabled = !S.box;
      $('boxEmpty').textContent = S.boxes.length ? '' : t('noneDone');
      $('boxList').innerHTML = S.boxes.map(function (b, i) {
        return '<div class="boxrow"><span class="lay ' + esc(b.layout) + '">' + esc(layoutText(b.layout)) + '</span><span class="bid">' + esc(b.boxId || ('#' + (i + 1))) +
          '<br><small>' + esc(t('inQty')) + ' ' + esc(b.qtyIn) + ' · NG ' + esc(b.ng) + (b.spare && b.spare.length ? ' · ' + esc(t('spareQty')) + ' ' + b.spare.reduce(function (n, x) { return n + num(x.qty); }, 0) : '') +
          '</small></span><span class="bq">' + esc(b.qty) + '</span><button type="button" class="rp" data-rp="' + i + '">' + esc(t('reprint')) + '</button></div>';
      }).reverse().join('');
      return;
    }
    $('boxList').innerHTML = S.boxes.map(function (b, i) {
      return '<div class="boxrow"><span class="lay ' + esc(b.layout) + '">' + esc(layoutText(b.layout)) + '</span><span class="bid">' +
        esc(b.boxId || ('#' + (i + 1))) + (b.partial ? ' · ' + esc(t('partial').replace(/（.*|\s*\(.*/, '')) : '') +
        (b.hold ? '<br><small>' + esc(holdReasonText(b.holdReason)) + (b.holdNote ? ' · ' + esc(b.holdNote) : '') + '</small>' : '') + '</span><span class="bq">' + esc(b.qty) + '</span></div>';
    }).reverse().join('');
  }

  /* ---------------- defect photos (optional): taken on 検査, shown in 画像 like DCP's gallery ----------------
     The jpegs live in IndexedDB (not localStorage: its few MB would fill up); S keeps { id, at }.
     clearRun (submit / reset / closed) deletes them; at start, photos nobody refers to (ghosts) are deleted too. */
  var MAX_PHOTOS = 10;
  var PDB = (function () {
    var _db = null;
    function open() {
      if (_db) return Promise.resolve(_db);
      return new Promise(function (res, rej) {
        var r = indexedDB.open('ozeKensaPhotos', 1);
        r.onupgradeneeded = function (e) { e.target.result.createObjectStore('photos', { keyPath: 'id' }); };
        r.onsuccess = function (e) { _db = e.target.result; res(_db); };
        r.onerror = function (e) { rej(e.target.error); };
      });
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (res, rej) {
          var tx = db.transaction('photos', mode), req = fn(tx.objectStore('photos'));
          tx.oncomplete = function () { res(req && req.result); };
          tx.onerror = function (e) { rej(e.target.error); }; tx.onabort = function (e) { rej(e.target.error); };
        });
      });
    }
    return {
      put: function (rec) { return run('readwrite', function (st) { return st.put(rec); }); },
      all: function () { return run('readonly', function (st) { return st.getAll(); }); },
      del: function (ids) { return run('readwrite', function (st) { ids.forEach(function (id) { st.delete(id); }); return null; }); }
    };
  })();
  var photoData = {};            // id -> base64 (loaded from IndexedDB)
  var photosReady = Promise.resolve();
  function dropPhotos(ids) {
    ids = (ids || []).filter(Boolean); if (!ids.length) return;
    ids.forEach(function (id) { delete photoData[id]; });
    PDB.del(ids).catch(function (e) { console.warn('[OZE kensa] photo delete failed', e); });
  }
  // start: move photos kept in localStorage by an older version into IndexedDB, load ours, delete ghosts
  async function loadPhotos() {
    try {
      var moved = false;
      for (var i = 0; i < S.photos.length; i++) {
        var p = S.photos[i];
        if (p && p.b64 && !p.id) { var id = uid('kph'); await PDB.put({ id: id, page: LS_KEY, b64: p.b64, at: p.at || '', savedAt: Date.now() }); S.photos[i] = { id: id, at: p.at || '' }; moved = true; }
      }
      if (moved) save();
      var recs = (await PDB.all()) || [], mine = {}, ghosts = [], now = Date.now();
      S.photos.forEach(function (p) { if (p && p.id) mine[p.id] = true; });
      recs.forEach(function (r) {
        if (mine[r.id]) photoData[r.id] = r.b64;
        else if (r.page === LS_KEY) ghosts.push(r.id);   // ours but no longer referred to; other pages: FreyaStorage.sweep (asks first)
      });
      var before = S.photos.length;
      S.photos = S.photos.filter(function (p) { return p && photoData[p.id]; });   // its jpeg is gone: drop the entry
      if (S.photos.length !== before) save();
      if (ghosts.length) { console.log('[OZE kensa] deleting', ghosts.length, 'leftover photo(s)'); dropPhotos(ghosts); }
    } catch (e) { console.warn('[OZE kensa] photo store unavailable', e); }
    render();
  }
  var X_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" style="vertical-align:-2px"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  function photoTag(i) { var p = S.photos[i], at = p && p.at ? ' · ' + p.at : ''; return t('defPhoto') + ' ' + (i + 1) + at; }
  function renderPhotos() {
    var n = S.photos.length, c = $('defPhotoCount');
    c.textContent = n ? t('defPhotoCount', n) : ''; c.style.display = n ? '' : 'none';
    $('btnDefPhoto').classList.toggle('full', n >= MAX_PHOTOS);
    var g = $('imageGallery');
    var cards = S.photos.map(function (p, i) {
      return '<div class="gallery-thumb" data-ph="' + i + '">' +
        '<button type="button" class="thumb-edit-btn" data-ph-del="' + i + '">' + X_SVG + ' ' + esc(t('photoDelete')) + '</button>' +
        (photoData[p.id] ? '<img src="data:image/jpeg;base64,' + photoData[p.id] + '" alt="">' : '') +
        '<span class="thumb-tag">' + esc(photoTag(i)) + '</span></div>';
    }).join('');
    g.innerHTML = '<div class="gallery-section"><div class="gallery-section-head">' + esc(t('defPhoto')) +
      '<span class="gallery-count">' + esc(t('defPhotoCount', n)) + '</span><span class="opt">' + esc(t('optional')) + '</span></div>' +
      (n ? '<div class="image-gallery">' + cards + '</div>'
        : '<div class="gallery-empty gallery-empty-box"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.6"/><polyline points="4 17 9 12 13 16 16.5 12.5 20 16"/></svg><p>' + esc(t('photoEmpty')) + '</p></div>') +
      '</div>';
  }
  function takeDefectPhoto() {
    if (!S.背番号) return toast(t(SOLO ? 'lockScan' : 'lockProduct'), 3000);
    if (S.photos.length >= MAX_PHOTOS) return toast(t('defPhotoMax', MAX_PHOTOS), 3500);
    $('photoInput').click();
  }
  async function galleryClick(ev) {
    var del = ev.target.closest('[data-ph-del]');
    if (del) {
      ev.stopPropagation();
      var i = +del.getAttribute('data-ph-del');
      var ok = await modal(t('defPhotoDel'), '', [{ label: t('photoDelete'), kind: 'danger', value: true }, { label: t('cancel'), value: false }]);
      if (ok && S.photos[i]) { var gone = S.photos.splice(i, 1)[0]; save(); dropPhotos([gone.id]); render(); }
      return;
    }
    var th = ev.target.closest('[data-ph]');
    if (th) { var k = +th.getAttribute('data-ph'); if (S.photos[k] && photoData[S.photos[k].id]) openPreview('data:image/jpeg;base64,' + photoData[S.photos[k].id], photoTag(k)); }
  }
  function photoImages(body) {
    return S.photos.filter(function (p) { return photoData[p.id]; }).map(function (p, i) {
      return { base64: photoData[p.id], label: '不良写真', seq: i + 1, at: p.at || '', sebanggo: S.背番号, date: body.Date, worker: body.Worker_Name, factory: FACTORY, machine: UNIT };
    });
  }
  function readPhoto(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () {
        var max = 1024, w = im.naturalWidth, h = im.naturalHeight, k = Math.min(1, max / Math.max(w, h));
        var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.72).split(',')[1]);
      };
      im.onerror = function (e) { URL.revokeObjectURL(url); reject(e); };
      im.src = url;
    });
  }

  /* ---------------- labels (P5) ---------------- */
  // good pieces in printed boxes (hold boxes are not good: see holdQty)
  function boxedQty() { return (S.boxes || []).reduce(function (n, b) { return n + (b.hold ? 0 : num(b.qty)); }, 0); }
  function goodBoxCount() { return (S.boxes || []).filter(function (b) { return !b.hold; }).length; }
  function spareTotal() { return (S.spare || []).reduce(function (n, x) { return n + num(x.qty); }, 0); }
  // pieces that can still go into boxes: good + spare (used or waiting) - already boxed
  // what the screen shows for an inline run inspected in parts: the WHOLE run (DCP's good so far, every defect tile),
  // so received / NG / good match the tiles and DCP. The record still holds only this tablet's part (receivedInfo, ngTotal).
  // Only after the cutter's tablet gave the run back (hand-over / give-back). A kensa that starts after an earlier kensa
  // submit of the same run (shift change: member 1 submits, member 2 goes on) starts fresh: 0 received, 0 NG, plain tiles.
  function showWholeRun() { return !BOXMODE && !MULTI && !!S.handbackAt && hasTaken(); }
  function shownCarried() { return showWholeRun() ? carried() : {}; }
  function runView() {
    var rc = receivedInfo(), cr = shownCarried(), per = {};
    var hasEarlier = showWholeRun();
    Object.keys(cr).forEach(function (id) { per[id] = num(cr[id]); });
    Object.keys(S.defects).forEach(function (id) { per[id] = Math.max(0, num(per[id]) + raw(S.defects[id])); });
    var received = rc.src === 'wait' && !hasEarlier ? 0 : hasEarlier ? Math.max(0, num(rc.whole)) : rc.qty;
    var ng = Object.keys(per).reduce(function (n, id) { return n + num(per[id]); }, 0);
    if (!hasEarlier) { received = rc.qty; ng = ngTotal(); }
    return { received: received, ng: ng, hold: holdQty(), good: Math.max(0, received - ng - holdQty()), perDefect: per, hasEarlier: hasEarlier, rc: rc };
  }
  // NG can never be more than the pieces: whole run, received + spare (used on labels + waiting). null = fine
  function ngOverInfo() {
    if (BOXMODE) return null;
    var rv = runView(), sp = num(S.spareUsed) + spareTotal();
    return rv.ng > rv.received + sp ? { ng: rv.ng, have: rv.received + sp, spare: sp } : null;
  }
  async function blockNgOver() {
    var o = ngOverInfo(); if (!o) return false;
    await modal(t('ngOver'), esc(t('ngOverText', o.ng, o.have, o.spare)), [{ label: t('back'), kind: 'primary', value: true }]);
    goTab('kensa');
    return true;
  }
  function boxable() { return goodQty() + num(S.spareUsed) + spareTotal() + num(S.carriedUnboxed) + correctionTotal(); }
  function unboxed() { return Math.max(0, boxable() - boxedQty()); }
  function layoutText(l) { return t(l === 'final' ? 'layFinal' : l === 'saiPending' ? 'laySai' : l === 'spare' ? 'laySpare' : l === 'hold' ? 'layHold' : 'layNone'); }
  // printed on the label: always Japanese, whatever the screen language
  function labelMark(l) { return TXT[l === 'final' ? 'layFinal' : l === 'saiPending' ? 'laySai' : l === 'spare' ? 'laySpare' : l === 'hold' ? 'layHold' : 'layNone'][0]; }
  // NG counted since the previous box (per-box defects for the box's kensa stage)
  function defectsSinceLastBox() {
    var out = [], prev = S.ngAtLastBox || {};
    defectsPayload().forEach(function (d) { var c = d.count - num(prev[d.id]); if (c > 0) out.push({ id: d.id, jp: d.jp, en: d.en, count: c }); });
    return out;
  }
  // same .lbx choice as DCP interactive's printLabel()
  function templateName() {
    var L = S.label || {}, seb = S.背番号;
    if (/\.lbx$/i.test(String(L.labelTemplate || '').trim())) return String(L.labelTemplate).trim();
    if (L.SRS === '有り') return 'SRS3.lbx';
    if (seb === 'NC2') return 'NC21.lbx';
    if (seb === 'RA01' || seb === 'RA02') return '311BPlr2.lbx';
    return 'sample6.lbx';
  }
  // Templates with a "mark" text field + "markbox" (a box for the re-inspector's name / inkan): 再検査待ち on
  // sample6's black bar, SRS3's SRS cell. The box prints only when markbox is sent (brotherPrinterSend.py 1.5.3).
  // Other templates, and Smooth Print (the tablet's own .lbx may be the old one), get the mark in front of the box ID.
  var MARK_FIELD_TEMPLATES = ['sample6.lbx', 'SRS3.lbx'];
  function markToSetsubi(query) {
    var m = /(?:^|&)text_mark=([^&]*)/.exec(query);
    if (!m) return query;
    var mark = ''; try { mark = decodeURIComponent(m[1]); } catch (e) { mark = m[1]; }
    query = query.replace(/(^|&)text_mark(box)?=[^&]*/g, '').replace(/^&/, '');
    if (!mark) return query;
    return query.replace(/(^|&)text_setsubi=([^&]*)/, function (all, pre, v) {
      var name = ''; try { name = decodeURIComponent(v); } catch (e) { name = v; }
      return pre + 'text_setsubi=' + encodeURIComponent(mark + (name ? ' ' + name : ''));
    });
  }
  // lots: cutting dates (yyyymmdd) of a solo / sai box -> they are the 加工日 text (no kensa time)
  function buildQuery(qty, boxId, layout, dateText, spareList, lots) {
    var L = S.label || {}, date = dateText || S.date || jstDate();
    var dateT = lots && lots.length ? lots.join(' / ') : date + ' - ' + jstHM();
    var qr = (S.品番 || S.背番号) + ',' + qty + (boxId ? ',' + boxId : '');
    var lay = layout === 'none' ? (S.needsSai ? 'saiPending' : 'final') : layout;
    var mark = labelMark(lay);
    var f = {
      filename: templateName(), size: 'RollW62', copies: 1,
      text_品番: S.品番, text_車型: S.モデル, text_収容数: qty, text_背番号: S.背番号, text_RL: L.RL || '',
      text_材料: L.材料 || '', text_色: L.色 || '', text_DateT: dateT,
      text_setsubi: mark + (boxId ? ' ' + boxId : ''), barcode_barcode: qr
    };
    if (lay === 'saiPending' && MARK_FIELD_TEMPLATES.indexOf(f.filename) >= 0) {   // 再検査待ち: large, in its own field
      f.text_mark = mark; f.text_markbox = ' '; f.text_setsubi = boxId || '';   // markbox: the sign/hanko box
    } else if (lay === 'hold' && MARK_FIELD_TEMPLATES.indexOf(f.filename) >= 0) {   // 保留品: large, in its own field (no sign box)
      f.text_mark = mark; f.text_setsubi = boxId || '';
    }
    var sp = spareLabelText(spareList);   // 予備 <date> - <n>pcs: own field, or after the box ID on other templates
    if (sp) { if (SPARE_FIELD_TEMPLATES.indexOf(f.filename) >= 0) f.text_spare = sp; else f.text_setsubi = (f.text_setsubi ? f.text_setsubi + ' ' : '') + sp; }
    return Object.keys(f).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(f[k] == null ? '' : f[k]); }).join('&');
  }

  // printers: setsubiDB labelPrinterIP of the unit's machines; print PC = the machine's IP (Apps Script lookup)
  var printer = { ip: '', host: '', loaded: false };
  var IP_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
  async function loadPrinters() {
    try {
      var names = UNIT_MACHINES.concat([UNIT, MACHINE_PARAM]).filter(function (v, i, a) { return v && a.indexOf(v) === i; });
      var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'setsubiDB', query: { name: { $in: names } } });
      var list = Array.isArray(r.body) ? r.body : [];
      var hit = list.filter(function (x) { return x && !x._archived && x.labelPrinterIP; })[0];
      if (hit) printer.ip = String(hit.labelPrinterIP).trim();
    } catch (e) { console.warn('[OZE kensa] setsubiDB lookup failed', e); }
    // every machine of the unit can be the print PC (its miniPC): IPs in unit order, cached per machine
    var hosts = [];
    for (var i = 0; i < UNIT_MACHINES.length; i++) {
      var m = UNIT_MACHINES[i], cacheKey = 'ozeKensaPrintHost:' + m, ip = '';
      try { ip = localStorage.getItem(cacheKey) || ''; } catch (e) { }
      try {
        var res = await fetch(IP_URL + '?filter=' + encodeURIComponent(m), { signal: AbortSignal.timeout(10000) });
        var got = (await res.text()).replace(/"/g, '').trim();
        if (IP_RE.test(got)) { ip = got; try { localStorage.setItem(cacheKey, got); } catch (e) { } }
      } catch (e) { console.warn('[OZE kensa] print PC lookup failed for ' + m + ' (cached: ' + (ip || 'none') + ')', e); }
      if (IP_RE.test(ip) && !hosts.some(function (h) { return h.ip === ip; })) hosts.push({ machine: m, ip: ip });
    }
    printer.hosts = hosts;
    printer.host = hosts.length ? hosts[0].ip : '';
    printer.loaded = true;
  }
  // Grouped unit: the first machine's miniPC whose print server answers /health, else the next one; the one that
  // answered is used for 30 s without asking again. Nobody answers: the first one (print falls back to Smooth Print).
  var hostOkAt = 0;
  async function pickHost(fresh, skip) {
    if (!printer.loaded) await loadPrinters();
    var hosts = (printer.hosts || []).filter(function (h) { return h.ip !== skip; });   // skip = the miniPC that just failed
    if (hosts.length <= 1) return hosts.length ? hosts[0].ip : printer.host;
    if (!fresh && hostOkAt && Date.now() - hostOkAt < 30000) return printer.host;
    var order = hosts.map(function (h) { return h.ip; });
    if (printer.host && order.indexOf(printer.host) > 0) order = [printer.host].concat(order.filter(function (x) { return x !== printer.host; }));
    for (var i = 0; i < order.length; i++) {
      try {
        var r = await fetch('http://' + order[i] + ':' + PRINT_PORT + '/health', { cache: 'no-store', signal: AbortSignal.timeout(2500) });
        if (r.ok) { printer.host = order[i]; hostOkAt = Date.now(); return printer.host; }
      } catch (e) { /* that miniPC's print server is down: try the next machine's */ }
    }
    hostOkAt = 0; printer.host = hosts[0].ip;
    return printer.host;
  }
  function hostMachine() {
    var h = (printer.hosts || []).filter(function (x) { return x.ip === printer.host; })[0];
    return h ? h.machine : (UNIT_MACHINES[0] || '');
  }
  function printState(state, msg) {
    var b = $('btnPrint'); b.classList.remove('printing', 'ok', 'err');
    clearTimeout(printState._t);
    if (state) b.classList.add(state);
    $('btnPrintText').textContent = state === 'printing' ? t('printing') : state === 'ok' ? t('printOk') : state === 'err' ? t('printErr') + (msg ? ' · ' + msg : '') : t('printLabel');
    if (state === 'ok' || state === 'err') printState._t = setTimeout(function () { printState(''); render(); }, state === 'ok' ? 3000 : 6000);
    syncQuickPrint();
  }
  // 1. miniPC brotherPrinterSend.py; 2. Smooth Print on the tablet (not after a printer error: double label risk)
  async function sendPrint(query) {
    printState('printing');
    if (!printer.loaded) await loadPrinters();
    var ps = pset(), pip = chosenPrinterIP();   // 設定: tablet's printer / Smooth Print only
    var host = ps.method !== 'smooth' && IP_RE.test(pip) ? await pickHost() : '';
    if (ps.method !== 'smooth' && IP_RE.test(pip) && IP_RE.test(host)) {
      try {
        var send = function (h) {
          return fetch('http://' + h + ':' + PRINT_PORT + '/print?' + query + '&printer=' + encodeURIComponent(pip), { cache: 'no-store', signal: AbortSignal.timeout(20000) });
        };
        var res;
        try { res = await send(host); }
        catch (e1) {
          // connection failed (not a timeout: that one may have printed): ask again, use the other machine's miniPC
          if (e1 && e1.name === 'TimeoutError') throw e1;
          var other = await pickHost(true, host);
          if (!IP_RE.test(other) || other === host) throw e1;
          res = await send(other);
          printer.host = other; hostOkAt = Date.now();   // this one worked: use it first next time
        }
        var j = {}; try { j = await res.json(); } catch (e) { }
        if (res.ok && j.ok) { printState('ok'); return true; }
        if (j.printerError) { printState('err', j.error || ''); toast(t('printerError', j.error || '?'), 6000); return false; }
        console.warn('[OZE kensa] print PC failed, Smooth Print:', j.error || res.status);
      } catch (e) { console.warn('[OZE kensa] print PC not reachable, Smooth Print:', e && e.message); }
    }
    query = markToSetsubi(query);   // Smooth Print: the tablet's .lbx may have no "mark" field
    if (/iphone|ipad|ipod/i.test(navigator.userAgent)) {
      location.href = 'brotherwebprint://print?' + query;
      setTimeout(function () { printState('ok'); }, 2500);
      return true;
    }
    try {
      var r2 = await fetch('http://localhost:8088/print?' + query, { signal: AbortSignal.timeout(20000) });
      var txt = await r2.text();
      if (txt.indexOf('<result>SUCCESS</result>') >= 0) { printState('ok'); return true; }
      printState('err', /coveropen/i.test(txt) ? 'Cover open' : '');
    } catch (e) { printState('err', 'Smooth Print'); }
    return false;
  }

  // 保留品 quick reasons (same ids as OZE_HOLD_REASONS in server.js); label text is stored with the box too
  var HOLD_REASONS = [
    { id: 'quality', ja: '品質確認待ち', en: 'Waiting for a quality check', pt: 'Aguardando verificação de qualidade' },
    { id: 'appearance', ja: '外観の疑い', en: 'Doubtful appearance', pt: 'Aparência duvidosa' },
    { id: 'dimension', ja: '寸法確認', en: 'Size check', pt: 'Verificação de medida' },
    { id: 'dirt', ja: '異物・汚れ', en: 'Foreign matter / dirt', pt: 'Corpo estranho / sujeira' },
    { id: 'leader', ja: '上司の判断待ち', en: 'Waiting for the leader', pt: 'Aguardando o líder' },
    { id: 'other', ja: 'その他', en: 'Other', pt: 'Outro' }
  ];
  function holdReasonText(id, ja) {
    var r = HOLD_REASONS.filter(function (x) { return x.id === id; })[0]; if (!r) return id || '';
    var l = ja ? 'ja' : lang(); return l === 'ja' ? r.ja : l === 'pt' ? r.pt : r.en;
  }
  // the print dialog: full / partial / 保留品 / reprint
  function askBox() {
    return new Promise(function (resolve) {
      var cap = S.収容数, left = unboxed();
      var html = '<div class="muted-note" style="margin-bottom:12px">' + esc(t('boxInfo', left, cap || '—')) + '</div>' +
        (S.needsSai ? '<div class="warnline">' + esc(t('newbieNote')) + '</div>' : '') +
        (!cap ? '<div class="warnline">' + esc(t('noCapacity')) + '</div>' : '') +
        '<div class="choice">' +
        (cap ? '<button type="button" class="btn primary block" data-v="full"><span>' + esc(t('full')) + '</span><small>' + esc(t('fullSub', cap)) + '</small></button>' : '') +
        '<button type="button" class="btn ghost block" data-v="partial"><span>' + esc(t('partial')) + '</span><small>' + esc(t('partialSub')) + '</small></button>' +
        '<button type="button" class="btn ghost block hold-btn" data-v="hold"><span>' + esc(t('hold')) + '</span><small>' + esc(t('holdSub')) + '</small></button>' +
        (S.boxes.length ? '<button type="button" class="btn ghost block" data-v="reprint"><span>' + esc(t('reprint')) + '</span><small>' + esc(t('reprintSub')) + '</small></button>' : '') +
        (window.OzeVoidLabel ? '<button type="button" class="btn ghost block void-btn" data-v="void"><span>' + esc(t('voidLabel')) + '</span><small>' + esc(t('voidLabelSub')) + '</small></button>' : '') +
        '<button type="button" class="btn ghost block" data-v="cancel">' + esc(t('cancel')) + '</button></div>';
      $('mdlTitle').textContent = t('boxTitle'); $('mdlBody').innerHTML = html; $('mdlBtns').innerHTML = '';
      $('mdl').classList.add('show');
      $('mdlBody').onclick = function (ev) {
        var b = ev.target.closest('button[data-v]'); if (!b) return;
        var v = b.getAttribute('data-v');
        if (v === 'full') { close(); resolve({ kind: 'full', qty: cap }); }
        else if (v === 'cancel') { close(); resolve({ kind: 'cancel' }); }
        else if (v === 'partial') askQty(left > 0 && (!cap || left < cap) ? left : '');
        else if (v === 'reprint') askReprint();
        else if (v === 'hold') askHold();
        else if (v === 'void') { close(); resolve({ kind: 'cancel' }); setTimeout(openVoidLabel, 0); }
      };
      // 保留品: quantity + quick reason (その他 = typed). No default count: hold pieces are a decision, not the rest.
      async function askHold() {
        var reason = '';
        close();
        var hq = num(await keypadAsk(t('holdTitle')));
        if (!hq) return resolve({ kind: 'cancel' });
        $('mdlTitle').textContent = t('holdN', hq) + ' · ' + t('holdReason');
        $('mdl').classList.add('show');
        $('mdlBody').innerHTML = '' +
          '<div class="hold-reasons">' + HOLD_REASONS.map(function (r) {
            return '<button type="button" data-h="' + r.id + '">' + esc(holdReasonText(r.id)) + '</button>';
          }).join('') + '</div>' +
          '<div id="phOtherRow" style="display:none;margin-top:8px"><input id="phOther" type="text" maxlength="120" placeholder="' + esc(t('holdOtherPh')) + '"></div>' +
          '<div class="choice" style="margin-top:14px"><button type="button" class="btn primary block" data-q="ok" disabled>' + esc(t('holdOk')) + '</button>' +
          '<button type="button" class="btn ghost block" data-q="cancel">' + esc(t('cancel')) + '</button></div>';
        var other = $('phOther'), ok = $('mdlBody').querySelector('[data-q="ok"]');
        function sync() { ok.disabled = !reason || (reason === 'other' && !other.value.trim()); }
        other.oninput = sync;
        $('mdlBody').onclick = function (ev) {
          var h = ev.target.closest('button[data-h]');
          if (h) {
            reason = h.getAttribute('data-h');
            $('mdlBody').querySelectorAll('button[data-h]').forEach(function (x) { x.classList.toggle('on', x === h); });
            $('phOtherRow').style.display = reason === 'other' ? '' : 'none';
            if (reason === 'other') setTimeout(function () { other.focus(); }, 50);
            sync(); return;
          }
          var b = ev.target.closest('button[data-q]'); if (!b) return;
          if (b.getAttribute('data-q') === 'cancel') { close(); return resolve({ kind: 'cancel' }); }
          if (ok.disabled) return;
          close(); resolve({ kind: 'hold', qty: hq, reason: reason, note: reason === 'other' ? other.value.trim() : '' });
        };
      }
      function close() { $('mdl').classList.remove('show'); $('mdlBody').onclick = null; }
      // the page's number keypad (no tablet keyboard); the unboxed good count is suggested
      async function askQty(def) {
        close();
        var q = num(await keypadAsk(t('qtyTitle'), def));
        if (!q) return resolve({ kind: 'cancel' });
        resolve({ kind: cap && q >= cap ? 'full' : 'partial', qty: q });
      }
      function askReprint() {
        $('mdlTitle').textContent = t('reprintPick');
        $('mdlBody').innerHTML = '<div class="choice">' + S.boxes.map(function (b, i) {
          return '<button type="button" class="btn ghost block" data-r="' + i + '"><span>' + esc(b.boxId || ('#' + (i + 1))) +
            '</span><small>' + esc(b.qty) + ' · ' + esc(layoutText(b.layout)) + '</small></button>';
        }).reverse().join('') + '<button type="button" class="btn ghost block" data-r="x">' + esc(t('cancel')) + '</button></div>';
        $('mdlBody').onclick = function (ev) {
          var b = ev.target.closest('button[data-r]'); if (!b) return;
          close();
          var r = b.getAttribute('data-r');
          resolve(r === 'x' ? { kind: 'cancel' } : { kind: 'reprint', index: +r });
        };
      }
    });
  }

  var _printBusy = false;
  async function printBox(forced) {
    if (_printBusy) return;
    if (!S.背番号) return toast(t('noProduct'));
    var d = forced || await askBox();
    if (!d || d.kind === 'cancel') return;
    _printBusy = true;
    try {
      if (d.kind === 'reprint') {
        var old = S.boxes[d.index]; if (!old || !old.query) return;
        old.reprints = (old.reprints || 0) + 1; save();
        await sendPrint(old.query);
        return;
      }
      var qty = num(d.qty), hold = d.kind === 'hold', partial = d.kind === 'partial';
      if (hold && qty > unboxed() && !PRESS) {
        var goH = await modal(t('holdOver', unboxed()), '', [{ label: t('holdOk'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
        if (!goH) return;
      } else if (!hold && !PRESS && boxedQty() + qty > boxable() && !(SOLO && !soloTotal())) {   // solo / sai: boxes may be labelled before any label is counted
        var go = await modal(t('overGood', boxedQty() + qty - boxable()), '', [{ label: t('printLabel'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
        if (!go) return;
      }
      printState('printing');
      // a hold box takes no NG and no spare: those go with the next normal box
      var sinceNg = hold ? [] : defectsSinceLastBox(), ngBox = sinceNg.reduce(function (n, x) { return n + x.count; }, 0);
      var L = S.lastLive || {}, boxLots = [];
      // material lots on the cutter(s) now. MULTI (3+ machines): S.lastLive stays empty, every lane keeps its own
      // lastLive -> take the lots of all lanes (before this, MULTI boxes were saved with lots: []).
      var liveLots = MULTI
        ? laneList().reduce(function (a, x) { return a.concat((x.l.lastLive && x.l.lastLive.lots) || []); }, [])
        : (L.lots || []);
      liveLots = liveLots.filter(function (l, i, a) {
        return l && l.lotNumber && a.findIndex(function (m) { return m && m.lotNumber === l.lotNumber && (m.machine || null) === (l.machine || null); }) === i;
      });
      // pieces per lot in this box (estimate, see lotPiecesForBox); without it the box keeps the plain lot list
      var lotPlan = (!PRESS && !SOLO && !SAI) ? lotPiecesForBox(qty + ngBox - usePcs, qty - usePcs) : null;
      var liveWorker = MULTI
        ? laneList().map(function (x) { return x.l.lastLive && x.l.lastLive.worker; }).filter(function (w, i, a) { return w && a.indexOf(w) === i; }).join(', ')
        : (L.worker || '');
      // every spare waiting goes into this box (then the spare card shows it as used)
      var useSpare = hold ? [] : (S.spare || []).slice(), usePcs = useSpare.reduce(function (n, x) { return n + num(x.qty); }, 0);
      var body = {
        boxUid: uid('kbox'), runId: (MULTI ? ((laneList()[0] || {}).l || {}).runId : S.runId) || null, 背番号: S.背番号, 品番: S.品番, モデル: S.モデル,
        machines: UNIT_MACHINES, factory: FACTORY, worker: liveWorker, printedAt: new Date().toISOString(),
        qtyLabel: qty, qtyFull: S.収容数 || null, partial: partial, sparePieces: usePcs, productionLot: S.date || jstDate(),
        lots: (lotPlan ? lotPlan.lots.filter(function (l) { return l.pieces > 0; }).map(function (l) { return { source: 'material', lotNumber: l.lotNumber, machine: l.machine, pieces: l.pieces, approx: true }; })
          : (PRESS ? pressBoxLots().map(function (n) { return { lotNumber: n }; }) : liveLots).map(function (l) { return { source: 'material', lotNumber: l.lotNumber, machine: l.machine || null }; }))
          .concat(useSpare.map(function (x) { return { source: 'spare', lotNumber: x.lotNumber || null, sourceBoxId: x.sourceBoxId || null, qty: x.qty, prodDate: x.prodDate || null }; })),
        stage: { stageUid: uid('kst'), process: 'kensa', kind: SAI ? 'sai' : SOLO ? 'solo' : 'inline', workers: S.workers, sessionId: S.sessionId, machine: UNIT,
          qtyIn: qty + ngBox - usePcs, ngTotal: ngBox, defects: sinceNg, qtyOut: qty,
          spareAdded: useSpare.map(function (x) { return { lotNumber: x.lotNumber || null, sourceBoxId: x.sourceBoxId || null, qty: x.qty, prodDate: x.prodDate || null }; }) }
      };
      if (SOLO) {
        // no cutter run behind it: the chain starts with 'stock', the cutting-label boxes scanned so far are its sources
        var srcs = S.sources || [];
        body.sourceBoxIds = srcs.map(function (x) { return x.boxId; }).filter(Boolean);
        body.lots = srcs.reduce(function (a, x) { return a.concat((x.lots || []).map(function (l) { return { source: 'box', lotNumber: l, sourceBoxId: x.boxId || null }; })); }, []).concat(body.lots);
        if (!hold) body.legacyStock = true;
        // the new box inherits the cutting date(s) of what went into it: productionLot = the oldest, productionLots = all
        boxLots = lotsForBox(qty - usePcs, ngBox);
        if (boxLots.length) { body.productionLot = ymdDash(boxLots[0]) || body.productionLot; body.productionLots = boxLots; }
      }
      if (hold) {
        body.partial = false;
        body.stage.hold = true; body.stage.holdReason = d.reason; body.stage.holdReasonText = holdReasonText(d.reason, true); body.stage.holdNote = d.note || '';
      }
      var boxId = null, layout = 'none', nbLots = null;
      try {
        var r = await api('POST', '/api/oze-boxes', body, 15000);
        if (r.ok && r.body.boxId) { boxId = r.body.boxId; layout = r.body.layout || 'final'; }
        else console.warn('[OZE kensa] box ID refused', r.status, r.body);
      } catch (e) { console.warn('[OZE kensa] box ID not issued', e); }
      if (!boxId) toast(t('noIdPrinted'), 5000);
      if (hold) layout = 'hold';   // also without an ID (server down): the paper must say 保留品
      // solo / sai: 加工日 on the label = the 製造ロット (cutting date) of the pieces, not the kensa date
      var query = buildQuery(qty, boxId, layout, null, useSpare, boxLots);
      if (boxLots.length) nbLots = boxLots;
      var nb = { boxId: boxId, qty: qty, partial: partial, layout: layout, query: query, at: body.printedAt, reprints: 0, spare: useSpare };
      if (nbLots) nb.lots = nbLots;
      if (hold) { nb.hold = true; nb.holdReason = d.reason; nb.holdNote = d.note || ''; }
      S.boxes.push(nb);
      if (lotPlan) { S.lotPos = S.lotPos || {}; Object.keys(lotPlan.moves).forEach(function (k) { S.lotPos[k] = lotPlan.moves[k]; }); }
      S.spareUsed = num(S.spareUsed) + usePcs; S.spare = (S.spare || []).filter(function (x) { return useSpare.indexOf(x) < 0; });
      if (!hold) { S.ngAtLastBox = {}; defectsPayload().forEach(function (x) { S.ngAtLastBox[x.id] = x.count; }); }
      save(); render(); scheduleHeartbeat();
      await sendPrint(query);
    } finally { _printBusy = false; }
  }

  /* ---------------- solo / sai: box modes (P7) ---------------- */
  var pend = [], pendLoaded = false, scanner = null;
  // QR "品番,qty,boxId" | old label "品番,収容数" | a typed box ID | a 背番号 alone (kanban QR, e.g. "1TD")
  function parseScan(text) {
    var tx = String(text || '').trim(); if (!tx) return null;
    var parts = tx.split(',').map(function (x) { return x.trim(); });
    if (parts.length >= 3 && parts[2]) return { boxId: parts[2], hinban: parts[0], qty: num(parts[1]) };
    if (parts.length === 2 && num(parts[1])) return { legacy: true, hinban: parts[0], qty: num(parts[1]) };
    if (parts.length === 1 && /-B\d+$/i.test(parts[0])) return { boxId: parts[0] };
    if (parts.length === 1 && parts[0].length <= 30 && !/\s/.test(parts[0])) return { sebOnly: true, seb: parts[0] };
    return null;
  }
  // opts.sub: line under the title; opts.manual: label of a big button that resolves { manual: true } (no typed field then, like DCP)
  function scanDialog(title, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      $('scanTitle').textContent = title; $('scanMsg').textContent = '';
      $('scanSub').textContent = opts.sub || ''; $('scanSub').style.display = opts.sub ? '' : 'none';
      var noTyped = opts.noTyped || (opts.manual && !opts.keepTyped);    // keepTyped: typed field next to the manual button (hand scanners)
      $('scanTyped').style.display = noTyped ? 'none' : ''; $('scanOk').style.display = noTyped ? 'none' : '';
      $('scanManBtn').style.display = opts.manual ? '' : 'none'; $('scanManBtn').textContent = opts.manual || '';
      var mi = $('scanManual'); mi.value = ''; mi.placeholder = t('scanManualPh');
      $('scanCancel').textContent = t('cancel');
      $('scanOv').classList.add('show');
      var done = false;
      function finish(v) {
        if (done) return; done = true;
        var sc = scanner; scanner = null;
        $('scanOv').classList.remove('show');
        var stop = Promise.resolve();
        try { if (sc) stop = sc.stop().then(function () { try { sc.clear(); } catch (e) { } }).catch(function () { }); } catch (e) { }
        stop.then(function () { resolve(v); });
      }
      $('scanOk').onclick = function () { var v = mi.value.trim(); if (v) finish(v); };
      mi.onkeydown = function (e) { if (e.key === 'Enter') { var v = mi.value.trim(); if (v) finish(v); } };
      $('scanCancel').onclick = function () { finish(null); };
      $('scanManBtn').onclick = function () { finish({ manual: true }); };
      if (typeof Html5Qrcode !== 'function') { $('scanMsg').textContent = t('scanNoCam'); return; }
      try {
        scanner = new Html5Qrcode('scanReader');
        scanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 220, height: 220 } },
          function (text) { finish(String(text || '').trim()); }, function () { })
          .catch(function () { scanner = null; if (!done) $('scanMsg').textContent = t('scanNoCam'); });
      } catch (e) { scanner = null; $('scanMsg').textContent = t('scanNoCam'); }
    });
  }
  async function fetchBox(boxId) {
    var r = await api('GET', '/api/oze-boxes/' + encodeURIComponent(boxId), undefined, 10000);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error((r.body && r.body.error) || ('HTTP ' + r.status));
    return r.body;
  }
  async function masterByHinban(hinban) {
    var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 品番: hinban } });
    return Array.isArray(r.body) ? r.body[0] || null : null;
  }
  // 背番号 as scanned, else in capitals (a typed "1td")
  async function masterBySeb(seb) {
    var tries = [seb, seb.toUpperCase()].filter(function (v, i, a) { return a.indexOf(v) === i; });
    for (var i = 0; i < tries.length; i++) {
      var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 背番号: tries[i] } });
      if (Array.isArray(r.body) && r.body[0]) return r.body[0];
    }
    return null;
  }
  function jstShort(iso) {
    var d = new Date(iso); if (isNaN(d)) return '';
    return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
  }
  function histOf(b) {
    return (b.stages || []).map(function (st) {
      if (st.process === 'press') return t('hPress', [].concat(st.machines || []).join(',') + (st.worker ? ' ' + st.worker : ''), jstShort(st.at), st.qty == null ? '?' : st.qty);
      if (st.process === 'kensa') return t('hKensa', (st.workers || []).join(', ') + (st.needsSai ? ' (' + t('newbie') + ')' : ''), jstShort(st.at), st.ngTotal || 0);
      return '';
    }).filter(Boolean);
  }
  function sameProductOk(seb) {
    if (S.背番号 && seb && S.背番号 !== seb && S.boxes.length) { toast(t('otherProduct', seb), 5000); return false; }
    return true;
  }
  // a voided box (label printed by mistake, oze void label.js): show the 無効 pop-up and stop
  function voidedStop(b) {
    if (!b || !(b.voided === true || b.kensaStatus === 'voided')) return false;
    if (window.OzeVoidLabel) window.OzeVoidLabel.showVoided(b, false, { server: SERVER });
    else toast(t('voidedBox', b.boxId), 6000);
    return true;
  }
  // 無効ラベル: scan a label printed by mistake -> the server voids its box ID. A box of this session is taken off
  // the label list (its spare goes back to waiting), so counts and submit no longer include it.
  function openVoidLabel() {
    if (!window.OzeVoidLabel) return toast('oze void label.js not loaded', 4000);
    window.OzeVoidLabel.open({
      server: SERVER, worker: (S.workers || []).join(', '), factory: FACTORY, device: 'kensa:' + UNIT,
      findQuery: function (boxId) {
        var b = (S.boxes || []).filter(function (x) { return x.boxId === boxId; })[0];
        return b && b.query ? b.query : null;
      },
      onVoided: function (doc) {
        var i = -1;
        (S.boxes || []).forEach(function (b, k) { if (b.boxId && b.boxId === doc.boxId) i = k; });
        if (i < 0) return;
        var b = S.boxes.splice(i, 1)[0];
        S.voidedBoxes = (S.voidedBoxes || []).concat([{ boxId: b.boxId, qty: b.qty, at: b.at, voidedAt: doc.voidedAt || new Date().toISOString(),
          reason: doc.voidReason || null, voidedBy: doc.voidedBy || null, leader: doc.voidLeader || null, leaderName: doc.voidLeaderName || null }]);
        if (!BOXMODE && b.spare && b.spare.length) {
          S.spare = (S.spare || []).concat(b.spare);
          S.spareUsed = Math.max(0, num(S.spareUsed) - b.spare.reduce(function (n, x) { return n + num(x.qty); }, 0));
        }
        save(); render(); scheduleHeartbeat();
      }
    });
  }
  function statusText(st) { return t(st === 'saiPending' ? 'stSaiPending' : st === 'spare' ? 'stSpare' : st === 'hold' ? 'stHold' : st === 'none' ? 'stNone' : 'stDone'); }
  async function scanBox(text) {
    if (S.box) return toast(t('finishFirst'), 4000);
    var p = parseScan(text);
    if (!p) return toast(t('notQr'), 4000);
    var box;
    busy(true, '…');
    try {
      if (p.sebOnly) {
        // kanban: only the 背番号, no quantity and no box ID -> quantity on the keypad (収容数 suggested), new box ID at print
        if (MODE === 'sai') { busy(false); return toast(t('saiNeedsId'), 5000); }
        var md = await masterBySeb(p.seb);
        busy(false);
        if (!md) return toast(t('manualSebNo', p.seb), 5000);
        if (!sameProductOk(md.背番号)) return;
        var kq = num(await keypadAsk(t('sebQty', md.背番号), num(md.収容数) || null));
        if (!kq) return;
        if (S.box) return toast(t('finishFirst'), 4000);
        box = { boxId: null, legacy: true, 背番号: md.背番号, 品番: md.品番 || '', qtyIn: kq, qtyFull: num(md.収容数), lots: [], hist: [],
          boxUid: uid('kbox'), productionLot: '' };
      } else if (p.legacy) {
        if (MODE === 'sai') { busy(false); return toast(t('saiNeedsId'), 5000); }
        var doc = await masterByHinban(p.hinban);
        busy(false);
        if (!doc) return toast(t('unknownPart', p.hinban), 5000);
        if (!sameProductOk(doc.背番号)) return;
        box = { boxId: null, legacy: true, 背番号: doc.背番号, 品番: doc.品番 || p.hinban, qtyIn: p.qty, qtyFull: num(doc.収容数), lots: [], hist: [],
          boxUid: uid('kbox'), productionLot: '' };
      } else {
        var b = await fetchBox(p.boxId);
        busy(false);
        if (!b) return toast(t('notFound', p.boxId), 5000);
        if (b.factory && b.factory !== FACTORY) return toast(t('otherFactory'), 5000);
        if (voidedStop(b)) return;
        var st = b.kensaStatus || 'none', want = MODE === 'sai' ? 'saiPending' : 'none';
        if (st !== want) { await modal(statusText(st), '<b>' + esc(b.boxId) + '</b>', [{ label: t('ok'), kind: 'primary', value: true }]); return; }
        if (!sameProductOk(b.背番号)) return;
        var firstK = (b.stages || []).filter(function (x) { return x.process === 'kensa'; }).pop();
        box = { boxId: b.boxId, 背番号: b.背番号, 品番: b.品番 || '', qtyIn: num(b.qtyLabel), qtyFull: num(b.qtyFull), partial: !!b.partial,
          lots: (b.lots || []).map(function (l) { return l && l.lotNumber; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; }),
          hist: histOf(b), productionLot: b.productionLot || '', firstBy: firstK ? (firstK.workers || []).join(', ') : '' };
      }
    } catch (e) { busy(false); return toast(t('stageFail', e.message || e), 5000); }
    box.stageUid = uid('kst'); box.spare = [];
    S.defects = {};
    S.box = box;
    setProduct(box.背番号, box.品番);
    save(); render(); scheduleHeartbeat();
    goTab('kensa');
  }
  /* ---------------- solo / sai: continuous kensa ----------------
     Every count has a lot. S.sources = what was counted: { boxId|null, qty, lot, lots[material], manual? }.
       - a cutting label with a box ID (sai: a 再検査待ち label): +label qty under the box's production lot (productionLot);
         the same box ID is counted once;
       - an old label 品番,qty, or a box without a production lot: the inspector types the lot;
       - a 背番号 alone (kanban): picks the product; from the total card's scanner it then asks lot + quantity;
       - the editor (ロットを修正): − takes pieces off a lot (a negative entry), + adds by hand and always asks the lot.
     Total inspected = the sum of every lot (never typed without one). Labels and submit work like inline. */
  function sourcesQty() { return (S.sources || []).reduce(function (n, x) { return n + num0(x.qty); }, 0); }
  function num0(v) { var n = Number(v); return isFinite(n) ? n : 0; }      // sources may hold negative corrections (num() floors at 0)
  function soloTotal() { return Math.max(0, sourcesQty()); }
  function lotGroups() {
    var order = [], by = {};
    (S.sources || []).forEach(function (x) {
      var k = String(x.lot || '');
      if (!by[k]) { by[k] = { lot: k, qty: 0, boxes: 0 }; order.push(k); }
      by[k].qty += num0(x.qty); if (x.boxId) by[k].boxes++;
    });
    return order.map(function (k) { by[k].qty = Math.max(0, by[k].qty); return by[k]; }).filter(function (g) { return g.qty > 0 || g.boxes > 0; });
  }
  function lotName(l) { return l || t('lotUnknown'); }
  // The cutting dates inside the box being printed. The counted labels are used up in the order they were scanned:
  // this box takes the pieces after what earlier boxes (and the NG found before them) already took.
  function lotsForBox(pieces, ngBox) {
    var gs = lotGroups().filter(function (g) { return g.lot && g.qty > 0; });
    if (!gs.length) return [];
    var prevNg = Object.keys(S.ngAtLastBox || {}).reduce(function (n, k) { return n + num(S.ngAtLastBox[k]); }, 0);
    var start = boxedQty() + holdQty() - num(S.spareUsed) + prevNg, end = start + Math.max(1, num(pieces) + num(ngBox));
    var out = [], at = 0;
    gs.forEach(function (g) { var a = at, b = at + g.qty; at = b; if (a < end && b > start && out.indexOf(g.lot) < 0) out.push(g.lot); });
    if (!out.length) out.push(gs[gs.length - 1].lot);      // more boxed than counted so far: the last label's date
    return out.sort();
  }
  function ymdDash(l) { return /^\d{8}$/.test(l || '') ? l.slice(0, 4) + '-' + l.slice(4, 6) + '-' + l.slice(6, 8) : ''; }
  function lotLine() { return lotGroups().map(function (g) { return lotName(g.lot) + ' ' + g.qty; }).join('   ·   '); }
  function lotOfBox(b) { return cleanDate(b && b.productionLot); }      // the box's cutting date, yyyymmdd ('' = unknown: the inspector types it)
  function soloStarted() { return !!((S.boxes || []).length || ngTotal() > 0 || (S.sources || []).length || (S.photos || []).length); }
  // 製造ロット = the cutting date. 20261216, 2026-12-16 and the short 261216 (= 20261216) are taken.
  // A typo asks again (the quantity already typed is kept); only Cancel / empty gives up.
  function lotDate(v) {
    var d = String(v == null ? '' : v).replace(/[^0-9]/g, '');
    return cleanDate(d.length === 6 ? '20' + d : d);
  }
  async function askLotFor(what) {
    for (;;) {
      var v = await askLot(t('lotAsk') + (what ? ' · ' + what : ''));
      v = String(v == null ? '' : v).trim();
      if (!v) return null;
      var d = lotDate(v);
      if (d) return d;
      toast(t('lotBadDate'), 5000);
    }
  }
  // opts.count: scanned from the total card (a kanban then also asks lot + quantity). Returns true when something was taken.
  async function soloScan(text, opts) {
    opts = opts || {};
    var p = parseScan(text);
    if (!p) { toast(t('notQr'), 4000); return false; }
    if (SAI && !p.boxId) { toast(t('saiNeedsId'), 5000); return false; }
    var seb = '', hinban = '', src = null, needLot = '';
    busy(true, '…');
    try {
      if (p.sebOnly) {
        var md = await masterBySeb(p.seb); busy(false);
        if (!md) { toast(t('manualSebNo', p.seb), 5000); return false; }
        seb = md.背番号; hinban = md.品番 || '';
      } else if (p.legacy) {
        var doc = await masterByHinban(p.hinban); busy(false);
        if (!doc) { toast(t('unknownPart', p.hinban), 5000); return false; }
        seb = doc.背番号; hinban = doc.品番 || p.hinban;
        src = { boxId: null, qty: num(p.qty), lot: '', lots: [] }; needLot = t('srcOldLabel');     // old cutting label: no box ID, no lot on it
      } else {
        var b = await fetchBox(p.boxId); busy(false);
        if (!b) { toast(t('notFound', p.boxId), 5000); return false; }
        if (b.factory && b.factory !== FACTORY) { toast(t('otherFactory'), 5000); return false; }
        if (voidedStop(b)) return false;
        if ((S.sources || []).some(function (x) { return x.boxId === b.boxId; })) { toast(t('srcDup'), 4000); return false; }
        var st = b.kensaStatus || 'none', want = SAI ? 'saiPending' : 'none';
        if (st !== want) { await modal(statusText(st), '<b>' + esc(b.boxId) + '</b>', [{ label: t('ok'), kind: 'primary', value: true }]); return false; }
        if (Array.isArray(b.usedInKensa) && b.usedInKensa.length) {
          var u = b.usedInKensa[b.usedInKensa.length - 1] || {};
          var go = await modal(t('srcUsedTitle'), '<b>' + esc(b.boxId) + '</b><br>' + esc(t('srcUsed', (u.workers || '?') + ' ' + jstShort(u.at))),
            [{ label: t('srcUseAnyway'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
          if (!go) return false;
        }
        seb = b.背番号; hinban = b.品番 || p.hinban || '';
        var firstK = (b.stages || []).filter(function (x) { return x.process === 'kensa'; }).pop();
        src = { boxId: b.boxId, qty: num(b.qtyLabel), lot: lotOfBox(b),
          lots: (b.lots || []).map(function (l) { return l && l.lotNumber; }).filter(function (v, i, a) { return v && a.indexOf(v) === i; }),
          firstBy: firstK ? (firstK.workers || []).join(', ') : '' };
        if (!src.lot) needLot = b.boxId;
      }
    } catch (e) { busy(false); toast(t('stageFail', e.message || e), 5000); return false; }
    if (!seb) { toast(t('notQr'), 4000); return false; }
    if (S.背番号 && S.背番号 !== seb) {
      if (soloStarted()) { toast(t('otherProduct', seb), 5000); return false; }
      S.背番号 = '';                                   // nothing done yet: the new scan replaces the product
    }
    setProduct(seb, hinban);
    save(); render();
    // kanban from the total card: a hand count, so lot + quantity are asked
    if (!src && opts.count) { await soloManualAdd(); return true; }      // quantity, then lot
    if (src && needLot) {
      var lot = await askLotFor(needLot + ' ' + src.qty);
      if (!lot) { toast(t('lotNeeded'), 4000); render(); return true; }      // the product stays, nothing is counted
      src.lot = lot;
    }
    if (src) {
      src.at = jstHM();
      S.sources = (S.sources || []).concat([src]);
      var g = lotGroups().filter(function (x) { return x.lot === src.lot; })[0];
      toast(t('lotAdded', num(src.qty), lotName(src.lot), g ? g.qty : src.qty, soloTotal()), 3000);
    }
    save(); render(); scheduleHeartbeat();
    return true;
  }
  // by hand, like 予備を追加: the quantity first, then the 製造ロット (never counted without one)
  async function soloManualAdd() {
    if (!S.背番号 || SAI) return;
    var q = num(await keypadAsk(t('lotQtyTitle'), null));
    if (!q) return;
    var lot = await askLotFor(String(q));
    if (!lot) { toast(t('lotNeeded'), 4000); return; }
    S.sources = (S.sources || []).concat([{ boxId: null, qty: q, lot: lot, lots: [], manual: true, at: jstHM() }]);
    var g = lotGroups().filter(function (x) { return x.lot === lot; })[0];
    toast(t('lotAdded', q, lot, g ? g.qty : q, soloTotal()), 3000);
    save(); render(); scheduleHeartbeat();
  }
  async function soloLotMinus(lot) {
    var g = lotGroups().filter(function (x) { return x.lot === lot; })[0]; if (!g || !g.qty) return;
    var q = num(await keypadAsk(t('lotMinusTitle', lotName(lot), g.qty), null));
    if (!q) return;
    if (q > g.qty) { toast(t('lotMinusOver', g.qty), 4000); return; }
    S.sources = (S.sources || []).concat([{ boxId: null, qty: -q, lot: lot, lots: [], manual: true, at: jstHM() }]);
    save(); render(); scheduleHeartbeat();
  }
  function soloRemoveSource(i) {
    if (!(S.sources || [])[i]) return;
    S.sources.splice(i, 1);
    save(); render(); scheduleHeartbeat();
  }
  // the lot editor: every lot with −; + (solo only) adds by hand and asks the lot
  function lotEditor() {
    return new Promise(function (resolve) {
      var gs = lotGroups();
      var html = '<div class="lot-ed">' + (gs.length ? gs.map(function (g, i) {
        return '<div class="lot-ed-row"><span class="lot-ed-name">' + esc(lotName(g.lot)) + (g.boxes ? '<small>' + esc(t('lotBoxes', g.boxes)) + '</small>' : '') + '</span><b>' + g.qty + '</b>' +
          '<button type="button" class="btn ghost" data-minus="' + i + '"' + (g.qty ? '' : ' disabled') + '>−</button></div>';
      }).join('') : '<div class="muted-note">' + esc(t('lotNone')) + '</div>') +
        '<div class="lot-ed-total"><span>' + esc(t('soloLbl')) + '</span><b>' + soloTotal() + '</b></div>' +
        '<div class="choice">' + (SAI ? '' : '<button type="button" class="btn ghost block" data-v="add"><span>' + esc(t('lotAddBtn')) + '</span><small>' + esc(t('lotAddSub')) + '</small></button>') +
        '<button type="button" class="btn primary block" data-v="scan" style="justify-content:center">' + esc(t('lotScanBtn')) + '</button>' +
        '<button type="button" class="btn ghost block" data-v="close">' + esc(t('close')) + '</button></div></div>';
      $('mdlTitle').textContent = t('lotEditTitle'); $('mdlBody').innerHTML = html; $('mdlBtns').innerHTML = '';
      $('mdl').classList.add('show');
      function close() { $('mdl').classList.remove('show'); $('mdlBody').onclick = null; }
      $('mdlBody').onclick = async function (ev) {
        var m = ev.target.closest('button[data-minus]'), v = ev.target.closest('button[data-v]');
        if (m) { close(); await soloLotMinus(gs[+m.getAttribute('data-minus')].lot); resolve(lotEditor()); }
        else if (v && v.getAttribute('data-v') === 'add') { close(); await soloManualAdd(); resolve(lotEditor()); }
        else if (v && v.getAttribute('data-v') === 'scan') { close(); resolve(soloCountScan()); }
        else if (v) { close(); resolve(); }
      };
    });
  }
  // tap on the total: the scanner opens for ONE label (or one manual entry), then closes
  var _countScanOpen = false;
  async function soloCountScan() {
    if (!SOLO || !S.背番号 || _countScanOpen) return;
    _countScanOpen = true;
    try {
      for (;;) {
        // same look as 予備を追加: live scan + 手動で入力 + cancel (sai: scan only, every count needs a waiting box)
        var r = await scanDialog(t(SAI ? 'scanCountSai' : 'scanCountTitle'),
          { sub: lotGroups().length ? lotLine() + '   =   ' + soloTotal() : t(SAI ? 'scanCountSubSai' : 'scanCountSub'), manual: SAI ? '' : t('enterManually'), noTyped: true });
        if (!r) return;
        // one box at a time: scan -> the scanner closes -> the inspector checks that box -> taps the total for the next one.
        // Only a refused scan (not a label, wrong product, already counted...) brings the scanner back to try again.
        if (r.manual) { await soloManualAdd(); return; }
        if (await soloScan(r, { count: true })) return;
      }
    } finally { _countScanOpen = false; }
  }
  async function soloChangeProduct() {
    if ((S.boxes || []).length) return toast(t('backInlineBusy'), 4000);
    if (soloStarted()) {
      var ok = await modal(t('changeProduct'), esc(t('changeProductAsk')), [{ label: t('changeProduct'), kind: 'danger', value: true }, { label: t('cancel'), value: false }]);
      if (!ok) return;
    }
    var keepSession = S.sessionId, at = S.sessionAt;
    clearRun(true); S.sessionId = keepSession; S.sessionAt = at; save(); render(); scheduleHeartbeat();
  }
  function renderSoloPart() {
    var bi = $('btnBackInline');
    if (bi) { bi.style.display = FROM_INLINE && !SAI ? '' : 'none'; $('btnBackInlineText').textContent = t('backInline'); }
    $('xTitle').textContent = t('tabProduct'); $('xSub').textContent = t(SAI ? 'titleSai' : 'titleSolo');
    $('btnScanText').textContent = t(SAI ? 'scanSaiLabel' : 'scanProduct'); $('scanInput').placeholder = t('scanPh');
    $('btnDropBox').textContent = t('changeProduct');
    $('btnDropBox').style.display = S.背番号 && !(S.boxes || []).length ? '' : 'none';
    if (SAI) {
      $('qTitle').textContent = t('pendTitle'); $('qSub').textContent = pendLoaded ? String(pend.length) : '';
      var taken = {}; (S.sources || []).forEach(function (x) { if (x.boxId) taken[x.boxId] = true; });
      var list = pend.filter(function (x) { return !taken[x.boxId]; });
      $('pendList').innerHTML = list.length ? list.slice(0, 50).map(function (x) {
        var k = (x.stages || []).filter(function (st) { return st.process === 'kensa'; }).pop();
        return '<div class="pdrow" data-box="' + esc(x.boxId) + '"><span>' + esc(x.boxId) + '<br><small>' + esc(x.背番号 || '') +
          (k ? ' · ' + esc(t('pendBy', (k.workers || []).join(', '))) : '') + '</small></span><b>' + esc(x.qtyLabel) + '</b></div>';
      }).join('') : '<div class="muted-note">' + esc(pendLoaded ? t('pendNone') : '…') + '</div>';
    }
    if (!S.背番号) { $('boxInfo').innerHTML = '<div class="bx-empty">' + esc(t(SAI ? 'saiHint' : 'soloHint')) + '</div>'; return; }
    var line = function (k, v) { return v ? '<div><span class="k">' + esc(t(k)) + '</span><b>' + esc(v) + '</b></div>' : ''; };
    $('boxInfo').innerHTML = '<div class="solo-prod">' + (S.imageURL ? '<img class="prod-info-thumb" src="' + esc(S.imageURL) + '" alt="">' : '') +
      '<div class="solo-prod-rows">' + line('lblSeban', S.背番号) + line('lblHinban', S.品番) + line('lblName', S.productName) + line('lblModel', S.モデル) +
      line('lblCap', S.収容数 ? String(S.収容数) : '') + '</div></div>';
  }
  // 進捗 tab (solo / sai): how the total inspected was counted — per 製造ロット, then every scan / hand entry in order
  function renderProgress() {
    if (!$('prLots')) return;
    var srcs = S.sources || [], gs = lotGroups(), total = soloTotal();
    $('prTitle').textContent = t('tabProgress'); $('prSub').textContent = S.背番号 ? S.背番号 + (S.品番 ? ' / ' + S.品番 : '') : '';
    $('prTotalLbl').textContent = t('soloLbl'); $('prTotal').textContent = total;
    $('prLots').innerHTML = '<div class="solo-src-head">' + esc(t('lotRow')) + '</div>' + (gs.length ? gs.map(function (g) {
      var pct = total ? Math.round(g.qty * 100 / total) : 0;
      return '<div class="sprow lotrow"><span>' + esc(lotName(g.lot)) + (g.boxes ? ' <small>' + esc(t('lotBoxes', g.boxes)) + '</small>' : '') + '</span>' +
        '<span class="bar"><i style="width:' + pct + '%"></i></span><b>' + esc(t('pcsN', g.qty)) + '</b></div>';
    }).join('') : '<div class="muted-note">' + esc(t(SAI ? 'srcNoneSai' : 'srcNone')) + '</div>');
    var mats = materialLots();
    $('prMat').textContent = mats.length ? t('prMat', mats.join(', ')) : '';
    $('btnLotEdit').textContent = t('lotEditBtn');
    $('prListTitle').textContent = t('srcBoxes'); $('prListSub').textContent = srcs.length ? String(srcs.length) : '';
    $('prList').innerHTML = srcs.length ? srcs.map(function (x, i) {
      var q = num0(x.qty);
      return '<div class="sprow"><span class="when">' + esc(x.at || '') + '</span><span>' + esc(x.boxId || (q < 0 ? t('srcMinus') : x.manual ? t('srcManual') : t('srcOldLabel'))) +
        ' <small>' + esc(lotName(x.lot)) + (x.firstBy ? ' · ' + esc(t('pendBy', x.firstBy)) : '') + '</small></span><b>' + (q < 0 ? '−' + (-q) : q) +
        '</b><button type="button" class="x" data-src="' + i + '" aria-label="remove">✕</button></div>';
    }).reverse().join('') : '<div class="muted-note">' + esc(t('lotNone')) + '</div>';
  }
  async function dropBox() {
    if (SOLO) return soloChangeProduct();
    if (!S.box) return;
    if (ngTotal() || (S.box.spare || []).length) {
      var ok = await modal(t('dropBox'), esc(t('dropAsk')), [{ label: t('dropBox'), kind: 'danger', value: true }, { label: t('cancel'), value: false }]);
      if (!ok) return;
    }
    S.box = null; S.defects = {}; save(); render(); scheduleHeartbeat();
  }
  function boxNums() {
    var b = S.box;
    if (!b) return { qtyIn: 0, ng: 0, spare: 0, out: 0, cap: 0, full: false, need: 0 };
    var ng = ngTotal(), sp = (b.spare || []).reduce(function (n, x) { return n + num(x.qty); }, 0);
    var out = Math.max(0, b.qtyIn - ng + sp);
    // sai restores the box to what its label said; solo: the box capacity decides partial
    var target = MODE === 'sai' ? b.qtyIn : (b.qtyFull || S.収容数 || b.qtyIn);
    return { qtyIn: b.qtyIn, ng: ng, spare: sp, out: out, cap: target, full: out >= target, need: Math.max(0, target - out) };
  }
  // keypad -> Promise(value | null). opts.text = lot number (string, "-" allowed)
  function keypadAsk(title, current, opts) {
    return new Promise(function (res) {
      openKeypad(title, current != null && current !== '' ? current : null, res,
        Object.assign({ suggest: true, noLive: true, onCancel: function () { res(null); } }, opts || {}));
    });
  }
  function askLot(title) { return keypadAsk(title, null, { text: true }); }
  // count on the keypad, then (withLot) the lot number on the keypad
  // withLot (a spare without a box ID): also the production date printed on its label, then the lot number
  async function askQty(title, def, withLot) {
    var q = num(await keypadAsk(title + ' · ' + t('spareQtyIn'), def));
    if (!(q > 0)) return null;
    var lot = '', pd = null;
    if (withLot) {
      pd = await askSpareDate(q); if (!pd) return null;
      lot = String(await askLot(t('spareLotPick') + ' · ' + t('spareLotPickSub', q)) || '').trim(); if (!lot) return null;
    }
    return { qty: q, lotNumber: lot, prodDate: pd };
  }
  // ---- spare production date on the label (field "spare" in the 加工日 cell; same as DCP interactive backend.js) ----
  var SPARE_FIELD_TEMPLATES = ['sample6.lbx', 'SRS3.lbx', 'NC21.lbx', '311BPlr2.lbx', '311BPlr3.lbx'];
  function cleanDate(v) {
    var s = String(v || '').replace(/[^0-9]/g, '');
    if (!/^20\d{6}$/.test(s)) return '';
    var d = new Date(s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) + 'T00:00:00Z');
    return !isNaN(d) && d.toISOString().slice(0, 10).replace(/-/g, '') === s ? s : '';
  }
  function boxProdDate(b) {
    var pl = cleanDate(b && b.productionLot); if (pl) return pl;
    var d = new Date((b && (b.printedAt || b.createdAt)) || '');
    return isNaN(d) ? '' : new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  }
  async function askSpareDate(q) {
    for (;;) {
      var raw = await keypadAsk(t('spareDate') + ' · ' + t('spareDateSub', q), null, { text: true });
      if (raw == null) return null;
      var d = cleanDate(raw); if (d) return d;
      toast(t('spareDateBad'), 4000);
    }
  }
  // "予備 20261211 - 20pcs / 20261212 - 5pcs" (always Japanese, like the label marks)
  function spareLabelText(list) {
    var parts = (list || []).filter(function (x) { return x && num(x.qty) > 0; }).map(function (x) {
      return (x.prodDate || String(x.lotNumber || '').slice(0, 20) || '?') + ' - ' + num(x.qty) + 'pcs';
    });
    return parts.length ? '予備 ' + parts.join(' / ') : '';
  }
  async function addSpareLot(def) {
    if (!S.box) return toast(t('noBox'));
    var v = await askQty(t('spareLotTitle'), def || boxNums().need || '', true);
    if (!v) return;
    S.box.spare.push({ lotNumber: v.lotNumber.slice(0, 60), sourceBoxId: null, qty: v.qty, prodDate: v.prodDate || null });
    save(); render(); scheduleHeartbeat();
  }
  function sameHinban(a, b) { return String(a || '').replace(/\s+/g, '').toUpperCase() === String(b || '').replace(/\s+/g, '').toUpperCase(); }
  // one spare entry from a scanned label: new QR "品番,qty,boxID" (lots come from that box) or old QR "品番,qty" (lot typed)
  async function spareFromScan(txt, prod, need) {
    var p = parseScan(txt);
    if (!p || p.sebOnly) { toast(t('notQr'), 4000); return null; }
    if (p.hinban && prod.品番 && !sameHinban(p.hinban, prod.品番)) { toast(t('spareOtherProduct', p.hinban), 5000); return null; }
    if (!p.boxId) {
      var lv = await askQty(t('spareLegacyTitle', p.qty || '?'), (need ? Math.min(p.qty || need, need) : p.qty) || '', true);
      return lv ? { lotNumber: lv.lotNumber.slice(0, 60), sourceBoxId: null, qty: lv.qty, prodDate: lv.prodDate || null } : null;
    }
    if (prod.boxId && p.boxId === prod.boxId) { toast(t('spareSelf'), 4000); return null; }
    var b;
    try { b = await fetchBox(p.boxId); } catch (e) { toast(t('stageFail', e.message || e), 5000); return null; }
    if (!b) { toast(t('notFound', p.boxId), 5000); return null; }
    if (voidedStop(b)) return null;
    if (b.背番号 !== prod.背番号) { toast(t('spareOtherProduct', b.背番号), 5000); return null; }
    var have = num(b.qtyLabel) || p.qty || 0;
    var v = await askQty(t('spareTake') + ' · ' + b.boxId, (need ? Math.min(have, need) : have) || '', false);
    if (!v) return null;
    var lots = (b.lots || []).map(function (l) { return l && l.lotNumber; }).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
    return { lotNumber: lots.join(', ').slice(0, 60), sourceBoxId: b.boxId, qty: v.qty, prodDate: boxProdDate(b) || null };
  }
  async function addSpareBox() {
    if (!S.box) return toast(t('noBox'));
    var txt = await scanDialog(t('scanSpareTitle'));
    if (!txt) return;
    var e = await spareFromScan(txt, { 背番号: S.box.背番号, 品番: S.box.品番 || S.品番, boxId: S.box.boxId }, boxNums().need);
    if (!e) return;
    S.box.spare.push(e);
    save(); render(); scheduleHeartbeat();
  }
  /* inline: 予備を追加 (QR of a new or old label, or a lot number); used up by the next printed label */
  // DCP-style manual spare: count on the keypad, then pick one of this run's lots or type another
  async function manualInlineSpare() {
    var qty = num(await keypadAsk(t('spareQtyTitle')));
    if (!(qty > 0)) return null;
    var pd = await askSpareDate(qty);
    if (!pd) return null;
    var lots = SOLO ? materialLots() : lotNumbers();      // spare lot = a material lot
    var pick = await modal(t('spareLotPick'), t('spareLotPickSub', qty),
      lots.map(function (l, i) { return { label: l, kind: 'ghost', value: 'lot:' + i }; })
        .concat([{ label: t('spareOtherLot'), kind: 'ghost', value: 'other' }, { label: t('cancel'), kind: 'ghost', value: '' }]));
    var lot = '';
    if (pick && pick.indexOf('lot:') === 0) lot = lots[num(pick.slice(4))];
    else if (pick === 'other') lot = String(await askLot(t('spareLotPick') + ' · ' + t('spareLotPickSub', qty)) || '').trim();
    if (!lot) return null;
    return { lotNumber: String(lot).slice(0, 60), sourceBoxId: null, qty: qty, prodDate: pd };
  }
  /* inline: 予備を追加 -> camera scanner (new or old label QR), or 手動で入力 -> count + lot; used up by the next printed label */
  async function addInlineSpare() {
    if (!S.背番号) return toast(t('noProduct'));
    var r = await scanDialog(t('scanSpareTitle'), { sub: t('scanSpareSub'), manual: t('enterManually') });
    if (!r) return;
    var e = r.manual ? await manualInlineSpare() : await spareFromScan(r, { 背番号: S.背番号, 品番: S.品番 }, 0);
    if (!e) return;
    e.at = new Date().toISOString();
    S.spare = (S.spare || []).concat([e]);
    save(); render(); scheduleHeartbeat();
  }
  async function removeInlineSpare(i) {
    if (!(S.spare || [])[i]) return;
    var ok = await modal(t('spareRemove'), '', [{ label: t('reset'), kind: 'danger', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;
    S.spare.splice(i, 1); save(); render(); scheduleHeartbeat();
  }
  // 予備 card tap: every spare of this run — used ones (which printed box) and waiting ones (next box) — like DCP's spare list
  async function openSpareHistory() {
    for (;;) {
      var used = [];
      (S.boxes || []).forEach(function (b) { (b.spare || []).forEach(function (x) { used.push({ x: x, boxId: b.boxId || t('spareNoId'), at: b.at }); }); });
      var pend = S.spare || [];
      var line = function (x, where, at, pending) {
        return '<div class="sph-row' + (pending ? ' pending' : '') + '"><div class="sph-main"><b>' + num(x.qty) + '</b> ' + esc(t('pcs')) + ' · ' + esc(x.lotNumber || '—') +
          (x.sourceBoxId || x.fromDcp ? '<small>' + esc([x.fromDcp ? t('spareFromDcp') + (x.worker ? ' (' + x.worker + ')' : '') : '', x.sourceBoxId ? t('spareFromBox', x.sourceBoxId) : ''].filter(Boolean).join(' · ')) + '</small>' : '') + '</div>' +
          '<div class="sph-where">' + (pending ? esc(where) : '→ ' + esc(where)) + (at ? '<small>' + esc(jstShort(at)) + '</small>' : '') + '</div></div>';
      };
      var html = '<div class="sph">' +
        (used.length || pend.length ? used.map(function (u) { return line(u.x, u.boxId, u.at, false); }).join('') +
          pend.map(function (x) { return line(x, t('spareNextBox'), x.at, true); }).join('') : '<div class="sph-row">' + esc(t('spareNone')) + '</div>') +
        '</div><div class="sph-tot"><span>' + esc(t('spareUsedTotal', num(S.spareUsed))) + '</span><b>' + esc(t('spareGoesNext', spareTotal())) + '</b></div>' +
        '<div class="sph-note">' + esc(t('spareNotCounted')) + '</div>';
      var btns = [{ label: t('spareAddMore'), kind: 'primary', value: 'add' }]
        .concat(pend.map(function (x, i) { return { label: t('spareDelRow', num(x.qty), x.lotNumber || '—'), kind: 'danger', value: 'del:' + i }; }))
        .concat([{ label: t('close'), kind: 'ghost', value: '' }]);
      var v = await modal(t('spareHistTitle'), html, btns);
      if (v === 'add') { await addInlineSpare(); continue; }
      if (v && v.indexOf('del:') === 0) { var i = num(v.slice(4)); if ((S.spare || [])[i]) { S.spare.splice(i, 1); save(); render(); scheduleHeartbeat(); } continue; }
      return;
    }
  }
  function renderInlineSpare() {
    var pend = spareTotal(), used = num(S.spareUsed), show = pend > 0 || used > 0;
    $('numSpare').style.display = show ? '' : 'none';
    $('numsRow').classList.toggle('four', show);
    $('lSpare').textContent = t('spareKpi'); $('vSpare').textContent = pend;
    $('vSpareSub').textContent = pend > 0 ? t('spareWillUse') : t('spareUsedN', used);
    $('numSpare').title = t('spareHistTap'); $('numSpare').setAttribute('role', 'button');
    $('btnAddSpareText').textContent = t('spareAddBtn');
    $('spareList').innerHTML = (S.spare || []).map(function (x, i) {
      var txt = (x.fromDcp ? t('spareFromDcp') + ' · ' : '') + (x.sourceBoxId ? t('spareRowBox', x.sourceBoxId, x.lotNumber || '—', x.qty) : t('spareRow', x.lotNumber || '—', x.qty));
      return '<div class="sprow"><span>' + esc(txt) + '</span><button type="button" class="x" data-sp="' + i + '" aria-label="remove">&times;</button></div>';
    }).join('');
  }
  function removeSpare(i) { if (S.box && S.box.spare[i]) { S.box.spare.splice(i, 1); save(); render(); scheduleHeartbeat(); } }

  var _finBusy = false;
  async function finishBox() {
    if (!S.box || _finBusy) return S.box ? null : toast(t('noBox'));
    var b = S.box, n = boxNums();
    if (MODE === 'solo' && n.cap && n.out > n.cap) {
      var go0 = await modal(t('overFull', n.out, n.cap), '', [{ label: t('ok'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
      if (!go0) return;
    }
    var will = MODE === 'sai' ? (n.full ? t('willFinal') : t('willSpare')) : (S.needsSai ? t('willSai') : t('willFinal'));
    var rows = [[t('boxCardTitle'), b.boxId || t('layNone')], [t('inQty'), n.qtyIn], [t('kensaNg'), n.ng]];
    if (MODE === 'sai') rows.push([t('spareQty'), n.spare]);
    rows.push([t('outQty'), n.out]);
    var html = '<table class="sumtable">' + rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</table>' +
      '<div class="warnline" style="margin-top:10px">' + esc(will) + '</div>';
    var ok = await modal(t('confirmBox'), html, [{ label: MODE === 'sai' ? t('finishSai') : t('finishBox'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;
    _finBusy = true;
    printState('printing');
    var defects = defectsPayload(), stage = {
      stageUid: b.stageUid, process: MODE === 'sai' ? 'saiKensa' : 'kensa', kind: MODE === 'sai' ? 'sai' : 'solo',
      workers: S.workers, sessionId: S.sessionId, machine: UNIT, qtyIn: n.qtyIn, ngTotal: n.ng, defects: defects, qtyOut: n.out
    };
    if (MODE === 'sai') { stage.full = n.full; stage.spareAdded = b.spare.map(function (x) { return { lotNumber: x.lotNumber, sourceBoxId: x.sourceBoxId, qty: x.qty, prodDate: x.prodDate || null }; }); }
    var r;
    try {
      if (b.boxId) {
        r = await api('POST', '/api/oze-boxes/' + encodeURIComponent(b.boxId) + '/stage', { stage: stage }, 15000);
      } else {      // old stock: a new box ID with the solo kensa stage
        var cap = b.qtyFull || S.収容数 || 0;
        r = await api('POST', '/api/oze-boxes', {
          boxUid: b.boxUid, runId: null, 背番号: b.背番号, 品番: b.品番, モデル: S.モデル, machines: [UNIT], factory: FACTORY, worker: '',
          printedAt: new Date().toISOString(), qtyLabel: n.out, qtyFull: cap || null, partial: !!(cap && n.out < cap), sparePieces: 0,
          productionLot: '', lots: [], legacyStock: true, stage: stage
        }, 15000);
      }
    } catch (e) { r = { ok: false, status: 0, body: { error: e.message || String(e) } }; }
    if (!(r.status === 201 || r.status === 200) || !r.body || !r.body.boxId) {
      _finBusy = false; printState('err');
      var why = r.body && r.body.kensaStatus ? statusText(r.body.kensaStatus) : ((r.body && r.body.error) || r.status);
      return toast(t('stageFail', why), 6000);
    }
    var doc = r.body, layout = doc.layout || 'final';
    var dateText = /^\d{4}-\d{2}-\d{2}$/.test(b.productionLot || '') ? b.productionLot : '';
    var query = buildQuery(n.out, doc.boxId, layout, dateText, b.spare);
    S.boxes.push({ boxId: doc.boxId, qty: n.out, partial: MODE === 'sai' ? !n.full || !!b.partial : !!(n.cap && n.out < n.cap), layout: layout, query: query,
      at: new Date().toISOString(), reprints: 0, qtyIn: n.qtyIn, ng: n.ng, defects: defects, spare: b.spare.slice(), legacy: !!b.legacy });
    S.box = null; S.defects = {};
    save(); render(); scheduleHeartbeat();
    if (MODE === 'sai') loadPending();
    _finBusy = false;
    await sendPrint(query);
  }
  async function reprintDone(i) {
    var b = S.boxes[i]; if (!b || !b.query) return;
    b.reprints = (b.reprints || 0) + 1; save(); render();
    await sendPrint(b.query);
  }
  async function loadPending() {
    if (MODE !== 'sai') return;
    try {
      var r = await api('GET', '/api/oze-kensa/pending-sai?factory=' + encodeURIComponent(FACTORY), undefined, 10000);
      if (r.ok && Array.isArray(r.body)) { pend = r.body; pendLoaded = true; render(); }
    } catch (e) { }
  }
  /* ---------------- inline: waiting for the cutter -> kensa only (solo) or keep waiting ---------------- */
  // shown on the 検査 tab instead of the empty numbers while the cutter has not started (no product from it yet)
  function waitingForCutter() { return !NOLINK && phase === 'main' && !S.背番号 && !(S.boxes || []).length; }
  function renderWaitCard() {
    var on = waitingForCutter();
    document.body.classList.toggle('wait-cutter', on);
    if (!on) { if (S.waitKeep) { S.waitKeep = false; save(); } return; }
    $('wcTitle').textContent = t('waitingProduct'); $('wcSub').textContent = t('wcSub', UNIT_MACHINES.join(', '));
    $('wcSoloT').textContent = t('wcSolo'); $('wcSoloS').textContent = t('wcSoloSub');
    $('wcWaitT').textContent = t('wcWait'); $('wcWaitS').textContent = t('wcWaitSub');
    $('wcWaitingT').textContent = t('wcWaiting'); $('wcSwitch').textContent = t('wcSwitch');
    $('wcChoices').style.display = S.waitKeep ? 'none' : '';
    if ($('wcScan')) { $('wcScan').style.display = PRESS ? '' : 'none'; $('wcScanT').textContent = t('wcScanT'); $('wcScanS').textContent = t('wcScanS'); }
    if (PRESS && pressOffline()) $('wcSub').textContent = t('pressOffline', UNIT);
    $('wcWaiting').style.display = S.waitKeep ? '' : 'none';
  }
  // press: the DCP tablet is offline / not running -> start from a kanban (背番号) or a cutting label
  async function pressScanStart() {
    if (!PRESS || S.背番号) return;
    var r = await scanDialog(t('wcScanT'), { sub: t('wcScanS') });
    if (!r || typeof r !== 'string') return;
    var p = parseScan(r), seb = '', hinban = '';
    if (!p) return toast(t('notQr'), 4000);
    busy(true, '…');
    try {
      if (p.sebOnly) { var md = await masterBySeb(p.seb); if (md) { seb = md.背番号; hinban = md.品番 || ''; } else { busy(false); return toast(t('manualSebNo', p.seb), 5000); } }
      else if (p.hinban) { var mh = await masterByHinban(p.hinban); if (mh) { seb = mh.背番号; hinban = mh.品番 || p.hinban; } else { busy(false); return toast(t('unknownPart', p.hinban), 5000); } }
      else { var b = await fetchBox(p.boxId); if (b) { seb = b.背番号; hinban = b.品番 || ''; } else { busy(false); return toast(t('notFound', p.boxId), 5000); } }
    } catch (e) { busy(false); return toast(t('stageFail', e.message || e), 5000); }
    busy(false);
    if (!seb || S.背番号) return;
    setProduct(seb, hinban); save(); render(); scheduleHeartbeat();
  }
  // press: the total = what the labels added; this card only corrects it (+ inspected good pieces not boxed, − a mistake)
  async function pressAdjust() {
    if (!PRESS || !S.背番号) return;
    var v = await modal(t('pressAdjTitle'), esc(t('pressAdjSub')) + (pressAdjTotal() ? '<br><br>' + esc(t('pressAdjNow', (pressAdjTotal() > 0 ? '+' : '') + pressAdjTotal())) : ''),
      [{ label: t('pressAdd'), kind: 'primary', value: 'add' }, { label: t('pressMinus'), value: 'minus' }, { label: t('cancel'), value: false }]);
    if (!v) return;
    var q = num(await keypadAsk(t(v === 'add' ? 'pressAddTitle' : 'pressMinusTitle'), null));
    if (!q) return;
    if (v === 'minus') { var can = goodQty(); if (q > can) return toast(t('pressMinusOver', can), 4000); q = -q; }
    S.pressAdj = (S.pressAdj || []).concat([{ qty: q, at: jstHM() }]);
    save(); render(); scheduleHeartbeat();
  }
  // picker's 5th option: solo kensa for this link (same inspectors, this link's printer); its 「インライン検査に戻る」 comes back here
  async function openSolo() {
    busy(true);
    try { if (S.sessionId) await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'kensa only' }); } catch (e) { }
    S.sessionId = ''; S.waitKeep = false; save();
    try { sessionStorage.setItem('ozeKensaHandoffWorkers', JSON.stringify(S.workers || [])); } catch (e) { }
    var u = new URL(location.href); u.searchParams.set('mode', 'solo'); u.searchParams.set('from', 'inline');
    location.href = u.toString();
  }
  // leave the cutter link (DCP gets its print back) and open solo mode for this machine with the same inspectors
  async function switchToSolo() {
    var ok = await modal(t('wcSoloConfirm'), esc(t('wcSoloConfirmText')), [{ label: t('wcSolo'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
    if (!ok || !waitingForCutter()) return;
    busy(true);
    try { if (S.sessionId) await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'kensa only' }); } catch (e) { }
    S.sessionId = ''; S.waitKeep = false; save();
    try { sessionStorage.setItem('ozeKensaHandoffWorkers', JSON.stringify(S.workers || [])); } catch (e) { }
    var u = new URL(location.href); u.searchParams.set('mode', 'solo'); u.searchParams.set('from', 'inline');
    location.href = u.toString();
  }
  // solo opened from the inline page: back to waiting for the cutter (only with nothing open here)
  function backToInline() {
    if (S.box || (S.boxes || []).length || (SOLO && soloStarted())) return toast(t('backInlineBusy'), 4000);
    try { sessionStorage.setItem('ozeKensaHandoffWorkers', JSON.stringify(S.workers || [])); } catch (e) { }
    var u = new URL(location.href); u.searchParams.delete('mode'); u.searchParams.delete('from');
    location.href = u.toString();
  }
  function renderBoxPart() {
    var bi = $('btnBackInline');
    if (bi) { bi.style.display = MODE === 'solo' && FROM_INLINE ? '' : 'none'; $('btnBackInlineText').textContent = t('backInline'); }
    $('xTitle').textContent = t('boxCardTitle');
    $('xSub').textContent = t(MODE === 'sai' ? 'titleSai' : 'titleSolo');
    $('btnScanText').textContent = t('scanBox');
    $('scanInput').placeholder = t('scanPh');
    $('btnDropBox').textContent = t('dropBox');
    var b = S.box, n = boxNums();
    if (b) {
      var meta = [b.背番号 + (b.品番 ? ' / ' + b.品番 : ''), t('boxQty', b.qtyIn)];
      if (b.lots && b.lots.length) meta.push(t('boxLots', b.lots.join(', ')));
      $('boxInfo').innerHTML = '<div class="bx-id">' + esc(b.boxId || t('layNone')) + '</div><div class="bx-meta">' + meta.map(esc).join('<br>') +
        (b.legacy ? '<br>' + esc(t('boxLegacy')) : '') + '</div>' +
        (b.hist && b.hist.length ? '<div class="bx-hist">' + b.hist.map(function (h) { return '<div>' + esc(h) + '</div>'; }).join('') + '</div>' : '');
    } else {
      $('boxInfo').innerHTML = '<div class="bx-empty">' + esc(t('noBox')) + '</div>';
    }
    $('btnDropBox').style.display = b ? '' : 'none';
    // numbers: in / NG / (sai: box qty after spare | solo: good)
    $('lReceived').textContent = t('inQty'); $('vReceived').textContent = n.qtyIn; $('vNg').textContent = n.ng;
    $('lGood').textContent = MODE === 'sai' ? t('outQty') : t('good'); $('vGood').textContent = n.out;
    $('vSrc').textContent = '';
    var parts = [];
    if (MODE === 'sai' && b) parts.push(n.full ? t('spareOk') : t('spareNeed', n.need));
    if (b && b.firstBy) parts.push(t('pendBy', b.firstBy));
    if (S.needsSai && MODE === 'solo') parts.push(t('newbieNote'));
    $('cutterLine').textContent = parts.join('   ·   ');
    if (MODE === 'sai') {
      $('sTitle').textContent = t('spareTitle');
      $('sSub').textContent = b ? (n.full ? t('spareOk') : t('spareNeed', n.need)) : '';
      $('btnSpareLotText').textContent = t('spareLot'); $('btnSpareBoxText').textContent = t('spareBox');
      $('btnSpareLot').disabled = !b; $('btnSpareBox').disabled = !b;
      var sp = (b && b.spare) || [];
      $('spareList').innerHTML = sp.length ? sp.map(function (x, i) {
        return '<div class="sprow"><span>' + esc(x.sourceBoxId || x.lotNumber) + (x.sourceBoxId && x.lotNumber ? ' <small>(' + esc(x.lotNumber) + ')</small>' : '') +
          '</span><b>' + esc(x.qty) + '</b><button type="button" class="x" data-sp="' + i + '">✕</button></div>';
      }).join('') : '<div class="muted-note">' + esc(t('spareNone')) + '</div>';
      $('qTitle').textContent = t('pendTitle');
      $('qSub').textContent = pendLoaded ? String(pend.length) : '';
      $('pendList').innerHTML = pend.length ? pend.slice(0, 50).map(function (x) {
        var k = (x.stages || []).filter(function (st) { return st.process === 'kensa'; }).pop();
        return '<div class="pdrow" data-box="' + esc(x.boxId) + '"><span>' + esc(x.boxId) + '<br><small>' + esc(x.背番号 || '') +
          (k ? ' · ' + esc(t('pendBy', (k.workers || []).join(', '))) : '') + '</small></span><b>' + esc(x.qtyLabel) + '</b></div>';
      }).join('') : '<div class="muted-note">' + esc(pendLoaded ? t('pendNone') : '…') + '</div>';
    }
  }
  async function submitBoxes() {
    await photosReady;
    if (S.box) return toast(t('finishFirst'), 4000);
    if (!S.boxes.length) return toast(t('noneDone'), 4000);
    var qIn = 0, ng = 0, spare = 0, merged = {}, lots = [];
    S.boxes.forEach(function (b) {
      qIn += num(b.qtyIn); ng += num(b.ng);
      (b.spare || []).forEach(function (x) { spare += num(x.qty); });
      (b.defects || []).forEach(function (d) {
        var m = merged[d.id] || (merged[d.id] = { id: d.id, jp: d.jp, en: d.en, count: 0 }); m.count += num(d.count);
      });
    });
    var good = Math.max(0, qIn - ng), end = jstHM();
    var rows = [[t('sumProduct'), S.背番号 + (S.品番 ? ' / ' + S.品番 : '')], [t('sumInspector'), S.workers.join(', ')],
      [t('sumBoxes'), S.boxes.length], [t('sumIn'), qIn], [t('kensaNg'), ng]];
    if (MODE === 'sai') rows.push([t('spareQty'), spare]);
    rows.push([t('sumTime'), (S.timeStart || '?') + ' – ' + end], [t('sumPhoto'), S.photos.length ? t('defPhotoCount', S.photos.length) : t('photoNo')]);
    var html = '<table class="sumtable">' + rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</table>';
    var ok = await modal(t('confirmSubmit'), html, [{ label: t('submit'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;
    if (!S.submitUid) { S.submitUid = uid('kso'); save(); }
    var start = S.timeStart || end;
    var mins = (function () { var a = start.split(':'), c = end.split(':'); var d = (+c[0] * 60 + +c[1]) - (+a[0] * 60 + +a[1]); return d < 0 ? d + 1440 : d; })();
    var body = {
      品番: S.品番 || S.背番号, 背番号: S.背番号, モデル: S.モデル, 工場: FACTORY, Worker_Name: S.workers.join(', '),
      Date: S.date || jstDate(), Time_start: start, Time_end: end, 設備: UNIT, machines: UNIT,
      Process_Quantity: qIn, Total: good, Remaining_Quantity: 0, Defects: Object.keys(merged).map(function (k) { return merged[k]; }), Total_NG: ng,
      Cycle_Time: good > 0 ? Math.round((mins * 60 / good) * 100) / 100 : 0,
      製造ロット: [].concat.apply([], S.boxes.map(function (b) { return (b.spare || []).map(function (x) { return x.lotNumber; }); })).filter(Boolean).join(', '),
      Comment: S.comment || '', Spare: 0, Spare_Added: spare,
      Kensa_Type: MODE, Session_ID: S.sessionId, Submit_UID: S.submitUid,
      Box_IDs: S.boxes.map(function (b) { return b.boxId; }).filter(Boolean),
      Printed_Boxes: S.boxes.map(function (b) {
        return { boxId: b.boxId || null, qty: b.qty, partial: !!b.partial, layout: b.layout, at: b.at, reprints: b.reprints || 0, qtyIn: b.qtyIn, ng: b.ng,
          spareAdded: (b.spare || []).reduce(function (n, x) { return n + num(x.qty); }, 0) };
      }),
      Voided_Boxes: S.voidedBoxes || []
    };
    if (S.photos.length) body.images = photoImages(body);
    busy(true, t('saving'));
    try {
      var r = await api('POST', '/api/oze-kensa/submit', body, 60000);
      busy(false);
      if (r.status === 201 || r.status === 200) {
        toast(r.body.Needs_SaiKensa ? t('submittedSai') : t('submitted'), 4500);
        clearRun(true); S.sessionId = ''; save();
        afterSubmit();
        return;
      }
      toast(t('submitFail', r.body.error || r.status), 6000);
    } catch (e) { busy(false); toast(t('submitFail', e.message || e), 6000); }
  }

  /* ---------------- submit / reset ---------------- */
  // the kensaDB record of what this tablet inspected (submit and hand-over send the same)
  function recordBody(rc, end) {
    var ng = ngTotal();
    var start = S.timeStart || end;
    var mins = (function () {
      var a = start.split(':'), b = end.split(':'); var d = (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1]); return d < 0 ? d + 1440 : d;
    })();
    var good = goodQty();
    var body = {
      品番: S.品番 || S.背番号, 背番号: S.背番号, モデル: S.モデル, 工場: FACTORY, Worker_Name: S.workers.join(', '),
      Date: S.date || jstDate(), Time_start: start, Time_end: end, 設備: UNIT, machines: UNIT,
      Process_Quantity: rc.qty, Total: good, Remaining_Quantity: 0, Defects: defectsPayload(), Total_NG: ng, Carried_Corrections: correctionsPayload(),
      Cycle_Time: good > 0 ? Math.round((mins * 60 / good) * 100) / 100 : 0,
      // 製造ロット = the CUTTING date, yyyymmdd (inline: today's cut; solo / sai: the oldest cutting date of the scanned labels,
      // every date with its count is in Lot_Counts). The material lots are in 材料ロット (and, by box ID, in the box records).
      製造ロット: seizoLot(), 材料ロット: materialLots().join(','), Comment: S.comment || '', Spare: S.keptStock || 0,
      Kensa_Type: SAI ? 'sai' : SOLO ? 'solo' : 'inline', Session_ID: S.sessionId, Submit_UID: S.submitUid,
      Source_Boxes: SOLO ? (S.sources || []).filter(function (x) { return num(x.qty) > 0; }).map(function (x) { return { boxId: x.boxId || null, qty: num(x.qty), lot: x.lot || '', manual: x.manual ? true : undefined }; }) : undefined,
      Lot_Counts: SOLO ? lotGroups().map(function (g) { return { lot: g.lot, qty: g.qty }; }) : undefined,
      Box_IDs: S.boxes.map(function (b) { return b.boxId; }).filter(Boolean),
      Printed_Boxes: S.boxes.map(function (b) { return { boxId: b.boxId || null, qty: b.qty, partial: !!b.partial, hold: b.hold ? true : undefined, layout: b.layout, at: b.at, reprints: b.reprints || 0 }; }),
      Voided_Boxes: S.voidedBoxes || [],
      Hold_Qty: holdQty(), Hold_Boxes: holdPayload(),
      Source_Run_ID: S.runId || null, Source_Press_ID: (S.finalPress && S.finalPress.id) || null,
      Received_Source: rc.src, Received_Pending: countPending(),
      // press: every DCP run of this product the kensa followed, hand corrections, and no lot from the DCP at all
      Source_Run_IDs: PRESS && (S.pressRuns || []).length ? S.pressRuns.slice() : undefined,
      Count_Adjustments: PRESS && (S.pressAdj || []).length ? S.pressAdj.slice() : undefined,
      Material_Lots_Unknown: PRESS && !materialLots().length ? true : undefined,
      Received_Manual: rc.src === 'leader' && S.manualRecv ? S.manualRecv : null
    };
    if (S.photos.length) body.images = photoImages(body);
    return body;
  }
  // hand-over only while the cutter is still on OUR product: once it started the next one (or ended ours) the DCP tablet
  // would continue the wrong product -> the button is disabled and kensa must submit instead
  function holdPayload() {
    return holdBoxes().map(function (b) { return { boxId: b.boxId || null, qty: num(b.qty), reason: b.holdReason || '', reasonText: holdReasonText(b.holdReason, true), note: b.holdNote || '', at: b.at }; });
  }
  function handoverBlocked() {
    if (NOLINK || phase !== 'main') return '';
    if (MULTI) return t('hoMulti');
    var L = view.live, e = view.ended;
    if (S.runId && L && L.runId && L.runId !== S.runId) return t('hoBlockedNext', L.背番号 || '?');
    if (!S.runId && L && S.背番号 && L.背番号 && L.背番号 !== S.背番号) return t('hoBlockedNext', L.背番号);
    if (S.runId && !L && e && e.runId === S.runId) return t('hoBlockedEnded');
    return '';
  }
  // 4.2 teleport: record what was inspected, close the session, the cutter tablet continues (DCP reveals 検査)
  async function handover() {
    if (!S.sessionId) return;
    await photosReady;
    var why = handoverBlocked();
    if (why) return toast(why, 5000);
    if (await blockNgOver()) return;
    var rc = receivedInfo();
    var ok = await modal(t('hoTitle'), t('hoText', rc.qty, ngTotal(), S.boxes.length, unboxed()),
      [{ label: t('hoGo'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;
    S.keptStock = 0;
    if (!S.submitUid) { S.submitUid = uid('kso'); save(); }
    var rec = recordBody(rc, jstHM());
    busy(true, t('saving'));
    try {
      var r = await api('POST', '/api/oze-kensa/handover', { by: 'button', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, record: rec }, 60000);
      busy(false);
      if (r.status === 201 || r.status === 200) {
        if (rc.src !== 'wait') addRunOffset(S.runId, rc.qty);
        clearRun(true); S.sessionId = ''; save();
        showClosed({ status: 'handedOver', handover: r.body.handover });
        return;
      }
      if (r.body && r.body.closed) { clearRun(true); S.sessionId = ''; save(); return startSession(false); }
      if (r.body && r.body.runChanged) { poll(); return toast(t('hoBlockedNext', r.body.live背番号 || '?'), 6000); }
      toast(t('hoFail', (r.body && r.body.error) || r.status), 6000);
    } catch (e) { busy(false); toast(t('hoFail', e.message || e), 6000); }
  }
  // nothing stops a submit (inline, solo, sai, press): a doubtful number is a warning with 「このまま提出」
  async function warnNgOver() {
    var o = ngOverInfo(); if (!o) return false;
    var go = await modal(t('ngOver'), esc(t('ngOverText', o.ng, o.have, o.spare)), [{ label: t('back'), kind: 'primary', value: false }, { label: t('submitAnyway'), kind: 'danger', value: true }]);
    if (!go) { goTab('kensa'); return true; }
    return false;
  }
  async function warnZero() {
    if (receivedInfo().qty > 0) return false;
    var go = await modal(t('zeroTitle'), esc(t('zeroText')), [{ label: t('back'), kind: 'primary', value: false }, { label: t('submitAnyway'), kind: 'danger', value: true }]);
    return !go;
  }
  async function submit() {
    if (!S.背番号) return toast(t('noProduct'));
    if (MULTI) return submitMulti();
    await photosReady;
    var lv = view.live;
    if (S.runId && !S.finalPress && !cutterReset() && (!lv || (lv.runId && lv.runId !== S.runId))) { busy(true, t('saving')); await fetchFinalPress(true); busy(false); }
    if (await warnNgOver()) return;
    // press: good pieces inspected but never labelled are not in the count yet -> asked, then like inline (print / 在庫)
    if (PRESS) {
      var pl = await modal(t('pressLeftTitle'), esc(t('pressLeftText')), [{ label: t('pressLeftNone'), kind: 'primary', value: 'none' }, { label: t('pressLeftEnter'), value: 'enter' }, { label: t('back'), value: 'back' }]);
      if (!pl || pl === 'back') return;
      if (pl === 'enter') {
        var plq = num(await keypadAsk(t('pressAddTitle'), null));
        if (plq) { S.pressAdj = (S.pressAdj || []).concat([{ qty: plq, at: jstHM(), atSubmit: true }]); save(); render(); }
      }
    }
    if (await warnZero()) return;
    var rc = receivedInfo(), ng = ngTotal();
    var live = view.live;
    if (PRESS) { /* the press's DCP run going on is normal: kensa counts itself */ }
    else if (live && (!S.runId || live.runId === S.runId) && !S.finalPress) {
      var go2 = await modal(t('cutterRunning'), '', [{ label: t('yes'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
      if (!go2) return;
    } else if (!live && S.runId && S.lastLive && !S.finalPress && !cutterReset()) {
      var go3 = await modal(t('cutterNotConfirmed'), '', [{ label: t('yes'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
      if (!go3) return;
    }
    // boxes vs good: leftover -> print a partial box or keep it as 在庫; more labelled than good -> warn
    var left = unboxed(), boxed = boxedQty(), good0 = goodQty();
    S.keptStock = 0;
    if ((S.boxes.length || PRESS) && left > 0) {
      var v = await modal(t('leftTitle'), esc(t('leftText', good0, left)), [{ label: t('leftPrint', left), kind: 'primary', value: 'print' },
        { label: t('leftKeep'), value: 'keep' }, { label: t('back'), value: 'back' }]);
      if (v === 'back') return;
      if (v === 'print') {
        // press: the printed box counts itself, so the pieces typed for it come off the hand corrections
        if (PRESS) { S.pressAdj = (S.pressAdj || []).concat([{ qty: -left, at: jstHM(), printedAtSubmit: true }]); save(); }
        await printBox({ kind: S.収容数 && left >= S.収容数 ? 'full' : 'partial', qty: left }); return;
      }
      S.keptStock = left; save();
    } else if (boxed > good0) {
      var v2 = await modal(t('overTitle'), esc(t('overText', boxed, good0)), [{ label: t('back'), kind: 'primary', value: false }, { label: t('submitAnyway'), kind: 'danger', value: true }]);
      if (!v2) return;
    }
    var end = jstHM();
    var rows = [[t('sumProduct'), S.背番号 + (S.品番 ? ' / ' + S.品番 : '')], [t('sumInspector'), S.workers.join(', ')],
      [t('received'), rc.qty], [t('kensaNg'), ng], [t('good'), goodQty()], [t('holdRow'), holdQty()], [t('sumTime'), (S.timeStart || '?') + ' – ' + end],
      [t('sumBoxes'), t('labelsSub', goodBoxCount(), boxedQty()) + (S.keptStock ? ' · 在庫 ' + S.keptStock : '')],
      [t('sumPhoto'), S.photos.length ? t('defPhotoCount', S.photos.length) : t('photoNo')]];
    var html = '<table class="sumtable">' + rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</table>' +
      (S.needsSai ? '<div>' + esc(t('newbieNote')) + '</div>' : '');
    var ok = await modal(t('confirmSubmit'), html, [{ label: t('submit'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;

    if (!S.submitUid) { S.submitUid = uid('kso'); save(); }
    var body = recordBody(rc, end);
    busy(true, t('saving'));
    try {
      var r = await api('POST', '/api/oze-kensa/submit', body, 60000);
      busy(false);
      if (r.status === 201 || r.status === 200) {
        toast(r.body.Needs_SaiKensa ? t('submittedSai') : body.Received_Pending ? t('pendingToast') : t('submitted'), 5000);
        if (rc.src !== 'wait') addRunOffset(S.runId, rc.qty);   // the rest of this run starts after these
        clearRun(true); S.sessionId = ''; save();
        afterSubmit();
        return;
      }
      toast(t('submitFail', r.body.error || r.status), 6000);
    } catch (e) {
      busy(false); toast(t('submitFail', e.message || e), 6000);
    }
  }
  // MULTI: same checks as one cutter, then one kensaDB record per lane (cutter run); kensa NG split by the pieces of each run
  async function submitMulti() {
    await photosReady;
    var need = laneList().filter(function (x) { return !x.l.finalPress && !laneReset(x.u, x.l) && !laneLiveOurs(x.u, x.l); });
    if (need.length) { busy(true, t('saving')); await Promise.all(need.map(function (x) { return fetchFinalPressLane(x.u, true); })); busy(false); }
    if (await warnNgOver()) return;
    if (await warnZero()) return;
    var rc = receivedInfo(), lanes = rc.lanes || [];
    if (lanes.some(function (r) { return laneLiveOurs(r.u, r.l) && !r.l.finalPress; })) {
      if (!(await modal(t('cutterRunning'), '', [{ label: t('yes'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]))) return;
    } else if (lanes.some(function (r) { return !laneLiveOurs(r.u, r.l) && r.l.lastLive && !r.l.finalPress && !laneReset(r.u, r.l); })) {
      if (!(await modal(t('cutterNotConfirmed'), '', [{ label: t('yes'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]))) return;
    }
    var left = unboxed(), boxed = boxedQty(), good0 = goodQty();
    S.keptStock = 0;
    if (S.boxes.length && left > 0) {
      var v = await modal(t('leftTitle'), esc(t('leftText', good0, left)), [{ label: t('leftPrint', left), kind: 'primary', value: 'print' },
        { label: t('leftKeep'), value: 'keep' }, { label: t('back'), value: 'back' }]);
      if (v === 'back') return;
      if (v === 'print') { await printBox({ kind: S.収容数 && left >= S.収容数 ? 'full' : 'partial', qty: left }); return; }
      S.keptStock = left; save();
    } else if (boxed > good0) {
      if (!(await modal(t('overTitle'), esc(t('overText', boxed, good0)), [{ label: t('back'), kind: 'primary', value: false }, { label: t('submitAnyway'), kind: 'danger', value: true }]))) return;
    }
    var end = jstHM(), ng = ngTotal();
    var rows = [[t('sumProduct'), S.背番号 + (S.品番 ? ' / ' + S.品番 : '')], [t('sumInspector'), S.workers.join(', ')], [t('lblMachine'), UNIT],
      [t('received'), rc.qty + (lanes.length > 1 ? ' (' + lanes.map(function (r) { return r.u + ' ' + r.qty; }).join(' / ') + ')' : '')],
      [t('kensaNg'), ng], [t('good'), goodQty()], [t('holdRow'), holdQty()], [t('sumTime'), (S.timeStart || '?') + ' – ' + end],
      [t('sumBoxes'), t('labelsSub', goodBoxCount(), boxedQty()) + (S.keptStock ? ' · 在庫 ' + S.keptStock : '')],
      [t('sumPhoto'), S.photos.length ? t('defPhotoCount', S.photos.length) : t('photoNo')]];
    var html = '<table class="sumtable">' + rows.map(function (r) { return '<tr><td>' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</table>' +
      (S.needsSai ? '<div>' + esc(t('newbieNote')) + '</div>' : '');
    if (!(await modal(t('confirmSubmit'), html, [{ label: t('submit'), kind: 'primary', value: true }, { label: t('cancel'), value: false }]))) return;
    if (!S.submitUid) { S.submitUid = uid('kso'); save(); }
    var base = recordBody(rc, end);
    // no lane (nothing came from a cutter): one record, like one cutter without a run
    var list = lanes.length ? lanes : [{ u: UNIT, l: { runId: '' }, qty: rc.qty, src: rc.src }];
    var weights = list.map(function (r) { return r.qty; });
    var defs = defectsPayload(), split = list.map(function () { return []; });
    defs.forEach(function (d) { splitBy(d.count, weights).forEach(function (c, i) { if (c > 0) split[i].push({ id: d.id, jp: d.jp, en: d.en, count: c }); }); });
    // carried corrections go to the run whose earlier record holds that defect
    var corr = correctionsPayload(), corrSplit = list.map(function () { return []; });
    corr.forEach(function (c) {
      var left2 = c.count;
      list.forEach(function (r, i) {
        var have = r.l.taken && r.l.taken.runId === r.l.runId ? num((r.l.taken.byId || {})[c.id]) : 0, k = Math.min(left2, have);
        if (k > 0) { corrSplit[i].push({ id: c.id, jp: c.jp, en: c.en, count: k }); left2 -= k; }
      });
    });
    var start = S.timeStart || end;
    var mins = (function () { var a = start.split(':'), b = end.split(':'); var d = (+b[0] * 60 + +b[1]) - (+a[0] * 60 + +a[1]); return d < 0 ? d + 1440 : d; })();
    var holdSplit = splitBy(holdQty(), weights);
    var bodies = list.map(function (r, i) {
      var ngI = split[i].reduce(function (n, d) { return n + d.count; }, 0), holdI = num(holdSplit[i]), goodI = Math.max(0, r.qty - ngI - holdI);
      var b = Object.assign({}, base, {
        設備: r.u, machines: UNIT, Process_Quantity: r.qty, Total: goodI, Defects: split[i], Total_NG: ngI, Carried_Corrections: corrSplit[i],
        Cycle_Time: goodI > 0 ? Math.round((mins * 60 / goodI) * 100) / 100 : 0,
        製造ロット: lanes.length ? lotNumbers(r.u).join(', ') : base.製造ロット,
        Source_Run_ID: r.l.runId || null, Source_Press_ID: (r.l.finalPress && r.l.finalPress.id) || null,
        Received_Source: r.src, Received_Pending: !!(r.l.runId && lanePending(r.u, r.l, r)),
        Received_Manual: r.src === 'leader' && S.manualRecv ? S.manualRecv : null,
        Spare: i === 0 ? (S.keptStock || 0) : 0,
        Hold_Qty: holdI, Hold_Boxes: i === 0 ? base.Hold_Boxes : [],
        Submit_UID: list.length > 1 ? S.submitUid + '-' + (i + 1) : S.submitUid,
        Kensa_Group: { uid: S.submitUid, part: i + 1, parts: list.length, link: LINK_UNIT, machines: UNIT }
      });
      if (i > 0) delete b.images;            // the defect photos are saved once (first record)
      return b;
    });
    busy(true, t('saving'));
    var saved = 0, pend = false, sai = false;
    try {
      for (var i = 0; i < bodies.length; i++) {
        var r = await api('POST', '/api/oze-kensa/submit', bodies[i], 60000);
        if (!(r.status === 201 || r.status === 200)) { busy(false); return toast(t('submitFail', (r.body && r.body.error) || r.status), 6000); }
        saved++; pend = pend || bodies[i].Received_Pending; sai = sai || !!(r.body && r.body.Needs_SaiKensa);
      }
    } catch (e) { busy(false); return toast(t('submitFail', e.message || e), 6000); }
    busy(false);
    toast(sai ? t('submittedSai') : pend ? t('pendingToast') : bodies.length > 1 ? t('multiSaved', saved) : t('submitted'), 5000);
    list.forEach(function (r) { if (r.l.runId && r.src !== 'wait') addRunOffset(r.l.runId, r.qty); });   // the rest of each run starts after these
    clearRun(true); S.sessionId = ''; save();
    afterSubmit();
  }
  // submitted: like Reset, back to the inspector step (every other tab locked); はい starts the next inspection
  function afterSubmit() {
    if (SAI) loadPending();
    document.querySelectorAll('.tab-panel').forEach(function (p) { p.scrollTop = 0; });
    showWorkerStep();
    storageSweep();
  }
  async function reset() {
    var ok = await modal(t('resetTitle'), esc(t('resetText')) + (S.boxes.length ? '<br><br>' + esc(t('resetBoxes', S.boxes.length)) : ''), [{ label: t('reset'), kind: 'danger', value: true }, { label: t('cancel'), value: false }]);
    if (!ok) return;
    await doReset();
    storageSweep();
  }
  async function doReset() {
    try { if (S.sessionId) await api('POST', '/api/oze-kensa/session', { action: 'end', factory: FACTORY, machines: UNIT, sessionId: S.sessionId, reason: 'reset' }); } catch (e) { }
    clearRun(true); S.sessionId = ''; save();
    // like DCP's Reset: back to the inspector step (other tabs lock), every tab scrolled back to the top
    document.querySelectorAll('.tab-panel').forEach(function (p) { p.scrollTop = 0; });
    showWorkerStep();
  }

  /* ---------------- leftover data on this tablet ("tablet storage cleanup.js", window.FreyaStorage) ----------------
     Never while an inspection is in use: other pages' leftovers (unused 3+ days) only when nothing is open here
     (start without an inspection, after submit / reset); this page's own inspection only if it was last used 3+ days ago. */
  function inspectionOpen() { return !!(S.sessionId || S.box || (S.boxes || []).length || (S.photos || []).length || ngTotal() > 0); }
  function storageSweep() {
    if (!window.FreyaStorage) return;
    setTimeout(function () { if (phase !== 'main' || !inspectionOpen()) window.FreyaStorage.sweep(); }, 1500);
  }
  async function storageCheck() {
    var FS = window.FreyaStorage; if (!FS) return;
    if (!inspectionOpen()) return storageSweep();
    var last = FS.ownLast(0);
    if (!FS.isStale(last)) return;
    var v = await FS.askOwn({ last: last, rows: [[t('sumProduct'), S.背番号 || '—'], [t('sumInspector'), S.workers.join(', ') || '—'],
      [t('kensaNg'), String(ngTotal())], [t('labels'), String((S.boxes || []).length)], [t('sumPhoto'), String((S.photos || []).length)]] });
    if (v === 'clear') { await doReset(); storageSweep(); }
  }

  /* ---------------- wiring ---------------- */
  function wire() {
    $('hLang').onchange = function () { try { localStorage.setItem('appLanguage', this.value); } catch (e) { } render(); if (phase === 'worker') renderWorkers(); };
    $('hInfo').onclick = function () { toggleSidebar(); };
    $('sbClose').onclick = function () { toggleSidebar(false); };
    $('sbBack').onclick = function () { toggleSidebar(false); };
    var goFrom = function (ev) {
      if (ev.target.closest('#btnWorker')) return changeWorker();
      var g = ev.target.closest('[data-go]'); if (g) goTab(g.getAttribute('data-go'), true);
    };
    $('sumRows').onclick = goFrom; $('submitCheck').onclick = goFrom;
    $('wStart').onclick = confirmWorkers;
    $('wYes').onclick = function () { pick = S.workers.slice(); confirmWorkers(); };
    $('wChange').onclick = function () { wState = 'select'; pick = S.workers.length ? S.workers.slice() : ['']; renderWorkers(); };
    $('wAdd').onclick = function () {
      pick = pick.filter(function (n) { return n; });
      if (pick.length >= MAX_WORKERS) return;
      pick.push(''); renderWorkers(); openPicker(pick.length - 1);
    };
    $('wClose').onclick = closePicker;
    $('wModal').onclick = function (ev) { if (ev.target === this) closePicker(); };
    $('wNames').onclick = function (ev) {
      var d = ev.target.closest('[data-del]');
      if (d) { removeRecent(d.getAttribute('data-del')); return renderPicker(); }
      var b = ev.target.closest('[data-name]'); if (b) choose(b.getAttribute('data-name'));
    };
    $('wManualBtn').onclick = function () { $('wManualRow').style.display = 'flex'; $('wManualInput').focus(); };
    $('wManualOk').onclick = function () { choose($('wManualInput').value); };
    $('wManualInput').onkeydown = function (e) { if (e.key === 'Enter') choose(this.value); };
    $('btnSubmit').onclick = function () { if (BOXMODE) submitBoxes(); else submit(); };
    $('btnPrint').onclick = function () { if (BOXMODE) finishBox(); else printBox(); };
    $('btnPrintQuick').onclick = function () { $('btnPrint').click(); };
    if ($('btnVoidLabel')) $('btnVoidLabel').onclick = openVoidLabel;
    if ($('btnToKensa')) $('btnToKensa').onclick = function () { goTab('kensa', true); };
    $('wcSolo').onclick = switchToSolo; $('wcSwitch').onclick = switchToSolo;
    $('wcWait').onclick = function () { S.waitKeep = true; save(); render(); };
    $('btnBackInline').onclick = backToInline;
    $('btnScan').onclick = async function () { var v = await scanDialog(t(SOLO ? 'scanProductTitle' : 'scanTitle')); if (v) (SOLO ? soloScan : scanBox)(v); };
    $('scanInput').onkeydown = function (e) { if (e.key === 'Enter') { var v = this.value.trim(); this.value = ''; if (v) (SOLO ? soloScan : scanBox)(v); } };
    $('panel-progress').onclick = function (ev) { var x = ev.target.closest('[data-src]'); if (SOLO && ev.target.closest('#btnLotEdit')) return lotEditor();
      if (!x || !SOLO) return; soloRemoveSource(+x.getAttribute('data-src')); };
    $('vReceived').parentNode.onclick = function () { if (SOLO) soloCountScan(); else if (PRESS) pressAdjust(); };
    if ($('wcScan')) $('wcScan').onclick = pressScanStart;
    $('btnDropBox').onclick = dropBox;
    $('btnSpareLot').onclick = function () { addSpareLot(); };
    $('btnSpareBox').onclick = addSpareBox;
    $('spareList').onclick = function (ev) { var x = ev.target.closest('[data-sp]'); if (x) removeSpare(+x.getAttribute('data-sp')); };
    $('pendList').onclick = function (ev) { var x = ev.target.closest('[data-box]'); if (x) (SOLO ? soloScan : scanBox)(x.getAttribute('data-box')); };
    $('boxList').onclick = function (ev) { var x = ev.target.closest('[data-rp]'); if (x && BOXMODE) reprintDone(+x.getAttribute('data-rp')); };
    $('btnHandover').onclick = handover;
    $('btnReset').onclick = reset;
    $('btnAddSpare').onclick = addInlineSpare;
    $('numSpare').onclick = openSpareHistory;
    $('spareList').onclick = function (ev) { var b = ev.target.closest('[data-sp]'); if (b) removeInlineSpare(+b.getAttribute('data-sp')); };
    wireKeypad(); wirePreview();
    $('fStart').onchange = function () { S.timeStart = this.value; save(); scheduleHeartbeat(); };
    $('fDate').onchange = function () { S.date = this.value; save(); scheduleHeartbeat(); };
    $('fComment').oninput = function () { S.comment = this.value; save(); scheduleHeartbeat(); };
    $('btnDefPhoto').onclick = takeDefectPhoto;
    $('imageGallery').onclick = galleryClick;
    $('photoInput').onchange = async function () {
      var f = this.files && this.files[0]; this.value = '';
      if (!f || S.photos.length >= MAX_PHOTOS) return;
      try {
        var b64 = await readPhoto(f), id = uid('kph'), at = jstHM();
        await PDB.put({ id: id, page: LS_KEY, b64: b64, at: at, savedAt: Date.now() });
        photoData[id] = b64; S.photos.push({ id: id, at: at }); save(); render(); toast(t('defPhoto') + ' ' + S.photos.length, 1800);
      } catch (e) { console.warn('[OZE kensa] photo save failed', e); toast('photo error'); }
    };
    window.addEventListener('online', function () { heartbeat(); poll(); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { heartbeat(); poll(); mcPoll(); } });
    setInterval(mcPoll, MC_POLL_MS);
  }

  // press or CNC: setsubiDB machineType like DCP (cached per link, so an offline start keeps the last answer)
  async function refreshMachineType() {
    if (MODE !== 'inline' || MULTI || !UNIT_MACHINES.length) return;
    try {
      var r = await api('POST', '/queries', { dbName: 'Sasaki_Coating_MasterDB', collectionName: 'setsubiDB', query: {} }, 15000);
      if (!r.ok || !Array.isArray(r.body)) return;
      var isCnc = function (m) { return r.body.some(function (x) { return x && !x._archived && String(x.name || '').toUpperCase() === m && String(x.machineType || '').toUpperCase() === 'CNC'; }); };
      var type = UNIT_MACHINES.every(isCnc) ? 'CNC' : 'press';
      try { localStorage.setItem(PRESS_KEY, type); } catch (e) { }
      var was = PRESS; PRESS = type === 'press';
      if (was !== PRESS) { console.log('[OZE kensa] machine type', UNIT, type); document.body.classList.toggle('mode-press', PRESS); render(); }
    } catch (e) { console.warn('[OZE kensa] machine type lookup failed, keeping', PRESS ? 'press' : 'CNC', e); }
  }
  function init() {
    setupTabs();
    wire();
    if (!FACTORY || !UNIT) {
      return lockScreen('alert', t('blockedTitle'), t('blockedNoMachine'), []);
    }
    if (FACTORY.toUpperCase() === 'SCNA') {
      return lockScreen('alert', t('blockedTitle'), t('blockedScna'), []);
    }
    document.title = t(titleKey()) + ' ' + UNIT;
    document.body.classList.toggle('mode-box', BOXMODE);
    document.body.classList.toggle('mode-solo', SOLO);
    document.body.classList.toggle('mode-sai', MODE === 'sai');
    document.body.classList.toggle('mode-press', PRESS);
    load();
    refreshMachineType();
    if (MULTI && S.sel && S.sel.length) setSelection(S.sel);
    if (!S.lanes || typeof S.lanes !== 'object') S.lanes = {};
    if (window.FreyaStorage) window.FreyaStorage.register('kensa:' + LS_KEY);
    if (!Array.isArray(S.boxes)) S.boxes = [];
    photosReady = loadPhotos();
    try {
      var hw = JSON.parse(sessionStorage.getItem('ozeKensaHandoffWorkers') || 'null'); sessionStorage.removeItem('ozeKensaHandoffWorkers');
      if (Array.isArray(hw) && hw.length && !S.sessionId && !S.box && !(S.boxes || []).length) { S.workers = hw.slice(0, MAX_WORKERS); save(); }
    } catch (e) { }
    if (MODE === 'sai') { loadPending(); setInterval(loadPending, 30000); }
    loadPrinters();
    startSse();
    poll();
    // a locked screen waiting for the cutter's tablet to give the run back: the SSE wakes it, this covers a missed event
    setInterval(function () { if (phase === 'locked' && lockKind) poll(); }, 15000);
    if (S.背番号) { defectListFor = ''; loadProduct(S.背番号).then(loadDefects); }
    if (S.workers.length && S.sessionId) {
      // reload: same tablet, same session id -> the server answers 200 (or closed / conflict)
      startSession(false);
    } else {
      showWorkerStep();
    }
    photosReady.then(function () { setTimeout(storageCheck, 1500); });
  }

  // for headless tests / debugging
  window.OZK = { mode: MODE, press: function () { return PRESS; }, pressAdjust: pressAdjust, pressScanStart: pressScanStart, soloScan: soloScan, scanBox: scanBox, finishBox: finishBox, boxNums: boxNums, loadPending: loadPending, printBox: printBox, printer: printer, state: function () { return S; }, tab: function () { return curTab; }, goTab: goTab, view: function () { return view; }, phase: function () { return phase; }, snapshot: snapshot, render: render };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
