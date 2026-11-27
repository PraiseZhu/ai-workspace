#!/usr/bin/env node
/**
 * handoff.mjs — Cross-runtime (Claude / Codex / Antigravity / Pi) phase handoff CLI.
 *
 * Writes compact (<= 2 KB) structured handoff notes under
 * `<AI_AGENT_ROOT>/Codex/history/handoffs/` so phase transitions and parallel
 * session forks start clean instead of relying on mid-task compaction.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VALID_RUNTIMES = ['claude', 'codex', 'antigravity', 'pi', 'unknown'];
export const VALID_PHASES = ['investigate-to-code', 'code-to-pr', 'fork', 'pause', 'custom'];
export const DEFAULT_MAX_BYTES = 2048;
export const REQUIRED_HEADINGS = [
  '## 目标',
  '## 已定结论',
  '## 当前现场',
  '## 验证状态',
  '## 下一步',
];

const MAX_CHANGED_FILES = 20;

// helpers

function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

function formatStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  return {
    filePrefix: `${y}-${m}-${d}-${hh}${mm}`,
    human: `${y}-${m}-${d} ${hh}:${mm}`,
  };
}

export function resolveAiAgentDir({
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  exists = existsSync,
} = {}) {
  if (env && typeof env.AI_AGENT_ROOT === 'string' && env.AI_AGENT_ROOT.trim()) {
    return env.AI_AGENT_ROOT.trim();
  }
  if (platform === 'win32' && exists('D:/Users/praise/AI-Agent')) {
    return 'D:/Users/praise/AI-Agent';
  }
  return join(homeDir, 'AI-Agent');
}

export function resolveHandoffDir({
  dir,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
  exists = existsSync,
} = {}) {
  if (typeof dir === 'string' && dir.trim()) {
    return resolve(dir.trim());
  }
  if (env && typeof env.AI_AGENT_HANDOFF_DIR === 'string' && env.AI_AGENT_HANDOFF_DIR.trim()) {
    return resolve(env.AI_AGENT_HANDOFF_DIR.trim());
  }
  const aiRoot = resolveAiAgentDir({ platform, homeDir, env, exists });
  return join(aiRoot, 'Codex', 'history', 'handoffs');
}

export function detectRuntime(env = process.env) {
  if (!env || typeof env !== 'object') return 'unknown';
  const explicit = String(env.HANDOFF_RUNTIME || '').trim().toLowerCase();
  if (explicit && VALID_RUNTIMES.includes(explicit)) return explicit;
  if (env.CLAUDE_SESSION_ID || env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_CI) return 'codex';
  if (env.ANTIGRAVITY_CLI || env.AGY_SESSION_ID || env.GEMINI_CLI) return 'antigravity';
  if (env.PI_SESSION_ID || env.PI_AGENT_DIR || env.PI_CODING_AGENT) return 'pi';
  return 'unknown';
}

export function toSafeSlug(raw) {
  const input = String(raw ?? '').trim();
  if (!input) {
    throw new Error('Invalid slug: expected non-empty slug, got empty string');
  }
  if (input.includes('/') || input.includes('\\') || input.includes('..') || input.startsWith('.')) {
    throw new Error(`Invalid slug: path traversal or separator is not allowed (got "${input}")`);
  }
  const cleaned = input
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned.startsWith('.')) {
    throw new Error(`Invalid slug: expected letters/digits/hyphens, got "${input}"`);
  }
  return cleaned;
}

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch {
    return null;
  }
}

export function collectGitContext(cwd = process.cwd()) {
  const resolvedCwd = resolve(cwd);
  const repoRoot = runGit(resolvedCwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) {
    return {
      cwd: resolvedCwd,
      isGit: false,
      repoRoot: null,
      branch: null,
      head: null,
      changedFiles: [],
      changedTotal: 0,
    };
  }
  const branch = runGit(resolvedCwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'detached';
  const head = runGit(resolvedCwd, ['rev-parse', '--short', 'HEAD']) || 'unborn';
  const statusOut = runGit(resolvedCwd, ['status', '--short']) || '';
  const allChanged = statusOut
    ? statusOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  return {
    cwd: resolvedCwd,
    isGit: true,
    repoRoot,
    branch,
    head,
    changedFiles: allChanged.slice(0, MAX_CHANGED_FILES),
    changedTotal: allChanged.length,
  };
}

function toBulletLines(items, fallback) {
  const clean = (Array.isArray(items) ? items : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);
  if (clean.length === 0) return [`- ${fallback}`];
  return clean.map((item) => `- ${item}`);
}

export function toHandoffMarkdown({
  slug,
  now = new Date(),
  fromRuntime = 'unknown',
  phase = 'custom',
  goal = '',
  decisions = [],
  verified = [],
  nextSteps = [],
  files = [],
  pending = [],
  git = null,
}) {
  const stamp = formatStamp(now);
  const goalText = String(goal || '').trim() || '<TODO: 一句话写清当前目标>';
  const gitInfo = git || { cwd: process.cwd(), isGit: false, changedFiles: [], changedTotal: 0 };

  const stateLines = [`- 工作目录：\`${toPosixPath(gitInfo.cwd)}\``];
  if (gitInfo.isGit) {
    stateLines.push(`- 仓库与分支：\`${toPosixPath(gitInfo.repoRoot)}\` · \`${gitInfo.branch}\` @ \`${gitInfo.head}\``);
  } else {
    stateLines.push('- 仓库与分支：非 git 目录');
  }

  const explicitFiles = (Array.isArray(files) ? files : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);
  if (explicitFiles.length > 0) {
    stateLines.push(`- 关键文件：${explicitFiles.map((f) => `\`${toPosixPath(f)}\``).join('、')}`);
  }
  if (gitInfo.changedFiles && gitInfo.changedFiles.length > 0) {
    const extra = gitInfo.changedTotal > gitInfo.changedFiles.length
      ? `（另有 ${gitInfo.changedTotal - gitInfo.changedFiles.length} 个变更未展开）`
      : '';
    stateLines.push(`- 未提交改动：${gitInfo.changedFiles.map((f) => `\`${f}\``).join('、')}${extra}`);
  }

  const blocks = [
    `# 阶段交接 · ${slug}`,
    '',
    `- 时间：${stamp.human} ｜ 来源端：\`${fromRuntime}\` ｜ 节点：\`${phase}\``,
    '',
    '## 目标',
    goalText,
    '',
    '## 已定结论',
    ...toBulletLines(decisions, '<TODO: 写清已拍板的结论或排除过的方向，避免新会话重做>'),
    '',
    '## 当前现场',
    ...stateLines,
    '',
    '## 验证状态',
    ...toBulletLines(verified, '<TODO: 已跑过哪些命令/结果，还有哪些未跑>'),
    '',
    '## 下一步',
    ...toBulletLines(nextSteps, '<TODO: 新会话第一件具体要做的事，写到文件或函数>'),
  ];

  const cleanPending = (Array.isArray(pending) ? pending : [])
    .map((s) => String(s ?? '').trim())
    .filter(Boolean);
  if (cleanPending.length > 0) {
    blocks.push('', '## 待回应请求', ...cleanPending.map((item) => `- ${item}`));
  }

  return `${blocks.join('\n')}\n`;
}

export function validateHandoffText(text, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const raw = String(text ?? '');
  const bytes = Buffer.byteLength(raw, 'utf8');
  const errors = [];

  if (bytes === 0) {
    errors.push('交接单内容为空');
  }
  if (bytes > maxBytes) {
    errors.push(`交接单体积超限：实际 ${bytes} bytes，上限 ${maxBytes} bytes（请删掉大段日志或无关背景）`);
  }

  const lines = raw.split(/\r?\n/);
  const headingPositions = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('## ')) {
      headingPositions.set(trimmed, i);
    }
  }

  for (const heading of REQUIRED_HEADINGS) {
    if (!headingPositions.has(heading)) {
      errors.push(`缺少必填段落：${heading}`);
      continue;
    }
    const startIdx = headingPositions.get(heading) + 1;
    let hasContent = false;
    for (let i = startIdx; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('## ')) break;
      if (trimmed) {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) {
      errors.push(`段落内容为空：${heading}`);
    }
  }

  if (/<TODO:/i.test(raw)) {
    errors.push('存在未填写的 <TODO:...> 占位符');
  }

  return {
    ok: errors.length === 0,
    bytes,
    maxBytes,
    errors,
  };
}

function writeAtomic(targetPath, content) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, targetPath);
}

function nextUniqueHandoffPath(dir, filePrefix, safeSlug) {
  let candidate = join(dir, `${filePrefix}-${safeSlug}.md`);
  let suffix = 2;
  while (existsSync(candidate)) {
    candidate = join(dir, `${filePrefix}-${safeSlug}-${suffix}.md`);
    suffix += 1;
  }
  return candidate;
}

export function createHandoff({
  slug,
  cwd = process.cwd(),
  dir,
  fromRuntime,
  phase = 'custom',
  goal = '',
  decisions = [],
  verified = [],
  nextSteps = [],
  files = [],
  pending = [],
  maxBytes = DEFAULT_MAX_BYTES,
  strict = false,
  now = new Date(),
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
} = {}) {
  const safeSlug = toSafeSlug(slug);
  const runtime = fromRuntime ? String(fromRuntime).trim().toLowerCase() : detectRuntime(env);
  if (!VALID_RUNTIMES.includes(runtime)) {
    throw new Error(`Invalid --from runtime: expected one of ${VALID_RUNTIMES.join('|')}, got "${runtime}"`);
  }
  const normalizedPhase = String(phase || 'custom').trim().toLowerCase();
  if (!VALID_PHASES.includes(normalizedPhase)) {
    throw new Error(`Invalid --phase: expected one of ${VALID_PHASES.join('|')}, got "${normalizedPhase}"`);
  }

  const destDir = resolveHandoffDir({ dir, platform, homeDir, env });
  const git = collectGitContext(cwd);
  const content = toHandoffMarkdown({
    slug: safeSlug,
    now,
    fromRuntime: runtime,
    phase: normalizedPhase,
    goal,
    decisions,
    verified,
    nextSteps,
    files,
    pending,
    git,
  });

  const validation = validateHandoffText(content, { maxBytes });
  if (strict && !validation.ok) {
    throw new Error(`Strict handoff validation failed: ${validation.errors.join('; ')}`);
  }

  const { filePrefix } = formatStamp(now);
  const filePath = nextUniqueHandoffPath(destDir, filePrefix, safeSlug);
  writeAtomic(filePath, content);

  return {
    filePath,
    bytes: validation.bytes,
    maxBytes,
    withinLimit: validation.bytes <= maxBytes,
    validation,
    runtime,
    phase: normalizedPhase,
  };
}

export function listHandoffs({
  dir,
  limit = 5,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
} = {}) {
  const destDir = resolveHandoffDir({ dir, platform, homeDir, env });
  if (!existsSync(destDir)) return [];

  const entries = readdirSync(destDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.'))
    .map((entry) => {
      const fullPath = join(destDir, entry.name);
      const st = statSync(fullPath);
      return {
        name: entry.name,
        filePath: fullPath,
        bytes: st.size,
        mtimeMs: st.mtimeMs,
      };
    })
    // Filenames carry only minute precision (YYYY-MM-DD-HHMM-<slug>[-N].md):
    // order by that minute stamp first (stable across machine sync), then by
    // mtime so several handoffs written within the same minute return newest-first.
    .sort((a, b) => {
      const minuteA = a.name.slice(0, 15);
      const minuteB = b.name.slice(0, 15);
      return minuteB.localeCompare(minuteA) || b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name);
    });

  return entries.slice(0, Math.max(1, limit));
}

function usageText() {
  return [
    '用法：node ~/.claude/scripts/handoff.mjs <子命令> [参数]',
    '',
    '子命令：',
    '  new <slug>    生成阶段交接单（默认写入 <AI_AGENT_ROOT>/Codex/history/handoffs/）',
    '  check <文件>  校验交接单是否齐全且 ≤2 KB',
    '  latest        查看最新交接单路径（--limit N，默认 5）',
    '  show [文件]   打印指定或最新一份交接单正文',
    '',
    'new 常用参数：',
    `  --from <${VALID_RUNTIMES.join('|')}>   来源端（可省略，自动检测）`,
    `  --phase <${VALID_PHASES.join('|')}>  切换节点`,
    '  --cwd <目录>           采集 git 现场的工作目录（默认当前目录）',
    '  --dir <目录>           覆盖交接单输出目录',
    '  --goal <文本>          当前目标（一句话）',
    '  --decision <文本>      已定结论（可重复传参）',
    '  --verified <文本>      验证状态（可重复传参）',
    '  --next <文本>          下一步第一件事（可重复传参）',
    '  --file <路径[:行号]>   关键文件（可重复传参）',
    '  --pending <文本>       用户待回应请求（可重复传参）',
    '  --max-bytes <数>       体积上限（默认 2048）',
    '  --strict               生成前强校验，缺段/超限/含 TODO 直接报错不落盘',
    '  --json                 以 JSON 输出结果',
  ].join('\n');
}

function parsePositiveInt(raw, flagName) {
  const num = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(num) || num <= 0 || String(num) !== String(raw).trim()) {
    throw new Error(`Invalid ${flagName}: expected positive integer, got "${raw}"`);
  }
  return num;
}

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    return { command: 'help' };
  }

  const command = args.shift();
  const positional = [];
  const opts = {
    decisions: [],
    verified: [],
    nextSteps: [],
    files: [],
    pending: [],
    strict: false,
    json: false,
  };

  const takeValue = (flag, idx) => {
    if (idx + 1 >= args.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return args[idx + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--help' || token === '-h') {
      return { command: 'help' };
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    switch (token) {
      case '--from':
        opts.fromRuntime = takeValue(token, i);
        i += 1;
        break;
      case '--phase':
        opts.phase = takeValue(token, i);
        i += 1;
        break;
      case '--cwd':
        opts.cwd = takeValue(token, i);
        i += 1;
        break;
      case '--dir':
        opts.dir = takeValue(token, i);
        i += 1;
        break;
      case '--goal':
        opts.goal = takeValue(token, i);
        i += 1;
        break;
      case '--decision':
        opts.decisions.push(takeValue(token, i));
        i += 1;
        break;
      case '--verified':
        opts.verified.push(takeValue(token, i));
        i += 1;
        break;
      case '--next':
        opts.nextSteps.push(takeValue(token, i));
        i += 1;
        break;
      case '--file':
        opts.files.push(takeValue(token, i));
        i += 1;
        break;
      case '--pending':
        opts.pending.push(takeValue(token, i));
        i += 1;
        break;
      case '--max-bytes':
        opts.maxBytes = parsePositiveInt(takeValue(token, i), '--max-bytes');
        i += 1;
        break;
      case '--limit':
        opts.limit = parsePositiveInt(takeValue(token, i), '--limit');
        i += 1;
        break;
      case '--strict':
        opts.strict = true;
        break;
      case '--json':
        opts.json = true;
        break;
      default:
        throw new Error(`Unknown option: "${token}". Run with --help for valid flags.`);
    }
  }

  return { command, positional, opts };
}

export function runCli(argv, { stdout = (s) => process.stdout.write(`${s}\n`), stderr = (s) => process.stderr.write(`${s}\n`) } = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr(`[handoff] ${err.message}`);
    return 2;
  }

  if (parsed.command === 'help') {
    stdout(usageText());
    return 0;
  }

  const { command, positional, opts } = parsed;

  if (command === 'new') {
    if (positional.length !== 1) {
      stderr(`[handoff] Expected exactly 1 <slug> for "new", got ${positional.length}`);
      return 2;
    }
    try {
      const res = createHandoff({
        slug: positional[0],
        cwd: opts.cwd || process.cwd(),
        dir: opts.dir,
        fromRuntime: opts.fromRuntime,
        phase: opts.phase || 'custom',
        goal: opts.goal || '',
        decisions: opts.decisions,
        verified: opts.verified,
        nextSteps: opts.nextSteps,
        files: opts.files,
        pending: opts.pending,
        maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES,
        strict: opts.strict,
      });
      if (opts.json) {
        stdout(JSON.stringify(res));
      } else {
        stdout(`[handoff] 已生成：${toPosixPath(res.filePath)} (${res.bytes}/${res.maxBytes} bytes, from=${res.runtime})`);
        if (!res.validation.ok) {
          stderr(`[handoff] 提示（尚未通过 check）：${res.validation.errors.join('；')}`);
        }
      }
      return 0;
    } catch (err) {
      stderr(`[handoff] ${err.message}`);
      return err.message.startsWith('Strict handoff validation failed') ? 1 : 2;
    }
  }

  if (command === 'check') {
    if (positional.length !== 1) {
      stderr(`[handoff] Expected exactly 1 <file> for "check", got ${positional.length}`);
      return 2;
    }
    const targetPath = resolve(positional[0]);
    if (!existsSync(targetPath)) {
      stderr(`[handoff] File not found: ${targetPath}`);
      return 1;
    }
    const content = readFileSync(targetPath, 'utf8');
    const result = validateHandoffText(content, { maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES });
    if (opts.json) {
      stdout(JSON.stringify({ filePath: targetPath, ...result }));
    } else if (result.ok) {
      stdout(`[handoff] OK: ${toPosixPath(targetPath)} (${result.bytes}/${result.maxBytes} bytes)`);
    } else {
      stderr(`[handoff] FAIL: ${toPosixPath(targetPath)} (${result.bytes}/${result.maxBytes} bytes)`);
      for (const e of result.errors) stderr(`  - ${e}`);
    }
    return result.ok ? 0 : 1;
  }

  if (command === 'latest') {
    const items = listHandoffs({ dir: opts.dir, limit: opts.limit || 5 });
    if (opts.json) {
      stdout(JSON.stringify(items));
      return 0;
    }
    if (items.length === 0) {
      stdout('[handoff] 暂无交接单');
      return 0;
    }
    for (const item of items) {
      stdout(`${toPosixPath(item.filePath)} (${item.bytes} bytes)`);
    }
    return 0;
  }

  if (command === 'show') {
    let targetPath;
    if (positional.length === 1) {
      targetPath = resolve(positional[0]);
    } else if (positional.length === 0) {
      const latest = listHandoffs({ dir: opts.dir, limit: 1 });
      if (latest.length === 0) {
        stderr('[handoff] 暂无交接单可展示');
        return 1;
      }
      targetPath = latest[0].filePath;
    } else {
      stderr(`[handoff] Expected 0 or 1 <file> for "show", got ${positional.length}`);
      return 2;
    }
    if (!existsSync(targetPath)) {
      stderr(`[handoff] File not found: ${targetPath}`);
      return 1;
    }
    stdout(readFileSync(targetPath, 'utf8').trimEnd());
    return 0;
  }

  stderr(`[handoff] Unknown command "${command}". Expected one of: new | check | latest | show`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runCli(process.argv.slice(2)));
}
