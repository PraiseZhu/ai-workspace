#!/usr/bin/env python3
"""Patch a transparent-background hand cutout back onto an RGBA original.

Symmetrically pads left/right transparent margins only if the aligned cutout
extends past the original bounds, keeping character center and height unchanged.
Every pixel outside the hand mask (and outside the supplied ROIs) remains
bit-for-bit identical to the original RGBA image.
Usage:
    python3 patch_alpha.py <name> <orig> <cutout> <s> <tx> <ty> '[[cx,cy,rx,ry],...]' [thr]
"""
import json
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter


def _fill_enclosed_holes(mask):
    w, h = mask.size
    padded = Image.new('L', (w + 2, h + 2), 0)
    padded.paste(mask.point(lambda v: 255 if v > 127 else 0), (1, 1))
    ImageDraw.floodfill(padded, (0, 0), 128)
    filled = padded.crop((1, 1, w + 1, h + 1)).point(lambda v: 0 if v == 128 else 255)
    return filled


def patch_alpha(name, orig_path, cut_path, s, tx, ty, rois, thr=28):
    orig = Image.open(orig_path).convert('RGBA')
    cut = Image.open(cut_path).convert('RGBA')
    w, h = orig.size

    cb = cut.getchannel('A').point(lambda v: 255 if v > 8 else 0).getbbox()
    if cb is not None:
        left = (cb[0] - tx) / s
        right = (cb[2] - tx) / s
        pad = max(0, int(right + 12 - w + 0.999), int(12 - left + 0.999))
    else:
        left, right, pad = 0.0, float(w), 0
    W = w + 2 * pad

    base = Image.new('RGBA', (W, h), (0, 0, 0, 0))
    base.paste(orig, (pad, 0))
    cut_w = cut.convert('RGBa').transform(
        (W, h), Image.AFFINE, (s, 0, tx - s * pad, 0, s, ty), resample=Image.BICUBIC
    )

    grey = Image.new('RGBA', (W, h), (224, 224, 226, 255))
    a_on = Image.alpha_composite(grey, base).convert('RGB')
    b_on = Image.alpha_composite(grey, cut_w.convert('RGBA')).convert('RGB')

    roi = Image.new('L', (W, h), 0)
    dr = ImageDraw.Draw(roi)
    for item in rois:
        if len(item) == 3:
            cx, cy, r = item
            rx = ry = r
        else:
            cx, cy, rx, ry = item[:4]
        cx_p = cx + pad
        dr.ellipse((cx_p - rx, cy - ry, cx_p + rx, cy + ry), fill=255)

    diff = ImageChops.difference(a_on, b_on).convert('L').point(
        lambda v: 255 if v > thr else 0
    )
    m = ImageChops.multiply(diff, roi)
    m = m.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.MaxFilter(9))
    m = m.filter(ImageFilter.MinFilter(9)).filter(ImageFilter.MinFilter(9))
    m = m.filter(ImageFilter.MaxFilter(5))
    m = _fill_enclosed_holes(m)
    m = ImageChops.multiply(m, roi.filter(ImageFilter.GaussianBlur(4)))
    m = m.filter(ImageFilter.GaussianBlur(2.5))
    m = ImageChops.multiply(m, roi)

    mask_path = f'{name}_hmask.png'
    m.save(mask_path)

    # Composite in premultiplied RGBa to avoid halo, then preserve exact base RGBA outside mask
    blended = Image.composite(cut_w, base.convert('RGBa'), m).convert('RGBA')
    hard_mask = m.point(lambda v: 255 if v > 0 else 0)
    out = Image.composite(blended, base, hard_mask)

    fixed_webp = f'{name}_fixed.webp'
    fixed_png = f'{name}_fixed.png'
    out.save(fixed_webp, quality=92, method=6)
    out.save(fixed_png)

    bg = Image.new('RGBA', (W, h), (30, 40, 90, 255))
    bg.alpha_composite(out)
    chk = bg.convert('RGB')
    edge = m.point(lambda v: 255 if v > 127 else 0).filter(ImageFilter.FIND_EDGES).filter(ImageFilter.MaxFilter(3))
    chk.paste((255, 60, 60), (0, 0), edge)
    check_jpg = f'{name}_check.jpg'
    chk.save(check_jpg, quality=88)

    return {
        'name': name,
        'pad': pad,
        'W': W,
        'h': h,
        'aspect': round(W / h, 4),
        'mask': mask_path,
        'fixed_png': fixed_png,
        'fixed_webp': fixed_webp,
        'check_jpg': check_jpg,
    }


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) < 7:
        print(
            "Usage: python3 patch_alpha.py <name> <orig> <cutout> <s> <tx> <ty> '[[cx,cy,rx,ry],...]' [thr]",
            file=sys.stderr,
        )
        return 1
    name, orig_f, cut_f = args[0], args[1], args[2]
    s, tx, ty = map(float, args[3:6])
    rois = json.loads(args[6])
    thr = int(args[7]) if len(args) > 7 else 28
    info = patch_alpha(name, orig_f, cut_f, s, tx, ty, rois, thr=thr)
    print(json.dumps(info))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
