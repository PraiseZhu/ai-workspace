import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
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

function check(stage, source, env = {}, issueRef = issue, sourceIssue = issueFile) {
  const result = spawnSync('bash', [
    'scripts/gates/check-pr-body.sh', '--stage', stage, source, issueRef, '--issue-file', sourceIssue,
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
      assert.equal(depRes.status, 1, depRes.stderr);
      assert.match(depRes.stderr, /无依赖不能/);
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
      assert.equal(check(stage, dep, {}, oldIssue).status, 1);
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
    assert.equal(check('open', body).status, 1, 'open must reject a changed issue layer');
    const result = check('ready', body);
    assert.equal(result.status, 1, `${layer}: ${result.stdout}`);
    assert.match(result.stderr, /SC1 的验证层「[^」]+」不认识/);
  }
  for (const layer of ['static', 'unit', 'contract', 'browser-fixture', 'cindy-mac', 'cindy-windows', 'cindy-linux', 'paid', 'github-live', 'unit + static', 'cindy-mac，证据：自动']) {
    const result = check('ready', save('layer-ok.md', withSc1('通过', '`npm test` → exit 0', scText(layer))), {}, issue,
      save('layer-issue.md', ISSUE_TEXT.replace('验证：unit', `验证：${layer}`)));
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

// PraiseZhu/ai-workspace#209：pr-body.py（check-pr-body.sh / make-pr-body.sh）经 gh-app 调 GitHub。
const POSIX_SH = ['', 'bin', 'sh'].join('/');
const FAKE_PR_BODY_TOKEN = 'ghs_FAKE_APP_TOKEN_PR_BODY_556677';
const ISSUE_TEXT = readFileSync(issueFile, 'utf8');

function setupPrBodyGhSandbox(t, { installGhApp = true, ghAppMode = 'ok' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-body-ghapp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeHome = join(dir, 'home');
  const binDir = join(dir, 'bin');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const appLog = join(dir, 'gh-app.log');
  const ghLog = join(dir, 'gh.log');
  const prJson = join(dir, 'pr.json');
  const issueJson = join(dir, 'issue.json');
  const rolloutJson = join(dir, 'rollout.json');
  writeFileSync(prJson, JSON.stringify({ baseRefName:'main', body: example, createdAt: afterCutoff }));
  writeFileSync(issueJson, JSON.stringify({ body: ISSUE_TEXT }));
  writeFileSync(rolloutJson, JSON.stringify({
    data: { repository: { issue: { closedByPullRequestsReferences: { nodes: [{ mergedAt: cutoff, repository: { nameWithOwner: 'PraiseZhu/ai-workspace' } }] } } } },
  }));

  const handlerLines = [
    'case "$1 $2" in',
    `  'pr view') cat "${prJson}" ;;`,
    `  'issue view') cat "${issueJson}" ;;`,
    `  'api graphql') cat "${rolloutJson}" ;;`,
    '  *) exit 99 ;;',
    'esac',
  ];

  writeFileSync(
    join(binDir, 'gh'),
    [
      `#!${POSIX_SH}`,
      `printf '%s|%s %s\\n' "\${GH_TOKEN:-}" "$1" "$2" >> "${ghLog}"`,
      ...handlerLines,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  if (installGhApp) {
    const ghAppDir = join(fakeHome, '.claude', 'skills', 'approve-exec', 'scripts', 'bin');
    mkdirSync(ghAppDir, { recursive: true });
    const ghAppPath = join(ghAppDir, 'gh-app');
    if (ghAppMode === 'ok') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s %s\\n' "$1" "$2" >> "${appLog}"`,
          ...handlerLines,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    } else if (ghAppMode === 'error') {
      writeFileSync(
        ghAppPath,
        [
          `#!${POSIX_SH}`,
          `printf '%s %s\\n' "$1" "$2" >> "${appLog}"`,
          `printf 'gh-route: error %s\\n' "${FAKE_PR_BODY_TOKEN}" >&2`,
          'exit 2',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    }
  }
  return { dir, fakeHome, binDir, appLog, ghLog };
}

function readLogLines(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function runPrBodyScript(ctx, scriptPath, scriptArgs, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: ctx.fakeHome,
    USERPROFILE: ctx.fakeHome,
    PATH: `${ctx.binDir}${delimiter}${process.env.PATH || ''}`,
    ...extraEnv,
  };
  if (!('GH_TOKEN' in extraEnv)) delete env.GH_TOKEN;
  const res = spawnSync('bash', [scriptPath, ...scriptArgs], { encoding: 'utf8', env });
  assert.ifError(res.error);
  return res;
}

test('SC1 & SC3: check-pr-body.sh and make-pr-body.sh route all GitHub calls through gh-app (including via symlink)', (t) => {
  const ctx = setupPrBodyGhSandbox(t, { installGhApp: true });
  const runtimeDir = join(ctx.dir, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  for (const name of ['check-pr-body.sh', 'make-pr-body.sh', 'pr-body.py']) {
    symlinkSync(resolve('scripts/gates', name), join(runtimeDir, name));
  }

  const checkRes = runPrBodyScript(ctx, join(runtimeDir, 'check-pr-body.sh'), ['--stage', 'ready', pr, issue]);
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(checkRes.stderr, '');
  const makeRes = runPrBodyScript(ctx, join(runtimeDir, 'make-pr-body.sh'), [issue]);
  assert.equal(makeRes.status, 0, makeRes.stderr);
  assert.equal(makeRes.stderr, '');
  assert.match(makeRes.stdout, /^任务 issue：example-org\/demo-app#12/m);

  const appCalls = readLogLines(ctx.appLog);
  // check-pr-body.sh (pr view + issue view) + make-pr-body.sh (issue view) = 3 calls via gh-app.
  assert.equal(appCalls.length, 3);
  assert.equal(readLogLines(ctx.ghLog).length, 0);
  assert.ok(!checkRes.stdout.includes(FAKE_PR_BODY_TOKEN) && !checkRes.stderr.includes(FAKE_PR_BODY_TOKEN));
  assert.ok(!makeRes.stdout.includes(FAKE_PR_BODY_TOKEN) && !makeRes.stderr.includes(FAKE_PR_BODY_TOKEN));
});

test('SC1 & SC3: pr-body.py falls back to gh with exactly one gh_app_missing line across multiple calls', (t) => {
  const ctx = setupPrBodyGhSandbox(t, { installGhApp: false });
  const res = runPrBodyScript(ctx, 'scripts/gates/check-pr-body.sh', ['--stage', 'ready', pr, issue]);
  assert.equal(res.status, 0, res.stderr);
  const missingLines = res.stderr.trim().split('\n').filter((l) => l === 'gh_app_missing');
  assert.equal(missingLines.length, 1, `expected exactly 1 gh_app_missing line, got stderr=${JSON.stringify(res.stderr)}`);
  assert.equal(readLogLines(ctx.ghLog).length, 2);
});

test('SC1 & SC3: pr-body.py uses gh directly when caller sets GH_TOKEN (compatible with check-pr.mjs) and never leaks token', (t) => {
  const ctx = setupPrBodyGhSandbox(t, { installGhApp: true });
  const res = runPrBodyScript(ctx, 'scripts/gates/check-pr-body.sh', ['--stage', 'ready', pr, issue], {
    GH_TOKEN: FAKE_PR_BODY_TOKEN,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, '');
  assert.equal(readLogLines(ctx.appLog).length, 0);
  const ghCalls = readLogLines(ctx.ghLog);
  assert.equal(ghCalls.length, 2);
  assert.ok(ghCalls.every((line) => line.startsWith(`${FAKE_PR_BODY_TOKEN}|`)));
  assert.ok(!res.stdout.includes(FAKE_PR_BODY_TOKEN) && !res.stderr.includes(FAKE_PR_BODY_TOKEN));
});

test('SC1 & SC3: pr-body.py falls back to gh when gh-app errors without leaking token', (t) => {
  const ctx = setupPrBodyGhSandbox(t, { installGhApp: true, ghAppMode: 'error' });
  const res = runPrBodyScript(ctx, 'scripts/gates/check-pr-body.sh', ['--stage', 'ready', pr, issue]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr.trim(), 'gh_app_error');
  assert.ok(readLogLines(ctx.appLog).length >= 1);
  assert.equal(readLogLines(ctx.ghLog).length, 2);
  assert.ok(!res.stdout.includes(FAKE_PR_BODY_TOKEN) && !res.stderr.includes(FAKE_PR_BODY_TOKEN));
});

test('SC1 & SC3: pr-body.py rollout_merged_at graphql call also goes through gh-app', (t) => {
  const ctx = setupPrBodyGhSandbox(t, { installGhApp: true });
  writeFileSync(join(ctx.dir, 'pr.json'), JSON.stringify({ baseRefName:'main', body: withoutAgentDecisions, createdAt: before }));
  const res = runPrBodyScript(ctx, 'scripts/gates/check-pr-body.sh', ['--stage', 'ready', pr, issue]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /⚠️.*写代码时自己定的/);
  const appCalls = readLogLines(ctx.appLog);
  assert.equal(appCalls.length, 3, `expected pr view + issue view + api graphql, got: ${appCalls.join('; ')}`);
  assert.ok(appCalls.includes('api graphql'));
  assert.equal(readLogLines(ctx.ghLog).length, 0);
});

test('SC2 验收对照从 issue 锁定验证层和回归标记，未执行段不能豁免代码层', () => {
  for (const layer of ['unit', 'contract', 'static']) {
    const source = save('contract.md', ISSUE_TEXT.replace('验证：unit', `验证：${layer}`));
    const head = sc1Row.split(' | ')[0].replace('验证：unit', `验证：${layer}`);
    for (const body of [
      withSc1('通过', '`test` → exit 0', head.replace(`验证：${layer}`, '')),
      withSc1('通过', '`test` → exit 0', head.replace(`验证：${layer}`, '验证：paid')),
      withSc1('通过', '`test` → exit 0', head.replace('SC1', 'SC1 验证：人工手测。')),
      withSc1('通过', '`test` → exit 0', head.replace('SC1', 'SC1（回归）')),
      withSc1('通过', '人工手测 `test` → exit 0', head),
      withSc1('人工手测', '—', head).replace('## 未执行的验证', '## 未执行的验证\nSC1 由用户上线后验'),
    ]) {
      const result = check('ready', save('downgrade.md', body), {}, issue, source);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /SC1/);
    }
  }
  const marked = save('regression.md', ISSUE_TEXT.replace('SC1 ', 'SC1（回归） '));
  assert.equal(check('open', exampleFile, {}, issue, marked).status, 1);
  assert.equal(check('open', save('same.md', example.replace('SC1 ', 'SC1（回归） ')), {}, issue, marked).status, 0);
});

test('SC2 引用示例不锁定描述，真实字段仍不可删改', () => {
  const original = save('quoted-issue.md', ISSUE_TEXT.replace('SC1 ', 'SC1 示例「验证：<层>」与 `验证：contract`。自动验证：运行脚本。'));
  assert.equal(check('ready', exampleFile, {}, issue, original).status, 0);
  for (const field of ['「验证：unit」', '`验证：unit`', '自动验证：unit', '验证：paid']) {
    const changed = save('quoted-pr.md', example.replace('验证：unit', field));
    const result = check('ready', changed, {}, issue, original);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /SC1/);
  }
});

test('#396 SC8：验证层不一致、代码层填人工手测、回归标记不一致三种报错末尾写明下一步做法，判据和退出码不变', () => {
  const EXPECTED_NEXT_STEP = '下一步：按 issue 原定的验证方式补证据；做不到就发『卡住』说明原因，不要在 PR 里改验证方式或回归标记。';
  const source = save('sc8-issue.md', ISSUE_TEXT);
  const head = sc1Row.split(' | ')[0];
  const cases = [
    { name: '验证层与 issue 不一致', body: withSc1('通过', '`test` → exit 0', head.replace('验证：unit', '验证：paid')), pattern: /验证层须与 issue 相同/ },
    { name: '代码层填人工手测', body: withSc1('通过', '人工手测 `test` → exit 0', head), pattern: /代码验证不能用人工手测替代/ },
    { name: '回归标记不一致', body: withSc1('通过', '`test` → exit 0', head.replace('SC1', 'SC1（回归）')), pattern: /回归标记与 issue 不一致/ },
  ];
  for (const c of cases) {
    const res = check('ready', save(`sc8-${c.name}.md`, c.body), {}, issue, source);
    assert.equal(res.status, 1, `${c.name} 退出码须为 1`);
    const line = res.stderr.split('\n').find((l) => c.pattern.test(l));
    assert.ok(line, `${c.name} 应命中对应报错，实际 stderr：\n${res.stderr}`);
    assert.ok(line.trim().endsWith(EXPECTED_NEXT_STEP), `${c.name} 报错末尾须含 SC8 下一步文字，实际：${line}`);
  }
});

function setEvidence(body, sc, status, evidence, sourceIssue = issueFile) {
  const result = spawnSync('python3', [
    'scripts/gates/pr-body.py', 'set', issue, save('set-input.md', body),
    sc, status, evidence, '--issue-file', sourceIssue,
  ], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, null);
  return result;
}

test('#420 set 只填指定行，保留其他内容，管道符不拆列，同一输出能过 ready', () => {
  const template = spawnSync('bash', ['scripts/gates/make-pr-body.sh', issue, '--issue-file', issueFile], { encoding: 'utf8' });
  assert.equal(template.status, 0, template.stderr);
  const left = template.stdout.match(/^\| SC3 .*? \|/m)[0];
  const body = example.replace(/^\| SC3 .*? \|/m, () => left).replace(/^(\| SC2 .*? \|).+$/m, '$1 待验证 | — |');
  const result = setEvidence(body, 'SC2', '通过', '`test | tee log` → exit 0');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, body.replace('| 待验证 | — |', '| 通过 | `test \\| tee log` → exit 0 |'));
  const withComment = setEvidence(result.stdout, 'SC2', '通过', '`test` <!-- 复查 -->');
  assert.equal(withComment.status, 0, withComment.stderr);
  const next = setEvidence(withComment.stdout, 'SC1', '通过', '`rerun`');
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /\| `test` <!-- 复查 --> \|/);
  const ready = check('ready', save('set-ready.md', next.stdout));
  assert.equal(ready.status, 0, ready.stderr);
});

test('#420 set 拒绝文字、验证层、其他行、编号或证据破坏表格，失败不输出正文', () => {
  const body = '任务 issue：' + issue + '\n## 验收对照\n| 验收项 | 状态 | 证据 |\n|---|---|---|\n| SC1 原文。验证：unit | 待验证 | — |\n| SC2 其他。验证：static | 待验证 | — |\n';
  const source = save('set-issue.md', '## 验收标准\n- SC1 原文。验证：unit\n- SC2 其他。验证：static\n');
  for (const [input, sc = 'SC1', evidence = '`ok`'] of [
    [body.replace('原文', '改写')], [body.replace('unit', 'static')], [body.replace('其他', '改写')],
    [body.replace('|---|---|---|', '')], [body.replace('## 验收对照', '## 其他')],
    [body.replace('| 验收项', '<!--\n| 验收项') + '-->'],
    [body.replace('SC2', 'SC1')], [body.split('| SC2')[0]], [body, 'SC9'], [body, 'SC1', 'ok\n| SC3 |'],
  ]) {
    const result = setEvidence(input, sc, '通过', evidence, source);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /下一步：/);
    assert.equal(result.stdout, '');
  }
});

test('SC5 当前与上游 PR 都从声明仓读取，没声明时拒绝跨仓刷新', () => {
  const dir = resolve(scratch, 'cross');
  mkdirSync(dir);
  const ref = 'example-org/demo#1';
  const dep = 'example-org/demo#9';
  const declaration = 'PR 在 team/product，从 author/product 提，指向 main';
  const original = readFileSync('templates/examples/price-issue.md','utf8').replace('无，随时可开工',dep+' 先合');
  const task = original.replace('PR 指向 main',declaration);
  const mock = `#!/usr/bin/env node
const [kind,action,num,flag,repo] = process.argv.slice(2);
const {task,dep,ref,declaration,source} = JSON.parse(process.env.CROSS_FIXTURE);
const issue = {body:task,createdAt:'2030-01-01T00:00:00Z',lastEditedAt:null,userContentEdits:{nodes:[],totalCount:0}};
const pull = {number:Number(num),state:'OPEN',body:'任务 issue：'+(num==='9'?dep:ref),baseRefName:'main',
  headRefOid:'a'.repeat(40),headRepositoryOwner:{login:source},headRepository:{name:'product'},author:{login:'PraiseZhu'}};
const emit = data => console.log(JSON.stringify(data));
if (kind==='api' && action==='graphql') emit({data:{repository:{issue}}});
else if (kind==='issue') emit(num==='1'?issue:{body:'> 独立 issue（'+declaration+'）',state:'OPEN'});
else if (kind==='api' && action.includes('example-org/demo/issues/9/timeline')) {
  emit([[8,9].map(number=>({source:{issue:{number,pull_request:{url:'pull'},body:'任务 issue：'+dep,repository_url:'https://api.github.com/repos/team/product'}}}))]);
} else if (kind==='pr' && repo==='team/product' && num==='8') emit({number:8,state:'CLOSED',headRepository:null});
else if (kind==='pr' && repo==='team/product') emit(pull);
else process.exit(2);
`;
  writeFileSync(join(dir,'gh'),mock,{mode:0o700});
  const run = (args,body=task,source='author') => spawnSync('python3',['scripts/gates/pr-body.py','make',ref,...args],
    {encoding:'utf8',env:{...process.env,PATH:dir+delimiter+process.env.PATH,
      CROSS_FIXTURE:JSON.stringify({task:body,dep,ref,declaration,source})}});
  const draft = run([]);
  assert.equal(draft.status,0,draft.stderr);
  assert.match(draft.stdout,/team\/product#9/);
  const file = join(dir,'draft');
  writeFileSync(file,draft.stdout);
  const args = ['--refresh',file,'--pr','team/product#77'];
  const refreshed = run(args);
  assert.equal(refreshed.status,0,refreshed.stderr);
  assert.match(refreshed.stdout,/验收版本：/);
  assert.match(run(args,original).stderr,/--pr 须在线/);
  assert.match(run(args,task,'other').stderr,/来源仓或作者不符/);
});

test('通用草稿与模板的自主决定提示一致，目标模板保持原样', () => {
  const line = /^- 写代码时自己定的：(.+)$/gm;
  const hints = text => [...text.matchAll(line)].map(m => m[1]);
  const generated = hints(generate());
  assert.deepEqual(generated, hints(readFileSync('templates/task/pr-body.md', 'utf8')));
  assert.equal(generated.length, 1);
  assert.match(generated[0], /^<列出 issue 没写到的.*最多 3 条.*选择、影响和依据.*备选.*舍弃原因.*未试.*无/);
  for (const value of [generated[0], '<列出 issue 没写到的默认值、兜底做法或取舍，最多 3 条，每条一句话写原因。没有写「无」>']) {
    const file = save('hint.md', withAgentDecisions(value));
    assert.equal(check('ready', file).status, 1);
  }
  for (const suffix of ['', '\n## 决定\n保留原稿']) {
    const template = '## 说明\n自有格式' + suffix;
    const made = spawnSync('bash', ['scripts/gates/make-pr-body.sh', issue, '--issue-file', issueFile,
      '--repo-template', save('repo.md', template)], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    assert.ok(made.stdout.includes(template));
    assert.match(made.stdout, /### 验收对照/);
    assert.deepEqual(hints(made.stdout), []);
  }
});

test('刷新两次并重复 set 保留一次原决定和无关证据', () => {
  for (const value of ['〔restore〕比较版本，保留两份。', '\n  - 按版本恢复。\n  - 时间回拨未试。']) {
    const file = save('refresh-choice.md', withAgentDecisions(value));
    let otherRow;
    for (let i = 0; i < 2; i++) {
      for (const args of [['make', issue, '--refresh', file], ['set', issue, file, 'SC1', '通过', '离线回放']]) {
        const result = spawnSync('python3', ['scripts/gates/pr-body.py', ...args, '--issue-file', issueFile], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        // 首次刷新补交接段会使示例证据待复测。set 必须保留刷新后的其他行。
        otherRow ??= result.stdout.match(/^\| SC2 .*$/m)[0];
        assert.ok(otherRow.includes('npm run test:unit -- filter-store'));
        assert.ok(result.stdout.includes(otherRow));
        writeFileSync(file, result.stdout);
      }
      const text = readFileSync(file, 'utf8');
      assert.equal(text.split(value).length, 2);
      assert.equal(text.split('离线回放').length, 2);
      assert.match(text, /^\| SC1 .*\| 通过 \| 离线回放 \|$/m);
    }
  }
});

test('回放机械改动、已定稿、实际比较和未试建议，扩权仍须先停', () => {
  const owner = readFileSync('skills/approve-exec/references/owner-protocol.md', 'utf8');
  const target = readFileSync('skills/thread-to-pr/SKILL.md', 'utf8');
  assert.match(owner, /另建链路须说明现有缺口、维护责任和成本/);
  assert.match(owner, /扩权、付费、改 CI.*先停对应动作/);
  assert.match(owner, /确实考虑过的最强备选和舍弃原因/);
  assert.match(owner, /事后想到的仅作未试建议/);
  assert.match(owner, /用户已定稿按原来源归属，机械改动在必填栏写无/);
  assert.match(target, /目标仓模板优先.*没有合适位置就省略.*不另发评论/);
  for (const [name, choice] of [
    ['move', '无'], ['approved-design', '无'],
    ['compare', '〔restore〕同一草稿回放，仅比较版本能保留未完成稿件，代价是保存版本号。'],
    ['suggest', '事后建议，未试。可考虑另一种布局。'],
  ]) {
    const result = check('ready', save(name + '.md', withAgentDecisions(choice)));
    assert.equal(result.status, 0, result.stderr);
  }
});
