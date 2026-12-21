"""Exercise the same syntax entry point as Personal CI in isolated repositories."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


CHECK = Path(__file__).resolve().with_name('check-content.py')


class SyntaxTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        subprocess.run(['git', 'init', '-q'], cwd=self.root, check=True)

    def track(self, name, source):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source, encoding='utf-8')
        subprocess.run(['git', 'add', '--', name], cwd=self.root, check=True)

    def check(self):
        return subprocess.run([sys.executable, CHECK, 'syntax'], cwd=self.root,
                              text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def test_errors_identify_the_file_and_clear_after_repair(self):
        for name, bad, good in [
            ('nested/bad name.sh', '#!/bin/bash\nif then\n', '#!/bin/bash\ntrue\n'),
            ('pkg/bad.py', 'def bad(:\n', 'x = 1\n'),
            ('tools/bad.mjs', 'export const = 1;', 'export const x = 1;'),
            ('lint.py', 'print(missing)\n', 'print(1)\n'),
            ('lint.sh', '#!/bin/bash\nunused=1\n', '#!/bin/bash\ntrue\n'),
        ]:
            with self.subTest(name=name):
                self.track(name, bad)
                result = self.check()
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn(name, result.stdout)
                self.track(name, good)
                result = self.check()
                self.assertEqual(result.returncode, 0, result.stdout)

    def test_zsh_shebang_selects_zsh_and_checks_syntax(self):
        for shebang in ('#!/bin/zsh', '#!/usr/bin/env zsh'):
            with self.subTest(shebang=shebang):
                self.track('check.sh', shebang + '\nprint -l **/*.txt(.N)\n')
                result = self.check()
                self.assertEqual(result.returncode, 0, result.stdout)
                self.track('check.sh', shebang + '\nif then\n')
                result = self.check()
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn('check.sh', result.stdout)

    def test_only_exact_fixture_directories_are_excluded(self):
        self.track('main.py', 'x = 1')
        self.track('tests/fixtures/broken.py', 'x = ')
        self.track('pkg/tests/fixtures/broken.sh', 'if then')
        self.track('skills/example/tests/fixtures/broken.js', 'const x = ;')
        self.track('tests/fixtures/broken.mjs', 'export const = ;')
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.track('tests/fixtures-extra/broken.cjs', 'const x = ;')
        result = self.check()
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn('fixtures-extra/broken.cjs', result.stdout)


if __name__ == '__main__':
    unittest.main()
