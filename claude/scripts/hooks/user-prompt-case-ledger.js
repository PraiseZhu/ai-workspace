'use strict';

// UserPromptSubmit hook: 检测「用户在指出 agent 没做对」的对话模式,注入提醒,
// 引导 agent 当场入 case 台账(qa-hifi-demo 两层台账的 case 层)。
//
// 背景(2026-07-31 用户拍板「硬门 + hook」双保险):
//   - 硬门在 skill 内:evolution-note.mjs gate,交付前无 case 且无声明 → exit 2。
//     但硬门只在交付时刻生效,挡不住「对话中途该记没记」。
//   - 本 hook 覆盖对话中途:用户一指出问题就提醒,不等收尾。跨 skill 生效——
//     qa-hifi-demo 在用时命令入账;其他场景只要求显式确认纠正点,零额外动作。
//
// 设计约束:
//   - 提醒不阻断。永远 exit 0,只注入 additionalContext,误报的代价是一行上下文。
//   - 是否「确属纠正」由模型判断,hook 只做粗过滤。注入文案里写明:
//     非纠正(用户自我更正/普通提问)时忽略且不要向用户提及本提醒。
//   - 不做节流:case by case 的纠正本来就要每次都记,重复出现本身是信号。
//
// 不命中:斜杠命令、Orca worker 回报、超长粘贴(>2000 字,多为日志/代码而非纠正)。
// 命中日志写 ~/.claude/state/case-ledger-trigger.jsonl 供事后审计误报率。

const fs = require('fs');
const path = require('path');
const os = require('os');

const SKILL_EVOLUTION_NOTE =
  path.join(os.homedir(), 'AI-Agent', 'Claude', 'capabilities', 'source', 'skills', 'claude-active', 'qa-hifi-demo', 'scripts', 'evolution-note.mjs');
const LOG_FILE = path.join(os.homedir(), '.claude', 'state', 'case-ledger-trigger.jsonl');
const MAX_PROMPT_LEN = 2000;

// 纠正模式。中文侧用 lookbehind 排除两类高频误报:
//   - 「对不对」是提问不是纠正 → (?<!对)不对
//   - 「我说错了/我写错了」是用户自我更正 → (?<!我[说写打搞弄看记])错了
const PATTERNS = [
  { name: 'zh-budui', re: /(?<!对)不对/ },
  { name: 'zh-meizuodui', re: /没做对|没弄对|没搞对/ },
  { name: 'zh-zuocuo', re: /做错|弄错|搞错/ },
  { name: 'zh-cuole', re: /(?<!我[说写打搞弄看记])错了/ },
  { name: 'zh-bushi', re: /不是这样|不是这个|不是我要的|不是让你/ },
  { name: 'zh-yaode', re: /我要的是|我说的是|我指的是/ },
  { name: 'zh-yinggai', re: /应该是|本该是/ },
  { name: 'zh-gaicheng', re: /改成|改回|重做|返工/ },
  { name: 'zh-loule', re: /漏了|漏掉|少了|少做|没实现|没生效|没按我/ },
  { name: 'zh-haishi', re: /还是不对|还是错|又错/ },
  { name: 'en-wrong', re: /\bwrong\b|\bincorrect\b/i },
  { name: 'en-notwhat', re: /not what i (asked|wanted|meant)|you missed|should have been|that'?s not right/i },
];

function matchPattern(prompt) {
  for (const p of PATTERNS) if (p.re.test(prompt)) return p.name;
  return null;
}

function shouldSkip(prompt) {
  if (!prompt) return true;
  if (prompt.startsWith('/')) return true; // 斜杠命令
  if (prompt.startsWith('[From Orca Worker]')) return true; // worker 回报,不是用户
  if (prompt.length > MAX_PROMPT_LEN) return true; // 长粘贴,大概率日志/代码
  return false;
}

function buildContext(hit) {
  return [
    `[case-ledger hook] 本条消息疑似在指出你没做对的地方(命中模式: ${hit})。先判断是否确属纠正——用户在指出你此前的输出/判断/实现有问题。`,
    '若确属纠正:',
    '1. 当前会话正在使用 qa-hifi-demo skill(渲染 demo、提真值、跑 pr-block 等)→ **必须当场入 case 台账,不许等到收尾**:',
    `   node "${SKILL_EVOLUTION_NOTE}" case --session <会话标识> --quote "<用户原话,逐字不改写>" --did "<你当时的做法>" --why "<为什么没做对>" --why-class <info-gap|misjudged|spec-unread|tool-limit> --fix "<修法>" [--verified]`,
    '   同一会话标识交付前会被 gate 硬校验,漏记 exit 2。why-class 决定迭代方向:info-gap 改提问习惯 / misjudged 改判断方式 / spec-unread 改读规范时机 / tool-limit 才归工具缺口。',
    '2. 未在使用该 skill → 不需要任何入账动作,但要在回复里显式复述你理解到的纠正点和打算怎么改,不许沉默带过。',
    '若并非纠正(用户自我更正、普通提问、讨论他人对错)→ 忽略本提醒,也不要向用户提及它。',
  ].join('\n');
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[CaseLedger] ${err.message}\n`);
  }
  process.exit(0); // 提醒型 hook,永不阻断
});

function main() {
  const input = JSON.parse(raw || '{}');
  const prompt = String(input.prompt ?? '');
  if (shouldSkip(prompt)) return;
  const hit = matchPattern(prompt);
  if (!hit) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({
      ts: new Date().toISOString(),
      session: input.session_id ?? null,
      pattern: hit,
      promptHead: prompt.slice(0, 80),
    }) + '\n');
  } catch { /* 日志失败不影响注入 */ }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: buildContext(hit),
    },
  }));
}
