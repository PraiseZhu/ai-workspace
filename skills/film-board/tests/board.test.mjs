import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { run } from '../scripts/lib/flow.mjs';
import { timeScript } from '../scripts/lib/timing.mjs';
import { split, validateFrames, exportShots } from '../scripts/lib/segments.mjs';

const line = text => ({ speaker: 'A', text });
const shot = (id, seconds, scene = 'A') => ({ id, scene, action: '色块移动', seconds, lines: [] });
const approval = { approved: true, record: '模拟确认', version: 1 };

function setup(t) {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'board-'));
  t.after(() => rmSync(root, { recursive: true }));
  const dir = join(root, 'v1');
  assert.throws(() => run('start', dir, ['甲', '乙', '乙']));
  assert.equal(run('start', dir, ['甲', '乙', '丙']).wait, '挑方向');
  assert.throws(() => run('preview', dir, {}), /pick.json/);
  assert.throws(() => run('pick', dir, { choice: 4, record: '模拟' }));
  assert.equal(run('pick', dir, { choice: 2, record: '模拟选择' }).next, '剧本');
  assert.throws(() => run('approve', dir, approval), /board.json/);
  return dir;
}

test('SC1 唯一触发词，不能跳过选择或粗片', t => {
  assert.match(readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'), /^trigger: 定分镜$/m);
  setup(t);
});

test('SC2 中文 4 字一秒，英文 5 词两秒，混排、改语速及全镜累计', () => {
  const s = shot('S1', 3);
  s.lines = [line('红黄蓝绿。'), line('red blue green black white')];
  assert.deepEqual(timeScript({ shots: [s] }).map(l => l.seconds), [1, 2]);
  assert.deepEqual(timeScript({ shots: [s], rates: { zh: 8, en: 5 } }).map(l => l.seconds), [0.5, 1]);
  s.seconds = 2;
  assert.throws(() => timeScript({ shots: [s] }), /S1.*删3词或加1秒/);
  s.lines = [line('一二三四五六七八九十')];
  assert.throws(() => timeScript({ shots: [s] }), /删2字或加0.5秒/);
  s.lines = [line('一二 red')];
  assert.equal(timeScript({ shots: [s] })[0].seconds, 0.9);
  assert.throws(() => timeScript({ shots: [s], rates: { zh: 0 } }));
});

test('SC3 按场景切，回退避开短尾，检查两端和跨段图片', () => {
  const segments = split([shot('a', 20), shot('b', 10), shot('c', 5), shot('d', 10, 'B')]);
  assert.deepEqual(segments.map(s => s.duration_sec), [20, 15, 10]);
  assert.equal(split([shot('a', 30)])[0].duration_sec, 30);
  assert.throws(() => split([shot('a', 9), shot('b', 10, 'B')]));
  assert.throws(() => split([shot('a', 31)]));
  const frames = ['a', 'b', 'c', 'd'].map(id => ({ id, images: [{ sha256: id }] }));
  assert.throws(() => validateFrames(segments, frames), /缺尾帧/);
  frames[0].images.push({ sha256: 'b' });
  frames[3].images.push({ sha256: 'e' });
  assert.throws(() => validateFrames(segments, frames), /未定稿/);
  frames[0].images[1].final = frames[1].images[0].final = true;
  validateFrames(segments, frames);
  frames[2].images.push({ sha256: 'b', final: false });
  assert.throws(() => validateFrames(segments, frames), /未定稿/);
});

test('SC4 缺素材报镜号，超时不落分段表', t => {
  const dir = setup(t);
  const s = shot('S02', 10);
  s.lines = [line('一'.repeat(41))];
  assert.throws(() => run('preview', dir, { shots: [s] }), /超时/);
  s.lines = [];
  assert.throws(() => run('preview', dir, { shots: [s] }), /S02 缺分镜图/);
  const file = join(dir, 'test.png');
  writeFileSync(file, 'fixture');
  s.images = [{ file }, { file }];
  assert.throws(() => run('preview', dir, { shots: [s] }), /S02 缺配音/);
  assert(!existsSync(join(dir, 'board')));
});

const media = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version']).status === 0);
test('SC1/4/5 实拼两段，核对时长和四项交付，禁止覆盖', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, t => {
  const dir = setup(t);
  const audio = join(dir, 'tone.wav');
  const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', ...args]);
  ff('sine=duration=1', audio);
  const images = ['red', 'blue'].map(color => {
    const file = join(dir, color + '.png');
    ff('color=c=' + color + ':s=64x64', '-frames:v', '1', file);
    return { file, final: true };
  });
  const shots = [shot('S01', 10.125), shot('S02', 10, 'B')].map(s =>
    ({ ...s, images, audio, lines: [line('蓝色')] }));
  assert.equal(run('preview', dir, { shots }).wait, '看粗片');
  const folder = join(dir, 'board');
  const movie = join(folder, 'preview.mp4');
  const duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'csv=p=0', movie]));
  assert(Math.abs(duration - 20.125) <= 0.1);
  assert.equal(JSON.parse(readFileSync(join(folder, 'shots.json'))).shots[1].start_sec, 10.125);
  assert.throws(() => run('approve', dir, { ...approval, version: 2 }));
  assert.throws(() => run('approve', dir, { ...approval, record: '' }));
  assert(run('approve', dir, approval).complete);
  assert.throws(() => run('preview', dir, { shots }));
  assert.throws(() => run('approve', dir, approval));
  const path = join(dir, 'approved.json');
  const saved = JSON.parse(readFileSync(path));
  assert.deepEqual(Object.keys(saved), ['script', 'dialogue', 'frames', 'segments']);
  for (const key of Object.keys(saved)) {
    assert.equal(saved[key].version, 1);
    assert.deepEqual(saved[key].approval, approval);
    const broken = structuredClone(saved);
    delete broken[key];
    writeFileSync(path, JSON.stringify(broken));
    assert.throws(() => run('check', dir));
  }
  writeFileSync(path, JSON.stringify(saved));
  assert(run('check', dir).complete);
  writeFileSync(join(folder, 'image-0-0.png'), 'changed');
  assert.throws(() => run('check', dir), /素材已变/);
});

test('等一下：五镜草图按全片帧比较一秒特写，另试删结果镜', () => {
  const page = readFileSync(new URL('../references/script.md',import.meta.url),'utf8');
  const actions = [...page.split('## 把选择写成动作')[1].matchAll(/^([1-5])\. (.+)$/gm)];
  const shots = actions.map(([,n,action],i) => ({
    ...shot('S0'+n,[3,2.5,6.5,2.5,3.5][i]),
    action:action.replace(/担心迟到|决定|耐心|克制|犹豫/g,''),
    direction:{shot_type:i===0 || i===4 ? 'wide' : 'medium',camera:'static'}
  }));
  assert.deepEqual(timeScript({shots}),[]);
  assert.equal(split(shots)[0].duration_sec,18);
  const frames = shots.map(s=>({images:[{file:s.id+'.png'}]}));
  const cut = exportShots({shots},frames,1).shots;
  assert.deepEqual(cut.map(s=>[24*s.start_sec,24*s.end_sec]),
    [[0,72],[72,132],[132,288],[288,348],[348,432]]);
  assert.match(cut.map(s=>s.title).join(''),/回头等.*结散开.*伸向.*重新捏起.*减速.*碰到鞋带前停住.*松开.*撤回.*落到自己膝上.*肩才沉下.*自己拉紧.*先迈出门.*跟上/);

  // 每条标注只在相应主体入画时可读。两版共用动作和时钟，只换取景。
  const beats = [[166,'小手','再试'],[178,'大手','减速'],[196,'大手','接触前停住'],
    [212,'大手','松指'],[218,'大手','撤回'],[252,'大手','落膝'],[268,'肩','承重']];
  const original = cut.flatMap(s=>Array.from({length:s.duration_sec*24},()=>s.id));
  const insert = original.slice();
  insert.splice(196,24,...Array(24).fill('鞋带特写'));
  assert.equal(insert.length,432);
  assert.deepEqual(insert.slice(0,196),original.slice(0,196));
  assert.deepEqual(insert.slice(220),original.slice(220));
  const visible = {S03:['小手','大手','鞋带','肩'],鞋带特写:['鞋带']};
  const seen = timeline => beats.filter(([f,subject])=>visible[timeline[f]].includes(subject)).map(b=>b[2]);
  assert.deepEqual(seen(original),['再试','减速','接触前停住','松指','撤回','落膝','承重']);
  assert.deepEqual(seen(original).filter(x=>!seen(insert).includes(x)),['接触前停住','松指','撤回']);
  const showsResult = list => list.some(s=>s.title.includes('自己拉紧'));
  assert.ok(showsResult(cut));
  assert.equal(showsResult(cut.filter(s=>s.id!=='S04')),false);
});

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const boardCli = fileURLToPath(new URL('../scripts/board.mjs', import.meta.url));

test('开灯：CLI 三场带声预演、原案对照、锁定与版本重放', {
  skip: media ? false : '需要 ffmpeg 和 ffprobe',
}, t => {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'lamp-'));
  t.after(() => rmSync(root, { recursive: true }));
  const ff = (...args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args]);
  function cli(dir, command, input) {
    const args = [boardCli, command, dir];
    if (input) {
      const file = join(root, 'input.json');
      writeFileSync(file, JSON.stringify(input));
      args.push(file);
    }
    return JSON.parse(execFileSync(process.execPath, args, { stdio: 'pipe' }));
  }
  // 左边孩子，右边父亲。黄纸灯上的歪星随灯转向，青色方灯从右递入。
  function picture(name, x, { star = 0, patch = false, tear = false, offer = 0, trace = false } = {}) {
    const file = join(root, name + '.png');
    const boxes = [];
    const box = (a,b,w,h,c) => boxes.push('drawbox=x='+a+':y='+b+':w='+w+':h='+h+':color='+c+':t=fill');
    function mark(a,b) {
      for (const [dx,dy] of [[0,-6],[-7,-2],[7,-2],[-4,5],[5,4],[0,0]]) {
        box(a+dx,b+dy,5,5,'red');
      }
    }
    box(18,55,18,30,'white');
    box(114,25,19,60,'orange');
    box(x,33,36,42,'yellow');
    if (star) mark(x+star,48);
    if (tear) box(x+6,62,16,4,'black');
    if (patch) box(x+4,59,20,12,'blue');
    if (offer) box(offer,40,16,26,'cyan');
    if (trace) mark(27,23);
    ff('-f','lavfi','-i','color=c=0x242424:s=160x90','-vf',boxes.join(','),'-frames:v','1',file);
    return { file, final:true };
  }
  const first = picture('star',38,{star:17});
  const pass = picture('pass',55,{star:17});
  const held = picture('held',75,{star:17});
  const torn = picture('tear',75,{star:17,tear:true});
  const fixed = picture('patched',75,{star:17,patch:true});
  const offered = picture('offer',75,{patch:true,offer:118});
  const pushed = picture('push',75,{patch:true,offer:140});
  const turned = picture('turn',75,{patch:true,star:12,offer:140});
  const traced = picture('trace',75,{patch:true,star:12,trace:true});
  function sound(name, frequency, duration) {
    const file = join(root,name+'.wav');
    ff('-f','lavfi','-i',`sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,file);
    return file;
  }
  const voice = sound('voice',500,0.75);
  const rip = sound('rip',900,0.25);
  const narration = sound('narration',700,1);
  const quiet = sound('pause',0,1);
  const facts = [{id:'star',value:'孩子交给父亲一盏歪星灯'}, {id:'tear',value:'刮破'},
    {id:'patch',value:'贴蓝补丁'}, {id:'keep',value:'父亲保留旧灯'}];
  const locked = {speaker:'父亲',text:'我来吧'};
  function begin(version) {
    const dir = join(root,'v'+version);
    cli(dir,'start',['开灯','下雨','回家']);
    cli(dir,'pick',{choice:1,record:'搬家',locks:{facts,lines:[{id:'A',...locked}]}});
    return dir;
  }
  const action = '父亲推回新灯，转过旧灯，孩子在墙上比画歪星';
  const original = {shots:[
    {...shot('A',10,'旧屋'),action:'孩子递出歪星灯，父亲接住',lines:[locked],audio:voice,
      images:[first,first,first,pass,pass,pass,pass,held,held,held]},
    {...shot('B',10,'楼梯'),action:'刮破后补灯',audio:rip,images:[torn,fixed]},
    {...shot('C',10,'新屋'),action:'父亲留下旧灯',lines:[{speaker:'旁白',text:'舍不得它'}],
      audio:narration,images:[offered,offered,fixed,fixed]},
  ],storyChoice:{fps:24,changes:[],events:facts.map((f,i)=>({...f,shot:['A','B','B','C'][i],image:[0,0,1,3][i]}))}};
  const script = structuredClone(original);
  Object.assign(script.shots[2],{action,lines:[],audio:quiet,images:[offered,pushed,turned,traced]});
  script.storyChoice.changes = [pushed,turned].map((_,i)=>({fact:'keep',shot:'C',image:i+1,action,
    originalImage:digest(original.shots[2].images[i+1].file),before:'旁白解释',reason:'用手势呼应开头',loss:'不明说动机'}));
  const v1 = begin(1);
  const v2 = begin(2);
  for (const [mutate, error] of [
    [s=>{s.shots[2].images=original.shots[2].images;},/分镜图未变/],
    [s=>{s.shots[0].lines=[];},/锁定台词/],
    [s=>{s.storyChoice.events[2].shot='A';},/因果顺序/],
    [s=>{s.storyChoice.events[3].value='父亲拿新灯';},/锁定事实/],
  ]) {
    const bad = structuredClone(script);
    mutate(bad);
    assert.throws(()=>run('preview',v2,bad),error);
    assert(!existsSync(join(v2,'board')));
  }
  const old = cli(v1,'preview',original);
  assert.equal(old.wait,'看粗片');
  const oldApproval = {...approval,movie:old.movie};
  cli(v1,'approve',oldApproval);
  const cut = cli(v2,'preview',script);
  assert.deepEqual(cut.dialogue,[{id:'A',line:1,...locked,seconds:0.75}]);
  assert.equal(old.dialogue[1].text,'舍不得它');
  assert.deepEqual(cut.timeline.map(s=>[s.start,s.end]),[[0,240],[240,480],[480,720]]);
  assert.notEqual(old.movie,cut.movie);
  assert.throws(()=>run('approve',v2,{...oldApproval,version:2}),/当前预演/);
  cli(v2,'approve',{...approval,version:2,movie:cut.movie});
  const result = cli(v2,'check');
  assert.deepEqual(result.review,{version:2,movie:cut.movie,fps:24,
    timeline:cut.timeline.map(({id,scene,start,end})=>({id,scene,start,end}))});
  const approved = JSON.parse(readFileSync(join(v2,'approved.json')));
  assert.deepEqual(Object.values(approved).map(x=>[x.version,x.approval.movie]),Array(4).fill([2,cut.movie]));
  const movie = dir => join(dir,'board','preview.mp4');
  function observe(dir) {
    const pixels = ff('-i',movie(dir),'-vf',
      "select='eq(n,0)+eq(n,72)+eq(n,168)+eq(n,240)+eq(n,360)+eq(n,480)+eq(n,540)+eq(n,600)+eq(n,719)',scale=160:90",
      '-vsync','0','-pix_fmt','rgb24','-f','rawvideo','-');
    assert.equal(pixels.length,9*160*90*3);
    const rgb = (i,x,y) => [...pixels.subarray(((i*90+y)*160+x)*3,((i*90+y)*160+x)*3+3)];
    const red = (i,x,y) => { const [r,g,b]=rgb(i,x,y); return r>150 && g<110 && b<110; };
    const cyan = (i,x) => { const [r,g,b]=rgb(i,x,50); return r<100 && g>160 && b>160; };
    return {
      pass:[57,74,94].map((x,i)=>red(i,x,50)),
      patch:[2,3,4,5,6,7,8].map(i=>rgb(i,87,65)[2]>150),
      push:[cyan(5,125),cyan(6,125),cyan(6,147)],
      turn:[red(6,89,50),red(7,89,50),red(8,29,25)],
    };
  }
  const seen = observe(v2);
  assert.deepEqual(seen,{pass:[true,true,true],patch:[false,false,true,true,true,true,true],
    push:[true,false,true],turn:[false,true,true]});
  const before = observe(v1);
  assert.notDeepEqual(before.push,seen.push);
  assert.notDeepEqual(before.turn,seen.turn);
  function audible(dir,second) {
    const pcm = ff('-ss',String(second),'-i',movie(dir),'-t','0.1','-ac','1','-ar','8000','-f','s16le','-');
    assert.equal(pcm.length,1600);
    return new Int16Array(pcm.buffer,pcm.byteOffset,800).some(x=>Math.abs(x)>500);
  }
  assert.deepEqual([0.1,0.64,0.8,10.05,20.2].map(s=>audible(v2,s)),[true,true,false,true,false]);
  assert(audible(v1,20.2));
  for (const [name,replacement] of [['image-2-3.png',fixed.file],['audio-2.wav',narration]]) {
    const asset = join(v2,'board',name);
    const bytes = readFileSync(asset);
    writeFileSync(asset,readFileSync(replacement));
    assert.throws(()=>run('check',v2),/素材已变/);
    writeFileSync(asset,bytes);
  }
  assert.equal(digest(movie(v1)),old.movie);
  assert(cli(v1,'check').complete && cli(v2,'check').complete);
});
