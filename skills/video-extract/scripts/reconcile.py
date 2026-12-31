"""Align two independently written reports without interpreting either as truth."""

import re
import unicodedata
from bisect import bisect_left, bisect_right
from difflib import SequenceMatcher

from extract import save


def plain(text):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", str(text))).lower()


def exact_plain(text):
    """Normalize text while keeping value-bearing numeric and currency symbols."""
    s = unicodedata.normalize("NFKC", str(text)).lower()
    s = re.sub(r"[\u2212\u2010-\u2015](?=\d)", "-", s)
    s = re.sub(r"(?<=\d)([.:/])(?=\d)", lambda m: f"\x00{ord(m.group(1))}\x00", s)
    s = re.sub(r"([+\-±$¥€£])(?=\d)", lambda m: f"\x00{ord(m.group(1))}\x00", s)
    s = re.sub(r"(?<=\d)([%‰])", lambda m: f"\x00{ord(m.group(1))}\x00", s)
    return re.sub(r"[^\w\x00]+|_", "", s)


def similar(a, b):
    return SequenceMatcher(None, a, b, autojunk=False).ratio() if a and b else 0.0


def overlap(a, b):
    return min(a["end"], b["end"]) - max(a["start"], b["start"])


# Text in these columns affects staging or the recording, even if the time matches.
KEYS = {
    "speech": ("speaker", "mode", "translation", "delivery"),
    "sound": ("layer", "event", "mix"),
    "captions": (),
    "beats": ("event", "emotion"),
    "shots": (
        "assets",
        "composition",
        "motion",
        "performance",
        "light",
        "edit",
        "sound",
        "continuity",
    ),
}


def changes(first, second, name):
    """Compare ordered values across a 1:1 or split/merged passage."""

    def values(group, field):
        unique = []
        for x in group:
            v = x.get(field)
            if isinstance(v, str):
                v = unicodedata.normalize("NFKC", v).strip()
            elif field == "assets" and isinstance(v, list):
                v = sorted(v)
            if not unique or v != unique[-1]:
                unique.append(v)
        return unique

    return [
        field for field in KEYS[name] if values(first, field) != values(second, field)
    ]


def pair_rows(a, b, key, tolerance):
    starts = [x["start"] for x in b]
    options = []
    for i, x in enumerate(a):
        lo = bisect_left(starts, x["start"] - tolerance)
        hi = bisect_right(starts, x["start"] + tolerance)
        for j in range(lo, hi):
            y = b[j]
            if x.get("track") != y.get("track"):
                continue
            alike = similar(plain(x[key]), plain(y[key]))
            shared = overlap(x, y) / min(x["end"] - x["start"], y["end"] - y["start"])
            delta = abs(x["start"] - y["start"])
            if shared >= 0.5 or alike >= 0.5:
                # Never let a displaced identical line silently swap two rapid cues.
                options.append((delta / tolerance - 2 * alike - max(0, shared), i, j))
    pairs, used = {}, set()
    for _, i, j in sorted(options):
        if i not in pairs and j not in used:
            pairs[i] = j
            used.add(j)
    return pairs


def split_groups(a, b, pairs, key):
    """Combine only adjacent fragments with a common partner. Never reuse a row."""
    back = {j: i for i, j in pairs.items()}
    used_a, used_b = set(), set()
    for mine, theirs, matched, inv, mark, other, flip in (
        (a, b, pairs, back, used_a, used_b, False),
        (b, a, back, pairs, used_b, used_a, True),
    ):
        if len(mine) == len(matched):
            continue
        starts = [x["start"] for x in mine]
        for j, y in enumerate(theirs):
            if j in other:
                continue
            parts = []
            # Include the first fragment even when it leads the longer cue slightly.
            lo = bisect_left(starts, y["start"] - 1.5)
            for i in range(lo, bisect_left(starts, y["end"])):
                x = mine[i]
                if (
                    i not in mark
                    and matched.get(i, j) == j
                    and x.get("track") == y.get("track")
                    and overlap(x, y) >= 0.5 * (x["end"] - x["start"])
                ):
                    parts.append(i)
            if len(parts) < 2 or (j in inv and inv[j] not in parts):
                continue
            joined = plain("".join(mine[k][key] for k in parts))
            whole = plain(y[key])
            if similar(joined, whole) < 0.6:
                continue
            same_exact = exact_plain("".join(mine[k][key] for k in parts)) == exact_plain(
                y[key]
            )
            mark.update(parts)
            other.add(j)
            yield (
                ([j], parts, same_exact) if flip else (parts, [j], same_exact)
            )


def compare_rows(a, b, name, key, tol, close):
    pairs = pair_rows(a, b, key, tol)
    out = dict(
        critical=[],
        only_first=[],
        only_second=[],
        text=[],
        split=[],
        time=[],
        wording=[],
        same=0,
    )
    used_a, used_b = set(), set()
    exact = name in ("speech", "captions")
    if exact:
        for ii, jj, same_text in split_groups(a, b, pairs, key):
            first, second = [a[i] for i in ii], [b[j] for j in jj]
            fields = changes(first, second, name)
            record = dict(first=first, second=second, same_text=same_text)
            out["split"].append(record)
            if fields or not same_text:
                out["critical"].append(
                    dict(record, fields=fields + ([] if same_text else [key]))
                )
            used_a.update(ii)
            used_b.update(jj)
    # Flag order inversions whenever two cues have distinct starts on both drafts; preserve simultaneous onsets.
    seen = {}
    swapped = set()
    for i, j in sorted(pairs.items()):
        if i in used_a or j in used_b:
            continue
        track = a[i].get("track")
        prev = seen.setdefault(track, [])
        for p, q in prev:
            if (
                j < q
                and a[p]["start"] < a[i]["start"] - 1e-6
                and b[j]["start"] < b[q]["start"] - 1e-6
            ):
                swapped.update((p, i))
        prev.append((i, j))
    for i, j in sorted(pairs.items()):
        if i in used_a or j in used_b:
            continue
        used_a.add(i)
        used_b.add(j)
        x, y = a[i], b[j]
        entry = dict(first=x, second=y)
        fields = changes([x], [y], name)
        if i in swapped:
            fields.append("order")
        if fields:
            out["critical"].append(dict(entry, fields=fields))
        text = exact and exact_plain(x[key]) != exact_plain(y[key])
        if text:
            out["text"].append(entry)
        shift = [round(y[k] - x[k], 6) for k in ("start", "end")]
        timing = abs(shift[0]) > close or abs(shift[1]) > 2 * close
        if timing:
            out["time"].append(dict(entry, shift=shift))
        different = [
            k
            for k in sorted(x.keys() | y.keys())
            if k not in ("start", "end", key, *KEYS[name]) and x.get(k) != y.get(k)
        ]
        if different:
            out["wording"].append(dict(entry, fields=different))
        if not (fields or text or timing or different):
            out["same"] += 1
    out["only_first"] = [x for i, x in enumerate(a) if i not in used_a]
    out["only_second"] = [y for j, y in enumerate(b) if j not in used_b]
    return out


def compare_shots(a, b, pts):
    """Use shared boundaries as anchors. Retain actions on both sides of every edit."""

    def seconds(n):
        return pts[n] if pts else None

    left, right = ([s["start"] for s in rows] for rows in (a, b))
    out = dict(critical=[], only_first=[], only_second=[], time=[], wording=[], same=0)
    # First preserve exact cuts, then pair shifted cuts in order between them.
    pairs = {0: 0, len(a): len(b)}
    pos = {y: j for j, y in enumerate(right) if j}
    pairs.update((i, pos[x]) for i, x in enumerate(left) if i and x in pos)
    anchors = sorted(pairs.items())
    for (i, j), (end, stop) in zip(anchors, anchors[1:]):
        j += 1
        for k in range(i + 1, end):
            lo = bisect_left(right, left[k] - 3, j, stop)
            hi = bisect_right(right, left[k] + 3, lo, stop)
            if hi > lo:
                at = min(range(lo, hi), key=lambda p: abs(left[k] - right[p]))
                pairs[k] = at
                j = at + 1
                out["time"].append(
                    dict(first=left[k], second=right[at], time=seconds(left[k]))
                )
    out["same_cuts"] = sum(
        left[i] == right[j] for i, j in pairs.items() if 0 < i < len(left)
    )
    used = set(pairs.values())
    for side, cuts, found in (
        ("only_first", left, pairs),
        ("only_second", right, used),
    ):
        out[side] = [
            dict(frame=x, time=seconds(x)) for i, x in enumerate(cuts) if i not in found
        ]
    anchors = sorted(pairs.items())
    for (i, j), (end, stop) in zip(anchors, anchors[1:]):
        first, second = a[i:end], b[j:stop]
        fields = changes(first, second, "shots")
        first_keys = sorted({k for s in first for k in s.get("keys", [])})
        second_keys = sorted({k for s in second for k in s.get("keys", [])})
        if first_keys != second_keys:
            fields.append("keys")
        if len(first) != 1 or len(second) != 1:
            fields.append("cuts")
        entry = dict(first=first, second=second)
        if first_keys != second_keys:
            entry["keys_diff"] = dict(
                only_first=[k for k in first_keys if k not in second_keys],
                only_second=[k for k in second_keys if k not in first_keys],
            )
        if fields:
            out["critical"].append(dict(entry, fields=fields))
        other = [
            k
            for k in ("intent", "prompt")
            if [x.get(k) for x in first] != [y.get(k) for y in second]
        ]
        if other and not fields:
            out["wording"].append(dict(entry, fields=other))
        if (
            not (fields or other)
            and first[0]["start"] == second[0]["start"]
            and first[0]["end"] == second[0]["end"]
        ):
            out["same"] += 1
    return out


def compare(left, right, out, pts=None):
    if left["sha256"] != right["sha256"]:
        raise ValueError("两份报告原件不同")
    timed = {
        "speech": ("original", 1.5, 0.3),
        "captions": ("text", 1, 0.1),
        "sound": ("event", 1.5, 0.5),
        "beats": ("event", 1.5, 0.5),
    }
    diffs = {}
    for name in (
        "speech",
        "sound",
        "shots",
        "captions",
        "beats",
        "assets",
        "relations",
        "echoes",
        "story",
        "style",
        "packaging",
        "gaps",
        "absent",
        "exceptions",
        "limits",
        "reviews",
        "status",
    ):
        a, b = left.get(name, []), right.get(name, [])
        if a == b:
            continue
        if name in ("speech", "sound", "captions") and (
            (
                not a
                and left.get("status") == "partial"
                and name not in left.get("absent", {})
            )
            or (
                not b
                and right.get("status") == "partial"
                and name not in right.get("absent", {})
            )
        ):
            diffs[name] = dict(
                unreviewed="second" if not b else "first",
                first_count=len(a),
                second_count=len(b),
            )
            print(name, "第二份未核" if not b else "第一份未核")
            continue
        if name == "shots":
            diffs[name] = compare_shots(a, b, pts)
        elif name in timed:
            if name == "beats" and pts:
                a, b = (
                    [dict(x, start=pts[x["start"]], end=pts[x["end"]]) for x in rows]
                    for rows in (a, b)
                )
            diffs[name] = compare_rows(a, b, name, *timed[name])
        else:
            diffs[name] = dict(first=a, second=b)
            continue
        print(
            name,
            " ".join(
                f"{k}={len(v) if isinstance(v, list) else v}"
                for k, v in diffs[name].items()
            ),
        )
    save(
        out,
        dict(
            sha256=left["sha256"],
            differences=diffs,
            order="先补 unreviewed，优先核 critical、only_first、only_second、text，再核 split、time 和 wording",
            notice="文字与时间提示仅供回片，不能自动判对错。缺听音或缺画面的稿件不代表原片缺少对应内容。",
        ),
    )
    print("对照类别", list(diffs))
