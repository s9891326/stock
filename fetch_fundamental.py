"""基本面資料：月營收、季報（營收、毛利、營業利益、EPS）、歷年股利（公開資訊觀測站，不佔 shioaji 流量）。

- 月營收、季報抓全市場彙總表，每一期只要幾個請求；股利只能逐檔查詢。
- 只在公布期間抓：月營收為次月 1～15 日（法定 10 日前），季報為季後第一天到法定期限後幾天。
  期間內每次執行檢查一次，還有自選股沒公布就下次再抓；期間結束仍查無某檔（如上市前的期間）記為 null，之後不再抓。
- 股利每 DIVIDEND_REFRESH_DAYS 天重抓一次。ETF（代號 00 開頭）沒有這些資料，略過。
- 欄位對不上（網站改版、被擋）或連線失敗時停止抓取、保存已抓到的部分（不覆寫成空的），並以錯誤結束讓排程顯示失敗。
- 輸出 data/fundamental/{code}.json：
  revenue  {"period": ["2026-11", ...], "revenue": 當月營收（千元）, "yoy": 去年同月增減（%）}
  quarter  {"period": ["2026Q3", ...], "revenue", "gross", "operating": 營收、毛利、營業利益（千元）, "eps": 元}
           皆為財報上的「當年累計」值，單季值由前端相減
  dividend {"year": [2025, ...], "cash", "stock": 現金、股票股利（元/股，依股利所屬年度加總）, "checked": 上次查詢日}
"""
import datetime
import io
import json
import math
import os
import re
import sys
import time

import pandas as pd
import requests

from config import TARGET_STOCKS

REVENUE_MONTHS = 24
QUARTERS = 9  # 前端顯示近 8 季單季值，多一季供最舊一季相減
DIVIDEND_YEARS = 10
DIVIDEND_REFRESH_DAYS = 7
REQUEST_INTERVAL = 5  # 秒，觀測站查詢太頻繁會暫時擋下
RETRIES = 3
OUT_DIR = "data/fundamental"
MOPS = "https://mopsov.twse.com.tw"
HEADERS = {"User-Agent": "Mozilla/5.0"}
TW_TZ = datetime.timezone(datetime.timedelta(hours=8))

# 季報公布期間結束日：法定期限（5/15、8/14、11/14、隔年 3/31）後幾天
QUARTER_CLOSE = {1: (5, 20), 2: (8, 19), 3: (11, 19), 4: (4, 5)}
DIV_CASH = ["盈餘分配之現金股利(元/股)", "法定盈餘公積發放之現金(元/股)", "資本公積發放之現金(元/股)"]
DIV_STOCK = ["盈餘轉增資配股(元/股)", "法定盈餘公積轉增資配股(元/股)", "資本公積轉增資配股(元/股)"]


def request(method, url, **kwargs):
    """回傳 HTML；404（該期尚未產生）回傳 None。"""
    for attempt in range(RETRIES):
        time.sleep(REQUEST_INTERVAL * (attempt + 1))
        try:
            r = requests.request(method, url, headers=HEADERS, timeout=60, **kwargs)
            if r.status_code == 404:
                return None
            r.raise_for_status()
            break
        except requests.RequestException:  # 公開資訊觀測站偶爾 502 / 連線失敗，重試後仍失敗才往上拋
            if attempt == RETRIES - 1:
                raise
    return r.content.decode("cp950", errors="replace") if "/nas/" in url else r.text


def mops_query(page, **params):
    return request("POST", f"{MOPS}/mops/web/ajax_{page}",
                   data={"encodeURIComponent": 1, "step": 1, "firstin": 1, "off": 1, **params})


def num(value):
    try:
        v = float(str(value).replace(",", "").strip())
    except ValueError:  # "--"、""：無此項目
        return None
    return None if math.isnan(v) else v


def tables(html, *required):
    """回傳含所有 required 欄位的表格；多層欄名取最後一層並去掉空白。"""
    try:
        found = pd.read_html(io.StringIO(html), flavor="lxml")
    except ValueError:  # 頁面沒有表格
        found = []
    out = []
    for t in found:
        t.columns = [re.sub(r"\s", "", str(c[-1] if isinstance(c, tuple) else c)) for c in t.columns]
        if all(k in t.columns for k in required):
            out.append(t)
    return out


def fail(html, what):
    text = re.sub(r"\s+", " ", re.sub(r"<script.*?</script>|<[^>]+>", " ", html, flags=re.S)).strip()
    raise ValueError(f"{what} 找不到預期的欄位，網站可能改版或暫時擋下查詢：{text[:100]}")


def fetch_revenue(period):
    """period 如 2026-11；上市、上櫃各分國內與國外（KY）公司共 4 份。"""
    y, m = map(int, period.split("-"))
    rows = {}
    for market in ("sii", "otc"):
        for kind in (0, 1):
            html = request("GET", f"{MOPS}/nas/t21/{market}/t21sc03_{y - 1911}_{m}_{kind}.html")
            if html is None or "查無資料" in html:
                return None
            found = tables(html, "公司代號", "當月營收", "去年同月增減(%)")
            if not found:
                fail(html, f"{period} 月營收")
            for t in found:
                for code, revenue, yoy in zip(t["公司代號"], t["當月營收"], t["去年同月增減(%)"]):
                    rows[str(code).strip()] = (num(revenue), num(yoy))
    return rows


def fetch_quarter(period):
    """period 如 2026Q3；綜合損益表彙總表依產業格式分成多張表，金融業等沒有營收 / 毛利，只取 EPS。"""
    y, q = int(period[:4]), int(period[-1])
    general = ["營業收入", "營業毛利（毛損）淨額", "營業利益（損失）"]
    rows = {}
    for market in ("sii", "otc"):
        html = mops_query("t163sb04", isQuery="Y", TYPEK=market, year=y - 1911, season=f"0{q}")
        if html is None or "查詢無資料" in html:
            return None
        found = tables(html, "公司代號")
        if not any(set(general) <= set(t.columns) for t in found):
            fail(html, f"{period} 綜合損益表")
        for t in found:
            eps = next((c for c in t.columns if c.startswith("基本每股盈餘")), None)
            if eps is None:
                fail(html, f"{period} 綜合損益表 EPS")
            has_general = set(general) <= set(t.columns)
            for _, r in t.iterrows():
                values = [num(r[k]) for k in general] if has_general else [None] * 3
                rows[str(r["公司代號"]).strip()] = (*values, num(r[eps]))
    return rows


def fetch_dividend(code, today):
    """{西元年: (現金股利, 股票股利)}，依股利所屬年度加總（季配息的公司一年有多筆）。"""
    roc = today.year - 1911
    html = mops_query("t05st09_2", queryName="co_id", inpuType="co_id", TYPEK="all", isnew="false",
                      co_id=code, date1=roc - DIVIDEND_YEARS + 1, date2=roc, qryType=1)
    if html is None:
        raise ValueError(f"{code} 股利查詢回傳 404")
    if "查詢無資料" in html or "公司不存在" in html:
        return {}
    found = tables(html, "股利所屬年(季)度", "股利所屬期間", "期別", *DIV_CASH, *DIV_STOCK)
    if not found:
        fail(html, f"{code} 股利")
    years, seen = {}, set()
    for _, r in found[0].iterrows():
        m = re.match(r"(\d+)年", str(r["股利所屬年(季)度"]))
        key = (str(r["股利所屬年(季)度"]), str(r["股利所屬期間"]), str(r["期別"]))
        if not m or key in seen:  # 同一期別只算一次
            continue
        seen.add(key)
        cash, stock = years.get(int(m[1]) + 1911, (0, 0))
        years[int(m[1]) + 1911] = (cash + sum(num(r[k]) or 0 for k in DIV_CASH),
                                   stock + sum(num(r[k]) or 0 for k in DIV_STOCK))
    return years


def month_periods(today):
    """近 REVENUE_MONTHS 個已開始公布的月份（由近到遠）與公布期間結束日（次月 15 日）。"""
    y, m = today.year, today.month
    out = []
    for _ in range(REVENUE_MONTHS):
        close = datetime.date(y, m, 15)
        y, m = (y, m - 1) if m > 1 else (y - 1, 12)
        out.append((f"{y}-{m:02d}", close))
    return out


def quarter_periods(today):
    """近 QUARTERS 個已開始公布的季度（由近到遠）與公布期間結束日。"""
    y, q = today.year, (today.month - 1) // 3
    if q == 0:
        y, q = y - 1, 4
    out = []
    for _ in range(QUARTERS):
        m, d = QUARTER_CLOSE[q]
        out.append((f"{y}Q{q}", datetime.date(y + (q == 4), m, d)))
        y, q = (y, q - 1) if q > 1 else (y - 1, 4)
    return out


PERIODIC = {
    "revenue": (fetch_revenue, month_periods, ["revenue", "yoy"]),
    "quarter": (fetch_quarter, quarter_periods, ["revenue", "gross", "operating", "eps"]),
}


def load_json(path):
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def save(code, data, keep):
    """依期間排序，只保留 keep 內的期間。"""
    for name, (_, _, fields) in PERIODIC.items():
        ds = data.get(name)
        if ds:
            order = sorted((p, i) for i, p in enumerate(ds["period"]) if p in keep[name])
            data[name] = {"period": [p for p, _ in order], **{k: [ds[k][i] for _, i in order] for k in fields}}
    with open(f"{OUT_DIR}/{code}.json", "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)


def update_periodic(name, wanted, data, today):
    fetch, _, fields = PERIODIC[name]
    for period, close in wanted:  # 由近到遠，先補最新的
        pending = [c for c in data if period not in data[c].get(name, {}).get("period", [])]
        if not pending:
            continue
        closed = today > close
        rows = fetch(period)
        if rows is None:
            if closed:
                raise ValueError(f"{period} 已過公布期間仍查無資料")
            print(f"[{name}] {period} 尚未公布，下次再補")
            continue
        added = 0
        for code in pending:
            if code in rows or closed:  # 公布期間內還沒公布的下次再抓
                ds = data[code].setdefault(name, {"period": [], **{k: [] for k in fields}})
                ds["period"].append(period)
                for k, v in zip(fields, rows.get(code, (None,) * len(fields))):
                    ds[k].append(v)
                added += code in rows
        print(f"[{name}] {period} 新增 {added} 檔，{len(pending) - added} 檔{'查無資料' if closed else '尚未公布'}")


def update_dividends(data, today):
    for code in data:
        div = data[code].get("dividend")
        if div and (today - datetime.date.fromisoformat(div["checked"])).days < DIVIDEND_REFRESH_DAYS:
            continue
        years = fetch_dividend(code, today)
        data[code]["dividend"] = {
            "year": sorted(years),
            "cash": [round(years[y][0], 4) for y in sorted(years)],
            "stock": [round(years[y][1], 4) for y in sorted(years)],
            "checked": today.isoformat(),
        }
        print(f"[dividend] {code} {len(years)} 個年度")


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    today = datetime.datetime.now(TW_TZ).date()
    codes = [c for c in dict.fromkeys(TARGET_STOCKS) if not c.startswith("00")]
    data = {code: load_json(f"{OUT_DIR}/{code}.json") or {} for code in codes}
    wanted = {name: periods(today) for name, (_, periods, _) in PERIODIC.items()}

    error = None
    try:
        for name in PERIODIC:
            update_periodic(name, wanted[name], data, today)
        update_dividends(data, today)
    except Exception as e:
        error = f"抓取失敗：{e}"

    keep = {name: {p for p, _ in w} for name, w in wanted.items()}
    for code in codes:
        if data[code]:
            save(code, data[code], keep)
    if error:
        print(error)
        sys.exit(1)
    print(f"[成功] 已更新 {len(codes)} 檔基本面資料")


if __name__ == "__main__":
    main()
