import os
import sys
import json
import datetime
import re
import numpy as np
import pandas as pd
import requests
import shioaji as sj

from config import *
from market_calendar import is_market_closed, update_holidays

LOOKBACK_DAYS = 60  # 逐筆 tick 期間：大戶力道與 60 分 K
HISTORY_DAYS = 371  # 日 K 歷史期間（1 分 K 聚合，比 tick 省流量）；52 週 + 1 週緩衝，供 52 週高低
# 大戶單門檻依個股調整：前 20 個交易日的主動單(掃單還原後)由大到小累加、佔成交額 40% 處的單筆金額，
# 但不低於當日均價 2 張。固定金額門檻在大型股太低(台積電 500 萬僅約 2.5 張)、小型股幾乎沒有大單
BIG_ORDER_SHARE = 0.4
BIG_ORDER_WINDOW = 20
BIG_ORDER_MIN_LOTS = 2
TW_TZ = datetime.timezone(datetime.timedelta(hours=8))  # CI 主機為 UTC，更新時間需轉台灣時間
EX_RIGHTS_PATH = "data/ex_rights.json"
ALL_STOCKS_PATH = "data/all_stocks.json"
# 大盤指數：輸出 data/index/{代號}.json，供頂端大盤漲跌與個股圖疊加比較（個股依 exchange 對應上市 / 上櫃指數）
INDEXES = {"TSE": ("001", "加權"), "OTC": ("101", "櫃買")}


def merge_payload(old, new):
    """用 new 的日期取代 old 中同日期的 K 棒，其餘 K 棒保留。"""
    new_days = set(new["date"])
    keep = [i for i, d in enumerate(old["date"]) if d not in new_days]
    merged = dict(new)
    for k, v in new.items():
        if isinstance(v, list):
            # 舊檔缺少的新欄位（如 volume）補 null，等下次完整重建補齊
            old_col = old.get(k, [None] * len(old["timeline"]))
            merged[k] = [old_col[i] for i in keep] + v
    return merged


def infer_dates(timeline, today):
    """舊格式檔只有 "MM/DD" 標籤：從最後一根往前推年份（舊檔期間 < 1 年，往前遇到月日變大即跨年）。"""
    year = today.year if timeline[-1][:5] <= today.strftime("%m/%d") else today.year - 1
    dates, prev = [], None
    for label in reversed(timeline):
        md = label[:5]
        if prev is not None and md > prev:
            year -= 1
        prev = md
        dates.append(f"{year}-{md.replace('/', '-')}")
    return dates[::-1]


def load_payload(code, timeframe):
    path = f"data/{timeframe}/{code}.json"
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        payload = json.load(f)
    # 舊格式檔沒有 date 欄位；全部資料完整重建過一次後，這段與 infer_dates 可刪除
    if "date" not in payload and payload["timeline"]:
        payload["date"] = infer_dates(payload["timeline"], datetime.date.today())
    return payload


def has_history(code):
    """既有資料是否完整可供增量合併（新增的股票或舊格式檔需要完整回補）。"""
    payloads = [load_payload(code, tf) for tf in ("60m", "1d")]
    return all(p and "big_buy" in p for p in payloads)


def roc_to_iso(text):
    """民國日期 "115年03月17日" / "115/03/17" 轉成 "2026-03-17"。"""
    y, m, d = re.findall(r"\d+", text)
    return f"{int(y) + 1911}-{m}-{d}"


def fetch_ex_rights(codes, start, end):
    """證交所與櫃買中心的除權除息計算結果表，回傳 {代號: [[除權息日, 還原係數], ...]}。
    還原係數 = 除權息參考價 ÷ 除權息前收盤價；除權息日之前的價格乘上係數即為還原價。"""
    twse = requests.get(
        "https://www.twse.com.tw/rwd/zh/exRight/TWT49U",
        params={"startDate": start.strftime("%Y%m%d"), "endDate": end.strftime("%Y%m%d"), "response": "json"},
        timeout=30,
    ).json()
    tpex = requests.get(
        "https://www.tpex.org.tw/www/zh-tw/bulletin/exDailyQ",
        params={"startDate": start.strftime("%Y/%m/%d"), "endDate": end.strftime("%Y/%m/%d"), "response": "json"},
        timeout=30,
    ).json()
    # 兩張表前五欄順序相同：除權息日、代號、名稱、除權息前收盤價、除權息參考價
    events = {}
    for row in twse["data"] + tpex["tables"][0]["data"]:
        code = row[1].strip()
        if code in codes:
            before, ref = (float(v.replace(",", "")) for v in row[3:5])
            events.setdefault(code, []).append([roc_to_iso(row[0]), round(ref / before, 6)])
    return events


def update_ex_rights(codes, start, end):
    """更新 data/ex_rights.json；抓取失敗時沿用上次的檔案，不影響 K 線資料。"""
    try:
        events = fetch_ex_rights(set(codes), start, end)
    except Exception as e:
        print(f"[提示] 除權息資料抓取失敗，沿用上次的 {EX_RIGHTS_PATH}: {e}")
        if not os.path.exists(EX_RIGHTS_PATH):
            return {}
        with open(EX_RIGHTS_PATH, encoding="utf-8") as f:
            return json.load(f)["events"]
    with open(EX_RIGHTS_PATH, "w", encoding="utf-8") as f:
        json.dump({
            "updated_at": datetime.datetime.now(TW_TZ).strftime("%m/%d %H:%M"),
            "events": events,
        }, f, ensure_ascii=False)
    print(f"[成功] 除權息資料：{sum(map(len, events.values()))} 筆")
    return events


def write_manifest(codes, ex_rights):
    """輸出前端股票清單 data/stocks.json：WATCHLIST_GROUPS 是唯一的股票來源。"""
    stocks = []
    for code in codes:
        payload = load_payload(code, "1d")
        if payload:
            item = {"code": code, "name": payload.get("name", "")}
            close = payload["close"]
            if len(close) >= 2 and close[-2]:
                # 除權息當天與參考價比較（與官方漲跌幅相同），不把配息算成下跌
                factor = dict(ex_rights.get(code, [])).get(payload["date"][-1], 1)
                item["close"] = close[-1]
                item["change_pct"] = round((close[-1] / (close[-2] * factor) - 1) * 100, 2)
            stocks.append(item)
    # 分組只留有資料的股票；空的組照樣保留，網頁才看得到
    has_data = {s["code"] for s in stocks}
    groups = [{"name": g["name"], "codes": [c for c in g["codes"] if c in has_data]} for g in WATCHLIST_GROUPS]
    with open("data/stocks.json", "w", encoding="utf-8") as f:
        json.dump({"groups": groups, "stocks": stocks}, f, ensure_ascii=False)


def write_all_stocks(api):
    """全市場代號名稱表，供網頁編輯模式新增股票時自動完成：上市櫃股票（含特別股）與 ETF，排除權證、可轉債、ETN、興櫃。"""
    names = {
        c.code: c.name
        for contracts in (api.Contracts.Stocks.TSE, api.Contracts.Stocks.OTC)
        for c in contracts
        if re.fullmatch(r"\d{4}[A-Z]?|00\d{3}[A-Z]?", c.code)
    }
    if not names:  # 合約沒下載到時保留上次的表
        print("[提示] 取不到股票合約，全市場代號表保留原檔。")
        return
    with open(ALL_STOCKS_PATH, "w", encoding="utf-8") as f:
        json.dump(dict(sorted(names.items())), f, ensure_ascii=False, separators=(",", ":"))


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
        "exchange": contract.exchange.value,  # TSE 上市 / OTC 上櫃，前端據此疊加對應的大盤指數
        "timeframe": timeframe,
        "timeframe_label": label,
        "updated_at": datetime.datetime.now(TW_TZ).strftime("%m/%d %H:%M"),
        "timeline": timeline,  # 圖表顯示用標籤，不含年份
        "date": df.index.strftime("%Y-%m-%d").tolist(),  # 對齊、合併資料用
        "open": df["open"].tolist(),
        "high": df["high"].tolist(),
        "low": df["low"].tolist(),
        "close": df["close"].tolist(),
        "volume": df["volume"].astype(int).tolist(),
        # 早於 tick 期間的日 K 無大戶資料，輸出 null
        "force": nullable_ints(df["force"]),
        "big_buy": nullable_ints(df["big_buy"]),
        "big_sell": nullable_ints(df["big_sell"]),
        "turnover": nullable_ints(df["turnover"]),
    }


def nullable_ints(series):
    return [None if pd.isna(v) else int(v) for v in series]


def save_chart_payload(code, timeframe, payload):
    os.makedirs(f"data/{timeframe}", exist_ok=True)
    with open(f"data/{timeframe}/{code}.json", "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)


def weighted_quantile(values, share):
    """主動單金額由大到小累加到總額 share 時的單筆金額：≥ 此金額的單合計約佔成交額 share。"""
    v = np.sort(values)[::-1]
    return float(v[np.searchsorted(np.cumsum(v) / v.sum(), share)])


def mark_big_orders(day_orders, carried=None):
    """依每日門檻標出大戶單，算出力道與金額欄位。day_orders 為依日期排序的每日主動單。
    當日門檻只用前 BIG_ORDER_WINDOW 個交易日計算(不看當日及之後)；沒有前期資料時用 carried
    (上次完整重建存下的門檻)，仍沒有才用當日。回傳全部主動單，以及含最後一天算出、供下一個交易日用的門檻。"""
    marked = []
    for i, o in enumerate(day_orders):
        prior = day_orders[max(0, i - BIG_ORDER_WINDOW):i]
        if prior:
            base = weighted_quantile(pd.concat(prior)["value"].to_numpy(), BIG_ORDER_SHARE)
        else:
            base = carried or weighted_quantile(o["value"].to_numpy(), BIG_ORDER_SHARE)
        # value / volume = 當日均價 1 張的金額
        threshold = max(base, BIG_ORDER_MIN_LOTS * o["value"].sum() / o["volume"].sum())
        is_big = o["value"] >= threshold
        o = o.assign(
            force=(o["volume"] * o["direction"]).where(is_big, 0),
            # 大戶買進/賣出金額(僅大戶單);總成交金額為全部主動單加總
            big_buy=o["value"].where(is_big & (o["direction"] == 1), 0.0),
            big_sell=o["value"].where(is_big & (o["direction"] == -1), 0.0),
            turnover=o["value"],
        )
        marked.append(o)
    recent = pd.concat(day_orders[-BIG_ORDER_WINDOW:])["value"].to_numpy()
    return pd.concat(marked, ignore_index=True), weighted_quantile(recent, BIG_ORDER_SHARE)


def aggregate_timeframe(df_price, df_force, rule):
    """K 線由全部 tick 聚合(含集合競價),大戶力道由還原後主動單加總後對齊 K 棒。"""
    ohlc_agg = {
        "open": ("price", "first"),
        "high": ("price", "max"),
        "low": ("price", "min"),
        "close": ("price", "last"),
        "volume": ("volume", "sum"),
    }
    df = df_price.resample(rule).agg(**ohlc_agg).dropna(subset=["open"])
    force = df_force["force"].resample(rule).sum()
    df["force"] = force.reindex(df.index).fillna(0).astype(int)
    # 大戶買賣比 / 大戶差比所需的金額欄位:大戶買進額、大戶賣出額、總成交額(元)
    for col in ["big_buy", "big_sell", "turnover"]:
        agg = df_force[col].resample(rule).sum()
        df[col] = agg.reindex(df.index).fillna(0).round().astype("int64")
    return df


def fetch_daily_history(api, contract, start, end):
    """以 1 分 K 聚合出 [start, end] 的日 K（開高低收量），供 tick 期間之前的歷史使用。"""
    kbars = api.kbars(
        contract=contract, start=start.strftime("%Y-%m-%d"), end=end.strftime("%Y-%m-%d")
    )
    df = pd.DataFrame({**kbars})
    if df.empty:
        return df
    df["ts"] = pd.to_datetime(df["ts"])
    return (
        df.set_index("ts")
        .resample("1D")
        .agg(open=("Open", "first"), high=("High", "max"), low=("Low", "min"),
             close=("Close", "last"), volume=("Volume", "sum"))
        .dropna(subset=["open"])
    )


def fetch_index_bars(api, contract, start, end):
    """指數 1 分 K 聚合成日 K 與 60 分 K（開高低收）。kbars 的時間是該分鐘的結束時間（首根 09:01、收盤 13:30），
    減 1 分鐘後才與個股 60 分 K 的區間（09:00 ~ 09:59 ...）對齊。"""
    kbars = api.kbars(
        contract=contract, start=start.strftime("%Y-%m-%d"), end=end.strftime("%Y-%m-%d")
    )
    df = pd.DataFrame({**kbars})
    if df.empty:
        return None
    df = df.set_index(pd.to_datetime(df["ts"]) - pd.Timedelta(minutes=1))
    agg = dict(open=("Open", "first"), high=("High", "max"), low=("Low", "min"), close=("Close", "last"))
    return {
        "1d": df.resample("1D").agg(**agg).dropna(subset=["open"]),
        "60m": df.resample("60Min").agg(**agg).dropna(subset=["open"]).between_time("09:00", "13:35"),
    }


def index_payload(df, timeframe):
    fmt = "%m/%d" if timeframe == "1d" else "%m/%d %H:%M"
    return {
        "timeline": df.index.strftime(fmt).tolist(),
        "date": df.index.strftime("%Y-%m-%d").tolist(),
        **{col: df[col].round(2).tolist() for col in ("open", "high", "low", "close")},
    }


def update_indexes(api, end_date, tick_start, today_only):
    """大盤指數：完整重建抓 HISTORY_DAYS 的日 K（60 分 K 只留 tick 期間，與個股相同）；--today 只抓今天並合併。"""
    os.makedirs("data/index", exist_ok=True)
    for key, (code, name) in INDEXES.items():
        path = f"data/index/{key}.json"
        try:
            old = None
            if today_only and os.path.exists(path):
                with open(path, encoding="utf-8") as f:
                    old = json.load(f)
            contract = getattr(api.Contracts.Indexs, key)[code]
            start = end_date if old else end_date - datetime.timedelta(days=HISTORY_DAYS)
            bars = fetch_index_bars(api, contract, start, end_date)
            if quota_exhausted(api):
                print(f"[中止] shioaji 今日流量已用完，{name}指數保留原資料。")
                return
            if bars is None:
                print(f"[提示] {name}指數期間內無 K 線資料。")
                continue
            bars["60m"] = bars["60m"][bars["60m"].index.date >= tick_start]
            payload = {"code": key, "name": name, "updated_at": datetime.datetime.now(TW_TZ).strftime("%m/%d %H:%M")}
            for tf, df in bars.items():
                payload[tf] = index_payload(df, tf)
                if old:
                    payload[tf] = merge_payload(old[tf], payload[tf])
            with open(path, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False)
            print(f"[成功] {name}指數：日K {len(payload['1d']['date'])} 根、60分K {len(payload['60m']['date'])} 根")
        except Exception as e:
            print(f"[失敗] {name}指數: {e}")


def quota_exhausted(api):
    """shioaji 每日流量用完後，查詢會回傳空資料，抓到一半的股票不可寫檔。"""
    return api.usage().remaining_bytes <= 0


# =======================================================


def main():
    today = datetime.datetime.now(TW_TZ).date()
    update_holidays(today)
    if is_market_closed(today) and "--force" not in sys.argv:
        print(f"[略過] {today} 休市，不登入也不抓資料（--force 可強制執行）。")
        return
    api = sj.Shioaji()
    api.login(api_key=API_KEY, secret_key=SECRET_KEY)

    os.makedirs("data", exist_ok=True)
    os.makedirs("data/60m", exist_ok=True)
    os.makedirs("data/1d", exist_ok=True)
    end_date = datetime.date.today()
    full_start = end_date - datetime.timedelta(days=LOOKBACK_DAYS)
    # --today：已有歷史的股票只重抓今天並合併（盤中排程用）；新股票自動完整回補
    today_only = "--today" in sys.argv
    codes = list(dict.fromkeys(TARGET_STOCKS))  # 去除重複代號並保留順序
    write_all_stocks(api)
    update_indexes(api, end_date, full_start, today_only)

    for code in codes:
        print(f"[開始] 開始動態精煉 {code} 的高純度大戶籌碼數據...")
        try:
            contract = api.Contracts.Stocks[code]
            all_price_dfs = []
            all_order_dfs = []

            incremental = today_only and has_history(code)
            date_range = pd.date_range(
                start=end_date if incremental else full_start, end=end_date
            )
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
                        all_price_dfs.append(df_raw[["datetime", "price", "volume"]])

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
                        all_order_dfs.append(orders)  # 大戶單門檻要用前期資料,全部日期抓完再標
                except Exception as e:
                    print(f"跳過 {date_str} 異常交易日: {e}")

            # 完整重建時，補上 tick 期間之前的日 K 歷史
            df_history = None
            if not incremental:
                df_history = fetch_daily_history(
                    api, contract,
                    end_date - datetime.timedelta(days=HISTORY_DAYS),
                    full_start - datetime.timedelta(days=1),
                )

            if quota_exhausted(api):
                print(f"[中止] shioaji 今日流量已用完，{code} 及之後的股票保留原資料。")
                break

            if not all_price_dfs:
                print(f"[提示] {code} 追蹤時段內無有效 Tick 明細。")
                continue

            df_price = pd.concat(all_price_dfs, ignore_index=True).set_index("datetime")
            # 只抓今天時,門檻沿用上次完整重建存下的(由今天之前 20 個交易日算出)
            carried = (load_payload(code, "1d") or {}).get("big_threshold") if incremental else None
            df_force, next_threshold = mark_big_orders(all_order_dfs, carried)
            df_force = df_force.set_index("datetime")

            # 滾動洗鍊成 60 分鐘 K 線結構,鎖定常規搓合時段 (09:00 ~ 13:30)
            df_60m = aggregate_timeframe(df_price, df_force, "60Min").between_time(
                "09:00", "13:35"
            )

            # 日 K:K 線含集合競價價格(開收盤價正確),力道為當日大戶單淨值
            df_1d = aggregate_timeframe(df_price, df_force, "1D")
            if df_history is not None and not df_history.empty:
                df_history = df_history[df_history.index < df_1d.index[0]]
                df_1d = pd.concat([df_history, df_1d])

            result_60m = build_chart_payload(code, contract, df_60m, "60m")
            result_1d = build_chart_payload(code, contract, df_1d, "1d")
            # 下一個交易日的大戶單門檻(元,未套 2 張下限);只抓今天時不更新,等完整重建以完整 20 日重算
            result_1d["big_threshold"] = carried if incremental else round(next_threshold)

            if incremental:
                for tf, result in (("60m", result_60m), ("1d", result_1d)):
                    old = load_payload(code, tf)
                    if old:
                        result.update(merge_payload(old, result))

            save_chart_payload(code, "60m", result_60m)
            save_chart_payload(code, "1d", result_1d)
            print(
                f"[成功] {code} 清洗完成!已輸出 60分K {len(df_60m)} 根、日K {len(df_1d)} 根。"
            )

        except Exception as e:
            print(f"[失敗] {code} 洗鍊模組崩潰: {e}")

    ex_rights = update_ex_rights(codes, end_date - datetime.timedelta(days=HISTORY_DAYS), end_date)
    write_manifest(codes, ex_rights)
    api.logout()


if __name__ == "__main__":
    main()
