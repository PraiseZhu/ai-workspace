import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = resolve(HERE, '..', 'hooks', 'orca-worker-model-gate.js');
const require = createRequire(import.meta.url);
const gate = require(HOOK);

// 真的起一个 node 进程跑 hook，按 Claude Code 的 PreToolUse 协议从 stdin 喂 JSON。
// routesPath 指定路由定义文件；传不存在的路径模拟「定义文件不存在」。
function runHook(input, { routesPath } = {}) {
  const env = { ...process.env };
  if (routesPath) env.PRAISE_MODEL_GROUP_ROUTES = routesPath;
  const res = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env, encoding: 'utf8' });
  const out = res.stdout.trim();
  return { status: res.status, stderr: res.stderr, deny: out ? JSON.parse(out) : null };
}

function withRoutesFile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-routes-'));
  try {
    const file = join(dir, 'model-groups.routes.json');
    writeFileSync(file, JSON.stringify({
      version: 1,
      routes: [
        { id: 'praise-review', name: '审查' },
        { id: 'praise-e2e', name: 'e2e' },
      ],
    }));
    return fn(file, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CREATE = 'mcp__cindy_orca__create_worker';
const CREATE_MANY = 'mcp__cindy_orca__create_workers';

test('只带 model_group 的 create_worker 放行（没有 model、effort）', () => {
  withRoutesFile((routesPath) => {
    const res = runHook({ tool_name: CREATE, tool_input: { role: 'reviewer', label: 'rv', model_group: 'praise-review' } }, { routesPath });
    assert.equal(res.status, 0);
    assert.equal(res.deny, null);
  });
});

test('model、effort、model_group 都没有时拦下，拦截原因列出 praise-review', () => {
  withRoutesFile((routesPath) => {
    const res = runHook({ tool_name: CREATE, tool_input: { role: 'reviewer', label: 'rv' } }, { routesPath });
    assert.equal(res.status, 0);
    assert.ok(res.deny, '应输出 deny');
    assert.equal(res.deny.hookSpecificOutput.permissionDecision, 'deny');
    const reason = res.deny.hookSpecificOutput.permissionDecisionReason;
    assert.match(reason, /praise-review（审查）/);
    assert.match(reason, /praise-e2e（e2e）/);
    assert.match(reason, /rv\[0\]/);
  });
});

test('读仓内真实路由定义 sync/model-groups.routes.json 时，拦截原因列出全部 10 条 praise-* 路由', () => {
  const real = resolve(HERE, '..', '..', '..', 'sync', 'model-groups.routes.json');
  const res = runHook({ tool_name: CREATE, tool_input: { role: 'reviewer', label: 'rv' } }, { routesPath: real });
  const reason = res.deny.hookSpecificOutput.permissionDecisionReason;
  for (const id of ['praise-write-ui', 'praise-write-logic', 'praise-small-ui', 'praise-small-logic', 'praise-im',
    'praise-decide', 'praise-review', 'praise-review-deep', 'praise-e2e', 'praise-handtest']) {
    assert.ok(reason.includes(id), `拦截原因缺 ${id}：${reason}`);
  }
});

test('路由定义文件不存在时照样拦下、不抛错，原因说见路由定义', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-missing-'));
  try {
    const res = runHook({ tool_name: CREATE, tool_input: { role: 'tester', label: 't1' } }, { routesPath: join(dir, 'nope.json') });
    assert.equal(res.status, 0);
    assert.equal(res.stderr.includes('error:'), false, `不应走异常分支：${res.stderr}`);
    const reason = res.deny.hookSpecificOutput.permissionDecisionReason;
    assert.match(reason, /见路由定义 sync\/model-groups\.routes\.json（读取失败）/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('路由定义文件不是合法 JSON 时也不抛错', () => {
  withRoutesFile((routesPath) => {
    writeFileSync(routesPath, '{ not json');
    const res = runHook({ tool_name: CREATE, tool_input: { role: 'tester', label: 't1' } }, { routesPath });
    assert.equal(res.stderr.includes('error:'), false);
    assert.match(res.deny.hookSpecificOutput.permissionDecisionReason, /读取失败/);
  });
});

test('create_workers：只拦三样都没有的那个 worker', () => {
  withRoutesFile((routesPath) => {
    const res = runHook({
      tool_name: CREATE_MANY,
      tool_input: {
        workers: [
          { role: 'reviewer', label: 'ok-group', model_group: 'praise-review' },
          { role: 'developer', label: 'ok-named', model: 'claude-opus-5-5', effort: 'high', agent: 'claude-code' },
          { role: 'tester', label: 'bare' },
        ],
      },
    }, { routesPath });
    const reason = res.deny.hookSpecificOutput.permissionDecisionReason;
    assert.match(reason, /缺失: bare\[2\]）/);
    assert.equal(reason.includes('ok-group'), false);
    assert.equal(reason.includes('ok-named'), false);
  });
});

test('create_workers 全部带 model_group 时放行', () => {
  const res = runHook({
    tool_name: CREATE_MANY,
    tool_input: { workers: [{ label: 'a', model_group: 'praise-review' }, { label: 'b', model_group: 'praise-e2e', effort: 'high' }] },
  });
  assert.equal(res.deny, null);
});

test('空字符串 model_group 不算传了', () => {
  assert.deepEqual(gate.selectBlockedWorkers([{ label: 'x', model_group: '' }]), [{ index: 0, label: 'x' }]);
});

test('用户点名 model（不带 model_group）时放行', () => {
  assert.deepEqual(gate.selectBlockedWorkers([{ label: 'x', model: 'gemini-4-neon' }]), []);
});

test('其他工具一律放行', () => {
  const res = runHook({ tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(res.deny, null);
});

test('stdin 不是 JSON 时静默放行', () => {
  const res = spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, '');
});
