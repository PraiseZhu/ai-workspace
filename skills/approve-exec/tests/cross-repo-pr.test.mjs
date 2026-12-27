import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHeader, splitSections } from '../scripts/lib/issue.mjs';
import { batchStatus, childStatus, selectEarlyUpstreams, selectOpenTaskPrs } from '../scripts/batch.mjs';
import { LOGIN, REPO, childBody, commentsKey, ghFrom, openPullsKey, parentFixture } from './fixtures/issues/build.mjs';

const ref = REPO + '#11';
const target = 'team/product';
const fork = 'author/product';
const body = childBody().replace('PR 指向 main', 'PR 在 team/product，从 author/product 提，指向 main');
const key = openPullsKey().replace(REPO, target);
function setup() {
  const fixture = parentFixture();
  const issue = fixture['api repos/' + REPO + '/issues/11'];
  issue.body = body;
  const pull = { number: 8, state: 'open', draft: true, user: { login: LOGIN }, body: '任务 issue：' + ref,
    head: { sha: 'a'.repeat(40), ref: 'work', repo: { full_name: fork } }, base: { ref: 'main' } };
  fixture[key] = [pull];
  const calls = [];
  const gh = Object.assign(args => {
    calls.push(args[1]);
    return ghFrom(fixture)(args);
  }, { __login: LOGIN });
  const args = { gh, ref, issue, login: LOGIN, openPrsFor: repo => selectOpenTaskPrs(gh, repo) };
  return { pull, fixture, gh, calls, issue, status: () => childStatus(args),
    early: item => selectEarlyUpstreams({ ...args, item }) };
}

test('SC1 首行区分 PR 仓和来源仓，后文与错误声明无效', () => {
  const parse = text => parseHeader(splitSections(text), REPO);
  assert.deepEqual(parse(body), { parent: REPO+'#10', group:'A', base_ref:null, exec_kind:null,
    pr_repo:target, source_repo:fork });
  for (const text of [childBody(), body.replace(target, 'invalid'), '> 独立 issue\n'+body]) {
    assert.equal(parse(text).pr_repo, null);
    assert.equal(parse(text).source_repo, null);
  }
});

test('SC2 只接收可信来源、作者与唯一任务行，未声明不读外仓', () => {
  const { status, pull, calls, issue } = setup();
  assert.deepEqual(status().prs?.map(p => [p.number,p.draft]), [[8,true]]);
  for (const patch of [{ user:{login:'other'} }, { head:{repo:{full_name:'other/fork'}} },
    { body:'任务 issue：'+REPO+'#12' }, {body:pull.body+'\n任务 issue：'+REPO+'#12'}]) {
    const saved = {...pull};
    Object.assign(pull, patch);
    assert.equal(status().prs?.length ?? 0, 0);
    Object.assign(pull, saved);
  }
  issue.body = body.replace('从 author/product 提，','');
  assert.equal(status().prs?.length ?? 0, 0);
  pull.head.repo.full_name = target;
  assert.equal(status().prs.length, 1);
  calls.length = 0;
  issue.body = childBody();
  status();
  assert.ok(!calls.some(path => path.includes(target)));
});

test('SC3 预开工只认指定来源的唯一上游', () => {
  const { early, pull, issue } = setup();
  const item = { ref: REPO+'#12', waiting_on:[ref] };
  assert.equal(early(item)?.[0].pr, 8);
  pull.head.repo.full_name = REPO;
  assert.equal(early(item), null);
  assert.match(item.reason, /PR 来源不明或不同仓/);
  issue.body = childBody();
  assert.equal(early(item), null);
  assert.match(item.reason, /没有开放 PR/);
});

test('SC4 正文、文件和撞车检查使用同一目标仓', async () => {
  const { checkPr } = await import('../scripts/check-pr.mjs');
  for (const repo of [target, REPO]) {
    const { fixture, pull, calls, gh, issue } = setup();
    if (repo === REPO) issue.body = childBody();
    const path = 'repos/'+repo+'/pulls/8';
    const extra = 'outside.ts';
    pull.body += '\n## 范围对照\n\n- `outside.ts`：解释范围变化\n\n## 风险与回滚\n\n无';
    fixture['api '+path] = pull;
    fixture['api '+path+'/files?per_page=100&page=1'] = [{ filename:extra }];
    checkPr({gh, ref, pr:8, checks:()=>({status:0,stdout:'[]'}),
      bodyCheck: pr => ({ok:pr === repo+'#8'})});
    assert.ok(calls.includes(path));
    assert.ok(calls.includes(openPullsKey().replace(REPO,repo).slice(4)), calls.join(','));
  }
});

test('SC6 对账核实上游来源，即使提交未变也不能换 fork', async () => {
  const { readFacts } = await import('../scripts/reconcile.mjs');
  const { fixture, gh, pull } = setup();
  const rootRef = REPO+'#10';
  const child = REPO+'#12';
  fixture['api repos/'+REPO+'/issues/12'].body = childBody({deps:'#11 先合'});
  for (const n of [11,12,13,14]) fixture['api repos/'+REPO+'/issues/'+n+'/timeline?per_page=100&page=1'] = [];
  const event = {type:'dispatch', ref:child, session:'owner', note:'预开工', drafts:[]};
  fixture[commentsKey(12)] = [{id:1,user:{login:LOGIN},created_at:'2030-01-01T00:00:00Z',
    body:'<!-- approve-exec:event v1 '+JSON.stringify(event)+' -->'}];
  const pending = () => readFacts({gh,rootRef,now:"2030-01-01T01:00:00Z",online:{login:LOGIN,ownerOnly:true, charter:{early_start:true, conflict:{same_file:'serial'}}}})
    .children.find(c=>c.ref===child).deps;
  assert.equal(pending().updates[0].pr,8);
  pull.head.repo.full_name = REPO;
  assert.match(pending().problems.join(), /草稿来源或分支变化，请核实/);
});

test('大型上游翻过第十页，派单排除时不读外仓', () => {
  const {fixture, gh, calls, pull, issue} = setup();
  fixture['api repos/'+REPO+'/issues/10/sub_issues?per_page=100'] = [issue];
  const args = {gh, issueRef:REPO+'#10'};
  assert.equal(batchStatus({...args,allowPullRepo:()=>false}).items[0].state,'repo_excluded');
  assert.ok(!calls.some(path=>path.includes(target)));
  for (let i=1;i<=10;i++) fixture[openPullsKey(i).replace(REPO,target)] = Array(100).fill({body:''});
  fixture[openPullsKey(11).replace(REPO,target)] = [pull];
  assert.equal(batchStatus(args).items[0].prs[0].number,8);
});

test('在线对账只为外部 PR 读取建立独立额度，不能改派已配置但不可用的安装', async () => {
  const { searchReader } = await import('../scripts/reconcile.mjs');
  const calls = [];
  const options = {
    installationOwner: 'acme', installationOwners: ['acme','second'],
    budgets: new Map([['acme',{gh:()=> 'local'}]]), failures:new Map([['second','安装不可用']]),
    externalBudget: owner => ({gh: args => {calls.push(args); return owner;}}),
  };
  const read = searchReader(options);
  assert.equal(read(['api','repos/acme/app/issues/11']), 'local');
  assert.equal(read(['api','repos/team/product/pulls?state=open']), 'team');
  assert.equal(read(['api','repos/team/product/pulls/8']), 'team');
  assert.throws(()=>read(['api','repos/second/app/pulls/8']), /安装不可用/);
  assert.throws(()=>read(['api','repos/team/product/issues/8']), /未配置/);
  assert.throws(()=>read(['api','repos/team/product/pulls/8','-X','PATCH']), /未配置/);
  assert.equal(calls.length,2);
});

test('外仓复查允许读提交与分支差异，拒绝非 PR 接口和写入', async () => {
  const { isPullRead } = await import('../scripts/lib/github.mjs');
  const sha = 'a'.repeat(40);
  const read = (path,...rest) => isPullRead(['api','repos/team/product/'+path,...rest]);
  assert.ok(read('commits/'+sha));
  assert.ok(read('compare/release%2Fv2...'+sha));
  assert.ok(read('compare/'+sha+'...'+sha));
  assert.ok(read('pulls/8/files?per_page=100&page=1'));
  assert.equal(read('commits/'+sha+'/comments'),false);
  assert.equal(read('compare/main...'+sha,'--method','POST'),false);
  assert.equal(read('issues/11'),false);
});
