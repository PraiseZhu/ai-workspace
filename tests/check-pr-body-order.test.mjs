import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {resolve,delimiter} from 'node:path';
import {spawnSync} from 'node:child_process';

mkdirSync('_tmp',{recursive:true});
const dir=resolve(mkdtempSync('_tmp/ordering-'));
after(()=>rmSync(dir,{recursive:true}));
const ref='example-org/demo#1';
const source='templates/examples/price-issue.md';
const original=readFileSync(source,'utf8');
const dep='example-org/lib#9';
const task=original.replace('无，随时可开工',dep+' 先合');
const upstream={body:'> 独立 issue（PR 指向 release/1）',state:'OPEN'};
const pr={number:23,state:'OPEN',body:'任务 issue：'+dep,baseRefName:'release/1',headRefOid:'a'.repeat(40)};
const save=(name,text)=>{const file=dir+'/'+name;writeFileSync(file,text);return file;};
const template=save('template','## 仓库专用\n\n人工说明不动');
const mock=save('gh',`#!/usr/bin/env node
const [kind,action,num]=process.argv.slice(2);
const {task,upstream,pr,extra,current,history=[]}=JSON.parse(process.env.FIXTURE);
const event=p=>({source:{issue:{...p,pull_request:{url:"pull"},repository_url:'https://api.github.com/repos/example-org/lib'}}});
if(kind==='api' && action==='graphql'){
  const createdAt='2030-01-01T00:00:00Z';
  const nodes=history.map((diff,i)=>({diff,editedAt:'2030-01-0'+(i+1)+'T00:00:00Z'})).reverse();
  console.log(JSON.stringify({data:{repository:{pullRequest:current,issue:{body:task,createdAt,lastEditedAt:nodes[0]?.editedAt??null,
    userContentEdits:{nodes,totalCount:nodes.length}}}}}));
}
else if(kind==='issue') console.log(JSON.stringify(num==='1'?{body:task}:upstream));
else if(kind==='api' && action.includes('lib/issues/9/timeline')) console.log(JSON.stringify([pr?[event(pr)]:[],extra?[event(extra)]:[]]));
else if(kind==='pr' && num==='77') {
  const fields=process.argv.at(-1).split(',');
  console.log(JSON.stringify(Object.fromEntries(fields.map(field=>[field,current[field]]))));
}
else if(kind==='pr') {
  const pull=Number(num)===pr.number?pr:extra;
  const fields=process.argv.at(-1).split(',');
  console.log(JSON.stringify(Object.fromEntries(fields.map(field=>[field,pull[field]]))));
}
else process.exit(2);
`);
import {chmodSync} from 'node:fs';
chmodSync(mock,0o700);
function run(args,options={},error=null){
  const res=spawnSync('python3',['scripts/gates/pr-body.py',...args],{encoding:'utf8',
    env:{...process.env,HOME:dir,PATH:dir+delimiter+process.env.PATH,FIXTURE:JSON.stringify({task,upstream,pr,...options})}});
  assert.ifError(res.error);
  assert.equal(res.status,error?1:0,res.stderr+res.stdout);
  if(error) assert.match(res.stderr,error);
  return res.stdout;
}
const check=(body,options,error,stage='open')=>run(['check','--stage',stage,save('input',body),ref],options,error);
const make=['make',ref,'--repo-template',template];
const passed=body=>body.replace('待验证 | —','通过 | `node test` → exit 0');

test('独立单与示例往返，原文或交接被改时拒绝',()=>{
  const result=run(['make',ref,'--issue-file',source]);
  assert.equal(result,readFileSync('templates/examples/price-pr-body.md','utf8'));
  check(result,{task:original});
  check(result.replace('金额按分返回','金额按元返回'),{task:original},/原文/);
  check(result.replace('不得改写原价','允许改写'),{task:original},/分工与交接/);
  check('合并顺序：无，等 #9 合入\n'+result,{task:original},/无依赖/);
});

test('跨仓实际归属、分支、版本和替换撤回，预跑不作最终验收',()=>{
  const draft=run(make);
  assert.match(draft,/等 example-org\/lib#23 合入后/);
  check(draft);
  check(draft.replace('lib#23','lib#9'),{},/合并顺序/);
  check(draft,{pr:{...pr,baseRefName:'main'}},/目标分支/);
  check(draft,{pr:{...pr,body:'任务 issue：example-org/lib#8'}},/上游版本/);
  check(draft,{pr:{...pr,headRefOid:'b'.repeat(40)}},/上游版本/);
  check(draft,{extra:{...pr,number:24}},/多个有效/);
  check(draft,{pr:{...pr,state:'CLOSED'}},/已关闭/);
  check(draft,{pr:{...pr,state:'CLOSED'},extra:{...pr,number:24}},/上游版本/);
  check(draft,{upstream:{...upstream,stateReason:'NOT_PLANNED'}},/撤回/);
  check(passed(draft),{},/尚未合入/,'ready');
  const merged={pr:{...pr,state:'MERGED',mergeCommit:{oid:'c'.repeat(40)}}};
  check(passed(draft),merged,/上游版本/,'ready');
  const refreshed=run(['make',ref,'--refresh',save('draft',passed(draft))],merged);
  assert.match(refreshed,/待验证 .*须复测/);
  assert.match(refreshed,/人工说明不动/);
  assert.match(refreshed,/合入 c{40}/);
  const final=passed(run(make,merged));
  check(final,merged,null,'ready');
  check(final.replace('exit 0','预跑 exit 0'),merged,/预跑/,'ready');
});

const mainTask={...upstream,body:'> 独立 issue（PR 指向 main）'};
const latest={...pr,baseRefName:'main',state:'MERGED',mergedAt:'2030-01-02T00:00:00Z',mergeCommit:{oid:'c'.repeat(40)}};
const earlier={...latest,number:24,mergedAt:'2030-01-01T00:00:00Z',mergeCommit:{oid:'d'.repeat(40)}};

test('上游全部合入时按时间选版本，较小的 PR 号也可以最后合入',()=>{
  const options={upstream:mainTask,pr:latest,extra:earlier};
  const body=passed(run(make,{...options,extra:null}));
  assert.ok(body.includes('上游版本：'+dep+' → example-org/lib#23 → main 合入 '+'c'.repeat(40)));
  check(body,options,null,'ready');
  assert.equal(passed(run(make,options)),body);
  const newer={...earlier,mergedAt:'2030-01-03T00:00:00Z'};
  assert.match(run(make,{...options,extra:newer}),/lib#24 → main 合入 d{40}/);
});

test('一开一合仍拒绝，单个 PR 的正文不受合入时间字段影响',()=>{
  const single={upstream:mainTask,pr:latest};
  const body=run(make,single);
  assert.equal(run(make,{...single,pr:{...latest,mergedAt:null}}),body);
  const extra={...pr,baseRefName:'main',number:24};
  check(passed(body),{...single,extra},/存在多个有效 PR，请先核对替换关系/,'ready');
});

test('待绑定只用于允许的草稿，旧单刷新保留表外补充',()=>{
  const options={pr:null};
  const draft=run(make,options);
  assert.match(draft,/合并顺序：待绑定/);
  check(draft,options);
  check(draft.replace('待绑定','无'),options,/合并顺序/);
  check(draft,options,/尚未绑定/,'ready');
  run(['make','xindong/cindy-mivo-plugin#1'],options,/尚未绑定/);
  const old=passed(run(make,{task:original})).replace('金额按分返回','旧标准')+'\n人工补充\n';
  const fresh=run(['make',ref,'--refresh',save('old',old)],{task:original});
  assert.match(fresh,/金额按分返回.*待验证/);
  assert.match(fresh,/人工补充/);
});

test('在线核对下游仓、分支、提交和验收版本，换提交不复用已通过的证据',()=>{
  const merged={...pr,state:'MERGED',mergeCommit:{oid:'d'.repeat(40)}};
  const current={number:77,state:'OPEN',body:run(make,{pr:merged}),headRefOid:'e'.repeat(40),baseRefName:'main',isDraft:true};
  const remote='example-org/demo#77';
  const verify=['check','--stage','ready',remote,ref];
  const refresh=['make',ref,'--refresh',save('accepted',current.body),'--pr',remote];
  const options={current,pr:merged};
  run(verify,options,/验收版本/);
  current.body=passed(run(refresh,options));
  run(verify,options);
  run(verify,{...options,current:{...current,baseRefName:'dev'}},/目标分支/);
  run(verify,{...options,task:task.replace('金额按分返回','改为元')},/验收版本/);
  run(verify,{...options,current:{...current,body:current.body.replace('等 example-org/lib#23 合入后','无，等 #312 合入后')}},/无依赖/);
  save('accepted',current.body);
  current.headRefOid='f'.repeat(40);
  run(verify,options,/验收版本/);
  const fresh=run(refresh,options);
  assert.match(fresh,/待验证 .*须复测/);
  assert.match(fresh,/人工说明不动/);
});

test('在线 PR 的 CRLF 与本地 LF 交接段一致，仍拒绝改写',()=>{
  const current={body:run(make,{task:original}).replaceAll('\n','\r\n'),baseRefName:'main',isDraft:true};
  const args=['check','--stage','open','example-org/demo#77',ref];
  run(args,{task:original,current});
  current.body=current.body.replace('不得改写原价','任意改价');
  run(args,{task:original,current},/分工与交接/);
});

test('旧单只在有自检戳时补查提交，正确通过、过期拒绝',()=>{
  const legacy=original.replace(/## 分工与交接[^]*?## 界面与交互预期/,'## 界面与交互预期');
  const current={body:'合并顺序：无（自检 '+pr.headRefOid+'）\n'+passed(run(make,{task:legacy})),headRefOid:pr.headRefOid};
  const args=['check','--stage','ready','example-org/demo#77',ref];
  run(args,{task:legacy,current});
  current.headRefOid='f'.repeat(40);
  run(args,{task:legacy,current},/过期/);
});

test('无依赖允许标点和说明，不允许夹带等待或编号',()=>{
  const options={task:original};
  const body=run(make,options);
  for(const suffix of ['无（独立改动）','无。','无，随时可合','无依赖（单独发布）','none (standalone)'])
    check('合并顺序：'+suffix+'\n'+body,options);
  for(const suffix of ['无，等 #312 合入后','无（待绑定）','无，等待其他任务','无依赖（#4 先合）','none (wait for #2)'])
    check('合并顺序：'+suffix+'\n'+body,options,/无依赖/);
});

test('旧正文撤掉前置后清理表尾等待行，保留人工补充并按仓库规范重建',()=>{
  for(const issue of [ref,'xindong/cindy-mivo-plugin#12']){
    const opts={task:original,upstream:{body:original}};
    const old=passed(run(['make',issue,'--repo-template',template],opts))
      .replace(/^合并顺序：.*\n/m,'')+'\n合并顺序：等 #23 合入后\n人工补充\n';
    const args=['make',issue,'--refresh',save('old-order',old)];
    const next=run(args,opts);
    assert.doesNotMatch(next,/#23/);
    assert.equal(next.includes('合并顺序：无'),issue!==ref);
    assert.match(next,/人工说明不动/);
    assert.match(next,/人工补充/);
    assert.match(next,/待验证 .*须复测/);
    run(['check','--stage','open',save('updated-order',next),issue],opts);
    assert.equal(run(args,opts),next);
  }
});

test('刷新同步三个交接段，保留人工补充和仓库原文，再次刷新结果不变',()=>{
  const old=passed(run(make,{task:original})).replace('### 预跑记录','人工补充：保留此段\n\n### 预跑记录');
  const task=original.replace('spec.md','spec-v2.md').replace('开发：可立即开始','开发：先备样本')
    .replace('撤销本 PR，复测本单验收项','恢复上一版并复测');
  const args=['make',ref,'--refresh',save('old-handoff',old)];
  const fresh=run(args,{task});
  assert.doesNotMatch(fresh,/spec\.md|开发：可立即开始|撤销本 PR/);
  assert.match(fresh,/人工补充：保留此段/);
  assert.match(fresh,/人工说明不动/);
  assert.match(fresh,/待验证 .*须复测/);
  check(fresh,{task});
  save('old-handoff',fresh);
  assert.equal(run(args,{task}),fresh);
});

test('只读清单缩短后拒绝残留路径，刷新撤销通过状态且保留人工补充',()=>{
  const task=original.replace('- `spec.md`','- `spec.md`\n- `extra.md`');
  const old=passed(run(make,{task})).replace('### 四个时点','人工补充：请对照旧版本\n\n### 四个时点');
  const args=['make',ref,'--refresh',save('shrunk',old),'--issue-file',source];
  const fresh=run(args);
  assert.doesNotMatch(fresh,/extra\.md/);
  assert.match(fresh,/- `spec\.md`/);
  assert.match(fresh,/待验证 .*须复测.*node test/);
  assert.match(fresh,/人工补充：请对照旧版本/);
  check(old,{task:original},/只读参考/);
  check(fresh,{task:original});
  save('shrunk',fresh);
  assert.equal(run(args),fresh);
});

test('同一矛盾依赖在开单、正文生成与转正式三处均被拒绝',()=>{
  const legacy=original.replace(/## 分工与交接[^]*?## 界面与交互预期/,'## 界面与交互预期');
  const ready=save('ready-order',passed(run(make,{task:legacy})));
  for(const dep of ['无（等 #3 合入）','none (wait for #2)','待绑定']){
    const file=save('bad-dep',legacy.replace('无，随时可开工',dep));
    const issue=spawnSync('bash',['scripts/gates/check-pr-issue.sh',ref,'--file',file],{encoding:'utf8'});
    assert.equal(issue.status,1,dep);
    assert.match(issue.stderr,/依赖解析失败/);
    run(['make',ref,'--issue-file',file],{},/依赖解析失败/);
    run(['check','--stage','ready',ready,ref,'--issue-file',file],{},/依赖解析失败/);
  }
});

test('双方同步换义、删除、合法修订与排版，按 GitHub 历史定位受影响证据',()=>{
  const first=original.replace('## 参考','- [ ] SC2 保留币种。验证：unit（测试点：币种）\n\n## 参考');
  const formatted=first.replace('- [ ] SC1 金额','- [x] **SC1**   金额');
  const revised=first.replace('金额按分返回','金额按元返回');
  const refresh=(task,history)=>{
    const body=run([...make,'--issue-file',save('both-issue',task)]).replaceAll('待验证 | —','通过 | `node test` → exit 0');
    return run(['make',ref,'--refresh',save('both',body)],{task,history});
  };
  assert.notEqual(first,revised);
  const changed=refresh(revised,[first,revised]);
  assert.match(changed,/SC1 金额按元返回.*待验证 .*须复测/);
  assert.match(changed,/SC2 保留币种.*通过/);
  assert.match(changed,/验收变更.*SC1.*2030-01-01.*2030-01-02/);
  assert.doesNotMatch(refresh(formatted,[first,formatted]),/验收变更|须复测/);
  assert.doesNotMatch(refresh(first,[]),/验收变更|须复测/);
  assert.match(refresh(original,[first,original]),/验收变更.*SC2.*删除/);
  const danger=first.replace('- 不得改写原价','- 允许改写原价');
  assert.match(refresh(danger,[first,danger]),/绝不能发生的事.*SC1.*SC2/);
  assert.match(refresh(revised,[null,revised]),/首版待核/);
  const approved=revised.replace('## 参考','## 变更记录\nSC1 修订依据见原决定\n\n## 参考');
  const output=refresh(approved,[first,revised,approved]);
  assert.match(output,/SC1.*待验证 .*须复测/);
  assert.match(output,/验收变更.*2030-01-01.*2030-01-02/);
  const opts={task:approved,history:[first,revised,approved]};
  const again=['make',ref,'--refresh',save('pending',output)];
  const oldFile=save('stale','SC1 | 通过 | `node test` → exit 0');
  assert.equal(run([...again,'--evidence',oldFile],opts),output);
  const forged=output.replace('待验证 | 原记录（须复测）：','通过 | ');
  assert.equal(run(['make',ref,'--refresh',save('forged',forged)],opts),output);
  const retested=run(['set',ref,save('reviewed',output),'SC1','通过','`retest` → exit 0'],opts);
  assert.match(retested,/SC1 金额按元返回.*通过.*retest/);
  assert.equal(run(['make',ref,'--refresh',save('again',retested)],opts),retested);
  assert.match(run(['make',ref,'--refresh',save('edited',retested.replace('`retest`','`old`'))],opts),/待验证 .*须复测/);
  const noNote=retested.replace(/^验收变更：.*$/m,'');
  assert.match(check(noNote,opts,null,'ready'),/验收变更.*SC1.*改写/);
  const restored=first.replace('金额按分返回','金额按厘返回');
  const next=run(['make',ref,'--refresh',save('next',retested.replace('金额按元返回','金额按厘返回'))],
    {task:restored,history:[...opts.history,restored]});
  assert.match(next,/SC1 金额按厘返回.*待验证 .*须复测/);
});
