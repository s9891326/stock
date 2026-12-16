"""證交所休市日：輸出 data/holidays.json（休市日期排序陣列，不含週末），供 gen_data.py 與網頁狀態燈號跳過休市日。

- 來源為證交所「市場開休市日期」，列表中的「開始交易日」「最後交易日」是有開市的日子，要排除；
  「市場無交易，僅辦理結算交割作業」是休市。
- 抓今年與明年（明年的行事曆通常年底前已公布，查無就略過）。抓取失敗時保留舊檔，不影響資料更新。
"""
import datetime
import json
import os

import requests

HOLIDAYS_PATH = "data/holidays.json"
URL = "https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule"


def fetch_year(year):
    """該年休市日期；證交所尚未公布時回傳 []。"""
    r = requests.get(URL, params={"date": year, "response": "json"}, timeout=30)
    r.raise_for_status()
    d = r.json()
    if d.get("stat") != "ok":
        return []
    if d.get("fields", [])[:2] != ["日期", "名稱"]:
        raise ValueError("證交所休市日欄位格式不符，網站可能改版")
    return [row[0] for row in d["data"] if "開始交易日" not in row[1] and "最後交易日" not in row[1]]


def load_holidays():
    if not os.path.exists(HOLIDAYS_PATH):
        return set()
    with open(HOLIDAYS_PATH, encoding="utf-8") as f:
        return set(json.load(f))


def update_holidays(today):
    """更新 data/holidays.json；失敗時保留舊檔並印出原因。"""
    try:
        dates = fetch_year(today.year)
        if not dates:
            raise ValueError(f"證交所查無 {today.year} 年休市日")
        dates += fetch_year(today.year + 1)
    except Exception as e:
        print(f"[警告] 休市日更新失敗，沿用舊檔：{e}")
        return
    os.makedirs(os.path.dirname(HOLIDAYS_PATH), exist_ok=True)
    with open(HOLIDAYS_PATH, "w", encoding="utf-8") as f:
        json.dump(sorted(set(dates)), f)


def is_market_closed(day):
    return day.weekday() >= 5 or day.isoformat() in load_holidays()
