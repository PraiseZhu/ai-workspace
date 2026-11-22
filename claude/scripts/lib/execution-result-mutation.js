'use strict';

/**
 * Shared Bash-mutation detection logic.
 * Used by execution-result-gate.js (Stop hook) and execution-result-guard.js (PreToolUse hook).
 *
 * Key design: WRITE_OPERATORS are checked BEFORE READ_ONLY_PREFIXES so a write
 * behind a read-only-looking prefix is still flagged. Shell redirects (> >> >|)
 * are NOT in WRITE_OPERATORS — they are detected quote-aware by isWriteFormBash
 * so a `>` inside quotes (grep 'a>b') is not mistaken for a redirect.
 */

const MUTATION_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Shell/Node write operators — checked before the read-only prefix whitelist.
// Redirects (> >> >|) are intentionally absent: isWriteFormBash detects them on a
// quote-stripped copy, so `grep 'a>b'` is not treated as a redirect write.
const WRITE_OPERATORS = [
  ' | tee',
  'rm ', 'mv ', 'cp ', 'mkdir ',
  'mktemp', 'touch ', 'chmod ', 'ln ', 'install ', 'rsync ',
  'git add', 'git commit', 'git push', 'git reset', 'git checkout',
  'git stash', 'git rebase', 'git merge',
  'npm ', 'yarn ', 'pip ', 'brew ',
  'writeFileSync', 'appendFileSync', 'unlinkSync', 'renameSync', 'mkdirSync',
  'fs.writeFile(', 'fs.unlink(', 'fs.rename(', 'fs.mkdir(',
];

// Read-only prefixes — only consulted after confirming no write operator is present
const READ_ONLY_PREFIXES = [
  'cat ', 'head ', 'tail ', 'grep ', 'rg ', 'find ', 'ls ', 'wc ',
  'git status', 'git log', 'git diff', 'git rev-parse', 'git branch',
  'git show', 'git merge-base', 'git ls-files', 'git remote',
  'date', 'pwd', 'which ', 'type ', 'file ', 'stat ', 'md5 ',
  'shasum ', 'sha256sum ', 'node --check', 'node -e', 'node -p',
  'jq ', 'echo ', 'printf ', 'test ', 'true', 'false',
];

const SHELL_SEPARATORS = /;|&&|\|\|/;

// ─────────────────────────────────────────────────────────────────────────────
// Code-execution-task classification (GATE-ONLY).
//
// The ## 执行完成 template is required ONLY for "code execution tasks": a turn
// that mutates source/build files, or runs a dependency-install / DB-migration /
// deploy op. (Build/test/lint are verification, not deliveries — excluded.)
// Doc/plan/memory/rule edits, pure config-data edits, and read/Q&A turns do NOT
// require it (boundary chosen 2026-06-25: "按文件类型"). These helpers are used
// only by hasCodeTaskSinceLastComplete (the Stop-hook trigger). The PreToolUse
// guard still uses isMutationTool/isMutationBash unchanged, so once a marker is
// written it keeps blocking ALL mutation tools until the template is supplied.
// ─────────────────────────────────────────────────────────────────────────────

// Source-code file extensions (program-behaviour carriers).
const CODE_FILE_EXTENSIONS = new Set([
  '.py', '.pyi', '.ipynb',
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.swift', '.go', '.rs', '.java', '.kt', '.kts',
  '.rb', '.php', '.scala', '.lua', '.pl', '.dart', '.ex', '.exs',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh',
  '.m', '.mm', '.cs',
  '.sh', '.bash', '.zsh', '.fish',
  '.vue', '.svelte', '.sql',
  '.proto', '.tf', '.tfvars', '.cmake', '.prisma', '.graphql', '.gql',
]);

// Build/dependency manifests — editing these changes build/program behaviour,
// so they count as code tasks even though their extensions vary.
const CODE_MANIFEST_BASENAMES = new Set([
  'package.json', 'pyproject.toml', 'setup.py', 'setup.cfg',
  'cargo.toml', 'go.mod', 'go.sum', 'gemfile', 'rakefile',
  'makefile', 'dockerfile', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'settings.gradle', 'cmakelists.txt',
]);

// Dev-op invocations that are code tasks regardless of files — genuine STATE
// changes (dependency installs, DB migrations, deploy/image build). Matched at
// COMMAND POSITION (segment start), NOT as a substring, so `grep migrate docs`,
// `echo alembic > x.md`, `git log --grep migrate` do NOT false-trigger.
// NOT here, on purpose:
//   - build/test (make, tsc, npm/cargo/go build|test, pytest): verification or
//     gitignored artifacts, not a delivery — if real code changed, the file edit
//     (or a write-form below) already triggers the template.
//   - git commit/push/etc.: committing follows the turn's file classification.
const DEVOP_START_PATTERNS = [
  /^(npm|yarn|pnpm)\s+(install|ci|add|i)\b/,
  /^(python(?:3(?:\.\d+)?)?\s+-m\s+)?pip3?\s+install\b/, /^poetry\s+(install|add)\b/, /^uv\s+(pip|sync|add)\b/,
  /^(cargo|go)\s+install\b/,
  /^alembic\s+(upgrade|downgrade|revision|stamp|merge|history)\b/,
  /^(python3?\s+)?manage\.py\s+migrate\b/,
  /^(npx\s+)?prisma\s+(migrate|db)\b/,
  /^(rails|rake)\s+db:migrate\b/,
  /^docker\s+build\b/, /^docker(\s+compose|-compose)\s+up\b/,
];

// Shell write-form signals: does the command write to disk at all? Used to gate
// path extraction so a code-file path in a read command (cat src/x.py) does not
// count, but a write (redirect / tee / sed -i / fs write) does. The redirect test
// runs on a quote-stripped copy so a `>` inside quotes (grep 'a>b') is not a write.
const REDIRECT_RE = /(^|\s)>>?\|?\s*[^\s;|&]/;        // > >> >| outside quotes
const OTHER_WRITE_RES = [
  /\btee\b/,
  /\bsed\s+(-[a-wyz]*i[a-wyz]*\b|--in-place)/i,        // sed -i / -i'' (not bare -e)
  /\bperl\b[^|;&\n]*\s-[a-z]*i\b/i,                    // perl -i in-place
  /\b(cp|mv|touch|ln|install|rsync|dd)\b/,
  /writeFileSync|appendFileSync|createWriteStream/,
  /\bopen\s*\([^)]*['"][wax]\+?b?t?['"]/,              // python open(..., 'w'/'a'/'x')
  /\.write_text\s*\(|\.write_bytes\s*\(/,             // pathlib
];

const SEGMENT_SPLIT_RE = /;|&&|\|\||\||\n/;

/** Replace quoted spans with empty quotes so operators inside quotes don't count. */
function stripQuotedSpans(cmd) {
  return cmd.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
}

/** True when some path segment is exactly `_tmp` (any depth, not a substring like `not_tmp`). */
function isUnderTmpDir(cleanPath) {
  return cleanPath.split('/').includes('_tmp');
}

/**
 * True when a file path points at source code or a build/dependency manifest.
 * Exception: `.js`/`.mjs` files under any `_tmp/` directory are scratch/probe
 * scripts, not code deliveries, so they do NOT count (2026-08-02, decision #7).
 * All other extensions are unaffected, including under `_tmp/`.
 */
function isCodeFilePath(p) {
  if (!p || typeof p !== 'string') return false;
  // strip surrounding quotes + leading redirect operators, then query/hash tails
  let clean = p.replace(/^[>|<&\s'"]+/, '').replace(/['"]+$/, '');
  clean = clean.split(/[?#]/)[0].trim();
  if (!clean) return false;
  const base = clean.split('/').pop().toLowerCase();
  if (CODE_MANIFEST_BASENAMES.has(base)) return true;
  if (base.endsWith('.gradle')) return true;
  if (/^requirements.*\.txt$/.test(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return false; // no extension, or dotfile without extension
  const ext = base.slice(dot);
  if ((ext === '.js' || ext === '.mjs') && isUnderTmpDir(clean)) return false;
  return CODE_FILE_EXTENSIONS.has(ext);
}

/** Strip leading sudo/time/env/VAR=val so a segment exposes its real command. */
function stripCommandPrefix(seg) {
  let s = seg.trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/^(sudo|time|nice|nohup|command|env)(\s+--?[\w-]+(=\S+)?)*\s+/, '');
    s = s.replace(/^\w+=(?:"[^"]*"|'[^']*'|\S+)\s+/, '');
  } while (s !== prev);
  return s;
}

/** True when any command segment is a state-changing dev-op (install/migrate/deploy). */
function isCodeDevOpBash(cmd) {
  for (const seg of cmd.split(SEGMENT_SPLIT_RE)) {
    const s = stripCommandPrefix(seg);
    for (const re of DEVOP_START_PATTERNS) { if (re.test(s)) return true; }
  }
  return false;
}

/** True when the command writes to disk in any recognised form. */
function isWriteFormBash(cmd) {
  if (REDIRECT_RE.test(stripQuotedSpans(cmd))) return true;
  return OTHER_WRITE_RES.some((re) => re.test(cmd));
}

/** Candidate path tokens: extensioned paths anywhere (incl. quoted/no-space) + bare tokens. */
function extractCandidatePaths(cmd) {
  const out = new Set();
  const pathRe = /[\w@./+-]+\.[A-Za-z0-9_]+/g;
  let m;
  while ((m = pathRe.exec(cmd)) !== null) out.add(m[0]);
  for (const tok of cmd.split(/\s+/)) {
    const t = tok.replace(/^[>|<&'"]+/, '').replace(/['"]+$/, '');
    if (t) out.add(t);
  }
  return [...out];
}

/**
 * True when a Bash command is a code task: a state-changing dev-op, OR a
 * disk-write whose target is a source/build file. Fail-closed bias: when the
 * command clearly writes and any code-file path appears, it counts as a code
 * task (better an extra template than silently skipping a real code delivery).
 */
function isCodeTaskBash(cmd) {
  if (!cmd || typeof cmd !== 'string') return false;
  if (isCodeDevOpBash(cmd)) return true;
  if (isWriteFormBash(cmd)) {
    for (const p of extractCandidatePaths(cmd)) {
      if (isCodeFilePath(p)) return true;
    }
  }
  return false;
}

/**
 * Returns true when the command explicitly calls review-result-writer.sh
 * with --no-stop-marker, meaning the caller has opted out of execution-result
 * stop marker generation. Only matches the specific writer script + flag combo.
 * Rejects compound commands (;, &&, ||, newline) to prevent bypass.
 */
function isReviewInternalNoStopCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return false;
  if (SHELL_SEPARATORS.test(cmd)) return false;
  return cmd.includes('review-result-writer.sh') && cmd.includes('--no-stop-marker');
}

/**
 * Returns true when the command only creates or deletes /tmp/review-capsule-* files.
 * These are ephemeral review artifacts, not project mutations.
 * Specifically matches: redirect to /tmp/review-capsule-*, or rm of /tmp/review-capsule-*.
 * Does NOT match commands that merely reference /tmp/review-capsule-* as an argument
 * (e.g., --capsule-file /tmp/review-capsule-1.txt passed to a script).
 */
function isReviewTempCapsuleCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();
  if (SHELL_SEPARATORS.test(trimmed)) return false;
  const isRedirectToCapsule = />\s*\/tmp\/review-capsule-/.test(trimmed);
  const isRmCapsule = /^rm\s/.test(trimmed) && /\/tmp\/review-capsule-/.test(trimmed);
  return isRedirectToCapsule || isRmCapsule;
}

/**
 * Returns true when the Bash command string is a mutation.
 * Write operators take priority over read-only prefix whitelist.
 * Review-internal commands (no-stop writer, /tmp/review-capsule-*) are exempt.
 */
function isMutationBash(cmd) {
  if (!cmd || typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();

  if (isReviewInternalNoStopCommand(trimmed)) return false;
  if (isReviewTempCapsuleCommand(trimmed)) return false;

  for (const op of WRITE_OPERATORS) {
    if (trimmed.includes(op)) return true;
  }

  // Align with the Stop-gate triggers so the PreToolUse guard blocks everything
  // the gate counts as a code task, once a marker exists — keeps "no further
  // changes until template" whole. Write-forms (sed -i / perl -i / dd / redirect
  // / fs-write / pathlib) AND state-changing dev-ops (install / migrate / deploy).
  if (isWriteFormBash(trimmed)) return true;
  if (isCodeDevOpBash(trimmed)) return true;

  for (const prefix of READ_ONLY_PREFIXES) {
    if (trimmed.startsWith(prefix)) return false;
  }

  return false;
}

/**
 * Returns true when the tool call (name + input) is a file-system mutation.
 * Used by PreToolUse guards to decide whether to block.
 */
function isMutationTool(toolName, toolInput) {
  if (MUTATION_TOOLS.has(toolName)) return true;
  if (toolName === 'Bash') return isMutationBash(toolInput && toolInput.command);
  return false;
}

/**
 * Returns true if any file mutation occurred since the last `## Execution Complete`
 * marker found in the transcript text.
 * Detects Edit/Write/MultiEdit/NotebookEdit via fast text search;
 * detects Bash mutations by parsing tool_use JSON, with text-search fallback.
 */
function hasMutationsSinceLastComplete(transcriptText) {
  const lines = transcriptText.split('\n');
  let lastCompleteIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes('## 执行完成')) { lastCompleteIdx = i; break; }
  }
  const startIdx = lastCompleteIdx + 1;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];

    // Fast text check for file-mutation tools
    if (
      line.includes('"name":"Edit"') ||
      line.includes('"name":"Write"') ||
      line.includes('"name":"MultiEdit"') ||
      line.includes('"name":"NotebookEdit"')
    ) { return true; }

    // Bash mutation: parse JSON to get the command, fall back to text search
    if (line.includes('"name":"Bash"')) {
      let foundBashBlock = false;
      try {
        const msg = JSON.parse(line);
        // Real Claude JSONL may nest content under msg.content or msg.message.content
        const content = Array.isArray(msg.content) ? msg.content
          : Array.isArray(msg.message && msg.message.content) ? msg.message.content
          : [];
        for (const block of content) {
          if (block && block.type === 'tool_use' && block.name === 'Bash') {
            foundBashBlock = true;
            if (isMutationBash(block.input && block.input.command)) return true;
          }
        }
      } catch { /* JSON parse failed — fall through to text-search fallback */ }

      // Fallback: JSON parse failed OR parse succeeded but no Bash block was found
      // in the expected location (may be nested deeper). Text-search is the safety net.
      if (!foundBashBlock) {
        for (const op of WRITE_OPERATORS) {
          if (line.includes(op)) return true;
        }
      }
    }
  }

  return false;
}

/**
 * Classifies one transcript line that contains a file-mutation tool_use.
 * Returns { found, codeTask }:
 *   found    — a mutation tool_use block was present on the line
 *   codeTask — at least one mutated path is a code/build file (or path unknown
 *              inside a real mutation block → conservative true, so a genuine
 *              code delivery is never silently exempted).
 */
function classifyMutationLine(line) {
  let found = false;
  let codeTask = false;
  try {
    const msg = JSON.parse(line);
    const content = Array.isArray(msg.content) ? msg.content
      : Array.isArray(msg.message && msg.message.content) ? msg.message.content
      : [];
    for (const block of content) {
      if (block && block.type === 'tool_use' && MUTATION_TOOLS.has(block.name)) {
        found = true;
        const inp = block.input || {};
        const p = inp.file_path || inp.notebook_path || inp.path;
        if (!p || isCodeFilePath(p)) codeTask = true; // unknown path → conservative
      }
    }
    if (found) return { found, codeTask };
  } catch { /* fall through to regex fallback */ }

  const re = /"(?:file_path|notebook_path|path)"\s*:\s*"([^"]+)"/g;
  let m;
  let sawPath = false;
  while ((m = re.exec(line)) !== null) {
    sawPath = true;
    if (isCodeFilePath(m[1])) return { found: true, codeTask: true };
  }
  if (sawPath) return { found: true, codeTask: false };
  return { found: false, codeTask: false };
}

/**
 * Gate-only trigger: true if a CODE EXECUTION TASK occurred since the last
 * `## 执行完成` marker — i.e. a source/build file was mutated, or an
 * install/migration/deploy dev-op ran. Doc/plan/config-data/memory edits,
 * read/Q&A, and test/build/lint-only turns return false (no template required).
 */
function hasCodeTaskSinceLastComplete(transcriptText) {
  const lines = transcriptText.split('\n');
  let lastCompleteIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes('## 执行完成')) { lastCompleteIdx = i; break; }
  }
  const startIdx = lastCompleteIdx + 1;

  const mutationToolRe = /"name"\s*:\s*"(Edit|Write|MultiEdit|NotebookEdit)"/;
  const bashRe = /"name"\s*:\s*"Bash"/;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];

    if (mutationToolRe.test(line)) {
      const r = classifyMutationLine(line);
      if (r.found && r.codeTask) return true;
      if (!r.found) return true; // matched tool name but unparseable → conservative
      // found a mutation but all paths are non-code → keep scanning
    }

    if (bashRe.test(line)) {
      let handled = false;
      try {
        const msg = JSON.parse(line);
        const content = Array.isArray(msg.content) ? msg.content
          : Array.isArray(msg.message && msg.message.content) ? msg.message.content
          : [];
        for (const block of content) {
          if (block && block.type === 'tool_use' && block.name === 'Bash') {
            handled = true;
            if (isCodeTaskBash(block.input && block.input.command)) return true;
          }
        }
      } catch { /* fall through */ }
      if (!handled) {
        const cm = line.match(/"command"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        if (cm) {
          const cmd = cm[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
          if (isCodeTaskBash(cmd)) return true;
        }
      }
    }
  }
  return false;
}

module.exports = {
  MUTATION_TOOLS,
  WRITE_OPERATORS,
  READ_ONLY_PREFIXES,
  CODE_FILE_EXTENSIONS,
  CODE_MANIFEST_BASENAMES,
  DEVOP_START_PATTERNS,
  OTHER_WRITE_RES,
  isReviewInternalNoStopCommand,
  isReviewTempCapsuleCommand,
  isMutationBash,
  isMutationTool,
  isUnderTmpDir,
  isCodeFilePath,
  isCodeDevOpBash,
  isWriteFormBash,
  isCodeTaskBash,
  classifyMutationLine,
  hasMutationsSinceLastComplete,
  hasCodeTaskSinceLastComplete,
};
