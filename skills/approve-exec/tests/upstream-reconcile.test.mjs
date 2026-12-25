import test from 'node:test';
import assert from 'node:assert/strict';
import { upstreamReview } from '../scripts/batch.mjs';
import { reconcile, sessionDecision } from '../scripts/lib/reconcile-rules.mjs';
import { prWatch } from '../scripts/reconcile.mjs';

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
