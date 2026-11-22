'use strict';

// PreToolUse hook on EnterPlanMode: 进入 plan 模式前，注入
// 轻量计划模板（目标/范围/基线/验收/手动 review 提醒）。
// 模板放在 ~/.claude/templates/plan-template.md，单点维护。
//
// 行为：
//   - 模板文件存在 → 注入 additionalContext (permissionDecision: allow)
//   - 模板缺失 / 读取失败 → passthrough，不阻塞 EnterPlanMode
//   - 任何异常都不阻塞，写 stderr 后放行
//
// 触发审计：~/.claude/state/plan-template-injected.jsonl

const fs = require('fs');
const path = require('path');
const os = require('os');

const TEMPLATE_PATH = path.join(os.homedir(), '.claude', 'templates', 'plan-template.md');
const LOG_FILE = path.join(os.homedir(), '.claude', 'state', 'plan-template-injected.jsonl');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[PlanTemplate] ${err.message}\n`);
    passthrough();
  }
});

function passthrough() { process.stdout.write(raw || '{}'); }

function logInjection(sessionId) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      session: sessionId || null,
    }) + '\n';
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* 日志失败不影响主路径 */ }
}

function main() {
  let input = {};
  try { input = JSON.parse(raw); } catch { /* 空输入也注入 */ }

  let template;
  try { template = fs.readFileSync(TEMPLATE_PATH, 'utf8'); }
  catch {
    process.stderr.write(`[PlanTemplate] 模板缺失: ${TEMPLATE_PATH}\n`);
    return passthrough();
  }

  logInjection(input.session_id);

  const additionalContext = [
    '【计划模板 V3】',
    '',
    '即将进入 plan 模式。计划必须按以下模板填写，所有章节均为必填（无内容写"无"）：',
    '',
    '必填章节：',
    '- Review 对齐（REVIEW_DOMAIN + REVIEW_FOCUS + Domain-specific notes）',
    '- 目标与验收（用户目标 + 成功标准 checkbox + 非目标）',
    '- 当前状态（相关事实 + 现有入口 + 约束）',
    '- 代码执行方向（新增 / 修改 / 不修改）',
    '- 接口与数据合约（CLI/API + 函数/模块 + Schema 变更）',
    '- 实现步骤（准备 → 核心 → 集成 → 收尾）',
    '- 边界与失败模式（必须处理 + 明确不处理 + 风险与防护）',
    '- 测试计划（单元 + 集成/CLI + 隔离 + 暂不执行）',
    '- 待确认（只列会改变方案的问题）',
    '- 实施前 Review Checklist（8 项 checkbox）',
    '',
    '审查契约：',
    '- 进入/退出 plan 模式不自动触发任何 Codex review。',
    '- 计划完成后用户可手动 `/review plan` 触发审查。',
    '- 最终决策权始终在用户。',
    '',
    '完整模板正文 ↓↓↓',
    '',
    template,
  ].join('\n');

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext,
      permissionDecision: 'allow',
      permissionDecisionReason: '已注入计划模板',
    },
  }));
}
