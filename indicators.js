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
