import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4

BIN = Path(__file__).resolve().parents[1] / "bin"


class Reminder(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[5] / "_tmp"
        root.mkdir(exist_ok=True)
        tmp = tempfile.TemporaryDirectory(dir=root)
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        code = self.home / "isolated/bin"
        code.mkdir(parents=True)
        for name in ("protocol.py", "mivo-author-nudge-script.py", "mivo-author-nudge.mjs",
                     "profile.mjs", "mivo-main-red.mjs", "mivo-identity.mjs"):
            shutil.copy(BIN / name, code)
        spec = importlib.util.spec_from_file_location("entry", code / "mivo-author-nudge-script.py")
        self.entry = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.entry)
        (self.home / "mivo-author-nudge.mjs").write_text("throw Error('legacy')")
        config = self.home / "config"
        config.mkdir()
        mapping = config / "author-nudge-map.json"
        mapping.write_text(json.dumps({"groupId": str(uuid4()), "authors": {
            "writer": {"memberActorId": str(uuid4()), "name": "Writer"}}}))
        mapping.chmod(0o600)
        fake = self.home / "fake-gh"
        fake.write_text("""#!/usr/bin/env node
const head = 'a'.repeat(40);
const pulls = ['writer', 'missing', 'missing'].map((login, i) =>
  ({number:i+1, user:{login}, head:{sha:head}, draft:false}));
console.log(JSON.stringify(process.argv.at(-1).includes('state=open') ? pulls : [{
  state:'CHANGES_REQUESTED', user:{login:process.env.REVIEWER}, commit_id:head,
  body:'<!-- review-pr:gate-review kind=format head='+head+' -->'
}]));
""")
        fake.chmod(0o700)
        reviewer = subprocess.check_output(["node", "--input-type=module", "-e",
            "import {REVIEWER_BOT_LOGIN as login} from './mivo-identity.mjs';console.log(login)"],
            cwd=code, text=True).strip()
        self.env = dict(HOME=str(self.home), PATH=os.environ["PATH"], GH_BIN=str(fake),
                        MIVO_WATCHER_HOME=str(self.home), VIGIL_GH_LOGIN="owner", REVIEWER=reviewer,
                        MIVO_AUTHOR_NUDGE_REPO="example/project", MIVO_AUTHOR_NUDGE_SENDER_SESSION="device::sender",
                        MIVO_AUTHOR_NUDGE_BUILD_SESSION="build")
        self.state = self.home / "state/author-nudge.json"
        self.calls = []
        self.reply = {"ok": True, "target_session_id": "sender"}

    def call(self, method, params):
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch"]}
        self.assertEqual(method, "sessions.dispatch")
        self.calls.append(params)
        return self.reply if params.get("silent") else {"ok": True, "target_session_id": "build"}

    def emit_complete(self, result):
        self.summary = json.loads(result)

    def patrol(self):
        return self.entry.run_patrol(self, env=self.env)

    def test_routes_and_restart(self):
        self.patrol()
        self.assertEqual([p["target_session_id"] for p in self.calls], ["device::sender", "build"])
        self.assertIn('"as_teammate": true', self.calls[0]["message"])
        self.assertNotIn("send_group_message", self.calls[1]["message"])
        self.assertNotIn("silent", self.calls[1])
        self.assertEqual(self.summary["acceptedBySession"], 2)
        self.patrol()
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(json.loads(self.state.read_text())["missingReported"], ["missing"])

    def test_wrong_target_stays_unknown_across_restart(self):
        self.reply = {"ok": True, "target_session_id": "build"}
        for _ in range(2):
            with self.assertRaisesRegex(RuntimeError, "dispatch failed"):
                self.patrol()
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(json.loads(self.state.read_text())["nudges"], {})
        self.assertIn('"unknown"', Path(str(self.state) + ".dispatch").read_text())
        self.assertFalse(self.entry._receipt_matches_target({"ok": True}, "sender"))

    def test_rejection_is_retryable(self):
        for code in ("DISPATCH_FAIL", "AGENT_NOT_READY", "HOST_NOT_READY", "NOT_FOUND", "SESSION_NOT_FOUND",
                     "DELETED", "ARCHIVED", "PERMISSION_DENIED", "INVALID_ARGS", "RATE_LIMITED"):
            with self.subTest(code=code):
                state = self.home / "state" / (code + ".json")
                self.env["MIVO_AUTHOR_NUDGE_STATE_FILE"] = str(state)
                self.calls.clear()
                self.reply = {"ok": False, "errorCode": code}
                with self.assertRaisesRegex(RuntimeError, "dispatch failed"):
                    self.patrol()
                journal = Path(str(state) + ".dispatch")
                records = json.loads(journal.read_text())
                nudge = next(key for key in records if key.startswith("nudge:"))
                self.assertEqual(records[nudge]["status"], "failed")
                self.assertEqual(records["missing:missing"]["status"], "accepted")
                self.reply = {"ok": True, "target_session_id": "sender"}
                self.patrol()
                self.assertEqual(len(self.calls), 3)
                self.assertEqual(self.calls[0], self.calls[-1])
                self.assertEqual(json.loads(journal.read_text())[nudge]["status"], "accepted")

    def test_lock_and_same_destination(self):
        lock = Path(str(self.state) + ".lock")
        lock.mkdir(parents=True)
        with self.assertRaises(FileExistsError):
            self.patrol()
        lock.rmdir()
        self.env["MIVO_AUTHOR_NUDGE_BUILD_SESSION"] = "sender"
        with self.assertRaises(RuntimeError):
            self.patrol()
        self.assertFalse(lock.exists())
        self.assertEqual(self.calls, [])

    def test_script_protocol(self):
        frames = [{"type": "start", "context": {}}]
        for i, result in enumerate([{"granted": ["sessions.dispatch"]}, self.reply,
                                    {"ok": True, "target_session_id": "build"}], 1):
            frames.append({"type": "call_result", "id": f"py-{i}", "ok": True, "result": result})
        data = "".join(json.dumps(dict(frame, protocol="cindy-script/1")) + "\n" for frame in frames)
        proc = subprocess.run([sys.executable, "-B", self.entry.__file__], input=data, text=True,
                              capture_output=True, env=dict(self.env, CINDY_SCRIPT_PROTOCOL="1"), timeout=20)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        calls = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual([c["params"]["target_session_id"] for c in calls[1:-1]], ["device::sender", "build"])
        self.assertEqual(calls[-1]["type"], "complete")
        self.assertEqual(json.loads(calls[-1]["resultText"])["acceptedBySession"], 2)
