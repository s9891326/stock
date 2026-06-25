import os
import json
import datetime
import pandas as pd
import shioaji as sj

from config import *

LOOKBACK_DAYS = 90


def build_chart_payload(code, contract, df, timeframe):
    """將 resample 後的 OHLC 與 force 欄位轉成前端圖表格式。"""
    if timeframe == "1d":
        timeline = df.index.strftime("%m/%d").tolist()
        label = "日K"
    else:
        timeline = df.index.strftime("%m/%d %H:%M").tolist()
        label = "60分K"

    return {
        "code": code,
        "name": getattr(contract, "name", ""),
        "timeframe": timeframe,
        "timeframe_label": label,
        "timeline": timeline,
        "open": df["open"].tolist(),
        "high": df["high"].tolist(),
        "low": df["low"].tolist(),
        "close": df["close"].tolist(),
        "force": df["force"].tolist(),
    }


def save_chart_payload(code, timeframe, payload):
    os.makedirs(f"data/{timeframe}", exist_ok=True)
    with open(f"data/{timeframe}/{code}.json", "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)


def calculate_dynamic_threshold(price, total_daily_volume):
    """
    根據最新股價與當日總量，自動計算該股今天的大戶門檻
    完美對齊 XQ 系統對於「大單 + 特大單」的張數與金額防禦定義
    """
    # 策略 A：動態調整級距，防止高價股 5 張就漏水變大戶
    if price >= 500:
        min_volume = 10  # 500元以上權值股：單筆 > 10 張 (約 500萬+)
        min_value = 5000000
    elif price >= 100:
        min_volume = 30  # 100~500元中高價股(如南亞科)：單筆 > 30 張 (約 1200萬+)
        min_value = 6000000
    elif price >= 50:
        min_volume = 50  # 50~100元中價股：單筆 > 50 張
        min_value = 3000000
    else:
        min_volume = 100  # 50元以下低價股：單筆 > 100 張
        min_value = 1500000

    # 策略 B：若當日該股突然爆發妖股級量能，門檻依總量萬分之三自動調高
    volume_floor = int(total_daily_volume * 0.0003)
    min_volume = max(min_volume, volume_floor, 10)  # 高規底線，確保不收錄微型單

    return min_value, min_volume


# =======================================================


def main():
    api = sj.Shioaji()
    api.login(api_key=API_KEY, secret_key=SECRET_KEY)

    os.makedirs("data", exist_ok=True)
    os.makedirs("data/60m", exist_ok=True)
    os.makedirs("data/1d", exist_ok=True)
    end_date = datetime.date.today()
    start_date = end_date - datetime.timedelta(days=LOOKBACK_DAYS)

    for code in TARGET_STOCKS:
        print(f"[開始] 開始動態精煉 {code} 的高純度大戶籌碼數據...")
        try:
            contract = api.Contracts.Stocks[code]
            all_day_dfs = []

            date_range = pd.date_range(start=start_date, end=end_date)
            for current_date in date_range:
                if current_date.weekday() in [5, 6]:  # 濾除週末
                    continue

                date_str = current_date.strftime("%Y-%m-%d")
                try:
                    ticks = api.ticks(contract=contract, date=date_str)
                    if ticks and len(ticks.ts) > 0:
                        df_raw = pd.DataFrame(
                            {
                                "ts": ticks.ts,
                                "price": ticks.close,
                                "volume": ticks.volume,
                                "ask": ticks.ask_price,
                                "bid": ticks.bid_price,
                            }
                        )
                        df_raw["datetime"] = pd.to_datetime(df_raw["ts"])

                        # 🛠️【核心修正 1：完美去噪，同時wrapped開盤與收盤集合競價】
                        is_opening_auction = (
                            (df_raw["datetime"].dt.hour == 9)
                            & (df_raw["datetime"].dt.minute == 0)
                            & (df_raw["datetime"].dt.second == 0)
                            & ((df_raw["ask"] == 0) | (df_raw["bid"] == 0))
                        )

                        is_closing_auction = (
                            (df_raw["datetime"].dt.hour == 13)
                            & (df_raw["datetime"].dt.minute == 30)
                            & (df_raw["datetime"].dt.second == 0)
                        )

                        # 剔除開盤與 13:30 兩筆非連續交易的主動單
                        df_raw = df_raw[
                            ~(is_opening_auction | is_closing_auction)
                        ].reset_index(drop=True)

                        if df_raw.empty:
                            continue

                        # 嚴謹台股 Tick Rule 判定
                        df_raw["direction"] = 0
                        df_raw.loc[df_raw["price"] >= df_raw["ask"], "direction"] = (
                            1  # 內外盤判斷
                        )
                        df_raw.loc[df_raw["price"] <= df_raw["bid"], "direction"] = -1

                        df_raw["price_diff"] = df_raw["price"].diff()
                        df_raw.loc[
                            (df_raw["direction"] == 0) & (df_raw["price_diff"] > 0),
                            "direction",
                        ] = 1
                        df_raw.loc[
                            (df_raw["direction"] == 0) & (df_raw["price_diff"] < 0),
                            "direction",
                        ] = -1
                        df_raw["direction"] = (
                            df_raw["direction"]
                            .mask(df_raw["direction"] == 0)
                            .ffill()
                            .fillna(1)
                        )

                        # 同秒拆單還原
                        df_merged = df_raw.groupby(
                            ["datetime", "price", "direction"], as_index=False
                        ).agg({"volume": "sum"})

                        # 台灣股數換算 (1張 = 1000股)
                        df_merged["order_value"] = (
                            df_merged["price"] * df_merged["volume"] * 1000
                        )

                        # 🛠️【核心修正 2：代入優化後的校準閥值邏輯】
                        today_total_volume = df_raw["volume"].sum()
                        today_median_price = df_raw["price"].median()
                        min_value, min_volume = calculate_dynamic_threshold(
                            today_median_price, today_total_volume
                        )

                        is_big_order = (df_merged["order_value"] >= min_value) | (
                            df_merged["volume"] >= min_volume
                        )

                        df_merged["force"] = 0
                        df_merged.loc[is_big_order, "force"] = (
                            df_merged["volume"] * df_merged["direction"]
                        )

                        all_day_dfs.append(df_merged)
                except Exception as e:
                    print(f"跳過 {date_str} 異常交易日: {e}")

            if not all_day_dfs:
                print(f"[提示] {code} 追蹤時段內無有效 Tick 明細。")
                continue

            # 合併多日明細 (不使用 duplicated 盲目去重，確保同秒多單得以 Resample 正確解析)
            df_all = pd.concat(all_day_dfs, ignore_index=True)
            df_all.set_index("datetime", inplace=True)

            ohlc_agg = {
                "open": ("price", "first"),
                "high": ("price", "max"),
                "low": ("price", "min"),
                "close": ("price", "last"),
                "force": ("force", "sum"),
            }

            # 滾動洗鍊成 60 分鐘 K 線結構
            df_60m = df_all.resample("60Min").agg(**ohlc_agg).dropna(subset=["open"])

            # 鎖定常規搓合時段 (09:00 ~ 13:30)
            df_60m = df_60m.between_time("09:00", "13:35")

            # 日 K 使用同一批已去除開收盤集合競價的 tick 聚合，大戶力道為當日淨值。
            df_1d = df_all.resample("1D").agg(**ohlc_agg).dropna(subset=["open"])

            result_60m = build_chart_payload(code, contract, df_60m, "60m")
            result_1d = build_chart_payload(code, contract, df_1d, "1d")

            save_chart_payload(code, "60m", result_60m)
            save_chart_payload(code, "1d", result_1d)

            # 保留舊路徑，讓既有 main.py / draw_chart.py 暫時仍可讀取 60 分 K。
            with open(f"data/{code}.json", "w", encoding="utf-8") as f:
                json.dump(result_60m, f, ensure_ascii=False)
            print(
                f"[成功] {code} 清洗完成！已輸出 60分K {len(df_60m)} 根、日K {len(df_1d)} 根。"
            )

        except Exception as e:
            print(f"[失敗] {code} 洗鍊模組崩潰: {e}")

    api.logout()


if __name__ == "__main__":
    main()
