import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempEnv, SKILL_ROOT } from './fixtures/helpers.mjs';
import { checkPr } from '../scripts/commands/pr-check.mjs';

test('仅为已检查的当前私有 PR 提交写成功，异常和未跑写失败', async t => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  cpSync(join(SKILL_ROOT, 'templates/repo'), root, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  const other = 'a'.repeat(40);
  const repo = { private: true, full_name: 'example/sample' };
  const writes = [];
  const run = (...heads) => checkPr(root, repo.full_name, 1, (url, ...args) => {
    if (url.endsWith('/pulls/1')) return { state: 'open', base: { repo }, head: { repo, sha: heads.shift() } };
    writes.push([url, args[1]]);
    return { state: args[1].slice(6), context: 'video/local' };
  });
  await run(sha, sha);
  await assert.rejects(run(sha, other), /更新/);
  await assert.rejects(run(other), /检出/);
  writeFileSync(join(root, 'lab/new.jpg'), 'x');
  await assert.rejects(run(sha), /extra/);
  const path = 'repos/example/sample/statuses/';
  assert.deepEqual(writes, [[path + sha, 'state=success'], [path + sha, 'state=failure'],
    [path + other, 'state=failure'], [path + sha, 'state=failure']]);
  repo.private = false;
  await assert.rejects(run(sha), /私有/);
  assert.equal(writes.length, 4);
});
