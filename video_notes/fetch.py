"""抓 channels.json 列的節目新影片 → 下載音訊 → Whisper 轉錄 → 存到 transcripts/。

用法：
  python video_notes/fetch.py                # 每個節目看最新 3 部，沒轉錄過的就處理
  python video_notes/fetch.py --limit 10     # 補抓：每個節目看最新 10 部
  python video_notes/fetch.py --dry-run      # 只列出會處理哪些，不下載

判斷「轉錄過」：transcripts/ 內任一檔名含該影片 ID。
"""
import argparse
import json
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import yt_dlp

HERE = Path(__file__).parent
OUT = HERE / "transcripts"
TPE = timezone(timedelta(hours=8))
PROMPT = "以下是繁體中文的台股財經節目，內容包含大盤、個股、產業與ETF。"

_model = None


def list_new(source, limit, done_names):
    opts = {"quiet": True, "no_warnings": True, "extract_flat": True,
            "playlist_items": f"1-{limit}"}
    with yt_dlp.YoutubeDL(opts) as ydl:
        entries = ydl.extract_info(source["url"], download=False)["entries"]
    return [
        e for e in entries
        if source["keyword"] in e["title"]
        and e.get("live_status") not in ("is_live", "is_upcoming")
        and not any(e["id"] in n for n in done_names)
    ]


def transcribe(audio):
    global _model
    if _model is None:
        from faster_whisper import WhisperModel
        _model = WhisperModel("small", device="cpu", compute_type="int8")
    segments, _ = _model.transcribe(audio, language="zh", vad_filter=True, initial_prompt=PROMPT)
    return [f"[{int(s.start) // 60:02d}:{int(s.start) % 60:02d}] {s.text.strip()}" for s in segments]


def process(source, entry):
    url = f"https://www.youtube.com/watch?v={entry['id']}"
    with tempfile.TemporaryDirectory() as tmp:
        opts = {"quiet": True, "no_warnings": True, "noprogress": True, "format": "bestaudio",
                "retries": 10, "fragment_retries": 10,  # API 預設不重試，YouTube 偶發 403 會直接失敗
                "outtmpl": f"{tmp}/audio.%(ext)s"}
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            audio = ydl.prepare_filename(info)
        lines = transcribe(audio)

    ts = info.get("release_timestamp") or info.get("timestamp")
    date = (datetime.fromtimestamp(ts, TPE).strftime("%Y-%m-%d") if ts
            else datetime.strptime(info["upload_date"], "%Y%m%d").strftime("%Y-%m-%d"))
    header = (f"標題: {info['title']}\n頻道: {info['channel']}\n網址: {url}\n日期: {date}\n"
              "轉錄: faster-whisper small（機器轉錄，專有名詞與數字可能有誤）\n\n")
    dst = OUT / f"{date}_{entry['id']}_{source['name']}.txt"
    tmp_file = dst.with_suffix(".tmp")
    tmp_file.write_text(header + "\n".join(lines) + "\n", encoding="utf-8")
    tmp_file.replace(dst)
    return dst


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=3, help="每個節目往回看幾部（預設 3）")
    ap.add_argument("--dry-run", action="store_true", help="只列出待處理影片")
    args = ap.parse_args()

    OUT.mkdir(exist_ok=True)
    done_names = [p.name for p in OUT.glob("*.txt")]
    sources = json.loads((HERE / "channels.json").read_text(encoding="utf-8"))["sources"]

    todo = [(s, e) for s in sources for e in list_new(s, args.limit, done_names)]
    print(f"待處理 {len(todo)} 部")
    for s, e in todo:
        print(f"  [{s['name']}] {e['id']} {e['title']}")
    if args.dry_run:
        return 0

    failed = 0
    for s, e in todo:
        try:
            print(f"轉錄中：{e['title']}", flush=True)
            print(f"  → {process(s, e).name}", flush=True)
        except Exception as ex:
            failed += 1
            print(f"  失敗：{e['id']} {ex}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
