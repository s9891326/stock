"""把日報、週報裡提到「觀測名單內個股」的內容整理成 data/notes/{代號}.json，供網頁「報告」分頁顯示。

只輸出摘要（日報個股表的列、週報個股彙整表的列），不含逐字稿與整份報告。
用法：python video_notes/build_notes.py [--push]
  --push：只 commit 並 push data/notes（公開 repo，push 會觸發 Pages 重新部署）
"""
import json
import re
import subprocess
import sys
from datetime import date
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent
OUT = ROOT / "data" / "notes"

STANCES = ["偏多", "偏空", "中性", "觀察", "事件"]
# 「（轉錄「藍電」，推測）」這類註記裡的是聽錯的原文，不能拿來比對名稱
NOTE = re.compile(r"[（(][^）)]*(?:轉錄|推測|存疑)[^）)]*[）)]")


def split_row(line):
    cells = re.split(r"(?<!\\)\|", line.strip())[1:-1]
    return [c.strip().replace("\\|", "|") for c in cells]


def section_table(text, heading):
    """回傳 ## heading 之下第一個表格：(表頭, 列們)。"""
    m = re.search(rf"^## {heading}[^\n]*\n(.*?)(?=^## |\Z)", text, re.S | re.M)
    if not m:
        return [], []
    lines = [l for l in m.group(1).splitlines() if l.startswith("|")]
    if len(lines) < 3:
        return [], []
    return split_row(lines[0]), [split_row(l) for l in lines[2:]]


def header_info(text):
    info = {}
    for line in text.splitlines():
        if line.startswith("|"):
            c = split_row(line)
            if len(c) == 2 and c[0] not in ("項目", "---"):
                info[c[0]] = c[1]
        elif line.startswith("## "):
            break
    return info


def watchlist():
    codes = []
    for g in json.loads((ROOT / "watchlist.json").read_text(encoding="utf-8")):
        codes += g["codes"]
    names = json.loads((ROOT / "data" / "all_stocks.json").read_text(encoding="utf-8"))
    return {c: names[c] for c in codes if c in names}


def match(label, code, name):
    """名稱或代號出現在第一欄（已去掉轉錄註記）就算提到。回傳 (是否提到, 是否存疑)。"""
    clean = NOTE.sub("", label)
    for key in {name, name.replace("-KY", ""), code}:
        i = clean.find(key)
        if i >= 0:
            return True, clean[i + len(key):i + len(key) + 1] in ("？", "?")
    return False, False


def col(header, row, prefix):
    for i, h in enumerate(header):
        if h.startswith(prefix) and i < len(row):
            return row[i]
    return ""


def first_seconds(cell):
    m = re.search(r"(\d+):(\d{2})(?::(\d{2}))?", cell)
    if not m:
        return None
    a, b, c = int(m[1]), int(m[2]), m[3]
    return a * 3600 + b * 60 + int(c) if c else a * 60 + b


def build():
    stocks = watchlist()
    notes = {c: {"code": c, "name": n, "mentions": [], "weekly": []} for c, n in stocks.items()}

    for path in sorted((HERE / "summaries").glob("*.md")):
        if "範例" in path.name:
            continue
        text = path.read_text(encoding="utf-8")
        info = header_info(text)
        title = re.search(r"^# (.+)$", text, re.M)
        url = re.search(r"\((https://www\.youtube\.com/[^)]+)\)", info.get("來源", ""))
        header, rows = section_table(text, "個股")
        for row in rows:
            label = row[0]
            for code, name in stocks.items():
                hit, uncertain = match(label, code, name)
                if not hit:
                    continue
                stance = col(header, row, "傾向")
                t = first_seconds(col(header, row, "時間"))
                notes[code]["mentions"].append({
                    "date": info.get("日期", path.name[:10]),
                    "show": re.split(r"[（(]", info.get("節目", ""))[0].strip(),
                    "title": re.sub(r"^日報｜", "", title.group(1)) if title else "",
                    "url": url.group(1) if url else "",
                    "t": t,
                    "label": label,
                    "stance": stance,
                    "stance_key": next((s for s in STANCES if s in stance), None),
                    "thesis": col(header, row, "論點"),
                    "condition": col(header, row, "關鍵條件"),
                    "time": col(header, row, "時間"),
                    "uncertain": uncertain,
                })

    for path in sorted((ROOT / "video_notes" / "reports").glob("*.md")):
        if "範例" in path.name:
            continue
        text = path.read_text(encoding="utf-8")
        info = header_info(text)
        header, rows = section_table(text, "個股彙整")
        for row in rows:
            for code, name in stocks.items():
                hit, uncertain = match(row[0], code, name)
                if hit:
                    notes[code]["weekly"].append({
                        "week": path.stem,
                        "period": info.get("涵蓋期間", ""),
                        "label": row[0],
                        "uncertain": uncertain,
                        "cells": {h: v for h, v in zip(header[1:], row[1:]) if v and v != "—"},
                    })

    return {c: n for c, n in notes.items() if n["mentions"] or n["weekly"]}


def write(notes):
    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.json"):
        old.unlink()
    for code, n in notes.items():
        n["mentions"].sort(key=lambda m: (m["date"], m["show"]), reverse=True)
        n["weekly"].sort(key=lambda w: w["week"], reverse=True)
        n["updated"] = n["mentions"][0]["date"] if n["mentions"] else n["weekly"][0]["period"][-10:]
        (OUT / f"{code}.json").write_text(
            json.dumps(n, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"寫入 {len(notes)} 檔：{', '.join(notes) or '（無）'}")


def git(*args):
    subprocess.run(["git", *args], cwd=ROOT, check=True)


def push():
    git("add", "-A", "--", "data/notes")
    if subprocess.run(["git", "diff", "--cached", "--quiet", "--", "data/notes"], cwd=ROOT).returncode == 0:
        print("data/notes 沒有變動，不 commit")
        return
    git("commit", "-m", f"Update video notes: {date.today()}", "--", "data/notes")
    git("pull", "--rebase", "--autostash")
    git("push")


if __name__ == "__main__":
    write(build())
    if "--push" in sys.argv:
        push()
