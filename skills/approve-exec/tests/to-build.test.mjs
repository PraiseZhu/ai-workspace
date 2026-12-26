import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBuild } from '../scripts/to-build.mjs';
import { withLock } from '../scripts/lib/state-lock.mjs';

const script = join(import.meta.dirname, '../scripts/to-build.mjs');
const answers = { approved: false, skipped: false, userOnly: false };
const base = { answers, ref: 'test/app#8', topic: '发布', body: '请授权', kind: 'need-user', reason: 'admin-merge' };
function sandbox(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'to-build-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return stateDir;
}
function cli(stateDir, overrides, rejection) {
  const args = Object.entries({ ...base, ...overrides }).flatMap(([k, v]) => v ? ['--' + k, typeof v === 'object' ? JSON.stringify(v) : v] : []);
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

test('同源章程与自填证据不能免去三问，撤销后仍须询问', t => {
  const stateDir = sandbox(t);
  const entry = { action: 'local-gate', repo: 'test/app', target: 'release/sample' };
  const request = { ...entry, evidence: { weakenTests: false, skipReview: false, failedCheck: false,
    overBudget: false, irreversibleDelete: false, forceMain: false, outsideMessage: false,
    falsePositive: true, issuePassed: true, bodyPassed: true, documented: true } };
  const charter = { merge: { auto_request: false, bases: [] }, conflict: { same_file: 'serial' },
    prereview: 'all', early_start: false, max_parallel: 1, user_words: '确认', manual_test: '自动',
    lead_session: 'a'.repeat(64) + '::demo', authorization: { entries: [entry] } };
  const comments = [{ user: 'test', body: '<!-- approve-exec:charter v1 ' + JSON.stringify(charter) + ' -->' }];
  const gh = Object.assign(() => comments, { __login: 'test' });
  const input = { ...base, topic: entry.target, reason: 'skip-gate', request, gh, answers: undefined, stateDir };
  assert.throws(() => toBuild({ ...input, topic: 'other' }), /三问/);
  assert.throws(() => toBuild(input), /三问/);
  assert.deepEqual(readdirSync(stateDir), []);
  comments.push({ user: 'test', body: '收回授权' });
  assert.throws(() => toBuild(input), /三问/);
  assert.match(toBuild({ ...input, answers }).message, /需要用户点名/);
});

test('视频线按片子和批次合并范围请求，禁止把判读包装成事故', t => {
  const args = { stateDir: sandbox(t), ref: 'film', mode: 'video', batch: 'batch',
    topic: '片尾', lead: 'director', body: '原卷 封卷 开卷 原席 approvals/requests/set.json ' + 'a'.repeat(64) + ' acceptance/requests/end.json', now: 1 };
  for (const kind of ['video-final', 'video-scope', 'video-incident']) {
    assert.match(toBuild({ ...args, kind, body: kind === "video-incident" ? "素材服务不可用" : args.body }).message, /^\[视频\]/);
    for (const body of ['逐镜判读', '验片争议', '答卷有效性']) {
      assert.throws(() => toBuild({ ...args, kind, body }), /主控 director/);
    }
  }
  const repeat = { ...args, topic: '片头', kind: 'video-scope' };
  assert.throws(() => toBuild({ ...repeat, now: 1800000 }), /重复/);
  assert.match(toBuild({ ...repeat, now: 1800001 }).message, /改范围签字/);
});

test('逐项核对授权不得恢复发布分支自填开关或旧请求字段', () => {
  const readme = readFileSync(join(import.meta.dirname, '../README.md'), 'utf8');
  const section = readme.split(/^## 逐项核对授权\s*$/m)[1]?.split(/^## /m)[0];
  assert.ok(section, '缺少逐项核对授权说明');
  assert.doesNotMatch(section, /GH_RELEASE_EVIDENCE|授权单放行\s+release\//);
  assert.doesNotMatch(section, /\bevidence\b/i, '请求不得自填门禁证据');
  for (const field of ['ref', 'operator', 'action', 'repo', 'target', 'revision', 'conditions',
    'taskVersion', 'requestedAt', 'scope', '--answers']) {
    assert.ok(section.includes(field), '缺少受管入口字段 ' + field);
  }
});
