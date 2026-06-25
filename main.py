import os
import json
import time
import datetime
import pandas as pd
import shioaji as sj

from config import *

LOOKBACK_DAYS = 15

# 全局快取：存放各股在記憶體中的圖表數據，避免即時監控時頻繁讀取硬碟 I/O
charts_cache = {}


def calculate_dynamic_threshold(price: float, total_daily_volume: int = 0):
    """
    統一的動態大戶門檻判定
    """
    if price >= 500:
        min_volume = 10
        min_value = 5000000
    elif price >= 100:
        min_volume = 30
        min_value = 6000000
    elif price >= 50:
        min_volume = 50
        min_value = 3000000
    else:
        min_volume = 100
        min_value = 1500000

    # 歷史洗鍊時若有總量，啟動防禦機制；即時監控則以基本門檻為主
    if total_daily_volume > 0:
        volume_floor = int(total_daily_volume * 0.0003)
        min_volume = max(min_volume, volume_floor, 10)

    return min_value, min_volume


def calculate_xq_threshold(price: float, mode: str = "amount"):
    """
    100% 複製 XQ 全球贏家 / 券商看盤 APP 的大單判定演算法

    :param price: 當前成交價 (或是昨日收盤價)
    :param mode: "amount" (預設: XQ 絕對金額法) 或 "tier" (XQ 股價級距張數法)
    :return: (min_value, min_volume) 金額門檻(元), 張數門檻(張)
    """
    if mode == "amount":
        # === 模式 A：XQ 官方預設絕對金額法 ===
        # 大單基本門檻就是 100 萬台幣，不限張數
        min_value = 1000000  # 100萬
        min_volume = 1  # 只要金額到，1張也算 (例如 1000元的股票買1張就100萬了)
        return min_value, min_volume

    elif mode == "tier":
        # === 模式 B：XQ 官方股價級距張數法 ===
        if price >= 500:
            min_volume = 5
        elif price >= 200:
            min_volume = 10
        elif price >= 100:
            min_volume = 20
        elif price >= 50:
            min_volume = 30
        elif price >= 20:
            min_volume = 50
        else:
            min_volume = 100

        min_value = 0  # 走級距法時，純看張數，金額不設限
        return min_value, min_volume

    else:
        raise ValueError("請選擇 'amount' 或 'tier' 模式")


# ==================== 階段一：歷史數據洗鍊 ====================


def run_history_wash(api):
    print("--------------------------------------------------")
    print("⏳ [階段一] 正在載入歷史籌碼底圖...")
    print("--------------------------------------------------")
    os.makedirs("data", exist_ok=True)
    end_date = datetime.date.today()
    start_date = end_date - datetime.timedelta(days=LOOKBACK_DAYS)

    for code in TARGET_STOCKS:
        try:
            contract = api.Contracts.Stocks[code]
            all_day_dfs = []
            date_range = pd.date_range(start=start_date, end=end_date)

            for current_date in date_range:
                if current_date.weekday() in [5, 6]:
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

                        # 剔除試撮與開收盤集合競價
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
                        df_raw = df_raw[
                            ~(is_opening_auction | is_closing_auction)
                        ].reset_index(drop=True)

                        if df_raw.empty:
                            continue

                        # Tick Rule 判定
                        df_raw["direction"] = 0
                        df_raw.loc[df_raw["price"] >= df_raw["ask"], "direction"] = 1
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

                        df_merged = df_raw.groupby(
                            ["datetime", "price", "direction"], as_index=False
                        ).agg({"volume": "sum"})
                        df_merged["order_value"] = (
                            df_merged["price"] * df_merged["volume"] * 1000
                        )

                        min_value, min_volume = calculate_xq_threshold(
                            df_raw["price"].median(), mode="amount"
                        )
                        is_big_order = (df_merged["order_value"] >= min_value) | (
                            df_merged["volume"] >= min_volume
                        )

                        df_merged["force"] = 0
                        df_merged.loc[is_big_order, "force"] = (
                            df_merged["volume"] * df_merged["direction"]
                        )
                        all_day_dfs.append(df_merged)
                except Exception:
                    continue

            if not all_day_dfs:
                print(f"⚠️ {code} 無歷史有效數據。")
                continue

            df_all = pd.concat(all_day_dfs, ignore_index=True)
            df_all.set_index("datetime", inplace=True)

            df_60m = (
                df_all.resample("60Min")
                .agg({"price": ["first", "max", "min", "last"], "force": "sum"})
                .dropna()
            )
            df_60m.columns = ["open", "high", "low", "close", "force"]
            df_60m = df_60m.between_time("09:00", "13:35")
            df_60m["time_str"] = df_60m.index.strftime("%m/%d %H:00")

            # 載入全局快取
            charts_cache[code] = {
                "name": getattr(contract, "name", ""),
                "timeline": df_60m["time_str"].tolist(),
                "open": df_60m["open"].tolist(),
                "high": df_60m["high"].tolist(),
                "low": df_60m["low"].tolist(),
                "close": df_60m["close"].tolist(),
                "force": df_60m["force"].tolist(),
            }
            # 先存入一次硬碟檔案
            save_json_file(code)
            print(f"✅ {code} 歷史底圖建構完成（共 {len(df_60m)} 根 K 線）")

        except Exception as e:
            print(f"❌ {code} 歷史洗鍊失敗: {e}")


def save_json_file(code: str):
    """安全地將記憶體快取寫入 JSON 檔案"""
    if code in charts_cache:
        with open(f"data/{code}.json", "w", encoding="utf-8") as f:
            json.dump({"code": code, **charts_cache[code]}, f, ensure_ascii=False)


# ==================== 階段二：即時串流接力 ====================

# 記憶體即時 Tick 狀態追蹤
last_prices = {}
last_directions = {}


def on_tick_callback(tick):
    code = tick.code
    price = tick.close
    volume = tick.volume

    # 1. 濾除試撮
    if getattr(tick, "simtrade", 0) == 1:
        return

    # 2. 濾除開收盤集合競價時間點
    dt = tick.datetime
    tick_time = (
        dt.time()
        if isinstance(dt, datetime.datetime)
        else datetime.datetime.strptime(str(dt), "%Y-%m-%d %H:%M:%S.%f").time()
    )
    if (tick_time.hour == 9 and tick_time.minute == 0 and tick_time.second == 0) or (
        tick_time.hour == 13 and tick_time.minute == 30 and tick_time.second == 0
    ):
        return

    # 3. 即時 Tick Rule 判定方向
    direction = 0
    ask_p = tick.ask_price[0] if (tick.ask_price and len(tick.ask_price) > 0) else None
    bid_p = tick.bid_price[0] if (tick.bid_price and len(tick.bid_price) > 0) else None

    if ask_p and price >= ask_p:
        direction = 1
    elif bid_p and price <= bid_p:
        direction = -1
    else:
        prev_price = last_prices.get(code, 0.0)
        if prev_price > 0:
            if price > prev_price:
                direction = 1
            elif price < prev_price:
                direction = -1

    if direction == 0:
        direction = last_directions.get(code, 1)
    else:
        last_directions[code] = direction

    last_prices[code] = price

    # 4. 判定是否符合動態大戶大單門檻
    # min_value, min_volume = calculate_dynamic_threshold(price)
    min_value, min_volume = calculate_xq_threshold(price, mode="amount")
    trade_amount = price * volume * 1000
    is_big = (trade_amount >= min_value) or (volume >= min_volume)

    # 計算這一筆 Tick 產生的淨大戶力道 (非大戶則為 0)
    tick_force = volume * direction if is_big else 0

    # 5. 【核心整合精華】無縫更新記憶體快取與 JSON 檔案
    if code in charts_cache:
        # 台股 60 分鐘 K 線對齊格式，例如 "06/04 09:00"
        current_k_time_str = tick.datetime.strftime("%m/%d %H:00")
        cache = charts_cache[code]

        # 檢查當前這筆 Tick 的時段是否已經存在於現有的 K 線列表裡
        if cache["timeline"] and cache["timeline"][-1] == current_k_time_str:
            # A. 屬於同一根 K 線：即時更新最新價格與累加主力力道
            cache["high"][-1] = max(cache["high"][-1], price)
            cache["low"][-1] = min(cache["low"][-1], price)
            cache["close"][-1] = price
            cache["force"][-1] += tick_force
        else:
            # B. 跨時段了（新的一小時開始）：追加全新的一根 K 線節點
            cache["timeline"].append(current_k_time_str)
            cache["open"].append(price)
            cache["high"].append(price)
            cache["low"].append(price)
            cache["close"].append(price)
            cache["force"].append(tick_force)

        # 6. 有大戶單變動時才寫入硬碟，降低 I/O 損耗並提供前端最新數據
        if tick_force != 0:
            save_json_file(code)
            action_str = "🔥 [大戶買進]" if direction == 1 else "💀 [大戶賣出]"
            print(
                f"{action_str} {code} | 價格: {price} | 張數: {volume} | 當前時段累計主力力道: {cache['force'][-1]}張"
            )


def main():
    api = sj.Shioaji()
    print("正在透過 API Key 登入永豐金證券伺服器...")
    api.login(api_key=API_KEY, secret_key=SECRET_KEY)

    # 執行階段一：下載並洗鍊底圖，塞入快取
    run_history_wash(api)

    # print("\n--------------------------------------------------")
    # print("🚀 [階段二] 歷史底圖配置完畢，無縫啟動即時串流監控...")
    # print("--------------------------------------------------")
    # api.on_tick_stk_v1()(on_tick_callback)

    # for code in TARGET_STOCKS:
    #     try:
    #         contract = api.Contracts.Stocks[code]
    #         api.quote.subscribe(  # type: ignore
    #             contract,
    #             quote_type=sj.constant.QuoteType.Tick,
    #             version=sj.constant.QuoteVersion.v1,
    #         )
    #         print(f"成功即時訂閱: {code}")
    #     except Exception as e:
    #         print(f"標的 {code} 即時訂閱失敗: {e}")

    # try:
    #     while True:
    #         time.sleep(1)
    # except KeyboardInterrupt:
    #     print("\n使用者終止程式，正在關閉串流...")
    #     for code in TARGET_STOCKS:
    #         contract = api.Contracts.Stocks[code]
    #         api.quote.unsubscribe(  # type: ignore
    #             contract,
    #             quote_type=sj.constant.QuoteType.Tick,
    #             version=sj.constant.QuoteVersion.v1,
    #         )
    #     api.logout()
    #     print("已安全登出。")


if __name__ == "__main__":
    main()
