import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/evolution-note.mjs');

// 每个用例两个隔离目录：<dir>/base 当仓里基线，<dir>/local 当本机记录（#44）。
const baseOf = (dir) => join(dir, 'base');
const localOf = (dir) => join(dir, 'local');
function run(dir, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, APPROVE_EXEC_SKILL_ROOT: baseOf(dir), APPROVE_EXEC_EVOLUTION_DIR: localOf(dir) },
  });
}
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
function seedBase(dir, entries) {
  mkdirSync(join(baseOf(dir), 'evolution'), { recursive: true });
  const file = join(baseOf(dir), 'evolution/ledger.json');
  writeFileSync(file, JSON.stringify({ version: 1, entries }, null, 2) + '\n');
  return file;
}
const baseEntry = (fingerprint, extra = {}) => ({
  fingerprint, tier: 'auto', title: `基线 ${fingerprint}`, detail: null, proposal: null, status: 'open',
  commit: null, note: '归属说明', occurrences: 3, firstSeen: '2026-11-01T00:00:00.000Z', lastSeen: '2026-11-02T00:00:00.000Z', ...extra,
});

test('evolution-note: add 去重 + list，只写本机目录、基线目录不出现文件（#44 SC1）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let r = run(dir, ['add', '--fingerprint', 'split-wrong-helper', '--tier', 'auto', '--title', '拆错：共用 helper']);
  assert.equal(r.status, 0, r.stderr);
  const first = JSON.parse(r.stdout);
  assert.equal(first.isNew, true);
  assert.equal(first.ledgerFile, join(localOf(dir), 'ledger.json'));
  assert.equal(existsSync(baseOf(dir)), false, '基线目录不应被创建');
  r = run(dir, ['add', '--fingerprint', 'split-wrong-helper', '--tier', 'auto', '--title', '拆错：共用 helper']);
  assert.equal(r.status, 0, r.stderr);
  const second = JSON.parse(r.stdout);
  assert.equal(second.isNew, false);
  assert.equal(second.entry.occurrences, 2);
  r = run(dir, ['list']);
  const listed = JSON.parse(r.stdout);
  assert.equal(listed.count, 1);
  const md = readFileSync(join(localOf(dir), 'EVOLUTION.md'), 'utf8');
  assert.match(md, /approve-exec 自进化台账/);
  assert.match(md, /split-wrong-helper/);
});

test('evolution-note: 非法 fingerprint / 扩权 proposal 不降档', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let r = run(dir, ['add', '--fingerprint', 'NO', '--tier', 'auto', '--title', 'x']);
  assert.equal(r.status, 1);
  r = run(dir, ['add', '--fingerprint', 'priv-expand', '--tier', 'proposal', '--title', '扩权']);
  assert.equal(r.status, 0, r.stderr);
  r = run(dir, ['add', '--fingerprint', 'priv-expand', '--tier', 'auto', '--title', '扩权']);
  const again = JSON.parse(r.stdout);
  assert.equal(again.entry.tier, 'proposal');
});

test('evolution-note: set-status 支持 obsolete（#108）；指纹不存在时非零退出；已处理的提案不再列在「待维护者拍板」', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  run(dir, ['add', '--fingerprint', 'old-ledger-drift', '--tier', 'proposal', '--title', '旧台账漂移']);
  const r = run(dir, ['set-status', '--fingerprint', 'old-ledger-drift', '--status', 'obsolete', '--note', '旧流程已退役']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).entry.status, 'obsolete');
  assert.notEqual(run(dir, ['set-status', '--fingerprint', 'no-such-entry', '--status', 'obsolete']).status, 0);
  const md = readFileSync(join(localOf(dir), 'EVOLUTION.md'), 'utf8');
  assert.equal(md.includes('## 待维护者拍板'), false);
  assert.match(md, /## 已处理的提案[\s\S]*old-ledger-drift[\s\S]*status: obsolete，旧流程已退役/);
});

test('仓里的自进化台账：仍是 open 的记录每条都写了归属说明（#108 SC7）', () => {
  const ledger = JSON.parse(readFileSync(join(ROOT, 'evolution/ledger.json'), 'utf8'));
  const bare = ledger.entries.filter((e) => e.status === 'open' && !String(e.note ?? '').trim()).map((e) => e.fingerprint);
  assert.deepEqual(bare, []);
});

test('evolution-note: 读基线+本机合并视图；改基线里已有的条目只写本机、次数接着基线累加（#44 SC2）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-merge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseFile = seedBase(dir, [baseEntry('base-only'), baseEntry('base-touched')]);
  const before = readFileSync(baseFile, 'utf8');
  let r = run(dir, ['add', '--fingerprint', 'base-touched', '--tier', 'auto', '--title', '基线 base-touched']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).isNew, false);
  assert.equal(JSON.parse(r.stdout).entry.occurrences, 4);
  r = run(dir, ['set-status', '--fingerprint', 'base-only', '--status', 'tracked']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(baseFile, 'utf8'), before, '基线文件必须逐字节不变');
  const local = readJson(join(localOf(dir), 'ledger.json')).entries;
  assert.deepEqual(local.map((e) => e.fingerprint).sort(), ['base-only', 'base-touched']);
  const listed = JSON.parse(run(dir, ['list']).stdout);
  assert.equal(listed.count, 2);
  assert.equal(listed.localCount, 2);
  const byFp = Object.fromEntries(listed.entries.map((e) => [e.fingerprint, e]));
  assert.equal(byFp['base-touched'].occurrences, 4);
  assert.equal(byFp['base-only'].status, 'tracked');
});

test('evolution-note: export 把合并视图写回基线并清空本机记录，不调 git；--sync 拒绝（#44 SC3）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-export-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseFile = seedBase(dir, [baseEntry('base-only')]);
  run(dir, ['add', '--fingerprint', 'new-local', '--tier', 'auto', '--title', '本机新记录']);
  // 放一个假 git 在 PATH 最前面：被调用就留下标记文件（审查 P2-2：原来查 .git 目录是空转）
  const bin = join(dir, 'bin');
  const marker = join(dir, 'git-called');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [SCRIPT, 'export'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APPROVE_EXEC_SKILL_ROOT: baseOf(dir), APPROVE_EXEC_EVOLUTION_DIR: localOf(dir) },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(marker), false, 'export 不应调用 git');
  assert.equal(JSON.parse(r.stdout).exported, 1);
  assert.deepEqual(readJson(baseFile).entries.map((e) => e.fingerprint).sort(), ['base-only', 'new-local']);
  assert.match(readFileSync(join(baseOf(dir), 'EVOLUTION.md'), 'utf8'), /new-local/);
  assert.deepEqual(readJson(join(localOf(dir), 'ledger.json')).entries, []);
  const s = run(dir, ['add', '--fingerprint', 'x-sync', '--tier', 'auto', '--title', 'x', '--sync']);
  assert.notEqual(s.status, 0);
  assert.match(s.stderr, /--sync 已停用[\s\S]*export/);
  assert.equal(readJson(join(localOf(dir), 'ledger.json')).entries.length, 0, '--sync 被拒时不应写入');
});

test('evolution-note: 本机台账读不懂时报错，不当空表覆盖', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-bad-local-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(localOf(dir), { recursive: true });
  writeFileSync(join(localOf(dir), 'ledger.json'), '{坏掉');
  const r = run(dir, ['add', '--fingerprint', 'any-thing', '--tier', 'auto', '--title', 'x']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /台账读不懂/);
  assert.equal(readFileSync(join(localOf(dir), 'ledger.json'), 'utf8'), '{坏掉');
});

test('evolution-note: 基线之后被更新时，本机旧副本只盖自己改过的字段，export 不回滚基线（审查 P2-1）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-rebase-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseFile = seedBase(dir, [baseEntry('shared-fp', { occurrences: 3 })]);
  // 本机：再遇到一次（次数 +1），并补了一条 detail
  let r = run(dir, ['add', '--fingerprint', 'shared-fp', '--tier', 'auto', '--title', '基线 shared-fp', '--detail', '本机补充现象']);
  assert.equal(r.status, 0, r.stderr);
  // 之后基线被别处更新：标记已落地、写了 commit 和新备注，次数涨到 5
  writeFileSync(baseFile, JSON.stringify({ version: 1, entries: [baseEntry('shared-fp', { status: 'landed', commit: 'abc1234', note: '维护者新备注', occurrences: 5, lastSeen: '2026-11-20T00:00:00.000Z' })] }, null, 2) + '\n');
  const byFp = Object.fromEntries(JSON.parse(run(dir, ['list']).stdout).entries.map((e) => [e.fingerprint, e]));
  const e = byFp['shared-fp'];
  assert.equal(e.status, 'landed');
  assert.equal(e.commit, 'abc1234');
  assert.equal(e.note, '维护者新备注');
  assert.equal(e.detail, '本机补充现象');
  assert.equal(e.occurrences, 6, '基线 5 次 + 本机新增 1 次');
  assert.equal('baseRef' in e, false);
  r = run(dir, ['export']);
  assert.equal(r.status, 0, r.stderr);
  const exported = readJson(baseFile).entries.find((x) => x.fingerprint === 'shared-fp');
  assert.equal(exported.status, 'landed');
  assert.equal(exported.commit, 'abc1234');
  assert.equal(exported.occurrences, 6);
  assert.equal('baseRef' in exported, false);
});

test('evolution-note: 本机先建、基线后出现同名时算冲突：不自动合并，export 拒绝，resolve 选定后才导出（PR #45 方案一）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-conflict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let r = run(dir, ['add', '--fingerprint', 'both-a', '--tier', 'proposal', '--title', '本机提案', '--proposal', '放宽 X']);
  assert.equal(r.status, 0, r.stderr);
  r = run(dir, ['add', '--fingerprint', 'both-b', '--tier', 'auto', '--title', '本机已修', '--commit', 'abc9999']);
  assert.equal(r.status, 0, r.stderr);
  const baseFile = seedBase(dir, [
    baseEntry('both-a', { status: 'landed', commit: 'def5678', occurrences: 2 }),
    baseEntry('both-b', { tier: 'proposal', status: 'open' }),
  ]);
  const before = readFileSync(baseFile, 'utf8');
  const listed = () => JSON.parse(run(dir, ['list']).stdout);
  let l = listed();
  assert.deepEqual(l.conflicts.map((c) => c.fingerprint).sort(), ['both-a', 'both-b']);
  const a = l.entries.find((e) => e.fingerprint === 'both-a');
  assert.equal(a.status, 'landed', '视图先显示基线那条，不把两条揉在一起');
  assert.equal(a.occurrences, 2);
  // 冲突时再记一次：记在本机那条上，冲突保留
  r = run(dir, ['add', '--fingerprint', 'both-a', '--tier', 'proposal', '--title', '本机提案']);
  assert.equal(r.status, 0, r.stderr);
  l = listed();
  assert.equal(l.conflicts.find((c) => c.fingerprint === 'both-a').local.occurrences, 2);
  assert.equal(l.conflicts.find((c) => c.fingerprint === 'both-a').local.tier, 'proposal');
  assert.equal(run(dir, ['set-status', '--fingerprint', 'both-a', '--status', 'rejected']).status, 1, '冲突时不让改状态');
  // export 拒绝且不写任何文件
  r = run(dir, ['export']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /冲突/);
  assert.equal(readFileSync(baseFile, 'utf8'), before);
  // resolve：a 保留本机，b 保留基线
  assert.equal(run(dir, ['resolve', '--fingerprint', 'both-a', '--keep', 'local']).status, 0);
  assert.equal(run(dir, ['resolve', '--fingerprint', 'both-b', '--keep', 'base']).status, 0);
  assert.equal(run(dir, ['resolve', '--fingerprint', 'both-b', '--keep', 'base']).status, 1, '没有冲突了');
  l = listed();
  assert.equal(l.conflicts.length, 0);
  r = run(dir, ['export']);
  assert.equal(r.status, 0, r.stderr);
  const out = Object.fromEntries(readJson(baseFile).entries.map((e) => [e.fingerprint, e]));
  assert.equal('conflicts' in readJson(baseFile), false, '基线文件不写 conflicts 字段');
  assert.equal(out['both-a'].tier, 'proposal');
  assert.equal(out['both-a'].status, 'open', '本机提案没被基线的 landed 关掉');
  assert.equal(out['both-a'].proposal, '放宽 X');
  assert.equal(out['both-a'].commit, null);
  assert.equal(out['both-a'].occurrences, 2);
  assert.equal(out['both-b'].tier, 'proposal');
  assert.equal(out['both-b'].status, 'open');
  assert.equal(out['both-b'].occurrences, 3);
});

test('evolution-note: 本机新建的条目 export 中断后重试，不当成冲突也不重复叠次数（审查第 4 轮 P2-2）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-newretry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseFile = seedBase(dir, []);
  run(dir, ['add', '--fingerprint', 'fresh-one', '--tier', 'auto', '--title', '只在本机']);
  run(dir, ['add', '--fingerprint', 'fresh-one', '--tier', 'auto', '--title', '只在本机']);
  const localFile = join(localOf(dir), 'ledger.json');
  const localBefore = readFileSync(localFile, 'utf8');
  assert.equal(run(dir, ['export']).status, 0);
  writeFileSync(localFile, localBefore);
  const l = JSON.parse(run(dir, ['list']).stdout);
  assert.equal(l.conflicts.length, 0);
  assert.equal(l.entries.find((e) => e.fingerprint === 'fresh-one').occurrences, 2);
  assert.equal(run(dir, ['export']).status, 0);
  assert.equal(readJson(baseFile).entries.find((e) => e.fingerprint === 'fresh-one').occurrences, 2);
});

test('evolution-note: export 写完基线、本机没清空就中断，重试不重复叠次数（测试第 2 轮 P2）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseFile = seedBase(dir, [baseEntry('retry-fp', { occurrences: 3 })]);
  run(dir, ['add', '--fingerprint', 'retry-fp', '--tier', 'auto', '--title', '基线 retry-fp']);
  run(dir, ['add', '--fingerprint', 'new-only', '--tier', 'auto', '--title', '只在本机']);
  const localFile = join(localOf(dir), 'ledger.json');
  const localBefore = readFileSync(localFile, 'utf8');
  let r = run(dir, ['export']);
  assert.equal(r.status, 0, r.stderr);
  // 模拟中断：基线已写入，本机记录还原成 export 之前的样子
  writeFileSync(localFile, localBefore);
  const byFp = () => Object.fromEntries(JSON.parse(run(dir, ['list']).stdout).entries.map((e) => [e.fingerprint, e]));
  assert.equal(byFp()['retry-fp'].occurrences, 4);
  assert.equal(byFp()['new-only'].occurrences, 1);
  r = run(dir, ['export']);
  assert.equal(r.status, 0, r.stderr);
  const out = Object.fromEntries(readJson(baseFile).entries.map((e) => [e.fingerprint, e]));
  assert.equal(out['retry-fp'].occurrences, 4, '重试不应变成 5');
  assert.equal(out['new-only'].occurrences, 1);
});

test('#714 SC2 验收后仅提炼本机候选，拒绝与过期记录不复活', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-candidate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = receipt();
  function extract(overrides, setting = 'workspace') {
    const result = spawnSync(process.execPath, [SCRIPT, 'accepted'], {
      input: JSON.stringify({ ...record, ...overrides }), encoding: 'utf8',
      env: { ...process.env, APPROVE_EXEC_SPECIALTY: setting, APPROVE_EXEC_SKILL_ROOT: baseOf(dir),
        APPROVE_EXEC_EVOLUTION_DIR: localOf(dir) },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  for (const invalid of [{ verdict: 'pending' }, { verdict: 'revise' }, { version: 0 },
    { repo: 'other/repo' }, { workflow: 'video' }, { notes: ['无'], facts: undefined }]) {
    assert.equal(extract(invalid).recorded, false);
  }
  assert.equal(extract({}, '').recorded, false);
  assert.equal(existsSync(localOf(dir)), false);
  const { recorded, fingerprint } = extract({});
  assert.equal(recorded, true);
  const file = join(localOf(dir), 'ledger.json');
  const [entry] = readJson(file).entries;
  assert.equal(entry.status, 'open');
  assert.equal(entry.tier, 'proposal');
  assert.match(entry.proposal, /回归测试/);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /PRIVATE_EXAMPLE|batch\.mjs/);
  assert.equal(existsSync(baseOf(dir)), false);
  for (const status of ['rejected', 'obsolete', 'adopted']) {
    const result = run(dir, ['set-status', '--fingerprint', fingerprint, '--status', status]);
    assert.equal(result.status, 0, result.stderr);
    const before = readFileSync(file);
    assert.equal(extract({}).recorded, false);
    assert.deepEqual(readFileSync(file), before);
  }
});

test('提案的自称与重复添加均不能升级为本人决定', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const tier of ['proposal', 'auto']) {
    const r = run(dir, ['add', '--fingerprint', 'agent-only', '--tier', tier, '--title', '本人已确认']);
    assert.equal(r.status, 0, r.stderr);
    const { attribution, entry } = JSON.parse(r.stdout);
    assert.equal(attribution, 'agent');
    assert.equal(entry.tier, 'proposal');
    assert.equal(entry.status, 'open');
    assert.equal(entry.authorization, undefined);
  }
  assert.match(readFileSync(join(localOf(dir), 'EVOLUTION.md'), 'utf8'), /不代表本人授权/);
});

function receipt(event = 1) {
  const head = 'a'.repeat(40);
  return { repo: 'PraiseZhu/ai-workspace', version: 1, workflow: 'task', verdict: 'pass',
    author: 'PraiseZhu', scope: ['skills/approve-exec/scripts/batch.mjs'], notes: ['取消 PRIVATE_EXAMPLE'],
    issue: 11, head, acceptance: { type: 'verdict_pass', head, ref: 12 },
    facts: [{ module: 'dispatch', head, observation: 'confirmed', state: 'active', event,
      kind: 'engineering', source: 'verification', cause: 'b'.repeat(40), reproducible: true,
      trigger: 1, impact: 2, correction: 3, counterexample: 4, boundary: 5 }] };
}

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ae-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const settings = dir => ({ ...process.env, APPROVE_EXEC_SPECIALTY: 'workspace',
  APPROVE_EXEC_SKILL_ROOT: baseOf(dir), APPROVE_EXEC_EVOLUTION_DIR: localOf(dir) });
function accept(dir, data, status = 0) {
  const r = spawnSync(process.execPath, [SCRIPT, 'accepted'], {
    env: settings(dir), encoding: 'utf8', input: JSON.stringify(data) });
  assert.equal(r.status, status, r.stderr);
  return status ? r.stderr : JSON.parse(r.stdout);
}
function list(dir) {
  const r = run(dir, ['list']);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('#743 SC3 并发相同与独立证据均按事件计数，冲突整批拒写', async t => {
  const dir = sandbox(t);
  await Promise.all([1, 2, 1, 3, 2].map(n => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, 'accepted'], { env: settings(dir) });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('exit ' + code)));
    child.stdin.end(JSON.stringify(receipt(n)));
  })));
  const before = list(dir);
  assert.equal(before.entries[0].occurrences, 3);
  assert.deepEqual(before.entries[0].events.map(e => e.event).sort(), [1, 2, 3]);
  const conflict = receipt(4);
  conflict.facts.push({ ...receipt().facts[0], trigger: 99 });
  assert.match(accept(dir, conflict, 1), /冲突/);
  assert.deepEqual(list(dir), before);
});

test('#743 SC3 两机汇收取并集，导出中断恢复与状态撤回不复活', t => {
  const a = sandbox(t), b = sandbox(t);
  const { fingerprint } = accept(a, receipt());
  accept(b, receipt());
  accept(a, receipt(2));
  accept(b, receipt(3));
  const baseline = seedBase(b, list(a).entries);
  const merged = list(b);
  assert.equal(merged.entries[0].occurrences, 3);
  assert.deepEqual(merged.conflicts, []);
  writeFileSync(baseline, JSON.stringify({ entries: merged.entries }));
  assert.equal(accept(b, receipt()).recorded, false);
  assert.equal(list(b).entries[0].occurrences, 3);
  for (const status of ['withdrawn', 'expired', 'deleted', 'superseded']) {
    seedBase(b, [{ ...merged.entries[0], status }]);
    assert.equal(accept(b, receipt(4)).recorded, false);
    assert.equal(list(b).entries[0].status, status);
  }
});

test('#743 SC3 写入前失败保留原件，写后渲染失败重放修复', t => {
  const dir = sandbox(t);
  accept(dir, receipt());
  const original = list(dir);
  const multiple = receipt(2);
  multiple.facts.push({ ...multiple.facts[0], cause: 'c'.repeat(40) });
  const md = join(localOf(dir), 'EVOLUTION.md');
  rmSync(md);
  mkdirSync(md);
  assert.match(accept(dir, multiple, 1), /EISDIR|EPERM|ENOTDIR/);
  rmSync(md, { recursive: true });
  assert.equal(accept(dir, multiple).recorded, false);
  assert.deepEqual(list(dir).entries.map(e => e.occurrences), [2, 1]);
  assert.ok(readFileSync(md, 'utf8').includes(original.entries[0].fingerprint));
  const baseline = seedBase(dir, []);
  writeFileSync(baseline, '{');
  const before = readFileSync(join(localOf(dir), 'ledger.json'));
  assert.match(accept(dir, receipt(3), 1), /台账读不懂/);
  assert.deepEqual(readFileSync(join(localOf(dir), 'ledger.json')), before);
  seedBase(dir, []);
  assert.equal(accept(dir, receipt(3)).recorded, true);
});

for (const action of ['add', 'set-status', 'resolve']) {
  test('#743 SC4 隔离反例：' + action + ' 不得改写候选或恢复已失效记录', t => {
    const dir = sandbox(t);
    const { fingerprint } = accept(dir, receipt());
    const args = [action, '--fingerprint', fingerprint];
    if (action === 'add') args.push('--tier', 'auto', '--title', '普通追加');
    if (action === 'set-status') {
      const closed = run(dir, ['set-status', '--fingerprint', fingerprint, '--status', 'rejected']);
      assert.equal(closed.status, 0, closed.stderr);
      args.push('--status', 'open');
    }
    if (action === 'resolve') {
      const [base] = list(dir).entries;
      base.status = 'withdrawn';
      base.events[0].trigger = 99;
      seedBase(dir, [base]);
      assert.equal(list(dir).conflicts.length, 1);
      args.push('--keep', 'local');
    }
    const before = list(dir);
    const result = run(dir, args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /只能通过 accepted|不能重新打开|不能用旧副本/);
    assert.deepEqual(list(dir), before);
  });
}

test('#743 SC4 失效提案只列在处理历史，本机与导出基线均能回查', t => {
  const dir = sandbox(t);
  const { fingerprint } = accept(dir, receipt());
  for (const status of ['expired', 'withdrawn', 'deleted', 'superseded']) {
    const result = run(dir, ['set-status', '--fingerprint', fingerprint, '--status', status]);
    assert.equal(result.status, 0, result.stderr);
    const exported = run(dir, ['export']);
    assert.equal(exported.status, 0, exported.stderr);
    for (const root of [localOf(dir), baseOf(dir)]) {
      const md = readFileSync(join(root, 'EVOLUTION.md'), 'utf8');
      assert.doesNotMatch(md, /## 待维护者拍板/);
      assert.ok(md.includes('## 已处理的提案'));
      assert.ok(md.includes(fingerprint) && md.includes('status: ' + status));
    }
  }
});
