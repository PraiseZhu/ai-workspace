"""Find missing cues and mismatched text. These are review prompts, not transcripts."""

import csv
import math
import re
from bisect import bisect_left

from extract import read, track_span
from reconcile import overlap, plain, similar


NOT_HEARD = re.compile(
    r"(?:尚未|并未|未|没(?:有)?|无法|不能|不曾)(?:实际|直接|亲自)?"
    r"(?:听(?!到|见|出|清|懂|明白|准)|核听|试听|回听|播放|收听|听取)"
    r"|(?:仅|只|光)(?:靠|凭|看|读|参考|使用|依据|基于|通过|根据)?(?:了)?(?:自动|离线)?(?:转写|听写|字幕|波形|文字稿)"
    r"|(?:依据|根据|按照?|参考|凭)(?:自动|离线)?(?:听写|转写|字幕|波形)(?:稿|候选|结果)?(?:整理|填写|推测|判断|推断)"
    r"|(?:notplayed|didnotlisten|transcriptonly)"
)
# Do not suppress real lines with mixed labels such as “对白或非语词”.
WORDLESS = {"非语词", "叹气", "呼吸", "喘气", "哭声", "笑声", "哼唱", "歌声", "歌词"}


def note(item, a, b, reason, action):
    return dict(item=item, start=a, end=b, reason=reason, next=action)


def sound_holes(rows, begin, end, track):
    """Union all concurrent layers of this track, keeping the independent audio tail."""
    at = begin
    for row in rows:
        if row["track"] != track:
            continue
        if row["start"] > at + 1e-6:
            yield at, row["start"]
        at = max(at, row["end"])
    if at < end - 1e-6:
        yield at, end


def starts_gaps(m, r):
    """Check the second pass's cue starts without losing simultaneous onsets."""
    for w in r["reviews"]:
        channel = w["channel"]
        if channel == "picture":
            continue
        a, b = w["start"], w["end"]
        track = None
        if channel == "caption":
            a, b = m["pts"][a], m["pts"][b]
            groups = ("captions",)
        else:
            track = int(channel.split("-")[1])
            groups = ("speech", "sound")
            if w.get("heard") is not True:
                yield note(
                    channel,
                    a,
                    b,
                    "没有实际听音声明 heard=true",
                    "播放原声后记录实际复听范围",
                )
                continue
        starts = w.get("starts", {})
        if not isinstance(starts, dict) or not starts.keys() <= set(groups):
            raise ValueError(f"{channel} starts 类别不符")
        for group in groups:
            item = "屏幕文字起点" if group == "captions" else f"{channel} {group} 起点"
            if group not in starts:
                yield note(
                    item,
                    a,
                    b,
                    "没有独立复查起点",
                    "单独看画面或听原声，按秒记下 starts",
                )
                continue
            marks = starts[group]
            if (
                not isinstance(marks, list)
                or not all(
                    type(v) in (int, float) and math.isfinite(v) and a <= v < b
                    for v in marks
                )
                or marks != sorted(marks)
            ):
                raise ValueError(f"{item} 须在复核区间内按秒升序排列")
            actual = [
                x["start"]
                for x in r[group]
                if a <= x["start"] < b and (track is None or x["track"] == track)
            ]
            for t, why in unmatched(marks, actual):
                yield note(item, t, min(t + 0.1, b), why, "核对漏记、时间和所属轨道")


def unmatched(marks, actual):
    """Ordered 1:1 matching. Prefer a closer neighbour on the side with extra cues."""
    i = j = 0
    while i < len(marks) or j < len(actual):
        a = marks[i] if i < len(marks) else math.inf
        b = actual[j] if j < len(actual) else math.inf
        if abs(a - b) <= 0.100001:
            extra = (len(marks) - i) - (len(actual) - j)
            if extra > 0 and abs(marks[i + 1] - b) < abs(a - b):
                yield a, "复查起点在表内无对应记录"
                i += 1
            elif extra < 0 and abs(actual[j + 1] - a) < abs(a - b):
                yield b, "表内记录缺少复查起点"
                j += 1
            else:
                i += 1
                j += 1
        elif a < b:
            yield a, "复查起点在表内无对应记录"
            i += 1
        else:
            yield b, "表内记录缺少复查起点"
            j += 1


def covered(row, others):
    at = row["start"]
    total = 0
    for x in others:
        a, b = max(at, x["start"]), min(row["end"], x["end"])
        if b > a:
            total += b - a
            at = b
    return total / (row["end"] - row["start"])


def neighbours(rows):
    """Read only intersecting records. Rows are validated in start order."""
    starts = [x["start"] for x in rows]
    longest = max((x["end"] - x["start"] for x in rows), default=0)

    def lookup(row):
        lo = bisect_left(starts, row["start"] - longest)
        hi = bisect_left(starts, row["end"])
        return [x for x in rows[lo:hi] if overlap(x, row) > 0]

    return lookup


def matches(text, choices, *, transcript=False):
    text = plain(text)
    # One changed character can reverse the meaning of a short answer.
    threshold = (1 if len(text) <= 4 else 0.65) if transcript else 0.5
    for other in choices:
        word = plain(other)
        if (
            word
            and text
            and ((not transcript and text in word) or similar(text, word) >= threshold)
        ):
            return True
    return False


def text_gaps(r, folder):
    """Cross-reference ASR, speech and screen text; keep explicit exceptions local."""
    exceptions = list(r.get("exceptions", []))

    def excused(kind, row, track=None):
        for i, e in enumerate(exceptions):
            if (
                e["kind"] == kind
                and (track is None or e.get("track") == track)
                and abs(e["start"] - row["start"]) <= 0.05
                and abs(e["end"] - row["end"]) <= 0.05
            ):
                exceptions.pop(i)
                return True
        return False

    speech = [
        s for s in r["speech"] if plain(s["original"]) and s["mode"] not in WORDLESS
    ]
    captions = [
        c for c in r["captions"] if c["text"].strip() and not excused("text", c)
    ]
    variant_captions = []
    regular_captions = []
    for c in captions:
        if excused("variant", c):
            variant_captions.append(c)
        else:
            regular_captions.append(c)
    visible = neighbours(regular_captions)
    voices = neighbours(speech)
    unmatched_speech = []
    for k in r["audio_tracks"]:
        lines = [x for x in speech if x["track"] == k]
        spoken = neighbours(lines)
        for c in read(folder / f"audio-{k}-asr.json")["segments"]:
            if not plain(c["text"]) or excused("asr", c, k):
                continue
            pool = [
                x
                for x in spoken(c)
                if overlap(x, c)
                >= 0.1 * min(c["end"] - c["start"], x["end"] - x["start"])
            ]
            words = [x["original"] for x in pool]
            if not matches(c["text"], [*words, "".join(words)], transcript=True):
                yield note(
                    f"听写对照 audio-{k}",
                    c["start"],
                    c["end"],
                    "听写与台词文字不符或漏记：" + c["text"][:48],
                    "回听原声，核对分句和原文。误识别用 asr 说明",
                )
        for x in lines:
            if excused("caption", x, k):
                continue
            if not captions:
                continue
            shown = visible(x)
            # Some captions lead or lag the sound, especially one-word replies.
            if covered(x, shown) < 0.6 and not any(
                plain(x["original"]) in plain(c["text"]) for c in shown
            ):
                unmatched_speech.append((k, x))
    if unmatched_speech and variant_captions:
        # 1. Pair text-matching shifted variant captions 1:1 per track so a delayed caption
        #    cannot also silently mask an unrelated speech line at its shifted position.
        shifted_pairs = []
        for si, (k, x) in enumerate(unmatched_speech):
            for vi, vc in enumerate(variant_captions):
                ov = overlap(x, vc)
                gap = max(0.0, max(x["start"] - vc["end"], vc["start"] - x["end"]))
                text_ok = any(
                    matches(line, [x["original"], x["translation"]])
                    for line in [*vc["text"].splitlines(), vc["text"]]
                ) or plain(x["original"]) in plain(vc["text"])
                if ov <= 0 and text_ok and gap <= 5.0:
                    shifted_pairs.append((abs(vc["start"] - x["start"]), si, vi, k))
        used_speech = set()
        shifted_variants = set()
        for _, si, vi, k in sorted(shifted_pairs):
            if si not in used_speech and (k, vi) not in shifted_variants:
                used_speech.add(si)
                shifted_variants.add((k, vi))

        # 2. In-place variant captions (e.g., one merged paraphrase covering multiple lines)
        #    contribute to normal coverage for every speech line they genuinely overlap.
        inplace_variants_used = set()
        for si, (k, x) in enumerate(unmatched_speech):
            if si in used_speech:
                continue
            avail = [
                (vi, vc)
                for vi, vc in enumerate(variant_captions)
                if (k, vi) not in shifted_variants and overlap(x, vc) > 0
            ]
            if not avail:
                continue
            combined = sorted(
                [*visible(x), *(vc for _, vc in avail)], key=lambda row: row["start"]
            )
            if covered(x, combined) >= 0.6 or any(
                plain(x["original"]) in plain(vc["text"]) for _, vc in avail
            ):
                used_speech.add(si)
                for vi, _ in avail:
                    inplace_variants_used.add((k, vi))

        # 3. Remaining unconsumed variant captions may excuse at most one nearby shifted line.
        fallback_pairs = []
        for si, (k, x) in enumerate(unmatched_speech):
            if si in used_speech:
                continue
            for vi, vc in enumerate(variant_captions):
                if (k, vi) in shifted_variants or (k, vi) in inplace_variants_used:
                    continue
                gap = max(0.0, max(x["start"] - vc["end"], vc["start"] - x["end"]))
                if gap <= 2.0:
                    fallback_pairs.append((abs(vc["start"] - x["start"]), si, vi, k))
        used_fallback = set()
        for _, si, vi, k in sorted(fallback_pairs):
            if si not in used_speech and (k, vi) not in used_fallback:
                used_speech.add(si)
                used_fallback.add((k, vi))

        unmatched_speech = [
            item for si, item in enumerate(unmatched_speech) if si not in used_speech
        ]
    for k, x in unmatched_speech:
        yield note(
            f"字幕对照 audio-{k}",
            x["start"],
            x["end"],
            "台词缺对应字幕或时间错位",
            "逐帧看画面，确无字幕用 caption 说明",
        )
    if speech:
        for c in regular_captions:
            pool = voices(c)
            if covered(c, pool) < 0.4 and not any(
                plain(x["original"]) in plain(c["text"]) for x in pool
            ):
                yield note(
                    "台词对照",
                    c["start"],
                    c["end"],
                    "屏幕文字与台词时间不符或漏记",
                    "回听短句。非对白文字用 text 说明",
                )
                continue
            candidates = []
            for key in ("original", "translation"):
                values = [s[key] for s in pool]
                candidates.extend(values + ["".join(values)])
            if not any(
                matches(line, candidates)
                for line in [*c["text"].splitlines(), c["text"]]
            ):
                yield note(
                    "字幕文字",
                    c["start"],
                    c["end"],
                    "文字与台词原文、译意均未对上",
                    "核对画面原字与实际听音。独立意译或异文用 variant 说明",
                )
    if exceptions:
        raise ValueError("例外未对应单条记录，请核对 kind、track 和起止秒")


def silent_conflict(r, folder, k):
    """A measured signal can disprove an absolute mute, never identify its source."""
    rows = [x for x in r["sound"] if x["track"] == k]
    if not rows or not all(
        plain(x["event"])
        in {"静默", "静音", "无声", "全程静音", "全程静默", "完全无声"}
        for x in rows
    ):
        return
    with (folder / f"audio-{k}-levels.csv").open(encoding="utf-8", newline="") as f:
        for x in csv.DictReader(f):
            if float(x["rms_dbfs"]) > -30:
                yield note(
                    f"audio-{k} 声场",
                    float(x["start_s"]),
                    float(x["end_s"]),
                    "整轨写为静音，但实测电平高于 −30 dBFS",
                    "回听此处，不凭电平推测声源",
                )
                return


def crosscheck(m, r, folder):
    for stream in m["streams"]:
        if stream["codec_type"] == "audio":
            k = stream["index"]
            yield from silent_conflict(r, folder, k)
            for a, b in sound_holes(r["sound"], *track_span(m, stream), k):
                yield note(
                    f"audio-{k} 声场",
                    a,
                    b,
                    "声场时间未覆盖",
                    "回听该区间，静默也单独记录",
                )
    yield from starts_gaps(m, r)
    yield from text_gaps(r, folder)
