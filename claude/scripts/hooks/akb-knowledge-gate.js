#!/usr/bin/env node
/**
 * AKB Knowledge Gate Hook (PreToolUse)
 *
 * Blocks source-code Write/Edit unless AKB knowledge prefetch has been
 * completed for this session (indicated by ~/.claude/.akb-gate-token).
 *
 * The token file is:
 *   - Created by akb-prefetch.sh after AKB/Toolbox search completes
 *   - Cleared at each new session start (context-guard step)
 *
 * Bypass conditions:
 *   - No token needed for non-source files (.md, .json, .yaml, config, docs)
 *   - Files inside ~/.claude/, docs/, history/, plans/ are always allowed
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (with stderr message)
 */

'use strict';

const fs = require('fs');
const path = require('path');

const TOKEN_PATH = path.join(
  process.env.HOME || '/tmp',
  '.claude',
  '.akb-gate-token'
);

// Max token age: 8 hours (covers a full work session)
const MAX_TOKEN_AGE_MS = 8 * 60 * 60 * 1000;

const MAX_STDIN = 1024 * 1024;
let raw = '';

const SOURCE_EXTS = new Set([
  '.py', '.pyx', '.pyi',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.go', '.rs',
  '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp',
  '.swift',
  '.rb', '.php',
  '.sh', '.bash',
  '.dart', '.scala', '.lua',
  '.pl', '.pm',
  '.vue', '.svelte', '.astro',
]);

const ALWAYS_ALLOW_PATTERNS = [
  /(?:^|\/)\.claude\//,
  /(?:^|\/)docs\//,
  /(?:^|\/)history\//,
  /(?:^|\/)plans\//,
  /(?:^|\/)\.github\//,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)CLAUDE\.md$/,
  /(?:^|\/)README/i,
  /(?:^|\/)LICENSE/i,
  /(?:^|\/)CHANGELOG/i,
  /(?:^|\/)\.gitignore$/,
  /(?:^|\/)package\.json$/,
  /(?:^|\/)tsconfig/,
  // Skill and rule files
  /(?:^|\/)skills\//,
  /(?:^|\/)rules\//,
];

function isAlwaysAllowed(filePath) {
  return ALWAYS_ALLOW_PATTERNS.some(re => re.test(filePath));
}

function isSourceCode(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return SOURCE_EXTS.has(ext);
}

function isTokenValid() {
  try {
    const stat = fs.statSync(TOKEN_PATH);
    const ageMs = Date.now() - stat.mtimeMs;
    return ageMs < MAX_TOKEN_AGE_MS;
  } catch {
    return false;
  }
}

function extractFilePaths(toolName, toolInput) {
  const paths = [];
  if (toolInput.file_path) {
    paths.push(toolInput.file_path);
  }
  if (toolName === 'MultiEdit' && Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (edit.file_path) paths.push(edit.file_path);
    }
  }
  return paths;
}

function run(inputOrRaw) {
  let input;
  try {
    input = typeof inputOrRaw === 'string'
      ? (inputOrRaw.trim() ? JSON.parse(inputOrRaw) : {})
      : (inputOrRaw || {});
  } catch {
    return { exitCode: 0 };
  }

  const toolName = input?.tool_name || '';
  const toolInput = input?.tool_input || {};

  // Only gate Write/Edit/MultiEdit
  if (toolName !== 'Write' && toolName !== 'Edit' && toolName !== 'MultiEdit') {
    return { exitCode: 0 };
  }

  const filePaths = extractFilePaths(toolName, toolInput);
  if (filePaths.length === 0) {
    return { exitCode: 0 };
  }

  // Check if any target is a gated source file
  let hasGatedFile = false;
  for (const fp of filePaths) {
    if (isAlwaysAllowed(fp)) continue;
    if (!isSourceCode(fp)) continue;
    hasGatedFile = true;
    break;
  }

  if (!hasGatedFile) {
    return { exitCode: 0 };
  }

  // Source code edit detected — check token
  if (isTokenValid()) {
    return { exitCode: 0 };
  }

  return {
    exitCode: 2,
    stderr:
      'BLOCKED [AKB Gate]: 源码编辑前需先完成 AKB 知识预读。\n' +
      '执行: Bash("~/.claude/scripts/akb-prefetch.sh \'<任务关键词>\'") 完成预读后自动解锁。\n' +
      '跳过: Bash("touch ~/.claude/.akb-gate-token") 可手动跳过。',
  };
}

module.exports = { run };

// Stdin handler
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (raw.length < MAX_STDIN) {
    raw += chunk.substring(0, MAX_STDIN - raw.length);
  }
});

process.stdin.on('end', () => {
  const result = run(raw);

  if (result.stderr) {
    process.stderr.write(result.stderr + '\n');
  }

  if (result.exitCode === 2) {
    process.exit(2);
  }
});
