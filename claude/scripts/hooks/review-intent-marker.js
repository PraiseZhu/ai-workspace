'use strict';

/**
 * UserPromptSubmit hook: review-intent-marker.js
 *
 * Fires on every user prompt. Detects explicit /review commands and writes
 * an intent marker so review-writer-required-gate.js (Stop hook) can verify
 * that review-result-writer.sh was actually called before Claude stopped.
 *
 * Marker path: ~/.claude/state/review-writer-required/<session_id>.json
 * Fields: { session_id, created_at, prompt_head, status: "intent" }
 *
 * The marker status transitions:
 *   "intent"       → set here when /review is detected
 *   "writer_called" → set by review-result-writer.sh at the end of execution
 *   "consumed"      → set by review-writer-required-gate.js (Stop) after verification
 *
 * Avoids feedback loops: no stdout output. Only stderr for debugging.
 *
 * NOTE: Only matches explicit /review commands, NOT plain text mentions of "review".
 * Regex: ^/review\b (must start with /, followed by "review", word boundary)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MARKER_DIR = path.join(os.homedir(), '.claude', 'state', 'review-writer-required');

// Matches: /review, /review plan, /review code, /review code followup etc.
// Does NOT match: "review this code", "code review", "/reviewer", etc.
const REVIEW_CMD_RE = /^\/review\b/i;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewIntentMarker] error: ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!REVIEW_CMD_RE.test(prompt)) return;

  const sessionId = (input.session_id || input.sessionId || process.env.CLAUDE_SESSION_ID || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  const marker = {
    session_id: sessionId,
    created_at: new Date().toISOString(),
    prompt_head: prompt.slice(0, 120),
    status: 'intent',
  };

  fs.mkdirSync(MARKER_DIR, { recursive: true });
  const markerPath = path.join(MARKER_DIR, `${sessionId}.json`);

  // Atomic write: tmp → rename to avoid partial reads by gate
  const tmpPath = markerPath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(marker, null, 2));
  fs.renameSync(tmpPath, markerPath);

  process.stderr.write(`[ReviewIntentMarker] intent marker written for session ${sessionId} (prompt: ${prompt.slice(0, 60)})\n`);
}
