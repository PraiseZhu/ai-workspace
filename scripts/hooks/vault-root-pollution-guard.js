#!/usr/bin/env node
/**
 * Vault Root Pollution Guard
 *
 * 拦截 Write/Edit/MultiEdit 操作，防止 AKB 笔记 ID 模式的文件
 * 被误写到 Obsidian vault 根目录。
 *
 * 根因：Claude Code subagent 继承父会话 CWD（可能是 vault root），
 * 当使用裸笔记 ID 作为相对路径时，文件会落在 vault root 而非 AKB 子目录。
 *
 * 检测逻辑：
 *   1. CWD 是 Obsidian vault root（含 iCloud~md~obsidian/Documents）
 *   2. file_path 解析后直接落在 vault root 或其一级子目录
 *   3. 文件名匹配 AKB 笔记 ID 前缀模式
 *   → 三者同时命中 = BLOCK（exit 2）
 *
 * Exit codes:
 *   0 = allow
 *   2 = block
 */

'use strict';

const path = require('path');

const MAX_STDIN = 1024 * 1024;
let raw = '';

// AKB 笔记 ID 前缀 — 出现在 vault root 即为污染
const AKB_PATTERN = /^(?:arxiv-|reddit-|blog-|site-|github-|newsletter-|course-|crew-|research-)/;

// report-YYYY-MM-DD.md 也是 AKB pipeline 产物
const REPORT_PATTERN = /^report-\d{4}-\d{2}-\d{2}\.md$/;

// Obsidian 默认空文件 / Bases 模板（误触新建产生）
const UNTITLED_PATTERN = /^(未命名|Untitled)( ?\d*)?\.(md|base|canvas)$/;

// 任何 .base 文件出现在 vault root 都不正常（应在子目录）
const BASE_AT_ROOT_PATTERN = /\.base$/;

// Vault root 路径特征
const VAULT_MARKER = 'iCloud~md~obsidian/Documents';

// vault root 顶层合法目录/文件（白名单）
// 任何不在此列的「直接落在 vault root」的写入都视为污染
const ROOT_WHITELIST = new Set([
  // 配置目录（dotfile dir）
  '.obsidian', '.claude', '.claudian', '.smart-env', '.trash', '.git',
  // 系统/项目元文件
  '.DS_Store', '.gitignore', '.gitattributes',
  'CLAUDE.md', 'README.md', 'sortspec.md',
  // 内容主目录
  'Praise Space', 'CursorChat', 'Copilot', 'docs', 'Praise',
]);

// vault 内绝不允许出现的顶层目录（相对路径 bug 的产物）
const FORBIDDEN_ROOT_DIRS = new Set([
  'Users',         // /Users/... 丢了开头 / → 落到 vault 内
  'home',          // /home/... 同上
  'tmp', 'var', 'opt', 'etc', 'private', 'System',
]);

function parseInput(inputOrRaw) {
  if (typeof inputOrRaw === 'string') {
    try {
      return inputOrRaw.trim() ? JSON.parse(inputOrRaw) : {};
    } catch {
      return {};
    }
  }
  return inputOrRaw && typeof inputOrRaw === 'object' ? inputOrRaw : {};
}

/**
 * 判断一个绝对路径是否直接落在 vault root 目录下（不在子目录中）
 * 例如：/Users/.../Documents/reddit-xxx.md → true（污染）
 *       /Users/.../Documents/Praise Space/AKB/reddit/reddit-xxx.md → false（正常）
 */
function isDirectlyInVaultRoot(resolvedPath) {
  const dir = path.dirname(resolvedPath);
  return dir.includes(VAULT_MARKER) && dir.endsWith('Documents');
}

/**
 * 判断路径是否落在 vault 内的禁止顶层目录下（如 vault/Users/...、vault/tmp/...）
 * 这是相对路径 bug 的典型表现：mkdir Users/praise/.claude/plans
 */
function isInForbiddenRootDir(resolvedPath) {
  const idx = resolvedPath.indexOf(VAULT_MARKER);
  if (idx === -1) return null;
  const after = resolvedPath.slice(idx + VAULT_MARKER.length).replace(/^\/+/, '');
  if (!after) return null;
  const topSegment = after.split('/')[0];
  return FORBIDDEN_ROOT_DIRS.has(topSegment) ? topSegment : null;
}

/**
 * Bash 命令污染检测：拦截 mkdir/touch/cp/mv 用相对禁止路径写入 vault
 * 仅当 CWD 在 vault 内才检查
 */
function checkBashCommand(input) {
  const command = input?.tool_input?.command || '';
  if (!command) return null;

  // 只在 CWD 是 vault 时检查
  const cwd = process.cwd();
  if (!cwd.includes(VAULT_MARKER)) return null;

  // 匹配 mkdir/touch/cp/mv 后跟禁止前缀的相对路径
  // 例如：mkdir -p Users/foo  →  捕获 Users
  const forbiddenList = Array.from(FORBIDDEN_ROOT_DIRS).join('|');
  const pattern = new RegExp(
    `\\b(mkdir|touch|cp|mv|rsync|tar)\\b[^\\n]*?(?<![/\\w])(${forbiddenList})/`,
    'i'
  );
  const match = command.match(pattern);
  if (match) {
    return { command: match[1], topDir: match[2] };
  }
  return null;
}

/**
 * Exportable run() for in-process execution via run-with-flags.js.
 */
function run(inputOrRaw, options = {}) {
  if (options.truncated) {
    // 大 payload 不做拦截，让其他 hook 处理
    return { exitCode: 0 };
  }

  const input = parseInput(inputOrRaw);
  const toolName = input?.tool_name || '';

  // === Bash 分支：拦截相对路径污染命令 ===
  if (toolName === 'Bash') {
    const hit = checkBashCommand(input);
    if (hit) {
      return {
        exitCode: 2,
        stderr:
          `BLOCKED: Bash command would pollute vault root.\n` +
          `  Command: ${hit.command} ... ${hit.topDir}/...\n` +
          `  CWD: ${process.cwd()}\n\n` +
          `Detected relative path '${hit.topDir}/' from vault CWD. This is the classic\n` +
          `"absolute path lost leading slash" bug — it would create '${hit.topDir}/' inside the\n` +
          `Obsidian vault instead of the system directory.\n\n` +
          `Fix: use the absolute path with leading /, e.g. '/${hit.topDir}/...' or '$HOME/...'\n`,
      };
    }
    return { exitCode: 0 };
  }

  // === Write/Edit/MultiEdit 分支：检查 file_path ===
  const filePath = input?.tool_input?.file_path || input?.tool_input?.file || '';
  if (!filePath) return { exitCode: 0 };

  // 解析为绝对路径
  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
  const basename = path.basename(resolved);

  // 检查 1：是否落在禁止顶层目录（Users/、tmp/、etc/...）
  const forbiddenTop = isInForbiddenRootDir(resolved);
  if (forbiddenTop) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Write target falls under forbidden vault top-dir '${forbiddenTop}/'.\n` +
        `  Target: ${filePath}\n` +
        `  Resolved: ${resolved}\n\n` +
        `'${forbiddenTop}/' inside the Obsidian vault is the relative-path bug signature\n` +
        `(absolute /${forbiddenTop}/... lost its leading slash). Fix the path: prefix with '/'\n` +
        `or use '$HOME/...' so it resolves outside the vault.`,
    };
  }

  // 后续检查只针对「直接落在 vault root」的文件
  if (!isDirectlyInVaultRoot(resolved)) {
    return { exitCode: 0 };
  }

  // 检查 2：AKB 笔记 ID 模式（原有逻辑）
  if (AKB_PATTERN.test(basename) || REPORT_PATTERN.test(basename)) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Vault root pollution detected.\n` +
        `  Target: ${filePath}\n` +
        `  Resolved: ${resolved}\n` +
        `  Pattern: ${basename} looks like an AKB note ID.\n\n` +
        `Use the full path:\n` +
        `  Praise Space/AKB/<source>/${basename}\n` +
        `Or the absolute path under the AKB project:\n` +
        `  /Users/praise/AI-Agent/Claude/archive/projects/Project AKB/notes/<source>/${basename}`,
    };
  }

  // 检查 3：Obsidian 默认空文件（未命名*.base / Untitled.md 等）
  if (UNTITLED_PATTERN.test(basename)) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Untitled/default file at vault root.\n` +
        `  Target: ${filePath}\n` +
        `Looks like an accidental "新建笔记/Base" trigger. Give the file a real name and put it\n` +
        `in the right subdirectory.`,
    };
  }

  // 检查 4：vault root 下的 .base 文件
  if (BASE_AT_ROOT_PATTERN.test(basename)) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: .base file at vault root.\n` +
        `  Target: ${filePath}\n` +
        `Obsidian Bases (.base) files should live in a content subdirectory, not at vault root.`,
    };
  }

  // 检查 5：白名单兜底 — 不在白名单的任何文件都拦截
  if (!ROOT_WHITELIST.has(basename)) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Unknown file at vault root.\n` +
        `  Target: ${filePath}\n` +
        `  Basename: ${basename}\n\n` +
        `Vault root is reserved. Whitelisted entries: ${[...ROOT_WHITELIST].join(', ')}.\n` +
        `Put new files inside 'Praise Space/' or another existing content directory.\n` +
        `If this file is genuinely a new vault-root entry, add it to ROOT_WHITELIST in\n` +
        `~/.claude/scripts/hooks/vault-root-pollution-guard.js first.`,
    };
  }

  return { exitCode: 0 };
}

module.exports = { run };

// Stdin fallback for spawnSync execution
let truncated = /^(1|true|yes)$/i.test(String(process.env.ECC_HOOK_INPUT_TRUNCATED || ''));
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (raw.length < MAX_STDIN) {
    const remaining = MAX_STDIN - raw.length;
    raw += chunk.substring(0, remaining);
    if (chunk.length > remaining) truncated = true;
  } else {
    truncated = true;
  }
});

process.stdin.on('end', () => {
  const result = run(raw, {
    truncated,
    maxStdin: Number(process.env.ECC_HOOK_INPUT_MAX_BYTES) || MAX_STDIN,
  });

  if (result.stderr) {
    process.stderr.write(result.stderr + '\n');
  }

  if (result.exitCode === 2) {
    process.exit(2);
  }
});
