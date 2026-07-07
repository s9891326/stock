import os

API_KEY = os.getenv("API_KEY", "API_KEY")
SECRET_KEY = os.getenv("SECRET_KEY", "SECRET_KEY")
CA_PATH = "Sinopac.pfx"
CA_PASSWORD = os.getenv("CA_PASSWORD", "CA_PASSWORD")
PERSON_ID = os.getenv("PERSON_ID", "PERSON_ID")

# 想監控的個股清單
TARGET_STOCKS = [
    # "2330",  # 台積電
    # "00981A",  # 00981A
    # "00988A",  # 00988A
    # "00947",  # 00947
    "1785",  # 光洋科
    "2337",  # 旺宏
    "2408",  # 南亞科
    "2344",  # 華邦電
    "8049",  # 南電
    "3037",  # 欣興
    "3189",  # 景碩
    "3149",  # 正達
    "3017",  # 奇鋐
    "3661",  # 世芯-KY
    "8261",  # 富鼎
    "6525",  # 捷敏-KY
]
BIG_ORDER_THRESHOLD = 500000  # 50 萬台幣
LOOKBACK_DAYS = 15
EXCLUDE_OPENING_TICK = True  # 排除 09:00:00 的集合競價開盤量
