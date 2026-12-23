#!/usr/bin/env node
/**
 * workbench-graybox.mjs — Deterministic graybox e2e verifier for PraiseZhu/ai-workspace pull requests (G1-G6).
 * Skills (skills/, codex-skills/) live in this repo since PraiseZhu/ai-workspace#242, so one kind covers them too.
 *
 * Exports pure judgment helpers (`evaluateClaudeDoctorOutput`, `evaluateCodexDoctorOutput`,
 * `extractTomlTopLevelString`, `evaluateApplyPaths`, `diffNormalizedApplySummary`, etc.)
 * for unit tests and reuse by sync-fleet post-sync selfcheck (#144).
 */

import { isMain } from '../../skills/approve-exec/scripts/lib/common.mjs';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASK_WORKFLOW_LINKS } from '../../sync/apply-harness-live.mjs';
import { detectDeviceName, loadRoutesSpec } from '../../sync/apply-model-groups.mjs';
import { parseTomlStrict } from '../../sync/toml-validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_AI_WORKSPACE_ROOT = resolve(HERE, '../..');

export function detectDefaultDevice({
  env = process.env,
  host = hostname(),
  routesRepoRoot = DEFAULT_AI_WORKSPACE_ROOT,
} = {}) {
  try {
    const spec = loadRoutesSpec(routesRepoRoot, { resolveLocalValues: false });
    const detected = detectDeviceName(spec, { env, host });
    if (detected) return detected;
  } catch {
    // Fall back to m3max if routes spec cannot be loaded
  }
  return 'm3max';
}

export const CLAUDE_PERMISSION_RULE_MARKER = 'Permission rules that may not work as written';

const VALID_KINDS = new Set(['ai-workspace']);

const TASK_WORKFLOW_REPO_TO_RUNTIME = new Map(
  Object.entries(TASK_WORKFLOW_LINKS).map(([runtimePath, repoPath]) => [repoPath, runtimePath]),
);

const CLAUDE_SYNCED_SUBDIRS = new Set([
  'rules',
  'rules-lib',
  'hooks',
  'scripts',
  'agents',
  'commands',
  'templates',
  'statusline-bridge',
]);

export function formatHelp() {
  return [
    'Usage: node scripts/e2e/workbench-graybox.mjs [options]',
    '',
    'Deterministic graybox e2e runner for PraiseZhu/ai-workspace (rules, sync, skills).',
    '',
    'Options:',
    '  --repo-dir <dir>         Target PR worktree or checkout directory (default: cwd)',
    '  --kind <kind>            Repository kind: ai-workspace (default; skills/ and codex-skills/ included)',
    '  --base <ref>             Git base ref for diff/comparison (default: origin/main)',
    '  --device <name>          Device passed to apply-harness-live.mjs (default: auto-detected from host, fallback m3max)',
    '  --json                   Print machine-readable JSON report to stdout',
    '  --help, -h               Print this usage message and exit 0',
    '',
    'Checks:',
    '  G1  Temp HOME assembly (PR vs base) + path isolation + JSON diff correspondence',
    '  G2  Claude config selfcheck (claude doctor output and macOS isolation)',
    '  G3  Codex config selfcheck (codex doctor --json non-network checks + top-level model)',
    '  G4  Antigravity config (skip: covered by W2 unit tests)',
    '  G5  PR-changed script execute-bit check + installed --help smoke / syntax check',
    '  G6  PC (praise-playstation) dry-run assembly via ~/.claude/scripts/fleet/fleet-pr-test.sh (light lane, no',
    '      queueing) when the PR touches sync/, codex/, gemini/, pi/ or claude/settings* (skip otherwise; ai-workspace only)',
    '',
    'Exit codes:',
    '  0   All executed checks passed (skip allowed)',
    '  1   One or more checks failed',
    '  2   Invalid CLI arguments',
  ].join('\n');
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    repoDir: process.cwd(),
    kind: 'ai-workspace',
    base: 'origin/main',
    device: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--repo-dir' || arg === '--kind' || arg === '--base' || arg === '--device') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--repo-dir') opts.repoDir = next;
      else if (arg === '--kind') opts.kind = next;
      else if (arg === '--base') opts.base = next;
      else if (arg === '--device') opts.device = next;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (!opts.help && !VALID_KINDS.has(opts.kind)) {
    throw new Error(`Invalid --kind "${opts.kind}"; expected "ai-workspace"`);
  }

  return opts;
}

export function stripAnsi(text) {
  if (typeof text !== 'string') return '';
  // Strip OSC (ESC ] ... BEL/ST) and CSI (ESC [ ... final byte) sequences.
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

// G2 checks the staged configuration, not the user's login keychain. Never forward
// security commands or record their arguments. Only emulate doctor's disposable probe.
function runClaudeDoctor(claudeBin, cwd, home, env) {
  const childEnv = fixtureEnv(env, home);
  const options = { cwd, env: childEnv, encoding: 'utf8', timeout: 30000 };
  if (process.platform !== 'darwin') return spawnSync(claudeBin, ['doctor'], options);

  const bin = mkdtempSync(join(dirname(home), 'doctor-bin-'));
  writeFileSync(join(bin, 'security'), `#!/bin/sh
case "$1" in
  find-generic-password) exit 44 ;;
  -i)
    IFS= read -r line
    case "$line" in
      'add-generic-password -U -a "'*'" -s "Claude Code-doctor-probe" -X "70726f6265"')
        : > "$0.probe" && exit 0 ;;
    esac ;;
  delete-generic-password)
    if [ "$5" = 'Claude Code-doctor-probe' ] && [ -f "$0.probe" ]; then exit 0; fi ;;
esac
: > "$0.blocked"
exit 1
`, { mode: 0o700 });
  childEnv.PATH = `${bin}:${env.PATH ?? process.env.PATH}`;
  // Also deny execution by absolute path if the CLI changes how it spawns security.
  const profile = '(version 1)(allow default)(deny process-exec (literal "/usr/bin/security"))';
  const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, claudeBin, 'doctor'], options);
  if (existsSync(join(bin, 'security.blocked'))) {
    result.error = new Error('已拦截未识别的钥匙串操作，请检查 claude doctor 版本');
  }
  if (!result.error && result.status !== 0) {
    result.error = new Error(`macOS 隔离自检退出异常 (${result.signal ?? result.status})`);
  }
  if (existsSync(join(bin, 'security.probe'))) result.keychainProbe = 'isolated';
  return result;
}

/**
 * G2 pure judge (exported for #144 reuse).
 * Intentionally ignores exit code because `claude doctor` returns 0 even with broken permission rules.
 */
export function evaluateClaudeDoctorOutput(outputText) {
  if (typeof outputText !== 'string') {
    return {
      status: 'fail',
      ok: false,
      issues: ['claude doctor 输出为空'],
      reason: 'claude doctor 输出为空',
    };
  }

  const clean = stripAnsi(outputText);
  if (clean.trim().length === 0) {
    return {
      status: 'fail',
      ok: false,
      issues: ['claude doctor 输出为空'],
      reason: 'claude doctor 输出为空',
    };
  }
  const lines = clean.split(/\r?\n/);
  const markerIdx = lines.findIndex((line) => line.includes(CLAUDE_PERMISSION_RULE_MARKER));
  if (markerIdx >= 0) {
    const issues = [lines[markerIdx].trim()];
    for (let i = markerIdx + 1; i < lines.length; i += 1) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (trimmed === '') break;
      if (/^[-*•]\s/.test(trimmed) || /^\s+/.test(raw)) {
        issues.push(trimmed);
      } else {
        break;
      }
    }
    return {
      status: 'fail',
      ok: false,
      issues,
      reason: `检测到无效权限规则: ${CLAUDE_PERMISSION_RULE_MARKER}`,
    };
  }

  if (/macOS Keychain is (?:not writable|unavailable|locked)|default keychain could not be found|\bSecKeychain\w*:[^\n]*-25307/i.test(clean)) {
    const reason = 'claude doctor 报告钥匙串不可用，请检查执行环境';
    return { status: 'fail', ok: false, issues: [reason], reason };
  }
  return {
    status: 'pass',
    ok: true,
    issues: [],
    reason: 'claude doctor 未发现无效权限规则',
  };
}

/**
 * Extract a top-level string value (before any `[table]` or `[[array]]` header) from TOML.
 * Validates TOML syntax strictly via parseTomlStrict first.
 */
export function extractTomlTopLevelString(tomlText, keyName) {
  if (typeof tomlText !== 'string') {
    return { ok: false, found: false, value: null, error: 'TOML 内容不是字符串' };
  }
  try {
    parseTomlStrict(tomlText);
  } catch (err) {
    return {
      ok: false,
      found: false,
      value: null,
      error: String(err?.message || err || 'invalid-toml'),
    };
  }

  const src = tomlText.replace(/\r\n/g, '\n');
  let i = 0;
  const len = src.length;

  const skipWs = () => {
    while (i < len && (src[i] === ' ' || src[i] === '\t')) i += 1;
  };
  const skipComment = () => {
    if (src[i] === '#') {
      while (i < len && src[i] !== '\n') i += 1;
    }
  };
  const decodeBasicEscape = () => {
    const next = src[i + 1];
    if (next === 'b') { i += 2; return '\b'; }
    if (next === 't') { i += 2; return '\t'; }
    if (next === 'n') { i += 2; return '\n'; }
    if (next === 'f') { i += 2; return '\f'; }
    if (next === 'r') { i += 2; return '\r'; }
    if (next === '"' || next === '\\') { i += 2; return next; }
    if (next === 'u') {
      const hex = src.slice(i + 2, i + 6);
      i += 6;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    if (next === 'U') {
      const hex = src.slice(i + 2, i + 10);
      i += 10;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    i += 2;
    return next ?? '';
  };
  const readBasicString = () => {
    i += 1; // opening "
    let out = '';
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        out += decodeBasicEscape();
        continue;
      }
      if (ch === '"') {
        i += 1;
        return out;
      }
      out += ch;
      i += 1;
    }
    return out;
  };
  const readLiteralString = () => {
    i += 1; // opening '
    let out = '';
    while (i < len && src[i] !== "'") {
      out += src[i];
      i += 1;
    }
    if (src[i] === "'") i += 1;
    return out;
  };
  const readMultilineString = (delim) => {
    const quoteChar = delim[0];
    const isBasic = quoteChar === '"';
    i += 3;
    if (src[i] === '\n') i += 1;
    let out = '';
    while (i < len) {
      if (isBasic && src[i] === '\\') {
        // Line-ending backslash trims newline and following whitespace/newlines per TOML 1.0
        let j = i + 1;
        while (j < len && (src[j] === ' ' || src[j] === '\t')) j += 1;
        if (src[j] === '\n') {
          i = j + 1;
          while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n')) i += 1;
          continue;
        }
        out += decodeBasicEscape();
        continue;
      }
      if (src.startsWith(delim, i)) {
        let q = 0;
        while (i + q < len && src[i + q] === quoteChar) q += 1;
        // TOML 1.0 allows 3..5 consecutive quotes at the end of a multiline string;
        // the extra (q - 3) quotes belong to the string content.
        i += q;
        out += quoteChar.repeat(q - 3);
        return out;
      }
      out += src[i];
      i += 1;
    }
    return out;
  };
  const skipRestOfValue = () => {
    let bracketDepth = 0;
    let braceDepth = 0;
    while (i < len) {
      const ch = src[i];
      if (src.startsWith('"""', i)) { readMultilineString('"""'); continue; }
      if (src.startsWith("'''", i)) { readMultilineString("'''"); continue; }
      if (ch === '"') { readBasicString(); continue; }
      if (ch === "'") { readLiteralString(); continue; }
      if (ch === '#') { skipComment(); continue; }
      if (ch === '[') { bracketDepth += 1; i += 1; continue; }
      if (ch === ']') { if (bracketDepth > 0) bracketDepth -= 1; i += 1; continue; }
      if (ch === '{') { braceDepth += 1; i += 1; continue; }
      if (ch === '}') { if (braceDepth > 0) braceDepth -= 1; i += 1; continue; }
      if (ch === '\n' && bracketDepth === 0 && braceDepth === 0) {
        i += 1;
        return;
      }
      i += 1;
    }
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = src[i];
    if (ch === '\n') { i += 1; continue; }
    if (ch === '#') { skipComment(); if (src[i] === '\n') i += 1; continue; }
    // First table / array-of-tables header ends the TOML top-level section.
    if (ch === '[') break;

    let key = '';
    if (ch === '"') {
      key = readBasicString();
    } else if (ch === "'") {
      key = readLiteralString();
    } else {
      while (i < len && /[A-Za-z0-9_.-]/.test(src[i])) {
        key += src[i];
        i += 1;
      }
    }
    skipWs();
    if (src[i] !== '=') {
      skipRestOfValue();
      continue;
    }
    i += 1; // '='
    skipWs();

    if (key === keyName) {
      if (src.startsWith('"""', i)) {
        return { ok: true, found: true, value: readMultilineString('"""') };
      }
      if (src.startsWith("'''", i)) {
        return { ok: true, found: true, value: readMultilineString("'''") };
      }
      if (src[i] === '"') {
        return { ok: true, found: true, value: readBasicString() };
      }
      if (src[i] === "'") {
        return { ok: true, found: true, value: readLiteralString() };
      }
      return { ok: true, found: true, value: null };
    }
    skipRestOfValue();
  }

  return { ok: true, found: false, value: null };
}

const CODEX_UPDATES_LOCAL_OK_SUMMARY = 'update configuration is locally consistent';
// #145 SC7: on macOS `codex doctor` sometimes cannot read the unified security log and reports this exact warning;
// seconds later the same check is ok. It is a local runtime state, not a config problem, so it is recorded, not failed.
const WINDOWS_HOST_NOTICES = new Map([
  ['git.worktree.dev_drive', 'this worktree is not on a Windows Dev Drive; moving it to a trusted Dev Drive can significantly improve repository and filesystem performance'],
  ['security.endpoint', 'endpoint protection detected; Codex exclusions are unverified'],
]);

const CODEX_RUNTIME_ONLY_WARNINGS = new Map([
  ['desktop.security.enforcement', 'recent macos security enforcement history was unavailable'],
]);

// #152: G3 runs `codex doctor --json` under an isolated temporary HOME (`prHome`) without copying real
// `~/.codex/auth.json` or `~/.npmrc`. These exact failures reflect that isolated HOME / host npm prefix,
// not a Codex config error. Ignored ONLY when `options.isolatedHome === true` so real-HOME selfcheck
// in `sync/sync-fleet.mjs` continues to fail on missing auth or broken installs.
const CODEX_ISOLATED_HOME_ENV_CHECKS = new Map([
  ['auth.credentials', 'no Codex credentials were found'],
  ['installation', 'npm install -g @openai/codex would update a different install'],
  ['updates.status', 'update would target a different npm install'],
]);

function isNetworkOrNon2xxProbeError(probeValue) {
  if (typeof probeValue !== 'string') return false;
  const text = probeValue.trim();
  if (!text) return false;
  // HTTP status outside 2xx (e.g. HTTP 403 Forbidden, HTTP 429 Too Many Requests, HTTP 502 Bad Gateway)
  const httpMatch = text.match(/\bHTTP\s+(\d{3})\b/i);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    return code < 200 || code >= 300;
  }
  // curl wording (codex 0.145.0 on m4-pro, 12-10): `curl: (56) The requested URL returned error: 403`
  const curlMatch = text.match(/\breturned error:\s*(\d{3})\b/i);
  if (curlMatch) {
    const code = Number(curlMatch[1]);
    return code < 200 || code >= 300;
  }
  if (/\bCould not resolve (?:host|proxy)\b/i.test(text)) return true;
  // Unambiguous transport/network failure codes & phrases
  if (
    /\b(?:timed?\s*out|timeout|enotfound|eai_again|econnrefused|econnreset|enetunreach|ehostunreach|etimedout|err_network|fetch\s+failed|no\s+route\s+to\s+host)\b/i.test(
      text,
    )
  ) {
    return true;
  }
  // Transport subjects must be paired with an explicit error/failure qualifier (never bare neutral words)
  const netSubject = '(?:network|dns|tls|ssl|socket|handshake|connect(?:ion)?)';
  const errQual =
    '(?:fail(?:ed|ure)?|errors?|refused|reset|timeout|timed?\\s*out|unreachable|closed|denied|rejected|aborted|broken|unavailable)';
  return (
    new RegExp(`\\b${netSubject}(?:\\s+\\w+){0,2}\\s+${errQual}\\b`, 'i').test(text) ||
    new RegExp(`\\b${errQual}(?:\\s+(?:to|in|on|during|with))?\\s+${netSubject}\\b`, 'i').test(text)
  );
}

function getIgnoredCodexUpdateProbe(id, status, summary, item) {
  if (id !== 'updates.status') return null;
  if (status !== 'warning') return null;
  if (summary !== CODEX_UPDATES_LOCAL_OK_SUMMARY) return null;
  const details = item && typeof item.details === 'object' && item.details !== null ? item.details : null;
  const probe = details ? details['latest version probe'] : null;
  if (!isNetworkOrNon2xxProbeError(probe)) return null;
  return String(probe).trim();
}

/**
 * G3 pure judge (exported for #144 reuse).
 * Validates `codex doctor --json` non-network checks and optional `config.toml` top-level `model`.
 */
export function evaluateCodexDoctorOutput(input, options = {}) {
  let parsed = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return {
        status: 'fail',
        ok: false,
        issues: ['codex doctor --json 输出为空'],
        nonNetworkFailures: [],
        ignoredNetworkChecks: [],
        ignoredUpdateProbes: [],
        ignoredRuntimeChecks: [],
        ignoredEnvChecks: [],
        topLevelModel: null,
        expectedModel: options.expectedModel ?? null,
        reason: 'codex doctor --json 输出为空',
      };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        status: 'fail',
        ok: false,
        issues: [`codex doctor --json JSON 解析失败: ${err.message}`],
        nonNetworkFailures: [],
        ignoredNetworkChecks: [],
        ignoredUpdateProbes: [],
        ignoredRuntimeChecks: [],
        ignoredEnvChecks: [],
        topLevelModel: null,
        expectedModel: options.expectedModel ?? null,
        reason: `codex doctor --json JSON 解析失败: ${err.message}`,
      };
    }
  }

  if (!parsed || typeof parsed !== 'object' || !parsed.checks || typeof parsed.checks !== 'object') {
    return {
      status: 'fail',
      ok: false,
      issues: ['codex doctor --json 缺少 checks 字段'],
      nonNetworkFailures: [],
      ignoredNetworkChecks: [],
      ignoredUpdateProbes: [],
      ignoredRuntimeChecks: [],
      ignoredEnvChecks: [],
      topLevelModel: null,
      expectedModel: options.expectedModel ?? null,
      reason: 'codex doctor --json 缺少 checks 字段',
    };
  }

  const checkEntries = Array.isArray(parsed.checks)
    ? parsed.checks.map((item, idx) => [String(item?.id ?? idx), item])
    : Object.entries(parsed.checks);

  const issues = [];
  const windowsFixture = options.isolatedHome === true && (options.platform ?? process.platform) === 'win32';
  if (windowsFixture && !checkEntries.some(([id, item]) => id === 'config.load' && ['ok', 'pass'].includes(item?.status))) {
    issues.push('Windows 临时配置未通过 config.load');
  }
  const nonNetworkFailures = [];
  const ignoredNetworkChecks = [];
  const ignoredUpdateProbes = [];
  const ignoredRuntimeChecks = [];
  const ignoredEnvChecks = [];

  for (const [key, item] of checkEntries) {
    const id = String(item?.id || key);
    const status = String(item?.status || 'unknown').toLowerCase();
    const summary = typeof item?.summary === 'string' ? item.summary : '';

    if (id.startsWith('network.')) {
      ignoredNetworkChecks.push(id);
      continue;
    }
    const ignoredProbe = getIgnoredCodexUpdateProbe(id, status, summary, item);
    if (ignoredProbe !== null) {
      ignoredNetworkChecks.push(id);
      ignoredUpdateProbes.push({ id, probe: ignoredProbe });
      continue;
    }
    if (status === 'warning' && (CODEX_RUNTIME_ONLY_WARNINGS.get(id) === summary ||
        (windowsFixture && WINDOWS_HOST_NOTICES.get(id) === summary))) {
      ignoredRuntimeChecks.push({ id, status, summary });
      continue;
    }
    if (options.isolatedHome === true && status === 'fail' && CODEX_ISOLATED_HOME_ENV_CHECKS.get(id) === summary) {
      ignoredEnvChecks.push({ id, status, summary });
      continue;
    }
    if (status !== 'ok' && status !== 'pass') {
      nonNetworkFailures.push({ id, status, summary });
      issues.push(`${id}: ${status}${summary ? ` (${summary})` : ''}`);
    }
  }

  let topLevelModel = null;
  const expectedModel = options.expectedModel ?? null;
  if (expectedModel !== null || typeof options.configTomlText === 'string') {
    if (typeof options.configTomlText !== 'string') {
      issues.push('缺少 config.toml 内容用于校验顶层 model');
    } else {
      const extracted = extractTomlTopLevelString(options.configTomlText, 'model');
      if (!extracted.ok) {
        issues.push(`config.toml 语法错误: ${extracted.error}`);
      } else if (!extracted.found) {
        issues.push(
          expectedModel !== null
            ? `config.toml 顶层缺少 model（期望 ${expectedModel}）`
            : 'config.toml 顶层缺少 model',
        );
      } else if (typeof extracted.value !== 'string' || extracted.value.length === 0) {
        issues.push('config.toml 顶层 model 必须为非空字符串');
      } else {
        topLevelModel = extracted.value;
        if (expectedModel !== null && topLevelModel !== expectedModel) {
          issues.push(`config.toml 顶层 model=${JSON.stringify(topLevelModel)}，期望 ${JSON.stringify(expectedModel)}`);
        }
      }
    }
  }

  const ok = issues.length === 0;
  const updateProbeNote =
    ignoredUpdateProbes.length > 0
      ? `（已放行外网更新探测告警: ${ignoredUpdateProbes.map((u) => `${u.id} [${u.probe}]`).join(', ')}）`
      : '';
  const runtimeNote =
    ignoredRuntimeChecks.length > 0
      ? `（本机运行态告警不判失败: ${ignoredRuntimeChecks.map((r) => `${r.id} [${r.summary}]`).join(', ')}）`
      : '';
  const envNote =
    ignoredEnvChecks.length > 0
      ? `（临时 HOME 环境项不判失败: ${ignoredEnvChecks.map((e) => `${e.id} [${e.summary}]`).join(', ')}）`
      : '';
  return {
    status: ok ? 'pass' : 'fail',
    ok,
    issues,
    nonNetworkFailures,
    ignoredNetworkChecks,
    ignoredUpdateProbes,
    ignoredRuntimeChecks,
    ignoredEnvChecks,
    topLevelModel,
    expectedModel,
    reason: ok
      ? `codex doctor 非 network.* 检查全部通过${expectedModel ? `，顶层 model=${topLevelModel}` : ''}${updateProbeNote}${runtimeNote}${envNote}`
      : issues.join('；'),
  };
}

function normalizePosix(p) {
  const raw = String(p).replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(raw)) {
    const drive = raw.slice(0, 2);
    const rest = posix.normalize(raw.slice(2)).replace(/\/+$/, '') || '/';
    return `${drive}${rest}`;
  }
  const norm = posix.normalize(raw).replace(/\/+$/, '');
  return norm || '/';
}

function isAbsolutePathString(str) {
  if (typeof str !== 'string' || str.length < 2) return false;
  if (str.startsWith('/') && !str.startsWith('//')) return true;
  if (/^[A-Za-z]:[\\/]/.test(str)) return true;
  return false;
}

export function collectAbsolutePaths(value, out = []) {
  if (typeof value === 'string') {
    if (isAbsolutePathString(value)) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAbsolutePaths(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const val of Object.values(value)) collectAbsolutePaths(val, out);
  }
  return out;
}

function isPathInsideRoot(candidatePath, rootPath) {
  const cand = normalizePosix(candidatePath);
  const root = normalizePosix(rootPath);
  return cand === root || cand.startsWith(`${root}/`);
}

function resolvePathViaRealAncestors(rawPath) {
  const slashPath = String(rawPath).replace(/\\/g, '/');
  let drive = '';
  let cur = '/';
  let rest = slashPath;
  const driveMatch = slashPath.match(/^([A-Za-z]:)(\/.*)$/);
  if (driveMatch) {
    drive = driveMatch[1];
    cur = '/';
    rest = driveMatch[2];
  }
  const parts = rest.split('/').filter((s) => s.length > 0 && s !== '.');
  for (const seg of parts) {
    if (seg === '..') {
      cur = posix.normalize(posix.join(cur, '..'));
      continue;
    }
    const next = cur.endsWith('/') ? `${cur}${seg}` : `${cur}/${seg}`;
    const fsPath = `${drive}${next}`;
    const lst = lstatSync(fsPath, { throwIfNoEntry: false });
    if (lst && lst.isSymbolicLink() && existsSync(fsPath)) {
      try {
        const real = normalizePosix(realpathSync(fsPath));
        const realDriveMatch = real.match(/^([A-Za-z]:)(\/.*)$/);
        if (realDriveMatch) {
          drive = realDriveMatch[1];
          cur = realDriveMatch[2];
        } else {
          drive = '';
          cur = real;
        }
        continue;
      } catch {
        // fall through
      }
    }
    cur = next;
  }
  return normalizePosix(`${drive}${cur}`);
}

function expandAllowedRoots(roots) {
  const expanded = new Set();
  for (const r of roots.filter(Boolean)) {
    expanded.add(normalizePosix(r));
    expanded.add(resolvePathViaRealAncestors(r));
    try {
      expanded.add(normalizePosix(realpathSync(r)));
    } catch {
      // ignore non-existent root in pure unit tests
    }
  }
  return [...expanded];
}

function isInsideAnyRoot(candidatePath, roots) {
  return roots.some((root) => isPathInsideRoot(candidatePath, root));
}

export function evaluateApplyPaths(applyJson, allowedRoots) {
  const roots = expandAllowedRoots(allowedRoots);
  const paths = collectAbsolutePaths(applyJson);
  const outsidePaths = [];

  for (const p of paths) {
    const lexP = normalizePosix(p);
    const lexicalInside = isInsideAnyRoot(lexP, roots);
    if (!lexicalInside) {
      outsidePaths.push(p);
      continue;
    }

    const isExactRoot = roots.includes(lexP);
    if (!isExactRoot) {
      const parentResolved = resolvePathViaRealAncestors(dirname(p));
      if (!isInsideAnyRoot(parentResolved, roots)) {
        outsidePaths.push(p);
        continue;
      }
    }

    const lst = lstatSync(p, { throwIfNoEntry: false });
    if (!lst) {
      const fullResolved = resolvePathViaRealAncestors(p);
      if (!isInsideAnyRoot(fullResolved, roots)) outsidePaths.push(p);
      continue;
    }

    if (existsSync(p)) {
      let realP = null;
      try {
        realP = realpathSync(p);
      } catch {
        realP = null;
      }
      if (realP === null || !isInsideAnyRoot(realP, roots)) {
        outsidePaths.push(p);
      }
      continue;
    }

    if (lst.isSymbolicLink()) {
      // Dangling symlink (possibly chained): resolve link targets relative to real parent dir up to 40 hops.
      let curLink = p;
      let curState = lst;
      let escaped = false;
      for (let hop = 0; hop < 40; hop += 1) {
        if (!curState || !curState.isSymbolicLink()) break;
        const curParentReal = resolvePathViaRealAncestors(dirname(curLink));
        if (!isInsideAnyRoot(curParentReal, roots)) {
          escaped = true;
          break;
        }
        let targetRaw;
        try {
          targetRaw = readlinkSync(curLink);
        } catch {
          escaped = true;
          break;
        }
        const rawNext = isAbsolutePathString(targetRaw)
          ? targetRaw
          : `${curParentReal}/${targetRaw.replace(/\\/g, '/')}`;
        const resolvedNext = resolvePathViaRealAncestors(rawNext);
        if (!isInsideAnyRoot(resolvedNext, roots)) {
          escaped = true;
          break;
        }
        const nextLstat = lstatSync(resolvedNext, { throwIfNoEntry: false });
        if (!nextLstat) break;
        if (existsSync(resolvedNext)) {
          let finalReal = null;
          try {
            finalReal = realpathSync(resolvedNext);
          } catch {
            finalReal = null;
          }
          if (finalReal === null || !isInsideAnyRoot(finalReal, roots)) escaped = true;
          break;
        }
        curLink = resolvedNext;
        curState = nextLstat;
        if (hop === 39) escaped = true;
      }
      if (escaped) outsidePaths.push(p);
    }
  }

  return {
    ok: outsidePaths.length === 0,
    totalAbsolutePaths: paths.length,
    outsidePaths,
  };
}

function normalizeStringsWithReplacements(value, replacements) {
  if (typeof value === 'string') {
    let cur = value.replace(/\\/g, '/');
    for (const [from, to] of replacements) {
      if (from && cur.includes(from)) {
        cur = cur.split(from).join(to);
      }
    }
    return cur;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeStringsWithReplacements(item, replacements));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = normalizeStringsWithReplacements(v, replacements);
    }
    return out;
  }
  return value;
}

function buildReplacements(rootMap) {
  const pairs = [];
  for (const [token, rawPath] of Object.entries(rootMap)) {
    if (!rawPath) continue;
    const norm = normalizePosix(rawPath);
    pairs.push([norm, token]);
    try {
      const real = normalizePosix(realpathSync(rawPath));
      if (real !== norm) pairs.push([real, token]);
    } catch {
      // ignore
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  return pairs;
}

function deepDiff(baseVal, prVal, pathPrefix = '', diffs = []) {
  if (Object.is(baseVal, prVal)) return diffs;
  if (
    baseVal === null ||
    prVal === null ||
    typeof baseVal !== 'object' ||
    typeof prVal !== 'object' ||
    Array.isArray(baseVal) !== Array.isArray(prVal)
  ) {
    diffs.push({ path: pathPrefix || '$', baseValue: baseVal, prValue: prVal });
    return diffs;
  }

  if (Array.isArray(baseVal)) {
    const maxLen = Math.max(baseVal.length, prVal.length);
    for (let i = 0; i < maxLen; i += 1) {
      const nextPath = `${pathPrefix}[${i}]`;
      if (i >= baseVal.length) {
        diffs.push({ path: nextPath, baseValue: undefined, prValue: prVal[i] });
      } else if (i >= prVal.length) {
        diffs.push({ path: nextPath, baseValue: baseVal[i], prValue: undefined });
      } else {
        deepDiff(baseVal[i], prVal[i], nextPath, diffs);
      }
    }
    return diffs;
  }

  const keys = new Set([...Object.keys(baseVal), ...Object.keys(prVal)]);
  for (const key of [...keys].sort()) {
    const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key;
    if (!(key in baseVal)) {
      diffs.push({ path: nextPath, baseValue: undefined, prValue: prVal[key] });
    } else if (!(key in prVal)) {
      diffs.push({ path: nextPath, baseValue: baseVal[key], prValue: undefined });
    } else {
      deepDiff(baseVal[key], prVal[key], nextPath, diffs);
    }
  }
  return diffs;
}

// A shell guard that apply-harness-live skipped (e.g. shell/<name>.sh deleted → skipped: "missing-source") or could
// not wire into a startup file (rcFiles[].action "error") is a broken deploy, whatever the PR changed.
export function selectGuardApplyErrors(applyJson) {
  const errors = [];
  if (!applyJson || typeof applyJson !== 'object') return errors;
  for (const [key, value] of Object.entries(applyJson)) {
    if (!/^[a-z][A-Za-z0-9]*Guard$/.test(key) || !value || typeof value !== 'object') continue;
    if (value.skipped) errors.push(`PR 装配报 ${key}.skipped: ${value.skipped}`);
    for (const rc of Array.isArray(value.rcFiles) ? value.rcFiles : []) {
      if (rc && (rc.action === 'error' || rc.error)) {
        errors.push(`PR 装配报 ${key}.rcFiles 错误: ${rc.error || rc.action}${rc.path ? ` (${rc.path})` : ''}`);
      }
    }
  }
  return errors;
}

export function isDiffExplainedByChangedFiles(diffPath, changedFiles, kind = 'ai-workspace') {
  const files = (changedFiles || []).map((f) => String(f).replace(/\\/g, '/'));
  if (files.length === 0) return false;

  const topField = String(diffPath).split(/[.[]/, 1)[0];

  if (kind === 'ai-workspace' && files.includes('sync/apply-harness-live.mjs')) {
    return true;
  }

  const anyMatch = (predicate) => files.some(predicate);

  // Shell guards installed by apply-harness-live report as `<name>Guard` (rmGuard, ghBodyGuard, gitGuard, ...):
  // a change to the matching shell/<kebab-name>.sh explains only its content hash. Anything else under the guard
  // (skipped, deployedPath, rcFiles) stays unexplained, and selectGuardApplyErrors fails G1 on skipped / rc errors.
  if (kind === 'ai-workspace' && /^[a-z][A-Za-z0-9]*Guard$/.test(topField)) {
    const kebab = topField.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    return String(diffPath) === `${topField}.sha256` && files.includes(`shell/${kebab}.sh`);
  }

  switch (topField) {
    case 'skeletonUpdated':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('workspace-skeleton/'));
    case 'globalRulesUpdated':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('global-rules/'));
    case 'links':
      return anyMatch(
        (f) =>
          f.startsWith('global-rules/') ||
          f.startsWith('templates/task/') ||
          f.startsWith('scripts/gates/') ||
          f.startsWith('skills/'),
      );
    case 'skills':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('skills/') || f.startsWith('codex-skills/'));
    case 'claudeFilesUpdated':
      return (
        kind === 'ai-workspace' &&
        anyMatch((f) => {
          const m = f.match(/^claude\/([^/]+)\//);
          return Boolean(m && CLAUDE_SYNCED_SUBDIRS.has(m[1]));
        })
      );
    case 'claudeSettingsChanged':
    case 'claudeSettingsError':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('claude/settings'));
    case 'codexConfigChanged':
    case 'codexConfigError':
      return (
        kind === 'ai-workspace' &&
        anyMatch((f) => f.startsWith('codex/') || f === 'sync/toml-validate.mjs')
      );
    case 'piSettingsChanged':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('pi/'));
    case 'geminiConfigChanged':
      return kind === 'ai-workspace' && anyMatch((f) => f === 'gemini/config.shared.json');
    case 'geminiSkillsChanged':
      return kind === 'ai-workspace' && anyMatch((f) => f === 'gemini/skills.template.json');
    case 'antigravitySettingsChanged':
    case 'antigravitySettingsError':
      return kind === 'ai-workspace' && anyMatch((f) => f === 'gemini/antigravity-settings.shared.json');
    case 'agentsSkillLinks':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('skills/'));
    case 'retiredCodexSkillsRemoved':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('codex-skills/'));
    case 'retiredClaudeFilesRemoved':
      return kind === 'ai-workspace' && anyMatch((f) => f.startsWith('claude/'));
    case 'modelGroups':
      return (
        kind === 'ai-workspace' &&
        anyMatch((f) => f === 'sync/model-groups.routes.json' || f === 'sync/apply-model-groups.mjs')
      );
    default:
      return false;
  }
}

export function diffNormalizedApplySummary(baseJson, prJson, { baseRoots, prRoots, changedFiles, kind }) {
  const normBase = normalizeStringsWithReplacements(baseJson, buildReplacements(baseRoots));
  const normPr = normalizeStringsWithReplacements(prJson, buildReplacements(prRoots));
  const diffs = deepDiff(normBase, normPr);
  const unexplainedDiffs = diffs.filter((d) => !isDiffExplainedByChangedFiles(d.path, changedFiles, kind));
  return {
    ok: unexplainedDiffs.length === 0,
    diffs,
    unexplainedDiffs,
  };
}

export function isTestFilePath(relPath) {
  const norm = String(relPath).replace(/\\/g, '/');
  const base = basename(norm);
  if (/\.(?:test|spec)\.(?:mjs|js|cjs|ts|mts|cts)$/i.test(base)) return true;
  if (/^(?:test_.*|.*_test)\.py$/i.test(base)) return true;
  if (/^(?:tests|claude\/scripts\/tests|skills\/[^/]+\/tests)\//.test(norm)) return true;
  return false;
}

export function isExecutableScriptCandidate(relPath, mode, sourceText = '') {
  const norm = String(relPath).replace(/\\/g, '/');
  if (isTestFilePath(norm)) return false;
  if (/\.template\./i.test(basename(norm))) return false;
  const hasExecBit = (mode & 0o111) !== 0;
  const hasShebang = typeof sourceText === 'string' && sourceText.startsWith('#!');
  const isShell = norm.endsWith('.sh');
  return hasExecBit || hasShebang || isShell;
}

function extractShellCaseBlocks(code) {
  const blocks = [];
  const tokenRe = /\b(case|esac)\b/g;
  const stack = [];
  let m;
  while ((m = tokenRe.exec(code)) !== null) {
    if (m[1] === 'case') {
      const rest = code.slice(m.index + 4);
      const inMatch = rest.match(/^[^\n;]*\bin\b/);
      if (inMatch) {
        stack.push(m.index + 4 + inMatch[0].length);
      }
    } else if (m[1] === 'esac' && stack.length > 0) {
      const start = stack.pop();
      blocks.push(code.slice(start, m.index));
    }
  }
  while (stack.length > 0) {
    const start = stack.pop();
    blocks.push(code.slice(start));
  }
  return blocks;
}

function findMatchingHeredocEnd(src, afterLineIdx, delim, stripTabs) {
  const escaped = delim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const endRe = stripTabs ? new RegExp(`^[\\t ]*${escaped}[\\t ]*$`) : new RegExp(`^${escaped}[\\t ]*$`);
  let pos = afterLineIdx;
  while (pos <= src.length) {
    const nl = src.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : src.length;
    const line = src.slice(pos, lineEnd);
    if (endRe.test(line)) {
      return nl >= 0 ? nl + 1 : src.length;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return -1;
}

function stripNonCodeForHelpCheck(sourceText) {
  const src = sourceText.replace(/\r\n/g, '\n');
  let out = '';
  let i = 0;
  const len = src.length;
  const firstNl = src.indexOf('\n');
  if (src.startsWith('#!')) {
    i = firstNl >= 0 ? firstNl + 1 : len;
  }

  let pendingHeredocs = [];

  const flushLineHeredocs = () => {
    if (pendingHeredocs.length === 0) return;
    let cursor = i;
    for (const h of pendingHeredocs) {
      const endPos = findMatchingHeredocEnd(src, cursor, h.delim, h.stripTabs);
      if (endPos >= 0) cursor = endPos;
    }
    pendingHeredocs = [];
    i = cursor;
  };

  while (i < len) {
    const ch = src[i];
    if (ch === '\n') {
      out += '\n';
      i += 1;
      flushLineHeredocs();
      continue;
    }
    // Triple-quoted strings / Python docstrings
    if (src.startsWith('"""', i) || src.startsWith("'''", i)) {
      const delim = src.slice(i, i + 3);
      i += 3;
      while (i < len) {
        if (delim === '"""' && src[i] === '\\') { i += 2; continue; }
        if (src.startsWith(delim, i)) { i += 3; break; }
        i += 1;
      }
      out += '""';
      continue;
    }
    // C/JS block comments /* ... */
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      if (i < len) i += 2;
      out += ' ';
      continue;
    }
    // Single-line JS comment // ... (outside strings; skip http:// or file://)
    if (ch === '/' && src[i + 1] === '/' && (i === 0 || src[i - 1] !== ':')) {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }
    // Shell/Python # comment (outside strings; skip ${#var} or $#)
    if (ch === '#' && (i === 0 || /[\s;(]/.test(src[i - 1]))) {
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }
    // Shell heredoc opener `<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF` (never `<<<`)
    if (ch === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      const lineEnd = src.indexOf('\n', i);
      const restOfLine = src.slice(i + 2, lineEnd >= 0 ? lineEnd : len);
      const m = restOfLine.match(/^(-?)\s*(?:'([A-Za-z0-9_.-]+)'|"([A-Za-z0-9_.-]+)"|([A-Za-z_][A-Za-z0-9_.-]*))(?=$|[\s;|&><)])/);
      if (m) {
        const delim = m[2] || m[3] || m[4];
        const afterNl = lineEnd >= 0 ? lineEnd + 1 : len;
        if (findMatchingHeredocEnd(src, afterNl, delim, m[1] === '-') >= 0) {
          pendingHeredocs.push({ delim, stripTabs: m[1] === '-' });
          out += '<<';
          i += 2 + m[0].length;
          continue;
        }
      }
    }
    // Mask any string literal whose unquoted text is not literally `--help`
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let inner = '';
      i += 1;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len && src[i + 1] !== '\n') {
          inner += c + src[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
        if (c === '\n' && quote !== '`') break;
        inner += c;
      }
      out += inner === '--help' ? `${quote}--help${quote}` : '""';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function hasHelpHandler(sourceText) {
  if (typeof sourceText !== 'string' || !sourceText) return false;
  const code = stripNonCodeForHelpCheck(sourceText);

  // Python argparse / optparse automatically register --help
  if (/\bargparse\.ArgumentParser\b|\boptparse\.OptionParser\b/.test(code)) {
    return true;
  }
  // JS/TS/Python explicit option checks against '--help' / "--help":
  // e.g., args.includes('--help'), argv.indexOf("--help"), arg === '--help', case '--help':, '--help' in sys.argv
  if (/(?:includes|indexOf|has)\(\s*(['"`])--help\1\s*\)/.test(code)) {
    return true;
  }
  if (/(?:===?|!==?|\bcase\b)\s*(['"`])--help\1/.test(code) || /(['"`])--help\1\s*(?:===?|!==?|\bin\b)/.test(code)) {
    return true;
  }
  // Node util.parseArgs / CLI options table defining a help option
  if (/\bparseArgs\s*\([\s\S]{0,400}\bhelp\s*:/.test(code)) {
    return true;
  }
  // Shell case arm ONLY inside real `case ... in ... esac` blocks
  const caseArmRe = /(?:^|[;\n])\s*(?:[^()\n]*\|\s*)?['"]?--help['"]?(?:\s*\|[^()\n]*)?\s*\)/m;
  for (const block of extractShellCaseBlocks(code)) {
    if (caseArmRe.test(block)) {
      return true;
    }
  }
  // Shell `[ "$1" = "--help" ]` / `[[ "${1:-}" == "--help" ]]`
  if (/\[\[?[^\n\]]*\s==?\s+['"]?--help['"]?(?:\s|\]|$)/.test(code)) {
    return true;
  }
  return false;
}

// Shell guard files apply-harness-live installs and sources from startup files (its SHELL_GUARDS `fileName` list,
// read from the PR checkout). These are function libraries, not programs.
export function selectSourcedShellGuardNames(repoDir) {
  try {
    const text = readFileSync(join(repoDir, 'sync', 'apply-harness-live.mjs'), 'utf8');
    return new Set([...text.matchAll(/\bfileName:\s*(['"])([A-Za-z0-9_.-]+\.sh)\1/g)].map((m) => m[2]));
  } catch {
    return new Set();
  }
}

// Conservative on purpose: a file is treated as "only sourced, never run" (G5 then only syntax-checks it instead of
// running --help) only when it has no shebang, sits directly in shell/, AND apply-harness-live sources it as a guard.
// Any other script, with or without a shebang, still gets the --help smoke test.
export function isSourceOnlyShellLibrary(relPath, sourceText, sourcedGuardNames = new Set()) {
  if (typeof sourceText !== 'string' || sourceText.startsWith('#!')) return false;
  const m = String(relPath).replace(/\\/g, '/').match(/^shell\/([^/]+\.sh)$/);
  return Boolean(m && sourcedGuardNames.has(m[1]));
}

export function resolveInstalledScriptPath(relPath, { kind, prHome, repoDir }) {
  const norm = String(relPath).replace(/\\/g, '/');
  // Skills are installed per skill under ~/.claude/skills and copied into ~/.codex/skills.
  if (kind === 'ai-workspace' && (norm.startsWith('skills/') || norm.startsWith('codex-skills/'))) {
    if (norm.startsWith('skills/')) {
      const candidate = join(prHome, '.claude', norm);
      const installedExists = existsSync(candidate);
      return {
        installedPath: candidate,
        viaInstalled: installedExists,
        expectedInstalled: true,
        installedExists,
      };
    }
    if (norm.startsWith('codex-skills/')) {
      const rest = norm.slice('codex-skills/'.length);
      const candidate = join(prHome, '.codex', 'skills', rest);
      const installedExists = existsSync(candidate);
      return {
        installedPath: candidate,
        viaInstalled: installedExists,
        expectedInstalled: true,
        installedExists,
      };
    }
    return {
      installedPath: join(repoDir, norm),
      viaInstalled: false,
      expectedInstalled: false,
      installedExists: existsSync(join(repoDir, norm)),
    };
  }

  // ai-workspace
  if (TASK_WORKFLOW_REPO_TO_RUNTIME.has(norm)) {
    const runtimeRel = TASK_WORKFLOW_REPO_TO_RUNTIME.get(norm);
    const candidate = join(prHome, 'AI-Agent', 'Claude', 'capabilities', 'source', runtimeRel);
    const installedExists = existsSync(candidate);
    return {
      installedPath: candidate,
      viaInstalled: installedExists,
      expectedInstalled: true,
      installedExists,
    };
  }
  const claudeMatch = norm.match(/^claude\/([^/]+)\/(.+)$/);
  if (claudeMatch && CLAUDE_SYNCED_SUBDIRS.has(claudeMatch[1])) {
    const candidate = join(prHome, '.claude', claudeMatch[1], claudeMatch[2]);
    const installedExists = existsSync(candidate);
    return {
      installedPath: candidate,
      viaInstalled: installedExists,
      expectedInstalled: true,
      installedExists,
    };
  }
  return {
    installedPath: join(repoDir, norm),
    viaInstalled: false,
    expectedInstalled: false,
    installedExists: existsSync(join(repoDir, norm)),
  };
}

function detectScriptRuntime(relPath, sourceText) {
  const firstLine = (sourceText || '').split(/\r?\n/, 1)[0] || '';
  const ext = extname(relPath).toLowerCase();
  if (ext === '.sh' || /\b(?:ba|z)?sh\b/.test(firstLine)) return 'bash';
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs' || /\bnode\b/.test(firstLine)) return 'node';
  if (ext === '.py' || /\bpython3?\b/.test(firstLine)) return 'python';
  return 'unknown';
}

export function runG5EntrySmoke({
  repoDir,
  prHome,
  kind,
  changedFiles,
  env = process.env,
  cwd,
  nodeBin = process.execPath,
  bashBin = 'bash',
  pythonBin = 'python3',
}) {
  const checked = [];
  const failures = [];
  const sourcedGuardNames = kind === 'ai-workspace' ? selectSourcedShellGuardNames(repoDir) : new Set();
  const childEnv = {
    ...env,
    HOME: prHome,
    CLAUDE_CONFIG_DIR: join(prHome, '.claude'),
    CODEX_HOME: join(prHome, '.codex'),
  };
  const runCwd = cwd || prHome;

  for (const rel of changedFiles) {
    const repoPath = join(repoDir, rel);
    const lstat = lstatSync(repoPath, { throwIfNoEntry: false });
    if (!lstat || !lstat.isFile()) continue;

    let sourceText = '';
    try {
      sourceText = readFileSync(repoPath, 'utf8');
    } catch {
      continue;
    }

    if (!isExecutableScriptCandidate(rel, lstat.mode, sourceText)) continue;

    const { installedPath, viaInstalled, expectedInstalled, installedExists } = resolveInstalledScriptPath(rel, {
      kind,
      prHome,
      repoDir,
    });
    const hasExecBit = (lstat.mode & 0o111) !== 0;

    if (!hasExecBit) {
      const entry = {
        file: rel,
        installedPath,
        viaInstalled,
        mode: 'exec-bit',
        status: 'fail',
        reason: `缺少执行位 (+x): ${rel}`,
      };
      checked.push(entry);
      failures.push(entry.reason);
      continue;
    }

    if (expectedInstalled && !installedExists) {
      const entry = {
        file: rel,
        installedPath,
        viaInstalled: false,
        mode: 'installed-path',
        status: 'fail',
        reason: `应装入临时家目录的脚本缺失或软链断裂: ${installedPath}`,
      };
      checked.push(entry);
      failures.push(`${rel}: ${entry.reason}`);
      continue;
    }

    const runtime = detectScriptRuntime(rel, sourceText);
    const sourceOnly = runtime === 'bash' && kind === 'ai-workspace' && isSourceOnlyShellLibrary(rel, sourceText, sourcedGuardNames);
    const supportsHelp = !sourceOnly && hasHelpHandler(sourceText);

    if (supportsHelp) {
      const installedStat = statSync(installedPath);
      const installedExec = (installedStat.mode & 0o111) !== 0;
      let res;
      if (installedExec && sourceText.startsWith('#!')) {
        res = spawnSync(installedPath, ['--help'], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      } else if (runtime === 'node') {
        res = spawnSync(nodeBin, [installedPath, '--help'], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      } else if (runtime === 'bash') {
        res = spawnSync(bashBin, [installedPath, '--help'], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      } else if (runtime === 'python') {
        res = spawnSync(pythonBin, [installedPath, '--help'], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      } else {
        res = spawnSync(installedPath, ['--help'], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      }

      const combined = `${res.stdout || ''}${res.stderr || ''}`.trim();
      const ok = !res.error && res.status === 0 && combined.length > 0;
      const entry = {
        file: rel,
        installedPath,
        viaInstalled,
        mode: 'help-smoke',
        exitCode: res.status,
        outputLength: combined.length,
        status: ok ? 'pass' : 'fail',
        reason: ok
          ? `--help 退出 0 且输出非空 (${combined.length} chars)`
          : res.error
            ? `--help 启动失败: ${res.error.message}`
            : res.status !== 0
              ? `--help 退出非 0 (${res.status})`
              : '--help 输出为空',
      };
      checked.push(entry);
      if (!ok) failures.push(`${rel}: ${entry.reason}`);
    } else {
      // NEVER execute scripts without --help support; syntax-check only.
      let res;
      let syntaxCmd;
      if (runtime === 'bash') {
        syntaxCmd = 'bash -n';
        res = spawnSync(bashBin, ['-n', installedPath], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      } else if (runtime === 'node') {
        syntaxCmd = 'node --check';
        res = spawnSync(nodeBin, ['--check', installedPath], {
          cwd: runCwd,
          env: childEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
      } else if (runtime === 'python') {
        syntaxCmd = 'python3 compile';
        res = spawnSync(
          pythonBin,
          ['-c', 'import pathlib, sys; compile(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"), sys.argv[1], "exec")', installedPath],
          {
            cwd: runCwd,
            env: childEnv,
            encoding: 'utf8',
            timeout: 15000,
          },
        );
      } else {
        const entry = {
          file: rel,
          installedPath,
          viaInstalled,
          mode: 'syntax-check',
          status: 'fail',
          reason: `未实现 --help 且无法识别语法检查器 (${runtime})`,
        };
        checked.push(entry);
        failures.push(`${rel}: ${entry.reason}`);
        continue;
      }

      const ok = !res.error && res.status === 0;
      const entry = {
        file: rel,
        installedPath,
        viaInstalled,
        mode: 'syntax-check',
        syntaxCmd,
        ...(sourceOnly ? { sourceOnly: true } : {}),
        exitCode: res.status,
        status: ok ? 'pass' : 'fail',
        reason: ok
          ? sourceOnly
            ? `只供 source 的函数库，不执行 --help，仅做 ${syntaxCmd} 通过（未执行）`
            : `无 --help，仅做 ${syntaxCmd} 通过（未执行）`
          : `${syntaxCmd} 失败: ${(res.stderr || res.error?.message || `exit ${res.status}`).trim().slice(0, 200)}`,
      };
      checked.push(entry);
      if (!ok) failures.push(`${rel}: ${entry.reason}`);
    }
  }

  const ok = failures.length === 0;
  return {
    id: 'G5',
    status: ok ? 'pass' : 'fail',
    reason: ok
      ? checked.length === 0
        ? 'PR 未改动可执行脚本（0 项）'
        : `${checked.length} 个改到的可执行脚本全部通过检查`
      : failures.join('；'),
    details: {
      checkedCount: checked.length,
      checked,
    },
  };
}

// ── G6: Windows (PC) dry-run assembly (PraiseZhu/ai-workspace#145) ─────────────────────────
// A PR that touches the harness assembly (sync/, codex/, gemini/, pi/, claude/settings*) is sent to the PC with
// fleet-pr-test.sh and assembled there with `apply-harness-live.mjs --dry-run`: the TOML check runs before any write,
// so Windows-only config errors (#135) surface as `codexConfigError`. The push/unpack step (#11) is not covered.

export const G6_TRIGGER_DIRS = ['sync/', 'codex/', 'gemini/', 'pi/'];
export const G6_TRIGGER_FILE_PREFIX = 'claude/settings';
export const G6_DEVICE = 'praise-playstation';
export const G6_DRY_RUN_CMD = `node sync/apply-harness-live.mjs --dry-run --json --device ${G6_DEVICE}`;
// The whole graybox run must finish within 300 s (pr-merge e2e budget). G6 gets what is left of a 280 s budget,
// capped at 200 s and never below 30 s; the dry-run command itself gets 120 s on the PC.
export const GRAYBOX_BUDGET_MS = 280 * 1000;
export const G6_MAX_TIMEOUT_MS = 200 * 1000;
export const G6_MIN_TIMEOUT_MS = 30 * 1000;
export const G6_PC_CMD_TIMEOUT_S = 120;
// G6 is a light dry-run: it takes the runner's light lane, which never queues behind heavy Windows suites
// (PraiseZhu/ai-workspace#259). Passed as an env var, not `--lane`, so an older installed fleet-pr-test.sh ignores
// it and keeps the old queueing behaviour instead of rejecting an unknown argument.
export const G6_LANE = 'light';
// On timeout the whole process group gets SIGTERM, then SIGKILL after this grace (fleet-pr-test.sh cleans up on TERM).
export const G6_KILL_GRACE_MS = 2000;

// Tiny Node runner: starts the command as the leader of its own process group (spawnSync has no `detached`), and on
// timeout signals the whole group, so background subshells, ssh/scp and sleeps of fleet-pr-test.sh (old installed
// copies included) do not outlive G6 and keep the PC test lock. Result goes to a status file as JSON.
const PROCESS_GROUP_RUNNER = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const [statusFile, cwd, timeoutMs, graceMs, cmd, ...args] = process.argv.slice(1);
const done = (result) => { writeFileSync(statusFile, JSON.stringify(result)); process.exit(0); };
const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
let timedOut = false;
const killGroup = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
const timer = setTimeout(() => {
  timedOut = true;
  killGroup('SIGTERM');
  setTimeout(() => killGroup('SIGKILL'), Number(graceMs));
}, Number(timeoutMs));
child.on('error', (err) => { clearTimeout(timer); done({ error: String(err && err.message || err) }); });
child.on('exit', (code, signal) => {
  clearTimeout(timer);
  if (!timedOut) return done({ code, signal, timedOut });
  setTimeout(() => { killGroup('SIGKILL'); done({ code, signal, timedOut }); }, Number(graceMs));
});
`;

/**
 * Runs `cmd args` in its own process group with output to `outFd`. On timeout: SIGTERM to the group, SIGKILL to the
 * group after `graceMs`. Returns { status, signal, timedOut, error }.
 */
export function runInProcessGroupSync(cmd, args, { cwd, env, outFd, timeoutMs, graceMs = G6_KILL_GRACE_MS, runner = spawnSync }) {
  const statusDir = mkdtempSync(join(tmpdir(), 'workbench-graybox-pg-'));
  const statusFile = join(statusDir, 'status.json');
  try {
    const res = runner(
      process.execPath,
      ['-e', PROCESS_GROUP_RUNNER, statusFile, cwd, String(timeoutMs), String(graceMs), cmd, ...args],
      { env, stdio: ['ignore', outFd, outFd], timeout: timeoutMs + graceMs * 2 + 10_000, killSignal: 'SIGKILL' },
    );
    let status = null;
    try {
      status = JSON.parse(readFileSync(statusFile, 'utf8'));
    } catch {
      status = null;
    }
    if (!status) {
      return { status: null, signal: res.signal ?? null, timedOut: res.error?.code === 'ETIMEDOUT', error: res.error || new Error('进程组运行器没有写回结果') };
    }
    if (status.error) return { status: null, signal: null, timedOut: false, error: new Error(status.error) };
    return { status: status.code, signal: status.signal, timedOut: Boolean(status.timedOut), error: null };
  } finally {
    rmSync(statusDir, { recursive: true, force: true });
  }
}

export function g6TimeoutMs(elapsedMs = 0) {
  return Math.max(G6_MIN_TIMEOUT_MS, Math.min(G6_MAX_TIMEOUT_MS, GRAYBOX_BUDGET_MS - elapsedMs));
}

export function g6TriggerFiles(changedFiles = []) {
  return changedFiles
    .map((f) => String(f).replace(/\\/g, '/'))
    .filter((f) => G6_TRIGGER_DIRS.some((dir) => f.startsWith(dir)) || f.startsWith(G6_TRIGGER_FILE_PREFIX));
}

/** Full runner log path printed by fleet-pr-test.sh: `===== win（完整日志：<path>）=====`. */
export function extractFleetLogPath(stdout) {
  const m = /^===== win（完整日志：(.+)）=====\s*$/m.exec(String(stdout || ''));
  return m ? m[1] : null;
}

/** Last single-line JSON object in the log that looks like an apply-harness-live summary. */
export function extractApplySummary(logText) {
  const lines = String(logText || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && 'dryRun' in obj) return obj;
    } catch {
      // not the summary line
    }
  }
  return null;
}

/**
 * Pure G6 verdict: pass only when fleet-pr-test.sh exits 0, the log holds the dry-run summary and the summary has no
 * codexConfigError.
 */
export function evaluateG6Result({ exitCode, stdout = '', logText = '' }) {
  const summary = extractApplySummary(logText) || extractApplySummary(stdout);
  const details = { exitCode, hasSummary: Boolean(summary) };
  if (summary && summary.codexConfigError) {
    return {
      id: 'G6',
      status: 'fail',
      reason: `PC 空跑装配报 codexConfigError：${String(summary.codexConfigError).slice(0, 300)}`,
      details: { ...details, codexConfigError: summary.codexConfigError },
    };
  }
  if (exitCode !== 0) {
    const why = exitCode === 3 ? '测试没跑成（打包、传输或连接 PC 失败）' : `空跑命令失败`;
    return { id: 'G6', status: 'fail', reason: `fleet-pr-test.sh 退出码 ${exitCode}：${why}`, details };
  }
  if (!summary) {
    return { id: 'G6', status: 'fail', reason: 'fleet-pr-test.sh 退出码 0，但日志里没找到空跑装配的 JSON', details };
  }
  if (summary.dryRun !== true) {
    return { id: 'G6', status: 'fail', reason: '日志里的装配 JSON 不是空跑（dryRun 不为 true）', details };
  }
  return { id: 'G6', status: 'pass', reason: 'PC 空跑装配 exit 0，JSON 无 codexConfigError', details };
}

/**
 * G6 hook. ctx: { repoDir, kind, changedFiles, env, fleetPrTestScript, spawn, timeoutMs }. `fleetPrTestScript` defaults to the
 * installed ~/.claude/scripts/fleet/fleet-pr-test.sh (env WORKBENCH_GRAYBOX_FLEET_PR_TEST overrides, for tests).
 */
export function runG6WindowsDryRun(ctx = {}) {
  const { repoDir, kind = 'ai-workspace', changedFiles = [], env = process.env, spawn = spawnSync } = ctx;
  if (kind !== 'ai-workspace') {
    return { id: 'G6', status: 'skip', reason: '只对 ai-workspace 的装配改动跑 PC 空跑（技能仓不含 sync/ 装配脚本）' };
  }
  const triggers = g6TriggerFiles(changedFiles);
  if (triggers.length === 0) {
    return { id: 'G6', status: 'skip', reason: 'PR 没改到 sync/、codex/、gemini/、pi/ 或 claude/settings*，不跑 PC 空跑' };
  }
  const script = ctx.fleetPrTestScript
    || env.WORKBENCH_GRAYBOX_FLEET_PR_TEST
    || join(env.HOME || homedir(), '.claude', 'scripts', 'fleet', 'fleet-pr-test.sh');
  const details = { triggers, script, cmd: G6_DRY_RUN_CMD, lane: G6_LANE };
  if (!existsSync(script)) {
    return { id: 'G6', status: 'fail', reason: `找不到 fleet-pr-test.sh：${script}`, details };
  }
  const head = runGit(repoDir, ['rev-parse', 'HEAD']);
  if (head.error || head.status !== 0) {
    return { id: 'G6', status: 'fail', reason: `取不到 PR head：${(head.stderr || head.error?.message || '').trim()}`, details };
  }
  const ref = head.stdout.trim();
  const timeoutMs = ctx.timeoutMs ?? g6TimeoutMs(0);
  const args = [
    script, 'run', 'win', '--repo-dir', repoDir, '--ref', ref, '--cmd', G6_DRY_RUN_CMD, '--timeout', String(G6_PC_CMD_TIMEOUT_S),
  ];
  // Output goes to a file, not a pipe: fleet-pr-test.sh forks background subshells that inherit stdout, and a pipe
  // would keep the caller waiting until the last of them exits.
  const outDir = mkdtempSync(join(tmpdir(), 'workbench-graybox-g6-'));
  const outFile = join(outDir, 'fleet-pr-test.out');
  let res;
  let stdout = '';
  try {
    const fd = openSync(outFile, 'w');
    try {
      res = runInProcessGroupSync('bash', args, {
        cwd: repoDir, env: { ...env, FLEET_PR_TEST_LANE: G6_LANE }, outFd: fd, timeoutMs, runner: spawn,
      });
    } finally {
      closeSync(fd);
    }
    stdout = readFileSync(outFile, 'utf8');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
  const timedOut = res.timedOut;
  if (timedOut || res.error) {
    const why = timedOut
      ? `PC 空跑超过 ${Math.round(timeoutMs / 1000)} 秒没跑完（PC 连不上、测试机排队或网络太慢），按 fail 处理`
      : `fleet-pr-test.sh 没跑起来：${res.error.message}`;
    return {
      id: 'G6',
      status: 'fail',
      reason: why,
      details: { ...details, ref, timeoutMs, tail: stdout.split(/\r?\n/).slice(-8).join('\n') },
    };
  }
  const logPath = extractFleetLogPath(stdout);
  let logText = '';
  if (logPath && existsSync(logPath)) {
    try {
      logText = readFileSync(logPath, 'utf8');
    } catch {
      logText = '';
    }
  }
  const verdict = evaluateG6Result({ exitCode: res.status, stdout, logText });
  return {
    ...verdict,
    details: {
      ...details,
      ...verdict.details,
      ref,
      timeoutMs,
      logPath,
      tail: String(stdout).split(/\r?\n/).slice(-8).join('\n'),
    },
  };
}

function runGit(repoDir, args, extra = {}) {
  return spawnSync('git', ['-C', repoDir, '-c', 'core.quotepath=false', ...args], {
    encoding: 'utf8',
    timeout: 30000,
    ...extra,
  });
}

// Both sides may predate this fix. Pass explicit roots to each checkout's own
// assembler, overriding its live Windows drive preference. A distinct profile
// keeps the assembler's live-only BASH_ENV registry update disabled.
function fixtureEnv(env, home, assembly = false) {
  const child = { ...env, HOME: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude') };
  if (process.platform === 'win32') {
    child.USERPROFILE = assembly ? join(home, 'profile') : home;
    child.APPDATA = join(home, 'AppData', 'Roaming');
    child.LOCALAPPDATA = join(home, 'AppData', 'Local');
    for (const dir of [child.USERPROFILE, child.APPDATA, child.LOCALAPPDATA]) mkdirSync(dir, { recursive: true });
  }
  return child;
}

function assemble(nodeBin, cwd, home, env, device) {
  const args = process.platform === 'win32' ? ['--input-type=module', '-e', `
    import { applyHarnessLive } from './sync/apply-harness-live.mjs';
    import { join } from 'node:path';
    const homeDir = process.env.HOME;
    console.log(JSON.stringify(applyHarnessLive({ homeDir, aiAgentDir: join(homeDir, 'AI-Agent'), device: process.argv[1] })));
  `, device] : [join(cwd, 'sync', 'apply-harness-live.mjs'), '--json', '--device', device];
  return spawnSync(nodeBin, args, {
    cwd, encoding: 'utf8', timeout: 60000,
    env: { ...fixtureEnv(env, home, true), AI_WORKSPACE_LOCAL_VALUES: join(home, '.config', 'ai-workspace', 'local-values.json') },
  });
}

function windowsTool(name, env) {
  if (process.platform !== 'win32' || !env.APPDATA) return name;
  const isCodex = name === 'codex';
  const root = join(env.APPDATA, 'CindyGlobal', isCodex ? 'codex-package' : 'claude-code');
  if (!existsSync(root)) return name;
  const versions = readdirSync(root).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  return versions.map(v => join(root, v, isCodex ? 'bin' : '', name + '.exe')).find(f => statSync(f, { throwIfNoEntry: false })?.isFile()) ?? name;
}

function extractGitRefToDir(repoDir, ref, destDir, tarPath) {
  mkdirSync(destDir, { recursive: true });
  const arch = runGit(repoDir, ['archive', '--format=tar', '-o', tarPath, ref]);
  if (arch.error || arch.status !== 0) {
    throw new Error(`git archive ${ref} failed: ${(arch.stderr || arch.error?.message || `exit ${arch.status}`).trim()}`);
  }
  const untar = spawnSync('tar', ['-xf', basename(tarPath), '-C', basename(destDir)], {
    cwd: dirname(tarPath),
    encoding: 'utf8',
    timeout: 30000,
  });
  rmSync(tarPath, { force: true });
  if (untar.error || untar.status !== 0) {
    throw new Error(`tar extract ${ref} failed: ${(untar.stderr || untar.error?.message || `exit ${untar.status}`).trim()}`);
  }
}

function parseJsonFromStdout(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) throw new Error('empty stdout');
  return JSON.parse(trimmed);
}

export function runWorkbenchGraybox(rawOptions = {}) {
  const startedAt = Date.now();
  const repoDir = realpathSync(resolve(rawOptions.repoDir || process.cwd()));
  const kind = rawOptions.kind || 'ai-workspace';
  const base = rawOptions.base || 'origin/main';
  const env = rawOptions.env || process.env;
  const device = rawOptions.device || detectDefaultDevice({ env, host: rawOptions.host });
  const nodeBin = rawOptions.nodeBin || process.execPath;
  const claudeBin = rawOptions.claudeBin || windowsTool('claude', env);
  const codexBin = rawOptions.codexBin || windowsTool('codex', env);
  const bashBin = rawOptions.bashBin || 'bash';
  const pythonBin = rawOptions.pythonBin || 'python3';

  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Invalid kind: ${kind}`);
  }

  const runTmp = realpathSync(mkdtempSync(join(tmpdir(), 'workbench-graybox-')));
  const prHome = join(runTmp, 'home-pr');
  const baseHome = join(runTmp, 'home-base');
  const emptyCwd = join(runTmp, 'empty-cwd');
  const baseRepoDir = join(runTmp, 'base-repo');
  mkdirSync(prHome, { recursive: true });
  mkdirSync(baseHome, { recursive: true });
  mkdirSync(emptyCwd, { recursive: true });

  const checks = {};

  try {
    // Determine base commit and changed files via git diff --name-only <base>...HEAD
    const mbRes = runGit(repoDir, ['merge-base', base, 'HEAD']);
    const revRes = mbRes.status === 0
      ? mbRes
      : runGit(repoDir, ['rev-parse', '--verify', base]);
    if (revRes.error || revRes.status !== 0) {
      const msg = `无法解析 base ref "${base}": ${(revRes.stderr || revRes.error?.message || '').trim()}`;
      checks.G1 = { id: 'G1', status: 'fail', reason: msg };
      checks.G2 = { id: 'G2', status: 'skip', reason: 'G1 失败，跳过' };
      checks.G3 = { id: 'G3', status: 'skip', reason: 'G1 失败，跳过' };
      checks.G4 = { id: 'G4', status: 'skip', reason: 'Antigravity 没有自检命令，由 W2 单测兜底' };
      checks.G5 = { id: 'G5', status: 'skip', reason: 'G1 失败，跳过' };
      checks.G6 = { id: 'G6', status: 'skip', reason: 'G1 失败，跳过' };
      return buildReport({ kind, repoDir, base, device, checks });
    }
    const baseCommit = revRes.stdout.trim();

    const diffRes = runGit(repoDir, ['diff', '--name-only', '-z', `${baseCommit}..HEAD`]);
    if (diffRes.error || diffRes.status !== 0) {
      const msg = `git diff ${baseCommit}..HEAD 执行失败: ${(diffRes.stderr || diffRes.error?.message || `exit ${diffRes.status}`).trim()}`;
      checks.G1 = { id: 'G1', status: 'fail', reason: msg };
      checks.G2 = { id: 'G2', status: 'skip', reason: 'G1 失败，跳过' };
      checks.G3 = { id: 'G3', status: 'skip', reason: 'G1 失败，跳过' };
      checks.G4 = { id: 'G4', status: 'skip', reason: 'Antigravity 没有自检命令，由 W2 单测兜底' };
      checks.G5 = { id: 'G5', status: 'skip', reason: 'G1 失败，跳过' };
      checks.G6 = { id: 'G6', status: 'skip', reason: 'G1 失败，跳过' };
      return buildReport({ kind, repoDir, base, device, checks });
    }
    const changedFiles = diffRes.stdout.split('\0').filter(Boolean);

    extractGitRefToDir(repoDir, baseCommit, baseRepoDir, join(runTmp, 'base-repo.tar'));

    const codexSharedDir = repoDir;
    // Skills install from the live checkout <AI-Agent>/Claude/projects/Project ClaudeHome: point it at each checkout.
    const grayboxLocalValues = JSON.stringify({
      owner_ids: { cindy: '0000000000000000000a' },
      device_ids: {
        'google-cloud': 'a'.repeat(64),
        'bwh-la': 'b'.repeat(64),
        'sg-google': 'e'.repeat(64),
        'sg-cindy': 'f'.repeat(64),
        'praise-playstation': 'c'.repeat(64),
        'm4-pro': 'd'.repeat(64),
      },
    });
    for (const [home, checkout] of [[prHome, repoDir], [baseHome, baseRepoDir]]) {
      const projectsDir = join(home, 'AI-Agent', 'Claude', 'projects');
      mkdirSync(projectsDir, { recursive: true });
      symlinkSync(checkout, join(projectsDir, 'Project ClaudeHome'), process.platform === 'win32' ? 'junction' : 'dir');
      const lvDir = join(home, '.config', 'ai-workspace');
      mkdirSync(lvDir, { recursive: true });
      writeFileSync(join(lvDir, 'local-values.json'), `${grayboxLocalValues}\n`, { mode: 0o600 });
    }

    // --- G1: Temp HOME assembly (PR vs base) ---
    const prApplyRes = assemble(nodeBin, repoDir, prHome, env, device);
    const baseApplyRes = assemble(nodeBin, baseRepoDir, baseHome, env, device);

    const g1Failures = [];
    let prJson = null;
    let baseJson = null;

    if (prApplyRes.error || prApplyRes.status !== 0) {
      g1Failures.push(`PR 装配失败 (exit ${prApplyRes.status}): ${(prApplyRes.stderr || prApplyRes.error?.message || '').trim().slice(0, 300)}`);
    } else {
      try {
        prJson = parseJsonFromStdout(prApplyRes.stdout);
      } catch (err) {
        g1Failures.push(`PR 装配 JSON 解析失败: ${err.message}`);
      }
    }

    if (baseApplyRes.error || baseApplyRes.status !== 0) {
      g1Failures.push(`base 装配失败 (exit ${baseApplyRes.status}): ${(baseApplyRes.stderr || baseApplyRes.error?.message || '').trim().slice(0, 300)}`);
    } else {
      try {
        baseJson = parseJsonFromStdout(baseApplyRes.stdout);
      } catch (err) {
        g1Failures.push(`base 装配 JSON 解析失败: ${err.message}`);
      }
    }

    const outsidePaths = [];
    let diffResult = { ok: true, diffs: [], unexplainedDiffs: [] };
    let skillLinkCheck = null;
    const ignoredEmptySkillDirs = [];

    if (prJson) {
      if (prJson.codexConfigError) g1Failures.push(`PR 装配报 codexConfigError: ${prJson.codexConfigError}`);
      if (prJson.antigravitySettingsError) g1Failures.push(`PR 装配报 antigravitySettingsError: ${prJson.antigravitySettingsError}`);
      if (prJson.modelGroups && prJson.modelGroups.error) g1Failures.push(`PR 装配报 modelGroups.error: ${prJson.modelGroups.error}`);
      if (kind === 'ai-workspace') g1Failures.push(...selectGuardApplyErrors(prJson));

      const prAllowed = [runTmp, prHome, repoDir];
      const prPathEval = evaluateApplyPaths(prJson, prAllowed);
      outsidePaths.push(...prPathEval.outsidePaths);
    }

    if (baseJson) {
      const baseAllowed = [runTmp, baseHome, baseRepoDir];
      const basePathEval = evaluateApplyPaths(baseJson, baseAllowed);
      outsidePaths.push(...basePathEval.outsidePaths);
    }

    if (outsidePaths.length > 0) {
      g1Failures.push(`存在 ${outsidePaths.length} 个超出临时家目录/仓库的绝对路径: ${outsidePaths.slice(0, 5).join(', ')}`);
    }

    {
      const prSkillsRoot = join(repoDir, 'skills');
      const baseSkillsRoot = join(baseRepoDir, 'skills');
      if (existsSync(prSkillsRoot)) {
        for (const entry of readdirSync(prSkillsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          if (existsSync(join(baseSkillsRoot, entry.name))) continue;
          const entries = readdirSync(join(prSkillsRoot, entry.name));
          if (entries.length === 0) ignoredEmptySkillDirs.push(entry.name);
        }
      }
    }

    if (prJson && baseJson) {
      diffResult = diffNormalizedApplySummary(baseJson, prJson, {
        baseRoots: {
          '<TMP_HOME>': baseHome,
          '<REPO_ROOT>': baseRepoDir,
        },
        prRoots: {
          '<TMP_HOME>': prHome,
          '<REPO_ROOT>': repoDir,
        },
        changedFiles,
        kind,
      });
      if (ignoredEmptySkillDirs.length > 0 && diffResult.unexplainedDiffs.length > 0) {
        diffResult.unexplainedDiffs = diffResult.unexplainedDiffs.filter(
          (d) =>
            !(
              d.path === 'agentsSkillLinks' &&
              typeof d.baseValue === 'number' &&
              typeof d.prValue === 'number' &&
              d.prValue - d.baseValue === ignoredEmptySkillDirs.length
            ),
        );
        diffResult.ok = diffResult.unexplainedDiffs.length === 0;
      }
      if (!diffResult.ok) {
        const listed = diffResult.unexplainedDiffs
          .map((d) => `${d.path} (base=${JSON.stringify(d.baseValue)} vs pr=${JSON.stringify(d.prValue)})`)
          .join(', ');
        g1Failures.push(`存在无法对应到 PR 改动文件的 JSON 差异: ${listed}`);
      }
    }

    if (prJson && existsSync(join(repoDir, 'skills'))) {
      const skillsLink = join(prHome, '.claude', 'skills');
      const preferredSkill = existsSync(join(repoDir, 'skills', 'thread-to-pr'))
        ? 'thread-to-pr'
        : (() => {
            const skillsDir = join(repoDir, 'skills');
            if (!existsSync(skillsDir)) return null;
            const first = readdirSync(skillsDir, { withFileTypes: true }).find(
              (d) => d.isDirectory() && !d.name.startsWith('.'),
            );
            return first ? first.name : null;
          })();
      const probePath = preferredSkill ? join(skillsLink, preferredSkill) : skillsLink;
      let resolvedPath = null;
      let insideRepoDir = false;
      try {
        resolvedPath = realpathSync(probePath);
        insideRepoDir = isPathInsideRoot(resolvedPath, repoDir);
      } catch {
        insideRepoDir = false;
      }
      skillLinkCheck = {
        skillName: preferredSkill,
        linkPath: probePath,
        resolvedPath,
        insideRepoDir,
      };
      if (!insideRepoDir) {
        g1Failures.push(`临时家目录技能软链未解析到检出目录内: ${probePath} -> ${resolvedPath}`);
      }
    }

    checks.G1 = {
      id: 'G1',
      status: g1Failures.length === 0 ? 'pass' : 'fail',
      reason:
        g1Failures.length === 0
          ? 'PR 与 base 临时家目录装配均成功，路径隔离通过，差异与 PR 改动一致'
          : g1Failures.join('；'),
      details: {
        baseRef: base,
        baseCommit,
        prExitCode: prApplyRes.status,
        baseExitCode: baseApplyRes.status,
        outsidePaths,
        outsidePathCount: outsidePaths.length,
        changedFiles,
        jsonDiffs: diffResult.diffs,
        unexplainedDiffs: diffResult.unexplainedDiffs,
        ...(ignoredEmptySkillDirs.length > 0 ? { ignoredEmptySkillDirs } : {}),
        ...(skillLinkCheck ? { skillLinkCheck } : {}),
      },
    };

    // --- G2: Claude config selfcheck (`claude doctor` in empty dir) ---
    const claudeRes = runClaudeDoctor(claudeBin, emptyCwd, prHome, env);
    if (claudeRes.error) {
      checks.G2 = {
        id: 'G2',
        status: 'fail',
        reason: `claude doctor 执行失败: ${claudeRes.error.message}`,
        details: { exitCode: claudeRes.status, error: claudeRes.error.message },
      };
    } else {
      const combined = [claudeRes.stdout || '', claudeRes.stderr || ''].filter(Boolean).join('\n');
      const g2Eval = evaluateClaudeDoctorOutput(combined);
      checks.G2 = {
        id: 'G2',
        status: g2Eval.status,
        reason: g2Eval.reason,
        details: {
          exitCode: claudeRes.status,
          issues: g2Eval.issues,
          keychainProbe: claudeRes.keychainProbe,
        },
      };
    }

    // --- G3: Codex config selfcheck (`codex doctor --json` + top-level model) ---
    const codexSharedPath = join(codexSharedDir, 'codex', 'config.shared.json');
    let expectedModel = null;
    let sharedModelErr = null;
    try {
      const sharedSpec = JSON.parse(readFileSync(codexSharedPath, 'utf8'));
      const m = sharedSpec?.topLevel?.model;
      if (typeof m === 'string' && m.length > 0) {
        expectedModel = m;
      } else {
        sharedModelErr = `codex/config.shared.json 缺少有效的 topLevel.model`;
      }
    } catch (err) {
      sharedModelErr = `无法读取 codex/config.shared.json: ${err.message}`;
    }
    const codexConfigPath = join(prHome, '.codex', 'config.toml');
    const configTomlText = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : '';

    const codexRes = spawnSync(codexBin, ['doctor', '--json'], {
      cwd: emptyCwd,
      env: fixtureEnv(env, prHome),
      encoding: 'utf8',
      timeout: 30000,
    });
    if (sharedModelErr) {
      checks.G3 = {
        id: 'G3',
        status: 'fail',
        reason: sharedModelErr,
        details: { exitCode: codexRes.status, codexSharedPath },
      };
    } else if (codexRes.error) {
      checks.G3 = {
        id: 'G3',
        status: 'fail',
        reason: `codex doctor --json 执行失败: ${codexRes.error.message}`,
        details: { exitCode: codexRes.status, error: codexRes.error.message },
      };
    } else {
      const g3Eval = evaluateCodexDoctorOutput(codexRes.stdout || '', {
        configTomlText,
        expectedModel,
        isolatedHome: true,
      });
      checks.G3 = {
        id: 'G3',
        status: g3Eval.status,
        reason: g3Eval.reason,
        details: {
          exitCode: codexRes.status,
          topLevelModel: g3Eval.topLevelModel,
          expectedModel: g3Eval.expectedModel,
          ignoredNetworkChecks: g3Eval.ignoredNetworkChecks,
          ...(g3Eval.ignoredUpdateProbes.length > 0 ? { ignoredUpdateProbes: g3Eval.ignoredUpdateProbes } : {}),
          ...(g3Eval.ignoredRuntimeChecks.length > 0 ? { ignoredRuntimeChecks: g3Eval.ignoredRuntimeChecks } : {}),
          ...(g3Eval.ignoredEnvChecks.length > 0 ? { ignoredEnvChecks: g3Eval.ignoredEnvChecks } : {}),
          nonNetworkFailures: g3Eval.nonNetworkFailures,
          issues: g3Eval.issues,
        },
      };
    }

    // --- G4: Antigravity ---
    checks.G4 = {
      id: 'G4',
      status: 'skip',
      reason: 'Antigravity 没有自检命令，由 W2 单测兜底',
    };

    // --- G5: Entry-point smoke for PR-changed scripts ---
    checks.G5 = runG5EntrySmoke({
      repoDir,
      prHome,
      kind,
      changedFiles,
      env,
      cwd: emptyCwd,
      nodeBin,
      bashBin,
      pythonBin,
    });

    // --- G6: Windows (PC) dry-run assembly ---
    checks.G6 = runG6WindowsDryRun({
      repoDir,
      kind,
      changedFiles,
      env,
      fleetPrTestScript: rawOptions.fleetPrTestScript,
      spawn: rawOptions.g6Spawn,
      timeoutMs: rawOptions.g6TimeoutMs ?? g6TimeoutMs(Date.now() - startedAt),
    });

    return buildReport({ kind, repoDir, base, device, checks });
  } finally {
    rmSync(runTmp, { recursive: true, force: true });
  }
}

function buildReport({ kind, repoDir, base, device, checks }) {
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const item of Object.values(checks)) {
    if (item.status === 'pass') counts.pass += 1;
    else if (item.status === 'fail') counts.fail += 1;
    else if (item.status === 'skip') counts.skip += 1;
  }
  return {
    schemaVersion: 1,
    ok: counts.fail === 0,
    kind,
    repoDir,
    base,
    device,
    checks,
    summary: counts,
  };
}

function formatTextReport(report) {
  const lines = [
    `[workbench-graybox] kind=${report.kind} base=${report.base} ok=${report.ok} (pass=${report.summary.pass} fail=${report.summary.fail} skip=${report.summary.skip})`,
  ];
  for (const id of ['G1', 'G2', 'G3', 'G4', 'G5', 'G6']) {
    const c = report.checks[id];
    if (!c) continue;
    lines.push(`  ${id} [${c.status.toUpperCase()}] ${c.reason}`);
    if (id === 'G1' && c.details?.skillLinkCheck) {
      const s = c.details.skillLinkCheck;
      lines.push(`       skillLink: ${s.linkPath} -> ${s.resolvedPath} (insideRepoDir=${s.insideRepoDir})`);
    }
  }
  return lines.join('\n');
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[workbench-graybox] ${err.message}`);
    console.error(formatHelp());
    return 2;
  }

  if (opts.help) {
    console.log(formatHelp());
    return 0;
  }

  const report = runWorkbenchGraybox(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }
  return report.ok ? 0 : 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main();
}
