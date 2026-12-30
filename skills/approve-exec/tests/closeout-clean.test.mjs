import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanLocal } from '../scripts/closeout-clean.mjs';

test('SC2 先预演，再复核归属与占用，保留变动分支、脏检出和恢复引用', t => {
  const root = mkdtempSync(join(tmpdir(), 'closeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  const commit = name => {
    git('commit', '--allow-empty', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base');
  git('branch', 'baseline');
  git('switch', '--detach');
  const early = commit('early');
  for (const name of ['a', 'b', 'changed', 'release/stable']) git('branch', name);
  const head = commit('final');
  const future = commit('new');
  git('branch', 'future');
  const recovery = 'refs/cindy/worktree-recovery/test';
  git('update-ref', recovery, early);
  git('switch', 'main');
  const dirs = ['approve-exec-verify-a/wt', 'local-review-b/head', 'local-review-dirty/head',
    'local-review-other/head', 'session'].map(p => join(root, p));
  for (const dir of dirs) git('worktree', 'add', '--detach', dir, dir === dirs[3] ? future : early);
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'build-output\n');
  writeFileSync(join(dirs[0], 'build-output'), 'ignored');
  writeFileSync(join(dirs[2], 'untracked'), 'keep');
  const options = { base, head, defaultBranch: 'main', root };
  const before = git('show-ref');
  const plan = cleanLocal(root, options);
  assert.equal(plan.actions.filter(a => a.result === 'planned').length, 5);
  assert.equal(git('show-ref'), before);
  assert.ok(dirs.every(existsSync));
  assert.ok(!JSON.stringify(plan).includes(root));
  const done = cleanLocal(root, { ...options, apply: true, beforeRemove(name) {
    if (name === 'changed') git('branch', '-f', name, future);
  } });
  assert.equal(done.actions.filter(a => a.result === 'removed').length, 4);
  assert.equal(done.actions.find(a => a.name === 'changed').result, 'changed');
  assert.deepEqual(dirs.map(existsSync), [false, false, true, true, true]);
  assert.equal(git('rev-parse', recovery), early);
  assert.equal(git('rev-parse', 'baseline'), base);
  assert.equal(git('rev-parse', 'release/stable'), early);
  for (const name of ['changed', 'future']) assert.equal(git('rev-parse', name), future);
  assert.deepEqual(git('branch', '--format=%(refname:short)').split('\n').sort(),
    ['baseline', 'changed', 'future', 'main', 'release/stable']);
});
