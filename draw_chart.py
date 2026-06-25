# draw_charts.py
import os
import json
import datetime
import numpy as np
import pandas as pd
import matplotlib.pyplot as plt
import matplotlib.dates as mdates
import shioaji as sj

from config import *

# 設定中文支援字體
plt.rcParams["font.sans-serif"] = [
    "Arial Black",
    "Microsoft JhengHei",
    "Heiti TC",
    "sans-serif",
]
plt.rcParams["axes.unicode_minus"] = False


def fetch_daily_ma(api, contract):
    """獲取日K級別數據並計算 5MA, 10MA"""
    print(f"  └ 正在獲取 {contract.code} 日線級別均線...")
    end_date = datetime.date.today().strftime("%Y-%m-%d")
    start_date = (datetime.date.today() - datetime.timedelta(days=20)).strftime(
        "%Y-%m-%d"
    )

    kbars = api.kbars(contract=contract, start=start_date, end=end_date)

    # 修正核心：透過字典解包轉成 DataFrame
    # 永豐金 K 線解包後的欄位格式為: "ts", "Open", "High", "Low", "Close", "Volume", "Amount"
    df_daily = pd.DataFrame({**kbars})

    if df_daily.empty:
        print(f"  [警告] {contract.code} 沒抓到歷史日線資料")
        return pd.DataFrame()

    df_daily["date"] = pd.to_datetime(df_daily["ts"])
    df_daily.set_index("date", inplace=True)
    df_daily = df_daily.resample("1D").last().dropna()

    # 計算 5日、10日 均線 (注意：此處必須使用首字母大寫的 "Close")
    df_daily["5MA"] = df_daily["Close"].rolling(window=5).mean()
    df_daily["10MA"] = df_daily["Close"].rolling(window=10).mean()

    # 複製一份小寫 close 給下方繪圖邏輯相容使用
    df_daily["close"] = df_daily["Close"]

    return df_daily


def draw_stock_dashboard(code, name, daily_df, hourly_cache):
    times = hourly_cache["timeline"]
    opens = hourly_cache["open"]
    highs = hourly_cache["high"]
    lows = hourly_cache["low"]
    closes = hourly_cache["close"]
    forces = hourly_cache["force"]

    if not times:
        return

    fig, (ax1, ax2, ax3) = plt.subplots(
        3,
        1,
        figsize=(14, 10),
        sharex=False,
        gridspec_kw={"height_ratios": [1.2, 1.5, 0.8]},
    )
    displayName = f"{code} {name}" if name else code
    fig.suptitle(
        f"📈 {displayName} 持股監控面板 (日MA + 60分K + XQ標準分時大戶力道)",
        fontsize=16,
        fontweight="bold",
    )

    # 子圖 1：日線 5MA / 10MA
    ax1.plot(
        daily_df.index,
        daily_df["close"],
        label="日收盤價",
        color="#7f8c8d",
        alpha=0.5,
        ls="--",
    )
    ax1.plot(
        daily_df.index,
        daily_df["5MA"],
        label="5日 MA (週線)",
        color="#e67e22",
        linewidth=1.5,
    )
    ax1.plot(
        daily_df.index,
        daily_df["10MA"],
        label="10日 MA (雙週線)",
        color="#9b59b6",
        linewidth=1.5,
    )
    ax1.set_title(
        "日級別移動平均線趨勢 (Daily Moving Average)", fontsize=12, loc="left"
    )
    ax1.grid(True, alpha=0.3)
    ax1.legend(loc="upper left")
    ax1.xaxis.set_major_formatter(mdates.DateFormatter("%m/%d"))

    # 子圖 2：60分K線
    x_indices = np.arange(len(times))
    for i in x_indices:
        color = "#e74c3c" if closes[i] >= opens[i] else "#2ecc71"
        ax2.plot([i, i], [lows[i], highs[i]], color=color, linewidth=1)
        ax2.bar(i, closes[i] - opens[i], bottom=opens[i], color=color, width=0.6)
    ax2.set_title("60分鐘K線圖 (60Min Candlestick)", fontsize=12, loc="left")
    ax2.grid(True, alpha=0.3)

    # 子圖 3：分時大戶買賣力 (XQ標準 100萬門檻)
    bar_colors = ["#e74c3c" if f >= 0 else "#2ecc71" for f in forces]
    ax3.bar(
        x_indices,
        forces,
        color=bar_colors,
        width=0.6,
        alpha=0.8,
        edgecolor="black",
        linewidth=0.5,
    )
    ax3.axhline(0, color="black", linewidth=0.8)
    ax3.set_title(
        "分時大戶淨買賣力道 (單筆 ≧ 100萬台幣之總張數)", fontsize=12, loc="left"
    )
    ax3.set_ylabel("淨力道 (張)")
    ax3.grid(True, alpha=0.3)

    step = max(1, len(times) // 10)
    ax2.set_xticks(x_indices[::step])
    ax2.set_xticklabels([times[i] for i in x_indices[::step]], rotation=15, fontsize=9)
    ax3.set_xticks(x_indices[::step])
    ax3.set_xticklabels([times[i] for i in x_indices[::step]], rotation=15, fontsize=9)

    plt.tight_layout()
    os.makedirs("charts", exist_ok=True)
    plt.savefig(f"charts/{code}_dashboard.png", dpi=150)
    plt.close()
    print(f"  └ [圖表已生成]: charts/{code}_dashboard.png")


def main():
    api = sj.Shioaji()
    print("正在登入永豐金證券...")
    api.login(api_key=API_KEY, secret_key=SECRET_KEY)

    print("\n[開始] 正在分析持股並自動繪製複合圖表...")
    for code in TARGET_STOCKS:
        try:
            # 區分 ETF 與 一般股票契約
            contract = api.Contracts.Stocks[code]

            # 1. 抓取日線數據
            daily_df = fetch_daily_ma(api, contract)
            if daily_df.empty:
                print(f"  [跳過] {code} 缺少日線資料，跳過繪圖。")
                continue

            # 2. 讀取大戶分時 JSON 快取
            json_path = f"data/{code}.json"
            if not os.path.exists(json_path):
                print(
                    f"  [錯誤] {code} 缺少快取資料檔，請確保 main.py 已經產生 data/{code}.json"
                )
                continue

            with open(json_path, "r", encoding="utf-8") as f:
                hourly_cache = json.load(f)

            # 3. 畫圖
            name = getattr(contract, "name", "")
            draw_stock_dashboard(code, name, daily_df, hourly_cache)
        except Exception as e:
            print(f"  [失敗] {code} 繪圖失敗: {e}")

    api.logout()
    print("\n[完成] 請至 'charts/' 資料夾查看 10 檔持股的專屬監控圖檔！")


if __name__ == "__main__":
    main()
