// 技術指標與訊號計算（純計算，不碰畫面）；backtest.py 的 sar_trend 與這裡的 calcParabolicSar 須保持一致

// 拋物線轉向指標 (Parabolic SAR, Wilder)：回傳每根 K 棒的 SAR 值與多空方向
function calcParabolicSar(high, low, step = 0.02, maxAf = 0.2) {
    const n = high.length;
    const result = new Array(n).fill(null);
    if (n < 2) return result;

    let up = high[1] + low[1] >= high[0] + low[0];
    let sar = up ? low[0] : high[0];
    let ep = up ? high[0] : low[0];
    let af = step;

    for (let i = 1; i < n; i++) {
        sar += af * (ep - sar);
        const prev2 = Math.max(i - 2, 0);
        if (up) {
            sar = Math.min(sar, low[i - 1], low[prev2]);
            if (low[i] < sar) {
                up = false; sar = Math.max(ep, high[i]); ep = low[i]; af = step;
            } else if (high[i] > ep) {
                ep = high[i]; af = Math.min(af + step, maxAf);
            }
        } else {
            sar = Math.max(sar, high[i - 1], high[prev2]);
            if (high[i] > sar) {
                up = true; sar = Math.min(ep, low[i]); ep = high[i]; af = step;
            } else if (low[i] < ep) {
                ep = low[i]; af = Math.min(af + step, maxAf);
            }
        }
        result[i] = { value: sar, up };
    }
    return result;
}

// 每根 K 棒的訊號：flip 為 SAR 由空翻多 'up' / 由多翻空 'down'，bigBuy 為大戶差比達門檻
function findSignals(data, sar, thresholdPct) {
    return data.timeline.map((_, i) => {
        const flip = sar[i] && sar[i - 1] && sar[i].up !== sar[i - 1].up
            ? (sar[i].up ? 'up' : 'down') : null;
        const buy = data.big_buy && data.big_buy[i];
        const sell = data.big_sell && data.big_sell[i];
        const turnover = data.turnover && data.turnover[i];
        const bigBuy = buy != null && sell != null && turnover > 0
            && ((buy - sell) / turnover) * 100 >= thresholdPct;
        return { flip, bigBuy };
    });
}

function calcMA(values, period) {
    let sum = 0;
    return values.map((v, i) => {
        sum += v;
        if (i >= period) sum -= values[i - period];
        return i >= period - 1 ? sum / period : null;
    });
}

// 布林通道：中軌 = MA(period)，上下軌 = 中軌 ± mult × 母體標準差
function calcBollinger(values, period = 20, mult = 2) {
    const mid = calcMA(values, period);
    const std = mid.map((m, i) => {
        if (m === null) return null;
        let sq = 0;
        for (let j = i - period + 1; j <= i; j++) sq += (values[j] - m) ** 2;
        return Math.sqrt(sq / period);
    });
    return {
        mid,
        upper: mid.map((m, i) => (m === null ? null : m + mult * std[i])),
        lower: mid.map((m, i) => (m === null ? null : m - mult * std[i]))
    };
}

function calcEMA(values, period) {
    const k = 2 / (period + 1);
    let ema = null;
    return values.map((v) => (ema = ema === null ? v : ema + k * (v - ema)));
}

// KD(9,3,3)：K、D 起始值 50
function calcKD(high, low, close, period = 9) {
    let k = 50, d = 50;
    const K = [], D = [];
    close.forEach((c, i) => {
        const from = Math.max(0, i - period + 1);
        const hh = Math.max(...high.slice(from, i + 1));
        const ll = Math.min(...low.slice(from, i + 1));
        const rsv = hh === ll ? k : ((c - ll) / (hh - ll)) * 100;
        k = (2 * k + rsv) / 3;
        d = (2 * d + k) / 3;
        K.push(k);
        D.push(d);
    });
    return { K, D };
}

// MACD(12,26,9)：OSC = DIF − DEA
function calcMACD(close, fast = 12, slow = 26, signal = 9) {
    const emaFast = calcEMA(close, fast);
    const emaSlow = calcEMA(close, slow);
    const dif = close.map((_, i) => emaFast[i] - emaSlow[i]);
    const dea = calcEMA(dif, signal);
    return { dif, dea, osc: dif.map((v, i) => v - dea[i]) };
}

// RSI（Wilder 平滑）
function calcRSI(close, period) {
    let gain = 0, loss = 0;
    return close.map((c, i) => {
        if (i === 0) return null;
        const change = c - close[i - 1];
        const g = Math.max(change, 0), l = Math.max(-change, 0);
        if (i <= period) {
            gain += g / period;
            loss += l / period;
            if (i < period) return null;
        } else {
            gain = (gain * (period - 1) + g) / period;
            loss = (loss * (period - 1) + l) / period;
        }
        return gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);
    });
}

// 還原權值：除權息日之前的 K 棒，開高低收乘上之後每次除權息的係數（參考價 ÷ 除權息前收盤價）
// events 為 [[除權息日 'YYYY-MM-DD', 係數], ...]；backtest.py 的還原方式與這裡相同
function adjustPrices(data, events) {
    if (!data.date || !events.length) return data;
    const mult = data.date.map((d) => events.reduce((m, [exDate, f]) => (d < exDate ? m * f : m), 1));
    const scale = (arr) => arr.map((v, i) => (v == null ? v : Math.round(v * mult[i] * 100) / 100));
    return { ...data, open: scale(data.open), high: scale(data.high), low: scale(data.low), close: scale(data.close) };
}

// 日 K 聚合成週 K（週一～週日為一週）/ 月 K：開取第一天、收取最後一天、高低取極值
// 成交量、大戶金額與法人買賣超加總，期間內有任何一天沒資料就記為 null（避免只算到部分天數）；融資券餘額取最後一天
// 須在 adjustPrices 之後呼叫：除權息日可能落在週 / 月中間
function aggregateBars(daily, unit) {
    const keyOf = (d) => {
        if (unit === 'month') return d.slice(0, 7);
        const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
        return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * 86400e3).toISOString().slice(0, 10);  // 該週週一
    };
    const groups = [];
    daily.date.forEach((d, i) => {
        const key = keyOf(d);
        if (!groups.length || groups[groups.length - 1].key !== key) groups.push({ key, idx: [] });
        groups[groups.length - 1].idx.push(i);
    });
    const sum = (arr) => (idx) => (!arr || idx.some((i) => arr[i] == null) ? null : idx.reduce((s, i) => s + arr[i], 0));
    const last = (arr) => (idx) => (arr ? arr[idx[idx.length - 1]] : null);  // 融資券餘額取期末
    const pick = (fn) => groups.map((g) => fn(g.idx));
    return {
        ...daily,
        timeline: groups.map((g) => (unit === 'month' ? g.key.replace('-', '/') : daily.date[g.idx[0]].replaceAll('-', '/'))),
        date: pick((idx) => daily.date[idx[0]]),
        open: pick((idx) => daily.open[idx[0]]),
        high: pick((idx) => Math.max(...idx.map((i) => daily.high[i]))),
        low: pick((idx) => Math.min(...idx.map((i) => daily.low[i]))),
        close: pick((idx) => daily.close[idx[idx.length - 1]]),
        volume: pick(sum(daily.volume)),
        force: pick(sum(daily.force)),
        big_buy: pick(sum(daily.big_buy)),
        big_sell: pick(sum(daily.big_sell)),
        turnover: pick(sum(daily.turnover)),
        foreign: pick(sum(daily.foreign)),
        trust: pick(sum(daily.trust)),
        dealer: pick(sum(daily.dealer)),
        margin: pick(last(daily.margin)),
        short: pick(last(daily.short))
    };
}

// 盤後籌碼（data/chip）依日期對到日 K：法人買賣超（insti）、融資券餘額（margin），單位皆為張
// 沒有籌碼檔或該日沒資料記為 null
function attachChip(daily, chip) {
    if (!daily.date || !chip) return daily;
    const out = { ...daily };
    [['insti', ['foreign', 'trust', 'dealer']], ['margin', ['margin', 'short']]].forEach(([name, keys]) => {
        const ds = chip[name];
        if (!ds) return;
        const at = new Map(ds.date.map((d, i) => [d, i]));
        keys.forEach((k) => { out[k] = daily.date.map((d) => (at.has(d) ? ds[k][at.get(d)] : null)); });
    });
    return out;
}

// 單一法人（who：foreign 外資 / trust 投信）連買 / 連賣：從最新一筆往前數同方向（買超 > 0、賣超 < 0）的天數，遇到 0 或無資料即中斷
function calcInstiStreak(chip, who) {
    const insti = chip && chip.insti;
    if (!insti || !insti.date.length) return null;
    const f = insti[who];
    const last = f.length - 1;
    const dir = Math.sign(f[last] || 0);
    let days = 0;
    for (let i = last; i >= 0 && dir && Math.sign(f[i] || 0) === dir; i--) days++;
    return { date: insti.date[last], dir, days, net: f[last] };
}

// 評價指標：最新一筆本益比 / 淨值比 / 殖利率；沒有籌碼檔或三者皆無（如 ETF）回傳 null
function calcValuation(chip) {
    const v = chip && chip.valuation;
    if (!v || !v.date.length) return null;
    const last = v.date.length - 1;
    const out = { date: v.date[last], pe: v.pe[last], pb: v.pb[last], yield: v.yield[last] };
    return out.pe == null && out.pb == null && out.yield == null ? null : out;
}

// 大盤指數收盤依 K 棒對齊（日期 + 時間標籤；週 / 月 K 兩邊以同樣方式聚合），沒有對應的 K 棒為 null
function alignIndex(bars, index) {
    const at = new Map(index.date.map((d, i) => [d + index.timeline[i], index.close[i]]));
    return bars.date.map((d, i) => at.get(d + bars.timeline[i]) ?? null);
}

// 指數換算成股價：以第 start 根起第一根兩者都有值的 K 棒為基準，index[i] ÷ index[基準] × close[基準]
function rebaseIndex(close, index, start) {
    let base = start;
    while (base < close.length && (close[base] == null || index[base] == null)) base++;
    if (base >= close.length) return { base: null, values: index.map(() => null) };
    return { base, values: index.map((v) => (v == null ? null : (v / index[base]) * close[base])) };
}

// 清單分頁一列（日 K 最後一根）：量比 = 今量 ÷ 前 5 日均量；大戶差比與籌碼輪動相同，近 5 日加總
// SAR 多空與當日訊號取最後一根；資料不足時為 null
function calcListRow(daily, bigBuyPct, days = 5) {
    const last = daily.close.length - 1;
    const vol = daily.volume || [];
    const prev = vol.slice(Math.max(0, last - days), last);
    const avg = prev.length === days && prev.every((v) => v != null) ? prev.reduce((s, v) => s + v, 0) / days : null;
    let buy = 0, sell = 0, turnover = 0;
    for (let i = Math.max(0, last - days + 1); i <= last; i++) {
        buy += (daily.big_buy && daily.big_buy[i]) || 0;
        sell += (daily.big_sell && daily.big_sell[i]) || 0;
        turnover += (daily.turnover && daily.turnover[i]) || 0;
    }
    const sar = calcParabolicSar(daily.high, daily.low);
    const signal = findSignals(daily, sar, bigBuyPct)[last];
    return {
        volume: vol[last] ?? null,
        volRatio: avg && vol[last] != null ? vol[last] / avg : null,
        diff5: buy + sell > 0 && turnover > 0 ? ((buy - sell) / turnover) * 100 : null,
        sarUp: sar[last] ? sar[last].up : null,
        flip: signal.flip,
        bigBuy: signal.bigBuy
    };
}

// 季報（data/fundamental 的 quarter）是當年累計值，轉成單季：Q1 即單季，其餘減去同年前一季累計
// 前一季沒資料時該季為 null；毛利率 / 營益率 = 單季毛利 / 營業利益 ÷ 單季營收（%），金融業等沒有營收時為 null
function calcQuarterly(q) {
    if (!q) return [];
    const at = new Map(q.period.map((p, i) => [p, i]));
    const single = (key, i) => {
        const p = q.period[i];
        const cur = q[key][i];
        if (cur == null || p.endsWith('Q1')) return cur;
        const j = at.get(`${p.slice(0, 4)}Q${Number(p.slice(-1)) - 1}`);
        return j == null || q[key][j] == null ? null : cur - q[key][j];
    };
    const ratio = (a, b) => (a == null || !b ? null : (a / b) * 100);
    return q.period.map((period, i) => {
        const revenue = single('revenue', i);
        return {
            period,
            eps: single('eps', i),
            gross: ratio(single('gross', i), revenue),
            operating: ratio(single('operating', i), revenue)
        };
    });
}

// 報價摘要：最新一根日 K 的行情與 52 週高低（原始價格）
// 除權息當天漲跌改與參考價比較（與官方漲跌幅、側邊清單相同）
function calcQuoteSummary(daily, events) {
    const last = daily.close.length - 1;
    const date = daily.date ? daily.date[last] : null;
    const exFactor = (events.find(([d]) => d === date) || [null, 1])[1];
    const prevClose = last > 0 ? daily.close[last - 1] : null;
    const base = prevClose == null ? null : Math.round(prevClose * exFactor * 100) / 100;  // 昨收或參考價
    let start = 0;  // 52 週：最後一根往前 364 天內
    if (date) {
        const cutoff = new Date(new Date(date) - 364 * 86400e3).toISOString().slice(0, 10);
        start = daily.date.findIndex((d) => d >= cutoff);
    }
    const close = daily.close[last];
    const high52 = Math.max(...daily.high.slice(start));
    return {
        label: daily.timeline[last],
        open: daily.open[last], high: daily.high[last], low: daily.low[last], close,
        volume: daily.volume ? daily.volume[last] : null,
        base, isExDate: exFactor !== 1,
        change: base == null ? null : close - base,
        changePct: base == null ? null : (close / base - 1) * 100,
        high52, low52: Math.min(...daily.low.slice(start)),
        fromHigh52Pct: (close / high52 - 1) * 100
    };
}

// 持股損益：手續費 0.1425%（無折扣，每筆最低 20 元，與回測同費率）、賣出證交稅股票 0.3% / ETF 0.1%
// 成本含買進手續費；未實現損益以現價賣出、扣手續費與證交稅計算；當日損益 = 股數 × 漲跌（相對昨收或參考價）
const TRADE_FEE_RATE = 0.001425;
const MIN_TRADE_FEE = 20;
function calcHolding(shares, cost, close, change, isEtf) {
    const floor = (v) => Math.floor(v + 1e-6);  // 避免 200000 × 0.001425 算成 284.999… 被捨去
    const fee = (amount) => Math.max(MIN_TRADE_FEE, floor(amount * TRADE_FEE_RATE));
    const costBasis = shares * cost + fee(shares * cost);
    if (close == null) return { costBasis, value: null, pnl: null, pnlPct: null, dayPnl: null };
    const value = shares * close;
    const pnl = value - fee(value) - floor(value * (isEtf ? 0.001 : 0.003)) - costBasis;
    return {
        costBasis, value, pnl, pnlPct: (pnl / costBasis) * 100,
        dayPnl: change == null ? null : shares * change
    };
}

// 自訂條件回測：每個條件的 test 回傳每根日 K 是否成立（true / false），資料不足以判斷時為 null
// 價格須先經 adjustPrices 還原，法人欄位來自 attachChip；label 之後依序接 params 的輸入欄，最後是 unit
const BT_WITHIN = { key: 'n', def: 1, options: [[1, '當天'], [3, '3 日內'], [5, '5 日內']] };
const btGt = (a, b) => a - b > 1e-6;  // calcMA 滑動加總有浮點誤差，均線剛好相等時不能算「大於」
const btAbove = (a, b) => a.map((v, i) => (v == null || b[i] == null ? null : btGt(v, b[i])));
// 由不成立轉為成立的那根（交叉、翻多），並看最近 n 根內有沒有發生
const btTurned = (state, n) => {
    const turn = state.map((v, i) => (v == null || i === 0 || state[i - 1] == null ? null : v && !state[i - 1]));
    return turn.map((v, i) => (v == null ? null : turn.slice(Math.max(0, i - n + 1), i + 1).some(Boolean)));
};
// 今日 ÷ 前 5 日平均（不含今日）
const btRatio5 = (arr) => arr.map((v, i) => {
    const prev = arr.slice(Math.max(0, i - 5), i);
    if (v == null || prev.length < 5 || prev.some((p) => p == null)) return null;
    return v / (prev.reduce((s, p) => s + p, 0) / 5);
});
const btOver = (arr, min) => arr.map((v) => (v == null ? null : v > min));
// 最近 n 日都是買超
const btStreak = (arr, n) => (arr || []).map((_, i) => {
    const w = arr.slice(Math.max(0, i - n + 1), i + 1);
    return w.length < n || w.some((v) => v == null) ? null : w.every((v) => v > 0);
});
const btSarUp = (d) => calcParabolicSar(d.high, d.low).map((s) => (s ? s.up : null));

const BT_CONDS = [
    ...[5, 10, 20, 60].map((n) => ({ key: `ma${n}`, group: '均線', label: `收盤 > MA${n}`, test: (d) => btAbove(d.close, calcMA(d.close, n)) })),
    {
        key: 'bull', group: '均線', label: '多頭排列', title: 'MA5 > MA10 > MA20 且收盤 > MA5',
        test: (d) => {
            const [m5, m10, m20] = [5, 10, 20].map((n) => calcMA(d.close, n));
            return m20.map((v, i) => (v == null ? null : btGt(m5[i], m10[i]) && btGt(m10[i], v) && btGt(d.close[i], m5[i])));
        }
    },
    { key: 'bollUp', group: '均線', label: '收盤 > 布林上軌', test: (d) => btAbove(d.close, calcBollinger(d.close).upper) },
    { key: 'bollLow', group: '均線', label: '收盤 < 布林下軌', test: (d) => btAbove(calcBollinger(d.close).lower, d.close) },
    {
        key: 'rsi', group: '指標', label: 'RSI',
        params: [
            { key: 'n', def: 6, options: [[6, '6 日'], [12, '12 日'], [14, '14 日']] },
            { key: 'op', def: '>', options: [['>', '>'], ['<', '<']] },
            { key: 'v', def: 80, min: 0, max: 100, step: 5 }
        ],
        test: (d, p) => calcRSI(d.close, p.n).map((v) => (v == null ? null : p.op === '>' ? v > p.v : v < p.v))
    },
    { key: 'kdGold', group: '指標', label: 'KD 黃金交叉', title: 'KD(9,3,3)：K 由下往上穿過 D', params: [BT_WITHIN], test: (d, p) => { const { K, D } = calcKD(d.high, d.low, d.close); return btTurned(btAbove(K, D), p.n); } },
    { key: 'macdGold', group: '指標', label: 'MACD 黃金交叉', title: 'MACD(12,26,9)：DIF 由下往上穿過 DEA', params: [BT_WITHIN], test: (d, p) => { const { dif, dea } = calcMACD(d.close); return btTurned(btAbove(dif, dea), p.n); } },
    { key: 'sarFlip', group: '指標', label: 'SAR 翻多', params: [BT_WITHIN], test: (d, p) => btTurned(btSarUp(d), p.n) },
    { key: 'sarUp', group: '指標', label: 'SAR 多頭中', test: (d) => btSarUp(d) },
    { key: 'volRatio', group: '量與籌碼', label: '量比 >', title: '成交量 ÷ 前 5 日均量', params: [{ key: 'v', def: 1.5, min: 0, step: 0.1 }], test: (d, p) => btOver(btRatio5(d.volume), p.v) },
    { key: 'foreign', group: '量與籌碼', label: '外資連買 ≥', unit: '日', params: [{ key: 'n', def: 3, min: 1, step: 1 }], test: (d, p) => btStreak(d.foreign, p.n) },
    { key: 'trust', group: '量與籌碼', label: '投信連買 ≥', unit: '日', params: [{ key: 'n', def: 3, min: 1, step: 1 }], test: (d, p) => btStreak(d.trust, p.n) },
    // 以下只有逐筆資料期間（近 60 天）才有；大戶差比也要求前 5 日有資料，期間才與 backtest.py 的籌碼訊號相同
    { key: 'turnoverRatio', group: '量與籌碼', label: '主動單量比 >', title: '主動單成交額 ÷ 前 5 日平均，只有近兩個月資料', params: [{ key: 'v', def: 1.5, min: 0, step: 0.1 }], test: (d, p) => btOver(btRatio5(d.turnover), p.v) },
    {
        key: 'big', group: '量與籌碼', label: '大戶差比 >', unit: '%', title: '（大戶買 − 大戶賣）÷ 主動單成交額，只有近兩個月資料',
        params: [{ key: 'v', def: 20, min: -100, max: 100, step: 5 }],
        test: (d, p) => btRatio5(d.turnover).map((r, i) => (r == null || !d.turnover[i] ? null : ((d.big_buy[i] - d.big_sell[i]) / d.turnover[i]) * 100 > p.v))
    }
];

// trades 為 [{date, ret, excess}]；halves 為 split 之前 / 當天起的結果，欄位與 backtest.py 的 summarize 相同
function summarizeReturns(trades, split) {
    if (!trades.length) return null;
    const sorted = trades.map((t) => t.ret).sort((a, b) => a - b);
    const n = sorted.length;
    const sum = (arr) => arr.reduce((s, v) => s + v, 0);
    const wins = sorted.filter((v) => v > 0);
    const loss = -sum(sorted.filter((v) => v <= 0));
    const avg = (arr, key) => (sum(arr.map((t) => t[key])) / arr.length) * 100;
    return {
        count: n,
        win_rate: (wins.length / n) * 100,
        avg: (sum(sorted) / n) * 100,
        median: ((sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2) * 100,
        pf: loss > 0 ? sum(wins) / loss : null,
        excess: avg(trades, 'excess'),
        halves: [trades.filter((t) => t.date < split), trades.filter((t) => t.date >= split)]
            .map((h) => (h.length ? { count: h.length, avg: avg(h, 'ret'), excess: avg(h, 'excess') } : null))
    };
}

// 規則與 backtest.py 相同：第 i 根收盤後全部條件成立，下一根開盤進場，持有 hold 日後收盤出場，扣手續費與證交稅
// 基準是同一批股票、所有條件都有資料可判斷的日子全部進場，與訊號同期間比較
// 同日對照（excess）= 報酬 − 同一天基準的平均報酬；前後期以基準交易日的中點（split）分界
// stocks 為 [{code, name, d（還原後日 K）}]，conds 為 [{cond, params}]；最後一根還沒出場的訊號 ret 為 null
const BT_COST = TRADE_FEE_RATE * 2 + 0.003;
function runBacktest(stocks, conds, hold) {
    const base = [];
    const signals = [];
    const byDate = new Map();  // 日期 → 當天基準的報酬
    const noData = [];  // 最新一根缺資料、無法判斷的股票（如法人買賣超晚上才公布）
    stocks.forEach(({ code, name, d }) => {
        const n = d.close.length;
        const ma20 = calcMA(d.close, 20);
        const checks = conds.map(({ cond, params }) => cond.test(d, params));
        for (let i = 0; i < n; i++) {
            if (ma20[i] == null || checks.some((c) => c[i] == null)) {
                if (i === n - 1) noData.push(code);
                continue;
            }
            const done = i + hold < n;
            const ret = done ? d.close[i + hold] / d.open[i + 1] - 1 - BT_COST : null;
            if (!byDate.has(d.date[i])) byDate.set(d.date[i], []);
            if (done) {
                base.push({ date: d.date[i], ret });
                byDate.get(d.date[i]).push(ret);
            }
            if (!checks.every((c) => c[i])) continue;
            signals.push({
                code, name, date: d.date[i], isLast: i === n - 1, ret,
                entry: i + 1 < n ? d.open[i + 1] : null,
                exitDate: done ? d.date[i + hold] : null,
                exit: done ? d.close[i + hold] : null
            });
        }
    });
    const dates = [...byDate.keys()].sort();
    const split = dates[dates.length >> 1];
    const dayAvg = new Map([...byDate].map(([date, rets]) => [date, rets.reduce((s, v) => s + v, 0) / rets.length]));
    const withExcess = (t) => ({ ...t, excess: t.ret - dayAvg.get(t.date) });
    return {
        base: summarizeReturns(base.map(withExcess), split),
        result: summarizeReturns(signals.filter((s) => s.ret != null).map(withExcess), split),
        signals, noData, split
    };
}
