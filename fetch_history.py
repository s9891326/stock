"""長期回測資料：2022 年起約 200 檔的還原日 K（證交所、櫃買中心公開資料，不佔 shioaji 流量）。

- 每天各抓一次上市、上櫃全市場收盤行情，存在 history_cache/（不進 git），重跑只補缺的日期。
- 股票取 UNIVERSE_START ~ START 前一天成交額最大的 UNIVERSE_SIZE 檔：只用回測開始前的資料挑選，
  之後下市的也保留，避免只挑到後來漲得好、活下來的股票。
- 價格經除權息、減資、面額變更還原（作法與網頁「還原」相同）；還原後單日漲跌超過 10% 的會列出來供檢查。
- 輸出 data/history.json：{"dates": [...], "stocks": [{code, name, open, high, low, close, volume}]}，
  各欄位對齊 dates，沒有成交的日子為 null。
- 只在本機手動執行，不在排程內：python fetch_history.py，再 python backtest.py --long。
"""
import datetime
import gzip
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

from fetch_market import check, get_json, num, tpex_params, twse_params

UNIVERSE_START = datetime.date(2021, 10, 1)
START = datetime.date(2022, 1, 1)
UNIVERSE_SIZE = 200
REQUEST_INTERVAL = 2  # 秒；證交所約每 5 秒 3 次以上會被擋
MAX_FAILS = 3
CACHE_DIR = "history_cache"
OUTPUT = "data/history.json"
TWSE = "https://www.twse.com.tw/rwd/zh/"
TPEX = "https://www.tpex.org.tw/www/zh-tw/"
COMMON_STOCK = re.compile(r"[1-9]\d{3}")  # 普通股（不含 ETF、特別股、權證）


def quote_row(code, name, prices, shares, value, change):
    """[代號, 名稱, 開, 高, 低, 收, 量(張), 成交額, 漲跌價差]；不比價（除權息、減資等）的漲跌價差為 None。"""
    return [code, name.strip(), *map(num, prices), round(num(shares) / 1000), num(value), change]


def fetch_twse(date):
    d = get_json(TWSE + "afterTrading/MI_INDEX", {**twse_params(date), "type": "ALLBUT0999"}, REQUEST_INTERVAL)
    if d.get("stat") != "OK":
        return []
    check(d["date"] == date.replace("-", ""), "證交所收盤行情日期")
    table = next(t for t in d["tables"] if "證券代號" in (t.get("fields") or []))
    f = {name: i for i, name in enumerate(table["fields"])}
    rows = []
    for r in table["data"]:
        if COMMON_STOCK.fullmatch(r[0]) and num(r[f["收盤價"]]) is not None:
            sign = re.sub(r"<[^>]+>", "", r[f["漲跌(+/-)"]]).strip()
            diff = num(r[f["漲跌價差"]])
            change = None if sign == "X" else -diff if sign == "-" else diff
            rows.append(quote_row(r[0], r[1], [r[f[k]] for k in ("開盤價", "最高價", "最低價", "收盤價")],
                                  r[f["成交股數"]], r[f["成交金額"]], change))
    return rows


def fetch_tpex(date):
    d = get_json(TPEX + "afterTrading/otc", {**tpex_params(date), "type": "EW"}, REQUEST_INTERVAL)
    check(d["date"] == date.replace("-", ""), "櫃買收盤行情日期")
    table = d["tables"][0]
    f = {name.strip(): i for i, name in enumerate(table["fields"])}
    return [
        quote_row(r[0], r[1], [r[f[k]] for k in ("開盤", "最高", "最低", "收盤")],
                  r[f["成交股數"]], r[f["成交金額(元)"]], num(r[f["漲跌"]]))
        for r in table["data"] if COMMON_STOCK.fullmatch(r[0]) and num(r[f["收盤"]]) is not None
    ]


def cache_path(market, date):
    return f"{CACHE_DIR}/{market}/{date}.json.gz"


def download(market, fetch, dates):
    os.makedirs(f"{CACHE_DIR}/{market}", exist_ok=True)
    missing = [d for d in dates if not os.path.exists(cache_path(market, d))]
    print(f"[{market}] 待抓 {len(missing)} 天", flush=True)
    fails = 0
    for i, date in enumerate(missing, 1):
        try:
            rows = fetch(date)
        except Exception as e:
            fails += 1
            print(f"[{market}] {date} 抓取失敗，下次再補：{e}", flush=True)
            if fails >= MAX_FAILS:
                raise RuntimeError(f"[{market}] 連續 {MAX_FAILS} 天抓取失敗，停止（已抓的保留，重跑即可接續）")
            continue
        fails = 0
        with gzip.open(cache_path(market, date), "wt", encoding="utf-8") as f:  # 休市日存空陣列，不再重抓
            json.dump(rows, f, ensure_ascii=False)
        if i % 100 == 0:
            print(f"[{market}] {i}/{len(missing)}（{date}）", flush=True)


def roc_date(text):
    """民國日期（111年01月12日、111/01/12、1110112）轉成 2022-01-12。"""
    digits = re.sub(r"\D", "", text)
    return f"{int(digits[:-4]) + 1911}-{digits[-4:-2]}-{digits[-2:]}"


def fetch_factors(end, start=START):
    """{代號: {生效日: 還原係數}}，係數 = 參考價 ÷ 前收盤價。各表前五欄順序相同：日期、代號、名稱、前收盤價、參考價。"""
    tables = []
    for year in range(start.year, end.year + 1):  # 除權息筆數多，逐年抓
        a, b = max(datetime.date(year, 1, 1), start), min(datetime.date(year, 12, 31), end)
        tables += [(TWSE + "exRight/TWT49U", a, b), (TPEX + "bulletin/exDailyQ", a, b)]
    tables += [(url, start, end) for url in (
        TWSE + "reducation/TWTAUU", TWSE + "change/TWTB8U", TPEX + "bulletin/revivt", TPEX + "bulletin/pvChgRslt")]
    factors = {}
    for url, a, b in tables:
        fmt = "%Y%m%d" if url.startswith(TWSE) else "%Y/%m/%d"
        d = get_json(url, {"startDate": a.strftime(fmt), "endDate": b.strftime(fmt), "response": "json"}, REQUEST_INTERVAL)
        if url.startswith(TWSE) and d["stat"] != "OK":  # 期間內沒有資料時沒有 data 欄位
            check("沒有符合條件的資料" in d["stat"], url)
            continue
        for r in d["data"] if url.startswith(TWSE) else d["tables"][0]["data"]:
            before, ref = num(r[3]), num(r[4])
            if before and ref:
                factors.setdefault(r[1].strip(), {})[roc_date(r[0])] = ref / before
    return factors


def build(dates, end):
    days = {}
    for date in dates:
        rows = []
        for market in ("TSE", "OTC"):
            if os.path.exists(cache_path(market, date)):
                with gzip.open(cache_path(market, date), "rt", encoding="utf-8") as f:
                    rows += json.load(f)
        if rows:
            days[date] = rows
    start = START.isoformat()
    value = {}
    for date, rows in days.items():
        if date < start:
            for r in rows:
                value[r[0]] = value.get(r[0], 0) + r[7]
    codes = sorted(sorted(value, key=value.get, reverse=True)[:UNIVERSE_SIZE])
    trading = [d for d in days if d >= start]
    by_day = [{r[0]: r for r in days[d]} for d in trading]  # 一檔同一天只會在上市或上櫃其中一邊
    factors = fetch_factors(end)

    stocks = []
    for code in codes:
        bars = [day.get(code) for day in by_day]
        if not any(bars):
            continue
        events = sorted(factors.get(code, {}).items())
        adj = []
        for date, bar in zip(trading, bars):
            factor = 1
            for ex_date, f in events:
                if date < ex_date:
                    factor *= f
            adj.append(bar and [round(p * factor, 2) for p in bar[2:6]])
        # 檢查：交易所公布的漲跌價差反推的參考價，應等於前收盤 × 期間內的還原係數
        prev = None
        for date, bar, a in zip(trading, bars, adj):
            if bar is None:
                continue
            if prev:
                expect = prev[1][5]
                for ex_date, f in events:
                    if prev[0] < ex_date <= date:
                        expect *= f
                if bar[8] is not None and abs((bar[5] - bar[8]) / expect - 1) > 0.006:
                    print(f"[檢查] {code} {bar[1]} {date} 參考價 {bar[5] - bar[8]:.2f}，還原推算 {expect:.2f}")
                elif abs(a[3] / prev[2][3] - 1) > 0.105:
                    print(f"[檢查] {code} {bar[1]} {date} 還原後單日漲跌 {(a[3] / prev[2][3] - 1) * 100:.1f}%")
            prev = (date, bar, a)
        last = next(b for b in reversed(bars) if b)
        stocks.append({
            "code": code, "name": last[1],
            **{k: [a and a[i] for a in adj] for i, k in enumerate(("open", "high", "low", "close"))},
            "volume": [b and b[6] for b in bars],
        })
    with open(OUTPUT, "w", encoding="utf-8") as f:
        json.dump({"dates": trading, "stocks": stocks}, f, ensure_ascii=False, separators=(",", ":"))
    ended = [s["code"] for s in stocks if s["close"][-1] is None]
    print(f"[成功] {len(stocks)} 檔、{len(trading)} 個交易日（{trading[0]} ~ {trading[-1]}），"
          f"最後一天沒有成交（下市或停牌）：{ended}")


def main():
    end = datetime.date.today() - datetime.timedelta(days=1)  # 今天可能還沒公布
    dates = [d.isoformat() for d in (UNIVERSE_START + datetime.timedelta(days=i) for i in range((end - UNIVERSE_START).days + 1))
             if d.weekday() < 5]
    with ThreadPoolExecutor() as ex:  # 兩個網站同時抓，各自間隔
        for job in [ex.submit(download, "TSE", fetch_twse, dates), ex.submit(download, "OTC", fetch_tpex, dates)]:
            job.result()
    build(dates, end)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
