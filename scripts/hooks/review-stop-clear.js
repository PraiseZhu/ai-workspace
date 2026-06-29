'use strict';

// UserPromptSubmit hook
// Only clears the review-stop marker when the user's prompt contains explicit
// fix-intent keywords. Normal follow-ups (explanations, questions) do NOT
// clear the marker — the guard stays active, blocking mutations.

const fs = require('fs');
const path = require('path');
const os = require('os');

const MARKER_DIR = path.join(os.homedir(), '.claude', 'state', 'review-stop');

// Negation runs FIRST. Any of these wins, even if a fix-intent phrase appears
// in the same prompt (e.g. "为什么不要修复这个", "先解释一下，再决定要不要 fix").
const NEGATION_PATTERNS = [
  /不要[^。.!?\n]{0,6}(修|改|fix)/i,   // 不要修 / 不要改 / 不要执行修复 / 不要 fix
  /别[^。.!?\n]{0,6}(修|改|fix)/i,
  /先别[^。.!?\n]{0,6}(修|改|fix)/i,
  /不[^。.!?\n]{0,4}(修复|fix)/i,
  /先不[^。.!?\n]{0,4}(改|修)/i,
  /先解释/,
  /先说明/,
  /先讨论/,
  /don'?t\s+fix/i,
  /do\s+not\s+fix/i,
  /don'?t\s+apply/i,
  /do\s+not\s+apply/i,
  /hold\s+off/i,
  /wait.*before\s+fix/i,
  /not\s+yet/i,
  /explain\s+first/i,
];

// Only EXPLICIT, unambiguous fix-intent phrases clear the guard. Vague verbs
// like "改一下" or "改掉" are intentionally NOT here — they create false
// positives on ordinary code-review follow-up questions.
const FIX_INTENT_PATTERNS = [
  /执行修复/,
  /开始修复/,
  /继续修复/,
  /按反馈修/,
  /按反馈改/,
  /apply\s+(the\s+)?fix/i,
  /apply\s+(the\s+)?changes/i,
  /go\s+ahead\s+(and\s+)?fix/i,
  /do\s+the\s+fix/i,
  /make\s+(the\s+)?changes/i,
  /implement\s+(the\s+)?(fix|changes)/i,
  /proceed\s+with\s+(the\s+)?(fix|changes)/i,
  /start\s+fixing/i,
  /解除\s*guard/i,
  /解除.*护栏/,
  /清除.*marker/,
  /clear.*marker/i,
];

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewStopClear] ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'unknown';
  const markerPath = path.join(MARKER_DIR, `${sessionId}.json`);

  if (!fs.existsSync(markerPath)) return;

  const userPrompt = (input.prompt || input.user_prompt || '').toString().trim();

  if (!userPrompt) return;

  const hasNegation = NEGATION_PATTERNS.some(p => p.test(userPrompt));
  if (hasNegation) {
    process.stderr.write(`[ReviewStopClear] Negation detected in prompt — guard stays on (${sessionId})\n`);
    return;
  }

  const hasFixIntent = FIX_INTENT_PATTERNS.some(p => p.test(userPrompt));

  if (hasFixIntent) {
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      fs.unlinkSync(markerPath);
      process.stderr.write(`[ReviewStopClear] Fix intent detected — cleared ${marker.verdict} marker for session ${sessionId}\n`);
    } catch {
      try { fs.unlinkSync(markerPath); } catch { /* already gone */ }
    }
  } else {
    process.stderr.write(`[ReviewStopClear] Marker active (${sessionId}) — user prompt did not match fix intent, guard stays on\n`);
  }
}
