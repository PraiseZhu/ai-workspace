'use strict';

/**
 * Stop hook: review-writer-required-gate.js
 *
 * Fires when Claude stops responding. Checks whether a /review intent marker
 * was set for this session (by review-intent-marker.js) and whether it was
 * consumed (marker status updated to "writer_called" by review-result-writer.sh).
 *
 * If the intent was NOT consumed (status === "intent"), Claude stopped after a
 * /review prompt without calling review-result-writer.sh — the writer was bypassed.
 *
 * Writes plain text to stdout (user-facing feedback, same pattern as
 * execution-result-gate.js). Writes audit record for debugging.
 *
 * Does NOT block tool calls (no hookSpecificOutput deny) — only provides
 * corrective feedback so Claude self-corrects on the next attempt.
 *
 * Debounce: MAX_BLOCKS_PER_SESSION prevents repeated identical messages.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const MARKER_DIR = path.join(HOME, '.claude', 'state', 'review-writer-required');
const AUDIT_DIR = path.join(MARKER_DIR, 'audit');
const MAX_BLOCKS_PER_SESSION = 2;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewWriterGate] error: ${err.message}\n`);
  }
});

function markerPath(sessionId) {
  return path.join(MARKER_DIR, `${sessionId}.json`);
}

function auditPath(sessionId) {
  return path.join(AUDIT_DIR, `${sessionId}.json`);
}

function readMarker(sessionId) {
  try {
    const content = fs.readFileSync(markerPath(sessionId), 'utf8');
    return JSON.parse(content);
  } catch { return null; }
}

function writeMarker(sessionId, updates) {
  const p = markerPath(sessionId);
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { }
  const updated = Object.assign({}, existing, updates);
  const tmpPath = p + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2));
  fs.renameSync(tmpPath, p);
}

function blockCount(auditFile) {
  try {
    const data = JSON.parse(fs.readFileSync(auditFile, 'utf8'));
    return Array.isArray(data.blocks) ? data.blocks.length : 0;
  } catch { return 0; }
}

function appendAuditBlock(sessionId, reason) {
  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  const auditFile = auditPath(sessionId);
  let data = { session_id: sessionId, blocks: [] };
  try { data = JSON.parse(fs.readFileSync(auditFile, 'utf8')); } catch { }
  if (!Array.isArray(data.blocks)) data.blocks = [];
  data.blocks.push({ timestamp: new Date().toISOString(), reason });
  fs.writeFileSync(auditFile, JSON.stringify(data, null, 2));
  return data.blocks.length;
}

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const sessionId = (input.session_id || input.sessionId || process.env.CLAUDE_SESSION_ID || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  const marker = readMarker(sessionId);

  // No intent marker → /review was not called this turn, nothing to check
  if (!marker) return;

  if (marker.status === 'writer_called') {
    // Writer was called successfully → consume marker, silent release
    writeMarker(sessionId, { status: 'consumed', consumed_at: new Date().toISOString() });
    process.stderr.write(`[ReviewWriterGate] marker consumed (writer_called) for session ${sessionId}\n`);
    return;
  }

  if (marker.status === 'consumed') {
    // Already consumed in a previous stop cycle
    process.stderr.write(`[ReviewWriterGate] marker already consumed for session ${sessionId}\n`);
    return;
  }

  // status === 'intent' → writer was NOT called after /review
  const auditFile = auditPath(sessionId);
  const count = blockCount(auditFile);
  if (count >= MAX_BLOCKS_PER_SESSION) {
    process.stderr.write(`[ReviewWriterGate] max blocks reached (${count}) for session ${sessionId}, skipping\n`);
    return;
  }

  appendAuditBlock(sessionId, `writer_bypassed after prompt: ${marker.prompt_head}`);

  // Plain text to stdout — Claude sees this as corrective feedback
  process.stdout.write(
    `\n[ReviewWriterGate] ⚠️ /review 命令已触发但 review-result-writer.sh 未被调用。\n` +
    `Claude 必须完成 /review 流程的 Step 4，通过脚本发送 capsule 并取回结果，然后才能停止。\n` +
    `禁止直接输出 "Watch 显示 STOPPED"/"Codex 返回..." 等自然语言 verdict。\n` +
    `请调用：\n` +
    `  bash ~/.claude/scripts/review-result-writer.sh \\\n` +
    `    --capsule-file <capsule文件路径> \\\n` +
    `    --baseline-key <baseline_key> \\\n` +
    `    --review-kind <plan|code> \\\n` +
    `    --cwd "$PWD" \\\n` +
    `    --no-stop-marker\n`
  );
}
