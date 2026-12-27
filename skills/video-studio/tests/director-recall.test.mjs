import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readdirSync,mkdirSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { record } from '../../../scripts/visual-feedback.mjs';
import { resolve as context } from '../../../scripts/visual-context.mjs';
import { close } from '../scripts/lib/director-close.mjs';
import { recallMethod } from '../scripts/lib/director-recall.mjs';
import { baseDigest,buildShot } from '../scripts/lib/director-shot.mjs';
import { buildDispatchTemplate } from '../scripts/lib/dispatch.mjs';
import * as core from '../../approve-exec/scripts/lib/knowledge-core.mjs';

const fixture=name=>JSON.parse(readFileSync(new URL('./fixtures/director/'+name+'.json',import.meta.url)));
const {event,conditions,correction}=fixture('replay');
const input=fixture('shot');
input.draft.base_digest=baseDigest(input.base);
const {version}=buildShot(input);
function setup(t,stage='video') {
  mkdirSync(resolve('_tmp'),{recursive:true});
  const root=mkdtempSync(resolve('_tmp','recall-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const view={version:'v',audience:'test'};
  const h={medium:stage==='video'?'video':'image',local:mkdtempSync(join(root,'local-')),library:mkdtempSync(join(root,'lib-')),
    scope:'test',privateScope:'test',role:'coordinator',intent:'execute',allowed:true,mode:'suggest',
    online:true,expires:Date.now()+60000,view,current:view,writer:true,write:true,read:true,atomic:true,
    migrationVerified:true,task:'next',family:'next',revision:'1',origin:'next',sources:{},packageVersion:version};
  const target={conditions:{...conditions,stage},view,version};
  function add(family,fixed=false,method='contact',facts=target.conditions,change=fixed?'single':'none') {
    const owner={...h,task:'t'+family,family};
    const e={...event,task_ref:owner.task,artifact_family:family,method,change,
      evidence_refs:fixed?['first','last']:['last']};
    const result=(stage==='video'?close:record)(e,owner,true);
    assert.equal(result.library_state,'stored');
    const receipt=(attempt,intent,event_id)=>({
      scope_ref:'test',artifact_family:family,shot_family:'rain',revision:'1',mode:'A',stage,
      event_id,attempt,intent,change:e.change,output_ref:family+event_id,
      report:{ref:event_id,result:intent,independent:true,revision:'1',output_ref:family+event_id,stage},
      final_cut:{ref:'cut',revision:'1',result:'pass'},acceptance:{ref:'accept',cut_ref:'cut',result:'pass'}
    });
    const receipts=fixed?[receipt(1,'fail','first'),receipt(2,'pass','last')]:[receipt(1,'pass','last')];
    const source=h.sources[result.event_id]={verified:true,singleVerified:true,method,origin:family,
      task:owner.task,family,revision:'1',conditions:facts,receipts,prompt:'privateMarker77'};
    return {source,owner,e,eventId:result.event_id,revoke:()=>record({...e,...correction,supersedes:[result.event_id]},owner,true)};
  }
  return {h,target,add,root};
}

test('SC4 单例观察、单变量候选、两片独立复核，缺终验或来源相同不提升',t=>{
  const {h,target,add}=setup(t);
  const a=add('a');
  assert.equal(recallMethod(target,h).status,'observation');
  const b=add('b',true);
  assert.ok(recallMethod(target,h).check);
  b.source.origin='a';
  assert.equal(recallMethod(target,h).status,'candidate');
  b.source.origin='b';
  b.source.singleVerified=false;
  assert.equal(recallMethod(target,h).status,'observation');
  b.source.singleVerified=true;
  a.source.receipts[0].final_cut.result='fail';
  assert.equal(recallMethod(target,h).status,'paused');
});

test('SC4/5 当前片的同源衍生版即使任务和作品族不同也不算第二部',t=>{
  const {h,target,add}=setup(t);
  add('independent',true);
  const copy=add('alternate');
  assert.equal(recallMethod(target,h).status,'reusable');
  copy.source.origin=h.origin;
  const result=recallMethod(target,h);
  assert.equal(result.status,'candidate');
  assert.equal(result.method_id,null);
  assert.equal(result.check,undefined);
});

test('SC5 逐维条件、当前片、具体性、片数、稳定顺序、拒用、互斥',t=>{
  const {h,target,add}=setup(t);
  add('a',true); add('b');
  for (const key of Object.keys(target.conditions))
    assert.ok(!recallMethod({...target,conditions:{...target.conditions,[key]:'other'}},h).check);
  assert.ok(!recallMethod(target,{...h,family:'a'}).check);
  assert.ok(!recallMethod({...target,decline:true},h).check);
  add('c',true,'timing'); add('d',false,'timing');
  assert.match(recallMethod(target,h).check,/接触/);
  add('e',false,'timing');
  assert.match(recallMethod(target,h).check,/声音/);
  target.conditions={...target.conditions,extra:'x'};
  add('f',true,'continuity'); add('g',false,'continuity');
  assert.match(recallMethod(target,h).check,/方向/);
  h.exclusive=[['timing','contact']];
  assert.equal(recallMethod(target,h).status,'conflict');
});

for (const stage of ['video','keyframe']) test('SC6–9 '+stage+' 撤销后重放旧成功、旧包和共用函数失败均关闭',t=>{
  const {h,target,add}=setup(t,stage);
  const a=add('a',true);
  add('b');
  const shot={input,recall:target,loadAuthority:()=>h};
  const make=()=>buildDispatchTemplate('make',{prompt:'保留原指令'},{shot}).message;
  const artifactRoot=join(h.local,'project');
  mkdirSync(join(artifactRoot,'visual'),{recursive:true});
  writeFileSync(join(artifactRoot,'visual/project.v1.json'),JSON.stringify({schema:1,scope_ref:'test',
    allowed_domains:['visual'],locked_refs:[],private_policy:'read',delivery_constraints:[]}));
  const host={artifactRoot,scope:'test',role:'coordinator',receiver:'r',round:'1',policy:'v',domains:['visual'],
    modelVersion:'v1',manifest:{schema:1,mode:'active',generation:'g',models:['v1']},privateScope:'test',privateEnabled:true,packageVersion:version,
    feedback:{scope:'test',target,loadAuthority:()=>h},cache:new Map()};
  const query={schema:1,task:'midjourney',stage:'image',intent:'execute',terms:[],constraints:[],need:['private']};
  const deliver=()=>stage==='video'?make():JSON.stringify(context(query,host));
  if (stage==='keyframe') {
    const missing=context({...query,need:['private','定稿']},{...host,modelVersion:'unknown'});
    assert.deepEqual(missing.missing,['定稿','modelVersion']);
    assert.deepEqual(missing.next_allowed,['draft']);
    assert.deepEqual(missing.checks,[]);
  }
  assert.match(deliver(),/接触与反应/);
  assert.doesNotMatch(deliver(),/privateMarker77/);
  for (const bad of [{...core,mergeEvidence:()=>false},{...core,checkView:()=>false}])
    assert.ok(!recallMethod(target,h,bad).check);
  for (const change of [{online:false},{read:false},{mode:'off'},{mode:'shadow'},{scope:'other'},
    {packageVersion:'old'},{current:null}]) assert.ok(!recallMethod(target,{...h,...change}).check);
  a.source.verified=false;
  assert.doesNotMatch(deliver(),/接触与反应/);
  a.source.verified=true;
  assert.equal(a.revoke().reason,'stored');
  assert.equal(record(a.e,a.owner,true).reason,'stored');
  assert.doesNotMatch(deliver(),/接触与反应/);
  assert.doesNotMatch(JSON.stringify(context(query,{...host,role:'reviewer'})),/privateMarker77|接触与反应/);
  if (stage==='video') assert.match(make(),/保留原指令/);
});

test('SC6/7 反例、本人否定、授权过期、冲突和不可核来源不输出建议',t=>{
  const {h,target,add}=setup(t);
  add('one',true); add('two');
  assert.ok(recallMethod(target,h).check);
  assert.ok(!recallMethod(target,{...h,expires:0}).check);
  const owner={...h,task:'t1',family:'one'};
  assert.equal(record({...event,outcome:'counterexample'},owner,true).reason,'stored');
  assert.equal(recallMethod(target,h).status,'paused');
  assert.equal(record({...event,outcome:'denied'},owner,true).reason,'conflict');
  assert.equal(recallMethod(target,h).status,'conflict');
});

test('SC4/6 无关任务普通失败与取消不等同反例，不得否定可核实的两部来源',t=>{
  const {h,target,add}=setup(t);
  add('a',true); add('b');
  for (const [phase,outcome] of [['blocked','fail'],['completed','fail'],['cancelled','cancelled']]) {
    assert.equal(record({...event,phase,outcome},{...h,task:'t1',family:'one'},true).reason,'stored');
    assert.equal(recallMethod(target,h).status,'reusable');
  }
});

test('SC5 召回给负责人可追溯的只读结果，新端没有本地记录仍可核验',t=>{
  const {h,target,add,root}=setup(t);
  const miss=recallMethod(target,h);
  assert.equal(miss.method_id,null);
  assert.deepEqual(miss.evidence_refs,[]);
  const a=add('a',true), b=add('b');
  const local=mkdtempSync(join(root,'fresh-'));
  const result=recallMethod(target,{...h,local,writer:false,atomic:false});
  assert.equal(result.status,'reusable');
  assert.equal(result.method_id,'contact');
  assert.ok(result.method_version && result.reason && result.limits.length);
  assert.deepEqual(result.evidence_refs,Object.keys(h.sources).sort());
  assert.equal(a.source.method,b.source.method);
  assert.deepEqual(readdirSync(local),[]);
});

for (const change of ['random','multiple','unknown']) test('SC4/6 '+change+' 仅观察，既不凑足两片也不暂停独立依据',t=>{
  const {h,target,add}=setup(t);
  const a=add('a',true);
  const extra=add('extra',false,'contact',target.conditions,change);
  assert.equal(recallMethod(target,h).status,'candidate');
  const b=add('b');
  const result=recallMethod(target,h);
  assert.equal(result.status,'reusable');
  assert.deepEqual(result.evidence_refs,[a.eventId,b.eventId].sort());
  extra.source.verified=false;
  assert.equal(recallMethod(target,h).status,'paused');
});

test('SC6/7 撤销事件未填方法时仍按 supersedes 撤回原方法，重放不能复活',t=>{
  const {h,target,add}=setup(t);
  const a=add('a',true);
  add('b');
  assert.equal(recallMethod(target,h).method_id,'contact');
  const withdrawal={...a.e,...correction,method:'none',supersedes:[a.eventId]};
  assert.equal(close(withdrawal,a.owner,true).library_state,'stored');
  assert.equal(close(a.e,a.owner,true).event_id,a.eventId);
  assert.equal(recallMethod(target,h).status,'paused');
  assert.equal(recallMethod(target,h).method_id,null);
});

test('SC6/9 宿主和授权都已更新，旧制作包不能取得新版建议',t=>{
  const {h,target,add}=setup(t);
  add('a',true); add('b');
  const next=structuredClone(input);
  next.draft.revision++;
  const current=buildShot(next).version;
  assert.notEqual(current,version);
  h.packageVersion=current;
  const dispatch=plan=>buildDispatchTemplate('make',{prompt:'保留原指令'},{
    shot:{input:plan,recall:{...target,version:current},loadAuthority:()=>h}
  }).message;
  assert.match(dispatch(next),/接触与反应/);
  const old=dispatch(input);
  assert.match(old,/保留原指令/);
  assert.doesNotMatch(old,/接触与反应/);
});
