import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';

test('#707 失败末尾列出文件和用例，全过时仅保留原汇总', (t) => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const runner = new URL('../scripts/run-tests.mjs', import.meta.url);
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { runAllTests } from ${JSON.stringify(runner.href)}; process.exitCode = runAllTests(process.cwd());`],
  { cwd: tmp.root, encoding: 'utf8' });
  mkdirSync(join(tmp.root, 'tests', 'py'), { recursive: true });
  const file = join(tmp.root, 'tests', 'demo.test.mjs');
  const py = join(tmp.root, 'tests', 'py', 'test_demo.py');
  writeFileSync(join(tmp.root, 'tests', '__init__.py'), '');
  writeFileSync(join(tmp.root, 'tests', 'py', '__init__.py'), '');
  writeFileSync(file, "import test from 'node:test'; test('一号', () => { throw Error() }); test('二号', () => { throw Error() });");
  writeFileSync(py, 'import unittest\nclass Demo(unittest.TestCase):\n    def test_sample(self): self.fail()\n');
  const bad = run();
  assert.equal(bad.status, 1);
  const summary = bad.stderr.slice(bad.stderr.lastIndexOf('FAIL ('));
  assert.match(summary, /demo\.test\.mjs.*一号/);
  assert.match(summary, /demo\.test\.mjs.*二号/);
  assert.match(summary, /test_demo\.py.*test_sample/);
  writeFileSync(file, "import test from 'node:test'; test('成功', () => {});");
  writeFileSync(py, 'import unittest\nclass Demo(unittest.TestCase):\n    def test_sample(self): self.assertTrue(True)\n');
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /成功/);
  assert.match(good.stderr, /Ran 1 test/);
  assert.match(good.stdout, /ALL PASS\n$/);
  assert.doesNotMatch(good.stderr, /demo\.test\.mjs|test_demo\.py|FAIL/);
});
