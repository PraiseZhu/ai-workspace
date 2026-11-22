'use strict';

// PostToolUse hook on Edit|Write|MultiEdit|Bash
// Tracks sensitive file hash changes for the /review chain verification gate.
// On first run per session: records baseline hashes.
// On subsequent runs: compares current hashes to baseline, writes touched marker if changed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'review-chain-verify');
const BASELINE_DIR = path.join(STATE_DIR, 'baseline');
const TOUCHED_DIR = path.join(STATE_DIR, 'touched');

const SENSITIVE_PATHS = [
  path.join(HOME, '.claude', 'handoff', 'bin', 'codex-watch'),
  path.join(HOME, '.claude', 'scripts', 'review-result-writer.sh'),
  path.join(HOME, '.claude', 'commands', 'review.md'),
  path.join(HOME, '.claude', 'settings.json'),
  path.join(HOME, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Claude Code', 'settings.json'),
  path.join(HOME, '.claude', 'scripts', 'review-chain-verify.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-touch-marker.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-verify-gate.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-stop-marker.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-chain-session-init.js'),

  path.join(HOME, '.claude', 'templates', 'execution-result-template.md'),
  path.join(HOME, '.claude', 'scripts', 'lib', 'execution-result-validate.js'),
  path.join(HOME, '.claude', 'scripts', 'lib', 'execution-result-mutation.js'),
  path.join(HOME, '.claude', 'scripts', 'execution-result-verify.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'execution-result-gate.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'execution-result-guard.js'),
  path.join(HOME, '.claude', 'commands', 'multi-execute.md'),
];

function sha256(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return 'MISSING';
  }
}

function collectHashes() {
  const hashes = {};
  for (const p of SENSITIVE_PATHS) { hashes[p] = sha256(p); }
  return hashes;
}

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewChainTouch] ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  // Ignore the verifier itself: `node ... review-chain-verify.js --write-marker ...`.
  // Otherwise the verifier writes a PASS marker AND simultaneously refreshes the
  // touched marker, leaving the gate unsatisfiable on the next Stop.
  const _toolName = input.tool_name || '';
  const _toolInput = input.tool_input || {};
  if (_toolName === 'Bash') {
    const _cmd = typeof _toolInput.command === 'string' ? _toolInput.command : '';
    if (_cmd.includes('review-chain-verify.js') && _cmd.includes('--write-marker')) {
      return;
    }
  }

  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'unknown';
  const baselinePath = path.join(BASELINE_DIR, `${sessionId}.json`);
  const touchedPath = path.join(TOUCHED_DIR, `${sessionId}.json`);

  const currentHashes = collectHashes();

  // Baseline should be seeded by SessionStart hook before any tool fires.
  // If it's missing here, SessionStart didn't run — defensive fallback:
  // write baseline AND a touched marker that flags every sensitive path,
  // forcing a verifier run before completion. This guarantees the gate
  // catches a first-tool-call mutation even if SessionStart was skipped.
  let baseline;
  let defensiveFallback = false;
  if (!fs.existsSync(baselinePath)) {
    atomicWrite(baselinePath, {
      schema_version: 1,
      session_id: sessionId,
      created_at: new Date().toISOString(),
      source: 'PostToolUse-fallback',
      baseline_hashes: currentHashes,
    });
    defensiveFallback = true;
    baseline = { baseline_hashes: currentHashes };
    process.stderr.write(`[ReviewChainTouch] Baseline missing — defensive fallback (forcing touched marker) for session ${sessionId}\n`);
  } else {
    try { baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); } catch { return; }
  }

  const baselineHashes = baseline.baseline_hashes || {};
  const changedPaths = [];
  if (defensiveFallback) {
    // Cannot trust baseline (it's "now" not "before"). Flag every sensitive path
    // so the gate forces a verify before this session can complete.
    for (const p of SENSITIVE_PATHS) { changedPaths.push(p); }
  } else {
    for (const p of SENSITIVE_PATHS) {
      if (currentHashes[p] !== (baselineHashes[p] || 'MISSING')) {
        changedPaths.push(p);
      }
    }
  }

  if (changedPaths.length === 0) return;

  // Extract trigger evidence from tool input
  const toolInput = input.tool_input || {};
  const toolName = input.tool_name || '';
  let triggerEvidence = `${toolName} call`;
  if (toolName === 'Bash') {
    triggerEvidence = `Bash: ${(toolInput.command || '').slice(0, 150)}`;
  } else if (toolInput.file_path) {
    triggerEvidence = `${toolName}: ${toolInput.file_path}`;
  }

  atomicWrite(touchedPath, {
    schema_version: 1,
    session_id: sessionId,
    touched_at: new Date().toISOString(),
    baseline_hashes: baselineHashes,
    current_hashes: currentHashes,
    changed_paths: changedPaths,
    trigger_evidence: triggerEvidence,
  });

  process.stderr.write(`[ReviewChainTouch] Sensitive files changed (${changedPaths.length}): ${changedPaths.map(p => path.basename(p)).join(', ')}\n`);
}
