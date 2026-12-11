// scripts/gates/check-pr-issue.sh：改存档、同步、删除、迁移的 issue 要写「绝不能发生的事」（PraiseZhu/ai-workspace#176）。
// 全部用 --file 读本地正文，不调 gh。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'gates', 'check-pr-issue.sh');
const NO_INVARIANT = join(REPO_ROOT, 'tests', 'fixtures', 'issue-persist-no-invariant.md');
const WITH_INVARIANT = join(REPO_ROOT, 'tests', 'fixtures', 'issue-persist-with-invariant.md');
const EXAMPLE = join(REPO_ROOT, 'templates', 'task', 'examples', 'task-issue-example.md');

const scratch = mkdtempSync(join(tmpdir(), 'check-pr-issue-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function check(file) {
  const res = spawnSync('bash', [SCRIPT, 'o/r#1', '--file', file], { encoding: 'utf8' });
  assert.ifError(res.error);
  return res;
}

function save(name, body) {
  const path = join(scratch, name);
  writeFileSync(path, body);
  return path;
}

const withInvariant = readFileSync(WITH_INVARIANT, 'utf8');
const noInvariant = readFileSync(NO_INVARIANT, 'utf8');

test('a persist issue without 绝不能发生的事 is refused with an example', () => {
  const res = check(NO_INVARIANT);
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /绝不能发生的事/);
  assert.match(res.stderr, /提到「存档」/);
  assert.match(res.stderr, /读取失败时，绝不能把画布当成空的存回去/);
});

test('the same issue passes once 绝不能发生的事 has an item', () => {
  const res = check(WITH_INVARIANT);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^ok: o\/r#1/);
});

test('the section needs at least one filled - item; a heading or a placeholder alone is not enough', () => {
  for (const [name, replacement] of [
    ['heading-only.md', '## 绝不能发生的事\n\n无\n'],
    ['placeholder.md', '## 绝不能发生的事\n\n- <例：读取失败时，绝不能把画布当成空的存回去>\n'],
    ['empty-dash.md', '## 绝不能发生的事\n\n- \n'],
  ]) {
    const body = withInvariant.replace(/## 绝不能发生的事\n\n- .*\n/, replacement);
    assert.notEqual(body, withInvariant);
    const res = check(save(name, body));
    assert.equal(res.status, 1, `${name}: ${res.stdout}`);
    assert.match(res.stderr, /绝不能发生的事/);
  }
});

test('each trigger word in 目标 or 范围 requires the section, English ones case-insensitively', () => {
  const plainGoal = noInvariant.replace('画布存档在读取失败时会重试', '画布在读取失败时会重试');
  assert.equal(check(save('plain.md', plainGoal)).status, 0, 'without a trigger word the section is optional');
  for (const word of ['存档', '同步', '删除', '迁移', '写锁', 'persist', 'Sync', 'DELETE', 'migration']) {
    const inGoal = plainGoal.replace('画布在读取失败时会重试', `画布在读取失败时会重试（${word}）`);
    const goalRes = check(save('goal.md', inGoal));
    assert.equal(goalRes.status, 1, `${word} in 目标 must trigger`);
    const inScope = plainGoal.replace('读取失败时重试\n', `读取失败时重试，${word}\n`);
    assert.notEqual(inScope, plainGoal);
    const scopeRes = check(save('scope.md', inScope));
    assert.equal(scopeRes.status, 1, `${word} in 范围 must trigger`);
  }
});

test('trigger words outside 目标 and 范围 do not require the section', () => {
  const plainGoal = noInvariant.replace('画布存档在读取失败时会重试', '画布在读取失败时会重试');
  const body = plainGoal.replace('用户反馈画布内容丢失。', '用户反馈画布存档、同步后内容丢失。');
  assert.notEqual(body, plainGoal);
  const res = check(save('reason-only.md', body));
  assert.equal(res.status, 0, res.stderr);
});

test('the template example still passes', () => {
  const res = check(EXAMPLE);
  assert.equal(res.status, 0, res.stderr);
});
