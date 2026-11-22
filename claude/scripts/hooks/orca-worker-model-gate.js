'use strict';

/**
 * PreToolUse hook: orca-worker-model-gate.js
 *
 * 拦截 mcp__cindy_orca__create_worker/create_workers：任一 worker 缺 model 或 effort → block。
 * 只查"传没传"，不查"传得对不对"（零误伤原则）。
 * 其他工具一律放行；任何内部错误静默放行。
 *
 * deny reason 的模型值**运行时读 routing.json 动态拼接**（不硬编码），
 * 读不到文件时降级为只说"见 routing.json"不列值。
 *
 * 配合 orca-model-routing 规则（~/.claude/rules/orca-model-routing.md）与
 * feedback_orca_worker_model_economy。用户点名场景 lead 照样显式传 model+effort，天然兼容。
 */

const fs = require('fs');

const TARGET_TOOLS = new Set([
  'mcp__cindy_orca__create_worker',
  'mcp__cindy_orca__create_workers',
]);
const ROUTING_PATH = '/Users/praise/AI-Agent/Claude/capabilities/source/skills/claude-active/orca-fanout/routing.json';

/** 运行时读 routing.json；读不到返回 null（deny reason 降级不列值）*/
function loadRouting() {
  try {
    return JSON.parse(fs.readFileSync(ROUTING_PATH, 'utf8'));
  } catch { return null; }
}

/** 把 routing.json 拼成"执行=z-ai/glm-5.2/max，..."摘要；读不到时只说"见 routing.json"不列值 */
function routingSummary(routing) {
  if (!routing) return '见 routing.json（读取失败，请检查文件存在与合法性）';
  const parts = [];
  for (const key of ['review', 'execute', 'e2e', 'pr_merge']) {
    const r = routing[key];
    if (r && r.model && r.effort) parts.push(`${r.name_cn || key}=${r.model}/${r.effort}`);
  }
  const whenLead = routing.review?.when_lead;
  if (whenLead && typeof whenLead === 'object') {
    for (const [family, override] of Object.entries(whenLead)) {
      if (override && override.model && override.effort) {
        parts.push(`review(${family} lead)=${override.model}/${override.effort}`);
      }
    }
  }
  return parts.length ? parts.join('，') : '见 routing.json';
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[OrcaWorkerModelGate] error: ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; } // 非 JSON → 静默放行

  const toolName = input.tool_name || '';
  if (!TARGET_TOOLS.has(toolName)) return; // 只拦单个/批量 create，其他放行

  const toolInput = input.tool_input || {};
  const workers = toolName.endsWith('__create_workers') ? toolInput.workers : [toolInput];
  if (!Array.isArray(workers)) return; // 参数形态交给 Host schema 校验

  // 只查"传没传"（非空），不查值是否合法
  const missingByWorker = [];
  workers.forEach((worker, index) => {
    const item = worker && typeof worker === 'object' ? worker : {};
    const missing = [];
    if (item.model === undefined || item.model === null || item.model === '') missing.push('model');
    if (item.effort === undefined || item.effort === null || item.effort === '') missing.push('effort');
    if (missing.length) missingByWorker.push({ index, label: item.label || `#${index + 1}`, missing });
  });

  if (missingByWorker.length === 0) return;

  const missingSummary = missingByWorker
    .map(item => `${item.label}[${item.index}]: ${item.missing.join(', ')}`)
    .join('；');

  const routing = loadRouting();
  const reason = [
    `[OrcaWorkerModelGate] create_worker/create_workers 的每个 worker 都必须显式传 model+effort（缺失: ${missingSummary}）。`,
    ``,
    `各环节默认模型见 orca-fanout/routing.json（${routingSummary(routing)}）。`,
    `用户点名模型/档位时 lead 照样显式传（点名优先于 routing.json）。`,
    `规则参考：orca-model-routing 规则（~/.claude/rules/orca-model-routing.md）+ feedback_orca_worker_model_economy。`,
    `请补齐 model+effort 后重试。`,
  ].join('\n');

  process.stderr.write(`[OrcaWorkerModelGate] blocking ${toolName} — missing ${missingSummary}\n`);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
}
