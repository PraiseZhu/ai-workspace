"""dispatch-run.py 的并发互斥锁：上一轮还持锁时，本轮必须整轮跳过，不派单、不碰状态文件。"""
import fcntl
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "dispatch-run.py"


def run_script(state_dir, extra_env=None):
    env = {k: v for k, v in os.environ.items() if k not in ("CINDY_SCRIPT_PROTOCOL", "XDT_MAKER_SCRIPT_PROTOCOL")}
    env["BUILD_ACCEPT_STATE_DIR"] = str(state_dir)
    env["HOME"] = str(state_dir)
    env.update(extra_env or {})
    return subprocess.run([sys.executable, "-B", str(SCRIPT)], capture_output=True, text=True, env=env, timeout=60)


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
                # 带上脚本模式环境变量：没有锁时脚本会继续往下跑（导入 cindy_script 会失败）
                res = run_script(d, {"CINDY_SCRIPT_PROTOCOL": "1"})
                after = snapshot(d)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(res.stdout.strip(), '{"skipped":"busy"}')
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


if __name__ == "__main__":
    unittest.main()
