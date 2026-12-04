'use strict';

/**
 * PreToolUse hook: workspace-root-guard.js
 *
 * 守卫**多个** workspace root 的顶层结构，阻止新建违规顶层项。
 *
 * ── 判定模型（2026-08-01 重写）──────────────────────────────────────────────
 * 旧实现判的是「路径是否**直接位于** root 层」，实测漏 3 类（见 _tmp/debug/probe-guard.mjs）:
 *   ① 只守 ~/AI-Agent/Claude，不守 ~/AI-Agent → 误建过 ~/AI-Agent/capabilities/
 *   ② 深层路径隐含建顶层项: <root>/newdir/x.md 的 rel 含 "/" 就放行，
 *      但它会造出 <root>/newdir/ 这个违规顶层目录（在 Claude 工作区内也能绕过）
 *   ③ Bash 只认 mkdir/touch，重定向 > / cp / mv / git clone / tee 全放行
 * 现在判的是「**这次操作会不会碰到某个受管 root 下不在白名单里的顶层项**」:
 *   取路径相对 root 的第一段 → 过该 root 自己的 allowlist。
 *   白名单命中才放行（写进已有合法目录，天然覆盖"编辑已有文件"）。
 *   已存在的 stray 不豁免——`existsSync` 不能当通行证。
 *
 * ── 已知局限（如实声明，不冒充完备）──────────────────────────────────────
 * Bash 侧是字符串扫描，测不到: 变量拼路径（D=~/AI-Agent; mkdir $D/x）、$(...) 拼接、
 * python -c "open(...,'w')" / node -e "fs.writeFileSync" 这类解释器内写入。
 * 主防线是 Write/Edit/MultiEdit（结构化 file_path，判定可靠）；Bash 侧覆盖常见形态。
 *
 * Block log: <Claude workspace>/reference/history/workspace-audit/hook-blocks.jsonl
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const AI_AGENT = path.join(HOME, 'AI-Agent');
const CLAUDE_WS = path.join(AI_AGENT, 'Claude');
const AUDIT_LOG = path.join(CLAUDE_WS, 'reference', 'history', 'workspace-audit', 'hook-blocks.jsonl');

// 受管 root。**按路径长度降序**——深层 root 优先匹配，各用自己的 allowlist。
const ROOTS = [
  {
    dir: CLAUDE_WS,
    label: 'Claude 主工作区',
    fallback: {
      system_dirs: ['archive', 'capabilities', 'projects', 'reference'],
      root_files: ['CLAUDE.md', 'AGENTS.md', 'README.md', '.workspace-allowlist', '.DS_Store'],
      patterns: [],
    },
  },
  {
    dir: AI_AGENT,
    label: '总工作区（三 root 边界）',
    fallback: {
      system_dirs: ['Claude', 'Codex', 'TRAE', '.stfolder'],
      root_files: ['AGENTS.md', '.workspace-allowlist', '.stignore', '.DS_Store'],
      patterns: [],
    },
  },
].sort((a, b) => b.dir.length - a.dir.length);

const DEFAULT_BYPASS = ['CLAUDE_SKILL_BYPASS_ROOT', 'WORKSPACE_GUARD_OVERRIDE', 'CLAUDE_INTERNAL_BYPASS'];

// ── Allowlist parsing ────────────────────────────────────────────────────────

/** 极简 YAML: 只处理 `key:` 下的字符串列表 */
function parseAllowlist(content) {
  const result = { system_dirs: [], root_files: [], patterns: [], bypass_env: [] };
  let currentKey = null;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trimEnd();
    if (!line.trim()) continue;

    const keyMatch = line.match(/^(\w+):\s*(?:\[\s*\])?$/);
    if (keyMatch) { currentKey = keyMatch[1]; continue; }

    const itemMatch = line.match(/^\s+- "(.*)"$/) || line.match(/^\s+- (.+)$/);
    if (itemMatch && currentKey && result[currentKey] !== undefined) {
      result[currentKey].push(itemMatch[1].trim());
    }
  }
  return result;
}

const allowlistCache = new Map();
function loadAllowlist(root) {
  if (allowlistCache.has(root.dir)) return allowlistCache.get(root.dir);
  let list;
  try {
    list = parseAllowlist(fs.readFileSync(path.join(root.dir, '.workspace-allowlist'), 'utf8'));
    // 空文件/解析失败 → 退回硬编码兜底（fail-closed: 宁可用兜底也不放行一切）
    if (!list.system_dirs.length && !list.root_files.length) list = { ...root.fallback, bypass_env: [] };
  } catch {
    list = { ...root.fallback, bypass_env: [] };
  }
  if (!list.bypass_env || !list.bypass_env.length) list.bypass_env = DEFAULT_BYPASS;
  allowlistCache.set(root.dir, list);
  return list;
}

// ── 核心判定 ─────────────────────────────────────────────────────────────────

function expandPath(p) {
  if (!p || typeof p !== 'string') return null;
  let s = p.trim().replace(/^["']|["']$/g, '');
  if (s === '~') s = HOME;
  else if (s.startsWith('~/')) s = path.join(HOME, s.slice(2));
  if (!path.isAbsolute(s)) return null; // 相对路径无法可靠归属 root，交给其他守卫
  return path.normalize(s);
}

/** 路径相对 root 的第一段（顶层项名）；不在该 root 下返回 null */
function firstSegmentUnder(absPath, rootDir) {
  const rootNorm = path.normalize(rootDir);
  if (absPath !== rootNorm && !absPath.startsWith(rootNorm + path.sep)) return null;
  const rel = absPath.slice(rootNorm.length).replace(/^[/\\]+/, '');
  if (!rel) return null; // 就是 root 本身
  return rel.split(/[/\\]/)[0];
}

/**
 * 这次写入会不会在某个受管 root 下创建新的**顶层项**？
 * 返回 { root, name, target } 或 null。
 */
function rootViolation(filePath) {
  const abs = expandPath(filePath);
  if (!abs) return null;

  for (const root of ROOTS) {           // 已按长度降序: 最深的 root 先匹配
    const name = firstSegmentUnder(abs, root.dir);
    if (!name) continue;

    const target = path.join(root.dir, name);
    const allow = loadAllowlist(root);
    if (allow.system_dirs.includes(name)) return null;
    if (allow.root_files.includes(name)) return null;
    for (const pattern of allow.patterns) {
      try { if (new RegExp(pattern).test(name)) return null; } catch { /* 非法 regex 跳过 */ }
    }
    // 不在白名单的顶层项一律违规——包括已经落地的 stray。
    // 旧判定 existsSync 就放行，~/AI-Agent/AI-Agent 一旦被 Codex file_change
    // 拼出来，后续写入就成永久豁免。
    return { root, name, target };
  }
  return null;
}

// ── Bash 侧 ──────────────────────────────────────────────────────────────────

const HOME_ESC = HOME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WS_PATH_SRC = `(?:${HOME_ESC}|~)/AI-Agent/`;

// 写意图信号 A: 写命令动词（宽松，宁可多拦——被拦有 bypass env，漏放行没救）
const WRITE_VERB = /(^|[\s;&|(])(mkdir|touch|cp|mv|rsync|tee|install|ln|dd|unzip|tar|zip|npm\s+init|git\s+(clone|init|worktree\s+add)|curl[^\n]*\s-[oO]\b|wget|scp|sed\s+-i)\b/;
// 写意图信号 B: 重定向——**目标必须落在受管 root 下**才算。
// 不能只看 ">"：`ls x 2>/dev/null`、`cmd >/dev/null 2>&1` 都是纯读，早期版本在此误伤过。
const REDIRECT_TO_WS = new RegExp(`>>?\\s*["']?${WS_PATH_SRC}`);
const WS_PATH_TOKEN = new RegExp(`${WS_PATH_SRC}[^\\s'"|&;><]*`, 'g');

/**
 * 扫命令里出现的受管 root 路径，判断是否会新建顶层项。
 * 只在命令带写意图时判——纯读命令（ls/cat/grep 不存在的路径）不拦。
 */
function bashViolation(cmd) {
  if (!cmd || typeof cmd !== 'string') return null;
  if (!WRITE_VERB.test(cmd) && !REDIRECT_TO_WS.test(cmd)) return null;

  for (const m of cmd.match(WS_PATH_TOKEN) || []) {
    const v = rootViolation(m);
    if (v) return v;
  }
  return null;
}

// ── Suggestion engine ────────────────────────────────────────────────────────

function suggestPath(name, root) {
  if (root.dir === AI_AGENT) {
    return '总工作区顶层只允许 `Claude/`（主工作区）、`Codex/`（治理控制面）、`TRAE/`。'
      + '\n          业务内容放 `Claude/projects/Project <Name>/`；能力源放 `Claude/capabilities/source/`；'
      + '\n          若确实要开新顶层 root，先改 constitution（Codex/references/…personal-ai-workspace-constitution.md）';
  }
  if (!name) return '`<project>/` 或 `capabilities/source/` 等系统目录';

  const ext = path.extname(name).toLowerCase();
  const base = name.toLowerCase();

  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.mov', '.svg'].includes(ext)) return '`<project>/assets/`';
  if (['.md', '.txt', '.rst'].includes(ext)) return '`<project>/docs/` 或 `reference/`';
  if (['.json', '.yaml', '.yml', '.toml', '.ini', '.conf'].includes(ext)) return '`<project>/config/`';
  if (['.sh', '.py', '.rb', '.ts', '.js', '.mjs'].includes(ext)) return '`capabilities/source/scripts/` 或 `<project>/scripts/`';
  if (['.csv', '.jsonl', '.sqlite', '.db', '.parquet'].includes(ext)) return '`<project>/data/`';
  if (base.startsWith('debug') || base.startsWith('verify') || base.startsWith('test')) return '`<project>/_tmp/debug/`';
  if (!ext) return '若是新项目用 `new-project` skill（会建到 `projects/Project <Name>/`）；否则归入已有系统目录';
  return '`projects/<project>/` 下对应子目录，或 `capabilities/source/`、`reference/`';
}

// ── Audit log ────────────────────────────────────────────────────────────────

function logBlock(toolName, violation, sessionId) {
  try {
    const dir = path.dirname(AUDIT_LOG);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(AUDIT_LOG, JSON.stringify({
      ts: new Date().toISOString(),
      tool: toolName,
      root: violation.root.dir,
      path: violation.target,
      reason: 'root-creation',
      session: sessionId || 'unknown',
    }) + '\n');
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
  const sessionId = String(input.session_id || input.sessionId || 'unknown')
    .replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);

  const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash']);
  if (!WRITE_TOOLS.has(toolName)) return;

  for (const envVar of DEFAULT_BYPASS) {
    if (process.env[envVar]) {
      process.stderr.write(`[WorkspaceRootGuard] bypass via ${envVar} — allowing\n`);
      return;
    }
  }

  let violation = null;
  if (toolName === 'Bash') {
    violation = bashViolation(toolInput.command);
  } else {
    const fp = toolInput.file_path
      || toolInput.notebook_path
      || (Array.isArray(toolInput.edits) && toolInput.edits[0] && toolInput.edits[0].file_path);
    violation = rootViolation(fp);
  }
  if (!violation) return;

  logBlock(toolName, violation, sessionId);

  const denyReason = [
    `[WorkspaceRootGuard] ${violation.root.label}的顶层是宪法保护区，不允许新建散落文件/目录。`,
    ``,
    `试图创建顶层项：${violation.target}`,
    `建议位置：${suggestPath(violation.name, violation.root)}`,
    ``,
    `白名单：${path.join(violation.root.dir, '.workspace-allowlist')}`,
    `白名单规则见 ~/.claude/rules/workspace-structure.md，按文件类型查建议位置见 ~/.claude/rules-lib/distribution.md。`,
    `绕过方法：如确需创建，加环境变量 WORKSPACE_GUARD_OVERRIDE=1 重试`,
  ].join('\n');

  process.stderr.write(`[WorkspaceRootGuard] blocking ${toolName} → "${violation.name}" at ${violation.root.dir}\n`);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denyReason,
    },
  }));
}
