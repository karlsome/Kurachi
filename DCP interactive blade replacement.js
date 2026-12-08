/* ============================================================================
   DCP interactive: blade replacement (刃物交換) on CNC tablets.
   Loaded after "DCP interactive backend.js"; never on ?filter=SCNA.

   - Maintenance tab gets a 「刃物交換 / Blade replacement」 button (only when every machine of the tablet is
     setsubiDB machineType "CNC", same rule as isPressMachine()).
   - It opens a full-screen picker: machine (paired tablets only, e.g. OZNC04,OZNC06), heads (SP4 / SP6 / SP3),
     and one blade per head from Sasaki_Coating_MasterDB.NCBladeDB (thumbnail cards).
     SP4 starts on E21-1 and SP6 on Z045a; SP3 has no default.
   - 「開始」 saves the choice (localStorage, reload proof) and starts the normal maintenance timer. When the
     timer ends, showQuickMaintenanceReasonModal skips the reason list and saves the record as
       { comment: "刃物交換", type: "bladeReplacement", blades: [{ head, bladeId, bladeName }], machines? }
   - The 刃物交換 quick reason after a normal timer opens the same picker in "save" mode (time already measured).
   - Record shape is the one pressDB was standardized to on 2026-12-08 (freyaAdmin2 Equipment History reads it).
   ============================================================================ */
(function () {
  'use strict';
  var Q = new URLSearchParams(location.search);
  if ((Q.get('filter') || '') === 'SCNA') return;

  var HEADS = ['SP4', 'SP6', 'SP3'];
  var HEAD_DEFAULT = { SP4: 'E21-1', SP6: 'Z045a' };
  var HEAD_HINT = { SP4: 'フルカット / Full cut', SP6: 'ハーフカット / Half cut', SP3: '' };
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
  function writePending(p) { try { localStorage.setItem(pendingKey(), JSON.stringify(p)); } catch (e) { } }
  function clearPending() { try { localStorage.removeItem(pendingKey()); } catch (e) { } updateOverlayInfo(); }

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
        return slim;
      })
      .catch(function (err) {
        console.warn('NCBladeDB load failed, using cache', err);
        bladeList = readCachedBlades() || [];
        return bladeList;
      });
  }

  // ── styles ─────────────────────────────────────────────────────────────────────
  function injectStyles() {
    if (document.getElementById('brp-styles')) return;
    var css = [
      '.brp-overlay{position:fixed;inset:0;background:rgba(15,23,42,.6);z-index:10001;display:flex;align-items:stretch;justify-content:center;padding:16px;box-sizing:border-box;font-family:"Nunito Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;}',
      '.brp-sheet{background:#fff;border-radius:18px;width:100%;max-width:900px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 48px rgba(0,0,0,.25);}',
      '.brp-head{display:flex;align-items:center;justify-content:space-between;padding:18px 22px;border-bottom:1px solid #E5E7EB;}',
      '.brp-title{font-size:1.35rem;font-weight:800;color:#1F2733;}',
      '.brp-x{width:56px;height:56px;border:none;background:#F3F4F6;border-radius:14px;display:flex;align-items:center;justify-content:center;color:#374151;cursor:pointer;}',
      '.brp-body{flex:1;overflow-y:auto;padding:18px 22px 8px;-webkit-overflow-scrolling:touch;}',
      '.brp-step{margin-bottom:22px;}',
      '.brp-label{font-size:1rem;font-weight:800;color:#374151;margin-bottom:10px;display:flex;align-items:center;gap:8px;}',
      '.brp-num{width:28px;height:28px;border-radius:50%;background:#2E6FF2;color:#fff;font-size:.9rem;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;}',
      '.brp-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;}',
      '.brp-tile{min-height:84px;border:2px solid #D1D5DB;background:#fff;border-radius:14px;padding:12px;font-family:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;color:#1F2733;-webkit-tap-highlight-color:transparent;touch-action:manipulation;transition:background .12s,border-color .12s;}',
      '.brp-tile:active{transform:scale(.98);}',
      '.brp-tile .brp-big{font-size:1.5rem;font-weight:800;}',
      '.brp-tile .brp-small{font-size:.85rem;color:#6B7280;font-weight:600;}',
      '.brp-tile.on{border-color:#2E6FF2;background:#E8F0FE;color:#1D4ED8;}',
      '.brp-tile.on .brp-small{color:#1D4ED8;}',
      '.brp-check{display:none;}',
      '.brp-tile.on .brp-check{display:inline-flex;}',
      '.brp-head-block{border:1.5px solid #E5E7EB;border-radius:14px;padding:14px;margin-bottom:12px;background:#F9FAFB;}',
      '.brp-head-name{font-size:1.1rem;font-weight:800;color:#1F2733;margin-bottom:10px;}',
      '.brp-blades{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:12px;}',
      '.brp-blade{border:2px solid #D1D5DB;background:#fff;border-radius:14px;padding:8px;font-family:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:6px;-webkit-tap-highlight-color:transparent;touch-action:manipulation;position:relative;}',
      '.brp-blade img,.brp-blade .brp-noimg{width:100%;height:104px;object-fit:contain;border-radius:10px;background:#F3F4F6;}',
      '.brp-blade .brp-bname{font-size:1.05rem;font-weight:800;color:#1F2733;}',
      '.brp-blade.on{border-color:#2E6FF2;background:#E8F0FE;box-shadow:0 0 0 2px #2E6FF2 inset;}',
      '.brp-blade .brp-tick{position:absolute;top:6px;right:6px;width:30px;height:30px;border-radius:50%;background:#2E6FF2;color:#fff;display:none;align-items:center;justify-content:center;}',
      '.brp-blade.on .brp-tick{display:flex;}',
      '.brp-empty{padding:16px;color:#6B7280;font-size:.95rem;}',
      '.brp-foot{border-top:1px solid #E5E7EB;padding:14px 22px;display:flex;flex-direction:column;gap:10px;background:#fff;}',
      '.brp-summary{font-size:.95rem;color:#374151;font-weight:700;min-height:1.2em;}',
      '.brp-missing{color:#B45309;}',
      '.brp-actions{display:flex;gap:12px;}',
      '.brp-btn{flex:1;min-height:64px;border-radius:14px;font-family:inherit;font-size:1.15rem;font-weight:800;cursor:pointer;border:2px solid transparent;touch-action:manipulation;}',
      '.brp-cancel{flex:0 0 32%;background:#F3F4F6;color:#374151;border-color:#D1D5DB;}',
      '.brp-go{background:#2E6FF2;color:#fff;}',
      '.brp-go:disabled{background:#9CA3AF;cursor:not-allowed;}',
      '#bladeReplacementButton{height:56px;font-size:1.05rem;margin-bottom:12px;display:flex;align-items:center;justify-content:center;gap:8px;width:100%;border-radius:var(--btn-radius,12px);border:2px solid #2E6FF2;background:#E8F0FE;color:#1D4ED8;font-weight:800;font-family:inherit;cursor:pointer;touch-action:manipulation;}',
      '#maintenanceBladeInfo{margin:6px 0 0;font-size:1.15rem;font-weight:800;color:#fff;background:rgba(255,255,255,.15);padding:8px 16px;border-radius:12px;}'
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

  // ── picker ─────────────────────────────────────────────────────────────────────
  // opts.mode: 'start' (then start the maintenance timer) | 'save' (time already measured: startStr/endStr)
  function openPicker(opts) {
    opts = opts || {};
    injectStyles();
    var machines = machinesOfTablet();
    var needMachine = machines.length > 1;
    var state = {
      machines: needMachine ? [] : machines.slice(),
      heads: [],          // chosen heads, in HEADS order
      blade: {}           // head -> blade name
    };

    var ov = document.createElement('div');
    ov.className = 'brp-overlay';
    ov.id = 'bladeReplacementPicker';
    ov.innerHTML =
      '<div class="brp-sheet" role="dialog" aria-modal="true">' +
      '  <div class="brp-head"><div class="brp-title">刃物交換 / Blade replacement</div>' +
      '    <button type="button" class="brp-x" data-act="close" aria-label="close">' + ICON_X + '</button></div>' +
      '  <div class="brp-body"></div>' +
      '  <div class="brp-foot"><div class="brp-summary"></div>' +
      '    <div class="brp-actions">' +
      '      <button type="button" class="brp-btn brp-cancel" data-act="close">キャンセル<br><span style="font-size:.85rem;font-weight:700">Cancel</span></button>' +
      '      <button type="button" class="brp-btn brp-go" data-act="go"></button>' +
      '    </div></div>' +
      '</div>';
    document.body.appendChild(ov);
    var body = ov.querySelector('.brp-body');
    var go = ov.querySelector('[data-act="go"]');
    var summary = ov.querySelector('.brp-summary');
    go.innerHTML = opts.mode === 'save'
      ? '保存 / Save'
      : '開始 / Start maintenance timer';

    function bladeByName(name) { return (bladeList || []).find(function (b) { return b.name === name; }) || null; }

    function render() {
      var html = '';
      var n = 1;
      if (needMachine) {
        html += '<div class="brp-step"><div class="brp-label"><span class="brp-num">' + (n++) + '</span>どの機械？ / Which machine?</div><div class="brp-row">';
        machines.forEach(function (m) {
          var on = state.machines.indexOf(m) >= 0;
          html += '<button type="button" class="brp-tile' + (on ? ' on' : '') + '" data-machine="' + esc(m) + '"><span class="brp-big">' + esc(m) + '</span>' +
            '<span class="brp-small"><span class="brp-check">' + ICON_TICK + '</span>' + (on ? '選択中 / Selected' : 'タップ / Tap') + '</span></button>';
        });
        html += '</div></div>';
      }
      html += '<div class="brp-step"><div class="brp-label"><span class="brp-num">' + (n++) + '</span>交換するヘッド（複数可） / Heads replaced (one or more)</div><div class="brp-row">';
      HEADS.forEach(function (h) {
        var on = state.heads.indexOf(h) >= 0;
        html += '<button type="button" class="brp-tile' + (on ? ' on' : '') + '" data-head="' + h + '"><span class="brp-big">' + h + '</span>' +
          '<span class="brp-small"><span class="brp-check">' + ICON_TICK + '</span>' + esc(on ? (state.blade[h] || '刃物を選択 / Pick blade') : (HEAD_HINT[h] || 'タップ / Tap')) + '</span></button>';
      });
      html += '</div></div>';

      if (state.heads.length) {
        html += '<div class="brp-step"><div class="brp-label"><span class="brp-num">' + (n++) + '</span>使用した刃物 / Blade used</div>';
        state.heads.forEach(function (h) {
          html += '<div class="brp-head-block"><div class="brp-head-name">' + h + ' の刃物 / Blade for ' + h + '</div>';
          if (bladeList === null) {
            html += '<div class="brp-empty">読み込み中... / Loading...</div>';
          } else if (!bladeList.length) {
            html += '<div class="brp-empty">刃物マスタを読み込めません / Could not load the blade list</div>';
          } else {
            html += '<div class="brp-blades">';
            bladeList.forEach(function (b) {
              var on = state.blade[h] === b.name;
              html += '<button type="button" class="brp-blade' + (on ? ' on' : '') + '" data-pick-head="' + h + '" data-blade="' + esc(b.name) + '">' +
                '<span class="brp-tick">' + ICON_TICK + '</span>' +
                (b.imageURL ? '<img src="' + esc(b.imageURL) + '" alt="" loading="lazy">' : '<div class="brp-noimg"></div>') +
                '<span class="brp-bname">' + esc(b.name) + '</span></button>';
            });
            html += '</div>';
          }
          html += '</div>';
        });
        html += '</div>';
      }
      body.innerHTML = html;
      updateFooter();
    }

    function missing() {
      if (needMachine && !state.machines.length) return '機械を選んでください / Choose the machine';
      if (!state.heads.length) return 'ヘッドを選んでください / Choose SP4, SP6 or SP3';
      var noBlade = state.heads.filter(function (h) { return !state.blade[h]; });
      if (noBlade.length) return noBlade.join(', ') + ' の刃物を選んでください / Pick the blade for ' + noBlade.join(', ');
      return '';
    }

    function updateFooter() {
      var m = missing();
      go.disabled = Boolean(m);
      if (m) {
        summary.innerHTML = '<span class="brp-missing">' + esc(m) + '</span>';
      } else {
        summary.textContent = bladeSummaryText({
          machines: needMachine ? state.machines : [],
          blades: state.heads.map(function (h) { return { head: h, bladeName: state.blade[h] }; })
        });
      }
    }

    function close() { if (ov.parentNode) ov.parentNode.removeChild(ov); }

    ov.addEventListener('click', function (e) {
      var t = e.target.closest('button');
      if (!t || !ov.contains(t)) return;
      if (t.dataset.act === 'close') { close(); return; }
      if (t.dataset.act === 'go') { finish(); return; }
      if (t.dataset.machine) {
        var m = t.dataset.machine, i = state.machines.indexOf(m);
        if (i >= 0) state.machines.splice(i, 1); else state.machines.push(m);
        state.machines.sort(function (a, b) { return machines.indexOf(a) - machines.indexOf(b); });
        render();
        return;
      }
      if (t.dataset.head) {
        var h = t.dataset.head, j = state.heads.indexOf(h);
        if (j >= 0) {
          state.heads.splice(j, 1);
        } else {
          state.heads.push(h);
          state.heads.sort(function (a, b) { return HEADS.indexOf(a) - HEADS.indexOf(b); });
          if (!state.blade[h] && HEAD_DEFAULT[h] && bladeByName(HEAD_DEFAULT[h])) state.blade[h] = HEAD_DEFAULT[h];
        }
        render();
        return;
      }
      if (t.dataset.pickHead) {
        state.blade[t.dataset.pickHead] = t.dataset.blade;
        render();
      }
    });

    function finish() {
      if (missing()) return;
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
        var startBtn = document.getElementById('maintenanceStartButton');
        if (startBtn) startBtn.click();
        updateOverlayInfo();
      }
    }

    render();
    if (bladeList === null || !bladeList.length) {
      loadBlades().then(function () {
        if (!ov.parentNode) return;
        state.heads.forEach(function (h) {
          if (!state.blade[h] && HEAD_DEFAULT[h] && bladeByName(HEAD_DEFAULT[h])) state.blade[h] = HEAD_DEFAULT[h];
        });
        render();
      });
    }
  }

  // ── timer overlay shows what is being replaced ────────────────────────────────
  function updateOverlayInfo() {
    var ov = document.getElementById('maintenanceOverlay');
    if (!ov) return;
    var el = document.getElementById('maintenanceBladeInfo');
    var p = readPending();
    if (!p) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('p');
      el.id = 'maintenanceBladeInfo';
      var timer = document.getElementById('maintenanceTimerDisplay');
      if (timer) timer.parentNode.insertBefore(el, timer); else ov.appendChild(el);
    }
    el.textContent = '刃物交換: ' + bladeSummaryText(p);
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
      btn.innerHTML = ICON_CUT + '<span>刃物交換 / Blade replacement</span>';
      btn.addEventListener('click', function () { openPicker({ mode: 'start' }); });
      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
    }
    return btn;
  }
  function refreshButton() {
    var btn = ensureButton();
    if (btn) btn.style.display = isBladePickerTablet() ? '' : 'none';
  }

  window.isBladePickerTablet = isBladePickerTablet;
  window.openBladeReplacementPicker = openPicker;
  window.readPendingBladeReplacement = readPending;
  window.clearPendingBladeReplacement = clearPending;
  window.bladeSummaryText = bladeSummaryText;
  window.refreshBladeReplacementButton = refreshButton;

  function init() {
    refreshButton();
    updateOverlayInfo();
    if (isBladePickerTablet()) loadBlades();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
