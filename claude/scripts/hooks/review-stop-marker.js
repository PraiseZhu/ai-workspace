'use strict';

// PostToolUse hook on Bash
// Detects review verdict from either:
//   1. Direct codex-send-wait --mode review-only calls
//   2. review-result-writer.sh wrapper calls
// Writes a marker to ~/.claude/state/review-stop/<session_id>.json
// so the guard hook blocks subsequent project modifications.

const fs = require('fs');
const path = require('path');
const os = require('os');

const MARKER_DIR = path.join(os.homedir(), '.claude', 'state', 'review-stop');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewStopMarker] ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const toolInput = input.tool_input || {};
  const toolOutput = input.tool_output || '';
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';

  const isDirectCodex = command.includes('codex-send-wait') && command.includes('review-only');
  const isWrapper = command.includes('review-result-writer.sh');

  if (!isDirectCodex && !isWrapper) return;

  // --no-stop-marker flag: used for execution-internal auto-fix review loops.
  // When present, skip writing the marker so subsequent file edits are not blocked.
  if (command.includes('--no-stop-marker')) {
    process.stderr.write('[ReviewStopMarker] --no-stop-marker detected — skipping marker write\n');
    return;
  }

  const output = typeof toolOutput === 'string' ? toolOutput : String(toolOutput);

  // Match VERDICT from codex-send-wait or [REVIEW] from wrapper (all terminal states)
  const verdictMatch = output.match(/VERDICT:\s*(APPROVED|REQUIRES_CHANGES)/i)
    || output.match(/\[REVIEW\]\s*[✓✗⚠️]*\s*(APPROVED|REQUIRES_CHANGES|MALFORMED|FAILED|DEGRADED)/i);

  if (!verdictMatch) return;

  const verdict = verdictMatch[1].toUpperCase();
  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'unknown';

  const marker = {
    verdict,
    timestamp: new Date().toISOString(),
    cwd: process.cwd(),
    session_id: sessionId,
    source: isWrapper ? 'review-result-writer.sh' : 'codex-send-wait',
    command_snippet: command.slice(0, 200),
    output_snippet: output.slice(0, 500),
  };

  fs.mkdirSync(MARKER_DIR, { recursive: true });
  const markerPath = path.join(MARKER_DIR, `${sessionId}.json`);
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2));

  process.stderr.write(`[ReviewStopMarker] ${verdict} (via ${marker.source}) — marker written: ${markerPath}\n`);
}
