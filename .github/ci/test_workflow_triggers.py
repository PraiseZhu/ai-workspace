"""Tests for .github/ci/check-workflow-triggers.py (PraiseZhu/ai-workspace#243 SC2).

Run: python3 -B -m unittest discover -s .github/ci -p 'test_*.py'
"""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
SCRIPT = HERE / 'check-workflow-triggers.py'


def _load_checker():
    spec = importlib.util.spec_from_file_location('check_workflow_triggers', SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


checker = _load_checker()

SAFE_WORKFLOW = """\
name: Safe CI
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - run: echo ok
"""


class WorkflowTriggerCheckTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def write_workflow(self, name: str, content: str) -> Path:
        wf = self.root / '.github' / 'workflows' / name
        wf.parent.mkdir(parents=True, exist_ok=True)
        wf.write_text(content, encoding='utf-8')
        return wf

    def test_existing_repo_workflows_pass(self):
        self.assertEqual(checker.check_workflows(REPO_ROOT), [])
        res = subprocess.run(
            [sys.executable, str(SCRIPT), str(REPO_ROOT)],
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn('no pull_request_target or self-hosted runners found', res.stdout)

    def test_clean_workflow_passes(self):
        self.write_workflow('ci.yml', SAFE_WORKFLOW)
        self.assertEqual(checker.check_workflows(self.root), [])

    def test_rejects_pull_request_target_mapping(self):
        self.write_workflow(
            'bad-prt.yml',
            """\
name: Unsafe PRT
on:
  pull_request_target:
    types: [opened]
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - run: echo bad
""",
        )
        errors = checker.check_workflows(self.root)
        self.assertTrue(any('pull_request_target' in e for e in errors), errors)
        res = subprocess.run([sys.executable, str(SCRIPT), str(self.root)], capture_output=True, text=True)
        self.assertEqual(res.returncode, 1)
        self.assertIn('pull_request_target', res.stderr)

    def test_rejects_pull_request_target_list_and_string(self):
        self.write_workflow(
            'list.yml',
            'name: List\non: [push, pull_request_target]\njobs:\n  j:\n    runs-on: ubuntu-24.04\n    steps: []\n',
        )
        self.write_workflow(
            'str.yml',
            'name: Str\non: pull_request_target\njobs:\n  j:\n    runs-on: ubuntu-24.04\n    steps: []\n',
        )
        errors = checker.check_workflows(self.root)
        self.assertEqual(len(errors), 2, errors)

    def test_rejects_self_hosted_runner_forms(self):
        self.write_workflow(
            'sh-str.yml',
            'name: SelfHostedStr\non: [push]\njobs:\n  build:\n    runs-on: self-hosted\n    steps: []\n',
        )
        self.write_workflow(
            'sh-list.yml',
            'name: SelfHostedList\non: [push]\njobs:\n  build:\n    runs-on: [self-hosted, linux]\n    steps: []\n',
        )
        self.write_workflow(
            'sh-dict.yml',
            'name: SelfHostedDict\non: [push]\njobs:\n  build:\n    runs-on:\n      labels: [self-hosted, x64]\n    steps: []\n',
        )
        self.write_workflow(
            'sh-matrix.yml',
            """\
name: SelfHostedMatrix
on: [push]
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-24.04, self-hosted]
    runs-on: ${{ matrix.os }}
    steps: []
""",
        )
        self.write_workflow(
            'sh-matrix-list.yml',
            """\
name: SelfHostedMatrixList
on: [push]
jobs:
  build:
    strategy:
      matrix:
        os: [ubuntu-24.04, self-hosted]
    runs-on:
      - ${{ matrix.os }}
      - linux
    steps: []
""",
        )
        self.write_workflow(
            'sh-matrix-dict.yml',
            """\
name: SelfHostedMatrixDict
on: [push]
jobs:
  build:
    strategy:
      matrix:
        lbl: [self-hosted]
    runs-on:
      labels: ${{ matrix.lbl }}
    steps: []
""",
        )
        errors = checker.check_workflows(self.root)
        self.assertEqual(len(errors), 6, errors)
        for err in errors:
            self.assertIn('self-hosted', err)
        res = subprocess.run([sys.executable, str(SCRIPT), str(self.root)], capture_output=True, text=True)
        self.assertEqual(res.returncode, 1)

    def test_fails_closed_on_invalid_yaml_or_missing_workflows(self):
        self.assertTrue(checker.check_workflows(self.root))
        self.write_workflow('broken.yml', 'on: [\n  unclosed')
        errors = checker.check_workflows(self.root)
        self.assertTrue(any('invalid YAML' in e for e in errors), errors)


if __name__ == '__main__':
    unittest.main()
