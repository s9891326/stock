// 頁面邏輯：股票清單、編輯、K 線 / 籌碼輪動 / 回測分頁；指標計算在 indicators.js

// 股票清單由 data/stocks.json 載入（唯一來源是 repo 的 watchlist.json）
// 順序另存陣列：物件的數字鍵（如 "2330"）會被 JS 自動按數字排序
let GROUPS = [];  // 自選股分組 [{name, codes}]
let currentGroup = 0;
let STOCK_CODES = [];  // 目前分組的股票：側邊欄、清單、籌碼輪動都用這組
const GROUP_KEY = 'watchlist_group';
const STOCK_NAMES = {};
const STOCK_QUOTES = {};  // 最新收盤價與漲跌幅（日K）
let EX_RIGHTS = {};  // 除權息事件 {代號: [[除權息日, 還原係數], ...]}，供「還原」使用
let MARKET = {};  // 大盤指數 {TSE: 加權, OTC: 櫃買}，data/index 由 gen_data.py 產生
let HOLIDAYS = new Set();  // 證交所休市日（不含週末），狀態燈號判斷應更新的排程用
let ALL_STOCKS = null;  // 全市場代號名稱 {代號: 名稱}，編輯模式新增股票的自動完成與代號檢查

// 編輯模式：透過 GitHub API 把新清單 commit 回 watchlist.json，觸發 Action 更新資料
const GITHUB_REPO = 's9891326/stock';
const WATCHLIST_API = `https://api.github.com/repos/${GITHUB_REPO}/contents/watchlist.json`;
const TOKEN_KEY = 'gh_token';
let editing = false;
let editGroups = [];
let editGroup = 0;
let watchlistSha = '';
let sortable = null;

const TIMEFRAMES = {
    '60m': { label: '60分K', path: '60m' },
    '1d': { label: '日K', path: '1d' },
    // 週 K / 月 K 由日 K 在前端聚合（aggregateBars）
    '1w': { label: '週K', path: '1d', group: 'week' },
    '1mo': { label: '月K', path: '1d', group: 'month' }
};

let currentStockCode = '';
let currentTimeframe = '60m';
let currentView = 'kline';
let myChart = null;
let lastChart = null;  // 最近一次畫的 K 線資料，切換指標時直接重畫不重抓

// 指標顯示偏好（存在這個瀏覽器）
const PREFS_KEY = 'chart_prefs';
const MA_LINES = [
    { key: 'ma5', name: 'MA5', period: 5, color: '#f5d76e' },
    { key: 'ma10', name: 'MA10', period: 10, color: '#f472b6' },
    { key: 'ma20', name: 'MA20', period: 20, color: '#c084fc' },
    { key: 'ma60', name: 'MA60', period: 60, color: '#38bdf8' }
];
const SAR_COLOR = '#f5a623';
const BOLL_COLOR = '#2dd4bf';
// 圖上訊號：SAR 翻轉點、大戶大買點（大戶差比 =（大戶買 − 大戶賣）÷ 主動單成交額）
// 門檻約取各週期前 5～10% 的 K 棒；60 分 K 單根成交額小、波動大，門檻較高
const BIG_BUY_DIFF_PCT = { daily: 20, hourly: 40 };
const SIGNAL_COLOR = '#facc15';
const SUB_CHARTS = ['volume', 'kd', 'macd', 'rsi', 'insti', 'margin'];
const MAX_SUBS = 3;
const INSTI_SERIES = [
    { key: 'foreign', name: '外資', color: '#60a5fa' },
    { key: 'trust', name: '投信', color: '#fb923c' },
    { key: 'dealer', name: '自營商', color: '#e879f9' }
];
const MARGIN_COLOR = '#60a5fa';
const SHORT_COLOR = '#fb923c';
const RATIO_COLOR = '#a3e635';
const MARKET_COLOR = '#cbd5e1';
let marketOverlay = null;  // 目前 K 線圖上的大盤疊圖，縮放時重算基準
let chartPrefs = loadPrefs();

function loadPrefs() {
    const prefs = { ma5: true, ma10: true, ma20: true, ma60: true, boll: false, sar: true, signals: true, adjusted: false, market: false, log: false, subs: ['volume'], listMode: 'table' };
    try {
        Object.assign(prefs, JSON.parse(localStorage.getItem(PREFS_KEY)) || {});
    } catch (e) { /* 無痕或封鎖儲存時用預設值 */ }
    // 舊版偏好只存一個副圖（sub 字串），轉成陣列
    if (!Array.isArray(prefs.subs) || 'sub' in prefs) prefs.subs = SUB_CHARTS.includes(prefs.sub) ? [prefs.sub] : ['volume'];
    delete prefs.sub;
    prefs.subs = SUB_CHARTS.filter((t) => prefs.subs.includes(t)).slice(0, MAX_SUBS);
    return prefs;
}

function setChartPref(key, value) {
    chartPrefs[key] = value;
    try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(chartPrefs));
    } catch (e) { /* 存不了就只在這次瀏覽有效 */ }
    updateIndicatorButtons();
    if (currentView !== 'kline' || !lastChart) return;
    const zoom = (myChart.getOption().dataZoom || [])[0];
    renderProfessionalChart(lastChart.data, lastChart.label);
    if (zoom) myChart.dispatchAction({ type: 'dataZoom', start: zoom.start, end: zoom.end });
}

function updateIndicatorButtons() {
    document.querySelectorAll('.indicator-chip[data-indicator]').forEach((button) => {
        button.classList.toggle('active', !!chartPrefs[button.dataset.indicator]);
    });
    const full = chartPrefs.subs.length >= MAX_SUBS;
    document.querySelectorAll('.sub-button[data-sub]').forEach((button) => {
        const on = chartPrefs.subs.includes(button.dataset.sub);
        button.classList.toggle('active', on);
        button.disabled = full && !on;
        button.title = button.disabled ? `最多同時顯示 ${MAX_SUBS} 個副圖` : '';
    });
}

// 籌碼輪動 (RRG) 參數
const RRG_LOOKBACK = 5;      // 近 5 個交易日彙總
const RRG_X_THRESHOLD = 70;  // 大戶買賣比強弱分界
const RRG_Y_THRESHOLD = 20;  // 大戶差比強弱分界
const RRG_ZONES = {
    lead:    { label: '領先區', color: '#2ecc71' },
    improve: { label: '改善區', color: '#3b82f6' },
    weaken:  { label: '弱化區', color: '#e67e22' },
    lag:     { label: '落後區', color: '#7f8c8d' }
};

function rrgZone(ratio, diff) {
    const strong = diff >= RRG_Y_THRESHOLD;
    const high = ratio >= RRG_X_THRESHOLD;
    if (high && strong) return 'lead';
    if (!high && strong) return 'improve';
    if (high && !strong) return 'weaken';
    return 'lag';
}

// 舊格式（純代號陣列）視為單一組，與 config.py 相同
function normalizeGroups(raw) {
    return raw.every((c) => typeof c === 'string') ? [{ name: '自選股', codes: raw }] : raw;
}

function allCodes() {
    return GROUPS.flatMap((g) => g.codes);
}

function selectGroup(index) {
    currentGroup = index;
    STOCK_CODES = GROUPS[index].codes;
    try {
        localStorage.setItem(GROUP_KEY, GROUPS[index].name);
    } catch (e) { /* 存不了就只在這次瀏覽有效 */ }
    buildGroupTabs();
}

function switchGroup(index) {
    if (editing) {
        editGroup = index;
        buildGroupTabs();
        buildStockList();
        return;
    }
    if (index === currentGroup) return;
    selectGroup(index);
    buildStockList(document.getElementById('stock-search').value);
    if (currentView === 'list') {
        listRows = [];
        loadList();
    } else if (currentView === 'rrg') {
        loadRrgData();
    }
}

function buildGroupTabs() {
    const tabsEl = document.getElementById('group-tabs');
    const groups = editing ? editGroups : GROUPS;
    const active = editing ? editGroup : currentGroup;
    tabsEl.hidden = !editing && groups.length < 2;
    tabsEl.querySelectorAll('.group-tab').forEach((tab) => {
        const s = Sortable.get(tab);
        if (s) s.destroy();
    });
    tabsEl.innerHTML = '';
    groups.forEach((g, i) => {
        const tab = document.createElement('div');
        tab.className = `group-tab ${i === active ? 'active' : ''}`;
        tab.textContent = `${g.name} ${g.codes.length}`;
        tab.addEventListener('click', () => switchGroup(i));
        if (editing && i !== active) {
            // 編輯時把股票拖到其他組的分頁上 = 移到該組最後
            Sortable.create(tab, {
                group: { name: 'watchlist', pull: false, put: true },
                onAdd: (evt) => {
                    const code = evt.item.dataset.code;
                    evt.item.remove();
                    editGroups[editGroup].codes = editGroups[editGroup].codes.filter((c) => c !== code);
                    g.codes.push(code);
                    setEditStatus(`已把 ${code} 移到「${g.name}」，按「儲存」後生效。`);
                    setTimeout(() => {  // 不在 Sortable 事件中銷毀它自己
                        buildGroupTabs();
                        buildStockList();
                    });
                }
            });
        }
        tabsEl.appendChild(tab);
    });
}

function addGroup() {
    const name = (prompt('新群組名稱') || '').trim();
    if (!name) return;
    if (editGroups.some((g) => g.name === name)) {
        setEditStatus(`已有「${name}」群組。`, true);
        return;
    }
    editGroups.push({ name, codes: [] });
    editGroup = editGroups.length - 1;
    setEditStatus(`已新增「${name}」，按「儲存」後生效。`);
    buildGroupTabs();
    buildStockList();
}

function renameGroup() {
    const group = editGroups[editGroup];
    const name = (prompt('群組名稱', group.name) || '').trim();
    if (!name || name === group.name) return;
    if (editGroups.some((g) => g.name === name)) {
        setEditStatus(`已有「${name}」群組。`, true);
        return;
    }
    group.name = name;
    buildGroupTabs();
}

function deleteGroup() {
    if (editGroups.length < 2) {
        setEditStatus('至少要保留一個群組。', true);
        return;
    }
    const group = editGroups[editGroup];
    if (group.codes.length && !confirm(`刪除「${group.name}」群組及其中 ${group.codes.length} 檔股票？`)) return;
    editGroups.splice(editGroup, 1);
    editGroup = Math.min(editGroup, editGroups.length - 1);
    setEditStatus(`已刪除「${group.name}」，按「儲存」後生效。`);
    buildGroupTabs();
    buildStockList();
}

function buildStockList(filterText = '') {
    const listContainer = document.getElementById('stock-list');
    listContainer.innerHTML = '';
    const normalizedFilter = editing ? '' : filterText.toLowerCase().trim();

    (editing ? editGroups[editGroup].codes : STOCK_CODES).forEach((code) => {
        const name = STOCK_NAMES[code] || (editing ? ALL_STOCKS?.[code] || '尚無資料' : '');
        if (normalizedFilter &&
            !code.toLowerCase().includes(normalizedFilter) &&
            !name.toLowerCase().includes(normalizedFilter)) {
            return;
        }

        const item = document.createElement('div');
        item.className = `stock-item ${code === currentStockCode ? 'active' : ''}`;
        item.setAttribute('data-code', code);
        const q = STOCK_QUOTES[code];
        const quote = q ? `
            <div class="stock-quote ${q.change_pct > 0 ? 'up' : q.change_pct < 0 ? 'down' : ''}">
                <span class="stock-price">${q.close}</span>
                <span class="stock-change">${q.change_pct > 0 ? '+' : ''}${q.change_pct.toFixed(2)}%</span>
            </div>` : '';
        const info = `
            <div class="stock-info">
                <span class="stock-name">${name || code}</span>
                <span class="stock-code">${code}</span>
            </div>`;

        if (editing) {
            item.innerHTML = `
                <div class="stock-left"><span class="drag-handle">⋮⋮</span>${info}</div>${quote}
                <button class="stock-remove" type="button" title="移除">✕</button>
            `;
            item.querySelector('.stock-remove').addEventListener('click', () => {
                editGroups[editGroup].codes = editGroups[editGroup].codes.filter((c) => c !== code);
                buildGroupTabs();
                buildStockList();
            });
        } else {
            item.innerHTML = `${info}${quote}`;
            item.addEventListener('click', () => {
                switchStock(code);
                setMobilePane('chart');
            });
        }
        listContainer.appendChild(item);
    });
}

function setEditStatus(message, isError = false) {
    const el = document.getElementById('edit-status');
    el.innerText = message;
    el.classList.toggle('error', isError);
}

function setEditing(value) {
    editing = value;
    document.querySelector('.sidebar').classList.toggle('editing', value);
    const toggle = document.getElementById('edit-toggle');
    toggle.innerText = value ? '儲存' : '編輯';
    toggle.classList.toggle('primary', value);
    document.getElementById('edit-cancel').hidden = !value;
    sortable.option('disabled', !value);
    buildGroupTabs();
    buildStockList(value ? '' : document.getElementById('stock-search').value);
}

function githubHeaders(token) {
    const headers = { Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
}

// 全市場代號名稱表（gen_data.py 產生）；讀不到時新增股票只檢查代號格式
async function loadAllStocks() {
    try {
        const res = await fetch('data/all_stocks.json');
        if (!res.ok) return;
        ALL_STOCKS = await res.json();
    } catch (err) {
        console.warn('讀取全市場代號表失敗', err);
    }
}

// 以 repo 上的 watchlist.json 為準開始編輯（Pages 重新部署前，stocks.json 可能還是舊清單）
async function startEditing() {
    const toggle = document.getElementById('edit-toggle');
    toggle.disabled = true;
    if (!ALL_STOCKS) loadAllStocks();
    setEditStatus('讀取觀測名單中...');
    try {
        const res = await fetch(WATCHLIST_API, {
            headers: githubHeaders(localStorage.getItem(TOKEN_KEY)),
            cache: 'no-store'
        });
        if (!res.ok) throw new Error(`讀取 watchlist.json 失敗 (${res.status})`);
        const data = await res.json();
        // 群組名稱是中文，base64 要以 UTF-8 解碼
        const text = new TextDecoder().decode(Uint8Array.from(atob(data.content), (c) => c.charCodeAt(0)));
        editGroups = normalizeGroups(JSON.parse(text)).map((g) => ({ name: g.name, codes: [...g.codes] }));
        editGroup = Math.max(0, editGroups.findIndex((g) => g.name === GROUPS[currentGroup].name));
        watchlistSha = data.sha;
        setEditStatus('拖拉排序、拖到其他群組分頁可移組、✕ 移除、輸入代號新增，完成後按「儲存」。');
        setEditing(true);
    } catch (err) {
        setEditStatus(err.message, true);
    } finally {
        toggle.disabled = false;
    }
}

async function saveEditing() {
    if (!editGroups.some((g) => g.codes.length)) {
        setEditStatus('清單至少要保留一檔股票。', true);
        return;
    }
    let token = localStorage.getItem(TOKEN_KEY);
    if (!token) {
        token = (prompt('請輸入 GitHub Token（需此 repo 的 Contents 讀寫權限，只會存在這個瀏覽器）') || '').trim();
        if (!token) return;
    }

    const toggle = document.getElementById('edit-toggle');
    toggle.disabled = true;
    setEditStatus('儲存中...');
    try {
        const res = await fetch(WATCHLIST_API, {
            method: 'PUT',
            headers: githubHeaders(token),
            body: JSON.stringify({
                message: 'Update watchlist from web',
                content: btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(editGroups, null, 2) + '\n'))),
                sha: watchlistSha
            })
        });
        if (res.status === 401 || res.status === 403 || res.status === 404) {
            localStorage.removeItem(TOKEN_KEY);
            throw new Error(`Token 無效或權限不足 (${res.status})，請重新儲存並輸入 Token。`);
        }
        if (res.status === 409) {
            throw new Error('觀測名單已在別處被修改，請按「取消」後重新編輯。');
        }
        if (!res.ok) throw new Error(`儲存失敗 (${res.status})`);
        localStorage.setItem(TOKEN_KEY, token);

        GROUPS = editGroups;
        selectGroup(editGroup);
        setEditing(false);
        setEditStatus('已儲存。GitHub Action 更新資料後（約數分鐘）重新整理即可看到新股票資料。');
        if (!allCodes().includes(currentStockCode)) switchStock(STOCK_CODES[0] || allCodes()[0]);
    } catch (err) {
        setEditStatus(err.message, true);
    } finally {
        toggle.disabled = false;
    }
}

function addEditCode() {
    const input = document.getElementById('add-code');
    const code = input.value.trim().toUpperCase();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) {
        setEditStatus('代號格式不正確（4–6 碼英數字）。', true);
        return;
    }
    if (ALL_STOCKS && !ALL_STOCKS[code]) {
        setEditStatus(`查無代號 ${code}（只收上市櫃股票與 ETF）。`, true);
        return;
    }
    const owner = editGroups.find((g) => g.codes.includes(code));
    if (owner) {
        setEditStatus(`${code} 已在「${owner.name}」中。`, true);
        return;
    }
    const group = editGroups[editGroup];
    group.codes.push(code);
    input.value = '';
    setEditStatus(`已加入 ${code}${ALL_STOCKS?.[code] ? ' ' + ALL_STOCKS[code] : ''} 到「${group.name}」，按「儲存」後生效。`);
    buildGroupTabs();
    buildStockList();
}

// 新增股票選單：代號開頭相符在前、名稱包含在後，最多 8 筆，預設選第一筆
function renderAddSuggest() {
    const box = document.getElementById('add-suggest');
    const query = document.getElementById('add-code').value.trim().toUpperCase();
    const entries = query && ALL_STOCKS ? Object.entries(ALL_STOCKS).sort(([a], [b]) => a.localeCompare(b)) : [];
    const matches = [
        ...entries.filter(([code]) => code.startsWith(query)),
        ...entries.filter(([code, name]) => !code.startsWith(query) && name.toUpperCase().includes(query))
    ].slice(0, 8);
    box.replaceChildren(...matches.map(([code, name], i) => {
        const item = document.createElement('div');
        item.className = `add-suggest-item${i === 0 ? ' active' : ''}`;
        item.dataset.code = code;
        item.innerHTML = '<span class="stock-code"></span><span class="stock-name"></span>';
        item.firstChild.textContent = code;
        item.lastChild.textContent = name;
        // mousedown 先於輸入框 blur，避免選單先被關掉
        item.addEventListener('mousedown', (event) => {
            event.preventDefault();
            box.querySelector('.active').classList.remove('active');
            item.classList.add('active');
            submitAddCode();
        });
        return item;
    }));
    box.hidden = !matches.length;
}

function moveAddSuggest(step) {
    const items = [...document.querySelectorAll('#add-suggest .add-suggest-item')];
    const current = items.findIndex((item) => item.classList.contains('active'));
    if (current < 0) return;
    items[current].classList.remove('active');
    items[(current + step + items.length) % items.length].classList.add('active');
}

// Enter / 「新增」：有符合的選項就用選中的那筆（輸入名稱也能新增），否則照輸入的代號。
// 不看選單是否顯示：點「新增」時輸入框已 blur 把選單藏起來
function submitAddCode() {
    const input = document.getElementById('add-code');
    const active = document.querySelector('#add-suggest .add-suggest-item.active');
    if (active) input.value = active.dataset.code;
    addEditCode();
    renderAddSuggest();  // 新增成功後輸入框已清空，選單一併清掉
    document.getElementById('add-suggest').hidden = true;
}

function updateTimeframeButtons() {
    document.querySelectorAll('.timeframe-button').forEach((button) => {
        button.classList.toggle('active', button.dataset.timeframe === currentTimeframe);
    });
}

function updateUrl() {
    const params = new URLSearchParams();
    params.set('code', currentStockCode);
    params.set('timeframe', currentTimeframe);
    const newUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.pushState({ code: currentStockCode, timeframe: currentTimeframe }, '', newUrl);
}

function switchStock(code) {
    if (currentStockCode === code) return;
    currentStockCode = code;

    document.querySelectorAll('.stock-item').forEach((el) => {
        el.classList.toggle('active', el.getAttribute('data-code') === code);
    });

    updateUrl();
    if (currentView === 'fundamental') {
        loadFundamental();
        return;
    }
    if (currentView === 'notes') {
        loadNotes();
        return;
    }
    if (currentView !== 'kline') {
        switchView('kline');  // 在籌碼輪動 / 回測分頁點個股時切回 K 線
        return;
    }
    loadStockData();
}

function switchTimeframe(timeframe) {
    if (!TIMEFRAMES[timeframe] || currentTimeframe === timeframe) return;
    currentTimeframe = timeframe;
    updateTimeframeButtons();
    updateUrl();
    loadStockData();
}

function switchView(view) {
    if (!['kline', 'list', 'holdings', 'rrg', 'backtest', 'fundamental', 'notes'].includes(view)) return;
    if (currentView === view) return;
    currentView = view;
    document.querySelectorAll('.view-button').forEach((button) => {
        button.classList.toggle('active', button.dataset.view === view);
    });
    document.querySelector('.timeframe-toggle').style.display = view === 'kline' ? '' : 'none';
    document.getElementById('indicator-bar').style.display = view === 'kline' ? '' : 'none';
    document.getElementById('quote-bar').style.display = view === 'kline' ? '' : 'none';
    document.getElementById('ext-links').style.display = ['kline', 'fundamental', 'notes'].includes(view) ? '' : 'none';
    document.getElementById('chart-container').style.display = ['backtest', 'list', 'holdings', 'notes'].includes(view) ? 'none' : '';
    document.getElementById('backtest-view').hidden = view !== 'backtest';
    document.getElementById('list-view').hidden = view !== 'list';
    document.getElementById('holdings-view').hidden = view !== 'holdings';
    document.getElementById('notes-view').hidden = view !== 'notes';
    document.getElementById('error-msg').style.display = 'none';
    if (view === 'backtest') {
        loadBacktest();
        return;
    }
    if (view === 'list') {
        loadList();
        return;
    }
    if (view === 'holdings') {
        loadHoldingsView();
        return;
    }
    if (view === 'notes') {
        loadNotes();
        return;
    }
    if (myChart) myChart.resize();  // 圖表區隱藏期間視窗可能改變大小
    if (view === 'rrg') {
        loadRrgData();
    } else if (view === 'fundamental') {
        loadFundamental();
    } else {
        loadStockData();
    }
}

// 回測分頁：上半部自訂條件（瀏覽器即時計算，runBacktest），下半部固定策略（backtest.py 輸出的 data/backtest.json）
// 資料範圍：watch 追蹤股約一年（含籌碼）；long 2022 年起約 200 檔（只有價量，fetch_history.py 產生，點選時才下載）
let backtestScope = 'watch';
const backtestSets = {};  // {watch / long: {data, stocks}}
let backtestData = null;
let backtestStocks = [];  // 自訂條件用的個股日 K（已還原、含法人），與固定策略同一批股票
let backtestHold = '1';
const MIN_RELIABLE_COUNT = 30;
const MAX_SIGNAL_ROWS = 200;
const BT_CONDS_KEY = 'backtest_conds';
// 固定策略對應的自訂條件，點固定策略那列即套用
const BT_PRESETS = {
    'SAR 翻多': { sarFlip: { n: 1 } },
    'A 多頭排列': { bull: {} },
    'B 量比 > 1.5': { turnoverRatio: { v: 1.5 } },
    'C 大單淨買': { big: { v: 0 } },
    'D 大戶大買': { big: { v: 20 } },
    'A+C': { bull: {}, big: { v: 0 } },
    'A+B+C': { bull: {}, turnoverRatio: { v: 1.5 }, big: { v: 0 } }
};
let backtestConds = loadBacktestConds();  // 已勾選的條件 {條件 key: {參數}}，存在這個瀏覽器

function loadBacktestConds() {
    try {
        return JSON.parse(localStorage.getItem(BT_CONDS_KEY)) || {};
    } catch (e) {
        return {};
    }
}

function setBacktestConds(conds) {
    backtestConds = conds;
    try {
        localStorage.setItem(BT_CONDS_KEY, JSON.stringify(conds));
    } catch (e) { /* 存不了就只在這次瀏覽有效 */ }
}

function loadBacktest() {
    const errorEl = document.getElementById('error-msg');
    document.getElementById('title').innerText = '訊號回測';
    document.getElementById('subtitle').innerText = '載入資料中...';
    // 沒有追蹤檔時不顯示這一區，不影響回測
    fetch('./data/track.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json().then(renderTrack) : null)).catch(() => {});
    fetch('./data/backtest.json', { cache: 'no-store' })
        .then((r) => {
            if (!r.ok) throw new Error('找不到 data/backtest.json，請先執行 backtest.py。');
            return r.json();
        })
        .then((d) => {
            // 舊版 backtest.json 沒有 codes，只用自選股
            const codes = d.codes || allCodes().filter((code) => !code.startsWith('00'));
            return Promise.all(codes.map((code) => Promise.all([
                fetch(getDataUrl(code, '1d'), { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
                loadChip(code)
            ]))).then((files) => {
                if (currentView !== 'backtest') return;
                const stocks = files.filter(([raw]) => raw && raw.date).map(([raw, chip]) => ({
                    code: raw.code,
                    name: raw.name || STOCK_NAMES[raw.code] || '',
                    d: attachChip(adjustPrices(raw, EX_RIGHTS[raw.code] || []), chip)
                }));
                backtestSets.watch = { data: d, stocks };
                return applyBacktestScope();
            });
        })
        .catch((err) => {
            if (currentView !== 'backtest') return;
            document.getElementById('subtitle').innerText = '資料載入失敗';
            document.getElementById('backtest-tables').innerHTML = '';
            errorEl.innerText = `載入失敗：${err.message}`;
            errorEl.style.display = 'block';
        });
}

// 每日清單：模擬追蹤中還沒出場的訊號，依停損與最長持有日數分組（status 由 track.py 判斷）
function dailyListHtml(d) {
    const price = (v) => (v == null ? '-' : v.toFixed(2));
    const group = (label, status) => {
        const rows = d.trades.filter((t) => t.status === status);
        return `<tr style="cursor:default"><th colspan="5">${label}（${rows.length}）</th></tr>` + rows.map((t) => `
            <tr style="cursor:default">
                <td><b>${t.code}</b> <span>${t.name}</span></td>
                <td>${price(t.last)}</td><td>${price(t.stop)}</td>
                <td>${t.ret == null ? '-' : btPct(t.ret)}</td><td>${t.held} / ${d.hold}</td>
            </tr>`).join('');
    };
    return `
        <h2>每日清單<span>${d.through.replaceAll('-', '/')} 收盤後</span></h2>
        <p class="backtest-note">依固定條件模擬，不是投資建議。停損價為進場價 −${d.stop_pct}%，與報酬都已計入除權息；漲停可能買不到、跳空可能賣在停損價以下。</p>
        <div class="backtest-table-wrap" id="daily-list">
            <table class="list-table">
                <thead><tr><th>股票</th><th>現價</th><th>停損價</th><th>報酬</th><th>天數</th></tr></thead>
                <tbody>${group('觸發停損：隔日開盤賣出', 'stop')}${group('即將到期：隔日收盤賣出', 'due')}${group('符合條件：隔日開盤進場', 'entry')}${group('續抱', 'hold')}</tbody>
            </table>
        </div>`;
}

// 模擬追蹤（track.py 每晚更新）：固定條件，不受資料範圍、持有天數與自訂條件影響
function renderTrack(d) {
    const day = (s) => s.replaceAll('-', '/');
    const price = (v) => (v == null ? '-' : v.toFixed(2));
    const pct = (v) => (v == null ? '-' : btPct(v));
    const summary = (label, r) => `<tr style="cursor:default"><td><b>${label}</b></td><td>${r.count}</td><td>${r.count ? `${r.win_rate.toFixed(1)}%` : '-'}</td><td>${pct(r.avg)}</td><td>${pct(r.excess)}</td></tr>`;
    const stats = (trades) => {
        const avg = (key) => (trades.length ? trades.reduce((s, t) => s + t[key], 0) / trades.length : null);
        return { count: trades.length, win_rate: trades.filter((t) => t.ret > 0).length / trades.length * 100, avg: avg('ret'), excess: avg('excess') };
    };
    const pick = (trades) => trades.map((t) => ({ ret: t.stop_ret, excess: t.stop_excess }));
    const done = d.trades.filter((t) => t.done);
    const hasStop = d.stop_pct != null;  // 舊版 track.json 沒有停損欄位
    const el = document.getElementById('backtest-track');
    el.innerHTML = `
        ${hasStop ? dailyListHtml(d) : ''}
        <h2>模擬追蹤<span>${day(d.start)} 起，資料到 ${day(d.through)}</span></h2>
        <p class="backtest-note">${d.desc}；${d.stocks} 檔，持有 ${d.hold} 日。</p>
        <div class="backtest-table-wrap">
            <table class="list-table">
                <thead><tr><th></th><th>筆數</th><th>勝率</th><th>平均報酬</th><th>同日對照</th></tr></thead>
                <tbody>
                    ${summary('已到期', stats(done))}
                    ${hasStop ? summary(`└ 停損 ${d.stop_pct}%`, stats(pick(done))) : ''}
                    ${summary('進行中', stats(d.trades.filter((t) => !t.done && t.ret != null)))}
                    ${summary('過去回測', d.backtest)}
                    ${hasStop ? summary(`└ 停損 ${d.stop_pct}%`, d.backtest_stop) : ''}
                </tbody>
            </table>
        </div>
        ${d.trades.length ? `
        <div class="backtest-signals">
            <table class="list-table">
                <thead><tr><th>股票</th><th>訊號日</th><th>進場價</th><th>現價 / 出場價</th><th>報酬</th><th>同日對照</th><th>進度</th>${hasStop ? `<th>停損 ${d.stop_pct}%</th>` : ''}</tr></thead>
                <tbody>${[...d.trades].reverse().map((t) => `
                    <tr style="cursor:default">
                        <td><b>${t.code}</b> <span>${t.name}</span></td>
                        <td>${t.date}</td><td>${price(t.entry)}</td><td>${price(t.last)}</td>
                        <td>${pct(t.ret)}</td><td>${pct(t.excess)}</td>
                        <td>${t.done ? `已到期 ${t.last_date}` : t.held ? `第 ${t.held} / ${d.hold} 日` : '隔日開盤進場'}</td>
                        ${hasStop ? `<td>${t.stop_date ? `${pct(t.stop_ret)}（${t.stop_date.slice(5)} 賣出）` : t.done ? '未觸發' : '-'}</td>` : ''}
                    </tr>`).join('')}</tbody>
            </table>
        </div>` : '<p class="backtest-note">開始追蹤後還沒有符合條件的股票。</p>'}`;
    el.hidden = false;
}

function loadBacktestLong() {
    const get = (path) => fetch(path, { cache: 'no-cache' }).then((r) => {
        if (!r.ok) throw new Error(`找不到 ${path}`);
        return r.json();
    });
    return Promise.all([get('./data/backtest_long.json'), get('./data/history.json')]).then(([data, h]) => ({
        data,
        stocks: h.stocks.map((s) => {
            const at = s.close.flatMap((v, i) => (v == null ? [] : [i]));  // 略過停牌、下市後沒有成交的日子
            const pick = (arr) => at.map((i) => arr[i]);
            const d = { date: pick(h.dates), turnover: at.map(() => null) };
            ['open', 'high', 'low', 'close', 'volume'].forEach((k) => { d[k] = pick(s[k]); });
            return { code: s.code, name: s.name, d };
        })
    }));
}

// 套用資料範圍並重畫；長期資料第一次選到才下載
async function applyBacktestScope() {
    const scope = backtestScope;
    document.querySelectorAll('#scope-toggle .sub-button').forEach((button) => {
        button.classList.toggle('active', button.dataset.scope === scope);
    });
    if (scope === 'long' && !backtestSets.long) {
        document.getElementById('subtitle').innerText = '載入長期資料中...';
        backtestSets.long = await loadBacktestLong();
        if (currentView !== 'backtest' || backtestScope !== scope) return;
    }
    backtestData = backtestSets[scope].data;
    backtestStocks = backtestSets[scope].stocks;
    if (!backtestData.hold_days.map(String).includes(backtestHold)) backtestHold = String(backtestData.hold_days[0]);
    renderBacktestConds();
    renderBacktest();
}

document.querySelectorAll('#scope-toggle .sub-button').forEach((button) => {
    button.addEventListener('click', () => {
        if (!backtestSets.watch) return;  // 還在載入
        backtestScope = button.dataset.scope;
        const errorEl = document.getElementById('error-msg');
        errorEl.style.display = 'none';
        applyBacktestScope().catch((err) => {
            if (currentView !== 'backtest') return;
            backtestScope = 'watch';
            applyBacktestScope();
            errorEl.innerText = `長期資料載入失敗：${err.message}`;
            errorEl.style.display = 'block';
        });
    });
});

function renderBacktestConds() {
    const input = (cond, p) => {
        const value = backtestConds[cond.key][p.key];
        const attrs = `data-cond="${cond.key}" data-param="${p.key}" aria-label="${cond.label}"`;
        if (p.options) {
            return `<select class="cond-input" ${attrs}>${p.options.map(([v, label]) =>
                `<option value="${v}"${v === value ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
        }
        const range = ['min', 'max', 'step'].filter((k) => p[k] != null).map((k) => `${k}="${p[k]}"`).join(' ');
        return `<input class="cond-input" type="number" ${attrs} ${range} value="${value}">`;
    };
    const chip = (cond) => {
        const on = !!backtestConds[cond.key];
        const button = `<button class="indicator-chip${on ? ' active' : ''}" type="button" data-cond="${cond.key}" aria-pressed="${on}"${cond.title ? ` title="${cond.title}"` : ''}>${cond.label}</button>`;
        if (!on || !cond.params) return button;
        return `<span class="cond-item">${button}${cond.params.map((p) => input(cond, p)).join('')}${cond.unit || ''}</span>`;
    };
    const groups = [...new Set(BT_CONDS.map((cond) => cond.group))];
    const el = document.getElementById('backtest-conds');
    el.innerHTML = groups.map((g) => `
        <div class="indicator-group cond-group">
            <span class="indicator-label">${g}</span>
            ${BT_CONDS.filter((cond) => cond.group === g).map(chip).join('')}
        </div>`).join('');
    el.querySelectorAll('button[data-cond]').forEach((button) => {
        button.addEventListener('click', () => {
            const { [button.dataset.cond]: current, ...rest } = backtestConds;
            const cond = BT_CONDS.find((x) => x.key === button.dataset.cond);
            setBacktestConds(current ? rest : { ...rest, [cond.key]: Object.fromEntries((cond.params || []).map((p) => [p.key, p.def])) });
            renderBacktestConds();
            renderBacktestCustom();
        });
    });
    el.querySelectorAll('.cond-input').forEach((field) => {
        field.addEventListener('input', () => {
            const { cond: key, param } = field.dataset;
            const p = BT_CONDS.find((x) => x.key === key).params.find((x) => x.key === param);
            const value = p.options ? p.options.find(([v]) => String(v) === field.value)[0] : field.valueAsNumber;
            if (!p.options && !field.checkValidity() || Number.isNaN(value)) return;  // 還沒輸入完或超出範圍，維持上一個值
            setBacktestConds({ ...backtestConds, [key]: { ...backtestConds[key], [param]: value } });
            renderBacktestCustom();
        });
    });
}

const btPct = (v) => `<span style="color:${v > 0 ? UP_COLOR : v < 0 ? DOWN_COLOR : '#ccc'}">${v > 0 ? '+' : ''}${v.toFixed(2)}%</span>`;

// 前 / 後半期：平均報酬，下方小字為同日對照（基準的對照必為 0，不顯示）
function backtestHalf(h, isBase) {
    if (!h) return '<td>-</td>';
    const excess = isBase ? '' : `<small>對照 ${btPct(h.excess)}</small>`;
    return `<td${h.count < MIN_RELIABLE_COUNT ? ' class="few"' : ''} title="${h.count} 筆">${btPct(h.avg)}${excess}</td>`;
}

function backtestRow(name, desc, r, attrs = '') {
    const isBase = name === '基準';
    const cls = [isBase ? 'baseline' : '', r && r.count < MIN_RELIABLE_COUNT ? 'few' : '', attrs ? 'preset' : ''].join(' ').trim();
    // 舊版 backtest.json 沒有 excess、halves
    const cells = r
        ? `<td>${r.count}</td><td>${r.win_rate.toFixed(1)}%</td><td>${btPct(r.avg)}</td><td>${btPct(r.median)}</td><td>${r.pf == null ? '∞' : r.pf.toFixed(2)}</td>`
            + `<td>${isBase || r.excess == null ? '-' : btPct(r.excess)}</td>`
            + (r.halves || [null, null]).map((h) => backtestHalf(h, isBase)).join('')
        : '<td colspan="8">無樣本</td>';
    return `<tr class="${cls}"${attrs}><td>${name}</td><td>${desc}</td>${cells}</tr>`;
}

const btSplitText = (split) => `後半期從 ${split.replaceAll('-', '/')} 起`;

function backtestTable(rows) {
    return `
        <div class="backtest-table-wrap">
            <table class="backtest-table">
                <thead><tr><th>策略</th><th>條件</th><th>筆數</th><th>勝率</th><th>平均報酬</th><th>中位數</th><th>獲利因子</th><th>同日對照</th><th class="half">前半期</th><th class="half">後半期</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>
        </div>`;
}

function renderBacktestCustom() {
    const el = document.getElementById('backtest-custom');
    const conds = BT_CONDS.filter((cond) => backtestConds[cond.key]).map((cond) => ({ cond, params: backtestConds[cond.key] }));
    if (!conds.length) {
        el.innerHTML = '<p class="backtest-note">點選上面的條件開始回測，選多個時須全部成立。也可以點下方的固定策略直接套用。</p>';
        return;
    }
    const desc = conds.map(({ cond, params }) => [
        cond.label,
        ...(cond.params || []).map((p) => (p.options ? p.options.find(([v]) => v === params[p.key])[1] : params[p.key])),
        cond.unit || ''
    ].join(' ').trim()).join('、');
    const { base, result, signals, noData, split } = runBacktest(backtestStocks, conds, Number(backtestHold));

    const isLong = backtestScope === 'long';
    if (isLong && !base) {
        el.innerHTML = '<p class="backtest-note">這個資料範圍沒有所選條件需要的資料；法人與大戶條件請改用「追蹤股」。</p>';
        return;
    }

    // 目前符合：只看自選股（長期資料不是每天更新，一律用追蹤股的日 K 判斷），且資料要是最新一天（移出自選股的股票不再更新）
    const current = isLong ? runBacktest(backtestSets.watch.stocks, conds, Number(backtestHold)) : { signals, noData };
    const watch = new Set(allCodes());
    const lastDates = new Map(backtestSets.watch.stocks.filter((s) => watch.has(s.code)).map((s) => [s.code, s.d.date[s.d.date.length - 1]]));
    const latest = [...lastDates.values()].sort().pop();
    const fresh = [...lastDates.keys()].filter((code) => lastDates.get(code) === latest);
    const hits = current.signals.filter((s) => s.isLast && fresh.includes(s.code));
    const missing = current.noData.filter((code) => fresh.includes(code)).length;
    const hitsHtml = hits.map((s) => `<button class="edit-button" type="button" data-code="${s.code}">${s.code} ${s.name}</button>`).join('')
        || (missing < fresh.length ? '<span class="backtest-note">沒有符合的股票</span>' : '');
    const missingHtml = missing ? `<span class="backtest-note">${missing} 檔當天資料還不齊，無法判斷（法人買賣超晚上才公布）</span>` : '';

    const rows = [...signals].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, MAX_SIGNAL_ROWS);
    const price = (v) => (v == null ? '-' : v.toFixed(2));
    el.innerHTML = `
        ${backtestTable(backtestRow('基準', `同一段期間，所有日子都進場${split ? `（${btSplitText(split)}）` : ''}`, base) + backtestRow('自訂條件', desc, result))}
        ${result && result.count < MIN_RELIABLE_COUNT ? `<p class="backtest-note backtest-warn">只有 ${result.count} 筆，少於 ${MIN_RELIABLE_COUNT} 筆，結果可能只是巧合。</p>` : ''}
        <section class="backtest-section">
            <h2>目前符合<span>自選股，${latest ? latest.replaceAll('-', '/') : '-'} 日 K</span></h2>
            <div class="backtest-hits">${hitsHtml}${missingHtml}</div>
        </section>
        ${rows.length ? `
        <section class="backtest-section">
            <h2>歷史訊號<span>共 ${signals.length} 筆${signals.length > rows.length ? `，列出最近 ${rows.length} 筆` : ''}${isLong ? '' : '，點列看當時的 K 線'}</span></h2>
            <div class="backtest-signals">
                <table class="list-table">
                    <thead><tr><th>股票</th><th>訊號日</th><th>進場價</th><th>出場日</th><th>出場價</th><th>報酬</th></tr></thead>
                    <tbody>${rows.map((s) => `
                        <tr${isLong ? ' style="cursor:default"' : ` data-code="${s.code}" data-date="${s.date}"`}>
                            <td><b>${s.code}</b> <span>${s.name}</span></td>
                            <td>${s.date}</td><td>${price(s.entry)}</td>
                            <td>${s.exitDate || '未到期'}</td><td>${price(s.exit)}</td>
                            <td>${s.ret == null ? '-' : btPct(s.ret * 100)}</td>
                        </tr>`).join('')}</tbody>
                </table>
            </div>
        </section>` : ''}`;
    el.querySelectorAll('[data-code]').forEach((item) => {
        item.addEventListener('click', () => openDailyChart(item.dataset.code, item.dataset.date));
    });
}

// 從回測開日 K；有 date 時把畫面縮放到那天前後（loadStockData 畫完圖後處理）
let chartFocus = null;
function openDailyChart(code, date) {
    chartFocus = date ? { code, date } : null;
    currentTimeframe = '1d';
    updateTimeframeButtons();
    switchView('kline');
    if (code === currentStockCode) updateUrl();
    else switchStock(code);
}

function renderBacktest() {
    const d = backtestData;
    document.getElementById('subtitle').innerText =
        `個股 ${d.stocks} 檔（不含 ETF）${d.range ? `| ${d.range.join(' ~ ').replaceAll('-', '/')} ` : ''}| 已扣成本 ${d.cost_pct}% | 更新：${d.updated_at}`;

    const holdToggle = document.getElementById('hold-toggle');
    holdToggle.innerHTML = d.hold_days.map((n) =>
        `<button class="sub-button${String(n) === backtestHold ? ' active' : ''}" type="button" data-hold="${n}">${n} 日</button>`
    ).join('');
    holdToggle.querySelectorAll('.sub-button').forEach((button) => {
        button.addEventListener('click', () => {
            backtestHold = button.dataset.hold;
            renderBacktest();
        });
    });

    renderBacktestCustom();

    const row = (s) => backtestRow(s.name, s.desc, s.results[backtestHold],
        BT_PRESETS[s.name] ? ` data-preset="${s.name}" title="點一下套用到自訂條件"` : '');
    const tables = document.getElementById('backtest-tables');
    tables.innerHTML = d.periods.map((p) => `
        <section class="backtest-section">
            <h2>固定策略：${p.label}<span>${p.samples} 個股票日${p.split ? `，${btSplitText(p.split)}` : ''}</span></h2>
            ${backtestTable(d.strategies.filter((s) => s.period === p.key).map(row).join(''))}
        </section>`).join('');
    tables.querySelectorAll('tr[data-preset]').forEach((tr) => {
        tr.addEventListener('click', () => {
            setBacktestConds(BT_PRESETS[tr.dataset.preset]);
            renderBacktestConds();
            renderBacktestCustom();
            document.getElementById('backtest-view').scrollIntoView({ behavior: 'smooth' });
        });
    });
}

// 清單分頁：全部自選股的日 K 摘要，點欄位標題排序（再點一次反向），點列開啟該股 K 線
const LIST_COLUMNS = [
    { key: 'code', label: '股票' },
    { key: 'close', label: '價格' },
    { key: 'changePct', label: '漲跌幅' },
    { key: 'volume', label: '成交量(張)' },
    { key: 'volRatio', label: '量比', title: '今日成交量 ÷ 前 5 日均量（盤中為累計量）' },
    { key: 'diff5', label: '5 日大戶差比', title: '近 5 日（大戶買 − 大戶賣）÷ 主動單成交額，同籌碼輪動' },
    { key: 'foreign', label: '外資', title: '外資連買 / 連賣天數（盤後籌碼，晚上更新）' },
    { key: 'trust', label: '投信', title: '投信連買 / 連賣天數（盤後籌碼，晚上更新）' },
    { key: 'sar', label: 'SAR' },
    { key: 'bias20', label: 'MA20 乖離', title: '（收盤 ÷ 20 日均線 − 1），依「還原」設定' },
    { key: 'pos52', label: '52 週位置', title: '（收盤 − 52 週低）÷（52 週高 − 52 週低），0% 為最低、100% 為最高' },
    { key: 'pe', label: '本益比' },
    { key: 'yield', label: '殖利率' },
    { key: 'revYoy', label: '營收年增', title: '最新一個月的月營收年增率' },
    { key: 'signal', label: '當日訊號' }
];
let listRows = [];
let listSort = { key: null, dir: -1 };  // key 為 null 時照自選股順序

function loadList() {
    const errorEl = document.getElementById('error-msg');
    const subtitleEl = document.getElementById('subtitle');
    errorEl.style.display = 'none';
    document.getElementById('title').innerText = '自選股清單';
    if (!STOCK_CODES.length) {
        listRows = [];
        subtitleEl.innerText = '這個群組沒有股票';
        renderList();
        return;
    }
    if (!listRows.length) subtitleEl.innerText = '載入資料中...';

    const codes = STOCK_CODES;
    const getJson = (url) => fetch(url, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    // 日 K、盤後籌碼、基本面（ETF 沒有）；後兩者還沒有檔案時該欄顯示「-」
    Promise.all(codes.map((code) => Promise.all([
        getJson(getDataUrl(code, '1d')),
        loadChip(code),
        code.startsWith('00') ? null : getJson(`./data/fundamental/${code}.json`)
    ]))).then((files) => {
        if (currentView !== 'list' || codes !== STOCK_CODES) return;  // 已切到別的分頁或群組
        listRows = files.filter(([d]) => d && d.close && d.close.length).map(([d, chip, fund]) => {
            const q = calcQuoteSummary(d, EX_RIGHTS[d.code] || []);
            // SAR、訊號、乖離依「還原」設定，與日 K 圖上看到的一致
            const src = chartPrefs.adjusted ? adjustPrices(d, EX_RIGHTS[d.code] || []) : d;
            const r = calcListRow(src, BIG_BUY_DIFF_PCT.daily);
            const tags = [];
            if (r.flip) tags.push(r.flip === 'up' ? 'SAR 翻多' : 'SAR 翻空');
            if (r.bigBuy) tags.push('大戶大買');
            const ma20 = calcMA(src.close, 20).pop();
            const last = src.close[src.close.length - 1];
            const val = calcValuation(chip);
            const streakDays = (s) => (s ? s.dir * s.days : null);
            const rev = fund && fund.revenue;
            return {
                ...r, code: d.code, name: d.name || STOCK_NAMES[d.code] || '', updatedAt: d.updated_at,
                close: q.close, changePct: q.changePct, sar: r.sarUp == null ? null : r.sarUp ? 1 : 0,
                signal: tags.join('、') || null,
                foreign: streakDays(calcInstiStreak(chip, 'foreign')),
                trust: streakDays(calcInstiStreak(chip, 'trust')),
                bias20: ma20 ? (last / ma20 - 1) * 100 : null,
                pos52: q.high52 > q.low52 ? ((q.close - q.low52) / (q.high52 - q.low52)) * 100 : null,
                pe: val ? val.pe : null,
                yield: val ? val.yield : null,
                revYoy: rev && rev.yoy.length ? rev.yoy[rev.yoy.length - 1] : null,
                revPeriod: rev && rev.period.length ? rev.period[rev.period.length - 1] : null
            };
        });
        if (!listRows.length) {
            subtitleEl.innerText = '資料載入失敗';
            renderList();
            errorEl.innerText = '載入失敗：找不到 data/1d 的日 K 資料，請先執行 gen_data.py。';
            errorEl.style.display = 'block';
            return;
        }
        const updated = listRows.map((r) => r.updatedAt).filter(Boolean).sort().pop();
        const missing = STOCK_CODES.length - listRows.length;
        subtitleEl.innerText = `共 ${listRows.length} 檔${missing ? `（${missing} 檔尚無日 K 資料）` : ''} | 日 K${updated ? ` | 更新：${updated}` : ''}`;
        renderList();
    });
}

function renderList() {
    const heatmap = chartPrefs.listMode === 'heatmap';
    document.querySelectorAll('#list-mode .sub-button').forEach((b) => b.classList.toggle('active', b.dataset.mode === chartPrefs.listMode));
    document.getElementById('list-table').hidden = heatmap;
    document.getElementById('list-heatmap').hidden = !heatmap;
    document.getElementById('list-heatmap-note').style.display = heatmap ? '' : 'none';
    if (!listRows.length) {
        document.getElementById('list-table').innerHTML = '';
        if (heatmapChart) heatmapChart.clear();
        return;
    }
    if (heatmap) {
        renderHeatmap();
        return;
    }
    const order = new Map(STOCK_CODES.map((c, i) => [c, i]));
    const { key, dir } = listSort;
    const rows = [...listRows].sort((a, b) => {
        if (!key) return order.get(a.code) - order.get(b.code);
        if (a[key] == null || b[key] == null) return (a[key] == null) - (b[key] == null);  // 無資料排最後
        return (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * dir;
    });
    const color = (v) => (v > 0 ? UP_COLOR : v < 0 ? DOWN_COLOR : '#e1e1e6');
    const signed = (v, digits) => (v == null ? '-' : `<span style="color:${color(v)}">${v > 0 ? '+' : ''}${v.toFixed(digits)}%</span>`);
    const streak = (v) => (v ? `<span style="color:${color(v)}">${v > 0 ? '連買' : '連賣'} ${Math.abs(v)}</span>` : '-');
    const head = LIST_COLUMNS.map((c) => {
        const arrow = c.key === key ? (dir > 0 ? ' ▲' : ' ▼') : '';
        return `<th data-key="${c.key}"${c.title ? ` title="${c.title}"` : ''}>${c.label}${arrow}</th>`;
    }).join('');
    const body = rows.map((r) => `
        <tr data-code="${r.code}">
            <td><b>${r.code}</b> <span>${r.name}</span></td>
            <td style="color:${color(r.changePct)}">${r.close}</td>
            <td>${signed(r.changePct, 2)}</td>
            <td>${r.volume == null ? '-' : r.volume.toLocaleString()}</td>
            <td>${r.volRatio == null ? '-' : r.volRatio.toFixed(2)}</td>
            <td>${signed(r.diff5, 1)}</td>
            <td>${streak(r.foreign)}</td>
            <td>${streak(r.trust)}</td>
            <td>${r.sar == null ? '-' : `<span style="color:${r.sar ? UP_COLOR : DOWN_COLOR}">${r.sar ? '多' : '空'}</span>`}</td>
            <td>${signed(r.bias20, 2)}</td>
            <td>${r.pos52 == null ? '-' : `${r.pos52.toFixed(0)}%`}</td>
            <td>${r.pe == null ? '-' : r.pe.toFixed(2)}</td>
            <td>${r.yield == null ? '-' : `${r.yield.toFixed(2)}%`}</td>
            <td${r.revPeriod ? ` title="${r.revPeriod}"` : ''}>${signed(r.revYoy, 1)}</td>
            <td style="color:${SIGNAL_COLOR}">${r.signal || ''}</td>
        </tr>`).join('');
    const table = document.getElementById('list-table');
    table.innerHTML = `<thead><tr>${head}</tr></thead><tbody>${body}</tbody>`;
    table.querySelectorAll('th').forEach((th) => {
        th.addEventListener('click', () => {
            const k = th.dataset.key;
            listSort = k === key ? { key: k, dir: -dir } : { key: k, dir: k === 'code' ? 1 : -1 };
            renderList();
        });
    });
    table.querySelectorAll('tbody tr').forEach((tr) => {
        tr.addEventListener('click', () => {
            switchView('kline');
            switchStock(tr.dataset.code);
        });
    });
}

document.querySelectorAll('#list-mode .sub-button').forEach((button) => {
    button.addEventListener('click', () => {
        setChartPref('listMode', button.dataset.mode);
        renderList();
    });
});

// 熱力圖：面積為成交額（收盤價 × 成交量估算），顏色為漲跌幅，±5% 以上顏色最深
const HEATMAP_FULL_PCT = 5;
let heatmapChart = null;

function heatColor(pct) {
    const t = Math.min(Math.abs(pct || 0) / HEATMAP_FULL_PCT, 1);
    const to = pct > 0 ? UP_COLOR : pct < 0 ? DOWN_COLOR : '#2a2a38';
    const mix = (i) => Math.round(parseInt('2a2a38'.substr(i, 2), 16) * (1 - t) + parseInt(to.substr(i + 1, 2), 16) * t);
    return `rgb(${mix(0)}, ${mix(2)}, ${mix(4)})`;
}

function renderHeatmap() {
    if (!heatmapChart) {
        heatmapChart = echarts.init(document.getElementById('list-heatmap'));
        window.addEventListener('resize', () => heatmapChart.resize());
        heatmapChart.on('click', (p) => {
            switchView('kline');
            switchStock(p.data.code);
        });
    }
    heatmapChart.resize();  // 熱力圖隱藏期間視窗可能改變大小
    const signed = (v) => (v == null ? '-' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`);
    heatmapChart.setOption({
        tooltip: {
            formatter: (p) => {
                const d = p.data;
                return `<b>${d.code} ${d.name}</b><br>價格：${d.close}<br>漲跌幅：${signed(d.changePct)}<br>成交額：約 ${(d.value / 1e8).toFixed(2)} 億`;
            }
        },
        series: [{
            type: 'treemap',
            left: 0, right: 0, top: 0, bottom: 0,
            roam: false,
            nodeClick: false,
            breadcrumb: { show: false },
            itemStyle: { borderColor: '#12121a', borderWidth: 2, gapWidth: 2 },
            label: {
                show: true,
                formatter: (p) => `{name|${p.data.code} ${p.data.name}}\n{pct|${signed(p.data.changePct)}}`,
                rich: { name: { fontSize: 13, color: '#fff' }, pct: { fontSize: 12, color: '#fff', padding: [4, 0, 0, 0] } }
            },
            data: listRows.map((r) => ({
                code: r.code, name: r.name, close: r.close, changePct: r.changePct,
                value: r.close && r.volume ? r.close * r.volume * 1000 : 0,
                itemStyle: { color: heatColor(r.changePct) }
            }))
        }]
    }, true);
}

// 持股分頁：股數與成交均價只存瀏覽器 localStorage（repo 與網站公開，不寫進 watchlist.json），可匯出 / 匯入 JSON 換裝置
const HOLDINGS_KEY = 'holdings';
const COST_LINE_COLOR = '#c084fc';
let holdings = loadHoldings();  // {代號: {shares, cost}}
let holdingQuotes = {};  // {代號: calcQuoteSummary 結果}，改股數 / 成本時直接重算不重抓

function loadHoldings() {
    try {
        return validHoldings(JSON.parse(localStorage.getItem(HOLDINGS_KEY))) || {};
    } catch (e) {
        return {};
    }
}

// 只接受 {代號: {shares > 0, cost > 0}}，格式不符回傳 null
function validHoldings(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const out = {};
    for (const [code, h] of Object.entries(data)) {
        const shares = Number(h && h.shares);
        const cost = Number(h && h.cost);
        if (!/^\w+$/.test(code) || !(shares > 0) || !(cost > 0)) return null;
        out[code] = { shares, cost };
    }
    return out;
}

function saveHoldings() {
    try {
        localStorage.setItem(HOLDINGS_KEY, JSON.stringify(holdings));
    } catch (e) { /* 無痕或封鎖儲存時只在這次瀏覽有效 */ }
}

function loadHoldingsView() {
    document.getElementById('title').innerText = '持股損益';
    document.getElementById('error-msg').style.display = 'none';
    const codes = Object.keys(holdings);
    if (!codes.length) {
        renderHoldings();
        return;
    }
    Promise.all(codes.map((code) =>
        fetch(getDataUrl(code, '1d'), { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
    )).then((files) => {
        if (currentView !== 'holdings') return;
        holdingQuotes = {};
        files.forEach((d) => {
            if (d && d.close && d.close.length) holdingQuotes[d.code] = { ...calcQuoteSummary(d, EX_RIGHTS[d.code] || []), updatedAt: d.updated_at };
        });
        renderHoldings();
    });
}

function renderHoldings() {
    const color = (v) => (v > 0 ? UP_COLOR : v < 0 ? DOWN_COLOR : '#e1e1e6');
    const ntd = (v) => (v == null ? '-' : `<span style="color:${color(v)}">${v > 0 ? '+' : ''}${Math.round(v).toLocaleString()}</span>`);
    const pct = (v) => (v == null ? '-' : `<span style="color:${color(v)}">${v > 0 ? '+' : ''}${v.toFixed(2)}%</span>`);
    const rows = Object.entries(holdings).map(([code, h]) => {
        const q = holdingQuotes[code] || {};
        return { code, ...h, close: q.close ?? null, ...calcHolding(h.shares, h.cost, q.close ?? null, q.change ?? null, code.startsWith('00')) };
    }).sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
    const sum = (key) => rows.reduce((s, r) => s + (r[key] || 0), 0);
    const totalValue = sum('value');
    const totalCost = rows.filter((r) => r.value != null).reduce((s, r) => s + r.costBasis, 0);  // 報酬率只算有現價的
    const totalPnl = sum('pnl');

    const body = rows.map((r) => `
        <tr data-code="${r.code}">
            <td class="holding-name"><b>${r.code}</b> <span>${STOCK_NAMES[r.code] || ''}</span></td>
            <td><input class="holding-input" type="number" min="1" step="1" data-field="shares" value="${r.shares}"></td>
            <td><input class="holding-input" type="number" min="0.01" step="0.01" data-field="cost" value="${r.cost}"></td>
            <td>${r.close ?? '-'}</td>
            <td>${r.value == null ? '-' : Math.round(r.value).toLocaleString()}</td>
            <td>${ntd(r.dayPnl)}</td>
            <td>${ntd(r.pnl)}</td>
            <td>${pct(r.pnlPct)}</td>
            <td>${r.value == null || !totalValue ? '-' : `${((r.value / totalValue) * 100).toFixed(1)}%`}</td>
            <td><button class="holding-remove" type="button" title="移除">×</button></td>
        </tr>`).join('');
    const options = allCodes().filter((c) => !holdings[c]).map((c) => `<option value="${c}">${c} ${STOCK_NAMES[c] || ''}</option>`).join('');
    const table = document.getElementById('holdings-table');
    table.innerHTML = `
        <thead><tr><th>股票</th><th>股數</th><th>成交均價</th><th>現價</th><th>市值</th><th>當日損益</th><th>未實現損益</th><th>報酬率</th><th>配置</th><th></th></tr></thead>
        <tbody>${body}</tbody>
        <tfoot>
            ${rows.length ? `<tr class="holding-total">
                <td>合計 ${rows.length} 檔</td><td></td><td></td><td></td>
                <td>${Math.round(totalValue).toLocaleString()}</td>
                <td>${ntd(sum('dayPnl'))}</td><td>${ntd(totalPnl)}</td>
                <td>${pct(totalCost ? (totalPnl / totalCost) * 100 : null)}</td><td></td><td></td>
            </tr>` : ''}
            <tr class="holding-add">
                <td><select id="holding-add-code">${options}</select></td>
                <td><input class="holding-input" id="holding-add-shares" type="number" min="1" step="1" placeholder="股數"></td>
                <td><input class="holding-input" id="holding-add-cost" type="number" min="0.01" step="0.01" placeholder="均價"></td>
                <td colspan="7" style="text-align:left"><button class="edit-button" id="holding-add" type="button">新增持股</button></td>
            </tr>
        </tfoot>`;

    const updated = Object.values(holdingQuotes).map((q) => q.updatedAt).filter(Boolean).sort().pop();
    document.getElementById('subtitle').innerText = rows.length
        ? `共 ${rows.length} 檔 | 日 K 收盤價${updated ? ` | 更新：${updated}` : ''}`
        : '尚未輸入持股，從下方選股票、填股數與成交均價新增';

    table.querySelectorAll('tbody tr').forEach((tr) => {
        const code = tr.dataset.code;
        tr.querySelector('.holding-name').addEventListener('click', () => {
            switchView('kline');
            switchStock(code);
        });
        tr.querySelectorAll('.holding-input').forEach((input) => {
            input.addEventListener('change', () => {
                const v = Number(input.value);
                if (v > 0) holdings[code][input.dataset.field] = v;
                saveHoldings();
                renderHoldings();
            });
        });
        tr.querySelector('.holding-remove').addEventListener('click', () => {
            if (!confirm(`移除 ${code} ${STOCK_NAMES[code] || ''} 的持股？`)) return;
            delete holdings[code];
            saveHoldings();
            renderHoldings();
        });
    });
    document.getElementById('holding-add').addEventListener('click', () => {
        const code = document.getElementById('holding-add-code').value;
        const shares = Number(document.getElementById('holding-add-shares').value);
        const cost = Number(document.getElementById('holding-add-cost').value);
        if (!code || !(shares > 0) || !(cost > 0)) {
            alert('請選股票並填入大於 0 的股數與成交均價');
            return;
        }
        holdings[code] = { shares, cost };
        saveHoldings();
        loadHoldingsView();  // 新股票要抓現價
    });
}

document.getElementById('holdings-export').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(holdings, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'holdings.json';
    a.click();
    URL.revokeObjectURL(a.href);
});

document.getElementById('holdings-import').addEventListener('click', () => document.getElementById('holdings-file').click());
document.getElementById('holdings-file').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';  // 同一個檔案可以再匯入一次
    if (!file) return;
    file.text().then((text) => {
        let data = null;
        try {
            data = validHoldings(JSON.parse(text));
        } catch (e) { /* 不是 JSON */ }
        if (!data) {
            alert('匯入失敗：檔案格式不符，需為匯出的 holdings.json');
            return;
        }
        if (Object.keys(holdings).length && !confirm(`匯入 ${Object.keys(data).length} 檔持股，會取代目前的 ${Object.keys(holdings).length} 檔，確定？`)) return;
        holdings = data;
        saveHoldings();
        loadHoldingsView();
    });
});

function loadRrgData() {
    const errorEl = document.getElementById('error-msg');
    const subtitleEl = document.getElementById('subtitle');
    const titleEl = document.getElementById('title');

    errorEl.style.display = 'none';
    titleEl.innerText = `籌碼輪動圖 (RRG) · 近 ${RRG_LOOKBACK} 日`;
    if (!STOCK_CODES.length) {
        subtitleEl.innerText = '這個群組沒有股票';
        if (myChart) myChart.clear();
        return;
    }
    subtitleEl.innerText = '載入資料中...';

    const codes = STOCK_CODES;
    Promise.all(codes.map((code) =>
        fetch(`./data/1d/${code}.json`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
                if (!d || !Array.isArray(d.turnover) || !Array.isArray(d.big_buy)) return null;
                const n = d.turnover.length;
                const start = Math.max(0, n - RRG_LOOKBACK);
                let buy = 0, sell = 0, turnover = 0;
                for (let i = start; i < n; i++) {
                    buy += d.big_buy[i] || 0;
                    sell += d.big_sell[i] || 0;
                    turnover += d.turnover[i] || 0;
                }
                if (buy + sell <= 0 || turnover <= 0) return null;
                const ratio = (buy / (buy + sell)) * 100;
                const diff = ((buy - sell) / turnover) * 100;
                return { code, name: STOCK_NAMES[code] || code, ratio, diff, zone: rrgZone(ratio, diff) };
            })
            .catch(() => null)
    )).then((rows) => {
        if (currentView !== 'rrg' || codes !== STOCK_CODES) return;  // 已切到別的分頁或群組
        const points = rows.filter(Boolean);
        if (!points.length) {
            errorEl.innerText = '載入失敗：找不到含大戶金額欄位的資料，請先用新版 gen_data.py 重新產生 data/1d/*.json。';
            errorEl.style.display = 'block';
            subtitleEl.innerText = '資料載入失敗';
            if (myChart) myChart.clear();
            return;
        }
        const improving = points.filter((p) => p.zone === 'improve');
        subtitleEl.innerText = improving.length
            ? `改善區：${improving.map((p) => `${p.code} ${p.name}`).join('、')}`
            : '目前無個股落在改善區';
        renderRrgChart(points);
    });
}

// 報告分頁：video_notes/build_notes.py 輸出的 data/notes（老王頻道日報、週報裡提到這檔股票的摘要）
function loadNotes() {
    const code = currentStockCode;
    const view = document.getElementById('notes-view');
    document.getElementById('title').innerText = `${code} ${STOCK_NAMES[code] || ''} 報告`;
    document.getElementById('subtitle').innerText = '載入資料中...';
    renderExtLinks(code);
    view.replaceChildren();
    const load = (name) => fetch(`./data/notes/${name}.json`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    Promise.all([load(code), load('ranking')]).then(([d, ranking]) => {
        if (code !== currentStockCode || currentView !== 'notes') return;
        view.replaceChildren();
        if (ranking && ranking.stocks.length) renderNotesRanking(view, ranking);
        renderNotes(view, d);
    });
}

// 提及排行：全部上市櫃股票在日報被提到的集數；觀測名單內的可點，切到那檔的報告
function renderNotesRanking(view, r) {
    const day = (s) => s.slice(5).replace('-', '/');
    const box = document.createElement('details');
    box.className = 'notes-ranking';
    box.innerHTML = `
        <summary><b>提及排行</b> ${r.stocks.slice(0, 5).map((s) => `${s.name} ${s.episodes}`).join('、')}…</summary>
        <p class="backtest-note">${day(r.from)}～${day(r.to)} 共 ${r.episodes} 集日報，列出提到 2 集以上的台股；同一集只算一次，「存疑」是名稱可能聽錯的集數。提到多不代表看好，傾向是講者當時的說法。</p>
        <div class="backtest-table-wrap">
            <table class="list-table">
                <thead><tr><th>股票</th><th>集數</th><th>偏多</th><th>偏空</th><th>其他</th><th>最近</th></tr></thead>
                <tbody>${r.stocks.map((s) => {
                    const { 偏多: up = 0, 偏空: down = 0, ...rest } = s.stances;
                    const other = Object.values(rest).reduce((a, b) => a + b, 0);
                    return `
                    <tr ${STOCK_NAMES[s.code] ? `data-code="${s.code}"` : 'style="cursor:default"'}>
                        <td><b>${s.code}</b> <span>${s.name}${s.uncertain ? `（存疑&nbsp;${s.uncertain}）` : ''}</span></td>
                        <td>${s.episodes}</td><td>${up || '-'}</td><td>${down || '-'}</td><td>${other || '-'}</td><td>${day(s.last)}</td>
                    </tr>`;
                }).join('')}</tbody>
            </table>
        </div>`;
    box.querySelectorAll('tr[data-code]').forEach((tr) => {
        tr.addEventListener('click', () => {
            box.open = false;
            switchStock(tr.dataset.code);
        });
    });
    view.append(box);
}

function renderNotes(view, d) {
    const el = (tag, cls, text) => {
        const node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    };
    const subtitle = document.getElementById('subtitle');
    if (!d) {
        subtitle.innerText = '日報、週報尚未提到這檔股票';
        view.append(el('div', 'notes-empty', '老王頻道的日報、週報目前都沒有提到這檔股票。'));
        return;
    }
    const counts = {};
    d.mentions.forEach((m) => { const k = m.stance_key || '其他'; counts[k] = (counts[k] || 0) + 1; });
    subtitle.innerText = [
        `日報提到 ${d.mentions.length} 次`,
        ...Object.entries(counts).map(([k, n]) => `${k} ${n}`),
        `最近 ${d.mentions.length ? d.mentions[0].date : d.updated}`
    ].join('｜');

    const stanceClass = (k) => (k === '偏多' ? 'up' : k === '偏空' ? 'down' : '');
    const ownName = STOCK_NAMES[d.code] || d.name;
    if (d.mentions.length) view.append(el('h2', null, '日報提到'));
    d.mentions.forEach((m) => {
        const card = el('div', 'notes-card');
        const head = el('div', 'notes-head');
        head.append(el('b', null, m.date), el('span', null, m.show));
        head.append(el('span', `notes-stance ${stanceClass(m.stance_key)}`, m.stance || '—'));
        if (m.label !== ownName) head.append(el('span', 'notes-sub', `原文：${m.label}`));
        if (m.uncertain) head.append(el('span', 'notes-sub', '名稱存疑'));
        if (m.url) {
            const a = el('a', null, `▶ ${m.time || '影片'}`);
            a.href = m.t == null ? m.url : `${m.url}${m.url.includes('?') ? '&' : '?'}t=${m.t}s`;
            a.target = '_blank';
            a.rel = 'noopener';
            head.append(a);
        }
        card.append(head, el('div', null, m.thesis));
        if (m.condition && m.condition !== '—') card.append(el('div', 'notes-sub', `關鍵條件：${m.condition}`));
        card.append(el('div', 'notes-sub', m.title));
        view.append(card);
    });

    if (d.weekly.length) view.append(el('h2', null, '週報彙整'));
    d.weekly.forEach((w) => {
        const card = el('div', 'notes-card');
        const head = el('div', 'notes-head');
        head.append(el('b', null, w.week), el('span', 'notes-sub', w.period));
        if (w.label !== ownName) head.append(el('span', 'notes-sub', `原文：${w.label}`));
        if (w.uncertain) head.append(el('span', 'notes-sub', '名稱存疑'));
        card.append(head);
        Object.entries(w.cells).forEach(([k, v]) => card.append(el('div', null, `${k}：${v}`)));
        view.append(card);
    });
    view.append(el('p', 'backtest-note', '內容為節目日報、週報的整理（逐字稿為機器轉錄，名稱與數字可能有誤，請點時間碼回影片對照）；傾向是講者當時的說法，不代表本站立場，非投資建議。'));
}

// 基本面分頁：fetch_fundamental.py 輸出的 data/fundamental（公開資訊觀測站的月營收、季報、股利）
const FUND_COLORS = {
    revenue: '#60a5fa', yoy: '#f5a623', eps: '#a78bfa',
    gross: '#34d399', operating: '#f472b6', cash: '#60a5fa', stock: '#fb923c'
};

function loadFundamental() {
    const code = currentStockCode;
    const errorEl = document.getElementById('error-msg');
    const subtitleEl = document.getElementById('subtitle');
    errorEl.style.display = 'none';
    document.getElementById('title').innerText = `${code} ${STOCK_NAMES[code] || ''} 基本面`;
    renderExtLinks(code);
    if (code.startsWith('00')) {
        subtitleEl.innerText = 'ETF 沒有月營收與財報資料';
        if (myChart) myChart.clear();
        return;
    }
    subtitleEl.innerText = '載入資料中...';
    fetch(`./data/fundamental/${code}.json`, { cache: 'no-store' })
        .then((r) => {
            if (!r.ok) throw new Error('尚無基本面資料，等晚上的盤後排程執行 fetch_fundamental.py 後即可使用。');
            return r.json();
        })
        .then((d) => {
            if (code === currentStockCode && currentView === 'fundamental') renderFundamental(d);
        })
        .catch((err) => {
            if (code !== currentStockCode || currentView !== 'fundamental') return;
            subtitleEl.innerText = '資料載入失敗';
            errorEl.innerText = `載入失敗：${err.message}`;
            errorEl.style.display = 'block';
            if (myChart) myChart.clear();
        });
}

// 四格：月營收 + 年增率、近 8 季 EPS、毛利率 / 營益率、歷年股利
function renderFundamental(d) {
    if (!myChart) {
        myChart = echarts.init(document.getElementById('chart-container'));
        window.addEventListener('resize', () => { myChart && myChart.resize(); });
    }

    const rev = d.revenue || { period: [], revenue: [], yoy: [] };
    const start = Math.max(0, rev.revenue.findIndex((v) => v != null));  // 去掉上市前的空月份
    const months = rev.period.slice(start);
    const revenue = rev.revenue.slice(start).map((v) => (v == null ? null : Math.round(v / 1e3) / 100));  // 千元 → 億元
    const yoy = rev.yoy.slice(start);
    const quarters = calcQuarterly(d.quarter).filter((q) => q.eps != null).slice(-8);
    const div = d.dividend || { year: [], cash: [], stock: [] };

    const lastRev = revenue.length - 1;
    const lastQ = quarters[quarters.length - 1];
    const summary = [];
    if (lastRev >= 0 && revenue[lastRev] != null) {
        summary.push(`${months[lastRev].replace('-', '/')} 營收 ${revenue[lastRev].toLocaleString()} 億`
            + (yoy[lastRev] == null ? '' : `（年增 ${yoy[lastRev].toFixed(2)}%）`));
    }
    if (lastQ) summary.push(`${lastQ.period} EPS ${lastQ.eps.toFixed(2)} 元`);
    summary.push('資料來源：公開資訊觀測站');
    document.getElementById('subtitle').innerText = summary.join(' | ');

    const cell = (col, row) => ({
        left: col ? '56%' : '6%', width: '38%', top: row ? '58%' : '10%', height: '30%', containLabel: false
    });
    const title = (text, col, row, empty, note = '') => ({
        text, subtext: empty ? '尚無資料' : note, left: col ? '56%' : '6%', top: row ? '50%' : '2%',
        textStyle: { color: '#ddd', fontSize: 13 }, subtextStyle: { color: '#888' }
    });
    const legend = (data, col, row) => ({
        data, right: col ? '6%' : '56%', top: row ? '50%' : '2%', textStyle: { color: '#ccc' }
    });
    const category = (gridIndex, data, format) => ({
        type: 'category', gridIndex, data, axisLabel: { color: '#aaa', formatter: format },
        axisLine: { lineStyle: { color: '#444' } }
    });
    const value = (gridIndex, extra = {}) => ({
        type: 'value', gridIndex, axisLabel: { color: '#aaa' }, splitLine: { lineStyle: { color: '#222' } }, ...extra
    });
    const fmt = (unit) => (v) => (v == null ? '-' : `${Number(v.toFixed(2)).toLocaleString()}${unit}`);
    const line = (name, data, color, xAxisIndex, yAxisIndex, unit) => ({
        name, type: 'line', xAxisIndex, yAxisIndex, data, symbolSize: 5, connectNulls: false,
        lineStyle: { color, width: 1.5 }, itemStyle: { color }, tooltip: { valueFormatter: fmt(unit) }
    });
    const bar = (name, data, color, xAxisIndex, yAxisIndex, unit, extra = {}) => ({
        name, type: 'bar', xAxisIndex, yAxisIndex, data, barMaxWidth: 28,
        itemStyle: { color }, tooltip: { valueFormatter: fmt(unit) }, ...extra
    });

    const option = {
        backgroundColor: '#12121a',
        tooltip: {
            trigger: 'axis',
            backgroundColor: 'rgba(30, 30, 40, 0.92)',
            borderColor: '#444',
            textStyle: { color: '#fff' }
        },
        title: [
            title('月營收（億元）與年增率（%）', 0, 0, !months.length),
            title('近 8 季 EPS（元，單季）', 1, 0, !quarters.length),
            title('毛利率 / 營益率（%，單季）', 0, 1, !quarters.length),
            title('歷年股利（元）', 1, 1, !div.year.length, '依股利所屬年度')
        ],
        legend: [
            legend(['月營收', '年增率'], 0, 0),
            legend(['毛利率', '營益率'], 0, 1),
            legend(['現金股利', '股票股利'], 1, 1)
        ],
        grid: [cell(0, 0), cell(1, 0), cell(0, 1), cell(1, 1)],
        xAxis: [
            category(0, months, (p) => p.slice(2).replace('-', '/')),
            category(1, quarters.map((q) => q.period), (p) => p.slice(2)),
            category(2, quarters.map((q) => q.period), (p) => p.slice(2)),
            category(3, div.year.map(String))
        ],
        yAxis: [
            value(0),
            value(0, { position: 'right', splitLine: { show: false }, axisLabel: { color: '#aaa', formatter: '{value}%' } }),
            value(1),
            value(2, { scale: true, axisLabel: { color: '#aaa', formatter: '{value}%' } }),
            value(3)
        ],
        series: [
            bar('月營收', revenue, FUND_COLORS.revenue, 0, 0, ' 億'),
            line('年增率', yoy, FUND_COLORS.yoy, 0, 1, '%'),
            bar('EPS', quarters.map((q) => Number(q.eps.toFixed(2))), FUND_COLORS.eps, 1, 2, ' 元', {
                itemStyle: { color: (p) => (p.value < 0 ? DOWN_COLOR : FUND_COLORS.eps) },
                label: { show: true, position: 'top', color: '#ccc', fontSize: 11 }
            }),
            line('毛利率', quarters.map((q) => q.gross), FUND_COLORS.gross, 2, 3, '%'),
            line('營益率', quarters.map((q) => q.operating), FUND_COLORS.operating, 2, 3, '%'),
            bar('現金股利', div.cash, FUND_COLORS.cash, 3, 4, ' 元', { stack: 'dividend' }),
            bar('股票股利', div.stock, FUND_COLORS.stock, 3, 4, ' 元', { stack: 'dividend' })
        ]
    };
    myChart.setOption(option, true);
}

function getDataUrl(code, timeframe) {
    return `./data/${TIMEFRAMES[timeframe].path}/${code}.json`;
}

// 資料狀態燈號：updated_at 早於最近一次排程更新就顯示黃燈
// 外部排程（台灣時間，週一～五）：盤中每小時、14:15 盤後完整重建
const UPDATE_SCHEDULE = ['09:07', '10:07', '11:07', '12:07', '13:07', '14:15'];
const UPDATE_GRACE_MIN = 30;  // 排程觸發後跑完一次更新所需的時間
const TW_OFFSET_MS = 8 * 3600e3;

// 以下時間都用「台灣時間的牆上時鐘存成 UTC 欄位」表示，避免受瀏覽器時區影響
function lastScheduledUpdate(now) {
    const t = now - UPDATE_GRACE_MIN * 60e3;
    const d = new Date(t);
    for (let back = 0; back < 14; back++) {
        const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back));
        if (day.getUTCDay() === 0 || day.getUTCDay() === 6 || HOLIDAYS.has(day.toISOString().slice(0, 10))) continue;
        for (let k = UPDATE_SCHEDULE.length - 1; k >= 0; k--) {
            const [h, m] = UPDATE_SCHEDULE[k].split(':').map(Number);
            const run = day.getTime() + (h * 60 + m) * 60e3;
            if (run <= t) return run;
        }
    }
    return null;
}

// updated_at 為 "MM/DD HH:MM"（台灣時間、無年份），晚於現在一天以上視為去年
function parseUpdatedAt(text, now) {
    const m = /^(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(text || '');
    if (!m) return null;
    const year = new Date(now).getUTCFullYear();
    const ts = (y) => Date.UTC(y, m[1] - 1, +m[2], +m[3], +m[4]);
    return ts(year) > now + 86400e3 ? ts(year - 1) : ts(year);
}

function updateStatusBadge(updatedAt) {
    const now = Date.now() + TW_OFFSET_MS;
    const updated = parseUpdatedAt(updatedAt, now);
    const expected = lastScheduledUpdate(now);
    const stale = updated === null || (expected !== null && updated < expected);
    const fmt = (ts) => new Date(ts).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ');
    document.getElementById('status-badge').classList.toggle('stale', stale);
    document.getElementById('status-text').innerText = stale ? '資料可能過舊' : '資料就緒';
    document.getElementById('status-badge').title = stale
        ? `最後更新 ${updatedAt || '未知'}，${expected ? fmt(expected) : ''} 的排程應已更新`
        : `最後更新 ${updatedAt}`;
}

// 個股外部連結：只導連結不抓內容；ETF 在觀測站沒有公司資料，只放新聞
function renderExtLinks(code) {
    const link = (url, text) => `<a href="${url}" target="_blank" rel="noopener">${text} ↗</a>`;
    document.getElementById('ext-links').innerHTML = [
        code.startsWith('00') ? '' : link(`https://mops.twse.com.tw/mops/#/web/t146sb05?companyId=${code}`, '觀測站重大訊息'),
        link(`https://tw.stock.yahoo.com/quote/${code}/news`, 'Yahoo 新聞')
    ].join('');
}

function loadStockData(silent = false) {
    const errorEl = document.getElementById('error-msg');
    const subtitleEl = document.getElementById('subtitle');
    const titleEl = document.getElementById('title');
    const timeframeLabel = TIMEFRAMES[currentTimeframe].label;
    const stockName = STOCK_NAMES[currentStockCode] || '';
    const displayName = stockName ? `${currentStockCode} ${stockName}` : currentStockCode;

    // 自動刷新時沿用畫面上的縮放範圍，避免每分鐘重置
    const zoom = silent && myChart && (myChart.getOption().dataZoom || [])[0];

    if (!silent) {
        errorEl.style.display = 'none';
        errorEl.innerText = '';
        subtitleEl.innerText = '載入資料中...';
        titleEl.innerText = `${displayName} ${timeframeLabel}`;
        document.getElementById('quote-bar').innerHTML = '';
        renderExtLinks(currentStockCode);
    }

    // 快速換股（如按住 ↓）時，較晚回來的舊請求不畫
    const code = currentStockCode;
    const timeframe = currentTimeframe;
    const stale = () => code !== currentStockCode || timeframe !== currentTimeframe || currentView !== 'kline';

    Promise.all([
        fetch(getDataUrl(currentStockCode, currentTimeframe), { cache: 'no-store' }).then((response) => {
            if (!response.ok) {
                throw new Error(`找不到 ${displayName} 的 ${timeframeLabel} 資料，請先執行 gen_data.py 重新產生。`);
            }
            return response.json();
        }),
        loadChip(currentStockCode),
        marketReady
    ])
        .then(([raw, chip]) => {
            if (stale()) return;
            // 籌碼是日資料，只對到日 K（週 / 月 K 由日 K 聚合）
            const data = TIMEFRAMES[currentTimeframe].path === '1d' ? attachChip(raw, chip) : raw;
            const group = TIMEFRAMES[currentTimeframe].group;
            if (group && !data.date) {
                throw new Error(`${timeframeLabel} 需要含日期的日 K 資料，等下次排程更新後即可使用。`);
            }
            const name = data.name || STOCK_NAMES[data.code] || '';
            const finalDisplayName = name ? `${data.code} ${name}` : data.code;
            const finalTimeframeLabel = group ? timeframeLabel : (data.timeframe_label || timeframeLabel);
            titleEl.innerText = `${finalDisplayName} ${finalTimeframeLabel}`;
            const updated = data.updated_at ? ` | 更新：${data.updated_at}` : '';
            const count = group ? aggregateBars(data, group).timeline.length : data.timeline.length;
            subtitleEl.innerText = `共 ${count} 根 K 線 | 大戶力道單位：張${updated}`;
            updateStatusBadge(data.updated_at);
            lastChart = { data, label: finalTimeframeLabel };
            renderProfessionalChart(data, finalTimeframeLabel);
            if (data.timeframe === '1d') {
                renderQuoteBar(data, chip);
            } else {
                loadQuoteBar(data.code, chip);
            }
            if (zoom) {
                myChart.dispatchAction({ type: 'dataZoom', start: zoom.start, end: zoom.end });
            }
            if (chartFocus && chartFocus.code === data.code && data.timeframe === '1d' && !group) {
                const at = data.date.indexOf(chartFocus.date);
                myChart.dispatchAction({ type: 'dataZoom', startValue: Math.max(0, at - 40), endValue: Math.min(data.date.length - 1, at + 40) });
            }
            chartFocus = null;
        })
        .catch((err) => {
            if (silent || stale()) return; // 自動刷新失敗時保留現有圖表
            errorEl.innerText = `載入失敗：${err.message}`;
            errorEl.style.display = 'block';
            subtitleEl.innerText = '資料載入失敗';
            lastChart = null;
            if (myChart) {
                myChart.clear();
            }
        });
}

// 頂端大盤漲跌：最後一根日 K 與前一根比較；沒有指數資料時整列隱藏
function loadMarket() {
    return Promise.all(['TSE', 'OTC'].map((key) =>
        fetch(`./data/index/${key}.json`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
    )).then(([tse, otc]) => {
        MARKET = { TSE: tse, OTC: otc };
        renderMarketBar();
    });
}

function renderMarketBar() {
    const items = Object.values(MARKET).filter((m) => m && m['1d'] && m['1d'].close.length >= 2).map((m) => {
        const c = m['1d'].close;
        const last = c[c.length - 1];
        const change = last - c[c.length - 2];
        const color = change > 0 ? UP_COLOR : change < 0 ? DOWN_COLOR : '#e1e1e6';
        const arrow = change > 0 ? '▲' : change < 0 ? '▼' : '';
        const pct = (change / c[c.length - 2]) * 100;
        const price = last.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return `<span>${m.name}<b>${price}</b><span style="color:${color}">${arrow} ${Math.abs(change).toFixed(2)}（${pct > 0 ? '+' : ''}${pct.toFixed(2)}%）</span></span>`;
    });
    const updated = items.length && (MARKET.TSE || MARKET.OTC).updated_at;
    document.getElementById('market-bar').innerHTML = items.length ? `${items.join('')}<span>更新：${updated}</span>` : '';
}

// 每 60 秒自動刷新目前畫面（頁面在背景時不刷新）
setInterval(() => {
    if (document.hidden) return;
    marketReady = loadMarket();
    if (['backtest', 'fundamental', 'notes'].includes(currentView)) return;
    if (currentView === 'rrg') loadRrgData();
    else if (currentView === 'list') loadList();
    else if (currentView === 'holdings') loadHoldingsView();
    else loadStockData(true);
}, 60000);

window.addEventListener('popstate', (event) => {
    const params = new URLSearchParams(window.location.search);
    currentStockCode = (event.state && event.state.code) || params.get('code') || STOCK_CODES[0];
    currentTimeframe = (event.state && event.state.timeframe) || params.get('timeframe') || '60m';
    if (!TIMEFRAMES[currentTimeframe]) {
        currentTimeframe = '60m';
    }
    const owner = GROUPS.findIndex((g) => g.codes.includes(currentStockCode));
    if (!editing && owner >= 0 && owner !== currentGroup) selectGroup(owner);
    buildStockList(document.getElementById('stock-search').value);
    updateTimeframeButtons();
    if (currentView === 'fundamental') loadFundamental();
    else if (currentView === 'notes') loadNotes();
    else if (currentView !== 'kline') switchView('kline');
    else loadStockData();
});

document.getElementById('stock-search').addEventListener('input', (event) => {
    buildStockList(event.target.value);
});

sortable = Sortable.create(document.getElementById('stock-list'), {
    disabled: true,
    animation: 150,
    group: { name: 'watchlist', pull: true, put: false },
    onEnd: (evt) => {
        if (evt.to !== evt.from) return;  // 拖到其他群組分頁，由分頁的 onAdd 處理
        const codes = editGroups[editGroup].codes;
        const [moved] = codes.splice(evt.oldIndex, 1);
        codes.splice(evt.newIndex, 0, moved);
    }
});

document.getElementById('edit-toggle').addEventListener('click', () => {
    if (editing) saveEditing();
    else startEditing();
});

document.getElementById('edit-cancel').addEventListener('click', () => {
    setEditStatus('');
    setEditing(false);
});

document.getElementById('add-button').addEventListener('click', submitAddCode);
document.getElementById('group-add').addEventListener('click', addGroup);
document.getElementById('group-rename').addEventListener('click', renameGroup);
document.getElementById('group-delete').addEventListener('click', deleteGroup);
const addCodeInput = document.getElementById('add-code');
addCodeInput.addEventListener('input', renderAddSuggest);
addCodeInput.addEventListener('blur', () => { document.getElementById('add-suggest').hidden = true; });
addCodeInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;  // 注音選字的 Enter 不算送出
    if (event.key === 'Enter') submitAddCode();
    else if (event.key === 'Escape') document.getElementById('add-suggest').hidden = true;
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveAddSuggest(event.key === 'ArrowDown' ? 1 : -1);
    }
});

document.querySelectorAll('.timeframe-button').forEach((button) => {
    button.addEventListener('click', () => switchTimeframe(button.dataset.timeframe));
});

document.querySelectorAll('.view-button').forEach((button) => {
    button.addEventListener('click', () => switchView(button.dataset.view));
});

document.querySelectorAll('.indicator-chip[data-indicator]').forEach((button) => {
    const key = button.dataset.indicator;
    const ma = MA_LINES.find((m) => m.key === key);
    const chipColors = { boll: BOLL_COLOR, log: '#94a3b8', sar: SAR_COLOR, signals: SIGNAL_COLOR, adjusted: '#94a3b8', market: MARKET_COLOR };
    button.style.setProperty('--dot', ma ? ma.color : chipColors[key]);
    button.addEventListener('click', () => setChartPref(key, !chartPrefs[key]));
});

// 手機版（≤768px）：自選股 / 圖表二選一；指標列預設收合
function setMobilePane(pane) {
    document.querySelector('.app-layout').dataset.pane = pane;
    document.querySelectorAll('.mobile-tab').forEach((button) => {
        button.classList.toggle('active', button.dataset.pane === pane);
    });
    if (pane === 'chart' && myChart) myChart.resize();  // 隱藏期間視窗可能改變大小
}

document.querySelectorAll('.mobile-tab').forEach((button) => {
    button.addEventListener('click', () => setMobilePane(button.dataset.pane));
});

document.getElementById('indicator-collapse').addEventListener('click', (event) => {
    const collapsed = document.getElementById('indicator-bar').classList.toggle('collapsed');
    event.currentTarget.setAttribute('aria-expanded', String(!collapsed));
    event.currentTarget.textContent = collapsed ? '指標設定 ▾' : '指標設定 ▴';
    if (myChart) myChart.resize();  // 收合改變了圖表上方的高度
});

document.getElementById('fullscreen-button').style.setProperty('--dot', '#94a3b8');
document.getElementById('fullscreen-button').addEventListener('click', () => {
    const el = document.getElementById('chart-container');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (currentView === 'kline' && el.requestFullscreen) el.requestFullscreen().catch(() => {});  // 瀏覽器不允許時維持原樣
});
document.addEventListener('fullscreenchange', () => {
    if (myChart) myChart.resize();
});

document.querySelectorAll('.sub-button[data-sub]').forEach((button) => {
    // 副圖可多選，顯示順序固定照按鈕順序
    button.addEventListener('click', () => {
        const type = button.dataset.sub;
        const on = chartPrefs.subs.includes(type);
        setChartPref('subs', SUB_CHARTS.filter((t) => (t === type ? !on : chartPrefs.subs.includes(t))));
    });
});
updateIndicatorButtons();

function renderRrgChart(points) {
    const chartDom = document.getElementById('chart-container');
    if (!myChart) {
        myChart = echarts.init(chartDom);
        window.addEventListener('resize', () => { myChart && myChart.resize(); });
    }

    const diffs = points.map((p) => p.diff);
    const yMax = Math.max(RRG_Y_THRESHOLD + 15, ...diffs) + 10;
    const yMin = Math.min(-15, ...diffs) - 10;
    const faint = (hex) => hex + '1f';

    const areaCell = (color, name, x0, y0, x1, y1, pos) => ([
        { xAxis: x0, yAxis: y0, itemStyle: { color: faint(color) },
          label: { show: true, formatter: name, position: pos, color: color, fontSize: 13, fontWeight: 'bold' } },
        { xAxis: x1, yAxis: y1 }
    ]);

    const option = {
        backgroundColor: '#12121a',
        tooltip: {
            trigger: 'item',
            backgroundColor: 'rgba(30, 30, 40, 0.92)',
            borderColor: '#444',
            textStyle: { color: '#fff' },
            formatter: (p) => {
                const d = p.data;
                return `<b>${d.code} ${d.name}</b><br/>大戶買賣比：${d.value[0].toFixed(1)}%<br/>`
                    + `大戶差比：${d.value[1].toFixed(1)}%<br/>區域：${RRG_ZONES[d.zone].label}`;
            }
        },
        grid: { left: 60, right: 30, top: 30, bottom: 50 },
        xAxis: {
            type: 'value', name: '大戶買賣比 (%)', min: 0, max: 100,
            nameLocation: 'middle', nameGap: 28, nameTextStyle: { color: '#aaa' },
            axisLabel: { color: '#aaa' }, splitLine: { lineStyle: { color: '#222' } }
        },
        yAxis: {
            type: 'value', name: '大戶差比 (%)', min: Math.round(yMin), max: Math.round(yMax),
            nameTextStyle: { color: '#aaa' }, axisLabel: { color: '#aaa' },
            splitLine: { lineStyle: { color: '#222' } }
        },
        series: [{
            type: 'scatter',
            symbolSize: (v, p) => (p.data.zone === 'improve' ? 20 : 13),
            label: {
                show: true, position: 'top', color: '#ccc', fontSize: 11,
                formatter: (p) => `${p.data.code} ${p.data.name}`
            },
            itemStyle: { color: (p) => RRG_ZONES[p.data.zone].color },
            data: points.map((p) => ({
                value: [p.ratio, p.diff], code: p.code, name: p.name, zone: p.zone
            })),
            markLine: {
                silent: true, symbol: 'none', label: { show: false },
                lineStyle: { color: '#555', type: 'dashed' },
                data: [{ xAxis: RRG_X_THRESHOLD }, { yAxis: RRG_Y_THRESHOLD }]
            },
            markArea: {
                silent: true,
                data: [
                    areaCell(RRG_ZONES.improve.color, '改善區', 0, RRG_Y_THRESHOLD, RRG_X_THRESHOLD, yMax, 'insideTopLeft'),
                    areaCell(RRG_ZONES.lead.color, '領先區', RRG_X_THRESHOLD, RRG_Y_THRESHOLD, 100, yMax, 'insideTopRight'),
                    areaCell(RRG_ZONES.lag.color, '落後區', 0, yMin, RRG_X_THRESHOLD, RRG_Y_THRESHOLD, 'insideBottomLeft'),
                    areaCell(RRG_ZONES.weaken.color, '弱化區', RRG_X_THRESHOLD, yMin, 100, RRG_Y_THRESHOLD, 'insideBottomRight')
                ]
            }
        }]
    };

    myChart.setOption(option, true);
    myChart.off('click');
    myChart.on('click', (params) => {
        if (currentView !== 'rrg' || !params.data || !params.data.code) return;
        switchView('kline');
        switchStock(params.data.code);
    });
}

// 訊號標記：翻多紅箭頭在 K 棒下方、翻空綠箭頭在上方、大戶大買黃色「大」標在上方
function buildSignalMarks(data, signals) {
    const marks = [];
    signals.forEach((s, i) => {
        const x = i;  // 用索引定位：歷史超過一年時 MM/DD 標籤會重複
        // 白邊讓箭頭跟同色的 SAR 點、K 棒分得開
        const flipStyle = (color) => ({ color, borderColor: '#fff', borderWidth: 1.5 });
        if (s.flip === 'up') {
            marks.push({ coord: [x, data.low[i]], symbol: 'arrow', symbolSize: 18, symbolOffset: [0, 22], itemStyle: flipStyle(UP_COLOR) });
        } else if (s.flip === 'down') {
            marks.push({ coord: [x, data.high[i]], symbol: 'arrow', symbolRotate: 180, symbolSize: 18, symbolOffset: [0, -22], itemStyle: flipStyle(DOWN_COLOR) });
        }
        if (s.bigBuy) {
            marks.push({
                coord: [x, data.high[i]], symbol: 'pin', symbolSize: 22,
                symbolOffset: [0, s.flip === 'down' ? -46 : -16],
                label: { show: true, formatter: '大', fontSize: 10, color: '#12121a' },
                itemStyle: { color: SIGNAL_COLOR }
            });
        }
    });
    return marks;
}

const UP_COLOR = '#eb4d4b';
const DOWN_COLOR = '#2ecc71';
const round2 = (v) => (v == null ? '-' : Number(v.toFixed(2)));
const fmt2 = (v) => (v == null ? '-' : v.toFixed(2));
const kFormatter = (val) => (Math.abs(val) >= 1000 ? `${val / 1000}K` : val);
const money = (v) => (v >= 1e8 ? `${(v / 1e8).toFixed(2)} 億` : `${Math.round(v / 1e4)} 萬`);

// 報價摘要列：一律用日 K 計算，看 60 分 K 時另外抓日 K
function loadQuoteBar(code, chip) {
    fetch(getDataUrl(code, '1d'), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((daily) => { if (daily) renderQuoteBar(daily, chip); })
        .catch(() => {});  // 摘要列抓不到時不影響 K 線
}

// 盤後籌碼（fetch_market.py 輸出的 data/chip）；還沒有籌碼檔時回傳 null，不影響 K 線
function loadChip(code) {
    return fetch(`./data/chip/${code}.json`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
}

function renderQuoteBar(daily, chip) {
    if (daily.code !== currentStockCode) return;  // 快速切換股票時，忽略較晚回來的舊資料
    const q = calcQuoteSummary(daily, EX_RIGHTS[daily.code] || []);
    const colorOf = (v) => (q.base == null || v === q.base ? '#e1e1e6' : v > q.base ? UP_COLOR : DOWN_COLOR);
    const sign = q.change > 0 ? '+' : '';
    const stat = (label, value, color = '#e1e1e6') =>
        `<div class="quote-stat"><span>${label}</span><b style="color:${color}">${value}</b></div>`;
    document.getElementById('quote-bar').innerHTML = `
        <div class="quote-price" style="color:${colorOf(q.close)}">
            ${q.close}
            ${q.change == null ? '' : `<small>${sign}${q.change.toFixed(2)} (${sign}${q.changePct.toFixed(2)}%)</small>`}
        </div>
        <div class="quote-stats">
            ${stat('日期', q.label)}
            ${stat('開盤', q.open, colorOf(q.open))}
            ${stat('最高', q.high, colorOf(q.high))}
            ${stat('最低', q.low, colorOf(q.low))}
            ${stat(q.isExDate ? '參考價' : '昨收', q.base ?? '-')}
            ${stat('成交量', q.volume == null ? '-' : `${q.volume.toLocaleString()} 張`)}
            ${stat('52 週高', q.high52)}
            ${stat('52 週低', q.low52)}
            ${stat('距 52 週高', `${q.fromHigh52Pct.toFixed(2)}%`)}
            ${foreignStat(calcInstiStreak(chip, 'foreign'), daily, stat)}
            ${valuationStats(calcValuation(chip), daily, stat)}
        </div>`;
}

// 盤後資料晚上才公布，資料日期落後於最新 K 棒時在標籤註明日期（如「外資 12/10」）
function chipLabel(name, date, daily) {
    const lastDate = daily.date ? daily.date[daily.date.length - 1] : null;
    return date === lastDate ? name : `${name} ${date.slice(5).replace('-', '/')}`;
}

// 外資連買 / 連賣
function foreignStat(s, daily, stat) {
    if (!s) return '';
    const label = chipLabel('外資', s.date, daily);
    if (!s.dir) return stat(label, s.net == null ? '-' : '持平');
    return stat(label, `${s.dir > 0 ? '連買' : '連賣'} ${s.days} 日`, s.dir > 0 ? UP_COLOR : DOWN_COLOR);
}

// 本益比 / 殖利率 / 淨值比（證交所 / 櫃買每日公布）；虧損公司無本益比顯示「-」
function valuationStats(v, daily, stat) {
    if (!v) return '';
    return stat(chipLabel('本益比', v.date, daily), v.pe ?? '-')
        + stat(chipLabel('殖利率', v.date, daily), v.yield == null ? '-' : `${v.yield}%`)
        + stat(chipLabel('淨值比', v.date, daily), v.pb ?? '-');
}

// 副圖：回傳軸名稱、series 與提示框文字
function buildSubChart(type, data, xi, yi) {
    const line = (name, values, color, extra = {}) => ({
        name, type: 'line', xAxisIndex: xi, yAxisIndex: yi, symbol: 'none',
        data: values.map(round2), lineStyle: { width: 1.2, color }, itemStyle: { color }, ...extra
    });
    const guides = (a, b) => ({
        markLine: {
            silent: true, symbol: 'none', label: { show: false },
            lineStyle: { color: '#444', type: 'dashed' }, data: [{ yAxis: a }, { yAxis: b }]
        }
    });

    if (type === 'kd') {
        const { K, D } = calcKD(data.high, data.low, data.close);
        return {
            name: 'KD(9)', min: 0, max: 100,
            series: [line('K', K, '#f5d76e', guides(20, 80)), line('D', D, '#c084fc')],
            tooltip: (i) => `K ${fmt2(K[i])}　D ${fmt2(D[i])}`
        };
    }
    if (type === 'macd') {
        const { dif, dea, osc } = calcMACD(data.close);
        return {
            name: 'MACD',
            series: [
                {
                    name: 'OSC', type: 'bar', xAxisIndex: xi, yAxisIndex: yi,
                    data: osc.map((v) => ({ value: round2(v), itemStyle: { color: v >= 0 ? UP_COLOR : DOWN_COLOR } }))
                },
                line('DIF', dif, '#f5d76e'),
                line('DEA', dea, '#38bdf8')
            ],
            tooltip: (i) => `DIF ${fmt2(dif[i])}　DEA ${fmt2(dea[i])}　OSC ${fmt2(osc[i])}`
        };
    }
    if (type === 'rsi') {
        const rsi6 = calcRSI(data.close, 6);
        const rsi12 = calcRSI(data.close, 12);
        return {
            name: 'RSI', min: 0, max: 100,
            series: [line('RSI6', rsi6, '#f5d76e', guides(30, 70)), line('RSI12', rsi12, '#c084fc')],
            tooltip: (i) => `RSI6 ${fmt2(rsi6[i])}　RSI12 ${fmt2(rsi12[i])}`
        };
    }
    if (type === 'insti') {
        // 三色堆疊：買超往上、賣超往下各自堆疊
        const values = (key) => data[key] || [];
        const hasInsti = INSTI_SERIES.some((s) => values(s.key).some((v) => v != null));
        const signed = (v) => (v == null ? '-' : `${v > 0 ? '+' : ''}${v.toLocaleString()}`);
        return {
            name: data.timeframe === '60m' ? '法人(僅日K以上)' : hasInsti ? '法人(張)' : '法人(尚無資料)',
            series: INSTI_SERIES.map((s) => ({
                name: s.name, type: 'bar', stack: 'insti', xAxisIndex: xi, yAxisIndex: yi,
                data: values(s.key), itemStyle: { color: s.color }
            })),
            tooltip: (i) => (INSTI_SERIES.every((s) => values(s.key)[i] == null) ? '法人 無資料'
                : INSTI_SERIES.map((s) => `<span style="color:${s.color}">${s.name}</span> ${signed(values(s.key)[i])}`).join('　') + ' 張')
        };
    }
    if (type === 'margin') {
        // 融資 / 融券餘額（張）用左軸；券資比（%）尺度不同，用右軸
        const margin = data.margin || [];
        const short = data.short || [];
        const ratio = margin.map((m, i) => (m && short[i] != null ? (short[i] / m) * 100 : null));
        const has = margin.some((v) => v != null);
        const lots = (v) => (v == null ? '-' : v.toLocaleString());
        return {
            name: data.timeframe === '60m' ? '融資券(僅日K以上)' : has ? '融資券(張)' : '融資券(尚無資料)',
            rightAxis: '券資比(%)',
            series: [
                line('融資', margin, MARGIN_COLOR),
                line('融券', short, SHORT_COLOR),
                line('券資比', ratio, RATIO_COLOR, { yAxisIndex: yi + 1, lineStyle: { width: 1.2, color: RATIO_COLOR, type: 'dashed' } })
            ],
            tooltip: (i) => (margin[i] == null ? '融資券 無資料'
                : `<span style="color:${MARGIN_COLOR}">融資</span> ${lots(margin[i])}　<span style="color:${SHORT_COLOR}">融券</span> ${lots(short[i])} 張　`
                + `<span style="color:${RATIO_COLOR}">券資比</span> ${fmt2(ratio[i])}%`)
        };
    }
    // 成交量：舊格式資料檔沒有 volume，等完整重建補齊
    const volume = Array.isArray(data.volume) ? data.volume : [];
    const hasVolume = volume.some((v) => v != null);
    // 均量線（沿用 MA5 / MA20 的顏色）：窗內有缺值就不畫
    const volumeMA = hasVolume ? MA_LINES.filter((m) => m.period === 5 || m.period === 20).map((m) => ({
        name: `均量${m.period}`, color: m.color,
        values: calcMA(volume.map((v) => v ?? NaN), m.period).map((v) => (Number.isNaN(v) ? null : v))
    })) : [];
    return {
        name: hasVolume ? '成交量(張)' : '成交量(尚無資料)',
        series: [{
            name: '成交量', type: 'bar', xAxisIndex: xi, yAxisIndex: yi,
            data: volume.map((v, i) => ({
                value: v, itemStyle: { color: data.close[i] >= data.open[i] ? UP_COLOR : DOWN_COLOR }
            }))
        }, ...volumeMA.map((m) => line(m.name, m.values, m.color, { lineStyle: { width: 1, color: m.color } }))],
        tooltip: (i) => (volume[i] == null ? '成交量 -' : `成交量 ${volume[i].toLocaleString()} 張`)
            + volumeMA.map((m) => `　<span style="color:${m.color}">${m.name} ${m.values[i] == null ? '-' : Math.round(m.values[i]).toLocaleString()}</span>`).join('')
    };
}

function renderProfessionalChart(data, timeframeLabel) {
    const chartDom = document.getElementById('chart-container');
    if (chartPrefs.adjusted) data = adjustPrices(data, EX_RIGHTS[data.code] || []);
    const group = TIMEFRAMES[currentTimeframe].group;
    if (group) data = aggregateBars(data, group);  // 先還原再聚合

    if (!myChart) {
        myChart = echarts.init(chartDom);
        window.addEventListener('resize', () => {
            myChart && myChart.resize();
        });
    }

    const candlestickData = data.timeline.map((_, i) => [
        data.open[i],
        data.close[i],
        data.low[i],
        data.high[i]
    ]);

    const barData = data.force.map((val) => ({
        value: val,
        itemStyle: {
            color: val >= 0 ? UP_COLOR : DOWN_COLOR,
            borderColor: val >= 0 ? UP_COLOR : DOWN_COLOR
        }
    }));

    const sar = calcParabolicSar(data.high, data.low);
    // 多頭（點在 K 棒下方）紅、空頭（點在上方）綠
    const sarData = sar.map((p) => (p ? {
        value: Number(p.value.toFixed(2)),
        itemStyle: { color: p.up ? UP_COLOR : DOWN_COLOR }
    } : '-'));

    const maLines = MA_LINES.filter((m) => chartPrefs[m.key])
        .map((m) => ({ ...m, values: calcMA(data.close, m.period) }));
    const boll = chartPrefs.boll ? calcBollinger(data.close) : null;
    const bollLines = boll ? [['上軌', boll.upper], ['中軌', boll.mid], ['下軌', boll.lower]] : [];
    // 副圖依序放在第 3 格之後；有右軸（融資券的券資比）的多佔一個 y 軸
    let nextY = 2;
    const subs = chartPrefs.subs.map((type, k) => {
        const sub = buildSubChart(type, data, 2 + k, nextY);
        nextY += sub.rightAxis ? 2 : 1;
        return sub;
    });

    // 各格固定像素高度、由下往上排，主圖佔剩下的高度；副圖越多整張圖越高，頁面改為捲動
    const PANE_GAP = 28;
    const panes = [{ height: 80 }, ...subs.map(() => ({ height: 90 }))];
    let bottom = 56;  // 最下面一格留給時間刻度與縮放條
    for (let k = panes.length - 1; k >= 0; k--) {
        panes[k].bottom = bottom;
        bottom += panes[k].height + PANE_GAP;
    }
    chartDom.style.minHeight = `${640 + Math.max(0, subs.length - 1) * (90 + PANE_GAP)}px`;
    myChart.resize();
    const xIndexes = panes.map((_, k) => k + 1).concat(0);

    // 畫線以 K 棒的日期 + 時間標籤定位，資料更新、K 棒位置移動後仍對得到
    drawKeys = data.timeline.map((t, i) => `${data.date ? data.date[i] : ''} ${t}`);

    const isDaily = data.timeframe === '1d' || currentTimeframe === '1d';
    const signals = findSignals(data, sar, isDaily ? BIG_BUY_DIFF_PCT.daily : BIG_BUY_DIFF_PCT.hourly);

    // 大盤疊圖：上櫃股比櫃買指數、其餘比加權指數；基準先取第一根，縮放後由 rebaseMarketOverlay 改成畫面最左一根
    const index = MARKET[data.exchange === 'OTC' ? 'OTC' : 'TSE'];
    const indexBars = index && index[TIMEFRAMES[currentTimeframe].path];
    marketOverlay = chartPrefs.market && indexBars ? {
        name: index.name,
        close: data.close,
        index: alignIndex(data, group ? aggregateBars(indexBars, group) : indexBars)
    } : null;
    if (marketOverlay) Object.assign(marketOverlay, rebaseIndex(data.close, marketOverlay.index, 0));

    // 三格共用的時間軸，只有最下面一格顯示刻度文字
    const categoryAxis = (gridIndex, showLabel) => ({
        type: 'category',
        data: data.timeline,
        gridIndex,
        scale: true,
        boundaryGap: true,
        axisLine: { lineStyle: { color: '#3a3a42' } },
        axisLabel: showLabel ? {
            show: true,
            interval: isDaily ? 'auto' : 0,
            formatter: function (value) {
                if (isDaily) return value;
                return value && value.includes('09:00') ? value.split(' ')[0] : '';
            },
            color: '#888',
            fontSize: 11
        } : { show: false },
        axisTick: showLabel ? {
            show: true,
            interval: function (_, value) {
                return isDaily || (value && value.includes('09:00'));
            },
            lineStyle: { color: '#4a4a55' }
        } : { show: false }
    });

    const tooltipFormatter = (params) => {
        const i = params[0].dataIndex;
        const close = data.close[i];
        const prev = i > 0 ? data.close[i - 1] : null;
        const rows = [
            `<b>${data.timeline[i]}</b>`,
            `開 ${data.open[i]}　高 ${data.high[i]}　低 ${data.low[i]}　收 ${close}`
        ];
        if (prev) {
            const change = close - prev;
            const sign = change > 0 ? '+' : '';
            const color = change > 0 ? UP_COLOR : change < 0 ? DOWN_COLOR : '#ccc';
            rows.push(`漲跌 <span style="color:${color}">${sign}${change.toFixed(2)} (${sign}${((change / prev) * 100).toFixed(2)}%)</span>`);
        }
        if (chartPrefs.sar && sar[i]) {
            rows.push(`SAR ${sar[i].value.toFixed(2)}（${sar[i].up ? '多' : '空'}）`);
        }
        if (chartPrefs.signals) {
            const tags = [];
            if (signals[i].flip) tags.push(signals[i].flip === 'up' ? 'SAR 翻多' : 'SAR 翻空');
            if (signals[i].bigBuy) tags.push('大戶大買');
            if (tags.length) rows.push(`訊號 <span style="color:${SIGNAL_COLOR}">${tags.join('、')}</span>`);
        }
        if (maLines.length) {
            rows.push(maLines.map((m) => `<span style="color:${m.color}">${m.name} ${fmt2(m.values[i])}</span>`).join('　'));
        }
        if (boll && boll.mid[i] != null) {
            rows.push(`<span style="color:${BOLL_COLOR}">布林 上 ${fmt2(boll.upper[i])}　中 ${fmt2(boll.mid[i])}　下 ${fmt2(boll.lower[i])}</span>`);
        }
        const mo = marketOverlay;
        if (mo && mo.base != null && mo.index[i] != null) {
            const pct = (v) => `<span style="color:${v > 0 ? UP_COLOR : v < 0 ? DOWN_COLOR : '#ccc'}">${v > 0 ? '+' : ''}${v.toFixed(2)}%</span>`;
            rows.push(`<span style="color:${MARKET_COLOR}">${mo.name} ${mo.index[i].toFixed(2)}</span>　自 ${data.timeline[mo.base]} 起：大盤 ${pct((mo.index[i] / mo.index[mo.base] - 1) * 100)}　個股 ${pct((close / data.close[mo.base] - 1) * 100)}`);
        }
        const buy = data.big_buy && data.big_buy[i];
        const sell = data.big_sell && data.big_sell[i];
        if (buy != null && sell != null) {
            rows.push(`大戶買進 <span style="color:${UP_COLOR}">${money(buy)}</span>　賣出 <span style="color:${DOWN_COLOR}">${money(sell)}</span>`);
        }
        rows.push(data.force[i] == null ? '大戶力道 無資料' : `大戶淨力道 ${data.force[i].toLocaleString()} 張`);
        subs.forEach((sub) => rows.push(sub.tooltip(i)));
        return rows.join('<br/>');
    };

    const option = {
        animation: false,
        backgroundColor: '#12121a',
        tooltip: {
            trigger: 'axis',
            confine: true,
            axisPointer: { type: 'cross', lineStyle: { color: '#888', width: 1, type: 'dashed' } },
            backgroundColor: 'rgba(30, 30, 40, 0.92)',
            borderColor: '#444',
            textStyle: { color: '#fff', fontSize: 12 },
            formatter: tooltipFormatter
        },
        axisPointer: {
            link: [{ xAxisIndex: 'all' }]
        },
        grid: [
            { left: '5%', right: '5%', top: 24, bottom },
            ...panes.map((p) => ({ left: '5%', right: '5%', bottom: p.bottom, height: p.height }))
        ],
        dataZoom: [
            { type: 'inside', xAxisIndex: xIndexes, start: 0, end: 100 },
            { type: 'slider', xAxisIndex: xIndexes, bottom: 8, height: 18, borderColor: '#2d2d3d', fillerColor: 'rgba(59, 130, 246, 0.18)', textStyle: { color: '#8a8a9e' } }
        ],
        xAxis: [categoryAxis(0, false), ...panes.map((_, k) => categoryAxis(k + 1, k === panes.length - 1))],
        yAxis: [
            {
                type: chartPrefs.log ? 'log' : 'value',
                scale: true,
                // 對數軸預設取到 10 的次方，K 線會縮成一小條，改成貼著資料範圍
                ...(chartPrefs.log ? { min: (v) => v.min * 0.97, max: (v) => v.max * 1.03 } : {}),
                gridIndex: 0,
                axisPointer: { label: { precision: 2 } },
                axisLabel: { color: '#aaa', ...(chartPrefs.log ? { formatter: (v) => Math.round(v) } : {}) },
                splitLine: { lineStyle: { color: '#222' } },
                splitArea: { show: true, areaStyle: { color: ['#14141e', '#12121a'] } }
            },
            {
                type: 'value',
                gridIndex: 1,
                name: '大戶力道(張)',
                splitNumber: 2,
                nameTextStyle: { color: '#aaa', align: 'left' },
                axisLabel: { color: '#aaa', formatter: kFormatter },
                splitLine: { lineStyle: { color: '#222' } }
            },
            ...subs.flatMap((sub, k) => [
                {
                    type: 'value',
                    gridIndex: 2 + k,
                    name: sub.name,
                    min: sub.min,
                    max: sub.max,
                    scale: sub.min == null,
                    splitNumber: 2,
                    nameTextStyle: { color: '#aaa', align: 'left' },
                    axisLabel: { color: '#aaa', formatter: kFormatter },
                    splitLine: { lineStyle: { color: '#222' } }
                },
                ...(sub.rightAxis ? [{
                    type: 'value',
                    gridIndex: 2 + k,
                    position: 'right',
                    name: sub.rightAxis,
                    scale: true,
                    splitNumber: 2,
                    nameTextStyle: { color: '#aaa', align: 'right' },
                    axisLabel: { color: '#aaa' },
                    splitLine: { show: false }
                }] : [])
            ])
        ],
        series: [
            {
                name: timeframeLabel,
                type: 'candlestick',
                xAxisIndex: 0,
                yAxisIndex: 0,
                data: candlestickData,
                itemStyle: {
                    color: UP_COLOR,
                    color0: DOWN_COLOR,
                    borderColor: UP_COLOR,
                    borderColor0: DOWN_COLOR
                },
                markPoint: chartPrefs.signals ? {
                    silent: true,
                    tooltip: { show: false },
                    data: buildSignalMarks(data, signals)
                } : undefined
            },
            ...maLines.map((m) => ({
                name: m.name,
                type: 'line',
                xAxisIndex: 0,
                yAxisIndex: 0,
                symbol: 'none',
                data: m.values.map(round2),
                lineStyle: { width: 1, color: m.color },
                itemStyle: { color: m.color }
            })),
            ...bollLines.map(([name, values]) => ({
                name: `布林${name}`,
                type: 'line',
                xAxisIndex: 0,
                yAxisIndex: 0,
                symbol: 'none',
                data: values.map(round2),
                lineStyle: { width: 1, color: BOLL_COLOR, type: name === '中軌' ? 'dashed' : 'solid' },
                itemStyle: { color: BOLL_COLOR }
            })),
            ...(marketOverlay ? [{
                id: 'market',
                name: marketOverlay.name,
                type: 'line',
                xAxisIndex: 0,
                yAxisIndex: 0,
                symbol: 'none',
                connectNulls: true,
                data: marketOverlay.values.map(round2),
                lineStyle: { width: 1.5, color: MARKET_COLOR },
                itemStyle: { color: MARKET_COLOR }
            }] : []),
            // 持股成本線（成交均價，未含手續費）：用整條等值的線而非 markLine，價格軸才會把成本納入範圍
            ...(holdings[data.code] ? [{
                name: '成本',
                type: 'line',
                xAxisIndex: 0,
                yAxisIndex: 0,
                symbol: 'none',
                silent: true,
                data: data.timeline.map(() => holdings[data.code].cost),
                lineStyle: { width: 1, type: 'dashed', color: COST_LINE_COLOR },
                itemStyle: { color: COST_LINE_COLOR },
                endLabel: { show: true, align: 'right', offset: [0, -8], color: COST_LINE_COLOR, formatter: `成本 ${holdings[data.code].cost}` }
            }] : []),
            ...buildDrawingSeries(data.code, data.timeline.length),
            ...(chartPrefs.sar ? [{
                name: 'SAR',
                type: 'scatter',
                xAxisIndex: 0,
                yAxisIndex: 0,
                symbolSize: 4,
                itemStyle: { color: SAR_COLOR },
                data: sarData
            }] : []),
            {
                name: '大戶淨買賣力道',
                type: 'bar',
                xAxisIndex: 1,
                yAxisIndex: 1,
                data: barData
            },
            ...subs.flatMap((sub) => sub.series)
        ]
    };

    myChart.setOption(option, true);
    myChart.off('datazoom', rebaseMarketOverlay);
    myChart.on('datazoom', rebaseMarketOverlay);
    myChart.getZr().off('click', onDrawClick);
    myChart.getZr().on('click', onDrawClick);
}

// 畫線工具：趨勢線（點兩下）、水平線、文字註記，只存在瀏覽器 localStorage（drawings），不寫進 repo
// 水平線只看價格，各週期都顯示；趨勢線與文字以 K 棒定位，只在畫的那個週期顯示，K 棒超出資料範圍時不畫
const DRAWINGS_KEY = 'drawings';
const DRAW_COLOR = '#f472b6';
const DRAW_HINTS = { trend: '點第一點', hline: '點一下放水平線', text: '點一下放文字' };
let drawings = loadDrawings();  // {代號: [{type, tf, points: [[K 棒 key, 價格], ...], text}]}
let drawTool = null;  // 'trend' | 'hline' | 'text'
let drawPending = null;  // 趨勢線已點的第一點 {code, tf, point}
let drawKeys = [];  // 目前 K 線圖每根 K 棒的 key

function loadDrawings() {
    try {
        const data = JSON.parse(localStorage.getItem(DRAWINGS_KEY));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (e) {
        return {};
    }
}

function saveDrawings() {
    try {
        localStorage.setItem(DRAWINGS_KEY, JSON.stringify(drawings));
    } catch (e) { /* 無痕或封鎖儲存時只在這次瀏覽有效 */ }
}

function visibleDrawings(code) {
    return (drawings[code] || []).filter((d) => d.type === 'hline' || d.tf === currentTimeframe);
}

function buildDrawingSeries(code, n) {
    const at = new Map(drawKeys.map((k, i) => [k, i]));
    const base = {
        name: '畫線', type: 'line', xAxisIndex: 0, yAxisIndex: 0, silent: true, symbol: 'none',
        lineStyle: { width: 1.5, color: DRAW_COLOR }, itemStyle: { color: DRAW_COLOR }
    };
    const marker = (i, price, text) => ({
        ...base, type: 'scatter', symbol: 'circle', symbolSize: 6, data: [[i, price]],
        label: { show: !!text, formatter: () => text, position: 'top', color: DRAW_COLOR, fontSize: 12 }  // 用函式，文字裡的 {a} 等不會被當成樣板
    });
    const items = visibleDrawings(code);
    if (drawPending && drawPending.code === code && drawPending.tf === currentTimeframe) {
        items.push({ type: 'pending', points: [drawPending.point] });
    }
    return items.flatMap((d) => {
        if (d.type === 'hline') {
            const price = d.points[0][1];
            return [{ ...base, data: Array(n).fill(price), endLabel: { show: true, align: 'right', offset: [0, -8], color: DRAW_COLOR, formatter: String(price) } }];
        }
        const pts = d.points.map(([key, price]) => [at.get(key), price]);
        if (pts.some(([i]) => i == null)) return [];
        if (d.type === 'trend') {
            const line = Array(n).fill(null);
            pts.forEach(([i, price]) => { line[i] = price; });
            return [{ ...base, symbol: 'circle', symbolSize: 5, connectNulls: true, data: line }];
        }
        return [marker(pts[0][0], pts[0][1], d.type === 'text' ? d.text : '')];
    });
}

function redrawKline() {
    if (currentView !== 'kline' || !lastChart) return;
    const zoom = (myChart.getOption().dataZoom || [])[0];
    renderProfessionalChart(lastChart.data, lastChart.label);
    if (zoom) myChart.dispatchAction({ type: 'dataZoom', start: zoom.start, end: zoom.end });
}

function setDrawTool(tool) {
    drawTool = tool;
    const hadPending = !!drawPending;
    drawPending = null;
    document.querySelectorAll('.indicator-chip[data-draw]').forEach((b) => b.classList.toggle('active', b.dataset.draw === tool));
    document.getElementById('draw-hint').textContent = tool ? `${DRAW_HINTS[tool]}（Esc 取消）` : '';
    document.getElementById('chart-container').classList.toggle('drawing', !!tool);
    if (hadPending) redrawKline();
}

function onDrawClick(event) {
    if (!drawTool || currentView !== 'kline' || !lastChart) return;
    const pos = [event.offsetX, event.offsetY];
    if (!myChart.containPixel({ gridIndex: 0 }, pos)) return;
    const [x, y] = myChart.convertFromPixel({ gridIndex: 0 }, pos);
    const key = drawKeys[Math.min(Math.max(Math.round(x), 0), drawKeys.length - 1)];
    const point = [key, Number(y.toFixed(2))];
    const code = lastChart.data.code;
    const tf = currentTimeframe;
    let item;
    if (drawTool === 'hline') {
        item = { type: 'hline', points: [[null, point[1]]] };
    } else if (drawTool === 'text') {
        const text = (prompt('註記文字') || '').trim();
        if (!text) return;
        item = { type: 'text', tf, points: [point], text };
    } else if (drawPending && drawPending.code === code && drawPending.tf === tf) {
        item = { type: 'trend', tf, points: [drawPending.point, point] };
    } else {
        drawPending = { code, tf, point };
        document.getElementById('draw-hint').textContent = '點第二點（Esc 取消）';
        redrawKline();
        return;
    }
    (drawings[code] = drawings[code] || []).push(item);
    saveDrawings();
    setDrawTool(null);
    redrawKline();
}

document.querySelectorAll('.indicator-chip[data-draw]').forEach((button) => {
    button.style.setProperty('--dot', DRAW_COLOR);
    button.addEventListener('click', () => setDrawTool(drawTool === button.dataset.draw ? null : button.dataset.draw));
});

document.getElementById('draw-undo').style.setProperty('--dot', '#94a3b8');
document.getElementById('draw-undo').addEventListener('click', () => {
    const list = drawings[currentStockCode] || [];
    const last = visibleDrawings(currentStockCode).pop();
    if (!last) return;
    list.splice(list.lastIndexOf(last), 1);
    saveDrawings();
    redrawKline();
});

document.getElementById('draw-clear').style.setProperty('--dot', '#94a3b8');
document.getElementById('draw-clear').addEventListener('click', () => {
    if (!(drawings[currentStockCode] || []).length) return;
    if (!confirm(`清除 ${currentStockCode} 在所有週期的畫線？`)) return;
    delete drawings[currentStockCode];
    saveDrawings();
    redrawKline();
});

// 鍵盤快捷鍵：↑↓ 依側邊欄順序換股（K 線、基本面、報告分頁）、1～4 切換週期（K 線分頁）、Esc 取消畫線
const TIMEFRAME_KEYS = Object.keys(TIMEFRAMES);  // 60m / 1d / 1w / 1mo，與週期按鈕順序相同
document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || editing) return;
    if (event.target.closest && event.target.closest('input, textarea, select, [contenteditable]')) return;
    if (event.key === 'Escape' && drawTool) {
        setDrawTool(null);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && ['kline', 'fundamental', 'notes'].includes(currentView)) {
        const items = [...document.querySelectorAll('#stock-list .stock-item')];
        if (!items.length) return;
        event.preventDefault();
        const i = items.findIndex((el) => el.dataset.code === currentStockCode);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = items[i < 0 ? 0 : (i + step + items.length) % items.length];
        switchStock(next.dataset.code);
        next.scrollIntoView({ block: 'nearest' });
    } else if (currentView === 'kline' && TIMEFRAME_KEYS[Number(event.key) - 1]) {
        switchTimeframe(TIMEFRAME_KEYS[Number(event.key) - 1]);
    }
});

// 縮放後以畫面最左一根為基準重算大盤疊圖，比較的是畫面區間內的相對強弱
function rebaseMarketOverlay() {
    if (!marketOverlay || currentView !== 'kline') return;
    const zoom = (myChart.getOption().dataZoom || [])[0];
    const start = zoom && zoom.startValue != null ? zoom.startValue : 0;
    Object.assign(marketOverlay, rebaseIndex(marketOverlay.close, marketOverlay.index, start));
    myChart.setOption({ series: [{ id: 'market', data: marketOverlay.values.map(round2) }] });
}

function init() {
    const urlParams = new URLSearchParams(window.location.search);
    const urlCode = urlParams.get('code');
    // 網址指定的股票在別組時切到那組，否則用上次選的組
    let saved = null;
    try {
        saved = localStorage.getItem(GROUP_KEY);
    } catch (e) { /* 無痕或封鎖儲存時用第一組 */ }
    const owner = GROUPS.findIndex((g) => g.codes.includes(urlCode));
    const savedIndex = GROUPS.findIndex((g) => g.name === saved);
    selectGroup(owner >= 0 ? owner : Math.max(savedIndex, 0));
    currentStockCode = owner >= 0 ? urlCode : (STOCK_CODES[0] || allCodes()[0]);
    currentTimeframe = urlParams.get('timeframe') || '60m';
    if (!TIMEFRAMES[currentTimeframe]) {
        currentTimeframe = '60m';
    }

    window.history.replaceState(
        { code: currentStockCode, timeframe: currentTimeframe },
        '',
        window.location.href
    );

    buildStockList();
    updateTimeframeButtons();
    loadStockData();
}

let marketReady = loadMarket();

// 沒有除權息資料時「還原」不做調整，不影響其他功能
const exRightsReady = fetch('./data/ex_rights.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d) EX_RIGHTS = d.events; })
    .catch(() => {});

// 沒有休市日檔時只跳過週末，不影響其他功能
const holidaysReady = fetch('./data/holidays.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d) HOLIDAYS = new Set(d); })
    .catch(() => {});

fetch('./data/stocks.json', { cache: 'no-store' })
    .then((r) => {
        if (!r.ok) throw new Error('找不到 data/stocks.json，請先執行 gen_data.py。');
        return r.json();
    })
    .then((data) => {
        // 舊版 stocks.json 是純陣列（排程重新產生前），視為單一組
        const stocks = Array.isArray(data) ? data : data.stocks;
        GROUPS = Array.isArray(data) ? normalizeGroups(stocks.map((s) => s.code)) : data.groups;
        stocks.forEach((s) => {
            STOCK_NAMES[s.code] = s.name || s.code;
            if (s.close != null) STOCK_QUOTES[s.code] = { close: s.close, change_pct: s.change_pct };
        });
        if (!stocks.length) throw new Error('股票清單是空的，請在 watchlist.json 加入股票。');
        return Promise.all([exRightsReady, holidaysReady]).then(init);
    })
    .catch((err) => {
        const errorEl = document.getElementById('error-msg');
        errorEl.innerText = `載入失敗：${err.message}`;
        errorEl.style.display = 'block';
    });
