"""盤後籌碼資料：三大法人、融資融券、本益比 / 殖利率 / 股價淨值比（證交所、櫃買中心公開資料，不佔 shioaji 流量）。

- 只抓自選股日 K（data/1d/{code}.json 的 date）出現過的交易日，假日不會產生空資料。
- 每個資料集各自記錄已抓到的日期；當天尚未公布（法人約 15:00、融資券約 21:00）就跳過，下次執行再補。
- 第一次執行或新增股票時往前回補，每個資料集每次最多 MAX_DATES 個交易日、請求間隔 REQUEST_INTERVAL 秒，避免被擋。
- 單一日期抓取失敗（櫃買常回 5xx 或逾時）就跳過、下次再補；三個資料集各自執行，一個失敗不影響其他。
- 同一資料集連續 MAX_FAILS 次失敗（網站掛掉、改版）才停止該資料集，保存已抓到的部分，並以錯誤結束讓排程顯示失敗。
- 輸出 data/chip/{code}.json：{資料集: {"date": [...], 欄位: [...]}}；法人、融資券單位為張，查無資料為 null。
"""
import json
import os
import sys
import time

import requests

from config import TARGET_STOCKS

MAX_DATES = 60
REQUEST_INTERVAL = 3  # 秒
RETRIES = 3
MAX_FAILS = 3  # 同一資料集連續失敗幾個日期就停止，網站掛掉時不要一直重試
CHIP_DIR = "data/chip"


def get_json(url, params, interval=REQUEST_INTERVAL):
    for attempt in range(RETRIES):
        time.sleep(interval * (attempt + 1))
        try:
            r = requests.get(url, params=params, timeout=30)
            r.raise_for_status()
            return r.json()
        except requests.RequestException:  # Actions 上櫃買常逾時、證交所偶爾 DNS 失敗，重試後仍失敗才往上拋
            if attempt == RETRIES - 1:
                raise


def num(text):
    text = str(text).replace(",", "").strip()
    try:
        return float(text)
    except ValueError:  # "-"、""、"N/A"：無本益比（虧損）等
        return None


def lots(text):
    """股數轉張數。"""
    return round(num(text) / 1000)


def check(ok, what):
    if not ok:
        raise ValueError(f"{what} 欄位格式不符，網站可能改版")


def twse_params(date):
    return {"date": date.replace("-", ""), "response": "json"}


def tpex_params(date):
    return {"date": date.replace("-", "/"), "response": "json"}


def fetch_insti(date):
    """三大法人買賣超（張）：外資（含外資自營商）、投信、自營商。"""
    twse = get_json("https://www.twse.com.tw/rwd/zh/fund/T86", {**twse_params(date), "selectType": "ALLBUT0999"})
    tpex = get_json("https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade",
                    {**tpex_params(date), "type": "Daily", "sect": "EW"})["tables"][0]
    if twse.get("stat") != "OK" or not tpex["data"]:
        return None
    rows = {}
    f = {name: i for i, name in enumerate(twse["fields"])}
    for r in twse["data"]:
        foreign = num(r[f["外陸資買賣超股數(不含外資自營商)"]]) + num(r[f["外資自營商買賣超股數"]])
        trust, dealer = num(r[f["投信買賣超股數"]]), num(r[f["自營商買賣超股數"]])
        check(foreign + trust + dealer == num(r[f["三大法人買賣超股數"]]), "證交所三大法人")
        rows[r[0].strip()] = (lots(foreign), lots(trust), lots(dealer))
    # 櫃買欄位名稱重複，依位置取：外資合計 10、投信 13、自營商合計 22、三大法人合計 23
    check(len(tpex["fields"]) == 24, "櫃買三大法人")
    for r in tpex["data"]:
        foreign, trust, dealer = num(r[10]), num(r[13]), num(r[22])
        check(foreign + trust + dealer == num(r[23]), "櫃買三大法人")
        rows[r[0].strip()] = (lots(foreign), lots(trust), lots(dealer))
    return rows


def fetch_margin(date):
    """融資餘額、融券餘額（張）。"""
    twse = get_json("https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN", {**twse_params(date), "selectType": "ALL"})
    tpex = get_json("https://www.tpex.org.tw/www/zh-tw/margin/balance", tpex_params(date))["tables"][0]
    if twse.get("stat") != "OK" or not tpex["data"]:
        return None
    rows = {}
    table = next(t for t in twse["tables"] if "融資融券彙總" in t["title"])
    # 證交所欄位名稱重複，依位置取：融資今日餘額 6、融券今日餘額 12
    check(table["fields"][6] == "今日餘額" and table["fields"][12] == "今日餘額", "證交所融資融券")
    for r in table["data"]:
        rows[r[0].strip()] = (round(num(r[6])), round(num(r[12])))
    f = {name: i for i, name in enumerate(tpex["fields"])}
    for r in tpex["data"]:
        rows[r[0].strip()] = (round(num(r[f["資餘額"]])), round(num(r[f["券餘額"]])))
    return rows


def fetch_valuation(date):
    """本益比、股價淨值比、殖利率(%)；ETF 與虧損公司無本益比。"""
    twse = get_json("https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU_d", {**twse_params(date), "selectType": "ALL"})
    tpex = get_json("https://www.tpex.org.tw/www/zh-tw/afterTrading/peQryDate", tpex_params(date))["tables"][0]
    if twse.get("stat") != "OK" or not tpex["data"]:
        return None
    rows = {}
    for fields, data in ((twse["fields"], twse["data"]), (tpex["fields"], tpex["data"])):
        f = {name: i for i, name in enumerate(fields)}
        for r in data:
            rows[r[0].strip()] = (num(r[f["本益比"]]), num(r[f["股價淨值比"]]), num(r[f["殖利率(%)"]]))
    return rows


DATASETS = {
    "insti": (fetch_insti, ["foreign", "trust", "dealer"]),
    "margin": (fetch_margin, ["margin", "short"]),
    "valuation": (fetch_valuation, ["pe", "pb", "yield"]),
}


def load_json(path):
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def save_chip(code, chip, trading_dates):
    """依日期排序，只保留日 K 期間內的日期。"""
    out = {}
    for name, (_, fields) in DATASETS.items():
        ds = chip.get(name, {"date": []})
        order = sorted((d, i) for i, d in enumerate(ds["date"]) if d in trading_dates)
        out[name] = {"date": [d for d, _ in order], **{k: [ds[k][i] for _, i in order] for k in fields}}
    with open(f"{CHIP_DIR}/{code}.json", "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)


def main():
    os.makedirs(CHIP_DIR, exist_ok=True)
    codes = list(dict.fromkeys(TARGET_STOCKS))
    dates, chips = {}, {}
    for code in codes:
        daily = load_json(f"data/1d/{code}.json")
        if not daily or "date" not in daily:
            print(f"[提示] {code} 的日 K 沒有 date 欄位，等 gen_data.py 完整重建後再抓")
            continue
        dates[code] = set(daily["date"])
        chips[code] = load_json(f"{CHIP_DIR}/{code}.json") or {}

    errors = []
    for name, (fetch, fields) in DATASETS.items():
        have = {code: set(chips[code].get(name, {}).get("date", [])) for code in dates}
        missing = sorted({d for code in dates for d in dates[code] - have[code]}, reverse=True)[:MAX_DATES]
        print(f"[{name}] 待抓 {len(missing)} 個交易日")
        fails = 0
        for date in missing:  # 由近到遠，先補最新的
            try:
                rows = fetch(date)
            except Exception as e:
                fails += 1
                print(f"[{name}] {date} 抓取失敗，下次再補：{e}")
                if fails >= MAX_FAILS:
                    errors.append(f"[{name}] 連續 {MAX_FAILS} 個日期抓取失敗，停止抓取")
                    break
                continue
            fails = 0
            if rows is None:
                print(f"[{name}] {date} 尚未公布，下次再補")
                continue
            for code in dates:
                if date in dates[code] and date not in have[code]:
                    ds = chips[code].setdefault(name, {"date": [], **{k: [] for k in fields}})
                    ds["date"].append(date)
                    for k, v in zip(fields, rows.get(code, (None,) * len(fields))):
                        ds[k].append(v)

    for code in dates:
        save_chip(code, chips[code], dates[code])
    if errors:
        print("\n".join(errors))
        sys.exit(1)
    print(f"[成功] 已更新 {len(dates)} 檔籌碼資料")


if __name__ == "__main__":
    main()
