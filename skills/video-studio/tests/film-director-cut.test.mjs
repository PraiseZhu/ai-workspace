import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as board } from '../../film-board/scripts/lib/flow.mjs';
import { mapPerformanceCuts } from '../scripts/lib/performance-plan.mjs';
import { decodeMix, listG3CoverageFiles, nextStudioVersion } from '../scripts/lib/accept.mjs';
import { sha256File, sha256Json } from '../scripts/lib/film.mjs';
import { recordIntent } from '../scripts/lib/intent.mjs';
import { makeAcceptReadyFilm, md5Of, signGate } from './fixtures/accept/make-film.mjs';
import { createTempEnv, runVs as renderVs } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

test('开灯 720 帧离线演练：原预演、入剪表、盲听与两份终稿分别重读', async t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const tmp = createTempEnv('vs-director-');
  t.after(() => tmp.cleanup());
  const { filmDir, signing, env, runVs } = makeAcceptReadyFilm(tmp.root,tmp.env,{signG3:false});
  const abs = file => join(filmDir,file);
  const save = (file,data) => writeFileSync(abs(file),JSON.stringify(data));
  const read = file => JSON.parse(readFileSync(abs(file)));
  const ff = (...args) => execFileSync('ffmpeg',['-nostdin','-v','error','-y',...args]);
  function cli(args,code=0) {
    const res = runVs([...args,'--film',filmDir,'--json'],env);
    assert.equal(res.status,code,res.stdout+res.stderr);
    return JSON.parse(res.stdout);
  }
  const ids = ['A','B','C'];
  const scenes = ['旧屋','楼梯','新屋'];
  const line = {speaker:'父亲',text:'我来吧'};
  const facts = ['递歪星灯','刮破','贴蓝补丁','保留旧灯'].map((value,i) => ({id:'e'+i,value}));
  const dir = abs('v1');
  board('start',dir,['开灯','下雨','回家']);
  board('pick',dir,{choice:1,record:'离线选择',locks:{facts,lines:[{id:'A',...line}]}});
  const clips = [],timeline = [],receipts = [],orders = [];
  mkdirSync(abs('production'));
  const shots = ids.map((id,i) => {
    const source = abs('production/'+id+'.mp4');
    const audio = abs(id+'.wav');
    const image = abs(id+'.png');
    const bg = ['gray','brown','navy'][i];
    const boxes = ['drawbox=x=60:y=20:w=38:h=54:color=yellow:t=fill',
      'drawbox=x=68:y=30:w=13:h=3:color=red:t=fill','drawbox=x=72:y=25:w=3:h=14:color=red:t=fill'];
    if (i) boxes.push('drawbox=x=65:y=52:w=20:h=4:color=black:t=fill');
    if (i) boxes.push("drawbox=x=63:y=50:w=24:h=8:color=blue:t=fill:enable='gte(t,"+(i===1?5:0)+")'");
    if (i===2) boxes.push('drawbox=x=116:y=32:w=20:h=36:color=cyan:t=fill');
    ff('-f','lavfi','-i','color=c='+bg+':s=160x90:r=24:d=10','-vf',boxes.join(',')+
      ",crop=144:90:8+8*sin(t):0",'-c:v','libx264',source);
    ff('-i',source,'-frames:v','1',image);
    ff('-f','lavfi','-i','sine=frequency='+(440+i*90)+':duration=0.75:sample_rate=48000',audio);
    const images = [{file:image,final:true}];
    if (i===1) {
      ff('-ss','6','-i',source,'-frames:v','1',abs('patch.png'));
      images.push({file:abs('patch.png'),final:true});
    }
    if (images.length === 1) images.push(images[0]);
    const shot = {id,version:1,fps:24,segment:String(i+1),start:i*240,end:(i+1)*240,
      beats:[{id:'beat',start:0,end:240,sourceShot:id}],dependsOn:[],cues:i?[]:[{id:'A',shot:id,start:0,end:18,...line}]};
    const receipt = {shot:id,usage:'candidate',verified:true,frames:240,cuts:[0,240],
      orderId:'fixture'+i,version:1,sha256:sha256File(source)};
    if (i===0) {
      shot.beats = [{id:'offer',start:0,end:72,sourceShot:'A'},
        {id:'receive',start:72,end:240,sourceShot:'A-reaction'}];
      receipt.cuts = [0,72,240];
    }
    timeline.push(shot);
    receipts.push(receipt);
    orders.push({type:'order',phase:'draft',step:'video',order_id:receipt.orderId,shot:id,segment:shot.segment,version:1},
      {type:'collect',order_id:receipt.orderId,files:[{path:id+'.mp4',sha256:receipt.sha256}]});
    clips.push(...mapPerformanceCuts(shot,receipt));
    return {id,scene:scenes[i],seconds:10,action:['孩子递灯','灯破后补好','父亲保留旧灯'][i],
      images,audio,lines:i?[]:[line]};
  });
  const cut = board('preview',dir,{shots,storyChoice:{fps:24,changes:[],
    events:facts.map((f,i) => ({...f,shot:['A','B','B','C'][i],image:i===2?1:0}))}});
  board('approve',dir,{approved:true,version:1,record:'演练',movie:cut.movie});
  const { review } = board('check',dir);
  assert.deepEqual(review.timeline.map(r => [r.start,r.end]),[[0,240],[240,480],[480,720]]);
  const approved = sha256File(abs('v1/approved.json'));
  const preview = {folder:'v1',approved};
  const master = 'edit/master.mov', delivery = 'edit/delivery.mp4';
  save('production/film.json',{fps:24});
  save('production/shots.json',timeline.map(s => ({...s,start_sec:s.start/24,end_sec:s.end/24})));
  writeFileSync(abs('production/orders.jsonl'),orders.map(o => JSON.stringify(o)).join('\n'));
  const tracks = ['dialogue','ambience','foley','music'].map((kind,i) => {
    const path = kind+'.wav';
    const file = abs('production/'+path);
    ff('-f','lavfi','-i','sine=r=48000:f='+(440+i*90)+':d='+(i?30:0.75),'-af','apad=whole_dur=30',file);
    return {kind,path,sha256:sha256File(file)};
  });
  save('production/input.json',{usage:'candidate',version:1,fps:24,width:144,height:90,frames:720,
    timeline,receipts,tracks});
  const assemble = () => runVs(['assemble','--film',abs('production'),'--candidate','input.json',
    '--min-free-bytes','1','--json'],env);
  const assembled = assemble();
  assert.equal(assembled.status,0,assembled.stdout+assembled.stderr);
  const output = JSON.parse(assembled.stdout);
  assert.equal(output.complete,true);
  const rough = 'production/'+output.file;
  assert.equal(output.review.sha256,sha256File(abs(rough)));
  assert.equal(output.review.mix,decodeMix(abs(rough)));
  assert.deepEqual(read('production/candidates/'+output.edl).map(({path,...c}) => c),clips);
  // 由终稿装配入口读取同一张带来源的剪辑表，不让候选充当交付文件。
  ff('-i',abs(rough),'-vn','-c:a','pcm_s16le',abs('mix.wav'));
  for (const c of clips.filter(c => c.shot==='A')) {
    ff('-i',abs('production/A.mp4'),'-vf','trim=start_frame='+c.start+':end_frame='+c.end+
      ',setpts=PTS-STARTPTS',abs(c.beat+'.mp4'));
  }
  const finalEdit = {schema:3,fps:24,resolution:'144x90',audio_track:'mix.wav',
    clips:clips.map(c => ({...c,file:c.shot==='A'?c.beat+'.mp4':'production/'+c.shot+'.mp4',expected_frames:c.end-c.start}))};
  save('edit/edl.json',finalEdit);
  const rendered = renderVs(['assemble','--film',filmDir,'--overwrite','--min-free-bytes','1','--json'],env);
  assert.equal(rendered.status,0,rendered.stdout+rendered.stderr);
  const version = nextStudioVersion(filmDir);
  const rows = clips.map(({shot:id,sourceShot,start,end,sha256},i) => ({ id,sourceShot,start,end,sha256,
    props:[{subject:'灯',frame:i===1?120:undefined,state:i?{}:{star:true}}],
    expected_events:id==='B'?[{subject:'灯',frame:240,reason:'刮破',state:{tear:true}},
      {subject:'灯',frame:360,reason:'修补',state:{patch:'蓝'}}]:[] }));
  function inspect(movie,usage) {
    const plan = usage+'-'+movie.split('/').at(-1)+'.json';
    save(plan,{movie,usage,version,fps:24,rows,approved,cut:sha256Json(usage === 'delivery' ? finalEdit.clips : clips),
      lines:[{...line,id:'A',intent:'体谅',start:0,end:18}]});
    const qc = (sub,data,code) => {
      if (data) save('observation.json',data);
      return cli(['qc',sub,'--cross',plan,...(data?['--vision',abs('observation.json')]:[])],code);
    };
    const {key,original,views} = qc('pack');
    assert.doesNotMatch(JSON.stringify(views),/体谅|父亲|我来吧/);
    assert.equal(original.picture,sha256File(abs(movie)));
    const first = {key,listener:'独立观察',listened:true,seenAnswer:false,speed:1,words:'父亲留下旧灯',start:0,end:720};
    const heard = {...first,original,words:'我来吧',speaker:'父亲',attitude:'关心',frame:7,accent:'来字轻声',end:18};
    const {locked,samples,folderPath} = qc('record',{...first,lines:[heard]});
    if (usage==='candidate') {
      const repeat = runVs(['qc','record','--film',filmDir,'--cross',plan,'--vision',abs('observation.json'),'--json'],env);
      assert.notEqual(repeat.status,0);
      assert.match(repeat.stdout+repeat.stderr,/EEXIST/);
    }
    assert.deepEqual(samples.map(s => s.frame),[36,120,240,360,600]);
    assert.equal(new Set(samples.map(s => s.image)).size,5);
    for (const s of samples) assert.equal(s.image,sha256File(join(folderPath,s.frame+'.png')));
    const observations = samples.map(({frame}) => ({frame,subject:'灯',visible:true,evidence:'离线观察',
      state:{star:true,...(frame>=240?{tear:true}:{}),...(frame>=360?{patch:'蓝'}:{})}}));
    const comparison = {key,locked,
      facts:facts.map(({id,value},i) => ({id,frame:[120,240,360,600][i],matches:true,evidence:value})),
      seams:[72,240,480].map(frame => ({frame,picture:'转场连贯',sound:'整句未切断',matches:true})),
      reviewer:'对照人',observations,pending:[],lines:[{matches:true,basis:'尾音轻'}]};
    if (usage==='candidate') {
      const missing = structuredClone(comparison);
      missing.seams.pop();
      assert.equal(qc('report',missing,3).seams.at(-1).status,'waiting');
      const wrong = structuredClone(comparison);
      wrong.observations.at(-1).state.patch = false;
      assert.equal(qc('report',wrong,3).first.frame,600);
    }
    const report = qc('report',comparison);
    assert.ok(report.ok);
    return {ref:{plan,comparison,digest:sha256Json(report)},original};
  }
  const candidate = inspect(rough,'candidate');
  candidate.ref.current = 'production/candidates/current.json';
  const finals = {}, studio = {};
  const edit = {...finalEdit,cross:{preview,candidate:candidate.ref,finals,
    revision:{locks:{facts,lines:[{id:'A',...line}]},note:'调整剪点与混音'}}};
  for (const path of [master,delivery]) {
    const final = inspect(path,'delivery');
    finals[path] = final.ref;
    studio[path] = {role:'BUILD',simulated:true,usage:'delivery',result:'pass',version,sha256:final.original.picture,
      mix:final.original.mix,at:Date.now(),pending:[],fullReplay:true,versions:{candidate:{...candidate.original,edl:output.review.edit},
        preview:{approved,version:1,picture:review.movie,mix:decodeMix(abs('v1/board/preview.mp4'))},delivery:final.original}};
  }
  for (const verdict of Object.values(studio)) verdict.edit = sha256Json(edit);
  save('edit/edl.json',{...edit,studio});
  const qc = read('qc/S06/v2/report.json');
  qc.inputs[0].sha256 = sha256File(abs(master));
  save('qc/S06/v2/report.json',qc);
  recordIntent(filmDir,'add',{id:'a',quote:'保留旧灯',message:'m1'});
  recordIntent(filmDir,'answer',{id:'a',status:'已做',evidence:master});
  signGate(signing,filmDir,'g3',listG3CoverageFiles(filmDir));
  cli(['cloud','record','--file',delivery,'--drive-id','offline','--md5',md5Of(abs(delivery))]);
  const result = cli(['accept','--sessions-closed']);
  assert.equal(result.items.length,11);
  await t.test('SC4 授权内剪点和混音修订沿用原确认，离线终验只记演练', () => {
    assert.equal(result.verdict,'rehearsal_pass');
    assert.equal(result.code,'REHEARSAL_PASS');
    assert.equal(result.simulated,true);
    assert.equal(result.production,false);
    assert.equal(result.record_file,null);
    assert.equal(result.archive_verification.delivery_verified,false);
    assert.equal(result.archive_verification.reclaim_eligible_after_restore_verify,false);
    assert.equal(result.archive_verification.recovery_index_dir,null);
    assert.deepEqual(readdirSync(filmDir).includes('acceptance') ?
      readdirSync(abs('acceptance')).filter(f => /^accept-\d+\.json$/.test(f)) : [],[]);
    assert.equal(result.items[7].confirmation,undefined);
    assert.equal(nextStudioVersion(filmDir),version+1);
  });
  t.diagnostic(JSON.stringify(result.items[7].fingerprints.delivery[0].versions));
  // 每例独立复制原版媒体和观察，按同一版本重新签批。只允许交付件核验失败。
  const cases = [
    ['缺完整重播', e => { delete e.studio[delivery].fullReplay; }, /完整重播/],
    ['调错预演', (_,file) => cpSync(abs(rough),file('v1/board/preview.mp4')), /预演不能顶替粗剪/],
    ['把候选复看当精修', e => { e.cross.finals[delivery] = e.cross.candidate; }, /精修不能使用候选用途/],
    ['混入另一版候选回执', e => { e.studio[delivery].versions.candidate.version++; }, /三版/],
    ['核心问题未决', e => { e.studio[delivery].pending = ['保留旧灯的结局待核']; }, /未决项/],
    ['超范围修改结局回原分镜确认', e => { e.cross.revision.locks.facts.at(-1).value = '改留新灯'; }, /分镜确认/, 'film-board'],
  ];
  for (const [name,change,reason,entry] of cases) {
    await t.test('SC' + (entry ? '4 ' : '3 ') + name, () => {
      const isolated = createTempEnv('vs-one-change-');
      try {
        const f = makeAcceptReadyFilm(isolated.root,isolated.env,{signG3:false});
        const file = path => join(f.filmDir,path);
        const copy = read('edit/edl.json');
        for (const path of ['edit','production','v1','qc/cross','qc/S06/v2/report.json',
          copy.cross.candidate.plan,...Object.values(copy.cross.finals).map(r => r.plan)]) {
          cpSync(abs(path),file(path),{recursive:true});
        }
        recordIntent(f.filmDir,'add',{id:'a',quote:'保留旧灯',message:'m1'});
        recordIntent(f.filmDir,'answer',{id:'a',status:'已做',evidence:master});
        change(copy,file);
        const {studio:receipts,...revised} = copy;
        for (const receipt of Object.values(receipts)) receipt.edit = sha256Json(revised);
        writeFileSync(file('edit/edl.json'),JSON.stringify(copy));
        assert.equal(nextStudioVersion(f.filmDir),version);
        signGate(f.signing,f.filmDir,'g3',listG3CoverageFiles(f.filmDir));
        const run = args => f.runVs([...args,'--film',f.filmDir,'--json'],f.env);
        const archive = run(['cloud','record','--file',delivery,'--drive-id','offline','--md5',md5Of(file(delivery))]);
        assert.equal(archive.status,0,archive.stderr);
        const res = run(['accept','--sessions-closed']);
        const checked = JSON.parse(res.stdout);
        assert.equal(res.status,2,name+' 应被拒绝');
        assert.deepEqual(checked.failed,[8],JSON.stringify(checked.items.filter(i => i.status !== 'pass')));
        assert.deepEqual(checked.not_ready,[]);
        assert.match(checked.items[7].detail,reason);
        if (entry) assert.equal(checked.items[7].confirmation,entry);
      } finally {
        isolated.cleanup();
      }
    });
  }
  const active = read(candidate.ref.current);
  save(candidate.ref.current,{...active,complete:false});
  assert.ok(cli(['accept','--sessions-closed'],2).failed.includes(8));
  save(candidate.ref.current,active);
  // 只换楼梯，旧屋和新屋仍引用原素材。新包必须重新交回两侧剪点、远端状态及实际听评。
  ff('-i',abs('production/B.mp4'),'-vf','eq=brightness=0.05',abs('production/revised.mp4'));
  const sha256 = sha256File(abs('production/revised.mp4'));
  const input = read('production/input.json');
  Object.assign(input.receipts[1],{orderId:'replacement',sha256});
  orders.push({...orders[2],order_id:'replacement'},
    {type:'collect',order_id:'replacement',files:[{path:'revised.mp4',sha256}]});
  writeFileSync(abs('production/orders.jsonl'),orders.map(o => JSON.stringify(o)).join('\n'));
  save('production/input.json',input);
  const again = assemble();
  assert.equal(again.status,0,again.stdout+again.stderr);
  const changed = JSON.parse(again.stdout);
  assert.deepEqual(changed.reused,['A','C']);
  assert.ok(changed.checks.includes('seam:A→B') && changed.checks.includes('seam:B→C'));
  assert.ok(cli(['accept','--sessions-closed'],2).failed.includes(8));
  rows[2].sha256 = sha256;
  clips[2].sha256 = sha256;
  const updated = inspect('production/'+changed.file,'candidate');
  assert.notEqual(updated.ref.digest,candidate.ref.digest);
  save('stale.json',candidate.ref.comparison);
  const stale = runVs(['qc','report','--film',filmDir,'--cross',updated.ref.plan,'--vision',abs('stale.json'),'--json'],env);
  assert.notEqual(stale.status,0);
  assert.match(stale.stdout+stale.stderr,/同版独立观察/);
});

test('SC4 缺件演练仍隔离失败记录，不能写进正式账本', t => {
  const tmp = createTempEnv('vs-rehearsal-');
  t.after(() => tmp.cleanup());
  const {filmDir,runVs,env} = makeAcceptReadyFilm(tmp.root,tmp.env,{signG3:false});
  const file = name => join(filmDir,name);
  renameSync(file('edit/delivery.mp4'),file('withheld.mp4'));
  for (const marker of [{cross:{simulated:true}},{studio:{'edit/master.mov':{simulated:true}}}]) {
    writeFileSync(file('edit/edl.json'),JSON.stringify({schema:3,...marker}));
    const res = runVs(['accept','--film',filmDir,'--sessions-closed','--json'],env);
    assert.equal(res.status,2,res.stdout+res.stderr);
    const result = JSON.parse(res.stdout);
    assert.equal(result.items[7].status,'fail');
    assert.match(result.items[7].detail,/交付版/);
    assert.equal(result.code,'REHEARSAL_FAIL');
    assert.equal(result.production,false);
    assert.equal(result.record_file,null);
    assert.deepEqual(readdirSync(filmDir).includes('acceptance') ?
      readdirSync(file('acceptance')).filter(f => /^accept-\d+\.json$/.test(f)) : [],[]);
  }
});
