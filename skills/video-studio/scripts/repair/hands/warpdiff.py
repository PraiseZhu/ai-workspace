#!/usr/bin/env python3
"""Warp an edited image into the original coordinate frame and save a side-by-side diff sheet.

Outputs:
    <name>_warp.png  -- aligned edited image
    <name>_wd.jpg    -- original | warped | amplified difference with coordinate grid
Usage:
    python3 warpdiff.py <name> <orig> <edited> <s> <tx> <ty>
"""
import json
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFont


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


def warpdiff(name, src_path, ed_path, s, tx, ty):
    src = Image.open(src_path).convert('RGB')
    ed = Image.open(ed_path).convert('RGB')
    w, h = src.size
    warp = ed.transform((w, h), Image.AFFINE, (s, 0, tx, 0, s, ty), resample=Image.BICUBIC)
    warp_path = f'{name}_warp.png'
    warp.save(warp_path)

    diff = ImageChops.difference(src, warp).convert('L').point(lambda v: min(255, v * 4))
    dr = ImageDraw.Draw(diff)
    font = _load_font(max(12, w // 40))
    step = 50 if w < 800 else 100
    for x in range(0, w, step):
        dr.line((x, 0, x, h), fill=60)
        dr.text((x + 2, 2), str(x), fill=200, font=font)
    for y in range(0, h, step):
        dr.line((0, y, w, y), fill=60)
        dr.text((2, y + 2), str(y), fill=200, font=font)

    sheet = Image.new('RGB', (w * 3 + 20, h), 'white')
    sheet.paste(src, (0, 0))
    sheet.paste(warp, (w + 10, 0))
    sheet.paste(diff.convert('RGB'), (2 * w + 20, 0))
    wd_path = f'{name}_wd.jpg'
    sheet.save(wd_path, quality=85)
    return {'name': name, 'warp': warp_path, 'diff_sheet': wd_path, 'size': list(sheet.size)}


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) < 6:
        print(
            'Usage: python3 warpdiff.py <name> <orig> <edited> <s> <tx> <ty>',
            file=sys.stderr,
        )
        return 1
    name, src_f, ed_f = args[0], args[1], args[2]
    s, tx, ty = map(float, args[3:6])
    info = warpdiff(name, src_f, ed_f, s, tx, ty)
    print(json.dumps(info))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
