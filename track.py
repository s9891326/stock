"""模擬追蹤：固定一組條件，從 TRACK_START 起逐日記錄訊號，用還沒發生的行情驗證回測結果。只記錄，不下單。

- 條件與回測分頁自訂條件相同：收盤 > MA5、收盤 > MA10、RSI(6) > 80、KD(9,3,3) 當天黃金交叉；持有 20 日。
- 股票是長期回測的同一批 200 檔；進出場、成本、同日對照的算法與 backtest.py 相同。
- 歷史日 K 用 data/history.json，之後每個交易日的收盤行情存成 data/track/{日期}.json（未還原，欄位見 quote_row）。
- 訊號記下後就不再增刪（除權息還原會微調舊價格，重算可能讓臨界的訊號改變），只更新報酬。
- 還沒到期的以最新收盤價估算報酬，對照組也算到同一天。
- 同一批訊號另外記錄「停損 10%、最長 20 日」的結果（stop_ 開頭的欄位，規則同 backtest_exit.py），status 供網頁的每日清單分類。
- 由 chip 排程（21:30）執行，漏跑的日期下次會補；結果輸出 data/track.json，供網頁「回測」分頁使用。
"""
import datetime
import glob
import json
import os
import sys

import pandas as pd

from backtest import COST, HISTORY, PRICE_COLS, TW_TZ, history_frames
from fetch_history import fetch_factors, fetch_tpex, fetch_twse

TRACK_START = "2026-12-22"  # 第一個訊號日；條件在這天的行情出現前就已選定
HOLD = 20
STOP_PCT = 10  # 收盤跌破進場價的幅度，隔日開盤賣出
DESC = "收盤 > MA5、收盤 > MA10、RSI 6 日 > 80、KD 當天黃金交叉"
# 同一組條件的長期回測結果（2022-02-08 ~ 2026-12-21，持有 20 日），供網頁對照
BACKTEST = {"count": 793, "win_rate": 46.8, "avg": 2.11, "excess": 1.86}
BACKTEST_STOP = {"count": 793, "win_rate": 43.4, "avg": 1.96, "excess": 2.03}
BARS_DIR = "data/track"
OUTPUT = "data/track.json"
EPS = 1e-6  # 與網頁 btGt 相同


def fetch_bars(codes, last, today):
    """補抓 last 之後到今天的收盤行情，只留追蹤的股票。"""
    os.makedirs(BARS_DIR, exist_ok=True)
    date = last
    while (date := date + datetime.timedelta(days=1)) <= today:
        if date.weekday() >= 5:
            continue
        markets = [fetch(date.isoformat()) for fetch in (fetch_twse, fetch_tpex)]
        if not any(markets):
            print(f"[提示] {date} 休市或尚未公布")
            continue
        if not all(markets):  # 只公布一邊：之後的日期也先不抓，下次從這天補起
            print(f"[提示] {date} 只有一個市場有資料，下次再補")
            break
        rows = [r for rows in markets for r in rows if r[0] in codes]
        with open(f"{BARS_DIR}/{date}.json", "w", encoding="utf-8") as f:
            json.dump(rows, f, ensure_ascii=False, separators=(",", ":"))
        print(f"[成功] {date} 收盤行情 {len(rows)} 檔")


def load_bars():
    """{日期: {代號: quote_row}}"""
    days = {}
    for path in sorted(glob.glob(f"{BARS_DIR}/*.json")):
        with open(path, encoding="utf-8") as f:
            days[os.path.basename(path)[:-5]] = {r[0]: r for r in json.load(f)}
    return days


def extend_history(history, days, factors):
    """把 history 之後的收盤行情接上，並還原這段期間的除權息。"""
    last = history["dates"][-1]
    new = [d for d in days if d > last]
    history["dates"] += new
    for s in history["stocks"]:
        events = [(d, f) for d, f in factors.get(s["code"], {}).items() if d > last]
        for i, k in enumerate(PRICE_COLS):
            s[k] += [days[d][s["code"]][2 + i] if s["code"] in days[d] else None for d in new]
            for ex_date, factor in events:
                s[k] = [v if v is None or d >= ex_date else v * factor for d, v in zip(history["dates"], s[k])]


def rsi(close, period):
    """與網頁 calcRSI 相同（Wilder 平滑）。"""
    out, gain, loss = [None], 0, 0
    for i in range(1, len(close)):
        change = close[i] - close[i - 1]
        g, l = max(change, 0), max(-change, 0)
        if i <= period:
            gain, loss = gain + g / period, loss + l / period
        else:
            gain, loss = (gain * (period - 1) + g) / period, (loss * (period - 1) + l) / period
        out.append(None if i < period else 50 if gain + loss == 0 else 100 * gain / (gain + loss))
    return out


def kd_above(df, period=9):
    """與網頁 calcKD 相同，回傳 K 是否大於 D。"""
    k = d = 50
    out = []
    hh, ll = df["high"].rolling(period, min_periods=1).max(), df["low"].rolling(period, min_periods=1).min()
    for c, h, l in zip(df["close"], hh, ll):
        k = (2 * k + (k if h == l else (c - l) / (h - l) * 100)) / 3
        d = (2 * d + k) / 3
        out.append(k - d > EPS)
    return pd.Series(out, index=df.index)


def rule(df):
    close = df["close"]
    above = kd_above(df)
    return (df["price_ok"] & (close - close.rolling(5).mean() > EPS) & (close - close.rolling(10).mean() > EPS)
            & (pd.Series(rsi(close.tolist(), 6), index=df.index, dtype=float) > 80)
            & above & (above.shift(1) == False))  # noqa: E712


def stop_exit(df, i):
    """第 i 根的訊號依停損出場：(觸發那根, 賣出那根)，還沒發生的為 None。"""
    o, h, l, c = (df[k].tolist() for k in PRICE_COLS)
    last = min(i + HOLD, len(df) - 1)
    for j in range(i + 1, min(i + HOLD, len(df))):
        if c[j] <= o[i + 1] * (1 - STOP_PCT / 100):
            for x in range(j + 1, last + 1):
                locked = h[x] == l[x] and c[x] < c[x - 1] * 0.91  # 跌停鎖死賣不掉，順延
                if x == i + HOLD or not locked:
                    return j, x
            return j, None
    return None, None


def build_trades(frames, days, start, old, through):
    """start 起的訊號；through（含）以前的沿用 old 的 {(日期, 代號)}，之後的才用條件判斷。"""
    trades, returns = [], {}
    for df in frames:
        code, dates = df["code"].iloc[0], df["date"].tolist()
        signal = rule(df)
        for i in df.index[df["price_ok"] & (df["date"] >= start)]:
            held = min(HOLD, len(df) - 1 - i)
            ret = df["close"][i + held] / df["open"][i + 1] - 1 - COST if held else None
            if held:
                returns.setdefault(dates[i], []).append(ret)
            if not ((dates[i], code) in old if dates[i] <= through else signal[i]):
                continue
            raw = lambda j, col: days[dates[j]][code][col]  # 顯示用的實際成交價（未還原）
            trigger, sold = stop_exit(df, i)
            status = ("entry" if not held else "closed" if sold or held == HOLD else "stop" if trigger
                      else "due" if held == HOLD - 1 else "hold")
            trades.append({
                "code": code, "name": raw(i, 1), "date": dates[i], "held": held, "done": held == HOLD,
                "entry_date": dates[i + 1] if held else None, "entry": raw(i + 1, 2) if held else None,
                "last_date": dates[i + held] if held else None, "last": raw(i + held, 5) if held else None,
                "ret": ret,
                "status": status,
                # 以最新價格為準的停損價：進場後除權息會跟著下修
                "stop": round(df["open"][i + 1] * (1 - STOP_PCT / 100), 2) if held else None,
                "stop_date": dates[sold] if sold else None,
                "stop_ret": df["open"][sold] / df["open"][i + 1] - 1 - COST if sold else ret,
            })
    opens = [df.set_index("date")["open"] for df in frames]
    for t in trades:
        ret = t["ret"]
        if ret is not None:
            day = returns[t["date"]]
            t["ret"] = round(ret * 100, 2)
            t["excess"] = round((ret - sum(day) / len(day)) * 100, 2)
            if t["stop_date"]:  # 對照組也在同一天開盤賣出
                day = [s[t["stop_date"]] / s[t["entry_date"]] - 1 - COST for s in opens
                       if t["stop_date"] in s.index and t["entry_date"] in s.index]
            t["stop_excess"] = round((t["stop_ret"] - sum(day) / len(day)) * 100, 2)
            t["stop_ret"] = round(t["stop_ret"] * 100, 2)
    return sorted(trades, key=lambda t: (t["date"], t["code"]))


def main():
    today = datetime.datetime.now(TW_TZ).date()
    with open(HISTORY, encoding="utf-8") as f:
        history = json.load(f)
    codes = {s["code"] for s in history["stocks"]}
    history_end = datetime.date.fromisoformat(history["dates"][-1])
    days = load_bars()
    # 顯示實際價格需要 TRACK_START 起每天的行情，所以即使 history.json 之後更新過，也照樣逐日保存
    last = max(days) if days else (datetime.date.fromisoformat(TRACK_START) - datetime.timedelta(days=1)).isoformat()
    fetch_bars(codes, datetime.date.fromisoformat(last), today)
    days = load_bars()
    if not days:
        print("[提示] 還沒有追蹤期間的行情")
        return

    if max(days) > history["dates"][-1]:
        factors = fetch_factors(datetime.date.fromisoformat(max(days)), history_end + datetime.timedelta(days=1))
        extend_history(history, days, factors)

    old, through = set(), ""
    if os.path.exists(OUTPUT):
        with open(OUTPUT, encoding="utf-8") as f:
            d = json.load(f)
        old, through = {(t["date"], t["code"]) for t in d["trades"]}, d["through"]
    trades = build_trades(history_frames(history), days, TRACK_START, old, through)
    with open(OUTPUT, "w", encoding="utf-8") as f:
        json.dump({
            "updated_at": datetime.datetime.now(TW_TZ).strftime("%m/%d %H:%M"),
            "start": TRACK_START, "through": max(days), "hold": HOLD, "desc": DESC, "stocks": len(codes),
            "backtest": BACKTEST, "stop_pct": STOP_PCT, "backtest_stop": BACKTEST_STOP, "trades": trades,
        }, f, ensure_ascii=False)
    print(f"[成功] 模擬追蹤到 {max(days)}：{len(trades)} 筆，已到期 {sum(t['done'] for t in trades)} 筆")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
