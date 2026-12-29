import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { createTempEnv, runVs } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { countPassthroughFrames, runFfmpegCommand } from '../scripts/lib/frames.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { decodeMix } from '../scripts/lib/accept.mjs';

test('《开灯》按实收乱序滚剪、跨节拍听音、替换与失败恢复', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const { root,env,cleanup } = createTempEnv();
  t.after(cleanup);
  const file = name => join(root,name);
  const json = (name,data) => writeFileSync(file(name),JSON.stringify(data));
  const read = name => JSON.parse(readFileSync(file(name)));
  const ff = (...args) => runFfmpegCommand('ffmpeg',['-v','error',...args]);
  const media = path => ({ path,sha256:sha256File(file(path)) });
  const timeline = ['旧屋','楼梯','新屋'].map((id,i) => ({
    id,segment:String(i+1),version:1,fps:24,start:i*240,end:(i+1)*240,dependsOn:[],
    cues:i ? [] : [{ id:'我来吧',speaker:'父亲',start:48,end:96,shot:id }],
    beats:i ? undefined : [0,72,168].map((start,j) => ({ id:String(j),sourceShot:id,start,end:[72,168,240][j] })),
  }));
  json('film.json',{fps:24});
  json('shots.json',timeline.map(s => ({ ...s,start_sec:s.start/24,end_sec:s.end/24 })));
  const rows = [];
  function receive(i,n=i,frames=240) {
    const { id:shot,segment } = timeline[i];
    const path = n+'.mp4';
    ff('-f','lavfi','-i','testsrc2=size=160x90:rate=24','-vf','hue=h='+n*70,'-frames:v',String(frames),file(path));
    const orderId = 'order-'+n;
    rows.push({type:'order',shot,segment,version:1,order_id:orderId,phase:'draft',step:'video'},
      {type:'collect',order_id:orderId,files:[media(path)]});
    writeFileSync(file('orders.jsonl'),rows.map(r => JSON.stringify(r)).join('\n'));
    return { shot,orderId,version:1,usage:'candidate',verified:true,sha256:media(path).sha256,
      frames:240,cuts:i ? [0,240] : [0,72,168,240] };
  }
  function tone(kind,hz,start,end) {
    const path = kind+hz+'.wav';
    ff('-f','lavfi','-i','sine=f='+hz+':r=48000:d='+(end-start),'-af','adelay='+start*1000+',apad=whole_dur=30',file(path));
    return {kind,...media(path)};
  }
  const tracks = [tone('dialogue',440,2,4),tone('ambience',600,0,1),tone('foley',880,12,13),tone('music',1200,21,25)];
  const plan = { usage:'candidate',version:1,fps:24,frames:720,width:160,height:90,timeline,
    tracks,receipts:[receive(2)],silence:[{start:120,end:240}] };
  function run(patch={},fail=false,flags=[]) {
    json('input.json',{...plan,...patch});
    const r = runVs(['assemble','--film',root,'--candidate','input.json','--json','--min-free-bytes','1',...flags],env);
    if (fail) { assert.notEqual(r.status,0,r.stdout); return r.stderr; }
    assert.equal(r.status,0,r.stderr+r.stdout);
    return JSON.parse(r.stdout);
  }
  assert.equal(run().frames,240);
  plan.receipts.push(receive(0));
  const partial = run();
  assert.equal(partial.frames,480);
  assert.deepEqual(partial.gaps,[{id:'楼梯',start:240,end:480}]);
  assert.equal(partial.parts[1].start,480);
  assert(!partial.complete && !partial.review && !partial.file);
  plan.receipts.push(receive(1));
  const all = run();
  assert(all.complete && !existsSync(file('edit/master.mov')));
  const movie = file(all.file);
  const {frameCount,probe} = countPassthroughFrames(movie);
  assert.deepEqual([frameCount,probe.video.fps,probe.duration_sec],[720,24,30]);
  assert.equal(decodeMix(movie),all.review.mix);
  assert.deepEqual(read('candidates/'+all.edl).map(c => c.start),[0,72,168,240,480]);
  const pcm = runFfmpegCommand('ffmpeg',['-v','error','-i',movie,'-map','0:a','-ac','1','-f','s16le','-'],{encoding:null}).stdout;
  const amplitude = (hz,f) => {
    let sum = 0;
    for (let i=0;i<2000;i++) sum += pcm.readInt16LE((f*2000+i)*2)*Math.sin(2*Math.PI*hz*(f*2000+i)/48000);
    return sum/1000;
  };
  for (const [hz,f] of [[440,71],[440,72],[600,5],[880,300],[1200,540]]) assert(amplitude(hz,f)>500);
  for (let f=48;f<96;f++) assert(Math.abs(amplitude(440,f)-amplitude(440,48))<25);
  assert(!pcm.subarray(120*4000,240*4000).some(Boolean));
  assert.deepEqual(run().checks,[]);
  const onlyMusic = run({tracks:tracks.slice(-1)});
  assert(!onlyMusic.complete && !onlyMusic.review && !onlyMusic.file);
  assert.equal(run().key,all.key);
  const before = sha256File(file('candidates/current.json'));
  for (const patch of [{expectedMix:'0'.repeat(64)},{usage:'delivery'},{version:2},
    {receipts:[{...plan.receipts[0],orderId:'unknown'}]}, {receipts:[{...plan.receipts[0],card:'old'}]},
    {frames:719,complete:true}]) run(patch,true);
  run({},true,['--est-gb','999999999']);
  assert.equal(sha256File(file('candidates/current.json')),before);
  plan.receipts[2] = receive(1,3);
  const changed = run();
  assert.deepEqual(changed.reused,['旧屋','新屋']);
  assert.deepEqual(changed.changed,[{id:'楼梯',start:240,end:480}]);
  assert(changed.checks.includes('seam:旧屋→楼梯') && changed.checks.includes('seam:楼梯→新屋'));
  tracks[2] = tone('foley',960,12,13);
  const remixed = run();
  assert.equal(remixed.reused.length,3);
  assert.deepEqual(remixed.changed,changed.changed);
  assert(!remixed.checks.some(c => c.startsWith('picture:')));
  assert.notEqual(remixed.review.mix,all.review.mix);
  plan.receipts[2] = receive(1,4,239);
  run({},true);
  assert.equal(read('candidates/current.json').key,remixed.key);
  assert.equal(sha256File(movie),all.review.sha256);
});

test('60 fps 的两秒候选不能把十秒混音截短后报完整', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const { root,env,cleanup } = createTempEnv();
  t.after(cleanup);
  const file = name => join(root,name);
  const json = (name,data) => writeFileSync(file(name),JSON.stringify(data));
  const shot = { id:'S',segment:'1',version:1,fps:60,start:0,end:120,cues:[],dependsOn:[] };
  json('film.json',{fps:60});
  json('shots.json',[{...shot,start_sec:0,end_sec:2}]);
  runFfmpegCommand('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=60:duration=2',file('source.mp4')]);
  const sha256 = sha256File(file('source.mp4'));
  writeFileSync(file('orders.jsonl'),[
    {type:'order',phase:'draft',step:'video',order_id:'O',shot:'S',segment:'1',version:1},
    {type:'collect',order_id:'O',files:[{path:'source.mp4',sha256}]},
  ].map(row => JSON.stringify(row)).join('\n'));
  for (const seconds of [2,10]) {
    const path = seconds+'.wav';
    runFfmpegCommand('ffmpeg',['-v','error','-f','lavfi','-i','sine=r=48000:d='+seconds,file(path)]);
    const approvedMix = sha256File(file(path));
    json('plan.json',{usage:'candidate',version:1,fps:60,frames:120,width:160,height:90,timeline:[shot],
      receipts:[{usage:'candidate',version:1,shot:'S',orderId:'O',cuts:[0,120],frames:120,sha256,verified:true}],
      approvedMix,requiredTracks:['ambience'],tracks:[{kind:'mix',approved:true,version:1,usage:'candidate',
        includes:['ambience'],path,sha256:approvedMix}]});
    const r = runVs(['assemble','--film',root,'--candidate','plan.json','--min-free-bytes','1','--json'],env);
    if (seconds === 2) {
      assert.equal(r.status,0,r.stderr);
      assert.equal(JSON.parse(r.stdout).complete,true);
    } else {
      assert.notEqual(r.status,0);
      assert.match(r.stderr+r.stdout,/音轨未按全片时码对齐/);
    }
  }
});

test('候选计划与制作镜段号不一致时退出 2 并定位镜号', t => {
  const { root, env, cleanup } = createTempEnv();
  t.after(cleanup);
  const save = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  const shot = { id: 'S07', version: 1, segment: '1', start_sec: 0, end_sec: 1 };
  save('film.json', { fps: 24 });
  save('shots.json', [shot]);
  writeFileSync(join(root, 'orders.jsonl'), '');
  save('plan.json', { usage: 'candidate', width: 160, height: 90, fps: 24, version: 1, frames: 24, receipts: [],
    timeline: [{ ...shot, segment: '2', fps: 24, start: 0, end: 24, dependsOn: [], cues: [] }] });
  const result = runVs(['assemble', '--film', root, '--candidate', 'plan.json', '--min-free-bytes', '1', '--json'], env);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.match(result.stderr + result.stdout, /S07.*segment/);
});

test('非迁入片只取本段同版订单，真静帧即使实收也不能入剪', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const { root, env, cleanup } = createTempEnv();
  t.after(cleanup);
  const save = (name, data) => writeFileSync(join(root, name), JSON.stringify(data));
  const shot = { id: 'S01', segment: '1', version: 1, fps: 24, start: 0, end: 24, dependsOn: [], cues: [] };
  save('film.json', { fps: 24 });
  save('shots.json', [{ ...shot, start_sec: 0, end_sec: 1 }]);
  function run(input, segment, version) {
    const path = input + '.mp4';
    runFfmpegCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', input + '=s=160x90:r=24:d=1',
      '-y', join(root, path)]);
    const sha256 = sha256File(join(root, path));
    writeFileSync(join(root, 'orders.jsonl'), [
      { type: 'order', phase: 'draft', step: 'video', order_id: 'O', shot: shot.id, segment, version },
      { type: 'collect', order_id: 'O', files: [{ path, sha256 }] },
    ].map(row => JSON.stringify(row)).join('\n'));
    save('plan.json', { usage: 'candidate', version: 1, fps: 24, frames: 24, width: 160, height: 90,
      timeline: [shot], receipts: [{ usage: 'candidate', version: 1, shot: shot.id, orderId: 'O',
        cuts: [0, 24], frames: 24, sha256, verified: true }] });
    return runVs(['assemble', '--film', root, '--candidate', 'plan.json', '--min-free-bytes', '1', '--json'], env);
  }
  const good = run('testsrc2', '1', 1);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).frames, 24);
  for (const result of [run('testsrc2', '2', 1), run('testsrc2', '1', 2)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr + result.stdout, /缺当前分段的同版草稿订单/);
  }
  const still = run('color', '1', 1);
  assert.equal(still.status, 1);
  assert.match(still.stderr + still.stdout, /静帧不能冒充动态稿/);
});
