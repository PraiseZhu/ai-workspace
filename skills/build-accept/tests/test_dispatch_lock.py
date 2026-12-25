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
import time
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
        mod._LOCAL_VALUES = {"device_ids": {"m4-pro":"a"*64, "m3max":"a"*64},
                             "session_ids":{"independent_lead":"independent"}}
        items = [dict(ref=direct, target="independent_lead", message="独立", boardHandoff=True),
                 dict(ref=root, target="BUILD", message="总", boardHandoff=True)]
        mod.run_dispatch_script = lambda **kw: {"toDispatch":items}
        sent, delivered = [], set()

        class Client:
            def call(self, name, payload):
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
            for actual in (None, "BUILD"):
                self.assertEqual(run()["failed"][0]["ref"],direct)
                self.assertEqual(sent, ["build"])
                self.assertEqual(delivered, {root})
            actual = "independent_lead"
            self.assertEqual(run()["dispatched"], [direct])
            self.assertFalse(run()["dispatched"])
            self.assertEqual(sent, ["build","independent"])

    def test_direct_delivery(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        names = ["toDispatch", "takeovers", "needs_format", "needs_ui_mockup"]
        report = {key: [dict(ref=f"org/repo#{i}", target="independent_lead", reason="缺项", message=key)]
                  for i, key in enumerate(names, 1)}
        mod.run_dispatch_script = lambda **kw: report
        calls = []

        class Client:
            def call(self, name, payload):
                calls.append(payload)
                return {"session_id": "relay"} if payload.get("silent") else {"ok": True}

        for lead, expected in [("lead", None), ("b"*64+"::lead", "lead"), ("", "stop"), ("build", "stop"), ("bad id", "stop")]:
            mod._LOCAL_VALUES = {"device_ids": {"m3max": "a"*64, "m4-pro": "b"*64},
                                 "session_ids": {"independent_lead": lead}}
            calls.clear()
            with tempfile.TemporaryDirectory() as tmp:
                result = mod.run_once(client=Client(), target_session_id="build", state_dir_path=Path(tmp))
                if expected == "stop":
                    self.assertEqual(len(result["failed"]), 4)
                    self.assertFalse(calls)
                    continue
                if expected is None:
                    self.assertEqual(result["dispatched"], [])
                    self.assertEqual(len(result["waiting"]), 4)
                    folder = Path(tmp) / "relay"
                    markers = list(folder.iterdir())
                    self.assertEqual(len(markers), 4)
                    for marker in markers:
                        (folder / json.loads(marker.read_text())["nonce"]).write_text("ARCHIVED")
                    calls.clear()
                    result = mod.run_once(client=Client(), target_session_id="build", state_dir_path=Path(tmp))
                    self.assertFalse(result["dispatched"])
                    self.assertTrue(any("toDispatch" in c["message"] for c in calls))
                    self.assertFalse(result["failed"])
                    for marker in markers:
                        (folder / json.loads(marker.read_text())["nonce"]).write_text("delivered")
                    result = mod.run_once(client=Client(), target_session_id="build", state_dir_path=Path(tmp))
                self.assertEqual(len(result["dispatched"]), 2)
            self.assertEqual(len(calls), 4)
            for call in calls:
                self.assertEqual(call.get("target_session_id"), expected)
                if expected is None:
                    self.assertTrue(call["silent"])
                    self.assertIn("a"*64+"::lead", call["message"])
            self.assertEqual(mod.dispatch_payload({}, "总单", "build", mod._LOCAL_VALUES)["target_session_id"], "build")


    def test_relay_generation(self):
        mod = load_module()
        mod._LOCAL_VALUES = {"device_ids": {"m3max": "a"*64}, "session_ids": {"independent_lead": "lead"}}
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        item = dict(ref="org/project#1", target="independent_lead", message="start")
        report = {"toDispatch": [item]}
        mod.run_dispatch_script = lambda **kw: report
        class Client:
            def call(self, name, payload):
                return self.rc
        client = Client()
        with tempfile.TemporaryDirectory() as tmp:
            def run(dry=False):
                return mod.run_once(client=client, dry_run=dry, target_session_id="build", state_dir_path=Path(tmp))
            self.assertFalse(run(True)["waiting"])
            client.rc = {}
            self.assertTrue(run()["failed"])
            client.rc = {"session_id":"relay"}
            self.assertTrue(run()["waiting"])
            folder = Path(tmp) / "relay"
            marker, = folder.iterdir()
            (folder / json.loads(marker.read_text())["nonce"]).write_text("delivered")
            report["toDispatch"] = []
            run()
            report["toDispatch"] = [item]
            self.assertTrue(run()["waiting"])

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
        self.assertEqual(commands, [[ref, "--scheduled"], [ref, "--scheduled"],
                                    [ref, "--receipt", "delivered"]])

    def test_shared_relay_single_pending(self):
        mod = load_module()
        mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
        mod._LOCAL_VALUES = {"device_ids": {"m3max": "a"*64, "m4-pro": "b"*64},
                             "session_ids": {"independent_lead": "lead"}}
        ref = "example/project#1"
        item = dict(ref=ref, target="independent_lead", message="首次开工", boardHandoff=True)
        report = {"toDispatch": [item, item]}
        mod.run_dispatch_script = lambda **kw: report
        commands, calls = [], []

        def runner(cmd, **kwargs):
            commands.append(cmd[2:])
            if cmd[-1] == "--recheck":
                status = "verified"
            elif cmd[3:] != ["--scheduled"]:
                status = cmd[-1]
            elif len(commands) == 1 or commands[-2][1:] == ["--receipt", "failed"]:
                status = "send"
            else:
                status = "reconcile" if commands[-2][1:] == ["--receipt", "unknown"] else "pending"
            return subprocess.CompletedProcess(cmd, 0, json.dumps(dict(ref=ref, status=status, target="independent_lead")))

        class Client:
            def call(self, name, payload):
                calls.append(payload["message"])
                return {"session_id": "relay"}

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "relay"

            def run():
                return mod.run_once(client=Client(), target_session_id="test", state_dir_path=root, runner=runner)

            def finish(status):
                marker, = folder.iterdir()
                (folder / json.loads(marker.read_text())["nonce"]).write_text(status)
                report.update(toDispatch=[], queued=[{"ref":ref}])
                self.assertFalse(run()["dispatched"])
                self.assertTrue(marker.exists())
                report.update(toDispatch=[item], queued=[])
                return run()

            self.assertEqual(run()["waiting"], [ref])
            self.assertEqual(run()["waiting"], [ref])
            self.assertEqual(len(calls), 1)
            self.assertFalse((root / "dispatch-pending.json").exists())
            self.assertEqual(finish("failed")["receipts"], {ref: "failed"})
            self.assertIn("首次开工", calls[-1])
            for failure in ["ARCHIVED", "DELETED", "NOT_FOUND"]:
                self.assertEqual(finish(failure)["waiting"], [ref])
                self.assertIn("首次开工", calls[-1])
            for failure in ["unknown", "ARCHIVED"]:
                self.assertEqual(finish(failure)["waiting"], [ref])
                self.assertIn("禁止重复派单", calls[-1])
                self.assertNotIn("首次开工", calls[-1])
            self.assertEqual(finish("delivered")["dispatched"], [ref])
            self.assertEqual(commands, [[ref, "--scheduled"], [ref, "--receipt", "failed"],
                                        [ref, "--scheduled"], *[[ref, "--scheduled", "--recheck"]]*3,
                                        [ref, "--receipt", "unknown"], [ref, "--scheduled"],
                                        [ref, "--scheduled", "--recheck"], [ref, "--receipt", "delivered"]])
            self.assertFalse(list(folder.iterdir()))

    def test_relay_uncertain_then_local_reconciles_once(self):
        """跨机回执不明或超时后改走本地，也先写共享交接记录，只发一次对账。"""
        prefix = "看板交接 · "
        ref = "example/project#1"
        devices = {"m3max": "a"*64, "m4-pro": "b"*64}
        for trigger, local, relay_again in [("unknown", {}, False), ("timeout", TimeoutError(), False),
                                            ("unknown", {"ok": True}, False), ("unknown", None, True)]:
            mod = load_module()
            mod.read_granted_capabilities = lambda client: ["sessions.dispatch"]
            mod._LOCAL_VALUES = {"device_ids": devices, "session_ids": {"independent_lead": "lead"}}
            item = dict(ref=ref, target="independent_lead", message="首次开工", boardHandoff=True)
            mod.run_dispatch_script = lambda **kw: {"toDispatch": [item]}
            comments, sent = [], []

            # 按 board-handoff.mjs 的 reserve 规则维护根单上的共享交接记录。
            def runner(cmd, **kwargs):
                last = comments[-1] if comments else ""
                if prefix + "已投递" in comments:
                    status = "delivered"
                elif cmd[3:] == ["--scheduled"]:
                    status = "pending"
                    if not comments:
                        comments.append(prefix + "待投递")
                        status = "send"
                    elif last == prefix + "送达待核":
                        comments.append(prefix + "仅对账 1")
                        status = "reconcile"
                else:
                    status = cmd[-1]
                    state = prefix + ("已投递" if status == "delivered" else "送达待核")
                    if not (status == "unknown" and last.startswith(prefix + "仅对账")) and last != state:
                        comments.append(state)
                return subprocess.CompletedProcess(cmd, 0, json.dumps(dict(ref=ref, status=status, target="independent_lead")))

            class Client:
                def call(self, name, payload):
                    sent.append(payload)
                    if payload.get("silent"):
                        return {"session_id": "relay"}
                    if isinstance(local, Exception):
                        raise local
                    return local

            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                folder = root / "relay"

                def run():
                    return mod.run_once(client=Client(), target_session_id="test", state_dir_path=root, runner=runner)

                def conclude():
                    marker, = folder.iterdir()
                    if trigger == "timeout":
                        os.utime(marker, (time.time() - 700, time.time() - 700))
                    else:
                        (folder / json.loads(marker.read_text())["nonce"]).write_text("unknown")

                self.assertEqual(run()["waiting"], [ref])
                conclude()
                if not relay_again:
                    mod._LOCAL_VALUES = {"device_ids": devices, "session_ids": {}}
                    self.assertTrue(run()["failed"])
                    self.assertEqual(len(sent), 1)
                    mod._LOCAL_VALUES["session_ids"]["independent_lead"] = devices["m4-pro"] + "::lead"
                results = [run() for _ in range(2)]
                if relay_again:
                    conclude()
                results += [run() for _ in range(3)]
            reconciles = [p for p in sent if "禁止重复派单" in p["message"]]
            self.assertEqual(len(reconciles), 1, (trigger, local, [p["message"] for p in sent]))
            self.assertEqual(sum("首次开工" in p["message"] for p in sent), 1)
            self.assertIn(prefix + "仅对账 1", comments)
            self.assertEqual(comments.index(prefix + "送达待核") + 1, comments.index(prefix + "仅对账 1"))
            self.assertEqual(bool(results[0]["dispatched"]), local == {"ok": True})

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
                self.assertEqual(receipts, ["failed" if definite else "unknown", "delivered"])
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


if __name__ == "__main__":
    unittest.main()
