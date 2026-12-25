"""两条巡检线共用相同的时钟、宿主回执与落盘判据。"""
import importlib.util
import json
import subprocess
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


class ApproveHealth(HealthMatrix, unittest.TestCase):
    def test_rate_limited_script_protocol_preserves_deadline(self):
        from io import StringIO
        from cindy_script import DuplexClient, PROTOCOL
        frames = [
            dict(type="start", context={}),
            dict(type="call_result", id="py-1", ok=False,
                 error=dict(code="RATE_LIMITED", message="private-text", retryAfterSeconds=30)),
            dict(type="call_result", id="py-2", ok=True, result=dict(session_id="probe")),
        ]
        reader = StringIO("".join(json.dumps(dict(frame, protocol=PROTOCOL)) + "\n" for frame in frames))
        self.client = DuplexClient(reader, StringIO())
        self.assertEqual(self.watch(0), 0)
        self.assertEqual(self.watch(29), 0)
        self.assertEqual(self.watch(30), 1)
        self.assertNotIn("private-text", (self.directory / "due-log.jsonl").read_text())

    def test_corrupt_window_keeps_direct_delivery_and_recovers(self):
        (self.directory / "create-window.json").write_text("private-text")
        self.path.write_text(json.dumps({"s": dict(job=self.job, alert="prior", misses=1)}))
        self.client.call.return_value = dict(target_session_id="fixer")
        self.assertEqual(self.watch(0, fixer="fixer"), 0)
        self.assertNotIn("alert", self.state())
        self.assertEqual(self.client.call.call_count, 1)
        self.assertNotIn("private-text", (self.directory / "due-log.jsonl").read_text())
        self.client.call.return_value = dict(session_id="probe")
        self.assertEqual(self.watch(150), 1)

    def test_contradictory_creation_is_uncertain(self):
        self.client.call.return_value = dict(errorCode="RATE_LIMITED", session_id="maybe")
        self.assertEqual(self.watch(0), 0)
        self.assertEqual(self.state()["probe_fault"]["kind"], "结果不明")

    def test_rate_limited_probe_waits_across_ticks(self):
        # 真机回执只留分类和恢复秒数。宿主工具与脚本接口分别覆盖。
        self.assertEqual(self.tick.probe_code({"errorCode": "RATE_LIMITED"}), "RATE_LIMITED")
        self.path.write_text(json.dumps({"s": {"misses": 2}}))
        self.client.call.return_value = dict(errorCode="RATE_LIMITED", error="private-text",
            data=dict(breaker_reason="caller_hourly_limit", retry_after_seconds=2162))
        for n in range(3):
            self.assertEqual(self.watch(n * 2162), 0)
            self.assertEqual(self.client.call.call_count, n + 1)
            self.assertEqual(self.state()["misses"], 2)
            self.assertNotIn("alert", self.state())
            self.assertNotIn("probe_fault", self.state())
        self.assertEqual(self.watch(6485), 0)
        self.assertEqual(self.client.call.call_count, 3)
        log = (self.directory / "due-log.jsonl").read_text()
        self.assertNotIn("private-text", log)
        rows = [json.loads(line) for line in log.splitlines()]
        self.assertEqual([r["outcome"] for r in rows], ["等待额度"] * 4)
        self.assertEqual([r["retry_at"] for r in rows], [2162, 4324, 6486, 6486])
        self.client.call.return_value = dict(session_id="probe")
        self.assertEqual(self.watch(6486), 1)
        self.assertEqual(self.client.call.call_count, 4)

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

    def test_rate_limited_forward_does_not_block_existing_sessions(self):
        self.path.write_text(json.dumps({"s": dict(job=self.job, alert="prior", misses=1)}))
        self.client.call.return_value = dict(errorCode="RATE_LIMITED",
            data=dict(breaker_reason="caller_daily_limit", retry_after_seconds=72357))
        self.assertEqual(self.watch(0), 0)
        self.assertEqual(self.client.call.call_count, 1)
        self.assertEqual(self.state()["alert"], "prior")
        self.client.call.return_value = dict(target_session_id="fixer")
        self.assertEqual(self.watch(300, fixer="fixer"), 0)
        self.assertEqual(self.client.call.call_count, 2)
        self.assertNotIn("alert", self.state())
        self.assertEqual(self.state()["misses"], 1)
        self.client.call.return_value = dict(session_id="probe")
        self.assertEqual(self.watch(72357), 1)

    def test_unknown_requires_three_rounds(self):
        for code in ("BAD_RECEIPT", "DELIVERY_UNKNOWN", "TIMEOUT", "INTERRUPTED",
                     "INVALID_DIGEST", "CHECK_FAILED"):
            with self.subTest(code=code):
                self.path.write_text("{}")
                self.client.call.reset_mock()
                self.job.update(queue_watch=True)
                query = code in ("INVALID_DIGEST", "CHECK_FAILED")
                self.client.call.return_value = dict(session_id="probe") if query else dict(code=code)
                for n in range(1, 4):
                    now = n * 300
                    self.assertEqual(self.watch(now), int(query))
                    if code == "INVALID_DIGEST":
                        self.assertEqual(self.reply(self.state()["batch"], now+1), [])
                    if code == "CHECK_FAILED":
                        with unittest.mock.patch.object(subprocess, "run", side_effect=OSError):
                            self.assertEqual(self.reply(self.state()["batch"], now+1, **self.digest, oldest=None), [])
                    state = self.state()
                    self.assertEqual(state["probe_fault"], dict(kind="结果不明", code=code, count=n))
                    self.assertEqual(state.get("misses", 0), 0)
                    self.assertNotIn("pending", state)
                    self.assertEqual("alert" in state, n == 3)
                self.assertIn(f"巡检故障：结果不明（{code}）", state["alert"])
                self.assertEqual(self.client.call.call_count, 3)
                self.watch(1200)
                self.assert_new(self.client.call.call_args_list[-2].args[1], self.title)

    def test_uncertain_recovers_once_without_queue_or_session_actions(self):
        for queue, phase, age in [(True, "idle", 950), (True, "idle", 1900),
                                  (False, "idle", 0), (False, "usage-limit", 0), (False, "errored", 0)]:
            with self.subTest(queue=queue, phase=phase, age=age):
                self.job.update(queue_watch=queue, dispatched=True)
                self.path.write_text(json.dumps({"s": {"misses": 2}}))
                self.client.call.return_value = {}
                self.assertEqual(self.watch(2000), 0)
                state = self.state()
                self.assertTrue(state["awaiting_uncertain"])
                self.assertNotIn("awaiting", state)
                self.assertNotIn("probe_confirmed", state)
                state["attempts"] = 2
                self.path.write_text(json.dumps({"s": state}))
                answer = dict(self.digest, phase=phase, suggested_route=True, queued_count=int(bool(age)),
                              oldest={"id": "head", "at": 2298-age} if age else None)
                self.assertEqual(self.reply(state["batch"], 2298, **answer), [])
                recovered = self.state()
                self.assertEqual(recovered["misses"], 0)
                for key in ("probe_fault", "awaiting_uncertain", "alert", "pending", "queue"):
                    self.assertNotIn(key, recovered)
                self.assertEqual(self.reply(state["batch"], 2299, **answer), [])
                self.assertEqual(self.state(), recovered)
                self.assertIn("巡检恢复", (self.directory/"due-log.jsonl").read_text())

    def test_uncertain_rejects_invalid_expired_and_superseded_results(self):
        self.job.update(queue_watch=True)
        self.client.call.return_value = {"code": "DELIVERY_UNKNOWN"}
        self.watch(0)
        initial = self.state()
        valid = dict(self.digest, oldest=None)
        for batch, now in [("other", 1), (initial["batch"], 300)]:
            self.assertEqual(self.reply(batch, now, **valid), [])
            self.assertEqual(self.state(), initial)
        self.watch(300)
        state = self.state()
        self.assertEqual(self.reply(initial["batch"], 301, **valid), [])
        self.assertEqual(self.state(), state)
        self.assertEqual(self.reply(state["batch"], 302), [])
        self.assertEqual(self.state()["probe_fault"], dict(kind="结果不明", code="DELIVERY_UNKNOWN", count=2))
        self.assertNotIn("alert", self.state())
        for code in ("CREATE_FAILED", "PERMISSION_DENIED"):
            self.path.write_text("{}")
            self.client.call.return_value = dict(ok=False, code=code)
            self.watch(600)
            refused = self.state()
            self.assertIn(code, refused["alert"])
            self.assertEqual(self.reply(refused["batch"], 601, **valid), [])
            self.assertEqual(self.state(), refused)

    def test_transient_live_sequences_never_report(self):
        self.job.update(queue_watch=True)
        for n in range(4):
            now = n * 300
            self.client.call.return_value = {} if n == 0 else {"session_id": "probe"}
            self.watch(now)
            self.assertNotIn("alert", self.state())
            if n == 2:
                self.assertEqual(self.reply(self.state()["batch"], now+1), [])
                self.assertEqual(self.state()["probe_fault"]["code"], "INVALID_DIGEST")
            else:
                self.assertEqual(self.reply(self.state()["batch"], now+1, **self.digest,
                                            oldest=None, waiting_user=True), [])
                self.assertNotIn("probe_fault", self.state())
            self.assertNotIn("alert", self.state())
        self.assertEqual(self.client.call.call_count, 4)

    def test_recovery_removes_only_probe_alerts(self):
        fault = "巡检故障：结果不明（TIMEOUT），请核实检查通道，勿重派"
        for other in ("", "操作未确认，请核实回执后再处理"):
            item = dict(alert=fault + ("；" + other if other else ""), alertKey="old")
            self.tick.probe_success(self.directory, item, 1)
            self.assertEqual(item.get("alert"), other or None)
            self.assertNotIn("alertKey", item)

    def check_reply(self, n, answer):
        self.assertEqual(self.watch(n * 300), 1)
        self.assertEqual(self.reply(self.state()["batch"], n * 300 + 1, **answer), [])
        return self.state()

    def test_quiet_archive_clears_stale_alert_but_not_deletion(self):
        self.job.update(expected=False, queue_watch=True)
        for answer in [dict(self.digest, archived=True), dict(self.digest, phase="archived"),
                       *[dict(session_id="s", ok=False, code=code) for code in
                         ("ARCHIVED", "SESSION_ARCHIVED", "TARGET_SESSION_ARCHIVED")]]:
            with self.subTest(answer=answer):
                self.path.write_text(json.dumps({"s": dict(job=self.job, misses=3,
                    alert=self.tick.TARGET_MISSING_ALERT, alertKey="old")}))
                for n in range(4):
                    state = self.check_reply(n, answer)
                    self.assertEqual(state["misses"], 0)
                    for field in ("probe_fault", "alert", "alertKey", "missing_confirmed_at"):
                        self.assertNotIn(field, state)
        for code in ("DELETED", "NOT_FOUND"):
            self.path.write_text("{}")
            for n in range(3):
                state = self.check_reply(n, dict(session_id="s", ok=False, code=code))
                self.assertEqual(state["misses"], n + 1)
                self.assertEqual("alert" in state, n == 2)
            self.assertEqual(state["alert"], self.tick.TARGET_MISSING_ALERT)

    def test_quiet_archive_preserves_other_alerts_and_deleted_wins(self):
        self.job.update(expected=False)
        mixed = "处置失败；" + self.tick.TARGET_MISSING_ALERT
        self.watch(0)
        pending = dict(self.state(), alert=mixed, alertKey="old")
        self.path.write_text(json.dumps({"s": pending}))
        self.assertEqual(self.reply(pending["batch"], 1, **dict(self.digest, archived=True)), [])
        state = self.state()
        self.assertEqual(state["alert"], "处置失败")
        self.assertNotIn("alertKey", state)
        state = self.check_reply(1, dict(self.digest, archived=True, deleted=True))
        self.assertEqual(state["probe_fault"]["code"], "DELETED")

    def test_archive_one_omission_does_not_rearm_build_alert(self):
        for only in (False, True):
            with self.subTest(queue_only=only):
                self.path.write_text("{}")
                self.job.update(expected=not only, queue_watch=only, queue_only=only, build="here::upper")
                deliveries = []
                def dispatch(method, payload):
                    if payload.get("silent"):
                        return {"session_id": "probe"}
                    deliveries.append(payload)
                    return {"ok": True, "target_session_id": "upper"}
                self.client.call.side_effect = dispatch
                archived = dict(session_id="s", ok=False, code="ARCHIVED")
                idle = dict(self.digest, oldest=None)
                for n in range(3):
                    state = self.check_reply(n, archived)
                    self.assertEqual("alert" in state, n == 2)
                self.assertEqual(state["alert"], self.tick.TARGET_MISSING_ALERT)
                self.assertEqual(self.check_reply(3, idle)["misses"], 3)
                for n in range(4, 8):
                    self.check_reply(n, dict(idle, archived=True))
                self.assertEqual(len(deliveries), 1)
                self.assertEqual(self.check_reply(8, idle)["misses"], 7)
                self.assertEqual(self.check_reply(9, dict(idle, phase="running"))["misses"], 0)


    def test_probe_classification_does_not_leak_errors_or_treat_denials_as_absence(self):
        for n,code in enumerate(("permission","denied","forbidden",401,403,"HTTP_403","SESSION_ARCHIVED")):
            now=n*300
            self.watch(now)
            batch=self.state()["batch"]
            self.assertEqual(self.reply(batch,now+1,ok=False,session_id="s",code=code,reason="private-text"),[])
            missing=code=="SESSION_ARCHIVED"
            self.assertEqual(self.state()["probe_fault"]["kind"],"目标缺失" if missing else "权限拒绝")
            self.assertEqual(self.state().get("misses",0),int(missing))
        self.watch(2100)
        self.assertEqual(self.reply(self.state()["batch"],2101,**dict(self.digest,archived=True)),[])
        self.assertEqual(self.state()["misses"],2)
        self.assertNotIn("private-text",(self.directory/"due-log.jsonl").read_text())

    def test_retired_probe_never_wakes_or_repeats_old_missing_alert(self):
        self.jobs=[]
        state=dict(job=self.job,at=0,batch="old",awaiting=True,misses=3,
                   alert=self.tick.LEGACY_MISSING_ALERT,alertKey="stale")
        self.path.write_text(json.dumps({"s":state}))
        self.watch(120)
        self.assertEqual(self.reply("old",125),[])
        self.watch(480)
        self.client.call.assert_not_called()
        self.assertNotIn("alert",self.state())
        self.assertNotIn("awaiting",self.state())
        self.assertEqual(self.state()["misses"],3)
        self.watch(86401)
        self.assertEqual(json.loads(self.path.read_text()),{})
        state.update(alert="续跑回执未知，请核实",alertKey="real")
        self.path.write_text(json.dumps({"s":state}))
        self.client.call.return_value={"ok":False}
        self.watch(500)
        self.client.call.assert_called_once()
        self.assertEqual(self.state()["alertKey"],"real")

    def test_retired_failed_probe_stops_retrying_stale_delivery(self):
        self.client.call.return_value = {"ok":False,"code":"AGENT_NOT_READY"}
        self.watch(0)
        stale = self.state()
        self.assertIn("巡检未发出",stale["alert"])
        self.jobs=[]
        self.client.call.reset_mock()
        self.watch(300)
        self.watch(600)
        self.client.call.assert_not_called()
        self.assertNotIn("alert",self.state())
        self.assertEqual(self.state().get("misses",0),0)
        stale["alert"]="接手回执未知；"+stale["alert"]
        self.path.write_text(json.dumps({"s":stale}))
        self.watch(900)
        self.client.call.assert_called_once()
        message=self.client.call.call_args.args[1]["message"]
        self.assertIn("接手回执未知",message)
        self.assertNotIn("巡检未发出",message)

    def test_probe_failures_do_not_act_or_recover_on_dispatch_only(self):
        self.job.update(queue_watch=True)
        for step, (result, kind) in enumerate([
            ({"ok":False,"code":"CREATE_FAILED"},"巡检未发出"),
            ({"code":"DELIVERY_UNKNOWN"},"结果不明"),
            ({"ok":False,"code":"PERMISSION_DENIED"},"权限拒绝"),
        ]):
            self.client.call.return_value = result
            self.assertEqual(self.watch(step*300),0)
            state=self.state()
            self.assertNotIn("awaiting",state)
            self.assertEqual(state["probe_fault"]["kind"],kind)
            self.assertIn("巡检故障",state["alert"])
            self.assertEqual(self.reply(state["batch"],step*300+1),[])
            self.assertEqual(self.state().get("misses",0),0)
        self.client.call.return_value = dict(session_id="probe")
        self.watch(900)
        self.assertIn("probe_fault",self.state())
        self.assertEqual(self.reply(self.state()["batch"],901,**dict(self.digest,queue_paused=True,oldest=None)),[])
        self.assertNotIn("probe_fault",self.state())
        self.assertIn("巡检恢复",(self.directory/"due-log.jsonl").read_text())

    def test_permission_missing_and_stale_results(self):
        for n,code in enumerate(["ACCESS_DENIED","SESSION_NOT_FOUND","SESSION_NOT_FOUND","SESSION_NOT_FOUND"]):
            self.watch(300*n)
            state=self.state()
            self.assertEqual(self.reply(state["batch"],300*n+1,ok=False,session_id="s",code=code),[])
            self.assertEqual(self.state().get("misses",0),n)
            self.assertEqual(self.reply(state["batch"],300*n+2),[])
        self.assertIn("目标缺失",self.state()["alert"])

    def test_timeout_and_late_digest(self):
        self.watch(0)
        for n in range(1,4):
            old=self.state()["batch"]
            self.watch(n*240)
            fresh=self.state()
            self.assertTrue(fresh["awaiting"])
            self.assertEqual(fresh["probe_fault"]["kind"],"已派未回")
            self.assertEqual(fresh["probe_fault"]["count"],n)
            self.assertEqual(fresh.get("misses",0),0)
            self.assertNotEqual(fresh["batch"],old)
            self.assertEqual(self.reply(old,n*240+1),[])
            self.assertEqual(self.state(),fresh)
            self.assertEqual(self.client.call.call_count,n+1+(n==3))
        self.assert_new(self.client.call.call_args_list[-2].args[1],self.title)
        self.assertEqual(self.reply(fresh["batch"],n*240+300),[])
        self.assertEqual(self.state(),fresh)

    def test_queue_only_validates_receipt_before_clearing_legacy_misses(self):
        self.job.update(queue_watch=True,queue_only=True)
        legacy = self.tick.LEGACY_MISSING_ALERT
        initial = dict(job=self.job, batch="previous", at=0, misses=59, alert=legacy, alertKey="old")
        for invalid in ({}, {"oldest":None,"queue_error":True}, {"oldest":{}},
                        {"oldest":None,"queued_count":1}, {"oldest":None,"queued_count":False},
                        {"oldest":None,"ok":False}, {"oldest":None,"error":"timeout"}):
            self.path.write_text(json.dumps({"s":initial}))
            self.watch(300)
            batch = self.state()["batch"]
            self.assertEqual(self.reply(batch,301,**dict(self.digest,**invalid)),[])
            self.assertEqual(self.state()["misses"],59)
        for alert in (legacy,"另一条需要重试的告警"):
            self.path.write_text(json.dumps({"s":dict(initial,alert=alert)}))
            self.client.call.reset_mock()
            self.client.call.side_effect = lambda method,payload: ({"session_id":"probe"}
                if payload.get("title")=="对账会话状态检查" else {"ok":False})
            self.watch(300)
            if alert == legacy:
                self.client.call.assert_called_once()
            batch=self.state()["batch"]
            valid=dict(self.digest,oldest=None)
            for supplied,at,sid in [("previous",301,"s"),(batch,301,"other"),(batch,601,"s")]:
                self.reply(supplied,at,**dict(valid,session_id=sid))
                self.assertEqual(self.state()["misses"],59)
            self.assertEqual(self.reply(batch,302,**valid),[])
            self.assertEqual(self.state()["misses"],0)
            self.assertNotIn("awaiting",self.state())
            if alert == legacy:
                self.assertNotIn("alert",self.state())
                self.assertNotIn("alertKey",self.state())
            else:
                self.assertEqual(self.state()["alert"],alert)

    def test_queue_watch_clears_before_each_early_return(self):
        for only in (True, False):
            for age,expected in [(0,"empty"),(950,"resume"),(1900,"report")]:
                with self.subTest(only=only,expected=expected):
                    self.job.update(queue_watch=True,queue_only=only)
                    initial=dict(job=self.job,at=0,misses=59,probe_fault={"kind":"结果不明","count":3})
                    self.path.write_text(json.dumps({"s":initial}))
                    self.watch(2000)
                    answer=dict(self.digest,phase="running" if not age else "idle",
                                queued_count=int(bool(age)),oldest={"id":"head","at":2001-age} if age else None)
                    plans=self.reply(self.state()["batch"],2001,**answer)
                    state=self.state()
                    self.assertEqual(state["misses"],0)
                    self.assertNotIn("probe_fault",state)
                    self.assertEqual([p["action"] for p in plans],["resume"] if expected=="resume" else [])
                    self.assertEqual("30 分钟" in state.get("alert",""),expected=="report")

    def test_confirmed_missing_alert_survives_five_minute_tick_and_retries(self):
        self.job["build"]="here::upper"
        deliveries=[]
        def dispatch(method,payload):
            if payload.get("silent"):
                return {"session_id":"probe"}
            deliveries.append(payload)
            return {"ok":len(deliveries)>1,"target_session_id":"upper"}
        self.client.call.side_effect=dispatch
        for now in (0,340,680,1020,1360,1700):
            self.watch(now)
            self.reply(self.state()["batch"],now+35,session_id="s",ok=False,code="NOT_FOUND")
        self.assertEqual(len(deliveries),2)
        self.assertEqual(deliveries[0]["idempotency_key"],deliveries[1]["idempotency_key"])
        self.assertNotIn("alert",self.state())

    def test_queue_recovery_holds_obsolete_missing_alerts_and_preserves_other_failures(self):
        self.job.update(queue_watch=True,queue_only=True)
        for obsolete in (self.tick.TARGET_MISSING_ALERT,self.tick.LEGACY_MISSING_ALERT):
            initial=dict(job=self.job,at=0,misses=59,alert=obsolete,alertKey="obsolete")
            self.path.write_text(json.dumps({"s":initial}))
            self.client.call.reset_mock()
            self.watch(600)
            self.watch(610)
            self.client.call.assert_called_once()
            self.reply(self.state()["batch"],611,**dict(self.digest,oldest=None))
            self.watch(620)
            self.client.call.assert_called_once()
            self.assertNotIn("alert",self.state())
            self.assertNotIn("alertKey",self.state())
            self.assertEqual(self.state()["misses"],0)

    def test_queue_receipt_and_recovery(self):
        self.job.update(queue_watch=True)
        answer = dict(self.digest, queued_count=1, oldest={"id": "first", "at": 0})
        for now, ack in [(900, {"status": "skipped", "reason": "queued"}), (1100, {"ok": True})]:
            self.watch(now)
            batch = self.state()["batch"]
            plans = self.reply(batch, now+1, **answer)
            self.assertEqual(plans[0]["queue_head"], "first")
            self.reply(batch, now+2, ack="resume", **ack)
        self.assertTrue(self.state()["queue"]["woken"])
        self.watch(1400)
        self.assertEqual(self.reply(self.state()["batch"], 1401, **answer), [])
        self.watch(1800)
        self.reply(self.state()["batch"], 1801, **answer)
        self.assertIn("30 分钟", self.state()["alert"])
        self.watch(2100)
        plans = self.reply(self.state()["batch"], 2101, **dict(self.digest, phase="errored", oldest=None))
        self.assertNotIn("queue", self.state())
        self.assertEqual(plans[0]["action"], "resume")


    def test_blocked_once_until_progress(self):
        script = """
          import { prWatch } from './reconcile.mjs';
          const at = min => new Date(min * 60000).toISOString();
          const ref = 'acme/app#1';
          const events = [{type:'dispatch', session:'s', at:at(0)}, {type:'blocked', at:at(1)}];
          const run = {children:[{ref, session:'s', stage:'in_dev', waiting_on:'owner'}]};
          const facts = {children:[{ref, events}]};
          const jobs = [30, 31, 32, 62, 92, 93, 94].map(min => {
            if (min === 32) events.push({type:'blocked', at:at(min)});
            if (min === 93) events.push({type:'ask_lead', resolves:'question', at:at(min)});
            return prWatch({...run, at:at(min)}, facts)[0];
          });
          console.log(JSON.stringify(jobs));
        """
        jobs = json.loads(subprocess.check_output(
            ["node", "--input-type=module", "-e", script], cwd=SKILLS / "approve-exec/scripts"))
        self.assertEqual([j["expected"] for j in jobs], [False, True, True, True, True, True, True])
        sent = []
        for n, job in enumerate(jobs):
            self.jobs = [job]
            now = n * 300
            self.assertEqual(self.watch(now), 1)
            batch = self.state()["batch"]
            actions = self.reply(batch, now + 1)
            if actions:
                self.assertEqual([a["action"] for a in actions], ["resume"])
                self.reply(batch, now + 2, ack="resume", ok=True)
                sent.append(n)
        self.assertEqual(sent, [1, 5])


    tick = load_tick("approve-exec", "reconcile-tick.py")
    title = "转报会话异常"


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


class IndependentQueue(unittest.TestCase):
    def test_oldest(self):
        tick = load_tick("approve-exec", "reconcile-tick.py")
        item = {}
        reply = {"phase": "idle", "oldest": {"id": "first", "at": 100}}
        for now, expected in [(999, None), (1000, "resume"), (1500, None),
                              (1900, "report"), (2000, None)]:
            self.assertEqual(tick.queue_action(item, reply, now), expected)
            if expected == "resume":
                item["queue"]["woken"] = True
        tick.queue_action(item, {"oldest": None}, 2100)
        self.assertNotIn("queue", item)
        reply["oldest"] = {"id": "next", "at": 2200}
        self.assertEqual(tick.queue_action(item, reply, 3100), "resume")


if __name__ == "__main__":
    unittest.main()
