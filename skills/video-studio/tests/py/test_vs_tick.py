"""vs-tick.py 外壳测试：用假的协议通道记录宿主调用，不叫醒任何真实会话。"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("vs_tick", SKILL_ROOT / "scripts" / "vs-tick.py")
vs_tick = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(vs_tick)

FIELDS = ["at", "film", "self_device", "target_device", "target", "action", "level", "ok"]
T0 = 1_797_422_400.0  # 2026-12-16T12:00:00Z，和夹具时间对齐，测试可重复


class FakeClient:
    """假协议通道：记录每次宿主调用，按预设回执答复。"""

    def __init__(self, errors: dict[str, str] | None = None):
        self.calls: list[tuple[str, dict]] = []
        self.errors = errors or {}

    def call(self, method, params):
        self.calls.append((method, params))
        target = params.get("target_session_id")
        if target in self.errors:
            raise vs_tick.RpcError(self.errors[target], "fake")
        if method == "sessions.dispatch" and target is None:
            return {"ok": True, "target_session_id": "sess-new-fixer"}
        return {"ok": True, "target_session_id": target}

    def dispatched_to(self):
        return [p.get("target_session_id") for m, p in self.calls if m == "sessions.dispatch"]

    def dispatch_count(self):
        return sum(1 for m, _ in self.calls if m == "sessions.dispatch")


def action(key, *, target="sess-exec", device="dev-local", role="owner", upper="sess-director",
           upper_device="dev-local", upper_role="director", once=False, film="film-a", repeat_sec=None):
    return {
        "key": f"{film}|rule|{key}", "film": film, "rule": "image_uncollected", "action": "collect",
        "action_zh": "收取", "role": role, "target": target, "target_device": device,
        "upper_role": upper_role, "upper": upper, "upper_device": upper_device,
        "subject": key, "shot": "S01", "since": None, "due_at": "2026-12-16T12:00:00.000Z",
        "once": once, "repeat_sec": repeat_sec, "reason": f"测试 {key}",
    }


class TickTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="vs-tick-"))
        self.env = {"VIDEO_STUDIO_SELF_DEVICE": "dev-local"}

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def tick(self, client, due, *, mode, now=T0, env=None):
        result = {"schema": 1, "at": "x", "films": ["film-a"], "due": due, "warnings": []}
        return vs_tick.run_once(client=client, reconcile=lambda _at, _env: result, mode=mode, now=now,
                                directory=self.tmp, env=self.env if env is None else env)

    def rows(self):
        path = self.tmp / "due-log.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


class Sc2RemoteAndRecordTests(TickTestBase):
    def test_record_mode_never_dispatches_and_logs_eight_fields(self):
        client = FakeClient()
        due = [action("local"), action("remote", target="sess-far", device="dev-other"),
               action("nosession", target=None, device=None)]
        summary = self.tick(client, due, mode="record")
        self.assertEqual(client.dispatch_count(), 0, "record 模式不能调用 sessions.dispatch")
        self.assertEqual(client.calls, [], "record 模式不调用任何宿主方法")
        rows = self.rows()
        self.assertEqual(len(rows), 3)
        for row in rows:
            for field in FIELDS:
                self.assertIn(field, row)
            self.assertEqual(row["self_device"], "dev-local")
            self.assertIn(row["level"], (0, 1, 2))
        by_key = {r["key"]: r for r in rows}
        self.assertEqual(by_key["film-a|rule|local"]["level"], 0)
        self.assertIsNone(by_key["film-a|rule|local"]["ok"], "record 没有真叫醒，ok 记 null")
        remote = by_key["film-a|rule|remote"]
        self.assertEqual(remote["level"], 2)
        self.assertEqual(remote["target_device"], "dev-other")
        self.assertEqual(by_key["film-a|rule|nosession"]["level"], 2)
        self.assertEqual(summary["dispatch_calls"], 0)

    def test_record_mode_second_round_and_escalation_window_still_no_dispatch(self):
        client = FakeClient()
        due = [action("local"), action("remote", target="sess-far", device="dev-other")]
        for minutes in (0, 5, 25, 45, 60 * 25):
            self.tick(client, due, mode="record", now=T0 + minutes * 60)
        self.assertEqual(client.dispatch_count(), 0)

    def test_ring_mode_remote_target_is_never_dispatched_and_reports_level2(self):
        client = FakeClient()
        due = [action("remote", target="sess-far", device="dev-other")]
        self.tick(client, due, mode="ring")
        self.assertNotIn("sess-far", client.dispatched_to(), "不能尝试叫醒别台电脑的会话")
        self.assertEqual(client.dispatched_to(), ["sess-director"], "上报给本机的上一层（导演）")
        rows = self.rows()
        self.assertEqual([r["level"] for r in rows], [2])
        self.assertEqual(rows[0]["target_device"], "dev-other")
        self.assertTrue(rows[0]["ok"])
        self.assertEqual(rows[0]["outcome"], "reported")

    def test_ring_mode_remote_target_with_remote_upper_dispatches_nothing(self):
        client = FakeClient()
        due = [action("remote", target="sess-far", device="dev-other", upper="sess-far-dir", upper_device="dev-other")]
        self.tick(client, due, mode="ring")
        self.assertEqual(client.dispatch_count(), 0)
        rows = self.rows()
        self.assertEqual(rows[0]["level"], 2)
        self.assertFalse(rows[0]["ok"])
        self.assertEqual(rows[0]["outcome"], "upper_not_local")

    def test_unknown_device_counts_as_not_local(self):
        client = FakeClient()
        self.tick(client, [action("bare", device=None, upper=None, upper_device=None)], mode="ring")
        self.assertEqual(client.dispatch_count(), 0)
        self.assertEqual(self.rows()[0]["level"], 2)


class RingTests(TickTestBase):
    def test_local_targets_grouped_into_one_wake(self):
        client = FakeClient()
        self.tick(client, [action("a"), action("b")], mode="ring")
        self.assertEqual(client.dispatched_to(), ["sess-exec"])
        msg = client.calls[0][1]["message"]
        self.assertTrue(msg.startswith("视频对账：本轮有 2 条提醒"))
        rows = self.rows()
        self.assertEqual([(r["level"], r["ok"]) for r in rows], [(0, True), (0, True)])

    def test_single_wake_message_format(self):
        client = FakeClient()
        self.tick(client, [action("a")], mode="ring")
        self.assertTrue(client.calls[0][1]["message"].startswith("视频对账：film-a S01 收取"))

    def test_escalation_ladder_fixer_then_upper_once_each(self):
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        due = [action("a")]
        client = FakeClient()
        self.tick(client, due, mode="ring", now=T0, env=env)
        self.tick(client, due, mode="ring", now=T0 + 5 * 60, env=env)
        self.tick(client, due, mode="ring", now=T0 + 20 * 60, env=env)
        self.tick(client, due, mode="ring", now=T0 + 30 * 60, env=env)
        self.tick(client, due, mode="ring", now=T0 + 40 * 60, env=env)
        self.tick(client, due, mode="ring", now=T0 + 50 * 60, env=env)
        self.assertEqual(client.dispatched_to(), ["sess-exec", "sess-fixer", "sess-director"])
        self.assertEqual([r["level"] for r in self.rows()], [0, 1, 2])
        self.assertTrue(client.calls[1][1]["message"].startswith("视频对账：疏通 dev-local::sess-exec"))

    def test_fixer_on_other_device_is_ignored_and_one_off_fixer_created(self):
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "dev-other::sess-fixer"}
        client = FakeClient()
        self.tick(client, [action("a")], mode="ring", now=T0, env=env)
        self.tick(client, [action("a")], mode="ring", now=T0 + 21 * 60, env=env)
        self.assertNotIn("sess-fixer", client.dispatched_to())
        create = client.calls[1][1]
        self.assertTrue(create.get("silent"))
        self.assertIn("title", create)
        self.assertNotIn("target_session_id", create)

    def test_undeliverable_target_reports_immediately(self):
        client = FakeClient(errors={"sess-exec": "ARCHIVED"})
        self.tick(client, [action("a")], mode="ring")
        self.assertEqual(client.dispatched_to(), ["sess-exec", "sess-director"])
        self.assertEqual([(r["level"], r["ok"]) for r in self.rows()], [(0, False), (2, True)])

    def test_transient_error_retries_next_round(self):
        client = FakeClient(errors={"sess-exec": "TIMEOUT"})
        self.tick(client, [action("a")], mode="ring")
        client.errors = {}
        self.tick(client, [action("a")], mode="ring", now=T0 + 300)
        self.assertEqual(client.dispatched_to(), ["sess-exec", "sess-exec"])
        self.assertEqual([r["outcome"] for r in self.rows()], ["retry_next_round", "rung"])

    def test_once_action_never_repeats_even_after_it_stops_being_due(self):
        client = FakeClient()
        a = action("gate", role="director", target="sess-director", upper="sess-build", upper_role="build", once=True)
        self.tick(client, [a], mode="ring", now=T0)
        self.tick(client, [], mode="ring", now=T0 + 3600)
        self.tick(client, [a], mode="ring", now=T0 + 2 * 86400)
        self.assertEqual(client.dispatched_to(), ["sess-director"])

    def test_build_role_goes_through_fixer_report(self):
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        client = FakeClient()
        a = action("acc", role="build", target="sess-build", upper=None, upper_device=None, upper_role=None)
        self.tick(client, [a], mode="ring", env=env)
        self.assertEqual(client.dispatched_to(), ["sess-fixer"])
        self.assertTrue(client.calls[0][1]["message"].startswith("视频对账：上报 dev-local::sess-build"))
        self.assertEqual(self.rows()[0]["level"], 2)

    def test_director_escalation_to_build_forwards_via_fixer(self):
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        client = FakeClient()
        a = action("d", role="director", target="sess-director", upper="sess-build", upper_role="build")
        self.tick(client, [a], mode="ring", now=T0, env=env)
        self.tick(client, [a], mode="ring", now=T0 + 41 * 60, env=env)
        self.assertEqual(client.dispatched_to(), ["sess-director", "sess-fixer"])
        self.assertIn("[视频] 事故或卡住 film-a", client.calls[1][1]["message"])


class ReviewRegressionTests(TickTestBase):
    """预审回归（PR #304 第 1 轮）。"""

    def test_transient_unstick_and_report_errors_retry_next_round(self):
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        due = [action("a")]
        client = FakeClient()
        self.tick(client, due, mode="ring", now=T0, env=env)
        client.errors = {"sess-fixer": "TIMEOUT"}
        self.tick(client, due, mode="ring", now=T0 + 20 * 60, env=env)
        client.errors = {}
        self.tick(client, due, mode="ring", now=T0 + 25 * 60, env=env)
        client.errors = {"sess-director": "TIMEOUT"}
        self.tick(client, due, mode="ring", now=T0 + 40 * 60, env=env)
        client.errors = {}
        self.tick(client, due, mode="ring", now=T0 + 45 * 60, env=env)
        self.tick(client, due, mode="ring", now=T0 + 50 * 60, env=env)
        self.assertEqual(client.dispatched_to(),
                         ["sess-exec", "sess-fixer", "sess-fixer", "sess-director", "sess-director"])
        self.assertEqual([(r["level"], r["outcome"]) for r in self.rows()], [
            (0, "rung"), (1, "retry_next_round"), (1, "unstuck"), (2, "retry_next_round"), (2, "reported"),
        ])

    def test_once_report_with_transient_error_is_not_swallowed(self):
        client = FakeClient(errors={"sess-director": "TIMEOUT"})
        a = action("g0", target="sess-far", device="dev-other", once=True)
        self.tick(client, [a], mode="ring", now=T0)
        client.errors = {}
        self.tick(client, [a], mode="ring", now=T0 + 300)
        self.tick(client, [a], mode="ring", now=T0 + 2 * 86400)
        self.assertEqual(client.dispatched_to(), ["sess-director", "sess-director"])
        self.assertEqual([r["outcome"] for r in self.rows()], ["retry_next_round", "reported"])

    def test_repeat_action_rewakes_local_target_every_interval_and_still_escalates(self):
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        a = action("vid", repeat_sec=1200)
        client = FakeClient()
        for minutes in (0, 5, 15, 20, 25, 40, 45, 60, 65, 80):
            self.tick(client, [a], mode="ring", now=T0 + minutes * 60, env=env)
        # 0 叫醒；20 疏通（同一轮先升级，不重敲）；25 距上次敲门满 20 分钟重敲；40 上报；45、65 再重敲
        self.assertEqual(client.dispatched_to(),
                         ["sess-exec", "sess-fixer", "sess-exec", "sess-director", "sess-exec", "sess-exec"])
        self.assertEqual([(r["level"], r["outcome"]) for r in self.rows()], [
            (0, "rung"), (1, "unstuck"), (0, "rewoke"), (2, "reported"), (0, "rewoke"), (0, "rewoke"),
        ])

    def test_repeat_rewake_to_archived_target_stops_and_reports_once(self):
        """第 2 轮预审回归：重敲时目标已归档，不能当临时错误每 5 分钟再敲。"""
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        a = action("vid", repeat_sec=1200)
        client = FakeClient()
        self.tick(client, [a], mode="ring", now=T0, env=env)
        self.tick(client, [a], mode="ring", now=T0 + 20 * 60, env=env)
        client.errors = {"sess-exec": "ARCHIVED"}
        for minutes in (25, 30, 35, 45, 65, 120):
            self.tick(client, [a], mode="ring", now=T0 + minutes * 60, env=env)
        self.assertEqual(client.dispatched_to(), ["sess-exec", "sess-fixer", "sess-exec", "sess-director"])
        self.assertEqual([(r["level"], r["outcome"]) for r in self.rows()], [
            (0, "rung"), (1, "unstuck"), (0, "undeliverable"), (2, "reported"),
        ])

    def test_late_original_clash_keeps_waking_director_until_resolved(self):
        """lead 退回回归：原单晚到撞车（role=director、repeat_sec=1200、once=False）要持续叫导演，不能 24 小时只叫 1 次。"""
        env = {**self.env, "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer"}
        a = action("ord-1>late>clash", role="director", target="sess-director", upper="sess-build",
                   upper_role="build", repeat_sec=1200)
        client = FakeClient()
        for minutes in (0, 10, 20, 25, 40, 45, 65, 85):
            self.tick(client, [a], mode="ring", now=T0 + minutes * 60, env=env)
        to_director = [s for s in client.dispatched_to() if s == "sess-director"]
        self.assertEqual(len(to_director), 5, client.dispatched_to())  # 0、25、45、65、85 分钟
        self.assertIn("sess-fixer", client.dispatched_to())  # 20 分钟疏通、40 分钟经修复员上报 BUILD
        # 不撞了（动作不再到期）就停
        self.tick(client, [], mode="ring", now=T0 + 90 * 60, env=env)
        self.tick(client, [], mode="ring", now=T0 + 120 * 60, env=env)
        self.assertEqual(len([s for s in client.dispatched_to() if s == "sess-director"]), 5)

    def test_real_reconcile_late_clash_rewakes_director_every_20_minutes(self):
        """lead 退回回归（端到端）：真实 vs-reconcile.mjs 读撞车夹具 → vs-tick 连跑多轮，导演每 20 分钟被叫一次。

        撤掉 reconcile-rules 里撞车动作的 repeat_sec，这条会失败（只在第 0 分钟叫 1 次）。"""
        env = {
            **os.environ, **self.env,
            "VIDEO_STUDIO_FILMS_ROOT": str(SKILL_ROOT / "tests" / "fixtures" / "reconcile" / "films-clash"),
            "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local",
            "VIDEO_STUDIO_FIXER_SESSION": "sess-fixer",
            "VIDEO_STUDIO_BUILD_SESSION": "sess-build",
        }
        client = FakeClient()
        for minutes in (0, 5, 10, 15, 20, 25, 30, 40, 45, 65):
            vs_tick.run_once(client=client, mode="ring", now=T0 + minutes * 60, directory=self.tmp, env=env)
        clash_rows = [r for r in self.rows() if r["key"] == "fixture-clash|queue_timeout|ord-1>late>clash"]
        # 第 0 分钟首叫；20 分钟疏通、40 分钟上报（这两轮先升级不重叫）；25、45、65 分钟按「距上次满 20 分钟」重叫
        self.assertEqual([(r["level"], r["outcome"]) for r in clash_rows], [
            (0, "rung"), (1, "unstuck"), (0, "rewoke"), (2, "reported"), (0, "rewoke"), (0, "rewoke"),
        ])
        self.assertNotIn("sess-exec-a", client.dispatched_to())

    def test_repeat_action_on_remote_target_reports_once_per_day(self):
        a = action("vid", target="sess-far", device="dev-other", repeat_sec=1200)
        client = FakeClient()
        for minutes in (0, 20, 40, 60, 120):
            self.tick(client, [a], mode="ring", now=T0 + minutes * 60)
        self.assertEqual(client.dispatched_to(), ["sess-director"])
        self.assertNotIn("sess-far", client.dispatched_to())


class GuardTests(TickTestBase):
    def test_self_device_required(self):
        with self.assertRaises(vs_tick.TickError):
            self.tick(FakeClient(), [], mode="record", env={})

    def test_bad_mode_rejected(self):
        with self.assertRaises(vs_tick.TickError):
            self.tick(FakeClient(), [], mode="loud")

    def test_reconcile_failure_keeps_cache_and_log(self):
        self.tick(FakeClient(), [action("a")], mode="ring")
        cache_before = (self.tmp / "doorbell.json").read_text(encoding="utf-8")

        def boom(_at, _env):
            raise vs_tick.TickError("vs-reconcile.mjs 退出码 1")

        with self.assertRaises(vs_tick.TickError):
            vs_tick.run_once(client=FakeClient(), reconcile=boom, mode="ring", now=T0 + 60, directory=self.tmp, env=self.env)
        self.assertEqual((self.tmp / "doorbell.json").read_text(encoding="utf-8"), cache_before)

    def test_default_state_dir_is_local_state(self):
        old_home, old_state = os.environ.get("HOME"), os.environ.pop("VIDEO_STUDIO_STATE_DIR", None)
        try:
            os.environ["HOME"] = str(self.tmp)
            self.assertEqual(vs_tick.state_dir(), self.tmp / ".local" / "state" / "video-studio")
        finally:
            if old_home is not None:
                os.environ["HOME"] = old_home
            if old_state is not None:
                os.environ["VIDEO_STUDIO_STATE_DIR"] = old_state

    def test_record_mode_with_real_reconcile_on_fixture_films(self):
        """走真的 vs-reconcile.mjs（子进程），读夹具片子目录；record 模式 0 次叫醒、每行 8 个字段。"""
        env = {
            **os.environ,
            **self.env,
            "VIDEO_STUDIO_FILMS_ROOT": str(SKILL_ROOT / "tests" / "fixtures" / "reconcile" / "films"),
            "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local",
        }
        client = FakeClient()
        summary = vs_tick.run_once(client=client, mode="record", now=T0, directory=self.tmp, env=env)
        self.assertEqual(client.calls, [])
        self.assertEqual(summary["films"], ["fixture-disk"])
        rows = self.rows()
        self.assertGreater(len(rows), 0)
        for row in rows:
            for field in FIELDS:
                self.assertIn(field, row)
        levels = {r["key"]: r["level"] for r in rows}
        self.assertEqual(levels["fixture-disk|media_uncollected|ord-2"], 2, "执行会话在别台电脑：记上报")
        self.assertEqual(levels["fixture-disk|image_uncollected|ord-1"], 0)


class ProtocolTests(unittest.TestCase):
    def test_duplex_client_round_trip(self):
        host = io.StringIO(
            json.dumps({"protocol": "cindy-script/1", "type": "start", "context": {}}) + "\n"
            + json.dumps({"protocol": "cindy-script/1", "type": "call_result", "id": "py-1", "ok": True, "result": {"ok": True}}) + "\n"
        )
        out = io.StringIO()
        client = vs_tick.DuplexClient(reader=host, writer=out)
        self.assertEqual(client.call("sessions.dispatch", {"message": "m", "target_session_id": "s"}), {"ok": True})
        client.emit_complete("{}")
        frames = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual([f["type"] for f in frames], ["call", "complete"])
        self.assertEqual(frames[0]["method"], "sessions.dispatch")

    def test_duplex_client_error_frame(self):
        host = io.StringIO(
            json.dumps({"protocol": "cindy-script/1", "type": "start", "context": {}}) + "\n"
            + json.dumps({"protocol": "cindy-script/1", "type": "call_result", "id": "py-1", "ok": False,
                          "error": {"code": "NOT_FOUND", "message": "x"}}) + "\n"
        )
        client = vs_tick.DuplexClient(reader=host, writer=io.StringIO())
        with self.assertRaises(vs_tick.RpcError) as ctx:
            client.call("sessions.dispatch", {})
        self.assertEqual(ctx.exception.code, "NOT_FOUND")


class WatchTest(TickTestBase):
    def setUp(self):
        super().setUp()
        db = self.tmp / "watch.db"
        self._make_sessions_db(db, [])
        self.env["CINDY_DB_PATH"] = str(db)

    def test_mixed_alert_excludes_only_paused_ref(self):
        path = self.tmp / "session-health.json"
        alert = dict(ref="stopped、running", key="k", text="missed")
        path.write_text(json.dumps({vs_tick.HEALTH_META_KEY: {"alerts": {"build": alert}}}))
        client = FakeClient()
        vs_tick.watch_sessions(client, [], self.tmp, T0, "here", paused=["stopped"])
        message = client.calls[0][1]["message"]
        self.assertIn("running", message)
        self.assertNotIn("stopped", message)

    def test_no_build_does_not_dispatch_errors_to_empty_target(self):
        client = FakeClient()
        job = dict(address="maker", device="dev-local", role="make", ref="demo")
        for n in range(2):
            result = vs_tick.run_once(client=client, reconcile=lambda *_: dict(due=[], watch=[job]),
                mode="ring", directory=self.tmp, now=T0 + n * 300,
                env=dict(self.env, CINDY_DB_PATH=str(self.tmp / "missing.db")))
            self.assertEqual(result["watch_error"], "TickError")
        self.assertEqual(client.calls, [])
        self.assertFalse((self.tmp / "inbox.json").exists())

    def test_watch_db_failure_once_per_round_and_recovery(self):
        client = FakeClient()
        job = dict(address="maker", device="dev-local", role="make", build="build", ref="demo")
        result = dict(due=[], watch=[job])
        def run(n, env):
            return vs_tick.run_once(client=client, reconcile=lambda *_: result, mode="ring",
                                    directory=self.tmp, env=env, now=T0 + n * 300)
        with patch.object(vs_tick, "inspect_inbox", return_value="idle"), patch.object(
                vs_tick.subprocess, "run", return_value=type("Response", (), {"stdout": '{"message":"error"}'})):
            env = dict(self.env, VIDEO_STUDIO_BUILD_SESSION="build")
            for n in range(2):
                failed = run(n, dict(env, CINDY_DB_PATH=str(self.tmp / "absent.db")))
                self.assertEqual(failed["watch_error"], "TickError")
                self.assertEqual(json.loads((self.tmp / "inbox.json").read_text())["inboxError"]["count"], n + 1)
            self.assertEqual([p.get("target_session_id") for _, p in client.calls], ["build"])
            self.assertEqual(run(2, env)["watch"], 1)
            self.assertNotIn("inboxError", json.loads((self.tmp / "inbox.json").read_text()))

    def test_no_callback_is_missing_and_reports_once(self):
        client = FakeClient()
        self.env["VIDEO_STUDIO_FIXER_SESSION"] = "fixer"
        jobs = [{"address": "watch", "device": "dev-local", "role": "lead", "build": "build", "ref": "film"}]
        for i in range(5):
            vs_tick.run_once(client=client, reconcile=lambda *_: {"watch": jobs, "due": []},
                             mode="ring", now=T0 + i * 300, directory=self.tmp, env=self.env)
        self.assertEqual(client.dispatched_to().count("fixer"), 1)
        forward = next(p["message"] for _, p in client.calls if p.get("target_session_id") == "fixer")
        self.assertEqual(forward.splitlines()[0], "视频对账：上报 build")
        self.assertTrue(forward.splitlines()[1].startswith("[视频] 事故或卡住 film"))
        self.assertIn("检查没跑完", forward)
        self.assertIn("影响 1 个会话", forward)
        self.assertTrue(all(set(FIELDS) <= row.keys() for row in self.rows()))
        self.assertEqual([r["count"] for r in self.rows() if r.get("outcome") == "检查没跑完"], [1, 2, 3, 4])
        self.assertEqual([r for r in self.rows() if r.get("outcome") == "没查到"], [])


    def test_health_corruption_and_delivery(self):
        from unittest.mock import Mock
        path = self.tmp / "session-health.json"
        for raw in ("{", "[]", "null"):
            path.write_text(raw)
            vs_tick.health_step(self.tmp, lambda state: self.assertEqual(state, {}))
            self.assertEqual(json.loads(path.read_text()), {})
        self.assertEqual(len(list(self.tmp.glob("*.corrupt-*"))), 3)
        self.assertIn("会话状态损坏", (self.tmp / "due-log.jsonl").read_text())
        item = dict(job=dict(role="lead", build="build", ref="a"), batch="b", at=10, alert="fault")
        client = Mock()
        for final in (dict(target_session_id="build"), dict(code="DELIVERY_UNKNOWN", ok=False)):
            path.write_text(json.dumps({"s": item}))
            client.call.side_effect = [OSError(), {"ok": False}, {"ok": True},
                                       {"target_session_id": "build", "session_id": "wrong"}, final]
            for i in range(5):
                vs_tick.watch_sessions(client, [], self.tmp, 10+i, "here", "build")
                self.assertEqual("alert" in json.loads(path.read_text())["s"], i < 4 or final.get("ok") is False)


    def test_old_delivery_cannot_confirm_new_alert(self):
        from unittest.mock import Mock
        path = self.tmp / "session-health.json"
        job = dict(role="lead", build="build", ref="sample")
        item = dict(job=job, at=0, batch="b", pending="replace", alert="old")
        path.write_text(json.dumps({"s": item}))
        client = Mock()
        def deliver(method, payload):
            vs_tick.health_reply(self.tmp, "b", {"s": dict(ack="replace", ok=True, successor="next")}, 1)
            return dict(target_session_id="build")
        client.call.side_effect = deliver
        vs_tick.watch_sessions(client, [], self.tmp, 0, "here", "build")
        self.assertIn("next", json.loads(path.read_text())["s"]["alert"])
        vs_tick.watch_sessions(client, [], self.tmp, 2, "here", "build")
        first, second = [call.args[1] for call in client.call.call_args_list]
        self.assertNotEqual(first["idempotency_key"], second["idempotency_key"])
        self.assertNotIn("alert", json.loads(path.read_text())["s"])
        self.assertIn("next", second["message"])

    def test_old_batch_respects_preproduction_resume(self):
        job = dict(address="s", device="here", role="make", build="build", ref="demo",
                   expected=True, directory=str(self.tmp))
        vs_tick.watch_sessions(FakeClient(), [job], self.tmp, T0, "here")
        path = self.tmp / "session-health.json"
        before = json.loads(path.read_text())
        item = before["s"]
        self.assertFalse(item.get("pending"))
        digest = dict(session_id="s", ok=True, phase="errored", queued_count=0, queue_paused=False)
        pauses = self.tmp / "pauses.jsonl"
        for resume in (None, {"action": "resume", "scope": "preproduction"}, {"action": "resume"}):
            with self.subTest(resume=resume):
                pauses.write_text('{"action":"pause"}\n' + (json.dumps(resume) if resume else ""))
                paused = not resume or "scope" in resume
                self.assertEqual(vs_tick.paused_since_dispatch(item["job"]), paused)
                plans = vs_tick.health_reply(self.tmp, item["batch"], {"s": digest}, T0+1)
                if paused:
                    self.assertEqual(plans, [])
                    self.assertEqual(json.loads(path.read_text()), before)
                else:
                    self.assertEqual(plans[0]["action"], "resume")

    def test_pause_blocks_pending_probe_and_old_alerts_until_resume(self):
        client = FakeClient()
        job = dict(address="s", device="here", role="make", build="build", ref="demo",
                   expected=True, directory=str(self.tmp))
        self.assertEqual(vs_tick.watch_sessions(client, [job], self.tmp, T0, "here"), 1)
        path = self.tmp / "session-health.json"
        states = json.loads(path.read_text())
        states["s"]["alert"] = "older"
        path.write_text(json.dumps(states))
        (self.tmp / "pauses.jsonl").write_text('{"action":"pause"}\n')
        digest = dict(session_id="s", ok=True, phase="errored", queued_count=0, queue_paused=False)
        self.assertEqual(vs_tick.health_reply(self.tmp, states["s"]["batch"], {"s": digest}, T0+1), [])
        client.calls.clear()
        self.assertEqual(vs_tick.watch_sessions(client, [], self.tmp, T0+300, "here", paused=["demo"]), 0)
        self.assertEqual(client.calls, [])
        with (self.tmp / "pauses.jsonl").open("a") as out:
            out.write('{"action":"resume"}\n')
        self.assertEqual(vs_tick.watch_sessions(client, [job], self.tmp, T0+7200, "here"), 1)
        batch = json.loads(path.read_text())["s"]["batch"]
        self.assertEqual(vs_tick.health_reply(self.tmp, batch, {"s": digest}, T0+7201)[0]["action"], "resume")

    def test_archived_digest_prevents_resume(self):
        from unittest.mock import Mock
        client = Mock()
        job = dict(address="s", device="here", role="make", build="build", ref="a", expected=True)
        vs_tick.watch_sessions(client, [job], self.tmp, 0, "here")
        message = client.call.call_args.args[1]["message"]
        self.assertIn("list_sessions", message)
        self.assertIn('"ack":"resume","ok":false,"code"', message)
        batch = json.loads((self.tmp / "session-health.json").read_text())["s"]["batch"]
        digest = dict(ok=True, session_id="s", phase="finished", queued_count=0, archived=True)
        self.assertEqual(vs_tick.health_reply(self.tmp, batch, {"s": digest}, 1), [])

    def test_health_callbacks(self):
        from unittest.mock import Mock, patch
        client = Mock()
        client.call.return_value = dict(target_session_id="probe")
        job = dict(address="s", device="here", role="make", dispatched=True, route="video-make", build="build", ref="a", expected=True)
        path = self.tmp / "session-health.json"
        def state():
            return json.loads(path.read_text())["s"]
        def check(t, phase):
            self.assertEqual(vs_tick.watch_sessions(client, [dict(job, ref="z", expected=False), job],
                                                 self.tmp, t, "here"), 1)
            digest = dict(session_id="s", ok=True, phase=phase, queued_count=0, queue_paused=False,
                          suggested_route=True)
            plan = vs_tick.health_reply(self.tmp, state()["batch"], {"s": digest}, t+1)[0]
            self.assertIn("z", plan["context"])
            return plan["action"]
        def ack(t, **kw):
            vs_tick.health_reply(self.tmp, state()["batch"], {"s": kw}, t)
        self.assertEqual(check(0, "errored"), "resume")
        ack(2, ack="resume", ok=True)
        self.assertFalse(state().get("idleSent"))
        self.assertEqual(check(200, "idle"), "resume")
        ack(202, ack="resume", status="skipped", reason="running")
        self.assertTrue({"pending", "blocked", "alert"}.isdisjoint(state()))
        self.assertIn("skipped", (self.tmp / "due-log.jsonl").read_text())
        self.assertEqual(check(400, "usage-limit"), "switch")
        ack(402, ack="switch", ok=False, retryable=True)
        self.assertEqual(check(600, "usage-limit"), "switch")
        ack(602, ack="switch", ok=False)
        self.assertTrue(state()["blocked"])
        path.write_text(json.dumps({"s": dict(at=0, batch="b", job=job, pending="replace")}))
        ack(410, ack="replace", ok=True, successor="next")
        self.assertIn("next", state()["alert"])
        items = {k: dict(batch="b", at=0, job=dict(job, session=k), awaiting=True) for k in ("s", "t")}
        path.write_text(json.dumps(items))
        with patch.object(vs_tick.subprocess, "run", side_effect=[Mock(stdout="resume"), OSError()]):
            plans = vs_tick.health_reply(self.tmp, "b", {"s": {"phase":"idle"}, "t": {}}, 1)
        self.assertEqual(len(plans), 1)
        self.assertEqual(state()["pending"], "resume")

    def test_no_director_device(self):
        self.assertEqual(vs_tick.watch_sessions(FakeClient(), [{"address": "s", "device": None}],
                                                self.tmp, T0, "here"), 0)


    def test_failed_wake_still_checks_and_watch_error_isolated(self):
        from unittest.mock import patch
        data = {"due": [action("a")], "watch": [dict(address="sess-exec", device="dev-local", role="qc", ref="f")]}
        def run():
            return vs_tick.run_once(client=FakeClient({"sess-exec": "OFFLINE"}), reconcile=lambda *_: data,
                                    directory=self.tmp, now=T0, mode="ring", env=self.env)
        self.assertEqual(run()["watch"], 1)
        with patch.object(vs_tick, "watch_sessions", side_effect=OSError()):
            self.assertEqual(run()["watch_error"], "OSError")

    def _make_sessions_db(self, db_path: Path, rows: list[tuple[str, str]], *, wal: bool = False):
        import sqlite3
        con = sqlite3.connect(str(db_path))
        try:
            if wal:
                con.execute("PRAGMA journal_mode=WAL")
            con.execute("CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT)")
            con.executemany("INSERT INTO sessions(id, status) VALUES (?, ?)", rows)
            con.commit()
        finally:
            con.close()

    def _checker_targets(self, client: FakeClient) -> list[str]:
        probes = [p["message"] for m, p in client.calls
                  if m == "sessions.dispatch" and p.get("title") == "对账会话状态检查"]
        self.assertTrue(probes, "应派发检查会话")
        first_line = probes[-1].splitlines()[0]
        return json.loads(first_line.split("地址列表 ", 1)[1])

    def test_sc1_filters_archived_and_deleted_and_readds_reopened(self):
        import sqlite3
        db_path = self.tmp / "cindy-test.db"
        archived = [(f"arch-{i}", "archived") for i in range(220)] + [("del-0", "deleted"), ("del-1", "deleted")]
        active = [(f"open-{i}", "active") for i in range(10)]
        self._make_sessions_db(db_path, archived + active)
        jobs = [
            {"address": sid, "device": "dev-local", "role": "make", "build": "build", "ref": "film-a"}
            for sid, _ in archived + active
        ]
        # 模拟历史遗留：已归档会话先前曾有 awaiting/misses，且其中一个将在重新打开前曾标 resumeClosed。
        (self.tmp / "session-health.json").write_text(json.dumps({
            "arch-0": {"job": {**jobs[0], "session": "arch-0"}, "at": T0 - 600, "batch": "old",
                       "awaiting": True, "misses": 2, "resumeClosed": True},
        }), encoding="utf-8")

        # 确认只读打开：目录与库文件设为只读，不能写库或新建 -wal/-shm。
        ro_dir = self.tmp / "ro"
        ro_dir.mkdir()
        ro_db = ro_dir / "cindy-ro.db"
        shutil.copy2(db_path, ro_db)
        os.chmod(ro_db, 0o444)
        os.chmod(ro_dir, 0o555)
        try:
            client = FakeClient()
            env = {**self.env, "CINDY_DB_PATH": str(ro_db)}
            count = vs_tick.watch_local_sessions(client, jobs, self.tmp, T0, "dev-local", "fixer", env=env)
            self.assertEqual(count, 10)
            self.assertEqual(set(self._checker_targets(client)), {sid for sid, _ in active})
            self.assertEqual([p.name for p in ro_dir.iterdir()], ["cindy-ro.db"])
        finally:
            os.chmod(ro_dir, 0o755)
            os.chmod(ro_db, 0o644)

        # 已归档会话未计入没查到，且 awaiting/misses 已清零。
        state_after = json.loads((self.tmp / "session-health.json").read_text(encoding="utf-8"))
        self.assertFalse(state_after["arch-0"].get("awaiting"))
        self.assertEqual(state_after["arch-0"].get("misses"), 0)
        self.assertEqual([r for r in self.rows() if r.get("outcome") == "没查到"], [])

        # 将 arch-0 在库里重新打开（active），下一轮应自动回到名单。
        con = sqlite3.connect(str(db_path))
        try:
            con.execute("UPDATE sessions SET status = 'active' WHERE id = 'arch-0'")
            con.commit()
        finally:
            con.close()
        client2 = FakeClient()
        env2 = {**self.env, "CINDY_DB_PATH": str(db_path)}
        # 先回复上一轮的 10 个活跃会话，保持干净
        batch1 = state_after["open-0"]["batch"]
        vs_tick.health_reply(self.tmp, batch1, {
            sid: {"ok": True, "session_id": sid, "phase": "running", "queued_count": 0}
            for sid, _ in active
        }, T0 + 10)
        count2 = vs_tick.watch_local_sessions(client2, jobs, self.tmp, T0 + 300, "dev-local", "fixer", env=env2)
        self.assertEqual(count2, 11)
        self.assertEqual(set(self._checker_targets(client2)), {sid for sid, _ in active} | {"arch-0"})

    def test_sc1_wal_mode_live_db_reads_latest_status_readonly(self):
        import sqlite3
        db_path = self.tmp / "cindy-wal.db"
        self._make_sessions_db(db_path, [("s-open", "active"), ("s-arch", "active")], wal=True)
        # 持有一个活跃写连接（不 checkpoint，保留非空 -wal 与 -shm），把 s-arch 改成 archived。
        writer = sqlite3.connect(str(db_path))
        try:
            writer.execute("UPDATE sessions SET status = 'archived' WHERE id = 's-arch'")
            writer.commit()
            statuses = vs_tick.read_local_session_statuses(["s-open", "s-arch"], env={"CINDY_DB_PATH": str(db_path)})
            self.assertEqual(statuses, {"s-open": "active", "s-arch": "archived"})
        finally:
            writer.close()

    def test_db_failure_stops_watch_but_unknown_session_stays_in_list(self):
        jobs = [
            {"address": "s-open", "device": "dev-local", "role": "make", "build": "build", "ref": "film-a"},
            {"address": "s-arch", "device": "dev-local", "role": "make", "build": "build", "ref": "film-a"},
            {"address": "s-unknown", "device": "dev-local", "role": "qc", "build": "build", "ref": "film-a"},
        ]
        missing_db = self.tmp / "does-not-exist.db"
        bad_db = self.tmp / "corrupt.db"
        bad_db.write_text("not a sqlite database", encoding="utf-8")
        for path in (missing_db, bad_db):
            client = FakeClient()
            with self.assertRaises(vs_tick.TickError):
                vs_tick.watch_local_sessions(client, jobs, self.tmp, T0, "dev-local", "fixer",
                                       env={**self.env, "CINDY_DB_PATH": str(path)})
            self.assertEqual(client.calls, [])
        self.assertFalse(missing_db.exists())

        # 3) 库里只有 s-open 和 s-arch，没有 s-unknown：仅过滤 s-arch，s-unknown 仍在名单里。
        partial_db = self.tmp / "partial.db"
        self._make_sessions_db(partial_db, [("s-open", "active"), ("s-arch", "archived")])
        client3 = FakeClient()
        count3 = vs_tick.watch_local_sessions(client3, jobs, self.tmp / "d3", T0, "dev-local", "fixer",
                                        env={**self.env, "CINDY_DB_PATH": str(partial_db)})
        self.assertEqual(count3, 2)
        self.assertEqual(set(self._checker_targets(client3)), {"s-open", "s-unknown"})

        # 4) 同目录多个 cindy-*.db只认非空的唯一候选。
        fake_home = self.tmp / "fake-home"
        if sys.platform == "darwin":
            cg = fake_home / "Library" / "Application Support" / "CindyGlobal"
        elif sys.platform == "win32":
            cg = fake_home / "AppData" / "Roaming" / "CindyGlobal"
        else:
            cg = fake_home / ".config" / "CindyGlobal"
        cg.mkdir(parents=True)
        self._make_sessions_db(cg / "cindy-a.db", [("s-arch", "archived")])
        (cg / "cindy-b.db").touch()
        env = {"HOME": str(fake_home), "XDG_CONFIG_HOME": str(fake_home / ".config"),
               "APPDATA": str(fake_home / "AppData" / "Roaming")}
        self.assertEqual(vs_tick.discover_cindy_db(env), cg / "cindy-a.db")
        self._make_sessions_db(cg / "cindy-b.db", [("s-arch", "archived")])
        self.assertIsNone(vs_tick.discover_cindy_db({"HOME": str(fake_home), "XDG_CONFIG_HOME": str(fake_home / ".config"),
                                                     "APPDATA": str(fake_home / "AppData" / "Roaming")}))

    def test_sc3_whole_batch_no_reply_separate_counter_reset_and_partial_per_session(self):
        env = self.env
        jobs = [
            {"address": f"s{i}", "device": "dev-local", "role": "make", "build": "away::build", "ref": "film-a"}
            for i in (1, 2, 3)
        ]
        client = FakeClient()
        # 连续 4 轮整批无回报（第 0 轮派发，第 1/2/3/4 轮分别结算第 1/2/3/4 次整批没跑完）。
        for r in range(5):
            self.assertEqual(vs_tick.watch_local_sessions(client, jobs, self.tmp, T0 + r * 300, "dev-local", "fixer", env=env), 3)
        alerts = [p["message"] for m, p in client.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(alerts), 1, "连续三轮整批没回报只报一条")
        self.assertIn("检查没跑完", alerts[0])
        self.assertIn("影响 3 个会话", alerts[0])
        states = json.loads((self.tmp / "session-health.json").read_text(encoding="utf-8"))
        for sid in ("s1", "s2", "s3"):
            self.assertEqual(states[sid].get("misses", 0), 0, "整批没回报不能增加各会话的没查到次数")
        self.assertEqual([r["count"] for r in self.rows() if r.get("outcome") == "检查没跑完"], [1, 2, 3, 4])
        self.assertEqual([r for r in self.rows() if r.get("outcome") == "没查到"], [])

        # 下一轮恢复收到回报后清零；若之后再连续三轮整批无回报，应再次只报一条。
        batch = states["s1"]["batch"]
        vs_tick.health_reply(self.tmp, batch, {
            sid: {"ok": True, "session_id": sid, "phase": "running", "queued_count": 0}
            for sid in ("s1", "s2", "s3")
        }, T0 + 4 * 300 + 10)
        meta = json.loads((self.tmp / "session-health.json").read_text(encoding="utf-8"))[vs_tick.HEALTH_META_KEY]
        self.assertEqual(meta["missedBatches"], 0)
        self.assertFalse(meta["alerted"])
        for r in range(5, 9):
            vs_tick.watch_local_sessions(client, jobs, self.tmp, T0 + r * 300, "dev-local", "fixer", env=env)
        alerts_after = [p["message"] for m, p in client.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(alerts_after), 2)

        # 部分会话没回报：仍按会话计数，不记整批没跑完。
        partial_dir = self.tmp / "partial"
        p_client = FakeClient()
        for r in range(4):
            t = T0 + r * 300
            vs_tick.watch_local_sessions(p_client, jobs, partial_dir, t, "dev-local", "fixer", env=env)
            if r < 3:
                cur_batch = json.loads((partial_dir / "session-health.json").read_text(encoding="utf-8"))["s1"]["batch"]
                # 只回报 s1，s2 和 s3 不回报。
                vs_tick.health_reply(partial_dir, cur_batch, {
                    "s1": {"ok": True, "session_id": "s1", "phase": "running", "queued_count": 0},
                }, t + 10)
        p_states = json.loads((partial_dir / "session-health.json").read_text(encoding="utf-8"))
        self.assertEqual(p_states["s1"].get("misses", 0), 0)
        self.assertEqual(p_states["s2"]["misses"], 3)
        self.assertEqual(p_states["s3"]["misses"], 3)
        self.assertEqual(p_states[vs_tick.HEALTH_META_KEY]["missedBatches"], 0)
        p_alerts = [p["message"] for m, p in p_client.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(p_alerts), 1, "同轮两个会话真查不到合并为一条")
        self.assertIn("s2", p_alerts[0])
        self.assertIn("s3", p_alerts[0])
        self.assertNotIn("s1", p_alerts[0])

    def test_sc4_same_round_same_cause_merged_retry_and_other_alerts_intact(self):
        from unittest.mock import Mock
        env = self.env
        # 1) 同轮 3 个会话真查不到：合成 1 条列全，投递失败重试复用同一幂等键，不漏不重。
        d1 = self.tmp / "merge-retry"
        jobs3 = [
            {"address": f"m{i}", "device": "dev-local", "role": "make", "build": "away::build", "ref": f"film-{i}"}
            for i in (1, 2, 3)
        ]
        probe_client = FakeClient()
        for r in range(3):
            t = T0 + r * 300
            vs_tick.watch_local_sessions(probe_client, jobs3, d1, t, "dev-local", "fixer", env=env)
            batch = json.loads((d1 / "session-health.json").read_text(encoding="utf-8"))["m1"]["batch"]
            vs_tick.health_reply(d1, batch, {
                f"m{i}": {"ok": False, "session_id": f"m{i}"} for i in (1, 2, 3)
            }, t + 5)
        # 现在 m1/m2/m3 同时都有 misses==3 告警；模拟投递前两次失败、第三次成功。
        retry_client = Mock()
        retry_client.call.side_effect = [OSError("net"), {"ok": False, "target_session_id": "fixer"},
                                         {"ok": True, "target_session_id": "fixer"}]
        for step in range(3):
            vs_tick.watch_local_sessions(retry_client, [], d1, T0 + 1000 + step, "dev-local", "fixer", env=env)
        self.assertEqual(retry_client.call.call_count, 3)
        sent = [c.args[1] for c in retry_client.call.call_args_list]
        self.assertEqual(len({p["idempotency_key"] for p in sent}), 1, "重试必须复用同一个幂等键")
        for sid in ("m1", "m2", "m3"):
            self.assertIn(sid, sent[-1]["message"])
        after = json.loads((d1 / "session-health.json").read_text(encoding="utf-8"))
        for sid in ("m1", "m2", "m3"):
            self.assertNotIn("alert", after[sid])
            self.assertNotIn("alertKey", after[sid])
            self.assertNotIn("alertGroup", after[sid])
        # 确认后再跑一轮不会重复发。
        retry_client.call.side_effect = None
        retry_client.call.reset_mock()
        vs_tick.watch_local_sessions(retry_client, [], d1, T0 + 2000, "dev-local", "fixer", env=env)
        retry_client.call.assert_not_called()

        # 2) 重试途中同因新会话加入：旧组按原幂等键重试不重复，新会话另发不漏掉。
        d2 = self.tmp / "retry-plus-new"
        seed = {
            sid: {"job": {"role": "make", "build": "away::build", "ref": "film-x", "session": sid},
                  "at": T0, "batch": "b1", "alert": "连续三轮没查到会话状态，请检查宿主和查询权限"}
            for sid in ("a1", "a2")
        }
        d2.mkdir()
        (d2 / "session-health.json").write_text(json.dumps(seed), encoding="utf-8")
        c2 = Mock()
        c2.call.side_effect = [OSError("timeout")]
        vs_tick.watch_local_sessions(c2, [], d2, T0 + 1, "dev-local", "fixer", env=env)
        first_key = c2.call.call_args.args[1]["idempotency_key"]
        st2 = json.loads((d2 / "session-health.json").read_text(encoding="utf-8"))
        st2["a3"] = {"job": {"role": "qc", "build": "away::build", "ref": "film-x", "session": "a3"},
                     "at": T0 + 2, "batch": "b2", "alert": "连续三轮没查到会话状态，请检查宿主和查询权限"}
        (d2 / "session-health.json").write_text(json.dumps(st2), encoding="utf-8")
        c2.call.reset_mock()
        c2.call.side_effect = [{"ok": True, "target_session_id": "fixer"}, {"ok": True, "target_session_id": "fixer"}]
        vs_tick.watch_local_sessions(c2, [], d2, T0 + 3, "dev-local", "fixer", env=env)
        payloads = [c.args[1] for c in c2.call.call_args_list]
        self.assertEqual(len(payloads), 2)
        keys = {p["idempotency_key"] for p in payloads}
        self.assertIn(first_key, keys)
        all_text = "\n".join(p["message"] for p in payloads)
        for sid in ("a1", "a2", "a3"):
            self.assertIn(sid, all_text)

        # 3) 出错、额度用完、鉴权失败与真查不到并存：同因合并、异因各自照旧上报。
        d3 = self.tmp / "mixed-causes"
        mixed_jobs = [
            {"address": sid, "device": "dev-local", "role": "make", "build": "away::build",
             "ref": "film-m", "expected": True, "dispatched": True}
            for sid in ("q1", "q2", "auth1", "err1", "miss1", "miss2")
        ]
        c3 = FakeClient()
        vs_tick.watch_local_sessions(c3, mixed_jobs, d3, T0, "dev-local", "fixer", env=env)
        st3 = json.loads((d3 / "session-health.json").read_text(encoding="utf-8"))
        batch3 = st3["q1"]["batch"]
        st3["err1"]["attempts"] = 2
        st3["miss1"]["misses"] = 2
        st3["miss2"]["misses"] = 2
        (d3 / "session-health.json").write_text(json.dumps(st3), encoding="utf-8")
        vs_tick.health_reply(d3, batch3, {
            "q1": {"ok": True, "session_id": "q1", "phase": "usage-limit", "queued_count": 0, "suggested_route": False},
            "q2": {"ok": True, "session_id": "q2", "phase": "usage-limit", "queued_count": 0, "suggested_route": False},
            "auth1": {"ok": True, "session_id": "auth1", "phase": "errored", "error": "unauthorized", "queued_count": 0},
            "err1": {"ok": True, "session_id": "err1", "phase": "errored", "error": "crash", "pinned": True, "queued_count": 0},
            "miss1": {"ok": False, "session_id": "miss1"},
            "miss2": {"ok": False, "session_id": "miss2"},
        }, T0 + 10)
        c3_deliver = FakeClient()
        vs_tick.watch_local_sessions(c3_deliver, [], d3, T0 + 20, "dev-local", "fixer", env=env)
        sent3 = [p["message"] for m, p in c3_deliver.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(sent3), 4, "4 类原因应各报 1 条（额度、鉴权、置顶出错、没查到）")
        joined = "\n---\n".join(sent3)
        for token in ("q1", "q2", "额度不足", "auth1", "鉴权失败", "err1", "置顶会话", "miss1", "miss2", "没查到"):
            self.assertIn(token, joined)

    def test_p1_archived_pending_replace_still_alerts_on_overdue_and_not_gc(self):
        db_path = self.tmp / "cindy-rep.db"
        self._make_sessions_db(db_path, [("s-rep", "archived"), ("s-res", "archived")])
        env = {**self.env, "CINDY_DB_PATH": str(db_path)}
        jobs = [
            {"address": "s-rep", "device": "dev-local", "role": "make", "build": "away::build", "ref": "film-r"},
            {"address": "s-res", "device": "dev-local", "role": "make", "build": "away::build", "ref": "film-r"},
        ]
        (self.tmp / "session-health.json").write_text(json.dumps({
            "s-rep": {"job": {**jobs[0], "session": "s-rep"}, "at": T0, "batch": "b1", "pending": "replace"},
            "s-res": {"job": {**jobs[1], "session": "s-res"}, "at": T0, "batch": "b1", "pending": "resume"},
        }), encoding="utf-8")

        # 300s：s-res 超时上报并 blocked，s-rep 尚未到 600s；两者均不派新检查。
        c1 = FakeClient()
        self.assertEqual(vs_tick.watch_local_sessions(c1, jobs, self.tmp, T0 + 300, "dev-local", "fixer", env=env), 0)
        msgs1 = [p["message"] for m, p in c1.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(msgs1), 1)
        self.assertIn("s-res", msgs1[0])
        self.assertIn("续跑或接手回执未知", msgs1[0])

        # 600s：已归档的 s-rep 仍触发 replace 回执超时上报，不漏报。
        c2 = FakeClient()
        self.assertEqual(vs_tick.watch_local_sessions(c2, jobs, self.tmp, T0 + 600, "dev-local", "fixer", env=env), 0)
        msgs2 = [p["message"] for m, p in c2.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(msgs2), 1)
        self.assertIn("s-rep", msgs2[0])
        self.assertIn("接手回执未知", msgs2[0])

        # 超过 24 小时仍保留 pending=replace 的记录，不误删。
        c3 = FakeClient()
        vs_tick.watch_local_sessions(c3, jobs, self.tmp, T0 + 90000, "dev-local", "fixer", env=env)
        st = json.loads((self.tmp / "session-health.json").read_text(encoding="utf-8"))
        self.assertIn("s-rep", st)
        self.assertEqual(st["s-rep"].get("pending"), "replace")

    def test_p2_overlapping_batch_expired_after_newer_recovery_not_counted(self):
        env = self.env
        job_a = {"address": "sA", "device": "dev-local", "role": "make", "build": "away::build", "ref": "film-a"}
        job_b = {"address": "sB", "device": "dev-local", "role": "make", "build": "away::build", "ref": "film-b"}
        client = FakeClient()

        # t=0 派发批次 A（仅 sA）；t=180 新增 sB 派发批次 B；t=185 批次 B 正常回报恢复。
        self.assertEqual(vs_tick.watch_local_sessions(client, [job_a], self.tmp, T0, "dev-local", "fixer", env=env), 1)
        self.assertEqual(vs_tick.watch_local_sessions(client, [job_a, job_b], self.tmp, T0 + 180, "dev-local", "fixer", env=env), 1)
        st = json.loads((self.tmp / "session-health.json").read_text(encoding="utf-8"))
        vs_tick.health_reply(self.tmp, st["sB"]["batch"], {
            "sB": {"ok": True, "session_id": "sB", "phase": "running", "queued_count": 0},
        }, T0 + 185)

        # t=360 结算更早的批次 A：因已有更晚派发的批次 B 在 t=185 恢复，不计入恢复后的连续失败。
        self.assertEqual(vs_tick.watch_local_sessions(client, [job_a, job_b], self.tmp, T0 + 360, "dev-local", "fixer", env=env), 2)
        meta = json.loads((self.tmp / "session-health.json").read_text(encoding="utf-8"))[vs_tick.HEALTH_META_KEY]
        self.assertEqual(meta["missedBatches"], 0)

        # 随后恢复后仅连续 2 轮无回报（t=720、t=1080）：不提前报「连续 3 轮」。
        self.assertEqual(vs_tick.watch_local_sessions(client, [job_a, job_b], self.tmp, T0 + 720, "dev-local", "fixer", env=env), 2)
        self.assertEqual(vs_tick.watch_local_sessions(client, [job_a, job_b], self.tmp, T0 + 1080, "dev-local", "fixer", env=env), 2)
        alerts_2 = [p["message"] for m, p in client.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(alerts_2), 0, "恢复后仅 2 轮无回报不应误报")

        # 第 3 轮恢复后连续无回报（t=1440）：才报 1 条。
        self.assertEqual(vs_tick.watch_local_sessions(client, [job_a, job_b], self.tmp, T0 + 1440, "dev-local", "fixer", env=env), 2)
        alerts_3 = [p["message"] for m, p in client.calls if m == "sessions.dispatch" and p.get("target_session_id") == "fixer"]
        self.assertEqual(len(alerts_3), 1)
        self.assertIn("检查没跑完", alerts_3[0])
        self.assertIn("影响 2 个会话", alerts_3[0])



class InboxTests(unittest.TestCase):
    def pre_plan(self, root, messages):
        lead = dict(id="here::lead", online=True, producing=False,
                    current_route=dict(model="gpt-6.3-astra", harness="codex"))
        film = dict(ref="demo", lead=lead["id"], preproduction=True, candidates=[lead], makers=[], complete=True)
        queue = [dict(id=str(i), source="session", sender=lead["id"], at=0, ref="demo", text=text)
                 for i, text in enumerate(messages)]
        return vs_tick.inbox_step(root, dict(build="here::build", films=[film], queue=queue), 100)

    def test_preproduction_return_includes_four_titles(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            body = "用哪组提示词？"
            plan = self.pre_plan(root, [body])
            client = FakeClient()
            env = {**os.environ, "VIDEO_STUDIO_SELF_DEVICE": "here"}
            outcome = vs_tick.dispatch_inbox_actions(client, plan, {"0": body}, root, env, "here::build")
            self.assertEqual(outcome, "returned")
            self.assertEqual(client.dispatched_to(), ["lead"])
            message = client.calls[0][1]["message"]
            self.assertIn("重发", message)
            for title in ["改范围签字", "开拍交定稿", "成片终验", "事故或卡住"]:
                self.assertIn("[视频] " + title, message)

    def test_preproduction_four_titles_stay_with_build(self):
        with tempfile.TemporaryDirectory() as tmp:
            messages = ["[视频] " + title + " demo" for title in ["改范围签字", "开拍交定稿", "成片终验", "事故或卡住"]]
            self.assertEqual(self.pre_plan(Path(tmp), messages)["actions"], [])


    def test_alert_failure_does_not_strand_forward_and_retries(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_SELF_DEVICE": "here"}
            path = root / "inbox.json"
            vs_tick.write_atomic(path, dict(claims={"forward:m1": dict(op="forward", status="unknown", start=0)},
                                            leads={}))
            lead = dict(id="lead", online=True, producing=False, current_route=dict(model="b", harness="cc"))
            film = dict(ref="demo", candidates=[lead], makers=[], complete=True, director_session="maker")
            row = dict(id="m2", source="session", sender="maker", at=0, ref="demo", text="判读")
            def plan(t):
                return vs_tick.inbox_step(root, dict(build="build", films=[film], queue=[row]), t)
            # 首轮只领取，不进入发送，模拟进程中断。
            old = plan(0)
            client = FakeClient({"build": "NOT_FOUND"})
            batch = plan(300)
            self.assertEqual([a["op"] for a in batch["actions"]], ["incident", "forward"])
            def run(batch):
                vs_tick.dispatch_inbox_actions(client, batch, {"m2": "body"}, root, env, "build")
            run(batch)
            run(old)
            self.assertEqual(client.dispatched_to(), ["lead", "maker", "build"])
            claims = json.loads(path.read_text())["claims"]
            self.assertFalse(claims["forward:m1"].get("alerted"))
            self.assertEqual(claims["forward:m2"]["status"], "confirmed")
            client.errors.clear()
            run(plan(600))
            run(plan(900))
            self.assertEqual(client.dispatched_to(), ["lead", "maker", "build", "build"])
            self.assertTrue(json.loads(path.read_text())["claims"]["forward:m1"]["alerted"])

    def test_three_definite_forward_failures_stop_and_alert_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_SELF_DEVICE": "here"}
            lead = dict(id="lead", online=True, producing=False, current_route=dict(model="b", harness="cc"))
            film = dict(ref="demo", candidates=[lead], makers=[], complete=True, director_session="maker")
            row = dict(id="item", source="session", sender="maker", at=0, ref="demo", text="判读")
            client = FakeClient({"lead": "NOT_FOUND"})
            for now in [0, 300, 600, 900, 1200]:
                plan = vs_tick.inbox_step(root, dict(build="build", films=[film], queue=[row]), now)
                vs_tick.dispatch_inbox_actions(client, plan, {"item": "body"}, root, env, "build")
            self.assertEqual(client.dispatched_to(), ["lead", "lead", "lead", "build"])
            self.assertIn("三次", client.calls[-1][1]["message"])

    def test_unknown_alert_result_is_retried_only_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp}
            vs_tick.write_atomic(root / "inbox.json", dict(claims={"forward:x": dict(op="forward",
                                 status="unknown", start=0)}, leads={}))
            client = FakeClient({"build": "TIMEOUT"})
            for now in [0, 300, 600, 900]:
                plan = vs_tick.inbox_step(root, dict(build="build", films=[], queue=[]), now)
                vs_tick.dispatch_inbox_actions(client, plan, {}, root, env, "build")
            self.assertEqual(client.dispatched_to(), ["build", "build"])

    def test_missing_move_and_notify_receipts_retry_only_when_outstanding(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rows = [dict(id=str(i), source="session", sender="maker", text=t, at=0)
                    for i, t in enumerate(["巡检", "派单", "巡检"])]
            def tick(now):
                return vs_tick.inbox_step(root, dict(queue=rows, films=[], build="build"), now)["actions"]
            self.assertEqual(tick(0)[0]["op"], "move")
            path = root / "inbox.json"
            state = json.loads(path.read_text())
            state["claims"]["notify:0"] = dict(op="notify", id="0", start=0, status="pending",
                                               sender="maker", target="maker", message="notice")
            vs_tick.write_atomic(path, state)
            self.assertFalse(tick(299))
            self.assertEqual({a["op"] for a in tick(300)}, {"move", "notify"})
            rows.pop(0)
            self.assertFalse(tick(600))

    def test_timed_out_verification_retries_three_times_and_alerts_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            film = dict(ref="demo", complete=False, directory="film-root", director_session="old",
                        senders=["other::maker"])
            def tick(now):
                return vs_tick.inbox_step(root, dict(films=[film], build="build", queue=[]), now)["actions"]
            first, = tick(0)
            self.assertEqual(first["op"], "verify")
            self.assertEqual(first["senders"], ["other::maker"])
            self.assertFalse(tick(299))
            self.assertEqual(tick(300)[0]["attempt"], 2)
            stale = vs_tick.inbox_step(root, dict(ack=first["key"], attempt=1, receipt={}), 310)
            self.assertTrue(stale["stale"])
            self.assertEqual(tick(600)[0]["attempt"], 3)
            alert, = tick(900)
            self.assertEqual(alert["op"], "incident")
            client = FakeClient()
            vs_tick.send_inbox_incident(client, alert, "build", {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp}, root)
            self.assertEqual(client.dispatched_to(), ["build"])
            self.assertIn("事故或卡住", client.calls[0][1]["message"])
            self.assertFalse(tick(1200))

    def test_before_retry_check_registration_request_and_uncertain_delivery(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            film = dict(ref="demo", complete=True, candidates=[], makers=[])
            def tick(now):
                return vs_tick.inbox_step(root, dict(films=[film], build="build", queue=[]), now)["actions"]
            self.assertEqual(tick(0)[0]["op"], "request")
            film["requestQueued"] = True
            self.assertFalse(tick(300))
            self.assertFalse(tick(600))
            film.update(requestQueued=False, candidates=[dict(id="lead", online=True, producing=False,
                        current_route=dict(model="a", harness="cc"))])
            self.assertFalse(tick(900))
            vs_tick.write_atomic(root / "inbox.json", dict(claims={"forward:a": dict(op="forward",
                                status="unknown", start=900)}, leads={}))
            self.assertEqual([a["op"] for a in tick(901)], ["incident"])
            self.assertEqual([a["op"] for a in tick(1201)], ["incident"])

    def test_dispatch_result_without_inner_ok_still_checks_target(self):
        for receipt, expected in [
            (dict(target_session_id="lead"), True),
            (dict(target_session_id="lead", ok=False), False),
            (dict(target_session_id="lead", code="OFFLINE"), False),
            (dict(target_session_id="lead", error="denied"), False),
            (dict(target_session_id="other"), False),
            ({}, False),
        ]:
            with self.subTest(receipt=receipt), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                action = dict(op="forward", key="forward:item", id="item", target="lead", sender="remote::maker")
                vs_tick.write_atomic(root / "inbox.json", dict(claims={"forward:item": dict(action, status="pending")}))
                client = FakeClient()
                client.call = lambda *_: receipt
                result = vs_tick.forward_inbox(client, action, "test", root, "here", "build")
                self.assertEqual(result["confirmed"], expected)
                self.assertEqual("notify" in result, expected)

    def test_forward_local_or_keep_when_unconfirmed(self):
        for target, wrong in [("main", False), ("remote::main", False), ("main", True)]:
            with self.subTest(target=target, wrong=wrong), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                action = dict(op="forward", key="forward:item", id="item", target=target, sender="local::maker")
                vs_tick.write_atomic(root / "inbox.json", dict(claims={"forward:item": dict(action, status="pending")}))
                client = FakeClient()
                if wrong:
                    client.call = lambda *_: dict(ok=True, target_session_id="other")
                body = "演练，不用判读\n演练，不用判读。原文"
                result = vs_tick.forward_inbox(client, action, body, root, "here", "build")
                if wrong or target.startswith("remote"):
                    self.assertTrue(result["keep"])
                    self.assertFalse(client.calls)
                else:
                    self.assertTrue(result["confirmed"])
                    self.assertEqual(client.dispatched_to(), ["main", "maker"])
                    self.assertTrue(client.calls[0][1]["message"].startswith("演练，不用判读"))
                    self.assertTrue(client.calls[0][1]["message"].endswith(body))
                    self.assertNotIn(body, client.calls[1][1]["message"])
                self.assertNotIn("原文", (root / "inbox.json").read_text())

    def test_registry_and_symlink(self):
        import sqlite3
        import subprocess
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "linked.mjs"
            script.symlink_to(SKILL_ROOT.parent / "build-accept/scripts/inbox.mjs")
            env = {**os.environ, "VIDEO_STUDIO_STATE_DIR": tmp, "VIDEO_STUDIO_FILMS_ROOT": tmp, "VIDEO_STUDIO_SELF_DEVICE": "local",
                   "CINDY_DB_PATH": str(root / "fixture.db")}
            film = root / "demo"
            film.mkdir()
            (film / "film.json").write_text(json.dumps(dict(status="active", codename="demo", director_session="old")))
            with sqlite3.connect(env["CINDY_DB_PATH"]) as db:
                db.executescript("""
                    CREATE TABLE sessions(id TEXT, title TEXT, model TEXT, agent_kind TEXT, status TEXT);
                    CREATE TABLE agent_input_queue_snapshots(session_id TEXT, payload TEXT);
                    INSERT INTO sessions VALUES('old','制作','a','codex','active'),('lead','中文验收','b','cc','active');
                """)
                db.commit()
                client = FakeClient()
                def step():
                    return vs_tick.inspect_inbox(client, root, "build", env, 100)
                self.assertEqual(step(), "dispatched")
                self.assertIn('"op": "verify"', client.calls[0][1]["message"])
                self.assertEqual(step(), "blocked")
                def register(harness):
                    payload = dict(ref="demo",
                                   lead=dict(ok=True, session_id="lead", producing=False,
                                             current_route=dict(model="b", harness=harness)),
                                   makers=[dict(ok=True, session_id="remote::maker",
                                                current_route=dict(model="a", harness="codex"))])
                    return subprocess.run(["node", str(script), "--register"], env=env, text=True,
                                          input=json.dumps(payload), capture_output=True)
                self.assertNotEqual(register("codex").returncode, 0)
                self.assertTrue(json.loads(register("cc").stdout)["registered"])
                self.assertEqual(step(), "idle")
                self.assertEqual(len(client.calls), 1)
                queue = [dict(clientId="test", origin=dict(kind="session", senderSessionId="remote::maker"),
                              text="请求核准", hostAcceptedAtMs=5000)]
                db.execute("INSERT INTO agent_input_queue_snapshots VALUES('build',?)", (json.dumps(queue),))
                db.commit()
                self.assertEqual(step(), "dispatched")
                state = json.loads((root / "inbox.json").read_text())
                self.assertEqual(set(state["claims"]), {"forward:test", "notify:test"})
                self.assertEqual(state["claims"]["forward:test"]["target"], "lead")
                self.assertEqual(state["claims"]["forward:test"]["status"], "confirmed")
                self.assertEqual(client.calls[1][1]["target_session_id"], "lead")
                for part in ["remote::maker", "test", "请求核准"]:
                    self.assertIn(part, client.calls[1][1]["message"])
                self.assertIn('"op": "notify"', client.calls[2][1]["message"])
                self.assertNotIn("请求核准", client.calls[2][1]["message"])
                self.assertNotIn("请求核准", json.dumps(state, ensure_ascii=False))
                self.assertEqual(step(), "blocked")
                self.assertEqual(len(client.calls), 3)
                self.assertTrue(vs_tick.inbox_step(root, dict(ack="notify:test", receipt=dict(ok=True,
                                target_session_id="remote::maker")), 101)["confirmed"])
                self.assertEqual(step(), "idle")
            db.close()

    def test_one_request_then_receipt_checked_forward(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)
            film = dict(ref="demo", director_session="make", candidates=[], makers=[], complete=True)
            row = dict(id="one", source="session", sender="make", at=1000, ref="demo", text="逐镜判读")
            data = dict(build="build", films=[film], queue=[row, dict(row, id="two", text="巡检"),
                                                             dict(row, id="three", text="派单")])
            def step(payload):
                return vs_tick.inbox_step(directory, payload, 100)
            first = step(data)
            self.assertEqual([a["op"] for a in first["actions"]], ["request", "move"])
            self.assertEqual(step(data)["actions"], [])
            request = step(dict(ack="move:three", receipt=dict(ok=True, target_session_id="make")))
            self.assertTrue(request["requested"])
            self.assertFalse(request["confirmed"])
            data["queue"].insert(0, data["queue"].pop())
            step(data)
            self.assertEqual(json.loads((directory / "inbox.json").read_text())["claims"]["move:three"]["status"], "confirmed")
            film["candidates"].append(dict(id="director", online=True, producing=False,
                                           current_route=dict(model="a", harness="cc")))
            self.assertEqual(step(dict(data, paused=["demo"]))["actions"], [])
            action, = step(data)["actions"]
            self.assertEqual(action["target"], "director")
            self.assertTrue(step({"begin": action}))
            self.assertTrue(step(dict(ack=action["key"], receipt={"ok": False}, undelivered=True))["keep"])
            self.assertEqual(step(data)["actions"], [dict(action, attempt=2)])
            self.assertTrue(step({"begin": dict(action, attempt=2)}))
            receipt = dict(ok=True, target_session_id="director")
            self.assertTrue(step(dict(ack=action["key"], receipt=receipt, attempt=2))["confirmed"])
            self.assertEqual(step(data)["actions"], [])
            self.assertNotIn("判读", (directory / "inbox.json").read_text())

    def test_snapshot_control_records_lead_and_malformed_full_pipeline(self):
        import sqlite3
        import subprocess
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = SKILL_ROOT.parent / "build-accept/scripts/inbox.mjs"
            env = {**os.environ, "VIDEO_STUDIO_STATE_DIR": tmp, "VIDEO_STUDIO_FILMS_ROOT": tmp,
                   "VIDEO_STUDIO_SELF_DEVICE": "here", "CINDY_DB_PATH": str(root / "fixture.db")}
            film = root / "demo"
            film.mkdir()
            (film / "film.json").write_text(json.dumps(dict(status="active", codename="demo", director_session="old")))
            with sqlite3.connect(env["CINDY_DB_PATH"]) as db:
                db.executescript("""
                    CREATE TABLE sessions(id TEXT, title TEXT, model TEXT, agent_kind TEXT, status TEXT);
                    CREATE TABLE agent_input_queue_snapshots(session_id TEXT, payload TEXT);
                    INSERT INTO sessions VALUES
                        ('maker','制作','a','codex','active'),
                        ('lead','主控','b','cc','active'),
                        ('build-worker','审查','c','pi','active');
                """)
                db.commit()
                reg = dict(
                    ref="demo",
                    lead=dict(ok=True, session_id="here::lead", producing=False,
                              current_route=dict(model="b", harness="cc")),
                    makers=[dict(ok=True, session_id="here::maker",
                                 current_route=dict(model="a", harness="codex"))],
                )
                done = subprocess.run(["node", str(script), "--register"], env=env, text=True,
                                      input=json.dumps(reg), capture_output=True, check=True)
                self.assertTrue(json.loads(done.stdout)["registered"])
                queue = [
                    dict(type="orca-report-stop", version=1),
                    dict(
                        clientId="drill-1",
                        origin=dict(kind="session", senderSessionId="here::maker",
                                    senderSessionTitle="制作", displayText="演练", senderMessageClientId="m1"),
                        text="演练，不用判读\n逐镜复核请求",
                        hostAcceptedAtMs=5000,
                        chatMessage=dict(createdAt="2026-12-23T18:34:23Z"),
                    ),
                    dict(type="local-task-action-auth", version=1, clientId="drill-1", auth=dict(scope="local")),
                    dict(type="future-control-event", version=2, clientId="drill-1"),
                    dict(
                        clientId="lead-1",
                        origin=dict(kind="session", senderSessionId="here::lead",
                                    senderSessionTitle="主控", displayText="回报", senderMessageClientId="m2"),
                        text="主控给 BUILD 的正常回报",
                        hostAcceptedAtMs=5001,
                    ),
                    dict(
                        clientId="orca-1",
                        origin=dict(kind="orca", senderSessionId="build-worker",
                                    senderLabel="reviewer", displayText="报告", senderMessageClientId="m3"),
                        text="Worker 正常回报",
                        hostAcceptedAtMs=5002,
                    ),
                    dict(clientId="user-1", text="用户原话", hostAcceptedAtMs=5003, userName="user"),
                    dict(clientId="bad-1", origin=dict(kind="session", senderSessionId="here::maker"),
                         text="缺时间字段的异常条"),
                ]
                db.execute("INSERT INTO agent_input_queue_snapshots VALUES('build',?)", (json.dumps(queue),))
                db.commit()
                client = FakeClient()
                outcome = vs_tick.inspect_inbox(client, root, "here::build", env, 100)
                self.assertEqual(outcome, "forwarded")
                self.assertEqual(client.dispatched_to(), ["lead", "maker"])
                self.assertTrue(client.calls[0][1]["message"].startswith("演练，不用判读"))
                self.assertIn("drill-1", client.calls[0][1]["message"])
                self.assertIn("逐镜复核请求", client.calls[0][1]["message"])
                state = json.loads((root / "inbox.json").read_text())
                self.assertEqual(state["claims"]["forward:drill-1"]["status"], "confirmed")
                self.assertNotIn("forward:lead-1", state["claims"])
                self.assertNotIn("forward:orca-1", state["claims"])
                self.assertNotIn("forward:bad-1", state["claims"])
                self.assertEqual(len(state["last"]["warnings"]), 1)
                self.assertIn("时间字段缺失", state["last"]["warnings"][0])
                self.assertIn("收件条字段异常", (root / "due-log.jsonl").read_text())
                self.assertEqual(vs_tick.inspect_inbox(client, root, "here::build", env, 110), "idle")
                self.assertEqual(client.dispatched_to(), ["lead", "maker"])
            db.close()

    def test_unknown_forward_never_resends_and_alerts_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_SELF_DEVICE": "here"}
            lead = dict(id="lead", online=True, producing=False, current_route=dict(model="b", harness="cc"))
            film = dict(ref="demo", candidates=[lead], makers=[], complete=True, director_session="maker")
            row = dict(id="item", source="session", sender="maker", at=0, ref="demo", text="判读")
            client = FakeClient({"lead": "TIMEOUT"})
            for now in [0, 300, 600, 900, 1200]:
                plan = vs_tick.inbox_step(root, dict(build="build", films=[film], queue=[row]), now)
                vs_tick.dispatch_inbox_actions(client, plan, {"item": "body"}, root, env, "build")
            self.assertEqual(client.dispatched_to(), ["lead", "build"])
            state = json.loads((root / "inbox.json").read_text())
            self.assertEqual(state["claims"]["forward:item"]["status"], "unknown")
            self.assertTrue(state["claims"]["forward:item"]["alerted"])

    def test_two_consecutive_inbox_errors_alert_once_and_reset_on_recovery(self):
        import subprocess
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_STATE_DIR": tmp,
                   "VIDEO_STUDIO_SELF_DEVICE": "here", "VIDEO_STUDIO_BUILD_SESSION": "here::build"}
            client = FakeClient()
            reconcile = lambda _now, _env: {"due": [], "films": [], "watch": []}
            err = subprocess.CalledProcessError(
                1, ["node"],
                stderr=(
                    "file:///Users/demo/Project%20ClaudeHome/skills/build-accept/scripts/inbox.mjs:68\n"
                    "  if (!Array.isArray(items)) throw new Error('排队快照格式错误');\n"
                    "                                   ^\n\n"
                    "Error: 排队快照格式错误 '/Users/demo/Project ClaudeHome/data.db'\n"
                    "    at snapshot (file:///Users/demo/Project%20ClaudeHome/skills/build-accept/scripts/inbox.mjs:68:36)\n"
                    "Node.js v24.13.0\n"
                ),
            )
            with patch.object(vs_tick, "inspect_inbox", side_effect=[err, err, err, "idle", err]):
                s1 = vs_tick.run_once(client=client, reconcile=reconcile, mode="ring", now=0, directory=root, env=env)
                self.assertIn("排队快照格式错误", s1["inbox_error"])
                self.assertNotIn("ClaudeHome", s1["inbox_error"])
                self.assertNotIn("fil<path>", s1["inbox_error"])
                self.assertEqual(client.dispatched_to(), [])
                s2 = vs_tick.run_once(client=client, reconcile=reconcile, mode="ring", now=300, directory=root, env=env)
                self.assertIn("排队快照格式错误", s2["inbox_error"])
                self.assertEqual(client.dispatched_to(), ["build"])
                self.assertIn("排队快照格式错误", client.calls[0][1]["message"])
                self.assertNotIn("ClaudeHome", client.calls[0][1]["message"])
                self.assertIn("第 2 轮", client.calls[0][1]["message"])
                vs_tick.run_once(client=client, reconcile=reconcile, mode="ring", now=600, directory=root, env=env)
                self.assertEqual(client.dispatched_to(), ["build"])
                s4 = vs_tick.run_once(client=client, reconcile=reconcile, mode="ring", now=900, directory=root, env=env)
                self.assertEqual(s4["inbox"], "idle")
                self.assertNotIn("inbox_error", s4)
                self.assertNotIn("inboxError", json.loads((root / "inbox.json").read_text()))
                vs_tick.run_once(client=client, reconcile=reconcile, mode="ring", now=1200, directory=root, env=env)
                self.assertEqual(json.loads((root / "inbox.json").read_text())["inboxError"]["count"], 1)
                self.assertEqual(client.dispatched_to(), ["build"])

    def test_sc2_return_to_lead_includes_guide_confirms_and_never_repeats(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_SELF_DEVICE": "here"}
            lead = dict(id="here::lead", online=True, producing=False, current_route=dict(model="b", harness="cc"))
            film = dict(ref="demo", lead="here::lead", candidates=[lead], makers=[], complete=True, director_session="maker")
            body = "《示例片》S03 首帧有一处手部不一致，请你看原图定：指尖是不是左手小指。"
            row = dict(id="ret-1", source="session", sender="here::lead", at=0, ref="demo", text=body)
            client = FakeClient()
            plan1 = vs_tick.inbox_step(root, dict(build="here::build", films=[film], queue=[row]), 100)
            self.assertEqual([a["op"] for a in plan1["actions"]], ["return"])
            outcome1 = vs_tick.dispatch_inbox_actions(client, plan1, {"ret-1": body}, root, env, "here::build")
            self.assertEqual(outcome1, "returned")
            self.assertEqual(client.dispatched_to(), ["lead"])
            msg = client.calls[0][1]["message"]
            self.assertIn("ret-1", msg)
            self.assertIn("video-qc-b", msg)
            self.assertIn("只问看得见的事实", msg)
            self.assertIn("事实支持旁读的，主控不能推翻", msg)
            self.assertIn("不用「三份取两份一致」", msg)
            self.assertIn("正常大小看", msg)
            self.assertIn("裁定文件", msg)
            self.assertIn("撤回", msg)
            self.assertIn("如果这条其实是要名额、改范围、放行或报故障，在首行写明后重发，不会再退", msg)
            # 按退回文案第 6 条在首行写明后重发，真实分类器与对账步骤均会留给 BUILD、不再退回
            import subprocess
            inbox_script = SKILL_ROOT.parent / "build-accept/scripts/inbox.mjs"
            for prefix in ("要名额", "改范围", "放行", "报故障"):
                resent = f"{prefix}：S03 首帧有一只手，请 BUILD 看原图定是不是小指。"
                out = subprocess.run(
                    ["node", str(inbox_script)],
                    input=json.dumps(dict(source="session", sender="here::lead", text=resent, films=[film])),
                    text=True, capture_output=True, check=True,
                )
                self.assertEqual(json.loads(out.stdout)["category"], "build", prefix)
                plan_resent = vs_tick.inbox_step(
                    root,
                    dict(build="here::build", films=[film],
                         queue=[dict(id=f"resent-{prefix}", source="session", sender="here::lead", at=120, ref="demo", text=resent)]),
                    150,
                )
                self.assertEqual(plan_resent["actions"], [], prefix)
            raw_state = (root / "inbox.json").read_text()
            self.assertNotIn("左手小指", raw_state)
            state = json.loads(raw_state)
            self.assertEqual(state["claims"]["return:ret-1"]["status"], "confirmed")
            # 同一条下一轮仍在队列时不再重复退
            for now in [200, 500, 900]:
                plan_next = vs_tick.inbox_step(root, dict(build="here::build", films=[film], queue=[row]), now)
                self.assertEqual(plan_next["actions"], [])
                vs_tick.dispatch_inbox_actions(client, plan_next, {"ret-1": body}, root, env, "here::build")
            self.assertEqual(client.dispatched_to(), ["lead"])

    def test_sc2_return_without_receipt_or_failed_stays_in_place_and_never_repeats(self):
        for err_code, expected_status in [("TIMEOUT", "unknown"), ("NOT_FOUND", "failed")]:
            with self.subTest(err_code=err_code), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_SELF_DEVICE": "here"}
                lead = dict(id="here::lead", online=True, producing=False, current_route=dict(model="b", harness="cc"))
                film = dict(ref="demo", lead="here::lead", candidates=[lead], makers=[], complete=True, director_session="maker")
                body = "S02 新首帧的手部旁读和我的核对表不一致，按规则报您定：左臂还是右臂？"
                row = dict(id="ret-miss", source="session", sender="here::lead", at=0, ref="demo", text=body)
                client = FakeClient({"lead": err_code})
                for now in [0, 300, 600, 900]:
                    plan = vs_tick.inbox_step(root, dict(build="here::build", films=[film], queue=[row]), now)
                    vs_tick.dispatch_inbox_actions(client, plan, {"ret-miss": body}, root, env, "here::build")
                # 只向主控退一次，没收到回执原消息留在原处并报 BUILD 一次，下轮绝不重退
                self.assertEqual(client.dispatched_to(), ["lead", "build"])
                state = json.loads((root / "inbox.json").read_text())
                self.assertEqual(state["claims"]["return:ret-miss"]["status"], expected_status)
                self.assertTrue(state["claims"]["return:ret-miss"]["alerted"])
                self.assertIn("return:ret-miss", state["last"]["blocked"])

    def test_sc3_full_pipeline_mixed_snapshot_routes_each_message_properly(self):
        import sqlite3, subprocess
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = SKILL_ROOT.parent / "build-accept/scripts/inbox.mjs"
            env = {**os.environ, "VIDEO_STUDIO_STATE_DIR": tmp, "VIDEO_STUDIO_FILMS_ROOT": tmp,
                   "VIDEO_STUDIO_SELF_DEVICE": "here", "CINDY_DB_PATH": str(root / "fixture.db")}
            film = root / "demo"
            film.mkdir()
            (film / "film.json").write_text(json.dumps(dict(status="active", codename="demo", director_session="old")))
            with sqlite3.connect(env["CINDY_DB_PATH"]) as db:
                db.executescript("""
                    CREATE TABLE sessions(id TEXT, title TEXT, model TEXT, agent_kind TEXT, status TEXT);
                    CREATE TABLE agent_input_queue_snapshots(session_id TEXT, payload TEXT);
                    INSERT INTO sessions VALUES
                        ('maker','制作','a','codex','active'),
                        ('lead','主控','b','cc','active');
                """)
                db.commit()
                reg = dict(
                    ref="demo",
                    lead=dict(ok=True, session_id="here::lead", producing=False,
                              current_route=dict(model="b", harness="cc")),
                    makers=[dict(ok=True, session_id="here::maker",
                                 current_route=dict(model="a", harness="codex"))],
                )
                subprocess.run(["node", str(script), "--register"], env=env, text=True,
                               input=json.dumps(reg), capture_output=True, check=True)
                queue = [
                    dict(
                        clientId="lead-sign",
                        origin=dict(kind="session", senderSessionId="here::lead"),
                        text="[视频] 需要你确认 demo 改范围\n送签文件：approvals/requests/scope-v2.json",
                        hostAcceptedAtMs=5000,
                    ),
                    dict(
                        clientId="lead-hand-drill",
                        origin=dict(kind="session", senderSessionId="here::lead"),
                        text="演练，不用判读：S99 首帧有一只手和旁读不一致，请你看原图定是不是左手。",
                        hostAcceptedAtMs=5001,
                    ),
                    dict(
                        clientId="lead-escape",
                        origin=dict(kind="session", senderSessionId="here::lead"),
                        text="S03 首帧有一只手，复看后仍说不清，且影响范围或名额，请你看原图定。",
                        hostAcceptedAtMs=5002,
                    ),
                    dict(
                        clientId="maker-qc",
                        origin=dict(kind="session", senderSessionId="here::maker"),
                        text="S04 逐镜判读结果，请核定",
                        hostAcceptedAtMs=5003,
                    ),
                    dict(clientId="user-1", text="用户原话", hostAcceptedAtMs=5004, userName="user"),
                ]
                db.execute("INSERT INTO agent_input_queue_snapshots VALUES('build',?)", (json.dumps(queue),))
                db.commit()
                client = FakeClient()
                outcome = vs_tick.inspect_inbox(client, root, "here::build", env, 100)
                self.assertEqual(outcome, "forwarded")
                # 主控收到退回（带演练前缀与收口办法）和制作方转发，制作方收到撤回通知；签字、例外和用户不动
                self.assertEqual(client.dispatched_to(), ["lead", "lead", "maker"])
                return_msg = next(p["message"] for _, p in client.calls
                                  if p.get("target_session_id") == "lead" and "lead-hand-drill" in p["message"])
                self.assertTrue(return_msg.startswith("演练，不用判读"))
                self.assertIn("video-qc-b", return_msg)
                self.assertIn("撤回", return_msg)
                forward_msg = next(p["message"] for _, p in client.calls
                                   if p.get("target_session_id") == "lead" and "maker-qc" in p["message"])
                self.assertIn("S04 逐镜判读结果", forward_msg)
                state = json.loads((root / "inbox.json").read_text())
                self.assertEqual(state["claims"]["return:lead-hand-drill"]["status"], "confirmed")
                self.assertEqual(state["claims"]["forward:maker-qc"]["status"], "confirmed")
                self.assertNotIn("return:lead-sign", state["claims"])
                self.assertNotIn("return:lead-escape", state["claims"])
                self.assertNotIn("return:user-1", state["claims"])
                self.assertNotIn("左手", (root / "inbox.json").read_text())
                # 下一轮幂等：不重退、不重转
                self.assertEqual(vs_tick.inspect_inbox(client, root, "here::build", env, 110), "idle")
                self.assertEqual(client.dispatched_to(), ["lead", "lead", "maker"])
            db.close()

    def test_sc2_return_never_targets_different_lead_when_ref_mismatches(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {**os.environ, "APPROVE_EXEC_STATE_DIR": tmp, "VIDEO_STUDIO_SELF_DEVICE": "here"}
            lead_a = dict(id="here::lead-a", online=True, producing=False, current_route=dict(model="b", harness="cc"))
            lead_b = dict(id="here::shared", online=True, producing=False, current_route=dict(model="b", harness="cc"))
            maker_a = dict(id="here::shared", current_route=dict(model="a", harness="codex"))
            films = [
                dict(ref="film-a", lead="here::lead-a", candidates=[lead_a], makers=[maker_a], complete=True),
                dict(ref="film-b", lead="here::shared", candidates=[lead_b], makers=[], complete=True),
            ]
            body = "film-b S06 首帧有一只手和旁读不一致，请你看原图定是不是左手。"
            # 即使上游传入了错片 ref=film-a，也绝不退给 lead-a，只退给原发送主控 shared
            row = dict(id="ret-cross", source="session", sender="here::shared", at=0, ref="film-a", text=body)
            client = FakeClient()
            plan = vs_tick.inbox_step(root, dict(build="here::build", films=films, queue=[row]), 100)
            self.assertEqual(len(plan["actions"]), 1)
            self.assertEqual(plan["actions"][0]["op"], "return")
            self.assertEqual(plan["actions"][0]["target"], "here::shared")
            self.assertEqual(plan["actions"][0]["ref"], "film-b")
            outcome = vs_tick.dispatch_inbox_actions(client, plan, {"ret-cross": body}, root, env, "here::build")
            self.assertEqual(outcome, "returned")
            self.assertEqual(client.dispatched_to(), ["shared"])


if __name__ == "__main__":
    unittest.main()
