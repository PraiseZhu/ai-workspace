"""Cross-check original media, evidence and coverage. Does not judge artistic accuracy."""

import argparse
import math
import re
from collections import Counter
from pathlib import Path

from crosscheck import NOT_HEARD, crosscheck
from reconcile import compare as compare, plain, similar
from extract import fingerprint, read, timeline, track_span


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
        "根据实际情况填写",
        "待核实",
        "按原片",
        "请参照原片",
        "略",
    }


def fields(row, names, where):
    for key in names.split():
        require(filled(row.get(key)), f"{where} 缺 {key}")


SHOT_TEXT = "composition motion performance light edit sound intent continuity prompt"


def duplicates(shots):
    """Test for copied directions, not recurring facts about a set or a soundtrack."""
    flagged = set()
    prefixes = re.compile(r"S\d+|第\s*\d+\s*镜(?:头)?|镜(?:头)?\s*#?\d+|[0-9.]+秒")
    for shot in shots:
        values = Counter(plain(shot.get(k, "")) for k in SHOT_TEXT.split())
        if any(v and n >= 4 for v, n in values.items()):
            flagged.add(shot["id"])
    for field in SHOT_TEXT.split():
        raw = [shot.get(field, "") for shot in shots]
        items = [plain(prefixes.sub("", s)) for s in raw]
        counts = Counter(
            x for x, shot in zip(items, shots) if x and not shot.get("repeat_of")
        )
        # For a genuine reprise, the shot must refer back to an earlier occurrence.
        for i, (shot, x) in enumerate(zip(shots, items)):
            if not x or shot.get("repeat_of"):
                continue
            if counts[x] >= 3 and (
                (field == "prompt" and (len(x) > 10 or counts[x] * 2 >= len(shots)))
                or (
                    field in ("motion", "sound")
                    and (
                        len(x) > 40
                        or (
                            len(x) > 10
                            and counts[x] * 2 >= len(shots)
                            and prefixes.match(raw[i])
                        )
                    )
                )
                or (
                    field not in ("prompt", "motion", "sound")
                    and (len(x) > 40 or (len(x) > 10 and counts[x] * 2 >= len(shots)))
                )
            ):
                flagged.add(shot["id"])
            if field == "prompt" and len(x) > 10 and counts[x] < 3:
                near = 0
                for j in range(max(0, i - 6), min(len(items), i + 7)):
                    y = items[j]
                    if (
                        i != j
                        and not shots[j].get("repeat_of")
                        and len(y) > 10
                        and abs(len(x) - len(y)) <= 2
                        and similar(x, y) >= 0.9
                    ):
                        near += 1
                if near >= 2:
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
        if "repeat_of" in s:
            require(
                s["repeat_of"] in ids and filled(s["continuity"]),
                name + " 重复画面须引用前镜并写明衔接依据",
            )
        used.update(s["assets"])
        ids.add(name)
        last = b
    require(last == n and assets == used, "尾帧缺失或资产未使用")
    repeated = duplicates(r["shots"])
    require(
        not repeated,
        "多镜说明重复或疑似占位："
        + "、".join(repeated[:8])
        + "。核对实景，重现镜头注明 repeat_of 和衔接依据",
    )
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
    require(isinstance(r.get("exceptions", []), list), "exceptions 必须为数组")
    for e in r.get("exceptions", []):
        fields(e, "kind reason", "例外")
        require(e["kind"] in ("asr", "caption", "text", "variant"), "例外类别错误")
        require(
            all(
                type(e[t]) in (float, int) and math.isfinite(e[t])
                for t in ("start", "end")
            )
            and 0 <= e["start"] < e["end"] <= duration + 1e-6,
            "例外时间错误",
        )
        if e["kind"] in ("asr", "caption"):
            require(
                type(e.get("track")) is int and e["track"] in audio,
                "例外须写明对应音轨",
            )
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
                    not NOT_HEARD.search(plain(w["method"] + " " + w["evidence"])),
                    channel + " 不得把未听区间记入复核",
                )
                require(
                    ("heard" not in w and partial) or w.get("heard") is True,
                    channel
                    + " 只有实际播放原声后才能填写 heard=true，未听区间留作缺口",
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
        if channel.startswith("audio-"):
            heard_notes = [
                plain(w["evidence"]) for w in windows if w.get("heard") is True
            ]
            require(
                len(set(heard_notes)) == len(heard_notes),
                channel + " 重复使用同一条听音依据，请记录各段可核的声音",
            )
    require(all(w["channel"] in expected for w in r["reviews"]), "未知复核通道")
    findings = list(crosscheck(m, r, folder))
    if not partial and findings:
        raise ValueError(
            f"有 {len(findings)} 处待核："
            + "；".join(
                f"{g['item']} {g['start']:.3f}–{g['end']:.3f} 秒 {g['reason']}"
                for g in findings[:10]
            )
        )
    images = sum(len(s["keys"]) for s in r["shots"])
    summary = f"{n} 帧 / {len(ids)} 段 / {images} 张图 / {len(audio)} 音轨，画面止于 {pts[-1]} 秒"
    if findings:
        first = findings[0]
        summary += f"。另有 {len(findings)} 处待核，首项 {first['item']} {first['start']:.3f} 秒。详见导出缺口"
    no_asr = [k for k in audio if not read(folder / f"audio-{k}-asr.json")["segments"]]
    if no_asr:
        summary += f"。音轨 {no_asr} 没有听写候选，无法用听写反查"
    return summary


def missing(m, r, folder=None):
    """Derive holes even if the author only documented some of them."""
    pts = m["pts"]
    gaps = list(r["gaps"])
    if folder is not None:
        gaps.extend(crosscheck(m, r, folder))

    declared = {(x["item"], x["start"], x["end"]) for x in r["gaps"]}

    def add(item, a, b, reason="未填写", action="对照原件补核"):
        if (item, a, b) in declared:
            return
        gaps.append(dict(item=item, start=a, end=b, reason=reason, next=action))

    for name in ("story", "style", "packaging"):
        if not r[name].strip():
            add(name, 0, m["duration"])
    for name in ("beats", "assets", "relations", "captions", "echoes"):
        if not r[name] and name not in r["absent"]:
            add(name, pts[0], pts[-1])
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
            if not r["speech"] and "speech" not in r["absent"]:
                add(
                    channel + " speech",
                    *bounds[channel],
                    "未核人声",
                    "听原声核对人声或确认没有人声",
                )
            if folder is None and not any(
                x["track"] == st["index"] for x in r["sound"]
            ):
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
    meta, report = audit(src, args.dest, args.partial)
    if args.compare:
        other, out = args.compare
        _, second = audit(
            src, other, read(other / "report.json")["status"] == "partial"
        )
        compare(report, second, out, meta["pts"])
