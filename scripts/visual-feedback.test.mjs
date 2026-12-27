import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, renameSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { preview,record,reconcile } from './visual-feedback.mjs';
import { rows } from './lib/visual-context/events.mjs';
import * as core from '../skills/approve-exec/scripts/lib/knowledge-core.mjs';
const {event} = JSON.parse(readFileSync(new URL('../skills/video-studio/tests/fixtures/director/replay.json',import.meta.url)));
function setup(t) {
  const parent=resolve('_tmp');
  mkdirSync(parent,{recursive:true});
  const root=mkdtempSync(join(parent,'events-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const view={version:'v',audience:'test'};
  return {local:mkdtempSync(join(root,'local-')),library:mkdtempSync(join(root,'private-')),
    scope:'test',privateScope:'test',role:'coordinator',intent:'execute',allowed:true,mode:'suggest',
    online:true,expires:Date.now()+60000,view,current:view,writer:true,write:true,read:true,atomic:true,
    migrationVerified:true,task:'t1',family:'one',revision:'1'};
}

test('SC1 预览、咨询、角色和跨项目拒绝均零写，默认只保留本次',t=>{
  const h=setup(t);
  assert.equal(preview(event,h).reason,'preview');
  assert.equal(record(event,h).reason,'preview');
  for (const denied of [{intent:'consult'},{role:'reviewer'},{scope:'other'},{expires:1},{current:null}])
    assert.equal(record(event,{...h,...denied},true).reason,'denied');
  assert.equal(record({...event,intent:'consult'},h,true).reason,'denied');
  assert.deepEqual(readdirSync(h.local),[]);
  assert.equal(record(event,{...h,mode:undefined},true).reason,'local_only');
  assert.deepEqual(readdirSync(h.library),[]);
});

test('SC3/8 重试返回原归属，同键证据变化隔离，非授权端不可补账',t=>{
  const h=setup(t);
  const a=record(event,h,true);
  assert.equal(a.library_state,'stored');
  assert.equal(record({...event,retry:4,time:8},h,true).event_id,a.event_id);
  assert.equal(rows(h,'library').length,1);
  assert.equal(reconcile({...event,method:'timing'},h,true).reason,'unverified');
  assert.equal(record({...event,evidence_refs:['different']},h,true).library_state,'conflict');
  assert.equal(rows(h,'library').length,2);
  const pending=record({...event,method:'timing'},{...h,writer:false},true);
  assert.equal(pending.local_state,'stored');
  assert.equal(pending.library_state,'pending');
  assert.equal(rows(h,'library').length,2);
});

test('SC3 发布后回读到另一份合法事件时保持 pending',t=>{
  const h=setup(t);
  const replica=setup(t);
  const other=record({...event,method:'timing'},replica,true);
  assert.equal(other.library_state,'stored');
  // 只在本次事件发布后切换读视图，模拟回读副本尚未同步。
  const root=join(h.library,'data/director/v1/events');
  const result=record(event,{...h,get library(){
    if (existsSync(root)) {
      for (const scope of readdirSync(root)) {
        if (readdirSync(join(root,scope)).some(name=>!name.startsWith('.pending-')))
          return replica.library;
      }
    }
    return h.library;
  }},true);
  assert.equal(result.local_state,'stored');
  assert.deepEqual(rows(h,'library').map(e=>e.event_id),[result.event_id]);
  assert.notEqual(other.event_id,result.event_id);
  assert.equal(result.library_state,'pending');
  assert.equal(result.reason,'pending');
  assert.equal(reconcile(event,h).library_state,'stored');
});

test('SC3 事件内容合法但目录摘要不符时拒绝读取',t=>{
  const h=setup(t);
  assert.equal(record(event,h,true).library_state,'stored');
  assert.equal(rows(h,'library').length,1);
  const root=join(h.library,'data/director/v1/events');
  const dir=join(root,readdirSync(root)[0]);
  const [name]=readdirSync(dir);
  const wrong=(name[0]==='0'?'1':'0')+name.slice(1);
  renameSync(join(dir,name),join(dir,wrong));
  assert.throws(()=>rows(h,'library'),{message:'corrupt'});
});

test('SC3 拒绝链接、未核迁移、越界、只读及损坏目录',t=>{
  const h=setup(t);
  const link=h.local+'-link';
  symlinkSync(h.library,link,'dir');
  for (const library of [link,h.library+'/../x']) assert.equal(record(event,{...h,library},true).library_state,'pending');
  assert.equal(record(event,{...h,migrationVerified:false},true).library_state,'none');
  assert.deepEqual(readdirSync(h.library),[]);
  chmodSync(h.library,0o500);
  try { assert.equal(record(event,h,true).library_state,'pending'); } finally { chmodSync(h.library,0o700); }
  assert.equal(reconcile(event,h,true).reason,'stored');
  const events=join(h.library,'data/director/v1/events');
  const dir=join(events,readdirSync(events)[0]);
  writeFileSync(join(dir,readdirSync(dir)[0],'event.json'),'bad');
  assert.equal(reconcile(event,h,true).reason,'pending');
});

test('SC1/7 CLI 不从输入授予权限，私有原文不进入回执和索引',t=>{
  const h=setup(t);
  const marker='privateMarker77';
  const path=join(h.local,'grant');
  writeFileSync(path,JSON.stringify(h),{mode:0o600});
  for (const cmd of ['preview','record','reconcile']) {
    const p=spawnSync(process.execPath,['scripts/visual-feedback.mjs',cmd,'--stdin','--json','--commit'],
      {env:{...process.env,VISUAL_FEEDBACK_AUTHORITY:path},input:JSON.stringify({...event,prompt:marker}),encoding:'utf8'});
    assert.equal(p.status,0,p.stderr);
    assert.equal(JSON.parse(p.stdout).reason,cmd==='preview'?'preview':'stored');
    assert.ok(!p.stdout.includes(marker));
  }
  assert.ok(!JSON.stringify(rows(h,'library')).includes(marker));
  assert.deepEqual(readdirSync(h.library).length,1);
});

test('SC9 合并或版本函数失败时不可写',t=>{
  const h=setup(t);
  for (const api of [{...core,mergeEvidence:()=>false},{...core,checkView:()=>false}])
    assert.equal(record(event,h,true,api).local_state,'none');
  assert.deepEqual(readdirSync(h.local),[]);
});

test('SC1 比对只需读许可，无写端或原子发布能力时不能提交',t=>{
  const h=setup(t);
  assert.equal(record(event,h,true).reason,'stored');
  const reader={...h,writer:false,write:false,atomic:false};
  assert.equal(reconcile(event,reader).library_state,'stored');
  assert.equal(reconcile(event,reader,true).reason,'readonly');
  assert.equal(reconcile(event,{...reader,read:false}).reason,'denied');
});

test('SC7 两个均获准的项目共用根目录，但只能回读各自的事件',t=>{
  const a=setup(t);
  const view={audience:'other',version:'v'};
  const b={...a,scope:'other',privateScope:'other',view,current:view};
  assert.equal(record({...event,evidence_refs:['privateMarker77']},a,true).reason,'stored');
  assert.equal(record({...event,scope_ref:'other'},b,true).reason,'stored');
  for (const kind of ['local','library']) {
    assert.equal(rows(a,kind).length,1);
    assert.deepEqual(rows(b,kind).map(e=>e.scope_ref),['other']);
    assert.ok(!JSON.stringify(rows(b,kind)).includes('privateMarker77'));
  }
});
