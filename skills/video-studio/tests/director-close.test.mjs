import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { close,coverage,recover } from '../scripts/lib/director-close.mjs';
import { record,reconcile } from '../../../scripts/visual-feedback.mjs';
import { rows } from '../../../scripts/lib/visual-context/events.mjs';
import * as core from '../../approve-exec/scripts/lib/knowledge-core.mjs';

const {event,failure,correction}=JSON.parse(readFileSync(new URL('./fixtures/director/replay.json',import.meta.url)));
function setup(t) {
  mkdirSync(resolve('_tmp'),{recursive:true});
  const root=mkdtempSync(resolve('_tmp','close-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const view={version:'v',audience:'test'};
  return {local:mkdtempSync(join(root,'local-')),library:mkdtempSync(join(root,'lib-')),
    scope:'test',privateScope:'test',role:'coordinator',intent:'execute',allowed:true,mode:'suggest',
    online:true,expires:Date.now()+60000,view,current:view,writer:true,write:true,read:true,atomic:true,
    migrationVerified:true,task:'t1',family:'one',revision:'1'};
}

test('SC2 从未登记、预期镜头、旧回执、卡住、取消、终态和作废',t=>{
  const h=setup(t);
  assert.equal(coverage(h).status,'unknown');
  const open={...event,phase:'open',shot:'all',expected:['rain','snow','fog'],outcome:'unknown'};
  assert.equal(close(open,h,true).coverage.status,'incomplete');
  assert.equal(close({...event,revision:'old'},h,true).reason,'denied');
  close({...event,...failure,shot:'snow'},h,true);
  close({...event,phase:'cancelled',outcome:'cancelled',shot:'fog'},h,true);
  assert.deepEqual(coverage(h).missing,['rain']);
  const a=close(event,h,true);
  assert.equal(a.coverage.status,'settled');
  close({...event,...correction,supersedes:[a.event_id]},h,true);
  assert.equal(coverage(h).phases.length,5);
});

for (const kind of ['图片','视频']) test('SC3/9 '+kind+' 片内同步后中断，默认只读，提交补一次',t=>{
  const h=setup(t);
  h.medium=kind==='视频'?'video':'image';
  let checks=0,merges=0;
  const api={
    checkView(...args){ checks++; return core.checkView(...args); },
    mergeEvidence(...args){ merges++; return core.mergeEvidence(...args); }
  };
  const save=kind==='视频'?close:record;
  const repair=commit=>kind==='视频'?recover(h,commit,api).results[0]:reconcile(event,h,commit,api);
  const broken=save(event,{...h,get library(){throw Error('power loss');}},true,api);
  assert.equal(broken.local_state,'stored');
  assert.equal(rows(h,'local').length,1);
  assert.equal(rows({...h,medium:h.medium==='video'?'image':'video'},'local').length,0);
  assert.notEqual(repair(false).library_state,'stored');
  assert.equal(repair(true).library_state,'stored');
  assert.equal(repair(true).event_id,broken.event_id);
  assert.equal(rows(h,'library').length,1);
  assert.ok(checks>1 && merges>1);
  for (const bad of [{...api,mergeEvidence:()=>false},{...api,checkView:()=>false}]) {
    assert.notEqual(save({...event,method:'timing'},h,true,bad).library_state,'stored');
    assert.equal(rows(h,'local').length,1);
  }
});

test('SC3 两个进程同键争写保留冲突，不覆盖首份',async t=>{
  const h=setup(t);
  h.medium='video';
  const file=join(h.local,'authority');
  writeFileSync(file,JSON.stringify(h),{mode:0o600});
  const script=fileURLToPath(new URL('../../../scripts/visual-feedback.mjs',import.meta.url));
  const submit = input=>new Promise((ok,fail)=>{
    const p=spawn(process.execPath,[script,'record','--stdin','--json','--commit'],
      {env:{...process.env,VISUAL_FEEDBACK_AUTHORITY:file}});
    p.on('error',fail);
    p.on('close',code=>code===0?ok():fail(Error(String(code))));
    p.stdin.end(JSON.stringify(input));
  });
  await Promise.all([submit(event),submit({...event,outcome:'fail'})]);
  assert.equal(coverage(h).status,'conflict');
  assert.equal(rows(h,'library').length,2);
});
