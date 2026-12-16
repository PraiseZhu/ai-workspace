import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quota, routeCommand, execute, token, main as runRouteCli } from '../scripts/gh-route.mjs';
import { APP_CONFIG, DEFAULT_PERMISSIONS, WRITE_PERMISSIONS, appReadPermissions, appSupportsRepository, getInstallationToken } from '../scripts/lib/app-token.mjs';
import { ghEnvFor } from '../scripts/lib/github.mjs';

test('缺装 App 按备选顺序回退并记录个人原因', () => {
  const result = routeCommand(['pr', 'view', '1', '--repo', 'xindong/mivo-canvas'], {
    env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')) },
    getToken(owner, { app }) {
      if (app === 'PraiseTriage') return 'triage-token';
      const error = new Error('missing');
      error.code = 'MISSING_INSTALLATION';
      throw error;
    },
  });
  assert.equal(result.app, 'PraiseTriage');
  assert.equal(result.token, 'triage-token');
});

test('写分类申请写权限，读分类申请只读权限', () => {
  const calls = [];
  const getToken = (owner, options) => { calls.push(options); return `${options.app}-token`; };
  const result = routeCommand(['issue', 'comment', '1', '--repo', 'PraiseZhu/demo'], { env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')) }, getToken });
  assert.equal(result.app, 'PraiseTriage');
  assert.equal(calls[0].write, true);
  calls.length = 0;
  routeCommand(['pr', 'view', '1', '--repo', 'PraiseZhu/demo'], { env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')) }, getToken });
  assert.equal(calls[0].write, false);
});

test('没有 owner 时走个人并记录 unknown_owner，不默认 PraiseZhu', () => {
  const original = process.stderr.write;
  let output = '';
  process.stderr.write = (value) => { output += value; return true; };
  try {
    const result = routeCommand(['pr', 'view', '1'], { env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')) }, cwd: mkdtempSync(join(tmpdir(), 'gh-route-cwd-')), getToken: () => { throw new Error('should not mint'); } });
    assert.equal(result.personal, true);
    assert.equal(result.owner, null);
    assert.match(output, /personal_fallback: unknown_owner/);
  } finally { process.stderr.write = original; }
});

test('exec 只把令牌放进子进程环境并写无敏感信息的日志', () => {
  const home = mkdtempSync(join(tmpdir(), 'gh-route-'));
  const seen = [];
  const result = execute(['--app', 'PraiseDEVIN', '--', 'pr', 'edit', '1', '--repo', 'PraiseZhu/demo'], {
    env: { HOME: home, GH_TOKEN: 'personal', GITHUB_TOKEN: 'other' },
    getToken: () => 'devin-token',
    spawn(command, args, options) {
      seen.push({ command, args, env: options.env });
      return { status: 0 };
    },
  });
  assert.equal(result.status, 0);
  assert.equal(seen[0].env.GH_TOKEN, 'devin-token');
  const log = readFileSync(join(home, '.claude/state/gh-route', `route-${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8');
  assert.match(log, /PraiseDEVIN/);
  assert.doesNotMatch(log, /personal|other/);
  assert.doesNotMatch(log, /--repo/);
  assert.doesNotMatch(log, /"host":"unknown"/);
});

test('判为 personal 时子进程环境没有 GH_TOKEN', () => {
  const seen = [];
  execute(['--', 'pr', 'merge', '1', '--repo', 'PraiseZhu/demo'], {
    env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')), GH_TOKEN: 'personal' },
    spawn(command, args, options) { seen.push(options.env); return { status: 0 }; },
  });
  assert.equal(seen[0].GH_TOKEN, undefined);
});

test('bin/gh-app 是可执行的 exec 薄壳', () => {
  assert.ok(statSync(new URL('../scripts/bin/gh-app', import.meta.url)).mode & 0o111);
  assert.match(readFileSync(new URL('../scripts/bin/gh-app', import.meta.url), 'utf8'), /gh-route\.mjs/);
  assert.match(readFileSync(new URL('../scripts/bin/gh-app', import.meta.url), 'utf8'), /\bexec\b/);
});

test('软链启动 gh-route 仍执行 CLI 入口', () => {
  const root = mkdtempSync(join(tmpdir(), 'gh-route-link-'));
  const link = join(root, 'route.mjs');
  symlinkSync(fileURLToPath(new URL('../scripts/gh-route.mjs', import.meta.url)), link);
  const result = spawnSync(process.execPath, [link, 'classify', '--', 'pr', 'view', '1'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Praise Reviewer pr_read pr_view/);
});

test('直接执行 gh-route 和软链 gh-app 不依赖 shell', () => {
  const root = mkdtempSync(join(tmpdir(), 'gh-route-exec-'));
  const link = join(root, 'gh-app');
  symlinkSync(fileURLToPath(new URL('../scripts/bin/gh-app', import.meta.url)), link);
  const route = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/gh-route.mjs', import.meta.url)), 'classify', '--', 'pr', 'view', '1'], { encoding: 'utf8' });
  assert.equal(route.status, 0);
  assert.match(route.stdout, /Praise Reviewer/);
  const app = spawnSync(process.execPath, [link, 'pr', 'view', '1', '--repo', 'PraiseZhu/demo'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: root, APPROVE_EXEC_STATE_DIR: join(root, 'state'), GH_ROUTE_STATE_DIR: join(root, 'route') },
  });
  assert.equal(app.error, undefined);
});

test('ghEnvFor 缺装时按备选 App 回退，全部缺装时返回个人环境', () => {
  const calls = [];
  const getToken = (owner, options) => { calls.push(options.app); if (options.app === 'PraiseTriage') return 'triage-token'; const error = new Error(`没有 owner ${owner} 的安装`); error.code = 'MISSING_INSTALLATION'; throw error; };
  const env = ghEnvFor('xindong', { app: 'Praise Reviewer', env: {}, getToken });
  assert.equal(env.GH_TOKEN, 'triage-token');
  assert.deepEqual(calls.slice(0, 3), ['Praise Reviewer', 'PraiseDEVIN', 'PraiseBuild']);
  const personal = ghEnvFor('makecindy', { app: 'Praise Reviewer', env: {}, getToken: () => { const error = new Error('没有 owner makecindy 的安装'); error.code = 'MISSING_INSTALLATION'; throw error; } });
  assert.equal(personal.GH_TOKEN, undefined);
});

test('子进程签发的缺装错误保留 MISSING_INSTALLATION 供回退使用', () => {
  const lvDir = mkdtempSync(join(tmpdir(), 'gh-route-lv-'));
  const lvPath = join(lvDir, 'local-values.json');
  writeFileSync(lvPath, JSON.stringify({
    secret_names: {
      github_app_prefix_praise_reviewer: 'TEST_REVIEWER',
      github_app_prefix_praisedevin: 'TEST_DEVIN',
      github_app_prefix_praisebuild: 'TEST_BUILD',
      github_app_prefix_praisetriage: 'TEST_TRIAGE',
    },
  }));
  const prevLv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = lvPath;
  try {
    const calls = [];
    const getToken = (owner, options) => getInstallationToken(owner, {
      ...options,
      stateDir: mkdtempSync(join(tmpdir(), 'gh-route-token-')),
      env: {},
      spawnImpl(command, args) {
        calls.push(args[1]);
        if (args[1] === 'TEST_DEVIN_APP_ID') return { status: 0, stdout: JSON.stringify({ token: 'devin-token', expiresAt: Date.now() + 3600000 }) };
        return { status: 10, stderr: 'APP_MINT: Praise Reviewer App 没有 owner xindong 的安装' };
      },
    });
    const result = routeCommand(['pr', 'view', '1', '--repo', 'xindong/mivo-canvas-plugin'], { env: {}, getToken });
    assert.equal(result.app, 'PraiseDEVIN');
    assert.ok(calls.includes('TEST_DEVIN_APP_ID'));
  } finally {
    if (prevLv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevLv;
  }
});

test('quota 按 App × owner 输出 REST 与 GraphQL 用量且不暴露令牌', () => {
  const rows = quota({ owners: ['PraiseZhu', 'xindong'], getToken: () => 'unused', request: ({ app, owner }) => ({ resources: { core: { limit: 5950, remaining: 5900 }, graphql: { limit: 5000, remaining: 4990 } }, app, owner }) });
  assert.equal(rows.length, Object.keys(APP_CONFIG).length * 2);
  assert.ok(rows.every((row) => row.used === 50 && row.limit === 5950 && row.graphql.used === 10 && row.graphql.limit === 5000));
  assert.doesNotMatch(JSON.stringify(rows), /unused/);
});

test('默认 exec 使用注入的 getToken，身份动作禁止 --app 绕过', () => {
  const seen = [];
  const result = execute(['--', 'pr', 'edit', '1', '--repo', 'PraiseZhu/demo'], { env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')) }, getToken: () => 'fake', spawn(command, args, options) { seen.push(options.env.GH_TOKEN); return { status: 0 }; } });
  assert.equal(result.status, 0);
  assert.equal(seen[0], 'fake');
  const rejected = execute(['--app', 'PraiseDEVIN', '--', 'pr', 'merge', '1', '--repo', 'PraiseZhu/demo'], { env: { HOME: mkdtempSync(join(tmpdir(), 'gh-route-')) }, getToken: () => { throw new Error('must not mint'); }, spawn() { throw new Error('must not run'); } });
  assert.equal(rejected, 2);
});

test('按仓库覆盖范围回退 App', () => {
  const calls = [];
  const getToken = (owner, options) => { calls.push(options.app); if (options.repository === 'xindong/mivo-canvas' && options.app !== 'PraiseTriage') { const error = new Error('没有 owner xindong 的安装'); error.code = 'MISSING_INSTALLATION'; throw error; } if (options.repository === 'xindong/cindy-mivo-plugin' && options.app === 'Praise Reviewer') { const error = new Error('没有 owner xindong 的安装'); error.code = 'MISSING_INSTALLATION'; throw error; } return `${options.app}-token`; };
  const read = routeCommand(['pr', 'view', '1', '--repo', 'xindong/mivo-canvas'], { env: {}, getToken });
  assert.equal(read.app, 'PraiseTriage');
  calls.length = 0;
  const checks = routeCommand(['pr', 'checks', '1', '--repo', 'xindong/cindy-mivo-plugin'], { env: {}, getToken });
  assert.equal(checks.app, 'PraiseDEVIN');
});

test('owner 大小写变化仍按仓库覆盖范围回退', () => {
  const getToken = (owner, options) => { if (options.app !== 'PraiseTriage') { const error = new Error('没有 owner 的安装'); error.code = 'MISSING_INSTALLATION'; throw error; } return 'triage-token'; };
  const result = routeCommand(['pr', 'view', '1', '--repo', 'Xindong/mivo-canvas'], { env: {}, getToken });
  assert.equal(result.app, 'PraiseTriage');
});

test('xindong 仓库选择与盘点一致，Actions 读取按仓库回退', () => {
  const expected = {
    PraiseBuild: ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin'],
    PraiseDEVIN: ['xindong/mivo-canvas-plugin'],
    PraiseTriage: ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin', 'xindong/mivo-canvas'],
    PraiseWatch: ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin'],
    'Praise Merge': ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin'],
    'Praise QA': ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin'],
    'Praise Reviewer': ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin'],
    PraiseSweepingMonk: ['xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin'],
  };
  for (const [app, repos] of Object.entries(expected)) for (const repo of ['xindong/mivo-canvas', 'xindong/mivo-canvas-plugin', 'xindong/cindy-mivo-plugin']) assert.equal(appSupportsRepository(app, 'xindong', repo), repos.includes(repo), `${app} ${repo}`);
  const getToken = (owner, options) => { if (!appSupportsRepository(options.app, owner, options.repository)) { const error = new Error('没有仓库覆盖'); error.code = 'MISSING_INSTALLATION'; throw error; } return `${options.app}-token`; };
  const result = routeCommand(['run', 'list', '-R', 'xindong/mivo-canvas'], { env: {}, getToken });
  assert.equal(result.app, 'PraiseTriage');
  assert.equal(routeCommand(['issue', 'list', '-R', 'xindong/cindy-mivo-plugin'], { env: {}, getToken }).app, 'PraiseTriage');
});

test('#198 SC3：quota 按各 App 拥有的读权限签发，16 个安装全部有数字且不暴露令牌', () => {
  const seen = [];
  const rows = quota({
    owners: ['PraiseZhu', 'xindong'],
    getToken(owner, options) {
      seen.push({ app: options.app, owner, permissions: options.permissions });
      assert.deepEqual(options.permissions, appReadPermissions(options.app));
      return `secret-token-${options.app}-${owner}`;
    },
    request({ app, owner, token: tok }) {
      assert.equal(tok, `secret-token-${app}-${owner}`);
      return {
        resources: {
          core: { limit: owner === 'xindong' ? 15000 : 5950, remaining: owner === 'xindong' ? 14950 : 5900 },
          graphql: { limit: 5000, remaining: 4990 },
        },
      };
    },
  });
  assert.equal(rows.length, 16);
  assert.ok(rows.every((row) => !row.error && row.used === 50 && row.limit > 0 && row.graphql?.used === 10));
  const monkReqs = seen.filter((s) => s.app === 'PraiseSweepingMonk');
  assert.equal(monkReqs.length, 2);
  for (const req of monkReqs) {
    assert.deepEqual(req.permissions, { contents: 'read', issues: 'read', metadata: 'read', pull_requests: 'read' });
  }
  const buildReqs = seen.filter((s) => s.app === 'PraiseBuild');
  for (const req of buildReqs) assert.deepEqual(req.permissions, DEFAULT_PERMISSIONS);
  assert.doesNotMatch(JSON.stringify(rows), /secret-token-/);
});

test('#198 SC6：token 子命令支持 --write 与 --repo 回退，不传参数行为不变且不泄露令牌', () => {
  const calls = [];
  const makeFakeGetToken = () => (owner, options) => {
    calls.push({ owner, app: options.app, write: Boolean(options.write), repository: options.repository || '' });
    if (options.repository && !appSupportsRepository(options.app, owner, options.repository)) {
      const err = new Error(`${options.app} 没有仓库 ${options.repository} 的安装`);
      err.code = 'MISSING_INSTALLATION';
      throw err;
    }
    if (options.write && (options.app === 'Praise Reviewer' || options.app === 'PraiseSweepingMonk')) {
      const err = new Error(`${options.app} 缺少写权限`);
      err.code = 'MISSING_PERMISSION';
      throw err;
    }
    const permTag = options.write ? 'write' : 'read';
    return `tok-${options.app}-${owner}-${permTag}`;
  };

  const captureCli = (argv) => {
    let out = '';
    let err = '';
    const code = runRouteCli(argv, {
      env: {},
      getToken: makeFakeGetToken(),
      stdout: { write(s) { out += s; } },
      stderr: { write(s) { err += s; } },
    });
    return { code, out, err };
  };

  // 1) --write 申请写权限（验证真实 resolveRequestedPermissions 含 issues/pull_requests write）
  const stateDir = mkdtempSync(join(tmpdir(), 'gh-route-sc6-'));
  const sc6LvPath = join(stateDir, 'local-values.json');
  writeFileSync(sc6LvPath, JSON.stringify({ secret_names: { github_app_prefix_praisedevin: 'TEST_DEVIN' } }));
  const prevSc6Lv = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = sc6LvPath;
  try {
  let writeRequestPermissions = null;
  let writeOut = '';
  let writeErr = '';
  const writeCode = runRouteCli(['token', '--app', 'PraiseDEVIN', '--owner', 'PraiseZhu', '--write'], {
    env: {},
    getToken: (owner, opts) => getInstallationToken(owner, {
      ...opts,
      stateDir,
      env: {},
      spawnImpl(command, args, options) {
        const match = options.input.match(/mintBundleLocal\([^,]+,\s*[^,]+,\s*(\{[^}]+\})/);
        writeRequestPermissions = match ? JSON.parse(match[1]) : null;
        return { status: 0, stdout: JSON.stringify({ token: 'devin-write-tok', expiresAt: Date.now() + 3_600_000 }) };
      },
    }),
    stdout: { write(s) { writeOut += s; } },
    stderr: { write(s) { writeErr += s; } },
  });
  assert.equal(writeCode, 0, writeErr);
  assert.equal(writeOut, 'devin-write-tok\n');
  assert.equal(writeErr, '');
  assert.deepEqual(writeRequestPermissions, WRITE_PERMISSIONS);
  } finally {
    if (prevSc6Lv === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prevSc6Lv;
  }

  // 2) --repo 仓库缺装时按备选顺序换到 PraiseTriage
  calls.length = 0;
  const repoRes = captureCli(['token', '--app', 'Praise Reviewer', '--owner', 'xindong', '--repo', 'xindong/mivo-canvas']);
  assert.equal(repoRes.code, 0, repoRes.err);
  assert.equal(repoRes.out, 'tok-PraiseTriage-xindong-read\n');
  assert.equal(repoRes.err, '');
  assert.deepEqual(calls.map((c) => c.app), ['Praise Reviewer', 'PraiseDEVIN', 'PraiseBuild', 'PraiseTriage']);

  // 3) --repo + --write 缺权限时换到 PraiseDEVIN
  calls.length = 0;
  const permFallback = captureCli(['token', '--app', 'Praise Reviewer', '--owner', 'PraiseZhu', '--repo', 'PraiseZhu/demo', '--write']);
  assert.equal(permFallback.code, 0, permFallback.err);
  assert.equal(permFallback.out, 'tok-PraiseDEVIN-PraiseZhu-write\n');
  assert.equal(permFallback.err, '');

  // 4) 不传 --write 与 --repo 时请求与改前一致（只读、不走回退）
  calls.length = 0;
  const plain = captureCli(['token', '--app', 'PraiseDEVIN', '--owner', 'PraiseZhu']);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(plain.out, 'tok-PraiseDEVIN-PraiseZhu-read\n');
  assert.equal(plain.err, '');
  assert.deepEqual(calls, [{ owner: 'PraiseZhu', app: 'PraiseDEVIN', write: false, repository: '' }]);

  // 5) 全部无可用 App 时退出码非 0、stdout 为空、stderr 写原因且不含令牌
  const missing = captureCli(['token', '--app', 'PraiseDEVIN', '--owner', 'example-org', '--repo', 'example-org/demo']);
  assert.notEqual(missing.code, 0);
  assert.equal(missing.out, '');
  assert.match(missing.err, /example-org\/demo/);
  assert.doesNotMatch(missing.err, /tok-/);

  // 6) token() 函数直接调用保持兼容
  assert.equal(token('PraiseDEVIN', 'PraiseZhu', { getToken: makeFakeGetToken() }), 'tok-PraiseDEVIN-PraiseZhu-read');
});
