import test from 'node:test';
import assert from 'node:assert/strict';
import { mapPerformanceCuts, performancePlan } from '../scripts/lib/performance-plan.mjs';
import { planPilot } from '../scripts/lib/pilot.mjs';

const sha256 = 'a'.repeat(64);
const beats = [0,72,168].map((start,i) => ({
  id:'b'+i, sourceShot:'s'+i, start, end:[72,168,240][i],
}));
const shot = { id:'灯', segment:'1', version:1, fps:24, start:0, end:240, beats,
  dependsOn:[], cues:[{id:'L',speaker:'甲',start:60,end:100}] };
const receipt = { shot:'灯', orderId:'O', version:1, sha256, frames:240, cuts:[0,72,168,240], verified:true };

test('旧屋一份实出源覆盖三拍，声音整句跨切点，实测变化不改全片帧', () => {
  const clips = mapPerformanceCuts(shot,receipt);
  assert.deepEqual(clips.map(c=>[c.sourceStart,c.sourceEnd,c.start,c.end]),
    [[0,72,0,72],[72,168,72,168],[168,240,168,240]]);
  assert.equal(new Set(clips.map(c=>c.orderId)).size,1);
  assert.deepEqual(clips.map(c=>c.cues),[shot.cues,shot.cues,[]]);
  const changed = mapPerformanceCuts(shot,{...receipt,cuts:[0,72,180,240]});
  assert.deepEqual(changed.map(c=>c.speed),[1,108/96,60/72]);
  assert.equal(changed[2].sourceStart,180);
  for (const patch of [{verified:false},{cuts:undefined},{version:2},{cuts:[0,90,80,240]},{frames:250}])
    assert.throws(()=>mapPerformanceCuts(shot,{...receipt,...patch}));
});

test('同版实收、重复和晚到回放不重派，未知和摘要冲突先查', () => {
  const shots = ['灯','回头','递灯'].map((id,i)=>({ id, segment:i===0?'1':'2',
    scene:i===0?'旧屋':'楼梯', action:id, seconds:10, first:'p'+i, last:'p'+(i+1), axis:'北',
    lines:i===0?[{id:'L',speaker:'甲',visible:true}]:[], listener:i===1?'乙':null,
    interaction:i===2, contact:i===2?{frame:500,pose:'交接'}:null, dependsOn:[],
    ...(i===0?{beats}:{}),
  }));
  const pilot = {shots,version:1,fps:24,clock:{startedAt:0,now:10},
    capabilities:{audio:true,pixels:true,playback:true},track:{sha256,lines:[
      {...shot.cues[0],shot:'灯',phonemes:[{symbol:'a',start:60,end:100}]},
    ]}};
  const {digest} = planPilot(pilot);
  pilot.preview = {digest,media:sha256,audio:sha256,playable:true,at:5};
  pilot.approval = {digest,media:sha256,approved:true,record:'离线'};
  const task = {id:'A',shot:'灯',kind:'video',inputSha:sha256,orderId:'O',dependsOn:[]};
  const plan = {pilot,tasks:[task],codename:'sample'};
  const context = {film:{codename:'sample',fps:24},rows:[],board:shots.map((s,i)=>({
    ...s,version:1,fps:24,start_sec:i*10,end_sec:(i+1)*10,
  }))};
  assert.equal(performancePlan(plan,context).batches.length,1);
  const received = {...receipt,id:'A',inputSha:sha256,status:'received'};
  const unknown = {...received,status:'unknown'};
  context.rows.push({type:'order',shot:'灯',step:'video',version:1,input_sha:sha256,order_id:'O'});
  assert.match(performancePlan(plan,context).blocked[0].reason,/在途/);
  plan.receipts = [unknown];
  assert.equal(performancePlan(plan,context).batches.length,0);
  context.rows.push({type:'collect',order_id:'O',files:[{sha256}],credits:3});
  const original = structuredClone(context.rows);
  for (const receipts of [[unknown,received,received],[received,unknown,{...received,status:'failed'}]]) {
    const replay = performancePlan({...plan,receipts},context);
    assert.deepEqual(replay.completed,['A']);
    assert.deepEqual(replay.batches,[]);
    assert.equal(replay.clips.length,3);
    assert.deepEqual(context.rows,original);
  }
  assert.match(performancePlan({...plan,receipts:[{...received,inputSha:'b'.repeat(64)}]},context).blocked[0].reason,/摘要/);

  for (const link of [{phase:'upgrade',draft_id:'O'},{supersedes:'O'}]) {
    const prior = {...original[0],phase:'draft'};
    const next = {...original[0],order_id:'N',...link};
    const later = {...received,orderId:'N',cuts:[0,72,180,240]};
    const updated = {...plan,tasks:[{...task,orderId:'N'}],receipts:[later,received,unknown]};
    const rows = [prior,original[1],next];
    assert.equal(performancePlan(updated,{...context,rows}).clips.length,0);
    rows.push({...original[1],order_id:'N'});
    const replay = performancePlan(updated,{...context,rows});
    assert.deepEqual(replay.completed,['A']);
    assert.equal(replay.clips[2].sourceStart,180);
    assert.ok(replay.clips.every(c=>c.orderId==='N'));
    assert.deepEqual(performancePlan({...plan,receipts:[received]},{...context,rows}).completed,[]);
    assert.equal(performancePlan(updated,{...context,rows:[...rows,{...prior,order_id:'other'}]}).clips.length,0);
  }
});
