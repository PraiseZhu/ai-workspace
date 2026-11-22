'use strict';

/**
 * Stop hook: conclusion-first-gate.js
 *
 * 兜底「结论先行」规则（~/.claude/rules/conclusion-first.md）。
 * 检测本轮回复首段是否以过程叙述开头，若是则 block 打回重写。
 *
 * 策略：保守低误伤。
 *   - 只拦"明显过程叙述开头"（我先/让我先/让我/正在/好的,我将/收到/首先我/下面我/接下来我/我来/我将/我会先）
 *   - 拦首段堆内部标识：首段出现 2 个及以上「提交哈希 / SC 编号 / key= / 文件路径」
 *     （2026-11-07 复盘：用户在一个会话里说了 6 次「说人话」，规则写了但没改变行为）
 *   - 白名单放行：以 ## 执行完成 开头、首行以「结论」开头、去空白后字数 < 100、无 assistant 文本
 *
 * 防死循环（双保险）：
 *   1. payload.stop_hook_active === true → 放行
 *      （Claude Code 在 hook block 后的重写 stop 会带此字段；参考 plan-mode-antifill-stop-hook.js
 *       与 handoff/archive capsule 20260427T150123Z 的 5/5 场景约定）
 *   2. session marker 文件：block 时写，60s 内再次进入 main → 放行并清
 *      （兜底防 stop_hook_active 字段缺失；60s 窗口避免跨用户轮次污染）
 *
 * 任何内部错误（JSON 解析失败、读不到文本）→ 静默放行，绝不卡死会话。
 *
 * Hook 输出：
 *   - block: stdout = {"decision":"block","reason":"..."}  （Claude 收到 reason 继续生成）
 *   - 放行:   exit 0 无 stdout
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'conclusion-first-gate');
const MARKER_TTL_MS = 60 * 1000; // 60 秒窗口，防跨用户轮次污染

// 过程叙述开头模式（保守，只拦明显的过程前置）。
// 与 conclusion-first.md 的「禁止的开头」列表保持一致。
const PROCESS_NARRATIVE_RE = /^(我先|让我先|让我|正在|好的[,，]|收到[,，]|首先[,，]?我|下面我|接下来我|我来|我将|我会先)/;

// 白名单前缀
const EXEC_COMPLETE_PREFIX = '## 执行完成';
const CONCLUSION_PREFIX = '结论';

const SHORT_RESPONSE_THRESHOLD = 100;

// 首段的内部标识：提交哈希（7 位以上、同时含数字和字母）、SC 编号、key=、反引号里的文件路径。
// PR / issue 号（#1945）不算：用户靠它点链接。
const JARGON_PATTERNS = [
  ['提交哈希', /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g],
  ['SC 编号', /\bSC\d+\b/g],
  ['key=', /\bkey=/g],
  ['文件路径', /`[^`\s]*(?:\/[^`\s]*|\.(?:mjs|cjs|js|ts|tsx|md|json|sh|py|ya?ml))`/g],
];
const JARGON_LIMIT = 2;

/** 回复的第一段（第一个空行之前，跳过开头的代码块和 cindy-ui 块）。 */
function extractFirstParagraph(text) {
  const out = [];
  let inFence = false;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { if (out.length) break; inFence = !inFence; continue; }
    if (inFence) continue;
    if (line.trim() === '') { if (out.length) break; continue; }
    out.push(line);
  }
  return out.join('\n');
}

/** 首段里的内部标识清单，[{kind, text}]。 */
function findJargon(paragraph) {
  const hits = [];
  for (const [kind, re] of JARGON_PATTERNS) {
    for (const m of String(paragraph).matchAll(re)) hits.push({ kind, text: m[0] });
  }
  return hits;
} // 去空白后字数 < 100 视为短回复（大概率就是结论）

const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024; // 读 transcript 尾部 2MB 足够找最后一条 assistant

/**
 * 读 transcript 文件尾部（最多 MAX_TRANSCRIPT_BYTES 字节）。
 * 复用 execution-result-gate.js 的 readTranscriptTail 模式：不全量读大文件。
 */
function readTranscriptTail(transcriptPath) {
  try {
    const stat = fs.statSync(transcriptPath);
    const fd = fs.openSync(transcriptPath, 'r');
    const len = Math.min(stat.size, MAX_TRANSCRIPT_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, stat.size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

/**
 * 从 transcript 尾部文本里提取【最后一条 assistant 消息的文本】（本轮最终回复）。
 * JSONL 每行一个 JSON 对象；从尾部往前找最后一个 role==assistant 的行，
 * 拼接其 message.content 里的 text block（content 可能是 string 或 block 数组）。
 * 若该 assistant 行无 text block（纯 tool_use，如 AskUserQuestion），继续往前找上一个 assistant 行。
 * 真实 transcript 格式（2026-07-08 探查）：
 *   {"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"..."},{"type":"tool_use",...}]}}
 */
function extractLastAssistantText(transcriptText) {
  if (!transcriptText) return '';
  const lines = transcriptText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const msg = d && d.message;
    if (!msg || typeof msg !== 'object') continue;
    const isAssistant = msg.role === 'assistant' || d.type === 'assistant';
    if (!isAssistant) continue;
    const c = msg.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      const texts = c
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text);
      if (texts.length > 0) return texts.join('\n');
      // 该 assistant 行无 text block（纯 tool_use），继续往前找上一个 assistant 行
      continue;
    }
    return '';
  }
  return '';
}

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function markerPath(sessionId) {
  return path.join(STATE_DIR, `block-${sessionId}.json`);
}

function markerRecent(sessionId) {
  try {
    const data = JSON.parse(fs.readFileSync(markerPath(sessionId), 'utf8'));
    const ts = Date.parse(data.ts);
    if (!Number.isFinite(ts)) return false;
    return (Date.now() - ts) < MARKER_TTL_MS;
  } catch { return false; }
}

function writeMarker(sessionId) {
  try {
    atomicWrite(markerPath(sessionId), { ts: new Date().toISOString(), session_id: sessionId });
  } catch { /* marker 失败不影响主逻辑 */ }
}

function clearMarker(sessionId) {
  try { fs.unlinkSync(markerPath(sessionId)); } catch { /* already gone */ }
}

/**
 * 取回复第一个非空行，去掉行首 markdown 列表/引用标记（>*-+）和空白。
 * 只看首行足够判断"开头是否过程叙述"；不去掉 #（标题行由白名单处理）。
 */
function extractFirstLine(text) {
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    if (line.trim() === '') continue;
    return line.replace(/^[\s>*+-]+/, '').trim();
  }
  return '';
}

let raw = '';
if (require.main === module) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    try { main(); } catch (err) {
      process.stderr.write(`[ConclusionFirstGate] error: ${err.message}\n`);
    }
  });
}

module.exports = { extractFirstParagraph, findJargon, JARGON_LIMIT };

function main() {
  let payload;
  try { payload = JSON.parse(raw); } catch { return; } // 非 JSON → 静默放行

  const sessionId = (payload.session_id || payload.sessionId || process.env.CLAUDE_SESSION_ID || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  // ── 防死循环 1: stop_hook_active=true → 放行 ──────────────────────────────
  // Claude Code 在 hook block 后的重写 stop 会带 stop_hook_active=true。
  if (payload.stop_hook_active === true) {
    clearMarker(sessionId);
    return;
  }

  // ── 防死循环 2: marker 存在且在 TTL 内 → 放行（双保险）──────────────────────
  if (markerRecent(sessionId)) {
    clearMarker(sessionId);
    process.stderr.write(`[ConclusionFirstGate] recent block marker hit — skipping (anti-loop)\n`);
    return;
  }

  // 优先用 payload 自带字段（测试 payload / 个别版本可能带）；为空则从 transcript 兜底。
  // Claude Code 真实 Stop payload 只有 session_id/transcript_path/stop_hook_active/hook_event_name，
  // 没有 assistant_response —— 必须从 transcript 取本轮最后一条 assistant 文本，否则闸门空壳。
  let response = payload.assistant_response || payload.response || '';
  if (!response || !response.trim()) {
    const workspaceSlug = '-Users-praise-AI-Agent-Claude';
    const homeProjSlug = '-Users-praise';
    const transcriptPath = payload.transcript_path
      || (fs.existsSync(path.join(HOME, '.claude', 'projects', workspaceSlug, `${sessionId}.jsonl`))
          ? path.join(HOME, '.claude', 'projects', workspaceSlug, `${sessionId}.jsonl`)
          : path.join(HOME, '.claude', 'projects', homeProjSlug, `${sessionId}.jsonl`));
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      response = extractLastAssistantText(readTranscriptTail(transcriptPath));
    }
  }
  if (!response || !response.trim()) return; // 无 assistant 文本 → 放行

  // ── 白名单: 短回复（去空白后字数 < 100）→ 放行 ────────────────────────────
  const charCount = response.replace(/\s/g, '').length;
  if (charCount < SHORT_RESPONSE_THRESHOLD) return;

  const firstLine = extractFirstLine(response);
  if (!firstLine) return; // 取不到首行 → 放行

  // ── 白名单: 以 ## 执行完成 开头 → 放行（由 execution-contract 规则管辖）──────
  if (firstLine.startsWith(EXEC_COMPLETE_PREFIX)) return;

  // ── 白名单: 首行以「结论」开头 → 放行（显式结论标记）────────────────────────
  if (firstLine.startsWith(CONCLUSION_PREFIX)) return;

  // ── 检测过程叙述开头 → block ────────────────────────────────────────────────
  if (PROCESS_NARRATIVE_RE.test(firstLine)) {
    const reason = '首段必须是结论。请重写回复：第一段 1-3 句直接给结论（结果/是否完成/需要什么决策），过程细节放后面。';
    writeMarker(sessionId);
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
    process.stderr.write(`[ConclusionFirstGate] BLOCKED session ${sessionId} — process-narrative opening: "${firstLine.slice(0, 40)}"\n`);
    return;
  }

  // ── 首段堆内部标识 → block ──────────────────────────────────────────────────
  const jargon = findJargon(extractFirstParagraph(response));
  if (jargon.length >= JARGON_LIMIT) {
    const shown = jargon.slice(0, 4).map((j) => `${j.kind}「${j.text}」`).join('、');
    const reason = `首段要说人话：用用户能懂的话写做完了什么、现在能不能用、要用户做什么。首段出现了 ${jargon.length} 个内部标识（${shown}），把它们移到后文或末尾。`;
    writeMarker(sessionId);
    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
    process.stderr.write(`[ConclusionFirstGate] BLOCKED session ${sessionId} — jargon in first paragraph: ${jargon.length}\n`);
  }
}
