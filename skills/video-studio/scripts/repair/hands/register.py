#!/usr/bin/env python3
"""Align an edited image back to the original coordinate frame using Pillow only.

Finds (s, tx, ty) such that orig(x, y) ~= edited(s * x + tx, s * y + ty).
Usage:
    python3 register.py <orig> <edited> ['[[cx,cy,r],...]'] [fg]
"""
import json
import math
import os
import sys
from PIL import Image, ImageChops, ImageDraw, ImageStat


def fg_bbox(im):
    bg = im.getpixel((min(3, im.width - 1), min(3, im.height - 1)))
    diff = ImageChops.difference(im, Image.new('L', im.size, bg)).point(
        lambda v: 255 if v > 18 else 0
    )
    return diff.getbbox(), diff


def _make_mask(src, w, h, f, excl, use_fg):
    sz = (max(1, round(w / f)), max(1, round(h / f)))
    if use_fg:
        _, mask = fg_bbox(src)
        mask = mask.resize(sz)
    else:
        mask = Image.new('L', sz, 255)
    dr = ImageDraw.Draw(mask)
    for item in excl:
        if len(item) == 3:
            cx, cy, r = item
            rx = ry = r
        else:
            cx, cy, rx, ry = item[:4]
        dr.ellipse(((cx - rx) / f, (cy - ry) / f, (cx + rx) / f, (cy + ry) / f), fill=0)
    return mask


def _score(s, tx, ty, f, src_s, ed_s, g, mask):
    a = s * f / g
    c = tx / g
    d = ty / g
    if a <= 0:
        return 255.0
    sw, sh = src_s.size
    ew, eh = ed_s.size
    # Restrict comparison to the valid in-bounds overlap so PIL's black out-of-bounds fill
    # never biases scale/translation when edited and original have the same dimensions.
    u0 = max(0, math.ceil(-c / a))
    v0 = max(0, math.ceil(-d / a))
    u1 = min(sw, math.floor((ew - 1 - c) / a) + 1)
    v1 = min(sh, math.floor((eh - 1 - d) / a) + 1)
    if u1 - u0 < max(4, sw // 2) or v1 - v0 < max(4, sh // 2):
        return 255.0
    data = (a, 0, c, 0, a, d)
    warped = ed_s.transform(src_s.size, Image.AFFINE, data, resample=Image.BILINEAR)
    box = (u0, v0, u1, v1)
    diff = ImageChops.difference(src_s.crop(box), warped.crop(box))
    stat = ImageStat.Stat(diff, mask.crop(box))
    return stat.mean[0] if stat.count[0] > 0 else 255.0


def register_images(src_path, ed_path, excl=None, use_fg=False, init=None, verbose=True):
    excl = list(excl or [])
    src = Image.open(src_path).convert('L')
    ed = Image.open(ed_path).convert('L')
    w, h = src.size
    W, H = ed.size

    if init is not None:
        s0, tx0, ty0 = map(float, init)
    elif os.environ.get('INIT'):
        s0, tx0, ty0 = map(float, os.environ['INIT'].split(','))
    elif use_fg:
        b_src, _ = fg_bbox(src)
        b_ed, _ = fg_bbox(ed)
        if b_src and b_ed and (b_src[3] - b_src[1]) > 0:
            a0, b0, a1, b1 = b_src
            c0, d0, c1, d1 = b_ed
            s0 = (d1 - d0) / (b1 - b0)
            tx0 = (c0 + c1) / 2 - s0 * (a0 + a1) / 2
            ty0 = d0 - s0 * b0
        else:
            s0, tx0, ty0 = W / w, 0.0, 0.0
    else:
        s0, tx0, ty0 = W / w, 0.0, 0.0

    if verbose:
        print('init', round(s0, 4), round(tx0, 1), round(ty0, 1))

    best = (s0, tx0, ty0)
    levels = [
        (4, 8, 0.04, 16, 4),
        (2, 4, 0.01, 4, 4),
        (1, 2, 0.003, 1.5, 3),
        (1, 1, 0.0008, 0.5, 3),
    ]
    for f, g, ds_rel, step, n in levels:
        src_s = src.resize((max(1, round(w / f)), max(1, round(h / f))), Image.LANCZOS)
        ed_s = ed.resize((max(1, round(W / g)), max(1, round(H / g))), Image.LANCZOS)
        mask = _make_mask(src, w, h, f, excl, use_fg)
        s_c, tx_c, ty_c = best
        cands = []
        for i in range(-n, n + 1):
            s = s_c * (1 + ds_rel * i / n)
            for j in range(-n, n + 1):
                for k in range(-n, n + 1):
                    tx = tx_c + step * j
                    ty = ty_c + step * k
                    cands.append((_score(s, tx, ty, f, src_s, ed_s, g, mask), s, tx, ty))
        cands.sort()
        best = cands[0][1:]
        if verbose:
            print(
                f'level {f}/{g} err={round(cands[0][0], 2)} '
                f's={round(best[0], 4)} tx={round(best[1], 2)} ty={round(best[2], 2)}'
            )

    return {'s': best[0], 'tx': best[1], 'ty': best[2]}


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) < 2:
        print(
            "Usage: python3 register.py <orig> <edited> ['[[cx,cy,r],...]'] [fg]",
            file=sys.stderr,
        )
        return 1
    src_f, ed_f = args[0], args[1]
    excl = json.loads(args[2]) if len(args) > 2 else []
    use_fg = len(args) > 3 and args[3] == 'fg'
    result = register_images(src_f, ed_f, excl=excl, use_fg=use_fg, verbose=True)
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
