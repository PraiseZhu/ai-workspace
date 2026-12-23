import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/run-tests.mjs', import.meta.url));

function fixture(t, count) {
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < count; i++) writeFileSync(join(dir, `case-${i}.test.mjs`), '');
  writeFileSync(join(dir, 'test_tick_continuation.py'), [
    'import unittest',
    'class Tick(unittest.TestCase):',
    '    def test_tick(self):',
    '        print("python-ran")',
  ].join('\n'));
  return dir;
}

function run(dir, entry = script) {
  // 子进程要真正启动独立的 node --test，不能继承父测试的嵌套运行标记。
  const env = { ...process.env, RUN_TESTS_DIR: dir };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [entry], {
    encoding: 'utf8',
    env,
  });
}

test('28 个顶层测试不足，下级目录与同名目录都不能凑数', (t) => {
  const dir = fixture(t, 28);
  mkdirSync(join(dir, 'dir.test.mjs'));
  writeFileSync(join(dir, 'dir.test.mjs', 'nested.test.mjs'), '');
  const r = run(dir);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /至少需要 29 .*实际发现 28/);
  assert.equal(r.stdout, '');
});

test('足够的 Node 测试也不能掩盖 Python 测试缺失', (t) => {
  const dir = fixture(t, 30);
  rmSync(join(dir, 'test_tick_continuation.py'));
  writeFileSync(join(dir, 'test_other.py'), '');
  const r = run(dir);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /缺少 test_tick_continuation\.py/);
});

test('达到下限时通过软链启动，实际执行 Node 和 Python 测试', (t) => {
  const dir = fixture(t, 29);
  const link = join(dir, 'linked runner.mjs');
  symlinkSync(script, link);
  writeFileSync(join(dir, 'case-0.test.mjs'), 'console.log("node-ran")');
  writeFileSync(join(dir, 'test_extra.py'), [
    'import unittest',
    'class Extra(unittest.TestCase):',
    '    def test_extra(self):',
    '        print("extra-python-ran")',
  ].join('\n'));
  const r = run(dir, link);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /node-ran/);
  assert.match(r.stdout, /python-ran/);
  assert.match(r.stdout, /extra-python-ran/);
  assert.ok(r.stdout.includes('31 file(s) run, all pass (exit 0)'));
});

test('自动执行新加的顶层测试，传递失败，忽略嵌套测试与无关文件', (t) => {
  const dir = fixture(t, 29);
  mkdirSync(join(dir, 'nested'));
  writeFileSync(join(dir, 'nested', 'test_nested.py'), 'raise Exception("unexpected-nested")');
  writeFileSync(join(dir, 'helper.py'), 'raise Exception("unexpected-file")');
  writeFileSync(join(dir, 'nested', 'ignored.test.mjs'), 'throw Error("unexpected-nested")');
  writeFileSync(join(dir, 'ignored.mjs'), 'throw Error("unexpected-file")');
  writeFileSync(join(dir, 'new.test.mjs'), 'throw Error("new-test-ran")');
  const r = run(dir);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout + r.stderr, /new-test-ran/);
  assert.doesNotMatch(r.stdout + r.stderr, /unexpected-(nested|file)/);
  assert.ok(r.stdout.includes('31 file(s) run, FAIL (exit 1)'));
});
