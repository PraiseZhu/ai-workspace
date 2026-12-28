import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as board } from '../../film-board/scripts/lib/flow.mjs';
import { mapPerformanceCuts } from '../scripts/lib/performance-plan.mjs';
import { decodeMix, listG3CoverageFiles, nextStudioVersion } from '../scripts/lib/accept.mjs';
import { sha256File, sha256Json } from '../scripts/lib/film.mjs';
import { recordIntent } from '../scripts/lib/intent.mjs';
import { makeAcceptReadyFilm, md5Of, signGate } from './fixtures/accept/make-film.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';

test('开灯 720 帧离线演练：原预演、入剪表、盲听与两份终稿分别重读', t => {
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
  const clips = [];
  const shots = ids.map((id,i) => {
    const source = abs(id+'.mp4');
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
    clips.push(...mapPerformanceCuts({id,version:1,fps:24,segment:String(i+1),start:i*240,end:(i+1)*240,
      beats:[{id:'beat',start:0,end:240,sourceShot:id}],dependsOn:[],cues:i?[]:[{id:'A',start:0,end:18,...line}]},
    {shot:id,verified:true,frames:240,cuts:[0,240],orderId:'fixture'+i,version:1,sha256:sha256File(source)}));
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
  const rough = 'rough.mp4';
  ff(...ids.flatMap(id => ['-i',abs(id+'.mp4')]),'-f','lavfi','-i','sine=frequency=380:duration=30',
    '-filter_complex','[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]','-map','[v]','-map','3:a','-c:v','libx264',abs(rough));
  ff('-i',abs(rough),'-vf','eq=brightness=0.03','-c:a','pcm_s16le',abs(master));
  ff('-i',abs(master),'-c:v','libx264','-c:a','aac',abs(delivery));
  const version = nextStudioVersion(filmDir);
  const rows = clips.map(({shot:id,start,end,sha256},i) => ({ id,start,end,sha256,
    props:[{subject:'灯',state:i?{}:{star:true}}],
    expected_events:i===1?[{subject:'灯',frame:240,reason:'刮破',state:{tear:true}},
      {subject:'灯',frame:360,reason:'修补',state:{patch:'蓝'}}]:[] }));
  function inspect(movie,usage) {
    const plan = usage+'-'+movie.split('/').at(-1)+'.json';
    save(plan,{movie,usage,version,fps:24,rows,approved,cut:sha256Json(clips),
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
    assert.deepEqual(samples.map(s => s.frame),[120,240,360,600]);
    assert.equal(new Set(samples.map(s => s.image)).size,4);
    for (const s of samples) assert.equal(s.image,sha256File(join(folderPath,s.frame+'.png')));
    const observations = samples.map(({frame}) => ({frame,subject:'灯',visible:true,evidence:'离线观察',
      state:{star:true,...(frame>=240?{tear:true}:{}),...(frame>=360?{patch:'蓝'}:{})}}));
    const comparison = {key,locked,
      facts:facts.map(({id,value},i) => ({id,frame:[120,240,360,600][i],matches:true,evidence:value})),
      seams:[240,480].map(frame => ({frame,picture:'转场连贯',sound:'整句未切断',matches:true})),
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
  const finals = {}, studio = {};
  const edit = {schema:3,fps:24,clips,cross:{preview,candidate:candidate.ref,finals}};
  for (const path of [master,delivery]) {
    const final = inspect(path,'delivery');
    finals[path] = final.ref;
    studio[path] = {role:'BUILD',usage:'delivery',result:'pass',version,sha256:final.original.picture,
      mix:final.original.mix,at:Date.now(),pending:[],fullReplay:true,versions:{candidate:candidate.original,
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
  assert.equal(result.verdict,'pass');
  t.diagnostic(JSON.stringify(result.items[7].fingerprints.delivery[0].versions));
  writeFileSync(abs(rough),'stale');
  assert.ok(cli(['accept','--sessions-closed'],2).failed.includes(8));
});
