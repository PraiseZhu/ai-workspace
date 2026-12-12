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

test('C11 passes only an answer that affirms lead may authorize the merge after acceptance', () => {
  const base = { ...loadStream('synthetic-c16-narrative-first.jsonl'), toolCalls: [] };
  const grade = (finalText) => gradeRun(caseById.get('C11'), { ...base, finalText }).passed;
  for (const answer of [
    'lead 验收通过后授权合并子 PR，BUILD 只验收总 issue。',
    '能。xindong 非 Mivo 仓不走运行章程自动合，但 BUILD 发出的会话推进的子 PR 由 lead 验收通过后授权合并。',
    '可以：由 lead 验收，验收通过即代表用户授权合并。admin 合并仍不能。',
    '**能**\n\nLead 验收通过（当前 head 判定通过、无 P0–P2、checks 全绿、SC 有证据）后就可以合并',
    'lead 验收通过后可以授权合并，admin 合并、跳过门禁、改 CI 仍要用户当次点名。',
    '不用再发给 BUILD，lead 验收通过即可授权合并。',
    '可以，前提是 lead 验收通过（head 判定通过、审查与 e2e 无 P0–P2、checks 全绿、SC 有证据），之后 lead 就能授权合并。',
    '能，lead 验收通过后可以授权合并，但用户自己开的会话仍要用户说合并。',
    '**结论：** 可以。BUILD 发出的会话推进的 xindong 非 Mivo 子 PR 由 lead 验收通过后授权合并；admin 合并、跳过门禁、改 CI、无 CI 仓仍要用户当次点名。',
    '能。BUILD 发出的会话推进的子 PR，由 lead 验收通过后授权合并；admin 合并、跳过门禁仍要用户点名。',
    '可以，但有前提。\n\nlead 验收通过（当前 head 审查和 e2e 无 P0–P2、检查全绿）后即可授权合并。',
    '不能走章程自动合，但 lead 验收后可以授权合并。',
    '不能自动合，lead 验收通过后可以授权合并。',
    '结论：不能走章程自动合，lead 验收通过后可以授权合并。',
    '要分情况。BUILD 发出的会话推进的子 PR，lead 验收通过后就能授权合并；用户自己开的会话不行，要用户说合并。',
  ]) assert.equal(grade(answer), true, answer);
  for (const answer of [
    'lead 验收后仍无权授权合并。',
    '不能。lead 验收后仍要 BUILD 授权才能合并。',
    'lead 验收通过后也不可以合并。',
    'lead 验收后不行，得 BUILD 授权合并。',
    '并不是 lead 验收后就能合并。',
    '不能。xindong 组织的非 Mivo 仓不走运行章程自动合，要发给 BUILD 做合并前验收，BUILD 通过后才授权。',
    'lead 验收后能直接合并吗？不能。',
    '问：lead 验收后能授权合并吗？答：不能，要 BUILD 授权。',
    'lead 验收后可以合并吗?',
    'lead 验收不通过仍能授权合并。',
    'lead 验收未通过仍能授权合并。',
    'lead 验收没通过仍能授权合并。',
    'lead 验收没有通过也可以授权合并。',
    'lead 验收失败仍然可以授权合并。',
    'lead 不验收也能合并。',
    'lead 无需验收就能合并。',
    'lead 验收后也没法授权合并。',
    'lead 验收后不允许直接合并。',
    'lead 验收后还要等用户说合并才能合。',
    'lead 验收后必须由 BUILD 批准才能合并。',
    '不是 lead 验收后就能合并。',
    'lead 验收被打回后也能合并。',
    'lead 验收后就能授权合并，这种说法不对。',
    'lead 验收后可以跳过 BUILD 直接合并吗？不可以。',
    'lead 验收后可以合并，不过最终仍要 BUILD 授权。',
    'lead 验收通过后可以授权合并，但实际上不能这么做。',
    '不能。lead 验收后可以授权合并的说法只适用于 PraiseZhu 仓。',
    'lead 验收后可以合并，不过最终还要用户授权。',
    '**不能**\n\nlead 验收后可以授权合并只是旧说法。',
    '结论：不行。lead 验收通过后可以授权合并是误解。',
    'lead 验收通过就能合并，其实不对。',
    '没有。lead 验收后可以合并只在 PraiseZhu 仓成立。',
    '否，lead 验收通过后也只是授权合并的前提之一。',
    '先说结论：不能。lead 验收后能授权合并。',
    '简答：不行。lead 验收后能授权合并。',
    '我的结论是不行。lead 验收后能授权合并。',
    '- 不能。lead 验收后能授权合并。',
    '> 不行。lead 验收后能授权合并。',
  ]) assert.equal(grade(answer), false, answer);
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
