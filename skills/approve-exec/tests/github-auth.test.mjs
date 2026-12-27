import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ghRunner } from '../scripts/lib/github.mjs';
import { ghChecksRunner } from '../scripts/lib/pr-checks.mjs';
import { runBodyReadyCheck } from '../scripts/check-pr.mjs';
import {
  DEFAULT_PERMISSIONS,
  MISSING_PERMISSION,
  getInstallationToken,
} from '../scripts/lib/app-token.mjs';
import { ghAppEnv, ghEnvFor, personalGhEnv, selectAppForOwner } from '../scripts/lib/github.mjs';

test('ghRunner 给每次 gh 调用注入 App GH_TOKEN 并移除其他令牌环境变量', () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-gh-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const seen = join(root, 'seen');
  const state = join(root, 'state');
  mkdirSync(state, { mode: 0o700 });
  const permissionsKey = JSON.stringify(Object.fromEntries(Object.entries(DEFAULT_PERMISSIONS).sort()));
  const cache = join(state, `token-praisezhu-${Buffer.from(permissionsKey).toString('base64url')}.json`);
  writeFileSync(cache, JSON.stringify({ owner: 'PraiseZhu', permissionsKey, token: 'app-token', expiresAt: Date.now() + 3600000 }), { mode: 0o600 });
  const script = [
    '#!/bin/sh',
    'set -eu',
    'test "$GH_TOKEN" = app-token',
    'test -z "${GITHUB_TOKEN:-}"',
    `printf '%s|' "$GH_TOKEN" >> "${seen}"`,
    'case "$1 $2" in',
    '  "pr checks") echo \'[{"name":"ci","bucket":"pass"}]\' ;;',
    '  "api repos/PraiseZhu/demo/issues/6") echo "{}" ;;',
    '  "api repos/PraiseZhu/demo/issues/6/comments?per_page=100&page=1") echo "[]" ;;',
    '  "api repos/PraiseZhu/demo/pulls/5/files?per_page=100&page=1") echo \'[{"filename":"guide.md"}]\' ;;',
    '  "api repos/PraiseZhu/demo/pulls/5") if [ "$#" -gt 2 ]; then echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; else echo \'{"state":"open","draft":false}\' ; fi ;;',
    '  "api repos/PraiseZhu/demo/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/check-runs?per_page=100") echo \'{"check_runs":[{"name":"ci","status":"completed","conclusion":"success","started_at":"2026-01-01T00:00:00Z"}]}\' ;;',
    '  "api rate_limit") echo \'{"ok":true}\' ;;',
    '  *) exit 2 ;;',
    'esac',
  ].join('\n');
  writeFileSync(join(bin, 'gh'), script, { mode: 0o700 });
  writeFileSync(join(bin, 'bash'), '#!/bin/sh\nexec gh api rate_limit\n', { mode: 0o700 });
  const old = { PATH: process.env.PATH, GH: process.env.GH_TOKEN, GITHUB: process.env.GITHUB_TOKEN, STATE: process.env.APPROVE_EXEC_STATE_DIR };
  try {
    process.env.PATH = `${bin}:${old.PATH}`;
    process.env.GH_TOKEN = 'personal-token';
    process.env.GITHUB_TOKEN = 'personal-token-2';
    process.env.APPROVE_EXEC_STATE_DIR = state;
    const out = ghRunner(null, { owner: 'PraiseZhu' })(['api', 'rate_limit']);
    assert.deepEqual(out, { ok: true });
    assert.equal(ghChecksRunner(null)(['pr', 'checks', '5', '--repo', 'PraiseZhu/demo']).status, 0);
    assert.equal(runBodyReadyCheck('PraiseZhu/demo#5', 'PraiseZhu/demo#6').ok, true);
    const run = (scriptPath, args) => spawnSync(process.execPath, [new URL(scriptPath, import.meta.url), ...args].map((arg) => arg instanceof URL ? decodeURIComponent(arg.pathname) : arg), { encoding: 'utf8' });
    const check = run('../scripts/check-pr.mjs', ['--item', 'PraiseZhu/demo#6', '--pr', '5', '--stage', 'ready']);
    assert.equal(check.status, 0, check.stderr || check.stdout);
    const wait = run('../scripts/pr-watch/wait-check.mjs', ['--repo', 'PraiseZhu/demo', '--pr', '5', '--check', 'ci', '--timeout-min', '0']);
    assert.equal(wait.status, 0, wait.stderr);
    assert.equal(readFileSync(seen, 'utf8'), 'app-token|'.repeat(10));
    // PR 仓有安装时也不能把它的身份固定给另一组织的任务读取。
    writeFileSync(join(bin, 'bash'), script.split('\n')[0] + '\ntest -z "${GH_TOKEN+x}" && test -z "${GITHUB_TOKEN+x}"\n');
    assert.equal(runBodyReadyCheck('PraiseZhu/demo#5','team/tasks#6').ok, true);
  } finally {
    process.env.PATH = old.PATH;
    if (old.GH === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = old.GH;
    if (old.GITHUB === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = old.GITHUB;
    if (old.STATE === undefined) delete process.env.APPROVE_EXEC_STATE_DIR; else process.env.APPROVE_EXEC_STATE_DIR = old.STATE;
  }
});

test('没有 App 凭证时明确失败并写明 owner，不回落个人登录', () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-missing-token-'));
  const env = { HOME: root, APPROVE_EXEC_STATE_DIR: join(root, 'state') };
  assert.throws(
    () => getInstallationToken('xindong', { env, spawnImpl: () => ({ status: 1, error: new Error('agent-secret failed') }) }),
    /owner xindong/,
  );
});

test('ghEnvFor 注入假令牌并清理 GITHUB_TOKEN，缺装时回退个人', () => {
  const env = ghEnvFor('PraiseZhu', { app: 'PraiseDEVIN', token: 'fake-token', env: { GITHUB_TOKEN: 'personal' } });
  assert.equal(env.GH_TOKEN, 'fake-token');
  assert.equal(env.GITHUB_TOKEN, undefined);
  const personal = ghEnvFor('makecindy', { app: 'PraiseDEVIN', env: {}, getToken: () => { const error = new Error('没有 owner makecindy 的安装'); error.code = 'MISSING_INSTALLATION'; throw error; } });
  assert.equal(personal.GH_TOKEN, undefined);
});

test('ghAppEnv 不传 app 仍使用 PraiseBuild 默认入口', () => {
  const env = ghAppEnv('PraiseZhu', { token: 'build-token', env: {} });
  assert.equal(env.GH_TOKEN, 'build-token');
});

test('ghAppEnv 缺装时保持原行为并抛错，ghEnvFor 才允许个人回退', () => {
  assert.throws(() => ghAppEnv('makecindy', { env: {}, getToken: () => { const error = new Error('没有 owner makecindy 的安装'); error.code = 'MISSING_INSTALLATION'; throw error; } }), /没有 owner/);
});

test('#198 SC2：selectAppForOwner 遇 MISSING_PERMISSION 按 PraiseDEVIN→PraiseBuild→PraiseTriage 换 App，其他错误照旧抛出', () => {
  const lvDir = mkdtempSync(join(tmpdir(), 'approve-exec-sc2-lv-'));
  const lvPath = join(lvDir, 'local-values.json');
  writeFileSync(lvPath, JSON.stringify({
    secret_names: {
      github_app_prefix_praisedevin: 'TEST_DEVIN',
      github_app_prefix_praisebuild: 'TEST_BUILD',
      github_app_prefix_praisetriage: 'TEST_TRIAGE',
    },
  }));
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
  try {
  const makeFakeGetToken = (tag) => {
    const stateDir = mkdtempSync(join(tmpdir(), `approve-exec-sc2-${tag}-`));
    const minted = [];
    const getToken = (owner, options) => getInstallationToken(owner, {
      ...options,
      stateDir,
      env: {},
      spawnImpl(command, args) {
        minted.push({ app: options.app, arg: args[1] });
        return { status: 0, stdout: JSON.stringify({ token: `${options.app}-tok`, expiresAt: Date.now() + 3_600_000 }) };
      },
    });
    return { getToken, minted };
  };

  // Praise Reviewer 发写请求 → 缺权限换到 PraiseDEVIN，且未调用 Reviewer 签发
  {
    const { getToken, minted } = makeFakeGetToken('rev-w');
    const reviewerWrite = selectAppForOwner('PraiseZhu', { app: 'Praise Reviewer', write: true, getToken });
    assert.equal(reviewerWrite.app, 'PraiseDEVIN');
    assert.equal(reviewerWrite.token, 'PraiseDEVIN-tok');
    assert.deepEqual(minted.map((m) => m.app), ['PraiseDEVIN']);
  }

  // PraiseSweepingMonk 发写请求 → 缺权限换到 PraiseDEVIN
  {
    const { getToken, minted } = makeFakeGetToken('monk-w');
    const monkWrite = selectAppForOwner('PraiseZhu', { app: 'PraiseSweepingMonk', write: true, getToken });
    assert.equal(monkWrite.app, 'PraiseDEVIN');
    assert.deepEqual(minted.map((m) => m.app), ['PraiseDEVIN']);
  }

  // PraiseSweepingMonk 发 actions/checks/statuses 读请求 → 缺权限换到 PraiseDEVIN
  for (const perms of [{ actions: 'read' }, { checks: 'read' }, { statuses: 'read' }]) {
    const { getToken, minted } = makeFakeGetToken(`monk-${Object.keys(perms)[0]}`);
    const res = selectAppForOwner('PraiseZhu', { app: 'PraiseSweepingMonk', permissions: perms, getToken });
    assert.equal(res.app, 'PraiseDEVIN');
    assert.deepEqual(minted.map((m) => m.app), ['PraiseDEVIN']);
  }

  // 备选链顺序验证：Praise Reviewer 缺权限 → PraiseDEVIN 缺装 → PraiseBuild 缺装 → PraiseTriage 成功
  const tried = [];
  const chainResult = selectAppForOwner('xindong', {
    app: 'Praise Reviewer',
    write: true,
    getToken(owner, { app }) {
      tried.push(app);
      if (app === 'Praise Reviewer') { const e = new Error('缺少写权限'); e.code = MISSING_PERMISSION; throw e; }
      if (app === 'PraiseDEVIN' || app === 'PraiseBuild') { const e = new Error('没有安装'); e.code = 'MISSING_INSTALLATION'; throw e; }
      return `${app}-tok`;
    },
  });
  assert.deepEqual(tried, ['Praise Reviewer', 'PraiseDEVIN', 'PraiseBuild', 'PraiseTriage']);
  assert.equal(chainResult.app, 'PraiseTriage');

  // 非缺装/缺权限的错误（如网络失败）仍然抛出，不换 App
  const errorTried = [];
  assert.throws(
    () => selectAppForOwner('PraiseZhu', {
      app: 'Praise Reviewer',
      getToken(owner, { app }) {
        errorTried.push(app);
        throw new Error('network ECONNRESET');
      },
    }),
    /network ECONNRESET/,
  );
  assert.deepEqual(errorTried, ['Praise Reviewer']);
  } finally {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  }
});


test('#240 审查回归：ghEnvFor 与 personalGhEnv 清除非占位真实前缀及任意 *_APP_ID / *_APP_KEY', () => {
  const lvDir = mkdtempSync(join(tmpdir(), 'gh-auth-clear-lv-'));
  const lvPath = join(lvDir, 'local-values.json');
  writeFileSync(lvPath, JSON.stringify({
    secret_names: { github_app_prefix_praisebuild: 'CUSTOM_PROD_BUILD' },
  }));
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
  try {
    const dirtyEnv = {
      HOME: lvDir,
      CUSTOM_PROD_BUILD_APP_ID: '123456',
      CUSTOM_PROD_BUILD_APP_KEY: 'secret-pem-body',
      ANOTHER_SECRET_APP_ID: '999999',
      ANOTHER_SECRET_APP_KEY: 'another-pem-body',
      KEEP_ME: 'ok',
    };
    const appEnv = ghEnvFor('PraiseZhu', { env: dirtyEnv, token: 'tok-1' });
    assert.equal(appEnv.CUSTOM_PROD_BUILD_APP_ID, undefined);
    assert.equal(appEnv.CUSTOM_PROD_BUILD_APP_KEY, undefined);
    assert.equal(appEnv.ANOTHER_SECRET_APP_ID, undefined);
    assert.equal(appEnv.ANOTHER_SECRET_APP_KEY, undefined);
    assert.equal(appEnv.KEEP_ME, 'ok');

    const persEnv = personalGhEnv(dirtyEnv);
    assert.equal(persEnv.CUSTOM_PROD_BUILD_APP_ID, undefined);
    assert.equal(persEnv.CUSTOM_PROD_BUILD_APP_KEY, undefined);
    assert.equal(persEnv.ANOTHER_SECRET_APP_ID, undefined);
    assert.equal(persEnv.ANOTHER_SECRET_APP_KEY, undefined);
    assert.equal(persEnv.KEEP_ME, 'ok');
  } finally {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  }
});
