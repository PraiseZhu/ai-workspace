import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GUARD_SCRIPT = join(REPO_ROOT, 'shell', 'git-guard.sh').replaceAll('\\', '/');

function hasShell(shellBin) {
  const res = spawnSync(shellBin, ['-c', 'exit 0'], { encoding: 'utf8' });
  return !res.error && res.status === 0;
}

const SHELLS = ['bash', ...(hasShell('zsh') ? ['zsh'] : [])];

/** Throwaway HOME + a bare "origin" (default branch `defaultBranch`) + a clone with one commit pushed. */
function createRepos(t, { defaultBranch = 'main' } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), 'git-guard-test-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const fakeHome = join(sandbox, 'home');
  mkdirSync(fakeHome, { recursive: true });
  assert.notEqual(realpathSync(fakeHome), realpathSync(homedir()), 'fake HOME must never be the real HOME');

  const env = {
    PATH: process.env.PATH,
    HOME: fakeHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Guard Test',
    GIT_AUTHOR_EMAIL: 'guard-test@example.invalid',
    GIT_COMMITTER_NAME: 'Guard Test',
    GIT_COMMITTER_EMAIL: 'guard-test@example.invalid',
  };
  const git = (cwd, ...args) => {
    const res = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  const origin = join(sandbox, 'origin.git');
  git(sandbox, 'init', '--bare', '-q', '-b', defaultBranch, origin);
  const seed = join(sandbox, 'seed');
  git(sandbox, 'init', '-q', '-b', defaultBranch, seed);
  writeFileSync(join(seed, 'README.md'), 'seed\n', 'utf8');
  git(seed, 'add', 'README.md');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', origin, `${defaultBranch}:${defaultBranch}`);

  const work = join(sandbox, 'work');
  git(sandbox, 'clone', '-q', origin, work);
  return { sandbox, fakeHome, origin, work, env, git };
}

function runGuarded(shellBin, script, { cwd, env, extraEnv = {} }) {
  const preamble = `. "${GUARD_SCRIPT}"\n`;
  const args = shellBin === 'zsh' ? ['-f', '-c', `${preamble}${script}`] : ['--noprofile', '--norc', '-c', `${preamble}${script}`];
  const res = spawnSync(shellBin, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20000 });
  assert.equal(res.error, undefined, `${shellBin} failed to start: ${res.error}`);
  assert.notEqual(res.status, null, `${shellBin} was killed by ${res.signal}`);
  return res;
}

for (const shellBin of SHELLS) {
  test(`[${shellBin}] SC2: git commit --no-verify / -n is refused and nothing is committed`, (t) => {
    const { work, env, git } = createRepos(t);
    const head = git(work, 'rev-parse', 'HEAD');
    for (const cmd of [
      'git commit --allow-empty -m t --no-verify',
      'git commit --allow-empty -n -m t',
      'git commit --allow-empty -anm t',
      'git commit --allow-empty --no-verif -m t',
      'git -C "$PWD" commit --allow-empty -m t -n',
      'git -c user.name=x commit --allow-empty -m t --no-verify',
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[git-guard\] 拒绝执行/, `${shellBin} (${cmd}) must explain the refusal`);
      assert.equal(git(work, 'rev-parse', 'HEAD'), head, `${shellBin} (${cmd}) must not create a commit`);
    }
  });

  test(`[${shellBin}] SC2: git push --no-verify is refused and the remote is unchanged`, (t) => {
    const { work, origin, env, git } = createRepos(t);
    git(work, 'commit', '-q', '--allow-empty', '-m', 'feature work');
    for (const cmd of ['git push --no-verify origin HEAD:feature', 'git push origin HEAD:feature --no-verify', 'git -C "$PWD" push --no-veri origin HEAD:feature']) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[git-guard\] 拒绝执行/);
      const remote = spawnSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '-q', 'refs/heads/feature'], { env, encoding: 'utf8' });
      assert.notEqual(remote.status, 0, `${shellBin} (${cmd}) must not create the remote branch`);
    }
  });

  test(`[${shellBin}] SC2: PREFLIGHT_SKIP=1 push passes only when the tree equals origin/main`, (t) => {
    const { work, origin, env, git } = createRepos(t);
    // create-pr seed: an empty commit, tree identical to origin/main.
    git(work, 'commit', '-q', '--allow-empty', '-m', 'chore: 开工占位');
    const seedRes = runGuarded(shellBin, 'PREFLIGHT_SKIP=1 git push -q origin HEAD:seed-branch', { cwd: work, env });
    assert.equal(seedRes.status, 0, `${shellBin} seed push must pass; stderr=${seedRes.stderr}`);
    assert.doesNotMatch(seedRes.stderr, /git-guard/);
    assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, '--git-dir', origin, 'rev-parse', 'refs/heads/seed-branch'));

    // Real changes: PREFLIGHT_SKIP must not wave them through.
    writeFileSync(join(work, 'change.txt'), 'change\n', 'utf8');
    git(work, 'add', 'change.txt');
    git(work, 'commit', '-q', '-m', 'real change');
    const diffRes = runGuarded(shellBin, 'PREFLIGHT_SKIP=1 git push -q origin HEAD:changed-branch', { cwd: work, env });
    assert.equal(diffRes.status, 1, `${shellBin} PREFLIGHT_SKIP push with a diff must be refused`);
    assert.match(diffRes.stderr, /PREFLIGHT_SKIP/);
    const remote = spawnSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '-q', 'refs/heads/changed-branch'], { env, encoding: 'utf8' });
    assert.notEqual(remote.status, 0, 'refused push must not reach the remote');

    // Without PREFLIGHT_SKIP the same push is an ordinary push and goes through.
    const plainRes = runGuarded(shellBin, 'git push -q origin HEAD:changed-branch', { cwd: work, env });
    assert.equal(plainRes.status, 0, `${shellBin} plain push must pass; stderr=${plainRes.stderr}`);
  });

  test(`[${shellBin}] SC2: PREFLIGHT_SKIP=1 seed push also works in a repo whose default branch is not main`, (t) => {
    const { work, env, git } = createRepos(t, { defaultBranch: 'master' });
    git(work, 'commit', '-q', '--allow-empty', '-m', 'chore: 开工占位');
    const res = runGuarded(shellBin, 'PREFLIGHT_SKIP=1 git -C "$PWD" push -q origin HEAD:seed-branch', { cwd: work, env });
    assert.equal(res.status, 0, `${shellBin} seed push against origin/HEAD must pass; stderr=${res.stderr}`);
  });

  test(`[${shellBin}] SC2: GIT_SKIP_GATE_OK=1 lets an authorized skip through and leaves a trace on stderr`, (t) => {
    const { work, env, git } = createRepos(t);
    const head = git(work, 'rev-parse', 'HEAD');
    const res = runGuarded(shellBin, 'GIT_SKIP_GATE_OK=1 git commit -q --allow-empty -m t --no-verify', { cwd: work, env });
    assert.equal(res.status, 0, `${shellBin} authorized commit must pass; stderr=${res.stderr}`);
    assert.match(res.stderr, /已按授权跳过 git 门禁/);
    assert.notEqual(git(work, 'rev-parse', 'HEAD'), head, 'authorized commit must be created');

    writeFileSync(join(work, 'change.txt'), 'change\n', 'utf8');
    git(work, 'add', 'change.txt');
    git(work, 'commit', '-q', '-m', 'real change');
    const pushRes = runGuarded(shellBin, 'GIT_SKIP_GATE_OK=1 PREFLIGHT_SKIP=1 git push -q origin HEAD:authorized', { cwd: work, env });
    assert.equal(pushRes.status, 0, `${shellBin} authorized PREFLIGHT_SKIP push must pass; stderr=${pushRes.stderr}`);
    assert.match(pushRes.stderr, /已按授权跳过 git 门禁/);
  });

  test(`[${shellBin}] ordinary git calls are untouched (commit -am, -m -n message, -uno, push -n dry-run, no args)`, (t) => {
    const { work, env, git } = createRepos(t);
    writeFileSync(join(work, 'README.md'), 'edited\n', 'utf8');
    for (const cmd of [
      'git commit -q -am "edit readme"',
      'git commit -q --allow-empty -m -n',
      'git commit -q --allow-empty -uno -m t',
      'git commit -q --allow-empty --message -n',
      'git push -q -n origin HEAD:dry-run',
      'git status --short',
      'git --version',
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 0, `${shellBin} (${cmd}) must pass; stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /git-guard/, `${shellBin} (${cmd}) must not print a guard message`);
    }
    const bare = runGuarded(shellBin, 'git >/dev/null 2>&1; echo "rc=$?"', { cwd: work, env });
    const sys = spawnSync(shellBin, ['-c', 'command git >/dev/null 2>&1; echo "rc=$?"'], { cwd: work, env, encoding: 'utf8' });
    assert.equal(bare.stdout, sys.stdout, `${shellBin} bare git must match the real exit code`);
    const typeRes = runGuarded(shellBin, 'type git', { cwd: work, env });
    assert.match(typeRes.stdout, /git is a (shell )?function/);
  });
}
