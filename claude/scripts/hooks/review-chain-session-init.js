'use strict';

// SessionStart hook for /review chain.
// Seeds the sensitive-file hash baseline BEFORE any tool can fire,
// so the touch-marker hook can correctly detect changes from the very
// first Edit/Write/MultiEdit/Bash call in this session.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const HOME = os.homedir();
const BASELINE_DIR = path.join(HOME, '.claude', 'state', 'review-chain-verify', 'baseline');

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
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return 'MISSING';
  }
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewChainInit] ${err.message}\n`);
  }
});

function main() {
  let input = {};
  try { input = JSON.parse(raw); } catch { /* SessionStart may have empty stdin */ }

  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'unknown';
  const baselinePath = path.join(BASELINE_DIR, `${sessionId}.json`);

  if (fs.existsSync(baselinePath)) return;

  const hashes = {};
  for (const p of SENSITIVE_PATHS) { hashes[p] = sha256(p); }

  fs.mkdirSync(BASELINE_DIR, { recursive: true });
  const tmp = baselinePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({
    schema_version: 1,
    session_id: sessionId,
    created_at: new Date().toISOString(),
    source: 'SessionStart',
    baseline_hashes: hashes,
  }, null, 2));
  fs.renameSync(tmp, baselinePath);

  process.stderr.write(`[ReviewChainInit] Baseline seeded for session ${sessionId} (SessionStart)\n`);
}
