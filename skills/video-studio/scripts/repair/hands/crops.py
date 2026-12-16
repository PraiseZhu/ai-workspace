#!/usr/bin/env python3
"""Render magnified hand crops onto a single inspection sheet using Pillow only.

Usage:
    python3 crops.py <output> '[["<file>", cx, cy, side], ...]'
Optional env vars:
    COLS (default 4), S (tile size in px, default 300)
"""
import json
import os
import sys
from PIL import Image, ImageDraw, ImageFont


def _load_font(size):
    candidates = (
        '/System/Library/Fonts/Helvetica.ttc',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    )
    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def make_crops(out_path, spec, cols=None, tile_size=None):
    if not spec:
        raise ValueError('spec must be a non-empty list of [file, cx, cy, side]')
    cols = int(cols if cols is not None else os.environ.get('COLS', 4))
    tile_size = int(tile_size if tile_size is not None else os.environ.get('S', 300))
    rows = (len(spec) + cols - 1) // cols

    canvas = Image.new('RGB', (cols * tile_size, rows * (tile_size + 16)), (40, 40, 50))
    draw = ImageDraw.Draw(canvas)
    font = _load_font(13)

    for idx, (file_path, cx, cy, side) in enumerate(spec):
        im = Image.open(file_path).convert('RGBA')
        bg = Image.new('RGBA', im.size, (225, 225, 230, 255))
        bg.alpha_composite(im)
        half = int(side) // 2
        crop = bg.convert('RGB').crop((cx - half, cy - half, cx + half, cy + half)).resize(
            (tile_size, tile_size), Image.LANCZOS
        )
        x = (idx % cols) * tile_size
        y = (idx // cols) * (tile_size + 16)
        canvas.paste(crop, (x, y + 16))
        label = f'{idx + 1}. {os.path.basename(file_path)} ({cx},{cy})'
        draw.text((x + 3, y), label, fill=(255, 220, 120), font=font)

    if out_path.endswith('.jpg') or out_path.endswith('.jpeg'):
        canvas.save(out_path, quality=88)
    else:
        canvas.save(out_path)
    return {'output': out_path, 'count': len(spec), 'size': list(canvas.size)}


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) < 2:
        print(
            "Usage: python3 crops.py <output> '[[\"<file>\", cx, cy, side], ...]'",
            file=sys.stderr,
        )
        return 1
    out_path = args[0]
    spec = json.loads(args[1])
    info = make_crops(out_path, spec)
    print(json.dumps(info))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
