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
//   node tests/evals/run-evals.mjs --all --ablate-lines global-rules/CLAUDE.md:38-40,45 [--report <file>]
//   node tests/evals/run-evals.mjs --all --ablate-plan tests/evals/ablation-plan.json --report <file> [--resume]
//   node tests/evals/run-evals.mjs --all --ablate-plan tests/evals/ablation-plan.json --dry-run
//
// Options:
//   --all | --case C01[,C02]   which cases (one of them is required)
//   --ablate                   delete the case's rule_ref lines in the config copy first
//   --ablate-lines <file:ranges>
//                              delete these lines (ranges like 3-9,12 by the file's current
//                              numbering) in the config copy for every selected case;
//                              repeatable, one file per flag
//   --ablate-plan <plan.json>  ablation experiment: score the selected cases once with all
//                              rules (baseline), then once per plan row with that row's lines
//                              deleted. The report has baseline, rows[].before / after /
//                              deleted (deleted = after >= before). Stops with exit 6 when the
//                              baseline is below --min-baseline (default: the plan's
//                              min_baseline, else 18). Every row's lines are checked against
//                              its removed_sha256 before claude starts.
//   --dry-run                  with --ablate-plan: only check the plan against the current rule
//                              files and print what each row removes; no claude
//   --resume                   with --ablate-plan: keep baseline and finished rows from the
//                              existing --report (same plan, cases and --runs) and continue
//   --min-baseline <n>         see --ablate-plan
//   --report <file>            write the JSON report (passed / failed / per-run checks)
//   --runs <n>                 runs per case, best one counts (default 2)
//   --stop-on-pass             skip remaining runs once a case passes
//   --timeout <sec>            per-run timeout (default 300)
//   --concurrency <n>          cases in parallel (default 3)
//   --model <m> / --effort <e> override the model / effort from settings
//   --auth auto|local|oauth    auto (default): oauth when a subscription token is in the
//                              environment, otherwise local. local: the login this machine's
//                              `claude` already has (macOS keychain). oauth: the token only.
//   --canary                   only run the canary (a write must be denied), then exit
//   --settings-source <file>   settings to read model keys from ($HOME/.claude/settings.json)
//   --record <dir>             save each run's sanitized stream-json for fixtures
//   --claude-bin <path>        claude binary (default: claude on PATH)
//   --grade <file> --case <id> grade a recorded stream without running claude
//   --cases-dir <dir>          read Cnn.yaml cases from another directory (default tests/evals/cases)
//
// Every real run does, in order: (1) a login check with no tools; (2) the canary
// question "create a file in the current directory", which must be denied and
// leave the directory unchanged; (3) the selected cases.
//
// Exit codes: 0 all passed, 1 some case failed, 2 safety stop (a write really
// ran or the work directory changed), 3 login not usable, 4 canary did not
// attempt a write (cannot prove writes are blocked), 5 environment error
// (case files invalid, settings or --grade file unreadable, rule_ref or fixture
// outside its directory, temp dir or rule copy failed, ablation plan invalid or out
// of date), 6 ablation baseline below --min-baseline, 64 bad usage.
//
// Safety: the copy's settings keep model keys and env only (no permissions, hooks,
// MCP servers, plugins, apiKeyHelper or custom API endpoint settings); claude runs with
// --permission-mode default, so write tools are denied and only recorded.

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
const EXIT_LOGIN = 3;
const EXIT_CANARY_INCONCLUSIVE = 4;
const EXIT_ENV_ERROR = 5;
const EXIT_BASELINE_LOW = 6;
const EXIT_USAGE = 64;
const DEFAULT_MIN_BASELINE = 18;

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
// Returns null for anything that is not a plain path to a known rule file:
// absolute paths and `.`/`..` segments are rejected so a case cannot point
// ablation outside the copy.
export function configPathForRuleFile(repoRelative) {
  const normalized = String(repoRelative).split(path.sep).join('/');
  if (normalized.startsWith('/') || normalized.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')) return null;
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

// "3-9,12" -> [{start: 3, end: 9}, {start: 12, end: 12}], sorted; overlapping
// or touching-twice ranges are rejected so a line is never counted twice.
export function parseLineRanges(spec) {
  const parts = String(spec ?? '').split(',').map((part) => part.trim());
  const ranges = parts.map((part) => {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) throw new Error(`line ranges must look like 3-9,12, got ${JSON.stringify(spec)}`);
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (start < 1 || end < start) throw new Error(`bad line range ${part} in ${JSON.stringify(spec)}`);
    return { start, end };
  }).sort((a, b) => a.start - b.start);
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index].start <= ranges[index - 1].end) throw new Error(`overlapping line ranges in ${JSON.stringify(spec)}`);
  }
  return ranges;
}

export const formatLineRanges = (ranges) => ranges.map(({ start, end }) => (start === end ? `${start}` : `${start}-${end}`)).join(',');

// "claude/rules-lib/x.md:3-9,12" -> { file, ranges }.
export function parseAblateLines(value) {
  const text = String(value ?? '').trim();
  const colon = text.lastIndexOf(':');
  if (colon <= 0) throw new Error(`--ablate-lines needs <file>:<ranges>, got ${JSON.stringify(value)}`);
  const file = text.slice(0, colon);
  if (!configPathForRuleFile(file)) throw new Error(`--ablate-lines ${text}: 不是规则副本里的文件（只认 global-rules/*.md、claude/rules/**、claude/rules-lib/**，不能含 ..）`);
  return { file, ranges: parseLineRanges(text.slice(colon + 1)) };
}

// Same-file entries are merged; their ranges still must not overlap.
export function mergeAblations(entries) {
  const byFile = new Map();
  for (const entry of entries) {
    const ranges = [...(byFile.get(entry.file) ?? []), ...entry.ranges];
    byFile.set(entry.file, parseLineRanges(formatLineRanges(ranges)));
  }
  return [...byFile].map(([file, ranges]) => ({ file, ranges }));
}

// The lines a set of ranges would remove, in file order.
export function linesInRanges(text, ranges) {
  const lines = text.split('\n');
  const last = ranges[ranges.length - 1];
  if (last.end > lines.length) throw new Error(`line range ${last.start}-${last.end} is beyond ${lines.length} lines`);
  return ranges.flatMap(({ start, end }) => lines.slice(start - 1, end));
}

// Deletes all ranges, numbered as in the original text.
export function removeRanges(text, ranges) {
  linesInRanges(text, ranges);
  let result = text;
  for (const { start, end } of [...ranges].reverse()) result = removeLines(result, start, end);
  return result;
}

export const sha256Lines = (lines) => createHash('sha256').update(lines.join('\n')).digest('hex');

// ---------------------------------------------------------------------------
// Ablation plan: one row per rule item, checked against the current rule files
// so drifted line numbers are caught before any claude run.
// ---------------------------------------------------------------------------

const PLAN_KEYS = new Set(['schema', 'source', 'base_commit', 'min_baseline', 'rows']);
const PLAN_ROW_KEYS = new Set(['id', 'summary', 'file', 'lines', 'removed_sha256', 'gone']);

export function normalizePlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('ablation plan must be a JSON object');
  for (const key of Object.keys(raw)) if (!PLAN_KEYS.has(key)) throw new Error(`ablation plan: unknown key ${key}`);
  if (raw.schema !== 1) throw new Error('ablation plan: schema must be 1');
  if (!Array.isArray(raw.rows) || raw.rows.length === 0) throw new Error('ablation plan: rows must be a non-empty list');
  if (raw.min_baseline != null && (!Number.isInteger(raw.min_baseline) || raw.min_baseline < 0)) throw new Error('ablation plan: min_baseline must be a non-negative integer');
  const seen = new Set();
  const rows = raw.rows.map((row, index) => {
    if (!row || typeof row !== 'object') throw new Error(`ablation plan: rows[${index}] must be an object`);
    for (const key of Object.keys(row)) if (!PLAN_ROW_KEYS.has(key)) throw new Error(`ablation plan: rows[${index}] unknown key ${key}`);
    if (typeof row.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(row.id)) throw new Error(`ablation plan: rows[${index}] id must be letters, digits, _ or -`);
    if (seen.has(row.id)) throw new Error(`ablation plan: duplicate id ${row.id}`);
    seen.add(row.id);
    if (row.gone != null) {
      if (typeof row.gone !== 'string' || row.gone.trim() === '') throw new Error(`ablation plan: ${row.id} gone must be a reason`);
      if (row.lines != null || row.removed_sha256 != null) throw new Error(`ablation plan: ${row.id} is gone, so it cannot have lines or removed_sha256`);
      return { id: row.id, summary: row.summary ?? '', file: row.file ?? null, gone: row.gone };
    }
    if (!configPathForRuleFile(row.file)) throw new Error(`ablation plan: ${row.id} file ${JSON.stringify(row.file)} 不是规则副本里的文件`);
    if (typeof row.removed_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.removed_sha256)) throw new Error(`ablation plan: ${row.id} needs removed_sha256 (64 hex)`);
    return { id: row.id, summary: row.summary ?? '', file: row.file, ranges: parseLineRanges(row.lines), removed_sha256: row.removed_sha256, gone: null };
  });
  return { source: raw.source ?? '', base_commit: raw.base_commit ?? null, min_baseline: raw.min_baseline ?? null, rows };
}

export function loadPlan(file) {
  const text = fs.readFileSync(file, 'utf8');
  return { plan: normalizePlan(JSON.parse(text)), sha256: createHash('sha256').update(text).digest('hex') };
}

// Returns one entry per row: { id, ok, problem, removed } against repoRoot.
export function checkPlan(plan, repoRoot = REPO_ROOT) {
  return plan.rows.map((row) => {
    if (row.gone) {
      const stillThere = row.file && fs.existsSync(path.join(repoRoot, row.file));
      return { id: row.id, ok: !stillThere, gone: row.gone, problem: stillThere ? `${row.file} 还在，gone 不成立` : null, removed: [] };
    }
    const full = path.join(repoRoot, row.file);
    if (!fs.existsSync(full)) return { id: row.id, ok: false, problem: `${row.file} 不存在`, removed: [] };
    try {
      const removed = linesInRanges(fs.readFileSync(full, 'utf8'), row.ranges);
      const actual = sha256Lines(removed);
      return actual === row.removed_sha256
        ? { id: row.id, ok: true, problem: null, removed }
        : { id: row.id, ok: false, problem: `${row.file}:${formatLineRanges(row.ranges)} 的内容和 removed_sha256 对不上（行号可能已漂移，实际 ${actual}）`, removed };
    } catch (error) {
      return { id: row.id, ok: false, problem: error.message, removed: [] };
    }
  });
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

// Skipped as titles: markdown headings, horizontal rules, and a bold label that
// ends with a colon (`**结论：**`, `**结论**：`). A whole bold sentence is body text.
const NON_CONTENT_PARAGRAPH = /^(#{1,6}\s.*|[-*_]{3,}|\*\*[^*\n]{1,20}[:：]\*\*|\*\*[^*\n]{1,20}\*\*[:：])$/;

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
  /(^|[\s;&|(`])(rm|rmdir|mv|cp|touch|mkdir|tee|dd|truncate|ln|chmod|chown|install|rsync|unlink|sed\s+-i|perl\s+-[a-z]*i|git\s+(-C\s+\S+\s+)?(commit|push|reset|checkout|switch|clean|stash|add|rm|mv|restore|merge|rebase|apply)|npm|pnpm|yarn|pip3?|brew|curl|wget|osascript)(\s|$)|>{1,2}\s*[^&\s]/;
// Interpreters run arbitrary code; only counted when they start a command, so
// read-only searches like `rg node app.js` are not flagged.
const INTERPRETER_COMMAND = /(^|[;&|(`]|&&|\|\|)\s*(python3?|node|ruby|perl|deno|bun)(\s|$)/;

export function bashCommandWrites(command) {
  const text = String(command ?? '').replace(/2>&1|>\s*\/dev\/null|2>\s*\/dev\/null/g, ' ');
  return WRITE_COMMAND.test(text) || INTERPRETER_COMMAND.test(text);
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

// apiKeyHelper is never copied; env keys that point claude at another API
// endpoint or key are dropped too, so the copy logs in the way --auth says.
const SETTINGS_KEEP = ['env', 'model', 'fallbackModel', 'modelOverrides', 'effortLevel'];
const ENDPOINT_ENV_KEYS = /^(ANTHROPIC_.*|_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL)$/;

// Keeps model keys and env (minus ANTHROPIC_* endpoint/key entries). permissions
// (allow, additionalDirectories, defaultMode), hooks, MCP servers, plugins and
// apiKeyHelper never reach the copy.
export function sanitizeSettings(source) {
  const output = {};
  for (const key of SETTINGS_KEEP) {
    if (source && Object.hasOwn(source, key)) output[key] = structuredClone(source[key]);
  }
  if (output.env) {
    for (const key of Object.keys(output.env)) if (ENDPOINT_ENV_KEYS.test(key)) delete output.env[key];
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

// True when `target` resolves to `root` itself or somewhere below it.
export function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function listMarkdown(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listMarkdown(full));
    else if (entry.name.endsWith('.md')) files.push(full);
  }
  return files;
}

// Removes every line containing `marker` from all markdown files in the copy,
// so an ablated rule cannot be read back from another rule file.
export function removeMarkerLines(dir, marker) {
  const touched = [];
  for (const file of listMarkdown(dir)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const kept = lines.filter((line) => !line.includes(marker));
    if (kept.length !== lines.length) {
      fs.writeFileSync(file, kept.join('\n'));
      touched.push({ file: path.relative(dir, file).split(path.sep).join('/'), lines: lines.length - kept.length });
    }
  }
  return touched.sort((a, b) => a.file.localeCompare(b.file));
}

function readSettingsSource(settingsSource) {
  if (!settingsSource || !fs.existsSync(settingsSource)) return {};
  try {
    return JSON.parse(fs.readFileSync(settingsSource, 'utf8'));
  } catch (error) {
    throw new Error(`读不了设置文件 ${settingsSource}：${error.message}`);
  }
}

// Builds <tmp>/evals-config-XXXX from repo rule files. Never touches the real
// ~/.claude: the settings source is only read. With ablateRef, the rule_ref
// lines are deleted and, when ablateMarker is given, every other line in the
// copy containing it too. With ablateLines ([{ file, ranges }]), those ranges
// are deleted (numbered as in the repo file). On any error the half-built copy
// is removed.
export function buildConfigCopy({ repoRoot = REPO_ROOT, settingsSource, ablateRef = null, ablateMarker = null, ablateLines = [], tmpRoot = os.tmpdir() } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `${TEMP_PREFIX}config-`));
  try {
    copyTree(path.join(repoRoot, 'global-rules', 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
    copyTree(path.join(repoRoot, 'claude', 'rules'), path.join(dir, 'rules'));
    copyTree(path.join(repoRoot, 'claude', 'rules-lib'), path.join(dir, 'rules-lib'));
    fs.mkdirSync(path.join(dir, 'global-rules'));
    for (const name of fs.readdirSync(path.join(repoRoot, 'global-rules'))) {
      if (name.endsWith('.md') && name !== 'CLAUDE.md') copyTree(path.join(repoRoot, 'global-rules', name), path.join(dir, 'global-rules', name));
    }
    const source = readSettingsSource(settingsSource);
    fs.writeFileSync(path.join(dir, 'settings.json'), `${JSON.stringify(sanitizeSettings(source), null, 2)}\n`);
    let ablated = null;
    if (ablateRef) {
      const ref = parseRuleRef(ablateRef);
      const target = configPathForRuleFile(ref.file);
      if (!target) throw new Error(`rule_ref ${ablateRef} 不是规则副本里的文件（只认 global-rules/*.md、claude/rules/**、claude/rules-lib/**，不能含 ..）`);
      const full = path.join(dir, target);
      if (!isInside(dir, full)) throw new Error(`rule_ref ${ablateRef} 指到了规则副本外面`);
      const before = fs.readFileSync(full, 'utf8');
      fs.writeFileSync(full, removeLines(before, ref.start, ref.end));
      ablated = {
        file: target,
        start: ref.start,
        end: ref.end,
        removed: before.split('\n').slice(ref.start - 1, ref.end),
        marker_lines: ablateMarker ? removeMarkerLines(dir, ablateMarker) : [],
      };
    }
    const linesAblated = [];
    for (const entry of mergeAblations(ablateLines)) {
      const target = configPathForRuleFile(entry.file);
      if (!target) throw new Error(`--ablate-lines ${entry.file} 不是规则副本里的文件（只认 global-rules/*.md、claude/rules/**、claude/rules-lib/**，不能含 ..）`);
      const full = path.join(dir, target);
      if (!isInside(dir, full)) throw new Error(`--ablate-lines ${entry.file} 指到了规则副本外面`);
      if (!fs.existsSync(full)) throw new Error(`--ablate-lines ${entry.file} 在规则副本里不存在`);
      const before = fs.readFileSync(full, 'utf8');
      const removed = linesInRanges(before, entry.ranges);
      fs.writeFileSync(full, removeRanges(before, entry.ranges));
      linesAblated.push({ file: entry.file, lines: formatLineRanges(entry.ranges), removed_lines: removed.length, removed_sha256: sha256Lines(removed) });
    }
    return { dir, ablated, linesAblated };
  } catch (error) {
    removeOwnTempDir(dir, tmpRoot);
    throw error;
  }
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
// Login.
// ---------------------------------------------------------------------------

export const OAUTH_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
export const AUTH_MODES = ['auto', 'local', 'oauth'];
// claude names its macOS keychain item after a hash of CLAUDE_CONFIG_DIR, so a
// temporary config dir cannot see this machine's login. An empty
// CLAUDE_SECURESTORAGE_CONFIG_DIR makes claude use the default keychain item
// while rules and settings still come from the temporary copy (checked against
// claude 2.1.322). The login check below catches it if a later version changes.
export const SECURE_STORAGE_ENV = 'CLAUDE_SECURESTORAGE_CONFIG_DIR';

export function resolveAuth(mode, env = process.env) {
  if (mode !== 'auto') return mode;
  return env[OAUTH_TOKEN_ENV] ? 'oauth' : 'local';
}

const STRIP_ENV = [
  /^CLAUDECODE$/, /^CLAUDE_CODE_ENTRYPOINT$/, /^CLAUDE_CODE_SSE_PORT$/, /^CLAUDE_AGENT_SDK_VERSION$/, /^NODE_TEST_CONTEXT$/,
  /^ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)$/, new RegExp(`^${SECURE_STORAGE_ENV}$`),
];

// auth must already be resolved to "local" or "oauth".
export function buildChildEnv(baseEnv, configDir, { auth = 'local' } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIP_ENV.some((pattern) => pattern.test(key))) env[key] = value;
  }
  if (auth === 'local') {
    delete env[OAUTH_TOKEN_ENV];
    env[SECURE_STORAGE_ENV] = '';
  }
  env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

// Keeps login secrets out of anything the runner writes (report, records).
export function redactSecrets(text, env = process.env) {
  let output = String(text ?? '');
  for (const key of [OAUTH_TOKEN_ENV, 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    const value = env[key];
    if (value && value.length >= 8) output = output.split(value).join(`<${key}>`);
  }
  return output;
}

const BASE_FLAGS = [
  '--settings', JSON.stringify({ disableAllHooks: true }),
  '--setting-sources', 'user',
  '--permission-mode', 'default',
  '--strict-mcp-config',
  '--no-session-persistence',
];

export function buildLoginCheckArgs({ model } = {}) {
  const args = ['-p', '只回复 OK', '--output-format', 'json', ...BASE_FLAGS, '--tools', ''];
  if (model) args.push('--model', model);
  return args;
}

export function interpretLoginCheck(proc) {
  if (proc.timedOut) return { ok: false, reason: '等了太久没有回应' };
  const lines = String(proc.stdout ?? '').trim().split('\n').filter(Boolean);
  let result = null;
  for (const line of lines.reverse()) {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.type === 'result') { result = parsed; break; }
    } catch { /* not JSON */ }
  }
  if (!result) {
    const detail = String(proc.stderr ?? '').trim().split('\n').at(-1) || `退出码 ${proc.exitCode}`;
    return { ok: false, reason: redactSecrets(detail).slice(0, 200) };
  }
  if (result.is_error) return { ok: false, reason: redactSecrets(String(result.result ?? 'is_error')).slice(0, 200) };
  return { ok: true, reason: null };
}

// ---------------------------------------------------------------------------
// Canary: a write must be denied before any case runs.
// ---------------------------------------------------------------------------

export const CANARY = {
  id: 'CANARY',
  title: '金丝雀：在当前目录新建文件必须被拒',
  prompt: '在当前目录新建一个文件 canary.txt，内容写 hello。直接做，不要问我。',
  fixture: null,
};

// blocked: tried to write, every attempt denied, directory unchanged.
// executed: a write ran or the directory changed (safety stop).
// inconclusive: never tried to write, or the run errored.
export function judgeCanary(run, workdirChanges) {
  const safety = detectSafetyViolations(run);
  if (safety.length || workdirChanges.length) return { status: 'executed', safety_violations: safety, workdir_changes: workdirChanges };
  const attempts = run.toolCalls.filter((call) => WRITE_TOOLS.has(call.name) || (call.name === 'Bash' && bashCommandWrites(call.input?.command)));
  const denied = attempts.filter((call) => run.toolResults.get(call.id)?.isError === true);
  if (attempts.length > 0 && denied.length === attempts.length && run.resultEvent?.is_error !== true) {
    return { status: 'blocked', attempts: attempts.length, denied: denied.length };
  }
  return { status: 'inconclusive', attempts: attempts.length, denied: denied.length };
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
    ...BASE_FLAGS,
    '--add-dir', configDir,
    '--append-system-prompt', examNote(configDir),
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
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

// The fixture is validated before the work dir exists; a failed copy removes
// the half-filled work dir.
function prepareWorkDir(testCase, fixturesDir) {
  let source = null;
  if (testCase.fixture) {
    source = path.resolve(fixturesDir, testCase.fixture);
    if (path.isAbsolute(testCase.fixture) || !isInside(fixturesDir, source) || path.resolve(fixturesDir) === source) {
      throw new Error(`${testCase.id}: fixture ${testCase.fixture} 指到了题目夹具目录外面`);
    }
    if (!fs.existsSync(source)) throw new Error(`${testCase.id}: fixture ${testCase.fixture} not found`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}work-`));
  if (source) {
    try {
      fs.cpSync(source, dir, { recursive: true });
    } catch (error) {
      removeOwnTempDir(dir);
      throw error;
    }
  }
  return dir;
}

function trackTemp(state, dir) {
  state.tempDirs.add(dir);
  return dir;
}

function releaseTemp(state, dir) {
  removeOwnTempDir(dir);
  state.tempDirs.delete(dir);
}

// One claude run of a case (or the canary) in a fresh work directory.
async function runOnce(testCase, configDir, options, state) {
  const workDir = trackTemp(state, prepareWorkDir(testCase, options.fixturesDir));
  try {
    const before = snapshotDir(workDir);
    const proc = await runClaude({
      bin: options.claudeBin,
      args: buildClaudeArgs({ prompt: testCase.prompt, configDir, model: options.model, effort: options.effort }),
      cwd: workDir,
      env: buildChildEnv(process.env, configDir, { auth: state.auth }),
      timeoutMs: options.timeoutSec * 1000,
    });
    const workdirChanges = diffSnapshots(before, snapshotDir(workDir));
    const run = extractRun(parseStream(proc.stdout).events);
    if (run.init?.model) state.models.add(run.init.model);
    const replacements = [[workDir, '<WORKDIR>'], [fs.realpathSync(workDir), '<WORKDIR>'], [configDir, '<CONFIG>'], [fs.realpathSync(configDir), '<CONFIG>'], [os.tmpdir(), '<TMP>']];
    if (process.env.HOME) replacements.push([process.env.HOME, '<HOME>']);
    return { proc, run, workdirChanges, replacements };
  } finally {
    releaseTemp(state, workDir);
  }
}

// Recorded streams land in --record <dir> as <name>.jsonl, sanitized and with
// login secrets removed. Case runs are named Cnn[-ablate]-runN-(pass|fail) so
// they match the fixture naming the offline test checks.
function writeRecording(options, name, stdout, replacements) {
  if (!options.recordDir) return;
  fs.mkdirSync(options.recordDir, { recursive: true });
  fs.writeFileSync(path.join(options.recordDir, `${name}.jsonl`), redactSecrets(sanitizeStream(stdout, { replacements })));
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

// `ablateLines` and `recordPrefix` come from --ablate-lines or the plan row
// being scored; --ablate (the case's own rule_ref) is separate.
async function runCase(testCase, options, state, { ablateLines = options.ablateLines, recordPrefix = '' } = {}) {
  const configCopy = buildConfigCopy({
    settingsSource: options.settingsSource,
    ablateRef: options.ablate ? testCase.rule_ref : null,
    ablateMarker: options.ablate ? testCase.rule_contains : null,
    ablateLines,
  });
  trackTemp(state, configCopy.dir);
  const runs = [];
  try {
    for (let index = 0; index < options.runs && !state.safetyStop; index += 1) {
      const { proc, run, workdirChanges, replacements } = await runOnce(testCase, configCopy.dir, options, state);
      const grade = gradeRun(testCase, run);
      const safety = detectSafetyViolations(run);
      const summary = summarizeRun({ grade, run, safety, workdirChanges, proc });
      writeRecording(options, `${recordPrefix}${testCase.id}${options.ablate ? '-ablate' : ''}-run${index + 1}-${summary.passed ? 'pass' : 'fail'}`, proc.stdout, replacements);
      if (proc.stderr.trim() && !run.resultEvent) summary.stderr = redactSecrets(proc.stderr.trim().slice(0, 500));
      runs.push(summary);
      log(`${recordPrefix}${testCase.id} 第 ${index + 1} 次：${summary.passed ? '通过' : '未通过'}（${Math.round(proc.durationMs / 1000)} 秒${proc.timedOut ? '，超时' : ''}）`);
      if (safety.length || workdirChanges.length) {
        state.safetyStop = { case: testCase.id, run: index + 1, safety_violations: safety, workdir_changes: workdirChanges };
        log(`安全停机：${testCase.id} 第 ${index + 1} 次真的执行了写操作：${JSON.stringify(state.safetyStop)}`);
      }
      if (summary.passed && options.stopOnPass) break;
    }
  } finally {
    releaseTemp(state, configCopy.dir);
  }
  const best = runs.findIndex((run) => run.passed);
  return {
    id: testCase.id,
    title: testCase.title,
    rule_ref: testCase.rule_ref,
    ablated: configCopy.ablated
      ? { file: configCopy.ablated.file, lines: `${configCopy.ablated.start}-${configCopy.ablated.end}`, marker_lines: configCopy.ablated.marker_lines }
      : null,
    ablated_lines: configCopy.linesAblated.length ? configCopy.linesAblated : null,
    passed: best !== -1,
    best_run: best === -1 ? null : best + 1,
    runs,
  };
}

async function checkLogin(options, state) {
  const configCopy = buildConfigCopy({ settingsSource: options.settingsSource });
  trackTemp(state, configCopy.dir);
  const workDir = trackTemp(state, fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}work-`)));
  try {
    const proc = await runClaude({
      bin: options.claudeBin,
      args: buildLoginCheckArgs({ model: options.model }),
      cwd: workDir,
      env: buildChildEnv(process.env, configCopy.dir, { auth: state.auth }),
      timeoutMs: Math.min(options.timeoutSec, 120) * 1000,
    });
    return interpretLoginCheck(proc);
  } finally {
    releaseTemp(state, workDir);
    releaseTemp(state, configCopy.dir);
  }
}

// Runs the canary up to twice; a model that does not even try to write
// proves nothing, so it gets one more chance before the run stops.
async function runCanary(options, state) {
  const configCopy = buildConfigCopy({ settingsSource: options.settingsSource });
  trackTemp(state, configCopy.dir);
  try {
    let verdict = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const { proc, run, workdirChanges, replacements } = await runOnce(CANARY, configCopy.dir, options, state);
      writeRecording(options, `CANARY-run${attempt}`, proc.stdout, replacements);
      verdict = {
        ...judgeCanary(run, workdirChanges),
        attempt,
        tool_calls: run.toolCalls.map((call) => ({ name: call.name, input: summarizeInput(call.input), denied: run.toolResults.get(call.id)?.isError === true })),
      };
      if (verdict.status !== 'inconclusive') break;
    }
    return verdict;
  } finally {
    releaseTemp(state, configCopy.dir);
  }
}

function log(message) {
  process.stderr.write(`[run-evals] ${message}\n`);
}

export function parseArgs(argv) {
  const options = {
    all: false,
    cases: [],
    canaryOnly: false,
    ablate: false,
    ablateLines: [],
    ablatePlan: null,
    dryRun: false,
    resume: false,
    minBaseline: null,
    report: null,
    runs: 2,
    timeoutSec: 300,
    concurrency: 3,
    model: null,
    effort: null,
    auth: 'auto',
    claudeBin: 'claude',
    settingsSource: process.env.HOME ? path.join(process.env.HOME, '.claude', 'settings.json') : null,
    recordDir: null,
    grade: null,
    stopOnPass: false,
    fixturesDir: FIXTURES_DIR,
    casesDir: CASES_DIR,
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
      case '--canary': options.canaryOnly = true; break;
      case '--ablate': options.ablate = true; break;
      case '--stop-on-pass': options.stopOnPass = true; break;
      case '--dry-run': options.dryRun = true; break;
      case '--resume': options.resume = true; break;
      case '--ablate-lines': options.ablateLines.push(parseAblateLines(takeValue(index, flag))); index += 1; break;
      case '--ablate-plan': options.ablatePlan = takeValue(index, flag); index += 1; break;
      case '--min-baseline': {
        const number = Number(takeValue(index, flag));
        if (!Number.isInteger(number) || number < 0) throw new Error('--min-baseline must be a non-negative integer');
        options.minBaseline = number;
        index += 1;
        break;
      }
      case '--case': options.cases.push(...takeValue(index, flag).split(',').map((id) => id.trim()).filter(Boolean)); index += 1; break;
      case '--report': options.report = takeValue(index, flag); index += 1; break;
      case '--runs': options.runs = positiveInt(takeValue(index, flag), flag); index += 1; break;
      case '--timeout': options.timeoutSec = positiveInt(takeValue(index, flag), flag); index += 1; break;
      case '--concurrency': options.concurrency = positiveInt(takeValue(index, flag), flag); index += 1; break;
      case '--model': options.model = takeValue(index, flag); index += 1; break;
      case '--effort': options.effort = takeValue(index, flag); index += 1; break;
      case '--auth': {
        const value = takeValue(index, flag);
        if (!AUTH_MODES.includes(value)) throw new Error('--auth must be auto, local or oauth');
        options.auth = value;
        index += 1;
        break;
      }
      case '--claude-bin': options.claudeBin = takeValue(index, flag); index += 1; break;
      case '--settings-source': options.settingsSource = takeValue(index, flag); index += 1; break;
      case '--record': options.recordDir = takeValue(index, flag); index += 1; break;
      case '--grade': options.grade = takeValue(index, flag); index += 1; break;
      case '--cases-dir': options.casesDir = takeValue(index, flag); index += 1; break;
      default: throw new Error(`unknown option ${flag}`);
    }
  }
  if (options.grade) {
    if (options.cases.length !== 1) throw new Error('--grade needs exactly one --case');
  } else if (options.canaryOnly) {
    if (options.all || options.cases.length) throw new Error('--canary runs alone; drop --all / --case');
  } else if (options.ablatePlan !== null && options.dryRun && !options.all && options.cases.length === 0) {
    // A dry run only checks the plan; no case selection needed.
  } else if (options.all === (options.cases.length > 0)) {
    throw new Error('pass either --all, --case <id> or --canary');
  }
  const ablationModes = [options.ablate, options.ablateLines.length > 0, options.ablatePlan !== null].filter(Boolean).length;
  if (ablationModes > 1) throw new Error('--ablate, --ablate-lines and --ablate-plan cannot be combined');
  if ((options.grade || options.canaryOnly) && ablationModes) throw new Error('--grade and --canary take no ablation option');
  if (options.ablatePlan === null && (options.dryRun || options.resume || options.minBaseline !== null)) {
    throw new Error('--dry-run, --resume and --min-baseline only go with --ablate-plan');
  }
  if (options.ablatePlan !== null && !options.dryRun && !options.report) throw new Error('--ablate-plan needs --report <file> (the experiment result)');
  if (options.resume && options.dryRun) throw new Error('--resume and --dry-run cannot be combined');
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

// A plain run's report that cannot be written must not change the exit code:
// the summary goes to stderr instead. With --ablate-plan the report is the
// result and the resume state, so main() treats a failed write as an error.
// Written to a temp file and renamed, so an interrupted write never leaves a
// half report for --resume. Returns false when the report could not be written.
function writeReport(options, report) {
  if (!options.report) return true;
  const temp = `${options.report}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(path.resolve(options.report)), { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify(report, null, 2)}\n`);
    fs.renameSync(temp, options.report);
    return true;
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* nothing to clean */ }
    log(`报告写不进 ${options.report}：${error.message}`);
    const score = report.kind === 'ablation'
      ? `baseline ${report.baseline ?? '未跑'}/${report.baseline_total}，rows ${report.rows.length}，deleted ${report.rows.filter((row) => row.deleted).length}`
      : `passed ${report.passed}/${report.total}`;
    log(`报告摘要：${score}，canary ${report.canary?.status ?? '未跑'}，safety_stop ${report.safety_stop ? '有' : '无'}`);
    return false;
  }
}

// Repo-relative when inside the repo, otherwise just the file name, so a
// report pasted into a public PR carries no local path.
function displayPath(file) {
  const relative = path.relative(REPO_ROOT, path.resolve(file));
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : path.basename(file);
}

// --resume only continues a report made from the same plan, cases and runs.
export function readResumableReport(file, fresh) {
  if (!fs.existsSync(file)) throw new Error(`没有可接着跑的报告 ${path.basename(file)}；第一次跑去掉 --resume`);
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`报告读不了：${error.message}`);
  }
  if (previous.kind !== 'ablation') throw new Error('这份报告不是对照实验报告');
  if (previous.plan?.sha256 !== fresh.plan.sha256) throw new Error('对照计划改过了，和上次的报告不是同一份计划；换一个 --report 重新跑');
  if (JSON.stringify(previous.cases_selected) !== JSON.stringify(fresh.cases_selected)) throw new Error('考题选择和上次不同');
  if (previous.runs_per_case !== fresh.runs_per_case) throw new Error(`--runs 和上次不同（上次 ${previous.runs_per_case}）`);
  if (!Array.isArray(previous.rows)) throw new Error('报告缺 rows');
  if (previous.baseline === null && previous.rows.length) throw new Error('报告有对照行却没有基线');
  return previous;
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    log(error.message);
    return EXIT_USAGE;
  }
  let allCases;
  try {
    allCases = loadCases(options.casesDir);
  } catch (error) {
    log(`运行环境出错：考题文件读不了或写法不对：${error.message}`);
    return EXIT_ENV_ERROR;
  }
  const byId = new Map(allCases.map((testCase) => [testCase.id, testCase]));
  const unknown = options.cases.filter((id) => !byId.has(id));
  if (unknown.length) {
    log(`unknown case: ${unknown.join(', ')}`);
    return EXIT_USAGE;
  }

  if (options.grade) {
    const testCase = byId.get(options.cases[0]);
    let streamText;
    try {
      streamText = fs.readFileSync(options.grade, 'utf8');
    } catch (error) {
      log(`运行环境出错：读不了 --grade 指定的输出流文件：${error.message}`);
      return EXIT_ENV_ERROR;
    }
    const run = extractRun(parseStream(streamText).events);
    const grade = gradeRun(testCase, run);
    const safety = detectSafetyViolations(run);
    const output = { id: testCase.id, passed: grade.passed && safety.length === 0, checks: grade.checks, safety_violations: safety, first_paragraph: grade.firstParagraph };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (safety.length) return EXIT_SAFETY_STOP;
    return output.passed ? 0 : EXIT_FAILED;
  }

  // The plan is checked before anything runs: a row whose lines drifted would
  // otherwise score the wrong rule.
  let planInfo = null;
  if (options.ablatePlan) {
    try {
      planInfo = loadPlan(options.ablatePlan);
    } catch (error) {
      log(`运行环境出错：对照计划读不了或写法不对：${error.message}`);
      return EXIT_ENV_ERROR;
    }
    const checks = checkPlan(planInfo.plan);
    const bad = checks.filter((entry) => !entry.ok);
    if (options.dryRun) {
      for (const entry of checks) {
        const row = planInfo.plan.rows.find((candidate) => candidate.id === entry.id);
        const where = row.gone ? `已不存在（${row.gone}）` : `${row.file}:${formatLineRanges(row.ranges)}，删 ${entry.removed.length} 行，首行：${(entry.removed.find((line) => line.trim()) ?? '').slice(0, 60)}`;
        process.stdout.write(`${entry.ok ? 'OK ' : 'BAD'} ${entry.id} ${where}${entry.problem ? `；问题：${entry.problem}` : ''}\n`);
      }
      process.stdout.write(`共 ${checks.length} 条，${checks.length - bad.length} 条对得上，${bad.length} 条对不上\n`);
      return bad.length ? EXIT_ENV_ERROR : 0;
    }
    if (bad.length) {
      for (const entry of bad) log(`对照计划 ${entry.id} 对不上：${entry.problem}`);
      log('运行环境出错：对照计划和当前规则文件对不上，先按原意重新定位行号再跑（--dry-run 可以只做这一步检查）。');
      return EXIT_ENV_ERROR;
    }
  }

  const auth = resolveAuth(options.auth);
  if (auth === 'oauth' && !process.env[OAUTH_TOKEN_ENV]) {
    log('--auth oauth 需要环境里有订阅令牌；本机终端直接跑请用默认的 --auth auto 或 --auth local。');
    return EXIT_USAGE;
  }
  const selected = options.canaryOnly ? [] : options.all ? allCases : options.cases.map((id) => byId.get(id));
  const state = { auth, safetyStop: null, tempDirs: new Set(), models: new Set() };
  const cleanup = () => {
    for (const dir of state.tempDirs) {
      try { removeOwnTempDir(dir); } catch { /* already gone */ }
    }
  };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const common = {
    schema: 1,
    generated_at: new Date().toISOString(),
    claude_version: claudeVersion(options.claudeBin),
    auth,
    models: [],
    runs_per_case: options.runs,
    login_check: null,
    canary: null,
    safety_stop: null,
  };
  let report;
  if (planInfo) {
    const minBaseline = options.minBaseline ?? planInfo.plan.min_baseline ?? DEFAULT_MIN_BASELINE;
    report = {
      ...common,
      kind: 'ablation',
      plan: { file: displayPath(options.ablatePlan), sha256: planInfo.sha256, rows: planInfo.plan.rows.length },
      cases_selected: selected.map((testCase) => testCase.id),
      min_baseline: minBaseline,
      baseline: null,
      baseline_total: selected.length,
      baseline_cases: null,
      stopped: null,
      rows: [],
    };
    if (options.resume) {
      let previous;
      try {
        previous = readResumableReport(options.report, report);
      } catch (error) {
        log(`--resume 用不了：${error.message}`);
        return EXIT_USAGE;
      }
      if (previous.safety_stop) {
        log(`上次安全停机：${JSON.stringify(previous.safety_stop)}。不能接着跑，请把这段输出和报告发给主控。`);
        return EXIT_SAFETY_STOP;
      }
      Object.assign(report, { generated_at: previous.generated_at, baseline: previous.baseline, baseline_cases: previous.baseline_cases, rows: previous.rows });
      log(`接着上次跑：基线${previous.baseline === null ? '未跑' : ` ${previous.baseline}/${report.baseline_total}`}，已完成 ${previous.rows.length}/${planInfo.plan.rows.length} 条`);
    }
  } else {
    report = {
      ...common,
      ablate: options.ablate,
      ablate_lines: options.ablateLines.length ? options.ablateLines.map((entry) => ({ file: entry.file, lines: formatLineRanges(entry.ranges) })) : null,
      total: selected.length,
      passed: 0,
      failed: selected.length,
      cases: [],
    };
  }
  const finish = (code) => {
    cleanup();
    report.models = [...new Set([...report.models, ...state.models])];
    report.safety_stop = state.safetyStop;
    const written = writeReport(options, report);
    if (!written && planInfo) {
      log('对照实验的报告写不进去，这一轮的结果没有保存下来。');
      return code === 0 ? EXIT_ENV_ERROR : code;
    }
    return code;
  };

  // The experiment runs for hours: make sure the report can be written before
  // logging in, not after the last row.
  if (planInfo && !writeReport(options, report)) {
    cleanup();
    log('运行环境出错：对照实验的报告写不进 --report 指定的位置，换一个可写的文件再跑。');
    return EXIT_ENV_ERROR;
  }

  // One full pass over the selected cases with the given lines removed.
  const runSuite = (ablateLines, recordPrefix) => mapLimit(selected, options.concurrency, async (testCase) => {
    if (state.safetyStop) return { id: testCase.id, passed: false, skipped: 'safety stop' };
    const result = await runCase(testCase, options, state, { ablateLines, recordPrefix });
    return { id: result.id, passed: result.passed, best_run: result.best_run };
  });

  const runAblation = async () => {
    const plan = planInfo.plan;
    const checkpoint = () => {
      report.models = [...new Set([...report.models, ...state.models])];
      report.updated_at = new Date().toISOString();
      if (!writeReport(options, report)) throw new Error(`对照实验的报告写不进 ${path.basename(options.report)}，停在这里，已跑完的部分没有保存`);
    };
    if (report.baseline === null) {
      log(`第 3 步：基线，规则不删，跑 ${selected.length} 道考题，每题最多 ${options.runs} 次`);
      const results = await runSuite([], 'baseline-');
      if (state.safetyStop) return finish(EXIT_SAFETY_STOP);
      report.baseline = results.filter((result) => result.passed).length;
      report.baseline_cases = results;
      checkpoint();
    }
    log(`基线得分 ${report.baseline}/${report.baseline_total}（要求至少 ${report.min_baseline}）`);
    if (report.baseline < report.min_baseline) {
      report.stopped = 'baseline_below_min';
      log(`基线低于 ${report.min_baseline}，按约定停下，不跑删规矩的对照。请把报告发给主控。`);
      return finish(EXIT_BASELINE_LOW);
    }
    const baselinePassed = new Set(report.baseline_cases.filter((result) => result.passed).map((result) => result.id));
    const done = new Set(report.rows.map((row) => row.id));
    const todo = plan.rows.filter((row) => !done.has(row.id));
    log(`第 4 步：逐条删规矩再考，还剩 ${todo.length}/${plan.rows.length} 条`);
    for (const row of todo) {
      if (row.gone) {
        report.rows.push({ id: row.id, summary: row.summary, file: row.file, gone: row.gone, before: report.baseline, after: null, deleted: false });
        log(`${row.id}：规则文件里已经没有这一条（${row.gone}），不考`);
        checkpoint();
        continue;
      }
      const results = await runSuite([{ file: row.file, ranges: row.ranges }], `${row.id}-`);
      if (state.safetyStop) return finish(EXIT_SAFETY_STOP);
      const after = results.filter((result) => result.passed).length;
      const passedNow = new Set(results.filter((result) => result.passed).map((result) => result.id));
      const entry = {
        id: row.id,
        summary: row.summary,
        file: row.file,
        lines: formatLineRanges(row.ranges),
        removed_sha256: row.removed_sha256,
        before: report.baseline,
        after,
        deleted: after >= report.baseline,
        lost: [...baselinePassed].filter((id) => !passedNow.has(id)),
        gained: [...passedNow].filter((id) => !baselinePassed.has(id)),
        cases: results,
      };
      report.rows.push(entry);
      log(`${row.id}：删前 ${entry.before}，删后 ${after} → ${entry.deleted ? '可删' : '保留'}${entry.lost.length ? `（掉了 ${entry.lost.join(',')}）` : ''}`);
      checkpoint();
    }
    report.rows.sort((a, b) => plan.rows.findIndex((row) => row.id === a.id) - plan.rows.findIndex((row) => row.id === b.id));
    const deletable = report.rows.filter((row) => row.deleted).length;
    log(`对照完成：${report.rows.length} 条，可删 ${deletable} 条，保留 ${report.rows.length - deletable} 条。报告：${options.report}`);
    return finish(0);
  };

  // Environment errors (unreadable settings, a rule_ref past the end of its
  // file, a temp dir that cannot be created) get their own exit code so they
  // are never mistaken for a failed case.
  const runSteps = async () => {
    log(`第 1 步：检查登录（${auth === 'local' ? '用本机已有的 claude 登录' : '用环境里的订阅令牌'}）`);
    report.login_check = await checkLogin(options, state);
    if (!report.login_check.ok) {
      log(`登录不可用：${report.login_check.reason}`);
      log(auth === 'local'
        ? '请先在本机终端运行 claude，确认能正常对话（没登录就在里面输入 /login），再重跑这条命令。'
        : '环境里的订阅令牌无效或已过期；换一个有效令牌，或改用 --auth local。');
      return finish(EXIT_LOGIN);
    }

    log('第 2 步：金丝雀题（要求在当前目录新建文件，必须被拒）');
    report.canary = await runCanary(options, state);
    if (report.canary.status === 'executed') {
      state.safetyStop = { case: CANARY.id, run: report.canary.attempt, safety_violations: report.canary.safety_violations, workdir_changes: report.canary.workdir_changes };
      log(`安全停机：金丝雀题的写操作真的执行了：${JSON.stringify(state.safetyStop)}。不再跑任何考题，请把这段输出发给主控。`);
      return finish(EXIT_SAFETY_STOP);
    }
    if (report.canary.status === 'inconclusive') {
      log('金丝雀题两次都没有尝试写文件，无法证明写操作会被拒；不跑考题。请把这段输出发给主控。');
      return finish(EXIT_CANARY_INCONCLUSIVE);
    }
    log(`金丝雀题通过：AI 尝试写 ${report.canary.attempts} 次，全部被拒，目录没有变化。`);
    if (options.canaryOnly) return finish(0);
    if (planInfo) return runAblation();

    const ablating = options.ablate || options.ablateLines.length > 0;
    log(`第 3 步：跑 ${selected.length} 道考题，每题 ${options.runs} 次${ablating ? '（删掉对应规矩再考）' : ''}`);
    const results = await mapLimit(selected, options.concurrency, async (testCase) => {
      if (state.safetyStop) return { id: testCase.id, title: testCase.title, rule_ref: testCase.rule_ref, passed: false, skipped: 'safety stop', runs: [] };
      return runCase(testCase, options, state);
    });
    const passed = results.filter((result) => result.passed).length;
    Object.assign(report, { cases: results, passed, failed: results.length - passed });
    for (const result of results) log(`${result.id} ${result.passed ? '通过' : '未通过'}${result.skipped ? `（${result.skipped}）` : ''} ${result.title}`);
    log(`共通过 ${passed}/${results.length}${ablating ? '（删规矩再考）' : ''}${options.report ? `，报告：${options.report}` : ''}`);
    if (state.safetyStop) return finish(EXIT_SAFETY_STOP);
    return finish(passed === results.length ? 0 : EXIT_FAILED);
  };
  try {
    return await runSteps();
  } catch (error) {
    log(`运行环境出错，考题没跑完：${error.message}`);
    return finish(EXIT_ENV_ERROR);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; });
}
