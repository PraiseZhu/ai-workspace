import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRetryBudget,
  DEFAULT_PROCESS_MAX_RETRIES,
  DEFAULT_PROCESS_RETRY_WAIT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  ghRunner,
  isReadOnlyGhRequest,
  isTransientGhError,
} from '../scripts/lib/github.mjs';
import { DEFAULT_PERMISSIONS, WRITE_PERMISSIONS } from '../scripts/lib/app-token.mjs';

function withFakeGh(scriptBody, fn) {
  const root = mkdtempSync(join(tmpdir(), 'approve-exec-gh-retry-'));
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const countFile = join(root, 'count');
  mkdirSync(bin);
  mkdirSync(state, { mode: 0o700 });
  for (const perms of [DEFAULT_PERMISSIONS, WRITE_PERMISSIONS]) {
    const permissionsKey = JSON.stringify(Object.fromEntries(Object.entries(perms).sort()));
    const cache = join(state, `token-praisezhu-${Buffer.from(permissionsKey).toString('base64url')}.json`);
    writeFileSync(cache, JSON.stringify({ owner: 'PraiseZhu', permissionsKey, token: 'app-token', expiresAt: Date.now() + 3600_000 }), { mode: 0o600 });
  }
  const script = [
    '#!/bin/sh',
    'set -eu',
    `COUNT_FILE="${countFile}"`,
    'N=0',
    'if [ -f "$COUNT_FILE" ]; then N=$(cat "$COUNT_FILE"); fi',
    'N=$((N + 1))',
    'printf "%s" "$N" > "$COUNT_FILE"',
    scriptBody,
  ].join('\n');
  writeFileSync(join(bin, 'gh'), script, { mode: 0o700 });
  const old = { PATH: process.env.PATH, STATE: process.env.APPROVE_EXEC_STATE_DIR };
  try {
    process.env.PATH = `${bin}:${old.PATH}`;
    process.env.APPROVE_EXEC_STATE_DIR = state;
    return fn({
      root,
      calls: () => {
        try { return Number(readFileSync(countFile, 'utf8')); } catch { return 0; }
      },
      resetCalls: () => writeFileSync(countFile, '0'),
    });
  } finally {
    process.env.PATH = old.PATH;
    if (old.STATE === undefined) delete process.env.APPROVE_EXEC_STATE_DIR;
    else process.env.APPROVE_EXEC_STATE_DIR = old.STATE;
    rmSync(root, { recursive: true, force: true });
  }
}

test('ghRunner 只读请求先 503 再成功时自动重试并返回结果', () => {
  withFakeGh(`
    if [ "$N" -eq 1 ]; then
      echo "gh: No server is currently available to service your request. (HTTP 503)" >&2
      exit 1
    fi
    echo '{"ok":true,"attempt":2}'
  `, ({ calls }) => {
    const slept = [];
    const budget = createRetryBudget();
    const gh = ghRunner(null, {
      owner: 'PraiseZhu',
      timeout: () => 5_000,
      retry: { budget, sleep: (ms) => slept.push(ms) },
    });
    const out = gh(['api', 'repos/PraiseZhu/vigil/issues/451']);
    assert.deepEqual(out, { ok: true, attempt: 2 });
    assert.equal(calls(), 2);
    assert.deepEqual(slept, [DEFAULT_RETRY_DELAYS_MS[0]]);
    assert.equal(budget.retriesUsed, 1);
    assert.equal(budget.waitUsedMs, DEFAULT_RETRY_DELAYS_MS[0]);
  });
});

test('ghRunner 只读请求连续 3 次 503 时失败且保留原始错误信息', () => {
  const original = 'gh: No server is currently available to service your request. (HTTP 503)';
  withFakeGh(`
    echo "${original}" >&2
    exit 1
  `, ({ calls }) => {
    const slept = [];
    const budget = createRetryBudget();
    const gh = ghRunner(null, {
      owner: 'PraiseZhu',
      timeout: () => 5_000,
      retry: { budget, sleep: (ms) => slept.push(ms) },
    });
    assert.throws(
      () => gh(['api', 'repos/PraiseZhu/vigil/issues/451']),
      (err) => {
        assert.match(err.message, /No server is currently available/);
        assert.match(err.message, /HTTP 503/);
        assert.match(String(err.cause?.stderr ?? ''), /HTTP 503/);
        return true;
      },
    );
    assert.equal(calls(), 3);
    assert.deepEqual(slept, [...DEFAULT_RETRY_DELAYS_MS]);
    assert.equal(budget.retriesUsed, 2);
  });
});

test('ghRunner 对 502/504/超时/ECONNRESET 等偶发错误均会重试并在恢复后成功', () => {
  const transientStderrs = [
    'gh: Bad Gateway (HTTP 502)',
    "gh: We couldn't respond to your request in time. (HTTP 504)",
    'gh: read tcp 1.2.3.4:443: ECONNRESET',
    'Get "https://api.github.com/repos/PraiseZhu/vigil/pulls/504": net/http: TLS handshake timeout',
  ];
  for (const stderrText of transientStderrs) {
    withFakeGh(`
      if [ "$N" -eq 1 ]; then
        echo "${stderrText}" >&2
        exit 1
      fi
      echo '{"recovered":true}'
    `, ({ calls }) => {
      const slept = [];
      const gh = ghRunner(null, {
        owner: 'PraiseZhu',
        timeout: () => 5_000,
        retry: { budget: createRetryBudget(), sleep: (ms) => slept.push(ms) },
      });
      assert.deepEqual(gh(['api', 'repos/PraiseZhu/demo/issues/1']), { recovered: true });
      assert.equal(calls(), 2);
      assert.equal(slept.length, 1);
    });
  }

  // 单次请求超时（ETIMEDOUT）触发重试并在第 2 次成功
  withFakeGh(`
    if [ "$N" -eq 1 ]; then
      sleep 5
    fi
    echo '{"after_timeout":true}'
  `, ({ calls }) => {
    const slept = [];
    const gh = ghRunner(null, {
      owner: 'PraiseZhu',
      timeout: () => 1_000,
      retry: { budget: createRetryBudget(), sleep: (ms) => slept.push(ms) },
    });
    assert.deepEqual(gh(['api', 'repos/PraiseZhu/demo/issues/2']), { after_timeout: true });
    assert.equal(calls(), 2);
    assert.equal(slept.length, 1);
  });
});

test('ghRunner 写请求遇 503 绝不自动重试（覆盖 POST/PATCH/PUT/DELETE 与 -X/-f/--input）', () => {
  const writeInvocations = [
    ['api', '-X', 'POST', 'repos/PraiseZhu/demo/issues/1/comments', '-f', 'body=hello'],
    ['api', '-X', 'PATCH', 'repos/PraiseZhu/demo/issues/1', '-f', 'body=updated'],
    ['api', '-X', 'PUT', 'repos/PraiseZhu/demo/pulls/1/merge'],
    ['api', '-X', 'DELETE', 'repos/PraiseZhu/demo/issues/comments/1'],
    ['api', '--method', 'POST', 'repos/PraiseZhu/demo/issues/1/comments'],
    ['api', 'repos/PraiseZhu/demo/issues/1/comments', '-f', 'body=implicit-post'],
    ['api', 'repos/PraiseZhu/demo/issues/1/comments', '-F', 'draft=true'],
    ['api', 'repos/PraiseZhu/demo/issues/1/comments', '--input', '-'],
    ['api', 'repos/PraiseZhu/demo/issues/1/comments', '--input=payload.json'],
    ['api', 'graphql', '-f', 'query=query{viewer{login}}'],
  ];

  withFakeGh(`
    echo "gh: No server is currently available (HTTP 503)" >&2
    exit 1
  `, ({ calls, resetCalls }) => {
    for (const args of writeInvocations) {
      resetCalls();
      assert.equal(isReadOnlyGhRequest(args), false, `应判为非只读: ${args.join(' ')}`);
      const slept = [];
      const gh = ghRunner(null, {
        owner: 'PraiseZhu',
        timeout: () => 5_000,
        retry: { budget: createRetryBudget(), sleep: (ms) => slept.push(ms) },
      });
      assert.throws(() => gh(args), /HTTP 503/);
      assert.equal(calls(), 1, `写请求不得重试: ${args.join(' ')}`);
      assert.deepEqual(slept, [], `写请求不得退避等待: ${args.join(' ')}`);
    }
  });
});

test('ghRunner 遇 404 及其他 4xx（含限流）绝不重试', () => {
  for (const errLine of [
    'gh: Not Found (HTTP 404)',
    'gh: API rate limit exceeded (HTTP 403)',
    'gh: Too Many Requests (HTTP 429)',
    'gh: Validation Failed (HTTP 422)',
  ]) {
    assert.equal(isTransientGhError({ stderr: errLine }), false, errLine);
    withFakeGh(`
      echo "${errLine}" >&2
      exit 1
    `, ({ calls }) => {
      const slept = [];
      const gh = ghRunner(null, {
        owner: 'PraiseZhu',
        timeout: () => 5_000,
        retry: { budget: createRetryBudget(), sleep: (ms) => slept.push(ms) },
      });
      assert.throws(() => gh(['api', 'repos/PraiseZhu/demo/issues/999']), /HTTP 4\d\d/);
      assert.equal(calls(), 1);
      assert.deepEqual(slept, []);
    });
  }
});

test('ghRunner 进程级重试总预算封顶且保证对账轮次不超上限', () => {
  // 默认预算值校验：最多 6 次重试、60s 退避等待，确保对账（520s/540s）在全网故障下仍留足余量
  assert.equal(DEFAULT_PROCESS_MAX_RETRIES, 6);
  assert.equal(DEFAULT_PROCESS_RETRY_WAIT_MS, 60_000);

  withFakeGh(`
    echo "gh: Service Unavailable (HTTP 503)" >&2
    exit 1
  `, ({ calls }) => {
    const slept = [];
    const sharedBudget = createRetryBudget({ maxRetries: 3, maxWaitMs: 25_000 });
    const runnerA = ghRunner(null, {
      owner: 'PraiseZhu',
      timeout: () => 5_000,
      retry: { budget: sharedBudget, sleep: (ms) => slept.push(ms) },
    });
    const runnerB = ghRunner(null, {
      owner: 'PraiseZhu',
      timeout: () => 5_000,
      retry: { budget: sharedBudget, sleep: (ms) => slept.push(ms) },
    });

    // 第一次调用耗掉 2 次重试（5000 + 15000 = 20000ms），共 3 次尝试
    assert.throws(() => runnerA(['api', 'repos/PraiseZhu/demo/issues/1']), /HTTP 503/);
    assert.equal(calls(), 3);
    assert.deepEqual(slept, [5_000, 15_000]);

    // 第二次调用跨 runner 共享预算：只剩 5000ms，因此只重试 1 次（5000ms），第 2 次需要 15000ms 超预算立即停止
    assert.throws(() => runnerB(['api', 'repos/PraiseZhu/demo/issues/2']), /HTTP 503/);
    assert.equal(calls(), 5);
    assert.deepEqual(slept, [5_000, 15_000, 5_000]);

    // 第三次调用预算已耗尽，仅尝试 1 次不等待
    assert.throws(() => runnerB(['api', 'repos/PraiseZhu/demo/issues/3']), /HTTP 503/);
    assert.equal(calls(), 6);
    assert.deepEqual(slept, [5_000, 15_000, 5_000]);

    // 轮次上限已到（timeout() <= 1）时立即停止重试，不越过轮次截止时间
    const exhaustedBudget = createRetryBudget();
    const sleptExhausted = [];
    let timeoutChecks = 0;
    const runnerExhausted = ghRunner(null, {
      owner: 'PraiseZhu',
      timeout: () => (++timeoutChecks === 1 ? 5_000 : 1),
      retry: { budget: exhaustedBudget, sleep: (ms) => sleptExhausted.push(ms) },
    });
    assert.throws(() => runnerExhausted(['api', 'repos/PraiseZhu/demo/issues/4']), /HTTP 503/);
    assert.equal(calls(), 7);
    assert.deepEqual(sleptExhausted, []);
    assert.equal(exhaustedBudget.retriesUsed, 0);
  });
});

test('ghRunner 夹具路径不受重试逻辑影响', () => {
  const dir = mkdtempSync(join(tmpdir(), 'approve-exec-gh-fixture-'));
  try {
    const fixturePath = join(dir, 'fixture.json');
    writeFileSync(fixturePath, JSON.stringify({ 'api user': { login: 'PraiseZhu' }, 'api rate_limit': { ok: true } }));
    const gh = ghRunner(fixturePath, { owner: 'PraiseZhu' });
    assert.deepEqual(gh(['api', 'rate_limit']), { ok: true });
    assert.equal(gh.__supportsGraphql, undefined);
    assert.throws(() => gh(['api', 'missing/endpoint']), /gh 夹具缺少/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
