import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempEnv, FIXTURES_DIR, SKILL_ROOT } from './fixtures/helpers.mjs';
import { checkPr } from '../scripts/commands/pr-check.mjs';

test('仅为已检查的当前私有 PR 提交写成功，异常和未跑写失败', async t => {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  cpSync(join(SKILL_ROOT, 'templates/repo'), root, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const film = join(root, 'films/demo');
  mkdirSync(film);
  for (const file of ['film.json', 'shots.json']) cpSync(join(FIXTURES_DIR, 'film-sample', file), join(film, file));
  writeFileSync(join(root, 'films/notes.md'), '说明');
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  const other = 'a'.repeat(40);
  const repo = { private: true, full_name: 'example/sample' };
  const writes = [];
  const run = (...heads) => checkPr(root, repo.full_name, 1, (url, ...args) => {
    if (url === 'repos/example/sample') return repo;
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
  unlinkSync(join(root, 'lab/new.jpg'));
  writeFileSync(join(film, 'film.json'), '{}');
  git('add', 'films');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-m', 'invalid');
  const bad = git('rev-parse', 'HEAD');
  await assert.rejects(run(bad), /film|校验|验证/);
  assert.deepEqual(writes.at(-1), [path + bad, 'state=failure']);
  for (const name of ['../sample', 'example/.', 'example/..', './sample'])
    await assert.rejects(checkPr(root, name, 1, assert.fail), { exitCode: 2 });
  await assert.rejects(checkPr(root, repo.full_name, 1, () => ({ ...repo, full_name: 'other/sample' })), /私有/);
  repo.private = false;
  await assert.rejects(run(sha), /私有/);
  assert.equal(writes.length, 5);
});
