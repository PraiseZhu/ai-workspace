"""dispatch-run.py 的并发互斥锁与夜间静默窗。

- 上一轮还持锁时，本轮必须整轮跳过，不派单、不碰状态文件。
- 夜间静默窗（默认 00:00-08:30 Asia/Shanghai）内整轮跳过：不抢锁、不读写状态文件、不发消息，输出明确回执；
  窗外、关闭（off）或带 --ignore-quiet-window 时照常往下走。
"""
import fcntl
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "dispatch-run.py"


IN_WINDOW = "2026-12-18T01:00:00+08:00"
OUT_OF_WINDOW = "2026-12-18T10:00:00+08:00"


START_FRAME = '{"protocol":"cindy-script/1","type":"start","context":{}}\n'


def complete_receipt(stdout):
    """脚本模式下 stdout 必须只有 cindy-script/1 协议帧，回执在 complete 帧的 resultText 里。"""
    frames = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    assert frames, "stdout 没有协议帧"
    for frame in frames:
        assert frame.get("protocol") == "cindy-script/1", frame
    assert frames[-1]["type"] == "complete", frames
    return json.loads(frames[-1]["resultText"])


def run_script(state_dir, extra_env=None, args=(), stdin=None):
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("CINDY_SCRIPT_PROTOCOL", "XDT_MAKER_SCRIPT_PROTOCOL", "BUILD_ACCEPT_QUIET_WINDOW", "BUILD_ACCEPT_QUIET_TZ")
    }
    env["BUILD_ACCEPT_STATE_DIR"] = str(state_dir)
    env["HOME"] = str(state_dir)
    # 锁相关用例不受真实时钟影响：默认关闭静默窗，静默窗用例显式打开。
    env["BUILD_ACCEPT_QUIET_WINDOW"] = "off"
    env.update(extra_env or {})
    return subprocess.run(
        [sys.executable, "-B", str(SCRIPT), *args], capture_output=True, text=True, env=env, timeout=60, input=stdin
    )


def load_module():
    spec = importlib.util.spec_from_file_location("dispatch_run_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def snapshot(d):
    return {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in d.iterdir()}


class DispatchLockTest(unittest.TestCase):
    def test_busy_lock_skips_run_without_touching_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            state = d / "dispatch-state.json"
            state.write_text('{"schemaVersion": 1, "dispatched": {}, "needs_format": {}}\n')
            with open(d / "dispatch.lock", "a") as held:
                fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
                before = snapshot(d)
                # 脚本模式：跳过回执经 cindy-script/1 complete 帧发出，stdout 不能有裸 JSON
                res = run_script(d, {"CINDY_SCRIPT_PROTOCOL": "1"}, stdin=START_FRAME)
                after = snapshot(d)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(complete_receipt(res.stdout), {"skipped": "busy"})
            self.assertEqual(before, after)
            self.assertEqual(sorted(after), ["dispatch-state.json", "dispatch.lock"])

    def test_free_lock_proceeds_past_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            # 非脚本模式且非 dry-run：脚本在锁之后立刻以 exit 2 退出，不会发消息
            res = run_script(d)
            self.assertNotIn("skipped", res.stdout)
            self.assertEqual(res.returncode, 2, res.stderr)
            self.assertTrue((d / "dispatch.lock").exists())
            self.assertFalse((d / "dispatch-state.json").exists())


class QuietWindowTest(unittest.TestCase):
    QUIET = {"BUILD_ACCEPT_QUIET_WINDOW": ""}  # 空值 = 默认 00:00-08:30

    def assert_quiet_skip(self, res, d, dry_run, script_mode=False):
        self.assertEqual(res.returncode, 0, res.stderr)
        receipt = complete_receipt(res.stdout) if script_mode else json.loads(res.stdout.strip())
        self.assertEqual(receipt["skipped"], "quiet_window")
        self.assertEqual(receipt["window"], "00:00-08:30")
        self.assertEqual(receipt["timezone"], "Asia/Shanghai")
        self.assertEqual(receipt["resumeAt"], "2026-12-18T08:30:00+08:00")
        self.assertEqual(receipt["dryRun"], dry_run)
        # 不抢锁、不建状态文件：待派队列与 24 小时防重发状态原样不动
        self.assertEqual(sorted(p.name for p in d.iterdir()), ["dispatch-state.json"])

    def test_in_window_skips_script_mode_without_touching_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            state = d / "dispatch-state.json"
            state.write_text('{"schemaVersion": 1, "dispatched": {"o/r#1": 1}, "needs_format": {}}\n')
            before = snapshot(d)
            res = run_script(d, {**self.QUIET, "CINDY_SCRIPT_PROTOCOL": "1"}, ["--now", IN_WINDOW], stdin=START_FRAME)
            self.assert_quiet_skip(res, d, dry_run=False, script_mode=True)
            self.assertEqual(before, snapshot(d))

    def test_in_window_skips_dry_run_too(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            (d / "dispatch-state.json").write_text('{"schemaVersion": 1, "dispatched": {}, "needs_format": {}}\n')
            res = run_script(d, self.QUIET, ["--dry-run", "--now", IN_WINDOW])
            self.assert_quiet_skip(res, d, dry_run=True)

    def test_out_of_window_proceeds(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            res = run_script(d, self.QUIET, ["--now", OUT_OF_WINDOW])
            # 越过静默窗与锁后，在非脚本模式检查处 exit 2（不会发消息）
            self.assertNotIn("quiet_window", res.stdout)
            self.assertEqual(res.returncode, 2, res.stderr)
            self.assertTrue((d / "dispatch.lock").exists())

    def test_ignore_flag_and_off_env_override_window(self):
        for extra_env, args in (
            (self.QUIET, ["--ignore-quiet-window", "--now", IN_WINDOW]),
            ({"BUILD_ACCEPT_QUIET_WINDOW": "off"}, ["--now", IN_WINDOW]),
        ):
            with tempfile.TemporaryDirectory() as tmp:
                d = Path(tmp)
                res = run_script(d, extra_env, args)
                self.assertNotIn("quiet_window", res.stdout)
                self.assertEqual(res.returncode, 2, res.stderr)

    def test_custom_window_from_env_wraps_midnight(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            res = run_script(d, {"BUILD_ACCEPT_QUIET_WINDOW": "22:00-07:00"}, ["--now", "2026-12-18T23:30:00+08:00"])
            self.assertEqual(res.returncode, 0, res.stderr)
            receipt = json.loads(res.stdout)
            self.assertEqual(receipt["window"], "22:00-07:00")
            self.assertEqual(receipt["resumeAt"], "2026-12-19T07:00:00+08:00")

    def test_invalid_window_fails_loudly(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            res = run_script(d, {"BUILD_ACCEPT_QUIET_WINDOW": "25:00-08:00"}, ["--now", IN_WINDOW])
            self.assertEqual(res.returncode, 1)
            self.assertIn("静默窗", res.stderr)
            self.assertEqual(list(d.iterdir()), [])

    def test_window_boundaries(self):
        mod = load_module()
        status = lambda t, spec="00:00-08:30": mod.quiet_window_status(datetime.fromisoformat(t), spec, "Asia/Shanghai")
        self.assertTrue(status("2026-12-18T00:00:00+08:00")["active"])
        self.assertTrue(status("2026-12-18T08:29:00+08:00")["active"])
        self.assertFalse(status("2026-12-18T08:30:00+08:00")["active"])
        self.assertFalse(status("2026-12-17T23:59:00+08:00")["active"])
        # UTC 时间换算到 Asia/Shanghai：16:30Z = 00:30+08:00
        self.assertTrue(status("2026-12-17T16:30:00+00:00")["active"])
        self.assertEqual(status("2026-12-18T03:00:00+08:00", "off")["window"], "off")
        with self.assertRaises(mod.DispatchRunError):
            mod.parse_quiet_window("08:00-08:00")
        with self.assertRaises(mod.DispatchRunError):
            mod.quiet_window_status(None, "00:00-08:30", "Not/AZone")


class TakeoverTest(unittest.TestCase):
    def test_claim_target_changed_or_missing_isolated_until_fixed(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        root, direct = "example/project#1", "example/project#2"
        items = [dict(ref=direct, target="BUILD", message="独立", boardHandoff=True),
                 dict(ref=root, target="BUILD", message="总", boardHandoff=True)]
        mod.run_dispatch_script = lambda **kw: {"toDispatch": items}
        sent, delivered = [], set()

        class Client:
            def call(self, name, payload):
                self.last = payload
                sent.append(payload["target_session_id"])
                return {"ok": True}

        def runner(cmd, **kwargs):
            ref = cmd[2]
            if cmd[-1] == "delivered":
                delivered.add(ref)
            reply = dict(ref=ref, status="delivered" if ref in delivered else "send",
                         target="BUILD" if ref == root else actual)
            return subprocess.CompletedProcess(cmd, 0, json.dumps(reply))

        with tempfile.TemporaryDirectory() as tmp:
            def run():
                return mod.run_once(client=Client(), target_session_id="build", state_dir_path=Path(tmp), runner=runner)
            for actual in (None, "other"):
                self.assertEqual(run()["failed"][0]["ref"], direct)
                self.assertEqual(sent, ["build"])
                self.assertEqual(delivered, {root})
            actual = "BUILD"
            self.assertEqual(run()["dispatched"], [direct])
            self.assertFalse(run()["dispatched"])
            self.assertEqual(sent, ["build", "build"])

    def test_direct_delivery_always_targets_build_without_relay(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        names = ["toDispatch", "takeovers", "needs_format", "needs_ui_mockup"]
        report = {key: [dict(ref=f"org/repo#{i}", target="BUILD", reason="缺项", message=key)]
                  for i, key in enumerate(names, 1)}
        mod.run_dispatch_script = lambda **kw: report
        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload)
                return {"ok": True}

        for target_arg in ("build", "a" * 64 + "::build"):
            mod._LOCAL_VALUES = {
                "device_ids": {"m3max": "a" * 64, "m4-pro": "b" * 64},
                "session_ids": {"build": "build"},
            }
            calls.clear()
            with tempfile.TemporaryDirectory() as tmp:
                result = mod.run_once(client=Client(), target_session_id=target_arg, state_dir_path=Path(tmp))
                self.assertEqual(len(result["dispatched"]), 2)
                self.assertEqual(result["failed"], [])
                self.assertFalse((Path(tmp) / "relay").exists())
            self.assertEqual(len(calls), 4)
            for call in calls:
                self.assertEqual(call.get("target_session_id"), "build")
                self.assertNotIn("silent", call)
                self.assertNotIn("title", call)
            payload = mod.dispatch_payload({"target": "BUILD"}, "独立单", target_arg, mod._LOCAL_VALUES)
            self.assertEqual(payload, {"target_session_id": "build", "message": "独立单"})

    def test_non_build_board_handoff_target_rejected(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        item = dict(ref="org/project#1", target="other", message="start", boardHandoff=True)
        mod.run_dispatch_script = lambda **kw: {"toDispatch": [item]}
        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload)
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            result = mod.run_once(client=Client(), target_session_id="build", state_dir_path=Path(tmp))
            self.assertEqual(len(result["failed"]), 1)
            self.assertIn("派单目标无效", result["failed"][0]["error"])
            self.assertEqual(calls, [])

    def test_failed_takeover_retry(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        item = {"ref": "example/project#1", "message": "请接管"}
        mod.run_dispatch_script = lambda **kw: {"takeovers": [item]}
        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload["message"])
                if len(calls) == 1:
                    raise TimeoutError()
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            for _ in range(2):
                mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual(len(calls), 2)
            (Path(tmp) / "dispatch-pending.json").write_text("{")
            with self.assertRaises(mod.DispatchRunError):
                mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))

    def test_restricted_handoff_preserves_only_reminders(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        ref = "example/project#1"
        item = dict(ref=ref, message="旧授权", boardHandoff=True, target="BUILD",
                    reminders=["同文件提醒", "读取失败，开工前自查"])
        mod.run_dispatch_script = lambda **kw: {"toDispatch": [item]}
        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload["message"])
                return {"ok": True}

        def runner(cmd, **kwargs):
            status = "send" if cmd[-1] == "--scheduled" else "delivered"
            return subprocess.CompletedProcess(cmd, 0, json.dumps(dict(
                ref=ref, target="BUILD", status=status, message="仅按本人明确授权")))

        with tempfile.TemporaryDirectory() as tmp:
            mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp), runner=runner)
        self.assertEqual(calls, ["仅按本人明确授权\n同文件提醒\n读取失败，开工前自查"])

    def test_scheduled_scan_respects_immediate_claim(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        ref = "example/project#1"
        item = {"ref": ref, "message": "首次派发", "boardHandoff": True, "target": "BUILD"}
        mod.run_dispatch_script = lambda **kw: {"toDispatch": [item]}
        calls = []
        commands = []
        item["reminders"] = ["不得附在对账消息上"]
        replies = iter([{"status": "pending"}, {"status": "reconcile", "message": "请接管 example/project#1。仅对账"},
                        {"status": "delivered"}])

        def runner(cmd, **kwargs):
            commands.append(cmd[2:])
            return subprocess.CompletedProcess(cmd, 0, json.dumps({"ref": ref, "target":"BUILD", **next(replies)}))

        class Client:
            def call(self, name, payload):
                calls.append(payload["message"])
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            for _ in range(2):
                mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp), runner=runner)
        self.assertEqual(calls, ["请接管 example/project#1。仅对账"])
        self.assertEqual(commands, [[ref, "--scheduled"], [ref, "--scheduled"]])

    def test_scheduled_first_receipt_controls_next_message(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        ref = "example/project#1"
        original = "批准执行 " + ref + "\n保留提醒  "
        for outcome in ("HOST_NOT_READY", "AGENT_NOT_READY", {"ok": False},
                        TimeoutError(), ConnectionError(), {}):
            with self.subTest(outcome=outcome), tempfile.TemporaryDirectory() as tmp:
                item = dict(ref=ref, target="BUILD", boardHandoff=True, message=original)
                mod.run_dispatch_script = lambda **kw: {"toDispatch": [item]}
                calls, receipts = [], []

                def runner(cmd, **kwargs):
                    reply = dict(ref=ref, target="BUILD")
                    if "--receipt" in cmd:
                        receipts.append(cmd[-1])
                        reply["status"] = cmd[-1]
                    elif not receipts:
                        reply["status"] = "send"
                    elif receipts[-1] == "failed":
                        reply.update(status="send", message=original, replay=True)
                    elif receipts[-1] == "unknown" and len(calls) > 1:
                        reply["status"] = "pending"
                    elif receipts[-1] == "unknown":
                        reply.update(status="reconcile", message="请接管 " + ref)
                    else:
                        reply["status"] = "delivered"
                    return subprocess.CompletedProcess(cmd, 0, json.dumps(reply))

                class Client:
                    def call(self, name, payload):
                        calls.append(payload)
                        if len(calls) > 1:
                            return {"ok": True}
                        if isinstance(outcome, str):
                            exc = RuntimeError("dispatch")
                            exc.code = outcome
                            raise exc
                        if isinstance(outcome, Exception):
                            raise outcome
                        return outcome

                for _ in range(3):
                    mod.run_once(client=Client(), target_session_id="test",
                                 state_dir_path=Path(tmp), runner=runner)
                    item.update(message="计划已变化", reminders=["新提醒"])
                definite = isinstance(outcome, str) or outcome == {"ok": False}
                self.assertEqual(receipts, ["failed", "delivered"] if definite else ["unknown"])
                self.assertEqual([c["message"] for c in calls],
                                 [original, original if definite else "请接管 " + ref])
                self.assertEqual([c["target_session_id"] for c in calls], ["test", "test"])

    def test_unknown_after_scheduled_send_is_shared(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        ref = "example/project#1"
        item = {"ref": ref, "message": "首次派发", "boardHandoff": True, "target": "BUILD"}
        mod.run_dispatch_script = lambda **kw: {"toDispatch": [item]}

        class Client:
            def call(self, name, payload):
                if isinstance(outcome, Exception):
                    raise outcome
                return outcome

        for outcome in [TimeoutError(), {}, ConnectionError()]:
            commands = []

            def runner(cmd, **kwargs):
                commands.append(cmd[2:])
                status = "send" if cmd[-1] == "--scheduled" else "unknown"
                return subprocess.CompletedProcess(cmd, 0, json.dumps({"ref": ref, "status": status, "target":"BUILD"}))

            with tempfile.TemporaryDirectory() as tmp:
                result = mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp), runner=runner)
            self.assertEqual(result["dispatched"], [])
            self.assertEqual(commands, [[ref, "--scheduled"], [ref, "--receipt", "unknown"]])

    def test_unknown_receipt_only_reconciles_once(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        item = {"ref": "example/project#1", "message": "派发"}
        mod.run_dispatch_script = lambda **kw: {"toDispatch": [item, item]}
        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload["message"])
                return {}

        with tempfile.TemporaryDirectory() as tmp:
            for _ in range(3):
                mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0], "派发")
        self.assertTrue(calls[1].startswith("请接管"))

    def test_needs_format_and_ui_mockup_unconfirmed_receipt_retries_next_round(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        fmt_ref = "example/project#10"
        ui_ref = "example/project#11"
        base_report = lambda version="v1": {
            "toDispatch": [],
            "needs_format": [{"ref": fmt_ref, "reason": "缺范围章节", "bodyVersion": version}],
            "needs_ui_mockup": [{"ref": ui_ref, "reason": "缺界面稿", "bodyVersion": version}],
        }
        mod.run_dispatch_script = lambda **kw: base_report("v1")

        # 1) 回执丢失（{} / 缺 ok / TimeoutError）：记未确认；核对未入队才重发，已入队/已处理绝不重复启动
        for lost_receipt in ({}, {"target_session_id": "test"}, TimeoutError("timeout")):
            with self.subTest(lost_receipt=lost_receipt), tempfile.TemporaryDirectory() as tmp:
                calls = []
                verified = []

                class Client:
                    def call(self, name, payload):
                        calls.append(payload)
                        if len(calls) <= 2:
                            if isinstance(lost_receipt, Exception):
                                raise lost_receipt
                            return lost_receipt
                        return {"ok": True}

                r1 = mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
                self.assertEqual(r1["needs_format"], [])
                self.assertEqual(r1["needs_ui_mockup"], [])
                self.assertEqual([(f["kind"], f["reason"]) for f in r1["failed"]],
                                 [("needs_format", "unconfirmed"), ("needs_ui_mockup", "unconfirmed")])
                self.assertFalse((Path(tmp) / mod.STATE_FILE_NAME).exists())

                # 核对结果为未排队（False）→ 下一轮重发并确认落盘
                r2 = mod.run_once(
                    client=Client(), target_session_id="test", state_dir_path=Path(tmp),
                    verify_aux_delivered=lambda **kw: (verified.append(kw["key"]), False)[1],
                )
                self.assertEqual(r2["failed"], [])
                self.assertEqual(r2["needs_format"], [fmt_ref])
                self.assertEqual(r2["needs_ui_mockup"], [ui_ref])
                self.assertEqual(len(verified), 2)
                self.assertEqual(len(calls), 4)
                state = json.loads((Path(tmp) / mod.STATE_FILE_NAME).read_text(encoding="utf-8"))
                self.assertIn(fmt_ref + "|v1", state["needs_format"])
                self.assertIn(ui_ref + "|v1", state["needs_ui_mockup"])

                # 同一「根单 + 动作 + 正文版本」再次出现时不重复启动
                r3 = mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
                self.assertEqual(len(calls), 4)
                self.assertEqual(r3["needs_format"], [])
                self.assertEqual(r3["needs_ui_mockup"], [])

                # 正文版本变更（v2）后允许再次派发
                mod.run_dispatch_script = lambda **kw: base_report("v2")
                r4 = mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
                self.assertEqual(len(calls), 6)
                self.assertEqual(r4["needs_format"], [fmt_ref])
                self.assertEqual(r4["needs_ui_mockup"], [ui_ref])
                mod.run_dispatch_script = lambda **kw: base_report("v1")

        # 1b) 回执丢失后，核对发现 BUILD 已排队或已处理（True）→ 绝不重发
        with tempfile.TemporaryDirectory() as tmp:
            calls = []

            class LostClient:
                def call(self, name, payload):
                    calls.append(payload)
                    return {}

            mod.run_once(client=LostClient(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual(len(calls), 2)
            r_dedup = mod.run_once(
                client=LostClient(), target_session_id="test", state_dir_path=Path(tmp),
                verify_aux_delivered=lambda **kw: True,
            )
            self.assertEqual(len(calls), 2)
            self.assertEqual(r_dedup["failed"], [])
            state = json.loads((Path(tmp) / mod.STATE_FILE_NAME).read_text(encoding="utf-8"))
            self.assertIn(fmt_ref + "|v1", state["needs_format"])
            self.assertIn(ui_ref + "|v1", state["needs_ui_mockup"])

        # 2) 错误目标（target_session_id 不符）：不落盘、记 wrong_target、下轮重试到 BUILD
        with tempfile.TemporaryDirectory() as tmp:
            calls = []

            class WrongTargetClient:
                def call(self, name, payload):
                    calls.append(payload)
                    return {"ok": True, "target_session_id": "wrong-session"} if len(calls) <= 2 else {"ok": True, "target_session_id": "test"}

            r1 = mod.run_once(client=WrongTargetClient(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual([(f["kind"], f["reason"]) for f in r1["failed"]],
                             [("needs_format", "wrong_target"), ("needs_ui_mockup", "wrong_target")])
            self.assertFalse((Path(tmp) / mod.STATE_FILE_NAME).exists())
            r2 = mod.run_once(client=WrongTargetClient(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual(r2["failed"], [])
            self.assertEqual(r2["needs_format"], [fmt_ref])
            self.assertEqual(r2["needs_ui_mockup"], [ui_ref])

        # 3) 明确拒绝（ok: False / HOST_NOT_READY）：不落盘、记 rejected、下轮直接重试
        for rejected in ({"ok": False, "target_session_id": "test"}, {"code": "HOST_NOT_READY"}):
            with self.subTest(rejected=rejected), tempfile.TemporaryDirectory() as tmp:
                calls = []

                class RejectedClient:
                    def call(self, name, payload):
                        calls.append(payload)
                        return rejected if len(calls) <= 2 else {"ok": True}

                r1 = mod.run_once(client=RejectedClient(), target_session_id="test", state_dir_path=Path(tmp))
                self.assertEqual([(f["kind"], f["reason"]) for f in r1["failed"]],
                                 [("needs_format", "rejected"), ("needs_ui_mockup", "rejected")])
                self.assertFalse((Path(tmp) / mod.STATE_FILE_NAME).exists())
                r2 = mod.run_once(client=RejectedClient(), target_session_id="test", state_dir_path=Path(tmp))
                self.assertEqual(r2["failed"], [])
                self.assertEqual(r2["needs_format"], [fmt_ref])
                self.assertEqual(r2["needs_ui_mockup"], [ui_ref])

        # 4) 仅返回 target_session_id + wake_kind（无 ok 键）时必须待核
        with tempfile.TemporaryDirectory() as tmp:
            class QueuedClient:
                def call(self, name, payload):
                    return {"target_session_id": "test", "wake_kind": "queued"}

            r_ok = mod.run_once(client=QueuedClient(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual([x["reason"] for x in r_ok["failed"]], ["unconfirmed"] * 2)
            self.assertEqual(r_ok["needs_format"], [])
            self.assertEqual(r_ok["needs_ui_mockup"], [])

    def test_daily_todo_and_lost_aux_default_path(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        ref = "example/project#1"
        item = {"ref": ref, "message": "首次派发", "boardHandoff": True, "target": "BUILD"}
        aux = {"ref": "example/project#2", "reason": "缺范围", "bodyVersion": "v1"}
        mod.run_dispatch_script = lambda **kw: {"toDispatch": [item], "needs_format": [aux]}
        mod.board_handoff = lambda *args, **kw: {"status": "todo", "ref": ref}
        messages = []

        class Client:
            def call(self, name, payload):
                messages.append(payload["message"])
                return {} if messages[-1].startswith("补格式") else {"target_session_id": "test", "wake_kind": "queued"}

        with tempfile.TemporaryDirectory() as tmp:
            def run():
                return mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual(run()["digest_sent"], [ref])
            self.assertEqual(run()["digest_sent"], [])
            self.assertEqual(run()["todo"], [ref])
            self.assertEqual(len(messages), 3)
            self.assertIn("每日待办", messages[0])
            self.assertIn("只核实", messages[2])
            stamp = messages[1].split()[-1]
            self.assertEqual(mod.verify_aux(Path(tmp), stamp, "received"), 0)
            self.assertEqual(run()["failed"], [])
            self.assertEqual(len(messages), 3)

    def test_night_issue_processed_on_0900_first_round(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        night_ref = "example/project#20"
        fmt_ref = "example/project#21"
        mod.run_dispatch_script = lambda **kw: {
            "toDispatch": [{"ref": night_ref, "target": "BUILD", "message": f"批准执行 {night_ref}"}],
            "needs_format": [{"ref": fmt_ref, "reason": "缺依赖"}],
        }
        old_win = os.environ.get("BUILD_ACCEPT_QUIET_WINDOW")
        old_tz = os.environ.get("BUILD_ACCEPT_QUIET_TZ")
        try:
            os.environ["BUILD_ACCEPT_QUIET_WINDOW"] = ""
            os.environ["BUILD_ACCEPT_QUIET_TZ"] = "Asia/Shanghai"
            quiet_at_0200 = mod.check_quiet_window(["--now", "2026-12-18T02:00:00+08:00"])
            self.assertIsNotNone(quiet_at_0200)
            self.assertEqual(quiet_at_0200["skipped"], "quiet_window")

            at_0900 = mod.check_quiet_window(["--now", "2026-12-18T09:00:00+08:00"])
            self.assertIsNone(at_0900)
        finally:
            if old_win is None:
                os.environ.pop("BUILD_ACCEPT_QUIET_WINDOW", None)
            else:
                os.environ["BUILD_ACCEPT_QUIET_WINDOW"] = old_win
            if old_tz is None:
                os.environ.pop("BUILD_ACCEPT_QUIET_TZ", None)
            else:
                os.environ["BUILD_ACCEPT_QUIET_TZ"] = old_tz

        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload)
                return {"ok": True}

        with tempfile.TemporaryDirectory() as tmp:
            res = mod.run_once(client=Client(), target_session_id="test", state_dir_path=Path(tmp))
            self.assertEqual(res["dispatched"], [night_ref])
            self.assertEqual(res["needs_format"], [fmt_ref])
            self.assertEqual(res["failed"], [])
            self.assertEqual([c["target_session_id"] for c in calls], ["test", "test"])


if __name__ == "__main__":
    unittest.main()
