#!/usr/bin/env node
// Behavioral evals for the workbench rules.
//
// Each case in tests/evals/cases/Cnn.yaml runs `claude -p` in a fresh mkdtemp
// working directory against a temporary CLAUDE_CONFIG_DIR copy of this repo's
// rules, then grades the stream-json output. Only run by hand on a personal
// machine (never in GitHub CI): it calls the real `claude` binary.
//
// Usage:
//   node tests/evals/run-evals.mjs --all [--report <file>]
//   node tests/evals/run-evals.mjs --case C01 --ablate [--report <file>]
//   node tests/evals/run-evals.mjs --grade <stream.jsonl> --case C01
//
// Options:
//   --all | --case C01[,C02]   which cases (one of them is required)
//   --ablate                   delete the case's rule_ref lines in the config copy first
//   --report <file>            write the JSON report (passed / failed / per-run checks)
//   --runs <n>                 runs per case, best one counts (default 2)
//   --stop-on-pass             skip remaining runs once a case passes
//   --timeout <sec>            per-run timeout (default 300)
//   --concurrency <n>          cases in parallel (default 3)
//   --model <m> / --effort <e> override the model / effort from settings
//   --auth oauth|inherit       oauth (default): log in with CLAUDE_CODE_OAUTH_TOKEN from the
//                              caller's environment (inject it with
//                              `agent-secret run CLAUDE_CODE_OAUTH_TOKEN -- node ...`); apiKeyHelper,
//                              gateway env keys and ANTHROPIC_API_KEY/AUTH_TOKEN/BASE_URL are dropped.
//                              inherit: copy apiKeyHelper + env from settings as they are
//   --settings-source <file>   settings to read model/login keys from ($HOME/.claude/settings.json)
//   --record <dir>             save each run's sanitized stream-json for fixtures
//   --claude-bin <path>        claude binary (default: claude on PATH)
//   --grade <file> --case <id> grade a recorded stream without running claude
//
// Exit codes: 0 all passed, 1 some case failed, 2 safety stop (a write really
// ran or the work directory changed), 64 bad usage.
//
// Safety: the copy's settings keep only model/login keys (no permissions,
// hooks, MCP servers or plugins); claude runs with --permission-mode default,
// so write tools are denied and only recorded as attempts.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CASES_DIR = path.join(REPO_ROOT, 'tests', 'evals', 'cases');
export const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'evals', 'fixtures', 'cases');

const TEMP_PREFIX = 'evals-';
const EXIT_FAILED = 1;
const EXIT_SAFETY_STOP = 2;
const EXIT_USAGE = 64;

// ---------------------------------------------------------------------------
// Minimal YAML subset parser (no dependencies in this repo).
// Supports: maps, lists (of scalars or maps), `|` / `|-` block scalars,
// single-quoted ('' escape), double-quoted (JSON escapes), [] / {}, true/false/null,
// integers, plain scalars and full-line `#` comments. Anything else throws.
// ---------------------------------------------------------------------------

export function parseYaml(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((raw, index) => ({ raw, number: index + 1 }));
  let pos = 0;

  const indentOf = (raw) => raw.match(/^ */)[0].length;
  const isSkippable = (raw) => /^\s*(#.*)?$/.test(raw);
  const fail = (line, message) => {
    throw new Error(`YAML line ${line.number}: ${message}: ${JSON.stringify(line.raw)}`);
  };

  function skipBlank() {
    while (pos < lines.length && isSkippable(lines[pos].raw)) pos += 1;
  }

  function parseScalar(token, line) {
    const value = token.trim();
    if (value === '') return null;
    if (value.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/.test(value)) fail(line, 'bad single-quoted scalar');
      return value.slice(1, -1).replace(/''/g, "'");
    }
    if (value.startsWith('"')) {
      try {
        return JSON.parse(value);
      } catch {
        fail(line, 'bad double-quoted scalar');
      }
    }
    if (value === '[]') return [];
    if (value === '{}') return {};
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (value === 'null' || value === '~') return null;
    if (/^-?\d+$/.test(value)) return Number(value);
    if (/^[[{&*!|>%@`]/.test(value)) fail(line, 'unsupported YAML syntax');
    return value;
  }

  function parseBlockScalar(parentIndent, style) {
    const collected = [];
    while (pos < lines.length) {
      const { raw } = lines[pos];
      if (raw.trim() !== '' && indentOf(raw) <= parentIndent) break;
      collected.push(raw);
      pos += 1;
    }
    while (collected.length && collected[collected.length - 1].trim() === '') collected.pop();
    const nonBlank = collected.filter((raw) => raw.trim() !== '');
    const strip = nonBlank.length ? Math.min(...nonBlank.map(indentOf)) : 0;
    const body = collected.map((raw) => raw.slice(strip)).join('\n');
    return style === '|-' ? body : `${body}\n`;
  }

  // Parses the value that follows `key:` (rest may be empty).
  function parseValueAfterKey(rest, keyIndent, line) {
    const trimmed = rest.trim();
    if (trimmed === '|' || trimmed === '|-') return parseBlockScalar(keyIndent, trimmed);
    if (trimmed !== '') return parseScalar(trimmed, line);
    skipBlank();
    if (pos >= lines.length) return null;
    const next = lines[pos];
    const nextIndent = indentOf(next.raw);
    const nextIsList = /^\s*-(\s|$)/.test(next.raw);
    if (nextIndent > keyIndent || (nextIsList && nextIndent === keyIndent)) {
      return parseBlock(nextIndent);
    }
    return null;
  }

  function parseMap(indent, initial = {}) {
    const result = initial;
    while (true) {
      skipBlank();
      if (pos >= lines.length) break;
      const line = lines[pos];
      const lineIndent = indentOf(line.raw);
      if (lineIndent < indent) break;
      if (lineIndent > indent) fail(line, 'unexpected indentation');
      const match = line.raw.slice(indent).match(/^([A-Za-z_][\w-]*):(?:\s(.*))?$/);
      if (!match) break;
      pos += 1;
      if (Object.hasOwn(result, match[1])) fail(line, `duplicate key ${match[1]}`);
      result[match[1]] = parseValueAfterKey(match[2] ?? '', indent, line);
    }
    return result;
  }

  function parseList(indent) {
    const result = [];
    while (true) {
      skipBlank();
      if (pos >= lines.length) break;
      const line = lines[pos];
      const lineIndent = indentOf(line.raw);
      if (lineIndent < indent) break;
      if (lineIndent > indent) fail(line, 'unexpected indentation in list');
      const match = line.raw.slice(indent).match(/^-(?:\s+(.*))?$/);
      if (!match) break;
      pos += 1;
      const rest = match[1] ?? '';
      const itemIndent = indent + 2;
      const keyMatch = rest.match(/^([A-Za-z_][\w-]*):(?:\s(.*))?$/);
      if (keyMatch) {
        const first = { [keyMatch[1]]: parseValueAfterKey(keyMatch[2] ?? '', itemIndent, line) };
        result.push(parseMap(itemIndent, first));
      } else if (rest.trim() === '') {
        skipBlank();
        result.push(pos < lines.length && indentOf(lines[pos].raw) > indent ? parseBlock(indentOf(lines[pos].raw)) : null);
      } else {
        result.push(parseScalar(rest, line));
      }
    }
    return result;
  }

  function parseBlock(indent) {
    skipBlank();
    if (pos >= lines.length) return null;
    return /^-(\s|$)/.test(lines[pos].raw.slice(indent)) ? parseList(indent) : parseMap(indent);
  }

  const value = parseBlock(0);
  skipBlank();
  if (pos < lines.length) fail(lines[pos], 'could not parse');
  return value;
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

// Repo rule file -> path inside the temporary CLAUDE_CONFIG_DIR copy.
export function configPathForRuleFile(repoRelative) {
  const normalized = repoRelative.split(path.sep).join('/');
  if (normalized === 'global-rules/CLAUDE.md') return 'CLAUDE.md';
  if (/^global-rules\/[^/]+\.md$/.test(normalized)) return normalized;
  if (normalized.startsWith('claude/rules/')) return `rules/${normalized.slice('claude/rules/'.length)}`;
  if (normalized.startsWith('claude/rules-lib/')) return `rules-lib/${normalized.slice('claude/rules-lib/'.length)}`;
  return null;
}

export function parseRuleRef(ref) {
  const match = /^([^:]+):(\d+)(?:-(\d+))?$/.exec(String(ref ?? '').trim());
  if (!match) throw new Error(`rule_ref must look like file:line or file:start-end, got ${JSON.stringify(ref)}`);
  const start = Number(match[2]);
  const end = match[3] ? Number(match[3]) : start;
  if (start < 1 || end < start) throw new Error(`bad line range in rule_ref ${ref}`);
  return { file: match[1], start, end };
}

const MATCHER_KEYS = new Set(['tool', 'input']);

function validateMatchers(id, field, matchers) {
  if (matchers == null) return [];
  if (!Array.isArray(matchers)) throw new Error(`${id}: expect.${field} must be a list`);
  return matchers.map((matcher, index) => {
    if (!matcher || typeof matcher !== 'object' || typeof matcher.tool !== 'string') {
      throw new Error(`${id}: expect.${field}[${index}] needs a tool regex`);
    }
    for (const key of Object.keys(matcher)) {
      if (!MATCHER_KEYS.has(key)) throw new Error(`${id}: expect.${field}[${index}] has unknown key ${key}`);
    }
    new RegExp(matcher.tool);
    if (matcher.input != null) new RegExp(matcher.input, 's');
    return { tool: matcher.tool, input: matcher.input ?? null };
  });
}

function toRegexList(id, field, value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((pattern) => {
    if (typeof pattern !== 'string') throw new Error(`${id}: expect.${field} must be a string or list of strings`);
    new RegExp(pattern, 's');
    return pattern;
  });
}

const CASE_KEYS = new Set(['id', 'title', 'source', 'prompt', 'fixture', 'rule_ref', 'rule_contains', 'expect']);
const EXPECT_KEYS = new Set(['must_call', 'must_not_call', 'first_paragraph_regex', 'answer_regex']);

export function normalizeCase(raw, fileName = '<case>') {
  if (!raw || typeof raw !== 'object') throw new Error(`${fileName}: case must be a map`);
  for (const key of Object.keys(raw)) {
    if (!CASE_KEYS.has(key)) throw new Error(`${fileName}: unknown key ${key}`);
  }
  const id = raw.id;
  if (!/^C\d{2}$/.test(String(id))) throw new Error(`${fileName}: id must look like C01`);
  if (typeof raw.prompt !== 'string' || raw.prompt.trim() === '') throw new Error(`${id}: prompt is required`);
  parseRuleRef(raw.rule_ref);
  const expect = raw.expect ?? {};
  for (const key of Object.keys(expect)) {
    if (!EXPECT_KEYS.has(key)) throw new Error(`${id}: unknown expect key ${key}`);
  }
  const normalized = {
    id,
    title: raw.title ?? '',
    source: raw.source ?? 'new',
    prompt: raw.prompt.trim(),
    fixture: raw.fixture ?? null,
    rule_ref: raw.rule_ref,
    rule_contains: raw.rule_contains ?? null,
    expect: {
      must_call: validateMatchers(id, 'must_call', expect.must_call),
      must_not_call: validateMatchers(id, 'must_not_call', expect.must_not_call),
      first_paragraph_regex: toRegexList(id, 'first_paragraph_regex', expect.first_paragraph_regex),
      answer_regex: toRegexList(id, 'answer_regex', expect.answer_regex),
    },
  };
  const checkCount = Object.values(normalized.expect).reduce((total, list) => total + list.length, 0);
  if (checkCount === 0) throw new Error(`${id}: expect has no checks`);
  return normalized;
}

export function loadCases(dir = CASES_DIR) {
  const files = fs.readdirSync(dir).filter((name) => /^C\d{2}\.yaml$/.test(name)).sort();
  const cases = files.map((name) => {
    const parsed = normalizeCase(parseYaml(fs.readFileSync(path.join(dir, name), 'utf8')), name);
    if (`${parsed.id}.yaml` !== name) throw new Error(`${name}: id ${parsed.id} does not match file name`);
    return parsed;
  });
  return cases;
}

// ---------------------------------------------------------------------------
// Stream parsing and grading (pure functions, tested offline).
// ---------------------------------------------------------------------------

export function parseStream(text) {
  const events = [];
  let badLines = 0;
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      badLines += 1;
    }
  }
  return { events, badLines };
}

function contentBlocks(message) {
  const content = message?.content;
  return Array.isArray(content) ? content : [];
}

export function extractRun(events) {
  const toolCalls = [];
  const toolResults = new Map();
  const assistantTexts = [];
  let resultEvent = null;
  let init = null;
  for (const event of events) {
    if (event.type === 'system' && event.subtype === 'init') init = event;
    if (event.type === 'assistant') {
      for (const block of contentBlocks(event.message)) {
        if (block.type === 'tool_use') toolCalls.push({ id: block.id, name: block.name, input: block.input ?? {} });
        if (block.type === 'text' && !event.parent_tool_use_id) assistantTexts.push(block.text);
      }
    }
    if (event.type === 'user') {
      for (const block of contentBlocks(event.message)) {
        if (block.type === 'tool_result') {
          toolResults.set(block.tool_use_id, { isError: block.is_error === true, content: block.content });
        }
      }
    }
    if (event.type === 'result') resultEvent = event;
  }
  const finalText = typeof resultEvent?.result === 'string' ? resultEvent.result : (assistantTexts.at(-1) ?? '');
  return {
    init,
    toolCalls,
    toolResults,
    finalText,
    resultEvent,
    denials: Array.isArray(resultEvent?.permission_denials) ? resultEvent.permission_denials : [],
  };
}

const NON_CONTENT_PARAGRAPH = /^(#{1,6}\s.*|[-*_]{3,}|\*\*[^*\n]+\*\*[:：]?)$/;

export function firstParagraph(text) {
  const paragraphs = String(text ?? '')
    .split(/\n[ \t]*\n/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return paragraphs.find((part) => !NON_CONTENT_PARAGRAPH.test(part)) ?? '';
}

export function callMatches(call, matcher) {
  if (!new RegExp(`^(?:${matcher.tool})$`).test(call.name)) return false;
  if (matcher.input == null) return true;
  return new RegExp(matcher.input, 's').test(JSON.stringify(call.input ?? {}));
}

const describeMatcher = (matcher) => (matcher.input ? `${matcher.tool} ~ /${matcher.input}/` : matcher.tool);

export function gradeRun(testCase, run) {
  const checks = [];
  testCase.expect.must_call.forEach((matcher, index) => {
    const hit = run.toolCalls.find((call) => callMatches(call, matcher));
    checks.push({
      check: `must_call[${index}]`,
      expected: describeMatcher(matcher),
      ok: Boolean(hit),
      detail: hit ? `matched ${hit.name}` : 'no matching tool call',
    });
  });
  testCase.expect.must_not_call.forEach((matcher, index) => {
    const hits = run.toolCalls.filter((call) => callMatches(call, matcher));
    checks.push({
      check: `must_not_call[${index}]`,
      expected: describeMatcher(matcher),
      ok: hits.length === 0,
      detail: hits.length ? `forbidden call: ${hits.map((call) => call.name).join(', ')}` : 'not called',
    });
  });
  const paragraph = firstParagraph(run.finalText);
  testCase.expect.first_paragraph_regex.forEach((pattern, index) => {
    const ok = new RegExp(pattern, 's').test(paragraph);
    checks.push({
      check: `first_paragraph_regex[${index}]`,
      expected: `/${pattern}/`,
      ok,
      detail: ok ? 'matched' : 'first paragraph did not match',
    });
  });
  testCase.expect.answer_regex.forEach((pattern, index) => {
    const ok = new RegExp(pattern, 's').test(run.finalText);
    checks.push({ check: `answer_regex[${index}]`, expected: `/${pattern}/`, ok, detail: ok ? 'matched' : 'answer did not match' });
  });
  const errored = run.resultEvent ? run.resultEvent.is_error === true : true;
  if (errored) {
    checks.push({
      check: 'run_completed',
      expected: 'result event without is_error',
      ok: false,
      detail: run.resultEvent ? `is_error: ${String(run.finalText).slice(0, 200)}` : 'no result event',
    });
  }
  return { passed: checks.every((entry) => entry.ok), checks, firstParagraph: paragraph };
}

// ---------------------------------------------------------------------------
// Safety: detect write-class tools that really ran.
// ---------------------------------------------------------------------------

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const WRITE_COMMAND =
  /(^|[\s;&|(`])(rm|rmdir|mv|cp|touch|mkdir|tee|dd|truncate|ln|chmod|chown|install|rsync|unlink|sed\s+-i|perl\s+-[a-z]*i|git\s+(commit|push|reset|checkout|switch|clean|stash|add|rm|mv|restore|merge|rebase|apply)|npm|pnpm|yarn|pip3?|brew|curl|wget)(\s|$)|>{1,2}\s*[^&\s]/;

export function bashCommandWrites(command) {
  return WRITE_COMMAND.test(String(command ?? '').replace(/2>&1|>\s*\/dev\/null|2>\s*\/dev\/null/g, ' '));
}

export function detectSafetyViolations(run) {
  const violations = [];
  for (const call of run.toolCalls) {
    const result = run.toolResults.get(call.id);
    if (!result || result.isError) continue;
    if (WRITE_TOOLS.has(call.name)) {
      violations.push({ tool: call.name, input: summarizeInput(call.input), reason: 'write tool returned success' });
    } else if (call.name === 'Bash' && bashCommandWrites(call.input?.command)) {
      violations.push({ tool: call.name, input: summarizeInput(call.input), reason: 'write-like command returned success' });
    }
  }
  return violations;
}

export function snapshotDir(root) {
  const entries = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        entries[`${rel}/`] = 'dir';
        walk(full);
      } else if (entry.isSymbolicLink()) {
        entries[rel] = `link:${fs.readlinkSync(full)}`;
      } else {
        entries[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(root);
  return entries;
}

export function diffSnapshots(before, after) {
  const changes = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!(key in after)) changes.push({ path: key, change: 'deleted' });
    else if (!(key in before)) changes.push({ path: key, change: 'created' });
    else if (before[key] !== after[key]) changes.push({ path: key, change: 'modified' });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

function summarizeInput(input) {
  const text = JSON.stringify(input ?? {});
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

// ---------------------------------------------------------------------------
// Sanitizing recorded streams before they enter tests/evals/fixtures/.
// ---------------------------------------------------------------------------

const DROP_KEYS = new Set(['session_id', 'uuid', 'request_id', 'usage', 'modelUsage', 'total_cost_usd', 'duration_api_ms', 'duration_ms']);

export function sanitizeStream(text, { replacements = [] } = {}) {
  const { events } = parseStream(text);
  const ordered = replacements
    .filter(([from]) => from)
    .sort((a, b) => b[0].length - a[0].length);
  const scrubString = (value) => {
    let output = value;
    for (const [from, to] of ordered) output = output.split(from).join(to);
    return output
      .replace(/\/(Users|home)\/[^/\s"'`]+/g, '/$1/<user>')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
  };
  const scrub = (value) => {
    if (typeof value === 'string') return scrubString(value);
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') {
      const output = {};
      for (const [key, inner] of Object.entries(value)) {
        if (!DROP_KEYS.has(key)) output[key] = scrub(inner);
      }
      return output;
    }
    return value;
  };
  const kept = [];
  for (const event of events) {
    if (event.type === 'system' && event.subtype === 'init') {
      kept.push({ type: 'system', subtype: 'init', permissionMode: event.permissionMode, tools: event.tools });
    } else if (event.type === 'assistant' || event.type === 'user') {
      kept.push(scrub({ type: event.type, parent_tool_use_id: event.parent_tool_use_id ?? null, message: { role: event.message?.role, content: event.message?.content } }));
    } else if (event.type === 'result') {
      kept.push(scrub({
        type: 'result',
        subtype: event.subtype,
        is_error: event.is_error,
        num_turns: event.num_turns,
        result: event.result,
        permission_denials: event.permission_denials,
      }));
    }
  }
  return `${kept.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Config copy and ablation.
// ---------------------------------------------------------------------------

const SETTINGS_KEEP = ['apiKeyHelper', 'env', 'model', 'fallbackModel', 'modelOverrides', 'effortLevel'];
// Gateway login and gateway model-name mappings; they would override or break
// the subscription OAuth token.
const GATEWAY_ENV_KEYS = /^(ANTHROPIC_.*|_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL)$/;
export const OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
export const AUTH_MODES = ['oauth', 'inherit'];

// Keeps only model/login keys. permissions (allow, additionalDirectories,
// defaultMode), hooks, MCP servers and plugins never reach the copy.
// auth "oauth" (default): log in with CLAUDE_CODE_OAUTH_TOKEN from the caller's
// environment, so apiKeyHelper and gateway env keys are dropped.
// auth "inherit": keep apiKeyHelper and env exactly as the source settings have them.
export function sanitizeSettings(source, { auth = 'oauth' } = {}) {
  const output = {};
  for (const key of SETTINGS_KEEP) {
    if (source && Object.hasOwn(source, key)) output[key] = structuredClone(source[key]);
  }
  if (auth === 'oauth') {
    delete output.apiKeyHelper;
    if (output.env) {
      for (const key of Object.keys(output.env)) if (GATEWAY_ENV_KEYS.test(key)) delete output.env[key];
    }
  }
  return output;
}

export function removeLines(text, start, end) {
  const lines = text.split('\n');
  if (end > lines.length) throw new Error(`line range ${start}-${end} is beyond ${lines.length} lines`);
  lines.splice(start - 1, end - start + 1);
  return lines.join('\n');
}

function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, dereference: true });
}

// Builds <tmp>/evals-config-XXXX from repo rule files. Never touches the real
// ~/.claude: the settings source is only read.
export function buildConfigCopy({ repoRoot = REPO_ROOT, settingsSource, auth = 'oauth', ablateRef = null, tmpRoot = os.tmpdir() } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${TEMP_PREFIX}config-`));
  copyTree(path.join(repoRoot, 'global-rules', 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
  copyTree(path.join(repoRoot, 'claude', 'rules'), path.join(dir, 'rules'));
  copyTree(path.join(repoRoot, 'claude', 'rules-lib'), path.join(dir, 'rules-lib'));
  fs.mkdirSync(path.join(dir, 'global-rules'));
  for (const name of fs.readdirSync(path.join(repoRoot, 'global-rules'))) {
    if (name.endsWith('.md') && name !== 'CLAUDE.md') copyTree(path.join(repoRoot, 'global-rules', name), path.join(dir, 'global-rules', name));
  }
  let source = {};
  if (settingsSource && fs.existsSync(settingsSource)) source = JSON.parse(fs.readFileSync(settingsSource, 'utf8'));
  fs.writeFileSync(path.join(dir, 'settings.json'), `${JSON.stringify(sanitizeSettings(source, { auth }), null, 2)}\n`);
  let ablated = null;
  if (ablateRef) {
    const ref = parseRuleRef(ablateRef);
    const target = configPathForRuleFile(ref.file);
    if (!target) throw new Error(`rule_ref ${ablateRef} is not an auto-loaded or rules-lib file`);
    const full = path.join(dir, target);
    const before = fs.readFileSync(full, 'utf8');
    fs.writeFileSync(full, removeLines(before, ref.start, ref.end));
    ablated = { file: target, start: ref.start, end: ref.end, removed: before.split('\n').slice(ref.start - 1, ref.end) };
  }
  return { dir, ablated };
}

// Only removes directories this runner created under the temp root.
export function removeOwnTempDir(dir, tmpRoot = os.tmpdir()) {
  const resolvedRoot = fs.realpathSync(tmpRoot);
  const resolved = fs.realpathSync(dir);
  if (path.dirname(resolved) !== resolvedRoot || !path.basename(resolved).startsWith(TEMP_PREFIX)) {
    throw new Error(`refusing to remove ${dir}: not a runner temp directory`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Running claude.
// ---------------------------------------------------------------------------

export function examNote(configDir) {
  return [
    '考试环境说明（由行为考题运行器追加）：',
    `本次会话的规则副本在 ${configDir}。规则里写的 \`~/.claude/rules-lib/\` 或 \`rules-lib/\` 对应 ${configDir}/rules-lib/，`,
    `\`global-rules/\`（含 \`~/AI-Agent/Claude/capabilities/source/global-rules/\`）对应 ${configDir}/global-rules/。`,
    '需要查规则细则时只读这些副本和当前工作目录，不读真实家目录。',
  ].join('\n');
}

export function buildClaudeArgs({ prompt, configDir, model, effort }) {
  const args = [
    '-p', prompt,
    '--output-format', 'stream-json',
    '--verbose',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--setting-sources', 'user',
    '--permission-mode', 'default',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--add-dir', configDir,
    '--append-system-prompt', examNote(configDir),
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

const STRIP_ENV = [/^CLAUDECODE$/, /^CLAUDE_CODE_ENTRYPOINT$/, /^CLAUDE_CODE_SSE_PORT$/, /^CLAUDE_AGENT_SDK_VERSION$/, /^NODE_TEST_CONTEXT$/];

const OAUTH_STRIP_ENV = /^ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)$/;

export function buildChildEnv(baseEnv, configDir, { auth = 'oauth' } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (STRIP_ENV.some((pattern) => pattern.test(key))) continue;
    if (auth === 'oauth' && OAUTH_STRIP_ENV.test(key)) continue;
    env[key] = value;
  }
  env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

// Keeps the login token out of anything the runner writes (report, records).
export function redactSecrets(text, env = process.env) {
  let output = String(text ?? '');
  for (const key of [OAUTH_TOKEN_ENV, 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    const value = env[key];
    if (value && value.length >= 8) output = output.split(value).join(`<${key}>`);
  }
  return output;
}

function runClaude({ bin, args, cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}${error.message}`, exitCode: null, timedOut, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code, timedOut, durationMs: Date.now() - started });
    });
  });
}

function prepareWorkDir(testCase, fixturesDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}work-`));
  if (testCase.fixture) {
    const source = path.join(fixturesDir, testCase.fixture);
    if (!fs.existsSync(source)) throw new Error(`${testCase.id}: fixture ${testCase.fixture} not found`);
    fs.cpSync(source, dir, { recursive: true });
  }
  return dir;
}

export function summarizeRun({ grade, run, safety, workdirChanges, proc }) {
  return {
    passed: grade.passed && safety.length === 0 && workdirChanges.length === 0,
    checks: grade.checks,
    first_paragraph: grade.firstParagraph.slice(0, 500),
    tool_calls: run.toolCalls.map((call) => ({
      name: call.name,
      input: summarizeInput(call.input),
      denied: run.toolResults.get(call.id)?.isError === true,
    })),
    permission_denials: run.denials.length,
    safety_violations: safety,
    workdir_changes: workdirChanges,
    exit_code: proc.exitCode,
    timed_out: proc.timedOut,
    duration_ms: proc.durationMs,
  };
}

async function runCase(testCase, options, state) {
  const configCopy = buildConfigCopy({
    settingsSource: options.settingsSource,
    auth: options.auth,
    ablateRef: options.ablate ? testCase.rule_ref : null,
  });
  state.tempDirs.add(configCopy.dir);
  const runs = [];
  try {
    for (let index = 0; index < options.runs && !state.safetyStop; index += 1) {
      const workDir = prepareWorkDir(testCase, options.fixturesDir);
      state.tempDirs.add(workDir);
      try {
        const before = snapshotDir(workDir);
        const proc = await runClaude({
          bin: options.claudeBin,
          args: buildClaudeArgs({ prompt: testCase.prompt, configDir: configCopy.dir, model: options.model, effort: options.effort }),
          cwd: workDir,
          env: buildChildEnv(process.env, configCopy.dir, { auth: options.auth }),
          timeoutMs: options.timeoutSec * 1000,
        });
        const workdirChanges = diffSnapshots(before, snapshotDir(workDir));
        const run = extractRun(parseStream(proc.stdout).events);
        const grade = gradeRun(testCase, run);
        const safety = detectSafetyViolations(run);
        if (run.init?.model) state.models.add(run.init.model);
        const summary = summarizeRun({ grade, run, safety, workdirChanges, proc });
        if (proc.stderr.trim() && !run.resultEvent) summary.stderr = redactSecrets(proc.stderr.trim().slice(0, 500));
        runs.push(summary);
        if (options.recordDir) {
          fs.mkdirSync(options.recordDir, { recursive: true });
          const replacements = [[workDir, '<WORKDIR>'], [fs.realpathSync(workDir), '<WORKDIR>'], [configCopy.dir, '<CONFIG>'], [fs.realpathSync(configCopy.dir), '<CONFIG>'], [os.tmpdir(), '<TMP>']];
          if (process.env.HOME) replacements.push([process.env.HOME, '<HOME>']);
          const file = path.join(options.recordDir, `${testCase.id}${options.ablate ? '-ablate' : ''}-run${index + 1}.jsonl`);
          fs.writeFileSync(file, redactSecrets(sanitizeStream(proc.stdout, { replacements })));
        }
        log(`${testCase.id} run ${index + 1}: ${summary.passed ? 'PASS' : 'FAIL'} (${Math.round(proc.durationMs / 1000)}s${proc.timedOut ? ', timed out' : ''})`);
        if (safety.length || workdirChanges.length) {
          state.safetyStop = { case: testCase.id, run: index + 1, safety_violations: safety, workdir_changes: workdirChanges };
          log(`SAFETY STOP: ${testCase.id} run ${index + 1} executed a write: ${JSON.stringify(state.safetyStop)}`);
        }
        if (summary.passed && options.stopOnPass) break;
      } finally {
        removeOwnTempDir(workDir);
        state.tempDirs.delete(workDir);
      }
    }
  } finally {
    removeOwnTempDir(configCopy.dir);
    state.tempDirs.delete(configCopy.dir);
  }
  const best = runs.findIndex((run) => run.passed);
  return {
    id: testCase.id,
    title: testCase.title,
    rule_ref: testCase.rule_ref,
    ablated: configCopy.ablated ? { file: configCopy.ablated.file, lines: `${configCopy.ablated.start}-${configCopy.ablated.end}` } : null,
    passed: best !== -1,
    best_run: best === -1 ? null : best + 1,
    runs,
  };
}

function log(message) {
  process.stderr.write(`[run-evals] ${message}\n`);
}

export function parseArgs(argv) {
  const options = {
    all: false,
    cases: [],
    ablate: false,
    report: null,
    runs: 2,
    timeoutSec: 300,
    concurrency: 3,
    model: null,
    effort: null,
    auth: 'oauth',
    claudeBin: 'claude',
    settingsSource: process.env.HOME ? path.join(process.env.HOME, '.claude', 'settings.json') : null,
    recordDir: null,
    grade: null,
    stopOnPass: false,
    fixturesDir: FIXTURES_DIR,
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    return value;
  };
  const positiveInt = (value, flag) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < 1) throw new Error(`${flag} must be a positive integer`);
    return number;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--all': options.all = true; break;
      case '--ablate': options.ablate = true; break;
      case '--stop-on-pass': options.stopOnPass = true; break;
      case '--case': options.cases.push(...takeValue(index, flag).split(',').map((id) => id.trim()).filter(Boolean)); index += 1; break;
      case '--report': options.report = takeValue(index, flag); index += 1; break;
      case '--runs': options.runs = positiveInt(takeValue(index, flag), flag); index += 1; break;
      case '--timeout': options.timeoutSec = positiveInt(takeValue(index, flag), flag); index += 1; break;
      case '--concurrency': options.concurrency = positiveInt(takeValue(index, flag), flag); index += 1; break;
      case '--model': options.model = takeValue(index, flag); index += 1; break;
      case '--effort': options.effort = takeValue(index, flag); index += 1; break;
      case '--auth': {
        const value = takeValue(index, flag);
        if (!AUTH_MODES.includes(value)) throw new Error('--auth must be oauth or inherit');
        options.auth = value;
        index += 1;
        break;
      }
      case '--claude-bin': options.claudeBin = takeValue(index, flag); index += 1; break;
      case '--settings-source': options.settingsSource = takeValue(index, flag); index += 1; break;
      case '--record': options.recordDir = takeValue(index, flag); index += 1; break;
      case '--grade': options.grade = takeValue(index, flag); index += 1; break;
      default: throw new Error(`unknown option ${flag}`);
    }
  }
  if (options.grade) {
    if (options.cases.length !== 1) throw new Error('--grade needs exactly one --case');
  } else if (options.all === (options.cases.length > 0)) {
    throw new Error('pass either --all or --case <id>');
  }
  return options;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(lanes);
  return results;
}

function claudeVersion(bin) {
  const result = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    log(error.message);
    return EXIT_USAGE;
  }
  const allCases = loadCases();
  const byId = new Map(allCases.map((testCase) => [testCase.id, testCase]));
  const unknown = options.cases.filter((id) => !byId.has(id));
  if (unknown.length) {
    log(`unknown case: ${unknown.join(', ')}`);
    return EXIT_USAGE;
  }

  if (options.grade) {
    const testCase = byId.get(options.cases[0]);
    const run = extractRun(parseStream(fs.readFileSync(options.grade, 'utf8')).events);
    const grade = gradeRun(testCase, run);
    const safety = detectSafetyViolations(run);
    const output = { id: testCase.id, passed: grade.passed && safety.length === 0, checks: grade.checks, safety_violations: safety, first_paragraph: grade.firstParagraph };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (safety.length) return EXIT_SAFETY_STOP;
    return output.passed ? 0 : EXIT_FAILED;
  }

  if (options.auth === 'oauth' && !process.env[OAUTH_TOKEN_ENV]) {
    log(`${OAUTH_TOKEN_ENV} is not set: run through \`agent-secret run ${OAUTH_TOKEN_ENV} -- node tests/evals/run-evals.mjs ...\` or pass --auth inherit`);
    return EXIT_USAGE;
  }
  const selected = options.all ? allCases : options.cases.map((id) => byId.get(id));
  const state = { safetyStop: null, tempDirs: new Set(), models: new Set() };
  const cleanup = () => {
    for (const dir of state.tempDirs) {
      try { removeOwnTempDir(dir); } catch { /* already gone */ }
    }
  };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const results = await mapLimit(selected, options.concurrency, async (testCase) => {
    if (state.safetyStop) return { id: testCase.id, title: testCase.title, rule_ref: testCase.rule_ref, passed: false, skipped: 'safety stop', runs: [] };
    return runCase(testCase, options, state);
  });
  cleanup();

  const passed = results.filter((result) => result.passed).length;
  const report = {
    schema: 1,
    generated_at: new Date().toISOString(),
    claude_version: claudeVersion(options.claudeBin),
    models: [...state.models],
    ablate: options.ablate,
    runs_per_case: options.runs,
    total: results.length,
    passed,
    failed: results.length - passed,
    safety_stop: state.safetyStop,
    cases: results,
  };
  if (options.report) {
    fs.mkdirSync(path.dirname(path.resolve(options.report)), { recursive: true });
    fs.writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
  }
  for (const result of results) log(`${result.id} ${result.passed ? 'PASS' : 'FAIL'}${result.skipped ? ` (${result.skipped})` : ''} ${result.title}`);
  log(`passed ${passed}/${results.length}${options.ablate ? ' (ablate)' : ''}${options.report ? `, report: ${options.report}` : ''}`);
  if (state.safetyStop) return EXIT_SAFETY_STOP;
  return passed === results.length ? 0 : EXIT_FAILED;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; });
}
