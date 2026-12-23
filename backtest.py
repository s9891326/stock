"""日K回測：價格訊號（多頭排列、SAR 翻多）與籌碼訊號（量比、大單淨買、大戶大買）及其組合。

規則（門檻事先固定，不調參）：
- 訊號在第 t 日收盤後成立，第 t+1 日開盤價進場，持有 N 日後以收盤價出場。
- 價格訊號用全部日 K；籌碼訊號只有逐筆資料期間（近 60 天）才有，各自與同期間的「基準」比較。
- 量能以 turnover（主動單成交金額）代理，量比 = 當日 turnover / 前 5 日平均。
- 大戶大買 = 大戶差比（大戶買 − 大戶賣）÷ turnover ≥ 20%，與網頁 K 線上的「大」標記相同。
- SAR(0.02, 0.2) 與網頁 calcParabolicSar 相同。
- 價格經除權息還原（data/ex_rights.json，與網頁「還原」相同），報酬含股利。
- 報酬已扣除手續費與證交稅。
- 同日對照 = 訊號報酬 − 同一天買進該期間全部股票的平均報酬，看訊號是否只是跟著行情漲跌。
- 前後期以期間內交易日的中點分界（依訊號日），看訊號是否只在某段行情有效。
- 結果輸出 data/backtest.json，供網頁「回測」分頁使用。
- --long：改用 data/history.json（fetch_history.py，2022 年起約 200 檔，已還原）回測價格訊號，
  輸出 data/backtest_long.json；只在本機手動執行。
"""
import datetime
import glob
import json
import math
import sys

import pandas as pd

sys.stdout.reconfigure(encoding="utf-8")

HOLD_DAYS = [1, 3, 5, 10, 20]
VOL_RATIO_MIN = 1.5
BIG_BUY_DIFF_PCT = 20  # 與 index.html 的 BIG_BUY_DIFF_PCT.daily 相同
COST = 0.001425 * 2 + 0.003  # 買賣手續費 + 賣出證交稅（無折扣）
OUTPUT = "data/backtest.json"
HISTORY = "data/history.json"
OUTPUT_LONG = "data/backtest_long.json"
EX_RIGHTS = "data/ex_rights.json"
PRICE_COLS = ["open", "high", "low", "close"]
TW_TZ = datetime.timezone(datetime.timedelta(hours=8))

PERIODS = {
    "price": "全部日 K（價格訊號）",
    "chip": "有大戶資料期間（籌碼訊號）",
}
# (名稱, 期間, 說明, 欄位條件)
STRATEGIES = [
    ("基準", "price", "所有日子都進場", "price_ok"),
    ("SAR 翻多", "price", "SAR 由空翻多", "sar_flip"),
    ("A 多頭排列", "price", "MA5 > MA10 > MA20 且收盤 > MA5", "bull"),
    ("基準", "chip", "所有日子都進場", "chip_ok"),
    ("B 量比 > 1.5", "chip", "主動單成交額 > 前 5 日平均 1.5 倍", "vol_ok"),
    ("C 大單淨買", "chip", "大戶買進額 > 賣出額", "big_net"),
    ("D 大戶大買", "chip", f"大戶差比 ≥ {BIG_BUY_DIFF_PCT}%", "big_buy_sig"),
    ("A+C", "chip", "多頭排列且大單淨買", ("bull", "big_net")),
    ("A+B+C", "chip", "多頭排列、量比 > 1.5 且大單淨買", ("bull", "vol_ok", "big_net")),
]


def sar_trend(high, low, step=0.02, max_af=0.2):
    """與 index.html calcParabolicSar 相同，回傳每根 K 棒是否為多頭（第一根為 None）。"""
    n = len(high)
    result = [None] * n
    if n < 2:
        return result
    up = high[1] + low[1] >= high[0] + low[0]
    sar = low[0] if up else high[0]
    ep = high[0] if up else low[0]
    af = step
    for i in range(1, n):
        sar += af * (ep - sar)
        prev2 = max(i - 2, 0)
        if up:
            sar = min(sar, low[i - 1], low[prev2])
            if low[i] < sar:
                up, sar, ep, af = False, max(ep, high[i]), low[i], step
            elif high[i] > ep:
                ep, af = high[i], min(af + step, max_af)
        else:
            sar = max(sar, high[i - 1], high[prev2])
            if high[i] > sar:
                up, sar, ep, af = True, min(ep, low[i]), high[i], step
            elif low[i] < ep:
                ep, af = low[i], min(af + step, max_af)
        result[i] = up
    return result


def load_stock(path, ex_rights):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    cols = PRICE_COLS + ["big_buy", "big_sell", "turnover"]
    if any(k not in d for k in cols + ["date"]):  # 舊格式檔無大單金額或日期欄位
        return None
    # 早於逐筆資料期間的日 K 大戶欄位為 null，轉成 NaN 後條件自然不成立
    df = pd.DataFrame({k: pd.to_numeric(pd.Series(d[k]), errors="coerce") for k in cols})
    df["code"] = d["code"]
    df["date"] = d["date"]
    # 還原權值：除權息日之前的價格乘上係數（與網頁 adjustPrices 相同，四捨五入到小數 2 位）
    events = ex_rights.get(d["code"], [])
    if events:
        for ex_date, factor in events:
            df.loc[df["date"] < ex_date, PRICE_COLS] *= factor
        df[PRICE_COLS] = df[PRICE_COLS].round(2)
    return add_signals(df)


def history_frames(d):
    """data/history.json 的內容轉成每檔一個 DataFrame；track.py 也使用。"""
    frames = []
    for s in d["stocks"]:
        df = pd.DataFrame({k: s[k] for k in PRICE_COLS}, dtype=float)
        df["date"] = d["dates"]
        df = df.dropna(subset=PRICE_COLS).reset_index(drop=True)  # 停牌、下市後沒有成交的日子
        df["code"] = s["code"]
        df[["big_buy", "big_sell", "turnover"]] = float("nan")
        frames.append(add_signals(df))
    return frames


def add_signals(df):
    ma5, ma10, ma20 = (df["close"].rolling(n).mean() for n in (5, 10, 20))
    prev_turnover = df["turnover"].shift(1).rolling(5).mean()
    df["price_ok"] = ma20.notna()
    df["chip_ok"] = df["price_ok"] & df["turnover"].notna() & prev_turnover.notna()
    eps = 1e-6  # 滑動平均有浮點誤差，均線剛好相等時不能算「大於」（與網頁 btGt 相同）
    df["bull"] = (ma5 - ma10 > eps) & (ma10 - ma20 > eps) & (df["close"] - ma5 > eps)
    trend = pd.Series(sar_trend(df["high"].tolist(), df["low"].tolist()))
    df["sar_flip"] = (trend == True) & (trend.shift(1) == False)  # noqa: E712
    df["vol_ok"] = df["turnover"] / prev_turnover > VOL_RATIO_MIN
    df["big_net"] = df["big_buy"] > df["big_sell"]
    df["big_buy_sig"] = (df["big_buy"] - df["big_sell"]) / df["turnover"] * 100 >= BIG_BUY_DIFF_PCT
    for n in HOLD_DAYS:
        entry = df["open"].shift(-1)
        df[f"ret{n}"] = df["close"].shift(-n) / entry - 1 - COST
    return df


def summarize(df, ret_col, excess_col, split):
    df = df[df[ret_col].notna()]
    if df.empty:
        return None
    ret = df[ret_col]
    wins, losses = ret[ret > 0], ret[ret <= 0]
    pf = wins.sum() / -losses.sum() if len(losses) and losses.sum() < 0 else math.inf
    return {
        "count": len(ret),
        "win_rate": round((ret > 0).mean() * 100, 1),
        "avg": round(ret.mean() * 100, 2),
        "median": round(ret.median() * 100, 2),
        "pf": round(pf, 2) if math.isfinite(pf) else None,  # 無虧損時為 None（JSON 不支援 Infinity）
        "excess": round(df[excess_col].mean() * 100, 2),
        "halves": [{
            "count": len(half),
            "avg": round(half[ret_col].mean() * 100, 2),
            "excess": round(half[excess_col].mean() * 100, 2),
        } if len(half) else None for half in (df[df["date"] < split], df[df["date"] >= split])],
    }


def strategy_mask(df, period, cond):
    mask = df[f"{period}_ok"]
    for col in (cond if isinstance(cond, tuple) else (cond,)):
        mask = mask & df[col]
    return mask


def load_watched():
    with open(EX_RIGHTS, encoding="utf-8") as f:
        ex_rights = json.load(f)["events"]
    frames = [load_stock(p, ex_rights) for p in sorted(glob.glob("data/1d/*.json"))]
    return [df for df in frames if df is not None and not df["code"].iloc[0].startswith("00")]  # 排除舊格式與 ETF


def main():
    long = "--long" in sys.argv
    if long:
        with open(HISTORY, encoding="utf-8") as f:
            frames = history_frames(json.load(f))
    else:
        frames = load_watched()
    periods = ["price"] if long else list(PERIODS)  # 長期資料沒有大戶欄位
    output = OUTPUT_LONG if long else OUTPUT
    all_df = pd.concat([df[df["price_ok"]] for df in frames], ignore_index=True)
    stocks = all_df["code"].nunique()
    samples = {p: int(all_df[f"{p}_ok"].sum()) for p in periods}
    print(f"個股 {stocks} 檔，" + "、".join(f"{PERIODS[p]} {samples[p]} 個股票日" for p in periods) + "\n")

    splits = {}
    for p in periods:
        pool = all_df[all_df[f"{p}_ok"]]
        dates = sorted(pool["date"].unique())
        splits[p] = dates[len(dates) // 2]
        for n in HOLD_DAYS:
            all_df[f"{p}_excess{n}"] = pool[f"ret{n}"] - pool.groupby("date")[f"ret{n}"].transform("mean")

    results = []
    for name, period, desc, cond in STRATEGIES:
        if period not in periods:
            continue
        mask = strategy_mask(all_df, period, cond)
        results.append({
            "name": name,
            "period": period,
            "desc": desc,
            "results": {str(n): summarize(all_df[mask], f"ret{n}", f"{period}_excess{n}", splits[period])
                        for n in HOLD_DAYS},
        })

    labels = {"count": "筆數", "win_rate": "勝率%", "avg": "平均報酬%", "median": "中位數%", "pf": "獲利因子", "excess": "同日對照%"}
    for n in HOLD_DAYS:
        print(f"=== 隔日開盤進場，持有 {n} 日（已扣成本 {COST*100:.3f}%）===")
        rows = {f"{r['name']}（{r['period']}）": r["results"][str(n)]
                for r in results if r["results"][str(n)]}
        print(pd.DataFrame(rows).T[list(labels)].rename(columns=labels).to_string())
        print()

    with open(output, "w", encoding="utf-8") as f:
        json.dump({
            "updated_at": datetime.datetime.now(TW_TZ).strftime("%m/%d %H:%M"),
            "stocks": stocks,
            "range": [all_df["date"].min(), all_df["date"].max()],
            "codes": sorted(all_df["code"].unique()),  # 網頁自訂條件回測用同一批股票
            "hold_days": HOLD_DAYS,
            "cost_pct": round(COST * 100, 3),
            "periods": [{"key": p, "label": PERIODS[p], "samples": samples[p], "split": splits[p]} for p in periods],
            "strategies": results,
        }, f, ensure_ascii=False)
    print(f"已輸出 {output}")


if __name__ == "__main__":
    main()
