import os
import json
import datetime
import pandas as pd
import shioaji as sj

from config import *

LOOKBACK_DAYS = 60
BIG_ORDER_VALUE = 5_000_000  # 單筆主動單(掃單還原後)成交金額 >= 500 萬視為大戶單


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


def aggregate_timeframe(df_price, df_force, rule):
    """K 線由全部 tick 聚合(含集合競價),大戶力道由還原後主動單加總後對齊 K 棒。"""
    ohlc_agg = {
        "open": ("price", "first"),
        "high": ("price", "max"),
        "low": ("price", "min"),
        "close": ("price", "last"),
    }
    df = df_price.resample(rule).agg(**ohlc_agg).dropna(subset=["open"])
    force = df_force["force"].resample(rule).sum()
    df["force"] = force.reindex(df.index).fillna(0).astype(int)
    return df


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
            all_price_dfs = []
            all_order_dfs = []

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

                        # K 線管線:保留全部 tick(含開收盤集合競價),
                        # 不重排順序,確保開盤價/收盤價正確
                        all_price_dfs.append(df_raw[["datetime", "price"]])

                        # 力道管線:剔除開盤與收盤集合競價(無法判斷主動買賣方向)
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

                        df_cont = df_raw[
                            ~(is_opening_auction | is_closing_auction)
                        ].reset_index(drop=True)

                        if df_cont.empty:
                            continue

                        # 嚴謹台股 Tick Rule 判定
                        df_cont["direction"] = 0
                        df_cont.loc[
                            df_cont["price"] >= df_cont["ask"], "direction"
                        ] = 1  # 內外盤判斷
                        df_cont.loc[df_cont["price"] <= df_cont["bid"], "direction"] = -1

                        df_cont["price_diff"] = df_cont["price"].diff()
                        df_cont.loc[
                            (df_cont["direction"] == 0) & (df_cont["price_diff"] > 0),
                            "direction",
                        ] = 1
                        df_cont.loc[
                            (df_cont["direction"] == 0) & (df_cont["price_diff"] < 0),
                            "direction",
                        ] = -1
                        # 判不出方向者不猜多空,直接排除於力道計算之外
                        df_cont["direction"] = (
                            df_cont["direction"]
                            .mask(df_cont["direction"] == 0)
                            .ffill()
                            .fillna(0)
                            .astype(int)
                        )
                        df_cont = df_cont[df_cont["direction"] != 0].copy()
                        if df_cont.empty:
                            continue

                        # 還原主動單:同時間戳、同方向的掃單合併,
                        # 金額按各價位分別計算後加總(1張 = 1000股)
                        df_cont["value"] = df_cont["price"] * df_cont["volume"] * 1000
                        orders = df_cont.groupby(
                            ["datetime", "direction"], as_index=False
                        ).agg(volume=("volume", "sum"), value=("value", "sum"))

                        orders["force"] = 0
                        is_big_order = orders["value"] >= BIG_ORDER_VALUE
                        orders.loc[is_big_order, "force"] = (
                            orders["volume"] * orders["direction"]
                        )

                        all_order_dfs.append(orders[["datetime", "force"]])
                except Exception as e:
                    print(f"跳過 {date_str} 異常交易日: {e}")

            if not all_price_dfs:
                print(f"[提示] {code} 追蹤時段內無有效 Tick 明細。")
                continue

            df_price = pd.concat(all_price_dfs, ignore_index=True).set_index("datetime")
            df_force = pd.concat(all_order_dfs, ignore_index=True).set_index("datetime")

            # 滾動洗鍊成 60 分鐘 K 線結構,鎖定常規搓合時段 (09:00 ~ 13:30)
            df_60m = aggregate_timeframe(df_price, df_force, "60Min").between_time(
                "09:00", "13:35"
            )

            # 日 K:K 線含集合競價價格(開收盤價正確),力道為當日大戶單淨值
            df_1d = aggregate_timeframe(df_price, df_force, "1D")

            result_60m = build_chart_payload(code, contract, df_60m, "60m")
            result_1d = build_chart_payload(code, contract, df_1d, "1d")

            save_chart_payload(code, "60m", result_60m)
            save_chart_payload(code, "1d", result_1d)

            # 保留舊路徑,讓既有 main.py / draw_chart.py 暫時仍可讀取 60 分 K。
            with open(f"data/{code}.json", "w", encoding="utf-8") as f:
                json.dump(result_60m, f, ensure_ascii=False)
            print(
                f"[成功] {code} 清洗完成!已輸出 60分K {len(df_60m)} 根、日K {len(df_1d)} 根。"
            )

        except Exception as e:
            print(f"[失敗] {code} 洗鍊模組崩潰: {e}")

    api.logout()


if __name__ == "__main__":
    main()
