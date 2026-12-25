import test, {after} from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import { selectCandidates } from '../scripts/dispatch.mjs';

const ref = 'PraiseZhu/example#7';
const item = {ref, title:'[总] 样本', state:'OPEN', author:'other', priority:'P1'};
const options = {readCharter:()=>({charter:null}), readBatchStatus:()=>({items:[{state:'ready'}]})};

test('非本人开单仅在核实来源及当次授权后入队', () => {
  const select = (overrides, verifySource) =>
    selectCandidates([{...item,...overrides}], {...options,verifySource}).candidates.length;
  assert.equal(select({},()=>true),1);
  assert.equal(select({},()=>false),0);
  assert.equal(select({labels:['hold']},()=>true),0);
  assert.equal(select({assignees:['other']},()=>true),0);
  assert.equal(select({parent:'parent'},()=>true),0);
});

import {handoff} from '../scripts/lib/board-handoff.mjs';
import {syncBoardIssue} from '../scripts/board-sync.mjs';

function fixture(overrides = {}) {
  const comments = [];
  const row = {...item, labels:[], assignees:[], body:'', author:'PraiseZhu',
    createdAt:'2026-01-01T00:00:00Z', ...overrides};
  const gh = args => {
    if (args[1] !== '-X') return [...comments];
    const comment = {id:comments.length+1, user:{login:'PraiseBuild[bot]'},
      body:args.at(-1).slice(5),created_at:new Date().toISOString()};
    comments.push(comment);
    return comment;
  };
  gh.__login = 'PraiseZhu';
  const stateDir=mkdtempSync(join(tmpdir(),'handoff-'));
  after(()=>rmSync(stateDir,{recursive:true,force:true}));
  const deps = {stateDir,ghForOwner:()=>gh, sync:()=>row, charter:()=>({ok:true,charter:null}),
    plan:()=>({toDispatch:[{ref,target:'BUILD',message:'批准执行 '+ref}]})};
  return {row,comments,run:(opts={})=>handoff(ref,{...deps,...opts})};
}

test('夜间立即交接，未知后只对账，定时扫描共享记录，章程才代表接手', () => {
  const {run}=fixture();
  assert.equal(run({now:Date.parse('2026-02-01T01:00:00+08:00')}).message,'批准执行 '+ref);
  assert.equal(run({scheduled:true}).status,'pending');
  assert.equal(run({receipt:'unknown'}).status,'unknown');
  assert.match(run().message,/仅核实/);
  run({receipt:"unknown"});
  assert.equal(run().message,undefined);
  assert.equal(run({receipt:'delivered'}).status,'delivered');
  assert.equal(run().status,'delivered');
  assert.match(run({now:Date.now()+90000000}).message,/禁止重复派单/);
  assert.equal(run({charter:()=>({ok:true,charter:{}})}).status,'accepted');
});

test('并发写入均回读，后写者不投递',()=>{
  const {run,comments}=fixture();
  const push=comments.push.bind(comments);
  comments.push = entry => push({...entry,id:77},entry);
  assert.equal(run().status,'pending');
});

test('非本人来源只认本人最新明确授权，正文再改即失效',()=>{
  const {run,comments,row}=fixture({author:'bot'});
  const approval={user:{login:'wrong'},body:'批准执行 '+ref,created_at:'2026-01-02T00:00:00Z'};
  comments.push(approval);
  assert.equal(run().status,'registered');
  approval.user.login='PraiseZhu';
  row.lastEditedAt='2026-01-03T00:00:00Z';
  assert.equal(run().status,'registered');
  approval.created_at='2026-01-04T00:00:00Z';
  assert.equal(run().status,'send');
});

test('子单、关闭、挂起和他人指派只登记，看板回读失败不触发投递',()=>{
  for(const data of [{parent:'parent'},{state:'CLOSED'},{labels:['hold']},{assignees:['other']}]) {
    const {run,comments}=fixture(data);
    assert.equal(run().status,'registered');
    assert.equal(comments.length,0);
    assert.throws(()=>run({sync(){throw Error('回读失败')}}),/回读失败/);
  }
});

test('单项写入后回读层级及优先级，父单未关保留，关闭后回读归档',()=>{
  const fields=['Kind','优先级'].map((name,i)=>({name,id:name,options:[{id:'value',name:i?'P2':'子issue'}]}));
  const issue={url:'https://github.com/PraiseZhu/example/issues/7',id:'i',state:'OPEN',body:'',
    parent:{url:'parent',state:'OPEN'},labels:{totalCount:0,nodes:[]},assignees:{totalCount:0,nodes:[]},
    projectItems:{pageInfo:{hasNextPage:false},nodes:[]}};
  const row={id:'row',project:{id:'board'},isArchived:false};
  const client={
    graphql(q){return q.includes('projectV2(')?{user:{projectV2:{id:'board',fields:{nodes:fields}}}}:{repository:{issue}}},
    graphqlInput(q,v){
      if(q.includes('addProject'))issue.projectItems.nodes.push(row);
      else if(v.f==='Kind')row.kind={name:'子issue'};
      else row.priority={name:'P2'};
    },
    gh(){row.isArchived=true}
  };
  const sync=()=>syncBoardIssue({repo:'PraiseZhu/example',number:7},client);
  assert.equal(sync().kind,'子issue');
  issue.state='CLOSED';
  assert.equal(sync().archived,false);
  issue.parent.state='CLOSED';
  assert.equal(sync().archived,true);
  assert.equal(sync().archived,true);
});

test('即时与恢复沿用 BUILD，迟到的重复登记不掩盖未知回执',()=>{
  const {run,comments}=fixture({title:'独立任务'});
  const plan=()=>({toDispatch:[{ref,target:'BUILD',message:'开工'}]});
  const first=run({plan});
  run({receipt:'unknown'});
  comments.push({...comments[0],id:3});
  const retry=run({plan});
  assert.deepEqual([first.target,retry.status,retry.target],
    ['BUILD','reconcile','BUILD']);
  assert.equal(run({plan}).message,undefined);
});

test('来源读取故障只拦当前单，挂起或已指派的条目不查询来源', () => {
  const calls = [];
  const rows = [item, {...item,ref:'PraiseZhu/example#8',labels:['hold']},
    {...item,ref:'PraiseZhu/example#9',assignees:['other']},
    {...item,ref:'PraiseZhu/example#10',author:'PraiseZhu'}];
  const result = selectCandidates(rows, {...options,verifySource: row => {
    calls.push(row.ref);
    throw new Error('读取评论失败');
  }});
  assert.deepEqual(calls,[ref]);
  assert.deepEqual(result.excluded.map(x => x.reason),['source_check_failed','hold_label','assigned_to_others']);
  assert.deepEqual(result.candidates.map(x => x.ref),['PraiseZhu/example#10']);
});

test('本人撤回带尾换行或仓名大小写变化均使旧授权失效',()=>{
  for (const suffix of [ref+'\n',ref.toUpperCase()]) {
    const {run,comments} = fixture({author:'bot'});
    const decision={user:{login:'PraiseZhu'},created_at:'2026-02-01T00:00:00Z'};
    comments.push({...decision,body:'批准执行 '+ref},{...decision,body:'撤回批准执行 '+suffix});
    assert.equal(run().status,'registered');
  }
});

test('前次已投递不能代替新一轮对账的未知结果',()=>{
  const {run}=fixture();
  run();
  run({receipt:'delivered'});
  assert.equal(run({now:Date.now()+25*3600000}).status,'reconcile');
  assert.equal(run({receipt:'unknown'}).status,'unknown');
  assert.equal(run().status,'pending');
  assert.equal(run({receipt:'delivered'}).status,'delivered');
});

test('抢占期间原会话手工接管，定时和即时入口重启后均不再派单',()=>{
  const {run,comments}=fixture({title:'独立任务'});
  let reads=0;
  assert.equal(run({charter:()=>({ok:true,charter:++reads===2?{}:null})}).status,'accepted');
  comments.push({id:2,user:{login:'PraiseZhu'},body:'<!-- approve-exec:event v1 '+JSON.stringify({
    type:'dispatch',ref,session:'original'
  })+' -->'});
  for (const scheduled of [true,false]) {
    assert.equal(run({scheduled,now:Date.now()+90000000}).status,'accepted');
  }
  assert.equal(comments.length,2);
});

test('独立单拒绝非 BUILD 收件人的投递计划，不抢占',()=>{
  const {run,comments}=fixture({title:'独立任务'});
  assert.throws(()=>run({plan:()=>({toDispatch:[{ref,target:'other',message:'开工'}]})}),/收件人/);
  assert.equal(comments.length,0);
});

test('即时派单遇到计划缺目标不占位，修复后重新核实 hold 和授权',()=>{
  const {run,comments,row}=fixture({title:'独立任务'});
  const plan=()=>({toDispatch:[{ref,target:'BUILD',message:'开工'}]});
  assert.throws(()=>run({plan:()=>({toDispatch:[{ref,message:'开工'}]})}),/收件人/);
  row.labels=['hold'];
  assert.equal(run({plan}).message,undefined);
  assert.equal(comments.length,0);
  row.labels=[];
  assert.equal(run({plan}).status,'send');
  assert.equal(run({plan,scheduled:true}).status,'pending');
});

test('历史手工派发和撤回按同一仓名识别，不因字母大小写重复接手',()=>{
  const {run,comments}=fixture();
  const add=body=>comments.push({id:comments.length+1,user:{login:'PraiseZhu'},body});
  add('批准执行派发：2026-12-24 '+ref.toUpperCase()+' → 会话 owner');
  assert.equal(run().status,'accepted');
  add('批准执行撤回：2026-12-25 '+ref.toLowerCase()+'：已撤回');
  assert.equal(run().status,'send');
});

test('跨机明确失败的补投必须复查原认领、暂停及接管状态，不重新占位',()=>{
  const {run,row,comments}=fixture({title:'独立任务'});
  const retry=()=>run({scheduled:true,recheck:true});
  assert.equal(retry().status,'pending');
  assert.equal(run().status,'send');
  row.labels=['hold'];
  assert.equal(retry().status,'registered');
  row.labels=[];
  assert.equal(retry().status,'verified');
  assert.equal(comments.length,1);
  run({receipt:'unknown'});
  assert.equal(retry().status,'pending');
  assert.equal(run().status,'reconcile');
  assert.equal(retry().status,'verify_reconcile');
  assert.equal(run({scheduled:true,recheck:true,charter:()=>({ok:true,charter:{}})}).status,'accepted');
  run({receipt:'delivered'});
  assert.equal(retry().status,'delivered');
});

test('明确失败只重发原文一次，重发后按最新回执决定是否对账', () => {
  const {run,comments}=fixture();
  const first=run();
  assert.equal(run({receipt:'failed'}).status,'failed');
  const retry=run({scheduled:true});
  assert.equal(retry.status,'send');
  assert.equal(retry.message,first.message);
  assert.equal(retry.target,first.target);
  assert.equal(run().status,'pending');
  assert.equal(run({scheduled:true,recheck:true}).status,'verified');
  run({receipt:'failed'});
  assert.equal(run().message,first.message);
  run({receipt:'unknown'});
  assert.match(run().message,/仅核实/);
  run({receipt:'failed'});
  assert.equal(run().status,'pending');
  run({receipt:'delivered'});
  assert.equal(run().status,'delivered');
  assert.ok(comments.every(c=>!c.body.includes(first.message)));
});

test('定时重发沿用首轮原文和收件人，不采纳新计划里的提醒', () => {
  const {run,comments}=fixture();
  const dispatch={message:'开工\n原提醒  ',destination:'original',reminders:['原提醒']};
  assert.equal(run({scheduled:true,dispatch}).status,'send');
  run({receipt:'failed'});
  assert.throws(()=>run({scheduled:true,dispatch:{...dispatch,destination:'changed'}}),/对象/);
  const retry=run({scheduled:true,dispatch:{...dispatch,message:'新计划'}});
  assert.equal(retry.message,dispatch.message);
  assert.equal(retry.replay,true);
  run({receipt:'delivered'});
  comments.push({...comments.at(-2),id:99});
  assert.equal(run().status,'delivered');
});

test('#675 SC9：无回执「待投递」超过 16 分钟转 BUILD 请接管（只核实），不重发原开工消息；挂 hold 或撤权后不发', () => {
  const t0 = Date.parse('2026-12-26T01:00:00Z');
  const { run, comments, row } = fixture({ title: '独立任务' });
  const first = run({ scheduled: true, now: t0 });
  assert.equal(first.status, 'send');
  assert.equal(first.target, 'BUILD');
  comments[0].created_at = new Date(t0).toISOString();

  // 15 分钟内仍等待，不重复派单
  assert.equal(run({ scheduled: true, now: t0 + 15 * 60_000 }).status, 'pending');

  // 挂 hold 后即使超过 16 分钟也不发
  row.labels = ['hold'];
  assert.equal(run({ scheduled: true, now: t0 + 16 * 60_000 }).status, 'registered');
  row.labels = [];

  // 撤权后也不发
  row.body = '## 授权单\n{"entries":[],"revoked":true}';
  assert.equal(run({ scheduled: true, now: t0 + 16 * 60_000 }).status, 'registered');
  row.body = '';

  // 超过 16 分钟宽限后的第一个有效派单轮转为向 BUILD 发「请接管（只核实）」，不重发原开工消息
  const r1 = run({ scheduled: true, now: t0 + 16 * 60_000 });
  assert.equal(r1.status, 'reconcile');
  assert.equal(r1.target, 'BUILD');
  assert.match(r1.message, /^请接管 .*仅核实原投递、授权与归属，禁止重复派单/);
  assert.doesNotMatch(r1.message, /^批准执行 /);
  comments.at(-1).created_at = new Date(t0 + 16 * 60_000).toISOString();

  // 仍查不到收件记录时最多再提醒至 3 次，第 4 次保留可见「看板交接 · 送达待核」待办并停止提醒（不静默结束）
  const r2 = run({ scheduled: true, now: t0 + 32 * 60_000 });
  assert.equal(r2.status, 'reconcile');
  comments.at(-1).created_at = new Date(t0 + 32 * 60_000).toISOString();
  const r3 = run({ scheduled: true, now: t0 + 48 * 60_000 });
  assert.equal(r3.status, 'reconcile');
  comments.at(-1).created_at = new Date(t0 + 48 * 60_000).toISOString();

  const todo1 = run({ scheduled: true, now: t0 + 64 * 60_000 });
  assert.equal(todo1.status, 'todo');
  assert.equal(todo1.todo, true);
  assert.equal(todo1.message, undefined);
  assert.equal(comments.at(-1).body, '看板交接 · 送达待核');
  const countAfterTodo = comments.length;
  // 后续轮次维持可见待办，不再重复刷评论也不再重发
  const todo2 = run({ scheduled: true, now: t0 + 80 * 60_000 });
  assert.equal(todo2.status, 'todo');
  assert.equal(comments.length, countAfterTodo);
});

test('#675 SC9 回放：占位后崩溃、回执丢失、重启迟到回执、人工与自动同时接单、撤权与改派均同一轮只起一个执行方且撤权零派单', () => {
  const t0 = Date.parse('2026-12-26T02:00:00Z');
  // 1) 占位后崩溃 + 收件后回执丢失 + 重启后迟到回执：绝不重发原开工消息
  const c1 = fixture({ title: '回放-回执丢失与迟到' });
  assert.equal(c1.run({ scheduled: true, now: t0 }).status, 'send');
  c1.comments[0].created_at = new Date(t0).toISOString();
  assert.equal(c1.run({ receipt: 'unknown' }).status, 'unknown');
  // 进程重启后，迟到的重复「待投递」评论不能掩盖未知回执或重新触发 send
  c1.comments.push({ ...c1.comments[0], id: 99 });
  const afterCrash = c1.run({ scheduled: true, now: t0 + 60_000 });
  assert.equal(afterCrash.status, 'reconcile');
  assert.match(afterCrash.message, /^请接管 /);
  // 迟到 delivered 回执落盘后本轮不再重复发
  assert.equal(c1.run({ receipt: 'delivered' }).status, 'delivered');
  assert.equal(c1.run({ scheduled: true, now: t0 + 2 * 60_000 }).status, 'delivered');

  // 2) 人工与自动同时接单：人工先落盘 dispatch 事件或章程后，自动派单立即停止（零派单）
  const c2 = fixture({ title: '回放-人工与自动同时接单' });
  c2.comments.push({
    id: 1,
    user: { login: 'PraiseZhu' },
    created_at: new Date(t0).toISOString(),
    body: `批准执行派发：2026-12-26 ${ref} → 会话 manual-owner`,
  });
  const autoRes = c2.run({ scheduled: true, now: t0 + 1000 });
  assert.equal(autoRes.status, 'accepted');
  assert.equal(autoRes.message, undefined);
  assert.equal(c2.comments.length, 1);

  // 3) 撤权零派单；明确失败后改派目标不符拒绝重投
  const c3 = fixture({ title: '回放-撤权与改派', body: '## 授权单\n{"entries":[],"revoked":true}' });
  assert.equal(c3.run({ scheduled: true, now: t0 }).status, 'registered');
  assert.equal(c3.comments.length, 0);

  const c4 = fixture({ title: '回放-改派目标校验' });
  const dispatch = { message: '批准执行 ' + ref, destination: 'dest-a', reminders: [] };
  assert.equal(c4.run({ scheduled: true, now: t0, dispatch }).status, 'send');
  assert.equal(c4.run({ receipt: 'failed' }).status, 'failed');
  assert.throws(() => c4.run({ scheduled: true, now: t0 + 60_000, dispatch: { ...dispatch, destination: 'dest-b' } }), /原投递对象/);
});

test('#675 SC9：已送达未接手跨日核实不会降为待核', () => {
  const { run, comments } = fixture();
  run();
  run({receipt:'delivered'});
  for (let day = 1; day <= 5; day++) {
    assert.equal(run({ now:Date.now() + day * 25 * 3600000 }).status, 'reconcile');
    run({receipt:'delivered'});
  }
  assert.ok(!comments.some(c => c.body.includes('送达待核')));
});
