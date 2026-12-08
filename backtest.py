"""日K回測：多頭排列 / 量比 / 大單淨買 三個條件及其組合。

規則（門檻事先固定，不調參）：
- 訊號在第 t 日收盤後成立，第 t+1 日開盤價進場，持有 N 日後以收盤價出場。
- 量能以 turnover（主動單成交金額）代理，量比 = 當日 turnover / 前 5 日平均。
- 報酬已扣除手續費與證交稅。
"""
import glob
import json
import sys

import pandas as pd

sys.stdout.reconfigure(encoding="utf-8")

HOLD_DAYS = [1, 3, 5]
VOL_RATIO_MIN = 1.5
COST = 0.001425 * 2 + 0.003  # 買賣手續費 + 賣出證交稅（無折扣）


def load_stock(path):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    cols = ["open", "close", "big_buy", "big_sell", "turnover"]
    if any(k not in d for k in cols):  # 舊格式檔無大單金額欄位
        return None
    df = pd.DataFrame({k: d[k] for k in cols})
    df["code"] = d["code"]
    ma5, ma10, ma20 = (df["close"].rolling(n).mean() for n in (5, 10, 20))
    df["bull"] = (ma5 > ma10) & (ma10 > ma20) & (df["close"] > ma5)
    df["vol_ok"] = df["turnover"] / df["turnover"].shift(1).rolling(5).mean() > VOL_RATIO_MIN
    df["big_net"] = df["big_buy"] > df["big_sell"]
    df["valid"] = ma20.notna() & df["turnover"].shift(1).rolling(5).mean().notna()
    for n in HOLD_DAYS:
        entry = df["open"].shift(-1)
        df[f"ret{n}"] = df["close"].shift(-n) / entry - 1 - COST
    return df


def summarize(ret):
    ret = ret.dropna()
    if ret.empty:
        return None
    wins, losses = ret[ret > 0], ret[ret <= 0]
    pf = wins.sum() / -losses.sum() if len(losses) and losses.sum() < 0 else float("inf")
    return {
        "筆數": len(ret),
        "勝率%": round((ret > 0).mean() * 100, 1),
        "平均報酬%": round(ret.mean() * 100, 2),
        "中位數%": round(ret.median() * 100, 2),
        "獲利因子": round(pf, 2),
    }


def main():
    frames = []
    for p in sorted(glob.glob("data/1d/*.json")):
        df = load_stock(p)
        if df is None or df["code"].iloc[0].startswith("00"):  # 排除舊格式與 ETF
            continue
        frames.append(df[df["valid"]])
    all_df = pd.concat(frames, ignore_index=True)
    print(f"個股 {all_df['code'].nunique()} 檔，可用樣本 {len(all_df)} 個股票日\n")

    strategies = {
        "基準(所有日子)": all_df["valid"],
        "A 多頭排列": all_df["bull"],
        "B 量比>1.5": all_df["vol_ok"],
        "C 大單淨買": all_df["big_net"],
        "A+C": all_df["bull"] & all_df["big_net"],
        "A+B+C": all_df["bull"] & all_df["vol_ok"] & all_df["big_net"],
    }
    for n in HOLD_DAYS:
        rows = {}
        for name, mask in strategies.items():
            s = summarize(all_df.loc[mask, f"ret{n}"])
            if s:
                rows[name] = s
        print(f"=== 隔日開盤進場，持有 {n} 日（已扣成本 {COST*100:.3f}%）===")
        print(pd.DataFrame(rows).T.to_string())
        print()


if __name__ == "__main__":
    main()
