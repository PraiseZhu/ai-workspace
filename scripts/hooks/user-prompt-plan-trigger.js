'use strict';

// UserPromptSubmit hook: 用户消息以触发词开头时，注入硬指令强制 Claude
// 在做任何其他动作前先调用 EnterPlanMode 工具。
//
// 英文触发词（消息开头 + 后接空格 + 实质内容）：
//   plan ...
// 中文触发词（消息开头，可裸词单独出现，也可后接更多内容）：
//   做个计划 / 做计划 / 出个方案 / 做方案 / 计划一下 / 规划一下 / 帮我规划 / 帮我做个计划
//
// 不命中：
//   - "/plan ..."  斜杠命令路径，走 commands/plan.md
//   - "plan A or plan B?"  英文版排除 "plan + 单字母" 模式（讨论方案 A/B/C）
//   - "explain ..."  词首锚定，不会误伤
//   - "deployment plan"  非消息开头
//   - "我有个计划"  裸"计划"不命中（仅完整触发词）
//   - "plan?"  无空格+实质内容
//
// 命中后注入 additionalContext，由 Claude 自行调用 EnterPlanMode。
// hook 本身不能代调工具——这是软触发，依赖模型遵守。
// 命中日志写 ~/.claude/state/plan-trigger.jsonl 用于事后审计触发率。

const fs = require('fs');
const path = require('path');
const os = require('os');

// 英文：要求 plan 后跟空格 + 实质内容，但排除 "plan A/B/C" 单字母选项模式
const TRIGGER_EN = /^plan\s+(?![A-Za-z]\b)\S/i;
// 中文：触发词在消息开头即命中（裸用、加语气词如"吧/啊/了"、加标点、后接内容均可）
const ZH_PHRASES = ['做个计划','做计划','出个方案','做方案','计划一下','规划一下','帮我规划','帮我做个计划','想个方案','出方案'];
const TRIGGER_ZH = new RegExp(
  '^(' + ZH_PHRASES.map(p => p.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|') + ')'
);
function matches(prompt) { return TRIGGER_EN.test(prompt) || TRIGGER_ZH.test(prompt); }
const LOG_FILE = path.join(os.homedir(), '.claude', 'state', 'plan-trigger.jsonl');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[PlanTrigger] ${err.message}\n`);
  }
});

function injectContext(additionalContext) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext,
    },
  }));
}

function logHit(prompt, sessionId) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      session: sessionId || null,
      prompt_head: prompt.slice(0, 80),
    }) + '\n';
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* 日志失败不影响主路径 */ }
}

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const prompt = (input.prompt || '').trim();
  if (!prompt || !matches(prompt)) return;

  logHit(prompt, input.session_id);

  injectContext([
    '【强制 Plan 模式触发】',
    '用户消息以触发词 (plan / 做个计划 / 做计划 / 出个方案 / 做方案 / 计划一下 / 规划一下) 开头。',
    '',
    '在做任何其他动作之前,你必须立即调用 EnterPlanMode 工具进入 plan 模式。',
    '禁止: 直接回答、先调其他工具(Read/Grep/Bash 等)、跳过 plan 流程。',
    '允许: 进入 plan 模式后按需读取文件以理解上下文,完成后用 ExitPlanMode 提交。',
    '',
    '区分:',
    '- 裸词 "plan ..."  → 本 hook 触发,走 EnterPlanMode 工具',
    '- "/plan ..."     → 斜杠命令,走 commands/plan.md (调 planner agent 写计划文档,与本 hook 无关)',
    '- "blueprint" / "roadmap" → skill-trigger-scan 触发,走 blueprint skill',
    '',
    '仅主代理执行此指令; 子代理(由 Agent 工具派发)不调 EnterPlanMode,正常按子任务执行。',
    '',
    '若你判断用户其实是在讨论"计划"这个名词而非要求进 plan 模式,仍必须先 EnterPlanMode,在 plan 内说明原因并立即 ExitPlanMode 让用户拒绝。',
  ].join('\n'));
}
