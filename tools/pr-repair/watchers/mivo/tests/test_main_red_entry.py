import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

ENTRY = Path(__file__).resolve().parents[1] / "bin" / "mivo-main-red-script.py"
spec = importlib.util.spec_from_file_location("patrol", ENTRY)
patrol = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patrol)


class Entry(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.env = dict(PATH=os.environ["PATH"], PRAISE_MERGE_STATE=folder.name,
                        PRAISE_MERGE_CONFIG=folder.name, MIVO_WATCHER_HOME=folder.name,
                        MIVO_MAIN_RED_REPO="org/plugin", MIVO_MAIN_RED_BUILD_SESSION="receiver",
                        MIVO_MAIN_RED_NIGHTLY_WORKFLOW="night.yml", GH_BIN=str(self.root / "fixture"))
        (self.root / "app.json").write_text('{"build_notify":{"session":"receiver"}}')
        fixture = self.root / "fixture"
        fixture.write_text("""#!/bin/sh
case "$2" in
  */checks.yml/*) cat "$MIVO_WATCHER_HOME/runs";;
  */night.yml/*) cat "$MIVO_WATCHER_HOME/night";;
  */jobs*) echo '{"jobs":[]}';;
  *) exit 5;;
esac
""")
        fixture.chmod(0o700)
        (self.root / "night").write_text('{"workflow_runs":[]}')
        self.calls = []
        self.receipt = {"target_session_id": "receiver"}
        self.run_data = dict(id=15, run_attempt=1, head_branch="main", event="push",
                             head_sha="a"*40, status="completed", conclusion="failure")

    def check(self):
        (self.root / "runs").write_text(json.dumps({"workflow_runs": [self.run_data]}))
        return patrol.run_patrol(self, env=self.env)

    def call(self, method, params):
        if method == "host.capabilities":
            return {"granted": ["sessions.dispatch"]}
        self.assertEqual(method, "sessions.dispatch")
        self.calls.append(params)
        if isinstance(self.receipt, Exception):
            raise self.receipt
        return self.receipt

    def emit_complete(self, text):
        self.assertEqual(json.loads(text)["repo"], "org/plugin")

    def test_fallback_alone(self):
        self.assertEqual(self.check()["delivered"], ["checks:red:15:1"])
        self.assertEqual(self.check()["delivered"], [])
        self.run_data.update(run_attempt=2, conclusion="success")
        self.assertEqual(self.check()["delivered"], ["checks:green:15:2"])
        self.assertEqual(len(self.calls), 2)

    def test_newer_nightly_success_does_not_suppress_main(self):
        nightly = dict(self.run_data, id=200, event="schedule", conclusion="success")
        (self.root / "night").write_text(json.dumps({"workflow_runs": [nightly]}))
        self.run_data["id"] = 100
        self.assertEqual(self.check()["delivered"], ["checks:red:100:1"])
        records = json.loads((self.root / "build-incidents.json").read_text())
        for track, kind, status in [("checks", "main_red", "sent"), ("nightly", "nightly_green", "observed")]:
            record = records["org/plugin|" + track]
            self.assertEqual((record["kind"], record["status"]), (kind, status))
        self.run_data.update(run_attempt=2, conclusion="success")
        self.assertEqual(self.check()["delivered"], ["checks:green:100:2"])
        self.assertEqual(len(self.calls), 2)

    def test_unknown_receipt(self):
        self.receipt = {"ok": True}
        for _ in range(2):
            with self.assertRaisesRegex(RuntimeError, "dispatch failed"):
                self.check()
        self.assertEqual(len(self.calls), 1)
        record = json.loads((self.root / "build-incidents.json").read_text())
        self.assertEqual(record["org/plugin|checks"]["status"], "pending")

    def test_unknown_does_not_block_recovery(self):
        self.receipt = {"ok": True}
        with self.assertRaisesRegex(RuntimeError, "dispatch failed"):
            self.check()
        self.receipt = {"target_session_id": "receiver"}
        self.run_data.update(run_attempt=2, conclusion="success")
        self.assertEqual(self.check()["delivered"], ["checks:green:15:2"])
        self.run_data.update(id=16, run_attempt=1, conclusion="failure")
        self.assertEqual(self.check()["delivered"], ["checks:red:16:1"])
        records = json.loads((self.root / "build-incidents.json").read_text())
        self.assertTrue(any(r["status"] == "pending" and r["runId"] == 15 for r in records.values()))

    def test_rejected_can_retry(self):
        self.receipt = RuntimeError("host unavailable")
        self.receipt.code = "HOST_NOT_READY"
        with self.assertRaisesRegex(RuntimeError, "dispatch failed"):
            self.check()
        self.receipt = {"target_session_id": "receiver"}
        self.assertEqual(self.check()["delivered"], ["checks:red:15:1"])

    def test_unknown_attempt(self):
        del self.run_data["run_attempt"]
        with self.assertRaisesRegex(RuntimeError, "GitHub read failed"):
            self.check()
        self.assertEqual(self.calls, [])
        self.assertEqual(json.loads((self.root / "build-unidentified.jsonl").read_text())["runId"], 15)

    def test_wrong_receiver(self):
        self.env["MIVO_MAIN_RED_BUILD_SESSION"] = "other"
        with self.assertRaisesRegex(RuntimeError, "接收方"):
            self.check()
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
