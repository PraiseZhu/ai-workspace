"""Create an offline reading copy, CSVs and SRT in a new directory after audit."""

import argparse
import base64
import csv
import tempfile
from shutil import copyfile
from html import escape
from pathlib import Path

from check import audit, missing
import math
from extract import alignment_options, read, save, ff, probe, track_span, fingerprint


def stamp(t, comma=False):
    s, ms = divmod(round(t * 1000), 1000)
    h, s = divmod(s, 3600)
    m, s = divmod(s, 60)
    return f"{h:02}:{m:02}:{s:02}" + ("," if comma else ".") + f"{ms:03}"


def esc(x):
    return escape(str(x))


def cell(x):
    if isinstance(x, list):
        x = " / ".join(map(str, x))
    if isinstance(x, str) and x.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + x
    return x


def table(path, rows, labels):
    with path.open("x", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(labels.values())
        for row in rows:
            writer.writerow([cell(row[k]) for k in labels])


def cut_expression(cuts):
    # A flat chain of additions hits FFmpeg's expression depth limit.
    if len(cuts) == 1:
        return f"eq(n,{cuts[0]})"
    middle = len(cuts) // 2
    return f"({cut_expression(cuts[:middle])}+{cut_expression(cuts[middle:])})"


def media(src, m, r, out):
    """Cut video by decoded frame number. Add each original track on its own clock."""

    tracks = []
    pts = m["pts"]
    clips = out / "clips"
    clips.mkdir()
    manifest = dict(
        source=m["sha256"],
        clips=[],
        audio=[],
        encoding="H.264 重编码预览，片段音频 AAC；完整原声为源混音解码 FLAC，保留声道和采样率，非分离干声。",
    )
    for st in m["streams"]:
        if st["codec_type"] != "audio":
            continue
        idx = st["index"]
        a, b = track_span(m, st)
        f = out / f"original-{idx}.flac"
        ff(
            src,
            "-map",
            f"0:{idx}",
            "-map_metadata",
            "-1",
            "-c:a",
            "flac",
            "-sample_fmt",
            "s32",
            f,
        )
        info = probe(f, "-show_streams")["streams"][0]
        preview = f
        rate = int(st["sample_rate"])
        if st.get("gap_samples"):
            if int(info["duration_ts"]) != st["decoded_samples"]:
                raise ValueError("原声音轨解码样本数不符")
            preview = out / f"aligned-{idx}.flac"
            ff(
                src,
                "-map",
                f"0:{idx}",
                "-map_metadata",
                "-1",
                *alignment_options(st),
                "-c:a",
                "flac",
                "-sample_fmt",
                "s32",
                preview,
            )
            aligned = probe(preview, "-show_streams")["streams"][0]
            if (
                abs(
                    int(aligned["duration_ts"])
                    - st["decoded_samples"]
                    - st["gap_samples"]
                )
                > 1
            ):
                raise ValueError("音轨时间戳补齐后样本数不符")
        else:
            aligned = info
        if (
            any(info[k] != st[k] for k in ("sample_rate", "channels"))
            or float(aligned["duration"]) + 0.002 < b - a
        ):
            raise ValueError("原声轨格式或时长不符")
        manifest["audio"].append(
            dict(
                file=f.name,
                track=idx,
                start=a,
                end=b,
                sha256=fingerprint(f),
                channels=st["channels"],
                sample_rate=st["sample_rate"],
            )
        )
        if st["codec_name"] == "aac":
            original = out / f"original-{idx}.m4a"
            ff(src, "-map", f"0:{idx}", "-map_metadata", "-1", "-c:a", "copy", original)

            def packet_hash(path, mapping):
                return ff(
                    path,
                    "-map",
                    mapping,
                    "-c:a",
                    "copy",
                    # Compare AAC payloads without transport-specific ADTS headers.
                    "-bsf:a",
                    "aac_adtstoasc",
                    "-f",
                    "hash",
                    "-hash",
                    "sha256",
                    "-",
                ).strip()

            digest = packet_hash(src, f"0:{idx}")
            if not digest or packet_hash(original, "0:a:0") != digest:
                raise ValueError("AAC 原声包校验不一致")
            manifest["audio"][-1].update(original=original.name, packet_hash=digest)
        if preview != f:
            manifest["audio"][-1].update(
                aligned=preview.name,
                gap_samples=st["gap_samples"],
                aligned_sha256=fingerprint(preview),
            )
        tracks.append((preview, a, b, rate))
    with tempfile.TemporaryDirectory(dir=out) as temp:
        temp = Path(temp)
        cuts = [s["start"] for s in r["shots"][1:]]
        # Force at known source ordinals. No timestamp rounding to the nearest nominal frame.
        opts = []
        if cuts:
            opts = ["-force_key_frames", "expr:" + cut_expression(cuts)]
        segment = (
            ["-segment_frames", ",".join(map(str, cuts))]
            if cuts
            else ["-segment_time", str(math.ceil(m["duration"]) + 1)]
        )
        ff(
            src,
            "-map",
            "0:V:0",
            "-an",
            "-map_metadata",
            "-1",
            "-vf",
            "setpts=PTS-STARTPTS,pad=ceil(iw/2)*2:ceil(ih/2)*2",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-bf",
            0,
            "-preset",
            "veryfast",
            "-crf",
            17,
            "-fps_mode",
            "passthrough",
            "-enc_time_base",
            "1:1000000",
            *opts,
            "-f",
            "segment",
            *segment,
            "-reset_timestamps",
            1,
            temp / "%08d.mp4",
        )
        if len(list(temp.glob("*.mp4"))) != len(r["shots"]):
            raise ValueError("拆分片段数不符")
        for i, s in enumerate(r["shots"]):
            a, b = s["start"], s["end"]
            start, stop = pts[a], pts[b]
            name = clips / (s["id"] + ".mp4")
            video = temp / f"{i:08}.mp4"
            inputs = []
            maps = ["-map", "0:v", "-c:v", "copy"]
            for j, (f, left, right, rate) in enumerate(tracks):
                # Pad only the preview. The separate original includes all audio outside the picture.
                first = max(0, round((start - left) * rate))
                count = round((stop - start) * rate)
                delay = max(0, round((left - start) * rate))
                if stop <= left or start >= right:
                    first = 0
                    delay = count
                # A failed FLAC input seek can silently return EOF. Trim decoded samples instead.
                inputs.extend(["-i", f])
                maps.extend(
                    [
                        "-map",
                        f"{j + 1}:a",
                        f"-filter:a:{j}",
                        f"atrim=start_sample={first}:end_sample={first + count},"
                        f"asetpts=PTS-STARTPTS,adelay={delay}S:all=1,apad,atrim=end_sample={count}",
                    ]
                )
            if tracks:
                ff(
                    video,
                    *inputs,
                    *maps,
                    "-c:a",
                    "aac",
                    "-movflags",
                    "+faststart",
                    name,
                )
            else:
                video.rename(name)
            times = probe(
                name,
                "-select_streams",
                "V:0",
                "-show_frames",
                "-show_entries",
                "frame=best_effort_timestamp_time",
            )["frames"]
            if len(times) != b - a or any(
                abs(float(row["best_effort_timestamp_time"]) - (pts[a + j] - start))
                > 0.001
                for j, row in enumerate(times)
            ):
                raise ValueError(s["id"] + " 片段帧数或显示时间不符")
            streams = probe(name, "-show_streams")["streams"]
            audio = [st for st in streams if st["codec_type"] == "audio"]
            if len(audio) != len(tracks) or any(
                abs(float(st["start_time"])) > 0.002
                or abs(float(st["duration"]) - (stop - start)) > 0.003
                for st in audio
            ):
                raise ValueError(s["id"] + " 片段音频起止不符")
            manifest["clips"].append(
                dict(
                    id=s["id"],
                    file="clips/" + name.name,
                    start=a,
                    end=b,
                    frames=len(times),
                    t0=start,
                    t1=stop,
                    sha256=fingerprint(name),
                )
            )
    save(out / "media.json", manifest)


def export(m, r, root, out, src, *, evidence_only=False):
    if out.exists() or out.is_symlink():
        raise FileExistsError(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    # Publish only a fully written directory on the same filesystem.
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        stage = Path(tmp) / "package"
        write_package(m, r, root, stage, src, evidence_only)
        if out.exists() or out.is_symlink():
            raise FileExistsError(out)
        stage.rename(out)


def write_package(m, r, root, out, src, evidence_only):
    if evidence_only:
        gap = dict(
            item="仅导出证据",
            start=0,
            end=m["duration"],
            reason="未生成逐镜视频和独立原声，试听文件仅供定位",
            next="按原件区间索引复核，在编码器齐全的环境重新导出",
        )
        r = dict(r, status="partial", gaps=[*r["gaps"], gap])

    partial = r["status"] == "partial"
    gaps = missing(m, r, root) if partial else []
    review = root / "recheck.md"
    review_text = review.read_text(encoding="utf-8").strip() if review.is_file() else ""
    if not partial and (
        not review_text
        or review_text in {"待复核", "待填", "未复核", "未完成", "见画面"}
    ):
        raise ValueError("需先回看并写入 recheck.md")
    out.mkdir(parents=True, exist_ok=False)
    if evidence_only:
        save(out / "report.json", r)
    else:
        copyfile(root / "report.json", out / "report.json")
    for name in (
        "source.json",
        "proof.json",
        "draft.json",
    ):
        copyfile(root / name, out / name)
    if review_text:
        copyfile(review, out / "recheck.md")
    else:
        gaps.append(
            dict(
                item="复检",
                start=0,
                end=m["duration"],
                reason="未完成复检",
                next="回原片复查",
            )
        )
    no_asr = [
        k
        for k in r["audio_tracks"]
        if not read(root / f"audio-{k}-asr.json")["segments"]
    ]
    save(
        out / "status.json",
        dict(
            status=r["status"],
            gaps=gaps,
            no_asr=no_asr,
            exceptions=r.get("exceptions", []),
        ),
    )
    table(
        out / "gaps.csv",
        gaps,
        dict(item="缺项", start="起秒", end="止秒", reason="原因", next="补核方法"),
    )
    table(
        out / "relations.csv",
        r["relations"],
        dict(
            left="人物一",
            right="人物二",
            shot="镜号",
            change="关系变化",
            evidence="依据",
        ),
    )
    for idx in r["audio_tracks"]:
        copyfile(root / f"audio-{idx}.flac", out / f"audio-{idx}.flac")
        for suffix in ("wave.png", "levels.csv", "asr.json"):
            f = f"audio-{idx}-{suffix}"
            copyfile(root / f, out / f)
    if evidence_only:
        intervals = [
            dict(
                id=s["id"],
                start=s["start"],
                end=s["end"],
                t0=m["pts"][s["start"]],
                t1=m["pts"][s["end"]],
            )
            for s in r["shots"]
        ]
        save(
            out / "media.json",
            dict(
                source=m["sha256"],
                encoding="仅导出证据",
                intervals=intervals,
                clips=[],
                audio=[],
            ),
        )
    else:
        media(src, m, r, out)
    cuts = [s["start"] for s in r["shots"][1:]]
    extra = [
        k
        for s in r["shots"]
        for k in s["keys"]
        if k not in (s["start"], (s["start"] + s["end"]) // 2, s["end"] - 1)
    ]
    save(out / "edit.json", dict(cuts=cuts, extra=extra))
    (out / "keys").mkdir()
    for s in r["shots"]:
        for k in s["keys"]:
            name = f"keys/{k}.jpg"
            copyfile(root / name, out / name)
    pts = m["pts"]
    shots = [dict(s, t0=pts[s["start"]], t1=pts[s["end"]]) for s in r["shots"]]
    labels = dict(
        composition="构图与机位",
        motion="运镜",
        performance="动作与表演",
        light="光色",
        edit="剪接",
        sound="声音",
        intent="叙事意图（解读）",
        continuity="衔接与约束",
        prompt="分镜提示",
    )
    table(
        out / "shots.csv",
        shots,
        dict(
            id="镜号",
            start="入帧",
            end="出帧（不含）",
            t0="开始秒",
            t1="结束秒",
            keys="证据帧",
            assets="资产",
            **labels,
        ),
    )
    table(
        out / "assets.csv",
        [
            dict(a, refs=[f"keys/{k}.jpg" for k in a.get("refs", [])])
            for a in r["assets"]
        ],
        dict(
            id="编号",
            kind="类别",
            refs="参考图",
            look="识别特征",
            keep="保留",
            replace="可换",
            adapt="联动",
        ),
    )
    tracks = dict(
        speech=(
            "对白与旁白",
            dict(
                track="轨",
                speaker="声源",
                mode="类型",
                original="听写",
                translation="译意",
                delivery="声音表演",
            ),
        ),
        captions=("屏幕文字", dict(layer="位置与层", text="原画可见文字")),
        sound=(
            "声场与剪辑",
            dict(track="轨", layer="类型", event="事件", mix="混音与同步"),
        ),
    )
    for key, (_, cols) in tracks.items():
        table(out / (key + ".csv"), r[key], dict(start="开始秒", end="结束秒", **cols))
    if r["captions"]:
        with (out / "screen.srt").open("x", encoding="utf-8") as f:
            for i, c in enumerate(r["captions"], 1):
                print(
                    i,
                    stamp(c["start"], True) + " --> " + stamp(c["end"], True),
                    c["text"],
                    "",
                    sep="\n",
                    file=f,
                )
    html = [
        """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>参考片拆解</title><style>
body{max-width:940px;margin:auto;background:#f6f5ef;color:#192e37;font:16px/1.64 system-ui;padding:16px;overflow-wrap:anywhere}
h1,h2,summary{letter-spacing:.04em}h2{margin-top:2em}article,details{padding:14px;background:white;margin:10px auto;border-radius:10px}
p{margin:.5em 0}small,b,a,summary{color:#146159}summary{cursor:pointer;font-weight:bold}nav a{margin-right:1em}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(250px,100%),1fr));gap:8px}
img{width:100%;display:block}figure{margin:0}figcaption{font-size:13px}
@media print{details{break-before:auto}details>*{display:block!important}}
</style><body><h1>参考片拆解</h1>
<nav><a href="#beats">叙事</a><a href="#assets">替换</a><a href="#shots">分镜</a><a href="#speech">人声</a><a href="#captions">画面文字</a><a href="#sound">声场</a></nav>""",
        f"<p>{len(shots)} 段 · {m['frames']} 帧 · {stamp(m['duration'])} · 帧号从 0 起，区间左闭右开</p>",
    ]

    def line(k, v):
        html.append(f"<p><b>{esc(k)}　</b>{esc(v).replace(chr(10), '<br>')}</p>")

    if partial:
        html.append("<h2>部分完成 · 以下内容尚未核实</h2>")
        for g in gaps:
            line(
                f"{g['item']} · {stamp(g['start'])} 至 {stamp(g['end'])}",
                g["reason"] + " / " + g["next"],
            )
    else:
        line("复核范围", "结构和证据覆盖已核，内容判断见文末复检记录。")
    line(
        "文件说明",
        "仅导出证据，按 shots.csv 和 media.json 的区间回查原片。"
        if evidence_only
        else "视频片段为重新编码预览。若有原声，整轨按实际起止时间另存。媒体链接请解压资料包后打开。",
    )
    for idx in r["audio_tracks"]:
        if evidence_only:
            html.append(
                f'<p><a href="audio-{idx}.flac">试听 {idx}</a> · <a href="audio-{idx}-wave.png">波形</a> · <a href="audio-{idx}-levels.csv">音量变化</a> · <a href="audio-{idx}-asr.json">听写候选（未核听）</a></p>'
            )
            continue
        if (out / f"original-{idx}.m4a").exists():
            html.append(
                f'<p><a href="original-{idx}.m4a">原声 {idx} · AAC 直接封装，已核对音频包</a></p>'
            )
        html.append(
            f'<p><a href="original-{idx}.flac">解码混音 {idx}</a> · <a href="audio-{idx}-wave.png">波形</a> · <a href="audio-{idx}-levels.csv">音量变化</a> · <a href="audio-{idx}-asr.json">听写候选（未核听）</a></p>'
        )
    for k, v in [
        ("故事与解读", r["story"]),
        ("风格", r["style"]),
        ("包装", r["packaging"]),
    ]:
        line(k, v)
    for v in r["limits"]:
        line("边界", v)
    if no_asr:
        line("听写边界", f"音轨 {no_asr} 无听写候选，请以实际听音和复查记录为准。")
    for e in r.get("exceptions", []):
        line(
            f"已复核的差异 · {e['kind']} · {stamp(e['start'])} — {stamp(e['end'])}",
            e["reason"],
        )
    for k, v in r["absent"].items():
        line(k, v)
    html.append('<h2 id="beats">叙事与情绪</h2>')
    for b in r["beats"]:
        line(stamp(pts[b["start"]]) + " · " + b["emotion"], b["event"])
    for e in r["echoes"]:
        line(e["first"] + " ↔ " + e["last"], e["link"])
    html.append('<h2 id="assets">资产与替换</h2>')
    for rel in r["relations"]:
        line(
            rel["left"] + " ↔ " + rel["right"] + " · " + rel["shot"],
            rel["change"] + " / " + rel["evidence"],
        )
    for a in r["assets"]:
        html.append("<article>")
        line(a["id"] + " · " + a["kind"], a["look"])
        for k in a.get("refs", []):
            jpg = base64.b64encode((root / "keys" / f"{k}.jpg").read_bytes()).decode(
                "ascii"
            )
            html.append(
                f'<figure><a href="keys/{k}.jpg"><img loading="lazy" alt="参考帧 {k}" src="data:image/jpeg;base64,{jpg}"></a><figcaption>参考图 F{k} · {stamp(pts[k])}</figcaption></figure>'
            )
        line("保留", a["keep"])
        line("可换", a["replace"])
        line("联动", a["adapt"])
        html.append("</article>")
    html.append('<h2 id="shots">分镜 · 展开查看</h2>')
    for s in shots:
        html.append(
            f"<details><summary>{esc(s['id'])} · {stamp(s['t0'])} — {stamp(s['t1'])} · {esc(s['intent'])}</summary><section>"
        )
        for k in s["keys"]:
            jpg = base64.b64encode((root / "keys" / f"{k}.jpg").read_bytes()).decode(
                "ascii"
            )
            html.append(
                f'<figure id="f{k}"><img loading="lazy" alt="帧 {k}" src="data:image/jpeg;base64,{jpg}"><figcaption>F{k} · {stamp(pts[k])}</figcaption></figure>'
            )
        html.append("</section>")
        if not evidence_only:
            html.append(f'<a href="clips/{s["id"]}.mp4">播放本镜片段</a>')
        line("资产", " · ".join(s["assets"]))
        for k, label in labels.items():
            line(label, s[k])
        for group in tracks:
            for c in r[group]:
                if c["start"] < s["t1"] and c["end"] > s["t0"]:
                    line(
                        stamp(c["start"]),
                        c.get("original")
                        or c.get("text")
                        or c.get("event")
                        or "待补核",
                    )
        html.append("</details>")
    for key, (title, cols) in tracks.items():
        html.append(f'<h2 id="{key}">{title}</h2>')
        for row in r[key]:
            html.append(
                "<article><small>"
                + stamp(row["start"])
                + " — "
                + stamp(row["end"])
                + "</small>"
            )
            for k, label in cols.items():
                line(label, row[k])
            html.append("</article>")
    html.append("<h2>复核记录</h2>")
    for row in r["reviews"]:
        line(
            f"{row['channel']} [{row['start']}, {row['end']})",
            row["method"] + " · " + row["evidence"],
        )
    line("原片复检", review_text or "未完成")
    html.append("</body></html>")
    (out / "index.html").write_text("\n".join(html), encoding="utf-8")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "dest", "out"):
        p.add_argument(name, type=Path)
    p.add_argument("--partial", action="store_true")
    p.add_argument(
        "--evidence-only",
        action="store_true",
        help="仅导出取证资料和原件区间，标注部分完成",
    )
    args = p.parse_args()
    src = args.source.resolve(strict=True)
    export(
        *audit(src, args.dest, args.partial),
        args.dest,
        args.out,
        src,
        evidence_only=args.evidence_only,
    )
