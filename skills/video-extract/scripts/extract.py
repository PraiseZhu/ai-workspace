"""Local video evidence. Python 3.9+, ffmpeg and ffprobe. Frame ranges are [in,out)."""

import argparse
import hashlib
import json
import math
import re
import subprocess
from pathlib import Path


def run(*args):
    return subprocess.check_output(list(map(str, args)), encoding="utf-8")


def probe(src, *args):
    return json.loads(
        run(
            "ffprobe",
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            *args,
            "-of",
            "json",
            src,
        )
    )


def ff(src, *args):
    return run(
        "ffmpeg",
        "-nostdin",
        "-n",
        "-v",
        "error",
        "-xerror",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        src,
        *args,
    )


def save(path, data):
    with path.open("x", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False)


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def fingerprint(src):
    h = hashlib.sha256()
    with src.open("rb") as f:
        for block in iter(lambda: f.read(1048576), b""):
            h.update(block)
    return h.hexdigest()


def alignment_options(stream):
    if not stream.get("gap_samples"):
        return []
    return [
        "-af",
        "asetpts=PTS-STARTPTS,aresample=async=1:min_hard_comp=0.002:first_pts=0",
    ]


def timeline(src):
    meta = probe(
        src,
        "-show_entries",
        "stream=index,codec_type,codec_name,start_time,duration,width,height,"
        "time_base,avg_frame_rate,r_frame_rate,channels,sample_rate:"
        "stream_tags=language:stream_side_data=rotation:format=duration,start_time,format_name",
    )
    video = probe(
        src,
        "-select_streams",
        "V:0",
        "-show_streams",
        "-show_entries",
        "stream=index,start_time,duration",
    )["streams"]
    if not video:
        raise ValueError("无可解码画面")
    v = video[0]
    rows = probe(
        src,
        "-select_streams",
        "V:0",
        "-show_frames",
        "-show_entries",
        "frame=best_effort_timestamp_time,duration_time,pkt_duration_time",
    )["frames"]
    ts = [float(f["best_effort_timestamp_time"]) for f in rows]
    if (
        not ts
        or not all(map(math.isfinite, ts))
        or any(b <= a for a, b in zip(ts, ts[1:]))
    ):
        raise ValueError("画面时间戳缺失或非递增，需按原始时基复核")
    origin = min(ts[0], float(meta["format"].get("start_time", ts[0])))
    last = rows[-1]
    span = float(last.get("duration_time", last.get("pkt_duration_time", 0)))
    end = float(v.get("start_time", ts[0])) + float(v.get("duration", 0))
    if end <= ts[-1]:
        end = ts[-1] + span
    if not math.isfinite(end) or end <= ts[-1]:
        raise ValueError("尾帧无可靠时长")
    pts = [round(t - origin, 6) for t in ts + [end]]
    duration = max(pts[-1], float(meta["format"].get("duration", 0)))
    for stream in meta["streams"]:
        if stream["codec_type"] != "audio":
            continue
        # Matroska may omit stream duration. MPEG-TS reports a packet estimate.
        # MP4 without an edit list can have a gap after the AAC priming frame.
        formats = meta["format"].get("format_name", "").split(",")
        estimated = "duration" not in stream or "mpegts" in formats
        if not estimated and "mov" not in formats:
            continue
        frames = probe(
            src,
            "-select_streams",
            str(stream["index"]),
            "-show_frames",
            "-show_entries",
            "frame=nb_samples,best_effort_timestamp_time",
        )["frames"]
        if not frames:
            raise ValueError("音轨无可解码帧")
        rate = int(stream["sample_rate"])
        start = float(frames[0]["best_effort_timestamp_time"])
        samples = gaps = 0
        for frame in frames:
            timestamp = float(frame["best_effort_timestamp_time"])
            delta = round((timestamp - start) * rate) - samples - gaps
            if delta < -0.002 * rate:
                raise ValueError("音轨时间戳重叠，需按原始时间戳复核")
            if delta > 0.002 * rate:
                gaps += delta
            samples += int(frame["nb_samples"])
        if gaps:
            stream.update(gap_samples=gaps, decoded_samples=samples)
        if not estimated:
            continue
        stream["start_time"] = str(start)
        stream["duration"] = str((samples + gaps) / rate)
        duration = max(duration, start - origin + (samples + gaps) / rate)
    return dict(
        sha256=fingerprint(src),
        streams=meta["streams"],
        video=v["index"],
        origin=origin,
        pts=pts,
        frames=len(ts),
        duration=duration,
    )


def track_span(m, stream):
    start = float(stream.get("start_time", m["origin"])) - m["origin"]
    end = min(
        m["duration"], start + float(stream.get("duration", m["duration"] - start))
    )
    if end <= max(0, start):
        raise ValueError("音轨时间无效")
    return max(0, start), end


def listen_guide(path, start, stop, model=None):
    """Measured mono levels, not a classification of music or speech."""
    import array
    import csv
    import sys

    stem = path.with_suffix("")
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        str(path),
        "-f",
        "s16le",
        "-",
    ]
    with (
        subprocess.Popen(cmd, stdout=subprocess.PIPE) as p,
        Path(str(stem) + "-levels.csv").open(
            "x", encoding="utf-8", newline=""
        ) as handle,
    ):
        writer = csv.writer(handle)
        writer.writerow(["start_s", "end_s", "rms_dbfs", "change_db"])
        k, prev = 0, None
        while True:
            raw = p.stdout.read(640)
            if not raw:
                break
            samples = array.array("h", raw)
            if sys.byteorder != "little":
                samples.byteswap()
            db = round(
                10
                * math.log10(
                    max(1e-12, sum(x * x for x in samples) / len(samples) / 32768**2)
                ),
                2,
            )
            t = start + k / 16000
            k += len(samples)
            if t < stop:
                writer.writerow(
                    [
                        round(t, 6),
                        round(min(stop, start + k / 16000), 6),
                        db,
                        "" if prev is None else round(db - prev, 2),
                    ]
                )
            prev = db
        p.stdout.close()
        if p.wait() or k == 0:
            raise ValueError("声音测量失败")
    # showwavespic may exit successfully without a file if width exceeds sample count.
    wave = Path(str(stem) + "-wave.png")
    ff(
        path,
        "-filter_complex",
        f"showwavespic=s={min(1800, k)}x300:colors=teal:scale=sqrt",
        "-frames:v",
        1,
        wave,
    )
    if not wave.is_file() or not wave.stat().st_size:
        raise ValueError("未生成有效的音轨波形图")
    result = dict(start=start, end=stop, status="未启用离线听写", segments=[])
    if model:
        import os

        os.environ["HF_HUB_OFFLINE"] = "1"
        try:
            from faster_whisper import WhisperModel

            engine = WhisperModel(
                model, device="cpu", compute_type="int8", local_files_only=True
            )
            segments, info = engine.transcribe(str(path), word_timestamps=True)
            rows = []
            for seg in segments:
                a, b = round(start + seg.start, 6), min(stop, round(start + seg.end, 6))
                if a < b:
                    rows.append(dict(start=a, end=b, text=seg.text.strip()))
            result.update(
                status="自动候选，未核听", language=info.language, segments=rows
            )
        except (ImportError, OSError, RuntimeError, ValueError) as e:
            result.update(status="离线听写不可用，需回听原声", reason=type(e).__name__)
    print(path.name, result["status"], len(result["segments"]))
    save(Path(str(stem) + "-asr.json"), result)


def scan(src, dest, threshold, sheets, model=None):
    if not 0 < threshold <= 1:
        raise ValueError("阈值应在 (0,1] 内")
    m = timeline(src)
    dest.mkdir(parents=True, exist_ok=False)
    stats = ff(
        src,
        "-map",
        "0:V:0",
        "-an",
        "-vf",
        "scale=320:-2,format=yuv420p,select='gte(scene,0)',"
        "blackframe=amount=0:threshold=36,metadata=mode=print:file=-",
        "-f",
        "null",
        "-",
    )
    scores = list(map(float, re.findall(r"lavfi.scene_score=([\d.]+)", stats)))
    dark = list(map(int, re.findall(r"lavfi.blackframe.pblack=(\d+)", stats)))
    if len(scores) != m["frames"] or len(dark) != len(scores):
        raise ValueError("探测、解码帧数不一致")
    cuts = [
        i
        for i in range(1, len(scores))
        if scores[i] >= threshold or (dark[i] >= 96) != (dark[i - 1] >= 96)
    ]
    save(dest / "candidates.json", cuts)
    with (dest / "frames.csv").open("x", encoding="utf-8") as f:
        print("frame,pts,scene,black_percent", file=f)
        for i, value in enumerate(scores):
            print(i, m["pts"][i], value, dark[i], sep=",", file=f)
    for s in m["streams"]:
        if s["codec_type"] == "audio":
            idx = s["index"]
            ff(
                src,
                "-map",
                f"0:{idx}",
                "-vn",
                *alignment_options(s),
                "-ac",
                1,
                "-ar",
                16000,
                "-c:a",
                "flac",
                dest / f"audio-{idx}.flac",
            )
            listen_guide(dest / f"audio-{idx}.flac", *track_span(m, s), model)
    if sheets:
        # 100 consecutive decoded frames per sheet, row-major, no rate conversion.
        ff(
            src,
            "-map",
            "0:V:0",
            "-an",
            "-vf",
            "scale=144:96:force_original_aspect_ratio=decrease,pad=144:96:(ow-iw)/2:(oh-ih)/2,tile=10x10",
            "-fps_mode",
            "passthrough",
            "-start_number",
            0,
            "-q:v",
            3,
            dest / "sheet-%05d.jpg",
        )
        if len(list(dest.glob("sheet-*.jpg"))) != math.ceil(m["frames"] / 100):
            raise ValueError("拼图页数不符")
    save(dest / "source.json", m)
    print(
        f"{m['frames']} 帧，画面止于 {m['pts'][-1]}，容器 {m['duration']} 秒，{len(cuts)} 个候选边界，待核对"
    )


def intervals(n, starts):
    if not isinstance(starts, list) or any(
        type(i) is not int or not 0 < i < n for i in starts
    ):
        raise ValueError("只填写内部切点帧号，首尾自动补齐")
    if starts != sorted(set(starts)):
        raise ValueError("切点重复或逆序")
    return list(zip([0] + starts, starts + [n]))


def keyframes(src, dest, numbers):
    # Use the same decoded ordinal as ffprobe. A filter file avoids shell limits.
    folder = dest / "keys"
    folder.mkdir()

    def select(ids):
        if len(ids) <= 32:
            return "+".join(f"eq(n\\,{i})" for i in ids)
        mid = len(ids) // 2
        return f"if(lt(n\\,{ids[mid]})\\,{select(ids[:mid])}\\,{select(ids[mid:])})"

    expr = select(numbers)
    with (dest / "select.txt").open("x", encoding="ascii") as script:
        script.write("select=" + expr + ",scale=min(960\\,iw):-2")
    ff(
        src,
        "-map",
        "0:V:0",
        "-an",
        "-filter_script:v",
        dest / "select.txt",
        "-fps_mode",
        "passthrough",
        "-q:v",
        2,
        folder / "seq-%08d.jpg",
    )
    if len(list(folder.glob("seq-*.jpg"))) != len(numbers):
        raise ValueError("关键帧数量不一致")
    for j, i in enumerate(numbers, 1):
        (folder / f"seq-{j:08d}.jpg").rename(folder / f"{i}.jpg")


def board(src, dest, edit):
    m = read(dest / "source.json")
    if m["sha256"] != fingerprint(src):
        raise ValueError("原件已变")
    spec = read(edit)
    pairs = intervals(m["frames"], spec["cuts"])
    extra = spec.get("extra", [])
    if any(type(i) is not int or not 0 <= i < m["frames"] for i in extra):
        raise ValueError("关键帧越界")
    shots = []
    for j, (a, b) in enumerate(pairs, 1):
        keys = sorted({a, (a + b) // 2, b - 1}.union(i for i in extra if a <= i < b))
        shots.append(
            dict(
                id=f"S{j:04}",
                start=a,
                end=b,
                keys=keys,
                assets=[],
                composition="",
                motion="",
                performance="",
                light="",
                edit="",
                sound="",
                intent="",
                continuity="",
                prompt="",
            )
        )
    keyframes(src, dest, [i for row in shots for i in row["keys"]])
    aud = [s["index"] for s in m["streams"] if s["codec_type"] == "audio"]
    files = sorted((dest / "keys").glob("*.jpg")) + [
        dest / f"audio-{i}.flac" for i in aud
    ]
    files.extend(
        p for p in dest.glob("audio-*-*") if p.suffix in (".csv", ".png", ".json")
    )
    save(
        dest / "proof.json",
        {p.relative_to(dest).as_posix(): fingerprint(p) for p in files},
    )
    save(
        dest / "draft.json",
        dict(
            sha256=m["sha256"],
            status="partial",
            gaps=[],
            relations=[],
            story="",
            style="",
            packaging="",
            beats=[],
            assets=[],
            shots=shots,
            speech=[],
            captions=[],
            sound=[],
            echoes=[],
            reviews=[],
            exceptions=[],
            audio_tracks=aud,
            limits=[],
            absent={},
        ),
    )
    print(len(shots), "段，已生成取证图和空白记录，请另存 report.json 后填写")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=["scan", "board"])
    p.add_argument("source", type=Path)
    p.add_argument("dest", type=Path)
    p.add_argument("--asr", help="已缓存的 faster-whisper 模型名或本地目录")
    p.add_argument("--edit", type=Path)
    p.add_argument("--sheets", action="store_true")
    p.add_argument("--threshold", type=float, default=0.18)
    args = p.parse_args()
    src = args.source.resolve(strict=True)
    if not src.is_file():
        p.error("请选择本地视频文件")
    if args.mode == "scan":
        scan(src, args.dest, args.threshold, args.sheets, args.asr)
    elif args.edit:
        board(src, args.dest, args.edit)
    else:
        p.error("board 需要 --edit")
