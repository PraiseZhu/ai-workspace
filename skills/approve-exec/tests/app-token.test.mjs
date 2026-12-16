import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_CONFIG,
  DEFAULT_PERMISSIONS,
  MISSING_INSTALLATION,
  MISSING_PERMISSION,
  TEST_LIVE_MINT_FORBIDDEN,
  WRITE_PERMISSIONS,
  appDefinition,
  appReadPermissions,
  findInstallationId,
  getInstallationToken,
  mintBundleLocal,
  mintInstallationToken,
} from '../scripts/lib/app-token.mjs';
import config from '../config/github-apps.json' with { type: 'json' };

const META = '\n__APPROVE_EXEC_GITHUB_HTTP__';
const TEST_LOCAL_VALUES_DIR = mkdtempSync(join(tmpdir(), 'approve-exec-local-values-'));
const TEST_LOCAL_VALUES_PATH = join(TEST_LOCAL_VALUES_DIR, 'local-values.json');
const TEST_SECRET_PREFIXES = Object.fromEntries(
  Object.keys(config.apps).map((name) => [
    `github_app_prefix_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
    `TEST_APP_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
  ]),
);
writeFileSync(TEST_LOCAL_VALUES_PATH, JSON.stringify({ secret_names: TEST_SECRET_PREFIXES }));
process.env.AI_WORKSPACE_LOCAL_VALUES = TEST_LOCAL_VALUES_PATH;
const NOW = Date.parse('2026-12-04T00:00:00Z');

function setup(expiresAt = NOW + 60 * 60 * 1000) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-token-'));
  const stateDir = join(root, 'state');
  const env = {
    ...process.env,
    HOME: root,
    APPROVE_EXEC_STATE_DIR: stateDir,
    TEST_APP_PRAISEBUILD_APP_ID: '5356284',
    TEST_APP_PRAISEBUILD_APP_KEY: privateKey,
  };
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, input: options.input });
    const url = options.input.match(/^url = "([^"]+)"$/m)?.[1] ?? '';
    const body = url.includes('/access_tokens')
      ? { token: 'app-token-value', expires_at: new Date(expiresAt).toISOString() }
      : [{ id: 178483156, account: { login: 'PraiseZhu' } }, { id: 172358169, account: { login: 'xindong' } }];
    return { status: 0, stdout: `${JSON.stringify(body)}${META}${url.includes('/access_tokens') ? '201' : '200'}` };
  };
  return { env, stateDir, privateKey, calls, spawnImpl };
}

test('按 owner 找安装、缓存令牌，并把缓存文件写成 600', () => {
  const fixture = setup();
  const first = getInstallationToken('PraiseZhu', { env: fixture.env, nowMs: NOW, spawnImpl: fixture.spawnImpl });
  const second = getInstallationToken('PraiseZhu', { env: fixture.env, nowMs: NOW, spawnImpl: fixture.spawnImpl });
  assert.equal(first, 'app-token-value');
  assert.equal(second, first);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.calls[0].command, '/usr/bin/curl');
  assert.ok(fixture.calls[0].args.includes('-K'));
  assert.ok(fixture.calls.every((call) => !call.args.includes(fixture.privateKey)));
  assert.match(fixture.calls[1].input, /installations\/178483156\/access_tokens/);
  getInstallationToken('Xindong', { env: fixture.env, nowMs: NOW, spawnImpl: fixture.spawnImpl });
  assert.match(fixture.calls[3].input, /installations\/172358169\/access_tokens/);
  assert.ok(fixture.calls.every(({ args, input }) =>
    !args.join(' ').includes('app-token-value') && !args.join(' ').includes('Bearer') && !input.includes('PRIVATE KEY')));
  const cache = readdirSync(fixture.stateDir).find((name) => name.endsWith('.json'));
  assert.ok(cache);
  assert.equal(statSync(join(fixture.stateDir, cache)).mode & 0o777, 0o600);
});

test('缓存离到期不足十分钟时重新签发，安装不存在时错误写明 owner', () => {
  const fixture = setup(NOW + 5 * 60 * 1000);
  getInstallationToken('PraiseZhu', { env: fixture.env, nowMs: NOW, spawnImpl: fixture.spawnImpl });
  getInstallationToken('PraiseZhu', { env: fixture.env, nowMs: NOW, spawnImpl: fixture.spawnImpl });
  assert.equal(fixture.calls.length, 4);
  assert.throws(
    () => getInstallationToken('makecindy', { env: fixture.env, nowMs: NOW, spawnImpl: fixture.spawnImpl }),
    /owner makecindy/,
  );
});

test('写令牌请求 issues 和 pull_requests 写权限', () => {
  const fixture = setup();
  getInstallationToken('PraiseZhu', { env: fixture.env, write: true, nowMs: NOW, spawnImpl: fixture.spawnImpl });
  const tokenRequest = fixture.calls[1].input;
  assert.match(tokenRequest, /issues.*write/);
  assert.match(tokenRequest, /pull_requests.*write/);
  assert.doesNotMatch(readFileSync(join(fixture.stateDir, readdirSync(fixture.stateDir).find((name) => name.endsWith('.json'))), 'utf8'), new RegExp(fixture.privateKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('8 个 App 按 owner 分开缓存，第二次调用不重签并拒绝未知 slug', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'approve-exec-all-apps-'));
  const calls = [];
  const env = {};
  const spawnImpl = (command, args) => {
    calls.push(args[1]);
    return { status: 0, stdout: JSON.stringify({ token: `${args[1]}-token`, expiresAt: NOW + 3600000 }) };
  };
  for (const app of Object.keys(APP_CONFIG)) {
    for (const owner of ['PraiseZhu', 'xindong']) {
      const first = getInstallationToken(owner, { app, env, stateDir, nowMs: NOW, spawnImpl });
      const second = getInstallationToken(owner, { app, env, stateDir, nowMs: NOW, spawnImpl });
      assert.equal(first, second);
    }
  }
  assert.equal(calls.length, 16);
  assert.throws(() => getInstallationToken('PraiseZhu', { app: 'UnknownApp', env, stateDir, nowMs: NOW, spawnImpl }), /不支持/);
});

test('App 配置唯一来源是 github-apps.json', () => {
  assert.deepEqual(APP_CONFIG, config.apps);
});

for (const unavailable of [{ error: { code: 'ENOENT' } }, { status: 1 }, { status: 2 }, { status: 3 }]) {
  test(`本机凭证不可用（${unavailable.status ?? unavailable.error.code}）时经 M4 签发`, () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'approve-exec-token-remote-'));
    const calls = [];
    const token = getInstallationToken('xindong', {
      env: {}, stateDir, nowMs: NOW,
      spawnImpl(command, args) {
        calls.push([command, ...args.slice(0, 3)]);
        if (command === 'agent-secret') return unavailable;
        return { status: 0, stdout: JSON.stringify({ token: 'remote-token', expiresAt: NOW + 3_600_000 }) };
      },
    });
    assert.equal(token, 'remote-token');
    assert.deepEqual(calls, [
      ['agent-secret', 'run', 'TEST_APP_PRAISEBUILD_APP_ID', 'TEST_APP_PRAISEBUILD_APP_KEY'],
      ['ssh', '-o', 'BatchMode=yes', 'm4-pro'],
    ]);
  });
}

test('本机已注入凭证但签发失败时保留签发原因，不再次经 M4 签发', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'approve-exec-token-local-error-'));
  const calls = [];
  assert.throws(() => getInstallationToken('xindong', {
    env: {}, stateDir, nowMs: NOW,
    spawnImpl(command, args, options) {
      calls.push(command);
      const child = spawnSync(process.execPath, args.slice(-2), options);
      assert.equal(child.status, 10, child.stderr);
      assert.equal(child.stderr, 'APP_MINT: 缺少 PraiseBuild App 凭证');
      return { status: 10, stderr: '无关子进程输出\nAPP_MINT: PraiseBuild App 没有 owner xindong 的安装\n' };
    },
  }), (error) => error.owner === 'xindong'
    && error.code === MISSING_INSTALLATION
    && error.message.includes('PraiseBuild App 没有 owner xindong 的安装')
    && !error.message.includes('无关子进程输出'));
  assert.deepEqual(calls, ['agent-secret']);
});

test('未配置安装的 owner 直接抛 MISSING_INSTALLATION，零次调用密码箱', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'approve-exec-unknown-owner-'));
  let spawnCount = 0;
  for (const owner of ['example-org', 'makecindy']) {
    assert.throws(
      () => getInstallationToken(owner, {
        app: 'Praise Reviewer',
        repository: `${owner}/demo-app`,
        env: {},
        stateDir,
        nowMs: NOW,
        spawnImpl() { spawnCount += 1; return { status: 0, stdout: '{}' }; },
      }),
      (error) => error.code === MISSING_INSTALLATION && error.owner === owner,
    );
  }
  assert.equal(spawnCount, 0);
});

function parseCurlBody(input) {
  const match = input.match(/^data-binary = "(.+)"$/m);
  assert.ok(match, `curl input 缺少 data-binary: ${input}`);
  return JSON.parse(JSON.parse(`"${match[1]}"`));
}

test('#198 SC1：PraiseSweepingMonk 读请求只申 4 项读权限；权限够的 App 请求体与改前完全一致', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-sc1-'));
  const env = { HOME: root };
  for (const name of Object.keys(APP_CONFIG)) {
    const definition = appDefinition(name);
    env[`${definition.envPrefix}_APP_ID`] = String(definition.appId);
    env[`${definition.envPrefix}_APP_KEY`] = privateKey;
  }
  const makeSpawn = (captured) => (command, args, options) => {
    const url = options.input.match(/^url = "([^"]+)"$/m)?.[1] ?? '';
    if (url.includes('/access_tokens')) {
      captured.push(parseCurlBody(options.input));
      return { status: 0, stdout: `${JSON.stringify({ token: `tok-${captured.length}`, expires_at: new Date(NOW + 3_600_000).toISOString() })}${META}201` };
    }
    return { status: 0, stdout: `${JSON.stringify([{ id: 101, account: { login: 'PraiseZhu' } }, { id: 102, account: { login: 'xindong' } }])}${META}200` };
  };

  const monkBodies = [];
  getInstallationToken('PraiseZhu', { app: 'PraiseSweepingMonk', env, stateDir: join(root, 's1'), nowMs: NOW, spawnImpl: makeSpawn(monkBodies) });
  assert.deepEqual(monkBodies, [{
    permissions: {
      contents: 'read',
      issues: 'read',
      metadata: 'read',
      pull_requests: 'read',
    },
  }]);

  for (const app of ['PraiseBuild', 'PraiseDEVIN', 'PraiseTriage', 'PraiseWatch', 'Praise Merge', 'Praise QA']) {
    const readBodies = [];
    getInstallationToken('PraiseZhu', { app, env, stateDir: join(root, `r-${app}`), nowMs: NOW, spawnImpl: makeSpawn(readBodies) });
    assert.deepEqual(readBodies, [{ permissions: DEFAULT_PERMISSIONS }], `${app} read`);

    const writeBodies = [];
    getInstallationToken('PraiseZhu', { app, write: true, env, stateDir: join(root, `w-${app}`), nowMs: NOW, spawnImpl: makeSpawn(writeBodies) });
    assert.deepEqual(writeBodies, [{ permissions: WRITE_PERMISSIONS }], `${app} write`);
  }

  const reviewerBodies = [];
  getInstallationToken('PraiseZhu', { app: 'Praise Reviewer', env, stateDir: join(root, 'r-reviewer'), nowMs: NOW, spawnImpl: makeSpawn(reviewerBodies) });
  assert.deepEqual(reviewerBodies, [{ permissions: DEFAULT_PERMISSIONS }]);
});

test('#198 SC2：缺权限时不发签发请求，直接抛 MISSING_PERMISSION', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'approve-exec-sc2-'));
  let spawnCalls = 0;
  const spawnImpl = () => { spawnCalls += 1; return { status: 0, stdout: '{}' }; };

  for (const app of ['Praise Reviewer', 'PraiseSweepingMonk']) {
    assert.throws(
      () => getInstallationToken('PraiseZhu', { app, write: true, env: {}, stateDir, nowMs: NOW, spawnImpl }),
      (error) => error.code === MISSING_PERMISSION && error.app === app,
    );
  }
  for (const perm of [{ actions: 'read' }, { checks: 'read' }, { statuses: 'read' }, DEFAULT_PERMISSIONS]) {
    assert.throws(
      () => getInstallationToken('PraiseZhu', { app: 'PraiseSweepingMonk', permissions: perm, env: {}, stateDir, nowMs: NOW, spawnImpl }),
      (error) => error.code === MISSING_PERMISSION && error.app === 'PraiseSweepingMonk',
    );
  }
  assert.equal(spawnCalls, 0);
});

test('#198 SC7：同进程与两个独立进程共用状态目录，8 App × 2 owner 读/写/清理各 3 次签发不超过 16 次', () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-sc7-'));
  const stateDir = join(root, 'state');
  const countFile = join(root, 'mint-count.log');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const cleanupPerms = { contents: 'read', metadata: 'read', pull_requests: 'read' };
  const owners = ['PraiseZhu', 'xindong'];
  const apps = Object.keys(APP_CONFIG);

  const makeFakeBundleSpawn = (onMint) => (command, args) => {
    assert.equal(command, 'agent-secret');
    const envPrefix = args[1].replace(/_APP_ID$/, '');
    const app = Object.keys(APP_CONFIG).find((name) => appDefinition(name).envPrefix === envPrefix);
    assert.ok(app, `unknown envPrefix ${envPrefix}`);
    onMint(app);
    const localEnv = {
      [`${envPrefix}_APP_ID`]: String(APP_CONFIG[app].appId),
      [`${envPrefix}_APP_KEY`]: privateKey,
    };
    const fakeCurl = (cmd, curlArgs, opts) => {
      const url = opts.input.match(/^url = "([^"]+)"$/m)?.[1] ?? '';
      if (url.includes('/access_tokens')) {
        const body = parseCurlBody(opts.input);
        const mode = Object.values(body.permissions).includes('write') ? 'write' : 'read';
        const ownerTag = url.includes('/101/') ? 'PraiseZhu' : 'xindong';
        return {
          status: 0,
          stdout: `${JSON.stringify({ token: `${app}:${ownerTag}:${mode}`, expires_at: new Date(NOW + 3_600_000).toISOString() })}${META}201`,
        };
      }
      return {
        status: 0,
        stdout: `${JSON.stringify([{ id: 101, account: { login: 'PraiseZhu' } }, { id: 102, account: { login: 'xindong' } }])}${META}200`,
      };
    };
    const ownerMatch = args.length >= 0 ? null : null;
    void ownerMatch;
    // 用真实的 mintBundleLocal 跑双档签发协议，校验单次取私钥输出 read + write 两条缓存
    const targetOwner = globalThis.__sc7CurrentOwner;
    const targetPerms = appReadPermissions(app);
    const bundle = mintBundleLocal(app, targetOwner, targetPerms, localEnv, NOW, fakeCurl);
    return { status: 0, stdout: JSON.stringify(bundle) };
  };

  let inProcessMints = 0;
  const spawnImpl = makeFakeBundleSpawn(() => { inProcessMints += 1; });

  for (const app of apps) {
    for (const owner of owners) {
      globalThis.__sc7CurrentOwner = owner;
      const canWrite = app !== 'Praise Reviewer' && app !== 'PraiseSweepingMonk';
      for (let round = 0; round < 3; round += 1) {
        const readTok = getInstallationToken(owner, { app, env: {}, stateDir, nowMs: NOW, spawnImpl });
        assert.equal(readTok, `${app}:${owner}:read`);
        const cleanupTok = getInstallationToken(owner, { app, permissions: cleanupPerms, env: {}, stateDir, nowMs: NOW, spawnImpl });
        assert.equal(cleanupTok, `${app}:${owner}:read`);
        if (canWrite) {
          const writeTok = getInstallationToken(owner, { app, write: true, env: {}, stateDir, nowMs: NOW, spawnImpl });
          assert.equal(writeTok, `${app}:${owner}:write`);
        } else {
          assert.throws(
            () => getInstallationToken(owner, { app, write: true, env: {}, stateDir, nowMs: NOW, spawnImpl }),
            (error) => error.code === MISSING_PERMISSION,
          );
        }
      }
    }
  }
  delete globalThis.__sc7CurrentOwner;
  assert.equal(inProcessMints, 16, '同进程 8 App × 2 owner 读/写/清理各 3 次应恰好签发 16 次');

  // 两个独立进程共用另一个全新 stateDir，验证跨进程缓存共享且总签发次数 <= 16
  const crossStateDir = join(root, 'cross-state');
  const appTokenPath = fileURLToPath(new URL('../scripts/lib/app-token.mjs', import.meta.url));
  const workerScript = join(root, 'worker.mjs');
  writeFileSync(workerScript, `
import { appendFileSync } from 'node:fs';
import { APP_CONFIG, MISSING_PERMISSION, appReadPermissions, appWritePermissions, getInstallationToken } from ${JSON.stringify(appTokenPath)};

const stateDir = process.env.SC7_STATE_DIR;
const countFile = process.env.SC7_COUNT_FILE;
const nowMs = Number(process.env.SC7_NOW);
const cleanupPerms = { contents: 'read', metadata: 'read', pull_requests: 'read' };

for (const app of Object.keys(APP_CONFIG)) {
  for (const owner of ['PraiseZhu', 'xindong']) {
    const readPerms = appReadPermissions(app);
    const writePerms = appWritePermissions(app);
    const spawnImpl = () => {
      appendFileSync(countFile, app + ':' + owner + '\\n');
      const entries = [{ permissions: readPerms, token: app + ':' + owner + ':read', expiresAt: nowMs + 3600000 }];
      if (writePerms) entries.push({ permissions: writePerms, token: app + ':' + owner + ':write', expiresAt: nowMs + 3600000 });
      return { status: 0, stdout: JSON.stringify({ token: entries[0].token, expiresAt: entries[0].expiresAt, entries }) };
    };
    for (let i = 0; i < 3; i += 1) {
      const r = getInstallationToken(owner, { app, env: {}, stateDir, nowMs, spawnImpl });
      const c = getInstallationToken(owner, { app, permissions: cleanupPerms, env: {}, stateDir, nowMs, spawnImpl });
      if (r !== app + ':' + owner + ':read' || c !== r) throw new Error('unexpected read/cleanup token');
      if (writePerms) {
        const w = getInstallationToken(owner, { app, write: true, env: {}, stateDir, nowMs, spawnImpl });
        if (w !== app + ':' + owner + ':write') throw new Error('unexpected write token');
      } else {
        let threw = false;
        try { getInstallationToken(owner, { app, write: true, env: {}, stateDir, nowMs, spawnImpl }); } catch (e) { threw = e.code === MISSING_PERMISSION; }
        if (!threw) throw new Error('expected MISSING_PERMISSION');
      }
    }
  }
}
`);
  const workerEnv = { ...process.env, SC7_STATE_DIR: crossStateDir, SC7_COUNT_FILE: countFile, SC7_NOW: String(NOW) };
  const p1 = spawnSync(process.execPath, [workerScript], { env: workerEnv, encoding: 'utf8' });
  assert.equal(p1.status, 0, p1.stderr);
  const p2 = spawnSync(process.execPath, [workerScript], { env: workerEnv, encoding: 'utf8' });
  assert.equal(p2.status, 0, p2.stderr);
  const crossMints = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(crossMints.length, 16, `两个独立进程总签发次数应 <= 16，实际 ${crossMints.length}`);
});

test('#198 SC8：测试进程未注入假签发直接调签发函数立即报错，不调用假 agent-secret 和假 ssh', () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-sc8-'));
  const fakeBin = join(root, 'bin');
  const stateDir = join(root, 'state');
  const agentMarker = join(root, 'agent-secret.called');
  const sshMarker = join(root, 'ssh.called');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, 'agent-secret'), `#!/bin/sh\ntouch "${agentMarker}"\nexit 1\n`, { mode: 0o700 });
  writeFileSync(join(fakeBin, 'ssh'), `#!/bin/sh\ntouch "${sshMarker}"\nexit 1\n`, { mode: 0o700 });

  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      env: { ...process.env, HOME: root, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      stateDir,
      nowMs: NOW,
    }),
    (error) => error.code === TEST_LIVE_MINT_FORBIDDEN,
  );
  assert.equal(existsSync(agentMarker), false, '假 agent-secret 不得被调用');
  assert.equal(existsSync(sshMarker), false, '假 ssh 不得被调用');

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  assert.throws(
    () => findInstallationId({ appId: 5356284, privateKeyPem: privateKey, owner: 'PraiseZhu', nowMs: NOW }),
    (error) => error.code === TEST_LIVE_MINT_FORBIDDEN,
  );
  assert.throws(
    () => mintInstallationToken({ appId: 5356284, installationId: 101, privateKeyPem: privateKey, permissions: DEFAULT_PERMISSIONS, nowMs: NOW }),
    (error) => error.code === TEST_LIVE_MINT_FORBIDDEN,
  );
});

test('#201 SC1：模拟 win32 时支持建缓存目录、读写命中缓存并仍拒绝符号链接', () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-win32-'));
  const stateDir = join(root, 'win-state');
  let mintCalls = 0;
  const spawnImpl = () => {
    mintCalls += 1;
    return { status: 0, stdout: JSON.stringify({ token: `win-token-${mintCalls}`, expiresAt: NOW + 3_600_000 }) };
  };

  // 首次建目录并写缓存（无 getuid）
  const first = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'win32',
    getuid: undefined,
  });
  assert.equal(first, 'win-token-1');
  assert.equal(mintCalls, 1);

  // 模拟 Windows 目录 0o777 与缓存文件 0o666 权限位，第二次调用应命中缓存且不重签
  const cacheFile = join(stateDir, 'token-praisebuild-praisezhu.json');
  chmodSync(stateDir, 0o777);
  chmodSync(cacheFile, 0o666);
  const second = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'win32',
    getuid: undefined,
  });
  assert.equal(second, 'win-token-1');
  assert.equal(mintCalls, 1);

  // win32 下模拟 renameSync 不覆盖已有目标（返回 EPERM），验证追加写与过期刷新仍可安全替换且无 .tmp 残留
  let renameEpermHits = 0;
  const winNoOverwriteRename = (from, to) => {
    if (existsSync(to)) {
      renameEpermHits += 1;
      const err = new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
      err.code = 'EPERM';
      throw err;
    }
    return renameSync(from, to);
  };
  const writeTok = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    write: true,
    env: {},
    stateDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'win32',
    getuid: undefined,
    renameImpl: winNoOverwriteRename,
  });
  assert.equal(writeTok, 'win-token-2');
  assert.equal(mintCalls, 2);
  assert.ok(renameEpermHits >= 1, '应实际触发 win32 已有目标 EPERM 替换路径');
  assert.equal(readdirSync(stateDir).filter((name) => name.endsWith('.tmp')).length, 0);
  chmodSync(cacheFile, 0o666);
  const readAgainAfterWrite = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'win32',
    getuid: undefined,
    renameImpl: winNoOverwriteRename,
  });
  assert.equal(readAgainAfterWrite, 'win-token-1');
  assert.equal(mintCalls, 2);

  // 过期刷新同样覆盖已有缓存文件（EPERM 回退替换）
  const refreshed = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir,
    nowMs: NOW + 55 * 60 * 1000,
    spawnImpl: () => {
      mintCalls += 1;
      return { status: 0, stdout: JSON.stringify({ token: `win-token-${mintCalls}`, expiresAt: NOW + 120 * 60 * 1000 }) };
    },
    platform: 'win32',
    getuid: undefined,
    renameImpl: winNoOverwriteRename,
  });
  assert.equal(refreshed, 'win-token-3');
  assert.equal(mintCalls, 3);
  assert.equal(readdirSync(stateDir).filter((name) => name.endsWith('.tmp')).length, 0);

  // 替换阶段若目标被换成符号链接，绝不删改符号链接且清理 .tmp
  const raceDir = join(root, 'win-race-dir');
  mkdirSync(raceDir, { recursive: true });
  const raceTarget = join(raceDir, 'token-praisebuild-praisezhu.json');
  const raceOutside = join(root, 'race-outside.json');
  writeFileSync(raceOutside, 'keep-me', { mode: 0o600 });
  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      app: 'PraiseBuild',
      env: {},
      stateDir: raceDir,
      nowMs: NOW,
      spawnImpl: () => ({ status: 0, stdout: JSON.stringify({ token: 'race-tok', expiresAt: NOW + 3_600_000 }) }),
      platform: 'win32',
      getuid: undefined,
      renameImpl(from, to) {
        if (!existsSync(to)) symlinkSync(raceOutside, to);
        const err = new Error('EPERM');
        err.code = 'EPERM';
        throw err;
      },
    }),
    /令牌缓存文件不安全/,
  );
  assert.equal(readFileSync(raceOutside, 'utf8'), 'keep-me');
  assert.equal(readdirSync(raceDir).filter((name) => name.endsWith('.tmp')).length, 0);
  unlinkSync(raceTarget);

  // 预存在 0o755 目录与 0o666 旧格式缓存文件在 win32 下也可命中
  const legacyDir = join(root, 'win-legacy-state');
  mkdirSync(legacyDir, { recursive: true });
  chmodSync(legacyDir, 0o755);
  const permissionsKey = JSON.stringify(Object.fromEntries(Object.entries(DEFAULT_PERMISSIONS).sort()));
  const legacyFile = join(legacyDir, `token-praisezhu-${Buffer.from(permissionsKey).toString('base64url')}.json`);
  writeFileSync(legacyFile, JSON.stringify({
    owner: 'PraiseZhu',
    permissionsKey,
    token: 'win-legacy-token',
    expiresAt: NOW + 3_600_000,
  }));
  chmodSync(legacyFile, 0o666);
  const fromLegacy = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir: legacyDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'win32',
    getuid: undefined,
  });
  assert.equal(fromLegacy, 'win-legacy-token');
  assert.equal(mintCalls, 3);

  // win32 本地签发使用 curl 而非 POSIX 绝对路径
  const localFixture = setup();
  const localToken = getInstallationToken('PraiseZhu', {
    env: localFixture.env,
    nowMs: NOW,
    spawnImpl: localFixture.spawnImpl,
    platform: 'win32',
    getuid: undefined,
  });
  assert.equal(localToken, 'app-token-value');
  assert.equal(localFixture.calls[0].command, 'curl');

  // win32 仍拒绝符号链接缓存目录
  const realDir = join(root, 'real-dir');
  const linkDir = join(root, 'link-dir');
  mkdirSync(realDir, { recursive: true });
  symlinkSync(realDir, linkDir);
  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      app: 'PraiseBuild',
      env: {},
      stateDir: linkDir,
      nowMs: NOW,
      spawnImpl,
      platform: 'win32',
      getuid: undefined,
    }),
    /令牌缓存目录不安全/,
  );

  // win32 仍拒绝符号链接缓存文件（既不读也不写）
  const symCacheDir = join(root, 'sym-cache-dir');
  mkdirSync(symCacheDir, { recursive: true });
  const outsideCache = join(root, 'outside-cache.json');
  const outsidePayload = JSON.stringify({
    schemaVersion: 2,
    app: 'PraiseBuild',
    owner: 'PraiseZhu',
    entries: [{ permissions: DEFAULT_PERMISSIONS, token: 'stolen-token', expiresAt: NOW + 3_600_000 }],
  });
  writeFileSync(outsideCache, outsidePayload, { mode: 0o600 });
  symlinkSync(outsideCache, join(symCacheDir, 'token-praisebuild-praisezhu.json'));
  const beforeSymCalls = mintCalls;
  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      app: 'PraiseBuild',
      env: {},
      stateDir: symCacheDir,
      nowMs: NOW,
      spawnImpl,
      platform: 'win32',
      getuid: undefined,
    }),
    /令牌缓存文件不安全/,
  );
  assert.equal(mintCalls, beforeSymCalls);
  assert.equal(readFileSync(outsideCache, 'utf8'), outsidePayload);

  // win32 仍拒绝符号链接旧缓存文件与锁文件
  const symLegacyDir = join(root, 'sym-legacy-dir');
  mkdirSync(symLegacyDir, { recursive: true });
  symlinkSync(outsideCache, join(symLegacyDir, `token-praisezhu-${Buffer.from(permissionsKey).toString('base64url')}.json`));
  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      app: 'PraiseBuild',
      env: {},
      stateDir: symLegacyDir,
      nowMs: NOW,
      spawnImpl,
      platform: 'win32',
      getuid: undefined,
    }),
    /令牌缓存文件不安全/,
  );

  const symLockDir = join(root, 'sym-lock-dir');
  mkdirSync(symLockDir, { recursive: true });
  symlinkSync(outsideCache, join(symLockDir, 'token-praisebuild-praisezhu.json.lock'));
  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      app: 'PraiseBuild',
      env: {},
      stateDir: symLockDir,
      nowMs: NOW,
      spawnImpl,
      platform: 'win32',
      getuid: undefined,
    }),
    /令牌缓存锁文件不安全/,
  );
  assert.equal(mintCalls, beforeSymCalls);
});

test('#201 SC2：POSIX 平台安全检查不放松（0o777 目录、0o644 缓存文件与 uid 不匹配均拒绝）', () => {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-posix-'));
  const realUid = process.getuid();

  // 组/其他可写目录 0o777 仍报错
  const worldWritableDir = join(root, 'writable-dir');
  mkdirSync(worldWritableDir, { recursive: true });
  chmodSync(worldWritableDir, 0o777);
  assert.throws(
    () => getInstallationToken('PraiseZhu', {
      app: 'PraiseBuild',
      env: {},
      stateDir: worldWritableDir,
      nowMs: NOW,
      spawnImpl: () => ({ status: 0, stdout: JSON.stringify({ token: 't', expiresAt: NOW + 3_600_000 }) }),
      platform: 'darwin',
    }),
    /令牌缓存目录不安全/,
  );

  // 目录属主 uid 不匹配或缺少 getuid 仍报错
  const safeDir = join(root, 'safe-dir');
  mkdirSync(safeDir, { recursive: true, mode: 0o700 });
  chmodSync(safeDir, 0o700);
  for (const badGetuid of [() => realUid + 1, undefined]) {
    assert.throws(
      () => getInstallationToken('PraiseZhu', {
        app: 'PraiseBuild',
        env: {},
        stateDir: safeDir,
        nowMs: NOW,
        spawnImpl: () => ({ status: 0, stdout: JSON.stringify({ token: 't', expiresAt: NOW + 3_600_000 }) }),
        platform: 'linux',
        getuid: badGetuid,
      }),
      /令牌缓存目录不安全/,
    );
  }

  // 非 0o600 缓存文件（0o644）仍拒读，触发重签
  let calls = 0;
  const spawnImpl = () => {
    calls += 1;
    return { status: 0, stdout: JSON.stringify({ token: `posix-token-${calls}`, expiresAt: NOW + 3_600_000 }) };
  };
  const first = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir: safeDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'darwin',
  });
  assert.equal(first, 'posix-token-1');
  assert.equal(calls, 1);

  const cacheFile = join(safeDir, 'token-praisebuild-praisezhu.json');
  chmodSync(cacheFile, 0o644);
  const afterBadMode = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir: safeDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'darwin',
  });
  assert.equal(afterBadMode, 'posix-token-2');
  assert.equal(calls, 2);

  // 缓存文件属主 uid 不匹配仍拒读，触发重签
  let uidCall = 0;
  const mismatchOnFileRead = () => {
    uidCall += 1;
    return uidCall === 1 ? realUid : realUid + 1;
  };
  const afterBadUid = getInstallationToken('PraiseZhu', {
    app: 'PraiseBuild',
    env: {},
    stateDir: safeDir,
    nowMs: NOW,
    spawnImpl,
    platform: 'linux',
    getuid: mismatchOnFileRead,
  });
  assert.equal(afterBadUid, 'posix-token-3');
  assert.equal(calls, 3);
});


test('#240 SC7：缺 local-values.json 时拒绝把 EXAMPLE_APP_* 占位前缀传给 agent-secret / ssh；配置后生效', () => {
  const prev = process.env.AI_WORKSPACE_LOCAL_VALUES;
  const stateDir = mkdtempSync(join(tmpdir(), 'approve-exec-sc7-missing-lv-'));
  let spawnCalls = 0;
  try {
    process.env.AI_WORKSPACE_LOCAL_VALUES = join(stateDir, 'does-not-exist.json');
    assert.equal(appDefinition('PraiseBuild').envPrefix, 'EXAMPLE_APP_BUILD');
    assert.throws(
      () => getInstallationToken('xindong', {
        app: 'PraiseBuild',
        env: {},
        stateDir,
        nowMs: NOW,
        spawnImpl() { spawnCalls += 1; return { status: 0, stdout: '{}' }; },
      }),
      /未配置 PraiseBuild 凭证键名前缀.*local-values\.json/,
    );
    assert.equal(spawnCalls, 0, '占位前缀绝不能调用 agent-secret 或 ssh');

    process.env.AI_WORKSPACE_LOCAL_VALUES = TEST_LOCAL_VALUES_PATH;
    assert.equal(appDefinition('PraiseBuild').envPrefix, 'TEST_APP_PRAISEBUILD');
  } finally {
    if (prev === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = prev;
  }
});

test('#240 审查回归：curlJson 子进程环境清除非占位真实前缀及任意 *_APP_ID / *_APP_KEY', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const prevId = process.env.TEST_APP_PRAISEBUILD_APP_ID;
  const prevKey = process.env.TEST_APP_PRAISEBUILD_APP_KEY;
  const prevOther = process.env.CUSTOM_VAULT_APP_KEY;
  process.env.TEST_APP_PRAISEBUILD_APP_ID = '5356284';
  process.env.TEST_APP_PRAISEBUILD_APP_KEY = privateKey;
  process.env.CUSTOM_VAULT_APP_KEY = 'must-not-leak';
  const seenEnvs = [];
  try {
    const fakeCurl = (cmd, args, opts) => {
      seenEnvs.push({ ...opts.env });
      const url = opts.input.match(/^url = "([^"]+)"$/m)?.[1] ?? '';
      const body = url.includes('/access_tokens')
        ? { token: 'tok-clean', expires_at: new Date(NOW + 3_600_000).toISOString() }
        : [{ id: 101, account: { login: 'PraiseZhu' } }];
      return { status: 0, stdout: `${JSON.stringify(body)}${META}${url.includes('/access_tokens') ? '201' : '200'}` };
    };
    const env = { TEST_APP_PRAISEBUILD_APP_ID: '5356284', TEST_APP_PRAISEBUILD_APP_KEY: privateKey };
    const out = mintBundleLocal('PraiseBuild', 'PraiseZhu', DEFAULT_PERMISSIONS, env, NOW, fakeCurl);
    assert.equal(out.token, 'tok-clean');
    assert.ok(seenEnvs.length >= 2);
    for (const childEnv of seenEnvs) {
      assert.equal(childEnv.TEST_APP_PRAISEBUILD_APP_ID, undefined);
      assert.equal(childEnv.TEST_APP_PRAISEBUILD_APP_KEY, undefined);
      assert.equal(childEnv.CUSTOM_VAULT_APP_KEY, undefined);
    }
  } finally {
    if (prevId === undefined) delete process.env.TEST_APP_PRAISEBUILD_APP_ID; else process.env.TEST_APP_PRAISEBUILD_APP_ID = prevId;
    if (prevKey === undefined) delete process.env.TEST_APP_PRAISEBUILD_APP_KEY; else process.env.TEST_APP_PRAISEBUILD_APP_KEY = prevKey;
    if (prevOther === undefined) delete process.env.CUSTOM_VAULT_APP_KEY; else process.env.CUSTOM_VAULT_APP_KEY = prevOther;
  }
});
