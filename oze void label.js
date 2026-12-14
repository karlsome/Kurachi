/* =============================================================================
   OZE void label (小瀬 DCP interactive + Kensa interactive OZE)
   A label printed by mistake (one box too many) is tied to its box ID in ozeBoxDB. Scanning the label here voids
   that box ID on the server (POST /api/oze-boxes/:boxId/void): the box is kept for the record, but marked
   voided (kensaStatus 'voided'), so kensa, sai kensa and spare scans refuse it. The worker then sees a pop-up with
   a picture of the label (crossed out, box ID readable) and is told to throw it away.

   Only for a box that does not exist. A second copy of the same label (reprint) is the same box: do not void it,
   just throw the copy away (the confirm step says so).

   The label picture is the box's real .lbx template drawn by lbx preview.js (same renderer as freyaAdmin2's
   label template preview), with the printed values: the tablet's own print data when it printed the box
   (opt.findQuery), else rebuilt from the box + masterDB. Anything missing -> a simple drawn label instead.

   A leader (班長 / 課長 / 部長 / admin) must scan their QR (camera only) before the void is sent; the server checks
   the role again and writes every try (void / refused / already voided) to ozeVoidLogDB for the trace.

   window.OzeVoidLabel.open({ server, worker, factory, device, onVoided(box), findQuery(boxId) })   scan -> confirm -> leader scan -> void -> pop-up
   window.OzeVoidLabel.showVoided(box, justNow, opt)                                the "already voided" pop-up only
   window.OzeVoidLabel.isVoided(box)
   No emojis (UI rule). Language: localStorage appLanguage ('ja' default) or ?lang=.
   ========================================================================== */
(function () {
  'use strict';
  if (window.OzeVoidLabel) return;

  function lang() {
    try {
      var q = new URLSearchParams(location.search).get('lang');
      return (q || localStorage.getItem('appLanguage') || 'ja') === 'ja' ? 'ja' : 'en';   // en / pt -> English
    } catch (e) { return 'ja'; }
  }
  function L(ja, en) { return lang() === 'en' ? en : ja; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function isVoided(box) { return !!(box && (box.voided === true || box.kensaStatus === 'voided')); }
  function jstText(iso) {
    var d = new Date(iso); if (isNaN(d)) return '';
    var j = new Date(d.getTime() + 9 * 3600 * 1000);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return j.getUTCFullYear() + '/' + p(j.getUTCMonth() + 1) + '/' + p(j.getUTCDate()) + ' ' + p(j.getUTCHours()) + ':' + p(j.getUTCMinutes());
  }

  /* ---------------- styles ---------------- */
  function css() {
    if (document.getElementById('ozeVoidCss')) return;
    var st = document.createElement('style');
    st.id = 'ozeVoidCss';
    st.textContent =
      '.ozv-ov{position:fixed;inset:0;z-index:2147483200;background:rgba(16,24,40,.55);display:flex;align-items:center;justify-content:center;padding:16px;font-family:inherit}' +
      '.ozv-card{background:#fff;color:#101828;border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,.3);width:100%;max-width:520px;max-height:94vh;overflow:auto;padding:20px}' +
      '.ozv-title{font-weight:800;font-size:20px;margin:0 0 4px}' +
      '.ozv-sub{color:#475467;font-size:14px;margin:0 0 12px;line-height:1.45}' +
      '.ozv-btn{display:block;width:100%;min-height:52px;border-radius:12px;border:1px solid #D0D5DD;background:#fff;color:#101828;font-size:16px;font-weight:700;margin-top:10px;cursor:pointer}' +
      '.ozv-btn.danger{background:#DC2626;border-color:#B91C1C;color:#fff}' +
      '.ozv-btn.primary{background:#101828;border-color:#101828;color:#fff}' +
      '.ozv-btn.manual{background:#FACC15;border-color:#EAB308;color:#111}' +
      '.ozv-btn:disabled{opacity:.5}' +
      '.ozv-reader{width:100%;min-height:260px;border-radius:10px;overflow:hidden;background:#000}' +
      '.ozv-msg{font-size:14px;color:#DC2626;min-height:18px;margin-top:8px}' +
      '.ozv-in{width:100%;box-sizing:border-box;min-height:50px;font-size:18px;border:1px solid #D0D5DD;border-radius:10px;padding:0 12px}' +
      '.ozv-banner{background:#DC2626;color:#fff;border-radius:12px;padding:14px 16px;font-weight:800;font-size:19px;line-height:1.4;text-align:center;margin-bottom:14px}' +
      '.ozv-banner small{display:block;font-weight:600;font-size:14px;opacity:.95;margin-top:4px}' +
      '.ozv-warn{background:#FEF3C7;border:1px solid #F59E0B;color:#78350F;border-radius:10px;padding:10px 12px;font-size:14px;line-height:1.45;margin:10px 0}' +
      '.ozv-note{background:#F2F4F7;border-radius:10px;padding:10px 12px;font-size:14px;line-height:1.45;color:#344054;margin:10px 0}' +
      '.ozv-meta{font-size:14px;color:#344054;line-height:1.6;margin:10px 0}' +
      '.ozv-meta b{color:#101828}' +
      '.ozv-reasons{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 4px}' +
      '.ozv-reasons button{flex:1 1 45%;min-height:44px;border-radius:10px;border:1px solid #D0D5DD;background:#fff;font-size:14px;font-weight:700;cursor:pointer}' +
      '.ozv-reasons button.on{background:#101828;color:#fff;border-color:#101828}' +
      /* simulated 62 mm roll label */
      '.ozv-label{position:relative;overflow:hidden;background:#fff;border:2px solid #101828;border-radius:6px;padding:10px 12px;display:flex;gap:10px;font-family:"Hiragino Sans","Yu Gothic",sans-serif;color:#000}' +
      '.ozv-label .lt{flex:1;min-width:0}' +
      '.ozv-label .hb{font-size:22px;font-weight:900;letter-spacing:.5px;word-break:break-all}' +
      '.ozv-label .rw{font-size:13px;line-height:1.5;display:flex;gap:6px}' +
      '.ozv-label .rw span:first-child{color:#475467;min-width:52px}' +
      '.ozv-label .qty{font-size:26px;font-weight:900}' +
      '.ozv-label .id{font-size:13px;font-weight:800;margin-top:4px;word-break:break-all}' +
      '.ozv-label .mk{display:inline-block;border:2px solid #000;padding:0 6px;font-weight:900;font-size:13px;margin-bottom:4px}' +
      '.ozv-label .qr{width:96px;height:96px;flex:0 0 96px;display:flex;align-items:center;justify-content:center}' +
      '.ozv-label .qr svg,.ozv-label .qr img{width:96px;height:96px}' +
      '.ozv-label.void .lt,.ozv-label.void .qr{opacity:.7}' +
      '.ozv-x{position:absolute;inset:0;pointer-events:none}' +
      '.ozv-x:before,.ozv-x:after{content:"";position:absolute;left:-10%;right:-10%;top:50%;border-top:3px solid rgba(220,38,38,.65)}' +
      '.ozv-x:before{transform:rotate(18deg)}.ozv-x:after{transform:rotate(-18deg)}' +
      '.ozv-tpl{position:relative;overflow:hidden;border:1px solid #E4E7EC;border-radius:8px;background:#fff;padding:6px;min-height:120px;display:flex;align-items:center;justify-content:center}' +
      '.ozv-tpl img{display:block;width:100%;height:auto}' +
      '.ozv-tpl.void img{opacity:.7}' +
      '.ozv-tpl .ozv-wait{color:#98A2B3;font-size:13px}' +
      '.ozv-tpl .ozv-x:before,.ozv-tpl .ozv-x:after{border-top-width:5px}' +
      '.ozv-tplname{font-size:11px;color:#98A2B3;margin-top:4px;text-align:right}' +
      '.ozv-other{display:none;margin-top:8px}' +
      '.ozv-trash{display:flex;align-items:center;gap:10px;justify-content:center;font-weight:800;font-size:16px;color:#B91C1C;margin-top:12px}' +
      '.ozv-trash svg{width:28px;height:28px;stroke:#B91C1C;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}';
    document.head.appendChild(st);
  }

  function overlay(html) {
    css();
    var ov = document.createElement('div');
    ov.className = 'ozv-ov';
    ov.innerHTML = '<div class="ozv-card">' + html + '</div>';
    document.body.appendChild(ov);
    return ov;
  }

  /* ---------------- label preview ---------------- */
  function qrSvg(text) {
    try {
      if (typeof window.qrcode !== 'function') return '';
      var q = window.qrcode(0, 'M'); q.addData(String(text)); q.make();
      return q.createSvgTag({ cellSize: 3, margin: 0, scalable: true });
    } catch (e) { return ''; }
  }
  function labelHtml(box, voided) {
    var mark = box.layout === 'saiPending' ? '再検査待ち' : box.layout === 'final' ? '検査済' : box.layout === 'hold' ? '保留品' : '';
    var qr = (box.品番 || box.背番号 || '') + ',' + (box.qtyLabel != null ? box.qtyLabel : '') + ',' + (box.boxId || '');
    var svg = qrSvg(qr);
    var setsubi = (Array.isArray(box.machines) ? box.machines.join(',') : (box.machines || ''));
    return '<div class="ozv-label' + (voided ? ' void' : '') + '">' +
      '<div class="lt">' +
        (mark ? '<div class="mk">' + esc(mark) + '</div>' : '') +
        '<div class="hb">' + esc(box.品番 || box.背番号 || '—') + '</div>' +
        '<div class="rw"><span>背番号</span><b>' + esc(box.背番号 || '—') + '</b></div>' +
        (box.モデル ? '<div class="rw"><span>車型</span><b>' + esc(box.モデル) + '</b></div>' : '') +
        '<div class="rw"><span>収容数</span><span class="qty">' + esc(box.qtyLabel != null ? box.qtyLabel : '—') + '</span>' + (box.partial ? '<span style="align-self:center;color:#B45309;font-weight:700">' + esc(L('部分箱', 'partial')) + '</span>' : '') + '</div>' +
        '<div class="rw"><span>' + esc(L('印刷', 'Printed')) + '</span><span>' + esc(jstText(box.printedAt || box.createdAt)) + '</span></div>' +
        '<div class="id">' + esc((setsubi ? setsubi + ' ' : '') + (box.boxId || '')) + '</div>' +
      '</div>' +
      '<div class="qr">' + (svg || '<div style="width:96px;height:96px;border:2px dashed #98A2B3"></div>') + '</div>' +
      (voided ? '<div class="ozv-x"></div>' : '') +
      '</div>';
  }
  var TRASH = '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';

  /* ---------------- real template preview (lbx preview.js) ---------------- */
  function pad2(n) { return String(n).padStart(2, '0'); }
  function jstDateT(iso) {   // like the tablets' text_DateT: "YYYY-MM-DD - HH:mm" (JST)
    var d = new Date(iso); if (isNaN(d)) return '';
    var j = new Date(d.getTime() + 9 * 3600 * 1000);
    return j.getUTCFullYear() + '-' + pad2(j.getUTCMonth() + 1) + '-' + pad2(j.getUTCDate()) + ' - ' + pad2(j.getUTCHours()) + ':' + pad2(j.getUTCMinutes());
  }
  // print query "filename=..&text_品番=..&barcode_barcode=.." -> { name, values }
  function fromQuery(q) {
    var out = { name: '', values: {} };
    String(q || '').split('&').forEach(function (kv) {
      var i = kv.indexOf('='); if (i < 0) return;
      var k, v;
      try { k = decodeURIComponent(kv.slice(0, i)); v = decodeURIComponent(kv.slice(i + 1)); } catch (e) { return; }
      if (k === 'filename') out.name = v;
      else if (k.indexOf('text_') === 0) out.values[k.slice(5)] = v;
      else if (k.indexOf('barcode_') === 0) out.values[k.slice(8)] = v;
    });
    return out;
  }
  var MARK_FIELD = ['sample6.lbx', 'SRS3.lbx'];
  // No print data on this tablet: rebuild what the tablet printed from the box + its masterDB item
  async function rebuild(box, server) {
    var m = null;
    try {
      var r = await fetch(server + '/queries', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ dbName: 'Sasaki_Coating_MasterDB', collectionName: 'masterDB', query: { 背番号: box.背番号 } })
      });
      var list = r.ok ? await r.json() : [];
      m = Array.isArray(list) ? (list.filter(function (x) { return x && x.品番 === box.品番; })[0] || list[0] || null) : null;
    } catch (e) { m = null; }
    m = m || {};
    var byKensa = (box.stages || []).some(function (st) { return st && st.process === 'kensa' && st.kind !== 'dcp'; });
    var name = /\.lbx$/i.test(String(m.labelTemplate || '').trim()) ? String(m.labelTemplate).trim()
      : m.SRS === '有り' ? 'SRS3.lbx' : box.背番号 === 'NC2' ? 'NC21.lbx'
      : (box.背番号 === 'RA01' || box.背番号 === 'RA02') ? (byKensa ? '311BPlr2.lbx' : '311BPlr3.lbx') : 'sample6.lbx';
    var mark = box.layout === 'final' ? '検査済' : box.layout === 'saiPending' ? '再検査待ち' : box.layout === 'spare' ? '予備' : box.layout === 'hold' ? '保留品' : '';
    var machines = Array.isArray(box.machines) ? box.machines.join(',') : (box.machines || '');
    var v = {
      品番: box.品番 || m.品番 || '', 車型: box.モデル || m.モデル || '', 収容数: box.qtyLabel != null ? String(box.qtyLabel) : '',
      背番号: box.背番号 || '', RL: m['R/L'] || '', 材料: m.材料 || '', 色: m.色 || '', DateT: jstDateT(box.printedAt || box.createdAt),
      setsubi: [mark, byKensa ? '' : machines, box.boxId].filter(Boolean).join(' '),
      barcode: (box.品番 || m.品番 || box.背番号 || '') + ',' + (box.qtyLabel != null ? box.qtyLabel : '') + ',' + box.boxId
    };
    if (mark === '再検査待ち' && MARK_FIELD.indexOf(name) >= 0) { v.mark = mark; v.markbox = ' '; v.setsubi = box.boxId; }
    else if (mark === '保留品' && MARK_FIELD.indexOf(name) >= 0) { v.mark = mark; v.setsubi = box.boxId; }
    return { name: name, values: v };
  }
  async function previewData(box, opt) {
    var q = null;
    try { q = opt && typeof opt.findQuery === 'function' ? opt.findQuery(box.boxId) : null; } catch (e) { q = null; }
    if (q) { var f = fromQuery(q); if (f.name) return f; }
    return rebuild(box, opt.server);
  }
  // A box for the picture; fills itself with the real template, or the simple drawn label on any failure
  function previewSlot(box, voided, opt) {
    var id = 'ozvTpl' + Math.random().toString(36).slice(2, 8);
    setTimeout(async function () {
      var el = document.getElementById(id); if (!el) return;
      try {
        if (!window.LbxPreview) throw new Error('lbx preview.js not loaded');
        var d = await previewData(box, opt || {});
        var buf = await window.LbxPreview.load(opt.server, d.name);
        var r = await window.LbxPreview.renderLbx(buf, { values: d.values, scale: 3 });
        el = document.getElementById(id); if (!el) return;
        el.innerHTML = '<img alt="" src="' + r.canvas.toDataURL('image/png') + '">' +
          (voided ? '<div class="ozv-x"></div>' : '');
        var n = el.nextElementSibling; if (n && n.classList.contains('ozv-tplname')) n.textContent = d.name;
      } catch (e) {
        console.warn('[OZE void] template preview not drawn, simple label instead:', e && e.message);
        el = document.getElementById(id); if (!el) return;
        el.outerHTML = labelHtml(box, voided);
      }
    }, 0);
    return '<div class="ozv-tpl' + (voided ? ' void' : '') + '" id="' + id + '"><span class="ozv-wait">' + esc(L('ラベルを表示中…', 'Drawing the label…')) + '</span></div><div class="ozv-tplname"></div>';
  }

  /* ---------------- dialogs ---------------- */
  function message(title, bodyHtml) {
    return new Promise(function (resolve) {
      var ov = overlay('<div class="ozv-title">' + esc(title) + '</div><div class="ozv-sub">' + bodyHtml + '</div>' +
        '<button type="button" class="ozv-btn primary" data-v="ok">OK</button>');
      ov.querySelector('[data-v="ok"]').onclick = function () { ov.remove(); resolve(); };
    });
  }

  // The pop-up after voiding, and when an already voided label is scanned anywhere
  function showVoided(box, justNow, opt) {
    opt = opt || {}; opt.server = String(opt.server || window.serverURL || '').replace(/\/+$/, '');
    return new Promise(function (resolve) {
      var who = box.voidedBy ? esc(box.voidedBy) : '';
      var when = box.voidedAt ? esc(jstText(box.voidedAt)) : '';
      var ov = overlay(
        '<div class="ozv-banner">' + esc(L('このIDは無効になっています', 'This box ID is voided')) +
          '<small>' + esc(L('このラベルは使えません。捨ててください。', 'Do not use this label. Throw it away.')) + '</small></div>' +
        previewSlot(box, true, opt) +
        '<div class="ozv-meta"><b>' + esc(box.boxId || '') + '</b><br>' +
          (when ? esc(L('無効にした日時', 'Voided at')) + ': ' + when + (who ? ' · ' + who : '') + '<br>' : '') +
          (box.voidLeaderName || box.voidLeader ? esc(L('承認リーダー', 'Approved by leader')) + ': ' + esc(box.voidLeaderName || box.voidLeader) + '<br>' : '') +
          (box.voidReason ? esc(L('理由', 'Reason')) + ': ' + esc(reasonText(box.voidReason)) + (box.voidNote ? ' (' + esc(box.voidNote) + ')' : '') : '') + '</div>' +
        '<div class="ozv-trash">' + TRASH + '<span>' + esc(justNow ? L('ラベルを剥がして捨ててください', 'Peel the label off and throw it away') : L('このラベルは使用禁止です', 'This label must not be used')) + '</span></div>' +
        '<button type="button" class="ozv-btn danger" data-v="ok">' + esc(L('捨てました', 'Thrown away')) + '</button>');
      ov.querySelector('[data-v="ok"]').onclick = function () { ov.remove(); resolve(); };
    });
  }

  // quick reasons (one tap); 'other' asks for a short note. Same ids as OZE_VOID_REASONS in server.js.
  var REASONS = [
    { id: 'accidental', ja: '誤って印刷', en: 'Accidental print' },
    { id: 'wrongButton', ja: 'ボタンの押し間違い', en: 'Pressed the wrong button' },
    { id: 'double', ja: '二重印刷 (2回押した)', en: 'Printed twice' },
    { id: 'tooMany', ja: '箱より多く印刷', en: 'More labels than boxes' },
    { id: 'wrongQty', ja: '数量間違い', en: 'Wrong count' },
    { id: 'wrongItem', ja: '品番・背番号間違い', en: 'Wrong item' },
    { id: 'test', ja: 'テスト印刷', en: 'Test print' },
    { id: 'other', ja: 'その他', en: 'Other' }
  ];
  function reasonText(id) {
    for (var i = 0; i < REASONS.length; i++) if (REASONS[i].id === id) return L(REASONS[i].ja, REASONS[i].en);
    return id;
  }

  // Things that make voiding this box suspicious: someone already worked with it
  function warnings(box) {
    var out = [];
    var stages = Array.isArray(box.stages) ? box.stages : [];
    if (stages.some(function (s) { return s && s.process === 'saiKensa'; })) out.push(L('この箱は再検査済みです。', 'This box was already re-inspected (sai kensa).'));
    else if (box.kensaStatus === 'saiPending' || box.kensaStatus === 'done') {
      var k = stages.filter(function (s) { return s && s.process === 'kensa'; }).pop();
      // a kensa stage printed together with the box (inline / DCP kensa) is normal; a later solo kensa means the box was really there
      if (k && k.kind === 'solo') out.push(L('この箱は検査済みです (単独検査)。', 'This box was already inspected (solo kensa).'));
    }
    if (Array.isArray(box.usedAsSpare) && box.usedAsSpare.length) {
      out.push(L('この箱は予備として使われています (→ ', 'This box was used as spare (→ ') + box.usedAsSpare.map(function (u) { return u.intoBoxId; }).join(', ') + ')');
    }
    return out;
  }

  function confirmVoid(box, opt) {
    return new Promise(function (resolve) {
      var warn = warnings(box);
      var reason = '';
      var ov = overlay(
        '<div class="ozv-title">' + esc(L('このラベルを無効にしますか？', 'Void this label?')) + '</div>' +
        '<div class="ozv-sub">' + esc(L('箱のないラベル (余分に印刷したもの) だけを無効にしてください。', 'Only void a label that has no box (printed one too many).')) + '</div>' +
        previewSlot(box, false, opt) +
        '<div class="ozv-meta"><b>' + esc(box.boxId) + '</b> · ' + esc(box.qtyLabel != null ? box.qtyLabel : '—') + ' ' + esc(L('個', 'pcs')) +
          (box.worker ? ' · ' + esc(box.worker) : '') + '</div>' +
        (warn.length ? '<div class="ozv-warn"><b>' + esc(L('注意', 'Check')) + ':</b> ' + warn.map(esc).join('<br>') + '</div>' : '') +
        '<div class="ozv-note">' + esc(L('同じラベルを再印刷した余りのコピー (同じボックスID) は無効にしないでください。箱は本物なので、余ったコピーだけを捨ててください。',
          'A spare copy of a reprinted label (same box ID) is a real box: do not void it, just throw the extra copy away.')) + '</div>' +
        '<div style="font-weight:700;font-size:14px;margin-top:8px">' + esc(L('理由を選んでください', 'Choose the reason')) + '</div>' +
        '<div class="ozv-reasons">' + REASONS.map(function (r) {
          return '<button type="button" data-r="' + r.id + '"' + (r.id === reason ? ' class="on"' : '') + '>' + esc(L(r.ja, r.en)) + '</button>';
        }).join('') + '</div>' +
        '<div class="ozv-other"><input class="ozv-in" type="text" maxlength="120" placeholder="' + esc(L('理由を入力', 'Type the reason')) + '"></div>' +
        '<button type="button" class="ozv-btn danger" data-v="yes" disabled>' + esc(L('無効にする (次: リーダー確認)', 'Void this label (next: leader scan)')) + '</button>' +
        '<button type="button" class="ozv-btn" data-v="no">' + esc(L('キャンセル', 'Cancel')) + '</button>');
      var yes = ov.querySelector('[data-v="yes"]'), other = ov.querySelector('.ozv-other'), note = other.querySelector('input');
      function sync() { yes.disabled = !reason || (reason === 'other' && !note.value.trim()); }
      note.oninput = sync;
      ov.querySelectorAll('[data-r]').forEach(function (b) {
        b.onclick = function () {
          reason = b.getAttribute('data-r');
          ov.querySelectorAll('[data-r]').forEach(function (x) { x.classList.toggle('on', x === b); });
          other.style.display = reason === 'other' ? 'block' : 'none';
          if (reason === 'other') setTimeout(function () { note.focus(); }, 50);
          sync();
        };
      });
      yes.onclick = function () { if (yes.disabled) return; ov.remove(); resolve({ reason: reason, note: reason === 'other' ? note.value.trim() : '' }); };
      ov.querySelector('[data-v="no"]').onclick = function () { ov.remove(); resolve(null); };
    });
  }

  // Camera scanner + manual box ID -> Promise(text | null). so.leader: the leader's QR, camera only (no typing)
  function scan(so) {
    so = so || {};
    return new Promise(function (resolve) {
      var ov = overlay(
        '<div class="ozv-title">' + esc(so.title || L('無効にするラベルをスキャン', 'Scan the label to void')) + '</div>' +
        '<div class="ozv-sub">' + esc(so.sub || L('余分に印刷したラベルのQRコードをカメラに向けてください', 'Point the camera at the QR code of the extra label')) + '</div>' +
        (so.note ? '<div class="ozv-note" style="color:#b91c1c;font-weight:700">' + esc(so.note) + '</div>' : '') +
        '<div class="ozv-reader" id="ozvReader"></div>' +
        '<div class="ozv-msg"></div>' +
        '<div class="ozv-manual" style="display:none;margin-top:8px"><input class="ozv-in" type="text" autocapitalize="characters" placeholder="' + esc(L('ボックスID (例 3TD-20261214-B004)', 'Box ID (e.g. 3TD-20261214-B004)')) + '">' +
          '<button type="button" class="ozv-btn primary" data-v="go">OK</button></div>' +
        '<button type="button" class="ozv-btn manual" data-v="manual">' + esc(L('手動で入力', 'Enter manually')) + '</button>' +
        '<button type="button" class="ozv-btn" data-v="cancel">' + esc(L('キャンセル', 'Cancel')) + '</button>');
      var scanner = null, done = false;
      var msg = ov.querySelector('.ozv-msg');
      if (so.leader) { ov.querySelector('[data-v="manual"]').style.display = 'none'; }
      function finish(v) {
        if (done) return; done = true;
        var stop = scanner ? scanner.stop().then(function () { try { scanner.clear(); } catch (e) { } }).catch(function () { }) : Promise.resolve();
        stop.then(function () { ov.remove(); resolve(v); });
      }
      ov.querySelector('[data-v="cancel"]').onclick = function () { finish(null); };
      ov.querySelector('[data-v="manual"]').onclick = function () {
        ov.querySelector('.ozv-manual').style.display = '';
        ov.querySelector('[data-v="manual"]').style.display = 'none';
        var inp = ov.querySelector('.ozv-in'); setTimeout(function () { inp.focus(); }, 50);
      };
      ov.querySelector('[data-v="go"]').onclick = function () {
        var v = String(ov.querySelector('.ozv-in').value || '').trim();
        if (v) finish(v);
      };
      ov.querySelector('.ozv-in').onkeydown = function (e) { if (e.key === 'Enter') ov.querySelector('[data-v="go"]').click(); };
      if (typeof window.Html5Qrcode !== 'function') { msg.textContent = L('スキャナーを使えません。手動で入力してください。', 'Scanner not available. Enter it manually.'); return; }
      try {
        scanner = new window.Html5Qrcode('ozvReader');
        scanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 230, height: 230 } },
          function (text) { finish(String(text || '').trim()); }, function () { })
          .catch(function () { scanner = null; if (!done) msg.textContent = L('カメラを使えません。手動で入力してください。', 'Cannot use the camera. Enter it manually.'); });
      } catch (e) { scanner = null; msg.textContent = L('カメラを使えません。手動で入力してください。', 'Cannot use the camera. Enter it manually.'); }
    });
  }

  // QR "品番,qty,boxId" -> boxId | a typed box ID | '' (old label "品番,収容数": no ID)
  function parseBoxId(text) {
    var parts = String(text || '').split(',').map(function (x) { return x.trim(); });
    if (parts.length >= 3 && parts[2]) return parts[2];
    if (parts.length === 1 && /-B\d+$/i.test(parts[0])) return parts[0];
    return '';
  }

  var _busy = false;
  async function open(opt) {
    opt = opt || {};
    if (_busy) return null;
    _busy = true;
    try {
      var server = String(opt.server || window.serverURL || '').replace(/\/+$/, '');
      var text = await scan();
      if (text == null) return null;
      var boxId = parseBoxId(text);
      if (!boxId) {
        await message(L('ボックスIDがありません', 'No box ID'), esc(L('このラベルにはボックスIDがないため、無効にできません。不要なら捨ててください。', 'This label has no box ID, so there is nothing to void. Throw it away if it is not needed.')));
        return null;
      }
      var box;
      try {
        var r = await fetch(server + '/api/oze-boxes/' + encodeURIComponent(boxId), { cache: 'no-store', signal: AbortSignal.timeout(8000) });
        if (r.status === 404) box = null;
        else if (!r.ok) throw new Error('HTTP ' + r.status);
        else box = await r.json();
      } catch (e) {
        await message(L('サーバーに接続できません', 'Server not reachable'), esc(L('もう一度試してください。', 'Try again.')) + '<br><small>' + esc(e.message || e) + '</small>');
        return null;
      }
      if (!box) { await message(L('ボックスが見つかりません', 'Box not found'), '<b>' + esc(boxId) + '</b>'); return null; }
      opt.server = server;
      if (isVoided(box)) { await showVoided(box, false, opt); return null; }
      if (box.factory === 'SCNA') { await message(L('SCNAのラベルです', 'SCNA label'), esc(L('ここでは無効にできません。', 'It cannot be voided here.'))); return null; }

      var c = await confirmVoid(box, opt);
      if (!c) return null;
      // leader approval: scan, the server checks the role; a wrong QR -> scan again (or cancel)
      var res, body, note = '';
      for (;;) {
        var code = await scan({ leader: true, note: note,
          title: L('リーダーのQRコードをスキャン', 'Scan the leader\'s QR code'),
          sub: L('ラベルを無効にするにはリーダーの承認が必要です', 'A leader must approve voiding this label') + ' · ' + boxId });
        if (code == null) return null;
        try {
          res = await fetch(server + '/api/oze-boxes/' + encodeURIComponent(boxId) + '/void', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(12000),
            body: JSON.stringify({ by: opt.worker || '', leader: String(code).trim(), reason: c.reason, note: c.note || '', device: opt.device || '', factory: opt.factory || '' })
          });
          body = await res.json().catch(function () { return {}; });
        } catch (e) {
          await message(L('無効にできませんでした', 'Could not void the label'), esc(e.message || e));
          return null;
        }
        if (res.status === 403 && body && body.leaderRequired) {
          note = body.error === 'not a leader' ? L('リーダーではありません。リーダーのQRをスキャンしてください。', 'Not a leader. Scan a leader\'s QR code.')
            : L('リーダーが見つかりません。もう一度スキャンしてください。', 'Leader not found. Scan again.');
          continue;
        }
        break;
      }
      if (!res.ok || !body || !body.boxId) {
        await message(L('無効にできませんでした', 'Could not void the label'), esc((body && body.error) || ('HTTP ' + res.status)));
        return null;
      }
      // the picture is drawn before onVoided takes the box (and its print data) off this tablet's list
      var q0 = null; try { q0 = typeof opt.findQuery === 'function' ? opt.findQuery(boxId) : null; } catch (e) { }
      if (typeof opt.onVoided === 'function') { try { opt.onVoided(body); } catch (e) { console.warn('[OZE void] onVoided failed', e); } }
      await showVoided(body, !body.alreadyVoided, Object.assign({}, opt, { findQuery: function () { return q0; } }));
      return body;
    } finally { _busy = false; }
  }

  window.OzeVoidLabel = { open: open, showVoided: showVoided, isVoided: isVoided, parseBoxId: parseBoxId };
})();
