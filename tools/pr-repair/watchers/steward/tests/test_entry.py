import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class EntryTest(unittest.TestCase):
    def test_unknown_and_old_ack(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            program = root / "watchers/steward/bin"
            shutil.copytree(ROOT / "bin", program)
            profile = root / "profile.json"
            profile.write_text(json.dumps(dict(authors=["alice"], repos=["demo/old"],
                                               retiredRepos=["demo/old"], stateDir="data")))
            env = dict(HOME=temp, PATH=os.environ["PATH"], STEWARD_PROFILE=str(profile),
                       CINDY_SCRIPT_PROTOCOL="1", PYTHONDONTWRITEBYTECODE="1")
            fake = root / "gh"
            fake.write_text("#!/bin/sh\necho \"$2\" >> \"$HOME/calls\"\nexit 1\n")
            fake.chmod(0o700)
            env["PATH"] = temp + os.pathsep + env["PATH"]
            order = dict(id="a"*64, head="b"*40, pr="demo/tool#1", type="nudge",
                         attempts=0, delivered=False, payload={}, reason="test", dispatch="pending")
            from datetime import datetime, timezone
            order["created_at"] = datetime.now(timezone.utc).isoformat()
            orders = root / "data/outbox/orders"
            orders.mkdir(parents=True)
            (orders / (order["id"] + ".json")).write_text(json.dumps(order))
            start = dict(protocol="cindy-script/1", type="start", context=dict(targetSessionId="fake"))

            def run():
                return subprocess.run([sys.executable, str(program / "steward-script.py")],
                                      cwd=root, input=json.dumps(start)+"\n", env=env,
                                      text=True, capture_output=True, timeout=20)
            first = run()
            self.assertNotEqual(first.returncode, 0)
            call = json.loads(first.stdout)
            self.assertEqual(call["method"], "sessions.dispatch")
            self.assertIn("TRANSPORT_CLOSED", first.stderr)
            second = run()
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertIn("投递未知 1", json.loads(second.stdout)["resultText"])
            self.assertIn("发现错误 0 处", json.loads(second.stdout)["resultText"])
            calls = root / "calls"
            if calls.exists():
                self.assertNotIn("repos/demo/old/", calls.read_text())
            cmd = call["params"]["message"].split("回执命令：")[1].split(" --result")[0].split()
            for _ in range(2):
                result = subprocess.run(cmd + ["--result", "delivered"], env=env, cwd=root,
                                        capture_output=True, text=True, check=True)
                self.assertEqual(json.loads(result.stdout)["id"], order["id"])
            self.assertIn("投递未知 0", json.loads(run().stdout)["resultText"])


if __name__ == "__main__":
    unittest.main()
