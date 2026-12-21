/**
 * firstKojoNippo.js
 * Logic for First Factory Nippo (第一工場 日報) Tablet UI
 */

// Server address comes from config.js - change it there, not here.
const serverURL = window.serverURL || "https://kurachi.onrender.com";

// The production day runs until 02:00 the next morning (JST): at 01:30 it is still yesterday's list.
// The server closes the finished day at the same hour (unfinished rolls -> 除外 未処理).
const DAY_CUTOFF_HOUR = 2;

function getTodayDateString() {
    return new Date(Date.now() - DAY_CUTOFF_HOUR * 3600000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
}

// At 02:00 move a tablet that is showing the day that just ended to the new day, without a reload.
// A date picked by hand (any other day) is left alone. Also runs on load, so a tab reopened
// after 02:00 starts on the new day.
function startWorkDayWatcher(switchTo, canSwitch = () => true) {
    const KEY = 'firstkojo_nippo_workday';
    const check = () => {
        const today = getTodayDateString();
        const last = sessionStorage.getItem(KEY) || today;
        if (today !== last && state.selectedDate === last) {
            if (!canSwitch()) return; // busy (pop-up open) -> try again in 30s
            switchTo(today);
            showToast(`日付が変わりました: ${today} の生産リストを表示します`, 'info', 6000);
        }
        sessionStorage.setItem(KEY, today);
    };
    check();
    setInterval(check, 30000);
}

const savedInitialTab = localStorage.getItem('firstkojo_nippo_main_tab');
const initialTabIndex = (savedInitialTab !== null && !isNaN(parseInt(savedInitialTab, 10)))
    ? parseInt(savedInitialTab, 10)
    : 0;

// Worker roles (each role can hold multiple names)
const WORKER_ROLES = [
    { key: 'feeding', ja: '投入', en: 'Feeding' },
    { key: 'operator', ja: 'オペレーター', en: 'Operator' },
    { key: 'support', ja: 'サポート', en: 'Support' },
    { key: 'cutter', ja: 'カッター', en: 'Cutter' },
    { key: 'unloader', ja: '取り出し', en: 'Unloader' }
];

function emptyWorkerRoles() {
    const roles = {};
    WORKER_ROLES.forEach(r => { roles[r.key] = []; });
    return roles;
}

function loadWorkerRoles() {
    const roles = emptyWorkerRoles();
    try {
        const saved = JSON.parse(localStorage.getItem('firstkojo_nippo_worker_roles') || 'null');
        if (saved && typeof saved === 'object') {
            WORKER_ROLES.forEach(r => {
                if (Array.isArray(saved[r.key])) roles[r.key] = saved[r.key].filter(Boolean);
            });
        }
    } catch { }
    return roles;
}

// Combined display name of everyone across all roles (used where a single worker string is expected)
function summarizeWorkerRoles(roles) {
    const seen = [];
    WORKER_ROLES.forEach(r => (roles[r.key] || []).forEach(n => { if (!seen.includes(n)) seen.push(n); }));
    return seen.join('・');
}

const initialWorkerRoles = loadWorkerRoles();

const state = {
    // Logged in only once roles have been set up (older single-name logins must pick roles again)
    workerName: (localStorage.getItem('firstkojo_nippo_worker_name') && summarizeWorkerRoles(initialWorkerRoles))
        ? summarizeWorkerRoles(initialWorkerRoles)
        : null,
    workerRoles: initialWorkerRoles,
    activeWorkerRole: null,
    // 段替え / setup timers for the selected date, keyed by setup groupId (setup_<id>)
    setupRecords: {},
    setupModalMinimized: true, // a setup still running after reload shows as the pinned bar
    machineName: null,
    filterName: "第一工場",

    currentMainTab: initialTabIndex, // 0: User, 1: List, 2: Queue, 3: Info, 4: History, 5: Production, 6: Submit

    selectedDate: sessionStorage.getItem('firstkojo_nippo_date') || getTodayDateString(),
    dailySchedule: null,
    scheduledItems: [],
    selectedItem: (() => {
        try {
            return JSON.parse(sessionStorage.getItem('firstkojo_nippo_selected_item') || 'null');
        } catch {
            return null;
        }
    })(),
    isLoadingSchedule: false,
    listViewMode: localStorage.getItem('firstkojo_list_view_mode') || 'card',

    // Staging Queue & Feed Modal State
    stagingQueue: [],
    isQueueCollapsed: localStorage.getItem('firstkojo_queue_collapsed') === 'true',
    expandedGroups: new Set(),
    activeRollPhotoTarget: null, // { itemId, gIdx, rIdx }
    historyFilter: 'all', // 'all', 'enqueued', 'excluded'
    historyView: 'card', // 'card' | 'list'
    masterData: [],
    currentFeedItem: null,
    currentFeedGroup: null,
    capturedPhotoBase64: null,
    uploadedPhotoUrl: null,
    cameraStream: null,

    // Learned QR patterns cached locally (zero scan latency)
    learnedQRPatterns: (() => {
        try {
            return JSON.parse(localStorage.getItem('firstkojo_learned_qr_patterns') || '[]');
        } catch (e) {
            return [];
        }
    })(),
    currentModalHinban: '',
    currentModalLotNo: '',
    currentModalRawQR: '',
    currentModalCustomSlices: {},

    // Monitor Blank Detection & Projection State
    isMonitorBlank: null,
    lastProjectedItem: null,
    blankMonitorWarningDismissedUntil: 0,
    pendingBlankMonitorMaterial: null
};

// -----------------------------------------------------
// URL Parameter Parsing
// -----------------------------------------------------
function parseParams() {
    let searchStr = window.location.search;
    while (searchStr.startsWith('?')) {
        searchStr = searchStr.substring(1);
    }
    const params = new URLSearchParams(searchStr);

    if (params.has('machine') || params.has('?machine')) {
        state.machineName = params.get('machine') || params.get('?machine');
        const tag = document.getElementById('machineNameTag');
        if (tag) tag.textContent = `${_t('fk_machine_prefix')}${state.machineName}`;
    }
    if (params.has('filter') || params.has('?filter')) {
        state.filterName = params.get('filter') || params.get('?filter');
    }
    if (params.has('date') || params.has('?date')) {
        const d = params.get('date') || params.get('?date');
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
            state.selectedDate = d;
        }
    }
}

// -----------------------------------------------------
// Worker Setup & Modal Logic
// -----------------------------------------------------
let workerNamesData = [];

function initWorker() {
    const welcomeBack = document.getElementById('welcomeBackContainer');
    const newWorker = document.getElementById('newWorkerContainer');
    const confirmName = document.getElementById('confirmUserName');

    if (state.workerName) {
        if (welcomeBack) welcomeBack.classList.add('active');
        if (newWorker) newWorker.classList.remove('active');
        if (confirmName) renderWorkerRolesSummary(confirmName);
    } else {
        if (welcomeBack) welcomeBack.classList.remove('active');
        if (newWorker) newWorker.classList.add('active');
        renderWorkerRoleEditor();
    }
    updateTabLocks();
}

function getWorkerRolesPayload() {
    const roles = {};
    WORKER_ROLES.forEach(r => { roles[r.key] = [...(state.workerRoles[r.key] || [])]; });
    return roles;
}

function persistWorkerRoles() {
    localStorage.setItem('firstkojo_nippo_worker_roles', JSON.stringify(state.workerRoles));
    scheduleCrewSync();
}

// Crew -> server (2026-12-21): each roll records the crew set while it RUNS (server keeps a
// timeline in firstFactoryCrew), not the crew at feeding time. Sent a few seconds after a change
// (edits settle), on confirm and on page load; the server ignores an unchanged crew.
let crewSyncTimer = null;
function scheduleCrewSync(delayMs = 4000) {
    clearTimeout(crewSyncTimer);
    crewSyncTimer = setTimeout(syncCrewToServer, delayMs);
}

async function syncCrewToServer() {
    const roles = getWorkerRolesPayload();
    if (!WORKER_ROLES.some(r => (roles[r.key] || []).length)) return;
    try {
        await fetch(`${serverURL}/api/production/crew`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                factory: '第一工場',
                machine: state.machineName || 'PSA2',
                date: state.selectedDate,
                roles,
                worker: summarizeWorkerRoles(state.workerRoles)
            })
        });
    } catch (e) {
        console.warn('crew sync failed (retry in 1 min)', e.message);
        scheduleCrewSync(60000);
    }
}

function roleLabelHtml(role, idx) {
    return `<div class="worker-role-label">${idx + 1}. ${escapeHtml(role.ja)}<small>${escapeHtml(role.en)}</small></div>`;
}

function workerChipsHtml(names) {
    return names.length
        ? names.map(n => `<span class="worker-role-chip" style="padding-right: 12px;">${escapeHtml(n)}</span>`).join('')
        : '<span class="worker-role-empty">未選択 (None)</span>';
}

function renderWorkerRolesSummary(container) {
    container.innerHTML = WORKER_ROLES.map((role, idx) =>
        `<div class="worker-role-row">${roleLabelHtml(role, idx)}<div class="worker-role-chips">${workerChipsHtml(state.workerRoles[role.key] || [])}</div></div>`
    ).join('');
}

function renderWorkerRoleEditor() {
    const container = document.getElementById('workerRolesContainer');
    if (!container) return;
    container.innerHTML = '';

    WORKER_ROLES.forEach((role, idx) => {
        const row = document.createElement('div');
        row.className = 'worker-role-row';
        row.innerHTML = roleLabelHtml(role, idx);

        const chips = document.createElement('div');
        chips.className = 'worker-role-chips';
        const names = state.workerRoles[role.key] || [];
        if (names.length === 0) chips.innerHTML = workerChipsHtml([]);
        names.forEach(name => {
            const chip = document.createElement('span');
            chip.className = 'worker-role-chip';
            chip.textContent = name;
            const del = document.createElement('button');
            del.type = 'button';
            del.textContent = '×';
            del.title = '削除 (Remove)';
            del.onclick = () => removeWorkerFromRole(role.key, name);
            chip.appendChild(del);
            chips.appendChild(chip);
        });
        row.appendChild(chips);

        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'worker-role-add';
        addBtn.textContent = '＋ 追加';
        addBtn.onclick = () => openWorkerModalForRole(role.key);
        row.appendChild(addBtn);

        container.appendChild(row);
    });
}

function openWorkerModalForRole(roleKey) {
    state.activeWorkerRole = roleKey;
    const role = WORKER_ROLES.find(r => r.key === roleKey);
    const title = document.getElementById('workerModalTitle');
    if (title && role) title.textContent = `${role.ja} (${role.en})`;
    const manualRow = document.getElementById('manualEntryRow');
    if (manualRow) manualRow.style.display = 'none';
    renderWorkerNames();
    const modal = document.getElementById('workerNameModal');
    if (modal) modal.style.display = 'flex';
}

function closeWorkerModal() {
    const modal = document.getElementById('workerNameModal');
    if (modal) modal.style.display = 'none';
    state.activeWorkerRole = null;
    renderWorkerRoleEditor();
}

function addWorkerToRole(roleKey, name) {
    const clean = String(name || '').trim();
    if (!roleKey || !clean) return;
    const list = state.workerRoles[roleKey] || (state.workerRoles[roleKey] = []);
    if (!list.includes(clean)) list.push(clean);
    saveRecentWorker(clean);
    persistWorkerRoles();
}

function removeWorkerFromRole(roleKey, name) {
    state.workerRoles[roleKey] = (state.workerRoles[roleKey] || []).filter(n => n !== name);
    persistWorkerRoles();
    renderWorkerRoleEditor();
}

async function fetchWorkersFromMongoDB() {
    if (!state.filterName) return;
    try {
        const response = await fetch(`${serverURL}/getWorkerNames?selectedFactory=${encodeURIComponent(state.filterName)}`);
        if (!response.ok) throw new Error("Failed to fetch worker names");
        const workers = await response.json();

        workerNamesData = workers;

        const dataList = document.getElementById("machine-operator-suggestions");
        if (dataList) {
            dataList.innerHTML = "";
            workerNamesData.forEach(name => {
                const option = document.createElement("option");
                option.value = name;
                dataList.appendChild(option);
            });
        }
    } catch (error) {
        console.error("Error fetching worker names:", error);
    }
}

function getRecentWorkers() {
    try {
        return JSON.parse(localStorage.getItem('firstkojo_recent_workers') || '[]');
    } catch {
        return [];
    }
}

function saveRecentWorker(name) {
    if (!name) return;
    let recent = getRecentWorkers();
    recent = recent.filter(w => w !== name);
    recent.unshift(name);
    if (recent.length > 10) recent.pop();
    localStorage.setItem('firstkojo_recent_workers', JSON.stringify(recent));
}

function removeFromRecentWorkers(name) {
    let recent = getRecentWorkers();
    recent = recent.filter(w => w !== name);
    localStorage.setItem('firstkojo_recent_workers', JSON.stringify(recent));
    renderWorkerNames();
}

function groupNamesByLetter(names) {
    const grouped = {};
    names.forEach(name => {
        let firstChar = name.charAt(0).toUpperCase();
        if (/[A-Z]/.test(firstChar)) {
            firstChar = firstChar;
        } else if (/[ぁ-ん]/.test(name.charAt(0))) {
            const index = "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん".indexOf(name.charAt(0));
            if (index !== -1) firstChar = "あかさたなはまやらわ"[Math.floor(index / 5)] || "あ";
            else firstChar = "あ";
        } else if (/[ァ-ン]/.test(name.charAt(0))) {
            const index = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン".indexOf(name.charAt(0));
            if (index !== -1) firstChar = "アカサタナハマヤラワ"[Math.floor(index / 5)] || "ア";
            else firstChar = "ア";
        } else if (/[\u4E00-\u9FFF]/.test(firstChar)) {
            firstChar = "漢字";
        } else {
            firstChar = "#";
        }

        if (!grouped[firstChar]) grouped[firstChar] = [];
        grouped[firstChar].push(name);
    });
    return grouped;
}

function renderWorkerNames() {
    const container = document.getElementById('workerNamesContainer');
    if (!container) return;
    container.innerHTML = '';

    const selectedNames = state.workerRoles[state.activeWorkerRole] || [];
    const selectedEl = document.getElementById('workerModalSelected');
    if (selectedEl) selectedEl.innerHTML = workerChipsHtml(selectedNames);

    const recentWorkers = getRecentWorkers();

    if (recentWorkers.length > 0) {
        const recentSection = document.createElement('div');
        recentSection.className = 'worker-section recent-section';
        const header = document.createElement('div');
        header.className = 'worker-section-header';
        header.textContent = '⭐ 最近使用 / Recent';
        recentSection.appendChild(header);

        const grid = document.createElement('div');
        grid.className = 'worker-names-grid';

        recentWorkers.forEach(name => {
            const wrapper = document.createElement('div');
            wrapper.style.position = 'relative';

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'worker-name-btn' + (selectedNames.includes(name) ? ' selected' : '');
            btn.textContent = name;
            btn.onclick = () => selectWorkerName(name);

            const deleteBtn = document.createElement('button');
            deleteBtn.type = 'button';
            deleteBtn.className = 'delete-recent-btn';
            deleteBtn.innerHTML = '×';
            deleteBtn.onclick = (e) => {
                e.stopPropagation();
                removeFromRecentWorkers(name);
            };

            wrapper.appendChild(btn);
            wrapper.appendChild(deleteBtn);
            grid.appendChild(wrapper);
        });

        recentSection.appendChild(grid);
        container.appendChild(recentSection);
    }

    const grouped = groupNamesByLetter(workerNamesData);
    const sortedKeys = Object.keys(grouped).sort();

    sortedKeys.forEach(letter => {
        const section = document.createElement('div');
        section.className = 'worker-section';

        const header = document.createElement('div');
        header.className = 'worker-section-header';
        header.textContent = letter;
        section.appendChild(header);

        const grid = document.createElement('div');
        grid.className = 'worker-names-grid';

        grouped[letter].forEach(name => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'worker-name-btn' + (selectedNames.includes(name) ? ' selected' : '');
            btn.textContent = name;
            btn.onclick = () => selectWorkerName(name);
            grid.appendChild(btn);
        });

        section.appendChild(grid);
        container.appendChild(section);
    });
}

// Toggle a name in the role currently being edited (modal stays open for multiple picks)
function selectWorkerName(name) {
    const roleKey = state.activeWorkerRole;
    if (!roleKey) return;
    if ((state.workerRoles[roleKey] || []).includes(name)) {
        state.workerRoles[roleKey] = state.workerRoles[roleKey].filter(n => n !== name);
        persistWorkerRoles();
    } else {
        addWorkerToRole(roleKey, name);
    }
    renderWorkerNames();
}

function proceedFromStep0() {
    const summary = summarizeWorkerRoles(state.workerRoles);
    if (!summary) {
        alert("作業者を選択してください。(Please select at least one worker.)");
        return;
    }
    state.workerName = summary;
    localStorage.setItem('firstkojo_nippo_worker_name', summary);
    persistWorkerRoles();
    syncCrewToServer();
    initWorker();
    switchMainTab(1); // Jump to List tab
}

function confirmWorkerName() {
    syncCrewToServer();
    updateTabLocks();
    switchMainTab(1); // Jump to List tab
}

// Go back to the role editor; current names stay filled in so they can be adjusted
function changeWorkerName() {
    state.workerName = null;
    localStorage.removeItem('firstkojo_nippo_worker_name');
    localStorage.setItem('firstkojo_nippo_main_tab', '0');
    initWorker();
    switchMainTab(0);
}

// -----------------------------------------------------
// Main Tab Navigation & Locking (5 Tabs)
// -----------------------------------------------------
function updateTabLocks() {
    const mainTabs = document.querySelectorAll('#mainTabBar .tab-btn');
    if (!state.workerName) {
        mainTabs.forEach((btn, index) => {
            if (index !== 0) btn.classList.add('locked');
        });
    } else {
        mainTabs.forEach(btn => btn.classList.remove('locked'));
    }
}

function setupMainTabs() {
    const tabs = document.querySelectorAll('#mainTabBar .tab-btn');

    tabs.forEach((tab, index) => {
        tab.addEventListener('click', () => {
            if (tab.classList.contains('locked')) return;
            switchMainTab(index);
        });
    });

    updateTabLocks();

    // Restore previously active tab from localStorage on reload
    const savedTabStr = localStorage.getItem('firstkojo_nippo_main_tab');
    if (state.workerName && savedTabStr !== null) {
        const tabIndex = parseInt(savedTabStr, 10);
        if (!isNaN(tabIndex) && tabIndex >= 0 && tabIndex < tabs.length) {
            switchMainTab(tabIndex, true);
            return;
        }
    }

    // Default to List tab (tab 1) if worker is already logged in, otherwise User tab (tab 0)
    if (state.workerName) {
        switchMainTab(1, true);
    } else {
        switchMainTab(0, true);
    }
}

function switchMainTab(index, skipAnimation = false) {
    const tabs = document.querySelectorAll('#mainTabBar .tab-btn');
    const container = document.getElementById('tabPanelsContainer');

    tabs.forEach(t => t.classList.remove('active'));
    if (tabs[index]) tabs[index].classList.add('active');

    // 6 tabs => 100 / 6 = 16.666667% shift per tab
    if (container) {
        if (skipAnimation) {
            const origTransition = container.style.transition;
            container.style.transition = 'none';
            container.style.transform = `translateX(-${index * (100 / 6)}%)`;
            void container.offsetHeight; // Force reflow
            container.style.transition = origTransition;
        } else {
            container.style.transform = `translateX(-${index * (100 / 6)}%)`;
        }
    }
    state.currentMainTab = index;
    localStorage.setItem('firstkojo_nippo_main_tab', String(index));
    sessionStorage.setItem('firstkojo_nippo_main_tab', String(index));

    if (index === 1) {
        fetchDailySchedule(state.selectedDate);
    }
    if (index === 2) {
        fetchProductionQueue();
        checkBlankMonitorWarning();
    }
    if (index === 3) {
        loadItemDetail(state.selectedItem);
        checkBlankMonitorWarning();
    }
    if (index === 4) {
        renderHistoryList();
        fetchProductionQueue();
    }
    if (index === 5) {
        renderProductionTab();
        startTrwLivePolling();
        fetchProductionQueue();
    } else {
        stopTrwLivePolling();
    }
}

// -----------------------------------------------------
// Schedule Calculation & Time Logic
// -----------------------------------------------------
function computeTimeSchedule(items, startTimeStr) {
    if (!Array.isArray(items)) return [];

    let current = new Date(`2000-01-01T${startTimeStr || '08:00'}:00`);
    if (isNaN(current.getTime())) current = new Date(`2000-01-01T08:00:00`);

    return items.map((item, idx) => {
        const start = current.toTimeString().substring(0, 5);
        const duration = Number(item.duration) || 0;
        current = new Date(current.getTime() + duration * 60000);
        const end = current.toTimeString().substring(0, 5);

        const dateKey = state.selectedDate || 'day';
        const itemId = item.id || item._id || `${dateKey}_${item.hinban || 'item'}_${idx + 1}`;
        return {
            ...item,
            id: itemId,
            orderIndex: idx + 1,
            startTime: start,
            endTime: end,
            duration
        };
    });
}

// -----------------------------------------------------
// Fetch & Render Daily Schedule from firstFactorySchedule
// -----------------------------------------------------
async function fetchDailySchedule(dateStr) {
    const container = document.getElementById('scheduleListContainer');
    if (!container) return;

    state.selectedDate = dateStr;
    sessionStorage.setItem('firstkojo_nippo_date', dateStr);
    state.setupRecords = {};
    updateSetupTimerUI();

    fetchProductionQueue();
    setupProductionSSE();

    const dateInput = document.getElementById('scheduleDateInput');
    if (dateInput && dateInput.value !== dateStr) {
        dateInput.value = dateStr;
    }

    const [year, monthNum, dayNum] = dateStr.split('-');
    const month = `${year}-${monthNum}`;
    const date = Number(dayNum);

    // Show loading skeleton
    container.innerHTML = `
        <div class="loading-skeleton">
            <div class="skeleton-row"></div>
            <div class="skeleton-row"></div>
            <div class="skeleton-row"></div>
            <div class="skeleton-row"></div>
        </div>
    `;

    try {
        state.isLoadingSchedule = true;

        // Try direct daily endpoint first, fallback to month query
        let scheduleDoc = null;
        try {
            const dailyRes = await fetch(`${serverURL}/api/production/schedule/daily?month=${encodeURIComponent(month)}&date=${date}`);
            if (dailyRes.ok) {
                const dailyData = await dailyRes.json();
                if (dailyData.success && dailyData.schedule) {
                    scheduleDoc = dailyData.schedule;
                }
            }
        } catch (e) {
            console.warn("Direct daily schedule endpoint failed, trying month route:", e);
        }

        if (!scheduleDoc) {
            const res = await fetch(`${serverURL}/api/production/schedule?month=${encodeURIComponent(month)}`);
            if (res.ok) {
                const json = await res.json();
                if (json.data && Array.isArray(json.data)) {
                    state.masterData = json.data;
                }
                if (json.success && Array.isArray(json.schedules)) {
                    scheduleDoc = json.schedules.find(s => s.month === month && Number(s.date) === date) || null;
                }
            }
        } else {
            ensureMasterData(month);
        }

        state.dailySchedule = scheduleDoc;

        if (scheduleDoc && Array.isArray(scheduleDoc.scheduleOrder) && scheduleDoc.scheduleOrder.length > 0) {
            const startTime = scheduleDoc.startTime || '08:00';
            state.scheduledItems = computeTimeSchedule(scheduleDoc.scheduleOrder, startTime);

            // Sync live status and active queue from server (submittedDB.firstFactoryProduction & firstFactoryQueue)
            await fetchProductionStatus(dateStr);
            await fetchProductionQueue();

            renderScheduleList(state.scheduledItems, startTime);
        } else {
            state.scheduledItems = [];
            renderEmptySchedule(dateStr);
        }

    } catch (error) {
        console.error("Error fetching schedule:", error);
        container.innerHTML = `
            <div class="placeholder-state">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
                <h3>スケジュール取得エラー (Error Loading Schedule)</h3>
                <p>${error.message || 'Failed to connect to server'}</p>
                <button type="button" class="btn btn-secondary" style="margin-top: 15px;" onclick="fetchDailySchedule('${dateStr}')">再試行 (Retry)</button>
            </div>
        `;
    } finally {
        state.isLoadingSchedule = false;
    }
}

// -----------------------------------------------------
// Server Sync for Production Status (firstFactoryProduction)
// -----------------------------------------------------
async function fetchProductionStatus(dateStr) {
    try {
        const res = await fetch(`${serverURL}/api/production/status?date=${encodeURIComponent(dateStr)}&machine=${encodeURIComponent(state.machineName || 'PSA2')}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && Array.isArray(data.records)) {
            const storageKey = `firstkojo_lifecycle_${dateStr}`;
            const stored = JSON.parse(localStorage.getItem(storageKey) || '{}');
            data.records.forEach(rec => {
                if (rec.groupId) {
                    const normStatus = (rec.status === 'running') ? 'in-progress' : rec.status;
                    stored[rec.groupId] = {
                        status: normStatus,
                        actualStartTime: rec.actualStartTime,
                        startEpoch: rec.startEpoch,
                        actualEndTime: rec.actualEndTime,
                        endEpoch: rec.endEpoch,
                        actualDurationMins: rec.actualDurationMins,
                        worker: rec.worker,
                        printHistory: rec.printHistory || []
                    };
                }
            });
            localStorage.setItem(storageKey, JSON.stringify(stored));
            console.log(`🌐 Synced ${data.records.length} production record(s) from server for ${dateStr}`);
        }
        if (data.success && Array.isArray(data.excludedRolls) && dateStr === state.selectedDate) {
            state.excludesChanged = applyServerExcludes(data.excludedRolls) || state.excludesChanged;
        }
        if (data.success && Array.isArray(data.setupRecords) && dateStr === state.selectedDate) {
            const map = {};
            data.setupRecords.forEach(rec => { if (rec.setupId) map[rec.setupId] = rec; });
            state.setupRecords = map;
            updateSetupTimerUI();
        }
    } catch (err) {
        console.warn('Could not fetch server production status:', err);
    }
}

async function syncProductionStatusToServer(group, patch) {
    if (!group || !state.selectedDate) return;
    try {
        const lifecycle = { ...getGroupLifecycle(group.groupId), ...patch };
        const payload = {
            scheduleId: state.dailySchedule?._id || null,
            groupId: group.groupId,
            date: state.selectedDate,
            machine: state.machineName || 'PSA2',
            worker: state.workerName || '',
            workerRoles: getWorkerRolesPayload(),
            hinban: group.hinban,
            hinmei: group.hinmei || '',
            kizai: group.kizai || '',
            color: group.color || '',
            zuban: group.zuban || '',
            totalRolls: group.items ? group.items.length : 1,
            totalMeters: group.totalMeters || 0,
            status: lifecycle.status || 'pending',
            actualStartTime: lifecycle.actualStartTime || null,
            startEpoch: lifecycle.startEpoch || null,
            actualEndTime: lifecycle.actualEndTime || null,
            endEpoch: lifecycle.endEpoch || null,
            actualDurationMins: lifecycle.actualDurationMins !== undefined ? lifecycle.actualDurationMins : null,
            items: group.items || []
        };

        const res = await fetch(`${serverURL}/api/production/status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const resData = await res.json();
        console.log('📡 Synced status to firstFactoryProduction:', resData);
    } catch (err) {
        console.warn('Error syncing production status to server:', err);
    }
}

function updateScheduleStats(items, startTimeStr) {
    const totalItemsVal = document.getElementById('statTotalItemsVal');
    const startTimeVal = document.getElementById('statStartTimeVal');
    const totalDurationVal = document.getElementById('statTotalDurationVal');
    const endTimeVal = document.getElementById('statEndTimeVal');

    const totalCount = items.length;
    const totalMins = items.reduce((sum, i) => sum + (Number(i.duration) || 0), 0);
    const lastItem = items[items.length - 1];
    const estimatedEnd = lastItem ? lastItem.endTime : '--:--';

    if (totalItemsVal) totalItemsVal.textContent = `${totalCount} 件`;
    if (startTimeVal) startTimeVal.textContent = startTimeStr || '08:00';
    if (totalDurationVal) totalDurationVal.textContent = `${totalMins} 分`;
    if (endTimeVal) endTimeVal.textContent = estimatedEnd;
}

function groupScheduledItems(items) {
    if (!Array.isArray(items)) return [];
    const groups = [];
    let currentGroup = null;

    items.forEach((item, idx) => {
        if (item.type === 'setup') {
            groups.push({
                type: 'setup',
                groupId: `setup_${item.id || idx}`,
                items: [item],
                itemIndexStart: idx,
                totalDuration: Number(item.duration) || 0,
                totalMeters: 0,
                startTime: item.startTime,
                endTime: item.endTime
            });
            currentGroup = null;
            return;
        }

        // Hinban item: group consecutive items with the same hinban.
        // item.groupId (fixed by the server once the list is edited) keeps two moved groups of the same
        // hinban apart and keeps the id stable when the group changes position.
        if (currentGroup && currentGroup.type === 'hinban' && currentGroup.hinban === item.hinban &&
            (!item.groupId || item.groupId === currentGroup.groupId) &&
            (item.sourceDate || '') === (currentGroup.items[0].sourceDate || '')) {
            currentGroup.items.push(item);
            currentGroup.totalDuration += Number(item.duration) || 0;
            currentGroup.totalMeters += Number(item.meters) || 0;
            currentGroup.endTime = item.endTime;
        } else {
            currentGroup = {
                type: 'hinban',
                groupId: item.groupId || `group_${item.hinban}_${idx}`,
                hinban: item.hinban,
                hinmei: item.hinmei || '',
                kizai: item.kizai || '',
                color: item.color || '',
                shori: item.shori || '',
                habanaga: item.habanaga || '',
                shippingDest: item.shippingDest || '',
                labelHinban: item.labelHinban || '',
                okyakuHinban: item.okyakuHinban || '',
                zuban: item.zuban || '',
                items: [item],
                itemIndexStart: idx,
                totalDuration: Number(item.duration) || 0,
                totalMeters: Number(item.meters) || 0,
                startTime: item.startTime,
                endTime: item.endTime
            };
            groups.push(currentGroup);
        }
    });

    return groups;
}

// -----------------------------------------------------
// Special Kinuura (衣浦) Hinban Patterns
// -----------------------------------------------------
const SPECIAL_KINUURA_PATTERNS = [
    "CNU/C2E2SB*/D/***WA8",
    "CNU/C2Z1YG*/D/***WA8",
    "CNU/CMX70B*GD/***W48",
    "CNU/CMH70G*GD/***W48",
    "CNU/BLZ02B*GD/***W48",
    "CNU/85ULBB*GD/***W48",
    "CNU/B0474B*GD/***W*6"
];

function isSpecialKinuuraHinban(hinban) {
    if (!hinban) return false;
    return SPECIAL_KINUURA_PATTERNS.some(pattern => {
        let escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
        escaped = escaped.replace(/\*/g, '.');
        return new RegExp(`^${escaped}$`).test(hinban);
    });
}

// -----------------------------------------------------
// Brother Label Printing Helpers (iOS / Android)
// -----------------------------------------------------
function buildBrotherPrintFields(group, rollItem, rollIndex, totalRolls) {
    // Auto calculated lot number: yymmdd-rollIndex
    let yymmdd = '';
    if (state.selectedDate && state.selectedDate.includes('-')) {
        const parts = state.selectedDate.split('-');
        yymmdd = `${parts[0].slice(-2)}${parts[1].padStart(2, '0')}${parts[2].padStart(2, '0')}`;
    } else {
        const now = new Date();
        const yy = String(now.getFullYear()).slice(-2);
        const mm = String(now.getMonth() + 1).padStart(2, '0');
        const dd = String(now.getDate()).padStart(2, '0');
        yymmdd = `${yy}${mm}${dd}`;
    }

    const lotNo = `${yymmdd}-${rollIndex}`;
    const hinban = group.hinban || rollItem.hinban || '';
    const okyakuHinban = group.okyakuHinban || rollItem.okyakuHinban || group.materialInfo?.rawMaster?.['品目マスタ']?.['お客様品番'] || rollItem.materialInfo?.rawMaster?.['品目マスタ']?.['お客様品番'] || '';
    const color = group.color || rollItem.color || '';
    const hinmei = group.hinmei || rollItem.hinmei || '';
    const shippingDest = group.shippingDest || rollItem.shippingDest || '';
    const meters = rollItem.meters || 100;

    const isSpecial = isSpecialKinuuraHinban(hinban);

    let filename = 'firstkojo4.lbx';
    let textHinban = hinban;
    let textSebangou = '';
    let barcode = '';

    if (isSpecial) {
        // Special Kinuura Label Mapping
        filename = 'kinuuraLabel.lbx';
        textHinban = okyakuHinban || hinban;
        textSebangou = hinmei || '';
        barcode = okyakuHinban || hinban;
    } else {
        // Standard Printing Mapping
        const rawLabel = group.labelHinban ?? rollItem.labelHinban ?? group.materialInfo?.rawMaster?.['品目マスタ']?.['ラベル品番'] ?? rollItem.materialInfo?.rawMaster?.['品目マスタ']?.['ラベル品番'] ?? '';
        const labelHinban = (rawLabel && String(rawLabel).trim() !== '' && rawLabel !== 'null' && rawLabel !== 'undefined') ? String(rawLabel).trim() : '';

        if (labelHinban === 'NC2') {
            filename = 'NC21.lbx';
        }
        textHinban = hinban;
        textSebangou = labelHinban;
        const uniqueID = (rollItem.uniqueID || (typeof getItemEdit === 'function' ? getItemEdit(rollItem.itemId || rollItem.id, rollItem).uniqueID : '') || '').trim();
        barcode = uniqueID
            ? `${labelHinban || hinban},${lotNo},${meters},${uniqueID}`
            : `${labelHinban || hinban},${lotNo},${meters}`;
    }

    return {
        filename: filename,
        size: 'RollW62',
        copies: 1,
        text_品番: textHinban,
        text_収容数: String(rollItem.orderIndex !== undefined ? rollItem.orderIndex : (rollIndex || 1)),
        text_背番号: textSebangou,
        text_color: color,
        text_品名: hinmei,
        text_location: shippingDest ? `${shippingDest}へ` : '',
        text_DateT: lotNo,
        barcode_barcode: barcode
    };
}

async function executeBrotherPrint(fields) {
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const params = `filename=${encodeURIComponent(fields.filename)}&size=${encodeURIComponent(fields.size)}&copies=${fields.copies}` +
        `&text_品番=${encodeURIComponent(fields.text_品番 || '')}` +
        `&text_背番号=${encodeURIComponent(fields.text_背番号 || '')}` +
        `&text_収容数=${encodeURIComponent(fields.text_収容数 || '')}` +
        `&text_color=${encodeURIComponent(fields.text_color || '')}` +
        `&text_品名=${encodeURIComponent(fields.text_品名 || '')}` +
        `&text_location=${encodeURIComponent(fields.text_location || '')}` +
        `&text_DateT=${encodeURIComponent(fields.text_DateT || '')}` +
        `&barcode_barcode=${encodeURIComponent(fields.barcode_barcode || '')}`;

    if (isIOS) {
        const url = `brotherwebprint://print?${params}`;
        console.log('🖨️ [iOS] Brother Print URL:', url, fields);
        window.location.href = url;
        await new Promise(resolve => setTimeout(resolve, 3500));
        return { success: true };
    } else {
        const url = `http://localhost:8088/print?${params}`;
        console.log('🖨️ [Android/Desktop] Brother Print URL:', url, fields);
        try {
            const response = await Promise.race([
                fetch(url).then(res => res.text()),
                new Promise((_, reject) => setTimeout(() => reject(new Error('プリンター応答タイムアウト (30秒)')), 30000))
            ]);
            if (response && response.includes('<result>SUCCESS</result>')) {
                return { success: true, response };
            } else {
                const errorMsg = response.includes('PrinterStatusErrorCoverOpen')
                    ? 'プリンターのカバーが開いています (Cover Open)'
                    : (response.includes('<error>') ? response : 'プリンターエラー (Printer Error)');
                return { success: false, error: errorMsg, response };
            }
        } catch (err) {
            console.warn('Print request error:', err);
            const isConnectionRefused = err.message && (err.message.includes('Failed to fetch') || err.message.includes('NetworkError'));
            return {
                success: false,
                error: isConnectionRefused
                    ? 'プリンター未接続 (Connection Refused - localhost:8088)'
                    : err.message
            };
        }
    }
}

async function logPrintToServer(group, rollItem, rollIndex, totalRolls, fields) {
    const worker = state.currentUser?.name || state.workerName || '担当者';
    const now = new Date();
    const timeStr = now.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const printEntry = {
        rollIndex: Number(rollIndex),
        totalRolls: Number(totalRolls),
        lotNo: fields.text_DateT,
        barcode: fields.barcode_barcode,
        worker: worker,
        machine: state.machineName || 'PSA2',
        timestamp: now.toISOString(),
        timeStr: timeStr
    };

    // Update local storage lifecycle
    const lc = getGroupLifecycle(group.groupId);
    const printHistory = Array.isArray(lc.printHistory) ? [...lc.printHistory, printEntry] : [printEntry];
    setGroupLifecycle(group.groupId, { printHistory });

    // Refresh UI to update printed badge immediately
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');

    // Post to MongoDB endpoint
    try {
        await fetch(`${serverURL}/api/production/print-log`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                scheduleId: state.dailySchedule?._id || null,
                groupId: group.groupId,
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                worker: worker,
                hinban: group.hinban,
                rollIndex: Number(rollIndex),
                totalRolls: Number(totalRolls),
                lotNo: fields.text_DateT,
                barcode: fields.barcode_barcode,
                timestamp: now.toISOString(),
                timeStr: timeStr
            })
        });
        console.log(`💾 Logged print for roll ${rollIndex}/${totalRolls} to MongoDB`);
    } catch (err) {
        console.warn('Could not save print log to server:', err);
    }
}

let isPrintCancelled = false;

function showPrintProgressModal(title, detailText) {
    isPrintCancelled = false;
    const modal = document.getElementById('printProgressModal');
    const titleEl = document.getElementById('printModalTitle');
    const detailEl = document.getElementById('printModalDetail');
    const iconEl = document.getElementById('printModalIcon');
    const subEl = document.getElementById('printModalSub');

    if (titleEl) titleEl.textContent = title || '印刷中...';
    if (detailEl) detailEl.textContent = detailText || '';
    if (iconEl) iconEl.textContent = '🖨️';
    if (subEl) subEl.innerHTML = 'プリンターに印刷データを送信しています。<br>しばらくお待ちください。';

    if (modal) {
        modal.classList.add('open', 'active');
        modal.style.display = 'flex';
    }
}

function updatePrintProgressModal(detailText) {
    const detailEl = document.getElementById('printModalDetail');
    if (detailEl) detailEl.textContent = detailText;
}

function finishPrintProgressModal(successMessage) {
    const titleEl = document.getElementById('printModalTitle');
    const detailEl = document.getElementById('printModalDetail');
    const iconEl = document.getElementById('printModalIcon');
    const subEl = document.getElementById('printModalSub');

    if (iconEl) iconEl.textContent = '✅';
    if (titleEl) titleEl.textContent = '印刷完了';
    if (detailEl) detailEl.textContent = successMessage || '正常に印刷されました';
    if (subEl) subEl.textContent = '';

    setTimeout(() => {
        closePrintProgressModal(false);
    }, 700);
}

function closePrintProgressModal(userDismissed) {
    if (userDismissed) {
        isPrintCancelled = true;
    }
    const modal = document.getElementById('printProgressModal');
    if (modal) {
        modal.classList.remove('open', 'active');
        modal.style.display = 'none';
    }
}

async function printSingleRoll(groupIndex, rollIndex, event) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    const rollItem = group.items[rollIndex];
    if (!rollItem) return;

    const actualRollIndex = rollItem.rollIndex || (rollIndex + 1);
    const totalRolls = group.items.length;
    const fields = buildBrotherPrintFields(group, rollItem, actualRollIndex, totalRolls);

    showPrintProgressModal('ラベル印刷中...', `#${rollItem.orderIndex} • ${actualRollIndex} / ${totalRolls} 巻き (${fields.text_DateT})`);
    const printResult = await executeBrotherPrint(fields);

    if (printResult.success) {
        await logPrintToServer(group, rollItem, actualRollIndex, totalRolls, fields);
        finishPrintProgressModal(`Roll #${rollItem.orderIndex} 印刷完了`);
    } else {
        closePrintProgressModal(false);
        alert(`❌ 印刷エラー (Roll #${rollItem.orderIndex} • ${actualRollIndex}/${totalRolls} 巻き)\n\n【エラー内容】 ${printResult.error || 'プリンターからの応答がありません。'}\n\nBrother Web Print サービス (localhost:8088) またはプリンターの電源・USB/Wi-Fi接続を確認してください。`);
    }
}

function printBatchGroup(groupIndex, event) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    const lifecycle = getGroupLifecycle(group.groupId);

    const printedRollIndices = new Set(
        (lifecycle.printHistory || []).map(p => Number(p.rollIndex))
    );

    const alreadyPrintedList = [];
    const unprintedList = [];

    group.items.forEach((item, idx) => {
        const actualRollIndex = item.rollIndex || (idx + 1);
        if (printedRollIndices.has(Number(actualRollIndex))) {
            alreadyPrintedList.push({ item, idx, actualRollIndex });
        } else {
            unprintedList.push({ item, idx, actualRollIndex });
        }
    });

    // If some or all items are already printed, prompt modal with choices
    if (alreadyPrintedList.length > 0) {
        const printedRollsText = alreadyPrintedList.map(r => `#${r.item.orderIndex} (${r.actualRollIndex}/${group.items.length}巻き)`).join(', ');

        const bodyHTML = `
            <div style="background: #F0FDF4; border: 1.5px solid #86EFAC; border-radius: var(--btn-radius); padding: 14px; margin-bottom: 16px;">
                <div style="font-size: 0.85rem; font-weight: 800; color: #15803D; margin-bottom: 4px;">🖨️ 既に印刷済みの巻きがあります</div>
                <div style="font-size: 1.05rem; font-weight: 900; color: #166534;">${group.kizai || group.hinban}</div>
                <div style="font-size: 0.85rem; color: #15803D; margin-top: 4px;">
                    印刷済: <strong>${alreadyPrintedList.length} / ${group.items.length} 巻き</strong> (${printedRollsText})
                </div>
            </div>
            <p style="font-size: 0.9rem; color: var(--text-soft); line-height: 1.6; margin-bottom: 16px;">
                一括印刷の実行方法を選択してください:
            </p>
            <div style="display: flex; flex-direction: column; gap: 10px;">
                ${unprintedList.length > 0 ? `
                <button type="button" class="btn btn-primary" style="background: #10B981; border-color: #10B981; text-align: left; padding: 12px 16px;" onclick="closeBatchModal(); executeBatchPrint(${groupIndex}, true)">
                    <strong>⏩ 未印刷の巻きのみ印刷 (${unprintedList.length} 巻き)</strong><br>
                    <span style="font-size: 0.8rem; font-weight: normal; opacity: 0.95;">印刷済みの巻きをスキップし、残りのみ印刷します。</span>
                </button>
                ` : `
                <div style="background: #F8FAFC; border: 1px solid #CBD5E1; padding: 10px 14px; border-radius: 6px; font-size: 0.85rem; color: #64748B;">
                    ※ すべての巻き（${group.items.length}巻き）が既に印刷済みです。
                </div>
                `}
                <button type="button" class="btn btn-secondary" style="text-align: left; padding: 12px 16px;" onclick="closeBatchModal(); executeBatchPrint(${groupIndex}, false)">
                    <strong>🖨️ 全て再印刷 (${group.items.length} 巻き)</strong><br>
                    <span style="font-size: 0.8rem; font-weight: normal; color: var(--text-muted);">印刷済みの巻きも含め、全巻きを最初から印刷します。</span>
                </button>
            </div>
        `;

        const actionsHTML = `
            <button type="button" class="btn btn-secondary" onclick="closeBatchModal()">戻る (Cancel)</button>
        `;

        showBatchModal('一括印刷の確認 (Batch Print)', bodyHTML, actionsHTML);
        return;
    }

    // No rolls printed yet, directly execute all
    executeBatchPrint(groupIndex, false);
}

async function executeBatchPrint(groupIndex, skipPrinted) {
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    const totalRolls = group.items.length;
    const lifecycle = getGroupLifecycle(group.groupId);

    const printedRollIndices = new Set(
        (lifecycle.printHistory || []).map(p => Number(p.rollIndex))
    );

    const targetRolls = [];
    for (let r = 0; r < totalRolls; r++) {
        const rollItem = group.items[r];
        const actualRollIndex = rollItem.rollIndex || (r + 1);
        if (skipPrinted && printedRollIndices.has(Number(actualRollIndex))) {
            continue; // Skip already printed
        }
        targetRolls.push({ rollItem, actualRollIndex });
    }

    if (targetRolls.length === 0) {
        alert('印刷対象の巻きはありません（すべて印刷済みです）');
        return;
    }

    showPrintProgressModal(`一括印刷中 (全${targetRolls.length}巻き)`, `1 / ${targetRolls.length} 巻き目 (${group.kizai || group.hinban})`);

    let successCount = 0;
    for (let i = 0; i < targetRolls.length; i++) {
        if (isPrintCancelled) {
            console.log('🛑 Batch printing cancelled by user');
            break;
        }

        const { rollItem, actualRollIndex } = targetRolls[i];
        const fields = buildBrotherPrintFields(group, rollItem, actualRollIndex, totalRolls);

        updatePrintProgressModal(`${i + 1} / ${targetRolls.length} 巻き目 (#${rollItem.orderIndex} • ${fields.text_DateT})`);
        const printResult = await executeBrotherPrint(fields);

        if (printResult.success) {
            await logPrintToServer(group, rollItem, actualRollIndex, totalRolls, fields);
            successCount++;
            if (i < targetRolls.length - 1 && !isPrintCancelled) {
                await new Promise(res => setTimeout(res, 1200));
            }
        } else {
            closePrintProgressModal(false);
            console.error(`❌ Batch printing halted at roll ${actualRollIndex}/${totalRolls}:`, printResult.error);
            alert(`❌ 一括印刷が中断されました\n\n【進捗】 ${successCount} / ${targetRolls.length} 巻き完了\n【失敗した巻き】 ${actualRollIndex} 巻き目 (#${rollItem.orderIndex} • ${fields.text_DateT})\n【エラー原因】 ${printResult.error || 'プリンター応答なし'}\n\nプリンター接続を確認後、未印刷の巻きの「🖨️ 印刷」ボタンから個別印刷を行ってください。`);
            return;
        }
    }

    if (!isPrintCancelled) {
        finishPrintProgressModal(`全 ${successCount} 巻きの印刷が完了しました`);
    }
}

// -----------------------------------------------------
// Production Lifecycle State Helpers (Storage)
// -----------------------------------------------------
function getGroupLifecycle(groupId) {
    if (!state.selectedDate || !groupId) return { status: 'pending' };
    const storageKey = `firstkojo_lifecycle_${state.selectedDate}`;
    try {
        const stored = JSON.parse(localStorage.getItem(storageKey) || '{}');
        const lc = stored[groupId] || { status: 'pending' };
        if (lc.status === 'running') lc.status = 'in-progress';
        return lc;
    } catch (e) {
        return { status: 'pending' };
    }
}

function setGroupLifecycle(groupId, patch) {
    if (!state.selectedDate || !groupId) return;
    const storageKey = `firstkojo_lifecycle_${state.selectedDate}`;
    try {
        const stored = JSON.parse(localStorage.getItem(storageKey) || '{}');
        stored[groupId] = { ...(stored[groupId] || { status: 'pending' }), ...patch };
        localStorage.setItem(storageKey, JSON.stringify(stored));
    } catch (e) {
        console.error('Error saving group lifecycle:', e);
    }
}

// -----------------------------------------------------
// Item State & Persistence Helpers (LocalStorage)
// -----------------------------------------------------
function getItemStateStorageKey() {
    const date = state.selectedDate || (state.dailySchedule && state.dailySchedule.date) || new Date().toISOString().split('T')[0];
    return `firstkojo_item_state_${date}`;
}

function getItemEdits() {
    try {
        return JSON.parse(localStorage.getItem(getItemStateStorageKey()) || '{}');
    } catch (e) {
        return {};
    }
}

function getItemKey(item, gIdx, rIdx) {
    if (item && item.id) return item.id;
    const date = state.selectedDate || 'day';
    const hinban = (item && (item.hinban || item.kizai)) || `g${gIdx !== undefined ? gIdx : 0}`;
    const order = (item && item.orderIndex) || (rIdx !== undefined ? rIdx + 1 : 1);
    return `${date}_${hinban}_${order}`;
}

function getItemEdit(itemId, defaultItem = {}) {
    if (!itemId) return { meters: 100, isExcluded: false, photoUrl: '', photoBase64: '', enqueued: false, socho: '', shiki: '', bicho: '', qrScanned: '' };
    const edits = getItemEdits();
    const existing = edits[itemId] || {};
    const defaultMeters = Number(defaultItem.meters) || 100;
    const bichoVal = existing.bicho !== undefined && existing.bicho !== '' ? existing.bicho : (existing.meters !== undefined ? existing.meters : defaultMeters);
    return {
        meters: bichoVal,
        bicho: bichoVal,
        socho: existing.socho !== undefined ? existing.socho : '',
        shiki: existing.shiki !== undefined ? existing.shiki : '',
        qrScanned: existing.qrScanned || '',
        isExcluded: existing.isExcluded === true,
        photoUrl: existing.photoUrl || '',
        photoBase64: existing.photoBase64 || '',
        enqueued: existing.enqueued === true,
        enqueuedAt: existing.enqueuedAt || null,
        lotNo: existing.lotNo || defaultItem.lotNo || '',
        hinban: existing.hinban || defaultItem.hinban || '',
        kizai: existing.kizai || defaultItem.kizai || '',
        orderIndex: existing.orderIndex || defaultItem.orderIndex || 1,
        rollIndex: existing.rollIndex || defaultItem.rollIndex || 1,
        totalRolls: existing.totalRolls || defaultItem.totalRolls || 1,
        shippingDest: existing.shippingDest || defaultItem.shippingDest || '',
        color: existing.color || defaultItem.color || '',
        zuban: existing.zuban || defaultItem.zuban || '',
        uniqueID: existing.uniqueID || defaultItem.uniqueID || ''
    };
}

function setItemEdit(itemId, patch) {
    if (!itemId) return;
    try {
        const key = getItemStateStorageKey();
        const edits = getItemEdits();
        const safePatch = { ...patch };
        // Never store heavy base64 images in localStorage to prevent QuotaExceededError
        if (safePatch.photoBase64) {
            safePatch.hasPhoto = true;
            delete safePatch.photoBase64;
        }
        edits[itemId] = { ...(edits[itemId] || {}), ...safePatch };
        localStorage.setItem(key, JSON.stringify(edits));
    } catch (e) {
        console.error('Error saving item edit:', e);
    }
}

function updateRollMeters(itemId, newMeters, gIdx, rIdx) {
    const metersVal = Math.max(1, Number(newMeters) || 0);
    setItemEdit(itemId, { meters: metersVal });
    updateCardSummaryChip(gIdx);
}

// Payload describing one roll for the excluded-rolls API (freyaAdmin2 reads it)
function buildExcludedRollPayload(itemId, item, group) {
    return {
        itemId,
        groupId: group?.groupId || item?.groupId || '',
        rollIndex: Number(item?.rollIndex) || null,
        totalRolls: Number(item?.totalRolls) || Number(group?.items?.length) || null,
        orderIndex: Number(item?.orderIndex) || null,
        hinban: item?.hinban || group?.hinban || '',
        kizai: item?.kizai || group?.kizai || '',
        machine: state.machineName || 'PSA2',
        worker: state.workerName || ''
    };
}

function findRollForItemId(itemId, gIdx, rIdx) {
    const groups = state.currentGroups || [];
    const direct = groups[gIdx]?.items?.[rIdx];
    if (direct && getItemKey(direct, gIdx, rIdx) === itemId) return { item: direct, group: groups[gIdx] };
    for (let g = 0; g < groups.length; g++) {
        const items = groups[g].items || [];
        for (let r = 0; r < items.length; r++) {
            if (getItemKey(items[r], g, r) === itemId) return { item: items[r], group: groups[g] };
        }
    }
    return { item: null, group: null };
}

// Server is the source of truth for excludes, so every tablet shows the same 除外 state.
// - on the server            -> excluded here too
// - here, synced, not on server -> restored on another tablet -> clear it
// - here, never synced       -> offline / pre-sync exclude -> kept and pushed by syncExcludedRollsForDate
function applyServerExcludes(serverRolls) {
    const serverIds = new Set((serverRolls || []).map(r => String(r.itemId)));
    const edits = getItemEdits();
    let changed = false;

    const autoIds = new Set((serverRolls || []).filter(r => r.autoClosed).map(r => String(r.itemId)));
    serverIds.forEach(id => {
        const e = edits[id] || {};
        const auto = autoIds.has(id);
        if (e.isExcluded !== true || e.excludeSynced !== true || !!e.autoClosed !== auto) {
            setItemEdit(id, { isExcluded: true, excludeSynced: true, autoClosed: auto });
            changed = true;
        }
    });
    Object.keys(edits).forEach(id => {
        const e = edits[id];
        if (e && e.isExcluded === true && e.excludeSynced === true && !serverIds.has(id)) {
            setItemEdit(id, { isExcluded: false, autoClosed: false });
            changed = true;
        }
    });
    return changed;
}

// Another tablet excluded / restored a roll -> refresh from the server and redraw
async function refreshExcludesFromServer({ onlyIfChanged = false } = {}) {
    if (!state.selectedDate) return;
    state.excludesChanged = false;
    await fetchProductionStatus(state.selectedDate);
    if (onlyIfChanged && !state.excludesChanged) return;
    await fetchProductionQueue(); // fed rolls closed / reopened by the day close live in the queue docs
    if (state.scheduledItems && state.scheduledItems.length > 0) {
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    }
    renderHistoryList();
    updateHistoryBadges();
}

// Safety net if a live (SSE) update was missed: re-check every 30s while the tablet is visible
setInterval(() => {
    if (document.visibilityState === 'visible' && state.workerName) {
        refreshExcludesFromServer({ onlyIfChanged: true });
    }
}, 30000);

// Tell the server a roll was excluded / restored so freyaAdmin2 stops showing it as pending
async function syncRollExcludeToServer(itemId, item, group, excluded) {
    if (!itemId || !state.selectedDate) return;
    // Not confirmed by the server yet -> pushed again on the next schedule load
    setItemEdit(itemId, { excludeSynced: false });
    try {
        const res = await fetch(`${serverURL}/api/production/roll-exclude`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: state.selectedDate, excluded, ...buildExcludedRollPayload(itemId, item, group) })
        });
        if (res.ok) setItemEdit(itemId, { excludeSynced: true });
    } catch (err) {
        console.warn('Could not sync roll exclude to server:', err);
    }
}

// On schedule load, push every roll this tablet has marked excluded for the date (once per date per page load)
const excludeSyncedDates = new Set();
function syncExcludedRollsForDate(groups) {
    const date = state.selectedDate;
    if (!date || excludeSyncedDates.has(date) || !Array.isArray(groups) || groups.length === 0) return;
    excludeSyncedDates.add(date);

    const rolls = [];
    groups.forEach((group, gIdx) => {
        (group.items || []).forEach((item, rIdx) => {
            const key = getItemKey(item, gIdx, rIdx);
            const raw = getItemEdits()[key] || {};
            if (raw.isExcluded === true && raw.excludeSynced !== true) rolls.push(buildExcludedRollPayload(key, item, group));
        });
    });
    if (rolls.length === 0) return;

    fetch(`${serverURL}/api/production/roll-exclude/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date, rolls })
    }).then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (date === state.selectedDate) rolls.forEach(r => setItemEdit(r.itemId, { excludeSynced: true }));
        console.log(`🚫 Synced ${rolls.length} excluded roll(s) to server for ${date}`);
    })
        .catch(err => {
            excludeSyncedDates.delete(date);
            console.warn('Could not sync excluded rolls:', err);
        });
}

function toggleRollItemExclude(itemId, gIdx, rIdx, event) {
    if (event) event.stopPropagation();
    const edit = getItemEdit(itemId);
    const newExcluded = !edit.isExcluded;
    setItemEdit(itemId, { isExcluded: newExcluded });
    const { item, group } = findRollForItemId(itemId, gIdx, rIdx);
    syncRollExcludeToServer(itemId, item, group, newExcluded);
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    updateHistoryBadges();
}

function updateCardSummaryChip(gIdx) {
    if (!state.currentGroups || !state.currentGroups[gIdx]) return;
    const group = state.currentGroups[gIdx];
    const card = document.querySelector(`.batch-group-card[data-group-idx="${gIdx}"]`);
    if (!card) return;

    const remainingItems = group.items.filter((rollItem, rIdx) => {
        const k = getItemKey(rollItem, gIdx, rIdx);
        return !getItemEdit(k, rollItem).enqueued;
    });

    const activeItems = remainingItems.filter((rollItem, rIdx) => {
        const k = getItemKey(rollItem, gIdx, rIdx);
        return !getItemEdit(k, rollItem).isExcluded;
    });

    const activeMeters = activeItems.reduce((acc, rollItem, rIdx) => {
        const k = getItemKey(rollItem, gIdx, rIdx);
        return acc + (Number(getItemEdit(k, rollItem).meters) || Number(rollItem.meters) || 0);
    }, 0);

    const rollTag = card.querySelector('.batch-chips-row .roll-tag');
    if (rollTag) {
        rollTag.textContent = `残り ${activeItems.length} 巻き (${activeMeters} m)`;
    }
}

async function enqueueSingleRollItem(itemId, gIdx, rIdx, event) {
    if (event) event.stopPropagation();
    const group = state.currentGroups?.[gIdx];
    const item = group?.items?.[rIdx] || (group && group.items.find(it => getItemKey(it, gIdx) === itemId));
    if (!item) {
        alert('対象の巻きが見つかりませんでした');
        return;
    }

    const edit = getItemEdit(itemId, item);
    if (edit.isExcluded) {
        alert('この巻きは「除外中」です。キューに追加する場合は先に「復帰」ボタンを押してください。');
        return;
    }

    // MANDATORY PHOTO VALIDATION
    if (!edit.photoUrl && !edit.photoBase64) {
        alert(`投入できません：Roll #${item.rollIndex || (rIdx + 1)} の材料ラベル写真が未撮影です。\n\n「写真撮影」ボタンを押してラベル写真を撮影してください。`);
        return;
    }

    const btn = event?.currentTarget;
    if (btn) {
        btn.disabled = true;
        btn.textContent = '投入中...';
    }

    try {
        const lotNoVal = edit.lotNo || `${(state.selectedDate || '').replace(/-/g, '').slice(2)}-${item.rollIndex || rIdx + 1}`;
        let photoUrl = edit.photoUrl || '';

        // Upload to storage if base64 and not uploaded yet
        if (edit.photoBase64 && (!photoUrl || !photoUrl.startsWith('http'))) {
            try {
                photoUrl = await uploadLabelPhotoToServer(edit.photoBase64, lotNoVal, item.hinban);
                setItemEdit(itemId, { photoUrl: photoUrl, photoThumbUrl: state.lastPhotoThumbUrl || '' });
            } catch (err) {
                console.warn('Photo upload failed, using base64:', err);
                photoUrl = edit.photoBase64;
            }
        }

        const enqueuePayload = {
            date: state.selectedDate,
            machine: state.machineName || 'PSA2',
            worker: state.workerName || '作業者',
            workerRoles: getWorkerRolesPayload(),
            groupId: group?.groupId || item.groupId || item.id,
            itemId: itemId,
            orderIndex: item.orderIndex || (rIdx + 1),
            hinban: item.hinban || '',
            hinmei: item.hinmei || '',
            kizai: item.kizai || group?.kizai || '',
            color: item.color || group?.color || '',
            zuban: item.zuban || group?.zuban || '',
            okyakuHinban: item.okyakuHinban || '',
            labelHinban: item.labelHinban || '',
            shippingDest: item.shippingDest || group?.shippingDest || '',
            totalRolls: Number(item.totalRolls) || Number(group?.items?.length) || 1,
            totalMeters: Number(group?.totalMeters) || Number(edit.meters) || 0,
            rollMeters: Number(edit.meters) || Number(item.meters) || 0,
            meters: Number(edit.meters) || Number(item.meters) || 0,
            rollIndex: Number(item.rollIndex) || (rIdx + 1),
            lotNo: lotNoVal,
            rawMaterialQR: edit.qrScanned || '',
            rawMaterialLength: String(edit.meters || item.meters || ''),
            manufacturerUid: '',
            photoUrl: photoUrl || '',
            imageThumbUrl: (getItemEdits()[itemId] || {}).photoThumbUrl || ''
        };

        const res = await fetch(`${serverURL}/api/production/queue/enqueue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(enqueuePayload)
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
        }

        const data = await res.json();
        if (!data.success) {
            throw new Error(data.error || 'キュー追加に失敗しました');
        }

        const mongoId = data._id || data.item?._id || '';
        const assignedStatus = data.item?.status || 'in-progress';
        const assignedUniqueID = data.uniqueID || data.item?.uniqueID || '';
        const timeNow = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
        setItemEdit(itemId, {
            enqueued: true,
            enqueuedAt: timeNow,
            mongoProductionId: mongoId,
            uniqueID: assignedUniqueID,
            status: assignedStatus,
            lotNo: lotNoVal,
            hinban: item.hinban || '',
            kizai: item.kizai || group?.kizai || '',
            orderIndex: item.orderIndex || (rIdx + 1),
            rollIndex: item.rollIndex || (rIdx + 1),
            meters: edit.meters
        });

        notifyPdfDisplayer(item, item.zuban);
        showToast(`Roll #${item.rollIndex || (rIdx + 1)} を投入キューに追加しました`, 'success', 3000);

        await fetchProductionQueue();
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        updateHistoryBadges();

    } catch (err) {
        console.error('Error in enqueueSingleRollItem:', err);
        alert(`投入エラー: ${err.message}`);
        if (btn) {
            btn.disabled = false;
            btn.textContent = '投入';
        }
    }
}

async function enqueueBatchGroup(gIdx, event) {
    if (event) event.stopPropagation();
    const group = state.currentGroups?.[gIdx];
    if (!group) return;

    // Filter remaining non-enqueued items
    const remainingItems = group.items.map((rollItem, rIdx) => ({
        item: rollItem,
        rIdx,
        itemId: getItemKey(rollItem, gIdx, rIdx),
        edit: getItemEdit(getItemKey(rollItem, gIdx, rIdx), rollItem)
    })).filter(entry => !entry.edit.enqueued);

    if (remainingItems.length === 0) {
        alert('このカードの全巻きは既に投入済です。');
        return;
    }

    // Filter active items (not excluded)
    const activeEntries = remainingItems.filter(entry => !entry.edit.isExcluded);
    if (activeEntries.length === 0) {
        alert('投入可能な巻きがありません（すべて除外中です。「除外解除」を行ってください）。');
        return;
    }

    // MANDATORY PHOTO VALIDATION FOR ALL ACTIVE ITEMS
    const missingPhotos = activeEntries.filter(entry => !entry.edit.photoUrl && !entry.edit.photoBase64);
    if (missingPhotos.length > 0) {
        const rollList = missingPhotos.map(e => `・Roll #${e.item.rollIndex || (e.rIdx + 1)}`).join('\n');
        alert(`投入できません：以下の巻きの材料ラベル写真が未撮影です。\n${rollList}\n\n対象の巻きの写真撮影を行ってから再度投入してください。`);
        return;
    }

    const btn = event?.currentTarget;
    if (btn) {
        btn.disabled = true;
        btn.textContent = '投入中...';
    }

    try {
        let enqueuedCount = 0;

        for (const entry of activeEntries) {
            const { item, rIdx, itemId, edit } = entry;
            const lotNoVal = edit.lotNo || `${(state.selectedDate || '').replace(/-/g, '').slice(2)}-${item.rollIndex || rIdx + 1}`;
            let photoUrl = edit.photoUrl || '';

            if (edit.photoBase64 && (!photoUrl || !photoUrl.startsWith('http'))) {
                try {
                    photoUrl = await uploadLabelPhotoToServer(edit.photoBase64, lotNoVal, item.hinban);
                    setItemEdit(itemId, { photoUrl: photoUrl, photoThumbUrl: state.lastPhotoThumbUrl || '' });
                } catch (err) {
                    photoUrl = edit.photoBase64;
                }
            }

            const enqueuePayload = {
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                worker: state.workerName || '作業者',
                workerRoles: getWorkerRolesPayload(),
                groupId: group.groupId,
                hinban: item.hinban || '',
                hinmei: item.hinmei || '',
                kizai: item.kizai || group.kizai || '',
                color: item.color || group.color || '',
                zuban: item.zuban || group.zuban || '',
                okyakuHinban: item.okyakuHinban || '',
                labelHinban: item.labelHinban || '',
                shippingDest: item.shippingDest || group.shippingDest || '',
                totalRolls: Number(item.totalRolls) || Number(group.items.length) || 1,
                totalMeters: Number(group.totalMeters) || Number(edit.meters) || 0,
                rollMeters: Number(edit.meters) || Number(item.meters) || 0,
                rollIndex: Number(item.rollIndex) || (rIdx + 1),
                lotNo: lotNoVal,
                rawMaterialQR: '',
                rawMaterialLength: String(edit.meters || item.meters || ''),
                manufacturerUid: '',
                photoUrl: photoUrl || '',
                imageThumbUrl: (getItemEdits()[itemId] || {}).photoThumbUrl || ''
            };

            const res = await fetch(`${serverURL}/api/production/queue/enqueue`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(enqueuePayload)
            });

            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                if (data.success) {
                    const timeNow = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
                    setItemEdit(itemId, {
                        enqueued: true,
                        enqueuedAt: timeNow,
                        mongoProductionId: data._id || data.item?._id || '',
                        uniqueID: data.uniqueID || data.item?.uniqueID || '',
                        lotNo: lotNoVal,
                        hinban: item.hinban || '',
                        kizai: item.kizai || group.kizai || '',
                        orderIndex: item.orderIndex || (rIdx + 1),
                        rollIndex: item.rollIndex || (rIdx + 1),
                        meters: edit.meters
                    });
                    enqueuedCount++;
                }
            }
        }

        if (activeEntries[0]) {
            notifyPdfDisplayer(activeEntries[0].item, activeEntries[0].item.zuban);
        }

        showToast(`「${group.kizai || group.hinban}」${enqueuedCount} 巻を投入キューに追加しました`, 'success', 3500);

        await fetchProductionQueue();
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        updateHistoryBadges();

    } catch (err) {
        console.error('Error in enqueueBatchGroup:', err);
        alert(`一括投入エラー: ${err.message}`);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '投入';
        }
    }
}

// -----------------------------------------------------
// Modal & Batch Action Popup Helpers
// -----------------------------------------------------
function showBatchModal(title, bodyHTML, actionsHTML) {
    console.log('📢 Opening batch modal:', title);
    const modal = document.getElementById('batchActionModal');
    const titleEl = document.getElementById('batchModalTitle');
    const bodyEl = document.getElementById('batchModalBody');
    const actionsEl = document.getElementById('batchModalActions');

    if (!modal) {
        console.error('❌ #batchActionModal element not found in DOM!');
        return;
    }
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.innerHTML = bodyHTML;
    if (actionsEl) actionsEl.innerHTML = actionsHTML;

    modal.classList.add('open', 'active');
    modal.style.display = 'flex';
}

function closeBatchModal() {
    console.log('🔒 Closing batch modal');
    const modal = document.getElementById('batchActionModal');
    if (modal) {
        modal.classList.remove('open', 'active');
        modal.style.display = 'none';
    }
}

function switchListViewMode(mode) {
    state.listViewMode = mode;
    localStorage.setItem('firstkojo_list_view_mode', mode);
    updateViewModeButtons();
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
}

function updateViewModeButtons() {
    const btnCard = document.getElementById('btnViewCard');
    const btnTable = document.getElementById('btnViewTable');
    if (btnCard) btnCard.classList.toggle('active', state.listViewMode === 'card');
    if (btnTable) btnTable.classList.toggle('active', state.listViewMode === 'table');
}

// Check whether a roll is already enqueued, in-progress, completed, or active across any connected tablet
function isRollEnqueuedOrProcessed(rollItem, group, gIdx, rIdx) {
    if (!rollItem) return false;
    const itemId = getItemKey(rollItem, gIdx, rIdx);
    const edit = getItemEdit(itemId, rollItem);
    if (state.enqueuingItemIds && state.enqueuingItemIds.has(itemId)) return true; // being added in the background

    if (!state.stagingQueue || !Array.isArray(state.stagingQueue) || state.stagingQueue.length === 0) {
        return Boolean(edit.enqueued);
    }

    const targetRollIdx = Number(rollItem.rollIndex || (rIdx !== undefined ? rIdx + 1 : 1));
    const targetOrderIdx = Number(rollItem.orderIndex);
    const targetGroupId = group?.groupId || rollItem.groupId;
    const targetHinban = rollItem.hinban || group?.hinban;
    const targetKizai = rollItem.kizai || group?.kizai;

    const found = state.stagingQueue.find(doc => {
        if (!doc) return false;
        if (doc.status === 'cancelled' || doc.status === 'deleted') return false;

        // 1. Direct itemId / rollItem.id match
        if (doc.itemId && (doc.itemId === itemId || doc.itemId === rollItem.id)) {
            return true;
        }

        // 2. Direct mongoId match
        if (edit.mongoProductionId && doc._id && String(doc._id) === String(edit.mongoProductionId)) {
            return true;
        }

        // 3. Exact groupId + rollIndex match (groupId stays fixed when groups move)
        if (targetGroupId && doc.groupId && doc.groupId === targetGroupId) {
            if (Number(doc.rollIndex) === targetRollIdx) {
                return true;
            }
        }

        // 4. Exact orderIndex match - only for old records without a roll id: after a reorder the
        // # numbers are renumbered, so matching by number could hide a roll that was never fed
        if (!(doc.itemId && rollItem.id) && targetOrderIdx && Number(doc.orderIndex) === targetOrderIdx) {
            return true;
        }

        return false;
    });

    if (found) {
        // Sync to local edits so that future checks and history tab immediately have accurate status
        if (!edit.enqueued) {
            setItemEdit(itemId, {
                enqueued: true,
                mongoProductionId: found._id,
                status: found.status || 'in-progress',
                photoUrl: found.photoUrl || found.imageUrl || edit.photoUrl || '',
                lotNo: found.lotNo || edit.lotNo || '',
                bicho: found.bicho || found.meters || edit.bicho,
                meters: found.meters || found.bicho || edit.meters
            });
        }
        return true;
    } else {
        // If stagingQueue is loaded and item is NOT in the queue (e.g. was deleted or cancelled),
        // clear any stale enqueued flag in local edits so it doesn't linger as processed
        if (edit.enqueued) {
            setItemEdit(itemId, {
                enqueued: false,
                status: 'pending',
                mongoProductionId: null
            });
        }
    }

    return false;
}

// Check whether all previous scheduled items in priority order are handled (either enqueued or excluded)
function checkSchedulePriorityOrder(targetItem, gIdx, rIdx) {
    if (!targetItem || targetItem.type === 'setup') {
        return { canProceed: true, skippedItems: [] };
    }

    let scheduleItems = state.scheduledItems;
    if (!scheduleItems || !Array.isArray(scheduleItems) || scheduleItems.length === 0) {
        if (state.dailySchedule && Array.isArray(state.dailySchedule.scheduleOrder)) {
            scheduleItems = computeTimeSchedule(state.dailySchedule.scheduleOrder, state.dailySchedule.startTime || '08:00');
        }
    }

    if (!scheduleItems || scheduleItems.length === 0) {
        return { canProceed: true, skippedItems: [] };
    }

    // Find index of targetItem in scheduleItems
    const targetIdx = scheduleItems.findIndex(s =>
        s === targetItem ||
        (s.id && targetItem.id && s.id === targetItem.id) ||
        (s.orderIndex !== undefined && targetItem.orderIndex !== undefined && Number(s.orderIndex) === Number(targetItem.orderIndex))
    );

    if (targetIdx <= 0) {
        return { canProceed: true, skippedItems: [] };
    }

    const skippedItems = [];

    for (let i = 0; i < targetIdx; i++) {
        const prevItem = scheduleItems[i];
        if (!prevItem || prevItem.type === 'setup') continue;

        // Locate prevItem's group and roll index in currentGroups
        let prevGIdx = 0;
        let prevRIdx = 0;
        let prevGroup = null;

        if (state.currentGroups && Array.isArray(state.currentGroups)) {
            for (let gi = 0; gi < state.currentGroups.length; gi++) {
                const grp = state.currentGroups[gi];
                if (grp && grp.items) {
                    const ri = grp.items.findIndex(it =>
                        it === prevItem ||
                        (it.id && prevItem.id && it.id === prevItem.id) ||
                        (it.orderIndex !== undefined && prevItem.orderIndex !== undefined && Number(it.orderIndex) === Number(prevItem.orderIndex))
                    );
                    if (ri !== -1) {
                        prevGroup = grp;
                        prevGIdx = gi;
                        prevRIdx = ri;
                        break;
                    }
                }
            }
        }

        const prevItemId = getItemKey(prevItem, prevGIdx, prevRIdx);
        const prevEdit = getItemEdit(prevItemId, prevItem);

        // Previous item is handled if already enqueued/processed or marked as excluded
        const isExcluded = Boolean(prevEdit && prevEdit.isExcluded);
        const isProcessed = isRollEnqueuedOrProcessed(prevItem, prevGroup, prevGIdx, prevRIdx);

        if (!isProcessed && !isExcluded) {
            skippedItems.push({
                item: prevItem,
                itemId: prevItemId,
                gIdx: prevGIdx,
                rIdx: prevRIdx,
                orderIndex: prevItem.orderIndex || (i + 1),
                kizai: prevItem.kizai || prevItem.hinban || '',
                rollIndex: prevItem.rollIndex || 1,
                totalRolls: prevItem.totalRolls || 1
            });
        }
    }

    return {
        canProceed: skippedItems.length === 0,
        skippedItems
    };
}

// -----------------------------------------------------
// Print-style Schedule & History Table Shared Helpers
// -----------------------------------------------------
function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

async function ensureMasterData(month) {
    if (state.masterData && state.masterData.length > 0) return state.masterData;
    try {
        const m = month || (state.selectedDate ? state.selectedDate.substring(0, 7) : new Date().toISOString().substring(0, 7));
        const res = await fetch(`${serverURL}/api/production/schedule?month=${encodeURIComponent(m)}`);
        if (res.ok) {
            const json = await res.json();
            if (json.success && Array.isArray(json.data)) {
                state.masterData = json.data;
                return state.masterData;
            }
        }
    } catch (e) {
        console.warn('Could not load masterData:', e);
    }
    return [];
}

function getScheduleMasterInfo(hinban) {
    const found = (state.masterData || []).find(d => d.hinban === hinban);
    const rawMaster = found?.materialInfo?.rawMaster || {};
    const hinmoku = rawMaster['品目マスタ'] || {};
    const segments = rawMaster['品番構造']?.segments || [];

    const kizaiSeg = segments.find(s => s.segment === '基材コード');
    const kizai = kizaiSeg?.name || kizaiSeg?.['得意先'] || kizaiSeg?.['入出荷先'] || rawMaster['基材コード'] || found?.kizai || '—';

    const shoriSeg = segments.find(s => s.segment === '処理コード');
    const shori = shoriSeg?.name || shoriSeg?.['得意先'] || shoriSeg?.['入出荷先'] || rawMaster['処理コード'] || found?.shori || '—';

    const colorSeg = segments.find(s => s.segment === '色コード');
    const color = colorSeg?.name || colorSeg?.['得意先'] || colorSeg?.['入出荷先'] || rawMaster['色コード'] || found?.color || '—';

    const habanagaSeg = segments.find(s => s.segment === '幅長コード');
    const habanaga = habanagaSeg?.name || habanagaSeg?.['得意先'] || habanagaSeg?.['入出荷先'] || rawMaster['幅長コード'] || found?.habanaga || '—';

    const shippingDest = hinmoku['出荷先名'] || hinmoku['入出荷先名'] || hinmoku['得意先名'] || found?.shippingDest || '—';
    const kataban = hinmoku['型番'] || found?.materialInfo?.kataban || '—';
    const zuban = hinmoku['図番'] || '—';
    const hinmei = hinmoku['品名'] || found?.hinmei || '—';
    const labelHinban = hinmoku['ラベル品番'] || found?.labelHinban || '—';

    const bom = Array.isArray(rawMaster.BOM) ? rawMaster.BOM : [];
    const p2010 = bom.find(b => Number(b['工程コード']) === 2010 || b['工程名'] === '粘着工程');
    const timeOption = p2010?.['時間オプション'] || found?.materialInfo?.timeOption || '';
    const rawUnit = p2010?.['生産単位'] || found?.materialInfo?.rawUnit || null;
    const unitName = typeof rawUnit === 'object' ? rawUnit?.name : String(rawUnit || '');
    const unit = (unitName === '枚' || found?.materialInfo?.unit === '枚') ? '枚' : 'm';

    return {
        kizai,
        shori,
        color,
        habanaga,
        shippingDest,
        kataban,
        timeOption,
        unit,
        zuban,
        hinmei,
        labelHinban
    };
}

function isScheduleRowProcessed(item, idx, groups) {
    if (!item) return false;
    if (item.type === 'setup') return false;

    // 1. Try finding matching group and roll in current groups
    let matchedGroup = null;
    let matchedGIdx = -1;
    let matchedRIdx = -1;

    if (groups && Array.isArray(groups)) {
        for (let gi = 0; gi < groups.length; gi++) {
            const grp = groups[gi];
            if (grp && grp.items) {
                const ri = grp.items.findIndex(it =>
                    it === item ||
                    (it.id && item.id && it.id === item.id) ||
                    (it.orderIndex !== undefined && item.orderIndex !== undefined && Number(it.orderIndex) === Number(item.orderIndex))
                );
                if (ri !== -1) {
                    matchedGroup = grp;
                    matchedGIdx = gi;
                    matchedRIdx = ri;
                    break;
                }
            }
        }
    }

    if (matchedGroup && matchedGIdx !== -1 && matchedRIdx !== -1) {
        return isRollEnqueuedOrProcessed(item, matchedGroup, matchedGIdx, matchedRIdx);
    }

    return isRollEnqueuedOrProcessed(item, null, undefined, idx);
}

function renderScheduleTableView(groups, items) {
    let scheduleItems = state.scheduledItems;
    if (!scheduleItems || scheduleItems.length === 0) {
        if (state.dailySchedule && Array.isArray(state.dailySchedule.scheduleOrder) && state.dailySchedule.scheduleOrder.length > 0) {
            scheduleItems = computeTimeSchedule(state.dailySchedule.scheduleOrder, state.dailySchedule.startTime || '08:00');
            state.scheduledItems = scheduleItems;
        } else if (items && items.length > 0) {
            scheduleItems = items;
        }
    }

    if (!scheduleItems || scheduleItems.length === 0) {
        return `
            <div class="schedule-empty-state">
                <h3>この日の生産予定はありません</h3>
                <p>上部の日付選択から他の日付を選択するか、再読込ボタンを押してください。</p>
            </div>
        `;
    }

    let totalMeters = 0;
    let totalPieces = 0;
    let totalMins = 0;
    let rollCount = 0;
    let lastKizai = null;
    const rows = [];

    scheduleItems.forEach((item, idx) => {
        totalMins += Number(item.duration) || 0;

        if (item.type === 'setup') {
            const displayName = item.comment ? `${item.name} ${item.comment}` : (item.name || '段取');
            rows.push(`
                <tr class="setup-row">
                    <td class="center font-bold">${idx + 1}</td>
                    <td class="center font-bold time-cell">${escapeHtml(item.startTime)}<br><span class="text-sub">～ ${escapeHtml(item.endTime)}</span></td>
                    <td colspan="7" class="left font-bold setup-name">⚙️ 段取り / 段替: ${escapeHtml(displayName)} (${item.duration}分)</td>
                    <td class="center font-bold">—</td>
                </tr>
            `);
            lastKizai = null;
            return;
        }

        rollCount++;
        const qtyVal = Number(item.meters) || 0;
        const info = getScheduleMasterInfo(item.hinban);
        const itemUnit = item.unit || info.unit || 'm';

        if (itemUnit === '枚') {
            totalPieces += qtyVal;
        } else {
            totalMeters += qtyVal;
        }

        const cmVal = qtyVal * 100;
        const kizaiDisplay = (info.kizai && info.kizai !== '—') ? info.kizai : (item.kizai || '—');
        const currentKizai = kizaiDisplay;

        // If 基材コード changes to a different one, insert a blank black separator row
        if (lastKizai !== null && lastKizai !== currentKizai) {
            rows.push(`
                <tr class="separator-black-row">
                    <td colspan="10"></td>
                </tr>
            `);
        }
        lastKizai = currentKizai;

        const rawDest = (info.shippingDest && info.shippingDest !== '—') ? info.shippingDest : (item.shippingDest || '—');
        const formattedDest = escapeHtml(rawDest).replace(/\n/g, '<br>');

        const shoriDisplay = (info.shori && info.shori !== '—') ? info.shori : (item.shori || '—');
        const colorDisplay = (info.color && info.color !== '—') ? info.color : (item.color || '—');
        const habanagaDisplay = (info.habanaga && info.habanaga !== '—') ? info.habanaga : (item.habanaga || '—');

        const katabanVal = (info.kataban && info.kataban !== '—') ? info.kataban : (item.kataban || '—');
        const timeOptionVal = info.timeOption || item.timeOption || '';
        const katabanDisplay = (katabanVal !== '—')
            ? `${escapeHtml(katabanVal)}${timeOptionVal ? `<br><span class="text-sub">(${escapeHtml(timeOptionVal)})</span>` : ''}`
            : '—';

        const qtyDisplay = itemUnit === '枚'
            ? `${qtyVal.toLocaleString()} 枚`
            : `${cmVal.toLocaleString()} cm (${qtyVal}m)`;

        const isProcessed = isScheduleRowProcessed(item, idx, groups);

        // Map item to corresponding group and roll index in groups
        let matchedGIdx = 0;
        let matchedRIdx = 0;
        if (groups && Array.isArray(groups)) {
            for (let gi = 0; gi < groups.length; gi++) {
                const grp = groups[gi];
                if (grp && grp.items) {
                    const ri = grp.items.findIndex(it =>
                        it === item ||
                        (it.id && item.id && it.id === item.id) ||
                        (it.orderIndex !== undefined && item.orderIndex !== undefined && Number(it.orderIndex) === Number(item.orderIndex))
                    );
                    if (ri !== -1) {
                        matchedGIdx = gi;
                        matchedRIdx = ri;
                        break;
                    }
                }
            }
        }
        const itemId = getItemKey(item, matchedGIdx, matchedRIdx);
        const edit = getItemEdit(itemId, item);
        const isExcluded = Boolean(edit && edit.isExcluded);

        let rowTitle = _t('fk_btn_feed');
        if (isProcessed) {
            rowTitle = _t('fk_tooltip_processed') || '処理済み (キューに追加済)';
        } else if (isExcluded) {
            rowTitle = _t('fk_tooltip_excluded') || '除外済み (タップして復帰可能)';
        }

        const excludedBadgeText = _t('fk_status_excluded_badge') || '[除外]';
        const rollCellContent = `${item.rollIndex || 1}/${item.totalRolls || 1}${isExcluded ? ` <span class="excluded-tag" style="color:#DC2626; font-size:0.75rem; font-weight:800;">${escapeHtml(excludedBadgeText)}</span>` : ''}`;

        rows.push(`
            <tr class="item-row ${isProcessed ? 'is-processed' : ''} ${isExcluded ? 'is-excluded-row' : ''}" data-item-id="${escapeHtml(itemId)}" onclick="openMaterialFeedModalForRollItem('${escapeHtml(itemId)}', ${matchedGIdx}, ${matchedRIdx}, event)" style="cursor: pointer;" title="${escapeHtml(rowTitle)}">
                <td class="center font-bold">${idx + 1}</td>
                <td class="center time-cell">
                    <strong>${escapeHtml(item.startTime || '—')}</strong><br>
                    <span class="text-sub">～ ${escapeHtml(item.endTime || '—')}</span>
                </td>
                <td class="center dest-cell">${formattedDest}</td>
                <td class="left kizai-cell">${escapeHtml(kizaiDisplay)}</td>
                <td class="center shori-cell">${escapeHtml(shoriDisplay)}</td>
                <td class="center color-cell">${escapeHtml(colorDisplay)}</td>
                <td class="center habanaga-cell">${escapeHtml(habanagaDisplay)}</td>
                <td class="center kataban-cell">${katabanDisplay}</td>
                <td class="center roll-cell font-bold">${rollCellContent}</td>
                <td class="right qty-cell font-bold">${qtyDisplay}</td>
            </tr>
        `);
    });

    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    const timeFormatted = `${hours}時間 ${mins}分 (${totalMins}分)`;

    const overallStartTime = scheduleItems.length > 0 ? (scheduleItems[0].startTime || '09:00') : '09:00';
    const overallEndTime = scheduleItems.length > 0 ? (scheduleItems[scheduleItems.length - 1].endTime || '—') : '—';
    const plannedTimeSpan = `${overallStartTime} ～ ${overallEndTime}`;

    const totalProdFormatted = `${totalMeters > 0 ? `${totalMeters.toLocaleString()} m` : ''}${totalMeters > 0 && totalPieces > 0 ? ' / ' : ''}${totalPieces > 0 ? `${totalPieces.toLocaleString()} 枚` : ''}${totalMeters > 0 ? ` (${(totalMeters * 100).toLocaleString()} cm)` : ''}`;

    return `
        <div class="history-sheet">
            <div class="history-summary-strip">
                <span>${_t('fk_summary_planned_time') || '予定時'}: <strong>${escapeHtml(plannedTimeSpan)}</strong> (${escapeHtml(timeFormatted)})</span>
                <span>${_t('fk_summary_total_rolls') || '予定総数'}: <strong>${rollCount} ${_t('fk_roll_count') || '巻'}</strong> (${scheduleItems.length})</span>
                <span>${_t('fk_summary_total_prod') || '予定総生産量'}: <strong>${totalProdFormatted}</strong></span>
            </div>

            <table class="history-schedule-table">
                <thead>
                    <tr>
                        <th style="width: 4%;">${_t('fk_th_no') || 'No.'}</th>
                        <th style="width: 8%;">${_t('fk_th_time') || '時間'}</th>
                        <th style="width: 14%;">${_t('fk_th_dest') || '出荷先名'}</th>
                        <th style="width: 22%;">${_t('fk_th_kizai') || '基材コード'}</th>
                        <th style="width: 8%;">${_t('fk_th_shori') || '処理コード'}</th>
                        <th style="width: 9%;">${_t('fk_th_color') || '色コード'}</th>
                        <th style="width: 9%;">${_t('fk_th_habanaga') || '幅長コード'}</th>
                        <th style="width: 9%;">${_t('fk_th_kataban') || '型番'}</th>
                        <th style="width: 6%;">${_t('fk_th_roll') || '巻数'}</th>
                        <th style="width: 11%;">${_t('fk_th_qty') || '生産数量'}</th>
                    </tr>
                </thead>
                <tbody>
                    ${rows.join('')}
                </tbody>
            </table>
        </div>
    `;
}

function renderScheduleList(items, startTimeStr) {
    const container = document.getElementById('scheduleListContainer');
    if (!container) return;

    updateScheduleStats(items, startTimeStr);
    updateViewModeButtons();

    const groups = groupScheduledItems(items);
    state.currentGroups = groups;
    syncExcludedRollsForDate(groups);

    if (state.listViewMode === 'table') {
        container.innerHTML = renderScheduleTableView(groups, items);
        return;
    }

    let html = '';

    groups.forEach((group, gIdx) => {
        const isGroupTinted = (gIdx % 2 === 0);
        const lifecycle = getGroupLifecycle(group.groupId);

        if (group.type === 'setup') {
            const setupItem = group.items[0];
            const setupRec = state.setupRecords[group.groupId];
            // Ended setups move to the History tab
            if (setupRec && setupRec.status === 'done') return;
            const setupName = escapeHtml(getSetupDisplayName(setupItem));

            if (setupRec && setupRec.status === 'running') {
                html += `
                <div class="schedule-setup-row is-running" data-id="${setupItem.id}" onclick="openSetupTimerModal()">
                    <div class="schedule-setup-left">
                        <span class="setup-tag-pill">#${setupItem.orderIndex} 段替</span>
                        <span class="setup-title-text">${setupName}</span>
                        <span class="setup-running-pill">⏱ 実行中 <span data-setup-elapsed="${escapeHtml(group.groupId)}">--:--</span></span>
                    </div>
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <div class="setup-time-text">開始 ${escapeHtml(setupRec.startTime || '')} ・ 予定 ${setupItem.duration} 分</div>
                        <button type="button" class="setup-action-btn is-end" onclick="event.stopPropagation(); endSetupPrompt()">■ 終了</button>
                    </div>
                </div>
            `;
            } else {
                html += `
                <div class="schedule-setup-row is-startable is-reorderable" data-id="${setupItem.id}" data-group-id="${escapeHtml(group.groupId)}" onclick="startSetupPrompt(${gIdx})" title="タップして開始・長押しで並べ替え (Tap to start, hold to reorder)">
                    <div class="schedule-setup-left">
                        <span class="setup-tag-pill">#${setupItem.orderIndex} 段替</span>
                        <span class="setup-title-text">${setupName}</span>
                    </div>
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <div class="setup-time-text">${setupItem.startTime} - ${setupItem.endTime} (${setupItem.duration} 分)</div>
                        <button type="button" class="setup-action-btn" onclick="event.stopPropagation(); startSetupPrompt(${gIdx})">▶ 開始</button>
                    </div>
                </div>
            `;
            }
        } else {
            // Check remaining items that have not been enqueued yet across all tablets
            const remainingItems = group.items.filter((rollItem, rIdx) => {
                return !isRollEnqueuedOrProcessed(rollItem, group, gIdx, rIdx);
            });

            // When all items in a card are enqueued, the card disappears from the List tab!
            if (remainingItems.length === 0) {
                return;
            }

            // Same when every roll left is excluded (group = completed + excluded).
            // The whole card goes away at once; excluded rolls are restored from the History tab.
            const allLeftExcluded = group.items.every((rollItem, rIdx) =>
                isRollEnqueuedOrProcessed(rollItem, group, gIdx, rIdx) ||
                getItemEdit(getItemKey(rollItem, gIdx, rIdx), rollItem).isExcluded
            );
            if (allLeftExcluded) {
                return;
            }

            const firstItem = remainingItems[0];
            const lastItem = remainingItems[remainingItems.length - 1];
            const orderRangeText = remainingItems.length > 1 ? `#${firstItem.orderIndex} — #${lastItem.orderIndex}` : `#${firstItem.orderIndex}`;

            const kizaiCode = group.kizai || group.hinban || '基材未設定';

            // Check active items (not excluded)
            const activeItems = remainingItems.filter((rollItem, rIdx) => {
                const origRIdx = group.items.indexOf(rollItem);
                const safeRIdx = origRIdx >= 0 ? origRIdx : rIdx;
                const itemId = getItemKey(rollItem, gIdx, safeRIdx);
                return !getItemEdit(itemId, rollItem).isExcluded;
            });

            const activeMeters = activeItems.reduce((acc, rollItem, rIdx) => {
                const origRIdx = group.items.indexOf(rollItem);
                const safeRIdx = origRIdx >= 0 ? origRIdx : rIdx;
                const itemId = getItemKey(rollItem, gIdx, safeRIdx);
                return acc + (Number(getItemEdit(itemId, rollItem).meters) || Number(rollItem.meters) || 0);
            }, 0);

            const excludedCount = remainingItems.length - activeItems.length;

            const queuedItem = state.stagingQueue.find(q =>
                (q.groupId === group.groupId || q.hinban === group.hinban || q.kizai === group.kizai) &&
                (q.status === 'active' || q.status === 'in-progress' || q.status === 'queued' || q.status === 'queue')
            );
            const isQueueActive = queuedItem && (queuedItem.status === 'active' || queuedItem.status === 'in-progress');
            const isQueued = queuedItem && (queuedItem.status === 'queued' || queuedItem.status === 'queue');

            let statusTagHTML = '';
            if (lifecycle.status === 'completed') {
                statusTagHTML = `<span class="batch-status-tag status-completed">${_t('fk_status_completed')} (${lifecycle.actualDurationMins || ''}${_t('fk_min_unit')})</span>`;
            } else if (isQueueActive) {
                statusTagHTML = `<span class="batch-status-tag status-active">${_t('fk_status_laminating')}</span>`;
            } else if (isQueued) {
                statusTagHTML = `<span class="batch-status-tag status-queued">${_t('fk_status_queued')}</span>`;
            } else if (lifecycle.status === 'in-progress' || lifecycle.status === 'running') {
                statusTagHTML = `<span class="batch-status-tag status-active">${_t('fk_status_in_progress')}</span>`;
            } else {
                statusTagHTML = `<span class="batch-status-tag status-pending">${_t('fk_waiting_tag')}</span>`;
            }

            const destText = group.shippingDest ? `<span class="batch-meta-divider">•</span><span class="batch-meta-item"><span class="batch-meta-label">${_t('fk_shipping_dest')}</span> <span class="batch-meta-val">${group.shippingDest}</span></span>` : '';
            const colorText = group.color ? `<span class="batch-meta-divider">•</span><span class="batch-meta-item"><span class="batch-meta-label">${_t('fk_color')}</span> <span class="batch-meta-val">${group.color}</span></span>` : '';
            let rollSummaryText = '';
            if (excludedCount > 0) {
                rollSummaryText = `<span class="batch-meta-divider">•</span><span class="tag-pill tag-excluded" style="font-size: 0.75rem; padding: 2px 7px;">${_t('fk_btn_exclude')}: ${excludedCount} ${_t('fk_roll_count')}</span>`;
            }

            const isExpanded = state.expandedGroups && state.expandedGroups.has(group.groupId);

            html += `
 <div class="batch-group-card ${isGroupTinted ? 'group-tinted' : ''} ${isExpanded ? 'is-expanded' : ''} ${remainingItems.length === group.items.length ? 'is-reorderable' : ''}" 
                     data-group-id="${group.groupId}" 
                     data-group-idx="${gIdx}"
                     data-total-rolls="${remainingItems.length}">
                    
                    <div class="batch-header" onclick="toggleBatchGroupExpand(${gIdx}, event)" title="タップして内訳を展開/折りたたみ">
                        <div class="batch-header-left">
                            <span class="batch-order-range">${orderRangeText}</span>
                            <div class="batch-title-and-meta">
                                <div class="batch-hinban-title">${kizaiCode}${(() => {
                                    // Rolls added in freyaAdmin2 from another date's plan: "11/20分"
                                    const src = group.items[0]?.sourceDate;
                                    if (!src || src === state.selectedDate) return '';
                                    return ` <span class="source-date-tag" title="${escapeHtml(src)} の計画から追加">${Number(src.slice(5, 7))}/${Number(src.slice(8, 10))}分</span>`;
                                })()}</div>
                                <div class="batch-chips-row">
                                    <span class="batch-time-text">${group.startTime} - ${group.endTime}</span>
                                    ${destText}
                                    ${colorText}
                                    ${rollSummaryText}
                                </div>
                            </div>
                        </div>

                        <div class="batch-header-right">
                            <div class="batch-top-status">
                                ${statusTagHTML}
                            </div>
                            <button type="button" class="btn-detail-secondary" onclick="previewBatchGroup(${gIdx}, event)" title="${_t('fk_btn_detail')}">
                                ${_t('fk_btn_detail')}
                            </button>
                            <div class="batch-expand-icon" title="${isExpanded ? '内訳を閉じる' : '内訳を展開'}">
                                <svg viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9"/></svg>
                            </div>
                        </div>
                    </div>

                    <div class="batch-rolls-list">
                        ${remainingItems.map((rollItem, rIdx) => {
                const origRIdx = group.items.indexOf(rollItem);
                const safeRIdx = origRIdx >= 0 ? origRIdx : rIdx;
                const itemId = getItemKey(rollItem, gIdx, safeRIdx);
                const edit = getItemEdit(itemId, rollItem);
                const isExcluded = edit.isExcluded === true;
                const currentMeters = edit.bicho || edit.meters || (Number(rollItem.meters) || 100);
                const hasPhoto = Boolean(edit.photoUrl);
                const actualRollIndex = rollItem.rollIndex || (safeRIdx + 1);

                if (isExcluded) {
                    return `
                                    <div class="batch-roll-row is-excluded-row" data-item-id="${itemId}">
                                        <div class="roll-row-left">
                                            <span class="roll-sub-badge">#${rollItem.orderIndex}</span>
                                            <span class="roll-time">${rollItem.startTime} - ${rollItem.endTime}</span>
                                            <span class="tag-pill roll-tag" style="font-size: 0.8rem; padding: 2px 8px;">${actualRollIndex} / ${rollItem.totalRolls || group.items.length} ${_t('fk_roll_unit')}</span>
                                            <span class="tag-pill meter-tag" style="font-size: 0.8rem; padding: 2px 8px;">${currentMeters} m</span>
                                            <span class="tag-pill tag-excluded" style="font-size: 0.775rem; padding: 2px 8px;">${_t('fk_status_excluded')}</span>
                                        </div>
                                        <div class="roll-row-right" onclick="event.stopPropagation()" style="display: flex; gap: 6px; align-items: center;">
                                            <button type="button" class="btn-roll-exclude is-excluded" onclick="toggleRollItemExclude('${itemId}', ${gIdx}, ${safeRIdx}, event)" title="${_t('fk_btn_restore')}">
                                                ${_t('fk_btn_restore')}
                                            </button>
                                            <button type="button" class="btn-detail-secondary" onclick="previewBatchGroup(${gIdx}, event, ${safeRIdx})" title="${_t('fk_btn_detail')}">
                                                ${_t('fk_btn_detail')}
                                            </button>
                                        </div>
                                    </div>
                                `;
                }

                return `
                                <div class="batch-roll-row" data-item-id="${itemId}" onclick="openMaterialFeedModalForRollItem('${itemId}', ${gIdx}, ${safeRIdx}, event)" title="${_t('fk_btn_feed')}">
                                    <div class="roll-row-left">
                                        <span class="roll-sub-badge">#${rollItem.orderIndex}</span>
                                        <span class="roll-time">${rollItem.startTime} - ${rollItem.endTime}</span>
                                        <span class="tag-pill roll-tag" style="font-size: 0.8rem; padding: 2px 8px;">${actualRollIndex} / ${rollItem.totalRolls || group.items.length} ${_t('fk_roll_unit')}</span>

                                        <!-- Length Display -->
                                        <span class="tag-pill meter-tag" style="font-size: 0.8rem; padding: 2px 8px;" title="美長 / 純長">${currentMeters ? currentMeters + ' m' : '-'}</span>

                                        <!-- Flat Camera Status Pill -->
                                        <span class="flat-camera-pill ${hasPhoto ? 'is-shot' : 'is-unshot'}" title="${hasPhoto ? _t('fk_status_shot') : _t('fk_status_unshot')}">
                                            <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2 3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                                            ${hasPhoto ? _t('fk_status_shot') : _t('fk_status_unshot')}
                                        </span>
                                    </div>

                                    <div class="roll-row-right" onclick="event.stopPropagation()" style="display: flex; gap: 6px; align-items: center;">
                                        <button type="button" class="btn-roll-exclude" onclick="toggleRollItemExclude('${itemId}', ${gIdx}, ${safeRIdx}, event)" title="${_t('fk_btn_exclude')}">
                                            ${_t('fk_btn_exclude')}
                                        </button>
                                        <button type="button" class="btn-feed-row-flat" onclick="openMaterialFeedModalForRollItem('${itemId}', ${gIdx}, ${safeRIdx}, event)" title="${_t('fk_btn_feed')}">
                                            ${_t('fk_btn_feed')}
                                        </button>
                                        <button type="button" class="btn-detail-secondary" onclick="previewBatchGroup(${gIdx}, event, ${safeRIdx})" title="${_t('fk_btn_detail')}">
                                            ${_t('fk_btn_detail')}
                                        </button>
                                    </div>
                                </div>
                            `;
            }).join('')}
                    </div>
                </div>
            `;
        }
    });

    container.innerHTML = html;
}

function toggleBatchGroupExpand(groupIndex, event) {
    if (event) event.stopPropagation();
    const card = document.querySelector(`.batch-group-card[data-group-idx="${groupIndex}"]`);
    if (!card) return;

    if (!state.expandedGroups) state.expandedGroups = new Set();
    const groupId = card.getAttribute('data-group-id') || String(groupIndex);

    const isExpanded = card.classList.toggle('is-expanded');
    if (isExpanded) {
        state.expandedGroups.add(groupId);
    } else {
        state.expandedGroups.delete(groupId);
    }

    const expandIcon = card.querySelector('.batch-expand-icon');
    if (expandIcon) {
        expandIcon.title = isExpanded ? '内訳を閉じる' : '内訳を展開';
    }

    const toggleBtn = card.querySelector('.btn-card-expand-toggle');
    if (toggleBtn) {
        const totalRolls = card.getAttribute('data-total-rolls') || '1';
        const label = toggleBtn.querySelector('.toggle-label');
        if (label) label.textContent = isExpanded ? '閉じる' : `内訳 (${totalRolls}巻)`;
    }
}

// -----------------------------------------------------
// Batch Lifecycle Action Handlers
// -----------------------------------------------------

// 1. Preview Specs (Tablet Only - DOES NOT touch overhead monitor)
function previewBatchGroup(groupIndex, event, rollIndex = 0) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    if (group.type === 'setup') {
        selectScheduleItem(group.itemIndexStart);
        return;
    }

    const targetItem = group.items[rollIndex] || group.items[0];
    state.selectedItem = targetItem;
    state.selectedGroup = group;
    sessionStorage.setItem('firstkojo_nippo_selected_item', JSON.stringify(targetItem));

    // Jump to Info tab without broadcasting to pdfDisplayer
    switchMainTab(3);
    loadItemDetail(targetItem);
}

function getCurrentlyRunningGroup() {
    if (!state.currentGroups) return null;
    for (let i = 0; i < state.currentGroups.length; i++) {
        const g = state.currentGroups[i];
        const lc = getGroupLifecycle(g.groupId);
        if (lc && (lc.status === 'in-progress' || lc.status === 'running')) {
            return { group: g, index: i, lifecycle: lc };
        }
    }
    return null;
}

// 2. Start Production (Records Start Time & Locks pdfDisplayer)
function startBatchGroup(groupIndex, event) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];

    // Single Active Lot Guard: Prevent starting if another group is currently running
    const activeRunning = getCurrentlyRunningGroup();
    if (activeRunning && activeRunning.group.groupId !== group.groupId) {
        console.warn('⚠️ Cannot start lot. Another lot is currently running:', activeRunning.group.hinban);
        const bodyHTML = `
            <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; border-radius: var(--btn-radius); padding: 14px; margin-bottom: 16px;">
                <div style="font-size: 0.85rem; font-weight: 800; color: #DC2626; margin-bottom: 4px;">⚠️ 他のロットが生産中です</div>
                <div style="font-size: 1.05rem; font-weight: 900; color: #991B1B;">${activeRunning.group.hinban}</div>
                <div style="font-size: 0.8rem; color: #7F1D1D; margin-top: 4px;">開始時間: ${activeRunning.lifecycle.actualStartTime || '--:--'} (現在モニター表示中)</div>
            </div>
            <p style="font-size: 0.9rem; color: var(--text-soft); line-height: 1.6;">
                1台のマシンで同時に複数のロットを開始することはできません。<br>
                新しいロット「<strong>${group.hinban}</strong>」を開始する前に、進行中のロットを<strong>完了</strong>または<strong>中断</strong>してください。
            </p>
        `;
        const actionsHTML = `
            <button type="button" class="btn btn-secondary" onclick="closeBatchModal()">戻る</button>
            <button type="button" class="btn btn-primary" style="background: #10B981; border-color: #10B981;" onclick="closeBatchModal(); showDoneConfirmation(${activeRunning.index})">進行中ロットを完了する</button>
        `;
        showBatchModal('生産開始の制限 (Single Active Lot)', bodyHTML, actionsHTML);
        return;
    }

    const now = new Date();
    const startTimeStr = now.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

    setGroupLifecycle(group.groupId, {
        status: 'in-progress',
        actualStartTime: startTimeStr,
        startEpoch: now.getTime(),
        actualEndTime: null,
        actualDurationMins: null
    });

    // Sync to backend collection (firstFactoryProduction)
    syncProductionStatusToServer(group, {
        status: 'in-progress',
        actualStartTime: startTimeStr,
        startEpoch: now.getTime(),
        actualEndTime: null,
        actualDurationMins: null
    });

    state.selectedItem = group.items[0];
    state.selectedGroup = group;
    sessionStorage.setItem('firstkojo_nippo_selected_item', JSON.stringify(group.items[0]));

    // Broadcast to pdfDisplayer
    if (group.zuban) {
        notifyPdfDisplayer(group.items[0], group.zuban);
    }

    // Refresh UI & switch to Info tab
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    switchMainTab(3);
    loadItemDetail(group.items[0]);
}

// 3. Show Done Confirmation Modal
function showDoneConfirmation(groupIndex, event) {
    if (event) event.stopPropagation();
    console.log('🔴 showDoneConfirmation called for groupIndex:', groupIndex);
    if (!state.currentGroups || !state.currentGroups[groupIndex]) {
        console.error('❌ Group not found for index:', groupIndex, state.currentGroups);
        return;
    }
    const group = state.currentGroups[groupIndex];
    const lifecycle = getGroupLifecycle(group.groupId);

    const now = new Date();
    const endTimeStr = now.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const startEpoch = lifecycle.startEpoch || (now.getTime() - 10 * 60 * 1000);
    const elapsedMins = Math.max(1, Math.round((now.getTime() - startEpoch) / (60 * 1000)));

    const bodyHTML = `
        <div style="background: var(--bg-subtle); padding: 14px; border-radius: var(--btn-radius); margin-bottom: 12px;">
            <div style="font-size: 1.1rem; font-weight: 900; color: var(--text-main); margin-bottom: 4px;">${group.hinban}</div>
            <div style="font-size: 0.85rem; color: var(--text-muted);">全 ${group.items.length} 巻き (${group.totalMeters} m)</div>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; text-align: center;">
            <div style="background: #FFFFFF; border: 1px solid var(--border); padding: 10px; border-radius: 6px;">
                <div style="font-size: 0.75rem; color: var(--text-muted);">開始時間</div>
                <div style="font-size: 1.05rem; font-weight: 800; color: var(--text-main);">${lifecycle.actualStartTime || '--:--'}</div>
            </div>
            <div style="background: #FFFFFF; border: 1px solid var(--border); padding: 10px; border-radius: 6px;">
                <div style="font-size: 0.75rem; color: var(--text-muted);">終了時間 (現在)</div>
                <div style="font-size: 1.05rem; font-weight: 800; color: var(--brand);">${endTimeStr}</div>
            </div>
            <div style="background: #ECFDF5; border: 1px solid #A7F3D0; padding: 10px; border-radius: 6px;">
                <div style="font-size: 0.75rem; color: #059669;">実稼働時間</div>
                <div style="font-size: 1.05rem; font-weight: 900; color: #047857;">${elapsedMins} 分</div>
            </div>
        </div>
        <p style="margin-top: 14px; text-align: center; color: var(--text-soft); font-weight: 600;">このロットの生産を完了として記録しますか？</p>
    `;

    const actionsHTML = `
        <button type="button" class="btn btn-secondary" onclick="closeBatchModal()">戻る (Cancel)</button>
        <button type="button" class="btn btn-primary" style="background: #10B981; border-color: #10B981;" onclick="confirmDoneBatch(${groupIndex})">完了確定 (Confirm Done)</button>
    `;

    showBatchModal('生産完了の確認 (Confirm Completion)', bodyHTML, actionsHTML);
}

// 4. Confirm Done
function confirmDoneBatch(groupIndex) {
    console.log('✅ confirmDoneBatch confirmed for groupIndex:', groupIndex);
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    const lifecycle = getGroupLifecycle(group.groupId);

    const now = new Date();
    const endTimeStr = now.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const startEpoch = lifecycle.startEpoch || (now.getTime() - 10 * 60 * 1000);
    const elapsedMins = Math.max(1, Math.round((now.getTime() - startEpoch) / (60 * 1000)));

    // Save previous state for Undo
    state.lastDoneGroup = {
        groupId: group.groupId,
        groupIndex: groupIndex,
        prevState: { ...lifecycle }
    };

    setGroupLifecycle(group.groupId, {
        status: 'completed',
        actualEndTime: endTimeStr,
        endEpoch: now.getTime(),
        actualDurationMins: elapsedMins
    });

    // Sync to backend collection (firstFactoryProduction)
    syncProductionStatusToServer(group, {
        status: 'completed',
        actualEndTime: endTimeStr,
        endEpoch: now.getTime(),
        actualDurationMins: elapsedMins
    });

    // Deselect finished group from tablet so it is no longer highlighted
    if (state.selectedItem && group.items.some(it => it.id === state.selectedItem.id)) {
        state.selectedItem = null;
        state.selectedGroup = null;
        sessionStorage.removeItem('firstkojo_nippo_selected_item');
    }

    closeBatchModal();

    // Release pdfDisplayer monitor
    clearPdfDisplayer();

    // Re-render schedule list
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');

    // Trigger floating undo toast
    showUndoSnackbar(`ロット「${group.hinban}」を完了しました (${elapsedMins}分)`);
}

// 5. Cancel Batch
function cancelBatchGroup(groupIndex, event) {
    if (event) event.stopPropagation();
    console.log('✕ cancelBatchGroup called for groupIndex:', groupIndex);
    if (!state.currentGroups || !state.currentGroups[groupIndex]) {
        console.error('❌ Group not found for index:', groupIndex, state.currentGroups);
        return;
    }
    const group = state.currentGroups[groupIndex];

    const bodyHTML = `
        <p style="text-align: center; margin: 10px 0 20px 0; font-size: 1rem; color: var(--text-main);">
            ロット「<strong>${group.hinban}</strong>」の生産を中断し、<strong>待機中</strong>に戻しますか？<br>
            <span style="font-size: 0.85rem; color: var(--text-muted); display: block; margin-top: 6px;">※モニター表示も解除されます。</span>
        </p>
    `;

    const actionsHTML = `
        <button type="button" class="btn btn-secondary" onclick="closeBatchModal()">戻る</button>
        <button type="button" class="btn btn-alert" onclick="confirmCancelBatch(${groupIndex})">中断・待機に戻す</button>
    `;

    showBatchModal('生産中断の確認', bodyHTML, actionsHTML);
}

function confirmCancelBatch(groupIndex) {
    console.log('⚠️ confirmCancelBatch confirmed for groupIndex:', groupIndex);
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];

    setGroupLifecycle(group.groupId, {
        status: 'pending',
        actualStartTime: null,
        startEpoch: null,
        actualEndTime: null,
        actualDurationMins: null
    });

    // Sync to backend collection (firstFactoryProduction)
    syncProductionStatusToServer(group, {
        status: 'pending',
        actualStartTime: null,
        startEpoch: null,
        actualEndTime: null,
        actualDurationMins: null
    });

    closeBatchModal();
    clearPdfDisplayer();
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
}

// 6. Reopen Modal
function showReopenModal(groupIndex, event) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    const lifecycle = getGroupLifecycle(group.groupId);

    const bodyHTML = `
        <div style="background: var(--bg-subtle); padding: 14px; border-radius: var(--btn-radius); margin-bottom: 16px;">
            <div style="font-size: 1.1rem; font-weight: 900; color: var(--text-main); margin-bottom: 4px;">${group.hinban}</div>
            <div style="font-size: 0.85rem; color: var(--text-muted);">
                完了記録: ${lifecycle.actualStartTime} - ${lifecycle.actualEndTime} (${lifecycle.actualDurationMins}分)
            </div>
        </div>
        <p style="color: var(--text-soft); font-size: 0.9rem; margin-bottom: 16px;">
            完了状態の変更方法を選択してください:
        </p>
        <div style="display: flex; flex-direction: column; gap: 10px;">
            <button type="button" class="btn btn-primary" style="background: #10B981; border-color: #10B981; text-align: left; padding: 12px 16px;" onclick="resumeBatchGroup(${groupIndex})">
                <strong>▶ 生産を再開 (Resume)</strong><br>
                <span style="font-size: 0.8rem; font-weight: normal; opacity: 0.9;">開始時間 (${lifecycle.actualStartTime}) を維持して「生産中」に戻し、モニターに再表示します。</span>
            </button>
            <button type="button" class="btn btn-secondary" style="text-align: left; padding: 12px 16px;" onclick="resetBatchGroup(${groupIndex})">
                <strong>↺ 完全にリセット (Reset)</strong><br>
                <span style="font-size: 0.8rem; font-weight: normal; color: var(--text-muted);">開始・終了記録を消去し、「待機中」に戻します。</span>
            </button>
        </div>
    `;

    const actionsHTML = `
        <button type="button" class="btn btn-secondary" onclick="closeBatchModal()">閉じる (Close)</button>
    `;

    showBatchModal('ロット再開・リセット (Reopen / Reset)', bodyHTML, actionsHTML);
}

function resumeBatchGroup(groupIndex) {
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];

    // Single Active Lot Guard
    const activeRunning = getCurrentlyRunningGroup();
    if (activeRunning && activeRunning.group.groupId !== group.groupId) {
        alert(`現在、別のロット「${activeRunning.group.hinban}」が生産中です。\n先に現在のロットを完了または中断してください。`);
        return;
    }

    setGroupLifecycle(group.groupId, {
        status: 'in-progress',
        actualEndTime: null,
        actualDurationMins: null
    });

    // Sync to backend collection (firstFactoryProduction)
    syncProductionStatusToServer(group, {
        status: 'in-progress',
        actualEndTime: null,
        actualDurationMins: null
    });

    closeBatchModal();

    if (group.zuban) {
        notifyPdfDisplayer(group.items[0], group.zuban);
    }

    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
}

function resetBatchGroup(groupIndex) {
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];

    setGroupLifecycle(group.groupId, {
        status: 'pending',
        actualStartTime: null,
        startEpoch: null,
        actualEndTime: null,
        actualDurationMins: null
    });

    // Sync to backend collection (firstFactoryProduction)
    syncProductionStatusToServer(group, {
        status: 'pending',
        actualStartTime: null,
        startEpoch: null,
        actualEndTime: null,
        actualDurationMins: null
    });

    closeBatchModal();
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
}

// 7. Undo Last Done
function undoLastDoneBatch() {
    if (!state.lastDoneGroup) return;
    const { groupId, groupIndex, prevState } = state.lastDoneGroup;

    setGroupLifecycle(groupId, prevState);
    hideUndoSnackbar();

    const group = state.currentGroups && state.currentGroups[groupIndex];
    if (group) {
        syncProductionStatusToServer(group, prevState);
        if (group.zuban && (prevState.status === 'in-progress' || prevState.status === 'running')) {
            notifyPdfDisplayer(group.items[0], group.zuban);
        }
    }

    state.lastDoneGroup = null;
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
}

// Clear PDF Displayer Monitor
async function clearPdfDisplayer() {
    try {
        state.isMonitorBlank = true;
        state.lastProjectedItem = null;
        const payload = {
            machineId: state.machineName || 'PSA2',
            timestamp: new Date().toISOString(),
            action: 'clear',
            additionalData: {
                action: 'clear',
                factory: '第一工場',
                Worker_Name: state.workerName || ''
            },
            zuban: null,
            hinban: null
        };
        await fetch(`${serverURL}/api/broadcast-scan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        console.log('📡 Sent clear to pdfDisplayer');
    } catch (err) {
        console.warn('Could not send clear broadcast to pdfDisplayer:', err);
    }
    // Check if remaining queue items exist and need warning
    checkBlankMonitorWarning();
}

function renderEmptySchedule(dateStr) {
    const container = document.getElementById('scheduleListContainer');
    if (!container) return;

    updateScheduleStats([], '08:00');

    container.innerHTML = `
        <div class="placeholder-state">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
            <h3>本日のスケジュールがありません</h3>
            <p><strong>${dateStr}</strong> に登録された生産計画はありません。<br>管理画面 (Admin) で作成されたスケジュールが表示されます。</p>
        </div>
    `;
}

function selectSpecificRoll(globalIndex, event) {
    if (event) event.stopPropagation();
    selectScheduleItem(globalIndex);
}

function selectScheduleItem(index) {
    const item = state.scheduledItems[index];
    if (!item) return;

    state.selectedItem = item;
    sessionStorage.setItem('firstkojo_nippo_selected_item', JSON.stringify(item));

    // Re-render schedule list to highlight the unified batch card and roll sub-row
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');

    // Jump to Info tab (tab index 3) and load full details
    switchMainTab(3);

    // Note: Do not auto-broadcast to pdfDisplayer monitor on simple row selection.
    // User can click "Project to Monitor" button in Info tab or start a lot to broadcast.

    loadItemDetail(item);
}

// -----------------------------------------------------
// PDF Displayer Synchronization via Server SSE Broadcast
// -----------------------------------------------------
async function notifyPdfDisplayer(item, zuban) {
    if (!item || (!zuban && !item.hinban)) return;

    state.isMonitorBlank = false;
    state.lastProjectedItem = item;
    updateBlankMonitorWarningUI(false);

    const machineId = state.machineName || 'FIRST_FACTORY';
    console.log(`📡 Notifying pdfDisplayer -> Machine: ${machineId}, 図番: ${zuban}, 品番: ${item.hinban}`);

    try {
        await fetch(`${serverURL}/api/broadcast-scan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                machineId: machineId,
                zuban: zuban || item.zuban || item.hinban || '',
                sebanggo: item.sebanggo || item.hinban || '',
                hinban: item.hinban || '',
                timestamp: new Date().toISOString(),
                additionalData: {
                    factory: state.filterName || '第一工場',
                    工場: state.filterName || '第一工場',
                    Worker_Name: state.workerName || '',
                    lotIndex: item.rollIndex || 1,
                    totalRolls: item.totalRolls || 1,
                    meters: item.meters || 0,
                    action: 'scan',
                    language: localStorage.getItem('appLanguage') || 'ja'
                }
            })
        });
    } catch (err) {
        console.warn('⚠️ Error notifying pdfDisplayer:', err);
    }
}

async function projectCurrentItemToMonitor() {
    const item = state.selectedItem;
    if (!item || !item.hinban) {
        showToast(_t('fk_info_no_lot') || 'ロットが選択されていません', 'error');
        return;
    }

    const productMaster = state.lastLoadedItemDetailData?.product?.['品目マスタ'] || {};
    const zuban = productMaster['図番'] || item.zuban || '';

    showToast(_t('fk_projecting_to_monitor') || 'モニターへ投影中...', 'info', 1200);
    await notifyPdfDisplayer(item, zuban);
    state.isMonitorBlank = false;
    state.lastProjectedItem = item;
    updateBlankMonitorWarningUI(false);
    showToast(_t('fk_projected_to_monitor') || 'モニターに投影しました', 'success', 2500);
}

async function resetMonitorDisplay() {
    showToast(_t('fk_resetting_monitor') || 'モニターをリセット中...', 'info', 1200);
    await clearPdfDisplayer();
    state.isMonitorBlank = true;
    state.lastProjectedItem = null;
    showToast(_t('fk_monitor_reset') || 'モニターをリセットしました', 'success', 2500);
    checkBlankMonitorWarning();
}

// -----------------------------------------------------
// Blank Monitor Detection & Current Material Projection
// -----------------------------------------------------
function getCurrentQueueMaterial() {
    const activeAndQueued = (state.stagingQueue || []).filter(item =>
        item && (item.status === 'active' || item.status === 'in-progress' || item.status === 'queued' || item.status === 'queue')
    );
    if (activeAndQueued.length === 0) return null;

    // 1. Prioritize active/in-progress roll currently being worked on
    const activeItem = activeAndQueued.find(it => it.status === 'active' || it.status === 'in-progress');
    if (activeItem) return activeItem;

    // 2. If no active roll yet, return the first waiting roll in queue
    return activeAndQueued[0];
}

async function checkMonitorBlankStatus() {
    try {
        const machine = state.machineName || 'PSA2';
        const res = await fetch(`${serverURL}/api/machine-current-scan/${encodeURIComponent(machine)}`);
        if (res.ok) {
            const data = await res.json();
            if (data && data.success) {
                const isBlank = Boolean(data.isIdle || !data.currentScan || (!data.currentScan.zuban && !data.currentScan.sebanggo && !data.currentScan.hinban));
                state.isMonitorBlank = isBlank;
                if (!isBlank && data.currentScan) {
                    state.lastProjectedItem = {
                        hinban: data.currentScan.hinban,
                        zuban: data.currentScan.zuban,
                        sebanggo: data.currentScan.sebanggo
                    };
                }
                return isBlank;
            }
        }
    } catch (err) {
        console.warn('⚠️ Could not check monitor scan status from server:', err);
    }
    // Fallback: If server unreachable, use state.isMonitorBlank or assume true if not projected yet
    if (state.isMonitorBlank !== null && state.isMonitorBlank !== undefined) {
        return state.isMonitorBlank;
    }
    return true;
}

function updateBlankMonitorWarningUI(show, item) {
    const banner = document.getElementById('blankMonitorWarningBanner');
    const projectBtns = document.querySelectorAll('.btn-project-monitor');

    if (!show) {
        if (banner) banner.style.display = 'none';
        projectBtns.forEach(btn => btn.classList.remove('is-blank-highlight'));
        return;
    }

    if (banner) {
        const sub = document.getElementById('blankMonitorBannerSubtext');
        if (sub && item) {
            const name = getScheduleDisplayName(item) || item.hinban || item.kizai || '';
            sub.textContent = `${name ? `「${name}」を` : ''}${_t('fk_monitor_blank_banner_sub') || '現在の材料をモニターに投影してください'}`;
        }
        banner.style.display = 'flex';
    }

    projectBtns.forEach(btn => btn.classList.add('is-blank-highlight'));
}

async function projectQueueMaterialToMonitor(queueItem) {
    if (!queueItem) {
        queueItem = getCurrentQueueMaterial() || state.selectedItem;
    }
    if (!queueItem || (!queueItem.hinban && !queueItem.kizai)) {
        showToast(_t('fk_info_no_lot') || '材料が選択されていません', 'error');
        return false;
    }

    // 1. Resolve zuban from item or scheduledItems or currentGroups
    let zuban = queueItem.zuban;
    if (!zuban && state.scheduledItems) {
        const matched = state.scheduledItems.find(s =>
            (queueItem.itemId && s.id === queueItem.itemId) ||
            (s.hinban === queueItem.hinban && (Number(s.rollIndex) === Number(queueItem.rollIndex) || Number(s.orderIndex) === Number(queueItem.orderIndex))) ||
            (s.kizai === queueItem.kizai && Number(s.orderIndex) === Number(queueItem.orderIndex))
        );
        if (matched && matched.zuban) zuban = matched.zuban;
    }
    if (!zuban && state.currentGroups) {
        const matchedGroup = state.currentGroups.find(g =>
            (queueItem.groupId && g.groupId === queueItem.groupId) ||
            (g.hinban === queueItem.hinban)
        );
        if (matchedGroup && matchedGroup.zuban) zuban = matchedGroup.zuban;
    }

    // 2. Fallback to product master if still missing zuban
    if (!zuban && (queueItem.hinban || queueItem.kizai)) {
        try {
            const h = queueItem.hinban || queueItem.kizai;
            const res = await fetch(`${serverURL}/api/production/material-detail?hinban=${encodeURIComponent(h)}`);
            if (res.ok) {
                const data = await res.json();
                const pm = data?.product?.['品目マスタ'] || {};
                zuban = pm['図番'] || pm['背番号'] || '';
            }
        } catch (e) {
            console.warn('Could not fetch zuban from product master:', e);
        }
    }

    const itemForDisplayer = {
        ...queueItem,
        type: queueItem.type || 'hinban',
        hinban: queueItem.hinban || queueItem.kizai,
        zuban: zuban || queueItem.zuban || queueItem.hinban || ''
    };

    showToast(_t('fk_projecting_to_monitor') || 'モニターへ投影中...', 'info', 1200);
    await notifyPdfDisplayer(itemForDisplayer, zuban || itemForDisplayer.hinban);

    state.selectedItem = itemForDisplayer;
    state.isMonitorBlank = false;
    state.lastProjectedItem = itemForDisplayer;
    sessionStorage.setItem('firstkojo_nippo_selected_item', JSON.stringify(itemForDisplayer));

    updateBlankMonitorWarningUI(false);
    showToast(_t('fk_projected_to_monitor') || 'モニターに投影しました', 'success', 2500);

    if (state.currentMainTab === 3) {
        loadItemDetail(itemForDisplayer);
    }
    return true;
}

async function checkBlankMonitorWarning(options = { showModal: true }) {
    // 1. Check if there is data in the queue tab
    const activeAndQueued = (state.stagingQueue || []).filter(item =>
        item && (item.status === 'active' || item.status === 'in-progress' || item.status === 'queued' || item.status === 'queue')
    );

    // Only blank when nothing is processing: if queue is empty, do not warn
    if (activeAndQueued.length === 0) {
        updateBlankMonitorWarningUI(false);
        return;
    }

    // 2. Check if monitor is blank
    const isBlank = await checkMonitorBlankStatus();
    if (!isBlank) {
        updateBlankMonitorWarningUI(false);
        return;
    }

    const currentMaterial = getCurrentQueueMaterial();
    if (!currentMaterial) {
        updateBlankMonitorWarningUI(false);
        return;
    }

    // Update banner UI in Queue tab
    updateBlankMonitorWarningUI(true, currentMaterial);

    if (!options.showModal) return;

    // Throttle / snooze check
    const now = Date.now();
    if (state.blankMonitorWarningDismissedUntil && now < state.blankMonitorWarningDismissedUntil) {
        return;
    }

    // Do not disrupt user if another critical modal is open
    const batchModal = document.getElementById('batchActionModal');
    if (batchModal && (batchModal.classList.contains('open') || batchModal.classList.contains('active') || batchModal.style.display === 'flex')) {
        return;
    }
    const printModal = document.getElementById('printProgressModal');
    if (printModal && (printModal.classList.contains('open') || printModal.classList.contains('active') || printModal.style.display === 'flex')) {
        return;
    }
    const feedModal = document.getElementById('materialFeedModal');
    if (feedModal && (feedModal.classList.contains('open') || feedModal.classList.contains('active') || feedModal.style.display === 'flex')) {
        return;
    }

    promptBlankMonitorProjection(currentMaterial);
}

function promptBlankMonitorProjection(item) {
    if (!item) item = getCurrentQueueMaterial();
    if (!item) return;

    const displayName = getScheduleDisplayName(item) || item.hinban || item.kizai || '材料';
    const rollDisplay = item.currentRollIndex || item.rollIndex || 1;
    const totalRollsDisplay = item.totalRolls || 1;

    const title = _t('fk_monitor_blank_title') || 'モニター未投影の確認 (Monitor is Blank)';
    const bodyHTML = `
        <div style="background: #FFFBEB; border: 1.5px solid #F59E0B; border-radius: var(--btn-radius, 10px); padding: 16px; margin-bottom: 16px;">
            <div style="display: flex; align-items: flex-start; gap: 12px;">
                <span style="font-size: 1.8rem; line-height: 1;">📺</span>
                <div>
                    <div style="font-size: 1rem; font-weight: 800; color: #92400E; margin-bottom: 4px;">
                        ${_t('fk_monitor_blank_heading') || 'モニターがブランク（未投影）です'}
                    </div>
                    <div style="font-size: 0.88rem; color: #78350F; line-height: 1.5;">
                        ${_t('fk_monitor_blank_desc') || '投入キューに材料がありますが、モニターに図面が投影されていません。'}
                    </div>
                </div>
            </div>
            <div style="background: rgba(255, 255, 255, 0.9); border: 1px solid #FCD34D; border-radius: 8px; padding: 10px 14px; margin-top: 12px;">
                <div style="font-size: 0.78rem; font-weight: 700; color: #92400E; text-transform: uppercase;">${_t('fk_current_material') || '現在の材料'}</div>
                <div style="font-size: 1.15rem; font-weight: 900; color: #1E293B; margin-top: 2px;">${escapeHtml(displayName)}</div>
                <div style="font-size: 0.82rem; color: #64748B; margin-top: 2px;">
                    ${_t('fk_roll_unit') || 'ロール'}: <strong>#${escapeHtml(String(rollDisplay))}</strong> / ${escapeHtml(String(totalRollsDisplay))}
                    ${item.orderIndex ? ` • ${_t('fk_th_no') || '順序'}: #${escapeHtml(String(item.orderIndex))}` : ''}
                </div>
            </div>
        </div>
        <p style="font-size: 0.92rem; color: var(--text-main, #334155); text-align: center; margin: 0; line-height: 1.6; font-weight: 600;">
            ${_t('fk_prompt_project_current_material') || 'モニターに現在の材料を投影しますか？'}
        </p>
    `;

    const actionsHTML = `
        <button type="button" class="btn btn-secondary" onclick="dismissBlankMonitorWarning()">${_t('fk_btn_later') || 'あとで'}</button>
        <button type="button" class="btn btn-primary" style="background: #10B981; border-color: #10B981; font-weight: 800;" onclick="confirmProjectCurrentMaterialFromWarning()">${_t('fk_btn_project_now') || 'モニターに投影する'}</button>
    `;

    state.pendingBlankMonitorMaterial = item;
    showBatchModal(title, bodyHTML, actionsHTML);
}

async function confirmProjectCurrentMaterialFromWarning() {
    closeBatchModal();
    const item = state.pendingBlankMonitorMaterial || getCurrentQueueMaterial();
    if (item) {
        await projectQueueMaterialToMonitor(item);
    }
}

function dismissBlankMonitorWarning() {
    closeBatchModal();
    // Snooze popup for 90 seconds while keeping banner in Queue tab visible
    state.blankMonitorWarningDismissedUntil = Date.now() + 90 * 1000;
}

document.addEventListener('languageChanged', (e) => {
    const lang = e.detail?.lang || localStorage.getItem('appLanguage') || 'ja';
    const machineId = state.machineName || 'PSA2';
    fetch(`${serverURL}/api/broadcast-scan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            machineId: machineId,
            action: 'language_change',
            additionalData: { action: 'language_change', language: lang }
        })
    }).catch(err => console.warn('Could not broadcast language change:', err));

    // Update machine name tag
    const tag = document.getElementById('machineNameTag');
    if (tag) tag.textContent = `${_t('fk_machine_prefix')}${state.machineName || '-'}`;

    // Dynamically re-render all list, queue, history, and status elements
    if (state.scheduledItems) {
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    }
    renderStagingQueue();
    renderHistoryList();
    updateHistoryBadges();
    updateManualDisplays();
    if (state.selectedItem) {
        if (state.lastLoadedItemDetailData) {
            renderInfoTab(state.lastLoadedItemDetailData, state.selectedItem);
        } else {
            loadItemDetail(state.selectedItem);
        }
    } else {
        loadItemDetail(null);
    }
});

// -----------------------------------------------------
// Info Tab: Load & Render Product and Ingredient Details
// -----------------------------------------------------
async function loadItemDetail(item) {
    const container = document.getElementById('infoTabContainer');
    if (!container) return;

    if (!item || item.type !== 'hinban' || !item.hinban) {
        if (item && item.type === 'setup') {
            container.innerHTML = `
                <div class="info-card">
                    <div class="info-card-header">
                        <div>
                            <span class="info-badge-title" style="background: var(--amber-soft); color: var(--amber);">${_t('fk_info_badge_setup') || '段取り'}</span>
                            <div class="info-main-title">⚙️ ${item.name || _t('fk_info_setup_default_name') || '段取り / 段替'}</div>
                            <div class="info-sub-title">${_t('fk_info_duration_label') || '所要時間:'} <strong>${item.duration} ${_t('fk_min_unit') || '分'}</strong> | ${_t('fk_info_planned_time_label') || '予定時間:'} ${item.startTime} - ${item.endTime}</div>
                        </div>
                    </div>
                    <div class="info-sub-section">
                        <p style="color: var(--text-muted); font-size: 0.95rem;">${_t('fk_info_setup_desc') || '金型の交換、材料のセッティング、初期調整を行ってください。'}</p>
                    </div>
                </div>
            `;
            return;
        }
        container.innerHTML = `
            <div class="card">
                <h2>${_t('fk_info_title') || '指示・詳細情報'}</h2>
                <div class="placeholder-state">
                    <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
                    <h3>${_t('fk_info_no_lot') || 'ロットが選択されていません'}</h3>
                    <p>${_t('fk_info_no_lot_desc') || '生産一覧 (List) タブから対象のロットを選択すると、品番構造や構成材料の詳細情報が表示されます。'}</p>
                    <button type="button" class="btn btn-primary" style="margin-top: 16px;" onclick="switchMainTab(1)">${_t('fk_info_btn_back_list') || '一覧へ戻る'}</button>
                </div>
            </div>
        `;
        return;
    }

    // Show loading skeleton
    container.innerHTML = `
        <div class="loading-skeleton">
            <div class="skeleton-row" style="height: 140px;"></div>
            <div class="skeleton-row" style="height: 200px;"></div>
            <div class="skeleton-row" style="height: 200px;"></div>
        </div>
    `;

    try {
        const res = await fetch(`${serverURL}/api/production/material-detail?hinban=${encodeURIComponent(item.hinban)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.success) {
            state.lastLoadedItemDetailData = data;
            await renderInfoTab(data, item);
        } else {
            throw new Error(data.error || 'Failed to load details');
        }
    } catch (err) {
        console.error("Error loading material detail:", err);
        container.innerHTML = `
            <div class="placeholder-state">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
                <h3>${_t('fk_info_error_loading') || '詳細情報の取得に失敗しました'}</h3>
                <p>${err.message || 'Failed to fetch'}</p>
                <button type="button" class="btn btn-secondary" style="margin-top: 15px;" onclick="loadItemDetail(state.selectedItem)">${_t('fk_info_retry') || '再試行'}</button>
            </div>
        `;
    }
}

function localizeStructureSegment(segment) {
    if (!segment) return '';
    const keyMap = {
        '分類コード': 'fk_seg_category',
        '顧客コード': 'fk_seg_customer',
        '基材コード': 'fk_seg_kizai',
        '色コード': 'fk_seg_color',
        '処理コード': 'fk_seg_process',
        '粘着コード': 'fk_seg_adhesive',
        '厚コード': 'fk_seg_thickness',
        '幅長コード': 'fk_seg_width_length',
    };
    const key = keyMap[segment];
    return (key ? _t(key) : null) || segment;
}

function localizeMasterValue(val) {
    if (val === undefined || val === null || val === '') return val;
    const str = String(val).trim();

    // Direct mapping
    const directMap = {
        '粘着品': 'fk_val_adhesive_product',
        '主材料': 'fk_val_main_material',
        '副資材': 'fk_val_auxiliary_material',
        '片面粘着剤付': 'fk_val_single_sided_adh',
        '両面粘着剤付': 'fk_val_double_sided_adh',
        '粘着無し': 'fk_val_no_adhesive',
        '粘着なし': 'fk_val_no_adhesive',
        '3層品': 'fk_val_3_layer',
        '2層品': 'fk_val_2_layer',
        '単層品': 'fk_val_single_layer',
        'DKグレイ': 'fk_val_dk_gray',
        '佐々木CT': 'fk_val_sasaki_ct',
        '豊田通商': 'fk_val_toyota_tsusho',
        '小瀬工場': 'fk_val_oze_plant',
        '無': 'fk_val_none',
        'なし': 'fk_val_none',
        '有': 'fk_val_yes',
        'あり': 'fk_val_yes',
        '中': 'fk_val_medium',
        '高': 'fk_val_high',
        '低': 'fk_val_low',
    };

    if (directMap[str]) {
        const trans = _t(directMap[str]);
        if (trans) return trans;
    }

    const currentLang = localStorage.getItem('appLanguage') || 'ja';
    if (currentLang !== 'ja') {
        let result = str;
        if (result === '佐々木CT') return _t('fk_val_sasaki_ct') || 'Sasaki CT';
        if (result === '豊田通商') return _t('fk_val_toyota_tsusho') || 'Toyota Tsusho';
        if (result === '小瀬工場') return _t('fk_val_oze_plant') || 'Oze Plant';

        if (result.includes('長尺')) {
            const lr = _t('fk_val_long_roll') || 'Long Roll';
            result = result.replace(/長尺/g, lr);
        }
        if (result.includes('短尺')) {
            const sr = _t('fk_val_short_roll') || 'Short Roll';
            result = result.replace(/短尺/g, sr);
        }
        if (result.endsWith('ﾗﾝ') || result.endsWith('ラン')) {
            result = result.replace(/[ﾗラン]+$/g, ' Run');
        }
        if (result.includes('ﾏ')) {
            result = result.replace(/ﾏ/g, 'Ma');
        }
        return result;
    }
    return str;
}

async function renderInfoTab(data, item) {
    const container = document.getElementById('infoTabContainer');
    if (!container) return;

    const product = data.product || {};
    const bomData = data.bom || [];
    const ingredient = data.ingredient || null;
    const ingredientHinban = data.ingredientHinban || 'N/A';

    const productSegments = product['品番構造']?.segments || [];
    const productMaster = product['品目マスタ'] || {};
    const process2010 = Array.isArray(bomData) ? bomData.find(b => b['工程コード'] === 2010) : null;

    // --- Part 1: Product Structure Chips ---
    let productStructureHTML = '';
    if (productSegments.length > 0) {
        productStructureHTML = productSegments.map(s => {
            const val = s.name || s['得意先'] || s['入出荷先'];
            if (!val) return '';
            return `
                <div class="structure-chip">
                    <span class="structure-chip-label">${localizeStructureSegment(s.segment)}</span>
                    <span class="structure-chip-val">${localizeMasterValue(val)}</span>
                </div>
            `;
        }).join('');
    }

    // Product Master Data Items
    const masterFields = [
        { label: _t('fk_mf_pack_qty') || '梱包数', val: productMaster['梱包数'] },
        { label: _t('fk_mf_prod_unit') || '生産単位数', val: productMaster['生産単位数'] },
        { label: _t('fk_mf_order_lot') || '発注ロット数', val: productMaster['発注ロット数'] },
        { label: _t('fk_mf_category') || '品目区分', val: productMaster['品目区分'] },
        { label: _t('fk_mf_shipping_dest') || '出荷先名', val: productMaster['出荷先名'] },
        { label: _t('fk_mf_customer_code') || '受注先コード', val: productMaster['受注先コード'] },
        { label: _t('fk_mf_drawing_no') || '図番', val: productMaster['図番'] },
        { label: _t('fk_mf_specs') || '仕様', val: productMaster['仕様'] },
        { label: _t('fk_mf_model') || '型番', val: productMaster['型番'] },
        { label: _t('fk_mf_speed') || '速度', val: productMaster['速度'] },
        { label: _t('fk_mf_line_form') || 'ライン形態', val: productMaster['ライン形態'] },
        { label: _t('fk_mf_unwinder') || '繰出機', val: productMaster['繰出機'] },
        {
            label: _t('fk_mf_adhesive') || '接着剤有無',
            val: productMaster['接着剤有無'] === 1 ? (_t('fk_mf_adhesive_yes') || '有') : productMaster['接着剤有無'] === 2 ? (_t('fk_mf_adhesive_no') || '無') : productMaster['接着剤有無']
        },
        { label: _t('fk_mf_cleanliness') || 'クリーン度', val: productMaster['クリーン度'] },
        { label: _t('fk_mf_dry_temp') || '乾燥温度', val: productMaster['乾燥温度'] },
        { label: _t('fk_mf_roll_temp') || 'ロール温度', val: productMaster['ロール温度'] },
        { label: _t('fk_mf_base_thick') || '基材厚', val: productMaster['基材厚'] },
        { label: _t('fk_mf_base_width') || '基材幅', val: productMaster['基材幅'] },
        { label: _t('fk_mf_base_length') || '基材長', val: productMaster['基材長'] },
        { label: _t('fk_mf_adh_thick') || '粘着剤厚', val: productMaster['粘着剤厚'] },
        { label: _t('fk_mf_adh_width') || '粘着剤幅', val: productMaster['粘着剤幅'] },
        { label: _t('fk_mf_adh_length') || '粘着剤長', val: productMaster['粘着剤長'] },
        { label: _t('fk_mf_adh_ratio') || '粘着倍率', val: productMaster['粘着倍率'] },
    ];

    const masterDataHTML = masterFields.filter(f => f.val !== undefined && f.val !== null && f.val !== '').map(f => `
        <div class="master-data-item">
            <span class="master-data-label">${f.label}</span>
            <span class="master-data-val">${localizeMasterValue(f.val)}</span>
        </div>
    `).join('');

    // --- Part 2: Ingredient (材料・構成品番) ---
    let ingredientHTML = '';
    if (ingredient) {
        const ingSegments = ingredient['品番構造']?.segments || [];
        const ingMaster = ingredient['品目マスタ'] || {};

        let ingStructureHTML = '';
        if (ingSegments.length > 0) {
            ingStructureHTML = ingSegments.map(s => {
                const val = s.name || s['得意先'] || s['入出荷先'];
                if (!val) return '';
                return `
                    <div class="structure-chip" style="border-color: rgba(109, 40, 217, 0.25); background: #FAF5FF;">
                        <span class="structure-chip-label" style="color: #7E22CE;">${localizeStructureSegment(s.segment)}</span>
                        <span class="structure-chip-val">${localizeMasterValue(val)}</span>
                    </div>
                `;
            }).join('');
        }

        const ingFields = [
            { label: _t('fk_mf_category') || '品目区分', val: ingMaster['品目区分'] },
            { label: _t('fk_mf_supplier') || '手配先コード', val: ingMaster['手配先コード'] },
            { label: _t('fk_mf_prod_unit') || '生産単位数', val: ingMaster['生産単位数'] },
            { label: _t('fk_mf_order_lot') || '発注ロット数', val: ingMaster['発注ロット数'] },
            { label: _t('fk_mf_shipping_dest') || '出荷先名', val: ingMaster['出荷先名'] },
            { label: _t('fk_mf_specs') || '仕様', val: ingMaster['仕様'] },
            { label: _t('fk_mf_model') || '型番', val: ingMaster['型番'] },
            {
                label: _t('fk_mf_adhesive') || '接着剤有無',
                val: ingMaster['接着剤有無'] === 1 ? (_t('fk_mf_adhesive_yes') || '有') : ingMaster['接着剤有無'] === 2 ? (_t('fk_mf_adhesive_no') || '無') : ingMaster['接着剤有無']
            },
            { label: _t('fk_mf_base_thick') || '基材厚', val: ingMaster['基材厚'] },
            { label: _t('fk_mf_base_width') || '基材幅', val: ingMaster['基材幅'] },
            { label: _t('fk_mf_base_length') || '基材長', val: ingMaster['基材長'] },
            { label: _t('fk_mf_adh_thick') || '粘着剤厚', val: ingMaster['粘着剤厚'] },
            { label: _t('fk_mf_adh_width') || '粘着剤幅', val: ingMaster['粘着剤幅'] },
            { label: _t('fk_mf_adh_length') || '粘着剤長', val: ingMaster['粘着剤長'] },
        ];

        const ingDataHTML = ingFields.filter(f => f.val !== undefined && f.val !== null && f.val !== '').map(f => `
            <div class="master-data-item">
                <span class="master-data-label">${f.label}</span>
                <span class="master-data-val">${localizeMasterValue(f.val)}</span>
            </div>
        `).join('');

        ingredientHTML = `
            <div class="ingredient-section-card">
                <div class="info-card-header" style="border-color: rgba(109, 40, 217, 0.2);">
                    <div>
                        <span class="info-badge-title material-badge">${_t('fk_info_ingredient_info') || '構成材料・原材料'}</span>
                        <div class="info-main-title" style="color: #6D28D9;">${ingredient['品番']}</div>
                        <div class="info-sub-title">${localizeMasterValue(ingMaster['品名'] || '')} ${ingMaster['仕様'] ? `— ${localizeMasterValue(ingMaster['仕様'])}` : ''}</div>
                    </div>
                </div>

                ${ingStructureHTML ? `
                    <div class="info-sub-section">
                        <div class="info-sub-section-title" style="color: #6D28D9;">${_t('fk_info_ingredient_structure') || '材料品番構造'}</div>
                        <div class="structure-grid">${ingStructureHTML}</div>
                    </div>
                ` : ''}

                ${ingDataHTML ? `
                    <div class="info-sub-section">
                        <div class="info-sub-section-title" style="color: #6D28D9;">${_t('fk_info_ingredient_master') || '材料マスタ'}</div>
                        <div class="master-data-grid">${ingDataHTML}</div>
                    </div>
                ` : ''}
            </div>
        `;
    } else if (ingredientHinban && ingredientHinban !== 'N/A') {
        ingredientHTML = `
            <div class="ingredient-section-card">
                <div class="info-card-header" style="border-color: rgba(109, 40, 217, 0.2);">
                    <div>
                        <span class="info-badge-title material-badge">${_t('fk_info_ingredient_info') || '構成材料・原材料'}</span>
                        <div class="info-main-title" style="color: #6D28D9;">${ingredientHinban}</div>
                    </div>
                </div>
                <p style="color: var(--text-muted); font-size: 0.9rem;">${_t('fk_info_ingredient_unregistered') || '材料マスタの詳細は未登録です。'}</p>
            </div>
        `;
    }

    // Calculate duration in minutes if not already present on item
    const durationMins = item.duration || (process2010 && process2010['作業時間'] ? Math.round((Number(process2010['作業時間']) * (Number(item.meters) || 100) * 100) / 60) : 0);

    container.innerHTML = `
        <!-- PART 1: Top Part - Product Info -->
        <div class="info-card">
            <div class="info-card-header">
                <div>
                    <span class="info-badge-title product-badge">${_t('fk_info_product_info') || '製品情報'}</span>
                    <div class="info-main-title">${item.hinban}</div>
                    <div class="info-sub-title">${localizeMasterValue(productMaster['品名'] || item.hinmei || '')} ${productMaster['仕様'] ? `— ${localizeMasterValue(productMaster['仕様'])}` : ''}</div>
                </div>
                <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
                    <button type="button" class="btn-project-monitor ${state.isMonitorBlank ? 'is-blank-highlight' : ''}" onclick="projectCurrentItemToMonitor()">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                            <rect x="2" y="3" width="20" height="14" rx="2"></rect>
                            <line x1="8" y1="21" x2="16" y2="21"></line>
                            <line x1="12" y1="17" x2="12" y2="21"></line>
                        </svg>
                        <span>${_t('fk_info_btn_project_monitor') || 'モニターに投影'}</span>
                    </button>
                    <button type="button" class="btn-reset-monitor" onclick="resetMonitorDisplay()">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path>
                            <path d="M3 3v5h5"></path>
                        </svg>
                        <span>${_t('fk_info_btn_reset_monitor') || 'モニターをリセット'}</span>
                    </button>
                </div>
            </div>

            <!-- Structure Segments -->
            ${productStructureHTML ? `
                <div class="info-sub-section">
                    <div class="info-sub-section-title">${_t('fk_info_structure') || '品番構造'}</div>
                    <div class="structure-grid">${productStructureHTML}</div>
                </div>
            ` : ''}

            <!-- Process 2010 Data -->
            ${process2010 ? `
                <div class="info-sub-section">
                    <div class="info-sub-section-title">${_t('fk_info_process_data') || '工程データ (2010)'}</div>
                    <div class="process-cards-grid">
                        <div class="process-stat-card">
                            <span class="process-stat-label">${_t('fk_stat_work_time') || '作業時間'}</span>
                            <span class="process-stat-val">${process2010['作業時間'] ?? 'N/A'}</span>
                        </div>
                        <div class="process-stat-card">
                            <span class="process-stat-label">${_t('fk_stat_setup_time') || '段取時間'}</span>
                            <span class="process-stat-val">${process2010['段取時間'] ?? 'N/A'}</span>
                        </div>
                        <div class="process-stat-card">
                            <span class="process-stat-label">${_t('fk_stat_model') || '型番'}</span>
                            <span class="process-stat-val">${localizeMasterValue(process2010['型番']) ?? 'N/A'}</span>
                        </div>
                        <div class="process-stat-card" style="background: #ECFDF5; border-color: rgba(5, 150, 105, 0.25);">
                            <span class="process-stat-label" style="color: #059669;">${_t('fk_stat_duration') || '所要時間'}</span>
                            <span class="process-stat-val" style="color: #047857;">${durationMins} ${_t('fk_min_unit') || '分'}</span>
                        </div>
                    </div>
                </div>
            ` : ''}

            <!-- Master Data -->
            ${masterDataHTML ? `
                <div class="info-sub-section">
                    <div class="info-sub-section-title">${_t('fk_info_product_master') || '製品マスタ'}</div>
                    <div class="master-data-grid">${masterDataHTML}</div>
                </div>
            ` : ''}
        </div>

        <!-- PART 2: Next Part - Ingredient Info -->
        ${ingredientHTML}
    `;
}

// ===========================================================================
// FAST-PACED MATERIAL FEEDING & STAGING QUEUE (Tablet 1 - Feeding Station)
// ===========================================================================

// --- Toast & Snackbar System ---
let undoSnackbarTimer = null;

function showToast(message, type = 'info', duration = 3200) {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `app-toast toast-${type}`;
    const icon = type === 'success' ? '✅' : type === 'error' ? '❌' : 'ℹ️';
    toast.innerHTML = `
        <span style="font-size: 1.1rem;">${icon}</span>
        <span style="line-height: 1.4;">${message}</span>
    `;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(12px)';
        toast.style.transition = 'all 0.25s ease';
        setTimeout(() => {
            if (toast.parentElement) toast.parentElement.removeChild(toast);
        }, 250);
    }, duration);
}

function showUndoSnackbar(message) {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    hideUndoSnackbar();

    const toast = document.createElement('div');
    toast.id = 'undoSnackbar';
    toast.className = 'app-toast toast-success';
    toast.innerHTML = `
        <span>✅</span>
        <span style="flex: 1;">${message}</span>
        <button type="button" class="btn btn-secondary" onclick="undoLastDoneBatch()" style="min-height: 30px; padding: 0 10px; font-size: 0.8rem; background: #FFFFFF; color: var(--text-main); font-weight: 800;">取り消す (Undo)</button>
    `;
    container.appendChild(toast);

    undoSnackbarTimer = setTimeout(() => {
        hideUndoSnackbar();
    }, 8000);
}

function hideUndoSnackbar() {
    if (undoSnackbarTimer) {
        clearTimeout(undoSnackbarTimer);
        undoSnackbarTimer = null;
    }
    const el = document.getElementById('undoSnackbar');
    if (el && el.parentElement) {
        el.parentElement.removeChild(el);
    }
}

// --- USB QR Scanner Keystroke Burst Listener ---
let scannerBurstBuffer = '';
let lastKeypressTime = 0;
const SCANNER_BURST_MAX_DELTA_MS = 65;
const SCANNER_MIN_BURST_CHARS = 3;

function setupUSBScannerListener() {
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            const now = Date.now();
            if (scannerBurstBuffer.length >= SCANNER_MIN_BURST_CHARS && (now - lastKeypressTime) < 260) {
                const scannedText = scannerBurstBuffer.trim();
                scannerBurstBuffer = '';
                e.preventDefault();
                e.stopPropagation();
                handleUSBBarcodeScanned(scannedText);
                return;
            }
            scannerBurstBuffer = '';
            return;
        }

        if (e.key && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
            const now = Date.now();
            if (now - lastKeypressTime > SCANNER_BURST_MAX_DELTA_MS) {
                scannerBurstBuffer = e.key;
            } else {
                scannerBurstBuffer += e.key;
            }
            lastKeypressTime = now;
        }
    }, true);
}

// =====================================================
// =====================================================
// Cloud-Synchronized QR Code Learning System
// (Database: Sasaki_Coating_MasterDB, Collection: firstKojoLearnedQR)
// =====================================================

async function fetchLearnedQRPatterns() {
    try {
        const res = await fetch(`${serverURL}/api/firstkojo/learned-qr`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data && data.success && Array.isArray(data.patterns)) {
            state.learnedQRPatterns = data.patterns;
            localStorage.setItem('firstkojo_learned_qr_patterns', JSON.stringify(data.patterns));
            console.log(`[QR Learning] Synced ${data.patterns.length} learned QR patterns from MongoDB.`);
        }
    } catch (err) {
        console.warn('[QR Learning] Failed to fetch patterns from MongoDB, relying on local storage cache:', err);
    }
}

function findLearnedPatternForKizai(kizai, rawBarcode) {
    if (!Array.isArray(state.learnedQRPatterns) || state.learnedQRPatterns.length === 0) return null;
    const cleanKizai = kizai ? String(kizai).trim().toUpperCase() : '';
    const cleanBarcode = rawBarcode ? String(rawBarcode).trim().toUpperCase() : '';

    if (cleanKizai) {
        // 1. Exact kizai match
        let match = state.learnedQRPatterns.find(p => p.kizai && String(p.kizai).trim().toUpperCase() === cleanKizai);
        if (match) return match;

        // 2. Contains match
        match = state.learnedQRPatterns.find(p => p.kizai && (cleanKizai.includes(String(p.kizai).trim().toUpperCase()) || String(p.kizai).trim().toUpperCase().includes(cleanKizai)));
        if (match) return match;

        // 3. Prefix match
        match = state.learnedQRPatterns.find(p => p.kizaiPrefix && cleanKizai.startsWith(String(p.kizaiPrefix).trim().toUpperCase()));
        if (match) return match;
    }

    if (cleanBarcode) {
        // 4. Barcode contains learned kizai or prefix
        let match = state.learnedQRPatterns.find(p => p.kizai && cleanBarcode.includes(String(p.kizai).trim().toUpperCase()));
        if (match) return match;
        match = state.learnedQRPatterns.find(p => p.kizaiPrefix && p.kizaiPrefix.length >= 3 && cleanBarcode.includes(String(p.kizaiPrefix).trim().toUpperCase()));
        if (match) return match;
    }

    return null;
}

function splitQRIntoTokens(barcode, delimiter) {
    if (!barcode) return [];
    const str = barcode.trim();
    if (delimiter === 'whitespace' || delimiter === ' ' || !delimiter) {
        if (str.includes(',') && !/\s{2,}/.test(str)) return str.split(',').map(s => s.trim());
        if (str.includes('\t')) return str.split('\t').map(s => s.trim());
        return str.split(/\s+/);
    }
    if (delimiter === ',' && !str.includes(',') && str.includes('\t')) {
        return str.split('\t').map(s => s.trim());
    }
    if (str.includes(delimiter)) {
        return str.split(delimiter).map(s => s.trim());
    }
    return str.split(/\s+/);
}

// -----------------------------------------------------
// Comprehensive Date Normalization & Candidate Detection
// (Supports all 18+ formats: yyyy/mm/dd, yyyy-mm-dd, yyyy.mm.dd, yyyy_mm_dd,
//  yyyymmdd, yy/mm/dd, yy-mm-dd, yy.mm.dd, yy_mm_dd, yymmdd,
//  yyyy/mmdd, yyyy-mmdd, yy/mmdd, yy-mmdd, yyyymm/dd, yyyymm-dd, yymm/dd, yymm-dd)
// -----------------------------------------------------
function normalizeDateStringToISO(str) {
    if (!str) return '';
    const trimmed = String(str).trim();
    if (!trimmed) return '';

    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

    function formatYMD(y, m, d) {
        let yNum = parseInt(y, 10);
        const mNum = parseInt(m, 10);
        const dNum = parseInt(d, 10);
        if (isNaN(mNum) || mNum < 1 || mNum > 12) return null;
        if (isNaN(dNum) || dNum < 1 || dNum > 31) return null;
        if (y.length === 2) {
            yNum = yNum >= 70 ? (1900 + yNum) : (2000 + yNum);
        } else if (yNum < 1970 || yNum > 2099) {
            return null;
        }
        return `${yNum}-${String(mNum).padStart(2, '0')}-${String(dNum).padStart(2, '0')}`;
    }

    let m;
    // 1. Two separators: YYYY/MM/DD, YY/MM/DD with /, -, ., _
    if ((m = trimmed.match(/^(\d{4}|\d{2})[/.\-_](\d{1,2})[/.\-_](\d{1,2})$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    // 2. Japanese format: YYYY年MM月DD日
    if ((m = trimmed.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日?$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    // 3. Single separator: year / mmdd -> 2026/0918, 2026-0918, 26/0918, 26-0918, 2026.0918, 2026_0918
    if ((m = trimmed.match(/^(\d{4}|\d{2})[/.\-_](\d{2})(\d{2})$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    // 4. Single separator: yyyymm / dd or yymm / dd -> 202609/18, 202609-18, 2609/18, 2609-18
    if ((m = trimmed.match(/^(\d{4})(\d{2})[/.\-_](\d{1,2})$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }
    if ((m = trimmed.match(/^(\d{2})(\d{2})[/.\-_](\d{1,2})$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    // 5. 8 digits compact: YYYYMMDD -> 20260918
    if ((m = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    // 6. 6 digits compact: YYMMDD -> 260918
    if ((m = trimmed.match(/^(\d{2})(\d{2})(\d{2})$/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    // 7. Embedded date inside string: e.g. "14002026/09/03" or "140020260918"
    if ((m = trimmed.match(/(20\d{2}|19\d{2})[/.\-_](\d{1,2})[/.\-_](\d{1,2})/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }
    if ((m = trimmed.match(/(20\d{2}|19\d{2})[/.\-_](\d{2})(\d{2})/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }
    if ((m = trimmed.match(/(20\d{2}|19\d{2})(\d{2})[/.\-_](\d{1,2})/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }
    if ((m = trimmed.match(/(20\d{2}|19\d{2})(\d{2})(\d{2})/))) {
        const res = formatYMD(m[1], m[2], m[3]);
        if (res) return res;
    }

    return trimmed;
}

function extractDateCandidatesFromToken(tokenStr) {
    if (!tokenStr) return [];
    const str = String(tokenStr);
    const candidates = [];

    function formatYMD(y, m, d) {
        let yNum = parseInt(y, 10);
        const mNum = parseInt(m, 10);
        const dNum = parseInt(d, 10);
        if (isNaN(mNum) || mNum < 1 || mNum > 12) return null;
        if (isNaN(dNum) || dNum < 1 || dNum > 31) return null;
        if (y.length === 2) {
            yNum = yNum >= 70 ? (1900 + yNum) : (2000 + yNum);
        } else if (yNum < 1970 || yNum > 2099) {
            return null;
        }
        return `${yNum}-${String(mNum).padStart(2, '0')}-${String(dNum).padStart(2, '0')}`;
    }

    const regexes = [
        /(20\d{2}|19\d{2})[/.\-_](\d{1,2})[/.\-_](\d{1,2})/g,
        /(20\d{2}|19\d{2})[/.\-_](\d{2})(\d{2})/g,
        /(20\d{2}|19\d{2})(\d{2})[/.\-_](\d{1,2})/g,
        /(20\d{2}|19\d{2})(\d{2})(\d{2})/g,
        /(?:^|[^0-9])(\d{2})[/.\-_](\d{1,2})[/.\-_](\d{1,2})/g,
        /(?:^|[^0-9])(\d{2})[/.\-_](\d{2})(\d{2})/g,
        /(?:^|[^0-9])(\d{2})(\d{2})[/.\-_](\d{1,2})/g,
        /(?:^|[^0-9])(\d{2})(\d{2})(\d{2})(?:$|[^0-9])/g
    ];

    const seen = new Set();
    regexes.forEach(rgx => {
        let match;
        while ((match = rgx.exec(str)) !== null) {
            let start = match.index;
            let raw = match[0];
            let y = match[1], m = match[2], d = match[3];
            if (raw.length > 0 && !/[0-9]/.test(raw[0])) {
                start += 1;
                raw = raw.slice(1);
            }
            if (raw.length > 0 && !/[0-9]/.test(raw[raw.length - 1])) {
                raw = raw.slice(0, -1);
            }
            const norm = formatYMD(y, m, d);
            const key = `${start}:${raw.length}`;
            if (norm && !seen.has(key)) {
                seen.add(key);
                candidates.push({
                    rawDate: raw,
                    normDate: norm,
                    start: start,
                    length: raw.length
                });
            }
        }
    });

    return candidates;
}

function findSubstringSliceInTokens(tokens, targetVal) {
    if (!tokens || !targetVal) return null;
    const cleanTarget = String(targetVal).trim();
    if (!cleanTarget) return null;

    // 1. Direct match
    for (let idx = 0; idx < tokens.length; idx++) {
        const tok = tokens[idx];
        const pos = tok.toUpperCase().indexOf(cleanTarget.toUpperCase());
        if (pos >= 0) {
            return {
                tokenIndex: idx,
                start: pos,
                length: cleanTarget.length,
                isDate: /^\d{4}-\d{2}-\d{2}$/.test(cleanTarget)
            };
        }
    }

    // 2. Date match
    const dateNormTarget = normalizeDateStringToISO(cleanTarget);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateNormTarget)) {
        for (let idx = 0; idx < tokens.length; idx++) {
            const dateCands = extractDateCandidatesFromToken(tokens[idx]);
            const found = dateCands.find(c => c.normDate === dateNormTarget);
            if (found) {
                return {
                    tokenIndex: idx,
                    start: found.start,
                    length: found.length,
                    isDate: true
                };
            }
        }
    }

    return null;
}

function parseBarcodeWithLearnedPattern(pattern, barcode) {
    if (!pattern || !barcode) return null;
    if (pattern.hasQR === false) return null;

    const tokens = splitQRIntoTokens(barcode, pattern.delimiter);
    if (!tokens || tokens.length === 0) return null;

    const mapping = pattern.mapping || {};
    let socho = '';
    let shiki = '0';
    let bicho = null;
    let hinban = '';
    let lotNo = '';

    if (mapping.sochoIndex !== null && mapping.sochoIndex !== undefined && tokens[mapping.sochoIndex] !== undefined) {
        const num = parseFloat(tokens[mapping.sochoIndex]);
        if (!isNaN(num)) socho = String(num);
    }

    if (mapping.shikiIndex !== null && mapping.shikiIndex !== undefined && tokens[mapping.shikiIndex] !== undefined) {
        const num = parseFloat(tokens[mapping.shikiIndex]);
        if (!isNaN(num)) shiki = String(num);
    }

    if (mapping.bichoIndex !== null && mapping.bichoIndex !== undefined && tokens[mapping.bichoIndex] !== undefined) {
        const num = parseFloat(tokens[mapping.bichoIndex]);
        if (!isNaN(num)) bicho = num;
    }

    if (mapping.hinbanIndex !== null && mapping.hinbanIndex !== undefined && tokens[mapping.hinbanIndex] !== undefined) {
        hinban = tokens[mapping.hinbanIndex];
    }

    // Support substring lotSlice (e.g. date extracted from 14002026/09/03)
    if (mapping.lotSlice && tokens[mapping.lotSlice.tokenIndex] !== undefined) {
        const fullTok = tokens[mapping.lotSlice.tokenIndex];
        const sliced = fullTok.substring(mapping.lotSlice.start, mapping.lotSlice.start + mapping.lotSlice.length);
        lotNo = normalizeDateStringToISO(sliced);
    } else if (mapping.lotIndex !== null && mapping.lotIndex !== undefined && tokens[mapping.lotIndex] !== undefined) {
        lotNo = normalizeDateStringToISO(tokens[mapping.lotIndex]);
    }

    if (bicho !== null && !isNaN(bicho)) {
        return { socho, shiki, bicho, hinban, lotNo, isLearned: true };
    }
    if (hinban || lotNo || socho || shiki) {
        return { socho, shiki, bicho: bicho !== null ? bicho : '', hinban, lotNo, isLearned: true };
    }
    return null;
}

function parseBarcodeHeuristics(barcode) {
    let sochoVal = '';
    let shikiVal = '0';
    let bichoVal = null;
    let hinbanVal = '';
    let lotVal = '';
    let matched = false;

    // Pattern 1: Labels with Japanese headers (e.g. 総長: 42.1 / S引: 0.35 / 実長/純長/美長: 41.5)
    const sochoMatch = barcode.match(/総長\s*[:：=]?\s*([0-9.]+)/i);
    const shikiMatch = barcode.match(/S引[長]?\s*[:：=]?\s*([0-9.]+)/i);
    const bichoMatch = barcode.match(/(?:実長|純長|美長)\s*[:：=]?\s*([0-9.]+)/i);
    const hinbanMatch = barcode.match(/(?:品番|基材|型番)\s*[:：=]?\s*([A-Za-z0-9\-_/*]+)/i);
    const lotMatch = barcode.match(/(?:ロット|LOT|LotNo|ロット番号)\s*[:：=]?\s*([A-Za-z0-9\-_/]+)/i);

    if (sochoMatch) { sochoVal = sochoMatch[1]; matched = true; }
    if (shikiMatch) { shikiVal = shikiMatch[1]; matched = true; }
    if (bichoMatch) { bichoVal = parseFloat(bichoMatch[1]); matched = true; }
    if (hinbanMatch) { hinbanVal = hinbanMatch[1].trim(); }
    if (lotMatch) { lotVal = lotMatch[1].trim(); }


    // Pattern 2: Multi-space, comma, tab, or semicolon separated format
    if (!matched) {
        let parts = [];
        if (barcode.includes(',')) parts = barcode.split(',').map(s => s.trim());
        else if (barcode.includes('\t')) parts = barcode.split('\t').map(s => s.trim());
        else if (barcode.includes(';')) parts = barcode.split(';').map(s => s.trim());
        else if (/\s{2,}/.test(barcode)) parts = barcode.trim().split(/\s+/);
        else if (barcode.includes(' ')) parts = barcode.trim().split(/\s+/);

        if (parts.length > 1) {
            const decimalNumbers = [];
            const nonNumbers = [];

            parts.forEach((p, idx) => {
                const n = parseFloat(p);
                // Numbers that look like lengths (e.g. 42.1, 0.4, 41.5)
                if (!isNaN(n) && (p.includes('.') || (n >= 5 && n <= 500 && !/^\d{4}$/.test(p)))) {
                    decimalNumbers.push({ str: p, num: n, idx });
                } else if (isNaN(n) || /^[A-Za-z]/.test(p) || p.includes('/') || p.includes('-')) {
                    nonNumbers.push({ str: p, idx });
                }
            });

            if (decimalNumbers.length >= 3) {
                sochoVal = String(decimalNumbers[0].str);
                shikiVal = String(decimalNumbers[1].str);
                bichoVal = decimalNumbers[2].num;
                matched = true;
            } else if (decimalNumbers.length === 2) {
                sochoVal = String(decimalNumbers[0].str);
                shikiVal = String(decimalNumbers[1].str);
                bichoVal = Math.max(0, parseFloat((decimalNumbers[0].num - decimalNumbers[1].num).toFixed(2)));
                matched = true;
            } else if (decimalNumbers.length === 1) {
                bichoVal = decimalNumbers[0].num;
                matched = true;
            }

            // Identify potential lot and hinban candidates
            nonNumbers.forEach(item => {
                const s = item.str;
                if ((s.includes('/') || s.includes('-') || /^\d{6,}$/.test(s)) && !lotVal) {
                    lotVal = s;
                } else if (/^[A-Za-z0-9\-_]{4,}$/.test(s) && !hinbanVal) {
                    hinbanVal = s;
                }
            });
        }
    }

    // Pattern 3: Standalone single number
    if (!matched) {
        const singleNum = parseFloat(barcode.trim());
        if (!isNaN(singleNum) && singleNum > 0) {
            bichoVal = singleNum;
            matched = true;
        }
    }

    if (lotVal) {
        lotVal = normalizeDateStringToISO(lotVal);
    }

    return {
        socho: sochoVal,
        shiki: shikiVal,
        bicho: bichoVal,
        hinban: hinbanVal,
        lotNo: lotVal,
        matched
    };
}

function checkLearnQRBannerEligibility() {
    const banner = document.getElementById('feedLearnQRBanner');
    if (!banner) return;
    if (state.currentModalRawQR && state.currentModalRawQR.trim().length > 0) {
        banner.style.display = 'block';
        const snippet = document.getElementById('feedLearnQRSnippet');
        if (snippet) {
            snippet.textContent = state.currentModalRawQR.slice(0, 100) + (state.currentModalRawQR.length > 100 ? '...' : '');
        }
    } else {
        banner.style.display = 'none';
    }
}

let currentPickerTargetField = null;

function detectQRDelimiter(rawQR) {
    if (!rawQR) return 'whitespace';
    if (rawQR.includes(',')) return ',';
    if (rawQR.includes('\t')) return '\t';
    if (rawQR.includes(';')) return ';';
    if (rawQR.includes('|')) return '|';
    if (/\s{2,}/.test(rawQR)) return 'whitespace';
    if (rawQR.includes(' ')) return 'whitespace';
    return 'whitespace';
}

function openFieldPickerModal(fieldKey) {
    currentPickerTargetField = fieldKey;
    const rawQR = (state.currentModalRawQR || document.getElementById('feedRawQRInput')?.value || '').trim();
    const delimiter = detectQRDelimiter(rawQR);
    const tokens = splitQRIntoTokens(rawQR, delimiter);

    // If no QR was scanned or no tokens exist, open manual entry directly
    if (tokens.length === 0) {
        handleValuePickerManualEntry();
        return;
    }

    const titleEl = document.getElementById('feedValuePickerTitle');
    const subEl = document.getElementById('feedValuePickerSubtitle');
    const listEl = document.getElementById('feedValuePickerTokensList');
    const modalEl = document.getElementById('feedValuePickerModal');

    const fieldLabels = {
        hinban: _t('fk_label_hinban_code') || '品番 / 基材コード',
        lot: _t('fk_label_lot_date') || 'メーカーロット / 日付',
        socho: _t('fk_label_socho') || '総長 (m)',
        shiki: _t('fk_label_shiki') || 'S引き長 (m)',
        bicho: _t('fk_label_bicho') || '美長 / 実長 (m)'
    };

    const label = fieldLabels[fieldKey] || (_t('fk_picker_target_item') || '項目');
    const selectSuffix = _t('fk_picker_target_select') || 'を選択';
    if (titleEl) titleEl.textContent = `${label} ${selectSuffix}`.trim();
    if (subEl) {
        const subTemplate = _t('fk_picker_detected_sub') || 'QRコードから検出された値（全 {count} 件）\n※長押しまたは「分割」で一部を取り出せます';
        subEl.textContent = subTemplate.replace('{count}', tokens.length);
    }

    const manualBtn = document.getElementById('feedValuePickerManualBtn');
    if (manualBtn) {
        if (fieldKey === 'lot') {
            manualBtn.textContent = (_t('fk_btn_open_date_picker') || '日付ピッカーを開く');
        } else if (fieldKey === 'socho' || fieldKey === 'shiki' || fieldKey === 'bicho') {
            manualBtn.textContent = '🔢 ' + (_t('fk_btn_keypad_input_entry') || 'テンキーで手動入力');
        } else {
            manualBtn.textContent = '⌨️ ' + (_t('fk_btn_manual_input_entry') || '手動で入力する');
        }
    }

    // Determine current value to highlight
    let currentVal = '';
    if (fieldKey === 'hinban') currentVal = state.currentModalHinban;
    else if (fieldKey === 'lot') currentVal = state.currentModalLotNo;
    else if (fieldKey === 'socho') currentVal = state.currentModalSocho;
    else if (fieldKey === 'shiki') currentVal = state.currentModalShiki;
    else if (fieldKey === 'bicho') currentVal = state.currentModalBicho;

    currentVal = (currentVal !== undefined && currentVal !== null) ? String(currentVal).trim() : '';

    if (listEl) {
        listEl.innerHTML = '';
        tokens.forEach((tok, idx) => {
            const rowDiv = document.createElement('div');
            rowDiv.setAttribute('role', 'button');
            rowDiv.setAttribute('tabindex', '0');
            rowDiv.className = 'feed-token-choice-btn';
            rowDiv.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; user-select: none; -webkit-user-select: none; font-family: inherit;';

            // Check if selected
            const isSelected = (currentVal !== '' && (currentVal === tok || (fieldKey === 'lot' && normalizeDateStringToISO(tok) === currentVal)));
            if (isSelected) rowDiv.classList.add('is-selected');

            // Left side: Index badge + Token text (with smart preview for date)
            const leftDiv = document.createElement('div');
            leftDiv.style.cssText = 'display: flex; align-items: center; gap: 10px; overflow: hidden; flex: 1; pointer-events: none;';

            const badge = document.createElement('span');
            badge.className = 'feed-token-index-badge';
            badge.textContent = `#${idx + 1}`;

            const textWrap = document.createElement('div');
            textWrap.style.cssText = 'display: flex; flex-direction: column; overflow: hidden;';

            const textSpan = document.createElement('span');
            textSpan.style.cssText = 'font-size: 1.05rem; font-weight: 700; word-break: break-all; font-family: inherit;';
            textSpan.textContent = tok;
            textWrap.appendChild(textSpan);

            // If this is lot selection and token contains a date, show subtle preview
            if (fieldKey === 'lot') {
                const norm = normalizeDateStringToISO(tok);
                if (/^\d{4}-\d{2}-\d{2}$/.test(norm) && norm !== tok) {
                    const normSpan = document.createElement('span');
                    normSpan.style.cssText = 'font-size: 0.72rem; color: #047857; font-weight: 700; margin-top: 1px; font-family: inherit;';
                    normSpan.textContent = `変換後: ${norm}`;
                    textWrap.appendChild(normSpan);
                }
            }

            leftDiv.appendChild(badge);
            leftDiv.appendChild(textWrap);
            rowDiv.appendChild(leftDiv);

            // Right side: Selected badge + Split button
            const rightDiv = document.createElement('div');
            rightDiv.style.cssText = 'display: flex; align-items: center; gap: 8px; flex-shrink: 0;';

            if (isSelected) {
                const selTag = document.createElement('span');
                selTag.style.cssText = 'font-size: 0.75rem; background: var(--blue); color: #fff; padding: 2px 8px; border-radius: 9999px; font-weight: 700; white-space: nowrap; font-family: inherit;';
                selTag.textContent = '選択中';
                rightDiv.appendChild(selTag);
            }

            // Dedicated Split Button (clean, no emoji)
            const splitBtn = document.createElement('button');
            splitBtn.type = 'button';
            splitBtn.className = 'feed-token-split-btn';
            splitBtn.title = '文字列の一部を切り取って抽出';
            splitBtn.textContent = '分割';
            splitBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openTokenSplitModal(tok, idx, fieldKey);
            });
            rightDiv.appendChild(splitBtn);

            rowDiv.appendChild(rightDiv);

            // Setup Long-press (hold 450ms)
            let pressTimer = null;
            let isLongPress = false;
            let startX = 0, startY = 0;

            const startPress = (e) => {
                isLongPress = false;
                if (e.touches && e.touches[0]) {
                    startX = e.touches[0].clientX;
                    startY = e.touches[0].clientY;
                }
                pressTimer = setTimeout(() => {
                    isLongPress = true;
                    if (navigator.vibrate) navigator.vibrate(50);
                    rowDiv.style.transform = 'scale(0.97)';
                    setTimeout(() => { rowDiv.style.transform = ''; }, 150);
                    openTokenSplitModal(tok, idx, fieldKey);
                }, 450);
            };

            const cancelPress = () => {
                if (pressTimer) {
                    clearTimeout(pressTimer);
                    pressTimer = null;
                }
            };

            const checkMove = (e) => {
                if (e.touches && e.touches[0]) {
                    const diffX = Math.abs(e.touches[0].clientX - startX);
                    const diffY = Math.abs(e.touches[0].clientY - startY);
                    if (diffX > 10 || diffY > 10) {
                        cancelPress();
                    }
                }
            };

            rowDiv.addEventListener('touchstart', startPress, { passive: true });
            rowDiv.addEventListener('touchmove', checkMove, { passive: true });
            rowDiv.addEventListener('touchend', cancelPress, { passive: true });
            rowDiv.addEventListener('touchcancel', cancelPress, { passive: true });

            rowDiv.addEventListener('mousedown', startPress);
            rowDiv.addEventListener('mouseup', cancelPress);
            rowDiv.addEventListener('mouseleave', cancelPress);

            rowDiv.addEventListener('click', () => {
                if (isLongPress) {
                    isLongPress = false;
                    return;
                }
                selectFieldTokenValue(fieldKey, tok);
            });

            listEl.appendChild(rowDiv);
        });
    }

    if (modalEl) {
        modalEl.classList.add('open');
        modalEl.style.display = 'flex';
    }
}

function closeFeedValuePickerModal() {
    const modalEl = document.getElementById('feedValuePickerModal');
    if (modalEl) {
        modalEl.classList.remove('open');
        modalEl.style.display = 'none';
    }
    currentPickerTargetField = null;
}

// -----------------------------------------------------
// Token Substring / Split Modal Controllers
// -----------------------------------------------------
let currentSplitContext = {
    originalToken: '',
    tokenIndex: -1,
    fieldKey: '',
    startIndex: 0,
    length: 1,
    extractedValue: '',
    convertedValue: '',
    anchorCharIdx: null
};

function openTokenSplitModal(tokenStr, tokenIndex, fieldKey) {
    if (!tokenStr) return;
    const cleanToken = String(tokenStr);

    currentSplitContext = {
        originalToken: cleanToken,
        tokenIndex: tokenIndex,
        fieldKey: fieldKey,
        startIndex: 0,
        length: cleanToken.length,
        extractedValue: cleanToken,
        convertedValue: cleanToken,
        anchorCharIdx: null
    };

    const modalEl = document.getElementById('qrTokenSplitModal');
    const titleEl = document.getElementById('splitModalTitle');
    const badgeEl = document.getElementById('splitModalTokenBadge');
    const origEl = document.getElementById('splitModalOriginalToken');
    const suggestionsListEl = document.getElementById('splitModalSuggestionsList');
    const charBoxesEl = document.getElementById('splitModalCharBoxes');
    const startInput = document.getElementById('splitStartIndex');
    const lenInput = document.getElementById('splitLength');

    const fieldLabels = {
        hinban: '品番 / 基材コード',
        lot: 'メーカーロット / 日付',
        socho: '総長 (m)',
        shiki: 'S引き長 (m)',
        bicho: '美長 / 実長 (m)'
    };
    const label = fieldLabels[fieldKey] || '項目';
    if (titleEl) titleEl.textContent = `${label} の一部を抽出`;
    if (badgeEl) badgeEl.textContent = `#${tokenIndex + 1}`;
    if (origEl) origEl.textContent = cleanToken;

    // 1. Generate Smart Suggestions (All 18+ Date Formats & Numbers)
    const suggestions = [];
    const dateCands = extractDateCandidatesFromToken(cleanToken);

    dateCands.forEach(cand => {
        suggestions.push({
            label: `日付: ${cand.normDate}`,
            start: cand.start,
            length: cand.length,
            isDate: true,
            priority: 1
        });

        // Portion before date (e.g. 1400 in 14002026/09/03)
        if (cand.start > 0) {
            const prefixVal = cleanToken.substring(0, cand.start);
            const isNum = !isNaN(parseFloat(prefixVal));
            suggestions.push({
                label: `${isNum ? '幅/数値' : '前部'}: ${prefixVal}`,
                start: 0,
                length: cand.start,
                isDate: false,
                priority: 2
            });
        }

        // Portion after date
        const afterIdx = cand.start + cand.length;
        if (afterIdx < cleanToken.length) {
            const suffixVal = cleanToken.substring(afterIdx);
            suggestions.push({
                label: `後部: ${suffixVal}`,
                start: afterIdx,
                length: suffixVal.length,
                isDate: false,
                priority: 3
            });
        }
    });

    // Populate suggestions chips
    if (suggestionsListEl) {
        suggestionsListEl.innerHTML = '';
        if (suggestions.length === 0) {
            const emptySpan = document.createElement('span');
            emptySpan.style.cssText = 'font-size: 0.78rem; color: var(--text-muted); font-style: italic; font-family: inherit;';
            emptySpan.textContent = '自動検出候補はありません。下の文字一覧から範囲を選択してください。';
            suggestionsListEl.appendChild(emptySpan);
        } else {
            suggestions.forEach(sug => {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'feed-split-chip';
                chip.textContent = sug.label;
                chip.addEventListener('click', () => {
                    applySplitRange(sug.start, sug.length);
                });
                suggestionsListEl.appendChild(chip);
            });
        }
    }

    // Default Selection:
    // If fieldKey is 'lot' and a date suggestion exists, pre-select the date!
    const dateSug = suggestions.find(s => s.isDate);
    if (fieldKey === 'lot' && dateSug) {
        currentSplitContext.startIndex = dateSug.start;
        currentSplitContext.length = dateSug.length;
    } else {
        currentSplitContext.startIndex = 0;
        currentSplitContext.length = cleanToken.length;
    }

    // Build Interactive Character Boxes
    if (charBoxesEl) {
        charBoxesEl.innerHTML = '';
        for (let i = 0; i < cleanToken.length; i++) {
            const charBox = document.createElement('div');
            charBox.className = 'feed-split-char-box';
            charBox.setAttribute('data-char-idx', String(i));

            const idxSpan = document.createElement('span');
            idxSpan.className = 'char-idx';
            idxSpan.textContent = String(i);

            const letterSpan = document.createElement('span');
            letterSpan.className = 'char-letter';
            letterSpan.textContent = cleanToken[i];

            charBox.appendChild(idxSpan);
            charBox.appendChild(letterSpan);

            charBox.addEventListener('click', () => {
                onSplitCharBoxClick(i);
            });

            charBoxesEl.appendChild(charBox);
        }
    }

    if (startInput) startInput.value = currentSplitContext.startIndex;
    if (lenInput) lenInput.value = currentSplitContext.length;

    updateSplitModalVisuals();
    updateSplitModalPreview();

    if (modalEl) {
        modalEl.classList.add('open');
        modalEl.style.display = 'flex';
    }
}

function closeTokenSplitModal() {
    const modalEl = document.getElementById('qrTokenSplitModal');
    if (modalEl) {
        modalEl.classList.remove('open');
        modalEl.style.display = 'none';
    }
}

function onSplitCharBoxClick(charIdx) {
    if (currentSplitContext.anchorCharIdx === null) {
        // First click: anchor start
        currentSplitContext.anchorCharIdx = charIdx;
        currentSplitContext.startIndex = charIdx;
        currentSplitContext.length = 1;
    } else {
        // Second click: range between anchor and clicked
        const start = Math.min(currentSplitContext.anchorCharIdx, charIdx);
        const end = Math.max(currentSplitContext.anchorCharIdx, charIdx);
        currentSplitContext.startIndex = start;
        currentSplitContext.length = (end - start) + 1;
        currentSplitContext.anchorCharIdx = null;
    }

    const startInput = document.getElementById('splitStartIndex');
    const lenInput = document.getElementById('splitLength');
    if (startInput) startInput.value = currentSplitContext.startIndex;
    if (lenInput) lenInput.value = currentSplitContext.length;

    updateSplitModalVisuals();
    updateSplitModalPreview();
}

function applySplitRange(start, length) {
    const totalLen = currentSplitContext.originalToken.length;
    const clampedStart = Math.max(0, Math.min(totalLen - 1, start));
    const clampedLen = Math.max(1, Math.min(totalLen - clampedStart, length));

    currentSplitContext.startIndex = clampedStart;
    currentSplitContext.length = clampedLen;
    currentSplitContext.anchorCharIdx = null;

    const startInput = document.getElementById('splitStartIndex');
    const lenInput = document.getElementById('splitLength');
    if (startInput) startInput.value = clampedStart;
    if (lenInput) lenInput.value = clampedLen;

    updateSplitModalVisuals();
    updateSplitModalPreview();
}

function adjustSplitRange(type, delta) {
    if (type === 'start') {
        const newStart = currentSplitContext.startIndex + delta;
        applySplitRange(newStart, currentSplitContext.length);
    } else if (type === 'len') {
        const newLen = currentSplitContext.length + delta;
        applySplitRange(currentSplitContext.startIndex, newLen);
    }
}

function onSplitRangeInputChange() {
    const startInput = document.getElementById('splitStartIndex');
    const lenInput = document.getElementById('splitLength');
    const s = parseInt(startInput?.value, 10) || 0;
    const l = parseInt(lenInput?.value, 10) || 1;
    applySplitRange(s, l);
}

function updateSplitModalVisuals() {
    const boxes = document.querySelectorAll('#splitModalCharBoxes .feed-split-char-box');
    const start = currentSplitContext.startIndex;
    const end = start + currentSplitContext.length - 1;

    boxes.forEach((box, i) => {
        if (i >= start && i <= end) {
            box.classList.add('in-range');
        } else {
            box.classList.remove('in-range');
        }
    });
}

function updateSplitModalPreview() {
    const str = currentSplitContext.originalToken;
    const start = currentSplitContext.startIndex;
    const len = currentSplitContext.length;
    const rawSlice = str.substring(start, start + len);
    currentSplitContext.extractedValue = rawSlice;

    // Automatic Date Conversion to YYYY-MM-DD
    let converted = rawSlice;
    let isDateConverted = false;

    if (currentSplitContext.fieldKey === 'lot' || /(20\d{2}|19\d{2})[./-]?\d{2}[./-]?\d{2}/.test(rawSlice)) {
        const norm = normalizeDateStringToISO(rawSlice);
        if (/^\d{4}-\d{2}-\d{2}$/.test(norm)) {
            converted = norm;
            isDateConverted = true;
        }
    }

    currentSplitContext.convertedValue = converted;

    const previewEl = document.getElementById('splitModalPreviewText');
    const noticeEl = document.getElementById('splitModalDateNotice');

    if (previewEl) {
        previewEl.textContent = converted || '(未選択)';
    }

    if (noticeEl) {
        if (isDateConverted) {
            noticeEl.style.display = 'block';
            noticeEl.textContent = `日付形式 (${converted}) に自動変換されます`;
        } else {
            noticeEl.style.display = 'none';
        }
    }
}

function confirmTokenSplitSelection() {
    if (!currentSplitContext.fieldKey) return;

    let finalVal = currentSplitContext.convertedValue || currentSplitContext.extractedValue;
    if (currentSplitContext.fieldKey === 'lot') {
        finalVal = normalizeDateStringToISO(finalVal);
    }

    // Save custom slice rule
    if (!state.currentModalCustomSlices) state.currentModalCustomSlices = {};
    state.currentModalCustomSlices[currentSplitContext.fieldKey] = {
        tokenIndex: currentSplitContext.tokenIndex,
        start: currentSplitContext.startIndex,
        length: currentSplitContext.length,
        isDate: (currentSplitContext.fieldKey === 'lot' || /^\d{4}-\d{2}-\d{2}$/.test(finalVal))
    };

    closeTokenSplitModal();
    selectFieldTokenValue(currentSplitContext.fieldKey, finalVal);
}

function selectFieldTokenValue(fieldKey, tokenVal) {
    if (fieldKey === 'hinban') {
        state.currentModalHinban = tokenVal;
    } else if (fieldKey === 'lot') {
        // Auto-convert to YYYY-MM-DD on the input box
        state.currentModalLotNo = normalizeDateStringToISO(tokenVal);
    } else if (fieldKey === 'socho') {
        state.currentModalSocho = tokenVal;
    } else if (fieldKey === 'shiki') {
        state.currentModalShiki = tokenVal || '0';
    } else if (fieldKey === 'bicho') {
        state.currentModalBicho = tokenVal;
    }

    updateManualDisplays();
    saveCurrentModalManualEdits();
    checkLearnQRBannerEligibility();
    closeFeedValuePickerModal();

    const fieldLabels = {
        hinban: '品番',
        lot: 'ロット',
        socho: '総長',
        shiki: 'S引き長',
        bicho: '美長'
    };
    const displayVal = (fieldKey === 'lot') ? state.currentModalLotNo : tokenVal;
    showToast(`${fieldLabels[fieldKey] || '項目'} を「${displayVal}」に設定しました`, 'info', 1800);
}

function handleValuePickerManualEntry() {
    const target = currentPickerTargetField;
    closeFeedValuePickerModal();

    if (target === 'hinban') {
        const current = state.currentModalHinban || '';
        const promptMsg = _t('fk_prompt_enter_hinban') || '品番 / 基材コードを手動入力してください:';
        const newVal = prompt(promptMsg, current);
        if (newVal !== null) {
            state.currentModalHinban = newVal.trim();
            updateManualDisplays();
            saveCurrentModalManualEdits();
            checkLearnQRBannerEligibility();
        }
    } else if (target === 'lot') {
        openLotDatePickerModal();
    } else if (target === 'socho' || target === 'shiki' || target === 'bicho') {
        openMaterialKeypad(target);
    }
}

function promptEditManualHinban() {
    openFieldPickerModal('hinban');
}

function promptEditManualLot() {
    openFieldPickerModal('lot');
}

// -----------------------------------------------------
// Touch Date Picker Modal Controllers for Maker Lot / Date
// -----------------------------------------------------
function formatDateToYYYYMMDD(d) {
    if (!d || isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function openLotDatePickerModal(initialDate) {
    const modalEl = document.getElementById('lotDatePickerModal');
    const input = document.getElementById('lotModalDatePickerInput');
    if (!modalEl || !input) return;

    let dateToSet = '';
    const rawVal = initialDate || state.currentModalLotNo || '';
    if (rawVal) {
        const norm = normalizeDateStringToISO(rawVal);
        if (/^\d{4}-\d{2}-\d{2}$/.test(norm)) {
            dateToSet = norm;
        }
    }
    if (!dateToSet) {
        dateToSet = formatDateToYYYYMMDD(new Date());
    }

    input.value = dateToSet;

    modalEl.classList.add('open');
    modalEl.style.display = 'flex';

    // Auto-focus and attempt to show native wheel/calendar picker on supported browsers
    setTimeout(() => {
        try {
            if (typeof input.showPicker === 'function') {
                input.showPicker();
            } else {
                input.focus();
            }
        } catch (_) {
            // showPicker may require direct activation in some browsers; fallback gracefully
        }
    }, 120);
}

function closeLotDatePickerModal() {
    const modalEl = document.getElementById('lotDatePickerModal');
    if (modalEl) {
        modalEl.classList.remove('open');
        modalEl.style.display = 'none';
    }
}

function confirmLotDatePicker() {
    const input = document.getElementById('lotModalDatePickerInput');
    const selectedDate = input ? input.value : '';
    if (!selectedDate) {
        alert(_t('fk_lot_date_picker_title') || '日付を選択してください');
        return;
    }

    const normalizedDate = normalizeDateStringToISO(selectedDate);
    state.currentModalLotNo = normalizedDate;
    updateManualDisplays();
    saveCurrentModalManualEdits();
    checkLearnQRBannerEligibility();

    closeLotDatePickerModal();
    closeFeedValuePickerModal();

    const toastMsg = (_t('fk_lot_date_set_toast') || 'メーカーロット / 日付を「{date}」に設定しました').replace('{date}', normalizedDate);
    showToast(toastMsg, 'info', 1800);
}

function fallbackManualLotPrompt() {
    closeLotDatePickerModal();
    const current = state.currentModalLotNo || '';
    const promptMsg = _t('fk_prompt_enter_lot') || 'メーカーロット / 日付を手動入力してください (例: 2026-09-18):';
    const newVal = prompt(promptMsg, current);
    if (newVal !== null) {
        state.currentModalLotNo = normalizeDateStringToISO(newVal.trim());
        updateManualDisplays();
        saveCurrentModalManualEdits();
        checkLearnQRBannerEligibility();
    }
}

async function learnQRFromCurrentInputs() {
    const rawQR = (state.currentModalRawQR || document.getElementById('feedRawQRInput')?.value || '').trim();
    if (!rawQR) {
        alert('学習用のQRコードがまだスキャンされていません。\nバーコードリーダーでQRをスキャンしてから学習ボタンを押してください。');
        return;
    }

    const kizai = (state.currentModalHinban ||
        state.currentModalRollContext?.item?.kizai ||
        state.currentModalRollContext?.group?.kizai ||
        state.currentModalRollContext?.item?.hinban ||
        '').trim();

    if (!kizai) {
        alert('基材コードまたは品番が見つかりません。品番欄を入力してください。');
        return;
    }

    const delimiter = detectQRDelimiter(rawQR);
    const tokens = splitQRIntoTokens(rawQR, delimiter);

    const bichoVal = parseFloat(state.currentModalBicho);
    const sochoVal = parseFloat(state.currentModalSocho);
    const shikiVal = parseFloat(state.currentModalShiki);
    const hinbanVal = (state.currentModalHinban || '').trim().toUpperCase();
    const lotVal = (state.currentModalLotNo || '').trim().toUpperCase();

    let bichoIndex = null;
    let sochoIndex = null;
    let shikiIndex = null;
    let hinbanIndex = null;
    let lotIndex = null;

    // Check custom substring slices (or auto-detect if lot is a slice of a token)
    let lotSlice = state.currentModalCustomSlices?.lot || null;
    if (!lotSlice && lotVal) {
        lotSlice = findSubstringSliceInTokens(tokens, state.currentModalLotNo || lotVal);
    }
    if (lotSlice) {
        lotIndex = lotSlice.tokenIndex;
    }

    // Pass 1: Exact matches
    tokens.forEach((tok, idx) => {
        const upper = tok.toUpperCase();
        const num = parseFloat(tok);

        if (hinbanVal && upper === hinbanVal && hinbanIndex === null) {
            hinbanIndex = idx;
        }
        if (lotVal && upper === lotVal && lotIndex === null) {
            lotIndex = idx;
        }

        // Check number matches
        if (!isNaN(num)) {
            if (!isNaN(bichoVal) && Math.abs(num - bichoVal) < 0.001 && bichoIndex === null) {
                bichoIndex = idx;
            } else if (!isNaN(sochoVal) && Math.abs(num - sochoVal) < 0.001 && sochoIndex === null) {
                sochoIndex = idx;
            } else if (!isNaN(shikiVal) && Math.abs(num - shikiVal) < 0.001 && shikiIndex === null) {
                shikiIndex = idx;
            }
        }
    });

    // Pass 2: Partial matches for text if still null
    tokens.forEach((tok, idx) => {
        const upper = tok.toUpperCase();
        if (idx !== hinbanIndex && idx !== lotIndex && idx !== bichoIndex && idx !== sochoIndex && idx !== shikiIndex) {
            if (hinbanVal && hinbanIndex === null && (upper.includes(hinbanVal) || hinbanVal.includes(upper))) {
                hinbanIndex = idx;
            }
            if (lotVal && lotIndex === null && (upper.includes(lotVal) || lotVal.includes(upper))) {
                lotIndex = idx;
            }
        }
    });

    if (bichoIndex === null && (isNaN(bichoVal) || bichoVal <= 0)) {
        alert('美長 / 実長（必須）が正しく入力されていません。美長欄に数値を入力してください。');
        return;
    }

    const prefix = kizai.split(/[-_ /]/)[0] || kizai.slice(0, 5);

    const payload = {
        kizai: kizai,
        kizaiPrefix: prefix,
        supplier: '',
        sampleRawQR: rawQR,
        patternType: 'delimited',
        delimiter: delimiter,
        fieldsPresent: {
            hasSocho: sochoIndex !== null,
            hasShiki: shikiIndex !== null,
            hasBicho: bichoIndex !== null,
            hasHinban: hinbanIndex !== null,
            hasLot: (lotIndex !== null || lotSlice !== null)
        },
        mapping: {
            hinbanIndex,
            lotIndex,
            lotSlice,
            sochoIndex,
            shikiIndex,
            bichoIndex
        },
        hasQR: true,
        learnedBy: state.workerName || '作業者',
        updatedAt: new Date().toISOString()
    };

    try {
        const res = await fetch(`${serverURL}/api/firstkojo/learned-qr`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const result = await res.json();
        if (result && result.success) {
            const pData = result.pattern || payload;
            const existingIdx = state.learnedQRPatterns.findIndex(p => p.kizai && p.kizai.toUpperCase() === kizai.toUpperCase());
            if (existingIdx >= 0) {
                state.learnedQRPatterns[existingIdx] = pData;
            } else {
                state.learnedQRPatterns.unshift(pData);
            }
            localStorage.setItem('firstkojo_learned_qr_patterns', JSON.stringify(state.learnedQRPatterns));

            const banner = document.getElementById('feedLearnQRBanner');
            if (banner) banner.style.display = 'none';

            const proceedBtn = document.getElementById('btnManualProceedPhoto');
            if (proceedBtn) proceedBtn.textContent = '確認して写真撮影へ進む →';

            showToast(`「${kizai}」のQR形式を学習しました。全端末に即時共有されました。`, 'success', 3500);
        } else {
            alert('学習の保存に失敗しました: ' + (result?.message || 'Server error'));
        }
    } catch (err) {
        console.error('Failed to post learned QR pattern:', err);
        alert('サーバー通信エラー: 学習の保存に失敗しました。');
    }
}

async function markCurrentMaterialAsNoQR() {
    const kizai = (state.currentModalHinban ||
        state.currentModalRollContext?.item?.kizai ||
        state.currentModalRollContext?.group?.kizai ||
        state.currentModalRollContext?.item?.hinban ||
        '').trim();

    if (!kizai) {
        alert('基材コードが見つかりません。');
        return;
    }

    const ok = confirm(`「${kizai}」はQRコード無しとして登録しますか？\n登録すると、次回から全端末で手動入力画面が直接開きます。`);
    if (!ok) return;

    const prefix = kizai.split(/[-_ /]/)[0] || kizai.slice(0, 5);
    const payload = {
        kizai: kizai,
        kizaiPrefix: prefix,
        hasQR: false,
        sampleRawQR: '',
        fieldsPresent: { hasSocho: false, hasShiki: false, hasBicho: true, hasHinban: true, hasLot: true },
        mapping: {},
        learnedBy: state.workerName || '作業者',
        updatedAt: new Date().toISOString()
    };

    try {
        const res = await fetch(`${serverURL}/api/firstkojo/learned-qr`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const result = await res.json();
        if (result && result.success) {
            const pData = result.pattern || payload;
            const existingIdx = state.learnedQRPatterns.findIndex(p => p.kizai && p.kizai.toUpperCase() === kizai.toUpperCase());
            if (existingIdx >= 0) {
                state.learnedQRPatterns[existingIdx] = pData;
            } else {
                state.learnedQRPatterns.unshift(pData);
            }
            localStorage.setItem('firstkojo_learned_qr_patterns', JSON.stringify(state.learnedQRPatterns));
            showToast(`✓ 「${kizai}」をQRなし基材として登録しました（全端末共有）`, 'success', 3000);
        } else {
            alert('登録に失敗しました: ' + (result?.message || 'Server error'));
        }
    } catch (err) {
        console.error('Failed to register no-QR material:', err);
        alert('サーバー通信エラー: 登録に失敗しました。');
    }
}

function handleUSBBarcodeScanned(barcode) {
    console.log('⚡ USB Barcode Burst Detected:', barcode);

    const headerPill = document.getElementById('scannerHeaderStatus');
    if (headerPill) {
        headerPill.textContent = `✓ スキャン: ${barcode.slice(0, 16)}`;
        headerPill.style.background = '#FEF3C7';
        headerPill.style.borderColor = '#FDE68A';
        headerPill.style.color = '#92400E';
        setTimeout(() => {
            headerPill.textContent = '🟢 スキャナー待機中';
            headerPill.style.background = '#ECFDF5';
            headerPill.style.borderColor = '#A7F3D0';
            headerPill.style.color = '#065F46';
        }, 3500);
    }

    const feedModal = document.getElementById('materialFeedModal');
    const isFeedOpen = feedModal && (feedModal.classList.contains('open') || feedModal.style.display === 'flex');

    if (isFeedOpen && state.currentModalRollContext) {
        state.currentModalRawQR = barcode;
        const qrInput = document.getElementById('feedRawQRInput');
        if (qrInput) qrInput.value = barcode;

        const currentKizai = (state.currentModalRollContext?.item?.kizai ||
            state.currentModalRollContext?.group?.kizai ||
            state.currentModalRollContext?.item?.hinban ||
            state.currentModalRollContext?.group?.hinban ||
            state.currentModalHinban || '').trim();

        // 1. Try learned pattern matching first
        const learnedPattern = findLearnedPatternForKizai(currentKizai, barcode);
        let parsed = null;
        if (learnedPattern) {
            parsed = parseBarcodeWithLearnedPattern(learnedPattern, barcode);
        }

        const isKnownLearnedPattern = (parsed && parsed.isLearned === true);

        // 2. If no learned pattern or parsing returned null, use heuristics to pre-populate candidate fields
        if (!parsed) {
            parsed = parseBarcodeHeuristics(barcode);
        }

        let sochoVal = parsed.socho || '';
        let shikiVal = parsed.shiki || '0';
        let bichoVal = parsed.bicho;
        let hinbanVal = parsed.hinban || '';
        let lotVal = parsed.lotNo || '';

        if (bichoVal === null || isNaN(bichoVal)) {
            bichoVal = Number(state.currentModalRollContext.item?.meters) || 100;
        }

        state.currentModalSocho = sochoVal;
        state.currentModalShiki = shikiVal;
        state.currentModalBicho = bichoVal;
        if (hinbanVal) state.currentModalHinban = hinbanVal;
        if (lotVal) state.currentModalLotNo = normalizeDateStringToISO(lotVal);

        saveCurrentModalManualEdits();
        updateManualDisplays();

        const badge = document.getElementById('feedScannerLiveBadge');
        if (badge) {
            badge.textContent = `読取: ${bichoVal} m`;
            badge.className = 'feed-scanner-badge is-scanned';
        }

        // Always switch to manual confirmation view so the user can verify
        // the 3 lengths, date/lot, and hinban before taking the photo!
        switchFeedModalView('manual');

        const proceedBtn = document.getElementById('btnManualProceedPhoto');

        if (isKnownLearnedPattern) {
            // Already learned format: Hide teaching banner, prompt user confirmation
            const banner = document.getElementById('feedLearnQRBanner');
            if (banner) banner.style.display = 'none';
            if (proceedBtn) proceedBtn.textContent = '確認して写真撮影へ進む →';
            showToast(`学習済QR読取完了 (${bichoVal}m)。内容を確認して写真撮影へ進んでください`, 'success', 2500);
        } else {
            // Unlearned format: Show teaching banner so user can verify and teach it
            checkLearnQRBannerEligibility();
            if (proceedBtn) proceedBtn.textContent = '写真撮影へ進む →';
            showToast('未学習のQR形式です。各項目を確認し、必要に応じて学習してください。', 'info', 3000);
        }
    } else {
        showToast(`バーコード読取: ${barcode}`, 'info', 2500);
    }
}

function setupFeedRawQRInput() {
    const input = document.getElementById('feedRawQRInput');
    if (!input) return;
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            const val = input.value.trim();
            if (val) {
                handleUSBBarcodeScanned(val);
            }
        }
    });
}

// --- Keypad and Manual Input State ---
let currentKeypadTarget = null; // 'socho' | 'shiki' | 'bicho'
let currentKeypadBuffer = '';

function switchFeedModalView(view) {
    const scanView = document.getElementById('feedScanView');
    const manualView = document.getElementById('feedManualView');

    // Ensure virtual keyboard never pops up on tablet
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    if (view === 'manual') {
        if (scanView) scanView.style.display = 'none';
        if (manualView) manualView.style.display = 'flex';
        updateManualDisplays();
        checkLearnQRBannerEligibility();
    } else {
        if (scanView) scanView.style.display = 'flex';
        if (manualView) manualView.style.display = 'none';
    }
}

function validateModalRequiredFields(optCtx) {
    const ctx = optCtx || state.currentModalRollContext;
    const edit = (ctx && ctx.itemId) ? getItemEdit(ctx.itemId, ctx.item) : null;
    const missing = [];

    // 1. 総長 (m)
    const rawSocho = (state.currentModalSocho !== undefined && state.currentModalSocho !== null && state.currentModalSocho !== '')
        ? state.currentModalSocho
        : (edit?.socho ?? '');
    const sochoStr = String(rawSocho).trim();
    const sochoNum = parseFloat(sochoStr);
    const isSochoValid = Boolean(sochoStr !== '' && !isNaN(sochoNum) && sochoNum > 0);
    if (!isSochoValid) {
        missing.push({ field: 'socho', name: _t('fk_label_socho') || '総長 (m)' });
    }

    // 2. S引き長 (m) (0 m is valid)
    const rawShiki = (state.currentModalShiki !== undefined && state.currentModalShiki !== null && state.currentModalShiki !== '')
        ? state.currentModalShiki
        : (edit?.shiki ?? '');
    const shikiStr = String(rawShiki).trim();
    const shikiNum = parseFloat(shikiStr);
    const isShikiValid = Boolean(shikiStr !== '' && !isNaN(shikiNum) && shikiNum >= 0);
    if (!isShikiValid) {
        missing.push({ field: 'shiki', name: _t('fk_label_shiki') || 'S引き長 (m)' });
    }

    // 3. 美長 / 実長 (m)
    const rawBicho = (state.currentModalBicho !== undefined && state.currentModalBicho !== null && state.currentModalBicho !== '')
        ? state.currentModalBicho
        : (edit?.bicho ?? '');
    const bichoStr = String(rawBicho).trim();
    const bichoNum = parseFloat(bichoStr);
    const isBichoValid = Boolean(bichoStr !== '' && !isNaN(bichoNum) && bichoNum > 0);
    if (!isBichoValid) {
        missing.push({ field: 'bicho', name: _t('fk_label_bicho') || '美長 / 実長 (m)' });
    }

    // 4. 品番 / 基材コード
    const rawHinban = (state.currentModalHinban || edit?.hinban || '').trim();
    const unentered = (_t('fk_not_entered') || '未入力').toLowerCase();
    const isHinbanValid = Boolean(rawHinban && rawHinban !== '-' && rawHinban !== '未入力' && rawHinban.toLowerCase() !== 'not entered' && rawHinban.toLowerCase() !== unentered);
    if (!isHinbanValid) {
        missing.push({ field: 'hinban', name: _t('fk_label_hinban_code') || '品番 / 基材コード' });
    }

    // 5. メーカーロット / 日付
    const rawLot = (state.currentModalLotNo || edit?.lotNo || '').trim();
    const isLotValid = Boolean(rawLot && rawLot !== '-' && rawLot !== '未入力' && rawLot.toLowerCase() !== 'not entered' && rawLot.toLowerCase() !== unentered);
    if (!isLotValid) {
        missing.push({ field: 'lot', name: _t('fk_label_lot_date') || 'メーカーロット / 日付' });
    }

    return {
        isValid: missing.length === 0,
        missing: missing,
        status: {
            socho: isSochoValid,
            shiki: isShikiValid,
            bicho: isBichoValid,
            hinban: isHinbanValid,
            lot: isLotValid
        }
    };
}

function updateManualDisplays() {
    const sochoEl = document.getElementById('manualSochoDisplay');
    const shikiEl = document.getElementById('manualShikiDisplay');
    const bichoEl = document.getElementById('manualBichoDisplay');
    const hinbanEl = document.getElementById('manualHinbanDisplay');
    const lotEl = document.getElementById('manualLotDisplay');

    const v = validateModalRequiredFields();
    const unenteredText = _t('fk_not_entered') || '未入力';

    if (sochoEl) {
        sochoEl.textContent = v.status.socho ? `${state.currentModalSocho} m` : unenteredText;
        const card = sochoEl.closest('.feed-numpad-field');
        if (card) {
            card.classList.toggle('is-missing', !v.status.socho);
            card.classList.toggle('is-filled', v.status.socho);
        }
    }
    if (shikiEl) {
        shikiEl.textContent = v.status.shiki ? `${state.currentModalShiki} m` : unenteredText;
        const card = shikiEl.closest('.feed-numpad-field');
        if (card) {
            card.classList.toggle('is-missing', !v.status.shiki);
            card.classList.toggle('is-filled', v.status.shiki);
        }
    }
    if (bichoEl) {
        bichoEl.textContent = v.status.bicho ? `${state.currentModalBicho} m` : unenteredText;
        const card = bichoEl.closest('.feed-numpad-field');
        if (card) {
            card.classList.toggle('is-missing', !v.status.bicho);
            card.classList.toggle('is-filled', v.status.bicho);
        }
    }
    if (hinbanEl) {
        hinbanEl.textContent = v.status.hinban ? state.currentModalHinban : unenteredText;
        const card = hinbanEl.closest('.feed-numpad-field');
        if (card) {
            card.classList.toggle('is-missing', !v.status.hinban);
            card.classList.toggle('is-filled', v.status.hinban);
        }
    }
    if (lotEl) {
        lotEl.textContent = v.status.lot ? state.currentModalLotNo : unenteredText;
        const card = lotEl.closest('.feed-numpad-field');
        if (card) {
            card.classList.toggle('is-missing', !v.status.lot);
            card.classList.toggle('is-filled', v.status.lot);
        }
    }

    const ai = state.labelAi || {};
    [['socho', sochoEl], ['shiki', shikiEl], ['bicho', bichoEl], ['lot', lotEl]].forEach(([key, el]) => {
        const card = el && el.closest('.feed-numpad-field');
        if (!card) return;
        card.classList.toggle('ai-filled', !!(ai.filled && ai.filled[key]) && String(ai.filled[key]) === String(labelAiFieldValue(key)));
        card.classList.toggle('ai-busy', ai.status === 'busy');
    });

    const proceedBtn = document.getElementById('btnManualProceedPhoto');
    if (proceedBtn) {
        proceedBtn.textContent = state.currentModalPhoto
            ? (_t('fk_btn_confirm_enqueue') || '確認してキューに追加 →')
            : (_t('fk_btn_proceed_photo') || '写真撮影へ進む →');
        if (!v.isValid) {
            proceedBtn.classList.add('is-incomplete');
            proceedBtn.title = `未入力の項目があります: ${v.missing.map(m => m.name).join(', ')}`;
        } else {
            proceedBtn.classList.remove('is-incomplete');
            proceedBtn.title = '確認して写真撮影へ進む';
        }
    }
}

function saveCurrentModalManualEdits() {
    const ctx = state.currentModalRollContext;
    if (!ctx || !ctx.itemId) return;

    const bichoVal = parseFloat(state.currentModalBicho);
    const metersVal = !isNaN(bichoVal) ? bichoVal : (parseFloat(state.currentModalSocho) || 100);

    setItemEdit(ctx.itemId, {
        socho: state.currentModalSocho,
        shiki: state.currentModalShiki,
        bicho: !isNaN(bichoVal) ? bichoVal : '',
        meters: metersVal,
        hinban: state.currentModalHinban,
        lotNo: state.currentModalLotNo,
        rawQR: state.currentModalRawQR
    });

    const row = document.querySelector(`.batch-roll-row[data-item-id="${ctx.itemId}"]`);
    if (row) {
        const meterTag = row.querySelector('.meter-tag');
        if (meterTag) meterTag.textContent = `${metersVal} m`;
    }
}

// --- Numeric Keypad Handlers (Copied from DCP interactive) ---
function openMaterialKeypad(targetField) {
    currentKeypadTarget = targetField;
    const titleEl = document.getElementById('materialKeypadTitle');
    const dispEl = document.getElementById('materialKeypadValue');
    const keypadModal = document.getElementById('materialKeypadModal');

    if (targetField === 'socho') {
        if (titleEl) titleEl.textContent = _t('fk_keypad_title_socho') || '総長 (m) を入力';
        currentKeypadBuffer = (state.currentModalSocho !== undefined && state.currentModalSocho !== '') ? String(state.currentModalSocho) : '';
    } else if (targetField === 'shiki') {
        if (titleEl) titleEl.textContent = _t('fk_keypad_title_shiki') || 'S引き長 (m) を入力';
        currentKeypadBuffer = (state.currentModalShiki !== undefined && state.currentModalShiki !== '') ? String(state.currentModalShiki) : '0';
    } else {
        if (titleEl) titleEl.textContent = _t('fk_keypad_title_bicho') || '美長 / 実長 (m) を入力';
        currentKeypadBuffer = (state.currentModalBicho !== undefined && state.currentModalBicho !== '') ? String(state.currentModalBicho) : '';
    }

    if (dispEl) dispEl.textContent = currentKeypadBuffer || '0';
    if (keypadModal) {
        keypadModal.classList.add('open');
        keypadModal.style.display = 'flex';
    }
}

function closeMaterialKeypad() {
    const keypadModal = document.getElementById('materialKeypadModal');
    if (keypadModal) {
        keypadModal.classList.remove('open');
        keypadModal.style.display = 'none';
    }
    currentKeypadTarget = null;
    currentKeypadBuffer = '';
}

function materialKeypadPress(char) {
    const dispEl = document.getElementById('materialKeypadValue');
    if (currentKeypadBuffer === '0' && char !== '.') {
        currentKeypadBuffer = char;
    } else if (char === '.' && currentKeypadBuffer.includes('.')) {
        return;
    } else {
        currentKeypadBuffer += char;
    }
    if (dispEl) dispEl.textContent = currentKeypadBuffer || '0';
}

function materialKeypadClear() {
    currentKeypadBuffer = '';
    const dispEl = document.getElementById('materialKeypadValue');
    if (dispEl) dispEl.textContent = '0';
}

function materialKeypadBackspace() {
    currentKeypadBuffer = currentKeypadBuffer.slice(0, -1);
    const dispEl = document.getElementById('materialKeypadValue');
    if (dispEl) dispEl.textContent = currentKeypadBuffer || '0';
}

function materialKeypadConfirm() {
    const val = currentKeypadBuffer;
    if (currentKeypadTarget === 'socho') {
        state.currentModalSocho = val;
    } else if (currentKeypadTarget === 'shiki') {
        state.currentModalShiki = val || '0';
    } else if (currentKeypadTarget === 'bicho') {
        state.currentModalBicho = val;
    }

    updateManualDisplays();
    saveCurrentModalManualEdits();
    closeMaterialKeypad();
}

// ==================== Photo first: AI reads the label ====================
// Flow: take the label photo -> the server's AI (Gemini Flash-Lite) reads 総長 / S引長 / 実長 / 基材コード / date
// -> values fill in (marked "AI") -> worker checks / fixes them -> 確認してキューに追加.
// The QR code in the photo is decoded on the tablet and sent along; the AI uses it only for values whose
// printed text it cannot read. Any failure (no budget, timeout, offline) leaves the fields for manual entry.
const LABEL_AI_FIELDS = { socho: '総長', shiki: 'S引長', bicho: '実長', lot: '日付' };

function resetLabelAiState() {
    state.currentModalPhoto = null;
    state.labelAi = { status: 'idle', reqId: (state.labelAi?.reqId || 0) + 1, filled: {}, result: null };
    const strip = document.getElementById('feedPhotoStrip');
    if (strip) strip.style.display = 'none';
    const status = document.getElementById('feedAiStatus');
    if (status) { status.className = 'label-ai-status'; status.textContent = ''; }
    const retry = document.getElementById('feedAiRetryBtn');
    if (retry) retry.style.display = 'none';
}

function labelAiFieldValue(key) {
    if (key === 'socho') return state.currentModalSocho;
    if (key === 'shiki') return state.currentModalShiki;
    if (key === 'bicho') return state.currentModalBicho;
    if (key === 'lot') return state.currentModalLotNo;
    return '';
}

function setLabelAiFieldValue(key, value) {
    if (key === 'socho') state.currentModalSocho = value;
    else if (key === 'shiki') state.currentModalShiki = value;
    else if (key === 'bicho') state.currentModalBicho = value;
    else if (key === 'lot') state.currentModalLotNo = value;
}

function startLabelPhoto() {
    const fileInput = document.getElementById('modalRollCameraInput');
    if (!fileInput || !state.currentModalRollContext) return;
    state.cameraMode = 'photoFirst';
    fileInput.click();
}

function openLabelPhotoPreview() {
    if (state.currentModalPhoto) openPhotoEnlarged(state.currentModalPhoto);
}

function onLabelPhotoTaken(base64) {
    if (!state.currentModalRollContext) return;
    state.currentModalPhoto = base64;
    const thumb = document.getElementById('feedPhotoThumb');
    if (thumb) thumb.src = base64;
    const strip = document.getElementById('feedPhotoStrip');
    if (strip) strip.style.display = 'flex';
    switchFeedModalView('manual');
    runLabelAi();
}

function setLabelAiStatus(kind, text) {
    const el = document.getElementById('feedAiStatus');
    if (el) {
        el.className = `label-ai-status is-${kind}`;
        el.innerHTML = (kind === 'busy' ? '<span class="label-ai-spinner"></span>' : '') + `<span>${escapeHtmlLabelAi(text)}</span>`;
    }
    const retry = document.getElementById('feedAiRetryBtn');
    if (retry) retry.style.display = (kind === 'error' || kind === 'warn-retry') ? 'inline' : 'none';
    if (kind === 'warn-retry' && el) el.className = 'label-ai-status is-warn';
}

function escapeHtmlLabelAi(str) {
    return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function loadImageForLabelAi(base64) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = base64;
    });
}

// Smaller JPEG for the AI (long edge 1456px keeps the label text sharp and the request small)
function downscaleForLabelAi(img, maxEdge = 1456, quality = 0.8) {
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', quality);
}

let jsQRLoading = null;
function loadJsQR() {
    if (window.jsQR) return Promise.resolve(window.jsQR);
    if (!jsQRLoading) {
        jsQRLoading = new Promise((resolve, reject) => {
            const sc = document.createElement('script');
            sc.src = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js';
            sc.onload = () => resolve(window.jsQR);
            sc.onerror = () => { jsQRLoading = null; reject(new Error('jsQR load failed')); };
            document.head.appendChild(sc);
        });
    }
    return jsQRLoading;
}

// Decode the label's QR code from the photo: the browser's BarcodeDetector when present, else jsQR
async function decodeLabelQR(img) {
    try {
        if ('BarcodeDetector' in window) {
            const det = new window.BarcodeDetector({ formats: ['qr_code'] });
            const found = await det.detect(img);
            if (found && found[0] && found[0].rawValue) return found[0].rawValue;
        }
    } catch (e) { /* fall through to jsQR */ }
    try {
        const jsQR = await loadJsQR();
        const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.round(img.naturalWidth * scale);
        c.height = Math.round(img.naturalHeight * scale);
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0, c.width, c.height);
        const data = g.getImageData(0, 0, c.width, c.height);
        const code = jsQR(data.data, c.width, c.height, { inversionAttempts: 'attemptBoth' });
        return code && code.data ? code.data : '';
    } catch (e) {
        return '';
    }
}

// Values in the QR, read with the format the tablets learned for this material (index of each field).
// Only fields the format actually maps are returned, so an unmapped field never looks "read".
function parseLabelQRWithLearnedFormat(kizai, qrText) {
    if (!qrText) return null;
    try {
        const pattern = findLearnedPatternForKizai(kizai, qrText);
        if (!pattern) return null;
        const parsed = parseBarcodeWithLearnedPattern(pattern, qrText);
        if (!parsed) return null;
        const m = pattern.mapping || {};
        const has = (i) => i !== null && i !== undefined;
        const out = {};
        if (has(m.sochoIndex) && parsed.socho !== '' && !isNaN(Number(parsed.socho))) out.totalLength = Number(parsed.socho);
        if (has(m.shikiIndex) && parsed.shiki !== '' && !isNaN(Number(parsed.shiki))) out.sDrawLength = Number(parsed.shiki);
        if (has(m.bichoIndex) && parsed.bicho !== '' && parsed.bicho !== null && !isNaN(Number(parsed.bicho))) out.netLength = Number(parsed.bicho);
        if ((m.lotSlice || has(m.lotIndex)) && parsed.lotNo && /^\d{4}-\d{2}-\d{2}$/.test(parsed.lotNo)) out.date = parsed.lotNo;
        return Object.keys(out).length ? out : null;
    } catch (e) {
        return null;
    }
}

async function runLabelAi() {
    const ctx = state.currentModalRollContext;
    const photo = state.currentModalPhoto;
    if (!ctx || !photo) return;
    const reqId = (state.labelAi?.reqId || 0) + 1;
    // Values on screen when the AI starts: fields the worker changes meanwhile are left alone
    const before = { socho: state.currentModalSocho, shiki: state.currentModalShiki, bicho: state.currentModalBicho, lot: state.currentModalLotNo };
    state.labelAi = { status: 'busy', reqId, filled: {}, result: null, before };
    setLabelAiStatus('busy', _t('fk_ai_reading') || '画像を処理中…（このまま手動入力もできます）');
    updateManualDisplays();

    if (!navigator.onLine) {
        finishLabelAi(reqId, { success: false, kind: 'offline' });
        return;
    }

    let result;
    try {
        const img = await loadImageForLabelAi(photo);
        const [qrText, small] = await Promise.all([decodeLabelQR(img), Promise.resolve(downscaleForLabelAi(img))]);
        if (qrText && !state.currentModalRawQR) state.currentModalRawQR = qrText;
        const kizaiHint = ctx.item?.kizai || ctx.group?.kizai || '';
        const qrParsed = parseLabelQRWithLearnedFormat(kizaiHint || state.currentModalHinban, qrText);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 30000);
        try {
            const res = await fetch(`${serverURL}/api/production/label-read`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ image: small, qrText, qrParsed, kizaiHint }),
                signal: ctrl.signal
            });
            result = await res.json().catch(() => ({ success: false, kind: res.status === 429 ? 'quota' : 'error' }));
            if (!res.ok && result.success !== false) result = { success: false, kind: res.status === 429 ? 'quota' : 'error' };
            result.qrText = qrText;
            result.qrParsed = qrParsed;
        } finally {
            clearTimeout(timer);
        }
    } catch (err) {
        result = { success: false, kind: err && err.name === 'AbortError' ? 'timeout' : (navigator.onLine ? 'error' : 'offline'), error: err && err.message };
    }
    finishLabelAi(reqId, result);
}

function finishLabelAi(reqId, result) {
    // Ignore answers for an older photo or a closed / different roll
    if (!state.labelAi || state.labelAi.reqId !== reqId || !state.currentModalRollContext || !state.currentModalPhoto) return;
    const before = state.labelAi.before || {};
    state.labelAi.result = result;

    if (!result || !result.success) {
        state.labelAi.status = 'failed';
        const kind = result && result.kind;
        if (kind === 'quota') setLabelAiStatus('error', _t('fk_ai_quota') || '画像処理の利用上限に達しました。手動で入力してください');
        else if (kind === 'auth') setLabelAiStatus('error', _t('fk_ai_auth') || '画像処理が設定されていません。手動で入力してください');
        else if (kind === 'timeout') setLabelAiStatus('error', _t('fk_ai_timeout') || '画像処理の応答がありません。手動で入力するか再試行してください');
        else if (kind === 'offline') setLabelAiStatus('error', _t('fk_ai_offline') || 'オフラインのため画像処理できません。手動で入力してください');
        else setLabelAiStatus('error', _t('fk_ai_failed') || '画像処理に失敗しました。手動で入力するか再試行してください');
        updateManualDisplays();
        return;
    }

    const v = { ...(result.values || {}) };
    const qp = result.qrParsed || {};
    [['totalLength', 'totalLengthSource'], ['sDrawLength', 'sDrawLengthSource'], ['netLength', 'netLengthSource'], ['date', 'dateSource']].forEach(([k, srcKey]) => {
        if ((v[k] === null || v[k] === undefined || v[k] === '') && qp[k] !== undefined && qp[k] !== null && qp[k] !== '') {
            v[k] = qp[k];
            v[srcKey] = 'qr';
        }
    });
    const num = (x) => (x === null || x === undefined || x === '' || isNaN(Number(x))) ? null : Number(x);
    const read = { socho: num(v.totalLength), shiki: num(v.sDrawLength), bicho: num(v.netLength), lot: v.date ? normalizeDateStringToISO(v.date) : null };
    const filled = {};
    const missing = [];
    Object.keys(read).forEach(key => {
        const untouched = String(labelAiFieldValue(key) ?? '') === String(before[key] ?? '');
        if (read[key] !== null && read[key] !== '') {
            if (untouched) {
                setLabelAiFieldValue(key, String(read[key]));
                filled[key] = String(read[key]);
            }
        } else {
            missing.push(LABEL_AI_FIELDS[key]);
            // Don't leave a planned / default value looking "checked" when the label could not be read
            if (untouched && (key === 'shiki' || key === 'bicho')) setLabelAiFieldValue(key, '');
        }
    });
    state.labelAi.status = 'done';
    state.labelAi.filled = filled;
    saveCurrentModalManualEdits();

    const usedQr = ['totalLengthSource', 'sDrawLengthSource', 'netLengthSource', 'dateSource'].some(k => v[k] === 'qr');
    const qrNote = usedQr ? ' ' + (_t('fk_ai_qr_used') || '（一部QRから）') : '';
    let msg = missing.length
        ? (_t('fk_ai_partial') || '読み取れなかった項目: {fields} — タップして入力してください').replace('{fields}', missing.join('・'))
        : (_t('fk_ai_done') || '画像処理完了 — 数値が正しいか確認してください');
    msg += qrNote;

    // Label's base code vs the planned material (e.g. HM26 vs HM26/〇確（310D ﾓﾙﾄA）)
    const planned = String(state.currentModalRollContext.item?.kizai || state.currentModalRollContext.group?.kizai || '').toUpperCase().replace(/\s/g, '');
    const code = String(v.baseCode || '').toUpperCase().replace(/\s/g, '');
    if (code && planned && !planned.includes(code)) {
        msg += '\n⚠ ' + (_t('fk_ai_code_mismatch') || 'ラベルの基材コード「{label}」が予定「{planned}」と一致しません')
            .replace('{label}', v.baseCode).replace('{planned}', state.currentModalRollContext.item?.kizai || state.currentModalRollContext.group?.kizai || '');
    }
    setLabelAiStatus(missing.length || msg.includes('⚠') ? 'warn' : 'ok', msg);
    updateManualDisplays();
}

// What the AI read, saved with the roll next to the values the worker confirmed
function buildLabelReadRecord() {
    const ai = state.labelAi;
    if (!ai || !ai.result) return null;
    const r = ai.result;
    return {
        at: new Date().toISOString(),
        success: !!r.success,
        kind: r.success ? 'ok' : (r.kind || 'error'),
        model: r.model || '',
        ms: r.ms || 0,
        usedQr: !!r.usedQr,
        qrText: r.qrText ? String(r.qrText).slice(0, 500) : '',
        values: r.values || null,
        changedByWorker: r.success ? Object.keys(ai.filled || {}).filter(k => String(labelAiFieldValue(k)) !== String(ai.filled[k])) : []
    };
}

function proceedToCameraFromManual() {
    if (state.labelAi && state.labelAi.status === 'busy') {
        showToast('⏳ ' + (_t('fk_ai_wait') || '画像を処理中です。完了まで少しお待ちください'), 'info', 2200);
        return;
    }
    const validation = validateModalRequiredFields();
    if (!validation.isValid) {
        const missingNames = validation.missing.map(m => `・${m.name}`).join('\n');
        const alertMsg = _t('fk_missing_fields_prompt') || '以下の必須項目が未入力です。各項目をタップして入力・確認してください：';
        alert(`${alertMsg}\n\n${missingNames}`);
        return;
    }

    // Check priority order before proceeding to camera
    const ctx = state.currentModalRollContext;
    if (ctx && ctx.item) {
        const currentEdit = getItemEdit(ctx.itemId, ctx.item);
        if (!currentEdit.isExcluded) {
            const priorityCheck = checkSchedulePriorityOrder(ctx.item, ctx.gIdx, ctx.rIdx);
            if (!priorityCheck.canProceed) {
                const skipped = priorityCheck.skippedItems;
                const rollUnit = _t('fk_roll_unit') || '巻';
                const skippedListText = skipped.map(s => `  ・#${s.orderIndex}: ${s.kizai || 'Item'} (${s.rollIndex}/${s.totalRolls} ${rollUnit})`).join('\n');
                const skipPrefix = _t('fk_priority_cannot_skip_prefix') || '⚠️ Cannot skip:';
                const blockedMsg = _t('fk_priority_camera_blocked') || 'Please feed or exclude them before taking photos.';
                alert(`${skipPrefix}\n${skippedListText}\n\n${blockedMsg}`);
                return;
            }
        }
    }

    saveCurrentModalManualEdits();
    if (state.currentModalPhoto && ctx) {
        // Photo-first flow: the label photo is already taken
        const photo = state.currentModalPhoto;
        const labelRead = buildLabelReadRecord();
        if (labelRead) setItemEdit(ctx.itemId, { labelRead });
        savePhotoAndEnqueue(ctx, photo);
        return;
    }
    triggerNativeCameraForModal();
}

// --- Feed Modal Control (Item-by-Item, Clean Scan UI) ---
function openMaterialFeedModalForRollItem(itemId, gIdx, rIdx, event) {
    if (event) event.stopPropagation();

    if (!state.currentGroups || state.currentGroups.length === 0) {
        if (state.scheduledItems && state.scheduledItems.length > 0) {
            state.currentGroups = groupScheduledItems(state.scheduledItems);
        }
    }

    let group = (state.currentGroups && gIdx !== undefined && gIdx !== null && gIdx >= 0) ? state.currentGroups[gIdx] : null;
    let item = (group && group.items && rIdx !== undefined && rIdx !== null && rIdx >= 0) ? group.items[rIdx] : null;

    // Fallback: search by itemId across groups if not directly found
    if ((!group || !item) && state.currentGroups) {
        for (let gi = 0; gi < state.currentGroups.length; gi++) {
            const grp = state.currentGroups[gi];
            if (grp && grp.items) {
                const ri = grp.items.findIndex(it =>
                    (it.id && itemId && it.id === itemId) ||
                    getItemKey(it, gi, ri) === itemId
                );
                if (ri !== -1) {
                    group = grp;
                    item = grp.items[ri];
                    gIdx = gi;
                    rIdx = ri;
                    break;
                }
            }
        }
    }

    if (!group || !item) {
        console.warn('Group or item not found for index/id:', { itemId, gIdx, rIdx });
        return;
    }
    if (group.type === 'setup') return;

    if (isRollEnqueuedOrProcessed(item, group, gIdx, rIdx)) {
        showToast('ℹ️ この巻きは既にキューに追加または処理されています', 'info', 2500);
        return;
    }

    const resolvedItemId = itemId || getItemKey(item, gIdx, rIdx);
    const currentEdit = getItemEdit(resolvedItemId, item);

    // --- Priority Order Check (Sequential 1 -> 2 -> 3...) ---
    // If the roll itself is already excluded, allow opening so user can restore it if desired.
    if (!currentEdit.isExcluded) {
        const priorityCheck = checkSchedulePriorityOrder(item, gIdx, rIdx);
        if (!priorityCheck.canProceed) {
            const skipped = priorityCheck.skippedItems;
            const rollUnit = _t('fk_roll_unit') || '巻';
            const skippedListText = skipped.map(s => `  ・#${s.orderIndex}: ${s.kizai || 'Item'} (${s.rollIndex}/${s.totalRolls} ${rollUnit})`).join('\n');
            const firstSkipped = skipped[0];

            const skipPrefix = _t('fk_priority_cannot_skip_prefix') || '⚠️ Cannot skip:';
            const excludeInstruct = _t('fk_priority_exclude_instruction') || 'Please feed or exclude them before continuing.';
            const openPromptTemplate = _t('fk_priority_open_skipped_prompt') || '▶ Open unhandled roll (#{order})?';
            const openPrompt = openPromptTemplate.replace('{order}', firstSkipped?.orderIndex || '1');

            const confirmMsg = `${skipPrefix}\n${skippedListText}\n\n${excludeInstruct}\n\n${openPrompt}`;

            const ok = confirm(confirmMsg);
            if (ok && firstSkipped) {
                openMaterialFeedModalForRollItem(firstSkipped.itemId, firstSkipped.gIdx, firstSkipped.rIdx);
            }
            return;
        }
    }

    state.currentModalRollContext = { itemId: resolvedItemId, gIdx, rIdx, item, group };
    state.currentFeedItem = item;
    state.currentFeedGroup = group;

    const edit = getItemEdit(resolvedItemId, item);

    const modal = document.getElementById('materialFeedModal');
    if (!modal) return;

    // 1. Set Title: 基材コード - #8 (Show overall schedule order number)
    const kizai = item.kizai || group?.kizai || item.hinban || group?.hinban || '基材コード';
    let orderNum = item.orderIndex;
    if (!orderNum && state.scheduledItems) {
        const sItem = state.scheduledItems.find(s => (s.id && s.id === item.id) || (s.itemId && s.itemId === item.id));
        if (sItem && sItem.orderIndex) orderNum = sItem.orderIndex;
    }
    if (!orderNum) {
        orderNum = item.orderIndex || (item.rollIndex || (rIdx + 1));
    }
    const titleEl = document.getElementById('feedModalHeaderTitle');
    if (titleEl) {
        titleEl.textContent = `${kizai}  - #${orderNum}`;
    }

    // 2. Initialize length and metadata values
    state.currentModalSocho = edit.socho || '';
    state.currentModalShiki = edit.shiki || '0';
    state.currentModalBicho = edit.bicho || (edit.meters !== undefined ? edit.meters : (item.meters || ''));
    state.currentModalHinban = edit.hinban || item.kizai || item.hinban || group?.kizai || group?.hinban || '';
    state.currentModalLotNo = normalizeDateStringToISO(edit.lotNo || '');
    state.currentModalRawQR = edit.rawQR || '';
    state.currentModalCustomSlices = {};
    resetLabelAiState();

    // Photo first: the label photo is read by AI (the USB QR scanner still works on this view)
    switchFeedModalView('scan');

    const badge = document.getElementById('feedScannerLiveBadge');
    if (badge) {
        badge.textContent = '🟢 ' + _t('fk_scanner_ready');
        badge.className = 'feed-scanner-badge';
    }

    const qrInput = document.getElementById('feedRawQRInput');
    if (qrInput) {
        qrInput.value = '';
    }

    // Explicitly blur any active element so tablet virtual keyboard never opens
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
    }

    // 4. Update Exclude button text with proper localization
    const excludeBtn = document.querySelector('.feed-link-exclude');
    if (excludeBtn) {
        excludeBtn.textContent = edit.isExcluded ? _t('fk_btn_restore_roll') : _t('fk_btn_exclude_roll');
        excludeBtn.style.color = edit.isExcluded ? 'var(--brand)' : 'var(--text-muted)';
    }

    // 5. Open modal
    modal.classList.add('open', 'active');
    modal.style.display = 'flex';
}

function openMaterialFeedModalForGroup(groupIndex, event) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    if (group.type === 'setup') return;

    let targetIdx = -1;
    for (let i = 0; i < group.items.length; i++) {
        const it = group.items[i];
        if (!isRollEnqueuedOrProcessed(it, group, groupIndex, i)) {
            targetIdx = i;
            break;
        }
    }
    if (targetIdx === -1) {
        showToast('ℹ️ このロットの全巻きは既に投入済です', 'info', 2500);
        return;
    }
    const targetItem = group.items[targetIdx];
    const targetKey = getItemKey(targetItem, groupIndex, targetIdx);
    openMaterialFeedModalForRollItem(targetKey, groupIndex, targetIdx, event);
}

function openMaterialFeedModalForRoll(groupIndex, rollIndex, event) {
    if (event) event.stopPropagation();
    if (!state.currentGroups || !state.currentGroups[groupIndex]) return;
    const group = state.currentGroups[groupIndex];
    const rollItem = group.items[rollIndex];
    if (!rollItem) return;

    if (isRollEnqueuedOrProcessed(rollItem, group, groupIndex, rollIndex)) {
        showToast('ℹ️ この巻きは既にキューに追加または処理されています', 'info', 2500);
        return;
    }

    const itemId = getItemKey(rollItem, groupIndex, rollIndex);
    openMaterialFeedModalForRollItem(itemId, groupIndex, rollIndex, event);
}

function openMaterialFeedModalForCurrentItem() {
    if (!state.selectedItem) {
        showToast('対象ロットを選択してください', 'error');
        return;
    }
    const targetGroup = state.currentGroups ? state.currentGroups.find(g => g.items && g.items.some(it => it.id === state.selectedItem.id)) : null;
    const gIdx = targetGroup ? state.currentGroups.indexOf(targetGroup) : 0;
    const rIdx = targetGroup ? targetGroup.items.findIndex(it => it.id === state.selectedItem.id) : 0;
    const itemId = getItemKey(state.selectedItem, gIdx, rIdx);
    openMaterialFeedModalForRollItem(itemId, gIdx, rIdx);
}

function openMaterialFeedModal(item, group) {
    if (!item) return;
    const gIdx = state.currentGroups ? state.currentGroups.findIndex(g => g.items && g.items.some(it => it.id === item.id)) : 0;
    const safeGIdx = gIdx >= 0 ? gIdx : 0;
    const rIdx = group && group.items ? group.items.findIndex(it => it.id === item.id) : 0;
    const safeRIdx = rIdx >= 0 ? rIdx : 0;
    const itemId = getItemKey(item, safeGIdx, safeRIdx);
    openMaterialFeedModalForRollItem(itemId, safeGIdx, safeRIdx);
}

function closeMaterialFeedModal() {
    const modal = document.getElementById('materialFeedModal');
    if (modal) {
        modal.classList.remove('open', 'active');
        modal.style.display = 'none';
    }
    closeMaterialKeypad();
    state.currentModalRollContext = null;
    state.currentFeedItem = null;
    state.currentFeedGroup = null;
    resetLabelAiState();
}

function hideMaterialFeedModal() {
    const modal = document.getElementById('materialFeedModal');
    if (modal) {
        modal.classList.remove('open', 'active');
        modal.style.display = 'none';
    }
    closeMaterialKeypad();
}

// "Adding to queue" runs in the background (2026-12-21): a small card per roll in the corner,
// no overlay, so the worker can take the next label photo right away.
// Rolls being added are kept in state.enqueuingItemIds (counted as fed by the order check,
// blocked as duplicates).
function queueBgContainer() {
    let box = document.getElementById('queueBgTasks');
    if (!box) {
        box = document.createElement('div');
        box.id = 'queueBgTasks';
        box.className = 'queue-bg-tasks';
        document.body.appendChild(box);
    }
    return box;
}

function showQueueAddingModal(item, ctx, photoSrc) {
    const rollIdx = item?.rollIndex || (ctx?.rIdx !== undefined ? ctx.rIdx + 1 : 1);
    const orderIdx = item?.orderIndex || ctx?.item?.orderIndex || rollIdx;
    const hinban = item?.kizai || item?.hinban || ctx?.item?.kizai || ctx?.item?.hinban || '材料';
    const src = photoSrc || ctx?.photoUrl || '';

    const card = document.createElement('div');
    card.className = 'queue-bg-card is-busy';
    card.innerHTML = `
        ${src ? `<img class="queue-bg-thumb" alt="">` : `<div class="queue-bg-thumb queue-bg-thumb--empty"></div>`}
        <div class="queue-bg-text">
            <div class="queue-bg-title"></div>
            <div class="queue-bg-status"><span class="queue-bg-spinner"></span><span class="queue-bg-msg"></span></div>
        </div>`;
    if (src) card.querySelector('img').src = src;
    card.querySelector('.queue-bg-title').textContent = `#${orderIdx} ${hinban}`;
    card.querySelector('.queue-bg-msg').textContent = _t('fk_queue_adding_status') || '投入キューに追加中...';
    queueBgContainer().appendChild(card);
    return card;
}

function setQueueAddingModalSuccess(msg, card) {
    if (!card) return;
    card.classList.remove('is-busy');
    card.classList.add('is-done');
    const m = card.querySelector('.queue-bg-msg');
    if (m) m.textContent = (msg || _t('fk_queue_adding_success') || '投入完了').replace(/^[✓ℹ️\s]+/u, '');
}

function setQueueAddingModalError(msg, card) {
    if (!card) return;
    card.classList.remove('is-busy');
    card.classList.add('is-error');
    const m = card.querySelector('.queue-bg-msg');
    if (m) m.textContent = msg;
    card.title = 'タップで閉じる';
    card.addEventListener('click', () => card.remove(), { once: true });
}

function closeQueueAddingModal(card, delayMs = 0) {
    if (!card) return;
    setTimeout(() => {
        card.classList.add('is-leaving');
        setTimeout(() => card.remove(), 300);
    }, delayMs);
}

// -----------------------------------------------------
// IndexedDB Local Photo Storage (Zero localStorage Quota Bloat)
// -----------------------------------------------------
const firstKojoPhotoDB = (() => {
    let _db = null;
    const DB_NAME = 'firstKojoPhotoDB';
    const DB_VERSION = 1;
    const STORE = 'photos';

    function openDB() {
        if (_db) return Promise.resolve(_db);
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE, { keyPath: 'itemId' });
                }
            };
            req.onsuccess = (e) => {
                _db = e.target.result;
                resolve(_db);
            };
            req.onerror = (e) => reject(e.target.error);
        });
    }

    return {
        async savePhoto(itemId, data) {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                const record = {
                    itemId,
                    base64: data.base64,
                    date: data.date || state.selectedDate,
                    machine: data.machine || state.machineName || 'PSA2',
                    worker: data.worker || state.workerName || 'worker',
                    lotNo: data.lotNo || 'nolot',
                    hinban: data.hinban || '',
                    kizai: data.kizai || '',
                    timestamp: data.timestamp || Date.now(),
                    status: data.status || 'pending', // 'pending' | 'uploading' | 'uploaded' | 'failed'
                    uploadAttempts: data.uploadAttempts || 0,
                    photoUrl: data.photoUrl || null
                };
                store.put(record);
                tx.oncomplete = () => resolve(record);
                tx.onerror = (e) => reject(e.target.error);
            });
        },

        async getPhoto(itemId) {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readonly');
                const req = tx.objectStore(STORE).get(itemId);
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = (e) => reject(e.target.error);
            });
        },

        async updatePhoto(itemId, patch) {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                const store = tx.objectStore(STORE);
                const req = store.get(itemId);
                req.onsuccess = () => {
                    const record = req.result;
                    if (record) {
                        Object.assign(record, patch);
                        store.put(record);
                    }
                    resolve(record);
                };
                req.onerror = (e) => reject(e.target.error);
            });
        },

        async getAllPending() {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readonly');
                const req = tx.objectStore(STORE).getAll();
                req.onsuccess = () => {
                    const items = (req.result || []).filter(r => r.status === 'pending' || r.status === 'failed');
                    resolve(items);
                };
                req.onerror = (e) => reject(e.target.error);
            });
        },

        async deletePhoto(itemId) {
            const db = await openDB();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).delete(itemId);
                tx.oncomplete = () => resolve(true);
                tx.onerror = (e) => reject(e.target.error);
            });
        }
    };
})();

// --- Fast Edge/Blur Detection (Variance of Laplacian on downscaled canvas) ---
async function detectBlur(base64Image, threshold = 60) {
    return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
            try {
                // Downsample image to 160x120 for instant computation
                const w = 160;
                const h = 120;
                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, w, h);
                const imgData = ctx.getImageData(0, 0, w, h);
                const data = imgData.data;

                // Grayscale
                const gray = new Float32Array(w * h);
                for (let i = 0; i < data.length; i += 4) {
                    gray[i / 4] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                }

                // Laplacian kernel convolution [-1, -1, -1, -1, 8, -1, -1, -1, -1]
                let sum = 0;
                let sumSq = 0;
                let count = 0;

                for (let y = 1; y < h - 1; y++) {
                    for (let x = 1; x < w - 1; x++) {
                        const idx = y * w + x;
                        const val =
                            -gray[idx - w - 1] - gray[idx - w] - gray[idx - w + 1]
                            - gray[idx - 1] + 8 * gray[idx] - gray[idx + 1]
                            - gray[idx + w - 1] - gray[idx + w] - gray[idx + w + 1];

                        sum += val;
                        sumSq += val * val;
                        count++;
                    }
                }

                const mean = sum / count;
                const variance = (sumSq / count) - (mean * mean);
                const isBlurry = variance < threshold;
                resolve({ isBlurry, score: Math.round(variance) });
            } catch (err) {
                console.warn('Blur detection error:', err);
                resolve({ isBlurry: false, score: 999 });
            }
        };
        img.onerror = () => resolve({ isBlurry: false, score: 999 });
        img.src = base64Image;
    });
}

function showBlurWarning(score, onRetake, onProceed) {
    const existing = document.getElementById('blurWarningModal');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'blurWarningModal';
    overlay.style.cssText = `
        position: fixed; inset: 0; background: rgba(0,0,0,0.75);
        display: flex; align-items: center; justify-content: center;
        z-index: 99999; backdrop-filter: blur(4px);
    `;

    overlay.innerHTML = `
        <div style="background: #ffffff; border-radius: 16px; padding: 24px; max-width: 380px; width: 90%; text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.3); border: 2px solid #f59e0b;">
            <div style="font-size: 40px; margin-bottom: 8px;">⚠️</div>
            <h3 style="font-size: 18px; font-weight: 800; color: #1e293b; margin: 0 0 8px;">${_t('fk_blur_warning_title') || '写真が少しブレています'}</h3>
            <p style="font-size: 13px; color: #64748b; line-height: 1.5; margin: 0 0 20px;">
                ${_t('fk_blur_warning_desc') || '文字やQRコードがぼやけている可能性があります。<br>このまま登録しますか？'}
            </p>
            <div style="display: flex; gap: 10px;">
                <button id="blurRetakeBtn" style="flex: 1; padding: 12px; border: 1.5px solid #cbd5e1; border-radius: 10px; background: #f8fafc; font-weight: 700; color: #334155; font-size: 14px; cursor: pointer;">
                    ${_t('fk_btn_blur_retake') || '📷 撮り直す'}
                </button>
                <button id="blurProceedBtn" style="flex: 1; padding: 12px; border: none; border-radius: 10px; background: #2563eb; font-weight: 700; color: #ffffff; font-size: 14px; cursor: pointer;">
                    ${_t('fk_btn_blur_proceed') || 'このまま使用'}
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(overlay);

    overlay.querySelector('#blurRetakeBtn').onclick = () => {
        overlay.remove();
        if (typeof onRetake === 'function') onRetake();
    };

    overlay.querySelector('#blurProceedBtn').onclick = () => {
        overlay.remove();
        if (typeof onProceed === 'function') onProceed();
    };
}

// --- Background Photo Upload Queue ---
const photoUploadQueue = [];
let isUploadingPhotos = false;

function enqueueBackgroundPhotoUpload(itemId) {
    if (!itemId) return;
    if (!photoUploadQueue.includes(itemId)) {
        photoUploadQueue.push(itemId);
    }
    processBackgroundPhotoQueue();
}

async function processBackgroundPhotoQueue() {
    if (isUploadingPhotos || photoUploadQueue.length === 0) return;
    isUploadingPhotos = true;

    while (photoUploadQueue.length > 0) {
        const itemId = photoUploadQueue.shift();
        try {
            await uploadSinglePhotoWithRetry(itemId, 3);
        } catch (err) {
            console.warn(`Background photo upload failed for ${itemId}:`, err);
        }
    }

    isUploadingPhotos = false;
}

// Small JPEG for list thumbnails (made from the local photo, so no cross-site image read is needed)
function makePhotoThumbnail(base64, maxSize = 160, quality = 0.7) {
    return new Promise(resolve => {
        if (!base64 || !String(base64).startsWith('data:image')) return resolve('');
        const img = new Image();
        img.onload = () => {
            try {
                const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(img.width * scale));
                canvas.height = Math.max(1, Math.round(img.height * scale));
                canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/jpeg', quality));
            } catch (e) {
                resolve('');
            }
        };
        img.onerror = () => resolve('');
        img.src = base64;
    });
}

// Thumbnail URL for list views; full photo only as fallback
function getThumbUrl(doc, edit) {
    return (doc && doc.imageThumbUrl) || (edit && edit.photoThumbUrl) || (doc && (doc.imageUrl || doc.photoUrl)) || (edit && edit.photoUrl) || '';
}

async function uploadLabelPhotoToServer(base64, lotNo, hinban, itemId) {
    if (!base64) return '';
    const targetDate = state.selectedDate || new Date().toISOString().slice(0, 10);
    const targetMachine = state.machineName || 'PSA2';
    const targetWorker = state.workerName || 'worker';
    const targetLotNo = lotNo || 'nolot';
    const timestamp = Date.now();

    const filePath = `firstKojo/${targetDate}/${targetMachine}/${targetWorker}_${targetLotNo}_${timestamp}_materialLabel.jpg`;

    const payload = {
        base64: base64,
        thumbBase64: await makePhotoThumbnail(base64),
        filePath: filePath,
        date: targetDate,
        machine: targetMachine,
        worker: targetWorker,
        lotNo: targetLotNo,
        hinban: hinban || '',
        itemId: itemId || ''
    };

    const res = await fetch(`${serverURL}/api/firstkojo/upload-label-photo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });

    if (!res.ok) throw new Error(`Upload failed HTTP ${res.status}`);
    const data = await res.json();
    const publicUrl = data.url || data.photoUrl || data.imageUrl || '';
    state.lastPhotoThumbUrl = data.thumbUrl || '';
    if (publicUrl && itemId) {
        setItemEdit(itemId, { photoUrl: publicUrl, photoThumbUrl: data.thumbUrl || '', hasPhoto: true });
        try {
            await firstKojoPhotoDB.updatePhoto(itemId, { photoUrl: publicUrl, status: 'uploaded' });
        } catch (e) { }
    }
    return publicUrl;
}

async function uploadSinglePhotoWithRetry(itemId, maxRetries = 3) {
    const record = await firstKojoPhotoDB.getPhoto(itemId);
    if (!record || !record.base64) return;
    if (record.status === 'uploaded' && record.photoUrl) return;

    await firstKojoPhotoDB.updatePhoto(itemId, { status: 'uploading' });

    let attempts = record.uploadAttempts || 0;
    let uploadedUrl = null;
    let uploadedThumbUrl = '';

    for (let i = attempts; i < maxRetries; i++) {
        try {
            const timestamp = record.timestamp || Date.now();
            const targetDate = record.date || state.selectedDate || new Date().toISOString().slice(0, 10);
            const targetMachine = record.machine || state.machineName || 'PSA2';
            const targetWorker = record.worker || state.workerName || 'worker';
            const targetLotNo = record.lotNo || 'nolot';

            const filePath = `firstKojo/${targetDate}/${targetMachine}/${targetWorker}_${targetLotNo}_${timestamp}_materialLabel.jpg`;

            const payload = {
                base64: record.base64,
                thumbBase64: await makePhotoThumbnail(record.base64),
                filePath: filePath,
                date: targetDate,
                machine: targetMachine,
                worker: targetWorker,
                lotNo: targetLotNo,
                hinban: record.hinban || '',
                itemId: itemId
            };

            const res = await fetch(`${serverURL}/api/firstkojo/upload-label-photo`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }

            const data = await res.json();
            if (data.success && (data.url || data.imageUrl || data.photoUrl)) {
                uploadedUrl = data.url || data.imageUrl || data.photoUrl;
                uploadedThumbUrl = data.thumbUrl || '';
                break;
            } else {
                throw new Error(data.error || 'No URL returned');
            }
        } catch (err) {
            attempts++;
            await firstKojoPhotoDB.updatePhoto(itemId, { uploadAttempts: attempts });
            console.warn(`⚠️ Upload attempt ${attempts}/${maxRetries} failed for ${itemId}:`, err.message);
            if (i < maxRetries - 1) {
                const delay = Math.pow(2, i) * 1000 + Math.random() * 500;
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }

    if (uploadedUrl) {
        await firstKojoPhotoDB.updatePhoto(itemId, {
            status: 'uploaded',
            photoUrl: uploadedUrl
        });
        setItemEdit(itemId, { photoUrl: uploadedUrl, photoThumbUrl: uploadedThumbUrl, hasPhoto: true });
        console.log(`✅ Background upload finished for ${itemId}: ${uploadedUrl}`);
    } else {
        await firstKojoPhotoDB.updatePhoto(itemId, { status: 'failed' });
    }
}

// --- Native Device Camera Capture ---
function triggerNativeCameraForModal() {
    const validation = validateModalRequiredFields();
    if (!validation.isValid) {
        const missingNames = validation.missing.map(m => `・${m.name}`).join('\n');
        const alertMsg = _t('fk_camera_all_req_alert') || '以下の必須項目が未入力です。全項目の入力が完了するまで写真撮影に進めません：';
        alert(`${alertMsg}\n\n${missingNames}`);
        return;
    }
    const fileInput = document.getElementById('modalRollCameraInput');
    if (fileInput) {
        state.cameraMode = 'legacy';
        fileInput.click();
    }
}

function handleModalRollCameraCapture(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (e) => {
        const base64 = e.target?.result;
        if (!base64) return;

        const ctx = state.currentModalRollContext;
        if (!ctx) return;
        const photoFirst = state.cameraMode === 'photoFirst';
        const proceed = () => photoFirst ? onLabelPhotoTaken(base64) : savePhotoAndEnqueue(ctx, base64);

        // 1. Run blur detection
        const blurResult = await detectBlur(base64, 60);
        if (blurResult.isBlurry) {
            showBlurWarning(blurResult.score,
                () => {
                    // User chose Retake -> re-trigger camera
                    if (photoFirst) startLabelPhoto(); else triggerNativeCameraForModal();
                },
                () => {
                    // User chose Ignore -> proceed
                    proceed();
                }
            );
        } else {
            proceed();
        }
    };
    reader.readAsDataURL(file);

    // Clear input value so taking photo again triggers onchange
    event.target.value = '';
}

async function savePhotoAndEnqueue(ctx, base64) {
    const { itemId, rIdx, item, group } = ctx;
    const lotNoVal = getItemEdit(itemId, item).lotNo || `${(state.selectedDate || '').replace(/-/g, '').slice(2)}-${item.rollIndex || rIdx + 1}`;

    // 0. Take a copy of this roll's modal values now: the worker may open the next roll
    //    while this one is still being added in the background.
    const snap = captureModalSnapshot(ctx);
    snap.photoBase64 = base64;

    // 1. Save directly into IndexedDB (zero localStorage bloat)
    await firstKojoPhotoDB.savePhoto(itemId, {
        base64: base64,
        date: state.selectedDate,
        machine: state.machineName || 'PSA2',
        worker: state.workerName || 'worker',
        lotNo: lotNoVal,
        hinban: item.hinban || group?.hinban || '',
        kizai: item.kizai || group?.kizai || '',
        timestamp: Date.now(),
        status: 'pending'
    });

    state.capturedPhotoBase64 = base64;

    // 2. Mark lightweight photo indicator in item edit (NO base64 in localStorage!)
    setItemEdit(itemId, { hasPhoto: true });

    // 3. Immediately turn the camera button/pill on the list item from red to green
    const row = document.querySelector(`.batch-roll-row[data-item-id="${itemId}"]`);
    if (row) {
        const pill = row.querySelector('.flat-camera-pill');
        if (pill) {
            pill.className = 'flat-camera-pill is-shot';
            pill.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2 3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg> 撮影済`;
        }
    }
    const tableRow = document.querySelector(`.history-schedule-table tr.item-row[data-item-id="${itemId}"]`);
    if (tableRow) {
        tableRow.classList.add('is-processed');
        tableRow.title = '処理済み (キューに追加済)';
    }

    // 4. Submit and enqueue roll (in the background card)
    await submitModalRollToQueue(snap);

    // 5. Enqueue background upload to Firebase Storage with auto-retry
    enqueueBackgroundPhotoUpload(itemId);
}

// Fallbacks for camera modal if referenced
function closeWebcamModal() {
    const modal = document.getElementById('nativeCameraModal');
    if (modal) modal.classList.remove('open');
    if (state.cameraStream) {
        try { state.cameraStream.getTracks().forEach(t => t.stop()); } catch (e) { }
        state.cameraStream = null;
    }
}

function openRollPhotoCapture(itemId, gIdx, rIdx, event) {
    if (event) event.stopPropagation();
    openMaterialFeedModalForRollItem(itemId, gIdx, rIdx, event);
    setTimeout(() => triggerNativeCameraForModal(), 200);
}

async function openPhotoEnlarged(url) {
    const ctx = state.currentModalRollContext;
    let targetUrl = url;

    if (!targetUrl && ctx?.itemId) {
        const dbRecord = await firstKojoPhotoDB.getPhoto(ctx.itemId);
        targetUrl = dbRecord?.base64 || dbRecord?.photoUrl;
    }

    if (!targetUrl) {
        const edit = ctx ? getItemEdit(ctx.itemId, ctx.item) : null;
        targetUrl = edit?.photoUrl || state.uploadedPhotoUrl;
    }
    if (!targetUrl) return;

    const modal = document.getElementById('imagePreviewModal');
    const img = document.getElementById('enlargedPreviewImg');
    if (modal && img) {
        img.src = targetUrl;
        modal.classList.add('open', 'active');
        modal.style.display = 'flex';
    }
}

function closePhotoEnlarged() {
    const modal = document.getElementById('imagePreviewModal');
    if (modal) {
        modal.classList.remove('open', 'active');
        modal.style.display = 'none';
    }
}

// Background image loader with exponential retry and IndexedDB fallback
function handleThumbImgError(imgEl, originalUrl, itemId) {
    if (!imgEl) return;
    const maxRetries = 6;
    const currentRetry = Number(imgEl.dataset.retryCount || 0);

    // Fade out broken state and show loading pulse skeleton
    imgEl.style.opacity = '0.3';
    imgEl.classList.add('img-loading-pulse');

    // 1. If local IndexedDB has the photo base64, display it immediately
    if (itemId && typeof firstKojoPhotoDB !== 'undefined' && currentRetry === 0) {
        firstKojoPhotoDB.getPhoto(itemId).then(rec => {
            if (rec && rec.base64) {
                imgEl.src = rec.base64;
                imgEl.style.opacity = '1';
                imgEl.classList.remove('img-loading-pulse');
                imgEl.dataset.fallbackLoaded = 'true';
            }
        }).catch(() => { });
    }

    if (currentRetry >= maxRetries) {
        console.warn('⚠️ Thumbnail image load failed after max retries:', originalUrl);
        if (imgEl.dataset.fallbackLoaded !== 'true') {
            imgEl.style.opacity = '0.4';
            imgEl.classList.remove('img-loading-pulse');
        }
        return;
    }

    imgEl.dataset.retryCount = currentRetry + 1;
    const delay = Math.min(1000 * Math.pow(1.5, currentRetry), 8000);

    setTimeout(() => {
        const cleanUrl = originalUrl || imgEl.dataset.src || '';
        if (!cleanUrl) return;
        const testImg = new Image();
        const sep = cleanUrl.includes('?') ? '&' : '?';
        const retryUrl = `${cleanUrl}${sep}_t=${Date.now()}`;

        testImg.onload = () => {
            imgEl.src = retryUrl;
            imgEl.style.opacity = '1';
            imgEl.classList.remove('img-loading-pulse');
            imgEl.dataset.retryCount = '0';
        };
        testImg.onerror = () => {
            handleThumbImgError(imgEl, cleanUrl, itemId);
        };
        testImg.src = retryUrl;
    }, delay);
}

// Copy of the material modal's values for one roll (the modal may be reused for the next roll
// while this one is still being added).
function captureModalSnapshot(ctx = state.currentModalRollContext) {
    return {
        ctx,
        lotNo: state.currentModalLotNo,
        rawQR: state.currentModalRawQR || document.getElementById('feedRawQRInput')?.value?.trim() || '',
        bicho: state.currentModalBicho,
        hinban: state.currentModalHinban,
        socho: state.currentModalSocho,
        shiki: state.currentModalShiki,
        photoBase64: state.capturedPhotoBase64
    };
}

// --- Enqueue Roll from Modal ---
async function submitModalRollToQueue(snapArg) {
    const snap = (snapArg && snapArg.ctx) ? snapArg : captureModalSnapshot();
    const ctx = snap.ctx;
    if (!ctx || !ctx.item) {
        alert('対象の巻きが選択されていません。');
        return;
    }

    if (!state.workerName) {
        alert('作業者が選択されていません。ユーザー設定タブで作業者を選択してください。');
        switchMainTab(0);
        return;
    }

    const { itemId, gIdx, rIdx, item, group } = ctx;

    // Duplicate check: verify if already enqueued or in progress across any tablet
    if (isRollEnqueuedOrProcessed(item, group, gIdx, rIdx)) {
        alert('この巻きは既にキューに追加または処理されています。');
        closeMaterialFeedModal();
        await fetchProductionQueue();
        return;
    }

    const edit = getItemEdit(itemId, item);

    // 1. Validate all 5 required fields (3 lengths, lot, hinban)
    const validation = validateModalRequiredFields(ctx);
    if (!validation.isValid) {
        const missingNames = validation.missing.map(m => `・${m.name}`).join('\n');
        const alertMsg = _t('fk_queue_all_req_alert') || '投入キューへの登録には全5項目の入力が必須です：';
        alert(`${alertMsg}\n\n${missingNames}`);
        return;
    }

    // 1.1 Priority order validation check
    const priorityCheck = checkSchedulePriorityOrder(item, gIdx, rIdx);
    if (!priorityCheck.canProceed) {
        const skipped = priorityCheck.skippedItems;
        const rollUnit = _t('fk_roll_unit') || '巻';
        const skippedListText = skipped.map(s => `  ・#${s.orderIndex}: ${s.kizai || 'Item'} (${s.rollIndex}/${s.totalRolls} ${rollUnit})`).join('\n');
        const skipPrefix = _t('fk_priority_cannot_skip_prefix') || '⚠️ Cannot skip:';
        const blockedMsg = _t('fk_priority_queue_blocked') || 'Please feed or exclude them before adding to queue.';
        alert(`${skipPrefix}\n${skippedListText}\n\n${blockedMsg}`);
        return;
    }

    // 2. Validate photo presence (IndexedDB or edit state)
    const dbPhoto = await firstKojoPhotoDB.getPhoto(itemId);
    if (!edit.hasPhoto && !dbPhoto && !edit.photoUrl) {
        alert('原材料ラベルの写真撮影が必須です。');
        return;
    }

    // From here on it runs in the background: close the input modal (only if it still shows
    // this roll) and show a small progress card; the worker can go on with the next roll.
    if (state.currentModalRollContext === ctx) hideMaterialFeedModal();
    if (!state.enqueuingItemIds) state.enqueuingItemIds = new Set();
    state.enqueuingItemIds.add(itemId);
    // hide this roll from the list right away (it comes back if adding fails)
    try { renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00'); } catch (e) { console.warn('list refresh failed', e); }
    const task = showQueueAddingModal(item, ctx, snap.photoBase64 || edit?.photoBase64 || dbPhoto?.base64 || edit.photoUrl);
    const finishModal = () => { if (state.currentModalRollContext === ctx) closeMaterialFeedModal(); };

    try {
        let photoUrl = edit.photoUrl || dbPhoto?.photoUrl || '';
        const lotNoVal = (snap.lotNo || edit.lotNo || '').trim();
        const kizaiCode = group?.kizai || item.kizai || group?.hinban || item.hinban || snap.hinban || '';
        const rollIdx = item.rollIndex || (rIdx + 1);

        // Upload photo to Firebase immediately if not yet uploaded, ensuring MongoDB gets the URL
        if ((!photoUrl || !photoUrl.startsWith('http')) && (dbPhoto?.base64 || edit?.photoBase64 || snap.photoBase64)) {
            const rawBase64 = dbPhoto?.base64 || edit?.photoBase64 || snap.photoBase64;
            try {
                photoUrl = await uploadLabelPhotoToServer(rawBase64, lotNoVal, kizaiCode, itemId);
            } catch (upErr) {
                console.warn('⚠️ Direct photo upload before enqueue failed, will retry in background:', upErr);
            }
        }

        const rawQRVal = snap.rawQR || edit.qrScanned || '';

        const parsedBicho = parseFloat(snap.bicho);
        const bichoVal = !isNaN(parsedBicho) ? parsedBicho : (parseFloat(edit?.bicho || edit?.meters || item?.meters) || 0);

        const enqueuePayload = {
            date: state.selectedDate,
            machine: state.machineName || 'PSA2',
            worker: state.workerName || '作業者',
            workerRoles: getWorkerRolesPayload(),
            groupId: group?.groupId || item.groupId || item.id,
            itemId: itemId,
            orderIndex: item.orderIndex || (rIdx + 1),
            hinban: group?.hinban || item.hinban || snap.hinban || '',
            hinmei: item.hinmei || '',
            kizai: kizaiCode,
            color: item.color || group?.color || '',
            zuban: item.zuban || group?.zuban || '',
            okyakuHinban: item.okyakuHinban || '',
            labelHinban: item.labelHinban || '',
            shippingDest: item.shippingDest || group?.shippingDest || '',
            totalRolls: Number(item.totalRolls) || Number(group?.items?.length) || 1,
            totalMeters: Number(group?.totalMeters) || bichoVal,
            rollMeters: bichoVal,
            meters: bichoVal,
            socho: snap.socho || '',
            shiki: snap.shiki || '0',
            bicho: bichoVal,
            rollIndex: rollIdx,
            lotNo: lotNoVal,
            rawMaterialQR: rawQRVal,
            rawMaterialLength: String(bichoVal),
            manufacturerUid: '',
            imageUrl: photoUrl || '',
            imageThumbUrl: (getItemEdits()[itemId] || {}).photoThumbUrl || '',
            labelRead: (getItemEdits()[itemId] || {}).labelRead || undefined
        };

        console.log('Enqueueing single roll to queue:', enqueuePayload);

        const res = await fetch(`${serverURL}/api/production/queue/enqueue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(enqueuePayload)
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
        }

        const data = await res.json();
        if (!data.success) {
            throw new Error(data.error || 'キュー追加に失敗しました');
        }

        const mongoId = data._id || data.item?._id || '';
        const assignedStatus = data.item?.status || 'in-progress';
        const assignedUniqueID = data.uniqueID || data.item?.uniqueID || '';
        const timeNow = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });

        if (data.alreadyEnqueued) {
            setItemEdit(itemId, {
                enqueued: true,
                enqueuedAt: timeNow,
                mongoProductionId: mongoId,
                uniqueID: assignedUniqueID,
                status: assignedStatus,
                photoUrl: data.item?.photoUrl || photoUrl || ''
            });
            setQueueAddingModalSuccess(`#${item.orderIndex || rollIdx} は既にキューに追加されています`, task);
            closeQueueAddingModal(task, 2500);
            finishModal();
            await fetchProductionQueue();
            renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
            updateHistoryBadges();
            showToast(`ℹ️ #${item.orderIndex || rollIdx} は既にキューに追加されています`, 'info', 3000);
            return;
        }

        setItemEdit(itemId, {
            enqueued: true,
            enqueuedAt: timeNow,
            mongoProductionId: mongoId,
            uniqueID: assignedUniqueID,
            status: assignedStatus,
            lotNo: lotNoVal,
            hinban: snap.hinban || item.hinban || '',
            kizai: kizaiCode,
            orderIndex: item.orderIndex || (rIdx + 1),
            rollIndex: rollIdx,
            socho: snap.socho || '',
            shiki: snap.shiki || '0',
            bicho: bichoVal,
            meters: bichoVal,
            rawMaterialQR: rawQRVal,
            rawQR: rawQRVal,
            photoUrl: photoUrl || ''
        });

        notifyPdfDisplayer(item, item.zuban);

        setQueueAddingModalSuccess(`#${item.orderIndex || rollIdx} をキューに追加しました`, task);
        closeQueueAddingModal(task, 2500);
        finishModal();

        await fetchProductionQueue();
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        updateHistoryBadges();

    } catch (err) {
        console.error('Error submitting modal roll to queue:', err);
        // stays on screen until tapped; the roll is not in the queue, so it can be fed again
        setQueueAddingModalError(`投入エラー: ${err.message}（もう一度投入してください）`, task);
        showToast(`投入エラー #${item.orderIndex || ''}: ${err.message}`, 'error', 6000);
        // show the roll on the list again so it can be fed again
        state.enqueuingItemIds.delete(itemId);
        try { renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00'); } catch (e) { console.warn('list refresh failed', e); }
    } finally {
        state.enqueuingItemIds.delete(itemId);
    }
}

// Alias for legacy calls
const submitFeedAndEnqueue = submitModalRollToQueue;

// --- Exclude Roll from Modal ---
function excludeCurrentModalRoll() {
    const ctx = state.currentModalRollContext;
    if (!ctx || !ctx.itemId) return;

    const { itemId, rIdx, item } = ctx;
    const edit = getItemEdit(itemId, item);
    const newExcluded = !edit.isExcluded;

    setItemEdit(itemId, { isExcluded: newExcluded });
    const found = findRollForItemId(itemId, ctx.gIdx, rIdx);
    syncRollExcludeToServer(itemId, item || found.item, ctx.group || found.group, newExcluded);
    closeMaterialFeedModal();

    showToast(newExcluded ? `Roll #${item.rollIndex || (rIdx + 1)} を除外しました（履歴タブで復帰可能）` : `Roll #${item.rollIndex || (rIdx + 1)} を復帰しました`, 'info', 2500);

    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    updateHistoryBadges();
}

// --- Visual Staging Queue Dock ---
function toggleStagingQueueCollapse() {
    const dock = document.getElementById('stagingQueueDock');
    const btn = document.getElementById('btnStagingQueueToggle');
    if (!dock) return;

    dock.classList.toggle('collapsed');
    const isCollapsed = dock.classList.contains('collapsed');
    state.isQueueCollapsed = isCollapsed;
    localStorage.setItem('firstkojo_queue_collapsed', String(isCollapsed));

    if (btn) btn.textContent = isCollapsed ? '▼' : '▲';
}

function checkAndSyncActiveInProgress(queue) {
    if (!Array.isArray(queue) || queue.length === 0) return;
    const activeItem = queue.find(it => it && (it.status === 'active' || it.status === 'in-progress'));
    if (!activeItem) return;

    const activeUniqueKey = String(activeItem._id || activeItem.itemId || `${activeItem.hinban}_${activeItem.rollIndex}`);
    if (state.lastActiveRollKey !== activeUniqueKey) {
        state.lastActiveRollKey = activeUniqueKey;
        console.log(`📡 In-progress roll active/changed: [${activeItem.hinban || activeItem.kizai}] (Roll #${activeItem.rollIndex}, Order #${activeItem.orderIndex}) -> Triggering pdfDisplayer`);

        // Resolve zuban if not on the item directly
        let zuban = activeItem.zuban;
        if (!zuban && state.scheduledItems) {
            const matched = state.scheduledItems.find(s =>
                (activeItem.itemId && s.id === activeItem.itemId) ||
                (s.hinban === activeItem.hinban && (Number(s.rollIndex) === Number(activeItem.rollIndex) || Number(s.orderIndex) === Number(activeItem.orderIndex))) ||
                (s.kizai === activeItem.kizai && Number(s.orderIndex) === Number(activeItem.orderIndex))
            );
            if (matched && matched.zuban) zuban = matched.zuban;
        }

        const itemForDisplayer = {
            ...activeItem,
            type: activeItem.type || 'hinban',
            hinban: activeItem.hinban || activeItem.kizai,
            zuban: zuban || activeItem.zuban || ''
        };

        // Notify pdfDisplayer to display blueprint / drawings
        notifyPdfDisplayer(itemForDisplayer, zuban);

        // Pre-load Info tab so clicking Info immediately displays current active in-progress item
        state.selectedItem = itemForDisplayer;
        sessionStorage.setItem('firstkojo_nippo_selected_item', JSON.stringify(itemForDisplayer));
        if (state.currentMainTab === 3) {
            loadItemDetail(itemForDisplayer);
        }
    }
}

async function fetchProductionQueue() {
    try {
        const machine = state.machineName || 'PSA2';
        const res = await fetch(`${serverURL}/api/production/queue?date=${encodeURIComponent(state.selectedDate)}&machine=${encodeURIComponent(machine)}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.success && Array.isArray(data.queue)) {
            state.stagingQueue = data.queue;
            renderStagingQueue();
            if (state.scheduledItems && state.scheduledItems.length > 0) {
                renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
            }
            renderHistoryList();
            updateHistoryBadges();

            // Auto-trigger pdfDisplayer when an item transitions to in-progress or a new in-progress is detected
            checkAndSyncActiveInProgress(data.queue);

            // Check if monitor is still blank while items are queued/processing
            checkBlankMonitorWarning();

            // TR-W1000: record temp/humidity on rolls that just started or finished
            trwCheckQueue(data.queue);
            if (state.currentMainTab === 5) renderProductionTab();
        }
    } catch (err) {
        console.warn('⚠️ Could not fetch production queue:', err);
    }
}

// -----------------------------------------------------
// TR-W1000 temp/humidity (Production tab)
// The PSA2 miniPC reads the KEYENCE TR-W1000 screen (ioT/trw_ocr, port 5056).
// When a roll starts or finishes, this tablet reads it once and saves it on the roll:
//   trwReadings.start / trwReadings.end  (firstFactoryProduction + firstFactoryQueue)
// Each reading: ambientTemp, ambientHumidity, ovenTemp1-3, capturedAt, eventAt, lateSec, ocrStatus,
// and since 2026-12-18 the PSA2 line values (PSA_LINE_TILES keys) + metersRun.
// Roll length: trwReadings.lengthM = the 計数器 peak before the worker's RESET (server counterMeters);
// only when there is no counter value: metersRun at end - at start.
// Nothing is saved while a roll runs: the miniPC keeps one line per minute on its disk.
// When the roll has finished, its per-minute readings from the miniPC's log are added once:
//   trwReadings.perMinute: [{ at, ambientTemp, ..., ocrStatus }], trwReadings.perMinuteCount
// -----------------------------------------------------
const TRW_IP_LOOKUP_URL = 'https://script.google.com/macros/s/AKfycbyC6-KiT3xwGiahhzhB-L-OOL8ufG0WqnT5mjEelGBKGnbiqVAS6qjT78FlzBUHqTn3Gg/exec';
const TRW_PORT = 5056;
const TRW_FETCH_TIMEOUT_MS = 2500;
// Production tab display only (no saving): one read every second while the tab is open.
// Tablet -> miniPC over the factory LAN (no cloud): the miniPC answers from memory, it reads
// the PLC once a second. Only the numbers and the status line are updated on each read.
// Start / end readings never use this: they read the recorder fresh at that exact moment.
const TRW_LIVE_POLL_MS = 1000;
// When the miniPC does not answer, look its IP up again (IP sheet, cloud) at most this often
const TRW_IP_RELOOKUP_MS = 60 * 1000;
// A finished roll gets an end reading only if the tablet sees it finish within this time.
// Later than that the oven may have changed, so no reading is better than a wrong one.
const TRW_END_WINDOW_MS = 3 * 60 * 1000;
const TRW_START_WINDOW_MS = 3 * 60 * 1000;
// Per-minute readings are uploaded ONCE per roll, when it has finished (trwReadings.perMinute).
// If this tablet missed the end, it fills them in later while the miniPC still has its log.
const TRW_MINUTES_BACKFILL_MS = 2 * 24 * 3600 * 1000;
// Tablet vs server clock difference allowed when deciding a roll has finished
const TRW_CLOCK_SKEW_MS = 2 * 60 * 1000;
// Re-check the queue already on the tablet this often, so a missed start/end/minutes save is
// retried even when no queue update arrives (the server keeps what is already stored).
const TRW_RECHECK_MS = 30 * 1000;
const TRW_FIELDS = [
    { key: 'ambientTemp', label: '室温', en: 'Ambient', unit: '°C' },
    { key: 'ambientHumidity', label: '湿度', en: 'Humidity', unit: '%' },
    { key: 'ovenTemp1', label: '炉 1', en: 'Oven 1', unit: '°C' },
    { key: 'ovenTemp2', label: '炉 2', en: 'Oven 2', unit: '°C' },
    { key: 'ovenTemp3', label: '炉 3', en: 'Oven 3', unit: '°C' }
];
// PSA2 line values from the same miniPC (PLC, since 2026-12-18). Gaps are L / R pairs.
// Saved with the start/end readings and in perMinute; roll length = trwReadings.lengthM (server).
const PSA_LINE_TILES = [
    { keys: ['lineSpeed'], label: 'ラインスピード', en: 'Line speed', unit: 'm/min' },
    { keys: ['gapLami1L', 'gapLami1R'], label: 'ラミネート1 L / R', en: 'Gap 1', unit: 'mm' },
    { keys: ['gapLami2L', 'gapLami2R'], label: 'ラミネート2 L / R', en: 'Gap 2', unit: 'mm' },
    { keys: ['gapLami3L', 'gapLami3R'], label: 'ラミネート3 L / R', en: 'Gap 3', unit: 'mm' },
    { keys: ['gapConveyor'], label: 'コンベアギャップ', en: 'Conveyor gap', unit: 'mm' },
    { keys: ['windTension'], label: '巻取張力', en: 'Tension', unit: '%' },
    { keys: ['windLength'], label: '計数器 (巻取長さ)', en: 'Roll counter (wound length)', unit: 'm' }, // DM15741 = the 計数器 the worker resets per roll
    { keys: ['rollTemp', 'rollTempTarget'], label: 'ロール温度 / 目標', en: 'Roll temp', unit: '°C' }
];
// Every number kept on a reading (metersRun = the miniPC's own meters counter)
const TRW_SAVE_KEYS = [
    ...TRW_FIELDS.map(f => f.key),
    ...PSA_LINE_TILES.flatMap(t => t.keys),
    'metersRun'
];

const trw = {
    ip: null,
    ipLookup: null,     // pending IP lookup promise
    live: null,         // last /api/trw/live response
    liveAt: 0,
    online: false,
    error: '',
    pending: new Set(), // "<rollId>:<phase>" being saved
    pollTimer: null,
    liveBusy: false,    // a live read is in flight (reads never overlap)
    lastIpLookupAt: 0
};

async function resolveTrwIp(force = false) {
    if (trw.ip && !force) return trw.ip;
    if (trw.ipLookup) return trw.ipLookup;
    trw.ipLookup = (async () => {
        try {
            const machine = state.machineName || 'PSA2';
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), 4500);
            const res = await fetch(`${TRW_IP_LOOKUP_URL}?filter=${encodeURIComponent(machine)}&_t=${Date.now()}`, { signal: controller.signal });
            clearTimeout(t);
            const ip = (await res.text()).replace(/"/g, '').trim();
            if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) trw.ip = ip;
            else console.warn('⚠️ TR-W1000: IP lookup did not return an IP:', ip);
        } catch (err) {
            console.warn('⚠️ TR-W1000: IP lookup failed:', err.message);
        } finally {
            trw.ipLookup = null;
        }
        return trw.ip;
    })();
    return trw.ipLookup;
}

// One live read from the miniPC. Returns the response JSON, or null.
async function fetchTrwLive() {
    const ip = await resolveTrwIp();
    if (!ip) {
        trw.online = false;
        trw.error = 'miniPC IP 不明 (IP lookup failed)';
        return null;
    }
    try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), TRW_FETCH_TIMEOUT_MS);
        const res = await fetch(`http://${ip}:${TRW_PORT}/api/trw/live`, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(t);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        trw.live = data;
        trw.liveAt = Date.now();
        trw.online = data.status === 'ok' || data.ocrStatus === 'ok' || data.ocrStatus === 'degraded';
        trw.error = trw.online ? '' : (data.status === 'offline' ? '記録計オフライン (recorder offline)' : `OCR: ${data.ocrStatus || '?'}`);
        return data;
    } catch (err) {
        trw.online = false;
        trw.error = `miniPC ${ip}:${TRW_PORT} 接続不可 (${err.name === 'AbortError' ? 'timeout' : err.message})`;
        // the miniPC may have a new IP: look it up again (not more than once a minute)
        if (Date.now() - trw.lastIpLookupAt > TRW_IP_RELOOKUP_MS) {
            trw.lastIpLookupAt = Date.now();
            resolveTrwIp(true);
        }
        return null;
    }
}

// Reading to save, or null when there is no usable value.
function buildTrwReading(data, eventEpoch) {
    if (!data || !data.values) return null;
    const reading = { capturedAt: new Date().toISOString(), ocrStatus: data.ocrStatus || '', sourceIp: trw.ip || '' };
    let has = false;
    for (const key of TRW_SAVE_KEYS) {
        const v = key === 'metersRun' ? data.metersRun : data.values[key];
        reading[key] = (typeof v === 'number' && isFinite(v)) ? v : null;
        if (reading[key] !== null) has = true;
    }
    if (!has) return null;
    if (eventEpoch) reading.eventAt = new Date(eventEpoch).toISOString();
    return reading;
}

// Per-minute readings the miniPC logged between two times (its log keeps 3 days).
// Returns an array (possibly empty), or null when the miniPC could not be asked (retry later).
async function fetchTrwMinutes(fromEpoch, toEpoch) {
    const ip = await resolveTrwIp();
    if (!ip) return null;
    try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(`http://${ip}:${TRW_PORT}/api/trw/minutes?from=${Math.floor(fromEpoch)}&to=${Math.ceil(toEpoch)}`, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(t);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !Array.isArray(data.minutes)) throw new Error(data.error || `HTTP ${res.status}`);
        return data.minutes;
    } catch (err) {
        console.warn(`⚠️ TR-W1000: could not get per-minute log from ${ip}:`, err.message);
        return null;
    }
}

// Save TR-W1000 data on a roll in ONE request:
//   withReading -> read the recorder now, save as trwReadings.<phase>
//   withMinutes -> (finished rolls) the roll's minutes from start to end, saved as trwReadings.perMinute
async function saveTrwReading(item, phase, eventEpoch, force = false, opts = {}) {
    if (!item || !item._id) return false;
    const withReading = opts.withReading !== false;
    const withMinutes = Boolean(opts.withMinutes);
    const key = `${item._id}:${phase}`;
    if (trw.pending.has(key)) return false;
    trw.pending.add(key);
    try {
        const body = { _id: item._id, phase, force };
        if (withReading) {
            const reading = buildTrwReading(await fetchTrwLive(), eventEpoch);
            if (reading) body.reading = reading;
            else console.warn(`⚠️ TR-W1000: no reading for roll ${item._id} (${phase}) - ${trw.error || 'no values'}; will retry on the next queue update`);
        }
        if (withMinutes) {
            const minutes = await fetchTrwMinutes(item.startEpoch, trwRollEndEpoch(item));
            if (minutes) body.perMinute = minutes;
        }
        if (!body.reading && !body.perMinute) return false;

        const res = await fetch(`${serverURL}/api/production/queue/trw-reading`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        // Keep the local copy in step (the server keeps what is already stored unless forced)
        if (data.saved) {
            const patch = {};
            if (data.reading) patch[phase] = data.reading;
            if (data.perMinuteCount !== null && data.perMinuteCount !== undefined) patch.perMinuteCount = data.perMinuteCount;
            if (data.lengthM !== null && data.lengthM !== undefined) patch.lengthM = data.lengthM;
            for (const target of [item, (state.stagingQueue || []).find(q => String(q._id) === String(item._id))]) {
                if (target) target.trwReadings = { ...(target.trwReadings || {}), ...patch };
            }
            console.log(`🌡️ TR-W1000 saved for [${item.hinban || item.kizai}] Roll #${item.rollIndex}:`, patch);
        }
        if (state.currentMainTab === 5) renderProductionTab();
        return true;
    } catch (err) {
        console.warn(`⚠️ TR-W1000: could not save ${phase} data for roll ${item._id}:`, err.message);
        return false;
    } finally {
        trw.pending.delete(key);
    }
}

function trwRollEndEpoch(it) {
    if (it.endEpoch) return Number(it.endEpoch);
    const t = Date.parse(it.completedAt || it.scrappedAt || '');
    return isNaN(t) ? null : t;
}

// Called after every queue refresh (live SSE updates + the 30 s safety poll).
function trwCheckQueue(queue) {
    if (!Array.isArray(queue)) return;
    const now = Date.now();
    for (const it of queue) {
        if (!it || !it._id) continue;
        const readings = it.trwReadings || {};
        const running = it.status === 'in-progress' || it.status === 'active';
        if (running && !readings.start) {
            // Only right after the start: later the miniPC fills it from its minute log
            // (a late "now" reading made a wrong start + roll length on 2026-12-21)
            if (it.startEpoch && now - Number(it.startEpoch) > TRW_START_WINDOW_MS) continue;
            saveTrwReading(it, 'start', it.startEpoch || null);
        } else if (it.status === 'completed' || it.status === 'scrapped') {
            const endEpoch = trwRollEndEpoch(it);
            // endEpoch comes from the server clock; the tablet clock can be a few seconds behind
            // (seen 2026-12-21: ~4 s), so only a clearly future end time is skipped.
            if (!endEpoch || now < endEpoch - TRW_CLOCK_SKEW_MS) continue;
            // End reading: only right after the end (later the oven may have changed)
            const needEnd = !readings.end && now - endEpoch <= TRW_END_WINDOW_MS;
            // Per-minute: any time while the miniPC still has the log (it keeps 3 days)
            const needMinutes = (readings.perMinuteCount === undefined || readings.perMinuteCount === null)
                && it.startEpoch && now - endEpoch <= TRW_MINUTES_BACKFILL_MS;
            if (needEnd || needMinutes) {
                saveTrwReading(it, 'end', endEpoch, false, { withReading: needEnd, withMinutes: needMinutes });
            }
        }
    }
}

// Retry missed TR-W / PLC saves without waiting for a queue update (any tab, screen on)
setInterval(() => {
    if (document.visibilityState === 'visible' && Array.isArray(state.stagingQueue) && state.stagingQueue.length) {
        trwCheckQueue(state.stagingQueue);
    }
}, TRW_RECHECK_MS);

// Live values while the Production tab is open
function startTrwLivePolling(readNow = true) {
    if (trw.pollTimer) return;
    const tick = async () => {
        if (document.visibilityState !== 'visible' || trw.liveBusy) return;
        trw.liveBusy = true;
        try {
            await fetchTrwLive();
        } finally {
            trw.liveBusy = false;
        }
        if (state.currentMainTab === 5) updateTrwLiveTiles();
    };
    if (readNow) tick();
    trw.pollTimer = setInterval(tick, TRW_LIVE_POLL_MS);
}

// Production tab 更新 button: read now and restart the 1 s timer from this moment
let trwManualRefreshBusy = false;
async function refreshTrwNow() {
    if (trwManualRefreshBusy) return;
    trwManualRefreshBusy = true;
    renderProductionTab();
    try {
        await fetchTrwLive();
    } finally {
        trwManualRefreshBusy = false;
        if (trw.pollTimer) {
            stopTrwLivePolling();
            startTrwLivePolling(false);
        }
        renderProductionTab();
    }
}

function stopTrwLivePolling() {
    if (trw.pollTimer) clearInterval(trw.pollTimer);
    trw.pollTimer = null;
}

function fmtTrwValue(v) {
    return (typeof v === 'number' && isFinite(v)) ? v.toFixed(1) : '—';
}

function trwReadingCells(r) {
    if (!r) return `<span class="trw-none">未記録</span>`;
    const time = fmtJstTime(r.capturedAt);
    const vals = TRW_FIELDS.map(f => `${fmtTrwValue(r[f.key])}`).join(' / ');
    return `<span class="trw-reading-time">${escapeHtml(time)}</span> <span class="trw-reading-vals">${escapeHtml(vals)}</span>`;
}

// What the live tiles and status line show right now
function trwLiveView() {
    const values = trw.live?.values || {};
    const fresh = trw.liveAt && (Date.now() - trw.liveAt) < 7000; // ~6 missed reads -> show as not live
    const ok = Boolean(trw.online && fresh);
    return {
        statusClass: ok ? 'ok' : (trw.liveAt ? 'bad' : 'wait'),
        statusText: ok
            ? `接続中 (Live) · ${new Date(trw.liveAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
            : (trw.error || '接続中... (Connecting)'),
        text: (keys) => keys.map(k => ok ? fmtTrwValue(values[k]) : '—').join(' / ')
    };
}

// Every second: change only the numbers + status line (no full re-render, the roll table keeps its scroll)
function updateTrwLiveTiles() {
    const box = document.getElementById('productionTrwContent');
    if (!box) return;
    const statusEl = document.getElementById('trwLiveStatus');
    if (!statusEl) { renderProductionTab(); return; }
    const live = trwLiveView();
    statusEl.className = `trw-status trw-status-${live.statusClass}`;
    const textEl = statusEl.querySelector('.trw-status-text');
    if (textEl) textEl.textContent = live.statusText;
    box.querySelectorAll('[data-trw-keys]').forEach(el => {
        const valueNode = el.firstChild;
        const text = live.text(el.dataset.trwKeys.split(','));
        if (valueNode && valueNode.nodeType === Node.TEXT_NODE) {
            if (valueNode.nodeValue !== text) valueNode.nodeValue = text;
        } else {
            el.insertBefore(document.createTextNode(text), el.firstChild);
        }
    });
}

function renderProductionTab() {
    const box = document.getElementById('productionTrwContent');
    if (!box) return;

    // Live tiles (updateTrwLiveTiles changes only their numbers every second)
    const live = trwLiveView();
    const tiles = TRW_FIELDS.map(f => `
        <div class="trw-tile">
            <div class="trw-tile-label">${f.label} <span>(${f.en})</span></div>
            <div class="trw-tile-value" data-trw-keys="${f.key}">${live.text([f.key])}<small>${f.unit}</small></div>
        </div>`).join('');
    const lineTiles = PSA_LINE_TILES.map(t => `
        <div class="trw-tile">
            <div class="trw-tile-label">${t.label} <span>(${t.en})</span></div>
            <div class="trw-tile-value" data-trw-keys="${t.keys.join(',')}">${live.text(t.keys)}<small>${t.unit}</small></div>
        </div>`).join('');

    // Rolls of the selected day that are running or finished
    const queue = Array.isArray(state.stagingQueue) ? state.stagingQueue : [];
    const running = queue.find(q => q.status === 'in-progress' || q.status === 'active');
    const done = queue
        .filter(q => q.status === 'completed' || q.status === 'scrapped')
        .sort((a, b) => (trwRollEndEpoch(b) || 0) - (trwRollEndEpoch(a) || 0));

    const rollName = (q) => `${escapeHtml(q.hinban || q.kizai || '—')} <span class="trw-roll-no">#${q.rollIndex || 1}/${q.totalRolls || 1}</span>`;
    const runningHtml = running ? `
        <div class="trw-running">
            <div class="trw-running-title">▶ 生産中 (Running): ${rollName(running)}</div>
            <div class="trw-running-row"><span class="trw-phase">開始時 (Start)</span>${trwReadingCells(running.trwReadings?.start)}</div>
        </div>` : `<div class="trw-running trw-idle">生産中のロールはありません (No roll running)</div>`;

    const rows = done.map(q => `
        <tr>
            <td>${rollName(q)}${q.status === 'scrapped' ? ' <span class="trw-scrapped">廃棄</span>' : ''}</td>
            <td>${trwReadingCells(q.trwReadings?.start)}</td>
            <td>${trwReadingCells(q.trwReadings?.end)}</td>
            <td class="trw-min-count">${(q.trwReadings?.lengthM ?? null) === null ? '<span class="trw-none">—</span>' : `${Number(q.trwReadings.lengthM).toFixed(1)} m`}</td>
            <td class="trw-min-count">${(q.trwReadings?.perMinuteCount ?? null) === null ? '<span class="trw-none">—</span>' : `${q.trwReadings.perMinuteCount} 分`}</td>
        </tr>`).join('');

    box.innerHTML = `
        <div class="trw-status-row">
            <div id="trwLiveStatus" class="trw-status trw-status-${live.statusClass}"><span class="trw-dot"></span><span class="trw-status-text">${escapeHtml(live.statusText)}</span></div>
            <button type="button" class="trw-refresh-btn" onclick="refreshTrwNow()" ${trwManualRefreshBusy ? 'disabled' : ''}>
                ${trwManualRefreshBusy ? '読込中... (Loading)' : '⟳ 更新 (Refresh)'}
            </button>
        </div>
        <div class="trw-tiles">${tiles}</div>
        <h3 class="trw-sub">PSA2 ライン (Line, PLC)</h3>
        <div class="trw-tiles trw-tiles-line">${lineTiles}</div>
        ${runningHtml}
        <h3 class="trw-sub">記録 (Recorded per roll) <span>室温 / 湿度 / 炉1 / 炉2 / 炉3</span></h3>
        ${done.length ? `
        <div class="trw-table-wrap"><table class="trw-table">
            <thead><tr><th>品番 / ロール</th><th>開始時 (Start)</th><th>終了時 (End)</th><th>長さ (Length)</th><th>毎分 (Per min)</th></tr></thead>
            <tbody>${rows}</tbody>
        </table></div>` : `<p class="trw-none">この日の完了ロールはまだありません (No finished rolls yet)</p>`}
    `;
}

function getScheduleDisplayName(queueItem) {
    if (!queueItem) return '基材未設定';

    // 1. Match against state.scheduledItems (Schedule List items)
    if (state.scheduledItems && Array.isArray(state.scheduledItems)) {
        const matched = state.scheduledItems.find(s =>
            (queueItem.itemId && s.id === queueItem.itemId) ||
            (queueItem.orderIndex !== undefined && queueItem.orderIndex !== null && Number(s.orderIndex) === Number(queueItem.orderIndex)) ||
            (queueItem.groupId && s.groupId === queueItem.groupId && Number(s.rollIndex) === Number(queueItem.rollIndex)) ||
            (s.hinban === queueItem.hinban && (Number(s.rollIndex) === Number(queueItem.rollIndex) || Number(s.orderIndex) === Number(queueItem.orderIndex))) ||
            (queueItem.groupId && typeof queueItem.groupId === 'string' && queueItem.groupId.includes(s.hinban))
        );
        if (matched && (matched.kizai || matched.hinban)) {
            return matched.kizai || matched.hinban;
        }
    }

    // 2. Match against state.currentGroups
    if (state.currentGroups && Array.isArray(state.currentGroups)) {
        const group = state.currentGroups.find(g =>
            (queueItem.groupId && g.groupId === queueItem.groupId) ||
            (g.items && g.items.some(it => (queueItem.itemId && it.id === queueItem.itemId) || (queueItem.orderIndex !== undefined && Number(it.orderIndex) === Number(queueItem.orderIndex))))
        );
        if (group && (group.kizai || group.hinban)) {
            return group.kizai || group.hinban;
        }
    }

    // 3. Fallback to queueItem.kizai or queueItem.hinban
    return queueItem.kizai || queueItem.hinban || '基材未設定';
}

function renderStagingQueue() {
    const queueContainer = document.getElementById('queueItemListContainer');
    const tabBadge = document.getElementById('tabQueueBadge');
    const totalCountBadge = document.getElementById('queueTotalCountBadge');

    const activeAndQueued = state.stagingQueue.filter(item =>
        item && (item.status === 'active' || item.status === 'in-progress' || item.status === 'queued' || item.status === 'queue')
    );

    if (tabBadge) {
        if (activeAndQueued.length > 0) {
            tabBadge.textContent = activeAndQueued.length;
            tabBadge.style.display = 'inline-block';
        } else {
            tabBadge.style.display = 'none';
        }
    }

    if (totalCountBadge) {
        totalCountBadge.textContent = `${activeAndQueued.length} ${_t('fk_unit_items')}`;
    }

    if (!queueContainer) return;

    if (activeAndQueued.length === 0) {
        queueContainer.innerHTML = `
            <div class="staging-queue-empty">
                ${_t('fk_empty_queue')}
            </div>
        `;
        updateBlankMonitorWarningUI(false);
        return;
    }

    const activeItem = activeAndQueued.find(it => it.status === 'active' || it.status === 'in-progress');
    const queuedItems = activeAndQueued.filter(it => it.status === 'queued' || it.status === 'queue');

    let rowsHTML = '';

    // 1. Active item (#1 貼合中)
    if (activeItem) {
        const kizaiCode = getScheduleDisplayName(activeItem);
        const activeImg = activeItem.imageUrl || activeItem.photoUrl;
        const photoThumb = activeImg
            ? `<img class="queue-flat-thumb" src="${getThumbUrl(activeItem, getItemEdits()[activeItem.itemId] || null) || activeImg}" alt="" loading="lazy" decoding="async" data-item-id="${activeItem.itemId || activeItem._id}" data-src="${activeImg}" onload="this.style.opacity='1'; this.classList.remove('img-loading-pulse');" onerror="handleThumbImgError(this, '${activeImg}', '${activeItem.itemId || activeItem._id}')" onclick="openPhotoEnlarged('${activeImg}')" title="クリックで拡大">`
            : `<div class="queue-flat-thumb-placeholder">写真なし</div>`;
        const currentRoll = activeItem.currentRollIndex || activeItem.rollIndex || 1;
        const totalRolls = activeItem.totalRolls || 1;

        let orderIdx = activeItem.orderIndex;
        if (!orderIdx || isNaN(Number(orderIdx))) {
            if (state.scheduledItems) {
                const matched = state.scheduledItems.find(s =>
                    (activeItem.itemId && s.id === activeItem.itemId) ||
                    (activeItem.orderIndex && Number(s.orderIndex) === Number(activeItem.orderIndex)) ||
                    (activeItem.groupId && s.groupId === activeItem.groupId && Number(s.rollIndex) === Number(activeItem.rollIndex)) ||
                    (s.hinban === activeItem.hinban && (Number(s.rollIndex) === Number(activeItem.rollIndex) || Number(s.orderIndex) === Number(activeItem.orderIndex)))
                );
                if (matched && matched.orderIndex) orderIdx = matched.orderIndex;
            }
        }
        const orderDisplay = orderIdx ? `#${orderIdx}` : `#${activeItem.rollIndex || 1}`;
        // First roll of a run is auto-activated on enqueue while the machine is still being prepared
        const needsStartConfirm = activeItem.startedBy === 'enqueue' && activeItem.startConfirmed !== true;
        const startNote = needsStartConfirm
            ? `<div class="queue-start-note">⏸ 準備中 — 機械の準備ができたら「生産開始」を押してください (Preparing — press Start when ready)</div>`
            : (activeItem.startConfirmed === true && (activeItem.startEpoch || activeItem.actualStartTime)
                ? `<div style="font-size: 0.78rem; color: #059669; font-weight: 700; margin-top: 3px;">▶ 開始 ${fmtJstTime(activeItem.startEpoch) || activeItem.actualStartTime}</div>`
                : '');

        rowsHTML += `
            <div class="queue-flat-row is-active" data-queue-id="${activeItem._id}">
                <div class="queue-flat-left">
                    <span class="queue-pos-tag pos-active">${_t('fk_active_tag')}</span>
                    ${photoThumb}
                    <div>
                        <div class="queue-flat-title">${kizaiCode}</div>
                        <div style="font-size: 0.825rem; color: var(--text-muted); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 2px;">
                            <span class="roll-sub-badge" style="font-size: 0.775rem; font-weight: 800; color: #1E293B; background: #F1F5F9; border: 1px solid #CBD5E1; padding: 1px 7px; border-radius: 6px;">${orderDisplay}</span>
                            <span>•</span>
                            <span><strong>${activeItem.rollMeters || activeItem.totalMeters || 0} m</strong></span>
                            <span>•</span>
                            <span>${_t('fk_lot_label')}<strong>${activeItem.lotNo || '-'}</strong></span>
                            ${activeItem.shippingDest ? `<span>• ${_t('fk_shipping_dest')}<strong>${activeItem.shippingDest}</strong></span>` : ''}
                        </div>
                        ${startNote}
                    </div>
                </div>
                <div class="queue-flat-right" onclick="event.stopPropagation()">
                    ${needsStartConfirm ? `
                    <button type="button" class="btn-staging-action btn-confirm-start" onclick="confirmFirstRollStart('${activeItem._id}')" title="準備が終わったら押してください (Press when the machine is ready)">
                        ▶ 生産開始 (Start)
                    </button>` : ''}
                    <button type="button" class="btn-staging-action btn-staging-advance" onclick="advanceQueueItemPrompt('${activeItem._id}')" title="${_t('fk_btn_advance')}">
                        ${_t('fk_btn_advance')}
                    </button>
                </div>
            </div>
        `;
    }

    // 2. Queued items (#2 待機中, #3 待機中...)
    queuedItems.forEach((item, qIdx) => {
        const kizaiCode = getScheduleDisplayName(item);
        const queuedImg = item.imageUrl || item.photoUrl;
        const photoThumb = queuedImg
            ? `<img class="queue-flat-thumb" src="${getThumbUrl(item, getItemEdits()[item.itemId] || null) || queuedImg}" alt="" loading="lazy" decoding="async" data-item-id="${item.itemId || item._id}" data-src="${queuedImg}" onload="this.style.opacity='1'; this.classList.remove('img-loading-pulse');" onerror="handleThumbImgError(this, '${queuedImg}', '${item.itemId || item._id}')" onclick="openPhotoEnlarged('${queuedImg}')" title="クリックで拡大">`
            : `<div class="queue-flat-thumb-placeholder">${_t('no_photos_yet')}</div>`;
        const posNum = activeItem ? (qIdx + 2) : (qIdx + 1);

        let orderIdx = item.orderIndex;
        if (!orderIdx || isNaN(Number(orderIdx))) {
            if (state.scheduledItems) {
                const matched = state.scheduledItems.find(s =>
                    (item.itemId && s.id === item.itemId) ||
                    (item.orderIndex && Number(s.orderIndex) === Number(item.orderIndex)) ||
                    (item.groupId && s.groupId === item.groupId && Number(s.rollIndex) === Number(item.rollIndex)) ||
                    (s.hinban === item.hinban && (Number(s.rollIndex) === Number(item.rollIndex) || Number(s.orderIndex) === Number(item.orderIndex)))
                );
                if (matched && matched.orderIndex) orderIdx = matched.orderIndex;
            }
        }
        const orderDisplay = orderIdx ? `#${orderIdx}` : `#${item.rollIndex || posNum}`;

        rowsHTML += `
            <div class="queue-flat-row is-staged" data-queue-id="${item._id}">
                <button type="button" class="btn-queue-drag-handle" onclick="event.stopPropagation()" title="ドラッグして順序変更 (Drag to reorder)" aria-label="ドラッグして順序変更">
                        <svg viewBox="0 0 24 24" width="22" height="22" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none">
                            <line x1="4" y1="7" x2="20" y2="7"/>
                            <line x1="4" y1="12" x2="20" y2="12"/>
                            <line x1="4" y1="17" x2="20" y2="17"/>
                        </svg>
                    </button>
                <div class="queue-flat-left">
                    <span class="queue-pos-tag pos-queued">#${posNum} ${_t('fk_waiting_tag')}</span>
                    ${photoThumb}
                    <div>
                        <div class="queue-flat-title">${kizaiCode}</div>
                        <div style="font-size: 0.825rem; color: var(--text-muted); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 2px;">
                            <span class="roll-sub-badge" style="font-size: 0.775rem; font-weight: 800; color: #1E293B; background: #F1F5F9; border: 1px solid #CBD5E1; padding: 1px 7px; border-radius: 6px;">${orderDisplay}</span>
                            <span>•</span>
                            <span><strong>${item.rollMeters || item.totalMeters || 0} m</strong></span>
                            <span>•</span>
                            <span>${_t('fk_lot_label')}<strong>${item.lotNo || '-'}</strong></span>
                            ${item.shippingDest ? `<span>• ${_t('fk_shipping_dest')}<strong>${item.shippingDest}</strong></span>` : ''}
                        </div>
                    </div>
                </div>
                <div class="queue-flat-right" onclick="event.stopPropagation()">
                    <button type="button" class="btn-staging-action btn-staging-cancel" onclick="cancelQueueItem('${item._id}', '${kizaiCode}')" title="${_t('fk_btn_cancel')}">${_t('fk_btn_cancel')}</button>
                    <button type="button" class="btn-queue-more" onclick="openQueueRowMenu('${item._id}', this, event)" title="その他 (写真の撮り直しなど)" aria-label="その他">
                        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><circle cx="5" cy="12" r="2.2"/><circle cx="12" cy="12" r="2.2"/><circle cx="19" cy="12" r="2.2"/></svg>
                    </button>
                </div>
            </div>
        `;
    });

    queueContainer.innerHTML = rowsHTML;
    initQueueDragAndDrop();
}

// -----------------------------------------------------
// Queue row menu (⋯) — retake the raw material label photo while the roll is still waiting
// (2026-12-21). Tablet 2 adds photos only to the running/finished roll, so a wrong or changed
// label photo of a waiting roll is redone here. The new photo replaces imageUrl on the server
// (POST /api/firstkojo/roll-photo mode 'replace'); the old one is kept in previousPhotos.
// -----------------------------------------------------
function closeQueueRowMenu() {
    document.getElementById('queueRowMenu')?.remove();
    document.removeEventListener('click', closeQueueRowMenu, true);
}

function openQueueRowMenu(queueId, btn, event) {
    if (event) event.stopPropagation();
    closeQueueRowMenu();
    const menu = document.createElement('div');
    menu.id = 'queueRowMenu';
    menu.className = 'queue-row-menu';
    menu.innerHTML = `
        <button type="button" data-act="retake">
            <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
            ラベル写真を撮り直す
        </button>`;
    menu.querySelector('[data-act="retake"]').addEventListener('click', (e) => {
        e.stopPropagation();
        closeQueueRowMenu();
        startQueuePhotoRetake(queueId);
    });
    document.body.appendChild(menu);
    const r = btn.getBoundingClientRect();
    const w = menu.offsetWidth || 220;
    menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 6)}px`;
    menu.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
    setTimeout(() => document.addEventListener('click', closeQueueRowMenu, true), 0);
}

let queueRetakeTarget = null;

function startQueuePhotoRetake(queueId) {
    const item = (state.stagingQueue || []).find(d => String(d._id) === String(queueId));
    if (!item) { showToast('対象のロールが見つかりません', 'warning'); return; }
    queueRetakeTarget = item;
    let input = document.getElementById('queueRetakeInput');
    if (!input) {
        input = document.createElement('input');
        input.type = 'file'; input.accept = 'image/*'; input.setAttribute('capture', 'environment');
        input.id = 'queueRetakeInput'; input.style.display = 'none';
        input.addEventListener('change', onQueueRetakeCaptured);
        document.body.appendChild(input);
    }
    input.click();
}

function onQueueRetakeCaptured(ev) {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    const item = queueRetakeTarget;
    if (!file || !item) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
        const base64 = e.target?.result;
        if (!base64) return;
        const blur = await detectBlur(base64, 60);
        if (blur.isBlurry) {
            showBlurWarning(blur.score, () => startQueuePhotoRetake(item._id), () => saveQueuePhotoRetake(item, base64));
        } else {
            saveQueuePhotoRetake(item, base64);
        }
    };
    reader.readAsDataURL(file);
}

async function saveQueuePhotoRetake(item, base64) {
    // runs in the background (corner card), like adding to the queue
    const card = showQueueAddingModal(item, null, base64);
    const msg = card.querySelector('.queue-bg-msg');
    if (msg) msg.textContent = 'ラベル写真を差し替え中...';
    try {
        const res = await fetch(`${serverURL}/api/firstkojo/roll-photo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                rollId: item._id,
                mode: 'replace',
                base64,
                thumbBase64: await makePhotoThumbnail(base64),
                worker: state.workerName || '',
                machine: state.machineName || '',
                date: state.selectedDate,
                tablet: 'tablet1'
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        item.imageUrl = data.photo.url;
        item.imageThumbUrl = data.photo.thumbUrl || '';
        if (item.itemId) {
            setItemEdit(item.itemId, { photoUrl: data.photo.url, photoThumbUrl: data.photo.thumbUrl || '', hasPhoto: true });
            try { await firstKojoPhotoDB.updatePhoto(item.itemId, { base64, photoUrl: data.photo.url, status: 'uploaded' }); } catch (e) { }
        }
        setQueueAddingModalSuccess(`#${item.orderIndex || ''} ラベル写真を差し替えました`, card);
        closeQueueAddingModal(card, 2500);
        renderStagingQueue();
    } catch (err) {
        console.error('label photo retake failed', err);
        setQueueAddingModalError(`写真の差し替えに失敗: ${err.message}`, card);
    }
}

// Re-stamp the real production start of the first roll (after 準備 / machine setup)
async function confirmFirstRollStart(queueId) {
    if (!queueId) return;
    const okStart = await appConfirm('生産を開始しますか？', '開始時刻を確認してください。押し忘れた場合は実際の時刻に変更できます。\n(Check the start time. Change it if production started earlier.)', {
        icon: '▶️', tone: 'brand', okLabel: '▶ 生産開始 (Start)', cancelLabel: 'キャンセル',
        fields: [{ key: 'start', label: '開始時刻 (Start time)', epoch: Date.now() }],
        validate: (v) => validateNotFuture(v.start, '開始時刻')
    });
    if (!okStart) return;
    try {
        const res = await fetch(`${serverURL}/api/production/queue/confirm-start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ _id: queueId, startEpoch: okStart.start, worker: state.workerName || '' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        showToast(`生産開始を記録しました (${data.item?.actualStartTime || ''})`, 'success', 2500);
        // The real start is now: replace the start reading taken when the roll was auto-started
        if (data.item) saveTrwReading(data.item, 'start', data.item.startEpoch || okStart.start, true);
        await fetchProductionQueue();
    } catch (err) {
        console.error('Could not confirm start:', err);
        showToast(`開始の記録に失敗しました: ${err.message}`, 'error', 3500);
    }
}

// -----------------------------------------------------
// Drag-and-Drop Queue Reordering (Handle-only Dragging)
// -----------------------------------------------------
function initQueueDragAndDrop() {
    const container = document.getElementById('queueItemListContainer');
    if (!container) return;

    const stagedRows = Array.from(container.querySelectorAll('.queue-flat-row.is-staged'));
    if (stagedRows.length < 2) return;

    let draggedRow = null;
    let dragHandleActive = false;

    stagedRows.forEach(row => {
        row.setAttribute('draggable', 'false');
        const handle = row.querySelector('.btn-queue-drag-handle');
        if (!handle) return;

        // Desktop mouse: only enable dragging when mouse is down on handle
        handle.addEventListener('mousedown', () => {
            dragHandleActive = true;
            row.setAttribute('draggable', 'true');
        });

        window.addEventListener('mouseup', () => {
            if (!draggedRow) {
                dragHandleActive = false;
                row.setAttribute('draggable', 'false');
            }
        });

        // Desktop HTML5 drag events
        row.addEventListener('dragstart', (e) => {
            if (!dragHandleActive) {
                e.preventDefault();
                return;
            }
            draggedRow = row;
            row.classList.add('is-dragging');
            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', row.dataset.queueId || '');
            }
        });

        row.addEventListener('dragend', () => {
            dragHandleActive = false;
            if (draggedRow) {
                draggedRow.classList.remove('is-dragging');
                draggedRow.setAttribute('draggable', 'false');
                draggedRow = null;
            }
            container.querySelectorAll('.queue-flat-row').forEach(r => {
                r.classList.remove('drag-over-top', 'drag-over-bottom');
            });
        });

        row.addEventListener('dragover', (e) => {
            if (!draggedRow || draggedRow === row) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

            const rect = row.getBoundingClientRect();
            const relY = e.clientY - rect.top;
            if (relY < rect.height / 2) {
                row.classList.add('drag-over-top');
                row.classList.remove('drag-over-bottom');
            } else {
                row.classList.add('drag-over-bottom');
                row.classList.remove('drag-over-top');
            }
        });

        row.addEventListener('dragleave', () => {
            row.classList.remove('drag-over-top', 'drag-over-bottom');
        });

        row.addEventListener('drop', (e) => {
            if (!draggedRow || draggedRow === row) return;
            e.preventDefault();

            const rect = row.getBoundingClientRect();
            const relY = e.clientY - rect.top;

            if (relY < rect.height / 2) {
                row.parentNode.insertBefore(draggedRow, row);
            } else {
                row.parentNode.insertBefore(draggedRow, row.nextSibling);
            }

            row.classList.remove('drag-over-top', 'drag-over-bottom');
            onQueueOrderChanged(container);
        });

        // Touch events for tablets
        let isTouching = false;
        let currentOverRow = null;
        let dropPosition = 'top';

        handle.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) return;
            isTouching = true;
            draggedRow = row;
            row.classList.add('is-dragging');
        }, { passive: true });

        handle.addEventListener('touchmove', (e) => {
            if (!isTouching || !draggedRow) return;
            const touch = e.touches[0];
            const targetEl = document.elementFromPoint(touch.clientX, touch.clientY);
            const targetRow = targetEl ? targetEl.closest('.queue-flat-row.is-staged') : null;

            container.querySelectorAll('.queue-flat-row').forEach(r => {
                r.classList.remove('drag-over-top', 'drag-over-bottom');
            });

            if (targetRow && targetRow !== draggedRow) {
                currentOverRow = targetRow;
                const rect = targetRow.getBoundingClientRect();
                if (touch.clientY < rect.top + rect.height / 2) {
                    targetRow.classList.add('drag-over-top');
                    dropPosition = 'top';
                } else {
                    targetRow.classList.add('drag-over-bottom');
                    dropPosition = 'bottom';
                }
            } else {
                currentOverRow = null;
            }
            e.preventDefault();
        }, { passive: false });

        handle.addEventListener('touchend', () => {
            if (!isTouching) return;
            isTouching = false;

            if (draggedRow && currentOverRow && draggedRow !== currentOverRow) {
                if (dropPosition === 'top') {
                    currentOverRow.parentNode.insertBefore(draggedRow, currentOverRow);
                } else {
                    currentOverRow.parentNode.insertBefore(draggedRow, currentOverRow.nextSibling);
                }
                onQueueOrderChanged(container);
            }

            if (draggedRow) {
                draggedRow.classList.remove('is-dragging');
                draggedRow = null;
            }
            container.querySelectorAll('.queue-flat-row').forEach(r => {
                r.classList.remove('drag-over-top', 'drag-over-bottom');
            });
        });

        handle.addEventListener('touchcancel', () => {
            isTouching = false;
            if (draggedRow) {
                draggedRow.classList.remove('is-dragging');
                draggedRow = null;
            }
            container.querySelectorAll('.queue-flat-row').forEach(r => {
                r.classList.remove('drag-over-top', 'drag-over-bottom');
            });
        });
    });
}

async function onQueueOrderChanged(container) {
    const updatedStagedRows = Array.from(container.querySelectorAll('.queue-flat-row.is-staged'));
    const orderedQueueIds = updatedStagedRows.map(r => r.dataset.queueId).filter(Boolean);
    if (orderedQueueIds.length === 0) return;

    // Immediately update order badge text in DOM (#2, #3, etc.) for instant feedback
    const activeExists = Boolean(container.querySelector('.queue-flat-row.is-active'));
    updatedStagedRows.forEach((r, idx) => {
        const tag = r.querySelector('.queue-pos-tag');
        if (tag) {
            const pos = activeExists ? idx + 2 : idx + 1;
            tag.textContent = `#${pos} 待機中`;
        }
    });

    try {
        const res = await fetch(`${serverURL}/api/production/queue/reorder`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                orderedQueueIds
            })
        });
        if (res.ok) {
            showToast('✓ キュー順序を更新しました', 'success', 1500);
            await fetchProductionQueue();
        }
    } catch (err) {
        console.warn('Reorder failed:', err);
    }
}

function openQueueCancelModal(queueId, hinban) {
    const modal = document.getElementById('queueCancelWarningModal');
    if (!modal) return;

    const targetQueueItem = (state.stagingQueue || []).find(q => String(q._id) === String(queueId) || String(q.itemId) === String(queueId));
    const itemId = targetQueueItem?.itemId || queueId;

    const nameEl = document.getElementById('queueCancelItemName');
    const metaEl = document.getElementById('queueCancelItemMeta');
    const thumbImg = document.getElementById('queueCancelThumbImg');
    const placeholder = document.getElementById('queueCancelThumbPlaceholder');

    const kizai = targetQueueItem?.kizai || targetQueueItem?.hinban || hinban || '材料';
    const orderIdx = targetQueueItem?.orderIndex || targetQueueItem?.rollIndex || '1';
    const rollIdx = targetQueueItem?.rollIndex || 1;
    const meters = targetQueueItem?.rollMeters || targetQueueItem?.meters || 0;
    const lotNo = targetQueueItem?.lotNo || '-';
    const photoUrl = targetQueueItem?.imageUrl || targetQueueItem?.photoUrl || '';

    if (nameEl) nameEl.textContent = kizai;
    if (metaEl) metaEl.textContent = `#${orderIdx} (Roll #${rollIdx}) · ${meters} m · ${_t('fk_lot_label')}${lotNo}`;

    if (photoUrl && thumbImg && placeholder) {
        thumbImg.src = photoUrl;
        thumbImg.style.display = 'block';
        placeholder.style.display = 'none';
    } else if (thumbImg && placeholder) {
        thumbImg.style.display = 'none';
        placeholder.textContent = _t('fk_no_photo');
        placeholder.style.display = 'block';
    }

    const confirmBtn = document.getElementById('btnConfirmQueueCancel');
    if (confirmBtn) {
        confirmBtn.onclick = () => {
            closeQueueCancelModal();
            executeCancelQueueItem(queueId, itemId, kizai, targetQueueItem);
        };
    }

    modal.classList.add('open', 'active');
    modal.style.display = 'flex';
}

function closeQueueCancelModal() {
    const modal = document.getElementById('queueCancelWarningModal');
    if (modal) {
        modal.classList.remove('open', 'active');
        modal.style.display = 'none';
    }
}

// Keep cancelQueueItem calling the modal
const cancelQueueItem = openQueueCancelModal;

async function executeCancelQueueItem(queueId, itemId, hinban, targetQueueItem) {
    try {
        const res = await fetch(`${serverURL}/api/production/queue/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                queueId,
                itemId,
                reason: '作業者による取消'
            })
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (data.success) {
            const orderIdx = targetQueueItem?.orderIndex;
            const rollIdx = targetQueueItem?.rollIndex;
            const hinbanCode = targetQueueItem?.hinban || targetQueueItem?.kizai || hinban || '';
            const edits = getItemEdits();
            const keysToReset = new Set();

            if (itemId) keysToReset.add(String(itemId));
            if (queueId) keysToReset.add(String(queueId));

            // Find all possible keys for this item in state.scheduledItems
            if (state.scheduledItems) {
                state.scheduledItems.forEach((s, idx) => {
                    const match = (itemId && (s.id === itemId || s._id === itemId)) ||
                        (orderIdx !== undefined && Number(s.orderIndex) === Number(orderIdx)) ||
                        (hinbanCode && s.hinban === hinbanCode && Number(s.rollIndex) === Number(rollIdx));
                    if (match) {
                        if (s.id) keysToReset.add(String(s.id));
                        if (s._id) keysToReset.add(String(s._id));
                        keysToReset.add(`${state.selectedDate || 'day'}_${s.hinban || hinbanCode}_${s.orderIndex || idx + 1}`);
                        keysToReset.add(`${state.selectedDate || 'day'}_${s.kizai || hinbanCode}_${s.orderIndex || idx + 1}`);
                    }
                });
            }

            // Also inspect all existing keys in localStorage edits
            Object.keys(edits).forEach(k => {
                const e = edits[k];
                const keyMatches = (orderIdx !== undefined && k.endsWith(`_${orderIdx}`)) ||
                    (itemId && k.includes(String(itemId))) ||
                    (queueId && k.includes(String(queueId))) ||
                    (e && e.mongoProductionId && String(e.mongoProductionId) === String(queueId)) ||
                    (e && orderIdx !== undefined && Number(e.orderIndex) === Number(orderIdx)) ||
                    (e && rollIdx !== undefined && Number(e.rollIndex) === Number(rollIdx) && (e.hinban === hinbanCode || e.kizai === hinbanCode));
                if (keyMatches) {
                    keysToReset.add(k);
                }
            });

            // Perform comprehensive cleanup on all matching keys
            for (const k of keysToReset) {
                if (edits[k]) {
                    edits[k].hasPhoto = false;
                    edits[k].photoUrl = '';
                    edits[k].photoBase64 = '';
                    edits[k].enqueued = false;
                    edits[k].mongoProductionId = null;
                    edits[k].status = 'pending';
                } else {
                    edits[k] = {
                        hasPhoto: false,
                        photoUrl: '',
                        photoBase64: '',
                        enqueued: false,
                        mongoProductionId: null,
                        status: 'pending'
                    };
                }
                try {
                    await firstKojoPhotoDB.deletePhoto(k);
                } catch (e) { }
            }

            // Save updated edits to localStorage
            try {
                localStorage.setItem(getItemStateStorageKey(), JSON.stringify(edits));
            } catch (e) {
                console.error('Error saving cleaned edits:', e);
            }

            state.capturedPhotoBase64 = null;
            state.uploadedPhotoUrl = null;

            showToast(`✓ 「${hinban || '材料'}」の投入を取り消し、一覧に復帰させました`, 'success', 2500);
            await fetchProductionQueue();
            if (state.scheduledItems && state.scheduledItems.length > 0) {
                renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
            }
            renderHistoryList();
            updateHistoryBadges();
        }
    } catch (err) {
        console.error('Error cancelling queue item:', err);
        alert(`取消エラー: ${err.message}`);
    }
}

async function reorderQueueItem(queueId, direction) {
    const queuedItems = state.stagingQueue.filter(it => it.status === 'queued' || it.status === 'queue');
    const idx = queuedItems.findIndex(it => String(it._id) === String(queueId));
    if (idx < 0) return;

    if (direction === 'up' && idx > 0) {
        const temp = queuedItems[idx];
        queuedItems[idx] = queuedItems[idx - 1];
        queuedItems[idx - 1] = temp;
    } else if (direction === 'down' && idx < queuedItems.length - 1) {
        const temp = queuedItems[idx];
        queuedItems[idx] = queuedItems[idx + 1];
        queuedItems[idx + 1] = temp;
    } else {
        return;
    }

    const orderedQueueIds = queuedItems.map(it => it._id);

    try {
        const res = await fetch(`${serverURL}/api/production/queue/reorder`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                orderedQueueIds
            })
        });
        if (res.ok) {
            await fetchProductionQueue();
        }
    } catch (err) {
        console.warn('Reorder error:', err);
    }
}

async function advanceQueueItemPrompt(queueId) {
    const item = state.stagingQueue.find(it => String(it._id) === String(queueId) && (it.status === 'active' || it.status === 'in-progress'));
    if (!item) return;

    const currentRoll = item.currentRollIndex || item.rollIndex || 1;
    const totalRolls = item.totalRolls || 1;

    let confirmMsg = `ロット「${item.hinban}」の Roll ${currentRoll} / ${totalRolls} 巻き目を完了しますか？`;
    if (currentRoll >= totalRolls) {
        confirmMsg = `ロット「${item.hinban}」の全巻き (${totalRolls}/${totalRolls}) を完了し、次のキューへ移行しますか？`;
    }

    if (!confirm(confirmMsg)) return;

    try {
        const res = await fetch(`${serverURL}/api/production/queue/advance`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                queueId: item._id,
                groupId: item.groupId,
                rollIndex: currentRoll + 1,
                totalRolls: totalRolls
            })
        });

        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.success) {
            showToast(`ロールを進めました (Roll ${currentRoll}/${totalRolls})`, 'success');
            await fetchProductionQueue();
        }
    } catch (err) {
        console.error('Advance queue error:', err);
        alert(`進行エラー: ${err.message}`);
    }
}

// -----------------------------------------------------
// History Tab Logic (Panel 4)
// -----------------------------------------------------
function setHistoryView(view) {
    state.historyView = view || 'card';
    const buttons = document.querySelectorAll('.history-view-btn');
    buttons.forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-view') === state.historyView);
    });
    if (state.historyView === 'list') {
        if (!state.masterData || state.masterData.length === 0) {
            ensureMasterData().then(() => {
                if (state.historyView === 'list') renderHistoryList();
            });
        }
    }
    renderHistoryList();
}

function setHistoryFilter(filter) {
    state.historyFilter = filter || 'all';
    const buttons = document.querySelectorAll('.history-filter-btn');
    buttons.forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-filter') === state.historyFilter);
    });
    renderHistoryList();
}

function renderHistoryTableView() {
    const queueDocs = state.stagingQueue || [];
    // Only completed items after queue belong in the History List table!
    const completedDocs = queueDocs.filter(doc => doc && doc.status === 'completed');

    if (completedDocs.length === 0) {
        return `
            <div class="staging-queue-empty">
                ${_t('fk_history_empty') || '完了した履歴項目がありません (No completed history)'}
            </div>
        `;
    }

    const historyItems = [];
    completedDocs.forEach((doc, qIdx) => {
        let matchedSched = null;
        if (state.scheduledItems) {
            matchedSched = state.scheduledItems.find(s =>
                (doc.itemId && s.id === doc.itemId) ||
                (doc._id && s.id === doc._id) ||
                (s.hinban === doc.hinban && (Number(s.rollIndex) === Number(doc.rollIndex) || Number(s.orderIndex) === Number(doc.orderIndex))) ||
                (s.kizai === doc.kizai && Number(s.orderIndex) === Number(doc.orderIndex))
            );
        }

        let orderIndex = doc.orderIndex;
        if (!orderIndex || isNaN(Number(orderIndex))) {
            if (matchedSched && matchedSched.orderIndex) {
                orderIndex = matchedSched.orderIndex;
            } else if (state.scheduledItems) {
                const foundIdx = state.scheduledItems.findIndex(s => s.hinban === doc.hinban || s.kizai === doc.kizai);
                if (foundIdx !== -1) orderIndex = foundIdx + 1;
            }
        }
        if (!orderIndex) orderIndex = doc.queuePosition || (qIdx + 1);

        const info = getScheduleMasterInfo(doc.hinban || matchedSched?.hinban);

        historyItems.push({
            itemId: doc.itemId || doc._id || doc.id,
            mongoId: doc._id,
            orderIndex: Number(orderIndex) || (qIdx + 1),
            // Timestamps formatted in JST first: the stored HH:MM text was written in UTC by older servers
            startTime: fmtJstTime(doc.startEpoch || doc.startedAt) || doc.actualStartTime || matchedSched?.startTime || '',
            endTime: fmtJstTime(doc.endEpoch || doc.completedAt) || doc.actualEndTime || matchedSched?.endTime || '',
            completedAt: doc.completedAt || doc.createdAt || '',
            shippingDest: (matchedSched && matchedSched.shippingDest) || info.shippingDest || doc.shippingDest || '—',
            kizai: (matchedSched && matchedSched.kizai) || info.kizai || doc.kizai || doc.hinban || '材料',
            shori: (matchedSched && matchedSched.shori) || info.shori || doc.shori || '—',
            color: (matchedSched && matchedSched.color) || info.color || doc.color || '—',
            habanaga: (matchedSched && matchedSched.habanaga) || info.habanaga || doc.habanaga || '—',
            kataban: (matchedSched && matchedSched.kataban) || info.kataban || doc.kataban || '—',
            timeOption: matchedSched?.timeOption || info.timeOption || doc.timeOption || '',
            rollIndex: doc.rollIndex || matchedSched?.rollIndex || 1,
            totalRolls: doc.totalRolls || matchedSched?.totalRolls || 1,
            meters: doc.bicho || doc.rollMeters || doc.meters || matchedSched?.meters || 0,
            unit: doc.unit || matchedSched?.unit || info.unit || 'm',
            rawDoc: doc
        });
    });

    // Sort by orderIndex ascending
    historyItems.sort((a, b) => (Number(a.orderIndex) || 0) - (Number(b.orderIndex) || 0));

    let totalMeters = 0;
    let totalPieces = 0;
    let lastKizai = null;
    const rows = [];

    historyItems.forEach((item, idx) => {
        const qtyVal = Number(item.meters) || 0;
        if (item.unit === '枚') {
            totalPieces += qtyVal;
        } else {
            totalMeters += qtyVal;
        }

        const cmVal = qtyVal * 100;
        const currentKizai = item.kizai;

        // If 基材コード changes, insert black separator row
        if (lastKizai !== null && lastKizai !== currentKizai) {
            rows.push(`
                <tr class="separator-black-row">
                    <td colspan="10"></td>
                </tr>
            `);
        }
        lastKizai = currentKizai;

        const formattedDest = escapeHtml(item.shippingDest).replace(/\n/g, '<br>');

        const katabanDisplay = (item.kataban && item.kataban !== '—')
            ? `${escapeHtml(item.kataban)}${item.timeOption ? `<br><span class="text-sub">(${escapeHtml(item.timeOption)})</span>` : ''}`
            : '—';

        const qtyDisplay = item.unit === '枚'
            ? `${qtyVal.toLocaleString()} 枚`
            : `${cmVal.toLocaleString()} cm (${qtyVal}m)`;

        let timeDisplay = '—';
        if (item.startTime && item.endTime) {
            timeDisplay = `<strong>${escapeHtml(item.startTime)}</strong><br><span class="text-sub">～ ${escapeHtml(item.endTime)}</span>`;
        } else if (item.completedAt) {
            const d = new Date(item.completedAt);
            if (!isNaN(d.getTime())) {
                timeDisplay = `<strong>${d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' })}</strong>`;
            }
        }

        rows.push(`
            <tr class="item-row" data-item-id="${escapeHtml(item.itemId || '')}" onclick="previewHistoryItem('${escapeHtml(item.itemId || '')}', event)" style="cursor: pointer;" title="${_t('fk_btn_detail')}">
                <td class="center font-bold">${item.orderIndex}</td>
                <td class="center time-cell">${timeDisplay}</td>
                <td class="center dest-cell">${formattedDest}</td>
                <td class="left kizai-cell">${escapeHtml(item.kizai)}</td>
                <td class="center shori-cell">${escapeHtml(item.shori)}</td>
                <td class="center color-cell">${escapeHtml(item.color)}</td>
                <td class="center habanaga-cell">${escapeHtml(item.habanaga)}</td>
                <td class="center kataban-cell">${katabanDisplay}</td>
                <td class="center roll-cell font-bold">${item.rollIndex}/${item.totalRolls}</td>
                <td class="right qty-cell font-bold">${qtyDisplay}</td>
            </tr>
        `);
    });

    const firstTime = historyItems.find(it => it.startTime)?.startTime || '';
    const lastTime = [...historyItems].reverse().find(it => it.endTime)?.endTime || '';
    const timeSpan = (firstTime && lastTime) ? `${firstTime} ～ ${lastTime}` : (historyItems[0]?.completedAt ? fmtJstTime(historyItems[0].completedAt) : '本日');

    const totalProdFormatted = `${totalMeters > 0 ? `${totalMeters.toLocaleString()} m` : ''}${totalMeters > 0 && totalPieces > 0 ? ' / ' : ''}${totalPieces > 0 ? `${totalPieces.toLocaleString()} 枚` : ''}${totalMeters > 0 ? ` (${(totalMeters * 100).toLocaleString()} cm)` : ''}`;

    return `
        <div class="history-sheet">
            <div class="history-summary-strip">
                <span>実績時: <strong>${escapeHtml(timeSpan)}</strong></span>
                <span>完了総数: <strong>${historyItems.length} 巻/束</strong></span>
                <span>完了総生産量: <strong>${totalProdFormatted}</strong></span>
            </div>

            <table class="history-schedule-table">
                <thead>
                    <tr>
                        <th style="width: 4%;">No.</th>
                        <th style="width: 8%;">時間</th>
                        <th style="width: 14%;">出荷先名</th>
                        <th style="width: 22%;">基材コード</th>
                        <th style="width: 8%;">処理コード</th>
                        <th style="width: 9%;">色コード</th>
                        <th style="width: 9%;">幅長コード</th>
                        <th style="width: 9%;">型番</th>
                        <th style="width: 6%;">巻数</th>
                        <th style="width: 11%;">生産数量</th>
                    </tr>
                </thead>
                <tbody>
                    ${rows.join('')}
                </tbody>
            </table>
        </div>
    `;
}

function updateHistoryBadges() {
    const enqueuedBadge = document.getElementById('historyEnqueuedCountBadge');
    const excludedBadge = document.getElementById('historyExcludedCountBadge');

    const queueItems = state.stagingQueue || [];
    let completedCount = queueItems.filter(it => it && it.status === 'completed').length;
    let excludedCount = queueItems.filter(it => it && (it.status === 'excluded' || it.status === 'scrapped')).length;

    // Also include any local excluded edits if not yet in MongoDB
    const edits = getItemEdits();
    Object.keys(edits).forEach(k => {
        const e = edits[k];
        if (e.isExcluded && !queueItems.some(q => q.itemId === k || q._id === k)) {
            excludedCount++;
        }
    });

    if (enqueuedBadge) enqueuedBadge.textContent = `${_t('fk_status_completed')}: ${completedCount} ${_t('fk_unit_items')}`;
    if (excludedBadge) excludedBadge.textContent = `${_t('fk_status_excluded')}: ${excludedCount} ${_t('fk_unit_items')}`;
}

// -----------------------------------------------------
// History 詳細 pop-up: full production record of one roll
// -----------------------------------------------------
function fmtJstTime(value, withSeconds = false) {
    if (value === undefined || value === null || value === '') return '';
    const raw = value && value.$date ? value.$date : value;
    const d = typeof raw === 'number' || /^\d+$/.test(String(raw)) ? new Date(Number(raw)) : new Date(raw);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}) });
}

function openHistoryDetailModal(itemId, event) {
    if (event) event.stopPropagation();
    const it = state.historyItemsById?.[String(itemId)];
    if (!it) return;
    const doc = it.rawDoc || {};
    const isLocalExcluded = !doc._id && it.type === 'excluded';

    const val = (v, unit = '') => (v === undefined || v === null || v === '') ? '—' : `${escapeHtml(v)}${unit}`;
    const row = (label, value) => `<div class="hd-row"><span class="hd-label">${label}</span><span class="hd-value">${value}</span></div>`;

    const start = fmtJstTime(doc.startEpoch || doc.startedAt, true) || doc.actualStartTime || '';
    const end = fmtJstTime(doc.endEpoch || doc.completedAt, true) || doc.actualEndTime || '';
    const fedAt = fmtJstTime(doc.createdAt, true);
    const duration = doc.actualDurationMins != null ? `${doc.actualDurationMins} 分` : '';

    const statusLabel = {
        completed: '✅ 完了 (Completed)',
        'in-progress': '▶ 生産中 (In progress)',
        active: '▶ 生産中 (In progress)',
        queue: '⏳ 待機中 (Queued)',
        queued: '⏳ 待機中 (Queued)',
        excluded: '⛔ 除外 (Excluded)',
        scrapped: '⛔ 破棄 (Scrapped)',
        skipped: '⏭ スキップ (Skipped)'
    }[it.status] || escapeHtml(it.status || '');

    const prints = Array.isArray(doc.printHistory) ? doc.printHistory : [];
    const printsHTML = prints.length
        ? prints.map((p, i) => {
            const ok = !p.manualAdvance && p.printSuccess !== false;
            const badge = p.manualAdvance
                ? '<span class="hd-badge warn">手動進行 (印刷なし)</span>'
                : ok ? '<span class="hd-badge ok">印刷OK</span>' : '<span class="hd-badge ng">印刷失敗</span>';
            return `<div class="hd-print">
                <span class="hd-print-no">#${i + 1}</span>
                ${badge}
                <span>${escapeHtml(fmtJstTime(p.timestamp, true) || p.timeStr || '—')}</span>
                <span>${p.lotNo ? `ロット ${escapeHtml(p.lotNo)}` : ''}</span>
                <span class="hd-muted">${p.worker ? `担当 ${escapeHtml(p.worker)}` : ''}</span>
                ${p.reason ? `<span class="hd-muted">${escapeHtml(p.reason)}</span>` : ''}
            </div>`;
        }).join('')
        : '<div class="hd-muted">印刷記録なし (No print record)</div>';

    const roles = doc.workerRoles && typeof doc.workerRoles === 'object' ? doc.workerRoles : null;
    const rolesHTML = roles && WORKER_ROLES.some(r => (roles[r.key] || []).length)
        ? WORKER_ROLES.map((r, i) => row(`${i + 1}. ${r.ja}`, (roles[r.key] || []).length ? roles[r.key].map(n => escapeHtml(n)).join('・') : '—')).join('')
        : '';

    const t = doc.temperatures || {};
    const hasTemps = doc.temperatures || doc.ovenTemp1 != null;
    const temp = (k) => val(doc[k] ?? t[k], '°C');

    const photo = doc.imageUrl || doc.photoUrl || it.photoUrl || '';

    const body = `
        <div class="hd-head">
            ${photo ? `<img class="hd-photo" src="${escapeHtml(it.thumbUrl || photo)}" alt="" onclick="openPhotoEnlarged('${escapeHtml(photo)}')" title="タップで拡大">` : '<div class="hd-photo hd-photo-empty">写真なし</div>'}
            <div class="hd-head-text">
                <div class="hd-title"><span class="roll-sub-badge">#${escapeHtml(it.orderIndex || '')}</span> ${escapeHtml(it.kizai || doc.kizai || doc.hinban || '')}</div>
                <div class="hd-sub">${escapeHtml(doc.hinban || '')}${doc.rollIndex ? ` ・ Roll ${escapeHtml(doc.rollIndex)} / ${escapeHtml(doc.totalRolls || '?')}` : ''}${doc.uniqueID ? ` ・ ID <strong>${escapeHtml(doc.uniqueID)}</strong>` : ''}</div>
                <div class="hd-status">${statusLabel}${doc.finishedEarly ? ' <span class="hd-badge warn">早期終了</span>' : ''}${doc.startEdited ? ' <span class="hd-badge edit">✎ 開始修正済</span>' : ''}</div>
            </div>
        </div>

        <div class="hd-time">
            <div><div class="hd-label">開始 (Start)</div><div class="hd-time-value">${start || '—'}</div></div>
            <div class="hd-time-arrow">→</div>
            <div><div class="hd-label">終了 (End)</div><div class="hd-time-value">${end || '—'}</div></div>
            <div><div class="hd-label">時間 (Duration)</div><div class="hd-time-value">${duration || '—'}</div></div>
        </div>

        <div class="hd-section">印刷 (Label printing)</div>
        ${printsHTML}

        <div class="hd-section">スキャン・入力値 (Scanned & entered)</div>
        ${row('ロット番号', val(doc.lotNo || it.lotNo))}
        ${row('材料QR', `<span class="hd-qr">${val(doc.rawMaterialQR || doc.qrScanned)}</span>`)}
        ${row('総長', val(doc.socho, ' m'))}
        ${row('S引長', val(doc.shiki, ' m'))}
        ${row('実長', val(doc.bicho ?? doc.meters, ' m'))}
        ${row('実巻長 (完了時)', val(doc.meters ?? doc.rollMeters, ' m'))}
        ${doc.counterMeters != null ? row('計数器 (PLC)', `${val(doc.counterMeters, ' m')}${doc.labelMeters != null && Number(doc.labelMeters) !== Number(doc.counterMeters) ? ` <span class="hd-muted">ラベル ${escapeHtml(doc.labelMeters)} m</span>` : ''}`) : ''}

        <div class="hd-section">作業者 (Workers)</div>
        ${row('投入登録 (タブレット1)', `${val(doc.feederWorker || doc.worker)}${fedAt ? ` <span class="hd-muted">${fedAt}</span>` : ''}`)}
        ${row('包装・印刷 (タブレット2)', val(doc.wrapperWorker))}
        ${rolesHTML}

        ${hasTemps ? `
        <div class="hd-section">開始時温度 (Start temperatures)</div>
        ${row('炉温 1 / 2 / 3', `${temp('ovenTemp1')} / ${temp('ovenTemp2')} / ${temp('ovenTemp3')}`)}
        ${row('周囲温度 / 湿度', `${temp('ambientTemp')} / ${val(doc.ambientHumidity ?? t.ambientHumidity, '%')}`)}
        ` : ''}

        ${doc._id ? `
        <div class="hd-section">ラベル写真 (Label photos)</div>
        ${t1RollPhotoStripHtml(doc, it)}
        ` : ''}

        ${isLocalExcluded ? '<div class="hd-muted" style="margin-top: 10px;">※ 投入前に除外された巻きです (Excluded before feeding — no production record)</div>' : ''}
    `;

    let overlay = document.getElementById('historyDetailOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'historyDetailOverlay';
        overlay.className = 'hd-overlay';
        document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
        <div class="hd-card" role="dialog" aria-modal="true">
            <div class="hd-card-header">
                <span>生産詳細 (Production details)</span>
                <button type="button" class="hd-close" onclick="closeHistoryDetailModal()" aria-label="閉じる">✕</button>
            </div>
            <div class="hd-card-body">${body}</div>
            <div class="hd-card-footer">
                <button type="button" class="btn btn-primary btn-full" onclick="closeHistoryDetailModal()">閉じる (Close)</button>
            </div>
        </div>
    `;
    overlay.style.display = 'flex';
    overlay.onclick = (e) => { if (e.target === overlay) closeHistoryDetailModal(); };
}

// -----------------------------------------------------
// Extra label photos from the history detail (2026-12-21), same as Tablet 2:
// POST /api/firstkojo/roll-photo (mode 'add', tablet 'tablet1') -> roll.extraPhotos.
// The feeding photo (imageUrl) stays.
// -----------------------------------------------------
const t1RollPhoto = { itemId: null, doc: null, base64: '', busy: false };
// Photos saved from this tablet, by roll id (a history refresh that started before the save may
// come back with the old data; these stay visible until the server data has them)
const t1SavedRollPhotos = {};

function t1RollPhotoList(doc, it) {
    const list = [];
    const first = doc.imageUrl || doc.photoUrl || it?.photoUrl || '';
    if (first) list.push({ url: first, thumbUrl: it?.thumbUrl || doc.imageThumbUrl || first, short: 'T1', label: '投入時 (タブレット1)', note: '', takenAt: doc.createdAt || '' });
    const fromDoc = (Array.isArray(doc.extraPhotos) ? doc.extraPhotos : []).filter(p => p && p.url);
    const urls = new Set(fromDoc.map(p => p.url));
    [...fromDoc, ...(t1SavedRollPhotos[String(doc._id)] || []).filter(p => !urls.has(p.url))].forEach((p, i) => {
        if (p && p.url) list.push({
            url: p.url, thumbUrl: p.thumbUrl || p.url, short: `+${i + 1}`,
            label: `追加 ${i + 1} (${p.tablet === 'tablet1' ? 'タブレット1' : 'タブレット2'})`,
            note: p.note || '', takenAt: p.takenAt || '', worker: p.worker || ''
        });
    });
    return list;
}

function t1RollPhotoStripHtml(doc, it) {
    const key = escapeHtml(String(it?.itemId || doc.itemId || doc._id));
    const photos = t1RollPhotoList(doc, it);
    return `
        <div class="t1-photo-strip">
            ${photos.map((p, i) => `
                <button type="button" class="t1-photo-thumb ${i === 0 && p.short === 'T1' ? '' : 'is-extra'}" onclick="openT1RollGallery('${key}', ${i})" title="${escapeHtml(p.label)}">
                    <img src="${escapeHtml(p.thumbUrl)}" alt=""><span>${p.short}</span>
                </button>`).join('')}
            <button type="button" class="t1-photo-add" onclick="startT1RollPhoto('${key}')" title="ラベルに書き込みがある時など、追加の写真を撮影します">
                <svg viewBox="0 0 24 24" width="18" height="18" stroke="currentColor" stroke-width="2" fill="none"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                写真追加
            </button>
        </div>
        ${photos.filter(p => p.note).map(p => `<div class="t1-photo-note"><strong>${escapeHtml(p.short)}</strong> ${escapeHtml(p.note)}</div>`).join('')}`;
}

function ensureT1RollPhotoUi() {
    if (document.getElementById('t1RollPhotoInput')) return;
    const input = document.createElement('input');
    input.type = 'file'; input.accept = 'image/*'; input.setAttribute('capture', 'environment');
    input.id = 't1RollPhotoInput'; input.style.display = 'none';
    input.addEventListener('change', onT1RollPhotoCaptured);
    document.body.appendChild(input);

    const modal = document.createElement('div');
    modal.id = 't1RollPhotoModal';
    modal.className = 't1-photo-modal';
    modal.innerHTML = `
        <div class="t1-photo-dialog">
            <div class="t1-photo-head"><strong>追加写真の保存</strong><span id="t1RollPhotoTarget"></span></div>
            <img id="t1RollPhotoPreview" alt="">
            <label for="t1RollPhotoNote" class="t1-photo-label">メモ (任意)</label>
            <textarea id="t1RollPhotoNote" rows="2" maxlength="300" placeholder="例: 5m 廃棄、ラベルに記入"></textarea>
            <div class="t1-photo-actions">
                <button type="button" class="t1-photo-btn" onclick="document.getElementById('t1RollPhotoInput').click()">撮り直す</button>
                <button type="button" class="t1-photo-btn" onclick="closeT1RollPhotoModal()">キャンセル</button>
                <button type="button" class="t1-photo-btn is-primary" id="t1RollPhotoSave" onclick="saveT1RollPhoto()">保存</button>
            </div>
        </div>`;
    document.body.appendChild(modal);

    const gal = document.createElement('div');
    gal.id = 't1RollGallery';
    gal.className = 't1-photo-modal';
    gal.innerHTML = `
        <div class="t1-photo-dialog is-gallery">
            <div class="t1-photo-head"><strong id="t1RollGalleryTitle">写真</strong>
                <button type="button" class="t1-photo-btn" onclick="document.getElementById('t1RollGallery').classList.remove('open')">閉じる</button></div>
            <div id="t1RollGalleryBody" class="t1-gallery-body"></div>
        </div>`;
    gal.addEventListener('click', (e) => { if (e.target === gal) gal.classList.remove('open'); });
    document.body.appendChild(gal);
}

function startT1RollPhoto(itemKey) {
    const it = state.historyItemsById?.[String(itemKey)];
    const doc = it?.rawDoc;
    if (!doc || !doc._id) { showToast('対象のロールが見つかりません', 'warning'); return; }
    ensureT1RollPhotoUi();
    t1RollPhoto.itemId = String(itemKey);
    t1RollPhoto.doc = doc;
    document.getElementById('t1RollPhotoInput').click();
}

function onT1RollPhotoCaptured(ev) {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !t1RollPhoto.doc) return;
    const reader = new FileReader();
    reader.onload = async (e) => {
        const raw = e.target?.result;
        if (!raw) return;
        const show = async () => {
            t1RollPhoto.base64 = await makePhotoThumbnail(raw, 1600, 0.85) || raw;
            const d = t1RollPhoto.doc;
            document.getElementById('t1RollPhotoPreview').src = t1RollPhoto.base64;
            document.getElementById('t1RollPhotoTarget').textContent = `${d.kizai || d.hinban || ''}  Roll ${d.rollIndex || 1} / ${d.totalRolls || 1}`;
            document.getElementById('t1RollPhotoModal').classList.add('open');
        };
        const blur = await detectBlur(raw, 60);
        if (blur.isBlurry) showBlurWarning(blur.score, () => document.getElementById('t1RollPhotoInput').click(), show);
        else show();
    };
    reader.readAsDataURL(file);
}

function closeT1RollPhotoModal() {
    document.getElementById('t1RollPhotoModal')?.classList.remove('open');
    t1RollPhoto.base64 = '';
    const n = document.getElementById('t1RollPhotoNote');
    if (n) n.value = '';
}

async function saveT1RollPhoto() {
    const doc = t1RollPhoto.doc;
    if (!doc || !t1RollPhoto.base64 || t1RollPhoto.busy) return;
    t1RollPhoto.busy = true;
    const btn = document.getElementById('t1RollPhotoSave');
    if (btn) { btn.disabled = true; btn.textContent = '保存中...'; }
    try {
        const res = await fetch(`${serverURL}/api/firstkojo/roll-photo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                rollId: doc._id,
                base64: t1RollPhoto.base64,
                thumbBase64: await makePhotoThumbnail(t1RollPhoto.base64, 200, 0.7),
                worker: state.workerName || '',
                machine: state.machineName || '',
                date: state.selectedDate,
                note: document.getElementById('t1RollPhotoNote')?.value || '',
                tablet: 'tablet1'
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        t1SavedRollPhotos[String(doc._id)] = [...(t1SavedRollPhotos[String(doc._id)] || []), data.photo];
        closeT1RollPhotoModal();
        showToast('追加写真を保存しました', 'success', 3000);
        if (document.getElementById('historyDetailOverlay')?.style.display === 'flex') openHistoryDetailModal(t1RollPhoto.itemId);
    } catch (err) {
        console.error('extra photo save failed', err);
        showToast(`写真の保存に失敗しました: ${err.message}`, 'error', 6000);
    } finally {
        t1RollPhoto.busy = false;
        if (btn) { btn.disabled = false; btn.textContent = '保存'; }
    }
}

function openT1RollGallery(itemKey, startIndex = 0) {
    const it = state.historyItemsById?.[String(itemKey)];
    const doc = it?.rawDoc;
    if (!doc) return;
    ensureT1RollPhotoUi();
    const photos = t1RollPhotoList(doc, it);
    document.getElementById('t1RollGalleryTitle').textContent = `${doc.kizai || doc.hinban || ''} の写真 (${photos.length})`;
    const fmt = (t) => { const d = t ? new Date(t) : null; return d && !isNaN(d.getTime()) ? d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''; };
    document.getElementById('t1RollGalleryBody').innerHTML = photos.map((p, i) => `
        <figure class="t1-gallery-item" id="t1GalleryItem${i}">
            <img src="${escapeHtml(p.url)}" alt="">
            <figcaption><strong>${escapeHtml(p.label)}</strong>${p.takenAt ? ` · ${escapeHtml(fmt(p.takenAt))}` : ''}${p.worker ? ` · ${escapeHtml(p.worker)}` : ''}
                ${p.note ? `<div class="t1-photo-note">${escapeHtml(p.note)}</div>` : ''}</figcaption>
        </figure>`).join('') || '<p>写真はありません</p>';
    document.getElementById('t1RollGallery').classList.add('open');
    setTimeout(() => document.getElementById(`t1GalleryItem${startIndex}`)?.scrollIntoView({ block: 'start' }), 50);
}

function closeHistoryDetailModal() {
    const overlay = document.getElementById('historyDetailOverlay');
    if (overlay) {
        overlay.style.display = 'none';
        overlay.innerHTML = '';
    }
}

function previewHistoryItem(itemId, event) {
    if (event) event.stopPropagation();
    const edits = getItemEdits();
    const edit = edits[itemId] || {};

    let targetItem = null;
    if (state.scheduledItems) {
        targetItem = state.scheduledItems.find((it, idx) => it.id === itemId || it._id === itemId || getItemKey(it, undefined, idx) === itemId);
    }
    if (!targetItem && state.stagingQueue) {
        const qItem = state.stagingQueue.find(q => q.itemId === itemId || q._id === itemId || q.id === itemId);
        if (qItem) targetItem = qItem;
    }
    if (!targetItem && state.currentGroups) {
        for (const grp of state.currentGroups) {
            if (grp.items) {
                const found = grp.items.find((it, ri) => getItemKey(it, undefined, ri) === itemId || it.id === itemId);
                if (found) {
                    targetItem = found;
                    break;
                }
            }
        }
    }

    if (!targetItem) {
        targetItem = {
            id: itemId,
            type: 'hinban',
            hinban: edit.hinban || edit.kizai || '材料',
            kizai: edit.kizai || edit.hinban || '',
            orderIndex: edit.orderIndex || 1,
            rollIndex: edit.rollIndex || 1,
            meters: edit.meters || 100,
            lotNo: edit.lotNo || '',
            shippingDest: edit.shippingDest || '',
            color: edit.color || '',
            zuban: edit.zuban || ''
        };
    }

    state.selectedItem = targetItem;
    sessionStorage.setItem('firstkojo_nippo_selected_item', JSON.stringify(targetItem));
    switchMainTab(3);
    loadItemDetail(targetItem);
}

function renderHistoryList() {
    const container = document.getElementById('historyListContainer');
    if (!container) return;

    updateHistoryBadges();

    if (state.historyView === 'list') {
        container.classList.remove('history-flat-list');
        container.innerHTML = renderHistoryTableView();
        return;
    }

    container.classList.add('history-flat-list');

    const items = [];
    const queueDocs = state.stagingQueue || [];

    // 1. Load history items directly from MongoDB queue collection (synced across all tablets)
    // ONLY completed or excluded items belong in the History tab!
    const historyDocs = queueDocs.filter(doc =>
        doc && (doc.status === 'completed' || doc.status === 'excluded' || doc.status === 'scrapped')
    );

    historyDocs.forEach((doc, qIdx) => {
        // Find matching item in scheduledItems to resolve exact orderIndex (#1, #2, #3...)
        let matchedSched = null;
        if (state.scheduledItems) {
            matchedSched = state.scheduledItems.find(s =>
                (doc.itemId && s.id === doc.itemId) ||
                (s.hinban === doc.hinban && (s.rollIndex == doc.rollIndex || s.orderIndex == doc.orderIndex)) ||
                (s.kizai === doc.kizai && s.orderIndex == doc.orderIndex)
            );
        }

        let orderIndex = doc.orderIndex;
        if (!orderIndex || isNaN(Number(orderIndex))) {
            if (matchedSched && matchedSched.orderIndex) {
                orderIndex = matchedSched.orderIndex;
            } else if (state.scheduledItems) {
                const foundIdx = state.scheduledItems.findIndex(s => s.hinban === doc.hinban || s.kizai === doc.kizai);
                if (foundIdx !== -1) orderIndex = foundIdx + 1;
            }
        }
        if (!orderIndex) orderIndex = doc.queuePosition || (qIdx + 1);

        items.push({
            itemId: doc.itemId || doc._id || doc.id,
            mongoId: doc._id,
            type: (doc.status === 'excluded' || doc.status === 'scrapped') ? 'excluded' : 'enqueued',
            status: doc.status || 'completed',
            orderIndex: Number(orderIndex) || (qIdx + 1),
            kizai: (matchedSched && (matchedSched.kizai || matchedSched.hinban)) || getScheduleDisplayName(doc) || '材料',
            // PSA2: the winder counter (計数器) is the roll's real meters; else the raw label's 実長
            meters: Number.isFinite(Number(doc.counterMeters)) && Number(doc.counterMeters) > 0 ? Number(doc.counterMeters) : (doc.bicho || doc.rollMeters || doc.meters || 0),
            fromCounter: Number.isFinite(Number(doc.counterMeters)) && Number(doc.counterMeters) > 0,
            lotNo: doc.lotNo || '',
            photoUrl: doc.imageUrl || doc.photoUrl || '',
            thumbUrl: getThumbUrl(doc, getItemEdits()[doc.itemId] || null),
            rawDoc: doc
        });
    });

    // 2. Also merge local excluded edits if they were excluded before enqueuing to MongoDB
    const edits = getItemEdits();
    Object.keys(edits).forEach(itemId => {
        const e = edits[itemId];
        if (e.isExcluded && !items.some(it => it.itemId === itemId)) {
            let matchedSched = null;
            if (state.scheduledItems) {
                matchedSched = state.scheduledItems.find((s, idx) => s.id === itemId || getItemKey(s, undefined, idx) === itemId);
            }
            const orderIndex = e.orderIndex || matchedSched?.orderIndex || 1;
            items.push({
                itemId,
                type: 'excluded',
                status: 'excluded',
                orderIndex: Number(orderIndex) || 1,
                kizai: e.kizai || matchedSched?.kizai || e.hinban || matchedSched?.hinban || '材料',
                meters: e.bicho || e.meters || matchedSched?.meters || 0,
                lotNo: e.lotNo || '',
                photoUrl: e.photoUrl || e.photoBase64 || '',
                thumbUrl: e.photoThumbUrl || e.photoUrl || '',
                rawDoc: e
            });
        }
    });

    // 3. Ended 段替え / setup timers
    Object.values(state.setupRecords || {}).forEach(rec => {
        if (!rec || rec.status !== 'done') return;
        items.push({ itemId: rec.setupId, type: 'setup', status: 'done', orderIndex: Number(rec.orderIndex) || 0, rawDoc: rec });
    });

    // Sort by order index ascending so the order sequence (#1, #2, #3...) is preserved
    items.sort((a, b) => (Number(a.orderIndex) || 0) - (Number(b.orderIndex) || 0));

    const filter = state.historyFilter || 'all';
    const filtered = items.filter(it => {
        if (it.type === 'setup') return filter === 'all';
        if (filter === 'enqueued') return it.type === 'enqueued';
        if (filter === 'excluded') return it.type === 'excluded';
        return true;
    });

    if (filtered.length === 0) {
        container.innerHTML = `
            <div class="staging-queue-empty">
                ${_t('fk_history_empty')}
            </div>
        `;
        return;
    }

    // Keep the rendered items so the 詳細 pop-up can read the full record
    state.historyItemsById = {};
    filtered.forEach(it => { if (it.itemId) state.historyItemsById[String(it.itemId)] = it; });

    let html = '';
    filtered.forEach(it => {
        if (it.type === 'setup') {
            html += renderSetupHistoryRow(it.rawDoc);
            return;
        }
        const isExcluded = (it.status === 'excluded' || it.type === 'excluded');

        let statusTagHTML = '';
        let actionHTML = '';

        if (it.status === 'completed') {
            // No pill next to the meters: "Completed" is already shown before the Details button
            statusTagHTML = '';
            actionHTML = `<span style="font-size: 0.8rem; color: #4338CA; font-weight: 700; display: inline-flex; align-items: center; gap: 4px; padding-right: 4px;">${_t('fk_status_completed')}</span>`;
        } else if (it.status === 'active' || it.status === 'in-progress') {
            statusTagHTML = `<span class="tag-pill" style="font-size: 0.775rem; padding: 2px 8px; background: #ECFDF5; color: #059669; border: 1px solid #A7F3D0; font-weight: 700;">${_t('fk_status_in_progress')}</span>`;
            actionHTML = `<span style="font-size: 0.8rem; color: #059669; font-weight: 700; display: inline-flex; align-items: center; gap: 4px; padding-right: 4px;">● ${_t('fk_status_in_progress')}</span>`;
        } else if (it.status === 'skipped') {
            statusTagHTML = `<span class="tag-pill tag-excluded" style="font-size: 0.775rem; padding: 2px 8px;">スキップ</span>`;
            actionHTML = `<span style="font-size: 0.8rem; color: #6B7280; font-weight: 600; padding-right: 4px;">スキップ</span>`;
        } else if (isExcluded) {
            const autoClosed = it.rawDoc?.autoClosed || getItemEdits()[it.itemId]?.autoClosed;
            statusTagHTML = autoClosed
                ? `<span class="tag-pill tag-excluded" style="font-size: 0.775rem; padding: 2px 8px;" title="02:00 の日付変更で未処理のため自動で除外">未処理 (自動)</span>`
                : `<span class="tag-pill tag-excluded" style="font-size: 0.775rem; padding: 2px 8px;">${_t('fk_status_excluded')}</span>`;
            actionHTML = `<button type="button" class="btn-roll-exclude is-excluded" onclick="restoreExcludedItem('${it.itemId}', event)" title="${_t('fk_btn_restore')}">${_t('fk_btn_restore')}</button>`;
        } else {
            statusTagHTML = `<span class="tag-pill" style="font-size: 0.775rem; padding: 2px 8px; background: #ECFDF5; color: #059669; border: 1px solid #A7F3D0; font-weight: 700;">${_t('fk_status_queued')}</span>`;
            actionHTML = `<span style="font-size: 0.8rem; color: #059669; font-weight: 700; display: inline-flex; align-items: center; gap: 4px; padding-right: 4px;"><svg viewBox="0 0 20 20" fill="currentColor" width="14" height="14"><path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd"/></svg>${_t('fk_history_tag_linked')}</span>`;
        }

        html += `
            <div class="batch-roll-row ${isExcluded ? 'is-excluded-row' : ''}" data-item-id="${it.itemId}" onclick="previewHistoryItem('${it.itemId}', event)" title="${_t('fk_btn_detail')}">
                <div class="roll-row-left" style="display: flex; align-items: center; gap: 10px;">
                    <span class="roll-sub-badge">#${it.orderIndex}</span>
                    ${it.photoUrl ? `
                        <img class="history-thumb-mini" src="${it.thumbUrl || it.photoUrl}" alt="" loading="lazy" decoding="async" width="34" height="34" data-item-id="${it.itemId || it.mongoId || ''}" data-src="${it.photoUrl}" onload="this.style.opacity='1'; this.classList.remove('img-loading-pulse');" onerror="handleThumbImgError(this, '${it.photoUrl}', '${it.itemId || it.mongoId || ''}')" onclick="event.stopPropagation(); openPhotoEnlarged('${it.photoUrl}')" title="タップして拡大" style="width: 34px; height: 34px; border-radius: 6px; object-fit: cover; border: 1px solid #E5E7EB; cursor: pointer; flex-shrink: 0; background: #F3F4F6; transition: opacity 0.25s ease;">
                    ` : `
                        <div style="width: 34px; height: 34px; border-radius: 6px; background: #F3F4F6; border: 1px dashed #D1D5DB; display: flex; align-items: center; justify-content: center; color: #9CA3AF; font-size: 0.65rem; flex-shrink: 0;">-</div>
                    `}
                    <span class="history-item-hinban" style="font-weight: 700; color: #0F172A; font-size: 0.95rem;">${it.kizai}</span>
                    <span class="tag-pill meter-tag ${it.fromCounter ? 'is-counter' : ''}" style="font-size: 0.8rem; padding: 2px 8px;" title="${it.fromCounter ? '計数器 (PLC) の実測メーター' : '材料ラベルの実長 (入力値)'}">${it.meters ? (it.fromCounter ? Number(it.meters).toFixed(1) : it.meters) + ' m' : '0 m'}</span>
                    ${statusTagHTML}
                </div>

                <div class="roll-row-right" onclick="event.stopPropagation()" style="display: flex; gap: 6px; align-items: center;">
                    ${actionHTML}
                    <button type="button" class="btn-detail-secondary" onclick="openHistoryDetailModal('${it.itemId}', event)" title="${_t('fk_btn_detail')}">
                        ${_t('fk_btn_detail')}
                    </button>
                </div>
            </div>
        `;
    });

    container.innerHTML = html;
}

function restoreExcludedItem(itemId, event) {
    if (event) event.stopPropagation();
    setItemEdit(itemId, { isExcluded: false });
    const { item, group } = findRollForItemId(itemId);
    syncRollExcludeToServer(itemId, item, group, false);
    renderHistoryList();
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    showToast('項目を生産一覧に復帰させました', 'success', 2500);
}

// -----------------------------------------------------
// In-app confirm / notice pop-up (replaces browser confirm()/alert() for setup & start)
// appConfirm resolves true/false; appNotice resolves when closed.
// -----------------------------------------------------
// Epoch for HH:MM on the selected schedule date (tablet local time = JST)
function epochFromHM(h, m) {
    const [y, mo, d] = (state.selectedDate || getTodayDateString()).split('-').map(Number);
    // 00:00–01:59 belongs to the same production day but falls on the next calendar day
    return new Date(y, mo - 1, d + (h < DAY_CUTOFF_HOUR ? 1 : 0), h, m, 0, 0).getTime();
}

function hmFromEpoch(epoch) {
    const d = new Date(Number(epoch) || Date.now());
    return { h: d.getHours(), m: d.getMinutes() };
}

function fmtHM(epoch) {
    const { h, m } = hmFromEpoch(epoch);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// fields: [{ key, label, epoch }] -> big hour/minute steppers. validate(values) returns an error string or ''.
// Resolves false on cancel, true on OK (no fields) or { key: epoch } (with fields).
function appDialog({ title, message, icon = '❓', tone = 'brand', okLabel = 'はい (Yes)', cancelLabel = 'いいえ (No)', showCancel = true, fields = [], validate = null }) {
    return new Promise(resolve => {
        let overlay = document.getElementById('appDialogOverlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'appDialogOverlay';
            overlay.className = 'app-dialog-overlay';
            document.body.appendChild(overlay);
        }

        const values = {};
        fields.forEach(f => { values[f.key] = hmFromEpoch(f.epoch); });

        const fieldHTML = fields.map(f => `
            <div class="app-time-field" data-field="${f.key}">
                <div class="app-time-label">${escapeHtml(f.label)}</div>
                <div class="app-time-row">
                    <div class="app-time-unit">
                        <button type="button" data-step="${f.key}:h:1">▲</button>
                        <div class="app-time-value" data-show="${f.key}:h"></div>
                        <button type="button" data-step="${f.key}:h:-1">▼</button>
                    </div>
                    <div class="app-time-colon">:</div>
                    <div class="app-time-unit">
                        <button type="button" data-step="${f.key}:m:1">▲</button>
                        <div class="app-time-value" data-show="${f.key}:m"></div>
                        <button type="button" data-step="${f.key}:m:-1">▼</button>
                    </div>
                </div>
                <div class="app-time-quick">
                    <button type="button" data-quick="${f.key}:-10">−10分</button>
                    <button type="button" data-quick="${f.key}:-5">−5分</button>
                    <button type="button" data-quick="${f.key}:-1">−1分</button>
                    <button type="button" data-quick="${f.key}:now">今 (Now)</button>
                </div>
            </div>
        `).join('');

        overlay.innerHTML = `
            <div class="app-dialog-card tone-${tone}" role="dialog" aria-modal="true">
                <div class="app-dialog-icon">${icon}</div>
                <div class="app-dialog-title">${escapeHtml(title || '')}</div>
                <div class="app-dialog-message">${escapeHtml(message || '').replace(/\n/g, '<br>')}</div>
                ${fieldHTML ? `<div class="app-time-fields">${fieldHTML}</div>` : ''}
                <div class="app-dialog-error" data-error></div>
                <div class="app-dialog-actions">
                    ${showCancel ? `<button type="button" class="btn btn-secondary" data-dialog="cancel">${escapeHtml(cancelLabel)}</button>` : ''}
                    <button type="button" class="btn app-dialog-ok" data-dialog="ok">${escapeHtml(okLabel)}</button>
                </div>
            </div>
        `;
        overlay.style.display = 'flex';

        const epochs = () => {
            const out = {};
            Object.keys(values).forEach(k => { out[k] = epochFromHM(values[k].h, values[k].m); });
            return out;
        };
        const errEl = overlay.querySelector('[data-error]');
        const refresh = () => {
            Object.keys(values).forEach(k => {
                overlay.querySelector(`[data-show="${k}:h"]`).textContent = String(values[k].h).padStart(2, '0');
                overlay.querySelector(`[data-show="${k}:m"]`).textContent = String(values[k].m).padStart(2, '0');
            });
            const msg = validate && fields.length ? validate(epochs()) : '';
            errEl.textContent = msg || '';
            overlay.querySelector('[data-dialog="ok"]').disabled = Boolean(msg);
        };
        overlay.querySelectorAll('[data-step]').forEach(btn => {
            btn.onclick = () => {
                const [k, unit, dir] = btn.dataset.step.split(':');
                const v = values[k];
                if (unit === 'h') v.h = (v.h + Number(dir) + 24) % 24;
                else v.m = (v.m + Number(dir) + 60) % 60;
                refresh();
            };
        });
        overlay.querySelectorAll('[data-quick]').forEach(btn => {
            btn.onclick = () => {
                const [k, amount] = btn.dataset.quick.split(':');
                const base = amount === 'now' ? Date.now() : epochFromHM(values[k].h, values[k].m) + Number(amount) * 60000;
                values[k] = hmFromEpoch(base);
                refresh();
            };
        });
        refresh();

        const close = (result) => {
            overlay.style.display = 'none';
            overlay.innerHTML = '';
            resolve(result);
        };
        overlay.querySelector('[data-dialog="ok"]').onclick = () => {
            if (!fields.length) return close(true);
            const vals = epochs();
            const msg = validate ? validate(vals) : '';
            if (msg) { errEl.textContent = msg; return; }
            close(vals);
        };
        const cancelBtn = overlay.querySelector('[data-dialog="cancel"]');
        if (cancelBtn) cancelBtn.onclick = () => close(false);
        overlay.onclick = (e) => { if (e.target === overlay && showCancel) close(false); };
    });
}

// Shared checks for operator-entered times
function validateNotFuture(epoch, label) {
    if (epoch > Date.now() + 60000) return `${label}に未来の時刻は設定できません`;
    return '';
}

function appConfirm(title, message, options = {}) {
    return appDialog({ title, message, ...options });
}

function appNotice(title, message, options = {}) {
    return appDialog({ title, message, icon: '⚠️', tone: 'warn', okLabel: 'OK', showCancel: false, ...options });
}

// -----------------------------------------------------
// 段替え / Setup timers (start & end from the List tab)
// -----------------------------------------------------
function getSetupDisplayName(setupItem) {
    if (!setupItem) return '段替え';
    const base = setupItem.name || '段替え';
    return setupItem.comment ? `${base} ${setupItem.comment}` : base;
}

function getRunningSetup() {
    return Object.values(state.setupRecords || {}).find(r => r && r.status === 'running') || null;
}

function formatElapsed(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(sec).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

async function refreshSetupRecords() {
    if (!state.selectedDate) return;
    await fetchProductionStatus(state.selectedDate);
    renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
    renderHistoryList();
}

async function startSetupPrompt(gIdx) {
    const group = state.currentGroups?.[gIdx];
    if (!group || group.type !== 'setup') return;
    const setupItem = group.items[0];
    const name = getSetupDisplayName(setupItem);

    const running = getRunningSetup();
    if (running && running.setupId !== group.groupId) {
        await appNotice('段替え実行中', `「${running.name || '段替え'}」が実行中です。先に終了してください。\n(Another setup is running. End it first.)`);
        openSetupTimerModal();
        return;
    }
    if (running && running.setupId === group.groupId) {
        openSetupTimerModal();
        return;
    }
    const okStart = await appConfirm(`#${setupItem.orderIndex} 「${name}」を開始しますか？`, `開始時刻を確認してください。押し忘れた場合は実際の時刻に変更できます。\n(Check the start time. Change it if you started earlier.)`, {
        icon: '▶️', tone: 'amber', okLabel: '▶ 開始する (Start)', cancelLabel: 'キャンセル',
        fields: [{ key: 'start', label: '開始時刻 (Start time)', epoch: Date.now() }],
        validate: (v) => validateNotFuture(v.start, '開始時刻')
    });
    if (!okStart) return;

    try {
        const res = await fetch(`${serverURL}/api/production/setup/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                date: state.selectedDate,
                machine: state.machineName || 'PSA2',
                setupId: group.groupId,
                orderIndex: setupItem.orderIndex,
                name,
                plannedMins: Number(setupItem.duration) || 0,
                startEpoch: okStart.start,
                worker: state.workerName || '',
                workerRoles: getWorkerRolesPayload()
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);

        state.setupRecords = { ...state.setupRecords, [group.groupId]: data.record };
        state.setupModalMinimized = false;
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        updateSetupTimerUI();
    } catch (err) {
        console.error('Could not start setup:', err);
        await appNotice('開始できませんでした', err.message);
        return;
    }
}

async function endSetupPrompt() {
    const running = getRunningSetup();
    if (!running) return;
    const startEpoch = Number(running.startEpoch) || Date.now();
    const okEnd = await appConfirm(`${running.orderIndex ? `#${running.orderIndex} ` : ''}「${running.name || '段替え'}」を終了しますか？`, `開始 ${running.startTime || fmtHM(startEpoch)}。終了を押し忘れた場合は実際の終了時刻に変更できます。\n(Change the end time if you finished earlier.)`, {
        icon: '■', tone: 'danger', okLabel: '■ 終了する (End)', cancelLabel: 'キャンセル',
        fields: [{ key: 'end', label: '終了時刻 (End time)', epoch: Date.now() }],
        validate: (v) => validateNotFuture(v.end, '終了時刻') || (v.end <= startEpoch ? `終了時刻は開始 ${fmtHM(startEpoch)} より後にしてください` : '')
    });
    if (!okEnd) return;

    try {
        const res = await fetch(`${serverURL}/api/production/setup/end`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: state.selectedDate, setupId: running.setupId, endEpoch: okEnd.end, worker: state.workerName || '' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);

        state.setupRecords = { ...state.setupRecords, [running.setupId]: data.record };
        updateSetupTimerUI();
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        renderHistoryList();
        showToast(`「${running.name || '段替え'}」終了 (${data.record.durationMins} 分)`, 'success', 3000);

        // Ending the setup is when production really starts for a roll already waiting in the queue
        const waiting = (state.stagingQueue || []).find(q =>
            q && (q.status === 'in-progress' || q.status === 'active') && q.startedBy === 'enqueue' && q.startConfirmed !== true
        );
        if (waiting) {
            try {
                await fetch(`${serverURL}/api/production/queue/confirm-start`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ _id: waiting._id, startEpoch: data.record.endEpoch, worker: state.workerName || '' })
                });
                await fetchProductionQueue();
            } catch (e) {
                console.warn('Could not auto-confirm roll start after setup:', e);
            }
        }
    } catch (err) {
        console.error('Could not end setup:', err);
        await appNotice('終了できませんでした', err.message);
    }
}

async function editSetupTimes(setupId, event) {
    if (event) event.stopPropagation();
    const id = setupId || getRunningSetup()?.setupId;
    const rec = state.setupRecords?.[id];
    if (!rec) return;
    const isDone = rec.status === 'done';
    const fields = [{ key: 'start', label: '開始時刻 (Start time)', epoch: rec.startEpoch }];
    if (isDone) fields.push({ key: 'end', label: '終了時刻 (End time)', epoch: rec.endEpoch });

    const result = await appConfirm(`${rec.orderIndex ? `#${rec.orderIndex} ` : ''}「${rec.name || '段替え'}」の時刻修正`, isDone ? '実際の開始・終了時刻に修正してください。(Correct the real start / end time.)' : '実際の開始時刻に修正してください。(Correct the real start time.)', {
        icon: '✎', tone: 'amber', okLabel: '保存 (Save)', cancelLabel: 'キャンセル',
        fields,
        validate: (v) => validateNotFuture(v.start, '開始時刻') ||
            (isDone ? (validateNotFuture(v.end, '終了時刻') || (v.end <= v.start ? '終了時刻は開始時刻より後にしてください' : '')) : '')
    });
    if (!result) return;

    try {
        const res = await fetch(`${serverURL}/api/production/setup/edit-times`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: state.selectedDate, setupId: id, startEpoch: result.start, endEpoch: result.end, worker: state.workerName || '' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        state.setupRecords = { ...state.setupRecords, [id]: data.record };
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        renderHistoryList();
        updateSetupTimerUI();
        showToast('時刻を修正しました', 'success', 2500);
    } catch (err) {
        await appNotice('修正できませんでした', err.message);
    }
}

async function undoSetupEnd(setupId, event) {
    if (event) event.stopPropagation();
    const rec = state.setupRecords?.[setupId];
    if (!rec) return;
    const okUndo = await appConfirm(`「${rec.name || '段替え'}」の終了を取り消しますか？`, '実行中に戻します。開始時刻はそのままです。\n(Undo the end and resume the timer.)', { icon: '↩️', tone: 'amber', okLabel: '元に戻す (Undo)', cancelLabel: 'キャンセル' });
    if (!okUndo) return;
    try {
        const res = await fetch(`${serverURL}/api/production/setup/undo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: state.selectedDate, setupId })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
        state.setupRecords = { ...state.setupRecords, [setupId]: data.record };
        state.setupModalMinimized = true;
        renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        renderHistoryList();
        updateSetupTimerUI();
    } catch (err) {
        await appNotice('取り消しできませんでした', err.message);
    }
}

function renderSetupHistoryRow(rec) {
    const planned = Number(rec.plannedMins) || 0;
    const actual = Number(rec.durationMins) || 0;
    const over = planned > 0 && actual > planned;
    const diffText = planned > 0 ? (over ? `+${actual - planned}分 超過` : `予定内 (${planned}分)`) : '';
    return `
        <div class="batch-roll-row setup-history-row">
            <div class="roll-row-left" style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                <span class="roll-sub-badge">#${escapeHtml(rec.orderIndex || '-')}</span>
                <span class="setup-tag-pill">段替</span>
                <span class="history-item-hinban" style="font-weight: 700; color: #0F172A; font-size: 0.95rem;">${escapeHtml(rec.name || '段替え')}</span>
                <span style="font-size: 0.85rem; color: #475569; font-weight: 600;">${escapeHtml(rec.startTime || '')} 〜 ${escapeHtml(rec.endTime || '')}</span>
                <span class="tag-pill" style="font-size: 0.8rem; padding: 2px 8px; font-weight: 800; ${over ? 'background:#FEE2E2; color:#B91C1C; border:1px solid #FCA5A5;' : 'background:#ECFDF5; color:#047857; border:1px solid #A7F3D0;'}">${actual} 分</span>
                ${diffText ? `<span style="font-size: 0.78rem; font-weight: 700; color: ${over ? '#B91C1C' : '#047857'};">${diffText}</span>` : ''}
                ${(rec.startEdited || rec.endEdited) ? `<span class="setup-edited-mark" title="時刻が修正されています">✎ 修正済</span>` : ''}
            </div>
            <div class="roll-row-right" style="display: flex; gap: 6px; align-items: center;">
                <button type="button" class="btn-detail-secondary" onclick="editSetupTimes('${escapeHtml(rec.setupId)}', event)" title="開始・終了時刻を修正 (Edit times)">✎ 時刻修正</button>
                <button type="button" class="btn-roll-exclude is-excluded" onclick="undoSetupEnd('${escapeHtml(rec.setupId)}', event)" title="終了を取り消す (Undo end)">元に戻す</button>
            </div>
        </div>
    `;
}

function openSetupTimerModal() {
    if (!getRunningSetup()) return;
    state.setupModalMinimized = false;
    updateSetupTimerUI();
}

function minimizeSetupTimerModal() {
    state.setupModalMinimized = true;
    updateSetupTimerUI();
}

// Drives the big pop-up, the pinned bar and the elapsed text on the List row (called every second)
function updateSetupTimerUI() {
    const running = getRunningSetup();
    const modal = document.getElementById('setupTimerModal');
    const bar = document.getElementById('setupTimerBar');

    if (!running) {
        if (modal) modal.style.display = 'none';
        if (bar) bar.style.display = 'none';
        document.body.classList.remove('has-setup-timer-bar');
        return;
    }

    const elapsedMs = Date.now() - (Number(running.startEpoch) || Date.now());
    const elapsedText = formatElapsed(elapsedMs);
    const planned = Number(running.plannedMins) || 0;
    const overMins = planned > 0 ? Math.floor(elapsedMs / 60000) - planned : 0;
    const isOver = planned > 0 && elapsedMs > planned * 60000;
    const overText = isOver ? `+${Math.max(1, overMins)}分 超過` : (planned > 0 ? `予定 ${planned} 分` : '');

    document.querySelectorAll('[data-setup-elapsed]').forEach(el => { el.textContent = elapsedText; });

    if (modal) {
        modal.style.display = state.setupModalMinimized ? 'none' : 'flex';
        modal.classList.toggle('is-over', isOver);
        const nameEl = document.getElementById('setupTimerName');
        const timeEl = document.getElementById('setupTimerElapsed');
        const metaEl = document.getElementById('setupTimerMeta');
        if (nameEl) {
            nameEl.innerHTML = `${running.orderIndex ? `<span class="setup-timer-order">#${escapeHtml(running.orderIndex)}</span>` : ''}${escapeHtml(running.name || '段替え')}`;
        }
        if (timeEl) timeEl.textContent = elapsedText;
        if (metaEl) metaEl.textContent = `開始 ${running.startTime || ''}${overText ? ` ・ ${overText}` : ''}`;
    }
    if (bar) {
        bar.style.display = state.setupModalMinimized ? 'flex' : 'none';
        bar.classList.toggle('is-over', isOver);
        const barText = document.getElementById('setupTimerBarText');
        if (barText) barText.textContent = `⏱ ${running.orderIndex ? `#${running.orderIndex} ` : ''}${running.name || '段替え'} 実行中 ${elapsedText}${isOver ? ` (${overText})` : ''}`;
    }
    document.body.classList.toggle('has-setup-timer-bar', state.setupModalMinimized);
}

setInterval(updateSetupTimerUI, 1000);

// --- SSE Realtime Synchronization ---
let productionEventSource = null;

function setupProductionSSE() {
    if (productionEventSource) {
        try { productionEventSource.close(); } catch (e) { }
        productionEventSource = null;
    }

    const sseUrl = `${serverURL}/api/production/events?date=${encodeURIComponent(state.selectedDate)}`;
    console.log(`🔌 Connecting Production SSE -> ${sseUrl}`);
    try {
        productionEventSource = new EventSource(sseUrl);
        productionEventSource.onopen = () => {
            console.log('⚡ Production SSE Connected');
        };
        productionEventSource.onmessage = (event) => {
            if (!event.data) return;
            try {
                const data = JSON.parse(event.data);
                handleProductionSSEEvent(data);
            } catch (e) {
                // Heartbeat / ignore
            }
        };
        productionEventSource.onerror = (err) => {
            console.warn('⚠️ Production SSE reconnecting:', err);
        };
    } catch (e) {
        console.warn('⚠️ Failed to initialize EventSource:', e);
    }
}

// -----------------------------------------------------
// List tab: workers reorder groups (hold & drag) and add tasks (＋ button).
// Saved to the shared schedule (freyaAdmin2 sees it). Every save carries the schedule revision,
// so a stale tablet or admin page gets 409 instead of overwriting someone else's change.
// Only groups that have not started can move; # numbers follow the new order.
// -----------------------------------------------------
function scheduleMonthDate(dateStr = state.selectedDate) {
    return { month: dateStr.slice(0, 7), date: Number(dateStr.slice(8, 10)) };
}

// Re-read the day's list without the loading skeleton (after a move / add, or another device's change)
async function reloadScheduleQuietly() {
    if (state.reorderDrag) { state.scheduleReloadPending = true; return; }
    const dateStr = state.selectedDate;
    if (!dateStr) return;
    try {
        const { month, date } = scheduleMonthDate(dateStr);
        const res = await fetch(`${serverURL}/api/production/schedule/daily?month=${encodeURIComponent(month)}&date=${date}`);
        const data = await res.json();
        if (!data.success || !data.schedule || dateStr !== state.selectedDate) return;
        state.dailySchedule = data.schedule;
        const startTime = data.schedule.startTime || '08:00';
        state.scheduledItems = computeTimeSchedule(data.schedule.scheduleOrder || [], startTime);
        renderScheduleList(state.scheduledItems, startTime);
    } catch (err) {
        console.warn('Could not reload schedule:', err);
    }
}

async function postScheduleEdit(path, body) {
    const { month, date } = scheduleMonthDate();
    const res = await fetch(`${serverURL}/api/production/schedule/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month, date, baseRevision: state.dailySchedule?.revision || 0, worker: state.workerName || '', ...body })
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409) {
        await reloadScheduleQuietly();
        const by = data.lastChangedBy ? `\n(${data.lastChangedBy.name || ''} ${data.lastChangedBy.source === 'admin' ? '管理者' : 'タブレット'})` : '';
        await appNotice('リストが更新されました', `他の端末でリストが変更されたため、最新の内容を読み込みました。もう一度操作してください。${by}\n(The list was changed elsewhere and has been reloaded. Please try again.)`);
        return null;
    }
    if (!res.ok || !data.success) {
        await appNotice('保存できませんでした', data.error || `HTTP ${res.status}`);
        return null;
    }
    if (state.dailySchedule) state.dailySchedule.revision = data.revision;
    return data;
}

// The group that should be processed next = first group that has not started (still movable)
function getNextUnstartedGroupId() {
    const el = document.querySelector('#scheduleListContainer .is-reorderable[data-group-id]');
    return el ? el.dataset.groupId : null;
}

// ---- hold & drag ----
const REORDER_HOLD_MS = 450;

function getScrollParent(el) {
    let p = el && el.parentElement;
    while (p && p !== document.body) {
        const oy = getComputedStyle(p).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
        p = p.parentElement;
    }
    return document.scrollingElement || document.documentElement;
}

function setupScheduleReorder() {
    const container = document.getElementById('scheduleListContainer');
    if (!container || container.dataset.reorderReady) return;
    container.dataset.reorderReady = '1';

    let hold = null;

    container.addEventListener('pointerdown', (e) => {
        if (state.listViewMode === 'table' || e.button > 0) return;
        const card = e.target.closest('.is-reorderable[data-group-id]');
        if (!card || e.target.closest('button, input, select, textarea, a, .batch-roll-row')) return;
        hold = { card, x: e.clientX, y: e.clientY, pointerId: e.pointerId, timer: setTimeout(() => beginReorderDrag(card, e.clientX, e.clientY), REORDER_HOLD_MS) };
    });
    const cancelHold = () => { if (hold) { clearTimeout(hold.timer); hold = null; } };
    container.addEventListener('pointermove', (e) => {
        if (hold && !state.reorderDrag && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 10) cancelHold(); // it's a scroll
    });
    container.addEventListener('pointerup', cancelHold);
    container.addEventListener('pointercancel', () => { if (!state.reorderDrag) cancelHold(); });
    container.addEventListener('contextmenu', (e) => { if (hold || state.reorderDrag) e.preventDefault(); });

    // While dragging: block page scrolling and follow the finger
    document.addEventListener('touchmove', (e) => { if (state.reorderDrag) e.preventDefault(); }, { passive: false });
    const onMove = (x, y) => { if (state.reorderDrag) moveReorderDrag(x, y); };
    document.addEventListener('pointermove', (e) => onMove(e.clientX, e.clientY));
    document.addEventListener('touchmove', (e) => { const t = e.touches[0]; if (t) onMove(t.clientX, t.clientY); }, { passive: false });
    const onEnd = () => { cancelHold(); if (state.reorderDrag) endReorderDrag(); };
    document.addEventListener('pointerup', onEnd);
    document.addEventListener('touchend', onEnd);
    document.addEventListener('touchcancel', onEnd);
}

function beginReorderDrag(card, x, y) {
    const container = document.getElementById('scheduleListContainer');
    if (!container || !card.isConnected) return;
    const rect = card.getBoundingClientRect();
    const ghost = card.cloneNode(true);
    ghost.classList.add('reorder-ghost');
    ghost.removeAttribute('onclick');
    Object.assign(ghost.style, { width: `${rect.width}px`, left: `${rect.left}px`, top: `${rect.top}px` });
    document.body.appendChild(ghost);
    card.classList.add('reorder-source');

    const marker = document.createElement('div');
    marker.className = 'reorder-marker';
    container.appendChild(marker);

    state.reorderDrag = { card, ghost, marker, offsetY: y - rect.top, scroller: getScrollParent(container), beforeGroupId: undefined, lastY: y };
    document.body.classList.add('is-reordering');
    if (navigator.vibrate) navigator.vibrate(25);
    moveReorderDrag(x, y);

    // The tap that started the hold must not open/start the card
    const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    document.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 800);
}

function moveReorderDrag(x, y) {
    const d = state.reorderDrag;
    d.lastY = y;
    d.ghost.style.top = `${y - d.offsetY}px`;

    // Auto-scroll near the top / bottom edge
    const sr = d.scroller === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : d.scroller.getBoundingClientRect();
    if (y < sr.top + 70) d.scroller.scrollTop -= 14;
    else if (y > sr.bottom - 70) d.scroller.scrollTop += 14;

    // Drop slot: before the first movable card whose middle is below the finger
    const container = document.getElementById('scheduleListContainer');
    const cards = [...container.querySelectorAll('.is-reorderable[data-group-id]')].filter(c => c !== d.card);
    let before = null;
    for (const c of cards) {
        const r = c.getBoundingClientRect();
        if (y < r.top + r.height / 2) { before = c; break; }
    }
    d.beforeGroupId = before ? before.dataset.groupId : null;

    const cRect = container.getBoundingClientRect();
    let markerY;
    if (before) markerY = before.getBoundingClientRect().top - 5;
    else if (cards.length) markerY = cards[cards.length - 1].getBoundingClientRect().bottom + 3;
    else markerY = d.card.getBoundingClientRect().bottom + 3;
    d.marker.style.top = `${markerY - cRect.top + container.scrollTop}px`;
}

async function endReorderDrag() {
    const d = state.reorderDrag;
    state.reorderDrag = null;
    document.body.classList.remove('is-reordering');
    d.ghost.remove();
    d.marker.remove();
    d.card.classList.remove('reorder-source');

    const groupId = d.card.dataset.groupId;
    // Dropped where it already was?
    const all = [...document.querySelectorAll('#scheduleListContainer .is-reorderable[data-group-id]')];
    const nextAfterSelf = all[all.indexOf(d.card) + 1];
    const unchanged = d.beforeGroupId === undefined || d.beforeGroupId === (nextAfterSelf ? nextAfterSelf.dataset.groupId : null);

    if (!unchanged) {
        d.card.classList.add('reorder-saving');
        const ok = await postScheduleEdit('move-group', { groupId, beforeGroupId: d.beforeGroupId });
        if (ok) showToast('並べ替えました (Reordered)', 'success', 2000);
        await reloadScheduleQuietly();
    }
    if (state.scheduleReloadPending) {
        state.scheduleReloadPending = false;
        reloadScheduleQuietly();
    }
}

// ---- ＋ add task ----
const FALLBACK_TASK_PRESETS = [
    { name: '段取り', duration: 15 }, { name: '段替え', duration: 15 }, { name: '乾燥温度設定', duration: 15 },
    { name: 'ロール温度設定', duration: 15 }, { name: '試作', duration: 30 }, { name: '紙替', duration: 15 }
];

async function openAddTaskModal() {
    if (!state.dailySchedule) {
        await appNotice('リストがありません', 'この日の生産リストがないため追加できません。\n(No production list for this day.)');
        return;
    }
    let presets = FALLBACK_TASK_PRESETS;
    try {
        const res = await fetch(`${serverURL}/api/production/setup-presets`);
        const data = await res.json();
        if (data.success && Array.isArray(data.presets) && data.presets.length) presets = data.presets;
    } catch (e) { /* offline: built-in list */ }

    let overlay = document.getElementById('addTaskOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'addTaskOverlay';
        overlay.className = 'hd-overlay';
        document.body.appendChild(overlay);
    }
    const tile = (p, i) => `
        <div class="add-task-tile">
            <span class="add-task-name">${escapeHtml(p.name)}</span>
            <input type="number" class="add-task-min" id="addTaskMin${i}" value="${Number(p.duration) || 0}" min="0" max="600" inputmode="numeric"><span class="add-task-unit">分</span>
            <button type="button" class="add-task-go" onclick="submitAddTask(${i})" aria-label="追加">追加 →</button>
        </div>`;
    overlay.innerHTML = `
        <div class="hd-card" role="dialog" aria-modal="true" style="max-width: 720px;">
            <div class="hd-card-header">
                <span>＋ 作業を追加 (Add task)</span>
                <button type="button" class="hd-close" onclick="closeAddTaskModal()" aria-label="閉じる">✕</button>
            </div>
            <div class="hd-card-body">
                <div class="add-task-note">次に行う作業として、開始前の最初のグループの前に追加されます。<br>(Added as the next item, before the first group that has not started.)</div>
                <div class="add-task-grid">
                    ${presets.map(tile).join('')}
                    <div class="add-task-tile is-custom">
                        <input type="text" class="add-task-custom-name" id="addTaskCustomName" placeholder="その他 (名前を入力)" maxlength="40">
                        <input type="number" class="add-task-min" id="addTaskMinCustom" value="15" min="0" max="600" inputmode="numeric"><span class="add-task-unit">分</span>
                        <button type="button" class="add-task-go" onclick="submitAddTask('custom')" aria-label="追加">追加 →</button>
                    </div>
                </div>
            </div>
        </div>`;
    state.addTaskPresets = presets;
    overlay.style.display = 'flex';
    overlay.onclick = (e) => { if (e.target === overlay) closeAddTaskModal(); };
}

function closeAddTaskModal() {
    const overlay = document.getElementById('addTaskOverlay');
    if (overlay) { overlay.style.display = 'none'; overlay.innerHTML = ''; }
}

async function submitAddTask(which) {
    let name, duration;
    if (which === 'custom') {
        name = (document.getElementById('addTaskCustomName')?.value || '').trim();
        duration = Number(document.getElementById('addTaskMinCustom')?.value) || 0;
        if (!name) { showToast('名前を入力してください', 'warning', 2500); return; }
    } else {
        const p = state.addTaskPresets?.[which];
        if (!p) return;
        name = p.name;
        duration = Number(document.getElementById(`addTaskMin${which}`)?.value) || 0;
    }
    closeAddTaskModal();

    const data = await postScheduleEdit('insert-task', { name, duration, beforeGroupId: getNextUnstartedGroupId() });
    if (!data) return;
    await reloadScheduleQuietly();
    showToast(`「${name}」を追加しました`, 'success', 2500);

    // Ask to start it now (same start pop-up as tapping the task in the list)
    const gIdx = (state.currentGroups || []).findIndex(g => g.groupId === data.setupId);
    if (gIdx >= 0) startSetupPrompt(gIdx);
}

function updateAddTaskFab() {
    const fab = document.getElementById('addTaskFab');
    if (fab) fab.style.display = state.currentMainTab === 1 && state.dailySchedule ? 'flex' : 'none';
}

function handleProductionSSEEvent(data) {
    console.log('⚡ Received SSE event:', data.type, data);
    if (data.type === 'setup_update') {
        refreshSetupRecords();
        return;
    }
    if (data.type === 'exclude_update') {
        refreshExcludesFromServer();
        return;
    }
    if (data.type === 'schedule_update') {
        reloadScheduleQuietly();
        return;
    }
    if (data.type === 'queue_updated' || data.type === 'queue_scrapped' || data.type === 'roll_advanced' || data.type === 'queue_roll_printed') {
        fetchProductionQueue();
    } else if (data.type === 'print_log') {
        if (data.groupId && data.printEntry) {
            const lc = getGroupLifecycle(data.groupId);
            const history = Array.isArray(lc.printHistory) ? lc.printHistory : [];
            const exists = history.some(p => p.timestamp === data.printEntry.timestamp || (p.rollIndex === data.printEntry.rollIndex && p.lotNo === data.printEntry.lotNo));
            if (!exists) {
                setGroupLifecycle(data.groupId, { printHistory: [...history, data.printEntry] });
                renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
            }
        }
        fetchProductionQueue();
    } else if (data.type === 'status_update') {
        if (data.groupId && data.status) {
            setGroupLifecycle(data.groupId, { status: data.status, ...(data.record || {}) });
            renderScheduleList(state.scheduledItems, state.dailySchedule?.startTime || '08:00');
        }
        fetchProductionQueue();
    } else if (data.type === 'qr_patterns_updated') {
        console.log('⚡ SSE qr_patterns_updated received, refreshing learned patterns...');
        fetchLearnedQRPatterns();
    }
}

// -----------------------------------------------------
// Date Navigation Controls
// -----------------------------------------------------
function shiftDate(days) {
    const current = new Date(state.selectedDate + 'T00:00:00');
    if (isNaN(current.getTime())) return;
    current.setDate(current.getDate() + days);

    const y = current.getFullYear();
    const m = String(current.getMonth() + 1).padStart(2, '0');
    const d = String(current.getDate()).padStart(2, '0');
    const newDateStr = `${y}-${m}-${d}`;

    fetchDailySchedule(newDateStr);
}

function setupDateControls() {
    const dateInput = document.getElementById('scheduleDateInput');
    const prevBtn = document.getElementById('btnPrevDay');
    const nextBtn = document.getElementById('btnNextDay');
    const todayBtn = document.getElementById('btnToday');
    const refreshBtn = document.getElementById('btnRefreshSchedule');

    if (dateInput) {
        dateInput.value = state.selectedDate;
        dateInput.addEventListener('change', (e) => {
            if (e.target.value) {
                fetchDailySchedule(e.target.value);
            }
        });
    }

    if (prevBtn) prevBtn.addEventListener('click', () => shiftDate(-1));
    if (nextBtn) nextBtn.addEventListener('click', () => shiftDate(1));
    if (todayBtn) todayBtn.addEventListener('click', () => fetchDailySchedule(getTodayDateString()));
    if (refreshBtn) refreshBtn.addEventListener('click', () => fetchDailySchedule(state.selectedDate));
}

// -----------------------------------------------------
// Sidebar Drawer
// -----------------------------------------------------
function setupSidebar() {
    const toggleBtn = document.getElementById('btnSidebarToggle');
    const closeBtn = document.getElementById('btnSidebarClose');
    const sidebar = document.getElementById('infoSidebar');
    const backdrop = document.getElementById('sidebarBackdrop');

    const openSidebar = () => {
        if (sidebar) sidebar.classList.add('open');
        if (backdrop) backdrop.classList.add('open');
    };

    const closeSidebar = () => {
        if (sidebar) sidebar.classList.remove('open');
        if (backdrop) backdrop.classList.remove('open');
    };

    if (toggleBtn) toggleBtn.addEventListener('click', openSidebar);
    if (closeBtn) closeBtn.addEventListener('click', closeSidebar);
    if (backdrop) backdrop.addEventListener('click', closeSidebar);
}

// -----------------------------------------------------
// Initialization
// -----------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
    parseParams();
    initWorker();
    if (state.workerName) scheduleCrewSync(3000); // server learns the current crew (ignored if unchanged)
    setupMainTabs();
    setupSidebar();
    setupDateControls();
    fetchWorkersFromMongoDB();

    // 02:00 day change: switch to the new production day without a reload.
    // Waits while a pop-up is open or a 段替え timer is still running on the old day.
    let initialFetchDone = false;
    startWorkDayWatcher(
        (newDate) => {
            if (initialFetchDone) fetchDailySchedule(newDate);
            else { state.selectedDate = newDate; sessionStorage.setItem('firstkojo_nippo_date', newDate); }
        },
        () => {
            const popupOpen = [...document.querySelectorAll('.modal, #appDialogOverlay, #historyDetailOverlay, #setupTimerModal')]
                .some(el => getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
            return !popupOpen && !(typeof getRunningSetup === 'function' && getRunningSetup());
        }
    );

    // Initial schedule fetch for the selected date
    fetchDailySchedule(state.selectedDate);
    initialFetchDone = true;

    // List tab: hold a card to reorder, ＋ to add a task
    setupScheduleReorder();
    if (!document.getElementById('addTaskFab')) {
        const fab = document.createElement('button');
        fab.type = 'button';
        fab.id = 'addTaskFab';
        fab.className = 'add-task-fab';
        fab.title = '作業を追加 (Add task)';
        fab.setAttribute('aria-label', '作業を追加');
        fab.textContent = '＋';
        fab.onclick = openAddTaskModal;
        document.body.appendChild(fab);
    }
    setInterval(updateAddTaskFab, 1000);

    // Initialize USB Barcode Scanner Listener
    setupUSBScannerListener();
    setupFeedRawQRInput();

    // Sync learned QR patterns from MongoDB on reload (regardless of active tab)
    fetchLearnedQRPatterns();

    // Restore queue collapsed state if previously saved
    if (state.isQueueCollapsed) {
        const dock = document.getElementById('stagingQueueDock');
        const btn = document.getElementById('btnStagingQueueToggle');
        if (dock) dock.classList.add('collapsed');
        if (btn) btn.textContent = '▼';
    }

    // Worker role modal events
    const closeWorkerModalBtn = document.getElementById('closeWorkerModal');
    if (closeWorkerModalBtn) closeWorkerModalBtn.addEventListener('click', closeWorkerModal);

    const manualEntryBtn = document.getElementById('manualEntryBtn');
    const manualRow = document.getElementById('manualEntryRow');
    const manualInput = document.getElementById('manualWorkerInput');
    const manualAddBtn = document.getElementById('manualWorkerAddBtn');
    if (manualEntryBtn && manualRow) {
        manualEntryBtn.addEventListener('click', () => {
            manualRow.style.display = 'flex';
            if (manualInput) manualInput.focus();
        });
    }
    const addManualWorker = () => {
        if (!manualInput || !manualInput.value.trim()) return;
        addWorkerToRole(state.activeWorkerRole, manualInput.value);
        manualInput.value = '';
        renderWorkerNames();
    };
    if (manualAddBtn) manualAddBtn.addEventListener('click', addManualWorker);
    if (manualInput) {
        manualInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); addManualWorker(); }
        });
    }

    // Resume pending background photo uploads from IndexedDB
    firstKojoPhotoDB.getAllPending().then(pending => {
        if (pending && pending.length > 0) {
            console.log(`📡 Resuming ${pending.length} pending photo upload(s)...`);
            pending.forEach(rec => enqueueBackgroundPhotoUpload(rec.itemId));
        }
    }).catch(err => console.warn('Could not check pending photo uploads:', err));

    // Periodic detection: Ensure monitor is not blank while materials are being processed in queue
    setTimeout(() => checkBlankMonitorWarning({ showModal: true }), 2000);
    setInterval(() => checkBlankMonitorWarning({ showModal: true }), 25000);
});

window.addEventListener('online', () => {
    firstKojoPhotoDB.getAllPending().then(pending => {
        if (pending && pending.length > 0) {
            console.log(`🌐 Online: Resuming ${pending.length} pending photo upload(s)...`);
            pending.forEach(rec => enqueueBackgroundPhotoUpload(rec.itemId));
        }
    }).catch(err => console.warn('Could not check pending uploads on online event:', err));
});
