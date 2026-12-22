#!/usr/bin/env python3
"""提示图片四边可能残留的杂边（几像素的灰边、黑边）。

用法：python3 check-image-edges.py <图片>...
做法：比较相邻两行（列）的亮度差，靠边处的突变远大于画面内部时报出来。
只作提示：发现疑似杂边也返回 0，画框等有意设计由人判断；读不到图返回 2。
"""
import sys
from statistics import median

EDGE_DEPTH = 24  # 只看靠边这么多像素
RATIO = 4.0  # 突变至少是画面内部典型差值的几倍
MIN_BASE = 0.3  # 纯色背景内部差值接近 0，垫一个下限防误报


def edge_width(rows):
    """rows：从边缘往里排的灰度行。返回 (杂边宽度, 倍数)，没有就返回 None。"""
    rows = rows[: min(len(rows) // 2, 200)]
    diffs = [sum(abs(a - b) for a, b in zip(p, q)) / len(p) for p, q in zip(rows, rows[1:])]
    inner = diffs[EDGE_DEPTH:]
    if not inner:
        return None  # 图太小，没有足够的内部画面作对比
    base = max(median(inner), MIN_BASE)
    width = max(range(EDGE_DEPTH), key=diffs.__getitem__)
    ratio = diffs[width] / base
    return (width + 1, round(ratio, 1)) if ratio >= RATIO else None


def check(rows):
    cols = list(zip(*rows))
    sides = {"上": rows, "下": rows[::-1], "左": cols, "右": cols[::-1]}
    return {side: hit for side, lines in sides.items() if (hit := edge_width(lines))}


def load_gray(path):
    from PIL import Image

    with Image.open(path) as image:
        gray = image.convert("L")
        width, height = gray.size
        data = gray.tobytes()
    return [data[y * width : (y + 1) * width] for y in range(height)]


def main(paths):
    if not paths:
        print(__doc__, file=sys.stderr)
        return 2
    failed = False
    for path in paths:
        try:
            hits = check(load_gray(path))
        except ImportError:
            print("缺少 Pillow，无法读图；请改为放大四边人工查看", file=sys.stderr)
            return 2
        except OSError as error:
            print(f"{path}：读不到图片（{error}）", file=sys.stderr)
            failed = True
            continue
        detail = "，".join(f"{side}边约 {width}px（{ratio} 倍）" for side, (width, ratio) in hits.items())
        print(f"{path}：{'疑似杂边 ' + detail if hits else '未发现突变'}")
    return 2 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
