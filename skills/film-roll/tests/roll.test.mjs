import { recordIntent } from '../../video-studio/scripts/lib/intent.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { open, triggered, render } from '../scripts/roll.mjs';
import { mergeVideo } from '../scripts/merge.mjs';
import { mapProjectItemNode } from '../../build-accept/scripts/board-sync.mjs';

test('独立开拍，缺定稿不能访问 GitHub，只有新画风或新模型要求试片', () => {
  assert(triggered('开拍'));
  for (const text of ['什么时候开拍','开拍前','开拍？']) assert(!triggered(text));
  for (const [newStyle,newModel] of [[true,false],[false,true],[false,false]]) {
    assert.throws(() => open({text:'开拍',newStyle,newModel},assert.fail), e => {
      for (const key of ['故事脚本','台词','分镜','角色图','道具和场景图','规格','分段表']) assert(e.message.includes(key));
      return e.message.includes('动态试片') === (newStyle || newModel);
    });
  }
});
test('按模板渲染总单和分段，看板只认首行视频声明', () => {
  const segment = {ids:['A'],start_sec:0,end_sec:10};
  const {root,children} = render({repo:'sample/demo',code:'sample',revision:'v1',segments:[segment]},1,[2]);
  const kind = body => mapProjectItemNode({content:{body,url:'example'}}).exec_kind;
  assert.equal(kind(root),'视频');
  assert.equal(kind(children[0]),'视频');
  assert.equal(kind('> 总 issue · 示例\n'+root),undefined);
  assert(!root.includes('{{'));
});
test('合并门禁逐项拒绝缺失、串段、同模型或同执行器', () => {
  const head = 'a'.repeat(40);
  const input = {head,segment:'1',card:'a',maker:{model:'m',harness:'codex'},
    local:{head,context:'video/local',state:'success'},
    qc:{head,segment:'1',result:'pass',model:'q',harness:'acp'},
    reply:{type:'reply',segment:'1',card:'a',message_id:'sample',decision:'通过'}};
  assert(mergeVideo(input));
  for (const key of ['local','qc','reply']) assert.throws(() => mergeVideo({...input,[key]:null}));
  for (const override of [{segment:'2'},{message_id:'   '},{card:'b'},{decision:'要改'}])
    assert.throws(() => mergeVideo({...input,reply:{...input.reply,...override}}),/本段未确认/);
  for (const override of [{context:'other'},{head:'b'.repeat(40)},{state:'pending'}])
    assert.throws(() => mergeVideo({...input,local:{...input.local,...override}}),/本机检查/);
  for (const [maker,qc] of [['acp','antigravity'],['cc','claude-code']])
    assert.throws(() => mergeVideo({...input,maker:{...input.maker,harness:maker},qc:{...input.qc,harness:qc}}));
  for (const override of [{segment:'2'},{model:'m'},{model:'provider/M'},{harness:'CODEX'},
    {model:'unknown'},{model:'default'},{model:'n/a'}])
    assert.throws(() => mergeVideo({...input,qc:{...input.qc,...override}}));
});

test('视频声明与任务头解析一致，兼容注释和冒号', () => {
  for (const type of ['总','子','独立']) {
    const body = '\n<!-- 备注\n -->\r\n > ' + type + ' issue · 执行类型：视频 · 示例';
    assert.equal(mapProjectItemNode({content:{body,url:'example'}}).exec_kind,'视频');
  }
});

import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { run } from '../../film-board/scripts/lib/flow.mjs';
import { hash } from '../../film-cast/scripts/lib/trace.mjs';
import { sessionTitle, leadSessionTitle } from '../../approve-exec/scripts/lib/session-title.mjs';
import { previewSegment } from '../../video-studio/scripts/lib/assemble.mjs';
import { prepare } from '../../video-studio/scripts/lib/deliver.mjs';
import { sha256File } from '../../video-studio/scripts/lib/film.mjs';

const noVideo = ['ffmpeg','ffprobe'].some(cmd => spawnSync(cmd,['-version']).status !== 0);
function fixture(t, count = 1) {
  mkdirSync('_tmp',{recursive:true});
  const dir = mkdtempSync(resolve('_tmp','roll-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const board = join(dir,'v1');
  run('start',board,['甲','乙','丙']);
  run('pick',board,{choice:1,record:'模拟选择'});
  const ff = (...args) => execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',...args]);
  const audio = join(dir,'tone.wav');
  ff('sine=duration=1',audio);
  const images = ['red','blue'].map(color => {
    const file = join(dir,color+'.png');
    ff('color=c='+color+':s=64x64','-frames:v','1',file);
    return {file,final:true};
  });
  run('preview',board,{shots:Array.from({length:count}, (_, i) => ({
    id:'S0' + (i+1), scene:'A', action:'色块移动', seconds:10/count, lines:[], images, audio,
  }))});
  run('approve',board,{approved:true,record:'模拟确认',version:1});
  const manifest = (kind, labels = ['正面']) => {
    const folder = join(dir,kind);
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'asset'),'demo');
    const sha = hash('demo');
    writeFileSync(join(folder,'manifest.json'), JSON.stringify({kind,phase:'已定稿',labels,
      acceptance:{reply:'通过',sha},preview:{file:'asset'},images:[{file:'asset',sha}]}));
    return folder;
  };
  const input = {text:'开拍',repo:'demo/film',board,code:'long-demo-name',spec:{model:'sample',aspect:'1:1'},
    newModel:false,newStyle:false,character:manifest('角色'),props:manifest('道具'),scene:manifest('场景')};
  recordIntent(dir, 'add', { id: 'a', quote: '保留红色', message: 'm1' });
  recordIntent(dir, 'answer', { id: 'a', status: '已做', evidence: 'red.png' });
  return {input, dir, board, ff, manifest};
}

test('开单标题直接供主控和分段会话使用，缺代号或图数不齐不开单',{skip:noVideo},t=>{
  const {input,manifest} = fixture(t);
  const titles = [];
  open(input,(path,data,method) => {
    if (!data) return method === 'pages' ? [[]] : {private:true,full_name:input.repo};
    if (data.title) titles.push(data.title);
    return {number:1,id:2};
  });
  const now = new Date();
  assert(sessionTitle({title:titles[1],ref:'demo/film#2'},now));
  assert(leadSessionTitle({title:titles.at(-1),ref:'demo/film#1'},now));
  for (const code of [undefined,null,43]) assert.throws(() => open({...input,code},assert.fail),/代号/);
  manifest('角色',['正面','侧面']);
  assert.throws(() => open(input,assert.fail),/角色图/);
});

test('预览按最新裁帧回执拼接，压缩版不进入交付包',{skip:noVideo},async t=>{
  const {dir,board,ff} = fixture(t);
  const rows = [{type:'order',phase:'draft',segment:'1',shot:'S01',order_id:'d'}];
  for (const seconds of [7,5,4]) {
    const path = seconds+'.mp4';
    ff('color=c=red:s=64x64:d='+seconds,join(dir,path));
    const source = seconds === 7 ? 'collect' : 'trim';
    rows.push({type:source,source,order_id:'d',files:[{path,sha256:sha256File(join(dir,path))}]});
  }
  writeFileSync(join(dir,'orders.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const preview = await previewSegment(dir,board,'1');
  const duration = Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',join(dir,preview.video)]));
  assert.equal(duration,4);
  mkdirSync(join(dir,'delivery'));
  ff('color=c=blue:s=64x64:d=1',join(dir,'delivery','final.mp4'));
  const final = {video:'delivery/final.mp4',sha256:sha256File(join(dir,'delivery','final.mp4'))};
  const plan = prepare(dir,{final,user:'me',messages:[{role:'user',private:true,sender:'me',device:'phone',platform:'phone'}]}, {VIDEO_STUDIO_STATE_DIR:join(dir,'state')});
  assert.equal(sha256File(plan.video),plan.sha256);
  assert.deepEqual(readdirSync(join(dir,'delivery')),['final.mp4']);
});

test('查重只匹配同代号同版本的任务，忽略 PR 和相似标题',{skip:noVideo},t=>{
  const {input} = fixture(t);
  const attempt = existing => open({...input,code:'cat'}, (path,data,mode) => {
    if (!data) return mode === 'pages' ? [[],existing] : {private:true,full_name:input.repo};
    return {number:1,id:2};
  });
  for (const title of ['[总] 视频开拍：my-cat v1','[总] 视频开拍：cat v10']) {
    assert.doesNotThrow(() => attempt([{title}]));
  }
  assert.doesNotThrow(() => attempt([{title:'[总] 视频开拍：cat v1',pull_request:{}}]));
  for (const title of ['[总] 视频开拍：cat v1','[筹备] cat v1','cat v1','第1段:cat v1']) {
    assert.throws(() => attempt([{title}]),/已开单/);
  }
});

import { assets } from '../../video-studio/scripts/lib/assets.mjs';

test('后续草稿只有音轨时，编码失败不遗留预览或变更素材清单', {skip:noVideo}, async t => {
  const {dir, board, ff} = fixture(t, 2);
  const film = join(dir, 'films/demo');
  mkdirSync(film, {recursive:true});
  mkdirSync(join(dir, 'lab'));
  ff('color=c=blue:s=320x180:d=1', join(film, 'S01.mp4'));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', join(film, 'S02.mp4')]);
  const rows = ['S01', 'S02'].flatMap(shot => [
    {type:'order', phase:'draft', shot, order_id:shot, segment:'1'},
    {type:'collect', order_id:shot, files:[{path:shot + '.mp4', sha256:sha256File(join(film, shot + '.mp4'))}]},
  ]);
  writeFileSync(join(film, 'orders.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.ok((await assets(dir, 'record')).ok);
  const before = readdirSync(film).sort();
  await assert.rejects(previewSegment(film, board, '1'), {ruleCode:'FFMPEG_NONZERO'});
  assert.deepEqual(readdirSync(film).sort(), before);
  assert.ok((await assets(dir, 'check')).ok);
});

test('跨目录分镜和异尺寸草稿拼接后，手机预览不改变素材清单', {skip:noVideo}, async t => {
  const {dir, board, ff} = fixture(t, 2);
  const film = join(dir, 'films/demo');
  mkdirSync(film, {recursive:true});
  mkdirSync(join(dir, 'lab'));
  const rows = [];
  for (const [shot, size, sar] of [['S01','854x480','320/427'], ['S02','848x480','4/3']]) {
    const path = shot + '.mp4';
    ff('color=c=blue:s=' + size + ':d=1', '-vf', 'setsar=' + sar, join(film, path));
    rows.push({type:'order', phase:'draft', shot, order_id:shot, segment:'1'},
      {type:'collect', order_id:shot, files:[{path, sha256:sha256File(join(film,path))}]},
      {type:'note', phase:'draft', shot});
  }
  const ledger = join(film, 'orders.jsonl');
  const save = () => writeFileSync(ledger, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  save();
  const preview = await previewSegment(film, board, '1');
  assert.doesNotMatch(readFileSync(ledger,'utf8'), /\.\.\//);
  const stream = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_streams','-of','json',join(film,preview.video)])).streams[0];
  assert.equal(stream.sample_aspect_ratio, '1:1');
  assert.equal(Number(stream.duration), 2);
  // 用实际蓝色画面测显示比例，单看输出的 SAR 无法识别画面拉伸。
  for (const [time, ratio] of [['0.5', 4/3], ['1.5', 848/480 * 4/3]]) {
    const pixels = execFileSync('ffmpeg', ['-v','error','-ss',time,'-i',join(film,preview.video),
      '-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-'], {maxBuffer: 2 ** 21});
    const {width, height} = stream;
    assert.equal(pixels.length, width * height * 3);
    const blue = (x, y) => pixels[(y * width + x) * 3 + 2] > 128;
    const span = (length, test) => Array.from({length}, (_, i) => i).filter(test).length;
    const w = span(width, x => blue(x, height / 2));
    const h = span(height, y => blue(width / 2, y));
    assert.ok(w === width || h === height);
    assert.ok(Math.abs(w / h - ratio) < 0.01, time + 's 画面 ' + w + 'x' + h + ' 比例错误');
  }
  for (const image of preview.images) assert.equal(sha256File(join(film,image.file)), image.sha256);
  assert.ok((await assets(dir, 'record')).ok);
  const state = join(dir, 'state');
  const plan = prepare(film, {segment:'1', user:'me', messages:[
    {role:'user', private:true, sender:'me', device:'mobile', platform:'phone'},
  ]}, {VIDEO_STUDIO_STATE_DIR:state});
  assert.ok(plan.video.startsWith(state + '/'));
  assert.equal(sha256File(plan.video), plan.sha256);
  assert.ok((await assets(dir, 'check')).ok);
  const before = readdirSync(film).sort();
  const records = readFileSync(ledger, 'utf8');
  for (const method of ['copyFileSync', 'appendFileSync']) {
    const original = fs[method];
    let calls = 0;
    const injected = t.mock.method(fs, method, (...args) => {
      if (method === 'appendFileSync') throw Error('模拟写入失败');
      if (++calls === 2) {
        writeFileSync(args[1], 'partial', { flag: 'wx' });
        throw Error('模拟写入失败');
      }
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(previewSegment(film, board, '1'), /模拟写入失败/);
    } finally {
      injected.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(readdirSync(film).sort(), before);
    assert.equal(readFileSync(ledger, 'utf8'), records);
    assert.ok((await assets(dir, 'check')).ok);
  }
  symlinkSync(join(film,'S01.mp4'), join(film,'link.mp4'));
  for (const path of ['link.mp4', '../demo/S01.mp4']) {
    rows[1].files[0].path = path;
    save();
    await assert.rejects(previewSegment(film,board,'1'), {ruleCode:'INVALID_ASSET'});
  }
});

test('开拍拒绝路径穿越、软链、空白确认、无效比例与仓库错配', {skip:noVideo}, t => {
  const {input, dir, manifest} = fixture(t);
  for (const aspect of ['0:0','1:0','0:1'])
    assert.throws(() => open({...input,spec:{...input.spec, aspect}},assert.fail), /规格/);
  for (const repo of ['../film','demo/..','./film','demo/.'])
    assert.throws(() => open({...input,repo},assert.fail), /仓库名/);
  assert.throws(() => open(input, () => ({private:true,full_name:'demo/other'})), /私有仓/);
  writeFileSync(join(dir, 'asset'), 'demo');
  symlinkSync(join(dir,'asset'), join(input.character,'link'));
  const file = join(input.character,'manifest.json');
  for (const path of ['../asset','link','asset']) {
    const data = JSON.parse(readFileSync(file));
    data.preview.file = path;
    if (path === 'asset') data.acceptance.reply = '  ';
    writeFileSync(file, JSON.stringify(data));
    assert.throws(() => open(input,assert.fail), /角色图/);
  }
  manifest('角色');
  const approved = join(input.board,'approved.json');
  const data = JSON.parse(readFileSync(approved));
  data.frames.approval.approved = 'true';
  writeFileSync(approved,JSON.stringify(data));
  assert.throws(() => open(input,assert.fail), /关键分镜/);
});

import { fileURLToPath } from 'node:url';
import { check } from '../scripts/roll.mjs';
import { adoptProject } from '../../video-studio/scripts/lib/film.mjs';

const ROLL_CLI = fileURLToPath(new URL('../scripts/roll.mjs', import.meta.url));

test('SC4 roll check 接受迁入版分镜和已有片子目录；触发词「开工」或代号与 film.json 不一致时退出 1', { skip: noVideo }, (t) => {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'roll-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const filmDir = join(root, 'legacy-film');
  mkdirSync(filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({
    schema: 1,
    title: 'Legacy Demo',
    codename: 'legacy-demo',
    duration_sec: 10,
    aspect: '16:9',
    fps: 24,
    resolution: '1920x1080',
    egress_allowlist: [{ pattern: 'refs/photos/**', services: ['mivo'] }],
    status: 'active',
  }, null, 2));
  adoptProject({ projectDir: filmDir, legacyMigrate: true });

  const img1 = join(root, 'f1.png');
  const img2 = join(root, 'f2.png');
  const movie = join(root, 'rough.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', img1]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', img2]);
  execFileSync('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac',
    movie,
  ]);

  const migratedBoard = join(filmDir, 'board', 'v1');
  run('migrate', migratedBoard, {
    source: '旧片迁入：legacy-demo',
    script: {
      shots: [
        { id: 'S01', scene: 'SC01', action: '镜头一', seconds: 5, lines: [] },
        { id: 'S02', scene: 'SC01', action: '镜头二', seconds: 5, lines: [] },
      ],
    },
    frames: [
      { id: 'S01', images: [{ file: img1, final: true }] },
      { id: 'S02', images: [{ file: img2, final: true }] },
    ],
    segments: [{ scene: 'SC01', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10, duration_sec: 10 }],
    movie,
    approval: { approved: true, version: 1, record: '模拟用户确认迁入版分镜' },
  });

  const makeCast = (kind) => {
    const folder = join(filmDir, 'cast', kind);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'asset.png'), 'demo-cast-' + kind);
    const sha = hash('demo-cast-' + kind);
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
      kind,
      phase: '已定稿',
      labels: ['正面'],
      acceptance: { reply: '通过', sha },
      preview: { file: 'asset.png' },
      images: [{ file: 'asset.png', sha }],
    }));
    return folder;
  };

  const validInput = {
    text: '开拍',
    repo: 'demo/legacy-film',
    film: filmDir,
    board: migratedBoard,
    code: 'legacy-demo',
    spec: { model: 'minimax-h3', aspect: '16:9' },
    newModel: false,
    newStyle: false,
    character: makeCast('角色'),
    props: makeCast('道具'),
    scene: makeCast('场景'),
  };

  const runCli = (payload) => {
    const file = join(root, `roll-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(payload), 'utf8');
    return spawnSync(process.execPath, [ROLL_CLI, 'check', file], { encoding: 'utf8' });
  };

  // 独立「开拍」+ 迁入版分镜 + 已有片子目录通过
  assert.throws(() => open(validInput, assert.fail), /intent add/);
  recordIntent(filmDir, 'add', { id: 'b', quote: '保留场景', message: 'm1' });
  assert.throws(() => open(validInput, assert.fail), /b 未答复/);
  recordIntent(filmDir, 'answer', { id: 'b', status: '已做', evidence: 'cast/场景/asset.png' });
  const okCli = runCli(validInput);
  assert.equal(okCli.status, 0, okCli.stderr + okCli.stdout);
  const parsed = JSON.parse(okCli.stdout);
  assert.equal(parsed.code, 'legacy-demo');
  assert.equal(parsed.revision, 'v1');
  assert.equal(parsed.film, filmDir);
  assert.equal(parsed.segments.length, 1);

  // 触发词是「开工」时退出 1
  const wrongTrigger = runCli({ ...validInput, text: '开工' });
  assert.equal(wrongTrigger.status, 1);

  // 代号与 film.json 不一致时退出 1
  const wrongCode = runCli({ ...validInput, code: 'other-film' });
  assert.equal(wrongCode.status, 1);

  // 已有片子目录缺少 film.json 时拒绝
  const emptyDir = join(root, 'no-film-json');
  mkdirSync(emptyDir);
  assert.throws(() => check({ ...validInput, film: emptyDir }), /film\.json/);

  // 迁入标记 film_sha256 与 film.json 不一致（例如全零）时退出 1
  const markerPath = join(filmDir, 'legacy-migration.json');
  const origMarker = readFileSync(markerPath);
  const badMarker = JSON.parse(origMarker.toString('utf8'));
  badMarker.film_sha256 = '0'.repeat(64);
  writeFileSync(markerPath, JSON.stringify(badMarker, null, 2), 'utf8');
  const staleMarkerCli = runCli(validInput);
  assert.equal(staleMarkerCli.status, 1);
  assert.match(staleMarkerCli.stderr, /迁入标记无效|指纹/);
  writeFileSync(markerPath, origMarker);
  assert.equal(runCli(validInput).status, 0);
});
