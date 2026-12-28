import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkedPulls, linkedPullsFromGraphql, revisionOf, readRootRevisionGraphql } from '../scripts/accept.mjs';

const child = { repo: 'team/tasks', number: 5, ref: 'team/tasks#5' };
const declaration = '> 子 issue · PR 在 `Other/Code`';
const source = (repo, number, body = 'Closes team/tasks#5') => ({
  __typename: 'PullRequest', repository: { nameWithOwner: repo }, number, body, state: 'CLOSED', merged: true,
});
const nodes = [
  source('other/code', 1),
  source('other/code', 2, '任务 issue：#5'),
  source('other/code', 3, '无关联'),
  source('third/code', 4),
  source('team/tasks', 6, '任务 issue：#5'),
].map(source => ({ source }));
function gh([, path]) {
  if (path.includes('/timeline')) return nodes.map(({ source: pr }) => ({
    event: 'cross-referenced',
    source: { issue: { body: pr.body, pull_request: {
      url: `https://api.github.com/repos/${pr.repository.nameWithOwner}/pulls/${pr.number}`,
    } } },
  }));
  return { state: 'closed', merged_at: '2026-01-01' };
}

test('只允许首行引用块声明的仓且必须明确关联任务，REST 和 GraphQL 一致', () => {
  for (const body of [declaration, '', 'PR 在 other/code', '前言\n' + declaration, '> PR 在 other/code/extra']) {
    const entry = { ...child, issue: { body } };
    const expected = body === declaration ? ['other/code#1', 'team/tasks#6'] : ['team/tasks#6'];
    for (const prs of [linkedPulls(gh, entry), linkedPullsFromGraphql(gh, entry, { nodes })]) {
      assert.deepEqual(prs.map(pr => pr.ref), expected);
    }
  }
});

test('子 issue 声明影响版本，GraphQL 与 REST 及分页回退一致', () => {
  const root = { ref: 'team/tasks#4', issue: { body: '## 验收标准\n- [ ] SC1 完成。验证：unit' } };
  const issue = { number: 5, state: 'closed', body: declaration };
  const revision = revisionOf(gh, root, [{ repo: child.repo, issue }], []);
  assert.notEqual(revision, revisionOf(gh, root, [{ repo: child.repo, issue: { ...issue, body: '' } }], []));
  for (const hasNextPage of [true, false]) {
    const node = { ...issue, state: 'CLOSED', repository: { nameWithOwner: child.repo }, timelineItems: { nodes, pageInfo: { hasNextPage } } };
    const query = args => args[1] === 'graphql' ? { data: { repository: { issue: {
      state: 'OPEN', body: root.issue.body, subIssues: { nodes: [node] },
    } } } } : gh(args);
    assert.equal(readRootRevisionGraphql(query, root.ref, []).revision, revision);
  }
});

test('跨仓按时间线节点读取合并版本，节点不匹配或不可读时停止验收', () => {
  const entry = { ...child, issue: { body: declaration } };
  const read = node => linkedPulls((args) => {
    if (args[1].includes('/timeline')) {
      const [event] = gh(args);
      event.source.issue.node_id = 'pr-node';
      return [event];
    }
    assert.equal(args[1], 'graphql');
    assert.ok(args.includes('id=pr-node'));
    return { data: { node } };
  }, entry);
  const pr = { ...nodes[0].source, headRefOid: 'a'.repeat(40), mergeCommit: { oid: 'b'.repeat(40) } };
  const [result] = read(pr);
  assert.equal(result.merged, true);
  assert.equal(result.head, pr.headRefOid);
  assert.equal(result.mergeCommit, pr.mergeCommit.oid);
  assert.throws(() => read(null), /无法核对跨仓 PR/);
  assert.throws(() => read({ ...pr, number: 2 }), /无法核对跨仓 PR/);
});

test('原关联照常返回，候选回调仅见同仓 PR，不补读跨仓', () => {
  const entry = { ...child, issue: { body: declaration } };
  const calls = [], observed = [];
  const read = args => { calls.push(args); return gh(args); };
  const before = linkedPulls(read, entry);
  const expected = calls.splice(0);
  assert.deepEqual(linkedPulls(read, entry, (ref, task) => observed.push([ref, task])), before);
  assert.deepEqual(calls, expected);
  assert.deepEqual(observed, [['team/tasks#6', child.ref]]);
});
