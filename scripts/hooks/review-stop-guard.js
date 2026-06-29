'use strict';

// PreToolUse hook on Bash|Edit|Write|MultiEdit
// Blocks ALL mutations when a review-stop marker exists.
// Bash: only strictly read-only commands without shell write operators.
// Edit/Write/MultiEdit: only state dir writes (hook infra). review-baselines blocked.

const fs = require('fs');
const path = require('path');
const os = require('os');

const MARKER_DIR = path.join(os.homedir(), '.claude', 'state', 'review-stop');
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const RESULT_WRITER = 'review-result-writer.sh';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ReviewStopGuard] ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const sessionId = input.session_id || process.env.CLAUDE_SESSION_ID || 'unknown';
  const markerPath = path.join(MARKER_DIR, `${sessionId}.json`);

  if (!fs.existsSync(markerPath)) return;

  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { return; }

  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};

  if (isAllowedOperation(toolName, toolInput)) return;

  const verdict = marker.verdict || 'UNKNOWN';
  const reason = verdict === 'APPROVED'
    ? 'Review 已通过 (APPROVED)。停住等待用户说"执行修复"才能继续。'
    : 'Review 返回 REQUIRES_CHANGES。停住等待用户说"执行修复"才能继续。';

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `[ReviewStopGuard] ${reason}`,
    },
  }));
}

function isAllowedOperation(toolName, toolInput) {
  if (toolName === 'Bash') {
    const cmd = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (cmd.includes(RESULT_WRITER)) return true;
    return isStrictlyReadOnlyBash(cmd);
  }

  // Edit/Write/MultiEdit — only allow state dir writes
  const filePath = toolInput.file_path || '';
  if (filePath.startsWith(path.join(CLAUDE_DIR, 'state'))) return true;

  return false;
}

// Shell write operators that must cause deny
const WRITE_OPERATORS = ['>', '>>', '|', ';', '&&', '||', '$(', '`'];
const WRITE_COMMANDS = [
  'tee', 'rm', 'mv', 'cp', 'chmod', 'mkdir', 'mktemp',
  'touch', 'ln', 'install', 'rsync', 'dd', 'truncate',
  'sed', 'awk', 'perl', 'ruby',
  'curl', 'wget',  // can write with -o
  'git add', 'git commit', 'git push', 'git reset', 'git checkout',
  'git stash', 'git rebase', 'git merge', 'git cherry-pick',
  'npm', 'yarn', 'pnpm', 'bun', 'pip', 'brew',
];

function isStrictlyReadOnlyBash(cmd) {
  const trimmed = cmd.trim();
  if (!trimmed) return false;

  // Block any command containing shell write operators
  for (const op of WRITE_OPERATORS) {
    if (trimmed.includes(op)) return false;
  }

  // Block write commands anywhere in the string
  const lower = trimmed.toLowerCase();
  for (const wc of WRITE_COMMANDS) {
    if (lower.includes(wc)) return false;
  }

  // Only allow known read-only command prefixes
  const readOnlyPrefixes = [
    'cat ', 'head ', 'tail ', 'grep ', 'rg ', 'find ', 'ls ', 'wc ',
    'git status', 'git log', 'git diff', 'git rev-parse', 'git branch',
    'git show', 'git merge-base', 'git ls-files', 'git remote',
    'date', 'pwd', 'which ', 'type ', 'file ',
    'stat ', 'md5 ', 'shasum ', 'sha256sum ',
    'test ', '[',
    'true', 'false',
  ];

  for (const prefix of readOnlyPrefixes) {
    if (trimmed.startsWith(prefix)) return true;
  }

  return false;
}
