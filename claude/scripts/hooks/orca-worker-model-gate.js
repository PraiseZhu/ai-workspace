'use strict';

/**
 * PreToolUse hook: orca-worker-model-gate.js
 *
 * 拦截 mcp__cindy_orca__create_worker/create_workers：
 *   - worker 带 `model_group`（智能路由 `praise-*`）→ 放行；
 *   - `model`、`effort`、`model_group` 都没有 → block（否则会落到宿主手工组合记忆或默认模型）；
 *   - 其余（用户点名 model / effort）放行：只查"传没传"，不查"传得对不对"（零误伤原则）。
 * 其他工具一律放行；任何内部错误静默放行。
 *
 * deny reason 里的路由 id **运行时读 sync/model-groups.routes.json 动态拼接**（不硬编码），
 * 读不到文件时只说"见路由定义"，不报错。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TARGET_TOOLS = new Set([
  'mcp__cindy_orca__create_worker',
  'mcp__cindy_orca__create_workers',
]);

const ROUTES_REL = path.join('sync', 'model-groups.routes.json');

function resolveRoutesPath() {
  if (process.env.PRAISE_MODEL_GROUP_ROUTES) return process.env.PRAISE_MODEL_GROUP_ROUTES;
  const home = os.homedir();
  const candidates = [
    path.join(home, 'AI-Agent', 'Claude', 'projects', 'Project ClaudeHome', ROUTES_REL),
    path.join('D:/Users/praise/AI-Agent/Claude/projects/Project ClaudeHome', ROUTES_REL),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

function loadRoutes(routesPath) {
  try {
    return JSON.parse(fs.readFileSync(routesPath, 'utf8'));
  } catch { return null; }
}

function routesSummary(def) {
  const routes = def && Array.isArray(def.routes) ? def.routes : [];
  const parts = routes
    .filter((r) => r && typeof r.id === 'string' && r.id)
    .map((r) => (r.name ? `${r.id}（${r.name}）` : r.id));
  return parts.length ? parts.join('、') : '见路由定义 sync/model-groups.routes.json（读取失败）';
}

function isBlank(v) {
  return v === undefined || v === null || v === '';
}

/** 返回被拦的 worker 列表；空数组 = 放行。 */
function selectBlockedWorkers(workers) {
  const blocked = [];
  workers.forEach((worker, index) => {
    const item = worker && typeof worker === 'object' ? worker : {};
    if (isBlank(item.model_group) && isBlank(item.model) && isBlank(item.effort)) {
      blocked.push({ index, label: item.label || `#${index + 1}` });
    }
  });
  return blocked;
}

/** 给定 hook 输入，返回 deny 输出对象；放行返回 null。 */
function decide(input, { routesPath } = {}) {
  const toolName = (input && input.tool_name) || '';
  if (!TARGET_TOOLS.has(toolName)) return null;

  const toolInput = input.tool_input || {};
  const workers = toolName.endsWith('__create_workers') ? toolInput.workers : [toolInput];
  if (!Array.isArray(workers)) return null;

  const blocked = selectBlockedWorkers(workers);
  if (blocked.length === 0) return null;

  const blockedSummary = blocked.map((b) => `${b.label}[${b.index}]`).join('；');
  const def = loadRoutes(routesPath || resolveRoutesPath());
  const reason = [
    `[OrcaWorkerModelGate] create_worker/create_workers 的每个 worker 都要传智能路由 model_group（缺失: ${blockedSummary}）。`,
    ``,
    `可用路由：${routesSummary(def)}。`,
    `重试时为每个 Worker 传与角色匹配的 model_group，不同时填 agent、model、provider_id 或设备参数。用户点名具体模型时改传 agent + model + effort，多来源时带 provider_id。`,
    `规则参考：~/.claude/rules/orca-model-routing.md。`,
  ].join('\n');

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

let raw = '';
if (require.main === module) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    try { main(); } catch (err) {
      process.stderr.write(`[OrcaWorkerModelGate] error: ${err.message}\n`);
    }
  });
}

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }
  const out = decide(input);
  if (!out) return;
  process.stderr.write(`[OrcaWorkerModelGate] blocking ${input.tool_name} — missing model_group/model/effort\n`);
  process.stdout.write(JSON.stringify(out));
}

module.exports = { decide, routesSummary, resolveRoutesPath, selectBlockedWorkers };
