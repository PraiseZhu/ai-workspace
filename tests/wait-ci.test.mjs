import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGhRunner, findGhApp, sanitizeTokens } from '../scripts/gates/lib/gh-app.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WAIT_CI = join(REPO_ROOT, 'scripts', 'gates', 'wait-ci.mjs');
const POSIX_SH = ['', 'bin', 'sh'].join('/');
const FAKE_TOKEN = 'ghs_FAKE_APP_TOKEN_WAIT_CI_998877';
const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678';

function setupSandbox(t, { installGhApp = true, ghAppMode = 'ok', finalBucket = 'pass' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wait-ci-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHome = join(dir, 'home');
  const binDir = join(dir, 'bin');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const appLog = join(dir, 'gh-app.log');
  const ghLog = join(dir, 'gh.log');
  const counterFile = join(dir, 'checks-count.txt');

  // Fake `gh` responds to `pr view` and 3 rounds of `pr checks`.
  writeFileSync(
    join(binDir, 'gh'),
    [
      `#!${POSIX_SH}`,
      `printf '%s|%s\\n' "\${GH_TOKEN:-}" "$*" >> "${ghLog}"`,
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
      `  printf '%s\\n' "${HEAD_SHA}"`,
      '  exit 0',
      'fi',
      'if [ "$1" = "pr" ] && [ "$2" = "checks" ]; then',
      `  n=0; [ -f "${counterFile}" ] && n=$(cat "${counterFile}")`,
      '  n=$((n + 1))',
      `  printf '%s' "$n" > "${counterFile}"`,
      '  if [ "$n" -lt 3 ]; then',
      '    printf \'[{"name":"ci","bucket":"pending"}]\\n\'',
      '    exit 8',
      '  fi',
      `  printf '[{"name":"ci","bucket":"%s"}]\\n' "${finalBucket}"`,
      `  if [ "${finalBucket}" = "pass" ]; then exit 0; else exit 1; fi`,
      'fi',
      'exit 99',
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
          'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
          `  printf '%s\\n' "${HEAD_SHA}"`,
          '  exit 0',
          'fi',
          'if [ "$1" = "pr" ] && [ "$2" = "checks" ]; then',
          `  n=0; [ -f "${counterFile}" ] && n=$(cat "${counterFile}")`,
          '  n=$((n + 1))',
          `  printf '%s' "$n" > "${counterFile}"`,
          '  if [ "$n" -lt 3 ]; then',
          '    printf \'[{"name":"ci","bucket":"pending"}]\\n\'',
          '    exit 8',
          '  fi',
          `  printf '[{"name":"ci","bucket":"%s"}]\\n' "${finalBucket}"`,
          `  if [ "${finalBucket}" = "pass" ]; then exit 0; else exit 1; fi`,
          'fi',
          'exit 99',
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

  return { dir, fakeHome, binDir, appLog, ghLog };
}

function runWaitCi(ctx, extraEnv = {}, scriptPath = WAIT_CI) {
  const env = {
    ...process.env,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    PATH: `${ctx.binDir}${delimiter}${process.env.PATH || ''}`,
    ...extraEnv,
  };
  if (!('GH_TOKEN' in extraEnv)) delete env.GH_TOKEN;
  const res = spawnSync(process.execPath, [
    scriptPath, '--repo', 'PraiseZhu/ai-workspace', '--pr', '209',
    '--interval', '0.05', '--max-seconds', '10',
  ], { encoding: 'utf8', env, timeout: 15_000 });
  assert.ifError(res.error);
  return res;
}

function readLines(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
}

test('SC2: wait-ci polls 3 rounds via gh-app and exits 0 when all checks pass', (t) => {
  const ctx = setupSandbox(t, { installGhApp: true, finalBucket: 'pass' });
  const res = runWaitCi(ctx);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /wait-ci: 全部通过 \| PraiseZhu\/ai-workspace#209/);
  assert.equal(res.stderr, '');

  const appCalls = readLines(ctx.appLog);
  const ghCalls = readLines(ctx.ghLog);
  // 1 initial readHead + 3 rounds * (readChecks + readHead) = 7 calls, all via gh-app.
  assert.equal(appCalls.length, 7, `expected 7 gh-app calls, got ${appCalls.length}: ${appCalls.join('; ')}`);
  assert.equal(appCalls.filter((l) => l.startsWith('pr checks ')).length, 3);
  assert.equal(appCalls.filter((l) => l.startsWith('pr view ')).length, 4);
  assert.equal(ghCalls.length, 0, 'direct gh must not be called when gh-app succeeds');
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('SC2: wait-ci polls 3 rounds via gh-app and exits 1 when a check fails', (t) => {
  const ctx = setupSandbox(t, { installGhApp: true, finalBucket: 'fail' });
  const res = runWaitCi(ctx);
  assert.equal(res.status, 1, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /wait-ci: 有检查失败 \| PraiseZhu\/ai-workspace#209/);
  assert.equal(res.stderr, '', 'failed CI check JSON must not trigger gh_app_error fallback');

  const appCalls = readLines(ctx.appLog);
  const ghCalls = readLines(ctx.ghLog);
  assert.equal(appCalls.length, 7);
  assert.equal(ghCalls.length, 0, 'failed check is a valid gh response and must not fall back to gh');
});

test('SC1: wait-ci falls back to gh with exactly one gh_app_missing line when gh-app is absent', (t) => {
  const ctx = setupSandbox(t, { installGhApp: false, finalBucket: 'pass' });
  const res = runWaitCi(ctx);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  const missingLines = res.stderr.trim().split('\n').filter((l) => l === 'gh_app_missing');
  assert.equal(missingLines.length, 1, `expected exactly 1 gh_app_missing line, got stderr=${JSON.stringify(res.stderr)}`);
  assert.equal(readLines(ctx.ghLog).length, 7);
});

test('SC1: wait-ci uses gh directly when caller sets GH_TOKEN and never leaks token', (t) => {
  const ctx = setupSandbox(t, { installGhApp: true, finalBucket: 'pass' });
  const res = runWaitCi(ctx, { GH_TOKEN: FAKE_TOKEN });
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(res.stderr, '');
  assert.equal(readLines(ctx.appLog).length, 0, 'gh-app must be bypassed when GH_TOKEN is already set');
  const ghCalls = readLines(ctx.ghLog);
  assert.equal(ghCalls.length, 7);
  assert.ok(ghCalls.every((line) => line.startsWith(`${FAKE_TOKEN}|`)));
  assert.ok(!res.stdout.includes(FAKE_TOKEN) && !res.stderr.includes(FAKE_TOKEN));
});

test('fallback: wait-ci falls back to gh when gh-app errors or times out without leaking tokens', (t) => {
  const errCtx = setupSandbox(t, { installGhApp: true, ghAppMode: 'error', finalBucket: 'pass' });
  const errRes = runWaitCi(errCtx);
  assert.equal(errRes.status, 0, `stdout=${errRes.stdout}\nstderr=${errRes.stderr}`);
  assert.equal(errRes.stderr.trim(), 'gh_app_error');
  assert.ok(readLines(errCtx.appLog).length >= 1);
  assert.equal(readLines(errCtx.ghLog).length, 7);
  assert.ok(!errRes.stdout.includes(FAKE_TOKEN) && !errRes.stderr.includes(FAKE_TOKEN), 'token must never leak');

  const hangCtx = setupSandbox(t, { installGhApp: true, ghAppMode: 'hang', finalBucket: 'pass' });
  const start = Date.now();
  const hangRes = runWaitCi(hangCtx, { GH_APP_TIMEOUT_MS: '150' });
  assert.equal(hangRes.status, 0, `stdout=${hangRes.stdout}\nstderr=${hangRes.stderr}`);
  assert.ok(Date.now() - start < 8000, 'timeout fallback must not hang');
  assert.equal(hangRes.stderr.trim(), 'gh_app_error');
  assert.equal(readLines(hangCtx.ghLog).length, 7);
});

test('wait-ci works through a symlinked runtime path', (t) => {
  const ctx = setupSandbox(t, { installGhApp: true, finalBucket: 'pass' });
  const runtimeDir = join(ctx.dir, 'runtime-scripts');
  mkdirSync(runtimeDir, { recursive: true });
  const linkedWaitCi = join(runtimeDir, 'wait-ci.mjs');
  symlinkSync(WAIT_CI, linkedWaitCi);
  const res = runWaitCi(ctx, {}, linkedWaitCi);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(readLines(ctx.appLog).length, 7);
  assert.equal(readLines(ctx.ghLog).length, 0);
});

test('gh-app.mjs helper exports sanitizeTokens and findGhApp', (t) => {
  const ctx = setupSandbox(t, { installGhApp: true });
  const found = findGhApp({ HOME: ctx.fakeHome });
  assert.ok(found && found.endsWith(join('.claude', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app')));
  assert.equal(findGhApp({ HOME: join(ctx.dir, 'empty-home') }), null);

  const scrubbed = sanitizeTokens(`err ${FAKE_TOKEN} ghp_1234567890abcd custom_secret_val`, {
    GH_TOKEN: 'custom_secret_val',
  });
  assert.ok(!scrubbed.includes(FAKE_TOKEN));
  assert.ok(!scrubbed.includes('ghp_1234567890abcd'));
  assert.ok(!scrubbed.includes('custom_secret_val'));

  const chunks = [];
  const runGh = createGhRunner({
    env: { HOME: join(ctx.dir, 'empty-home'), PATH: `${ctx.binDir}${delimiter}${process.env.PATH || ''}` },
    stderr: { write: (s) => chunks.push(s) },
  });
  const r1 = runGh(['pr', 'view', '1', '--repo', 'PraiseZhu/ai-workspace']);
  const r2 = runGh(['pr', 'view', '1', '--repo', 'PraiseZhu/ai-workspace']);
  assert.equal(r1.status, 0);
  assert.equal(r2.status, 0);
  assert.deepEqual(chunks, ['gh_app_missing\n']);
});
