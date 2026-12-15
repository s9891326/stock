import os
import json

API_KEY = os.getenv("API_KEY", "API_KEY")
SECRET_KEY = os.getenv("SECRET_KEY", "SECRET_KEY")
CA_PATH = "Sinopac.pfx"
CA_PASSWORD = os.getenv("CA_PASSWORD", "CA_PASSWORD")
PERSON_ID = os.getenv("PERSON_ID", "PERSON_ID")

# 想監控的個股清單：存在 watchlist.json（順序即網頁清單順序）。
# 格式：[{"name": "持股", "codes": ["2330", ...]}, ...]；舊格式（純代號陣列）視為單一組「自選股」。
# 可直接改檔，或在網頁「編輯」模式新增/刪除/拖拉排序；名稱與歷史資料會自動產生。
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "watchlist.json"), encoding="utf-8") as f:
    _watchlist = json.load(f)
WATCHLIST_GROUPS = (
    [{"name": "自選股", "codes": _watchlist}]
    if all(isinstance(c, str) for c in _watchlist) else _watchlist
)
TARGET_STOCKS = [c for g in WATCHLIST_GROUPS for c in g["codes"]]
BIG_ORDER_THRESHOLD = 500000  # 50 萬台幣
EXCLUDE_OPENING_TICK = True  # 排除 09:00:00 的集合競價開盤量
