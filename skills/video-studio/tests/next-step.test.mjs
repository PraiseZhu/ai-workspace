import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILL_ROOT, VS_BIN } from './fixtures/helpers.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vs-next-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filmPath = join(dir, 'film.json');
  writeFileSync(filmPath, JSON.stringify({ codename: 'demo-next', status: 'active', director_session: 'sess-lead' }, null, 2) + '\n');
  const nextPath = join(dir, 'next.jsonl');
  const run = (expectedCode, ...args) => {
    const res = spawnSync(process.execPath, [VS_BIN, 'next', ...args, '--film', dir], { encoding: 'utf8' });
    assert.equal(res.status, expectedCode, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    return args.includes('--json') ? JSON.parse(res.stdout) : res.stdout.trim();
  };
  return { dir, filmPath, nextPath, run };
}

test('SC1 next set 同版同 step 写两次只留一条开着的记录；done 后 list 不再列出；next.jsonl 只追加，已有行逐字不变', (t) => {
  const { dir, filmPath, nextPath, run } = makeFixture(t);
  const filmHashBefore = sha256(readFileSync(filmPath));

  // 第一次 set
  const first = run(
    0,
    'set',
    '--version', 'v2',
    '--step', 'wait_start',
    '--owner', 'dev-local::sess-lead',
    '--due-at', '2026-12-29T18:00:00Z',
    '--receipt', 'card-001',
    '--at', '2026-12-29T16:00:00Z',
    '--json',
  );
  assert.equal(first.ok, true);
  assert.equal(first.idempotent, false);
  assert.equal(first.appended, true);
  assert.deepEqual(first.item, {
    version: 'v2',
    step: 'wait_start',
    owner: 'dev-local::sess-lead',
    due_at: '2026-12-29T18:00:00.000Z',
    receipts: ['card-001'],
    status: 'open',
    recorded_at: '2026-12-29T16:00:00.000Z',
  });
  const afterFirst = readFileSync(nextPath, 'utf8');
  const firstLines = afterFirst.trimEnd().split('\n');
  assert.equal(firstLines.length, 1);

  // 同版同 step 完全相同重复 set：幂等，不追加、不改旧行
  const repeat = run(
    0,
    'set',
    '--version', 'v2',
    '--step', 'wait_start',
    '--owner', 'dev-local::sess-lead',
    '--due-at', '2026-12-29T18:00:00.000Z',
    '--receipt', 'card-001',
    '--at', '2026-12-29T16:05:00Z',
    '--json',
  );
  assert.equal(repeat.ok, true);
  assert.equal(repeat.idempotent, true);
  assert.equal(repeat.appended, false);
  assert.equal(readFileSync(nextPath, 'utf8'), afterFirst, '同参数重复 set 不改动 next.jsonl');

  let listed = run(0, 'list', '--json');
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].version, 'v2');
  assert.equal(listed.items[0].step, 'wait_start');

  // 同版同 step 补登新回执与更新到期点：只追加新行，第 1 行逐字不变，合并保留已送出的旧回执，list 仍只留 1 条开着的记录
  const updated = run(
    0,
    'set',
    '--version', 'v2',
    '--step', 'wait_start',
    '--owner', 'dev-local::sess-lead',
    '--due-at', '2026-12-29T19:00:00Z',
    '--receipts', 'card-001,msg-002',
    '--at', '2026-12-29T16:10:00Z',
    '--json',
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.appended, true);
  assert.deepEqual(updated.item.receipts, ['card-001', 'msg-002']);

  const afterUpdate = readFileSync(nextPath, 'utf8');
  assert.ok(afterUpdate.startsWith(afterFirst), '更新只追加，已有行逐字不变');
  assert.equal(afterUpdate.trimEnd().split('\n').length, 2);

  listed = run(0, 'list', '--json');
  assert.equal(listed.items.length, 1, '同版同 step 多次 set 后 list 只留一条开着记录');
  assert.equal(listed.items[0].due_at, '2026-12-29T19:00:00.000Z');
  assert.deepEqual(listed.items[0].receipts, ['card-001', 'msg-002']);

  // done 后 list 不再列出；next.jsonl 只追加，前面两行逐字不变
  const doneRes = run(
    0,
    'done',
    '--version', 'v2',
    '--step', 'wait_start',
    '--at', '2026-12-29T17:00:00Z',
    '--json',
  );
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.appended, true);
  assert.equal(doneRes.item.status, 'done');

  const afterDone = readFileSync(nextPath, 'utf8');
  assert.ok(afterDone.startsWith(afterUpdate), 'done 只追加，已有行逐字不变');
  assert.equal(afterDone.trimEnd().split('\n').length, 3);

  listed = run(0, 'list', '--json');
  assert.deepEqual(listed.items, [], 'done 后 list 不再列出');

  const allListed = run(0, 'list', '--all', '--json');
  assert.equal(allListed.items.length, 1);
  assert.equal(allListed.items[0].status, 'done');

  // 重复 done 幂等，不追加多余行
  const doneRepeat = run(0, 'done', '--version', 'v2', '--step', 'wait_start', '--json');
  assert.equal(doneRepeat.idempotent, true);
  assert.equal(doneRepeat.appended, false);
  assert.equal(readFileSync(nextPath, 'utf8'), afterDone);

  // 锁目录已释放，片子目录其他文件 SHA-256 不变
  assert.equal(existsSync(join(dir, '.next.jsonl.lock')), false);
  assert.equal(sha256(readFileSync(filmPath)), filmHashBefore);
});

test('多版本与多步骤独立跟踪、禁止重开已 done 项、坏参数与坏文件拒收', (t) => {
  const { dir, nextPath, run } = makeFixture(t);

  run(0, 'set', '--version', 'v2', '--step', 'b_step', '--owner', 'sess-a', '--due-at', '2026-12-29T18:00:00Z', '--json');
  run(0, 'set', '--version', 'v1', '--step', 'a_step', '--owner', 'sess-b', '--due-at', '2026-12-29T17:00:00Z', '--json');
  run(0, 'set', '--version', 'v2', '--step', 'a_step', '--owner', 'sess-c', '--due-at', '2026-12-29T17:30:00Z', '--json');

  const listed = run(0, 'list', '--json');
  assert.deepEqual(
    listed.items.map((i) => `${i.version}/${i.step}`),
    ['v1/a_step', 'v2/a_step', 'v2/b_step'],
  );

  // done 一项不影响其他项
  run(0, 'done', '--version', 'v2', '--step', 'a_step', '--json');
  assert.deepEqual(
    run(0, 'list', '--json').items.map((i) => `${i.version}/${i.step}`),
    ['v1/a_step', 'v2/b_step'],
  );

  // 已 done 的同版同 step 不允许再次 set 重开（防止旧重试复活已完成步骤）
  const beforeReject = readFileSync(nextPath, 'utf8');
  const reopen = run(
    3,
    'set',
    '--version', 'v2',
    '--step', 'a_step',
    '--owner', 'sess-c',
    '--due-at', '2026-12-29T20:00:00Z',
    '--json',
  );
  assert.equal(reopen.code, 'NEXT_STEP_ALREADY_DONE');
  assert.equal(readFileSync(nextPath, 'utf8'), beforeReject);

  // 未登记的项不能 done
  assert.equal(run(2, 'done', '--version', 'v9', '--step', 'missing', '--json').code, 'NEXT_STEP_NOT_FOUND');

  // 非法参数拒收
  assert.equal(run(2, 'set', '--version', '../escape', '--step', 's', '--owner', 'o', '--due-at', '2026-12-29T18:00:00Z', '--json').code, 'INVALID_NEXT_STEP');
  assert.equal(run(2, 'set', '--version', 'v3', '--step', 's', '--owner', 'o', '--due-at', 'not-a-date', '--json').code, 'INVALID_NEXT_STEP');
  assert.equal(run(2, 'set', '--version', 'v3', '--step', 's', '--owner', '', '--due-at', '2026-12-29T18:00:00Z', '--json').code, 'INVALID_NEXT_STEP');

  // 末行不完整（无尾部换行）拒绝追加
  writeFileSync(nextPath, beforeReject.trimEnd());
  assert.equal(
    run(2, 'set', '--version', 'v3', '--step', 's', '--owner', 'sess-d', '--due-at', '2026-12-29T18:00:00Z', '--json').code,
    'INVALID_NEXT_STEP',
  );

  // 软链 next.jsonl 拒收
  const outside = join(tmpdir(), `next-link-target-${Date.now()}.jsonl`);
  writeFileSync(outside, '');
  t.after(() => rmSync(outside, { force: true }));
  const linkDir = mkdtempSync(join(tmpdir(), 'vs-next-link-'));
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  symlinkSync(outside, join(linkDir, 'next.jsonl'));
  const res = spawnSync(
    process.execPath,
    [VS_BIN, 'next', 'list', '--film', linkDir, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(res.status, 2);
  assert.equal(JSON.parse(res.stdout).code, 'INVALID_ASSET');
});

test('vs.mjs 自动发现 next 子命令，文档写清 next、next_step_due 与定稿卡开拍按钮', () => {
  const help = spawnSync(process.execPath, [VS_BIN, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.equal(/\bnext\b/.test(help.stdout), true, 'vs.mjs --help 应包含 next 子命令');

  const vsSkill = readFileSync(join(SKILL_ROOT, 'SKILL.md'), 'utf8');
  assert.equal(/next set\\?\|done\\?\|list --film <目录>/.test(vsSkill), true, 'video-studio/SKILL.md 应包含 next 命令表行');

  const reconcileDoc = readFileSync(join(SKILL_ROOT, 'docs', 'reconcile.md'), 'utf8');
  assert.equal(/`next_step_due`/.test(reconcileDoc), true, 'docs/reconcile.md 应包含 next_step_due');
  assert.equal(/先查回执.*不重发/.test(reconcileDoc), true, 'docs/reconcile.md 应写明先查回执不重发');

  const boardSkill = readFileSync(join(SKILL_ROOT, '..', 'film-board', 'SKILL.md'), 'utf8');
  assert.equal(/## 确认后收口/.test(boardSkill), true, 'film-board/SKILL.md 应包含 确认后收口');
  assert.equal(/roll\.mjs preflight/.test(boardSkill), true, 'film-board/SKILL.md 应引用 roll.mjs preflight');
  assert.equal(/点了才算本人开拍，不点不会开始/.test(boardSkill), true, 'film-board/SKILL.md 应写明不点不会开始');
  assert.equal(/vs\.mjs next set/.test(boardSkill), true, 'film-board/SKILL.md 应引用 vs.mjs next set');
});
