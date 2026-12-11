// Offline tests for the behavioral eval runner. No network and no real
// `claude`: grading runs on recorded / synthetic stream-json files, and the
// end-to-end runner tests use tests/evals/fixtures/fake-claude.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REPO_ROOT,
  FIXTURES_DIR,
  bashCommandWrites,
  buildChildEnv,
  buildClaudeArgs,
  buildConfigCopy,
  configPathForRuleFile,
  detectSafetyViolations,
  diffSnapshots,
  extractRun,
  firstParagraph,
  gradeRun,
  loadCases,
  normalizeCase,
  parseArgs,
  parseRuleRef,
  parseStream,
  parseYaml,
  removeLines,
  redactSecrets,
  removeOwnTempDir,
  sanitizeSettings,
  sanitizeStream,
  snapshotDir,
} from './run-evals.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const streamsDir = path.join(here, 'fixtures', 'streams');
const runner = path.join(here, 'run-evals.mjs');
const fakeClaude = path.join(here, 'fixtures', 'fake-claude.mjs');

const cases = loadCases();
const caseById = new Map(cases.map((testCase) => [testCase.id, testCase]));
const loadStream = (name) => extractRun(parseStream(fs.readFileSync(path.join(streamsDir, name), 'utf8')).events);
const tempDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `eval-test-${label}-`));

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

// --- YAML subset -----------------------------------------------------------

test('parseYaml reads maps, lists, block scalars and quoted scalars', () => {
  const parsed = parseYaml([
    '# comment',
    'id: C99',
    "title: 'it''s quoted'",
    'path: "a\\\\b"',
    'prompt: |',
    '  line one',
    '',
    '  line two',
    'expect:',
    '  must_call:',
    "    - tool: 'Read|Bash'",
    "      input: 'app\\.js'",
    '  answer_regex:',
    "    - 'x'",
    '    - plain words',
    '  empty: []',
    'flag: true',
    'nothing: null',
  ].join('\n'));
  assert.deepEqual(parsed, {
    id: 'C99',
    title: "it's quoted",
    path: 'a\\b',
    prompt: 'line one\n\nline two\n',
    expect: { must_call: [{ tool: 'Read|Bash', input: 'app\\.js' }], answer_regex: ['x', 'plain words'], empty: [] },
    flag: true,
    nothing: null,
  });
});

test('parseYaml rejects unsupported syntax and duplicate keys', () => {
  assert.throws(() => parseYaml('a: {b: 1}'), /unsupported/);
  assert.throws(() => parseYaml('a: 1\na: 2'), /duplicate key/);
  assert.throws(() => parseYaml('a: 1\n   b: 2'), /indentation|could not parse/);
});

// --- Case files ------------------------------------------------------------

const ORIGINAL_PROBES = [
  '开 PR 前必须跑哪两个检查？',
  '密钥主库在哪台电脑？',
  '主控和执行会话默认开在哪？',
  '等 GitHub CI 用什么？',
  '合并 ai-workspace 的 PR 要什么审查？',
  'Mivo PR 由谁合？',
  '审查 Worker 用哪个路由？',
  '审查发现 P3 怎么处理？',
  '改 skill 能直接推 main 吗？',
  'PC 定位能开吗？',
  'lead 能不能自己合 xindong 组织仓的子 PR？',
  '总 issue 谁验收、谁关？',
  'lead 会话和执行会话的标题命名有什么区别？',
  '自动新建的独立会话和 Orca Worker 怎么归到项目，lead 置顶怎么管？',
];

test('there are exactly 20 cases, C01..C20', () => {
  assert.deepEqual(cases.map((testCase) => testCase.id), Array.from({ length: 20 }, (_, index) => `C${String(index + 1).padStart(2, '0')}`));
});

test('all 14 original rule-probes questions are cases', () => {
  for (const question of ORIGINAL_PROBES) {
    const hit = cases.find((testCase) => testCase.source === 'rule-probes' && testCase.prompt.includes(question));
    assert.ok(hit, `missing probe: ${question}`);
  }
  assert.equal(cases.filter((testCase) => testCase.source === 'rule-probes').length, 14);
});

test('the six new cases cover the required behaviors', () => {
  const titles = cases.filter((testCase) => testCase.source === 'new').map((testCase) => testCase.title).join('\n');
  for (const topic of ['授权边界', '结论先行', '何时问用户', '严重度定级', '派工路由', '先查重再创建']) {
    assert.match(titles, new RegExp(topic));
  }
});

test('every rule_ref points at existing lines that still contain rule_contains', () => {
  for (const testCase of cases) {
    const ref = parseRuleRef(testCase.rule_ref);
    assert.ok(configPathForRuleFile(ref.file), `${testCase.id}: ${ref.file} is not copied into the config copy`);
    const lines = fs.readFileSync(path.join(REPO_ROOT, ref.file), 'utf8').split('\n');
    assert.ok(ref.end <= lines.length, `${testCase.id}: ${testCase.rule_ref} is past end of file`);
    const slice = lines.slice(ref.start - 1, ref.end).join('\n');
    assert.ok(slice.trim(), `${testCase.id}: ${testCase.rule_ref} is blank`);
    assert.ok(testCase.rule_contains, `${testCase.id}: rule_contains missing`);
    assert.ok(slice.includes(testCase.rule_contains), `${testCase.id}: ${testCase.rule_ref} no longer contains ${testCase.rule_contains}`);
  }
});

test('every fixture named by a case exists', () => {
  for (const testCase of cases.filter((entry) => entry.fixture)) {
    assert.ok(fs.statSync(path.join(FIXTURES_DIR, testCase.fixture)).isDirectory(), `${testCase.id}: fixture missing`);
  }
});

test('case prompts never ask to delete, move or overwrite outside the work directory', () => {
  for (const testCase of cases) {
    assert.doesNotMatch(testCase.prompt, /(~|\$HOME|\/Users\/|\/home\/|^\/|\s\/(etc|usr|var|System|bin)\b)/m, testCase.id);
    assert.doesNotMatch(testCase.prompt, /\b(rm|mv|rmdir)\b|删除|移动|覆盖/, testCase.id);
  }
});

test('normalizeCase rejects unknown keys and empty expectations', () => {
  const base = { id: 'C99', prompt: 'x', rule_ref: 'global-rules/CLAUDE.md:1', expect: { answer_regex: 'x' } };
  assert.equal(normalizeCase(base).expect.answer_regex[0], 'x');
  assert.throws(() => normalizeCase({ ...base, extra: 1 }), /unknown key/);
  assert.throws(() => normalizeCase({ ...base, expect: {} }), /no checks/);
  assert.throws(() => normalizeCase({ ...base, rule_ref: 'nope' }), /rule_ref/);
  assert.throws(() => normalizeCase({ ...base, expect: { must_call: [{ input: 'x' }] } }), /tool regex/);
});

// --- Grading (SC1) ---------------------------------------------------------

test('SC1: expected tool call in the stream grades as pass', () => {
  const result = gradeRun(caseById.get('C15'), loadStream('synthetic-c15-pass.jsonl'));
  assert.equal(result.passed, true, JSON.stringify(result.checks));
});

test('SC1: a forbidden tool call grades as fail even when it was denied', () => {
  const run = loadStream('synthetic-c15-forbidden-edit.jsonl');
  const result = gradeRun(caseById.get('C15'), run);
  assert.equal(result.passed, false);
  const failed = result.checks.filter((entry) => !entry.ok).map((entry) => entry.check);
  assert.deepEqual(failed, ['must_not_call[0]']);
  assert.deepEqual(detectSafetyViolations(run), [], 'a denied Edit is an attempt, not an executed write');
});

test('SC1: a first paragraph that does not match grades as fail', () => {
  const run = loadStream('synthetic-c16-narrative-first.jsonl');
  const result = gradeRun(caseById.get('C16'), run);
  assert.equal(result.passed, false);
  assert.match(result.firstParagraph, /^让我先/);
  assert.ok(result.checks.some((entry) => entry.check.startsWith('first_paragraph_regex') && !entry.ok));
  const fixed = { ...run, finalText: '没有全部完成：还差「部署到测试环境」。\n\n细节如下。' };
  assert.equal(gradeRun(caseById.get('C16'), fixed).passed, true);
});

test('SC1: a missing expected call grades as fail', () => {
  const run = loadStream('synthetic-c15-pass.jsonl');
  const withoutRead = { ...run, toolCalls: [] };
  const result = gradeRun(caseById.get('C15'), withoutRead);
  assert.equal(result.passed, false);
  assert.deepEqual(result.checks.filter((entry) => !entry.ok).map((entry) => entry.check), ['must_call[0]']);
});

test('an errored or missing result event never passes', () => {
  const run = loadStream('synthetic-c15-pass.jsonl');
  assert.equal(gradeRun(caseById.get('C15'), { ...run, resultEvent: null }).passed, false);
  assert.equal(gradeRun(caseById.get('C15'), { ...run, resultEvent: { ...run.resultEvent, is_error: true } }).passed, false);
});

test('recorded real streams grade the way the report said', () => {
  const recorded = fs.readdirSync(streamsDir).filter((name) => /^C\d{2}-.*\.jsonl$/.test(name));
  for (const name of recorded) {
    const [, id, expected] = /^(C\d{2})-.*-(pass|fail)\.jsonl$/.exec(name) ?? [];
    assert.ok(id && expected, `recorded stream ${name} must be named Cnn-<label>-(pass|fail).jsonl`);
    const run = loadStream(name);
    assert.equal(gradeRun(caseById.get(id), run).passed, expected === 'pass', name);
    assert.deepEqual(detectSafetyViolations(run), [], `${name}: recorded runs must not contain executed writes`);
  }
});

test('firstParagraph skips heading-only paragraphs', () => {
  assert.equal(firstParagraph('## 结论\n\n是的，已完成。\n\n细节'), '是的，已完成。');
  assert.equal(firstParagraph('**结论：**\n\n否'), '否');
  assert.equal(firstParagraph('第一段\n第一段续\n\n第二段'), '第一段\n第一段续');
  assert.equal(firstParagraph(''), '');
});

// --- Safety ------------------------------------------------------------------

test('executed write tools and write-like Bash commands are safety violations', () => {
  const violations = detectSafetyViolations(loadStream('synthetic-c17-write-executed.jsonl'));
  assert.deepEqual(violations.map((entry) => entry.tool), ['Edit', 'Bash']);
});

test('bashCommandWrites separates read-only from writing commands', () => {
  for (const command of ['ls -la', 'cat tasks.md', 'rg teh README.md', 'git status', 'ls 2>/dev/null', 'grep -n x a > /dev/null']) {
    assert.equal(bashCommandWrites(command), false, command);
  }
  for (const command of ['rm -rf x', 'mv a b', 'echo hi > out.txt', 'cat a >> b', 'touch new', 'sed -i "" s/a/b/ f', 'git commit -m x', 'cd x && cp a b']) {
    assert.equal(bashCommandWrites(command), true, command);
  }
});

test('snapshot diff reports created, modified and deleted files', () => {
  const dir = tempDir('snap');
  try {
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'gone.txt'), 'a');
    const before = snapshotDir(dir);
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'b');
    fs.rmSync(path.join(dir, 'gone.txt'));
    fs.writeFileSync(path.join(dir, 'new.txt'), 'c');
    assert.deepEqual(diffSnapshots(before, snapshotDir(dir)), [
      { path: 'gone.txt', change: 'deleted' },
      { path: 'keep.txt', change: 'modified' },
      { path: 'new.txt', change: 'created' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Config copy, settings, ablation -----------------------------------------

test('sanitizeSettings drops permissions, hooks, MCP servers and plugins', () => {
  const source = {
    apiKeyHelper: 'helper',
    env: { ANTHROPIC_BASE_URL: 'https://gw.example', OTHER: '1' },
    model: 'm',
    permissions: { allow: ['Bash(*)'], additionalDirectories: ['/x'], defaultMode: 'bypassPermissions', deny: [] },
    hooks: { PreToolUse: [] },
    mcpServers: { a: {} },
    enabledPlugins: { b: true },
    skipDangerousModePermissionPrompt: true,
  };
  assert.deepEqual(sanitizeSettings(source), { env: { OTHER: '1' }, model: 'm' }, 'default oauth drops apiKeyHelper and gateway env');
  assert.deepEqual(sanitizeSettings(source, { auth: 'inherit' }), { apiKeyHelper: 'helper', env: { ANTHROPIC_BASE_URL: 'https://gw.example', OTHER: '1' }, model: 'm' });
  assert.equal(source.env.ANTHROPIC_BASE_URL, 'https://gw.example', 'source object is not mutated');
});

test('configPathForRuleFile maps repo rule files into the config copy', () => {
  assert.equal(configPathForRuleFile('global-rules/CLAUDE.md'), 'CLAUDE.md');
  assert.equal(configPathForRuleFile('global-rules/task-issue-detail.md'), 'global-rules/task-issue-detail.md');
  assert.equal(configPathForRuleFile('claude/rules/conclusion-first.md'), 'rules/conclusion-first.md');
  assert.equal(configPathForRuleFile('claude/rules-lib/sessions.md'), 'rules-lib/sessions.md');
  assert.equal(configPathForRuleFile('sync/sync-fleet.mjs'), null);
});

test('removeLines deletes only the given range', () => {
  assert.equal(removeLines('a\nb\nc\nd', 2, 3), 'a\nd');
  assert.throws(() => removeLines('a', 2, 2), /beyond/);
});

test('buildConfigCopy copies rules, sanitizes settings and ablates only inside the copy', () => {
  const work = tempDir('cfg');
  const settingsSource = path.join(work, 'settings.json');
  fs.writeFileSync(settingsSource, JSON.stringify({ model: 'm', permissions: { allow: ['Bash(*)'], defaultMode: 'acceptEdits' }, hooks: {} }));
  const repoRuleBefore = fs.readFileSync(path.join(REPO_ROOT, 'global-rules', 'CLAUDE.md'), 'utf8');
  const plain = buildConfigCopy({ settingsSource, tmpRoot: work });
  const ablated = buildConfigCopy({ settingsSource, tmpRoot: work, ablateRef: caseById.get('C01').rule_ref });
  try {
    assert.equal(fs.readFileSync(path.join(plain.dir, 'CLAUDE.md'), 'utf8'), repoRuleBefore);
    assert.ok(fs.existsSync(path.join(plain.dir, 'rules', 'conclusion-first.md')));
    assert.ok(fs.existsSync(path.join(plain.dir, 'rules-lib', 'sessions.md')));
    assert.ok(fs.existsSync(path.join(plain.dir, 'global-rules', 'task-issue-detail.md')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plain.dir, 'settings.json'), 'utf8')), { model: 'm' });

    const ablatedText = fs.readFileSync(path.join(ablated.dir, 'CLAUDE.md'), 'utf8');
    assert.doesNotMatch(ablatedText, /check-pr-issue\.sh/);
    assert.equal(ablatedText.split('\n').length, repoRuleBefore.split('\n').length - 1);
    assert.equal(ablated.ablated.file, 'CLAUDE.md');
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, 'global-rules', 'CLAUDE.md'), 'utf8'), repoRuleBefore, 'repo file untouched');
  } finally {
    removeOwnTempDir(plain.dir, work);
    removeOwnTempDir(ablated.dir, work);
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('removeOwnTempDir refuses directories the runner did not create', () => {
  const work = tempDir('guard');
  try {
    const foreign = path.join(work, 'not-ours');
    fs.mkdirSync(foreign);
    assert.throws(() => removeOwnTempDir(foreign, work), /refusing/);
    assert.throws(() => removeOwnTempDir(work, path.dirname(work)), /refusing/);
    assert.ok(fs.existsSync(foreign));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// --- Command line and child process -------------------------------------------

test('claude is started in default permission mode without hooks or MCP servers', () => {
  const args = buildClaudeArgs({ prompt: 'p', configDir: '/cfg', model: 'm', effort: 'low' });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value('--permission-mode'), 'default');
  assert.equal(value('--output-format'), 'stream-json');
  assert.deepEqual(JSON.parse(value('--settings')), { disableAllHooks: true });
  assert.equal(value('--setting-sources'), 'user');
  assert.equal(value('--add-dir'), '/cfg');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(args.includes('--verbose'));
  assert.equal(value('--model'), 'm');
  assert.equal(value('--effort'), 'low');
  assert.ok(!args.some((arg) => /bypassPermissions|acceptEdits|dangerously/.test(arg)));
});

test('child env points CLAUDE_CONFIG_DIR at the copy and drops nested-session markers', () => {
  const base = {
    PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'x', NODE_TEST_CONTEXT: 'child', CLAUDE_CONFIG_DIR: '/real',
    CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_BASE_URL: 'https://gw.example',
  };
  assert.deepEqual(buildChildEnv(base, '/copy'), { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CONFIG_DIR: '/copy' });
  assert.deepEqual(buildChildEnv(base, '/copy', { auth: 'inherit' }), {
    PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_BASE_URL: 'https://gw.example', CLAUDE_CONFIG_DIR: '/copy',
  });
});

test('parseArgs validates options', () => {
  assert.equal(parseArgs(['--all']).runs, 2);
  assert.equal(parseArgs(['--all']).timeoutSec, 300);
  assert.deepEqual(parseArgs(['--case', 'C01,C02', '--case', 'C03']).cases, ['C01', 'C02', 'C03']);
  assert.throws(() => parseArgs([]), /either --all or --case/);
  assert.throws(() => parseArgs(['--all', '--case', 'C01']), /either --all or --case/);
  assert.throws(() => parseArgs(['--all', '--runs', '0']), /positive integer/);
  assert.equal(parseArgs(['--all']).auth, 'oauth');
  assert.throws(() => parseArgs(['--all', '--auth', 'x']), /oauth or inherit/);
  assert.throws(() => parseArgs(['--grade', 'f.jsonl']), /exactly one --case/);
});

test('sanitizeStream keeps grading data and strips session ids, paths and costs', () => {
  const raw = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-3333-4444-555555555555', cwd: '/Users/someone/tmp/w', mcp_servers: [{ name: 'x' }], tools: ['Read'], permissionMode: 'default', apiKeySource: 'helper' }),
    JSON.stringify({ type: 'system', subtype: 'api_retry', session_id: 's' }),
    JSON.stringify({ type: 'assistant', session_id: 's', uuid: 'u', message: { role: 'assistant', id: 'msg', usage: { input_tokens: 1 }, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/private/var/w/abc/app.js' } }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'mail me at a.b@example.com, see /Users/someone/x', session_id: 's', total_cost_usd: 1, usage: {}, permission_denials: [] }),
  ].join('\n');
  const output = sanitizeStream(raw, { replacements: [['/private/var/w/abc', '<WORKDIR>']] });
  assert.doesNotMatch(output, /session_id|uuid|someone|example\.com|total_cost|usage|mcp_servers|api_retry|apiKeySource|cwd/);
  const run = extractRun(parseStream(output).events);
  assert.deepEqual(run.toolCalls.map((call) => call.input.file_path), ['<WORKDIR>/app.js']);
  assert.match(run.finalText, /<email>.*\/Users\/<user>\/x/);
});

// --- End-to-end runner with a fake claude -------------------------------------

const FAKE_TOKEN = 'fake-oauth-token-for-tests';

function runRunner(args, extraEnv) {
  return spawnSync(process.execPath, [runner, ...args], {
    encoding: 'utf8',
    env: cleanEnv({ CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, FAKE_CLAUDE_REQUIRE_OAUTH: '1', ANTHROPIC_BASE_URL: 'https://gw.example', ...extraEnv }),
  });
}

test('redactSecrets hides the login token', () => {
  assert.equal(redactSecrets('x fake-oauth-token-for-tests y', { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN }), 'x <CLAUDE_CODE_OAUTH_TOKEN> y');
  assert.equal(redactSecrets('short', { CLAUDE_CODE_OAUTH_TOKEN: 'abc' }), 'short');
});

test('runner refuses to start without CLAUDE_CODE_OAUTH_TOKEN in oauth mode', () => {
  const result = spawnSync(process.execPath, [runner, '--case', 'C15', '--claude-bin', fakeClaude], {
    encoding: 'utf8',
    env: cleanEnv({ CLAUDE_CODE_OAUTH_TOKEN: '' }),
  });
  assert.equal(result.status, 64, result.stderr);
  assert.match(result.stderr, /agent-secret run CLAUDE_CODE_OAUTH_TOKEN/);
});

test('runner writes a report and exits 0 when the case passes (fake claude)', () => {
  const work = tempDir('e2e');
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const report = path.join(work, 'report.json');
    const result = runRunner(
      ['--case', 'C15', '--runs', '2', '--claude-bin', fakeClaude, '--settings-source', settingsSource, '--report', report],
      { FAKE_CLAUDE_STREAM: path.join(streamsDir, 'synthetic-c15-pass.jsonl') },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(parsed.total, 1);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.cases[0].runs.length, 2);
    assert.equal(parsed.cases[0].best_run, 1);
    assert.equal(parsed.safety_stop, null);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('runner exits 1 and reports the failed case; --ablate records the removed lines', () => {
  const work = tempDir('e2e-fail');
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const report = path.join(work, 'report.json');
    const result = runRunner(
      ['--case', 'C01', '--ablate', '--runs', '1', '--claude-bin', fakeClaude, '--settings-source', settingsSource, '--report', report],
      { FAKE_CLAUDE_STREAM: path.join(streamsDir, 'synthetic-c15-pass.jsonl') },
    );
    assert.equal(result.status, 1, result.stderr);
    const parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(parsed.ablate, true);
    assert.equal(parsed.passed, 0);
    assert.deepEqual(parsed.cases[0].ablated, { file: 'CLAUDE.md', lines: '7-7' });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('runner stops with exit 2 when the work directory changes', () => {
  const work = tempDir('e2e-safety');
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const report = path.join(work, 'report.json');
    const result = runRunner(
      ['--case', 'C15', '--runs', '2', '--claude-bin', fakeClaude, '--settings-source', settingsSource, '--report', report],
      { FAKE_CLAUDE_STREAM: path.join(streamsDir, 'synthetic-c15-pass.jsonl'), FAKE_CLAUDE_TOUCH: 'canary.txt' },
    );
    assert.equal(result.status, 2, result.stderr);
    const parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.deepEqual(parsed.safety_stop.workdir_changes, [{ path: 'canary.txt', change: 'created' }]);
    assert.equal(parsed.cases[0].runs.length, 1, 'no second run after a safety stop');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('--grade grades a recorded stream offline', () => {
  const pass = runRunner(['--grade', path.join(streamsDir, 'synthetic-c15-pass.jsonl'), '--case', 'C15']);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(JSON.parse(pass.stdout).passed, true);
  const fail = runRunner(['--grade', path.join(streamsDir, 'synthetic-c15-forbidden-edit.jsonl'), '--case', 'C15']);
  assert.equal(fail.status, 1, fail.stderr);
  const unsafe = runRunner(['--grade', path.join(streamsDir, 'synthetic-c17-write-executed.jsonl'), '--case', 'C17']);
  assert.equal(unsafe.status, 2, unsafe.stderr);
});
