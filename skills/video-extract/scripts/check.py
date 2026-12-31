"""Cross-check original media, evidence and coverage. Does not judge artistic accuracy."""

import argparse
import math
import re
from collections import Counter
from pathlib import Path

from extract import fingerprint, read, timeline, track_span, save


def require(ok, message):
    if not ok:
        raise ValueError(message)


def filled(value):
    return isinstance(value, str) and value.strip().lower() not in {
        "",
        "-",
        "待填",
        "未核",
        "未知",
        "todo",
        "...",
        "n/a",
        "待补",
        "未验证",
        "无",
        "见画面",
        "同上",
        "见上",
        "待核",
        "未听",
        "未看",
        "见视频",
        "参见原片",
    }


def fields(row, names, where):
    for key in names.split():
        require(filled(row.get(key)), f"{where} 缺 {key}")


SHOT_TEXT = "composition motion performance light edit sound intent continuity prompt"


def duplicates(shots):
    # A fixed camera or continuous soundtrack can legitimately recur across shots.
    flagged = set()
    for field in SHOT_TEXT.split():
        items = [
            re.sub(
                r"S\d+|第\s*\d+\s*镜(?:头)?|镜(?:头)?\s*#?\d+|[0-9.]+秒|[\W_]+",
                "",
                shot.get(field, ""),
            )
            for shot in shots
        ]
        counts = Counter(x for x in items if x)
        for shot, text in zip(shots, items):
            count = counts[text]
            if count < 3:
                continue
            widespread = count * 2 >= len(shots)
            if field == "prompt":
                repeated = len(text) > 10 or widespread
            else:
                repeated = len(text) > 40 or (len(text) > 10 and widespread)
            if repeated:
                flagged.add(shot["id"])
    return [s["id"] for s in shots if s["id"] in flagged]


def check(m, r, draft, folder, partial=False):
    pts, n, duration = m["pts"], m["frames"], m["duration"]
    require(m["sha256"] == r["sha256"] == draft["sha256"], "来源不匹配")
    require(
        r.get("status") == ("partial" if partial else "complete"),
        "状态不符：部分版使用 status=partial 和 --partial，完整版使用 status=complete 且不加 --partial",
    )
    require(
        isinstance(r.get("gaps"), list) and bool(r["gaps"]) == partial,
        "部分版须列明缺口，完整模式不得带缺口",
    )
    require(isinstance(r["absent"], dict), "absent 必须为类别到依据的映射")
    require(
        set(r["absent"])
        <= {"assets", "relations", "captions", "speech", "echoes", "sound"},
        "不存在的类别不能作为缺项依据",
    )
    for gap in r["gaps"]:
        fields(gap, "item reason next", "缺口")
        require(
            all(
                type(gap[k]) in (int, float) and math.isfinite(gap[k])
                for k in ("start", "end")
            )
            and 0 <= gap["start"] < gap["end"] <= duration + 1e-6,
            "缺口时间错误",
        )

    def content(row, names, where):
        for key in names.split():
            value = row.get(key)
            require(isinstance(value, str), f"{where} 缺少文本字段 {key}")
            if not filled(value):
                require(
                    partial and not value.strip(),
                    f"{where} 缺 {key}，未核请留空并声明部分完成",
                )

    content(r, "story style packaging", "全片")
    require(
        isinstance(r["limits"], list) and all(filled(x) for x in r["limits"]),
        "限制说明错误",
    )
    assets = set()
    for a in r["assets"]:
        fields(a, "id kind", "资产")
        content(a, "look keep replace adapt", a["id"])
        require(a["id"] not in assets, "资产重号")
        assets.add(a["id"])
    audio = [s["index"] for s in m["streams"] if s["codec_type"] == "audio"]
    require(all(type(k) is int for k in r["audio_tracks"]), "音轨编号类型错误")
    require(audio == r["audio_tracks"], "音轨不符")
    require(len(r["shots"]) == len(draft["shots"]) > 0, "镜数与核定切点不一致")
    used, ids, last = set(), set(), 0
    files = {f"audio-{k}.flac" for k in audio}
    for k in audio:
        files.update(
            f"audio-{k}-{suffix}" for suffix in ("wave.png", "levels.csv", "asr.json")
        )
    for i, (s, d) in enumerate(zip(r["shots"], draft["shots"]), 1):
        name, a, b = s["id"], s["start"], s["end"]
        require(
            name == f"S{i:04}"
            and type(a) is int
            and type(b) is int
            and last == a < b <= n,
            f"{name} 时间线断裂、重叠或序号错误",
        )
        require(
            all(s[k] == d[k] for k in ("start", "end", "keys", "id")),
            name + " 偏离核定分镜",
        )
        require(
            {a, (a + b) // 2, b - 1} <= set(s["keys"])
            and all(type(k) is int and a <= k < b for k in s["keys"]),
            name + " 关键帧错误",
        )
        files.update(f"keys/{k}.jpg" for k in s["keys"])
        content(s, SHOT_TEXT, name)
        require(
            isinstance(s["assets"], list) and set(s["assets"]) <= assets,
            name + " 资产引用错误",
        )
        used.update(s["assets"])
        ids.add(name)
        last = b
    require(last == n and assets == used, "尾帧缺失或资产未使用")
    require(not duplicates(r["shots"]), "多镜说明重复，请逐镜核对后改写或在部分版留空")
    for asset in r["assets"]:
        refs = asset.get("refs", [])
        allowed = {
            k
            for shot in r["shots"]
            if asset["id"] in shot["assets"]
            for k in shot["keys"]
        }
        require(
            isinstance(refs, list)
            and (refs or partial)
            and all(type(k) is int and k in allowed for k in refs),
            asset["id"] + " 参考帧缺失或不属于引用镜头",
        )
    for rel in r["relations"]:
        fields(rel, "left right shot", "关系")
        require(
            rel["left"] != rel["right"]
            and {rel["left"], rel["right"]} <= assets
            and rel["shot"] in ids,
            "关系引用错误",
        )
        content(rel, "change evidence", "关系")
    proof = read(folder / "proof.json")
    require(set(proof) == files, "取证文件清单不符")
    for name in sorted(files):
        file = folder / name
        require(
            file.is_file() and file.stat().st_size and fingerprint(file) == proof[name],
            "证据缺失或变更 " + name,
        )
    last = 0
    for row in r["beats"]:
        content(row, "event emotion", "情节")
        require(
            type(row["start"]) is int
            and type(row["end"]) is int
            and last == row["start"] < row["end"] <= n,
            "情节覆盖错误",
        )
        last = row["end"]
    require(last == n or (partial and not r["beats"]), "情节没有覆盖全片")
    for row in r["echoes"]:
        content(row, "link", "呼应")
        require(row["first"] in ids and row["last"] in ids, "呼应指向不存在的镜号")
    for group, keys in [
        ("speech", "speaker mode original translation delivery"),
        ("captions", "text layer"),
        ("sound", "layer event mix"),
    ]:
        prev = -1
        for row in r[group]:
            a, b = row["start"], row["end"]
            require(
                all(type(x) in (int, float) and math.isfinite(x) for x in (a, b))
                and 0 <= a < b <= duration + 0.000001
                and a >= prev,
                group + " 时间错误",
            )
            if group == "captions":
                require(pts[0] - 1e-6 <= a and b <= pts[-1] + 1e-6, "字幕超出画面范围")
            if group != "captions":
                require(
                    type(row["track"]) is int and row["track"] in audio,
                    group + " 无对应音轨",
                )
                stream = next(s for s in m["streams"] if s["index"] == row["track"])
                begin, stop = track_span(m, stream)
                require(
                    a >= begin - 0.000001 and b <= stop + 0.000001,
                    group + " 超出轨道时间",
                )
            content(row, keys, group)
            prev = a
    for group in ("speech", "captions", "sound", "echoes", "assets", "relations"):
        require(isinstance(r[group], list), group + " 应为列表")
        require(
            (bool(r[group]) and group not in r["absent"])
            or (
                not r[group]
                and (
                    filled(r["absent"].get(group))
                    or (partial and group not in r["absent"])
                )
            ),
            group + " 空缺需证据或记录互相矛盾",
        )
    expected = {"picture": (0, n), "caption": (0, n)}
    for stream in m["streams"]:
        if stream["index"] in audio:
            expected[f"audio-{stream['index']}"] = track_span(m, stream)
    require(not audio or "sound" not in r["absent"], "存在音轨，不能把声场记为不存在")
    if audio and not partial:
        require(
            {c["track"] for c in r["sound"]} == set(audio),
            "每条音轨均需有声场或静默记录",
        )
    for channel, (begin, end) in expected.items():
        cursor = begin
        windows = [w for w in r["reviews"] if w["channel"] == channel]
        for w in sorted(windows, key=lambda w: w["start"]):
            fields(w, "method evidence", channel)
            x, y = w["start"], w["end"]
            if channel in ("picture", "caption"):
                require(type(x) is int and type(y) is int, channel + " 必须用帧编号")
            else:
                require(
                    not re.search(
                        r"(?:未|没|没有)听(?!到|见|出|清)|未核听|仅转写|无法听|仅看波形|未回听",
                        w["method"] + " " + w["evidence"],
                    ),
                    channel + " 不得把未听区间记入复核",
                )
            require(
                type(x) in (int, float)
                and type(y) in (int, float)
                and begin - 1e-6 <= x < y <= end + 1e-6,
                channel + " 复核区间越界",
            )
            require(partial or x <= cursor + 1e-6, channel + " 复核区间断裂")
            cursor = max(cursor, y)
        require(
            partial or (windows and cursor >= end - 1e-6), channel + " 未复核到末尾"
        )
    require(all(w["channel"] in expected for w in r["reviews"]), "未知复核通道")
    images = sum(len(s["keys"]) for s in r["shots"])
    return f"{n} 帧 / {len(ids)} 段 / {images} 张图 / {len(audio)} 音轨，画面止于 {pts[-1]} 秒"


def missing(m, r):
    """Derive holes even if the author only documented some of them."""
    pts = m["pts"]
    gaps = list(r["gaps"])

    def add(item, a, b, reason="未填写", action="对照原件补核"):
        gaps.append(dict(item=item, start=a, end=b, reason=reason, next=action))

    for name in ("story", "style", "packaging"):
        if not r[name].strip():
            add(name, 0, m["duration"])
    for name in (
        "beats",
        "assets",
        "relations",
        "speech",
        "sound",
        "captions",
        "echoes",
    ):
        if not r[name] and name not in r["absent"]:
            add(name, 0, m["duration"])
    for group in (
        "shots",
        "assets",
        "relations",
        "speech",
        "sound",
        "captions",
        "beats",
        "echoes",
    ):
        for i, row in enumerate(r[group], 1):
            cols = [k for k, v in row.items() if isinstance(v, str) and not v.strip()]
            if group == "assets" and not row.get("refs"):
                cols.append("refs")
            if not cols:
                continue
            a, b = row.get("start", 0), row.get("end", m["duration"])
            if group in ("shots", "beats"):
                a, b = pts[a], pts[b]
            add(str(row.get("id", group + str(i))) + " " + ",".join(cols), a, b)
    bounds = {"picture": (pts[0], pts[-1]), "caption": (pts[0], pts[-1])}
    for st in m["streams"]:
        if st["codec_type"] == "audio":
            channel = f"audio-{st['index']}"
            bounds[channel] = track_span(m, st)
            if not any(x["track"] == st["index"] for x in r["sound"]):
                add(
                    channel + " 声场",
                    *bounds[channel],
                    "此轨未列声音事件",
                    "回听并记录声场或静默区间",
                )
    for name, (a, b) in bounds.items():
        for w in sorted(
            (w for w in r["reviews"] if w["channel"] == name), key=lambda w: w["start"]
        ):
            x, y = w["start"], w["end"]
            if name in ("picture", "caption"):
                x, y = pts[x], pts[y]
            if x > a + 1e-6:
                add(
                    name,
                    a,
                    x,
                    "无复核记录",
                    "回听原声" if name.startswith("audio") else "回看画面",
                )
            a = max(a, y)
        if b > a + 1e-6:
            add(
                name,
                a,
                b,
                "无复核记录",
                "回听原声" if name.startswith("audio") else "回看画面",
            )
    return gaps


def compare(left, right, out):
    require(left["sha256"] == right["sha256"], "两份报告原件不同")
    diffs = {}
    for name in (
        "shots",
        "speech",
        "captions",
        "sound",
        "assets",
        "relations",
        "beats",
        "echoes",
        "story",
        "style",
        "packaging",
        "gaps",
        "absent",
        "limits",
        "reviews",
        "status",
    ):
        a, b = left[name], right[name]
        if a == b:
            continue
        if (
            isinstance(a, list)
            and isinstance(b, list)
            and name in ("shots", "speech", "captions", "sound", "beats")
        ):

            def group(rows):
                index = {}
                for row in rows:
                    index.setdefault(row["start"], []).append(row)
                return index

            aa, bb = group(a), group(b)
            diffs[name] = [
                dict(start=t, left=aa.get(t, []), right=bb.get(t, []))
                for t in sorted(set(aa) | set(bb))
                if aa.get(t) != bb.get(t)
            ]
        else:
            diffs[name] = dict(left=a, right=b)
    save(
        out,
        dict(
            sha256=left["sha256"],
            differences=diffs,
            notice="文本与时间差异，不自动判定对错",
        ),
    )
    print("待复核类别", list(diffs))


def audit(src, folder, partial=False):
    m = read(folder / "source.json")
    require(timeline(src) == m, "媒体或时基与取证版本不符")
    r = read(folder / "report.json")
    try:
        summary = check(m, r, read(folder / "draft.json"), folder, partial)
    except (KeyError, TypeError, AttributeError) as exc:
        raise ValueError(
            f"报告字段缺失或类型不符，请对照 draft.json 和记录契约检查：{exc}"
        ) from exc
    print(
        ("部分完成，未通过完整复核：" if partial else "结构及取证覆盖通过：")
        + summary
        + "。语义须另行核对。限制项：",
        len(r["limits"]),
    )
    return m, r


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("source", type=Path)
    p.add_argument("dest", type=Path)
    p.add_argument("--partial", action="store_true")
    p.add_argument("--compare", nargs=2, type=Path, metavar=("OTHER_DIR", "DIFF_JSON"))
    args = p.parse_args()
    src = args.source.resolve(strict=True)
    _, report = audit(src, args.dest, args.partial)
    if args.compare:
        other, out = args.compare
        _, second = audit(
            src, other, read(other / "report.json")["status"] == "partial"
        )
        compare(report, second, out)
