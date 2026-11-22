#!/usr/bin/env node
// glm-fable-paradigm.js — UserPromptSubmit hook
// 当前模型为 glm-* 时注入 Fable 思维范式；非 glm 或任何异常 → exit 0 不注入、不报错、不阻塞提交。
// model 来源：UserPromptSubmit stdin 的 transcript_path → jsonl 最后一条 assistant 消息的 message.model。
//   不再用 settings.json.model —— 那是客户端逻辑模型名，经代理/启动参数时与真实后端模型错位
//   （实测 settings.json.model="claude-opus-4-8" 但真实后端是 glm-5.2）。
//   transcript 由 harness 自己写入，记录的是真实后端模型，可靠。

const fs = require('fs');

const PARADIGM = '/Users/praise/.claude/prompts/glm-fable-paradigm.md';

// 1. 读 stdin，拿 transcript_path（UserPromptSubmit payload 标准含此字段）
let transcriptPath = '';
try {
  const raw = fs.readFileSync(0, 'utf8');
  transcriptPath = (JSON.parse(raw).transcript_path) || '';
} catch (_) { process.exit(0); }
if (!transcriptPath) { process.exit(0); }

// 2. 读 transcript，从尾部找最后一条带 message.model 的行（= 最后一条 assistant 的真实模型）
let model = '';
try {
  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    try {
      const o = JSON.parse(line);
      const m = (o.message && o.message.model) || o.model;
      if (m) { model = String(m); break; }
    } catch (_) { /* 跳过坏行 */ }
  }
} catch (_) { process.exit(0); }

// 3. 非 glm → 不注入
if (!model.toLowerCase().includes('glm')) { process.exit(0); }

// 4. 读范式文件（缺失/坏 → exit 0 graceful）
let content;
try { content = fs.readFileSync(PARADIGM, 'utf8'); } catch (_) { process.exit(0); }

// 5. 输出 additionalContext
process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit',
    additionalContext: content,
  },
}));
