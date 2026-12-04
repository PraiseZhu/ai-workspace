import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';

const issue = 'example-org/demo-app#12';
const pr = 'example-org/demo-app#34';
const issueFile = 'templates/task/examples/task-issue-example.md';
const exampleFile = 'templates/task/examples/pr-body-example.md';
const example = readFileSync(exampleFile, 'utf8');
const cutoff = '2026-12-04T12:00:00Z';
const before = '2026-12-04T11:59:59Z';
const afterCutoff = '2026-12-04T12:00:01Z';

mkdirSync('_tmp', { recursive: true });
const scratch = mkdtempSync('_tmp/check-pr-body-');
after(() => rmSync(scratch, { recursive: true }));

writeFileSync(join(scratch, 'gh'), `#!/bin/bash
case "$1 $2" in
  'pr view') cat "$MOCK_PR" ;;
  'api graphql') cat "$MOCK_ROLLOUT" ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });

function check(stage, source, env = {}) {
  const result = spawnSync('bash', [
    'scripts/gates/check-pr-body.sh', '--stage', stage, source, issue, '--issue-file', issueFile,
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

function remoteReady(createdAt, body = withoutAgentDecisions, mergedAt = cutoff) {
  return check('ready', pr, {
    PATH: `${scratch}${delimiter}${process.env.PATH}`,
    MOCK_PR: save('pr.json', JSON.stringify({ body, createdAt })),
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
      [example.replace(/^- 写代码时自己定的：.*$/m, '- 写代码时自己定的：'), /写代码时自己定的/],
    ]) {
      const result = check(stage, save('missing.md', body));
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, label);
    }
    const result = check(stage, save('none.md', example.replace(/(^- (?:issue「待定问题」里定的|写代码时自己定的)：).*$/gm, '$1无')));
    assert.equal(result.status, 0, result.stderr);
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
  const unknownCutoff = remoteReady(before, withoutAgentDecisions, null);
  assert.equal(unknownCutoff.status, 1, unknownCutoff.stdout);
  assert.match(unknownCutoff.stderr, /写代码时自己定的/);
});

test('the legacy exception leaves the existing ready checks in force', () => {
  const result = remoteReady(before, withoutAgentDecisions.replace(' | 通过 | ', ' | 待验证 | '));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /SC1 还是「待验证」/);
});

test('a body based on a repository-owned template keeps its existing checks', () => {
  const table = example.slice(example.indexOf('| 验收项'), example.indexOf('**自动验证**'));
  const body = `任务 issue：${issue}\n\n### 验收对照\n\n${table}### 未执行的验证\n\nSC3 由验收机发版后手测。\n`;
  const result = check('ready', save('custom.md', body));
  assert.equal(result.status, 0, result.stderr);
});

test('the generator prompts for both decisions and a scenario outside the checks', () => {
  const result = spawnSync('bash', ['scripts/gates/make-pr-body.sh', issue, '--issue-file', issueFile], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^- issue「待定问题」里定的：/m);
  assert.match(result.stdout, /^- 写代码时自己定的：/m);
  assert.match(result.stdout, /另写 1 条：检查全绿也覆盖不到、最可能出事的场景/);
});
