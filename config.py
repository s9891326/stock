import os
import json

API_KEY = os.getenv("API_KEY", "API_KEY")
SECRET_KEY = os.getenv("SECRET_KEY", "SECRET_KEY")
CA_PATH = "Sinopac.pfx"
CA_PASSWORD = os.getenv("CA_PASSWORD", "CA_PASSWORD")
PERSON_ID = os.getenv("PERSON_ID", "PERSON_ID")

# 想監控的個股清單：存在 watchlist.json（順序即網頁清單順序）。
# 可直接改檔，或在網頁「編輯」模式新增/刪除/拖拉排序；名稱與歷史資料會自動產生。
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "watchlist.json"), encoding="utf-8") as f:
    TARGET_STOCKS = json.load(f)
BIG_ORDER_THRESHOLD = 500000  # 50 萬台幣
LOOKBACK_DAYS = 15
EXCLUDE_OPENING_TICK = True  # 排除 09:00:00 的集合競價開盤量
