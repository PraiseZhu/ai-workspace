#!/usr/bin/env python3
"""Patch only the changed hand region from a warped edit back onto an opaque original.

Every pixel outside the saved hand mask (and outside the supplied ROIs) remains
bit-for-bit identical to the original image.
Usage:
    python3 patch_opaque.py <orig> <warped> <output> '[[cx,cy,r],...]' [thr]
"""
import json
import os
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter


def _draw_rois(size, rois):
    roi = Image.new('L', size, 0)
    dr = ImageDraw.Draw(roi)
    for item in rois:
        if len(item) == 3:
            cx, cy, r = item
            rx = ry = r
        else:
            cx, cy, rx, ry = item[:4]
        dr.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=255)
    return roi


def patch_opaque(src_path, warp_path, out_path, rois, thr=28):
    orig = Image.open(src_path)
    src = orig.convert('RGB')
    warp = Image.open(warp_path).convert('RGB')
    w, h = src.size
    if warp.size != (w, h):
        warp = warp.resize((w, h), Image.BICUBIC)

    roi = _draw_rois((w, h), rois)
    diff = ImageChops.difference(src, warp).convert('L').point(
        lambda v: 255 if v > thr else 0
    )
    m = ImageChops.multiply(diff, roi)
    # Close small interior gaps, dilate slightly to cover boundary, feather, then hard-clip to ROI
    m = m.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.MinFilter(9))
    m = m.filter(ImageFilter.MaxFilter(5))
    m = ImageChops.multiply(m, roi.filter(ImageFilter.GaussianBlur(3)))
    m = m.filter(ImageFilter.GaussianBlur(2.5))
    m = ImageChops.multiply(m, roi)

    mask_path = os.path.splitext(out_path)[0] + '_mask.png'
    m.save(mask_path)

    blended = Image.composite(warp, src, m)
    hard_mask = m.point(lambda v: 255 if v > 0 else 0)
    out = Image.composite(blended, src, hard_mask)
    if orig.mode == 'RGBA':
        out = out.convert('RGBA')
        out.putalpha(orig.getchannel('A'))

    if out_path.endswith('.webp'):
        out.save(out_path, quality=92, method=6)
    elif out_path.endswith('.jpg') or out_path.endswith('.jpeg'):
        out.convert('RGB').save(out_path, quality=92)
    else:
        out.save(out_path)

    return {'output': out_path, 'mask': mask_path, 'size': list(out.size), 'mode': out.mode}


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) < 4:
        print(
            "Usage: python3 patch_opaque.py <orig> <warped> <output> '[[cx,cy,r],...]' [thr]",
            file=sys.stderr,
        )
        return 1
    src_f, warp_f, out_f = args[0], args[1], args[2]
    rois = json.loads(args[3])
    thr = int(args[4]) if len(args) > 4 else 28
    info = patch_opaque(src_f, warp_f, out_f, rois, thr=thr)
    print(json.dumps(info))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
