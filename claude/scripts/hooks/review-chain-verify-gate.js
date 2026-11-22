'use strict';

// Stop hook for /review chain verification gate.
//
// IMPORTANT: This hook MUST NEVER write JSON to stdout.
// Writing decision/block/continue/Run feedback turns Stop into a feedback loop:
// Stop -> Claude reads feedback -> Claude executes verifier -> verifier mutates
// state -> Stop fires again. We saw this exact loop in sessions
// 40a98969-... and 9adefb63-... .
//
// Responsibilities now:
//   1. Detect "sensitive files touched but no PASS marker matches" condition.
//   2. Persist a NEEDS_MANUAL_VERIFY audit record under
//      ~/.claude/state/review-chain-verify/audit/<session_id>.json
//   3. Emit a short, NON-EXECUTABLE stderr hint (no `Run:`, no command lines,
//      no path to review-chain-verify.js, no --write-marker token).
//
// Mutation blocking after /review is handled by review-stop-marker.js +
// review-stop-guard.js, which use a separate marker channel.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.claude', 'state', 'review-chain-verify');
const TOUCHED_DIR = path.join(STATE_DIR, 'touched');
const PASS_DIR = path.join(STATE_DIR, 'pass');
const AUDIT_DIR = path.join(STATE_DIR, 'audit');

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

  // Writer-required gate additions
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-intent-marker.js'),
  path.join(HOME, '.claude', 'scripts', 'hooks', 'review-writer-required-gate.js'),
];

function sha256(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return 'MISSING';
  }
}

function collectCurrentHashes() {
  const h = {};
  for (const p of SENSITIVE_PATHS) { h[p] = sha256(p); }
  return h;
}

function findValidPassMarker(currentHashes) {
  if (!fs.existsSync(PASS_DIR)) return null;
  const files = fs.readdirSync(PASS_DIR).filter(f => f.endsWith('.json'));

  for (const f of files) {
    let pass;
    try { pass = JSON.parse(fs.readFileSync(path.join(PASS_DIR, f), 'utf8')); } catch { continue; }
    if (pass.status !== 'PASS') continue;
    if (pass.profile !== 'required') continue;

    const passHashes = pass.file_hashes || {};
    let allMatch = true;
    for (const p of SENSITIVE_PATHS) {
      if (passHashes[p] !== currentHashes[p]) { allMatch = false; break; }
    }
    if (!allMatch) continue;

    const failed = (pass.checks || []).filter(c => c.status === 'FAIL');
    if (failed.length > 0) continue;

    return pass;
  }
  return null;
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
    // stderr only — never stdout, even on error
    process.stderr.write(`[ReviewChainGate] ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'unknown';
  const touchedPath = path.join(TOUCHED_DIR, `${sessionId}.json`);

  // No touched marker → nothing to gate.
  if (!fs.existsSync(touchedPath)) return;

  const currentHashes = collectCurrentHashes();
  const validPass = findValidPassMarker(currentHashes);

  if (validPass) return;

  // Persist an audit record so a human (or diagnostic) can find this session.
  const auditPath = path.join(AUDIT_DIR, `${sessionId}.json`);
  try {
    atomicWrite(auditPath, {
      schema_version: 1,
      session_id: sessionId,
      status: 'NEEDS_MANUAL_VERIFY',
      reason: 'no PASS marker matches current sensitive file hashes',
      created_at: new Date().toISOString(),
      touched_path: touchedPath,
    });
  } catch (err) {
    process.stderr.write(`[ReviewChainGate] audit write failed: ${err.message}\n`);
  }

  // NON-executable hint only. Must not contain `Run:`, command lines,
  // file paths to verifier scripts, or the --write-marker token.
  process.stderr.write(`[ReviewChainGate] sensitive files changed without matching PASS marker — manual verification recommended (audit: ${path.basename(auditPath)})\n`);

  // Intentionally NO process.stdout.write — see header note.
}
