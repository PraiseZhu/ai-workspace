import test from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../scripts/replay-capture.mjs';
import { toFacts, reconcile } from '../scripts/lib/reconcile-rules.mjs';
import { reconcileSearch } from '../scripts/reconcile.mjs';
import { toCharter } from '../scripts/charter.mjs';

const rootRef = 'team/tasks#1';
const header = '> 独立 issue · 对应 1 个 PR（PR 在 upstream/code，从 team/fork 提，指向 main）';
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

const detail = src => ({
  ...src, draft:false, user:{login:'tester'}, merged_at:src.pull_request.merged_at,
  merge_commit_sha:'e'.repeat(40), head:{ref:'topic',sha:'a'.repeat(40),repo:{full_name:'team/fork'}},
  base:{ref:'main',repo:{full_name:'upstream/code'}},
});

function record({ body = header, sources = [source], comments = [], override = {} } = {}) {
  const gh = ([method, path]) => {
    assert.equal(method, 'api');
    if (path.startsWith('repos/team/tasks/issues/1/sub_issues?')) return [];
    if (path.startsWith('repos/team/tasks/issues/1/timeline?')) return sources.slice(path.endsWith('page=1') ? 0 : 100,path.endsWith('page=1') ? 100 : 200).map(crossRef);
    if (path.startsWith('repos/upstream/code/pulls/') && !path.includes('?')) {
      return {...detail(sources.find(s=>s.number === Number(path.split('/').at(-1)) && s.repository_url === source.repository_url)),...override};
    }
    if (path.startsWith('repos/upstream/code/') && path.includes('?')) return [];
    assert.fail('意外请求 ' + path);
  };
  return capture({ gh, rootRef, now, online: { issue: { ...issue, body }, comments, login: 'tester' } });
}

test('跨仓已合并核对合入提交，满 30 分钟叫醒一次，已有交接则不叫醒', () => {
  const data = record({ sources: [source, source] });
  assert.equal(data.prs[0].merge_sha, 'e'.repeat(40));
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

test('跨仓须首行声明、仓名一致、任务行完整指向本单', () => {
  for (const body of ['> 独立 issue', '> 独立 issue\n' + header, header.replace('code', 'other')]) {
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
  assert.deepEqual(record({ body:'> 独立 issue', sources: [local] }).prs, [expected]);
  assert.deepEqual(record({ sources: [local, source] }).prs, record().prs);
});

test('分页、关闭替换、重开及归属不明', () => {
  const open = {...source,state:'open',closed_at:null,pull_request:{merged_at:null}};
  const previous = {...source, number:41,pull_request:{merged_at:null}};
  const data = record({sources:[...Array(100).fill(previous),open],override:{draft:true}});
  assert.equal(data.prs.length,2);
  assert.equal(toFacts(data,now,{charter}).children[0].pr.number,42);
  assert.equal(toFacts(record({sources:[previous]}),now,{charter}).children[0].pr,null);
  assert.equal(record({sources:[previous],override:{state:'open',closed_at:null}}).prs[0].state,'open');
  for (const override of [{body:''},{user:null},{base:{ref:'wrong'}},{head:null},{merge_commit_sha:null}]) {
    assert.ok(record({override}).children[0].pr_problem);
  }
  assert.ok(record({sources:[open,{...open,number:43}]}).children[0].pr_problem);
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
    if (path === 'repos/upstream/code/pulls/42') return readOpen();
    if (path === 'repos/upstream/code/pulls/43') return {...detail(source),number:43,body:'任务 issue：team/tasks#2'};
    if (path.includes('/check-runs')) return {total_count:0,check_runs:[]};
    if (/^repos\/upstream\/code\/(issues\/42\/timeline|pulls\/42\/(reviews|commits))\?/.test(path)) return [];
    assert.fail('意外请求 ' + path);
  };
  return reconcileSearch({ gh, login: 'tester', installationOwner: null, now, watch: true });
}

test('外仓读取失败交原负责人，同轮下一单照常叫醒', () => {
  const { runs, skipped } = searchWithOpenPr(() => { throw new Error('无法读取'); });
  assert.deepEqual(skipped, []);
  assert.match(runs[0].due[0].reason,/跨仓读取失败/);
  assert.deepEqual(runs.flatMap(r => r.due.map(d => d.ref)), [rootRef,'team/tasks#2']);
});

test('草稿跟进只绑定实际仓，任务仓同号不混入', () => {
  const { runs, skipped } = searchWithOpenPr(() => ({
    ...detail(source), state:'open',draft:true,merged_at:null,closed_at:null,
  }));
  assert.deepEqual(skipped, []);
  assert.equal(runs[0].children[0].pr,42);
  assert.deepEqual(runs[0].watch.flatMap(job => job.pulls), [{repo:'upstream/code',number:42}]);
});

test('省略分支默认 main，历史时点不提前关单，旧草稿关闭后保留开放任务的阻塞提醒', () => {
  const noBase = header.replace('，指向 main','');
  assert.equal(record({body:noBase}).prs.length,1);
  const closed = {...source,pull_request:{merged_at:null},closed_at:'2026-12-01T10:45:00Z'};
  const historical = record({sources:[closed]});
  assert.equal(toFacts(historical,now,{charter}).children[0].pr?.number,42);
  const comments = ['dispatch','blocked'].map((type,i)=>{
    const at='2026-12-01T09:0'+i+':00Z';
    return {id:i+1,user:{login:'tester'},created_at:at,body:'<!-- approve-exec:event v1 '+JSON.stringify({
      type,ref:rootRef,id:'e'+i,session:'owner-1',at,pr:42,blocker:'tech'})+' -->'};
  });
  const data = record({sources:[{...closed,closed_at:mergedAt}],comments});
  const f=toFacts(data,now,{charter});
  assert.equal(f.children[0].pr,null);
  assert.equal(reconcile(f).due[0]?.target,'build');
});
