import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { upstreamReview } from '../scripts/batch.mjs';
import { reconcile, sessionDecision } from '../scripts/lib/reconcile-rules.mjs';
import { prWatch, readFacts } from '../scripts/reconcile.mjs';

const repo = 'acme/app', ref = repo+'#3', root = repo+'#4';
const sha = n => String(n).repeat(40);
const time = minute => new Date(Date.UTC(2026,0,1,0,minute)).toISOString();

test('两个前置分别合入，签收后中断只续办缺项，改写提交、分支、撤回和重新派发使旧凭据失效',()=>{
  const events = [];
  const add = (type, fields={}) => events.push({type,ref,at:time(events.length),id:String(events.length+1),...fields});
  add('dispatch',{note:'预开工',session:'original'});
  const data = {};
  const gh = ([,path]) => {
    assert.ok(data[path],path);
    return data[path];
  };
  data['repos/'+repo+'/issues/3']={body:'> 子 issue · PR 在 acme/other'};
  const pull = data['repos/acme/other/pulls/30']={
    state:'open', body:'任务 issue：'+ref, head:{sha:sha(3),ref:'work'},base:{ref:'main'}
  };
  const deps = [1,2].map(n=>{
    const dep=repo+'#'+n;
    const path='repos/'+repo+'/issues/'+n;
    data[path]={state:'closed',body:''};
    const body='任务 issue：'+dep;
    data[path+'/timeline?per_page=100&page=1']=[{event:'cross-referenced',source:{issue:{
      body,number:n*10,repository_url:'https://api.github.com/repos/'+repo,pull_request:{merged_at:time(0)}
    }}}];
    data['repos/'+repo+'/pulls/'+n*10]={merged:true,merge_commit_sha:sha(n),body,base:{ref:'main'}};
    return dep;
  });
  const read = (inputs=deps)=>upstreamReview(gh,inputs,events,pull.head.sha,30);
  const notices = minute => {
    const reviews = read().reviews;
    const child = {ref,events,pr:{number:30,draft:true,head:pull.head.sha,commits:[]},
      deps:{reviews,ready:reviews.every(r=>r.ok)}};
    const facts={root,at:time(minute),children:[child]};
    const run=reconcile(facts);
    if (!child.deps.ready) assert.equal(prWatch(run,facts).some(j=>j.role==='owner' && j.expected),false);
    return run.due;
  };
  const first = read(deps.slice(0,1)).head;
  add('upstream_review',{head:first,note:'不用改'});
  const second = read().reviews[1].head;
  assert.notEqual(first,second);
  assert.deepEqual(notices(2).map(d=>d.target),['owner','lead']);
  add('upstream_review',{head:second,note:'不用改'});
  for (const [head,note] of [[first,'2'],[second,'3']]) add('upstream_ack',{head,note});
  assert.equal(read().ok,false);
  assert.deepEqual(notices(5),[]);
  assert.equal(notices(40).length,2);
  const finish=(head,note)=>add('upstream_ack',{head,note,done_head:pull.head.sha,owner:'1',pr:30,pr_repo:'acme/other',branch:'work',base:'main',tested_base:sha(1),checks:'全部 2 项检查跑完且通过（含 skipping）'});
  add('upstream_ack',{head:first,note:'2',done_head:pull.head.sha,owner:'1',pr:30,pr_repo:'acme/other',branch:'work',base:'main'});
  assert.equal(read().ok,false,'缺实测基线和复测证据时不得放行');
  finish(first,'2');
  assert.equal(notices(41).length,1);
  finish(second,'3');
  assert.equal(read().ok,true);
  Object.assign(pull,{state:'closed',merged:true,merged_at:time(60)});
  assert.equal(read().ok,true,'合入后仍可按原提交复核');
  pull.merged=false;
  assert.equal(read().ok,false,'关闭未合入不能通过');
  pull.state='open';
  pull.head.sha=sha(4);
  assert.equal(read().status,'stale');
  assert.ok(notices(42).every(d=>d.key.includes('resume:')));
  pull.head.ref='other';
  assert.equal(read().status,'review');
  pull.head.ref='work';
  pull.head.sha=sha(3);
  data['repos/'+repo+'/pulls/10'].merged=false;
  assert.equal(read().ok,false);
  data['repos/'+repo+'/pulls/10'].merged=true;
  add('dispatch',{note:'预开工',session:'successor'});
  assert.equal(read().status,'review');
});

test('手动暂停或排队不二次续跑，失联单独核实',()=>{
  const job={expected:true,session:'original'};
  const digest={ok:true,session_id:'original',phase:'idle',queued_count:0};
  assert.equal(sessionDecision({...digest,queue_paused:true},job),'busy');
  assert.equal(sessionDecision({...digest,queued_count:1},job),'busy');
  assert.equal(sessionDecision(null,job),'missing');
});

test('#706 SC5：direct 模式独立单预开工后，上游未合不发、合入给执行会话发一次复判提醒且同一 head 不重复', () => {
  const standaloneRef = `${repo}#706`;
  const upstreamRef = `${repo}#700`;
  const charterComment = `批准执行章程：2026-12-26\n\n<!-- approve-exec:charter v1 ${JSON.stringify({
    schema: 'approve-exec/charter@1',
    mode: 'direct',
    lead_session: `local:m3max@${standaloneRef}`,
    acceptor_session: 'local:build',
    conflict: { same_file: 'serial' },
    prereview: 'feature',
    early_start: true,
    max_parallel: 4,
    manual_test: '用户',
    user_words: '批准执行',
    merge: { auto_request: true, bases: ['main'] },
  })} -->`;
  const dispatchEvent = {
    type: 'dispatch',
    ref: standaloneRef,
    pr: null,
    head: null,
    session: 'owner-direct',
    at: time(0),
    id: 'disp-706',
    note: '预开工',
  };
  const comments = [
    { id: 100, user: { login: 'PraiseZhu' }, created_at: time(0), body: charterComment },
    { id: 101, user: { login: 'PraiseZhu' }, created_at: time(0), body: `批准执行派发\n\n<!-- approve-exec:event v1 ${JSON.stringify(dispatchEvent)} -->` },
  ];

  let upstreamMerged = false;
  const prHead = sha(7);
  const upstreamMergeSha = sha(1);

  const gh = Object.assign((args) => {
    const [, path] = args;
    if (path === `repos/${repo}/issues/706`) {
      return {
        number: 706,
        state: 'open',
        title: '直派预开工独立单',
        body: `> 独立 issue · 对应 1 个 PR（PR 指向 main）\n\n## 依赖\n\n等 ${upstreamRef} 合入后再开工\n`,
        labels: [],
        user: { login: 'PraiseZhu' },
      };
    }
    if (path.startsWith(`repos/${repo}/issues/706/sub_issues`)) return [];
    if (path.startsWith(`repos/${repo}/issues/706/comments`)) return comments;
    if (path.startsWith(`repos/${repo}/issues/706/timeline`)) {
      return [{
        event: 'cross-referenced',
        source: {
          issue: {
            number: 7060,
            state: 'open',
            body: `任务 issue：${standaloneRef}`,
            repository_url: `https://api.github.com/repos/${repo}`,
            pull_request: { url: `https://api.github.com/repos/${repo}/pulls/7060` },
          },
        },
      }];
    }
    if (path.startsWith(`repos/${repo}/pulls?state=open`)) {
      const openList = [
        {
          number: 7060,
          state: 'open',
          draft: true,
          body: `任务 issue：${standaloneRef}`,
          user: { login: 'PraiseZhu' },
          head: { sha: prHead, ref: 'fix/706', repo: { full_name: repo } },
          base: { ref: 'main' },
          created_at: time(1),
          updated_at: time(1),
        },
      ];
      if (!upstreamMerged) {
        openList.push({
          number: 7000,
          state: 'open',
          draft: true,
          body: `任务 issue：${upstreamRef}`,
          user: { login: 'PraiseZhu' },
          head: { sha: sha(9), ref: 'feat/700', repo: { full_name: repo } },
          base: { ref: 'main' },
          created_at: time(0),
          updated_at: time(0),
        });
      }
      return openList;
    }
    if (path === `repos/${repo}/pulls/7060`) {
      return {
        number: 7060,
        state: 'open',
        draft: true,
        merged: false,
        body: `任务 issue：${standaloneRef}`,
        user: { login: 'PraiseZhu' },
        head: { sha: prHead, ref: 'fix/706', repo: { full_name: repo } },
        base: { ref: 'main' },
        labels: [],
        created_at: time(1),
        updated_at: time(1),
      };
    }
    if (path.startsWith(`repos/${repo}/pulls/7060/commits`)) {
      return [{ sha: prHead, commit: { author: { date: time(1) }, committer: { date: time(1) } } }];
    }
    if (path.startsWith(`repos/${repo}/pulls/7060/reviews`)) return [];
    if (path.startsWith(`repos/${repo}/issues/7060/timeline`)) return [];
    if (path.startsWith(`repos/${repo}/commits/${prHead}/check-runs`)) return { check_runs: [] };
    if (path === `repos/${repo}/issues/700`) {
      return {
        number: 700,
        state: upstreamMerged ? 'closed' : 'open',
        state_reason: upstreamMerged ? 'completed' : null,
        closed_at: upstreamMerged ? time(2) : null,
        body: '> 独立 issue · 对应 1 个 PR（PR 指向 main）',
        labels: [],
        user: { login: 'PraiseZhu' },
      };
    }
    if (path.startsWith(`repos/${repo}/issues/700/timeline`)) {
      if (!upstreamMerged) return [];
      return [{
        event: 'cross-referenced',
        source: {
          issue: {
            number: 7000,
            body: `任务 issue：${upstreamRef}`,
            repository_url: `https://api.github.com/repos/${repo}`,
            pull_request: { merged_at: time(2) },
          },
        },
      }];
    }
    if (path === `repos/${repo}/pulls/7000`) {
      return {
        number: 7000,
        state: upstreamMerged ? 'closed' : 'open',
        merged: upstreamMerged,
        merge_commit_sha: upstreamMerged ? upstreamMergeSha : null,
        body: `任务 issue：${upstreamRef}`,
        head: { sha: sha(9), ref: 'feat/700' },
        base: { ref: 'main' },
      };
    }
    throw new Error(`unexpected gh path: ${path}`);
  }, { owner: 'acme', __login: 'PraiseZhu' });

  // 1) 上游未合入：不发复判提醒
  const pendingFacts = readFacts({ gh, rootRef: standaloneRef, now: time(5) });
  assert.deepEqual(pendingFacts.children[0].deps.pending, [upstreamRef]);
  assert.deepEqual(pendingFacts.children[0].deps.reviews, []);
  const pendingRun = reconcile(pendingFacts);
  assert.deepEqual(pendingRun.due, [], '上游未合入时不得发复判提醒');

  // 2) 上游 PR 合入：给执行会话（owner）发一次复判提醒
  upstreamMerged = true;
  const mergedFacts = readFacts({ gh, rootRef: standaloneRef, now: time(10) });
  assert.equal(mergedFacts.children[0].deps.pending.length, 0);
  assert.equal(mergedFacts.children[0].deps.reviews.length, 1);
  const reviewHead = mergedFacts.children[0].deps.reviews[0].head;
  assert.match(reviewHead, /^[a-f0-9]{40}$/);

  const firstRun = reconcile(mergedFacts);
  assert.equal(firstRun.due.length, 1);
  assert.equal(firstRun.due[0].action, 'wake_owner');
  assert.equal(firstRun.due[0].target, 'owner');
  assert.equal(firstRun.due[0].key, `${standaloneRef}|wake_owner|draft:review:${reviewHead}`);
  assert.ok(firstRun.due[0].reason.includes('上游已合入'));
  assert.ok(firstRun.due[0].reason.includes(reviewHead));

  // 3) 同一 head 不重复：跨轮 key 一致、同轮重复 reviews 条目去重、且接入 reconcile-tick.py 25 小时后仍只发一次（失败保留重试）
  const laterFacts = readFacts({ gh, rootRef: standaloneRef, now: time(20) });
  const laterRun = reconcile(laterFacts);
  assert.equal(laterRun.due.length, 1);
  assert.equal(laterRun.due[0].key, firstRun.due[0].key, '同一 head 跨轮复判提醒 key 必须一致供门铃去重');

  const dupFacts = structuredClone(mergedFacts);
  dupFacts.children[0].deps.reviews.push(structuredClone(dupFacts.children[0].deps.reviews[0]));
  const dupRun = reconcile(dupFacts);
  assert.equal(dupRun.due.length, 1, '同一 head 即使重复出现在 reviews 中也只提醒一次');

  const tickDir = mkdtempSync(join(tmpdir(), 'approve-exec-sc5-tick-'));
  try {
    const tickScript = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'reconcile-tick.py');
    const payload = {
      runs: [{
        root: standaloneRef,
        mode: 'direct',
        lead_session: 'owner-direct',
        acceptor_session: 'build-sess',
        children: [{ ref: standaloneRef, session: 'owner-direct' }],
        due: firstRun.due,
      }],
    };
    const py = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("rt", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
payload = json.loads(sys.argv[2])
state_dir = Path(sys.argv[3])
sent = []
fail_once = {"remaining": 1}
class FakeClient:
    def call(self, method, params):
        if method == "sessions.dispatch":
            if fail_once["remaining"] > 0:
                fail_once["remaining"] -= 1
                raise RuntimeError("transient network error")
            sent.append((params.get("sessionId"), params.get("message")))
            return {"ok": True, "wake_kind": "queued"}
        raise AssertionError(f"unexpected rpc: {method}")
counts = []
for ts in [1000.0, 1060.0, 1120.0, 1000.0 + 25 * 3600]:
    before = len(sent)
    mod.run_once(client=FakeClient(), mode="ring", reconcile=lambda: payload, directory=state_dir, now=ts)
    counts.append(len(sent) - before)
print(json.dumps({"counts": counts, "total": len(sent)}))
`;
    const out = execFileSync('python3', ['-B', '-c', py, tickScript, JSON.stringify(payload), tickDir], {
      encoding: 'utf8',
      env: { ...process.env, HOME: tickDir, APPROVE_EXEC_SELF_DEVICE: 'dev-self' },
    });
    const tickRes = JSON.parse(out);
    assert.deepEqual(tickRes.counts, [0, 1, 0, 0], '首轮临时失败应重试，送达后 1 分钟与 25 小时均不得重复提醒');
    assert.equal(tickRes.total, 1);
  } finally {
    rmSync(tickDir, { recursive: true, force: true });
  }

  // 执行会话完成复判与完工登记后不再提醒
  const reviewEvt = { type: 'upstream_review', ref: standaloneRef, head: reviewHead, note: '不用改：无接口冲突', at: time(21), id: 'rev-1' };
  const ackRecv = { type: 'upstream_ack', ref: standaloneRef, head: reviewHead, note: 'rev-1', session: 'owner-direct', at: time(22), id: 'ack-1' };
  const ackDone = {
    type: 'upstream_ack',
    ref: standaloneRef,
    head: reviewHead,
    note: 'rev-1',
    done_head: prHead,
    owner: 'disp-706',
    pr: 7060,
    pr_repo: repo,
    branch: 'fix/706',
    base: 'main',
    tested_base: upstreamMergeSha,
    checks: '全部 2 项检查跑完且通过',
    at: time(23),
    id: 'ack-2',
  };
  comments.push(
    { id: 102, user: { login: 'PraiseZhu' }, created_at: time(21), body: `<!-- approve-exec:event v1 ${JSON.stringify(reviewEvt)} -->` },
    { id: 103, user: { login: 'PraiseZhu' }, created_at: time(22), body: `<!-- approve-exec:event v1 ${JSON.stringify(ackRecv)} -->` },
    { id: 104, user: { login: 'PraiseZhu' }, created_at: time(23), body: `<!-- approve-exec:event v1 ${JSON.stringify(ackDone)} -->` },
  );
  const doneFacts = readFacts({ gh, rootRef: standaloneRef, now: time(25) });
  assert.equal(doneFacts.children[0].deps.ready, true);
  assert.deepEqual(reconcile(doneFacts).due, []);
});

import { externalRecovery } from '../scripts/reconcile.mjs';

test('关闭未合先核替代提交、分支与同名检查，缺证据交复判，失败继续等', () => {
  const pr = {repo,base:'main',head:sha(1),number:5};
  const external = {repo,base:'main',fix:7,replacement:8,checks:['devices','summary'],owner:'dispatch'};
  const wait = {pr:5,head:pr.head,at:time(1),external};
  const original = {number:7,base:{repo:{full_name:repo},ref:'main'},state:'closed',merged_at:null};
  const replacement = {...original,number:8,merged_at:time(2),merge_commit_sha:sha(2)};
  const relation = {status:'behind',merge_base_commit:{sha:sha(2)}};
  const runs = external.checks.map(name=>({name,status:'completed',head_sha:sha(2),conclusion:'success',completed_at:time(3)}));
  const gh = ([method,path]) => {
    assert.equal(method,'api');
    assert.ok(path.startsWith('repos/'+repo+'/'));
    return path.endsWith('/7') ? original : path.endsWith('/8') ? replacement : relation;
  };
  const state = () => externalRecovery(gh,wait,pr,()=>({total_count:2,check_runs:runs})).state;
  assert.equal(state(),'resolved');
  runs[0].conclusion='failure';
  assert.equal(state(),'waiting');
  runs[0].head_sha=sha(3);
  assert.equal(state(),'unknown');
  runs[0].head_sha=sha(2);
  relation.status='diverged';
  assert.equal(state(),'unknown');
  delete external.replacement;
  assert.equal(state(),'unknown');
  original.state='open';
  assert.equal(state(),'waiting');
});
