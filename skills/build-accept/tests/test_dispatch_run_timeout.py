"""dispatch-run.py 调用 dispatch.mjs 的可配置超时与上限截断测试（#776 SC1）。

验证：
- 不设环境变量时默认超时 240 秒（不与外层 300 秒相同，留 60 秒给投递/回填/收锁）；
- BUILD_DISPATCH_TIMEOUT_SEC 设为 200 时使用 200 秒；
- BUILD_DISPATCH_TIMEOUT_SEC 设为 400 时按外层整轮预算减 60 秒（240 秒）截断；
- 非法值（0 / 负数 / 非整数）直接报 DispatchRunError；
- 子进程超时报错包含实际上限秒数与已用时间。
"""
import importlib.util
import json
import os
import subprocess
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "dispatch-run.py"


def load_module():
    spec = importlib.util.spec_from_file_location("dispatch_run_timeout_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class DispatchRunTimeoutTest(unittest.TestCase):
    def _clean_env(self, extra=None):
        env = {k: v for k, v in os.environ.items() if k != "BUILD_DISPATCH_TIMEOUT_SEC"}
        if extra:
            env.update(extra)
        return env

    def test_default_timeout_is_240_seconds(self):
        mod = load_module()
        captured = {}

        def fake_runner(cmd, **kwargs):
            captured["cmd"] = cmd
            captured["timeout"] = kwargs.get("timeout")
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"toDispatch": []}), stderr="")

        with mock.patch.dict(os.environ, self._clean_env(), clear=True):
            result = mod.run_dispatch_script(dry_run=True, runner=fake_runner)

        self.assertEqual(result, {"toDispatch": []})
        self.assertEqual(captured["timeout"], 240)
        self.assertEqual(mod.DEFAULT_DISPATCH_TIMEOUT_SEC, 240)
        self.assertLessEqual(captured["timeout"], mod.OUTER_ROUND_BUDGET_SEC - 60)

    def test_env_override_within_cap_is_applied(self):
        mod = load_module()
        captured = {}

        def fake_runner(cmd, **kwargs):
            captured["timeout"] = kwargs.get("timeout")
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")

        with mock.patch.dict(os.environ, self._clean_env({"BUILD_DISPATCH_TIMEOUT_SEC": "200"}), clear=True):
            mod.run_dispatch_script(dry_run=True, runner=fake_runner)

        self.assertEqual(captured["timeout"], 200)

    def test_env_override_above_cap_is_clamped_to_240(self):
        mod = load_module()
        captured = {}

        def fake_runner(cmd, **kwargs):
            captured["timeout"] = kwargs.get("timeout")
            return subprocess.CompletedProcess(cmd, 0, stdout="{}", stderr="")

        with mock.patch.dict(os.environ, self._clean_env({"BUILD_DISPATCH_TIMEOUT_SEC": "400"}), clear=True):
            mod.run_dispatch_script(dry_run=True, runner=fake_runner)

        self.assertEqual(captured["timeout"], 240)
        self.assertEqual(mod.resolve_dispatch_timeout_sec("400", outer_budget_sec=300), 240)
        self.assertEqual(mod.resolve_dispatch_timeout_sec("220", outer_budget_sec=240), 180)

    def test_invalid_env_value_fails_loudly(self):
        mod = load_module()
        for bad in ("0", "-10", "abc", "12.5"):
            with self.subTest(bad=bad):
                with mock.patch.dict(os.environ, self._clean_env({"BUILD_DISPATCH_TIMEOUT_SEC": bad}), clear=True):
                    with self.assertRaises(mod.DispatchRunError):
                        mod.resolve_dispatch_timeout_sec()

    def test_timeout_error_includes_actual_limit_and_elapsed(self):
        mod = load_module()

        def timeout_runner(cmd, **kwargs):
            raise subprocess.TimeoutExpired(cmd=cmd, timeout=kwargs["timeout"])

        with mock.patch.dict(os.environ, self._clean_env({"BUILD_DISPATCH_TIMEOUT_SEC": "200"}), clear=True):
            with self.assertRaises(mod.DispatchRunError) as ctx:
                mod.run_dispatch_script(dry_run=True, runner=timeout_runner)

        msg = str(ctx.exception)
        self.assertIn("200", msg)
        self.assertIn("上限", msg)
        self.assertIn("已用", msg)

        with mock.patch.dict(os.environ, self._clean_env({"BUILD_DISPATCH_TIMEOUT_SEC": "400"}), clear=True):
            with self.assertRaises(mod.DispatchRunError) as ctx_clamped:
                mod.run_dispatch_script(dry_run=True, runner=timeout_runner)

        clamped_msg = str(ctx_clamped.exception)
        self.assertIn("240", clamped_msg)
        self.assertNotIn("400", clamped_msg)


if __name__ == "__main__":
    unittest.main()
