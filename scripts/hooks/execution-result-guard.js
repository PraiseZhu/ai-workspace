'use strict';

/**
 * PreToolUse hook: execution-result-guard.js
 *
 * Blocks all mutation tools (Edit, Write, MultiEdit, NotebookEdit, Bash writes)
 * when an execution-stop marker exists for this session.
 *
 * Global Workflow Bypass: 开工/收工 (SOD/EOD) sessions write a workday priority
 * marker (via user-prompt-workflow-priority.js). When that marker is active,
 * this guard allows mutations unconditionally so the workday workflow can run.
 * Security guards (secret detection, config protection, review-chain) are NOT
 * bypassed — they run as separate hooks and are not controlled by this guard.
 *
 * Self-healing: reads the transcript tail before blocking. If a valid
 * ## Execution Complete template is already present in the transcript,
 * the marker is cleared and the tool call is allowed.
 *
 * The marker is written by execution-result-gate.js (Stop hook) when
 * a turn has mutations but no valid Execution Complete template.
 * The marker is cleared by execution-result-gate.js when a valid
 * template is detected in a subsequent response.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { validateText } = require('../lib/execution-result-validate');
const { isMutationTool } = require('../lib/execution-result-mutation');
const { readWorkdayMarker } = require('../lib/global-workflow-priority');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'execution-result-gate');
const MAX_TRANSCRIPT_BYTES = 512 * 1024; // 512KB for self-healing check

function stopMarkerPath(sessionId) {
  return path.join(STATE_DIR, `stop-${sessionId}.json`);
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

function hasValidTemplateInTranscript(sessionId, transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
  const text = readTranscriptTail(transcriptPath);
  if (!text.includes('## 执行完成')) return false;
  // Check the LAST occurrence — it should be valid
  const lastIdx = text.lastIndexOf('## 执行完成');
  const slice = text.slice(lastIdx);
  const { missing } = validateText(slice);
  return missing.length === 0;
}


let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ExecResultGuard] error: ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const sessionId = (input.session_id || input.sessionId || process.env.CLAUDE_SESSION_ID || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  const markerPath = stopMarkerPath(sessionId);
  if (!fs.existsSync(markerPath)) return;

  // ── Global Workflow Priority bypass ──────────────────────────────────────
  // If this session has an active workday marker (SOD/EOD), allow all mutations.
  // The workday workflow writes this marker before executing; it expires in 90 min.
  const workday = readWorkdayMarker(sessionId);
  if (workday.active) {
    process.stderr.write(
      `[ExecResultGuard] workday bypass active (${workday.workflow}) — allowing tool\n`
    );
    return;
  }

  // Determine if this tool call is a mutation
  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};

  // Escape hatch: allow Bash commands that ONLY clean up this session's stop marker.
  // Must be exactly `rm [-f] <markerPath>` — no extra operands, no shell separators.
  if (toolName === 'Bash' && toolInput.command) {
    const cmd = toolInput.command.trim();
    const markerFile = stopMarkerPath(sessionId);
    const escaped = markerFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactRm = new RegExp(`^rm\\s+(-f\\s+)?${escaped}\\s*$`);
    if (exactRm.test(cmd)) {
      process.stderr.write(`[ExecResultGuard] allowing cleanup of own stop marker\n`);
      return;
    }
  }

  const isMutation = isMutationTool(toolName, toolInput);

  if (!isMutation) return;

  // Self-healing: check if a valid template has since appeared in the transcript.
  // Prefer the path Claude Code provides via input.transcript_path.
  // Fallback checks both the new AI-Agent workspace slug and the bare home slug.
  const workspaceSlug = '-Users-praise-AI-Agent-Claude';
  const homeProjSlug = '-Users-praise';
  const transcriptPath = input.transcript_path
    || (fs.existsSync(path.join(HOME, '.claude', 'projects', workspaceSlug, `${sessionId}.jsonl`))
        ? path.join(HOME, '.claude', 'projects', workspaceSlug, `${sessionId}.jsonl`)
        : path.join(HOME, '.claude', 'projects', homeProjSlug, `${sessionId}.jsonl`));

  if (hasValidTemplateInTranscript(sessionId, transcriptPath)) {
    clearStopMarker(sessionId);
    process.stderr.write(`[ExecResultGuard] valid template found in transcript — marker cleared, allowing tool\n`);
    return;
  }

  // Read missing fields from marker for a helpful reason
  let marker = {};
  try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { /* use defaults */ }
  const missingFields = (marker.missing || ['## 执行完成 章节']).join('; ');

  process.stderr.write(`[ExecResultGuard] blocking ${toolName} — execution-stop marker active (missing: ${missingFields})\n`);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[ExecResultGuard] 本轮有文件改动但缺少合格的 ## 执行完成 模板。缺失: ${missingFields}。请先在当前回复末尾补齐模板，再继续使用工具。`,
    },
  }));
}
