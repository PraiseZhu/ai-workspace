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

const SHELLS = ['bash', ...(hasShell('sh') ? ['sh'] : []), ...(hasShell('zsh') ? ['zsh'] : [])];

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
  const args = shellBin === 'zsh'
    ? ['-f', '-c', `${preamble}${script}`]
    : shellBin === 'sh'
      ? ['-c', `${preamble}${script}`]
      : ['--noprofile', '--norc', '-c', `${preamble}${script}`];
  const res = spawnSync(shellBin, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20000 });
  assert.equal(res.error, undefined, `${shellBin} failed to start: ${res.error}`);
  assert.notEqual(res.status, null, `${shellBin} was killed by ${res.signal}`);
  if (res.status === 1) assert.match(res.stderr, /^下一步：git (?:commit --dry-run|push --dry-run|branch -vv|diff --stat origin\/main HEAD)$/m);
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

  test(`[${shellBin}] SC3: force push targeting main/master is refused across flags, +refspec, dry-run, and implicit branch`, (t) => {
    const { work, origin, env, git } = createRepos(t, { defaultBranch: 'main' });
    const remoteBefore = git(work, '--git-dir', origin, 'rev-parse', 'refs/heads/main');
    // Amend local main so a real force push would rewrite remote history if not blocked.
    git(work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'rewritten main');

    for (const cmd of [
      'git push --force origin main',
      'git push -f origin main',
      'git push -fu origin main',
      'git push -nf origin main',
      'git push --dry-run --force origin main',
      'git push origin main --force',
      'git push --force-with-lease origin main',
      'git push --force-with-lease=main:deadbeef origin main',
      'git push --force-with origin main',
      'git push --force-with=main origin main',
      'git push --force-with-l=main origin main',
      'git push --mirror origin',
      'git push --mirror',
      'git push --m origin',
      'git push --dry-run --m origin',
      'git push --mir origin',
      'git push --dry-run --mirror origin',
      'git push -f origin :',
      'git push --force-with-lease origin :',
      'git push origin +:',
      'git push origin +main',
      'git push origin +heads/main',
      'git push origin +HEAD:main',
      'git push origin +HEAD:heads/main',
      'git push origin +HEAD:refs/heads/main',
      'git push -f origin HEAD:heads/main',
      'git push --force-with-lease origin HEAD:heads/main',
      "git push -f origin 'main@{12:00}:main'",
      "git push origin '+:/rewritten:main'",
      'git push origin +HEAD',
      'git push origin -- +main',
      'git push --force origin HEAD:refs/heads/main',
      'git push --force -- origin main',
      'git push -f',
      'git push --force origin',
      'git push --force-with-lease',
      'git push --force --all origin',
      'git -C "$PWD" push -f',
      'git -C "$PWD" push --force origin master',
      'git push origin +HEAD:master',
      'git push origin +HEAD:heads/master',
      'git push origin +HEAD:refs/heads/master',
      'git push -f origin refs/heads/master',
      "git push origin '+heads/*:heads/*'",
      "git push origin '+refs/heads/*:refs/heads/*'",
      "git push --force origin 'refs/heads/*:refs/heads/*'",
      "git push -f origin 'refs/heads/m*:refs/heads/m*'",
      "git push origin '+refs/heads/m*:refs/heads/m*'",
      "git push -f origin 'heads/mai*'",
      "git push origin '+heads/mai*:heads/mai*'",
      "git push --force-with-lease origin 'refs/heads/*in:refs/heads/*in'",
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) must exit 1; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[git-guard\] 拒绝执行/, `${shellBin} (${cmd}) must explain the refusal`);
      assert.match(res.stderr, /main \/ master/, `${shellBin} (${cmd}) must name main / master`);
      assert.equal(
        git(work, '--git-dir', origin, 'rev-parse', 'refs/heads/main'),
        remoteBefore,
        `${shellBin} (${cmd}) must not update remote main`,
      );
    }

    // From a feature branch, matching refspec `:` / `+:` must still be refused when local main exists,
    // and implicit force push from a branch tracking origin/main must also be refused.
    git(work, 'checkout', '-q', '-b', 'track-main', '--track', 'origin/main');
    for (const cmd of [
      'git push -f origin :',
      'git push --force-with-lease origin :',
      'git push origin +:',
      'git push -f',
      'git push --force-with-lease',
      'git push --force origin',
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) on track-main must exit 1; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[git-guard\] 拒绝执行/);
      assert.equal(
        git(work, '--git-dir', origin, 'rev-parse', 'refs/heads/main'),
        remoteBefore,
        `${shellBin} (${cmd}) must not update remote main`,
      );
    }

    // Deleting local main must still not let `git push --mirror` delete remote main.
    const noMainRepo = createRepos(t, { defaultBranch: 'main' });
    const noMainBefore = noMainRepo.git(noMainRepo.work, '--git-dir', noMainRepo.origin, 'rev-parse', 'refs/heads/main');
    noMainRepo.git(noMainRepo.work, 'checkout', '-q', '-b', 'only-feature');
    noMainRepo.git(noMainRepo.work, 'branch', '-q', '-D', 'main');
    for (const cmd of ['git push --mirror origin', 'git push --mirror -f origin', 'git push --dry-run --mirror origin']) {
      const res = runGuarded(shellBin, cmd, { cwd: noMainRepo.work, env: noMainRepo.env });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) without local main must exit 1; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[git-guard\] 拒绝执行/);
      assert.equal(
        noMainRepo.git(noMainRepo.work, '--git-dir', noMainRepo.origin, 'rev-parse', 'refs/heads/main'),
        noMainBefore,
        `${shellBin} (${cmd}) must not delete remote main`,
      );
    }

    // Master default branch: implicit `git push -f` and `+HEAD` are also refused.
    const masterRepo = createRepos(t, { defaultBranch: 'master' });
    const masterBefore = masterRepo.git(masterRepo.work, '--git-dir', masterRepo.origin, 'rev-parse', 'refs/heads/master');
    masterRepo.git(masterRepo.work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'rewritten master');
    for (const cmd of ['git push -f', 'git push --force-with-lease origin', 'git push origin +HEAD', 'git push -n -f origin master']) {
      const res = runGuarded(shellBin, cmd, { cwd: masterRepo.work, env: masterRepo.env });
      assert.equal(res.status, 1, `${shellBin} (${cmd}) on master must exit 1; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[git-guard\] 拒绝执行/);
      assert.equal(
        masterRepo.git(masterRepo.work, '--git-dir', masterRepo.origin, 'rev-parse', 'refs/heads/master'),
        masterBefore,
        `${shellBin} (${cmd}) must not update remote master`,
      );
    }
  });

  test(`[${shellBin}] SC3: ordinary push to main/master and force push to feature branches are allowed`, (t) => {
    const { work, origin, env, git } = createRepos(t, { defaultBranch: 'main' });
    git(work, '--git-dir', origin, 'config', 'receive.advertisePushOptions', 'true');
    writeFileSync(join(work, 'ok.txt'), 'fast-forward\n', 'utf8');
    git(work, 'add', 'ok.txt');
    git(work, 'commit', '-q', '-m', 'normal main commit');

    // Ordinary dry-run and real push to main must pass without any guard warning.
    for (const cmd of [
      'git push -q -n origin main',
      'git push -q --dry-run origin main',
      'git push -q origin main',
      'git push -q --mirror --no-m origin',
      'git push -q --force --no-force origin main',
      'git push -q -o force origin main',
      'git push -q -of origin main',
      'git push -q origin :',
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 0, `${shellBin} (${cmd}) must pass; stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /git-guard/, `${shellBin} (${cmd}) must not print a guard message`);
    }
    assert.equal(git(work, 'rev-parse', 'HEAD'), git(work, '--git-dir', origin, 'rev-parse', 'refs/heads/main'));

    // Ordinary push to master must also pass.
    const masterRepo = createRepos(t, { defaultBranch: 'master' });
    writeFileSync(join(masterRepo.work, 'ok.txt'), 'fast-forward\n', 'utf8');
    masterRepo.git(masterRepo.work, 'add', 'ok.txt');
    masterRepo.git(masterRepo.work, 'commit', '-q', '-m', 'normal master commit');
    const masterRes = runGuarded(shellBin, 'git push -q origin master', { cwd: masterRepo.work, env: masterRepo.env });
    assert.equal(masterRes.status, 0, `${shellBin} ordinary push to master must pass; stderr=${masterRes.stderr}`);
    assert.doesNotMatch(masterRes.stderr, /git-guard/);

    // Force push to feature branches (including names containing or ending with "/main" or "/master")
    // and non-main wildcard refspecs must remain allowed.
    git(work, 'checkout', '-q', '-b', 'feat/main-fix');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'feat 1');
    git(work, 'push', '-q', 'origin', 'HEAD:feat/main-fix');
    git(work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'feat 1 amended');
    for (const cmd of [
      'git push -q --force origin feat/main-fix',
      'git push -q -f origin HEAD:feat/main-fix',
      'git push -q --force-with-lease origin feat/main-fix',
      'git push -q origin +HEAD:main-backup',
      'git push -q origin +HEAD',
      "git push -q -f origin 'refs/heads/feat/*:refs/heads/feat/*'",
      "git push -q origin '+refs/heads/feat/*:refs/heads/feat/*'",
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 0, `${shellBin} (${cmd}) must pass; stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /git-guard/);
    }

    // Feature branch ending in `/main` tracking `origin/feat/main`: implicit force pushes must pass.
    git(work, 'checkout', '-q', '-b', 'feat/main');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'feat/main 1');
    git(work, 'push', '-q', '-u', 'origin', 'feat/main');
    git(work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'feat/main 1 amended');
    for (const cmd of [
      'git push -q --dry-run -f',
      'git push -q --force-with-lease',
      'git push -q --force origin',
    ]) {
      const res = runGuarded(shellBin, cmd, { cwd: work, env });
      assert.equal(res.status, 0, `${shellBin} (${cmd}) on feat/main tracking origin/feat/main must pass; stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /git-guard/);
    }

    // Feature branch ending in `/master` tracking `origin/ci/master`: implicit force push must pass.
    git(work, 'checkout', '-q', '-b', 'ci/master');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'ci/master 1');
    git(work, 'push', '-q', '-u', 'origin', 'ci/master');
    git(work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'ci/master 1 amended');
    const ciMasterRes = runGuarded(shellBin, 'git push -q --force-with-lease', { cwd: work, env });
    assert.equal(ciMasterRes.status, 0, `${shellBin} implicit force push on ci/master must pass; stderr=${ciMasterRes.stderr}`);
    assert.doesNotMatch(ciMasterRes.stderr, /git-guard/);

    // Explicit user override GIT_SKIP_GATE_OK=1 allows an authorized force push and logs a trace.
    git(work, 'checkout', '-q', 'main');
    git(work, 'commit', '-q', '--amend', '--allow-empty', '-m', 'authorized rewrite');
    const overrideRes = runGuarded(shellBin, 'GIT_SKIP_GATE_OK=1 git push -q --force origin main', { cwd: work, env });
    assert.equal(overrideRes.status, 0, `${shellBin} authorized force push must pass; stderr=${overrideRes.stderr}`);
    assert.match(overrideRes.stderr, /已按授权跳过 git 门禁/);
  });
}

test('#413 SC2: non-interactive bash -c via BASH_ENV blocks force-push main and --no-verify, allows feature push, and prints verbatim ok on echo ok', (t) => {
  const { fakeHome, origin, work, env, git } = createRepos(t);
  const bashenvPath = join(fakeHome, '.bashenv');
  const quoted = `'${GUARD_SCRIPT.replaceAll("'", "'\\''")}'`;
  writeFileSync(bashenvPath, `[ -r ${quoted} ] && . ${quoted}\n`, 'utf8');
  const bashEnv = { ...env, BASH_ENV: bashenvPath };
  const runBashC = (cmd) =>
    spawnSync('bash', ['-c', cmd], {
      cwd: work,
      env: bashEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 20000,
    });

  // 1) Non-interactive echo ok produces verbatim "ok\n" and empty stderr.
  const echoRes = runBashC('echo ok');
  assert.equal(echoRes.status, 0, echoRes.stderr);
  assert.equal(echoRes.stdout, 'ok\n');
  assert.equal(echoRes.stderr, '');

  // 2) Dangerous git push --force origin main and commit --no-verify via bash -c are blocked.
  const headBefore = git(work, 'rev-parse', 'HEAD');
  const remoteMainBefore = git(origin, 'rev-parse', 'refs/heads/main');
  for (const cmd of ['git push --force origin main', 'git commit --allow-empty -m blocked --no-verify']) {
    const blocked = runBashC(cmd);
    assert.notEqual(blocked.status, 0, `bash -c (${cmd}) must exit non-zero`);
    assert.match(blocked.stderr, /\[git-guard\] 拒绝执行/);
  }
  assert.equal(git(work, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), remoteMainBefore);

  // 3) Normal git push to a feature branch via bash -c still succeeds.
  git(work, 'checkout', '-q', '-b', 'feat/bash-c-ok');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'feature commit');
  const okPush = runBashC('git push -q origin HEAD:feat/bash-c-ok');
  assert.equal(okPush.status, 0, okPush.stderr);
  assert.equal(okPush.stdout, '');
  assert.equal(okPush.stderr, '');
});

test('#421: hook rejects long flag, hook override and short commit flag with a safe command', () => {
  const hook = join(REPO_ROOT, 'claude/hooks/block-no-verify-scoped.mjs');
  for (const [command, next] of [
    ['git push --no-verify', 'git push -h'],
    ['git -c core.hooksPath=/dev/null commit', 'git config --show-origin --get-all core.hooksPath'],
    ['git commit -n', 'git commit -h'],
  ]) {
    const res = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8',
    });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /^BLOCKED:/);
    assert.equal(res.stderr.trim().split('\n').at(-1), '下一步：' + next);
  }
});
