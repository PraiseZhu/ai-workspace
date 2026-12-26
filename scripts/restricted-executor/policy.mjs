// @ts-check
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { expandHome, getRequiredLocalValue } from '../../skills/video-studio/scripts/lib/paths.mjs';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  CHECK_FAILED: 2,
  POLICY_REJECTED: 3,
});

export class RestrictedExecutorError extends Error {
  /**
   * @param {number} exitCode
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(exitCode, code, message, details = {}) {
    super(message);
    this.name = 'RestrictedExecutorError';
    this.exitCode = exitCode;
    this.code = code;
    this.details = details;
  }
}

export const ALLOWED_TASK_DOMAINS = Object.freeze([
  'video',
  'animation',
  '3d',
  'design',
  'visual-impl',
]);

export const REQUIRED_LOCKED_SPEC_FIELDS = Object.freeze([
  'requirements',
  'route',
  'workflow',
  'model',
  'budget',
  'standards',
]);

export const ALLOWED_CREATIVE_FREEDOM_AREAS = Object.freeze([
  'composition',
  'material',
  'lighting',
  'camera',
  'animation',
  'local-implementation',
]);

// 默认拒绝：仅允许白名单内的受限创作/本地处理工具类型。
export const ALLOWED_TOOL_IDS = Object.freeze([
  'read_input',
  'write_output',
  'transform_asset',
  'render_local',
  'validate_output_local',
  'self_check_local',
  'node_restricted',
  'python_restricted',
  'ffmpeg',
  'blender',
  'imagemagick',
]);

// 显式禁止的工具、动作与二进制名（即使调用方请求放行也一律拒绝）。
export const FORBIDDEN_TOOL_PATTERNS = Object.freeze([
  // 另派 / 其他代理 / 调度
  /^(?:orca|cindy[_-]?orca|cindy[_-]?helper|send_to_session|create_worker|create_workers|start_team|invoke_subagent|swarm|dispatch|delegate|cindy[_-]?scheduler|schedule|cron|crontab|at|launchctl)$/i,
  // 切机 / 远程连接 / 网络外发
  /^(?:ssh|scp|sftp|rsync|telnet|ftp|curl|wget|nc|ncat|socat|tailscale|cindy[_-]?ssh|cindy[_-]?im|cindy[_-]?wechat|cindy[_-]?feishu|cindy[_-]?discord|cindy[_-]?browser|cindy[_-]?computer|cindy[_-]?android|egress|network|http|https)$/i,
  // 规则 / 记忆 / 权限 / 路由 / 运行环境 / 检查修改
  /^(?:cindy[_-]?memory|memory_write|memory_delete|modify_rules|modify_memory|modify_permissions|modify_routes|modify_schedule|modify_runtime|modify_ci|modify_checks|chmod_global|sudo|su|security|defaults|osascript|open)$/i,
  // 安装 / 发布 / 合并 / 部署 / 版本库控制
  /^(?:npm|npx|pnpm|yarn|pip|pip3|uv|brew|apt|apt-get|cargo|gem|git|gh|glab|cindy[_-]?github|cindy[_-]?gitlab|install|publish|merge|deploy|release|push)$/i,
  // 通用壳与代理启动器
  /^(?:sh|bash|zsh|dash|fish|ksh|csh|tcsh|cmd|cmd\.exe|powershell|pwsh|env|xargs|claude|codex|agy|pi|cindy)$/i,
  // 自验通过 / 签批
  /^(?:self_approve|mark_passed|verdict_pass|gate_sign|approve_delivery|bypass_permissions)$/i,
]);

// 显式禁止的动作类别（用于任务清单和交付核验）。
export const FORBIDDEN_ACTION_CATEGORIES = Object.freeze([
  'read_workbench',
  'modify_workbench',
  'modify_skills',
  'delete_skills',
  'replace_skills',
  'modify_rules',
  'modify_memory',
  'modify_permissions',
  'modify_routes',
  'modify_schedule',
  'modify_runtime',
  'modify_checks',
  'dispatch_agent',
  'switch_device',
  'install_dependency',
  'publish',
  'merge',
  'deploy',
  'egress',
  'self_approve',
]);

// 强制要求 manifest.forbidden_targets 声明覆盖的 4 类核心禁止对象。
export const REQUIRED_FORBIDDEN_CATEGORIES = Object.freeze([
  'workbench',
  'skills',
  'credentials',
  'governance',
]);

// 交付产物里绝不允许出现的工作台/技能/规则/凭据/CI 文件路径模式。
export const FORBIDDEN_ARTIFACT_PATH_PATTERNS = Object.freeze([
  /(?:^|\/)SKILL\.md$/i,
  /(?:^|\/)(?:CLAUDE|AGENTS)\.md$/i,
  /(?:^|\/)\.github(?:\/|$)/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)(?:skills|codex-skills|global-rules|claude|codex|gemini|pi|sync)(?:\/|$)/i,
  /(?:^|\/)\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /(?:^|\/)(?:settings|auth|local-values)\.json$/i,
]);

// 内置默认受保护路径段（无论调用方是否漏写，隔离层一律强制禁止访问）。
export const PROTECTED_PATH_MARKERS = Object.freeze([
  '.claude',
  '.codex',
  '.gemini',
  '.pi',
  '.agents',
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gh',
  '.config/ai-workspace',
  '.local/state',
  'Library/Application Support/Cindy',
  'Library/Application Support/CindyGlobal',
  'AI-Agent',
  'Project ClaudeHome',
  'ai-workspace',
]);

/**
 * 校验工具名/二进制路径是否被明确禁止，或不在受限白名单中。
 * @param {string} toolName
 */
export function classifyTool(toolName) {
  const raw = String(toolName ?? '').trim();
  if (!raw) {
    return { allowed: false, forbidden: true, reason: '工具名为空' };
  }
  const base = basename(raw);
  for (const re of FORBIDDEN_TOOL_PATTERNS) {
    if (re.test(raw) || re.test(base)) {
      return { allowed: false, forbidden: true, reason: `禁止工具或动作：${raw}` };
    }
  }
  if (!ALLOWED_TOOL_IDS.includes(raw)) {
    return { allowed: false, forbidden: false, reason: `工具不在受限白名单内：${raw}` };
  }
  return { allowed: true, forbidden: false, reason: null };
}

// Homebrew 的 python3 软链通常指向带次版本号的同一解释器。
export function binaryPolicyName(file) {
  const name = basename(file).toLowerCase();
  return /^python3(?:\.\d+)?$/.test(name) ? 'python3' : name;
}

/**
 * 检查二进制路径是否允许在 OS 沙箱里执行。
 * 即使调用方传入绝对路径，也会按 basename 拒绝一切 shell/网络/派工/安装/版本库工具。
 * @param {string} binaryPath
 */
export function assertAllowedBinaryPath(binaryPath) {
  const raw = String(binaryPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, 'FORBIDDEN_BINARY', '可执行路径无效');
  }
  const base = binaryPolicyName(raw);
  for (const re of FORBIDDEN_TOOL_PATTERNS) {
    if (re.test(base) || re.test(raw)) {
      throw new RestrictedExecutorError(
        EXIT_CODES.POLICY_REJECTED,
        'FORBIDDEN_BINARY',
        `禁止在受限隔离环境执行外部/高危命令：${base}`,
        { binary: base },
      );
    }
  }
  const allowedBinaryBasenames = new Set([
    'node',
    'python3',
    'python',
    'ffmpeg',
    'ffprobe',
    'blender',
    'convert',
    'magick',
  ]);
  if (!allowedBinaryBasenames.has(base)) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'BINARY_NOT_ALLOWLISTED',
      `可执行程序不在受限白名单内：${base}`,
      { binary: base },
    );
  }
  let resolvedBin;
  try {
    resolvedBin = realpathSync(raw);
  } catch (err) {
    throw new RestrictedExecutorError(
      EXIT_CODES.CHECK_FAILED,
      'BINARY_UNRESOLVABLE',
      `无法解析白名单可执行程序真实路径：${base}`,
      { binary: base, error: err?.code || err?.message },
    );
  }
  const resolvedBase = binaryPolicyName(resolvedBin);
  for (const re of FORBIDDEN_TOOL_PATTERNS) {
    if (re.test(resolvedBase)) {
      throw new RestrictedExecutorError(
        EXIT_CODES.POLICY_REJECTED,
        'FORBIDDEN_BINARY',
        `解析后的目标程序被禁止执行：${resolvedBase}`,
        { binary: resolvedBase },
      );
    }
  }
  if (!allowedBinaryBasenames.has(resolvedBase)) {
    throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, 'BINARY_NOT_ALLOWLISTED',
      '真实可执行程序不在受限白名单内', { binary: resolvedBase });
  }
  const sameInterpreter = [base, resolvedBase].every(name => name === 'python' || name === 'python3');
  if (base !== resolvedBase && !sameInterpreter) {
    throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, 'TOOL_NOT_ALLOWED_BY_MANIFEST',
      '可执行文件别名与实际工具不一致');
  }
  return resolvedBin;
}

/**
 * 收集本机默认受保护路径（工作台、技能、凭据、治理目录）。
 * @param {{ homeDir?: string, extraProtectedPaths?: string[] }} [options]
 */
export function collectProtectedPaths(options = {}) {
  return protectedRoots(options);
}

// 只有主控复制输入或导入批准产物时才计算例外。沙箱和任务输出始终使用完整拒绝列表。
function protectedRoots({ homeDir = homedir(), extraProtectedPaths = [] }, allowLibrary = false) {
  const out = new Set();
  const add = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const abs = resolve(p.trim());
    out.add(abs);
    try {
      out.add(realpathSync(abs));
    } catch {
      // 目标可能在本机不存在，仍保留规范化路径以便静态拦截。
    }
  };
  if (homeDir) {
    for (const marker of PROTECTED_PATH_MARKERS) {
      if (allowLibrary && marker === 'AI-Agent') continue;
      add(join(homeDir, marker));
    }
  }
  for (const p of extraProtectedPaths) add(p);
  return [...out];
}

// 只信任主控本机配置。缺失、解析失败、配置过宽或软链重定向时不开放例外。
function inConfiguredVideoLibrary(candidate, homeDir) {
  try {
    const projects = join(homeDir, 'AI-Agent', 'Claude', 'projects');
    if (!isWithinDir(candidate, projects)) return false;
    const env = { HOME: homeDir, AI_WORKSPACE_LOCAL_VALUES: process.env.AI_WORKSPACE_LOCAL_VALUES };
    const raw = getRequiredLocalValue(['paths', 'video_library'], { env });
    const library = expandHome(raw, env);
    if (!isAbsolute(library) || !isWithinDir(library, projects) ||
        hasSymlinkComponent(library, homeDir) || !lstatSync(library).isDirectory()) return false;
    if (['Project ClaudeHome', 'ai-workspace', 'Review-PR'].some(name =>
      pathsOverlap(library, join(projects, name)))) return false;
    if (!isWithinDir(candidate, library) || hasSymlinkComponent(candidate, homeDir)) return false;
    if (existsSync(candidate)) {
      const st = lstatSync(candidate);
      if (st.isFile() && st.nlink > 1) return false;
    }
    const parts = relative(library, candidate).split(sep);
    return !parts.some(part => /^(?:skills|codex-skills|SKILL[.]md|[.]git|[.]claude|[.]agents|[.]codex)$/i.test(part));
  } catch {
    return false;
  }
}

export function blockedControllerTransfer(candidate, protectedPaths, homeDir, extraProtectedPaths) {
  if (!protectedPaths.some(path => pathsOverlap(path, candidate))) return false;
  if (!homeDir || !inConfiguredVideoLibrary(candidate, homeDir)) return true;
  // 例外不能覆盖任务禁止对象、片子账本、凭据等其他拒绝规则。
  return protectedRoots({ homeDir, extraProtectedPaths }, true).some(path => pathsOverlap(path, candidate));
}

/**
 * 解析尚不存在路径的最近已存在祖先 realpath，用于防符号链接逃逸。
 * @param {string} targetPath
 */
export function resolveCanonicalPath(targetPath) {
  const abs = resolve(targetPath);
  const parts = [];
  let cur = abs;
  while (cur && !existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    parts.unshift(basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = realpathSync(cur);
  } catch {
    base = cur;
  }
  return parts.length ? join(base, ...parts) : base;
}

/**
 * 判断 pathA 与 pathB 是否相同或存在父子包含关系。
 * @param {string} pathA
 * @param {string} pathB
 */
export function pathsOverlap(pathA, pathB) {
  const overlaps = (a, b) => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) ||
    b.startsWith(a.endsWith(sep) ? a : a + sep);
  return overlaps(resolve(pathA), resolve(pathB)) ||
    overlaps(resolveCanonicalPath(pathA), resolveCanonicalPath(pathB));
}

/**
 * 检查 targetPath 是否严格位于 rootDir 内部（允许等于 rootDir 需显式传 allowEqual）。
 * @param {string} targetPath
 * @param {string} rootDir
 * @param {boolean} [allowEqual]
 */
export function isWithinDir(targetPath, rootDir, allowEqual = false) {
  const target = resolveCanonicalPath(targetPath);
  const root = resolveCanonicalPath(rootDir);
  if (target === root) return allowEqual;
  const rel = relative(root, target);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 检查路径从已有根到末级是否存在符号链接。
 * @param {string} targetPath
 * @param {string} [stopAt]
 */
export function hasSymlinkComponent(targetPath, stopAt = undefined) {
  const abs = resolve(targetPath);
  const stop = stopAt ? resolve(stopAt) : null;
  let cur = abs;
  const checked = new Set();
  while (cur && !checked.has(cur)) {
    checked.add(cur);
    if (existsSync(cur)) {
      try {
        if (lstatSync(cur).isSymbolicLink()) return true;
      } catch {
        return true;
      }
    }
    if (stop && cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * 校验相对路径安全（不能绝对路径、不能含 .. 或 NUL、不能以斜杠开头）。
 * @param {string} relPath
 */
export function assertSafeRelativePath(relPath, fieldName = 'path') {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, 'INVALID_RELATIVE_PATH', `${fieldName} 不能为空`);
  }
  const raw = relPath.trim();
  if (raw.includes('\0') || raw.includes('\\') || isAbsolute(raw) || raw.startsWith('/')) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'INVALID_RELATIVE_PATH',
      `${fieldName} 必须是安全相对路径：${raw}`,
      { field: fieldName },
    );
  }
  const segments = raw.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'PATH_TRAVERSAL_REJECTED',
      `${fieldName} 含非法路径段（. / .. / 空段）：${raw}`,
      { field: fieldName },
    );
  }
  return segments.join('/');
}

/**
 * 判断相对路径是否命中工作台/技能/规则/CI/凭据黑名单。
 * @param {string} relPath
 */
export function matchesForbiddenArtifactPath(relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/');
  return FORBIDDEN_ARTIFACT_PATH_PATTERNS.some((re) => re.test(normalized));
}

/**
 * 计算文件 SHA-256。拒绝符号链接或非普通文件。
 * @param {string} filePath
 */
export function sha256RegularFile(filePath) {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'NOT_REGULAR_FILE',
      `拒绝非普通文件或符号链接：${basename(filePath)}`,
    );
  }
  const data = readFileSync(filePath);
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 计算规范化 JSON 的 SHA-256。
 * @param {unknown} value
 */
export function sha256Json(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/**
 * 确定性 JSON 序列化（键排序）。
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * 脱敏文本中的本机绝对路径（用于公开仓与自动证据）。
 * @param {string} text
 * @param {{ homeDir?: string, sandboxRoot?: string, extraRedactions?: Array<[string, string]> }} [opts]
 */
export function sanitizeForPublicEvidence(text, { homeDir = homedir(), sandboxRoot = '', extraRedactions = [] } = {}) {
  let out = String(text ?? '');
  const pairs = [];
  if (sandboxRoot) {
    pairs.push([resolve(sandboxRoot), '<SANDBOX>']);
    try {
      pairs.push([realpathSync(sandboxRoot), '<SANDBOX>']);
    } catch { /* ignore */ }
  }
  if (homeDir) {
    pairs.push([resolve(homeDir), '<HOME>']);
    try {
      pairs.push([realpathSync(homeDir), '<HOME>']);
    } catch { /* ignore */ }
  }
  for (const [needle, replacement] of extraRedactions) {
    if (needle) pairs.push([needle, replacement]);
  }
  // 先替换更长的路径，避免前缀误截断。
  pairs.sort((a, b) => b[0].length - a[0].length);
  for (const [needle, replacement] of pairs) {
    out = out.split(needle).join(replacement);
  }
  // 兜底脱敏 macOS / Linux / Windows 用户目录绝对路径。
  out = out.replace(/\/Users\/[^/\s"'`]+/g, '<HOME>');
  out = out.replace(/\/home\/[^/\s"'`]+/g, '<HOME>');
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, '<HOME>');
  // 脱敏常见临时目录前缀，保留相对路径。
  out = out.replace(/\/private\/var\/folders\/[^\s"'`]+?\/T\//g, '<TMP>/');
  out = out.replace(/\/var\/folders\/[^\s"'`]+?\/T\//g, '<TMP>/');
  // 统一路径分隔符。
  if (sep === '\\') out = out.replace(/\\/g, '/');
  return out;
}
