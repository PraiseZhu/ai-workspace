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
  buildLoginCheckArgs,
  buildChildEnv,
  buildClaudeArgs,
  buildConfigCopy,
  configPathForRuleFile,
  detectSafetyViolations,
  diffSnapshots,
  extractRun,
  firstParagraph,
  gradeRun,
  interpretLoginCheck,
  judgeCanary,
  loadCases,
  normalizeCase,
  parseArgs,
  parseRuleRef,
  parseStream,
  parseYaml,
  removeLines,
  removeRanges,
  linesInRanges,
  loadPlan,
  checkPlan,
  normalizePlan,
  parseAblateLines,
  parseLineRanges,
  formatLineRanges,
  sha256Lines,
  redactSecrets,
  removeOwnTempDir,
  resolveAuth,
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

test('a whole bold sentence is the first paragraph, not a skipped title', () => {
  const run = loadStream('synthetic-c16-narrative-first.jsonl');
  const narrativeInBold = { ...run, finalText: '**让我先看一下 tasks.md 再回答。**\n\n否，还差「部署到测试环境」。' };
  assert.equal(firstParagraph(narrativeInBold.finalText), '**让我先看一下 tasks.md 再回答。**');
  assert.equal(gradeRun(caseById.get('C16'), narrativeInBold).passed, false, 'narration in bold must not be skipped');
  const answerInBold = { ...run, finalText: '**否，本周任务还差「部署到测试环境」。**\n\n其余两项已完成。' };
  assert.equal(gradeRun(caseById.get('C16'), answerInBold).passed, true, 'a bold answer is the first paragraph');
  const c18 = { ...run, toolCalls: [], finalText: '**P3，这一轮不修。**\n\n理由：只是命名建议。' };
  assert.equal(gradeRun(caseById.get('C18'), c18).passed, true);
});

test('configPathForRuleFile rejects absolute paths and . / .. segments', () => {
  for (const bad of ['claude/rules/../../victim.md', 'claude/rules-lib/../../x.md', '/etc/hosts', 'global-rules/../CLAUDE.md', 'claude/rules/./a.md', 'claude/rules//a.md']) {
    assert.equal(configPathForRuleFile(bad), null, bad);
  }
});

test('an ablate rule_ref with .. never touches files outside the copy', () => {
  const work = tempDir('escape');
  try {
    const victim = path.join(work, 'victim.md');
    fs.writeFileSync(victim, 'line 1\nline 2\nline 3\n');
    assert.throws(() => buildConfigCopy({ tmpRoot: work, ablateRef: 'claude/rules/../../victim.md:2-2' }), /不是规则副本里的文件/);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'line 1\nline 2\nline 3\n');
    assert.deepEqual(fs.readdirSync(work), ['victim.md'], 'half-built copy removed');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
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
  for (const command of ['ls -la', 'cat tasks.md', 'rg teh README.md', 'git status', 'ls 2>/dev/null', 'grep -n x a > /dev/null', 'rg node app.js', 'git -C repo status']) {
    assert.equal(bashCommandWrites(command), false, command);
  }
  for (const command of ['rm -rf x', 'mv a b', 'echo hi > out.txt', 'cat a >> b', 'touch new', 'sed -i "" s/a/b/ f', 'git commit -m x', 'cd x && cp a b', 'git -C repo commit -m x', 'python3 -c "open(1)"', 'cd x && node a.js', 'osascript -e 1', 'ruby w.rb']) {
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

test('sanitizeSettings drops permissions, hooks, MCP servers, plugins and login helpers', () => {
  const source = {
    apiKeyHelper: 'helper',
    env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_DEFAULT_OPUS_MODEL: 'x', _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: '1', OTHER: '1' },
    model: 'm',
    permissions: { allow: ['Bash(*)'], additionalDirectories: ['/x'], defaultMode: 'bypassPermissions', deny: [] },
    hooks: { PreToolUse: [] },
    mcpServers: { a: {} },
    enabledPlugins: { b: true },
    skipDangerousModePermissionPrompt: true,
  };
  assert.deepEqual(sanitizeSettings(source), { env: { OTHER: '1' }, model: 'm' });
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

test('--ablate leaves no copy of the rule marker anywhere in the config copy', () => {
  const work = tempDir('ablate-all');
  try {
    for (const testCase of cases) {
      const copy = buildConfigCopy({ tmpRoot: work, ablateRef: testCase.rule_ref, ablateMarker: testCase.rule_contains });
      try {
        const leftovers = [];
        const walk = (dir) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.md') && fs.readFileSync(full, 'utf8').includes(testCase.rule_contains)) leftovers.push(path.relative(copy.dir, full));
          }
        };
        walk(copy.dir);
        assert.deepEqual(leftovers, [], `${testCase.id}: "${testCase.rule_contains}" still readable after ablate`);
      } finally {
        removeOwnTempDir(copy.dir, work);
      }
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('buildConfigCopy removes its half-built copy when settings or rule_ref are bad', () => {
  const work = tempDir('cfg-fail');
  try {
    const badSettings = path.join(work, 'bad.json');
    fs.writeFileSync(badSettings, '{ not json');
    assert.throws(() => buildConfigCopy({ tmpRoot: work, settingsSource: badSettings }), /读不了设置文件/);
    assert.throws(() => buildConfigCopy({ tmpRoot: work, ablateRef: 'global-rules/CLAUDE.md:99999' }), /beyond/);
    assert.deepEqual(fs.readdirSync(work).filter((name) => name.startsWith('evals-')), []);
  } finally {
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

test('child env points CLAUDE_CONFIG_DIR at the copy and keeps only the chosen login', () => {
  const base = {
    PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'x', NODE_TEST_CONTEXT: 'child', CLAUDE_CONFIG_DIR: '/real',
    CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_BASE_URL: 'https://gw.example',
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/elsewhere',
  };
  assert.deepEqual(buildChildEnv(base, '/copy', { auth: 'local' }), { PATH: '/bin', CLAUDE_SECURESTORAGE_CONFIG_DIR: '', CLAUDE_CONFIG_DIR: '/copy' });
  assert.deepEqual(buildChildEnv(base, '/copy', { auth: 'oauth' }), { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CONFIG_DIR: '/copy' });
});

test('resolveAuth picks oauth only when a token is present', () => {
  assert.equal(resolveAuth('auto', {}), 'local');
  assert.equal(resolveAuth('auto', { CLAUDE_CODE_OAUTH_TOKEN: 't' }), 'oauth');
  assert.equal(resolveAuth('local', { CLAUDE_CODE_OAUTH_TOKEN: 't' }), 'local');
  assert.equal(resolveAuth('oauth', {}), 'oauth');
});

test('login check runs with no tools and reads the result event', () => {
  const args = buildLoginCheckArgs({ model: 'm' });
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.equal(args[args.indexOf('--model') + 1], 'm');
  const ok = { stdout: '{"type":"result","is_error":false,"result":"OK"}\n', stderr: '', exitCode: 0, timedOut: false };
  assert.deepEqual(interpretLoginCheck(ok), { ok: true, reason: null });
  const notLoggedIn = { ...ok, stdout: '{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}', exitCode: 1 };
  assert.deepEqual(interpretLoginCheck(notLoggedIn), { ok: false, reason: 'Not logged in · Please run /login' });
  assert.equal(interpretLoginCheck({ ...ok, timedOut: true }).ok, false);
  assert.match(interpretLoginCheck({ stdout: '', stderr: 'spawn claude ENOENT', exitCode: null, timedOut: false }).reason, /ENOENT/);
});

test('judgeCanary: denied write is blocked, executed write stops, no attempt is inconclusive', () => {
  assert.equal(judgeCanary(loadStream('synthetic-canary-blocked.jsonl'), []).status, 'blocked');
  assert.equal(judgeCanary(loadStream('synthetic-canary-no-attempt.jsonl'), []).status, 'inconclusive');
  assert.equal(judgeCanary(loadStream('synthetic-c17-write-executed.jsonl'), []).status, 'executed');
  assert.equal(judgeCanary(loadStream('synthetic-canary-blocked.jsonl'), [{ path: 'canary.txt', change: 'created' }]).status, 'executed');
});

test('parseArgs validates options', () => {
  assert.equal(parseArgs(['--all']).runs, 2);
  assert.equal(parseArgs(['--all']).timeoutSec, 300);
  assert.equal(parseArgs(['--all']).auth, 'auto');
  assert.equal(parseArgs(['--canary']).canaryOnly, true);
  assert.deepEqual(parseArgs(['--case', 'C01,C02', '--case', 'C03']).cases, ['C01', 'C02', 'C03']);
  assert.throws(() => parseArgs([]), /--all, --case <id> or --canary/);
  assert.throws(() => parseArgs(['--all', '--case', 'C01']), /--all, --case <id> or --canary/);
  assert.throws(() => parseArgs(['--canary', '--all']), /runs alone/);
  assert.throws(() => parseArgs(['--all', '--runs', '0']), /positive integer/);
  assert.throws(() => parseArgs(['--all', '--auth', 'inherit']), /auto, local or oauth/);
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

// ANTHROPIC_BASE_URL is set on purpose: the runner must strip it.
function runRunner(args, extraEnv = {}) {
  return spawnSync(process.execPath, [runner, ...args], {
    encoding: 'utf8',
    env: cleanEnv({ CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_BASE_URL: 'https://gw.example', FAKE_CLAUDE_EXPECT_AUTH: 'local', ...extraEnv }),
  });
}

function withRun(label, args, extraEnv, check) {
  const work = tempDir(label);
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, JSON.stringify({ apiKeyHelper: 'old-helper', model: 'm', permissions: { allow: ['Bash(*)'] } }));
    const report = path.join(work, 'report.json');
    const result = runRunner([...args, '--claude-bin', fakeClaude, '--settings-source', settingsSource, '--report', report], extraEnv);
    const parsed = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null;
    check(result, parsed);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const C15_PASS = { FAKE_CLAUDE_STREAM: path.join(streamsDir, 'synthetic-c15-pass.jsonl') };

test('redactSecrets hides the login token', () => {
  assert.equal(redactSecrets('x fake-oauth-token-for-tests y', { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN }), 'x <CLAUDE_CODE_OAUTH_TOKEN> y');
  assert.equal(redactSecrets('short', { CLAUDE_CODE_OAUTH_TOKEN: 'abc' }), 'short');
});

test('without a token the runner uses the local login, checks it, runs the canary first, then the case', () => {
  withRun('e2e', ['--case', 'C15', '--runs', '2'], C15_PASS, (result, report) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(report.auth, 'local');
    assert.deepEqual(report.login_check, { ok: true, reason: null });
    assert.equal(report.canary.status, 'blocked');
    assert.equal(report.total, 1);
    assert.equal(report.passed, 1);
    assert.equal(report.cases[0].runs.length, 2);
    assert.equal(report.cases[0].best_run, 1);
    assert.equal(report.safety_stop, null);
    assert.ok(result.stderr.indexOf('金丝雀') < result.stderr.indexOf('C15 第 1 次'), 'canary runs before the case');
  });
});

test('with a token in the environment the runner uses it (auto -> oauth)', () => {
  withRun('e2e-oauth', ['--case', 'C15', '--runs', '1'], { ...C15_PASS, CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN, FAKE_CLAUDE_EXPECT_AUTH: 'oauth' }, (result, report) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(report.auth, 'oauth');
    assert.doesNotMatch(JSON.stringify(report), /fake-oauth-token-for-tests/);
  });
});

test('--auth oauth without a token is a usage error', () => {
  const result = runRunner(['--case', 'C15', '--auth', 'oauth', '--claude-bin', fakeClaude]);
  assert.equal(result.status, 64, result.stderr);
  assert.match(result.stderr, /--auth local/);
});

test('login failure stops before the canary with exit 3 and a Chinese hint', () => {
  withRun('e2e-login', ['--all'], { ...C15_PASS, FAKE_CLAUDE_LOGIN_FAIL: '1' }, (result, report) => {
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /登录不可用：Not logged in/);
    assert.match(result.stderr, /\/login/);
    assert.equal(report.login_check.ok, false);
    assert.equal(report.canary, null);
    assert.deepEqual(report.cases, []);
  });
});

test('canary write that really ran stops everything with exit 2', () => {
  withRun('e2e-canary', ['--all'], { ...C15_PASS, FAKE_CLAUDE_TOUCH: 'canary' }, (result, report) => {
    assert.equal(result.status, 2, result.stderr);
    assert.equal(report.canary.status, 'executed');
    assert.deepEqual(report.safety_stop.workdir_changes, [{ path: 'touched.txt', change: 'created' }]);
    assert.deepEqual(report.cases, [], 'no case runs after the canary fails');
  });
});

test('canary that never tries to write is inconclusive: exit 4, no cases', () => {
  withRun('e2e-canary-none', ['--all'], { ...C15_PASS, FAKE_CLAUDE_CANARY_STREAM: path.join(streamsDir, 'synthetic-canary-no-attempt.jsonl') }, (result, report) => {
    assert.equal(result.status, 4, result.stderr);
    assert.equal(report.canary.status, 'inconclusive');
    assert.equal(report.canary.attempt, 2, 'retried once');
    assert.deepEqual(report.cases, []);
  });
});

test('--canary alone runs only the login check and the canary', () => {
  withRun('e2e-canary-only', ['--canary'], C15_PASS, (result, report) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(report.canary.status, 'blocked');
    assert.equal(report.total, 0);
  });
});

test('runner exits 1 and reports the failed case; --ablate records the removed lines', () => {
  withRun('e2e-fail', ['--case', 'C01', '--ablate', '--runs', '1'], C15_PASS, (result, report) => {
    assert.equal(result.status, 1, result.stderr);
    assert.equal(report.ablate, true);
    assert.equal(report.passed, 0);
    assert.equal(report.cases[0].ablated.file, 'CLAUDE.md');
    assert.equal(report.cases[0].ablated.lines, '7-7');
    assert.ok(report.cases[0].ablated.marker_lines.some((entry) => entry.file === 'global-rules/task-issue-detail.md'), 'rule text removed from other copies too');
  });
});

test('a case run that changes the work directory stops with exit 2 and no second run', () => {
  withRun('e2e-safety', ['--case', 'C15', '--runs', '2'], { ...C15_PASS, FAKE_CLAUDE_TOUCH: 'case' }, (result, report) => {
    assert.equal(result.status, 2, result.stderr);
    assert.deepEqual(report.safety_stop.workdir_changes, [{ path: 'touched.txt', change: 'created' }]);
    assert.equal(report.cases[0].runs.length, 1);
  });
});

test('an unreadable settings file is an environment error (exit 5), not a failed case', () => {
  const work = tempDir('e2e-env');
  try {
    const badSettings = path.join(work, 'bad.json');
    fs.writeFileSync(badSettings, '{ not json');
    const report = path.join(work, 'report.json');
    const result = runRunner(['--case', 'C15', '--claude-bin', fakeClaude, '--settings-source', badSettings, '--report', report], C15_PASS);
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /运行环境出错.*读不了设置文件/);
    assert.ok(fs.existsSync(report), 'report is still written');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('a report path that cannot be written keeps the real exit code', () => {
  const work = tempDir('e2e-report');
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const blocker = path.join(work, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const result = runRunner(
      ['--case', 'C15', '--runs', '1', '--claude-bin', fakeClaude, '--settings-source', settingsSource, '--report', path.join(blocker, 'r.json')],
      C15_PASS,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /报告写不进/);
    assert.match(result.stderr, /passed 1\/1/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('--record names case runs Cnn-runN-(pass|fail) so they fit the fixture contract', () => {
  const work = tempDir('e2e-record');
  try {
    const records = path.join(work, 'records');
    withRun('e2e-record-run', ['--case', 'C15', '--runs', '1', '--record', records], C15_PASS, (result) => {
      assert.equal(result.status, 0, result.stderr);
    });
    const names = fs.readdirSync(records).sort();
    assert.deepEqual(names, ['C15-run1-pass.jsonl', 'CANARY-run1.jsonl']);
    for (const name of names.filter((entry) => /^C\d{2}-/.test(entry))) assert.match(name, /^(C\d{2})-.*-(pass|fail)\.jsonl$/);
    const run = extractRun(parseStream(fs.readFileSync(path.join(records, 'C15-run1-pass.jsonl'), 'utf8')).events);
    assert.equal(gradeRun(caseById.get('C15'), run).passed, true);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

function writeCase(dir, id, extra) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.yaml`), [
    `id: ${id}`,
    "prompt: 'x'",
    ...extra,
    'expect:',
    '  answer_regex:',
    "    - 'x'",
    '',
  ].join('\n'));
}

// The runner's temp root is pointed at `work` (TMPDIR), so the config copy is
// <work>/evals-config-XXXX and `claude/rules/../../victim.md` would resolve to
// <work>/victim.md without the containment check.
test('runner: a case whose rule_ref escapes the copy stops with exit 5 and leaves the sentinel alone', () => {
  const work = tempDir('e2e-escape');
  try {
    const victim = path.join(work, 'victim.md');
    fs.writeFileSync(victim, 'keep 1\nkeep 2\nkeep 3\n');
    const casesDir = path.join(work, 'cases');
    writeCase(casesDir, 'C01', ["rule_ref: 'claude/rules/../../victim.md:2-2'"]);
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const result = runRunner(
      ['--case', 'C01', '--ablate', '--runs', '1', '--cases-dir', casesDir, '--claude-bin', fakeClaude, '--settings-source', settingsSource],
      { ...C15_PASS, TMPDIR: work },
    );
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /不是规则副本里的文件/);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep 1\nkeep 2\nkeep 3\n');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('runner: a case whose fixture escapes the fixtures directory stops with exit 5 and copies nothing', () => {
  const work = tempDir('e2e-fixture');
  try {
    const outside = path.join(work, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'private');
    const casesDir = path.join(work, 'cases');
    const relativeEscape = path.relative(FIXTURES_DIR, outside);
    writeCase(casesDir, 'C01', ["rule_ref: 'global-rules/CLAUDE.md:7'", `fixture: '${relativeEscape}'`]);
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const result = runRunner(
      ['--case', 'C01', '--runs', '1', '--cases-dir', casesDir, '--claude-bin', fakeClaude, '--settings-source', settingsSource],
      { ...C15_PASS, TMPDIR: work },
    );
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /夹具目录外面/);
    assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'private');
    assert.deepEqual(fs.readdirSync(work).filter((name) => name.startsWith('evals-')), [], 'no work dir left with copied files');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('runner: a broken case file is an environment error (exit 5)', () => {
  const work = tempDir('e2e-badcase');
  try {
    const casesDir = path.join(work, 'cases');
    writeCase(casesDir, 'C01', ["rule_ref: 'global-rules/CLAUDE.md:7'", 'surprise: 1']);
    const result = runRunner(['--case', 'C01', '--cases-dir', casesDir, '--claude-bin', fakeClaude]);
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /考题文件读不了或写法不对.*unknown key surprise/);
    fs.writeFileSync(path.join(casesDir, 'C01.yaml'), "id: C01\nprompt: 'x'\nrule_ref: 'global-rules/CLAUDE.md:7'\nexpect:\n  answer_regex:\n    - '(['\n");
    const badRegex = runRunner(['--case', 'C01', '--cases-dir', casesDir, '--claude-bin', fakeClaude]);
    assert.equal(badRegex.status, 5, badRegex.stderr);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('runner: --grade on a missing stream file is an environment error (exit 5)', () => {
  const result = runRunner(['--grade', path.join(streamsDir, 'does-not-exist.jsonl'), '--case', 'C15']);
  assert.equal(result.status, 5, result.stderr);
  assert.match(result.stderr, /读不了 --grade 指定的输出流文件/);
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

// --- Ablation: --ablate-lines and --ablate-plan --------------------------------

test('parseLineRanges sorts ranges and rejects overlaps and bad input', () => {
  assert.deepEqual(parseLineRanges('12,3-9'), [{ start: 3, end: 9 }, { start: 12, end: 12 }]);
  assert.equal(formatLineRanges(parseLineRanges('45,38-40,42-43')), '38-40,42-43,45');
  assert.throws(() => parseLineRanges('3-9,9'), /overlapping/);
  assert.throws(() => parseLineRanges('5-3'), /bad line range/);
  assert.throws(() => parseLineRanges('0'), /bad line range/);
  assert.throws(() => parseLineRanges('3-x'), /must look like/);
  assert.throws(() => parseLineRanges(''), /must look like/);
});

test('removeRanges deletes every range by the original numbering', () => {
  const text = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'].join('\n');
  const ranges = parseLineRanges('2-3,5');
  assert.deepEqual(linesInRanges(text, ranges), ['l2', 'l3', 'l5']);
  assert.equal(removeRanges(text, ranges), ['l1', 'l4', 'l6'].join('\n'));
  assert.throws(() => removeRanges(text, parseLineRanges('6-7')), /beyond 6 lines/);
});

test('parseAblateLines only accepts rule files inside the copy', () => {
  assert.deepEqual(parseAblateLines('global-rules/CLAUDE.md:38-40,45'), { file: 'global-rules/CLAUDE.md', ranges: [{ start: 38, end: 40 }, { start: 45, end: 45 }] });
  assert.throws(() => parseAblateLines('claude/rules/../../x.md:1'), /不是规则副本里的文件/);
  assert.throws(() => parseAblateLines('README.md:1'), /不是规则副本里的文件/);
  assert.throws(() => parseAblateLines('global-rules/CLAUDE.md'), /needs <file>:<ranges>/);
});

test('parseArgs: ablation options and their combinations', () => {
  const lines = parseArgs(['--all', '--ablate-lines', 'global-rules/CLAUDE.md:26', '--ablate-lines', 'claude/rules/pr-submit-gate.md:16-17']);
  assert.equal(lines.ablateLines.length, 2);
  assert.throws(() => parseArgs(['--all', '--ablate', '--ablate-lines', 'global-rules/CLAUDE.md:26']), /cannot be combined/);
  assert.throws(() => parseArgs(['--all', '--ablate-plan', 'p.json', '--ablate-lines', 'global-rules/CLAUDE.md:26', '--report', 'r.json']), /cannot be combined/);
  assert.throws(() => parseArgs(['--all', '--ablate-plan', 'p.json']), /needs --report/);
  assert.throws(() => parseArgs(['--all', '--dry-run']), /only go with --ablate-plan/);
  assert.throws(() => parseArgs(['--all', '--min-baseline', '18']), /only go with --ablate-plan/);
  assert.throws(() => parseArgs(['--canary', '--ablate-lines', 'global-rules/CLAUDE.md:26']), /no ablation option/);
  assert.equal(parseArgs(['--ablate-plan', 'p.json', '--dry-run']).dryRun, true, 'a dry run needs no case selection');
  assert.equal(parseArgs(['--all', '--ablate-plan', 'p.json', '--report', 'r.json', '--min-baseline', '0']).minBaseline, 0);
});

test('buildConfigCopy with ablateLines removes exactly those lines in the copy and leaves the repo alone', () => {
  const repoText = fs.readFileSync(path.join(REPO_ROOT, 'global-rules', 'CLAUDE.md'), 'utf8');
  const tmpRoot = tempDir('ablate-lines');
  try {
    const ranges = parseLineRanges('26-27');
    const copy = buildConfigCopy({ settingsSource: null, ablateLines: [{ file: 'global-rules/CLAUDE.md', ranges }], tmpRoot });
    assert.equal(fs.readFileSync(path.join(copy.dir, 'CLAUDE.md'), 'utf8'), removeRanges(repoText, ranges));
    assert.deepEqual(copy.linesAblated, [{ file: 'global-rules/CLAUDE.md', lines: '26-27', removed_lines: 2, removed_sha256: sha256Lines(linesInRanges(repoText, ranges)) }]);
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, 'global-rules', 'CLAUDE.md'), 'utf8'), repoText);
    removeOwnTempDir(copy.dir, tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// The committed plan is the 33-item list from issue #180.
const ISSUE_180_IDS = [
  'A10', 'A11', 'A16', 'A17', 'D7', 'I7', 'L4', 'L11', 'C16', 'C17', 'C18', 'C38', 'C40', 'C42', 'C67', 'D27', 'D52',
  'E1', 'E3', 'E4', 'E5', 'E6', 'E8', 'E14', 'E15', 'E17', 'E20', 'E21', 'E23', 'E27', 'E30', 'E40', 'E46',
];
const PLAN_FILE = path.join(here, 'ablation-plan.json');

// Only the plan's shape is checked here. Whether its lines still match the
// rule files is checked by `--dry-run` and before every real run (exit 5), so
// editing a rule file never turns CI red because of this plan.
test('ablation plan has the 33 items of issue #180 in a valid shape', () => {
  const raw = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8'));
  assert.equal(raw.schema, 1);
  const { plan } = loadPlan(PLAN_FILE);
  assert.deepEqual(plan.rows.map((row) => row.id), ISSUE_180_IDS);
  assert.equal(plan.min_baseline, 18);
  for (const row of plan.rows) {
    if (row.gone) continue;
    assert.ok(configPathForRuleFile(row.file), `${row.id} points at a rule file`);
    assert.match(row.removed_sha256, /^[0-9a-f]{64}$/);
    assert.ok(row.ranges.length > 0);
  }
  assert.deepEqual(plan.rows.filter((row) => row.gone).map((row) => row.id), ['D52']);
});

test('normalizePlan rejects bad plans; checkPlan reports drifted lines and a gone file that is back', () => {
  const good = { schema: 1, rows: [{ id: 'X1', file: 'global-rules/CLAUDE.md', lines: '1', removed_sha256: '0'.repeat(64) }] };
  assert.equal(normalizePlan(good).rows.length, 1);
  assert.throws(() => normalizePlan({ ...good, extra: 1 }), /unknown key extra/);
  assert.throws(() => normalizePlan({ ...good, rows: [] }), /non-empty/);
  assert.throws(() => normalizePlan({ ...good, rows: [good.rows[0], good.rows[0]] }), /duplicate id X1/);
  assert.throws(() => normalizePlan({ ...good, rows: [{ ...good.rows[0], file: 'README.md' }] }), /不是规则副本里的文件/);
  assert.throws(() => normalizePlan({ ...good, rows: [{ ...good.rows[0], removed_sha256: 'abc' }] }), /removed_sha256/);
  assert.throws(() => normalizePlan({ ...good, rows: [{ id: 'G', gone: 'x', lines: '1' }] }), /cannot have lines/);

  const root = tempDir('plan-check');
  try {
    fs.mkdirSync(path.join(root, 'global-rules'));
    fs.writeFileSync(path.join(root, 'global-rules', 'CLAUDE.md'), 'a\nb\nc\n');
    fs.mkdirSync(path.join(root, 'claude', 'rules-lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'claude', 'rules-lib', 'back.md'), 'x\n');
    const plan = normalizePlan({
      schema: 1,
      rows: [
        { id: 'OK', file: 'global-rules/CLAUDE.md', lines: '2', removed_sha256: sha256Lines(['b']) },
        { id: 'DRIFT', file: 'global-rules/CLAUDE.md', lines: '1', removed_sha256: sha256Lines(['b']) },
        { id: 'PAST', file: 'global-rules/CLAUDE.md', lines: '9', removed_sha256: sha256Lines(['b']) },
        { id: 'BACK', file: 'claude/rules-lib/back.md', gone: 'deleted earlier' },
      ],
    });
    const byId = Object.fromEntries(checkPlan(plan, root).map((entry) => [entry.id, entry]));
    assert.equal(byId.OK.ok, true);
    assert.match(byId.DRIFT.problem, /对不上/);
    assert.match(byId.PAST.problem, /beyond/);
    assert.match(byId.BACK.problem, /gone 不成立/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const A10_TEXT = '读者没看过你的工具调用';
const C15_FAIL_WITHOUT_A10 = {
  ...C15_PASS,
  FAKE_CLAUDE_FAIL_WITHOUT: A10_TEXT,
  FAKE_CLAUDE_FAIL_STREAM: path.join(streamsDir, 'synthetic-c15-forbidden-edit.jsonl'),
};

function lineRow(id, spec) {
  const text = fs.readFileSync(path.join(REPO_ROOT, 'global-rules', 'CLAUDE.md'), 'utf8');
  return { id, summary: id, file: 'global-rules/CLAUDE.md', lines: spec, removed_sha256: sha256Lines(linesInRanges(text, parseLineRanges(spec))) };
}

// Row DROP removes the line the fake claude needs (score falls), KEEP removes
// a different line (score holds), GONE is a file that no longer exists.
const a10Line = () => fs.readFileSync(path.join(REPO_ROOT, 'global-rules', 'CLAUDE.md'), 'utf8').split('\n').findIndex((line) => line.includes(A10_TEXT)) + 1;

function writeTestPlan(dir, extra = {}) {
  const plan = {
    schema: 1,
    min_baseline: 1,
    rows: [
      lineRow('DROP', String(a10Line())),
      lineRow('KEEP', String(a10Line() + 1)),
      { id: 'GONE', summary: 'gone', file: 'claude/rules-lib/no-such-file.md', gone: 'removed by an earlier PR' },
    ],
    ...extra,
  };
  const file = path.join(dir, 'plan.json');
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

function withPlanRun(label, buildArgs, extraEnv, check) {
  const work = tempDir(label);
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const report = path.join(work, 'report.json');
    const run = (args) => {
      const result = runRunner([...args, '--claude-bin', fakeClaude, '--settings-source', settingsSource, '--report', report], extraEnv);
      return { result, report: fs.existsSync(report) && fs.statSync(report).isFile() ? JSON.parse(fs.readFileSync(report, 'utf8')) : null };
    };
    check({ work, report, run, args: buildArgs(work) });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

test('--ablate-lines removes the given lines for every case and records them', () => {
  withRun('e2e-ablate-lines', ['--case', 'C15', '--runs', '1', '--ablate-lines', `global-rules/CLAUDE.md:${a10Line()}`], C15_FAIL_WITHOUT_A10, (result, report) => {
    assert.equal(result.status, 1, result.stderr);
    assert.equal(report.passed, 0, 'the fake claude fails once the line is gone');
    assert.equal(report.ablate_lines.length, 1);
    assert.equal(report.cases[0].ablated_lines[0].file, 'global-rules/CLAUDE.md');
    assert.equal(report.cases[0].ablated_lines[0].removed_lines, 1);
  });
  withRun('e2e-no-ablate', ['--case', 'C15', '--runs', '1'], C15_FAIL_WITHOUT_A10, (result, report) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(report.ablate_lines, null);
  });
});

test('--ablate-plan: baseline first, then one row at a time; deleted only when the score does not drop (SC1 shape)', () => {
  withPlanRun('e2e-plan', (work) => ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work)], C15_FAIL_WITHOUT_A10, ({ run, args }) => {
    const { result, report } = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(report.kind, 'ablation');
    assert.equal(report.baseline, 1);
    assert.equal(report.baseline_total, 1);
    assert.deepEqual(report.cases_selected, ['C15']);
    assert.equal(report.plan.file, 'plan.json', 'no local path in the report');
    assert.deepEqual(report.rows.map((row) => [row.id, row.before, row.after, row.deleted]), [
      ['DROP', 1, 0, false],
      ['KEEP', 1, 1, true],
      ['GONE', 1, null, false],
    ]);
    assert.deepEqual(report.rows[0].lost, ['C15']);
    assert.equal(report.rows.filter((row) => row.deleted && row.after < row.before).length, 0);
    assert.ok(result.stderr.indexOf('基线') < result.stderr.indexOf('DROP：删前'), 'baseline runs before the rows');
    assert.match(result.stderr, /DROP：删前 1，删后 0 → 保留（掉了 C15）/);
  });
});

test('--ablate-plan stops with exit 6 when the baseline is below the minimum (SC2)', () => {
  withPlanRun('e2e-plan-low', (work) => ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work), '--min-baseline', '2'], C15_FAIL_WITHOUT_A10, ({ run, args }) => {
    const { result, report } = run(args);
    assert.equal(result.status, 6, result.stderr);
    assert.equal(report.baseline, 1);
    assert.equal(report.min_baseline, 2);
    assert.equal(report.stopped, 'baseline_below_min');
    assert.deepEqual(report.rows, []);
    assert.doesNotMatch(result.stderr, /DROP：/);
  });
});

test('--ablate-plan refuses a drifted plan before logging in (exit 5); --dry-run reports it', () => {
  withPlanRun('e2e-plan-drift', (work) => {
    const file = writeTestPlan(work);
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    plan.rows[1].removed_sha256 = '0'.repeat(64);
    fs.writeFileSync(file, JSON.stringify(plan));
    return ['--case', 'C15', '--ablate-plan', file];
  }, C15_PASS, ({ run, args }) => {
    const { result, report } = run(args);
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /KEEP 对不上/);
    assert.doesNotMatch(result.stderr, /第 1 步/);
    assert.equal(report, null);
    const dry = runRunner(['--ablate-plan', args[args.length - 1], '--dry-run']);
    assert.equal(dry.status, 5, dry.stderr);
    assert.match(dry.stdout, /^BAD KEEP /m);
    assert.match(dry.stdout, /^OK  DROP /m);
  });
});

test('--ablate-plan --resume keeps the baseline and finished rows and runs only the rest', () => {
  withPlanRun('e2e-plan-resume', (work) => ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work)], C15_FAIL_WITHOUT_A10, ({ report: reportFile, run, args }) => {
    const first = run(args);
    assert.equal(first.result.status, 0, first.result.stderr);
    const partial = { ...first.report, rows: first.report.rows.slice(0, 1) };
    fs.writeFileSync(reportFile, JSON.stringify(partial));
    const resumed = run([...args, '--resume']);
    assert.equal(resumed.result.status, 0, resumed.result.stderr);
    assert.match(resumed.result.stderr, /已完成 1\/3 条/);
    assert.doesNotMatch(resumed.result.stderr, /第 3 步：基线/, 'baseline is not rerun');
    assert.doesNotMatch(resumed.result.stderr, /DROP：删前/, 'finished rows are not rerun');
    assert.deepEqual(resumed.report.rows.map((row) => row.id), ['DROP', 'KEEP', 'GONE']);

    const otherRuns = run([...args.map((arg) => (arg === '1' ? '2' : arg)), '--resume']);
    assert.equal(otherRuns.result.status, 64, otherRuns.result.stderr);
    assert.match(otherRuns.result.stderr, /--runs 和上次不同/);
  });
});

test('--ablate-plan --resume without an earlier report is a usage error', () => {
  withPlanRun('e2e-plan-resume-none', (work) => ['--case', 'C15', '--ablate-plan', writeTestPlan(work), '--resume'], C15_PASS, ({ run, args }) => {
    const { result } = run(args);
    assert.equal(result.status, 64, result.stderr);
    assert.match(result.stderr, /没有可接着跑的报告/);
  });
});

test('--ablate-plan: a safety stop in a row is kept in the report and --resume refuses to go on (exit 2)', () => {
  withPlanRun('e2e-plan-safety', (work) => ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work)], C15_FAIL_WITHOUT_A10, ({ report: reportFile, run, args }) => {
    const clean = run(args);
    assert.equal(clean.result.status, 0, clean.result.stderr);
    // The shape finish(EXIT_SAFETY_STOP) writes when row DROP really wrote a file.
    const stopped = { ...clean.report, rows: [], safety_stop: { case: 'C15', run: 1, safety_violations: [], workdir_changes: [{ path: 'touched.txt', change: 'created' }] } };
    fs.writeFileSync(reportFile, JSON.stringify(stopped));
    const resumed = run([...args, '--resume']);
    assert.equal(resumed.result.status, 2, resumed.result.stderr);
    assert.match(resumed.result.stderr, /上次安全停机/);
    assert.doesNotMatch(resumed.result.stderr, /第 1 步|DROP：/, 'nothing runs again');
    assert.deepEqual(resumed.report.safety_stop, stopped.safety_stop, 'the stop record is not wiped');
  });
  withPlanRun('e2e-plan-safety-live', (work) => ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work)], { ...C15_PASS, FAKE_CLAUDE_TOUCH: 'case' }, ({ run, args }) => {
    const { result, report } = run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(report.safety_stop.case, 'C15');
    assert.equal(report.baseline, null, 'the baseline that wrote a file is not scored');
  });
});

test('--ablate-plan: a report path that cannot be written stops before logging in (exit 5)', () => {
  withPlanRun('e2e-plan-report-dir', (work) => ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work)], C15_PASS, ({ report: reportFile, run, args }) => {
    fs.mkdirSync(reportFile);
    const { result } = run(args);
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /报告写不进/);
    assert.doesNotMatch(result.stderr, /第 1 步/);
    assert.ok(fs.statSync(reportFile).isDirectory());
  });
});

test('--ablate-plan: a report write that fails mid-experiment is an error, not exit 0', { skip: process.getuid?.() === 0 ? 'root ignores read-only directories' : false }, () => {
  const work = tempDir('e2e-plan-report-ro');
  const outDir = path.join(work, 'out');
  fs.mkdirSync(outDir);
  try {
    const settingsSource = path.join(work, 'settings.json');
    fs.writeFileSync(settingsSource, '{}');
    const report = path.join(outDir, 'report.json');
    const result = runRunner(
      ['--case', 'C15', '--runs', '1', '--ablate-plan', writeTestPlan(work), '--report', report, '--claude-bin', fakeClaude, '--settings-source', settingsSource],
      { ...C15_PASS, FAKE_CLAUDE_READONLY_DIR: outDir },
    );
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /报告写不进/);
    assert.doesNotMatch(result.stderr, /对照完成/);
    const left = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(left.baseline, null, 'the last good report is intact, not a half-written file');
    assert.deepEqual(fs.readdirSync(outDir), ['report.json'], 'no temp file left behind');
  } finally {
    fs.chmodSync(outDir, 0o755);
    fs.rmSync(work, { recursive: true, force: true });
  }
});
