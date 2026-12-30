"""賣出規則回測：同一批進場訊號，比較不同出場方式。只在本機手動執行，結果印在畫面上。

用法：python backtest_exit.py（用 data/history.json，約 200 檔、2022 年起、已還原）

規則（門檻事先固定，不調參）：
- 第 t 日收盤後訊號成立，t+1 日開盤進場；出場條件每天收盤後判斷，成立則隔日開盤賣出。
- 隔日跌停鎖死（開高低收同價且跌逾 9%）賣不掉，順延到下一個能賣的開盤。
- 出場條件一直沒成立時，抱滿最長持有日數以收盤價賣出；「抱滿」與 backtest.py 的固定持有相同。
- 同日對照 = 報酬 − 同一天進場、同一天出場買進全部股票的平均報酬，扣掉提早出場少承擔行情的影響。
- 對照差 = 同日對照與「抱滿」逐筆相減的平均；95% 區間以訊號月份為單位重抽，因為同一段期間的訊號會一起漲跌。
"""
import json
import sys

import numpy as np
import pandas as pd

from backtest import COST, HISTORY, history_frames, sar_trend
from track import EPS, STOP_PCT, rule  # STOP_PCT 也用於移動停利的幅度

MAX_HOLDS = [20, 60]
ENTRIES = {"追蹤條件": rule, "多頭排列": lambda df: df["price_ok"] & df["bull"], "每天都進場": lambda df: df["price_ok"]}
EXITS = ["抱滿", f"停損 {STOP_PCT}%", "跌破 MA20", "SAR 翻空", f"高點回落 {STOP_PCT}%"]


def turned_true(state):
    """由不成立轉為成立的那天。"""
    return state & ~np.r_[True, state[:-1]]


def exit_triggers(df, hold):
    """{出場規則: 矩陣}，[i, k] 為第 i 天的訊號在進場後第 k 天（0 = 進場日）收盤是否成立。"""
    close = df["close"].to_numpy()
    n = len(df) - hold  # 之後的訊號還沒到期
    windows = np.lib.stride_tricks.sliding_window_view
    path = windows(close[1:], hold)[:n]
    entry = df["open"].to_numpy()[1:n + 1, None]
    peak = np.maximum(np.maximum.accumulate(path, axis=1), entry)
    keep = 1 - STOP_PCT / 100
    below_ma20 = (df["close"].rolling(20).mean() - df["close"] > EPS).to_numpy()
    sar_down = np.array([up is False for up in sar_trend(df["high"].tolist(), df["low"].tolist())])
    return dict(zip(EXITS, [
        np.zeros_like(path, dtype=bool),
        path <= entry * keep,
        windows(turned_true(below_ma20)[1:], hold)[:n],
        windows(turned_true(sar_down)[1:], hold)[:n],
        path <= peak * keep,
    ]))


def simulate(df, hold):
    """每個 (訊號日, 出場規則) 一列；只含能走完最長持有日數的訊號，各規則的筆數才相同。"""
    n = len(df) - hold
    if n <= 0:
        return pd.DataFrame()
    o, h, l, c = (df[k].to_numpy() for k in ("open", "high", "low", "close"))
    dates = df["date"].to_numpy()
    locked = (h == l) & (c < np.r_[np.nan, c[:-1]] * 0.91)
    sellable = np.arange(len(df))
    for i in range(len(df) - 2, -1, -1):
        if locked[i]:
            sellable[i] = sellable[i + 1]
    i = np.arange(n)
    last = i + hold
    rows = []
    for name, hit in exit_triggers(df, hold).items():
        first = np.where(hit.any(axis=1), hit.argmax(axis=1), hold)
        early = first < hold - 1  # 最後一天才成立時已照最長持有日數賣出
        out = np.where(early, np.minimum(sellable[np.minimum(i + first + 2, len(df) - 1)], last), last)
        rows.append(pd.DataFrame({
            "code": df["code"].iloc[0], "date": dates[:n], "exit": name,
            "entry_date": dates[1:n + 1], "exit_date": dates[out], "at_open": early,
            "days": out - i, "ret": np.where(early, o[out], c[out]) / o[1:n + 1] - 1 - COST,
        }).assign(**{e: mask(df).to_numpy()[:n] for e, mask in ENTRIES.items()}))
    return pd.concat(rows, ignore_index=True)


def add_excess(trades, frames):
    """同一天進場、同一天出場買進全部股票的平均報酬。"""
    wide = {k: pd.concat([df.set_index("date")[k].rename(df["code"].iloc[0]) for df in frames], axis=1).sort_index()
            for k in ("open", "close")}
    row = {d: i for i, d in enumerate(wide["open"].index)}
    opens, closes = wide["open"].to_numpy(), wide["close"].to_numpy()
    keys = trades[["entry_date", "exit_date", "at_open"]].drop_duplicates()
    keys["market"] = [np.nanmean((opens if at_open else closes)[row[b]] / opens[row[a]]) - 1 - COST
                      for a, b, at_open in keys.itertuples(index=False)]
    trades = trades.merge(keys, on=["entry_date", "exit_date", "at_open"])
    trades["excess"] = trades["ret"] - trades["market"]
    return trades


def month_ci(values, dates):
    """平均值的 95% 區間（%），以月份為單位重抽。"""
    g = values.groupby(dates.str[:7]).agg(["sum", "count"]).to_numpy()
    pick = np.random.default_rng(0).integers(0, len(g), (5000, len(g)))
    total = g[pick].sum(axis=1)
    return np.percentile(total[:, 0] / total[:, 1] * 100, [2.5, 97.5])


def compare(trades, entry, split):
    """各出場規則的統計。"""
    t = trades[trades[entry]]
    base = t[t["exit"] == EXITS[0]].set_index(["code", "date"])["excess"]
    out = {}
    for name in EXITS:
        s = t[t["exit"] == name].set_index(["code", "date"])
        ret, dates = s["ret"], s.index.get_level_values("date").to_series(index=s.index)
        diff = s["excess"] - base.loc[s.index]
        low, high = month_ci(diff, dates)
        first = (dates < split).to_numpy()
        out[name] = {
            "筆數": len(s), "平均天數": round(s["days"].mean(), 1), "勝率%": round((ret > 0).mean() * 100, 1),
            "平均%": round(ret.mean() * 100, 2), "中位數%": round(ret.median() * 100, 2),
            "最差5%平均": round(ret[ret <= ret.quantile(0.05)].mean() * 100, 1), "最差%": round(ret.min() * 100, 1),
            "同日對照%": round(s["excess"].mean() * 100, 2),
            "前半": round(s["excess"][first].mean() * 100, 2), "後半": round(s["excess"][~first].mean() * 100, 2),
            "對照差%": round(diff.mean() * 100, 2), "95%區間": f"{low:+.2f}～{high:+.2f}",
        }
    return pd.DataFrame(out).T


def run(path):
    with open(path, encoding="utf-8") as f:
        history = json.load(f)
    frames = history_frames(history)
    dates = sorted({d for df in frames for d in df.loc[df["price_ok"], "date"]})
    split = dates[len(dates) // 2]
    print(f"{len(frames)} 檔，{dates[0]} ~ {dates[-1]}，前後半期分界 {split}，已扣成本 {COST * 100:.3f}%\n")
    for hold in MAX_HOLDS:
        trades = add_excess(pd.concat([simulate(df, hold) for df in frames], ignore_index=True), frames)
        for entry in ENTRIES:
            print(f"=== {entry}，最長持有 {hold} 日 ===")
            print(compare(trades, entry, split).to_string(), "\n", flush=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    run(HISTORY)
