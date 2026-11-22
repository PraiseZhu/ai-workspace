'use strict';

/**
 * Stop hook: execution-result-gate.js
 *
 * Fires when Claude stops generating a response.
 *
 * Global Workflow Bypass: if the session has an active workday marker (SOD/EOD),
 * this gate skips writing a stop marker even when mutations exist without a template.
 * The workday workflow is exempt from the Execution Complete contract.
 * Security guards (secret detection, review-chain) are separate hooks and are NOT bypassed.
 *
 * If the current response has mutations but no valid Execution Complete:
 *   → Write an execution-stop marker file (unless workday bypass is active)
 *   → Write a short field-name hint to stdout (asks Claude to add the template)
 *
 * If the current response has a valid Execution Complete:
 *   → Clear the execution-stop marker (allows subsequent turns to use tools)
 *
 * If the current response contains ## 开工简报 or ## 收工报告:
 *   → Clear the workday priority marker (workday workflow has completed)
 *
 * The PreToolUse hook (execution-result-guard.js) reads the marker and blocks
 * all mutation tools until the marker is cleared by this hook.
 *
 * Debounce: MAX_BLOCKS_PER_SESSION prevents infinite loops.
 * Block output (stdout): field names only — NO commands, paths, or "Run:" hints.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { validateText } = require('../lib/execution-result-validate');
const { hasCodeTaskSinceLastComplete } = require('../lib/execution-result-mutation');
const { readWorkdayMarker, clearWorkdayMarker } = require('../lib/global-workflow-priority');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'execution-result-gate');
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_BLOCKS_PER_SESSION = 3;

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

function auditPath(sessionId) {
  return path.join(STATE_DIR, `audit-${sessionId}.json`);
}

function stopMarkerPath(sessionId) {
  return path.join(STATE_DIR, `stop-${sessionId}.json`);
}

function readAudit(sessionId) {
  try { return JSON.parse(fs.readFileSync(auditPath(sessionId), 'utf8')); } catch { return { block_count: 0 }; }
}

function writeAudit(sessionId, data) {
  atomicWrite(auditPath(sessionId), data);
}

function writeStopMarker(sessionId, missing) {
  atomicWrite(stopMarkerPath(sessionId), {
    session_id: sessionId,
    blocked_at: new Date().toISOString(),
    missing,
  });
}

function clearStopMarker(sessionId) {
  try { fs.unlinkSync(stopMarkerPath(sessionId)); } catch { /* already gone */ }
}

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


let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ExecResultGate] error: ${err.message}\n`);
  }
});

function main() {
  let payload;
  try { payload = JSON.parse(raw); } catch { return; }

  const sessionId = (payload.session_id || payload.sessionId || process.env.CLAUDE_SESSION_ID || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  const currentResponse = payload.assistant_response || payload.response || '';

  // ── Workday completion signal ──────────────────────────────────────────────
  // If the current response is a 开工简报 or 收工报告, clear the workday marker.
  if (
    currentResponse.includes('## 开工简报') ||
    currentResponse.includes('## 收工报告')
  ) {
    clearWorkdayMarker(sessionId, 'workday_response_detected');
    process.stderr.write(`[ExecResultGate] workday response detected — workday marker cleared, skipping mutation gate\n`);
    return; // workday workflow complete — exempt from Execution Complete contract
  }

  // ── Workday bypass check ────────────────────────────────────────────────────
  // SOD/EOD sessions are exempt from the Execution Complete contract.
  // The guard and gate both read the same workday marker.
  const workday = readWorkdayMarker(sessionId);
  if (workday.active) {
    process.stderr.write(
      `[ExecResultGate] workday bypass active (${workday.workflow}) — skipping gate\n`
    );
    return;
  }

  // Fast path: response has 执行完成 → validate and manage marker
  if (currentResponse.includes('## 执行完成')) {
    const { missing } = validateText(currentResponse);
    if (missing.length === 0) {
      // Valid — clear any existing stop marker
      clearStopMarker(sessionId);
      writeAudit(sessionId, { ...readAudit(sessionId), last_status: 'PASS', last_ts: new Date().toISOString() });
      return;
    }
    // Template present but incomplete — block
    const audit = readAudit(sessionId);
    if ((audit.block_count || 0) >= MAX_BLOCKS_PER_SESSION) {
      process.stderr.write(`[ExecResultGate] session ${sessionId} hit block limit — skipping\n`);
      return;
    }
    const reason = `执行完成 模板缺少字段: ${missing.join('; ')}`;
    process.stdout.write(reason + '\n');
    writeStopMarker(sessionId, missing);
    audit.block_count = (audit.block_count || 0) + 1;
    writeAudit(sessionId, { ...audit, last_status: 'FAIL', last_missing: missing, last_ts: new Date().toISOString() });
    process.stderr.write(`[ExecResultGate] BLOCKED session ${sessionId} (${audit.block_count}/${MAX_BLOCKS_PER_SESSION}) — incomplete template\n`);
    return;
  }

  // No Execution Complete in current response — check transcript for a CODE TASK.
  // Only code-execution tasks (source/build file edits, or install/migration/
  // deploy ops) require the template; doc/plan/config/memory/Q&A/test/build do not.
  // Prefer Claude Code's provided path; fallback checks the new AI-Agent workspace slug first.
  const workspaceSlug = '-Users-praise-AI-Agent-Claude';
  const homeProjSlug = '-Users-praise';
  const transcriptPath = payload.transcript_path
    || (fs.existsSync(path.join(HOME, '.claude', 'projects', workspaceSlug, `${sessionId}.jsonl`))
        ? path.join(HOME, '.claude', 'projects', workspaceSlug, `${sessionId}.jsonl`)
        : path.join(HOME, '.claude', 'projects', homeProjSlug, `${sessionId}.jsonl`));

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    process.stderr.write(`[ExecResultGate] no transcript at ${transcriptPath} — skipping gate\n`);
    return;
  }

  const transcriptText = readTranscriptTail(transcriptPath);
  if (!transcriptText) {
    process.stderr.write(`[ExecResultGate] empty transcript — skipping gate\n`);
    return;
  }

  if (!hasCodeTaskSinceLastComplete(transcriptText)) {
    // Not a code task (or no mutations) — clear any stale marker, no template needed
    clearStopMarker(sessionId);
    return;
  }

  // Code-execution task detected, no template — block
  const audit = readAudit(sessionId);
  if ((audit.block_count || 0) >= MAX_BLOCKS_PER_SESSION) {
    process.stderr.write(`[ExecResultGate] session ${sessionId} hit block limit — skipping\n`);
    return;
  }

  const missing = ['## 执行完成 章节'];
  const reason = '本轮是代码执行任务（改了源码/构建文件，或跑了依赖安装/数据库迁移/部署），需要补齐 ## 执行完成 模板（含 成功标准验收、变更摘要、执行命令、运行时/持久状态、未执行/延期、代码审查移交、残余风险）';
  process.stdout.write(reason + '\n');
  writeStopMarker(sessionId, missing);
  audit.block_count = (audit.block_count || 0) + 1;
  writeAudit(sessionId, { ...audit, last_status: 'FAIL', last_missing: missing, last_ts: new Date().toISOString() });
  process.stderr.write(`[ExecResultGate] BLOCKED session ${sessionId} (${audit.block_count}/${MAX_BLOCKS_PER_SESSION}) — mutations without template\n`);
}
