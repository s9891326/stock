import os

import requests

URL = 'https://notify-api.line.me/api/notify'
TOKEN = os.getenv("LINE_NOTIFY_TOKEN", "")
HEADERS = {
    'Authorization': 'Bearer ' + TOKEN
}
# data = {
#     'message': '測試一下！'  # 設定要發送的訊息
# }
# data = requests.post(url, headers=headers, data=data)  # 使用 POST 方法

def send_message(message):
    requests.post(URL, headers=HEADERS, data={'message': message})

