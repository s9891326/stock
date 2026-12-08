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
    # "1785",  # 光洋科
    # "2337",  # 旺宏
    # "2344",  # 華邦電
    # "2408",  # 南亞科
    # "8049",  # 南電
    # "3037",  # 欣興
    # "3189",  # 景碩
    # "3017",  # 奇鋐
    "3324", # 雙鴻
    # "6515", # 穎威
    # "2360", # 致茂
    # "3711", # 日月光投控
    # "3026", # 禾伸堂
    # "6510", # 精測
    # "3149",  # 正達
    # "3661",  # 世芯-KY
    # "8261",  # 富鼎
    # "6525",  # 捷敏-KY
    # "3491", # 昇達科
    # "6510", # 精測
    # "2303", # 聯電
    # "2317", # 鴻海
    # "5475", # 德宏
    # "6187", # 萬潤
    # "2467", # 志聖
]
BIG_ORDER_THRESHOLD = 500000  # 50 萬台幣
LOOKBACK_DAYS = 15
EXCLUDE_OPENING_TICK = True  # 排除 09:00:00 的集合競價開盤量
