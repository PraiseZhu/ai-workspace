import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBuild } from '../scripts/to-build.mjs';
import { withLock } from '../scripts/lib/state-lock.mjs';

const script = join(import.meta.dirname, '../scripts/to-build.mjs');
const base = { ref: 'test/app#8', topic: '发布', body: '请授权', kind: 'need-user', reason: 'admin-merge' };
function sandbox(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'to-build-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}
function cli(stateDir, overrides, rejection) {
  const args = Object.entries({ ...base, ...overrides }).flatMap(([k, v]) => v ? ['--' + k, v] : []);
  const res = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', env: { ...process.env, APPROVE_EXEC_STATE_DIR: stateDir },
  });
  assert.equal(res.status, rejection ? 2 : 0, res.stderr);
  if (rejection) {
    assert.equal(res.stdout, '');
    assert.match(res.stderr, rejection);
    return;
  }
  return JSON.parse(res.stdout).message.split('\n')[0];
}

test('四类首行与重复拒绝，按对象、主题和类型隔离', t => {
  const dir = sandbox(t);
  for (const [kind, label] of Object.entries({
    handoff: '交接验收', 'need-user': '需要用户点名', 'scope-change': '改总 issue 范围', incident: '事故或卡住',
  })) {
    assert.equal(cli(dir, { kind }), '[批准执行] ' + label + ' ' + base.ref);
    cli(dir, { kind, body: '同题追问' }, /重复/);
  }
  cli(dir, { ref: 'test/app#9' });
  cli(dir, { topic: '回滚' });
  const incident = { kind: 'incident', ref: null, session: 'fix-a' };
  assert.equal(cli(dir, incident), '[批准执行] 事故或卡住');
  cli(dir, incident, /重复/);
  cli(dir, { ...incident, session: 'fix-b' });
});

test('五类点名原因及 direct、结案限制', t => {
  const dir = sandbox(t);
  for (const reason of [null, 'baseline-failure', 'tradeoff']) cli(dir, { reason }, /reason/);
  for (const reason of ['admin-merge', 'skip-gate', 'change-ci', 'user-action', 'visual-confirm']) {
    assert.equal(cli(dir, { reason, topic: reason }), '[批准执行] 需要用户点名 ' + base.ref);
  }
  cli(dir, { mode: 'direct', kind: 'scope-change' }, /direct/);
  for (const kind of ['incident', 'scope-change', 'need-user']) {
    for (const [field, text] of [['topic', '已答复'], ['body', '结案'], ['body', '已解决'], ['ref', 'a/b#3无需再处理']]) {
      cli(dir, { kind, [field]: text }, /结案/);
    }
  }
});

test('窗口从成功生成起算，拒绝不续期，锁和状态异常必须保留原文件', t => {
  const stateDir = sandbox(t);
  const send = now => toBuild({ ...base, now, stateDir, timeoutMs: 1 });
  send(0);
  assert.throws(() => send(1799999), /重复/);
  send(1800000);
  const dir = join(stateDir, 'to-build');
  const file = join(dir, readdirSync(dir)[0]);
  withLock(file + '.lock', () => assert.throws(() => send(3600001), /锁超时/));
  assert.equal(JSON.parse(readFileSync(file)).at, 1800000);
  for (const bad of ['{', '{}', '{"at":"bad"}']) {
    writeFileSync(file, bad);
    cli(stateDir, {}, /REJECT/);
    assert.equal(readFileSync(file, 'utf8'), bad);
  }
  cli(file, {}, /ENOTDIR|EEXIST/);
});

test('同时发起四次事故上报，恰有一次生成消息', async t => {
  const env = { ...process.env, APPROVE_EXEC_STATE_DIR: sandbox(t) };
  const run = () => new Promise(resolve => execFile(process.execPath, [
    script, '--kind', 'incident', '--session', 'fixer', '--topic', '恢复', '--body', '失败',
  ], { env }, (err, stdout) => resolve([err?.code ?? 0, !!stdout])));
  const results = await Promise.all(Array.from({ length: 4 }, run));
  assert.deepEqual(results.sort(), [[0, true], [2, false], [2, false], [2, false]]);
});
