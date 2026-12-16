#!/usr/bin/env python3
"""Render weekly PR / research tables (or a vacation card) as real PNGs."""
import argparse
import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FONT = "/System/Library/Fonts/Hiragino Sans GB.ttc"
FALLBACK = "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"


def font(size, index=0):
    path = FONT if Path(FONT).exists() else FALLBACK
    try:
        return ImageFont.truetype(path, size=size, index=index)
    except OSError:
        return ImageFont.load_default()


def wrap(draw, text, fnt, max_w):
    text = (text or "").replace("\n", " ")
    if not text:
        return [""]
    lines, cur = [], ""
    for ch in text:
        trial = cur + ch
        if draw.textlength(trial, font=fnt) <= max_w:
            cur = trial
        else:
            if cur:
                lines.append(cur)
            cur = ch
    if cur:
        lines.append(cur)
    return lines or [""]


def draw_table(title, headers, rows, empty_label):
    pad, header_h, row_min = 28, 44, 32
    width = 1400
    title_f = font(28)
    head_f = font(16)
    cell_f = font(15)
    img0 = Image.new("RGB", (10, 10), "white")
    d0 = ImageDraw.Draw(img0)
    col_w = [220, 90, 900, 150] if len(headers) == 4 else [180, 980, 200]
    body = rows or [[empty_label] + [""] * (len(headers) - 1)]
    wrapped = []
    for row in body:
        cells = []
        for i, header in enumerate(headers):
            raw = row[i] if i < len(row) else ""
            if len(body) == 1 and i == 0 and not any(row[1:]):
                cells.append(wrap(d0, raw or empty_label, cell_f, width - pad * 2))
            else:
                cells.append(wrap(d0, str(raw), cell_f, col_w[i] - 16))
        wrapped.append(cells)
    heights = [max(row_min, 8 + 20 * max(len(c) for c in cells)) for cells in wrapped]
    height = pad + 48 + header_h + sum(heights) + pad
    img = Image.new("RGB", (width, height), "#F7F4EE")
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, width, 8], fill="#1F4B3A")
    draw.text((pad, 18), title, font=title_f, fill="#1B1B1B")
    y = 18 + 48
    draw.rectangle([pad, y, width - pad, y + header_h], fill="#1F4B3A")
    x = pad
    for i, header in enumerate(headers):
        draw.text((x + 8, y + 12), header, font=head_f, fill="white")
        x += col_w[i]
    y += header_h
    for idx, cells in enumerate(wrapped):
        h = heights[idx]
        bg = "#FFFFFF" if idx % 2 == 0 else "#EFE8DC"
        draw.rectangle([pad, y, width - pad, y + h], fill=bg)
        if len(body) == 1 and not any((body[0][1:] if len(body[0]) > 1 else [])):
            draw.text((pad + 12, y + 6), cells[0][0], font=cell_f, fill="#6B6258")
        else:
            x = pad
            for i, lines in enumerate(cells):
                ty = y + 6
                for line in lines:
                    draw.text((x + 8, ty), line, font=cell_f, fill="#222")
                    ty += 20
                x += col_w[i]
        y += h
    return img


def draw_vacation(label):
    img = Image.new("RGB", (1400, 788), "#F3EDE3")
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([80, 90, 1320, 698], radius=36, fill="#FFF9F1", outline="#1F4B3A", width=4)
    draw.text((160, 220), "本周休假，无工作产出", font=font(48), fill="#1F4B3A")
    draw.text((160, 320), "上周全仓 PR = 0　·　Mivo 插件调研 = 0", font=font(24), fill="#4A433C")
    draw.text((160, 400), label or "两次取数都成功，才走这张卡", font=font(20), fill="#7A7168")
    return img


def pr_rows(prs):
    rows = []
    for p in prs or []:
        repo = (p.get("repo") or "").split("/")[-1] if isinstance(p, dict) else ""
        number = p.get("number", "") if isinstance(p, dict) else ""
        title = p.get("title", "") if isinstance(p, dict) else ""
        state = p.get("state", "") if isinstance(p, dict) else ""
        rows.append([repo, f"#{number}" if number != "" else "", title, state])
    return rows


def research_rows(items):
    rows = []
    for s in items or []:
        if not isinstance(s, dict):
            continue
        rows.append([s.get("date") or "", s.get("title") or "", str(s.get("msgs") or s.get("messageCount") or "")])
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--payload", required=True)
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()
    payload = json.loads(Path(args.payload).read_text())
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    mode = payload["mode"]
    if mode == "vacation":
        img = draw_vacation(payload.get("label", ""))
        dest = out / "vacation.png"
        img.save(dest, "PNG")
        if (out / "prs.png").exists() or (out / "research.png").exists():
            raise SystemExit("vacation must not keep tables")
        print(json.dumps({"ok": True, "mode": mode, "bytes": dest.stat().st_size}))
        return 0

    raise SystemExit("tables must use Cindy share-as-image; render-png.py only draws vacation")


if __name__ == "__main__":
    raise SystemExit(main())
