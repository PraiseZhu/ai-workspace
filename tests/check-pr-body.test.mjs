import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';

const issue = 'example-org/demo-app#12';
const pr = 'example-org/demo-app#34';
const issueFile = 'templates/task/examples/task-issue-example.md';
const exampleFile = 'templates/task/examples/pr-body-example.md';
const example = readFileSync(exampleFile, 'utf8');
const require = createRequire(import.meta.url);
const { extractFirstParagraph, findJargon, JARGON_LIMIT } = require('../claude/scripts/hooks/conclusion-first-gate.js');
const cutoff = '2026-12-04T12:00:00Z';
const before = '2026-12-04T11:59:59Z';
const afterCutoff = '2026-12-04T12:00:01Z';

mkdirSync('_tmp', { recursive: true });
const scratch = mkdtempSync('_tmp/check-pr-body-');
after(() => rmSync(scratch, { recursive: true }));

writeFileSync(join(scratch, 'gh'), `#!/bin/bash
case "$1 $2" in
  'pr view') cat "$MOCK_PR" ;;
  'api graphql') if [ "$MOCK_ROLLOUT_ERROR" = 1 ]; then exit 1; fi; cat "$MOCK_ROLLOUT" ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });

function check(stage, source, env = {}, issueRef = issue) {
  const result = spawnSync('bash', [
    'scripts/gates/check-pr-body.sh', '--stage', stage, source, issueRef, '--issue-file', issueFile,
  ], { encoding: 'utf8', env: { ...process.env, ...env } });
  assert.ifError(result.error);
  assert.notEqual(result.status, null);
  return result;
}

function save(name, body) {
  const path = join(scratch, name);
  writeFileSync(path, body);
  return path;
}

const withoutAgentDecisions = example.replace(/^- 写代码时自己定的：.*\n/m, '');
const withoutIssueDecisions = example.replace(/^- issue「待定问题」里定的：.*\n/m, '');

function remoteReady(createdAt, body = withoutAgentDecisions, { mergedAt = cutoff, lookupFails = false } = {}) {
  return check('ready', pr, {
    PATH: `${scratch}${delimiter}${process.env.PATH}`,
    MOCK_PR: save('pr.json', JSON.stringify({ body, createdAt })),
    MOCK_ROLLOUT_ERROR: lookupFails ? '1' : '0',
    MOCK_ROLLOUT: save('rollout.json', JSON.stringify({ data: { repository: { issue: {
      closedByPullRequestsReferences: { nodes: [{ mergedAt, repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } }] },
    } } } })),
  });
}

test('the example passes open and ready', () => {
  for (const stage of ['open', 'ready']) {
    const result = check(stage, exampleFile);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('open and local ready require each decision item and accept 无', () => {
  for (const stage of ['open', 'ready']) {
    for (const [body, label] of [
      [withoutIssueDecisions, /issue「待定问题」里定的/],
      [withoutAgentDecisions, /写代码时自己定的/],
    ]) {
      const result = check(stage, save('missing.md', body));
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, label);
    }
    const result = check(stage, save('none.md', example.replace(/(^- (?:issue「待定问题」里定的|写代码时自己定的)：).*$/gm, '$1无')));
    assert.equal(result.status, 0, result.stderr);
  }
});

function withAgentDecisions(value) {
  return example.replace(/(^- 写代码时自己定的：).*$/m, (_line, label) => label + value);
}

test('ready requires content for an otherwise present decision label', () => {
  const empty = save('empty.md', withAgentDecisions(''));
  const open = check('open', empty);
  assert.equal(open.status, 0, open.stderr);
  const ready = check('ready', empty);
  assert.equal(ready.status, 1, ready.stdout);
  assert.match(ready.stderr, /写代码时自己定的/);
});

test('ready accepts decision content in indented paragraphs and nested lists', () => {
  for (const value of ['\n\n  默认用本地缓存，避免网络抖动。', '\n  - 遇到未知值时回退到默认项。\n  - 保留旧数据以便回滚。']) {
    const result = check('ready', save('multiline.md', withAgentDecisions(value)));
    assert.equal(result.status, 0, result.stderr);
  }
});

test('ready accepts real decision content starting with an angle bracket', () => {
  const result = check('ready', save('threshold.md', withAgentDecisions('<100ms 的请求不重试，避免重复写入。')));
  assert.equal(result.status, 0, result.stderr);
});

test('ready rejects each generated decision placeholder through the template placeholder check', () => {
  for (const [label, marker] of [
    [/^- issue「待定问题」里定的：/m, '<列出已写回 issue'],
    [/^- 写代码时自己定的：/m, '<列出 issue 没写到的'],
  ]) {
    const line = generate().split('\n').find((candidate) => label.test(candidate));
    assert.ok(line);
    const body = example.replace(new RegExp(label.source + '.*$', 'm'), () => line);
    const result = check('ready', save('placeholder.md', body));
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes('还有没填的模板占位：' + marker), result.stderr);
  }
});

test('ready only warns for a PR created strictly before the rollout merged', () => {
  const legacy = remoteReady(before);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stderr, /⚠️.*写代码时自己定的/);
  for (const createdAt of [cutoff, afterCutoff, undefined]) {
    const result = remoteReady(createdAt);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /写代码时自己定的/);
  }
  const unknownCutoff = remoteReady(before, withoutAgentDecisions, { mergedAt: null });
  assert.equal(unknownCutoff.status, 1, unknownCutoff.stdout);
  assert.match(unknownCutoff.stderr, /写代码时自己定的/);
});

test('an unavailable rollout lookup warns and passes only PRs from the verified pre-merge window', () => {
  const options = { lookupFails: true };
  const legacy = remoteReady('2026-12-04T10:33:49Z', withoutAgentDecisions, options);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stderr, /⚠️.*兜底/);
  assert.match(legacy.stderr, /⚠️.*写代码时自己定的/);
  const newer = remoteReady(afterCutoff, withoutAgentDecisions, options);
  assert.equal(newer.status, 1, newer.stdout);
  assert.match(newer.stderr, /⚠️.*兜底/);
  assert.match(newer.stderr, /写代码时自己定的/);
});

test('the legacy exception leaves the existing ready checks in force', () => {
  const result = remoteReady(before, withoutAgentDecisions.replace(' | 通过 | ', ' | 待验证 | '));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /SC1 还是「待验证」/);
});

test('a body based on a repository-owned template keeps its existing checks', () => {
  const table = example.slice(example.indexOf('| 验收项'), example.indexOf('**自动验证**'));
  const body = `任务 issue：${issue}\n\n### 验收对照\n\n${table}### 未执行的验证\n\nSC3 由用户发版后手测。\n`;
  const result = check('ready', save('custom.md', body));
  assert.equal(result.status, 0, result.stderr);
});

function generate(issueRef = issue) {
  const result = spawnSync('bash', ['scripts/gates/make-pr-body.sh', issueRef, '--issue-file', issueFile], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function bodyForIssue(issueRef, orderLine = null) {
  const updated = example.replaceAll(issue, issueRef);
  if (orderLine === null) return updated;
  return updated.replace(`Closes ${issueRef}`, `Closes ${issueRef}\n${orderLine}`);
}

test('new Mivo repo requires a valid 合并顺序 line in open and ready, case-insensitively', () => {
  for (const repoIssue of [
    'xindong/cindy-mivo-plugin#12',
    'Xindong/Cindy-Mivo-Plugin#12',
    'XINDONG/CINDY-MIVO-PLUGIN#12',
  ]) {
    const missing = save('mivo-new-missing.md', bodyForIssue(repoIssue));
    const placeholder = save('mivo-new-placeholder.md', bodyForIssue(repoIssue, '合并顺序：<无 / 等 #PR号 合入后>'));
    const none = save('mivo-new-none.md', bodyForIssue(repoIssue, '合并顺序：无'));
    const dep = save('mivo-new-dep.md', bodyForIssue(repoIssue, '合并顺序：等 #12 合入后'));
    for (const stage of ['open', 'ready']) {
      const missingRes = check(stage, missing, {}, repoIssue);
      assert.equal(missingRes.status, 1, `${repoIssue} (${stage}) should fail without 合并顺序`);
      assert.match(missingRes.stderr, /缺一行「合并顺序：」/);

      const placeholderRes = check(stage, placeholder, {}, repoIssue);
      assert.equal(placeholderRes.status, 1, `${repoIssue} (${stage}) should fail on placeholder 合并顺序`);
      assert.match(placeholderRes.stderr, /还是占位/);

      const noneRes = check(stage, none, {}, repoIssue);
      assert.equal(noneRes.status, 0, noneRes.stderr);

      const depRes = check(stage, dep, {}, repoIssue);
      assert.equal(depRes.status, 0, depRes.stderr);
    }
    assert.match(generate(repoIssue), /^合并顺序：<无 \/ 等 #PR号 合入后>$/m);
  }
});

test('old Mivo repo keeps requiring 合并顺序 and non-Mivo repos do not require it', () => {
  for (const oldIssue of ['xindong/mivo-canvas-plugin#12', 'Xindong/Mivo-Canvas-Plugin#12']) {
    const missing = save('mivo-old-missing.md', bodyForIssue(oldIssue));
    const none = save('mivo-old-none.md', bodyForIssue(oldIssue, '合并顺序：无'));
    const dep = save('mivo-old-dep.md', bodyForIssue(oldIssue, '合并顺序：等 #12 合入后'));
    for (const stage of ['open', 'ready']) {
      const missingRes = check(stage, missing, {}, oldIssue);
      assert.equal(missingRes.status, 1, `${oldIssue} (${stage}) should fail without 合并顺序`);
      assert.match(missingRes.stderr, /缺一行「合并顺序：」/);

      assert.equal(check(stage, none, {}, oldIssue).status, 0);
      assert.equal(check(stage, dep, {}, oldIssue).status, 0);
    }
  }

  const otherIssue = 'PraiseZhu/ai-workspace#136';
  const otherBody = save('other-repo.md', bodyForIssue(otherIssue));
  for (const stage of ['open', 'ready']) {
    const res = check(stage, otherBody, {}, otherIssue);
    assert.equal(res.status, 0, res.stderr);
  }
  assert.doesNotMatch(generate(otherIssue), /^合并顺序：/m);
});

test('the generated draft has both decision prompts and passes the open gate', () => {
  const body = generate();
  assert.match(body, /^- issue「待定问题」里定的：/m);
  assert.match(body, /^- 写代码时自己定的：/m);
  assert.match(body, /另写 1 条：检查全绿也覆盖不到、最可能出事的场景/);
  const result = check('open', save('draft.md', body));
  assert.equal(result.status, 0, result.stderr);
});

// PraiseZhu/ai-workspace#176：ready 档「通过」的证据要能复核，验证层只认 9 个枚举。
const sc1Row = example.split('\n').find((line) => line.startsWith('| SC1 '));
const withSc1 = (status, evidence, scText = null) => {
  const cells = sc1Row.split(' | ');
  const head = scText ?? cells[0];
  return example.replace(sc1Row, `${head} | ${status} | ${evidence} |`);
};

test('ready rejects 通过 evidence without command or link', () => {
  for (const evidence of ['已自测通过', '本地跑过，全部通过', 'CI 全绿']) {
    const body = save('vague.md', withSc1('通过', evidence));
    assert.equal(check('open', body).status, 0, 'open stage does not judge evidence');
    const result = check('ready', body);
    assert.equal(result.status, 1, `${evidence}: ${result.stdout}`);
    assert.match(result.stderr, /SC1 写了通过，但证据「[^」]+」没有可复核的东西/);
  }
  for (const evidence of [
    '`node --test tests/a.test.mjs` → exit 0',
    'CI https://github.com/o/r/actions/runs/1 全绿',
    '在 o/r#12 上验收',
  ]) {
    const result = check('ready', save('checkable.md', withSc1('通过', evidence)));
    assert.equal(result.status, 0, `${evidence}: ${result.stderr}`);
  }
});

test('ready rejects TODO and 功能正常 in evidence', () => {
  for (const [evidence, word] of [
    ['`npm test` → TODO 补日志', /「TODO」/],
    ['TODO：补 CI 链接 https://example.com/run/1', /「TODO」/],
    ['功能正常 https://example.com/run/1', /「功能正常」/],
    // A link must not swallow the Chinese punctuation, words or Markdown ")" right after it.
    ['[CI](https://example.com/run/1)（TODO）', /「TODO」/],
    ['[CI](https://example.com/run/1)，功能正常', /「功能正常」/],
    ['https://example.com/run/1，TODO 补日志', /「TODO」/],
    ['https://example.com/run/1（功能正常）', /「功能正常」/],
    ['CI https://example.com/run/1；功能正常', /「功能正常」/],
  ]) {
    const result = check('ready', save('todo.md', withSc1('通过', evidence)));
    assert.equal(result.status, 1, `${evidence}: ${result.stdout}`);
    assert.match(result.stderr, word);
  }
  // Real commands, file names, hook names and quoted test names that contain "todo" are not placeholders.
  for (const evidence of [
    '`node --test tests/todo-lifecycle.test.mjs` → exit 0',
    '`node --test tests/check-pr-body.test.mjs` → exit 0（新增用例名含 "TODO"）',
    '钩子 `post-taskupdate-todo-sync` 与 `stop-todo-gate` 自测 → https://example.com/run/1',
    'https://example.com/TODO/run/1 全绿',
  ]) {
    const result = check('ready', save('todo-ok.md', withSc1('通过', evidence)));
    assert.equal(result.status, 0, `${evidence}: ${result.stderr}`);
  }
});

test('ready rejects an unknown verification layer and accepts all nine', () => {
  const scText = (layer) => `| SC1 选「只看图片」后关掉面板再打开，筛选菜单仍显示「只看图片」，列表只有图片。验证：${layer}（测试点：\`FilterMenu\` 挂载读取）`;
  for (const layer of ['手测', 'e2e', 'unit + 手测', '']) {
    const body = save('layer.md', withSc1('通过', '`npm test` → exit 0', scText(layer)));
    assert.equal(check('open', body).status, 0, 'open stage does not judge layers');
    const result = check('ready', body);
    assert.equal(result.status, 1, `${layer}: ${result.stdout}`);
    assert.match(result.stderr, /SC1 的验证层「[^」]+」不认识/);
  }
  for (const layer of ['static', 'unit', 'contract', 'browser-fixture', 'cindy-mac', 'cindy-windows', 'cindy-linux', 'paid', 'github-live', 'unit + static', 'cindy-mac，证据：自动']) {
    const result = check('ready', save('layer-ok.md', withSc1('通过', '`npm test` → exit 0', scText(layer))));
    assert.equal(result.status, 0, `${layer}: ${result.stderr}`);
  }
});

test('the evidence placement rule keeps command output out of the first paragraph', () => {
  const rule = readFileSync('claude/rules/conclusion-first.md', 'utf8').split('\n').find((line) => line.includes('关键原文'));
  assert.match(rule, /结论段之后[^。]*单独成段或放进代码块/);
  const conclusion = '门禁已通过，草稿可以继续送审。';
  const evidence = '关键原文\nSC1 PASS\nSC2 PASS';
  assert.ok(findJargon(extractFirstParagraph(conclusion + '\n' + evidence)).length >= JARGON_LIMIT);
  for (const separator of ['\n\n', '\n```text\n']) {
    assert.equal(findJargon(extractFirstParagraph(conclusion + separator + evidence)).length, 0);
  }
});
