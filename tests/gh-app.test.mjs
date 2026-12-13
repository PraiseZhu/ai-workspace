import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EOD_COMMON = join(REPO_ROOT, 'claude', 'scripts', 'lib', 'eod-gitlab-common.sh');
const CHECK_PR_ISSUE = join(REPO_ROOT, 'scripts', 'gates', 'check-pr-issue.sh');
const ENV_PITFALLS = join(REPO_ROOT, 'claude', 'rules-lib', 'env-pitfalls.md');
const POSIX_SH = ['', 'bin', 'sh'].join('/');
const FAKE_TOKEN = 'ghs_FAKE_APP_TOKEN_EOD_445566';
const SAMPLE_PRS = JSON.stringify([
  {
    number: 42,
    title: '[auto-EOD] test',
    state: 'OPEN',
    url: 'https://github.com/PraiseZhu/demo/pull/42',
    createdAt: '2026-12-13T00:00:00Z',
    body: 'demo',
  },
]);

function readLines(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
}

function setupEodSandbox(t, { installGhApp = true, ghAppMode = 'ok' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-eod-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHome = join(dir, 'home');
  const binDir = join(dir, 'bin');
  const repoDir = join(dir, 'Project Demo');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const init = spawnSync('git', ['init', '-q', repoDir], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const remote = spawnSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'git@github.com:PraiseZhu/demo.git'], { encoding: 'utf8' });
  assert.equal(remote.status, 0, remote.stderr);

  const appLog = join(dir, 'gh-app.log');
  const ghLog = join(dir, 'gh.log');

  writeFileSync(
    join(binDir, 'gh'),
    [
      `#!${POSIX_SH}`,
      `printf '%s|%s\\n' "\${GH_TOKEN:-}" "$*" >> "${ghLog}"`,
      `printf '%s\\n' '${SAMPLE_PRS}'`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  if (installGhApp) {
    const ghAppDir = join(fakeHome, '.claude', 'skills', 'approve-exec', 'scripts', 'bin');
    mkdirSync(ghAppDir, { recursive: true });
    const ghAppPath = join(ghAppDir, 'gh-app');
    if (ghAppMode === 'ok') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s\\n' "$*" >> "${appLog}"`,
          `printf '%s\\n' '${SAMPLE_PRS}'`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    } else if (ghAppMode === 'error') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s\\n' "$*" >> "${appLog}"`,
          `printf 'gh-route: failed with %s\\n' "${FAKE_TOKEN}" >&2`,
          'exit 2',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    } else if (ghAppMode === 'hang') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s\\n' "$*" >> "${appLog}"`,
          'sleep 5',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    }
  }

  return { dir, fakeHome, binDir, repoDir, appLog, ghLog };
}

function runEodOpenMrs(ctx, { scriptPath = EOD_COMMON, extraEnv = {}, calls = 1 } = {}) {
  const env = {
    ...process.env,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    PATH: `${ctx.binDir}${delimiter}${process.env.PATH || ''}`,
    ...extraEnv,
  };
  if (!('GH_TOKEN' in extraEnv)) delete env.GH_TOKEN;
  const body = [
    `. "${scriptPath}"`,
    ...Array.from({ length: calls }, () => `eod_open_mrs_json "${ctx.repoDir}" "feat/test"`),
  ].join('\n');
  const res = spawnSync('bash', ['--noprofile', '--norc', '-c', body], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(res.error);
  return res;
}

test('SC4: eod-gitlab-common.sh calls gh pr list through gh-app when installed', (t) => {
  const ctx = setupEodSandbox(t, { installGhApp: true });
  const res = runEodOpenMrs(ctx);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(JSON.parse(res.stdout)[0].number, 42);
  const appCalls = readLines(ctx.appLog);
  assert.equal(appCalls.length, 1);
  assert.match(appCalls[0], /^pr list --head feat\/test --json /);
  assert.equal(readLines(ctx.ghLog).length, 0);
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('SC1 & SC4: eod-gitlab-common.sh falls back to gh with exactly one gh_app_missing line across calls', (t) => {
  const ctx = setupEodSandbox(t, { installGhApp: false });
  const res = runEodOpenMrs(ctx, { calls: 2 });
  assert.equal(res.status, 0, res.stderr);
  const missingLines = res.stderr.trim().split('\n').filter((l) => l === 'gh_app_missing');
  assert.equal(missingLines.length, 1, `expected exactly 1 gh_app_missing line, got stderr=${JSON.stringify(res.stderr)}`);
  assert.equal(readLines(ctx.ghLog).length, 2);
});

test('SC1 & SC4: eod-gitlab-common.sh uses gh directly when GH_TOKEN is already set', (t) => {
  const ctx = setupEodSandbox(t, { installGhApp: true });
  const res = runEodOpenMrs(ctx, { extraEnv: { GH_TOKEN: FAKE_TOKEN } });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(readLines(ctx.appLog).length, 0);
  const ghCalls = readLines(ctx.ghLog);
  assert.equal(ghCalls.length, 1);
  assert.ok(ghCalls[0].startsWith(`${FAKE_TOKEN}|pr list `));
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('SC4: eod-gitlab-common.sh falls back cleanly when gh-app errors or times out without leaking tokens', (t) => {
  const errCtx = setupEodSandbox(t, { installGhApp: true, ghAppMode: 'error' });
  const errRes = runEodOpenMrs(errCtx);
  assert.equal(errRes.status, 0, errRes.stderr);
  assert.equal(JSON.parse(errRes.stdout)[0].number, 42);
  assert.equal(errRes.stderr.trim(), 'gh_app_error');
  assert.equal(readLines(errCtx.appLog).length, 1);
  assert.equal(readLines(errCtx.ghLog).length, 1);
  assert.ok(!errRes.stdout.includes(FAKE_TOKEN) && !errRes.stderr.includes(FAKE_TOKEN));

  const hangCtx = setupEodSandbox(t, { installGhApp: true, ghAppMode: 'hang' });
  const start = Date.now();
  const hangRes = runEodOpenMrs(hangCtx, { extraEnv: { GH_APP_TIMEOUT_SEC: '1' } });
  assert.equal(hangRes.status, 0, hangRes.stderr);
  assert.ok(Date.now() - start < 4000, 'timeout fallback must not hang');
  assert.equal(JSON.parse(hangRes.stdout)[0].number, 42);
  assert.equal(hangRes.stderr.trim(), 'gh_app_error');
  assert.equal(readLines(hangCtx.ghLog).length, 1);
});

test('SC4: copied deployed eod-gitlab-common.sh locates helper via EOD_SOURCE_ROOT symlink', (t) => {
  const ctx = setupEodSandbox(t, { installGhApp: true });
  const deployedLib = join(ctx.fakeHome, '.claude', 'scripts', 'lib');
  const sourceScripts = join(ctx.fakeHome, 'AI-Agent', 'Claude', 'capabilities', 'source', 'scripts');
  mkdirSync(deployedLib, { recursive: true });
  mkdirSync(sourceScripts, { recursive: true });
  const copied = join(deployedLib, 'eod-gitlab-common.sh');
  copyFileSync(EOD_COMMON, copied);
  symlinkSync(CHECK_PR_ISSUE, join(sourceScripts, 'check-pr-issue.sh'));

  const res = runEodOpenMrs(ctx, {
    scriptPath: copied,
    extraEnv: {
      EOD_SOURCE_ROOT: join(ctx.fakeHome, 'AI-Agent', 'Claude', 'capabilities', 'source'),
      EOD_PROJECTS_ROOT: join(ctx.fakeHome, 'AI-Agent', 'Claude', 'projects'),
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(readLines(ctx.appLog).length, 1);
  assert.equal(readLines(ctx.ghLog).length, 0);
});

function makeRestrictedBinDir(baseDir, name, tools) {
  const dir = join(baseDir, name);
  mkdirSync(dir, { recursive: true });
  for (const tool of tools) {
    let target = '';
    if (tool === 'node') {
      target = process.execPath;
    } else if (tool === 'python3') {
      const py = spawnSync('python3', ['-c', 'import os, sys; print(os.path.realpath(sys.executable))'], { encoding: 'utf8' });
      if (py.status === 0) target = py.stdout.trim();
    } else {
      const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' });
      if (found.status === 0) target = found.stdout.trim();
    }
    if (target && target.startsWith('/')) {
      symlinkSync(target, join(dir, tool));
    }
  }
  return dir;
}

test('P1 regression: gh-app.sh and standalone eod-gitlab-common.sh time out even without timeout/gtimeout (python3, node, and pure POSIX watchdog)', (t) => {
  const baseTools = ['bash', 'sh', 'git', 'jq', 'grep', 'dirname', 'readlink', 'sleep', 'pkill', 'pgrep', 'rm'];

  for (const [label, extraTools, standaloneCopy] of [
    ['helper with python3 only (no timeout/gtimeout)', ['python3'], false],
    ['helper with node only (no timeout/gtimeout/python3)', ['node'], false],
    ['helper pure POSIX watchdog (no timeout/gtimeout/python3/node)', [], false],
    ['standalone copied eod-gitlab-common.sh (no timeout/gtimeout/python3/node)', [], true],
  ]) {
    const ctx = setupEodSandbox(t, { installGhApp: true, ghAppMode: 'hang' });
    const restrictedBin = makeRestrictedBinDir(ctx.dir, 'restricted-bin', [...baseTools, ...extraTools]);
    let scriptPath = EOD_COMMON;
    const extraEnv = {
      PATH: `${ctx.binDir}${delimiter}${restrictedBin}`,
      GH_APP_TIMEOUT_SEC: '1',
    };
    if (standaloneCopy) {
      const isolatedDir = join(ctx.dir, 'isolated');
      mkdirSync(isolatedDir, { recursive: true });
      scriptPath = join(isolatedDir, 'eod-gitlab-common.sh');
      copyFileSync(EOD_COMMON, scriptPath);
      extraEnv.EOD_SOURCE_ROOT = join(ctx.dir, 'nonexistent-source');
      extraEnv.EOD_PROJECTS_ROOT = join(ctx.dir, 'nonexistent-projects');
    }

    const start = Date.now();
    const res = runEodOpenMrs(ctx, { scriptPath, extraEnv });
    const elapsed = Date.now() - start;
    assert.equal(res.status, 0, `${label}: stderr=${res.stderr}`);
    assert.ok(elapsed < 4000, `${label}: expected fast timeout fallback, took ${elapsed}ms`);
    assert.equal(JSON.parse(res.stdout)[0].number, 42, `${label}: stdout=${res.stdout}`);
    assert.equal(res.stderr.trim(), 'gh_app_error', `${label}: stderr=${res.stderr}`);
    assert.equal(readLines(ctx.appLog).length, 1, `${label}: appLog`);
    assert.equal(readLines(ctx.ghLog).length, 1, `${label}: ghLog`);
  }
});

test('R2-P1 regression: parent exiting on SIGTERM while descendant ignores SIGTERM and holds stdout never hangs', (t) => {
  const pyReal = spawnSync('python3', ['-c', 'import os, sys; print(os.path.realpath(sys.executable))'], { encoding: 'utf8' });
  assert.equal(pyReal.status, 0, pyReal.stderr);
  const pyBin = pyReal.stdout.trim();
  const baseTools = ['bash', 'sh', 'git', 'jq', 'grep', 'dirname', 'readlink', 'sleep', 'pkill', 'pgrep', 'rm'];

  for (const [label, extraTools, standaloneCopy] of [
    ['python3 timeout kills SIGTERM-ignoring child', ['python3'], false],
    ['node timeout kills SIGTERM-ignoring child', ['node'], false],
    ['pure POSIX watchdog kills SIGTERM-ignoring child', [], false],
    ['standalone eod pure POSIX watchdog kills SIGTERM-ignoring child', [], true],
  ]) {
    const ctx = setupEodSandbox(t, { installGhApp: true, ghAppMode: 'ok' });
    const ghAppPath = join(ctx.fakeHome, '.claude', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app');
    // Parent spawns a child that ignores SIGTERM and sleeps 8s while holding stdout, then parent exits immediately on SIGTERM.
    writeFileSync(
      ghAppPath,
      [
        `#!${pyBin}`,
        'import os, signal, subprocess, sys, time',
        `with open(${JSON.stringify(ctx.appLog)}, "a") as f: f.write(" ".join(sys.argv[1:]) + "\\n")`,
        `child = subprocess.Popen([${JSON.stringify(pyBin)}, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(8)"])`,
        'signal.signal(signal.SIGTERM, lambda s, f: os._exit(143))',
        'time.sleep(8)',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const restrictedBin = makeRestrictedBinDir(ctx.dir, 'restricted-bin', [...baseTools, ...extraTools]);
    let scriptPath = EOD_COMMON;
    const extraEnv = {
      PATH: `${ctx.binDir}${delimiter}${restrictedBin}`,
      GH_APP_TIMEOUT_SEC: '1',
    };
    if (standaloneCopy) {
      const isolatedDir = join(ctx.dir, 'isolated');
      mkdirSync(isolatedDir, { recursive: true });
      scriptPath = join(isolatedDir, 'eod-gitlab-common.sh');
      copyFileSync(EOD_COMMON, scriptPath);
      extraEnv.EOD_SOURCE_ROOT = join(ctx.dir, 'nonexistent-source');
      extraEnv.EOD_PROJECTS_ROOT = join(ctx.dir, 'nonexistent-projects');
    }

    const start = Date.now();
    const res = runEodOpenMrs(ctx, { scriptPath, extraEnv });
    const elapsed = Date.now() - start;
    assert.equal(res.status, 0, `${label}: stderr=${res.stderr}`);
    assert.ok(elapsed < 5000, `${label}: hung waiting on SIGTERM-ignoring child (${elapsed}ms)`);
    assert.equal(JSON.parse(res.stdout)[0].number, 42, `${label}: stdout=${res.stdout}`);
    assert.equal(res.stderr.trim(), 'gh_app_error', `${label}: stderr=${res.stderr}`);
    assert.equal(readLines(ctx.appLog).length, 1, `${label}: appLog`);
    assert.equal(readLines(ctx.ghLog).length, 1, `${label}: ghLog`);
  }

  // Also test Python direct path (scripts/gates/lib/gh_app.py) with a SIGTERM-ignoring descendant.
  const pyCtx = setupEodSandbox(t, { installGhApp: true, ghAppMode: 'ok' });
  const pyGhApp = join(pyCtx.fakeHome, '.claude', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app');
  writeFileSync(
    pyGhApp,
    [
      `#!${pyBin}`,
      'import os, signal, subprocess, sys, time',
      `with open(${JSON.stringify(pyCtx.appLog)}, "a") as f: f.write(" ".join(sys.argv[1:]) + "\\n")`,
      `subprocess.Popen([${JSON.stringify(pyBin)}, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(8)"])`,
      'signal.signal(signal.SIGTERM, lambda s, f: os._exit(143))',
      'time.sleep(8)',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const pyStart = Date.now();
  const pyRes = spawnSync(
    'python3',
    ['-B', '-c', 'import sys; sys.path.insert(0, "scripts/gates/lib"); from gh_app import run_gh; r = run_gh(["pr", "list"]); print(r.stdout.strip())'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: pyCtx.fakeHome,
        USERPROFILE: pyCtx.fakeHome,
        PATH: `${pyCtx.binDir}${delimiter}${process.env.PATH || ''}`,
        GH_APP_TIMEOUT_SEC: '1',
      },
      timeout: 10_000,
    },
  );
  const pyElapsed = Date.now() - pyStart;
  assert.equal(pyRes.status, 0, `gh_app.py: stderr=${pyRes.stderr}`);
  assert.ok(pyElapsed < 5000, `gh_app.py hung waiting on SIGTERM-ignoring child (${pyElapsed}ms)`);
  assert.equal(JSON.parse(pyRes.stdout)[0].number, 42);
  assert.equal(pyRes.stderr.trim(), 'gh_app_error');
  assert.equal(readLines(pyCtx.appLog).length, 1);
  assert.equal(readLines(pyCtx.ghLog).length, 1);
});

test('R2-P2 regression: invalid GH_APP_TIMEOUT_SEC falls back safely instead of disabling watchdog', (t) => {
  const baseTools = ['bash', 'sh', 'git', 'jq', 'grep', 'dirname', 'readlink', 'sleep', 'pkill', 'pgrep', 'rm'];
  for (const [label, standaloneCopy] of [
    ['gh-app.sh pure POSIX watchdog with bogus GH_APP_TIMEOUT_SEC', false],
    ['standalone eod pure POSIX watchdog with bogus GH_APP_TIMEOUT_SEC', true],
  ]) {
    const ctx = setupEodSandbox(t, { installGhApp: true, ghAppMode: 'hang' });
    const restrictedBin = makeRestrictedBinDir(ctx.dir, 'restricted-bin', baseTools);
    let scriptPath = EOD_COMMON;
    const extraEnv = {
      PATH: `${ctx.binDir}${delimiter}${restrictedBin}`,
      GH_APP_TIMEOUT_SEC: 'bogus',
      _GH_APP_DEFAULT_TIMEOUT_SEC: '1',
    };
    if (standaloneCopy) {
      const isolatedDir = join(ctx.dir, 'isolated');
      mkdirSync(isolatedDir, { recursive: true });
      scriptPath = join(isolatedDir, 'eod-gitlab-common.sh');
      copyFileSync(EOD_COMMON, scriptPath);
      extraEnv.EOD_SOURCE_ROOT = join(ctx.dir, 'nonexistent-source');
      extraEnv.EOD_PROJECTS_ROOT = join(ctx.dir, 'nonexistent-projects');
    }

    const start = Date.now();
    const res = runEodOpenMrs(ctx, { scriptPath, extraEnv });
    const elapsed = Date.now() - start;
    assert.equal(res.status, 0, `${label}: stderr=${res.stderr}`);
    assert.ok(elapsed < 4000, `${label}: bogus timeout disabled watchdog (${elapsed}ms)`);
    assert.equal(JSON.parse(res.stdout)[0].number, 42, `${label}: stdout=${res.stdout}`);
    assert.equal(res.stderr.trim(), 'gh_app_error', `${label}: stderr=${res.stderr}`);
    assert.equal(readLines(ctx.ghLog).length, 1, `${label}: ghLog`);
  }
});

test('SC5: env-pitfalls.md documents all 8 GitHub Apps, references/github-identity.md, exceptions, and removes placeholder', () => {
  const lines = readFileSync(ENV_PITFALLS, 'utf8').split(/\r?\n/);
  const identityLine = lines.find((line) => line.startsWith('- GitHub 身份：'));
  assert.ok(identityLine, 'env-pitfalls.md must contain a GitHub 身份 rule');
  assert.ok(!identityLine.includes('例外清单待用户定'), 'must remove 例外清单待用户定');
  assert.ok(!lines.some((line) => line.includes('例外清单待用户定')), 'must remove 例外清单待用户定 everywhere');

  for (const required of [
    '从开 issue 之后到合并',
    'BUILD 和 lead 用 PraiseBuild',
    'issue 和看板用 PraiseTriage',
    '执行会话的 PR 写和检查读用 PraiseDEVIN',
    'PR 读用 Praise Reviewer',
    'Actions 读用 Praise QA',
    '合并前核对用 Praise Merge',
    '本地审查和盯梢用 PraiseWatch',
    '合并后清理用 PraiseSweepingMonk',
    'references/github-identity.md',
    '建 issue、开 PR、转 Ready、批准、合并、合并证据',
    '看板派单、合并伙伴、盯梢、审查机',
    '按调用者身份算结果的读取',
    'Projects v2',
    'App 读不到',
    'App 没装的 owner',
    '新建项目建仓',
  ]) {
    assert.ok(identityLine.includes(required), `GitHub 身份 rule missing: ${required}`);
  }
});

test('syntax checks pass for scripts/gates/lib helpers and eod-gitlab-common.sh', () => {
  const nodeCheck = spawnSync(process.execPath, ['--check', join(REPO_ROOT, 'scripts', 'gates', 'lib', 'gh-app.mjs')], { encoding: 'utf8' });
  assert.equal(nodeCheck.status, 0, nodeCheck.stderr);

  const pyCheck = spawnSync('python3', ['-c', 'import pathlib; p = pathlib.Path("scripts/gates/lib/gh_app.py"); compile(p.read_bytes(), str(p), "exec")'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(pyCheck.status, 0, pyCheck.stderr);

  for (const sh of [join(REPO_ROOT, 'scripts', 'gates', 'lib', 'gh-app.sh'), EOD_COMMON]) {
    const shCheck = spawnSync('bash', ['-n', sh], { encoding: 'utf8' });
    assert.equal(shCheck.status, 0, `${sh}: ${shCheck.stderr}`);
  }
});
