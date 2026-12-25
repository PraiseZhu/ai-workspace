"""两条巡检线共用相同的时钟、宿主回执与落盘判据。"""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

SKILLS = Path(__file__).resolve().parents[2]


def load_tick(skill, script):
    spec = importlib.util.spec_from_file_location(skill, SKILLS / skill / "scripts" / script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class HealthMatrix:
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.path = self.directory / "session-health.json"
        self.client = Mock()
        self.client.call.return_value = dict(target_session_id="probe")
        self.job = dict(address="s", device="here", role="lead", build="away::build", ref="a", expected=True)
        self.jobs = [self.job]
        self.digest = dict(ok=True, phase="idle", queued_count=0, queue_paused=False, session_id="s")

    def state(self):
        return json.loads(self.path.read_text())["s"]

    def watch(self, now, fixer=None):
        return self.tick.watch_sessions(self.client, self.jobs, self.directory, now, "here", fixer)

    def reply(self, batch, now, **answer):
        return self.tick.health_reply(self.directory, batch, {"s": answer or self.digest}, now)

    def assert_new(self, payload, title):
        self.assertIs(payload["silent"], True)
        self.assertEqual(payload["title"], title)
        self.assertNotIn("target_session_id", payload)
        self.assertNotIn("idempotency_key", payload)

    def test_dispatch_required_for_heavy_actions(self):
        for phase in ("usage-limit", "errored"):
            for extra in ({}, {"dispatched": False}, {"dispatched": "true"}):
                self.jobs = [dict(self.job, dispatched=True), dict(self.job, ref="b", **extra)]
                self.path.write_text("{}")
                self.assertEqual(self.watch(0), 1)
                state = self.state()
                self.assertIs(state["job"]["dispatched"], False)
                state["attempts"] = 2
                self.path.write_text(json.dumps({"s": state}))
                digest = dict(self.digest, phase=phase, suggested_route=phase == "usage-limit")
                self.assertEqual(self.reply(state["batch"], 1, **digest), [])
                self.assertIn("缺少明确派单记录", self.state()["alert"])
                self.assertTrue(self.state()["reported"])
                self.assertNotIn("pending", self.state())

    def test_probe_missing_dispatch_reported_once(self):
        self.job.update(dispatched=True, role="owner")
        for phase, action in (("errored", "replace"), ("usage-limit", "switch")):
            self.path.write_text("{}")
            digest = dict(self.digest, phase=phase, suggested_route=True)
            self.watch(0)
            state = self.state()
            self.path.write_text(json.dumps({"s": dict(state, attempts=2)}))
            batch = state["batch"]
            self.assertEqual([p["action"] for p in self.reply(batch, 1, **digest)], [action])
            self.reply(batch, 2, ack=action, ok=False, reason="missing_dispatch_record")
            self.assertIn("缺少明确派单记录", self.state()["alert"])
            self.assertFalse(self.state().get("blocked"))
            self.assertEqual(self.watch(300), 1)
            self.assertEqual(self.reply(self.state()["batch"], 301, **digest), [])
            self.assertNotIn("alert", self.state())
            self.assertNotIn("pending", self.state())

    def probe(self, n):
        now = n * 300
        self.assertEqual(self.watch(now), 1)
        batch = self.state()["batch"]
        self.assertEqual([p["action"] for p in self.reply(batch, now + 1)], ["resume"])
        return batch

    def skip(self, n, reason):
        self.reply(self.probe(n), n * 300 + 2, ack="resume", status="skipped", reason=reason)
        self.assertFalse(self.state().get("blocked"))
        return self.state()

    def test_unexpected_skips_once_per_progress(self):
        reasons = ["creator_unverified", "session_origin_unverified",
                   "dispatch_origin_uncertain", "session_origin_uncertain"]
        for n, reason in enumerate(reasons):
            state = self.skip(n, reason)
            self.assertEqual(state["unexpectedSkips"], n + 1)
            self.assertEqual("alert" in state, n == 1)
            if n == 1:
                self.assertIn("resume", state["alert"])
                self.assertIn(reason, state["alert"])
        self.job["progress"] = "next"
        first = self.skip(4, None)
        self.assertEqual(first["unexpectedSkips"], 1)
        self.assertFalse(first["unexpectedSkipAlerted"])
        self.assertIn("alert", self.skip(5, {}))
        self.reply(self.probe(6), 1802, ack="resume", ok=True)
        self.assertEqual(self.state()["unexpectedSkips"], 0)
        self.assertFalse(self.state()["unexpectedSkipAlerted"])

    def test_expected_skips_interrupt_sequence(self):
        n = 0
        for code, label in (("running", "在跑"), ("queued", "有排队"), ("waiting_user", "等人"),
                            ("concluded", "已收尾"), ("archived_or_closed", "已归档或关单"),
                            ("state_changed", "状态刚变")):
            self.assertEqual(self.skip(n, "")["unexpectedSkips"], 1)
            for reason in (" " + code.upper() + " ", label, code):
                n += 1
                state = self.skip(n, reason)
                self.assertEqual(state["unexpectedSkips"], 0)
                self.assertNotIn("alert", state)
            n += 1

    def test_archived_resume_after_skips(self):
        # #441：摘要只有 finished，连续三轮跳过，第四轮宿主拒绝续跑。
        self.digest["phase"] = "finished"
        for n in range(3):
            self.skip(n, "archived_or_closed")
        self.reply(self.probe(3), 902, ack="resume", ok=False, code="ARCHIVED", reason="目标会话已归档")
        self.assertTrue({"pending", "blocked", "alert"}.isdisjoint(self.state()))
        row = json.loads((self.directory / "due-log.jsonl").read_text().splitlines()[-1])
        self.assertEqual((row["outcome"], row["code"], row["reason"]), ("archived", "ARCHIVED", "目标会话已归档"))
        self.assertEqual(self.watch(1200), 0)
        self.job["progress"] = "new"
        self.probe(5)

    def test_resume_refusal(self):
        for closed, error in [
            (True, dict(code="NOT_FOUND")), (True, dict(code="DELETED")),
            (True, dict(reason="会话不存在")), (True, dict(reason="Session has been deleted")),
            (True, dict(reason="目标会话已被删除")), (True, dict(reason="Session not found")),
            (False, {}), (False, dict(code="NETWORK_ERROR", reason="host not found")),
            (False, dict(code="PERMISSION_DENIED", reason="无权访问已归档会话")),
            (False, dict(code="FORBIDDEN", reason="会话不存在")),
            (True, dict(reason="目标会话已归档，无法发送消息")),
            (False, dict(reason="路由不存在")), (False, dict(reason="session is not archived")),
        ]:
            with self.subTest(error=error):
                self.path.write_text(json.dumps({"s": dict(job=self.job, batch="b", pending="resume")}))
                self.reply("b", 1, ack="resume", ok=False, **error)
                self.assertEqual(bool(self.state().get("blocked")), not closed)
                self.assertEqual("alert" in self.state(), not closed)
                self.assertEqual(bool(self.state().get("resumeClosed")), closed)

    def test_probe_and_window(self):
        self.assertEqual(self.watch(0), 1)
        self.assert_new(self.client.call.call_args.args[1], "对账会话状态检查")
        message = self.client.call.call_args.args[1]["message"]
        example = message.split("裸 ok:false。例 ")[1].split("。缺失")[0]
        self.assertEqual(json.loads(example)["会话号"]["code"], "ARCHIVED")
        self.assertIn("发 resume 前不再查", message)
        for field in ("list_sessions", "include_deleted", "archived", "deleted", '"code"', '"reason"'):
            self.assertIn(field, message)
        self.assertIn("missing_dispatch_record", message)
        self.assertNotIn("用户自开", message)
        self.assertNotIn("或无法确定", message)
        first = self.state()
        self.assertTrue(first["batch"] and first["awaiting"])
        self.assertEqual(first["at"], 0)
        for now in (150, 180, 239):
            self.assertEqual(self.watch(now), 0)
            self.assertEqual(self.state(), first)
        self.client.call.assert_called_once()

    def test_finished_once_per_progress(self):
        self.job["progress"] = ["start"]
        self.digest.pop("queue_paused")
        for n, phase in enumerate(("finished", "running", "finished", "finished", "completed", "finished")):
            if n == 5:
                self.job["progress"] = ["next"]
            now = n * 600
            self.assertEqual(self.watch(now), 1)
            message = self.client.call.call_args.args[1]["message"]
            for phrase in ("concluded", "last_assistant_line", "【已收尾】", "phase=finished",
                           "用户本人按停", "审查员、测试员或自动检查", "不重复派", "不重新提交"):
                self.assertIn(phrase, message)
            batch = self.state()["batch"]
            actions = self.reply(batch, now + 1, **dict(self.digest, phase=phase))
            if n in (0, 5):
                self.assertEqual([a["action"] for a in actions], ["resume"])
                self.reply(batch, now + 2, ack="resume", ok=True)
            else:
                self.assertEqual(actions, [])
            self.assertTrue(self.state()["idleSent"])

    def test_ack_after_next_tick(self):
        self.watch(0)
        batch = self.state()["batch"]
        self.watch(180)
        self.assertEqual([p["action"] for p in self.reply(batch, 190)], ["resume"])
        pending = self.state()
        self.assertNotIn("awaiting", pending)
        self.assertEqual(pending["pending"], "resume")
        self.assertEqual(self.watch(299), 0)
        self.assertEqual(self.state(), pending)
        self.reply(batch, 299, ack="resume", ok=True)
        self.assertTrue(self.state()["idleSent"])
        self.assertNotIn("pending", self.state())

    def test_timeout_and_late_digest(self):
        self.watch(0)
        for count in (1, 2, 3):
            batch = self.state()["batch"]
            now = count * 240
            self.assertEqual(self.watch(now), 1)
            fresh = self.state()
            self.assertNotEqual(fresh["batch"], batch)
            self.assertTrue(fresh["awaiting"])
            self.assertEqual((fresh["at"], fresh["misses"]), (now, count))
            self.assertEqual(self.reply(batch, now+1), [])
            self.assertEqual(self.state(), fresh)
            self.assertEqual(self.client.call.call_count, count + 1 + (count == 3))
        self.assert_new(self.client.call.call_args_list[-2].args[1], self.title)
        self.assertEqual(self.reply(fresh["batch"], now+300), [])
        self.assertEqual(self.state(), fresh)

    def test_delivery_identity(self):
        valid = self.tick.valid_delivery
        self.assertTrue(valid(dict(target_session_id=None, session_id="s1")))
        self.assertFalse(valid(dict(target_session_id=None, session_id="s1"), "s1"))
        self.assertTrue(valid(dict(target_session_id="t1", session_id=None), "t1"))
        self.assertTrue(valid(dict(target_session_id="t1", session_id=None)))
        self.assertFalse(valid(dict(target_session_id="", session_id="s1")))
        self.assertFalse(valid(dict(target_session_id="t1", session_id="")))
        self.assertFalse(valid(dict(target_session_id="t1", session_id="s1"), "t1"))
        self.assertTrue(valid(dict(session_id="new")))
        self.assertTrue(valid(dict(target_session_id="new")))
        self.assertTrue(valid(dict(target_session_id="fix", session_id="fix"), "fix"))
        self.assertFalse(valid(dict(session_id="fix"), "fix"))
        self.assertFalse(valid(dict(target_session_id="other"), "fix"))
        self.assertFalse(valid(dict(target_session_id="new", session_id="other")))
        for bad in (" ", 1, None):
            self.assertFalse(valid(dict(session_id=bad)))

    def seed_alert(self):
        self.jobs = []
        item = dict(job=self.job, batch="b", at=0, alert="fault", pending="resume", alertKey="old")
        self.path.write_text(json.dumps({"s": item}))
        return item

    def test_unconfirmed_then_success(self):
        item = self.seed_alert()
        for failure in (dict(ok=False, target_session_id="fix"), dict(code="DELIVERY_UNKNOWN"),
                        dict(error="failed", target_session_id="fix"), TimeoutError(),
                        json.JSONDecodeError("bad", "{", 0), None):
            with self.subTest(failure=failure):
                self.seed_alert()
                self.client.call.side_effect = [failure]
                self.watch(1, "fix")
                self.assertEqual(self.state(), item)
        self.client.call.side_effect = [dict(target_session_id="fix")]
        self.watch(2, "fix")
        self.assertNotIn("alert", self.state())
        self.assertNotIn("alertKey", self.state())
        self.assertEqual(self.state()["pending"], "resume")
        for call in self.client.call.call_args_list:
            self.assertEqual(call.args[1]["idempotency_key"], "health-old")

    def test_fixer_unavailable(self):
        for code in ("ARCHIVED", "DELETED", "NOT_FOUND", "AGENT_NOT_READY"):
            error = RuntimeError("failed")
            error.code = code
            for failure in (dict(ok=False, code=code), error):
                with self.subTest(code=code, failure=failure):
                    item = self.seed_alert()
                    self.client.reset_mock()
                    self.client.call.side_effect = [failure, TimeoutError()]
                    self.watch(1, "fix")
                    self.assertEqual(self.state(), item)
                    self.assertEqual(self.client.call.call_count, 2)
                    first, second = [c.args[1] for c in self.client.call.call_args_list]
                    self.assertEqual(first["target_session_id"], "fix")
                    self.assert_new(second, self.title)
                    self.assertIn("away::build", second["message"])
                    self.client.call.side_effect = [failure, dict(session_id="new")]
                    self.watch(2, "fix")
                    self.assertNotIn("alert", self.state())

    def test_secondary_progress(self):
        other = dict(self.job, ref="z", expected=False, context="before")
        self.jobs.append(other)
        for now, change in [(0, {}), (180, dict(context="after")), (360, dict(expected=True))]:
            other.update(change)
            self.watch(now)
            batch = self.state()["batch"]
            self.assertNotIn("idleSent", self.state())
            self.assertEqual(self.reply(batch, now+1)[0]["action"], "resume")
            self.reply(batch, now+2, ack="resume", ok=True)
            self.assertTrue(self.state()["idleSent"])
        self.watch(540)
        self.assertTrue(self.state()["idleSent"])


class ApproveHealth(unittest.TestCase):
    tick = load_tick("approve-exec", "reconcile-tick.py")

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.client = Mock()

    def test_run_once_never_creates_check_session_and_watch_sessions_removed(self):
        # SC1：reconcile-tick.py 不再包含 watch_sessions/health_reply，任何一轮对账都不新建「对账会话状态检查」。
        self.assertFalse(hasattr(self.tick, "watch_sessions"))
        self.assertFalse(hasattr(self.tick, "health_reply"))

        dev_self = "a" * 64
        dev_other = "b" * 64
        watch_jobs = [
            dict(address=f"{dev_self}::lead-1", role="lead", build=f"{dev_other}::build-1",
                 ref="org/app#1", expected=True, queue_watch=True, progress=["p1"]),
            dict(address=f"{dev_self}::owner-1", role="owner", build=f"{dev_other}::build-1",
                 ref="org/app#2", expected=False, progress=["p2"]),
        ]
        reconcile_data = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session=f"{dev_self}::lead-1",
                acceptor_session=f"{dev_other}::build-1",
                children=[dict(ref="org/app#2", session=f"{dev_self}::owner-1")],
                due=[],
                watch=watch_jobs,
            )],
        )
        local_vals = {
            "session_ids": {"independent_lead": "solo-lead", "build": "build-1"},
            "device_ids": {"m3max": dev_self, "m4-pro": dev_other},
        }
        with unittest.mock.patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": dev_self,
            "APPROVE_EXEC_FIXER_SESSION": "",
        }), unittest.mock.patch.object(self.tick, "_load_local_values", return_value=local_vals):
            summary = self.tick.run_once(
                client=self.client, reconcile=lambda: reconcile_data,
                mode="ring", now=1000, directory=self.directory,
            )
        self.assertNotIn("watch", summary)
        self.client.call.assert_not_called()

        # 有到期动作时照常叫醒已有会话，但不新建任何「对账会话状态检查」。
        reconcile_due = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session=f"{dev_self}::lead-1",
                acceptor_session=f"{dev_other}::build-1",
                children=[dict(ref="org/app#2", session=f"{dev_self}::owner-1")],
                due=[dict(key="org/app#2|wake_owner|ci", ref="org/app#2", action="wake_owner",
                          target="owner", reason="CI 失败")],
                watch=watch_jobs,
            )],
        )
        self.client.call.return_value = dict(target_session_id="owner-1", wake_kind="resumed")
        with unittest.mock.patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": dev_self,
            "APPROVE_EXEC_FIXER_SESSION": "",
        }), unittest.mock.patch.object(self.tick, "_load_local_values", return_value=local_vals):
            summary_due = self.tick.run_once(
                client=self.client, reconcile=lambda: reconcile_due,
                mode="ring", now=1300, directory=self.directory,
            )
        self.assertEqual(summary_due["rung"], 1)
        self.assertNotIn("watch", summary_due)
        self.client.call.assert_called_once()
        self.assertEqual(self.client.call.call_args.args[1]["target_session_id"], "owner-1")
        self.assertNotEqual(self.client.call.call_args.args[1].get("title"), "对账会话状态检查")

    def test_rate_limited_script_protocol_preserves_deadline(self):
        # 保留 #639：脚本协议帧透传 retryAfterSeconds，且跨轮限额等待（含工具层 data.retry_after_seconds）不泄露正文。
        from io import StringIO
        from cindy_script import DuplexClient, PROTOCOL

        self.assertEqual(self.tick.probe_code({"errorCode": "RATE_LIMITED"}), "RATE_LIMITED")

        frames = [
            dict(type="start", context={}),
            dict(type="call_result", id="py-1", ok=False,
                 error=dict(code="RATE_LIMITED", message="private-text", retryAfterSeconds=30)),
            dict(type="call_result", id="py-2", ok=True, result=dict(session_id="fixer-1")),
        ]
        reader = StringIO("".join(json.dumps(dict(frame, protocol=PROTOCOL)) + "\n" for frame in frames))
        client = DuplexClient(reader, StringIO())

        self.assertEqual(
            self.tick.dispatch_new_fixer(client, self.tick.CreationWindow(self.directory, 0), "m", title="t"),
            (None, "RATE_LIMITED"),
        )
        self.assertEqual(
            self.tick.dispatch_new_fixer(client, self.tick.CreationWindow(self.directory, 29), "m", title="t"),
            (None, "RATE_LIMITED"),
        )
        self.assertEqual(
            self.tick.dispatch_new_fixer(client, self.tick.CreationWindow(self.directory, 30), "m", title="t"),
            ("fixer-1", None),
        )
        self.assertNotIn("private-text", (self.directory / "due-log.jsonl").read_text(encoding="utf-8"))

        # 工具层 data.retry_after_seconds=2162 跨 3 轮连续限额与到点恢复（原 #639 SC1/SC5 样本）。
        sub_dir = self.directory / "multi-tick"
        mock_client = Mock()
        mock_client.call.return_value = dict(
            errorCode="RATE_LIMITED", error="private-text",
            data=dict(breaker_reason="caller_hourly_limit", retry_after_seconds=2162),
        )
        for n in range(3):
            self.assertEqual(
                self.tick.dispatch_new_fixer(mock_client, self.tick.CreationWindow(sub_dir, n * 2162), "m", title="t"),
                (None, "RATE_LIMITED"),
            )
            self.assertEqual(mock_client.call.call_count, n + 1)
        self.assertEqual(
            self.tick.dispatch_new_fixer(mock_client, self.tick.CreationWindow(sub_dir, 6485), "m", title="t"),
            (None, "RATE_LIMITED"),
        )
        self.assertEqual(mock_client.call.call_count, 3)
        raw_log = (sub_dir / "due-log.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("private-text", raw_log)
        rows = [json.loads(line) for line in raw_log.splitlines()]
        self.assertEqual([r["outcome"] for r in rows], ["等待额度"] * 4)
        self.assertEqual([r["retry_at"] for r in rows], [2162, 4324, 6486, 6486])
        mock_client.call.return_value = dict(session_id="fixer-recovered")
        self.assertEqual(
            self.tick.dispatch_new_fixer(mock_client, self.tick.CreationWindow(sub_dir, 6486), "m", title="t"),
            ("fixer-recovered", None),
        )
        self.assertEqual(mock_client.call.call_count, 4)

    def test_corrupt_window_keeps_direct_delivery_and_recovers(self):
        # 保留 #639：损坏的 create-window.json 不中断定向投递、不泄露损坏正文，150 秒后恢复新建。
        (self.directory / "create-window.json").write_text("private-text", encoding="utf-8")
        win0 = self.tick.CreationWindow(self.directory, 0)
        self.client.call.return_value = dict(target_session_id="lead-1", wake_kind="resumed")
        self.assertIsNone(self.tick.dispatch(self.client, "lead-1", "hi"))
        self.assertEqual(self.client.call.call_count, 1)
        self.assertEqual(
            self.tick.dispatch_new_fixer(self.client, win0, "m", title="t"),
            (None, "RATE_LIMITED"),
        )
        self.assertEqual(self.client.call.call_count, 1)
        self.assertNotIn("private-text", (self.directory / "due-log.jsonl").read_text(encoding="utf-8"))
        self.client.call.return_value = dict(session_id="fixer-2")
        self.assertEqual(
            self.tick.dispatch_new_fixer(self.client, self.tick.CreationWindow(self.directory, 150), "m", title="t"),
            ("fixer-2", None),
        )

    def test_contradictory_creation_is_uncertain(self):
        # 保留 #639：带 session_id 的 RATE_LIMITED 矛盾回执归为 BAD_RECEIPT，不写入等待额度窗口。
        receipt = dict(errorCode="RATE_LIMITED", session_id="maybe")
        self.assertEqual(self.tick.probe_code(receipt), "BAD_RECEIPT")
        self.client.call.return_value = receipt
        created, err = self.tick.dispatch_new_fixer(
            self.client, self.tick.CreationWindow(self.directory, 0), "m", title="t",
        )
        self.assertEqual((created, err), (None, "BAD_RECEIPT"))
        self.assertFalse((self.directory / "create-window.json").exists())

    def test_rate_limited_forward_does_not_block_existing_sessions(self):
        # 保留 #639：跨机转报新建修复员收到 caller_daily_limit(72357s) 时，不阻塞对已有会话的定向投递，到点恢复转发。
        owner_action = dict(key="org/app#2|wake_owner|ci", ref="org/app#2", action="wake_owner",
                            target="owner", reason="CI 失败")
        lead_action = dict(key="org/app#3|wake_lead|verdict", ref="org/app#3", action="wake_lead",
                           target="lead", reason="待验收")
        run_forward = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session="away::lead-remote",
                acceptor_session="away::build-remote",
                children=[dict(ref="org/app#2", session="here::owner-dead")],
                due=[owner_action],
            )],
        )
        run_existing = dict(
            ok=True,
            runs=[dict(
                root="org/app#10",
                lead_session="here::lead-local",
                acceptor_session="here::build-local",
                children=[],
                due=[lead_action],
            )],
        )

        def call_at_0(method, params):
            if params.get("target_session_id") == "owner-dead":
                return dict(ok=False, code="NOT_FOUND")
            return dict(errorCode="RATE_LIMITED",
                        data=dict(breaker_reason="caller_daily_limit", retry_after_seconds=72357))

        self.client.call.side_effect = call_at_0
        with unittest.mock.patch.dict("os.environ", {
            "APPROVE_EXEC_SELF_DEVICE": "here",
            "APPROVE_EXEC_FIXER_SESSION": "",
        }):
            s0 = self.tick.run_once(
                client=self.client, reconcile=lambda: run_forward,
                mode="ring", now=0, directory=self.directory,
            )
            self.assertEqual(s0["rung"], 0)
            self.assertEqual(self.client.call.call_count, 2)

            # 等待窗口内，已有本地会话定向投递照常送达。
            self.client.call.side_effect = None
            self.client.call.return_value = dict(target_session_id="lead-local", wake_kind="resumed")
            s300 = self.tick.run_once(
                client=self.client, reconcile=lambda: run_existing,
                mode="ring", now=300, directory=self.directory,
            )
            self.assertEqual(s300["rung"], 1)
            self.assertEqual(self.client.call.call_count, 3)

            # 到点 72357s 恢复新建转发修复员。
            def call_at_recover(method, params):
                if params.get("target_session_id") == "owner-dead":
                    return dict(ok=False, code="NOT_FOUND")
                return dict(session_id="fixer-recovered", wake_kind="created")

            self.client.call.side_effect = call_at_recover
            s_ok = self.tick.run_once(
                client=self.client, reconcile=lambda: run_forward,
                mode="ring", now=72357, directory=self.directory,
            )
            self.assertEqual(s_ok["rung"], 1)

    def test_rate_limited_fixer_keeps_pending_and_does_not_escalate(self):
        action = dict(key="a", ref="org/app#2", action="wake_lead", target="lead", reason="test")
        run = dict(root="org/app#1", lead_session="here::lead", acceptor_session="here::build",
                   children=[], due=[action])
        def ring(now):
            with unittest.mock.patch.dict("os.environ", {"APPROVE_EXEC_SELF_DEVICE": "here",
                    "APPROVE_EXEC_FIXER_SESSION": ""}), unittest.mock.patch.object(self.tick, "_load_local_values", return_value={}):
                return self.tick.run_once(client=self.client, reconcile=lambda: dict(ok=True, runs=[run]),
                                          mode="ring", directory=self.directory, now=now)
        self.client.call.return_value = dict(target_session_id="lead", wake_kind="resumed")
        self.assertEqual(ring(0)["rung"], 1)
        self.client.call.return_value = dict(errorCode="RATE_LIMITED",
            breakerRejection=dict(reason="caller_hourly_limit"), retryAfterSeconds=600)
        for n in (1200, 1800, 2400):
            self.assertEqual(ring(n)["escalated_upper"], 0)
        self.assertEqual(ring(2999)["escalated_upper"], 0)
        self.assertEqual(self.client.call.call_count, 4)
        for call in self.client.call.call_args_list[1:]:
            self.assertNotIn("target_session_id", call.args[1])
        rows = [json.loads(line) for line in (self.directory / "due-log.jsonl").read_text().splitlines()]
        self.assertEqual([r["outcome"] for r in rows[1:]], ["等待额度"] * 4)
        self.assertEqual([r["retry_at"] for r in rows[1:]], [1800, 2400, 3000, 3000])
        self.client.call.return_value = dict(session_id="fixer")
        self.assertEqual(ring(3000)["escalated_fixer"], 1)
        self.assertEqual(self.client.call.call_count, 5)

    def test_build_report_failure_three_rounds_pending_fail_once_and_flush_on_recovery(self):
        # SC3：同一 alertKey 第 1、2 轮失败只写带 exc.code 的 due-log；第 3 轮落待送达记录并按失败结束一次；
        # 第 4 轮起不再按失败结束；BUILD 可达的第一轮先补发待送达记录并删除。
        from io import StringIO
        from cindy_script import RpcError

        action = dict(key="org/app#2|wake_lead|stuck", ref="org/app#2", action="wake_lead",
                      target="lead", reason="lead 没回应")
        run_data = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session="here::lead-1",
                acceptor_session="here::build-1",
                children=[],
                due=[action],
            )],
        )
        orig_run_once = self.tick.run_once

        def run_main_tick(now, handler, *, mode="ring"):
            client = Mock()
            def fake_call(method, params):
                if method == "host.capabilities":
                    return {"granted": ["sessions.dispatch"]}
                return handler(method, params)
            client.call.side_effect = fake_call
            stderr = StringIO()
            exited = None
            with unittest.mock.patch.dict("os.environ", {
                "CINDY_SCRIPT_PROTOCOL": "1",
                "APPROVE_EXEC_TICK_MODE": mode,
                "APPROVE_EXEC_SELF_DEVICE": "here",
                "APPROVE_EXEC_FIXER_SESSION": "",
                "APPROVE_EXEC_STATE_DIR": str(self.directory),
            }), unittest.mock.patch("cindy_script.DuplexClient", return_value=client), \
                unittest.mock.patch.object(
                    self.tick, "run_once",
                    side_effect=lambda **kw: orig_run_once(reconcile=lambda: run_data, **kw),
                ), \
                unittest.mock.patch.object(self.tick.time, "time", return_value=now), \
                unittest.mock.patch("sys.stderr", stderr):
                try:
                    self.tick.main()
                except SystemExit as exc:
                    exited = exc.code
            client.emit_complete.assert_called_once()
            summary = json.loads(client.emit_complete.call_args.args[0])
            dispatch_calls = [c.args[1] for c in client.call.call_args_list if c.args[0] == "sessions.dispatch"]
            return exited, summary, stderr.getvalue(), dispatch_calls

        # t = 0: 叫醒 lead；t = 20m: 派修复员疏通（走完 level 0 -> 1）
        exited, _, _, _ = run_main_tick(0, lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        self.assertIsNone(exited)
        exited, _, _, _ = run_main_tick(20 * 60, lambda m, p: {"session_id": "fixer-1", "wake_kind": "created"})
        self.assertIsNone(exited)

        to_build_dir = self.directory / "to-build"
        # 放一条模拟 to-build.mjs 的 30 分钟去重文件，验证补发流程绝不误删它。
        dedup_file = to_build_dir / ("a" * 64 + ".json")
        dedup_file.parent.mkdir(parents=True, exist_ok=True)
        dedup_file.write_text(json.dumps({"at": 123456}), encoding="utf-8")

        def fail_build(method, params):
            raise RpcError("HOST_NOT_READY", "raw-secret-host-message")

        # 第 1、2 轮往 BUILD 上报失败：只写带 exc.code 的 due-log，不落待送达，不按失败结束。
        for idx, t in enumerate((40 * 60, 45 * 60), start=1):
            exited, summary, err_out, calls = run_main_tick(t, fail_build)
            self.assertIsNone(exited)
            self.assertEqual(summary.get("build_alert_failed", []), [])
            self.assertEqual(list(to_build_dir.glob("pending-*.json")), [])
            self.assertEqual(err_out, "")
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["target_session_id"], "build-1")

        # 第 3 轮往 BUILD 上报失败：落待送达记录，并在写完状态与 emit_complete 后按失败结束一次。
        exited, summary, err_out, calls = run_main_tick(50 * 60, fail_build)
        self.assertEqual(exited, 1)
        self.assertEqual(len(summary.get("build_alert_failed", [])), 1)
        self.assertEqual(summary["build_alert_failed"][0]["error"], "HOST_NOT_READY")
        self.assertEqual(summary["build_alert_failed"][0]["consecutive_failures"], 3)
        pending_files = list(to_build_dir.glob("pending-*.json"))
        self.assertEqual(len(pending_files), 1)
        pending = json.loads(pending_files[0].read_text(encoding="utf-8"))
        self.assertEqual(pending["error"], "HOST_NOT_READY")
        self.assertEqual(pending["consecutive_failures"], 3)
        self.assertEqual(pending["target_session"], "build-1")
        self.assertEqual(pending["status"], "pending")
        self.assertIn("[批准执行] 事故或卡住", pending["message"])
        self.assertIn("HOST_NOT_READY", err_out)
        self.assertNotIn("raw-secret-host-message", err_out)
        self.assertNotIn("raw-secret-host-message", pending_files[0].read_text(encoding="utf-8"))

        # 第 4 轮 BUILD 仍不可达：只由补发分支尝试 1 次，不再按失败结束，待送达记录保留。
        exited, summary, err_out, calls = run_main_tick(55 * 60, fail_build)
        self.assertIsNone(exited)
        self.assertEqual(summary.get("build_alert_failed", []), [])
        self.assertEqual(err_out, "")
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(list(to_build_dir.glob("pending-*.json"))), 1)

        # record 模式不补发也不删除待送达记录。
        exited, _, _, calls = run_main_tick(56 * 60, lambda m, p: {"target_session_id": "build-1", "wake_kind": "resumed"}, mode="record")
        self.assertIsNone(exited)
        self.assertEqual(calls, [])
        self.assertEqual(len(list(to_build_dir.glob("pending-*.json"))), 1)

        # 第 5 轮 BUILD 恢复可达：先补发待送达记录并删除，不碰 to-build.mjs 的去重文件。
        exited, summary, err_out, calls = run_main_tick(
            60 * 60, lambda m, p: {"target_session_id": "build-1", "wake_kind": "resumed"},
        )
        self.assertIsNone(exited)
        self.assertEqual(summary["build_pending_flushed"], 1)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["target_session_id"], "build-1")
        self.assertIn("[批准执行] 事故或卡住", calls[0]["message"])
        self.assertEqual(list(to_build_dir.glob("pending-*.json")), [])
        self.assertTrue(dedup_file.exists())

        # 第 6 轮无待送达记录，不再重复补发。
        exited, summary, _, calls = run_main_tick(
            65 * 60, lambda m, p: {"target_session_id": "build-1", "wake_kind": "resumed"},
        )
        self.assertIsNone(exited)
        self.assertEqual(summary["build_pending_flushed"], 0)
        self.assertEqual(calls, [])

        raw_log = (self.directory / "due-log.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("raw-secret-host-message", raw_log)
        rows = [json.loads(line) for line in raw_log.splitlines()]
        fail_rows = [r for r in rows if r.get("error") == "HOST_NOT_READY"]
        self.assertEqual([r["consecutive_failures"] for r in fail_rows], [1, 2, 3, 4])
        self.assertTrue(any(r.get("outcome") == "BUILD 待送达已补发" for r in rows))

    def test_remote_build_report_failure_and_rate_limit_boundary(self):
        # 跨机 BUILD 上报经按需修复员连续 3 轮失败后落待送达并失败一次，限额等待不计失败，恢复后补发并删除。
        from cindy_script import RpcError

        action = dict(key="org/app#3|wake_lead|stuck", ref="org/app#3", action="wake_lead",
                      target="lead", reason="lead 没回应")
        run_data = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session="here::lead-1",
                acceptor_session="away::build-remote",
                children=[],
                due=[action],
            )],
        )

        def tick_at(now, side_effect):
            self.client.call.reset_mock()
            self.client.call.side_effect = side_effect
            with unittest.mock.patch.dict("os.environ", {
                "APPROVE_EXEC_SELF_DEVICE": "here",
                "APPROVE_EXEC_FIXER_SESSION": "",
            }):
                return self.tick.run_once(
                    client=self.client, reconcile=lambda: run_data,
                    mode="ring", now=now, directory=self.directory,
                )

        tick_at(0, lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        tick_at(20 * 60, lambda m, p: {"session_id": "fixer-1", "wake_kind": "created"})

        # RATE_LIMITED 等待额度不计入连续失败。
        s_rl = tick_at(40 * 60, lambda m, p: {"errorCode": "RATE_LIMITED", "retryAfterSeconds": 60})
        self.assertEqual(s_rl.get("build_alert_failed", []), [])
        self.assertEqual(list((self.directory / "to-build").glob("pending-*.json")) if (self.directory / "to-build").exists() else [], [])

        def fail_remote(m, p):
            raise RpcError("CREATE_FAILED", "secret-remote-error")

        for t in (41 * 60, 46 * 60):
            s = tick_at(t, fail_remote)
            self.assertEqual(s.get("build_alert_failed", []), [])
        s3 = tick_at(51 * 60, fail_remote)
        self.assertEqual(len(s3.get("build_alert_failed", [])), 1)
        self.assertEqual(s3["build_alert_failed"][0]["error"], "CREATE_FAILED")
        self.assertEqual(len(list((self.directory / "to-build").glob("pending-*.json"))), 1)

        s4 = tick_at(56 * 60, fail_remote)
        self.assertEqual(s4.get("build_alert_failed", []), [])

        s5 = tick_at(61 * 60, lambda m, p: {"session_id": "fixer-flush", "wake_kind": "created"})
        self.assertEqual(s5["build_pending_flushed"], 1)
        self.assertEqual(list((self.directory / "to-build").glob("pending-*.json")), [])
        self.assertNotIn("secret-remote-error", (self.directory / "due-log.jsonl").read_text(encoding="utf-8"))

    def test_non_consecutive_build_failures_reset_after_clean_reconcile(self):
        # P2-1：第 40、45 分钟失败 2 次，第 50 分钟总单成功对账且不再到期后计数清零；
        # 新一轮到期后的第 1 次失败必须从 1 计起，不能立刻落盘或失败退出。
        from cindy_script import RpcError

        action = dict(key="org/app#3|wake_lead|stuck", ref="org/app#3", action="wake_lead",
                      target="lead", reason="lead 没回应")

        def make_run(due_items):
            return dict(
                ok=True,
                runs=[dict(
                    root="org/app#1",
                    lead_session="here::lead-1",
                    acceptor_session="here::build-1",
                    children=[],
                    due=due_items,
                )],
            )

        def tick_at(now, due_items, side_effect):
            self.client.call.reset_mock()
            self.client.call.side_effect = side_effect
            with unittest.mock.patch.dict("os.environ", {
                "APPROVE_EXEC_SELF_DEVICE": "here",
                "APPROVE_EXEC_FIXER_SESSION": "",
            }):
                return self.tick.run_once(
                    client=self.client, reconcile=lambda: make_run(due_items),
                    mode="ring", now=now, directory=self.directory,
                )

        def fail_build(m, p):
            raise RpcError("HOST_NOT_READY", "host offline")

        tick_at(0, [action], lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        tick_at(20 * 60, [action], lambda m, p: {"session_id": "fixer-1", "wake_kind": "created"})
        self.assertEqual(tick_at(40 * 60, [action], fail_build)["build_alert_failed"], [])
        self.assertEqual(tick_at(45 * 60, [action], fail_build)["build_alert_failed"], [])
        # 第 50 分钟对账清空待办，未达阈值的旧失败计数随之清零。
        tick_at(50 * 60, [], lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        # 第 55 分钟重新到期、第 95 分钟首次上报 BUILD 失败：应从 1 重新计数。
        tick_at(55 * 60, [action], lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        tick_at(75 * 60, [action], lambda m, p: {"session_id": "fixer-2", "wake_kind": "created"})
        s95 = tick_at(95 * 60, [action], fail_build)
        self.assertEqual(s95["build_alert_failed"], [])
        to_build_dir = self.directory / "to-build"
        self.assertEqual(list(to_build_dir.glob("pending-*.json")) if to_build_dir.exists() else [], [])

    def test_pending_flush_deduplicates_same_round_after_doorbell_expiry_and_before_reconcile_error(self):
        # P2-2：24 小时门铃过期后，同一轮 BUILD 恢复时补发与正常升级不重复发送两次。
        # 且即使 reconcile() 抛错，BUILD 可达的第一轮也会先补发并删掉待送达记录。
        from cindy_script import RpcError

        action = dict(key="org/app#3|wake_lead|stuck", ref="org/app#3", action="wake_lead",
                      target="lead", reason="lead 没回应")
        run_data = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session="here::lead-1",
                acceptor_session="here::build-1",
                children=[],
                due=[action],
            )],
        )

        def tick_at(now, side_effect, reconcile_fn=None):
            calls = []

            def wrapped(method, params):
                calls.append((method, params))
                return side_effect(method, params)

            self.client.call.reset_mock()
            self.client.call.side_effect = wrapped
            with unittest.mock.patch.dict("os.environ", {
                "APPROVE_EXEC_SELF_DEVICE": "here",
                "APPROVE_EXEC_FIXER_SESSION": "",
            }):
                summary = self.tick.run_once(
                    client=self.client, reconcile=reconcile_fn or (lambda: run_data),
                    mode="ring", now=now, directory=self.directory,
                )
            return summary, calls

        def fail_build(m, p):
            if p.get("target_session_id") == "build-1":
                raise RpcError("HOST_NOT_READY", "offline")
            if "target_session_id" not in p:
                return {"session_id": "fixer-x", "wake_kind": "created"}
            return {"target_session_id": p.get("target_session_id"), "wake_kind": "resumed"}

        tick_at(0, fail_build)
        tick_at(20 * 60, fail_build)
        for t in (40 * 60, 45 * 60, 50 * 60):
            tick_at(t, fail_build)
        self.assertEqual(len(list((self.directory / "to-build").glob("pending-*.json"))), 1)

        # 24 小时后门铃过期，BUILD 在第 1440 分钟当轮即恢复：
        # 补发成功送达 1 次，原有唤醒（1440m）和修复员（1460m）节奏保持不变，第 1480 分钟不得再向 BUILD 重复上报。
        s_1440, calls_1440 = tick_at(
            1440 * 60,
            lambda m, p: {"target_session_id": p.get("target_session_id"), "wake_kind": "resumed"},
        )
        self.assertEqual(s_1440["build_pending_flushed"], 1)
        self.assertEqual(len([p for _, p in calls_1440 if p.get("target_session_id") == "build-1"]), 1)
        self.assertEqual(len([p for _, p in calls_1440 if p.get("target_session_id") == "lead-1"]), 1)
        self.assertEqual(list((self.directory / "to-build").glob("pending-*.json")), [])

        s_1460, calls_1460 = tick_at(
            1460 * 60,
            lambda m, p: {"session_id": "fixer-1460", "wake_kind": "created"}
            if "target_session_id" not in p
            else {"target_session_id": p.get("target_session_id"), "wake_kind": "resumed"},
        )
        self.assertEqual(s_1460["escalated_fixer"], 1)
        self.assertEqual([p for _, p in calls_1460 if p.get("target_session_id") == "build-1"], [])

        s_1480, calls_1480 = tick_at(
            1480 * 60,
            lambda m, p: {"target_session_id": p.get("target_session_id"), "wake_kind": "resumed"},
        )
        self.assertEqual([p for _, p in calls_1480 if p.get("target_session_id") == "build-1"], [])
        self.assertEqual(s_1480["escalated_upper"], 0)

        # 再造一轮持续不可达直到第 24h+40m 才恢复，验证同轮补发与正常升级亦不重发两次。
        sub_dir = self.directory / "same-round-1480"
        sub_dir.mkdir(parents=True, exist_ok=True)
        orig_dir = self.directory
        self.directory = sub_dir
        try:
            tick_at(0, fail_build)
            tick_at(20 * 60, fail_build)
            for t in (40 * 60, 45 * 60, 50 * 60):
                tick_at(t, fail_build)
            tick_at(1440 * 60, fail_build)
            tick_at(1460 * 60, fail_build)
            s_recover, calls = tick_at(
                1480 * 60,
                lambda m, p: {"target_session_id": p.get("target_session_id"), "wake_kind": "resumed"},
            )
            build_calls = [p for _, p in calls if p.get("target_session_id") == "build-1"]
            self.assertEqual(len(build_calls), 1)
            self.assertEqual(s_recover["build_pending_flushed"], 1)
            self.assertEqual(list((self.directory / "to-build").glob("pending-*.json")), [])
        finally:
            self.directory = orig_dir

        # 再构造一条待送达记录，reconcile() 抛错时仍应先补发并删掉记录。
        to_build_dir = self.directory / "to-build"
        to_build_dir.mkdir(parents=True, exist_ok=True)
        pending_file = to_build_dir / "pending-reconcile-err.json"
        pending_file.write_text(json.dumps({
            "alertKey": "ring|org/app#1|org/app#9|wake_lead|stuck",
            "at": 1500 * 60,
            "deliver_to": "here::build-1",
            "target_device": "here",
            "target_session": "build-1",
            "message": "[批准执行] 事故或卡住",
            "ref": "org/app#9",
            "root": "org/app#1",
            "error": "HOST_NOT_READY",
            "consecutive_failures": 3,
            "status": "pending",
        }), encoding="utf-8")

        def boom():
            raise RuntimeError("reconcile failed")

        with self.assertRaises(RuntimeError):
            tick_at(1505 * 60, lambda m, p: {"target_session_id": "build-1", "wake_kind": "resumed"}, reconcile_fn=boom)
        self.assertFalse(pending_file.exists())

    def test_corrupt_build_alert_state_and_corrupt_pending_file_recovery(self):
        # P2-3 & P2-4：状态字段损坏（count=null）不崩溃；已落 pending 后状态文件损坏不重复触发失败退出；
        # pending 文件损坏隔离后不静默丢弃仍到期的告警（恢复当轮立即送达，未恢复时重建 pending 且不重复失败退出）。
        from cindy_script import RpcError

        action = dict(key="org/app#3|wake_lead|stuck", ref="org/app#3", action="wake_lead",
                      target="lead", reason="lead 没回应")
        run_data = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session="here::lead-1",
                acceptor_session="here::build-1",
                children=[],
                due=[action],
            )],
        )

        def tick_at(now, side_effect):
            calls = []

            def wrapped(method, params):
                calls.append((method, params))
                return side_effect(method, params)

            self.client.call.reset_mock()
            self.client.call.side_effect = wrapped
            with unittest.mock.patch.dict("os.environ", {
                "APPROVE_EXEC_SELF_DEVICE": "here",
                "APPROVE_EXEC_FIXER_SESSION": "",
            }):
                summary = self.tick.run_once(
                    client=self.client, reconcile=lambda: run_data,
                    mode="ring", now=now, directory=self.directory,
                )
            return summary, calls

        def fail_build(m, p):
            raise RpcError("HOST_NOT_READY", "offline")

        tick_at(0, lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        tick_at(20 * 60, lambda m, p: {"session_id": "fixer-1", "wake_kind": "created"})
        tick_at(40 * 60, fail_build)
        tick_at(45 * 60, fail_build)

        # P2-3a：把 count 破坏为 null，下一轮不得抛 TypeError 崩溃。
        state_path = self.directory / "build-alert-state.json"
        raw_state = json.loads(state_path.read_text(encoding="utf-8"))
        alert_key = next(iter(raw_state))
        raw_state[alert_key]["count"] = None
        state_path.write_text(json.dumps(raw_state), encoding="utf-8")
        s_corrupt, _ = tick_at(50 * 60, fail_build)
        self.assertEqual(s_corrupt["build_alert_failed"], [])

        # 继续失败 2 轮触发第 3 轮落盘（1 -> 2 -> 3）。
        s_2, _ = tick_at(55 * 60, fail_build)
        self.assertEqual(s_2["build_alert_failed"], [])
        s_3, _ = tick_at(60 * 60, fail_build)
        self.assertEqual(len(s_3["build_alert_failed"]), 1)

        # P2-3b：落盘后破坏 build-alert-state.json，后续连续 3 轮补发失败不得再触发失败退出。
        state_path.write_text("{broken", encoding="utf-8")
        for t in (65 * 60, 70 * 60, 75 * 60):
            s_retry, _ = tick_at(t, fail_build)
            self.assertEqual(s_retry["build_alert_failed"], [])

        # P2-4a：把 pending 文件截断，若 BUILD 仍不可达，应隔离坏文件并静默重建 pending（不重复触发失败退出）。
        pending_files = list((self.directory / "to-build").glob("pending-*.json"))
        self.assertEqual(len(pending_files), 1)
        pending_files[0].write_text("{truncated", encoding="utf-8")
        s_rebuild, rebuild_calls = tick_at(80 * 60, fail_build)
        self.assertEqual(s_rebuild["build_alert_failed"], [])
        self.assertEqual(len([p for _, p in rebuild_calls if p.get("target_session_id") == "build-1"]), 1)
        rebuilt_files = list((self.directory / "to-build").glob("pending-*.json"))
        self.assertEqual(len(rebuilt_files), 1)

        # P2-4b：再次截断 pending 文件，下一轮 BUILD 恢复，当轮应立即向 build-1 送达且不再静默停发。
        rebuilt_files[0].write_text("{truncated-again", encoding="utf-8")
        s_deliver, deliver_calls = tick_at(
            85 * 60,
            lambda m, p: {"target_session_id": "build-1", "wake_kind": "resumed"},
        )
        self.assertEqual(len([p for _, p in deliver_calls if p.get("target_session_id") == "build-1"]), 1)
        self.assertEqual(s_deliver["escalated_upper"], 1)
        self.assertEqual(list((self.directory / "to-build").glob("pending-*.json")), [])

    def test_build_undeliverable_errors_accumulate_three_rounds_and_flush(self):
        # e2e P2：本地 BUILD 返回 UNDELIVERABLE（AGENT_NOT_READY / NOT_FOUND）不得第 1 轮就停发吞告警，
        # 须与可重试错误一样走完连续 3 轮：1/2 轮记 due-log、第 3 轮落 pending 并失败退出一次、恢复首轮补发删除。
        from cindy_script import RpcError

        for err_code in ("AGENT_NOT_READY", "NOT_FOUND"):
            with self.subTest(error=err_code):
                sub_dir = self.directory / err_code.lower()
                sub_dir.mkdir(parents=True, exist_ok=True)
                action = dict(key="org/app#3|wake_lead|stuck", ref="org/app#3", action="wake_lead",
                              target="lead", reason="lead 没回应")
                run_data = dict(
                    ok=True,
                    runs=[dict(
                        root="org/app#1",
                        lead_session="here::lead-1",
                        acceptor_session="here::build-1",
                        children=[],
                        due=[action],
                    )],
                )

                def tick_at(now, side_effect):
                    self.client.call.reset_mock()
                    self.client.call.side_effect = side_effect
                    with unittest.mock.patch.dict("os.environ", {
                        "APPROVE_EXEC_SELF_DEVICE": "here",
                        "APPROVE_EXEC_FIXER_SESSION": "",
                    }):
                        return self.tick.run_once(
                            client=self.client, reconcile=lambda: run_data,
                            mode="ring", now=now, directory=sub_dir,
                        )

                def fail_undeliverable(m, p):
                    raise RpcError(err_code, f"secret-{err_code}-body")

                tick_at(0, lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
                tick_at(20 * 60, lambda m, p: {"session_id": "fixer-1", "wake_kind": "created"})
                s1 = tick_at(40 * 60, fail_undeliverable)
                s2 = tick_at(45 * 60, fail_undeliverable)
                self.assertEqual(s1["build_alert_failed"], [])
                self.assertEqual(s2["build_alert_failed"], [])
                self.assertEqual(list((sub_dir / "to-build").glob("pending-*.json")) if (sub_dir / "to-build").exists() else [], [])

                s3 = tick_at(50 * 60, fail_undeliverable)
                self.assertEqual(len(s3["build_alert_failed"]), 1)
                self.assertEqual(s3["build_alert_failed"][0]["error"], err_code)
                self.assertEqual(len(list((sub_dir / "to-build").glob("pending-*.json"))), 1)

                s4 = tick_at(55 * 60, fail_undeliverable)
                self.assertEqual(s4["build_alert_failed"], [])

                s5 = tick_at(60 * 60, lambda m, p: {"target_session_id": "build-1", "wake_kind": "resumed"})
                self.assertEqual(s5["build_pending_flushed"], 1)
                self.assertEqual(list((sub_dir / "to-build").glob("pending-*.json")), [])
                self.assertNotIn(f"secret-{err_code}-body", (sub_dir / "due-log.jsonl").read_text(encoding="utf-8"))

        # 跨机默认按需新建转发路径遇永久类错误（INVALID_ARGS）同样走满 3 轮留痕并恢复补发，不第 1 轮吞告警。
        remote_dir = self.directory / "remote-invalid-args"
        remote_dir.mkdir(parents=True, exist_ok=True)
        action = dict(key="org/app#3|wake_lead|stuck", ref="org/app#3", action="wake_lead",
                      target="lead", reason="lead 没回应")
        remote_run = dict(
            ok=True,
            runs=[dict(
                root="org/app#1",
                lead_session="here::lead-1",
                acceptor_session="away::build-remote",
                children=[],
                due=[action],
            )],
        )

        def remote_tick(now, side_effect):
            self.client.call.reset_mock()
            self.client.call.side_effect = side_effect
            with unittest.mock.patch.dict("os.environ", {
                "APPROVE_EXEC_SELF_DEVICE": "here",
                "APPROVE_EXEC_FIXER_SESSION": "",
            }):
                return self.tick.run_once(
                    client=self.client, reconcile=lambda: remote_run,
                    mode="ring", now=now, directory=remote_dir,
                )

        def fail_invalid_args(m, p):
            raise RpcError("INVALID_ARGS", "secret-invalid-args-body")

        remote_tick(0, lambda m, p: {"target_session_id": "lead-1", "wake_kind": "resumed"})
        remote_tick(20 * 60, lambda m, p: {"session_id": "fixer-1", "wake_kind": "created"})
        self.assertEqual(remote_tick(40 * 60, fail_invalid_args)["build_alert_failed"], [])
        self.assertEqual(remote_tick(45 * 60, fail_invalid_args)["build_alert_failed"], [])
        rs3 = remote_tick(50 * 60, fail_invalid_args)
        self.assertEqual(len(rs3["build_alert_failed"]), 1)
        self.assertEqual(rs3["build_alert_failed"][0]["error"], "INVALID_ARGS")
        self.assertEqual(len(list((remote_dir / "to-build").glob("pending-*.json"))), 1)
        self.assertEqual(remote_tick(55 * 60, fail_invalid_args)["build_alert_failed"], [])
        rs5 = remote_tick(60 * 60, lambda m, p: {"session_id": "fixer-flush", "wake_kind": "created"})
        self.assertEqual(rs5["build_pending_flushed"], 1)
        self.assertEqual(list((remote_dir / "to-build").glob("pending-*.json")), [])
        self.assertNotIn("secret-invalid-args-body", (remote_dir / "due-log.jsonl").read_text(encoding="utf-8"))

class VideoHealth(HealthMatrix, unittest.TestCase):
    tick = load_tick("video-studio", "vs-tick.py")
    title = "转报视频会话异常"

    def test_timeout_and_late_digest(self):
        # #542：视频对账整批无回报单独计数，不累加单会话 misses；部分会话无回报时仍按会话计数。
        self.watch(0)
        for count in (1, 2, 3):
            batch = self.state()["batch"]
            now = count * 240
            self.assertEqual(self.watch(now), 1)
            fresh = self.state()
            meta = json.loads(self.path.read_text())[self.tick.HEALTH_META_KEY]
            self.assertNotEqual(fresh["batch"], batch)
            self.assertTrue(fresh["awaiting"])
            self.assertEqual((fresh["at"], fresh.get("misses", 0)), (now, 0))
            self.assertEqual(meta["missedBatches"], count)
            self.assertEqual(self.reply(batch, now + 1), [])
            self.assertEqual(self.state(), fresh)
            self.assertEqual(self.client.call.call_count, count + 1 + (count == 3))
        self.assert_new(self.client.call.call_args_list[-2].args[1], self.title)
        self.assertEqual(self.reply(fresh["batch"], now + 300), [])
        self.assertEqual(self.state(), fresh)

        # 部分会话有回报时，未回报的会话照常累计 misses 并拒收迟到回执。
        self.path.unlink()
        self.client.reset_mock()
        other = dict(self.job, address="s2")
        self.jobs = [self.job, other]
        self.watch(0)
        for count in (1, 2, 3):
            batch = self.state()["batch"]
            self.tick.health_reply(
                self.directory, batch,
                {"s2": dict(self.digest, session_id="s2", phase="running")}, (count - 1) * 240 + 1,
            )
            now = count * 240
            self.assertEqual(self.watch(now), 2)
            fresh = self.state()
            self.assertNotEqual(fresh["batch"], batch)
            self.assertEqual((fresh["at"], fresh["misses"]), (now, count))
            self.assertEqual(self.reply(batch, now + 1), [])
            self.assertEqual(self.state(), fresh)
        self.assert_new(self.client.call.call_args_list[-2].args[1], self.title)



if __name__ == "__main__":
    unittest.main()
