#!/usr/bin/env node
// opus-paradigm.js — UserPromptSubmit hook
// 当前真实后端模型为 opus 时,注入「设计师 Agent 思维范式」。非 opus 或任何异常 → exit 0 不注入。
//
// model 信号源(优先级):
//   1. transcript 尾部最后一条 assistant 的 message.model(最新轮,可靠)
//   2. fallback:父进程链命令行的 --model 参数(会话启动模型;首轮 transcript 空时用)
//      maker 的 claude 进程命令行带 `--model claude-opus-4-8[1m]`,爬 2-3 层父进程即得;
//      每会话独立 claude 进程,--model 精确反映该会话启动模型,首轮即有。
//      这比 SessionStart 文件可靠 —— SessionStart 在 noninteractive/stream-json 路径不传 model,文件不会写。
// 边界:中途 /model 切换不更新 CLI --model(它是启动参数),故切模型第一轮读旧值(串味),
//   第二轮 transcript 更新后自愈。不切模型无影响(硬限制,用户接受)。
// 门控:includes('claude-opus-')(排除 haiku/sonnet/glm 子代理;子代理 claude 进程 --model=haiku 也不命中)。
// 日志:决策写 ~/.claude/.opus-paradigm.log(inject/skip/error + 原因),fail-open 仍 exit 0 但留痕。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const PARADIGM = path.join(os.homedir(), '.claude', 'prompts', 'opus-paradigm.md');
const LOG = path.join(os.homedir(), '.claude', '.opus-paradigm.log');

function log(source, model, action, extra) {
  try {
    fs.appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), source, model, action, ...extra }) + '\n');
  } catch (_) { /* 日志失败不影响主流程 */ }
}

// 从父进程链命令行解析 --model(爬最多 6 层,找到即停)
function getParentModel() {
  try {
    let pid = process.ppid;
    for (let i = 0; i < 6 && pid && pid > 1; i++) {
      const cmd = execSync(`ps -ww -o command= -p ${pid}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
      const m = cmd.match(/--model\s+"?([^\s"\]]+)/);
      if (m && m[1]) return m[1];
      const ppid = execSync(`ps -o ppid= -p ${pid}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
      pid = parseInt(ppid, 10);
    }
  } catch (_) { /* ps 失败 */ }
  return '';
}

// 1. 读 stdin transcript_path 与 cwd
let transcriptPath = '';
let cwd = '';
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  transcriptPath = input.transcript_path || '';
  cwd = input.cwd || '';
}
catch (_) { log('stdin', '', 'error', { step: 'read-stdin' }); process.exit(0); }
if (!transcriptPath) { log('stdin', '', 'skip', { reason: 'no-transcript-path' }); process.exit(0); }

// 1.5 编码工作区不注入:范式写的是出稿、改交互稿、发飞书群,写代码时不改变行为,只占上下文(2026-11-02 复盘第 7 条)。
const CODE_ROOTS = [
  path.join(os.homedir(), 'AI-Agent', 'Claude', 'projects') + path.sep,
  path.join(os.homedir(), 'AI-Agent', 'Codex') + path.sep,
];
if (cwd && CODE_ROOTS.some((root) => (cwd + path.sep).startsWith(root))) {
  log('cwd', '', 'skip', { reason: 'code-workspace', cwd });
  process.exit(0);
}

// 2. transcript 尾部找最后一条 assistant message.model(优先)
let model = '';
let modelSource = '';
try {
  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    try {
      const o = JSON.parse(lines[i]);
      const m = (o.message && o.message.model) || o.model;
      if (m) { model = String(m); modelSource = 'transcript'; break; }
    } catch (_) { /* 跳过坏行 */ }
  }
} catch (_) { /* transcript 读失败,下面 fallback */ }

// 3. transcript 没 model(首轮)→ fallback 父进程 CLI --model
if (!model) {
  model = getParentModel();
  if (model) modelSource = 'parent-cli';
}

// 4. 门控:精确匹配 claude-opus- 前缀
if (!model.toLowerCase().includes('claude-opus-')) {
  log(modelSource || 'none', model, 'skip', { reason: 'not-opus' });
  process.exit(0);
}

// 5. 读范式文件(缺失/坏 → exit 0 graceful,留痕)
let content;
try { content = fs.readFileSync(PARADIGM, 'utf8'); }
catch (e) { log(modelSource, model, 'error', { step: 'read-paradigm', err: String(e) }); process.exit(0); }

// 6. 注入
log(modelSource, model, 'inject', { chars: content.length });
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit',
    additionalContext: content,
  },
}));
