import test from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../scripts/replay-capture.mjs';
import { toFacts, reconcile } from '../scripts/lib/reconcile-rules.mjs';
import { reconcileSearch } from '../scripts/reconcile.mjs';
import { toCharter } from '../scripts/charter.mjs';

const rootRef = 'team/tasks#1';
const header = '> 独立 issue · 对应 1 个 PR（PR 在 upstream/code，从 fork 提，指向 main）';
const mergedAt = '2026-12-01T10:00:00Z';
const now = '2026-12-01T10:30:00Z';
const charter = toCharter({
  mode: 'direct', merge: { auto_request: true, bases: ['main'] }, conflict: { same_file: 'serial' },
  prereview: 'feature', early_start: true, max_parallel: 4, manual_test: '用户', user_words: '执行',
  lead_session: 'a'.repeat(64) + '::owner-1',
});
const issue = { number: 1, repository_url: 'https://api.github.com/repos/team/tasks', body: header, state: 'open' };
const source = {
  number: 42, repository_url: 'https://api.github.com/repos/upstream/code',
  body: '说明\r\n任务 issue：team/tasks#1\r\n', state: 'closed', created_at: '2026-12-01T09:00:00Z',
  closed_at: mergedAt, pull_request: { merged_at: mergedAt },
};
const crossRef = (pr) => ({ event: 'cross-referenced', source: { issue: pr } });

function record({ body = header, sources = [source], comments = [] } = {}) {
  const gh = ([method, path]) => {
    assert.equal(method, 'api');
    if (path.startsWith('repos/team/tasks/issues/1/sub_issues?')) return [];
    if (path.startsWith('repos/team/tasks/issues/1/timeline?')) return sources.map(crossRef);
    assert.fail('意外请求 ' + path);
  };
  return capture({ gh, rootRef, now, online: { issue: { ...issue, body }, comments, login: 'tester' } });
}

test('跨仓已合并只用本单时间线，满 30 分钟叫醒一次，已有交接则不叫醒', () => {
  const data = record({ sources: [source, source] });
  assert.equal(data.prs.length, 1);
  assert.equal(data.prs[0].repo, 'upstream/code');
  assert.equal(data.prs[0].number, 42);
  assert.equal(data.prs[0].merged_at, mergedAt);
  const facts = toFacts(data, now, { charter });
  assert.equal(facts.children[0].pr.merged, true);
  assert.deepEqual(reconcile(facts).due.map(d => [d.ref, d.action]), [[rootRef, 'wake_owner']]);
  assert.deepEqual(reconcile(toFacts(data, '2026-12-01T10:29:59Z', { charter })).due, []);
  const handed = record({ comments: [{ user: { login: 'tester' }, created_at: now, body: '[批准执行] 交接验收 team/tasks#1' }] });
  assert.deepEqual(reconcile(toFacts(handed, now, { charter })).due, []);
});

test('跨仓须独立单首行声明、仓名一致、任务行完整指向本单', () => {
  for (const body of ['> 独立 issue', '> 独立 issue\n' + header, header.replace('独立', '子'), header.replace('code', 'other')]) {
    assert.deepEqual(record({ body }).prs, []);
  }
  for (const body of ['任务 issue：team/tasks#10', '参考 team/tasks#1', '参考任务 issue：team/tasks#1']) {
    assert.deepEqual(record({ sources: [{ ...source, body, state: 'open' }] }).prs, []);
  }
  const data = record({ sources: [{ ...source, pull_request: { merged_at: null } }] });
  assert.equal(data.prs[0].merged_at, null);
  assert.ok(!reconcile(toFacts(data, now, { charter })).due.some(d => d.key.includes('|handoff|')));
});

test('同号跨仓 PR 互不覆盖，同仓输出保持原样', () => {
  const local = { ...source, repository_url: issue.repository_url };
  const expected = {
    repo: 'team/tasks', number: 42, task_ref: rootRef, title: '', state: 'closed', draft: false,
    base: null, head_sha: null, created_at: source.created_at, closed_at: mergedAt, merged_at: mergedAt,
    merged_by: null, events: [], commits: [], reviews: [],
  };
  assert.deepEqual(record({ sources: [local] }).prs, [expected]);
  assert.deepEqual(record({ sources: [local, source] }).prs, [expected, { ...expected, repo: 'upstream/code' }]);
});

function searchWithOpenPr(readOpen) {
  const gh = ([method, path]) => {
    assert.equal(method, 'api');
    if (path.startsWith('search/issues?')) return { items: decodeURIComponent(path).includes('-label:总issue') ? [issue, { ...issue, number: 2 }] : [] };
    if (path.includes('/comments')) return [{ id: 1, user: { login: 'tester' }, created_at: source.created_at,
      body: '<!-- approve-exec:charter v1 ' + JSON.stringify(charter) + ' -->' }];
    if (path.includes('/sub_issues')) return [];
    if (path.includes('/1/timeline')) return [crossRef({ ...source, state: 'open', closed_at: null, pull_request: { merged_at: null } })];
    if (path.includes('/2/timeline')) return [crossRef({ ...source, number: 43, body: '任务 issue：team/tasks#2' })];
    if (path.startsWith('repos/upstream/code/pulls?')) return readOpen();
    if (/^repos\/upstream\/code\/(issues\/42\/timeline|pulls\/42\/(reviews|commits))\?/.test(path)) return [];
    assert.fail('意外请求 ' + path);
  };
  return reconcileSearch({ gh, login: 'tester', installationOwner: null, now, watch: true });
}

test('外仓开着的 PR 读取失败只跳过该单，下一单照常叫醒', () => {
  const { runs, skipped } = searchWithOpenPr(() => { throw new Error('无法读取'); });
  assert.deepEqual(skipped.map(s => s.root), [rootRef]);
  assert.match(skipped[0].reason, /upstream\/code.*无法读取/);
  assert.deepEqual(runs.flatMap(r => r.due.map(d => [d.ref, d.action])), [['team/tasks#2', 'wake_owner']]);
});

test('外仓 PR 可读但仍开着时，不让跟进任务查询本仓同号 PR', () => {
  const { runs, skipped } = searchWithOpenPr(() => [{
    number: 42, state: 'open', body: source.body, created_at: source.created_at, draft: true,
  }]);
  assert.deepEqual(runs.flatMap(r => r.watch.flatMap(job => job.pulls)), []);
  assert.deepEqual(skipped.map(s => s.root), [rootRef]);
  assert.match(skipped[0].reason, /upstream\/code#42.*尚未关闭/);
  assert.deepEqual(runs.flatMap(r => r.due.map(d => [d.ref, d.action])), [['team/tasks#2', 'wake_owner']]);
});
