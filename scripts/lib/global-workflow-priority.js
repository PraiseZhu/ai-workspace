'use strict';

/**
 * Global Workflow Priority
 *
 * Tracks active workday (SOD/EOD) sessions so that execution-result-guard
 * can bypass its mutation block when Claude is executing the 开工/收工 workflow.
 * Also provides helpers for the commit recovery flow.
 *
 * State dir: ~/.claude/state/global-workflow-priority/
 * Marker file: <sessionId>.json  { session_id, workflow, started_at, expires_at, prompt_head }
 * TTL: 90 minutes
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'global-workflow-priority');
const EXEC_GATE_DIR = path.join(HOME, '.claude', 'state', 'execution-result-gate');

const TTL_MS = 90 * 60 * 1000; // 90 minutes

// ─── Trigger detection ────────────────────────────────────────────────────────

// SOD: must start prompt
const SOD_PATTERNS = [
  /^开工/,
  /^上班/,
  /^SOD\b/i,
  /^start of day\b/i,
  /^今天做什么/,
  /^继续昨天的/,
  /^早上好/,
];

// EOD: must start prompt; '收' alone must NOT match (it's inbox)
const EOD_PATTERNS = [
  /^收工/,
  /^下班/,
  /^EOD\b/i,
  /^end of day\b/i,
  /^打烊/,
];

// Commit: anywhere in the prompt is acceptable
const COMMIT_PATTERNS = [
  /提交代码/,
  /提交项目/,
  /提交所有项目/,
  /\bcommit\b/i,
  /\bgit commit\b/i,
];

/**
 * Detects which global workflow (if any) the prompt triggers.
 * Returns 'workday-sod' | 'workday-eod' | 'commit' | null
 */
function detectWorkflow(prompt) {
  if (!prompt || typeof prompt !== 'string') return null;
  const trimmed = prompt.trim();

  for (const re of SOD_PATTERNS) {
    if (re.test(trimmed)) return 'workday-sod';
  }
  for (const re of EOD_PATTERNS) {
    if (re.test(trimmed)) return 'workday-eod';
  }
  for (const re of COMMIT_PATTERNS) {
    if (re.test(trimmed)) return 'commit';
  }
  return null;
}

// ─── Workday marker (SOD/EOD) ─────────────────────────────────────────────────

function _markerPath(sessionId) {
  return path.join(STATE_DIR, `${sessionId}.json`);
}

function _ensureStateDir() {
  if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
}

/**
 * Writes a workday marker for sessionId.
 * Overwrites any existing marker for this session.
 */
function writeWorkdayMarker(sessionId, workflow, promptHead) {
  _ensureStateDir();
  const now = Date.now();
  const data = {
    session_id: sessionId,
    workflow,
    started_at: new Date(now).toISOString(),
    expires_at: new Date(now + TTL_MS).toISOString(),
    prompt_head: (promptHead || '').slice(0, 200),
  };
  const file = _markerPath(sessionId);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/**
 * Reads the workday marker for sessionId.
 * Returns { active: true|false, workflow?, expires_at? } or { active: false } if absent/expired.
 */
function readWorkdayMarker(sessionId) {
  const file = _markerPath(sessionId);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (new Date(data.expires_at).getTime() < Date.now()) {
      // Expired — clean up silently
      try { fs.unlinkSync(file); } catch (_) {}
      return { active: false };
    }
    return { active: true, workflow: data.workflow, expires_at: data.expires_at, data };
  } catch (_) {
    return { active: false };
  }
}

/**
 * Clears the workday marker for sessionId.
 */
function clearWorkdayMarker(sessionId, reason) {
  const file = _markerPath(sessionId);
  try { fs.unlinkSync(file); } catch (_) {}
}

/**
 * Scans STATE_DIR and purges expired markers, returning count removed.
 */
function purgeExpiredWorkdayMarkers() {
  if (!fs.existsSync(STATE_DIR)) return 0;
  let removed = 0;
  const now = Date.now();
  for (const f of fs.readdirSync(STATE_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const raw = fs.readFileSync(path.join(STATE_DIR, f), 'utf8');
      const data = JSON.parse(raw);
      if (new Date(data.expires_at).getTime() < now) {
        fs.unlinkSync(path.join(STATE_DIR, f));
        removed++;
      }
    } catch (_) {}
  }
  return removed;
}

// ─── Execution stop marker helpers ────────────────────────────────────────────

/**
 * Returns array of session IDs that currently have an active execution stop marker.
 */
function listActiveExecutionStops() {
  if (!fs.existsSync(EXEC_GATE_DIR)) return [];
  return fs.readdirSync(EXEC_GATE_DIR)
    .filter(f => f.startsWith('stop-') && f.endsWith('.json'))
    .map(f => f.slice('stop-'.length, -'.json'.length));
}

/**
 * Returns true if the given sessionId (or ANY session if omitted) has an active stop marker.
 */
function hasActiveExecutionStop(sessionId) {
  if (!fs.existsSync(EXEC_GATE_DIR)) return false;
  if (sessionId) {
    return fs.existsSync(path.join(EXEC_GATE_DIR, `stop-${sessionId}.json`));
  }
  return fs.readdirSync(EXEC_GATE_DIR).some(f => f.startsWith('stop-') && f.endsWith('.json'));
}

// ─── Commit recovery ──────────────────────────────────────────────────────────

/**
 * Returns true when the Bash command looks like a workday or commit invocation.
 * Used by the guard to decide whether to inject recovery instead of blocking.
 */
function isCommitCommand(command) {
  if (!command) return false;
  for (const re of COMMIT_PATTERNS) {
    if (re.test(command)) return true;
  }
  return false;
}

/**
 * Builds the no-tool unlock instruction injected as additionalContext when:
 * - User typed 开工/收工/commit
 * - An active execution stop marker exists
 *
 * Claude must first output the valid template (no tool calls), then the gate
 * will clear the stop marker at Stop time, unblocking subsequent tool calls.
 */
function buildNoToolUnlockInstruction(missingFields) {
  const missing = missingFields && missingFields.length
    ? missingFields.join(', ')
    : '## 执行完成 模板';
  return [
    '⚠️ [WorkflowPriority] 检测到活跃的 execution-result stop marker。',
    '当前会话有未完成的 ## 执行完成 模板要求，阻止了工具调用。',
    '',
    `缺失字段：${missing}`,
    '',
    '**立即执行（不调用任何工具）**：',
    '在本条回复中直接输出完整的 ## 执行完成 模板（含所有必填字段和 markdown 表格），',
    '不要在输出模板前调用任何工具。',
    'gate 会在本轮 Stop 时检测到模板并清除 stop marker，下一轮工具调用即可恢复。',
    '',
    '模板输出完成后，直接继续执行原始请求（开工/收工/提交代码）的相关步骤。',
  ].join('\n');
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  detectWorkflow,
  writeWorkdayMarker,
  readWorkdayMarker,
  clearWorkdayMarker,
  purgeExpiredWorkdayMarkers,
  listActiveExecutionStops,
  hasActiveExecutionStop,
  isCommitCommand,
  buildNoToolUnlockInstruction,
  STATE_DIR,
  EXEC_GATE_DIR,
  TTL_MS,
};
