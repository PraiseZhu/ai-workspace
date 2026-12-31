"""Run with python3 -B scripts/test_extract.py from the skill directory."""

import array
import subprocess
import copy
import csv
import tempfile
import unittest
from unittest.mock import patch
from shutil import which
from pathlib import Path

from extract import board, intervals, probe, read, run, save, scan
from check import audit, check, compare, duplicates, missing
from export import export, media

missing_tools = [name for name in ("ffmpeg", "ffprobe") if not which(name)]
needs_media = unittest.skipIf(
    bool(missing_tools), "缺少 " + "、".join(missing_tools) + "，请在工具齐全环境补跑"
)


class TestVideo(unittest.TestCase):
    def setUp(self):
        tmp = Path("_tmp")
        tmp.mkdir(exist_ok=True)
        work = tempfile.TemporaryDirectory(dir=tmp)
        self.addCleanup(work.cleanup)
        self.work = Path(work.name)
        self.dest = self.work / "evidence"

    def test_bad_boundaries(self):
        self.assertEqual(intervals(1, []), [(0, 1)])
        self.assertEqual(intervals(3, [1, 2]), [(0, 1), (1, 2), (2, 3)])
        for bad in ([0], [1, 1], [2, 1], [True], [0.5], [3]):
            with self.assertRaises(ValueError):
                intervals(3, bad)

    def test_duplicates(self):
        self.assertEqual(
            duplicates(
                [
                    dict(id=str(i), prompt=f"S{i:04d}｜{i}.0秒 同一句话")
                    for i in range(8)
                ]
            ),
            list(map(str, range(8))),
        )

        shots = [
            dict(
                id=str(i), prompt=f"不同画面{i}", motion="固定", sound="持续的背景雨声"
            )
            for i in range(6)
        ]
        self.assertEqual(duplicates(shots), [])
        for field in (
            "composition motion performance light edit sound intent continuity".split()
        ):
            with self.subTest(field=field):
                copied = [
                    dict(
                        shot,
                        **{field: f"S{i:04}｜{i}.0秒 原样复制同一段说明代替逐镜记录"},
                    )
                    for i, shot in enumerate(shots)
                ]
                self.assertEqual(duplicates(copied), [s["id"] for s in shots])

        numbered = [
            dict(shot, performance=f"第{i}镜：重复一段说明而没有任何逐镜动作依据")
            for i, shot in enumerate(shots)
        ]
        self.assertEqual(duplicates(numbered), [s["id"] for s in shots])

    def test_candidate_unavailable(self):
        from extract import listen_guide
        from io import BytesIO

        with (
            patch(
                "extract.ff",
                side_effect=lambda *args: args[-1].write_bytes(b"mock waveform"),
            ),
            patch("extract.subprocess.Popen") as popen,
            patch.dict("sys.modules", {"faster_whisper": None}),
            patch.dict("os.environ"),
        ):
            proc = popen.return_value.__enter__.return_value
            proc.stdout = BytesIO(bytes(640))
            proc.wait.return_value = 0
            listen_guide(self.work / "audio-2.flac", 0.5, 0.52, "medium")
        result = read(self.work / "audio-2-asr.json")
        self.assertIn("不可用", result["status"])
        self.assertEqual(result["segments"], [])
        with (self.work / "audio-2-levels.csv").open() as f:
            self.assertEqual(next(csv.DictReader(f))["rms_dbfs"], "-120.0")

    def test_compare(self):
        x = dict.fromkeys(
            "shots speech captions sound assets relations beats echoes story style packaging gaps absent limits reviews status".split(),
            [],
        )
        x.update(sha256="a", shots=[dict(start=0, end=2), dict(start=2, end=3)])
        y = dict(x, shots=[dict(start=0, end=1), dict(start=1, end=3)])
        with self.assertRaises(ValueError):
            compare(x, dict(y, sha256="b"), self.work / "bad.json")
        compare(x, y, self.work / "diff.json", [0, 0.1, 0.2, 0.3])
        self.assertEqual(
            read(self.work / "diff.json")["differences"]["shots"]["time"],
            [dict(first=2, second=1, time=0.2)],
        )

    def test_unheard(self):
        m = dict(
            duration=3,
            origin=1,
            pts=[0, 1, 2],
            streams=[dict(index=1, codec_type="audio", start_time=1.25, duration=2.75)],
        )
        r = dict.fromkeys(
            "shots assets relations speech sound captions beats echoes".split(), []
        )
        r.update(
            story="a",
            style="b",
            packaging="c",
            absent={},
            gaps=[],
            reviews=[
                dict(channel="audio-1", start=0.25, end=1),
                dict(channel="audio-1", start=2, end=3),
            ],
        )
        self.assertEqual(
            [(g["start"], g["end"]) for g in missing(m, r) if g["item"] == "audio-1"],
            [(1, 2)],
        )

    @needs_media
    def test_vfr_silent(self):
        src = self.work / "长镜头 vfr.mp4"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=100x80:rate=10:duration=1",
            "-vf",
            "select=not(eq(n\\,2))",
            "-fps_mode",
            "vfr",
            "-c:v",
            "mpeg4",
            src,
        )
        scan(src, self.dest, 0.18, True)
        m = read(self.dest / "source.json")
        self.assertEqual(m["frames"], 9)
        self.assertEqual(m["pts"][:4], [0.0, 0.1, 0.3, 0.4])
        self.assertEqual(read(self.dest / "candidates.json"), [])
        self.assertFalse(list(self.dest.glob("*.flac")))
        spec = self.work / "positions.json"
        save(spec, dict(cuts=[]))
        board(src, self.dest, spec)
        draft = read(self.dest / "draft.json")
        self.assertEqual(draft["audio_tracks"], [])
        self.assertEqual(draft["shots"][0]["keys"], [0, 4, 8])

        out = self.work / "clips-vfr"
        out.mkdir()
        media(
            src,
            m,
            dict(shots=[dict(id="A", start=0, end=2), dict(id="B", start=2, end=9)]),
            out,
        )
        self.assertEqual(
            [v["frames"] for v in read(out / "media.json")["clips"]], [2, 7]
        )
        self.assertEqual(read(out / "media.json")["audio"], [])

    @needs_media
    def test_track_length_and_aac_framing(self):
        for ext in ("mkv", "ts"):
            with self.subTest(ext=ext):
                src = self.work / ("short." + ext)
                run(
                    "ffmpeg",
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "color=blue:size=80x60:rate=25:duration=3",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=sample_rate=48000:duration=1.5",
                    "-c:v",
                    "libx264",
                    "-c:a",
                    "aac",
                    src,
                )
                evidence = self.work / ("evidence-" + ext)
                scan(src, evidence, 0.18, False)
                m = read(evidence / "source.json")
                out = self.work / ext
                out.mkdir()
                shots = [
                    dict(id="S0001", start=0, end=50),
                    dict(id="S0002", start=50, end=m["frames"]),
                ]
                media(src, m, dict(shots=shots), out)
                track = read(out / "media.json")["audio"][0]
                self.assertTrue(track["packet_hash"].startswith("SHA256="))
                self.assertAlmostEqual(track["end"] - track["start"], 1.5, delta=0.05)
                guide = read(evidence / "audio-1-asr.json")
                self.assertEqual(guide["end"], track["end"])

    @needs_media
    def test_mp4_without_edit_list(self):
        src = self.work / "no-edit.mp4"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=160x120:rate=24:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100:duration=2",
            "-c:v",
            "libx264",
            "-bf",
            2,
            "-c:a",
            "aac",
            "-use_editlist",
            0,
            src,
        )
        scan(src, self.dest, 0.18, False)
        m = read(self.dest / "source.json")
        out = self.work / "media"
        out.mkdir()
        media(src, m, dict(shots=[dict(id="S0001", start=0, end=48)]), out)
        track = read(out / "media.json")["audio"][0]

        def duration(path):
            return float(probe(path, "-show_streams")["streams"][0]["duration"])

        raw = duration(out / track["file"])
        guide = duration(self.dest / "audio-1.flac")
        self.assertGreater(guide - raw, 0.05)
        self.assertAlmostEqual(guide - raw, 2 / 24 - 1024 / 44100, delta=0.002)
        self.assertAlmostEqual(guide, duration(out / track["aligned"]), delta=0.002)
        self.assertGreaterEqual(guide, track["end"] - track["start"] - 0.002)

    @needs_media
    def test_dense_cuts(self):
        src = self.work / "dense.mp4"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=64x48:rate=25:duration=8.16",
            "-c:v",
            "libx264",
            src,
        )
        scan(src, self.dest, 0.18, False)
        m = read(self.dest / "source.json")
        shots = [
            dict(id=f"S{i:04d}", start=a, end=a + 2)
            for i, a in enumerate(range(0, 204, 2), 1)
        ]
        out = self.work / "dense"
        out.mkdir()
        media(src, m, dict(shots=shots), out)
        self.assertEqual(
            [s["frames"] for s in read(out / "media.json")["clips"]], [2] * 102
        )

    @needs_media
    def test_short_tone_in_second_clip(self):
        src = self.work / "tone.mp4"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=64x48:rate=25:duration=3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100:duration=1.5",
            "-af",
            "volume='if(between(t,1.1,1.4),1,0)':eval=frame",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            src,
        )
        scan(src, self.dest, 0.18, False)
        m = read(self.dest / "source.json")
        shots = [
            dict(id=f"S{i + 1:04d}", start=i * 25, end=(i + 1) * 25) for i in range(3)
        ]
        out = self.work / "tone"
        out.mkdir()
        media(src, m, dict(shots=shots), out)
        for i, shot in enumerate(shots):
            raw = subprocess.check_output(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-i",
                    str(out / "clips" / (shot["id"] + ".mp4")),
                    "-map",
                    "0:a:0",
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    "-f",
                    "s16le",
                    "-",
                ]
            )
            samples = array.array("h", raw)
            self.assertGreaterEqual(len(samples), 15900)
            loud = [j for j, v in enumerate(samples) if abs(v) > 500]
            if i == 1:
                self.assertTrue(loud)
                self.assertAlmostEqual(loud[0] / 16000, 0.1, delta=0.04)
                self.assertAlmostEqual(loud[-1] / 16000, 0.4, delta=0.04)
            else:
                self.assertFalse(loud)

    @needs_media
    def test_short_waveform(self):
        src = self.work / "short-audio.mkv"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=64x48:rate=25:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=16000:duration=0.04",
            "-c:v",
            "libx264",
            "-c:a",
            "flac",
            src,
        )
        scan(src, self.dest, 0.18, False)
        wave = self.dest / "audio-1-wave.png"
        self.assertTrue(wave.is_file())
        self.assertEqual(
            probe(wave, "-show_streams")["streams"][0]["codec_name"], "png"
        )
        self.assertAlmostEqual(read(self.dest / "audio-1-asr.json")["end"], 0.04)

    @needs_media
    def test_offset(self):
        src = self.work / "offset.mp4"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:size=80x60:rate=10:duration=2",
            "-itsoffset",
            "0.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=500:sample_rate=44100:duration=1",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            src,
        )
        scan(src, self.dest, 0.18, False)
        m = read(self.dest / "source.json")
        a = float(m["streams"][1]["start_time"])
        self.assertGreater(a, 0)
        self.assertAlmostEqual(read(self.dest / "audio-1-asr.json")["start"], a)
        with open(self.dest / "audio-1-levels.csv") as f:
            self.assertAlmostEqual(float(next(csv.DictReader(f))["start_s"]), a)
        out = self.work / "offset"
        out.mkdir()
        media(
            src,
            m,
            dict(shots=[dict(id="A", start=0, end=3), dict(id="B", start=3, end=20)]),
            out,
        )
        self.assertAlmostEqual(read(out / "media.json")["audio"][0]["start"], a)

    @needs_media
    def test_full_path(self):
        src = self.work / "black gap.mp4"
        run(
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=white:size=80x60:rate=60:duration=4",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=sample_rate=16000:cl=mono:duration=4.2",
            "-vf",
            "drawbox=c=black:t=fill:enable='between(n,60,119)'",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            src,
        )
        scan(src, self.dest, 0.18, True)
        m = read(self.dest / "source.json")
        self.assertEqual(m["frames"], 240)
        self.assertGreater(m["duration"], m["pts"][-1])
        self.assertEqual(read(self.dest / "candidates.json"), [60, 120])
        self.assertTrue((self.dest / "sheet-00002.jpg").exists())
        spec = self.work / "edit.json"
        save(spec, dict(cuts=[60, 120], extra=list(range(240))))
        board(src, self.dest, spec)
        draft = read(self.dest / "draft.json")
        self.assertEqual(len(list((self.dest / "keys").glob("*.jpg"))), 240)
        r = copy.deepcopy(draft)
        r.update(
            status="complete",
            story="白黑白",
            style="纯色",
            packaging="无角标",
            beats=[dict(start=0, end=240, event="底色变化", emotion="未出现人物")],
            echoes=[dict(first="S0001", last="S0003", link="白色再现")],
            captions=[dict(start=0, end=1, layer="测试字段", text="=测试<script>")],
            absent=dict(
                relations="纯色无人物", assets="纯色无主体", speech="只有静音轨"
            ),
            sound=[
                dict(
                    start=0,
                    end=4.2,
                    layer="环境",
                    track=1,
                    event="静默",
                    mix="混音电平为零",
                )
            ],
        )
        for channel, end in [("picture", 240), ("caption", 240), ("audio-1", 4.2)]:
            r["reviews"].append(
                dict(
                    channel=channel,
                    start=0,
                    end=end,
                    method="合成测试",
                    evidence="固定输入",
                )
            )
        r["reviews"][1]["starts"] = {"captions": [0]}
        r["reviews"][2].update(heard=True, starts={"speech": [], "sound": [0]})
        for s, color in zip(r["shots"], ["白", "黑", "白"]):
            s.update(
                composition="满画幅",
                motion="固定",
                performance="静止",
                light=color,
                edit="纯色交替",
                sound="静默",
                intent="测试底色",
                continuity="尺寸不变",
                prompt=color + "底",
            )
        save(self.dest / "report.json", r)
        audit(src, self.dest)
        out = self.work / "out"
        with self.assertRaises(ValueError):
            export(m, r, self.dest, out, src)
        part = copy.deepcopy(r)
        part.update(
            status="partial",
            gaps=[dict(start=0, end=4.2, item="原声", reason="无法监听", next="回听")],
        )
        part.update(story="   ", style="\t", packaging="\n")
        part["reviews"].pop()
        silent = copy.deepcopy(part)
        silent["sound"] = []
        check(m, silent, draft, self.dest, True)
        silent["absent"]["sound"] = "声称不存在音轨"
        with self.subTest(case="existing_track"), self.assertRaises(ValueError):
            check(m, silent, draft, self.dest, True)
        part["shots"][1]["sound"] = ""
        part["speech"] = [
            dict(
                start=0,
                end=0.5,
                track=1,
                speaker="",
                mode="",
                original="",
                translation="",
                delivery="",
            )
        ]
        del part["absent"]["speech"]
        with self.assertRaises(ValueError):
            check(m, part, draft, self.dest)
        check(m, part, draft, self.dest, True)
        (self.dest / "report.json").unlink()
        save(self.dest / "report.json", part)
        export(m, part, self.dest, self.work / "partial", src)
        self.assertIn("部分完成", (self.work / "partial/index.html").read_text())
        with self.subTest(case="blank_speech"):
            self.assertNotIn(
                ">None</p>", (self.work / "partial/index.html").read_text()
            )
        self.assertIn(
            "audio-1",
            [g["item"] for g in read(self.work / "partial/status.json")["gaps"]],
        )
        gaps = read(self.work / "partial/status.json")["gaps"]
        for field in ("story", "style", "packaging"):
            with self.subTest(field=field):
                self.assertIn(
                    (field, 0, m["duration"]),
                    [(g["item"], g["start"], g["end"]) for g in gaps],
                )
        (self.dest / "report.json").unlink()
        save(self.dest / "report.json", r)
        for key in ["见画面", "同一段非常具体的文字却出现了三次"]:
            bad = copy.deepcopy(r)
            for shot in bad["shots"]:
                shot["prompt"] = key
            with self.assertRaises(ValueError):
                check(m, bad, draft, self.dest)
        bad = copy.deepcopy(r)
        bad["absent"] = []
        with self.assertRaisesRegex(ValueError, "absent"):
            check(m, bad, draft, self.dest)
        bad = copy.deepcopy(r)
        bad["reviews"][-1]["evidence"] = "回听时未听到对白"
        check(m, bad, draft, self.dest)
        with self.subTest(case="unclear"):
            bad["reviews"][-1]["evidence"] = "已回听但未听清，音乐遮蔽，需复核对白"
            check(m, bad, draft, self.dest)
        bad["reviews"][-1]["method"] = "未听，仅转写"
        with self.assertRaises(ValueError):
            check(m, bad, draft, self.dest)
        for start in (0.0, False):
            for original, partial in [(r, False), (part, True)]:
                bad = copy.deepcopy(original)
                bad["beats"][0]["start"] = start
                with (
                    self.subTest(start=start, partial=partial),
                    self.assertRaises(ValueError),
                ):
                    check(m, bad, draft, self.dest, partial)
        broken = copy.deepcopy(part)
        broken["shots"][0]["end"] = 59
        with self.assertRaises(ValueError):
            check(m, broken, draft, self.dest, True)
        part["captions"][0]["end"] = 6
        with self.assertRaises(ValueError):
            check(m, part, draft, self.dest, True)
        (self.dest / "recheck.md").write_text("测试复核", encoding="utf-8")
        failed = self.work / "failed"
        with patch("export.media", side_effect=RuntimeError("libx264 unavailable")):
            with self.assertRaisesRegex(RuntimeError, "libx264"):
                export(m, r, self.dest, failed, src)
            with self.subTest(case="no_partial_output"):
                self.assertFalse(failed.exists())
            with self.subTest(case="evidence_only"):
                fallback = self.work / "tables"
                export(m, r, self.dest, fallback, src, evidence_only=True)
                self.assertEqual(read(fallback / "status.json")["status"], "partial")
                self.assertEqual(read(fallback / "report.json")["status"], "partial")
                self.assertEqual(read(self.dest / "report.json"), r)
                self.assertEqual(len(read(fallback / "media.json")["intervals"]), 3)
                self.assertTrue((fallback / "shots.csv").is_file())
                self.assertTrue((fallback / "keys/0.jpg").is_file())
                page = (fallback / "index.html").read_text()
                self.assertIn("仅导出证据", page)
                self.assertNotIn('href="clips/', page)
                self.assertNotIn('href="original-', page)
                audit(src, fallback, True)
        export(m, r, self.dest, out, src)
        self.assertEqual(read(out / "report.json"), r)
        manifest = read(out / "media.json")
        self.assertEqual([c["frames"] for c in manifest["clips"]], [60, 60, 120])
        self.assertEqual(manifest["audio"][0]["end"], 4.2)
        self.assertTrue((out / manifest["audio"][0]["original"]).is_file())
        self.assertEqual(read(out / "audio-1-asr.json")["status"], "未启用离线听写")
        self.assertEqual(len(list((out / "keys").glob("*.jpg"))), 240)
        self.assertIn(
            "&lt;script&gt;", (out / "index.html").read_text(encoding="utf-8")
        )
        with (out / "captions.csv").open(encoding="utf-8-sig") as f:
            self.assertTrue(list(csv.reader(f))[1][-1].startswith("'="))
        self.assertIn("00:00:01,000", (out / "screen.srt").read_text())
        # Exercise references independently of the empty-asset case above.
        linked = copy.deepcopy(r)
        linked["absent"] = {"speech": "只有静音轨"}
        linked["assets"] = [
            dict(
                id=k,
                kind=kind,
                look="合成色块",
                keep="色序",
                replace="色值",
                adapt="明暗",
                refs=[frame],
            )
            for k, kind, frame in [
                ("A", "人物", 12),
                ("B", "人物", 31),
                ("C", "场景", 70),
            ]
        ]
        linked["shots"][0]["assets"] = ["A", "B"]
        linked["shots"][1]["assets"] = ["C"]
        linked["relations"] = [
            dict(
                left="A",
                right="B",
                shot="S0001",
                change="合成同场",
                evidence="测试引用",
            )
        ]
        (self.dest / "report.json").unlink()
        save(self.dest / "report.json", linked)
        package = self.work / "linked"
        export(*audit(src, self.dest), self.dest, package, src)
        with (package / "relations.csv").open(encoding="utf-8-sig") as f:
            self.assertEqual(
                list(csv.reader(f))[1], ["A", "B", "S0001", "合成同场", "测试引用"]
            )
        page = (package / "index.html").read_text(encoding="utf-8")
        self.assertIn("A ↔ B · S0001", page)
        with (package / "assets.csv").open(encoding="utf-8-sig") as f:
            paths = [row["参考图"] for row in csv.DictReader(f)]
        self.assertEqual(paths, ["keys/12.jpg", "keys/31.jpg", "keys/70.jpg"])
        for path in paths:
            self.assertIn(f'href="{path}"', page)
            self.assertEqual(
                (package / path).read_bytes(), (self.dest / path).read_bytes()
            )
            self.assertEqual(
                probe(package / path, "-show_streams")["streams"][0]["codec_name"],
                "mjpeg",
            )
        for group, field, value in [
            ("assets", "refs", [70]),
            ("assets", "refs", []),
            ("relations", "right", "A"),
            ("relations", "shot", "S9999"),
        ]:
            bad = copy.deepcopy(linked)
            bad[group][0][field] = value
            with self.assertRaises(ValueError):
                check(m, bad, draft, self.dest)
        (self.dest / "report.json").unlink()
        save(self.dest / "report.json", r)
        for name, field, value in [
            ("shots", "end", 59),
            ("shots", "assets", ["bad"]),
            ("shots", "performance", ""),
            ("reviews", "end", 239),
            ("sound", "track", 0),
            ("captions", "end", 6),
        ]:
            bad = copy.deepcopy(r)
            bad[name][0][field] = value
            with self.assertRaises(ValueError):
                check(m, bad, draft, self.dest)
        bad = copy.deepcopy(r)
        bad["reviews"].pop()
        with self.assertRaises(ValueError):
            check(m, bad, draft, self.dest)
        (self.dest / "keys/0.jpg").write_bytes(b"broken")
        with self.assertRaises(ValueError):
            check(m, r, draft, self.dest)
        with self.assertRaises(FileExistsError):
            export(m, r, self.dest, out, src)


class TestRecheck(unittest.TestCase):
    """A short film with simultaneous rain, a bell and two separate voices."""

    def setUp(self):
        Path("_tmp").mkdir(exist_ok=True)
        work = tempfile.TemporaryDirectory(dir=Path("_tmp"))
        self.addCleanup(work.cleanup)
        self.root = Path(work.name)
        self.m = dict(
            sha256="same",
            pts=[0, 1, 2, 3, 4],
            duration=4.5,
            frames=4,
            origin=0,
            streams=[dict(index=1, codec_type="audio", start_time=0.5, duration=4)],
        )
        self.draft = dict(
            sha256="same", shots=[dict(id="S0001", start=0, end=4, keys=[0, 2, 3])]
        )
        shot = dict(
            self.draft["shots"][0],
            assets=[],
            composition="教室",
            motion="固定",
            performance="门外脚步",
            light="窗光",
            edit="直入",
            sound="雨夹铃声",
            intent="等待",
            continuity="室内",
            prompt="空教室里传来下课铃",
        )
        self.r = dict(
            sha256="same",
            status="complete",
            gaps=[],
            limits=[],
            story="等雨停",
            style="暗调",
            packaging="底部单行",
            shots=[shot],
            assets=[],
            relations=[],
            echoes=[],
            audio_tracks=[1],
            absent=dict(assets="合成画面", relations="无人出镜", echoes="单镜"),
            beats=[dict(start=0, end=4, event="下课", emotion="松弛")],
            reviews=[
                dict(
                    channel="picture",
                    start=0,
                    end=4,
                    method="逐帧核对",
                    evidence="全片一镜",
                ),
                dict(
                    channel="caption",
                    start=0,
                    end=4,
                    method="逐帧读字",
                    evidence="下方两行依次出现",
                    starts={"captions": [1, 2]},
                ),
                dict(
                    channel="audio-1",
                    start=0.5,
                    end=4.5,
                    method="播放原声",
                    heard=True,
                    evidence="先听雨后听铃，有两人问答",
                    starts={"speech": [1, 2], "sound": [0.5, 1.2]},
                ),
            ],
            sound=[
                dict(
                    start=0.5, end=4.5, track=1, layer="环境", event="雨声", mix="底层"
                ),
                dict(
                    start=1.2,
                    end=1.4,
                    track=1,
                    layer="拟音",
                    event="下课铃",
                    mix="近处",
                ),
            ],
            speech=[
                dict(
                    start=t,
                    end=t + 0.8,
                    track=1,
                    speaker=who,
                    mode="对白",
                    original=line,
                    translation=line,
                    delivery="轻声",
                )
                for t, who, line in [(1, "甲", "雨停了吗"), (2, "乙", "还早呢")]
            ],
        )
        self.r["captions"] = [
            dict(start=x["start"], end=x["end"], text=x["original"], layer="底部")
            for x in self.r["speech"]
        ]
        (self.root / "keys").mkdir()
        proof = {}
        from extract import fingerprint

        for name in [
            "keys/0.jpg",
            "keys/2.jpg",
            "keys/3.jpg",
            "audio-1.flac",
            "audio-1-wave.png",
            "audio-1-levels.csv",
            "audio-1-asr.json",
        ]:
            p = self.root / name
            if name.endswith(".json"):
                save(
                    p,
                    dict(
                        status="自动候选，未核听",
                        segments=[
                            dict(start=1, end=1.8, text="雨停了吗？"),
                            dict(start=2, end=2.8, text="还早呢"),
                        ],
                    ),
                )
            elif name.endswith(".csv"):
                p.write_text(
                    "start_s,end_s,rms_dbfs,change_db\n0.5,0.52,-12,\n",
                    encoding="utf-8",
                )
            else:
                p.write_bytes(b"synthetic")
            proof[name] = fingerprint(p)
        save(self.root / "proof.json", proof)
        self.verify(self.r)

    def verify(self, r, partial=False):
        return check(self.m, r, self.draft, self.root, partial)

    def test_sound_tail_and_overlay(self):
        r = copy.deepcopy(self.r)
        r["sound"][0]["end"] = 4
        with self.assertRaisesRegex(ValueError, "声场"):
            self.verify(r)
        for key in ("speech", "sound", "captions"):
            r = copy.deepcopy(self.r)
            r[key].pop()
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "起点"):
                self.verify(r)
        r = copy.deepcopy(self.r)
        r["captions"] = []
        r["absent"]["captions"] = "误写没有字幕"
        with self.assertRaisesRegex(ValueError, "起点"):
            self.verify(r)

    def test_truthful_review(self):
        for method in (
            "只读了字幕，没有播放原声",
            "依据听写稿整理",
            "仅看波形",
            "尚未试听",
            "未听，仅转写",
        ):
            r = copy.deepcopy(self.r)
            r["reviews"][-1]["method"] = method
            with (
                self.subTest(method=method),
                self.assertRaisesRegex(ValueError, "听|播放"),
            ):
                self.verify(r)
        for value in (False, 1, None, "true"):
            r = copy.deepcopy(self.r)
            r["reviews"][-1]["heard"] = value
            with (
                self.subTest(value=value),
                self.assertRaisesRegex(ValueError, "heard|听"),
            ):
                self.verify(r)
        r = copy.deepcopy(self.r)
        r["reviews"][-1].pop("heard")
        with self.assertRaisesRegex(ValueError, "heard"):
            self.verify(r)
        r.update(
            status="partial",
            gaps=[
                dict(start=0.5, end=4.5, item="音轨", reason="旧稿未确认", next="回听")
            ],
        )
        self.verify(r, True)
        self.assertTrue(
            any(g["item"] == "audio-1" for g in missing(self.m, r, self.root))
        )
        self.r["reviews"][-1]["evidence"] = "已听完，未听清窗外人声，未听到脚步"
        self.verify(self.r)

    def test_unrelated_text(self):
        for key, field in [("speech", "original"), ("captions", "text")]:
            r = copy.deepcopy(self.r)
            r[key][0][field] = "窗外阳光"
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "文字|听写"):
                self.verify(r)
        r = copy.deepcopy(self.r)
        r["speech"][0].update(original="门口有人", translation="门口有人")
        r["captions"][0].update(text="门口有人")
        with self.assertRaisesRegex(ValueError, "听写"):
            self.verify(r)
        r["exceptions"] = [
            dict(kind="asr", track=1, start=1, end=1.8, reason="逐字回听确认听写误识别")
        ]
        self.verify(r)
        r["exceptions"][0].update(start=0.5, end=4.5)
        with self.assertRaisesRegex(ValueError, "例外|听写"):
            self.verify(r)

    def test_repeat_or_filler(self):
        shots = [
            dict(
                self.r["shots"][0],
                id=f"S{i:04d}",
                motion="摄影机在走廊尽头保持静止，直至下个镜头",
                sound="远处风声与同一段连续的雨声一直延续到下一镜",
                prompt=word,
            )
            for i, word in enumerate(
                ["教室空镜", "走廊中景", "窗户近景", "楼梯远景"], 1
            )
        ]
        self.assertEqual(duplicates(shots), [])
        for i, s in enumerate(shots):
            s["prompt"] = "按原片画面完整复刻这个镜头" + chr(0x4E00 + i)
        self.assertTrue(duplicates(shots))
        self.r["shots"][0]["light"] = "根据实际情况填写"
        with self.assertRaisesRegex(ValueError, "light"):
            self.verify(self.r)

    def diff(self, group, a, b):
        path = self.root / (
            "diff-" + str(len(list(self.root.glob("diff-*.json")))) + ".json"
        )
        compare(dict(self.r, **{group: a}), dict(self.r, **{group: b}), path)
        return read(path)["differences"][group]

    def test_change_not_same(self):
        for group, field, value in [
            ("speech", "speaker", "丙"),
            ("sound", "event", "静默"),
            ("shots", "performance", "人物转身"),
        ]:
            a = self.r[group]
            b = copy.deepcopy(a)
            b[0][field] = value
            with self.subTest(field=field):
                diff = self.diff(group, a, b)
                self.assertIn(field, diff["critical"][0]["fields"])
                self.assertEqual(diff["same"], len(a) - 1)
        a = self.r["speech"]
        b = [dict(x, start=x["start"] + 0.1, end=x["end"] + 0.1) for x in a]
        self.assertEqual(self.diff("speech", a, b)["same"], 2)

    def test_order_split_and_cut(self):
        a = [
            dict(x, start=i * 0.2, end=(i + 1) * 0.2)
            for i, x in enumerate(self.r["speech"])
        ]
        b = [dict(x, start=y["start"], end=y["end"]) for x, y in zip(a[::-1], a)]
        d = self.diff("speech", a, b)
        self.assertEqual(d["same"], 0)
        self.assertTrue(d["critical"] or d["text"])
        whole = [dict(a[0], end=0.4, original="雨停了吗还早呢")]
        d = self.diff("speech", whole, a)
        self.assertTrue(d["split"][0]["same_text"])
        self.assertIn("speaker", d["critical"][0]["fields"])
        shots = self.r["shots"]
        d = self.diff(
            "shots",
            shots,
            [
                dict(shots[0], end=2),
                dict(shots[0], id="S0002", start=2, performance="门被关上"),
            ],
        )
        self.assertEqual(d["only_second"][0]["frame"], 2)
        self.assertIn("performance", d["critical"][0]["fields"])

    def test_short_audio_gap_bounds(self):
        m = dict(self.m, streams=[dict(self.m["streams"][0], duration=2.5)])
        r = copy.deepcopy(self.r)
        r["speech"] = []
        r["sound"] = []
        r["reviews"].pop()
        r["gaps"] = [
            dict(item="audio-1", start=0.5, end=3.0, reason="无法听音", next="原声复听")
        ]
        r["status"] = "partial"
        check(m, r, self.draft, self.root, True)
        gaps = missing(m, r, self.root)
        self.assertEqual(
            [(x["start"], x["end"]) for x in gaps if x["item"] == "audio-1"],
            [(0.5, 3.0)],
        )
        self.assertEqual(
            [(x["start"], x["end"]) for x in gaps if "speech" in x["item"]],
            [(0.5, 3.0)],
        )
        self.assertTrue(all(0.5 <= x["start"] < x["end"] <= 3.0 for x in gaps))

    def test_simultaneous_starts_and_late_track(self):
        r = copy.deepcopy(self.r)
        r["sound"].append(dict(r["sound"][1], event="脚步声"))
        with self.assertRaisesRegex(ValueError, "起点"):
            self.verify(r)
        r["reviews"][-1]["starts"]["sound"].append(1.2)
        self.verify(r)
        r["reviews"][-1]["starts"]["sound"][0] = 0
        with self.assertRaisesRegex(ValueError, "起点"):
            self.verify(r)
        r["reviews"][-1]["starts"]["sound"][0] = float("nan")
        with self.assertRaisesRegex(ValueError, "起点"):
            self.verify(r)

    def test_close_onsets_do_not_hide_a_drop(self):
        r = copy.deepcopy(self.r)
        r["reviews"][-1]["starts"]["sound"].insert(1, 1.15)
        r["status"] = "partial"
        r["gaps"] = [
            dict(item="铃声", start=1, end=1.4, reason="位置待核", next="再听")
        ]
        self.verify(r, True)
        findings = missing(self.m, r, self.root)
        self.assertEqual([g["start"] for g in findings if "起点" in g["item"]], [1.15])

    def test_known_reprise(self):
        shots = [dict(self.r["shots"][0], id=f"S{i:04d}") for i in range(1, 5)]
        self.assertTrue(duplicates(shots))
        for i, s in enumerate(shots[1:], 1):
            s.update(repeat_of="S0001", continuity=f"重复开场，衔接到第{i}次倒叙")
        self.assertFalse(duplicates(shots))
        self.r["shots"][0]["repeat_of"] = "S0001"
        with self.assertRaisesRegex(ValueError, "前镜"):
            self.verify(self.r)

    def test_recognition_and_subtitle_variants(self):
        r = copy.deepcopy(self.r)
        r["speech"][0]["mode"] = "对白或非语词"
        self.verify(r)
        r["captions"][0]["text"] = "天空放晴"
        r["exceptions"] = [
            dict(kind="variant", start=1, end=1.8, reason="字幕改写，与原声分开保留")
        ]
        self.verify(r)
        r["captions"][1]["text"] = "截然不同"
        with self.assertRaisesRegex(ValueError, "文字"):
            self.verify(r)
        r = copy.deepcopy(self.r)
        r["speech"][1]["original"] = "还晚吧"
        with self.assertRaisesRegex(ValueError, "听写"):
            self.verify(r)

    def test_short_negative(self):
        r = copy.deepcopy(self.r)
        r["speech"][0]["original"] = "雨停了吧"
        r["speech"][1]["original"] = "还早吗"
        with self.assertRaisesRegex(ValueError, "听写"):
            self.verify(r)

    def test_different_tracks(self):
        x, y = self.r["speech"]
        a = [x, dict(y, start=1, end=1.8, track=2)]
        b = [dict(x, track=2), dict(y, start=1, end=1.8, track=1)]
        d = self.diff("speech", a, b)
        self.assertEqual(d["same"], 0)
        self.assertEqual(len(d["text"]), 2)
        self.assertTrue(
            all(v["first"]["track"] == v["second"]["track"] for v in d["text"])
        )

    def test_unreviewed_not_an_omission(self):
        path = self.root / "unreviewed.json"
        compare(self.r, dict(self.r, status="partial", speech=[], sound=[]), path)
        d = read(path)["differences"]
        for k in ("speech", "sound"):
            self.assertEqual(d[k]["unreviewed"], "second")
            self.assertNotIn("only_first", d[k])

    def test_split_unrelated_new_line(self):
        a = self.r["speech"]
        b = [
            dict(a[0], end=1.35, original="雨停"),
            dict(a[0], start=1.35, original="了吗"),
            dict(a[1], start=3, end=3.5, original="回家"),
        ]
        d = self.diff("speech", a, b)
        self.assertTrue(d["split"][0]["same_text"])
        self.assertEqual(d["only_first"], [a[1]])
        self.assertEqual(d["only_second"], [b[2]])

    def test_silence_contradicts_measured_signal(self):
        r = copy.deepcopy(self.r)
        r["sound"] = [dict(r["sound"][0], event="全程静音", mix="无信号")]
        r["reviews"][-1]["starts"]["sound"] = [0.5]
        with self.assertRaisesRegex(ValueError, "电平"):
            self.verify(r)

    def test_only_one_field_copied(self):
        shots = [
            dict(
                self.r["shots"][0],
                id=f"S{i:04d}",
                prompt=word,
                performance="胳膊上举，眼睛盯着对面，走到门边停下",
            )
            for i, word in enumerate(
                ["教室空镜", "走廊中景", "窗户近景", "楼梯远景"], 1
            )
        ]
        self.assertEqual(len(duplicates(shots)), 4)

    def test_short_text_contradiction(self):
        r = copy.deepcopy(self.r)
        r["speech"][1]["original"] = "还早呢不可能"
        with self.assertRaisesRegex(ValueError, "听写"):
            self.verify(r)

    def test_overlap_swap_and_simultaneous_starts(self):
        a = [
            dict(x, start=1.0 + i * 0.2, end=1.25 + i * 0.2)
            for i, x in enumerate(self.r["speech"])
        ]
        b = [dict(x, start=y["start"], end=y["end"]) for x, y in zip(a[::-1], a)]
        d = self.diff("speech", a, b)
        self.assertEqual(d["same"], 0)
        self.assertEqual(len(d["critical"]), 2)
        self.assertTrue(all("order" in c["fields"] for c in d["critical"]))
        sim_a = [dict(x, start=1.0, end=1.8) for x in self.r["speech"]]
        sim_b = list(reversed(sim_a))
        sim_d = self.diff("speech", sim_a, sim_b)
        self.assertEqual(sim_d["same"], 2)
        self.assertEqual(sim_d["critical"], [])

    def test_numeric_symbols_and_shot_keys_diff(self):
        a = [dict(self.r["captions"][0], text="1.5万元")]
        b = [dict(self.r["captions"][0], text="15万元")]
        d = self.diff("captions", a, b)
        self.assertEqual(d["same"], 0)
        self.assertEqual(len(d["text"]), 1)
        punct_a = [dict(self.r["captions"][0], text="雨停了吗！")]
        punct_b = [dict(self.r["captions"][0], text="雨停了吗")]
        self.assertEqual(self.diff("captions", punct_a, punct_b)["same"], 1)
        minus_a = [dict(self.r["captions"][0], text="−5°C")]
        minus_b = [dict(self.r["captions"][0], text="5°C")]
        minus_d = self.diff("captions", minus_a, minus_b)
        self.assertEqual(minus_d["same"], 0)
        self.assertEqual(len(minus_d["text"]), 1)
        ascii_minus = [dict(self.r["captions"][0], text="-5°C")]
        self.assertEqual(self.diff("captions", minus_a, ascii_minus)["same"], 1)
        shot = self.r["shots"][0]
        sd = self.diff("shots", [shot], [dict(shot, keys=[0, 1, 2, 3])])
        self.assertEqual(sd["same"], 0)
        self.assertEqual(len(sd["critical"]), 1)
        self.assertIn("keys", sd["critical"][0]["fields"])
        self.assertEqual(
            sd["critical"][0]["keys_diff"], {"only_first": [], "only_second": [1]}
        )

    def test_copied_long_and_unprefixed_descriptions(self):
        shot = self.r["shots"][0]
        long_perf = (
            "男孩从门后探头，右手扶着门框，左脚试探性迈入，猫受惊跑远，男孩扭头看走廊尽头的窗户，随后回头伸手去拿桌上的书包"
        )
        shots = [
            dict(
                shot,
                id=f"S{i:04d}",
                prompt=f"不同场景{i}",
                performance=long_perf if i <= 3 else f"动作{i}",
            )
            for i in range(1, 8)
        ]
        self.assertEqual(duplicates(shots), ["S0001", "S0002", "S0003"])
        comp_shots = [
            dict(
                shot,
                id=f"S{i:04d}",
                prompt=f"不同场景{i}",
                composition="男孩从门后探头占据左侧三分之一，右侧前景为黑色猫咪",
            )
            for i in range(1, 5)
        ]
        self.assertEqual(duplicates(comp_shots), ["S0001", "S0002", "S0003", "S0004"])

    def test_empty_captions_and_shifted_variant_exceptions(self):
        r = copy.deepcopy(self.r)
        r["captions"] = []
        r["absent"]["captions"] = "逐帧看完，无屏幕字"
        r["reviews"][1]["starts"]["captions"] = []
        r["exceptions"] = [
            dict(
                kind="caption",
                track=1,
                start=x["start"],
                end=x["end"],
                reason="逐帧看完，本句无字幕",
            )
            for x in r["speech"]
        ]
        self.verify(r)

        shifted = copy.deepcopy(self.r)
        shifted["captions"][1].update(start=3, end=3.8)
        shifted["reviews"][1]["starts"]["captions"] = [1, 3]
        shifted["exceptions"] = [
            dict(
                kind="variant",
                start=3,
                end=3.8,
                reason="第二句画面字幕延迟一秒出现，已回看核实",
            )
        ]
        self.verify(shifted)

        # One variant exception must not excuse a second unrelated missing caption.
        extra = copy.deepcopy(shifted)
        extra["speech"].append(
            dict(
                start=3.1,
                end=3.6,
                track=1,
                speaker="甲",
                mode="对白",
                original="走吧",
                translation="走吧",
                delivery="轻声",
            )
        )
        extra["reviews"][-1]["starts"]["speech"].append(3.1)
        with self.assertRaisesRegex(ValueError, "台词缺对应字幕"):
            self.verify(extra)

        # A single merged paraphrased variant caption covering two lines must pass.
        merged = copy.deepcopy(self.r)
        merged["captions"] = [
            dict(start=1, end=2.8, text="两人聊起还没停的雨", layer="底部")
        ]
        merged["reviews"][1]["starts"]["captions"] = [1]
        merged["exceptions"] = [
            dict(
                kind="variant",
                start=1,
                end=2.8,
                reason="画面将两句问答合并成一条意译字幕",
            )
        ]
        self.verify(merged)


if __name__ == "__main__":
    unittest.main()
