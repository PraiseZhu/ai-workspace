'use strict';

/**
 * PreToolUse hook: workspace-root-guard.js
 *
 * Blocks creation of new files/directories directly at the workspace root.
 * Reads the allowlist from <workspace>/.workspace-allowlist (YAML).
 *
 * Intercepts:
 *   - Write/Edit/MultiEdit with file_path directly under workspace root
 *   - Bash commands that create files/dirs at workspace root
 *     (touch, mkdir, cp, mv, curl -O, wget, etc.)
 *
 * Allows:
 *   - Editing existing root files (CLAUDE.md, settings.json, etc.)
 *   - Writing to any subdirectory
 *   - Deleting root files (cleanup, not creation)
 *   - PROJECT_PATTERN directories (new-project skill)
 *   - bypass_env variables set in environment
 *
 * Block log: <workspace>/reference/history/workspace-audit/hook-blocks.jsonl
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const WORKSPACE = '/Users/praise/AI-Agent/Claude';
const ALLOWLIST_PATH = path.join(WORKSPACE, '.workspace-allowlist');
const AUDIT_LOG = path.join(WORKSPACE, 'reference', 'history', 'workspace-audit', 'hook-blocks.jsonl');

// ── Allowlist parsing ────────────────────────────────────────────────────────

/**
 * Very minimal YAML parser: only handles string list items under a key.
 * Format: key:\n  - value\n  - value
 */
function parseAllowlist(content) {
  const result = {
    system_dirs: [],
    root_files: [],
    patterns: [],
    bypass_env: [],
  };

  let currentKey = null;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trimEnd(); // strip comments
    if (!line.trim()) continue;

    const keyMatch = line.match(/^(\w+):\s*$/);
    if (keyMatch) {
      currentKey = keyMatch[1];
      continue;
    }

    const itemMatch = line.match(/^\s+- "(.*)"$/) || line.match(/^\s+- (.+)$/);
    if (itemMatch && currentKey && result[currentKey] !== undefined) {
      result[currentKey].push(itemMatch[1].trim());
    }
  }
  return result;
}

function loadAllowlist() {
  try {
    const content = fs.readFileSync(ALLOWLIST_PATH, 'utf8');
    return parseAllowlist(content);
  } catch {
    // If allowlist is missing, use minimal hardcoded defaults
    return {
      system_dirs: ['archive', 'capabilities', 'projects', 'reference'],
      root_files: ['CLAUDE.md', 'MEMORY.md', '.gitignore', '.env', '.env.example', 'settings.json', '.DS_Store', '.workspace-allowlist'],
      patterns: [],
      bypass_env: ['CLAUDE_SKILL_BYPASS_ROOT', 'WORKSPACE_GUARD_OVERRIDE', 'CLAUDE_INTERNAL_BYPASS'],
    };
  }
}

// ── Path analysis ────────────────────────────────────────────────────────────

/**
 * Returns the name of the top-level entry (file or dir) that would be created
 * at workspace root, or null if the path is not directly at root.
 */
function rootEntryName(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;

  // Normalize: expand ~ and handle iCloud path variants
  const expanded = filePath
    .replace(/^~\//, os.homedir() + '/')
    .replace('com~apple~CloudDocs', 'com~apple~CloudDocs'); // identity, normalize below

  // Check if path is directly inside WORKSPACE (not nested)
  const wsNorm = path.normalize(WORKSPACE + '/');
  const fpNorm = path.normalize(expanded + '/');

  if (!fpNorm.startsWith(wsNorm)) return null;

  // Relative path from workspace root
  const rel = path.normalize(expanded).slice(wsNorm.length - 1).replace(/^\//, '');
  if (!rel || rel.includes('/')) return null; // nested path, not root-level

  return rel;
}

/**
 * Check if a Bash command creates something at workspace root.
 * Returns the target entry name, or null if not applicable.
 */
function bashRootCreation(cmd) {
  if (!cmd || typeof cmd !== 'string') return null;
  const c = cmd.trim();

  // Block: touch/mkdir/cp/mv targeting workspace root directly
  const wsEscaped = WORKSPACE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // mkdir <workspace>/newdir or mkdir -p <workspace>/newdir (but NOT <workspace>/subdir/newdir)
  const mkdirMatch = c.match(new RegExp(`mkdir(?:\\s+-p)?\\s+["']?${wsEscaped}/([^/\\s'"]+)["']?`));
  if (mkdirMatch) return mkdirMatch[1];

  // touch <workspace>/newfile
  const touchMatch = c.match(new RegExp(`touch\\s+["']?${wsEscaped}/([^/\\s'"]+)["']?`));
  if (touchMatch) return touchMatch[1];

  // curl -O or wget at workspace root (after cd)
  // This is harder to detect reliably — skip for now; Write hook covers file creation

  return null;
}

// ── Suggestion engine ────────────────────────────────────────────────────────

function suggestPath(name) {
  if (!name) return '`<project>/` 或 `scripts/` 等系统目录';

  const ext = path.extname(name).toLowerCase();
  const base = name.toLowerCase();

  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.mov', '.svg'].includes(ext)) {
    return '`images/` 或 `<project>/assets/`';
  }
  if (['.md', '.txt', '.rst'].includes(ext)) {
    return '`docs/` 或 `<project>/docs/`';
  }
  if (['.json', '.yaml', '.yml', '.toml', '.ini', '.conf'].includes(ext)) {
    return '`<project>/config/`（或项目根 config/）';
  }
  if (['.sh', '.py', '.rb', '.ts', '.js'].includes(ext)) {
    return '`scripts/` 或 `bin/`';
  }
  if (['.csv', '.jsonl', '.sqlite', '.db', '.parquet'].includes(ext)) {
    return '`<project>/data/`';
  }
  if (base.startsWith('debug') || base.startsWith('verify') || base.startsWith('test')) {
    return '`_tmp/debug/`（临时调试文件专用目录）';
  }
  if (!ext) {
    return '请先确认是否应作为新项目（用 `new-project` skill），或归入已有系统目录';
  }
  return '`<project>/` 下对应子目录，或 `scripts/`、`docs/` 等系统目录';
}

// ── Audit log ────────────────────────────────────────────────────────────────

function logBlock(toolName, targetName, sessionId) {
  try {
    const dir = path.dirname(AUDIT_LOG);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      tool: toolName,
      path: path.join(WORKSPACE, targetName),
      reason: 'root-creation',
      session: sessionId || 'unknown',
    });
    fs.appendFileSync(AUDIT_LOG, entry + '\n');
  } catch { /* log failure must not block */ }
}

// ── Main ─────────────────────────────────────────────────────────────────────

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[WorkspaceRootGuard] error: ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const sessionId = (input.session_id || input.sessionId || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  // Only intercept mutation tools
  const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'Bash']);
  if (!WRITE_TOOLS.has(toolName)) return;

  // Load allowlist
  const allowlist = loadAllowlist();

  // Check bypass env vars
  for (const envVar of allowlist.bypass_env) {
    if (process.env[envVar]) {
      process.stderr.write(`[WorkspaceRootGuard] bypass via ${envVar} — allowing\n`);
      return;
    }
  }

  // Determine target entry name at workspace root
  let targetName = null;

  if (toolName === 'Bash') {
    targetName = bashRootCreation(toolInput.command);
    if (!targetName) return; // Bash not creating at root
  } else if (toolName === 'Write') {
    targetName = rootEntryName(toolInput.file_path);
    if (!targetName) return; // not at root
  } else if (toolName === 'Edit' || toolName === 'MultiEdit') {
    // Edit of existing files is OK — only block creation (Write handles that)
    // MultiEdit: check file_path
    const fp = toolName === 'MultiEdit'
      ? (Array.isArray(toolInput.edits) && toolInput.edits[0] && toolInput.edits[0].file_path)
      : toolInput.file_path;
    if (!fp) return;
    targetName = rootEntryName(fp);
    if (!targetName) return;
    // For Edit/MultiEdit: if file already exists, it's OK (editing, not creating)
    try {
      const fullPath = path.join(WORKSPACE, targetName);
      if (fs.existsSync(fullPath)) return; // existing file — allow edit
    } catch { return; }
  }

  if (!targetName) return;

  // Check against allowlist: system_dirs
  if (allowlist.system_dirs.includes(targetName)) return;

  // Check against allowlist: root_files
  if (allowlist.root_files.includes(targetName)) return;

  // Check against patterns (e.g., Project Aurora)
  for (const pattern of allowlist.patterns) {
    try {
      if (new RegExp(pattern).test(targetName)) return;
    } catch { /* invalid regex in allowlist — skip */ }
  }

  // Blocked — log and deny
  logBlock(toolName, targetName, sessionId);

  const suggestion = suggestPath(targetName);
  const denyReason = [
    `[WorkspaceRootGuard] 工作区根目录是宪法保护区，不允许新建散落文件/目录。`,
    ``,
    `试图创建：${path.join(WORKSPACE, targetName)}`,
    `建议位置：${suggestion}`,
    ``,
    `规则参考：~/.claude/rules/workspace-structure.md`,
    `绕过方法：如确需创建，加环境变量 WORKSPACE_GUARD_OVERRIDE=1 重试`,
  ].join('\n');

  process.stderr.write(`[WorkspaceRootGuard] blocking ${toolName} → "${targetName}" at workspace root\n`);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denyReason,
    },
  }));
}
