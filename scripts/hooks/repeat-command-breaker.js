'use strict';

/**
 * PreToolUse hook: repeat-command-breaker.js
 *
 * 同会话、同工具、同入参重复达到阈值后物理 deny。
 * 用来堵住「把某个便宜工具当等待循环狂调、每次都计一次 LLM 回合」的空烧。
 *
 * 2026-08-18 Mini 巡审把 refresh-lock.mjs 打了 4660 次。后台守护修了诱因，
 * 但模型换一条等价命令空转（git status / ps / 任意 exit 0）仍然一路绿灯。
 * SKILL 文字禁止不是闸门；本 hook 在 harness 层计数，模型绕不过 deny。
 *
 * 判定：
 *   fingerprint = tool_name + 规范化后的 tool_input
 *   同 session 同 fingerprint 累计 >= LIMIT（默认 30）→ deny，本会话该指纹后续一律 deny
 *
 * 已知局限（不冒充完备）：
 *   - 每次微调命令（加空注释、改无关参数）会换指纹，重新从 1 计
 *   - 拦不住「低频但无限拖」——那是看门狗的职责，本 hook 不管
 *   - 计数按 session_id 分桶；session_id 缺失时落到 unknown，可能跨会话互相计数
 *
 * 绕过：REPEAT_COMMAND_BREAKER_BYPASS=1
 * 调阈值：REPEAT_COMMAND_BREAKER_LIMIT=<正整数>
 * 状态目录：REPEAT_COMMAND_BREAKER_STATE_DIR 或 ~/.claude/state/repeat-command-breaker/
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_LIMIT = 30;
const MAX_STDIN = 512 * 1024;
const MAX_PREVIEW = 160;
const HOOK_NAME = 'RepeatCommandBreaker';

function resolveLimit() {
  const raw = process.env.REPEAT_COMMAND_BREAKER_LIMIT;
  const n = raw == null || raw === '' ? DEFAULT_LIMIT : Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIMIT;
  return n;
}

function resolveStateDir() {
  if (process.env.REPEAT_COMMAND_BREAKER_STATE_DIR) {
    return process.env.REPEAT_COMMAND_BREAKER_STATE_DIR;
  }
  return path.join(os.homedir(), '.claude', 'state', 'repeat-command-breaker');
}

function sanitizeSessionId(raw) {
  return String(raw || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'unknown';
}

function normalizeBashCommand(command) {
  return String(command || '').replace(/\s+/g, ' ').trim();
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function fingerprint(toolName, toolInput) {
  const name = String(toolName || 'unknown');
  const payload = name === 'Bash'
    ? normalizeBashCommand(toolInput && toolInput.command)
    : stableStringify(toolInput || {});
  const material = name + '\0' + payload;
  const hash = crypto.createHash('sha256').update(material).digest('hex');
  const previewSource = name === 'Bash' ? payload : name + ' ' + payload;
  const preview = previewSource.replace(/\s+/g, ' ').slice(0, MAX_PREVIEW);
  return { hash, preview, toolName: name };
}

function emptyState() {
  return { counts: {}, denied: {} };
}

function readState(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyState();
    return {
      counts: parsed.counts && typeof parsed.counts === 'object' ? parsed.counts : {},
      denied: parsed.denied && typeof parsed.denied === 'object' ? parsed.denied : {},
    };
  } catch {
    return emptyState();
  }
}

function writeStateAtomic(filePath, state) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, filePath);
}

function appendBlockLog(stateDir, record) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.appendFileSync(
      path.join(stateDir, 'blocks.jsonl'),
      JSON.stringify(record) + '\n',
    );
  } catch { /* log failure must not block */ }
}

function deny(reason) {
  process.stderr.write(reason.split('\n')[0] + '\n');
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }));
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (raw.length < MAX_STDIN) raw += chunk;
});
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write('[' + HOOK_NAME + '] error (fail-open): ' + err.message + '\n');
  }
});

function main() {
  if (process.env.REPEAT_COMMAND_BREAKER_BYPASS) {
    process.stderr.write('[' + HOOK_NAME + '] bypass via REPEAT_COMMAND_BREAKER_BYPASS — allowing\n');
    return;
  }

  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const toolName = input.tool_name || '';
  if (!toolName) return;

  const toolInput = input.tool_input || {};
  const sessionId = sanitizeSessionId(input.session_id || input.sessionId);
  const limit = resolveLimit();
  const fp = fingerprint(toolName, toolInput);
  const stateDir = resolveStateDir();
  const stateFile = path.join(stateDir, sessionId + '.json');

  const state = readState(stateFile);
  if (state.denied[fp.hash]) {
    deny(buildReason(fp, state.counts[fp.hash] || limit, limit, sessionId));
    return;
  }

  const next = (Number(state.counts[fp.hash]) || 0) + 1;
  state.counts[fp.hash] = next;
  if (next >= limit) state.denied[fp.hash] = true;
  try { writeStateAtomic(stateFile, state); } catch { return; }

  if (next < limit) return;

  appendBlockLog(stateDir, {
    ts: new Date().toISOString(),
    session: sessionId,
    tool: fp.toolName,
    count: next,
    limit,
    preview: fp.preview,
    hash: fp.hash,
  });
  deny(buildReason(fp, next, limit, sessionId));
}

function buildReason(fp, count, limit, sessionId) {
  return [
    '[' + HOOK_NAME + '] 同一工具调用已重复 ' + count + ' 次（阈值 ' + limit + '），已物理阻断。',
    '',
    '工具：' + fp.toolName,
    '指纹：' + fp.preview,
    '会话：' + sessionId,
    '',
    '这是空转熔断，不是权限问题。不要换一条等价命令继续等——换命令只是换指纹重新计数。',
    '若本轮已无实质工作：立刻输出汇总并结束，不要再调任何工具。',
    '绕过（仅排障）：REPEAT_COMMAND_BREAKER_BYPASS=1',
  ].join('\n');
}
