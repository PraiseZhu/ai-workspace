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
  const {root,children} = render({repo:'sample/demo',code:'sample',revision:'v1',segments:[segment],shots:[{id:'A',mode:'A'}]},1,[2]);
  const kind = body => mapProjectItemNode({content:{body,url:'example'}}).exec_kind;
  assert.equal(kind(root),'视频');
  assert.equal(kind(children[0]),'视频');
  assert.equal(kind('> 总 issue · 示例\n'+root),undefined);
  assert(!root.includes('{{'));
  assert.match(root, /^按定稿 v1 制作 10 秒视频，交付到 当前用户设备。$/m);
});
test('独立尾卡不计入剧情时长，保留定稿的完整精度', () => {
  const plan = {repo:'sample/demo', code:'sample', revision:'v8', shots:[{id:'A',mode:'A'}],
    segments:[{ids:['A'],start_sec:0,end_sec:329.235011}]};
  const {root} = render({...plan, tailCard:{duration_sec:2,end_sec:331.235011}});
  assert.equal(root, render(plan).root.replace('329.235011 秒视频',
    '视频，剧情 329.235011 秒、尾卡 2 秒、含尾合计 331.235011 秒'));
});
test('SC7 正式分段正文只保留适用的验收条款，混合段按视频镜验收', () => {
  const segments = [['A1'], ['C1','A2'], ['C2','C3']].map((ids, i) => ({
    ids, start_sec: i * 10, end_sec: (i + 1) * 10,
  }));
  const shots = segments.flatMap(s => s.ids.map(id => ({ id, mode: id[0] })));
  const plan = {repo:'sample/demo', code:'sample', revision:'v1', segments, shots};
  const { children } = render(plan, 1, [2,3,4]);
  assert.equal(children.length, 3);
  for (const [i, body] of children.entries()) {
    assert.equal(body.match(/^- \[ \] SC1 /gm)?.length, 1);
    assert.doesNotMatch(body, /^>.*SC1|二选一|用下条替换/m);
    const scope = body.split('## 范围（可改）')[1].split('## 不做')[0].trim();
    assert.deepEqual(scope.split('\n'), segments[i].ids.map(id => '- `films/sample/shots/' + id + '/**`：制作记录'));
    if (i === 2) {
      assert.match(body, /^- \[ \] SC1 核对当前版本本机渲染记录.*双路验片.*本人确认/m);
      assert.doesNotMatch(body, /升 1080P|两次订单/);
    } else {
      assert.match(body, /^- \[ \] SC1 .*升 1080P.*两次订单/m);
      assert.doesNotMatch(body, /核对当前版本本机渲染记录/);
    }
  }
  assert.throws(() => render({...plan, shots:shots.slice(0,-1)}, 1), /C3/);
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
function fixture(t, count = 1, direction) {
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
    id:'S0' + (i+1), scene:'A', action:'色块移动', seconds:10/count, lines:[], images, audio, ...(direction && {direction}),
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
import { chmodSync, lstatSync } from 'node:fs';
import { check, preflight } from '../scripts/roll.mjs';
import { adoptProject, recordPause } from '../../video-studio/scripts/lib/film.mjs';

const ROLL_CLI = fileURLToPath(new URL('../scripts/roll.mjs', import.meta.url));

test('开拍命令行区分规则拒绝与意外错误，拒绝时只写一行标准错误', (t) => {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'roll-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trap = makeGhTrap(root);
  const file = join(root, 'input.json');
  const cli = (command, options = []) => spawnSync(process.execPath, [...options, ROLL_CLI, command, file],
    { encoding: 'utf8', env: trap.env });
  const missing = cli('check');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
  for (const text of ['开工', '可以开拍了吗']) {
    writeFileSync(file, JSON.stringify({ text }));
    for (const command of ['check', 'open']) {
      const result = cli(command);
      assert.equal(result.status, 2, command + text);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '[INVALID_ROLL] 仅明确的开拍指令可开单\n');
    }
  }
  assert.equal(trap.calls(), 0);

  // 预检将缺项作为正常报告返回。在子进程读取输入时注入规则错误，验证入口保留非 2 的错误码。
  const preload = join(root, 'reject.mjs');
  const paths = new URL('../../video-studio/scripts/lib/paths.mjs', import.meta.url);
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { VsError } from '${paths.href}';
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (path === process.argv[3]) throw new VsError(7, 'TEST_RULE', '第一行\\n第二行');
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const rejected = cli('preflight', ['--import', preload]);
  assert.equal(rejected.status, 7, rejected.stderr);
  assert.equal(rejected.stdout, '');
  assert.equal(rejected.stderr, '[TEST_RULE] 第一行 第二行\n');
});

test('SC4 roll check 接受迁入版分镜和已有片子目录；触发词「开工」或代号与 film.json 不一致时退出 2', { skip: noVideo }, (t) => {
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

  // 触发词是「开工」时退出 2
  const wrongTrigger = runCli({ ...validInput, text: '开工' });
  assert.equal(wrongTrigger.status, 2);

  // 代号与 film.json 不一致时退出 2
  const wrongCode = runCli({ ...validInput, code: 'other-film' });
  assert.equal(wrongCode.status, 2);

  // 已有片子目录缺少 film.json 时拒绝
  const emptyDir = join(root, 'no-film-json');
  mkdirSync(emptyDir);
  assert.throws(() => check({ ...validInput, film: emptyDir }), /film\.json/);

  // 迁入标记 film_sha256 与 film.json 不一致（例如全零）时退出 2
  const markerPath = join(filmDir, 'legacy-migration.json');
  const origMarker = readFileSync(markerPath);
  const badMarker = JSON.parse(origMarker.toString('utf8'));
  badMarker.film_sha256 = '0'.repeat(64);
  writeFileSync(markerPath, JSON.stringify(badMarker, null, 2), 'utf8');
  const staleMarkerCli = runCli(validInput);
  assert.equal(staleMarkerCli.status, 2);
  assert.match(staleMarkerCli.stderr, /迁入标记无效|指纹/);
  writeFileSync(markerPath, origMarker);
  assert.equal(runCli(validInput).status, 0);
});

function snapshotTree(rootDir) {
  const entries = [];
  const walk = (dir, prefix = '') => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        entries.push([rel, 'symlink', null]);
      } else if (st.isDirectory()) {
        entries.push([rel, 'dir', null]);
        walk(full, rel);
      } else {
        entries.push([rel, 'file', sha256File(full)]);
      }
    }
  };
  walk(rootDir);
  return entries;
}

function makeGhTrap(rootDir) {
  const binDir = join(rootDir, '.fake-bin');
  const logFile = join(rootDir, '.gh-calls.log');
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, 'gh');
  writeFileSync(ghPath, `#!/bin/sh\necho "$@" >> "${logFile}"\nexit 99\n`, 'utf8');
  chmodSync(ghPath, 0o755);
  return {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` },
    calls: () => (fs.existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).length : 0),
  };
}

function runPreflightCli(rootDir, payload, env) {
  const file = join(rootDir, `preflight-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(payload), 'utf8');
  return spawnSync(process.execPath, [ROLL_CLI, 'preflight', file], { encoding: 'utf8', env });
}

test('preflight SC1 全部齐备且 text 为空时退出码 0、ready 为 true、全项 confirmed，同一夹具 check 仍退出码 2 并报仅明确的开拍指令可开单', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const metaDir = mkdtempSync(resolve('_tmp', 'roll-preflight-meta-'));
  t.after(() => rmSync(metaDir, { recursive: true, force: true }));
  const ghTrap = makeGhTrap(metaDir);
  const emptyTextInput = { ...input, text: '' };

  const before = snapshotTree(dir);
  const cli = runPreflightCli(metaDir, emptyTextInput, ghTrap.env);
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.ready, true);
  assert.ok(Array.isArray(report.items) && report.items.length > 0);
  for (const label of ['故事脚本', '台词', '关键分镜', '分段表', '角色图', '道具图', '场景图', '规格', '动态试片', '意图核对', '暂停范围']) {
    const item = report.items.find((x) => x.label === label);
    assert.ok(item, `缺少预检项：${label}`);
    assert.equal(item.state, 'confirmed', `${label} 应为 confirmed，实际 ${JSON.stringify(item)}`);
    assert.equal(typeof item.detail, 'string');
  }
  assert.equal(report.items.every((x) => x.state === 'confirmed'), true);
  assert.deepEqual(snapshotTree(dir), before);
  assert.equal(ghTrap.calls(), 0);

  // 同一夹具 check 仍抛 exitCode=2 且报「仅明确的开拍指令可开单」
  assert.throws(
    () => check(emptyTextInput),
    (err) => err.exitCode === 2 && err.message === '仅明确的开拍指令可开单',
  );

  // 启用新模型缺试片时动态试片为 missing、ready 为 false；补齐非空试片后恢复 confirmed
  const needSample = preflight({ ...emptyTextInput, newModel: true });
  assert.equal(needSample.ready, false);
  assert.equal(needSample.items.find((x) => x.label === '动态试片')?.state, 'missing');
  const sampleFile = join(metaDir, 'sample.mp4');
  writeFileSync(sampleFile, 'demo-sample');
  const withSample = preflight({ ...emptyTextInput, newModel: true, sample: sampleFile });
  assert.equal(withSample.ready, true);
  assert.equal(withSample.items.find((x) => x.label === '动态试片')?.state, 'confirmed');
});

test('preflight SC2 旧片待转档、设定为候选或缺少本人回复、规格缺 aspect，前后目录逐文件 SHA-256 不变且 gh 调用 0 次', { skip: noVideo }, (t) => {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'roll-preflight-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ghTrap = makeGhTrap(root);

  const filmDir = join(root, 'legacy-film');
  mkdirSync(filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({
    schema: 1,
    title: 'Legacy Preflight Demo',
    codename: 'legacy-preflight',
    duration_sec: 10,
    aspect: '16:9',
    fps: 24,
    resolution: '1920x1080',
    egress_allowlist: [{ pattern: 'refs/photos/**', services: ['mivo'] }],
    status: 'active',
  }, null, 2));
  adoptProject({ projectDir: filmDir, legacyMigrate: true });

  // 意图核对 g0 通过
  writeFileSync(join(filmDir, 'note.txt'), 'intent evidence');
  recordIntent(filmDir, 'add', { id: 'i1', quote: '保留原景别', message: 'm1' });
  recordIntent(filmDir, 'answer', { id: 'i1', status: '已做', evidence: 'note.txt' });

  // 分镜目录缺 approved.json
  const boardDir = join(filmDir, 'board', 'v1');
  mkdirSync(boardDir, { recursive: true });

  // 角色为候选（phase: '候选'）；道具已定稿但缺本人回复；场景完整已定稿
  const charDir = join(filmDir, 'cast', '角色');
  mkdirSync(charDir, { recursive: true });
  writeFileSync(join(charDir, 'manifest.json'), JSON.stringify({
    kind: '角色',
    phase: '候选',
    labels: [],
    images: [],
  }));

  const propsDir = join(filmDir, 'cast', '道具');
  mkdirSync(propsDir, { recursive: true });
  writeFileSync(join(propsDir, 'asset.png'), 'demo-props');
  const propsSha = hash('demo-props');
  writeFileSync(join(propsDir, 'manifest.json'), JSON.stringify({
    kind: '道具',
    phase: '已定稿',
    labels: ['主视图'],
    acceptance: { reply: '   ', sha: propsSha },
    preview: { file: 'asset.png' },
    images: [{ file: 'asset.png', sha: propsSha }],
  }));

  const sceneDir = join(filmDir, 'cast', '场景');
  mkdirSync(sceneDir, { recursive: true });
  writeFileSync(join(sceneDir, 'asset.png'), 'demo-scene');
  const sceneSha = hash('demo-scene');
  writeFileSync(join(sceneDir, 'manifest.json'), JSON.stringify({
    kind: '场景',
    phase: '已定稿',
    labels: ['全景'],
    acceptance: { reply: '通过', sha: sceneSha },
    preview: { file: 'asset.png' },
    images: [{ file: 'asset.png', sha: sceneSha }],
  }));

  const payload = {
    text: '',
    repo: 'demo/legacy-film',
    film: filmDir,
    board: boardDir,
    code: 'legacy-preflight',
    spec: { model: 'minimax-h3', aspect: '' },
    newModel: false,
    newStyle: false,
    character: charDir,
    props: propsDir,
    scene: sceneDir,
  };

  const before = snapshotTree(filmDir);
  const cli = runPreflightCli(root, payload, ghTrap.env);
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.ready, false);
  for (const label of ['故事脚本', '台词', '关键分镜', '分段表']) {
    assert.equal(report.items.find((x) => x.label === label)?.state, 'convert', `${label} 应为 convert`);
  }
  assert.equal(report.items.find((x) => x.label === '角色图')?.state, 'need_user');
  assert.equal(report.items.find((x) => x.label === '道具图')?.state, 'need_user');
  assert.equal(report.items.find((x) => x.label === '场景图')?.state, 'confirmed');
  assert.equal(report.items.find((x) => x.label === '规格')?.state, 'missing');
  assert.equal(report.items.find((x) => x.label === '意图核对')?.state, 'confirmed');
  assert.equal(report.items.find((x) => x.label === '暂停范围')?.state, 'confirmed');
  assert.deepEqual(snapshotTree(filmDir), before);
  assert.equal(ghTrap.calls(), 0);

  // 旧签字（acceptance.sha 与总图指纹不符）绝不能记成 confirmed
  const staleScene = JSON.parse(readFileSync(join(sceneDir, 'manifest.json'), 'utf8'));
  staleScene.acceptance.sha = '0'.repeat(64);
  writeFileSync(join(sceneDir, 'manifest.json'), JSON.stringify(staleScene));
  const staleReport = preflight(payload);
  assert.equal(staleReport.items.find((x) => x.label === '场景图')?.state, 'missing');

  // 迁入标记损坏时，缺 approved.json 不能记成 convert，必须记为 missing
  const markerPath = join(filmDir, 'legacy-migration.json');
  const origMarker = readFileSync(markerPath);
  const brokenMarker = JSON.parse(origMarker.toString('utf8'));
  brokenMarker.film_sha256 = '0'.repeat(64);
  writeFileSync(markerPath, JSON.stringify(brokenMarker));
  const brokenReport = preflight(payload);
  for (const label of ['故事脚本', '台词', '关键分镜', '分段表']) {
    assert.equal(brokenReport.items.find((x) => x.label === label)?.state, 'missing');
  }
  writeFileSync(markerPath, origMarker);
});

test('preflight SC3 整片暂停记 need_user，仅恢复开拍前记 confirmed 并注明正式下单待开拍后完整恢复', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const metaDir = mkdtempSync(resolve('_tmp', 'roll-preflight-pause-'));
  t.after(() => rmSync(metaDir, { recursive: true, force: true }));
  const ghTrap = makeGhTrap(metaDir);

  writeFileSync(join(dir, 'film.json'), JSON.stringify({
    schema: 1,
    title: 'Pause Demo',
    codename: input.code,
    duration_sec: 10,
    aspect: '1:1',
    fps: 24,
    resolution: '64x64',
    egress_allowlist: [{ pattern: 'refs/photos/**', services: ['mivo'] }],
    status: 'active',
  }, null, 2));

  const payload = { ...input, text: '', film: dir };

  // 1) 整片暂停 -> need_user, ready: false
  recordPause(dir, 'pause', { by: 'lead', quote: '先暂停' }, Date.parse('2026-12-29T01:00:00Z'));
  const beforePaused = snapshotTree(dir);
  const pausedCli = runPreflightCli(metaDir, payload, ghTrap.env);
  assert.equal(pausedCli.status, 0, pausedCli.stderr + pausedCli.stdout);
  const paused = JSON.parse(pausedCli.stdout);
  assert.equal(paused.ready, false);
  assert.equal(paused.items.find((x) => x.label === '暂停范围')?.state, 'need_user');
  assert.deepEqual(snapshotTree(dir), beforePaused);
  assert.equal(ghTrap.calls(), 0);

  // 2) pause 后有 resume --scope preproduction -> confirmed 且 detail 含「正式下单待开拍后完整恢复」
  recordPause(dir, 'resume', { by: 'lead', quote: '开拍前继续', scope: 'preproduction' }, Date.parse('2026-12-29T02:00:00Z'));
  const beforePre = snapshotTree(dir);
  const preCli = runPreflightCli(metaDir, payload, ghTrap.env);
  assert.equal(preCli.status, 0, preCli.stderr + preCli.stdout);
  const preResumed = JSON.parse(preCli.stdout);
  assert.equal(preResumed.ready, true);
  const prePauseItem = preResumed.items.find((x) => x.label === '暂停范围');
  assert.equal(prePauseItem?.state, 'confirmed');
  assert.match(prePauseItem?.detail ?? '', /正式下单待开拍后完整恢复/);
  assert.deepEqual(snapshotTree(dir), beforePre);
  assert.equal(ghTrap.calls(), 0);

  // 3) 完整恢复 -> confirmed 且不再带开拍前限定说明
  recordPause(dir, 'resume', { by: 'lead', quote: '完整恢复' }, Date.parse('2026-12-29T03:00:00Z'));
  const fullResumed = preflight(payload);
  assert.equal(fullResumed.ready, true);
  const fullPauseItem = fullResumed.items.find((x) => x.label === '暂停范围');
  assert.equal(fullPauseItem?.state, 'confirmed');
  assert.doesNotMatch(fullPauseItem?.detail ?? '', /正式下单待开拍后完整恢复/);
});

test('preflight SC4 同一夹具 check 与 open 输出与改前逐字相同', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const before = snapshotTree(dir);
  const pre = preflight({ ...input, text: '' });
  assert.equal(pre.ready, true);
  assert.deepEqual(snapshotTree(dir), before);

  const expectedSegments = JSON.parse(readFileSync(join(input.board, 'approved.json'), 'utf8')).segments.data;
  const checkOut = check(input);
  assert.equal(
    JSON.stringify(checkOut),
    JSON.stringify({ code: 'long-demo-name', revision: 'v1', segments: expectedSegments }),
  );

  let nextNum = 10;
  const openOut = open(input, (path, data, mode) => {
    if (!data) return mode === 'pages' ? [[]] : { private: true, full_name: input.repo };
    const n = nextNum++;
    return { number: n, id: n * 100 };
  });
  assert.equal(
    JSON.stringify(openOut),
    JSON.stringify({ message: '批准执行 demo/film#10', children: [11] }),
  );
});

test('preflight 回归：推导目录损坏迁入标记阻断 ready、非法路径不抛 ENOTDIR、候选图缺损记 missing', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const metaDir = mkdtempSync(resolve('_tmp', 'roll-preflight-reg-'));
  t.after(() => rmSync(metaDir, { recursive: true, force: true }));
  const ghTrap = makeGhTrap(metaDir);

  // 1) 省略 film 时推导目录中损坏的 legacy-migration.json 也必须阻断 ready
  writeFileSync(join(dir, 'legacy-migration.json'), '{bad');
  const inferredBroken = preflight({ ...input, text: '' });
  assert.equal(inferredBroken.ready, false);
  assert.equal(inferredBroken.items.find((x) => x.label === '片子目录')?.state, 'missing');
  rmSync(join(dir, 'legacy-migration.json'));

  // 2) film/board 为普通文件路径或含空字节时，CLI 仍退出 0 并输出完整 JSON（不抛 ENOTDIR/ERR_INVALID_ARG_VALUE）
  const plainFile = join(dir, 'not-a-dir.txt');
  writeFileSync(plainFile, 'hello');
  for (const badInput of [
    { ...input, text: '', film: plainFile },
    { ...input, text: '', board: join(plainFile, 'v1') },
    { ...input, text: '', board: 'v1\0bad' },
  ]) {
    const cli = runPreflightCli(metaDir, badInput, ghTrap.env);
    assert.equal(cli.status, 0, cli.stderr + cli.stdout);
    const out = JSON.parse(cli.stdout);
    assert.equal(out.ready, false);
    assert.ok(out.counts.missing > 0);
  }
  assert.equal(ghTrap.calls(), 0);

  // 3) 非定稿设定声明了 candidates[].file/sha 时：素材完好记 need_user，缺失或指纹不符记 missing
  const candManifest = join(input.character, 'manifest.json');
  const validSha = hash('demo');
  writeFileSync(candManifest, JSON.stringify({
    kind: '角色',
    phase: '挑旧图',
    labels: [],
    images: [],
    candidates: [{ file: 'asset', sha: validSha, label: '正面' }],
  }));
  assert.equal(preflight({ ...input, text: '' }).items.find((x) => x.label === '角色图')?.state, 'need_user');

  writeFileSync(candManifest, JSON.stringify({
    kind: '角色',
    phase: '挑旧图',
    labels: [],
    images: [],
    candidates: [{ file: 'absent.png', sha: validSha, label: '正面' }],
  }));
  assert.equal(preflight({ ...input, text: '' }).items.find((x) => x.label === '角色图')?.state, 'missing');

  writeFileSync(candManifest, JSON.stringify({
    kind: '角色',
    phase: '挑旧图',
    labels: [],
    images: [],
    candidates: [{ file: 'asset', sha: hash('tampered'), label: '正面' }],
  }));
  assert.equal(preflight({ ...input, text: '' }).items.find((x) => x.label === '角色图')?.state, 'missing');
});

import { spawn } from 'node:child_process';
import { classifyTrigger, boardContentDigest } from '../scripts/roll.mjs';

function makePrivateSource(dir, records, filename = 'private-source.json') {
  const filePath = join(dir, filename);
  writeFileSync(filePath, JSON.stringify(records, null, 2), 'utf8');
  return filePath;
}

function makeCommandInput(input, sourcePath, {
  text = '确认 开拍',
  message_id = 'syn-msg-001',
  owner = 'syn-owner',
  target = null,
} = {}) {
  const resolvedTarget = target ?? {
    code: input.code,
    revision: 'v1',
    content_sha256: boardContentDigest(input.board),
  };
  return {
    ...input,
    text,
    command: {
      message_id,
      owner,
      source: sourcePath,
      target: resolvedTarget,
    },
  };
}

function twoSegmentFixture(t) {
  const base = fixture(t, 1);
  const { dir, board, input } = base;
  rmSync(board, { recursive: true, force: true });
  run('start', board, ['甲', '乙', '丙']);
  run('pick', board, { choice: 1, record: '模拟选择' });
  const audio = join(dir, 'tone.wav');
  const images = ['red', 'blue'].map(c => ({ file: join(dir, c + '.png'), final: true }));
  run('preview', board, {
    shots: [
      { id: 'S01', scene: 'A', action: '第一段动作', seconds: 10, lines: [], images, audio },
      { id: 'S02', scene: 'B', action: '第二段动作', seconds: 10, lines: [], images, audio },
    ],
  });
  run('approve', board, { approved: true, record: '模拟两段确认', version: 1 });
  return { ...base, input };
}

function trustedOpts(sourcePath, owner = 'syn-owner', extra = {}) {
  return { source: sourcePath, owner, ...extra };
}

function makeStatefulMockGh(repo, hooks = {}) {
  const issues = [];
  const links = [];
  const stats = { getRepo: 0, listIssues: 0, listSubIssues: 0, createIssue: 0, linkSubIssue: 0, patchIssue: 0 };
  let nextNumber = 10;

  const gh = (path, data, mode) => {
    if (path === 'repos/' + repo && !data) {
      stats.getRepo += 1;
      return { private: true, full_name: repo };
    }
    if (path.startsWith('repos/' + repo + '/issues?') && !data && mode === 'pages') {
      stats.listIssues += 1;
      if (hooks.onList) hooks.onList({ stats, issues });
      return [issues.map(item => ({ ...item }))];
    }
    if (/^repos\/[^/]+\/[^/]+\/issues\/\d+\/sub_issues\?/.test(path) && !data && mode === 'pages') {
      stats.listSubIssues += 1;
      const routePrefix = path.split('?')[0];
      const attached = links
        .filter(item => item.path === routePrefix)
        .map(item => issues.find(issue => issue.id === item.sub_issue_id))
        .filter(Boolean)
        .map(item => ({ id: item.id, number: item.number, title: item.title }));
      if (hooks.onListSubIssues) hooks.onListSubIssues({ path, stats, attached, links });
      return [attached];
    }
    if (path === 'repos/' + repo + '/issues' && data && (!mode || mode === 'POST')) {
      stats.createIssue += 1;
      if (hooks.beforeCreate) hooks.beforeCreate({ data, stats, issues });
      const number = nextNumber++;
      const created = { number, id: number * 100, title: data.title, body: data.body };
      issues.push(created);
      if (hooks.afterCreate) hooks.afterCreate({ created, data, stats, issues });
      return { number: created.number, id: created.id };
    }
    if (path.endsWith('/sub_issues') && data) {
      stats.linkSubIssue += 1;
      if (hooks.onLink) hooks.onLink({ path, data, stats, links });
      links.push({ path, sub_issue_id: data.sub_issue_id });
      return { ok: true };
    }
    if (mode === 'PATCH' && data) {
      stats.patchIssue += 1;
      const number = Number(path.split('/').at(-1));
      if (hooks.onPatch) hooks.onPatch({ number, data, stats, issues });
      const found = issues.find(item => item.number === number);
      if (found) {
        found.title = data.title;
        found.body = data.body;
      }
      return { number, title: data.title };
    }
    throw new Error(`unexpected gh call: ${path} ${mode || ''}`);
  };

  return { gh, issues, links, stats };
}

test('SC1 保留独立开拍与原有标点，合成确认与开拍无间隔/半角/全角空格组合均命中且原文不变', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const verb = '开拍';
  const confirm = '确认';
  const puncts = ['', '！', '!', '。'];
  const spaces = ['', ' ', '  ', '\u3000', '\t'];

  for (const p of puncts) {
    const standalone = verb + p;
    assert.equal(triggered(standalone), true, `独立口令应命中：${standalone}`);
    assert.equal(classifyTrigger(standalone), 'standalone');
  }

  for (const sp of spaces) {
    for (const p of puncts) {
      const combined = confirm + sp + verb + p;
      assert.equal(triggered(combined), true, `合成肯定命令应命中：${JSON.stringify(combined)}`);
      assert.equal(classifyTrigger(combined), 'combined');
    }
  }

  // 核对使用未经改写的全文，输入原文保持不变，且改写冒充按钮会被拒绝
  const rawCombined = confirm + '\u3000' + verb + '！';
  const digest = boardContentDigest(input.board);
  const sourcePath = makePrivateSource(dir, [
    {
      message_id: 'syn-sc1-01',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: rawCombined,
      at: '2026-12-29T08:00:00Z',
      target: { code: input.code, revision: 'v1', content_sha256: digest },
    },
  ]);
  const payload = makeCommandInput(input, sourcePath, { text: rawCombined, message_id: 'syn-sc1-01' });
  const opts = trustedOpts(sourcePath);
  const checked = check(payload, opts);
  assert.equal(payload.text, rawCombined);
  assert.equal(checked.command?.kind, 'combined');
  assert.equal(checked.command?.message_id, 'syn-sc1-01');

  // 改写原话冒充独立口令必须拒绝
  assert.throws(
    () => check({ ...payload, text: verb }, opts),
    (err) => err.ruleCode === 'INVALID_ROLL_COMMAND' && /原件全文不符/.test(err.message),
  );
});

test('SC2 单纯确认、否定、疑问反问、引述、条件句、提及开拍讨论、混杂他句均不命中，check 拒绝且 open 零外部调用', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const metaDir = mkdtempSync(resolve('_tmp', 'roll-sc2-'));
  t.after(() => rmSync(metaDir, { recursive: true, force: true }));
  const ghTrap = makeGhTrap(metaDir);

  const negativeGroups = {
    单纯确认: ['确认', '确认！', '确认。', '好的'],
    否定: ['不开拍', '不要开拍', '暂不开拍', '不确认开拍'],
    疑问和反问: ['开拍？', '确认开拍？', '确认开拍吗', '怎么还没开拍？', '不是已经确认开拍了吗？'],
    引述: ['「开拍」', '「确认 开拍」', '"确认开拍"', '他说确认开拍', '> 确认 开拍'],
    条件句: ['如果没问题就开拍', '补齐后确认开拍', '若无异议则开拍'],
    提及开拍的讨论: ['什么时候开拍', '开拍前', '讨论确认开拍规则', '开工'],
    混杂其他句子: ['确认开拍，顺便换背景', '确认。开拍。', '确认\n开拍', '先看分镜 确认开拍'],
  };

  const before = snapshotTree(dir);
  for (const [category, samples] of Object.entries(negativeGroups)) {
    for (const sample of samples) {
      assert.equal(triggered(sample), false, `[${category}] 不应命中：${JSON.stringify(sample)}`);
      assert.throws(
        () => check({ ...input, text: sample }),
        (err) => err.exitCode === 2 && /仅明确的开拍指令可开单/.test(err.message),
        `[${category}] check 应拒绝：${JSON.stringify(sample)}`,
      );
      let ghCalls = 0;
      assert.throws(
        () => open({ ...input, text: sample }, () => {
          ghCalls += 1;
          throw new Error('should not call gh');
        }),
        /仅明确的开拍指令可开单/,
      );
      assert.equal(ghCalls, 0, `[${category}] open 不得发起外部调用：${JSON.stringify(sample)}`);
    }
  }

  // CLI 入口同样拒绝且零 gh 调用、目录零写入
  const cliFile = join(metaDir, 'sc2-neg.json');
  writeFileSync(cliFile, JSON.stringify({ ...input, text: '不是已经确认开拍了吗？' }), 'utf8');
  const cli = spawnSync(process.execPath, [ROLL_CLI, 'open', cliFile], { encoding: 'utf8', env: ghTrap.env });
  assert.notEqual(cli.status, 0);
  assert.equal(ghTrap.calls(), 0);
  assert.deepEqual(snapshotTree(dir), before);
});

test('SC3 组合指令核对本人私有原件、消息号与目标版本，拒非本人、来源不明、撤回、原文不符、换版、同版换内容、仅确认与定时唤醒', { skip: noVideo }, (t) => {
  const { input, dir, ff } = fixture(t);
  const digest = boardContentDigest(input.board);
  const revFileRel = 'adopted-rev.json';
  writeFileSync(join(dir, revFileRel), JSON.stringify({ note: '已采纳修订' }), 'utf8');
  const revSha = sha256File(join(dir, revFileRel));

  const validTarget = {
    code: input.code,
    revision: 'v1',
    content_sha256: digest,
    adopted_revision: { file: revFileRel, sha256: revSha },
  };
  const baseRecord = {
    message_id: 'syn-sc3-ok',
    role: 'user',
    sender: 'syn-owner',
    private: true,
    kind: 'direct',
    text: '确认 开拍',
    at: '2026-12-29T08:00:00Z',
    retracted: false,
    target: validTarget,
  };

  const before = snapshotTree(dir);

  // 1) 正例：本人私有原件 + 已采纳修订匹配 -> check 通过且只读；按钮原口令同样有效
  const okSource = makePrivateSource(dir, [
    baseRecord,
    { ...baseRecord, message_id: 'syn-sc3-btn', kind: 'button', text: '开拍' },
  ], 'src-ok.json');
  const okOpts = trustedOpts(okSource);
  const okPayload = makeCommandInput(input, okSource, {
    text: '确认 开拍',
    message_id: 'syn-sc3-ok',
    target: validTarget,
  });
  assert.equal(check(okPayload, okOpts).command?.message_id, 'syn-sc3-ok');
  const btnPayload = makeCommandInput(input, okSource, {
    text: '开拍',
    message_id: 'syn-sc3-btn',
    target: validTarget,
  });
  assert.equal(check(btnPayload, okOpts).command?.kind, 'standalone');
  assert.deepEqual(snapshotTree(dir), [...before, ['src-ok.json', 'file', sha256File(okSource)]].sort((a, b) => a[0].localeCompare(b[0])));

  // 2) 缺少原件 / 自填标志 / 缺少独立可信来源 -> 拒绝
  assert.throws(() => check({ ...input, text: '确认 开拍' }), /私有原件/);
  assert.throws(() => check({ ...input, text: '确认 开拍', command: { verified: true, isSelf: true } }), /消息号/);
  assert.throws(() => check(okPayload), (err) => err.ruleCode === 'UNTRUSTED_ROLL_SOURCE');

  // 3) 来源不明（消息号不存在 / 原件路径为软链） -> 拒绝
  assert.throws(() => check(makeCommandInput(input, okSource, { text: '确认 开拍', message_id: 'syn-missing', target: validTarget }), okOpts), /找不到对应消息号/);
  const linkSource = join(dir, 'src-link.json');
  symlinkSync(okSource, linkSource);
  assert.throws(() => check(makeCommandInput(input, linkSource, { text: '确认 开拍', message_id: 'syn-sc3-ok', target: validTarget }), trustedOpts(linkSource)), { ruleCode: 'INVALID_ASSET' });

  // 4) 非本人（sender 不符 / role 非 user / 非私聊） -> 拒绝
  const badActorSource = makePrivateSource(dir, [
    { ...baseRecord, message_id: 'm-other-sender', sender: 'other-person' },
    { ...baseRecord, message_id: 'm-assistant', role: 'assistant' },
    { ...baseRecord, message_id: 'm-public', private: false },
  ], 'src-actor.json');
  for (const id of ['m-other-sender', 'm-assistant', 'm-public']) {
    assert.throws(() => open(makeCommandInput(input, badActorSource, { text: '确认 开拍', message_id: id, target: validTarget }), assert.fail, trustedOpts(badActorSource)));
  }

  // 5) 已撤回（字段标记 & 独立撤回事件，撤回优先） -> 拒绝
  const retractSource = makePrivateSource(dir, [
    { ...baseRecord, message_id: 'm-ret-flag', retracted: true },
    { ...baseRecord, message_id: 'm-ret-status', status: 'retracted' },
    { ...baseRecord, message_id: 'm-ret-evt' },
    { type: 'retract', target_message_id: 'm-ret-evt', at: '2026-12-29T08:01:00Z' },
  ], 'src-retract.json');
  for (const id of ['m-ret-flag', 'm-ret-status', 'm-ret-evt']) {
    assert.throws(
      () => open(makeCommandInput(input, retractSource, { text: '确认 开拍', message_id: id, target: validTarget }), assert.fail, trustedOpts(retractSource)),
      (err) => err.ruleCode === 'ROLL_RETRACTED',
    );
  }

  // 6) 原文不符 / 按钮伪造组合句 / 仅确认 / 定时唤醒与系统提醒与引述 -> 拒绝
  const badKindSource = makePrivateSource(dir, [
    { ...baseRecord, message_id: 'm-mismatch', text: '确认开拍' },
    { ...baseRecord, message_id: 'm-btn-combo', kind: 'button', text: '确认 开拍' },
    { ...baseRecord, message_id: 'm-confirm-only', text: '确认' },
    { ...baseRecord, message_id: 'm-timer', kind: 'timer', text: '开拍' },
    { ...baseRecord, message_id: 'm-reconcile', kind: 'reconcile', text: '确认 开拍' },
    { ...baseRecord, message_id: 'm-wake-flag', wake: true, text: '确认 开拍' },
    { ...baseRecord, message_id: 'm-quote-flag', quoted: true, text: '确认 开拍' },
    { ...baseRecord, message_id: 'm-forward-flag', forwarded: true, text: '确认 开拍' },
  ], 'src-kind.json');
  const badKindOpts = trustedOpts(badKindSource);
  assert.throws(() => check(makeCommandInput(input, badKindSource, { text: '确认 开拍', message_id: 'm-mismatch', target: validTarget }), badKindOpts), /原件全文不符/);
  assert.throws(() => check(makeCommandInput(input, badKindSource, { text: '确认 开拍', message_id: 'm-btn-combo', target: validTarget }), badKindOpts), /按钮输入仅允许/);
  assert.throws(() => check(makeCommandInput(input, badKindSource, { text: '确认', message_id: 'm-confirm-only', target: validTarget }), badKindOpts), /仅明确的开拍指令可开单/);
  assert.throws(() => check(makeCommandInput(input, badKindSource, { text: '开拍', message_id: 'm-timer', target: validTarget }), badKindOpts), /来源类型无效/);
  for (const id of ['m-reconcile', 'm-wake-flag', 'm-quote-flag', 'm-forward-flag']) {
    assert.throws(() => open(makeCommandInput(input, badKindSource, { text: '确认 开拍', message_id: id, target: validTarget }), assert.fail, badKindOpts));
  }

  // 7) 同消息换版（v1 -> v2）与跨片（换 code） -> 拒绝
  const v2Board = join(dir, 'v2');
  run('start', v2Board, ['甲', '乙', '丙']);
  run('pick', v2Board, { choice: 1, record: '模拟选择' });
  const v2Audio = join(dir, 'tone.wav');
  const v2Imgs = ['red', 'blue'].map(c => ({ file: join(dir, c + '.png'), final: true }));
  run('preview', v2Board, { shots: [{ id: 'S01', scene: 'A', action: '色块移动', seconds: 10, lines: [], images: v2Imgs, audio: v2Audio }] });
  run('approve', v2Board, { approved: true, record: '模拟确认v2', version: 2 });
  assert.throws(
    () => open(makeCommandInput({ ...input, board: v2Board }, okSource, {
      text: '确认 开拍',
      message_id: 'syn-sc3-ok',
      target: { ...validTarget, revision: 'v2', content_sha256: boardContentDigest(v2Board) },
    }), assert.fail, okOpts),
    /目标绑定与私有原件记录不符|跨版复用/,
  );
  assert.throws(
    () => open(makeCommandInput({ ...input, board: v2Board }, okSource, {
      text: '确认 开拍',
      message_id: 'syn-sc3-ok',
      target: validTarget,
    }), assert.fail, okOpts),
    /目标版本与当前版本不符|跨版复用/,
  );
  assert.throws(
    () => open(makeCommandInput({ ...input, code: 'other-film' }, okSource, {
      text: '确认 开拍',
      message_id: 'syn-sc3-ok',
      target: validTarget,
    }), assert.fail, okOpts),
    /片子代号与当前片子不符|跨片复用/,
  );

  // 8) 篡改已采纳修订文件（追认未确认改动） -> 拒绝
  writeFileSync(join(dir, revFileRel), JSON.stringify({ note: '未经确认的额外改动' }), 'utf8');
  assert.throws(() => open(okPayload, assert.fail, okOpts), /已采纳修订已变更/);
  writeFileSync(join(dir, revFileRel), JSON.stringify({ note: '已采纳修订' }), 'utf8');
  assert.equal(check(okPayload, okOpts).command?.message_id, 'syn-sc3-ok');

  // 9) 同版换掉已确认内容（目录名仍为 v1，但内容重新定稿） -> 拒绝
  rmSync(input.board, { recursive: true, force: true });
  run('start', input.board, ['甲', '乙', '丙']);
  run('pick', input.board, { choice: 1, record: '模拟选择' });
  const altImg = join(dir, 'green.png');
  ff('color=c=green:s=64x64', '-frames:v', '1', altImg);
  run('preview', input.board, {
    shots: [{
      id: 'S01',
      scene: 'A',
      action: '替换后的新动作',
      seconds: 10,
      lines: [],
      images: [{ file: altImg, final: true }, { file: altImg, final: true }],
      audio: v2Audio,
    }],
  });
  run('approve', input.board, { approved: true, record: '替换后的同版v1', version: 1 });
  assert.notEqual(boardContentDigest(input.board), digest);
  assert.throws(() => open(okPayload, assert.fail, okOpts), /同版已确认内容已变更/);
});

test('SC4a 缺资料受阻不写入不消耗原指令，补齐后同消息接续；重复投递先核实回执且零写入，换消息或去原件不得重开同版', { skip: noVideo }, (t) => {
  const { input, dir, manifest } = twoSegmentFixture(t);
  const digest = boardContentDigest(input.board);
  const target = { code: input.code, revision: 'v1', content_sha256: digest };
  const sourcePath = makePrivateSource(dir, [
    {
      message_id: 'syn-sc4-m1',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: '确认 开拍',
      at: '2026-12-29T08:00:00Z',
      target,
    },
    {
      message_id: 'syn-sc4-m2',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: '确认开拍',
      at: '2026-12-29T08:10:00Z',
      target,
    },
  ]);
  const opts = trustedOpts(sourcePath);

  // 1) 缺资料（props 未定稿）：进入材料核对报缺项，零写入、零 gh 调用、不消耗原指令
  writeFileSync(join(input.props, 'manifest.json'), JSON.stringify({ kind: '道具', phase: '候选', labels: [], images: [] }), 'utf8');
  const blockedPayload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-sc4-m1', target });
  const beforeBlocked = snapshotTree(dir);
  const mock = makeStatefulMockGh(input.repo);
  assert.throws(() => check(blockedPayload, opts), /缺少或无效：.*道具和场景图/);
  assert.throws(() => open(blockedPayload, mock.gh, opts), /缺少或无效：.*道具和场景图/);
  assert.deepEqual(snapshotTree(dir), beforeBlocked);
  assert.equal(mock.stats.getRepo + mock.stats.listIssues + mock.stats.createIssue + mock.stats.linkSubIssue + mock.stats.patchIssue, 0);

  // 2) 补齐资料后用同一消息接续：只建 1 总单 + 2 子单
  manifest('道具');
  const first = open(blockedPayload, mock.gh, opts);
  assert.equal(first.message, '批准执行 demo/film#10');
  assert.deepEqual(first.children, [11, 12]);
  assert.equal(mock.stats.createIssue, 3);
  assert.equal(mock.stats.linkSubIssue, 2);
  assert.equal(mock.stats.patchIssue, 1);

  // 3) 重复投递同一消息：先核实远端回执（listIssues +1 且核实 sub_issues），零写入并返回同一组单号
  const listBeforeRedelivery = mock.stats.listIssues;
  const subListBefore = mock.stats.listSubIssues;
  const second = open(blockedPayload, mock.gh, opts);
  assert.deepEqual(second, first);
  assert.equal(mock.stats.listIssues, listBeforeRedelivery + 1);
  assert.equal(mock.stats.listSubIssues, subListBefore + 1);
  assert.equal(mock.stats.createIssue, 3);
  assert.equal(mock.stats.linkSubIssue, 2);
  assert.equal(mock.stats.patchIssue, 1);

  // 4) 换消息也不得重开同版（零写入）
  const otherMsgPayload = makeCommandInput(input, sourcePath, { text: '确认开拍', message_id: 'syn-sc4-m2', target });
  assert.throws(() => open(otherMsgPayload, mock.gh, opts), (err) => err.ruleCode === 'DUPLICATE_ROLL');
  assert.equal(mock.stats.createIssue, 3);

  // 5) 去掉原件用独立「开拍」也不得重开同版（零写入）
  assert.throws(() => open({ ...input, text: '开拍' }, mock.gh), (err) => err.ruleCode === 'DUPLICATE_ROLL');
  assert.equal(mock.stats.createIssue, 3);

  // 6) 已有回执与远端不一致时停手（不盲目新建）
  const brokenMock = makeStatefulMockGh(input.repo);
  assert.throws(() => open(blockedPayload, brokenMock.gh, opts), (err) => err.ruleCode === 'ROLL_RECEIPT_MISMATCH');
  assert.equal(brokenMock.stats.createIssue, 0);
});

test('SC4b 中断再试只得一组总子单，写入结果不明时拒绝盲目重试', { skip: noVideo }, (t) => {
  // 场景 1：第 2 段子单远端实际已建好但回执丢包中断 -> 重试核实并采纳已建子单，总计仅 1 总 + 2 子
  {
    const { input, dir } = twoSegmentFixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-sc4b-drop',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ]);
    const opts = trustedOpts(sourcePath);
    const payload = makeCommandInput(input, sourcePath, { text: '确认开拍', message_id: 'syn-sc4b-drop', target });
    let droppedOnce = false;
    const mock = makeStatefulMockGh(input.repo, {
      afterCreate: ({ stats }) => {
        if (stats.createIssue === 3 && !droppedOnce) {
          droppedOnce = true;
          throw new Error('simulated response drop after child 2 created');
        }
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_WRITE_UNCERTAIN');
    assert.equal(mock.issues.length, 3);

    // 同消息重试：核对远端找到已建第 2 段子单，补挂载并切换 [总]，不新建第 4 张单
    const recovered = open(payload, mock.gh, opts);
    assert.equal(recovered.message, '批准执行 demo/film#10');
    assert.deepEqual(recovered.children, [11, 12]);
    assert.equal(mock.stats.createIssue, 3);
    assert.equal(mock.issues.length, 3);
    assert.equal(mock.issues[0].title, '[总] 视频开拍：long-demo-name v1');
  }

  // 场景 2：PATCH 切换 [总] 中断 -> 重试只补 PATCH，总计仍仅 1 总 + 2 子
  {
    const { input, dir } = twoSegmentFixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-sc4b-patch',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认　开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ]);
    const opts = trustedOpts(sourcePath);
    const payload = makeCommandInput(input, sourcePath, { text: '确认　开拍', message_id: 'syn-sc4b-patch', target });
    let failedPatch = false;
    const mock = makeStatefulMockGh(input.repo, {
      onPatch: () => {
        if (!failedPatch) {
          failedPatch = true;
          throw new Error('simulated patch timeout');
        }
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_FINALIZE_FAILED');
    const recovered = open(payload, mock.gh, opts);
    assert.equal(recovered.message, '批准执行 demo/film#10');
    assert.deepEqual(recovered.children, [11, 12]);
    assert.equal(mock.stats.createIssue, 3);
    assert.equal(mock.stats.linkSubIssue, 2);
    assert.equal(mock.stats.patchIssue, 2);
  }

  // 场景 3：创建总单前网络报错且远端未见对应单据（结果不明） -> 重试禁止盲目再次 POST
  {
    const { input, dir } = fixture(t, 1);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-sc4b-uncertain',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ]);
    const opts = trustedOpts(sourcePath);
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-sc4b-uncertain', target });
    let failedOnce = false;
    const mock = makeStatefulMockGh(input.repo, {
      beforeCreate: () => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('simulated ECONNRESET before response');
        }
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_WRITE_UNCERTAIN');
    assert.equal(mock.stats.createIssue, 1);
    assert.equal(mock.issues.length, 0);

    // 再次重试：核实远端仍无对应绑定单据 -> 结果不明不盲重试，createIssue 维持 1（零新写入）
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_WRITE_UNCERTAIN');
    assert.equal(mock.stats.createIssue, 1);
    assert.equal(mock.issues.length, 0);

    // 远端查询本身失败时同样不盲重试
    const failingListMock = makeStatefulMockGh(input.repo, {
      onList: () => { throw new Error('simulated gh list network error'); },
    });
    assert.throws(() => open(payload, failingListMock.gh, opts), (err) => err.ruleCode === 'ROLL_REMOTE_UNVERIFIED');
    assert.equal(failingListMock.stats.createIssue, 0);
  }
});

test('SC4c 并发双进程调用 roll.mjs open 只得一组总子单', { skip: noVideo }, async (t) => {
  const { input, dir } = twoSegmentFixture(t);
  const digest = boardContentDigest(input.board);
  const target = { code: input.code, revision: 'v1', content_sha256: digest };
  const sourcePath = makePrivateSource(dir, [
    {
      message_id: 'syn-sc4c-race',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: '确认 开拍',
      at: '2026-12-29T08:00:00Z',
      target,
    },
  ]);
  const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-sc4c-race', target });
  const inputFile = join(dir, 'race-input.json');
  writeFileSync(inputFile, JSON.stringify(payload), 'utf8');

  const fakeBin = join(dir, '.race-bin');
  const stateFile = join(dir, '.race-gh-state.json');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ nextNumber: 10, issues: [], links: [], writes: 0 }), 'utf8');

  const fakeGhScript = join(fakeBin, 'gh');
  writeFileSync(fakeGhScript, `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const path = args[1];
const xIdx = args.indexOf('-X');
const method = xIdx !== -1 ? args[xIdx + 1] : null;
const isPages = args.includes('--paginate');
const stdin = args.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
const data = stdin ? JSON.parse(stdin) : null;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

if (path === 'repos/demo/film' && !data) {
  process.stdout.write(JSON.stringify({ private: true, full_name: 'demo/film' }));
  process.exit(0);
}
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (isPages && !data) {
  if (/\\/sub_issues\\?/.test(path)) {
    const routePrefix = path.split('?')[0];
    const attached = state.links
      .filter(l => l.path === routePrefix)
      .map(l => state.issues.find(i => i.id === l.sub_issue_id))
      .filter(Boolean)
      .map(i => ({ id: i.id, number: i.number, title: i.title }));
    process.stdout.write(JSON.stringify([attached]));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([state.issues]));
  process.exit(0);
}
Atomics.wait(sleepBuf, 0, 0, 40);
state.writes += 1;
if (path === 'repos/demo/film/issues' && (!method || method === 'POST')) {
  const number = state.nextNumber++;
  const issue = { number, id: number * 100, title: data.title, body: data.body };
  state.issues.push(issue);
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  process.stdout.write(JSON.stringify({ number: issue.number, id: issue.id }));
  process.exit(0);
}
if (path.endsWith('/sub_issues')) {
  state.links.push({ path, sub_issue_id: data.sub_issue_id });
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (method === 'PATCH') {
  const num = Number(path.split('/').at(-1));
  const found = state.issues.find(i => i.number === num);
  if (found) { found.title = data.title; found.body = data.body; }
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  process.stdout.write(JSON.stringify({ number: num }));
  process.exit(0);
}
process.exit(2);
`, 'utf8');
  chmodSync(fakeGhScript, 0o755);

  const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH || ''}` };
  const runProc = () => new Promise((resolveProc) => {
    const child = spawn(process.execPath, [ROLL_CLI, 'open', inputFile, '--source', sourcePath, '--owner', 'syn-owner'], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolveProc({ code, stdout, stderr }));
  });

  const [r1, r2] = await Promise.all([runProc(), runProc()]);
  assert.equal(r1.code, 0, r1.stderr + r1.stdout);
  assert.equal(r2.code, 0, r2.stderr + r2.stdout);
  assert.deepEqual(JSON.parse(r1.stdout), { message: '批准执行 demo/film#10', children: [11, 12] });
  assert.deepEqual(JSON.parse(r2.stdout), { message: '批准执行 demo/film#10', children: [11, 12] });

  const finalState = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(finalState.issues.length, 3, '并发调用只能创建 1 总 + 2 子共 3 张单');
  assert.equal(finalState.links.length, 2);
  assert.equal(finalState.writes, 6);
  assert.equal(fs.existsSync(join(dir, '.roll-ledger.lock')), false, '锁目录须在结束后释放');
});

test('SC5 只读回放契约与技能文档核对：首条组合指令进材料检查、后续追问不触发、目录零变更', { skip: noVideo }, (t) => {
  const { input, dir } = fixture(t);
  const digest = boardContentDigest(input.board);
  const target = { code: input.code, revision: 'v1', content_sha256: digest };
  const sourcePath = makePrivateSource(dir, [
    {
      message_id: 'syn-replay-1',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: '确认 开拍',
      at: '2026-12-29T08:00:00Z',
      target,
    },
    {
      message_id: 'syn-replay-2',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: '怎么还没开拍？',
      at: '2026-12-29T08:05:00Z',
      target,
    },
  ]);
  const opts = trustedOpts(sourcePath);

  // 故意缺动态试片，验证首条指令通过触发与原件核验并进入材料核对，后续追问在触发阶段被拒
  const before = snapshotTree(dir);
  const firstPayload = makeCommandInput({ ...input, newModel: true }, sourcePath, {
    text: '确认 开拍',
    message_id: 'syn-replay-1',
    target,
  });
  const secondPayload = makeCommandInput({ ...input, newModel: true }, sourcePath, {
    text: '怎么还没开拍？',
    message_id: 'syn-replay-2',
    target,
  });

  assert.throws(() => check(firstPayload, opts), /缺少或无效：.*动态试片/);
  assert.throws(() => check(secondPayload, opts), /仅明确的开拍指令可开单/);
  assert.deepEqual(snapshotTree(dir), before);

  // 核对 film-roll/SKILL.md 与 film-board/SKILL.md 关键口径
  const rollSkill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8');
  for (const must of ['私有原件核验', '撤回优先', '不消耗原指令', '结果不明', '换用其他消息']) {
    assert.ok(rollSkill.includes(must), `film-roll/SKILL.md 缺少「${must}」`);
  }
  const boardSkill = readFileSync(fileURLToPath(new URL('../../film-board/SKILL.md', import.meta.url)), 'utf8');
  for (const must of ['只写 `开拍` 两字', '同样有效', '不再向本人重复索要', '撤回优先']) {
    assert.ok(boardSkill.includes(must), `film-board/SKILL.md 缺少「${must}」`);
  }
});

test('预审回归：独立可信原件、查重期间撤回、混合入口并发、远端父子挂载核实与死进程残锁回收', { skip: noVideo }, async (t) => {
  // 1) P1-1：输入 JSON 自指向或混入 messages/输入字段、缺少独立可信 owner/source 均拒绝
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const selfFile = join(dir, 'self-forged-input.json');
    const forgedPayload = {
      ...input,
      text: '确认 开拍',
      messages: [
        {
          message_id: 'forged-1',
          role: 'user',
          sender: 'forged-owner',
          private: true,
          kind: 'direct',
          text: '确认 开拍',
          at: '2026-12-29T08:00:00Z',
          target,
        },
      ],
      command: { message_id: 'forged-1', owner: 'forged-owner', source: selfFile, target },
    };
    writeFileSync(selfFile, JSON.stringify(forgedPayload), 'utf8');
    // 无独立可信配置直接调用 -> 拒
    assert.throws(() => open(forgedPayload, assert.fail), (err) => err.ruleCode === 'UNTRUSTED_ROLL_SOURCE');
    // 即使显式传入 --source 指向输入文件本身 -> 拒（dev/ino 相同 + 禁止混入输入字段）
    assert.throws(
      () => open(forgedPayload, assert.fail, { source: selfFile, owner: 'forged-owner', inputFile: selfFile }),
      (err) => err.ruleCode === 'UNTRUSTED_ROLL_SOURCE',
    );
    const cli = spawnSync(process.execPath, [ROLL_CLI, 'check', selfFile, '--source', selfFile, '--owner', 'forged-owner'], { encoding: 'utf8' });
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /不能指向输入 JSON 文件本身|UNTRUSTED_ROLL_SOURCE/);
  }

  // 2) P1-2：锁内查重返回前原件撤回 -> 首次写入前复核拦下，零建单
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourceRecords = [
      {
        message_id: 'syn-race-retract',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ];
    const sourcePath = makePrivateSource(dir, sourceRecords, 'src-race-retract.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-race-retract', target });
    const mock = makeStatefulMockGh(input.repo, {
      onList: () => {
        writeFileSync(sourcePath, JSON.stringify([
          ...sourceRecords,
          { type: 'retract', target_message_id: 'syn-race-retract', at: '2026-12-29T08:01:00Z' },
        ]), 'utf8');
      },
    });
    assert.throws(
      () => open(payload, mock.gh, trustedOpts(sourcePath)),
      (err) => err.ruleCode === 'ROLL_RETRACTED',
    );
    assert.equal(mock.stats.createIssue, 0);
    assert.equal(mock.issues.length, 0);
  }

  // 3) P1-3：混合入口并发（无原件独立「开拍」与组合「确认 开拍」同时跑）只建一组总子单
  {
    const { input, dir } = twoSegmentFixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-mixed-1',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-mixed.json');
    const comboFile = join(dir, 'mixed-combo.json');
    const legacyFile = join(dir, 'mixed-legacy.json');
    writeFileSync(comboFile, JSON.stringify(makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-mixed-1', target })), 'utf8');
    writeFileSync(legacyFile, JSON.stringify({ ...input, text: '开拍' }), 'utf8');

    const fakeBin = join(dir, '.mixed-bin');
    const stateFile = join(dir, '.mixed-gh-state.json');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ nextNumber: 10, issues: [], links: [] }), 'utf8');
    const fakeGh = join(fakeBin, 'gh');
    writeFileSync(fakeGh, `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const args = process.argv.slice(2);
const path = args[1];
const xIdx = args.indexOf('-X');
const method = xIdx !== -1 ? args[xIdx + 1] : null;
const isPages = args.includes('--paginate');
const stdin = args.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
const data = stdin ? JSON.parse(stdin) : null;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
if (path === 'repos/demo/film' && !data) {
  process.stdout.write(JSON.stringify({ private: true, full_name: 'demo/film' }));
  process.exit(0);
}
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (isPages && !data) {
  Atomics.wait(sleepBuf, 0, 0, 50);
  if (/\\/sub_issues\\?/.test(path)) {
    const routePrefix = path.split('?')[0];
    const attached = state.links.filter(l => l.path === routePrefix)
      .map(l => state.issues.find(i => i.id === l.sub_issue_id)).filter(Boolean);
    process.stdout.write(JSON.stringify([attached]));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([state.issues]));
  process.exit(0);
}
Atomics.wait(sleepBuf, 0, 0, 40);
if (path === 'repos/demo/film/issues' && (!method || method === 'POST')) {
  const number = state.nextNumber++;
  const issue = { number, id: number * 100, title: data.title, body: data.body };
  state.issues.push(issue);
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  process.stdout.write(JSON.stringify({ number: issue.number, id: issue.id }));
  process.exit(0);
}
if (path.endsWith('/sub_issues')) {
  state.links.push({ path, sub_issue_id: data.sub_issue_id });
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  process.stdout.write(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (method === 'PATCH') {
  const num = Number(path.split('/').at(-1));
  const found = state.issues.find(i => i.number === num);
  if (found) { found.title = data.title; found.body = data.body; }
  fs.writeFileSync(stateFile, JSON.stringify(state), 'utf8');
  process.stdout.write(JSON.stringify({ number: num }));
  process.exit(0);
}
process.exit(2);
`, 'utf8');
    chmodSync(fakeGh, 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH || ''}` };
    const runCmd = (cliArgs) => new Promise((done) => {
      const child = spawn(process.execPath, [ROLL_CLI, ...cliArgs], { env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', code => done({ code, stdout, stderr }));
    });
    const [rLegacy, rCombo] = await Promise.all([
      runCmd(['open', legacyFile]),
      runCmd(['open', comboFile, '--source', sourcePath, '--owner', 'syn-owner']),
    ]);
    const okCount = [rLegacy, rCombo].filter(r => r.code === 0).length;
    assert.equal(okCount, 1, `混合入口并发只能有一个成功，实际 legacy=${rLegacy.code} combo=${rCombo.code}`);
    const finalState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(finalState.issues.length, 3, '混合入口并发只能创建 1 总 + 2 子共 3 张单');
  }

  // 4) P1-4：挂载报 "Already a sub-issue of another parent" 不得假装成功；已完成回执若远端掉挂载或改子单正文/标题必须拒绝
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-link-check',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-link-check.json');
    const opts = trustedOpts(sourcePath);
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-link-check', target });
    let rejectLink = true;
    const mock = makeStatefulMockGh(input.repo, {
      onLink: () => {
        if (rejectLink) throw new Error('Already a sub-issue of another parent');
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_LINK_FAILED');
    assert.equal(mock.links.length, 0);
    assert.equal(mock.stats.patchIssue, 0);

    // 放行挂载后重试完成
    rejectLink = false;
    const okOut = open(payload, mock.gh, opts);
    assert.equal(okOut.message, '批准执行 demo/film#10');
    assert.equal(mock.links.length, 1);

    // 篡改远端：移除父子挂载 -> 重投必须拒绝
    const savedLinks = mock.links.splice(0);
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RECEIPT_MISMATCH');
    mock.links.push(...savedLinks);

    // 篡改远端：改子单标题 -> 重投必须拒绝
    const origChildTitle = mock.issues[1].title;
    mock.issues[1].title = '[子1/1] 被改标题';
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RECEIPT_MISMATCH');
    mock.issues[1].title = origChildTitle;

    // 篡改远端：清除子单绑定标签 -> 重投必须拒绝
    const origChildBody = mock.issues[1].body;
    mock.issues[1].body = 'tampered body without binding';
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RECEIPT_MISMATCH');
    mock.issues[1].body = origChildBody;

    // 恢复一致后重投正常幂等返回
    assert.deepEqual(open(payload, mock.gh, opts), okOut);
  }

  // 5) P2-5：持锁子进程在远端读取阶段异常退出（finally 未运行）遗留锁目录 -> 后续重试安全回收残锁并完成开单
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-stale-lock',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-stale.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-stale-lock', target });
    const inputFile = join(dir, 'stale-input.json');
    writeFileSync(inputFile, JSON.stringify(payload), 'utf8');

    const killBin = join(dir, '.kill-bin');
    mkdirSync(killBin, { recursive: true });
    const killGh = join(killBin, 'gh');
    // 模拟在首次远端读取时向父进程（即持锁的 roll.mjs）发 SIGKILL，令 finally 不执行
    writeFileSync(killGh, `#!/usr/bin/env node
try { process.kill(process.ppid, 'SIGKILL'); } catch {}
process.exit(1);
`, 'utf8');
    chmodSync(killGh, 0o755);

    const killed = spawnSync(
      process.execPath,
      [ROLL_CLI, 'open', inputFile, '--source', sourcePath, '--owner', 'syn-owner'],
      { env: { ...process.env, PATH: `${killBin}:${process.env.PATH || ''}` }, encoding: 'utf8' },
    );
    assert.notEqual(killed.status, 0);
    assert.equal(fs.existsSync(join(dir, '.roll-ledger.lock')), true, 'SIGKILL 后应遗留残锁目录');

    // 紧接着重试：识别持锁 PID 已死并安全回收残锁，完成开单且无残锁遗留
    const mock = makeStatefulMockGh(input.repo);
    const recovered = open(payload, mock.gh, trustedOpts(sourcePath));
    assert.equal(recovered.message, '批准执行 demo/film#10');
    assert.deepEqual(recovered.children, [11]);
    assert.equal(fs.existsSync(join(dir, '.roll-ledger.lock')), false, '回收并完成后不应遗留锁目录');
  }
});

test('二轮复审回归：重投查挂载期撤回、恢复期脱挂与改标题、同号异 ID 误认挂载、非空残锁不误删', { skip: noVideo }, (t) => {
  // 1) P1-2b：已完成重投在 fetchParentSubIssues 期间原件撤回 -> 禁止返回「批准执行」，必须抛 ROLL_RETRACTED
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourceRecords = [
      {
        message_id: 'syn-r2-retract',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ];
    const sourcePath = makePrivateSource(dir, sourceRecords, 'src-r2-retract.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-r2-retract', target });
    const opts = trustedOpts(sourcePath);
    let retractOnSubList = false;
    const mock = makeStatefulMockGh(input.repo, {
      onListSubIssues: () => {
        if (retractOnSubList) {
          retractOnSubList = false;
          writeFileSync(sourcePath, JSON.stringify([
            ...sourceRecords,
            { type: 'retract', target_message_id: 'syn-r2-retract', at: '2026-12-29T08:02:00Z' },
          ]), 'utf8');
        }
      },
    });
    const first = open(payload, mock.gh, opts);
    assert.equal(first.message, '批准执行 demo/film#10');

    retractOnSubList = true;
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RETRACTED');
  }

  // 2) P1-4b-1：child_linked 后 PATCH 失败，恢复前远端摘除父子挂载 -> 必须抛 ROLL_RECEIPT_MISMATCH 且不得 PATCH 成 [总]
  {
    const { input, dir } = twoSegmentFixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-r2-unlinked',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-r2-unlinked.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-r2-unlinked', target });
    const opts = trustedOpts(sourcePath);
    let failPatchOnce = true;
    const mock = makeStatefulMockGh(input.repo, {
      onPatch: () => {
        if (failPatchOnce) {
          failPatchOnce = false;
          throw new Error('simulated patch timeout');
        }
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_FINALIZE_FAILED');
    assert.equal(mock.stats.patchIssue, 1);

    // 远端摘除挂载后再重试：应核查远端 sub_issues 发现脱挂并停手，不补 PATCH
    mock.links.splice(0);
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RECEIPT_MISMATCH');
    assert.equal(mock.stats.patchIssue, 1);
    assert.equal(mock.issues[0].title, '[筹备] 视频开拍：long-demo-name v1');
  }

  // 3) P1-4b-2：create_child 回执丢包后远端绑定子单标题被篡改 -> 采纳前必须校验标题并抛 ROLL_RECEIPT_MISMATCH
  {
    const { input, dir } = twoSegmentFixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-r2-tampered-title',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-r2-tampered-title.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-r2-tampered-title', target });
    const opts = trustedOpts(sourcePath);
    let dropOnce = true;
    const mock = makeStatefulMockGh(input.repo, {
      afterCreate: ({ stats }) => {
        if (stats.createIssue === 3 && dropOnce) {
          dropOnce = false;
          throw new Error('simulated drop after child 2 created');
        }
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_WRITE_UNCERTAIN');
    mock.issues[2].title = '[子2/2] 被篡改的远端标题';
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RECEIPT_MISMATCH');
    assert.equal(mock.stats.patchIssue, 0);
  }

  // 4) P1-4c：挂载报错后 sub_issues 返回同号异 ID（外仓 issue） -> 不得误认已挂载，必须抛 ROLL_LINK_FAILED
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-r2-foreign-id',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-r2-foreign-id.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-r2-foreign-id', target });
    const opts = trustedOpts(sourcePath);
    const mock = makeStatefulMockGh(input.repo, {
      onLink: () => {
        throw new Error('Already a sub-issue of another parent');
      },
      onListSubIssues: ({ attached }) => {
        // 塞入同 number=11 但不同全局 id=999999 的异仓子单
        attached.push({ number: 11, id: 999999, title: '[子1/1] 异仓同号单' });
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_LINK_FAILED');
    assert.equal(mock.stats.patchIssue, 0);
  }

  // 5) P2-5b：.roll-ledger.lock 目录下存在非 owner.json 未知文件且超过宽限期 -> 绝不递归误删，保留文件并报 ROLL_LOCK_BUSY
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourcePath = makePrivateSource(dir, [
      {
        message_id: 'syn-r2-nonempty-lock',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
    ], 'src-r2-nonempty-lock.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-r2-nonempty-lock', target });
    const opts = trustedOpts(sourcePath);
    const lockDir = join(dir, '.roll-ledger.lock');
    const keepFile = join(lockDir, 'unrelated.txt');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(keepFile, 'preserve-me', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockDir, oldTime, oldTime);

    const mock = makeStatefulMockGh(input.repo);
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_LOCK_BUSY');
    assert.equal(fs.existsSync(keepFile), true, '非空锁目录内的未知文件不得被误删');
    assert.equal(readFileSync(keepFile, 'utf8'), 'preserve-me');
    assert.equal(mock.stats.createIssue, 0);
  }

  // 6) P1-2c：首次开单最后一次 PATCH 期间原件撤回 -> 保留 parent_finalized 写入证据、不写 completed、不返回「批准执行」，且禁止重开同版
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const sourceRecords = [
      {
        message_id: 'syn-r3-patch-retract',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认 开拍',
        at: '2026-12-29T08:00:00Z',
        target,
      },
      {
        message_id: 'syn-r3-other',
        role: 'user',
        sender: 'syn-owner',
        private: true,
        kind: 'direct',
        text: '确认开拍',
        at: '2026-12-29T08:05:00Z',
        target,
      },
    ];
    const sourcePath = makePrivateSource(dir, sourceRecords, 'src-r3-patch-retract.json');
    const payload = makeCommandInput(input, sourcePath, { text: '确认 开拍', message_id: 'syn-r3-patch-retract', target });
    const opts = trustedOpts(sourcePath);
    const mock = makeStatefulMockGh(input.repo, {
      onPatch: () => {
        writeFileSync(sourcePath, JSON.stringify([
          ...sourceRecords,
          { type: 'retract', target_message_id: 'syn-r3-patch-retract', at: '2026-12-29T08:02:00Z' },
        ]), 'utf8');
      },
    });
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RETRACTED');
    assert.equal(mock.stats.patchIssue, 1);

    // 账本保留已发生的远端写入证据（parent_finalized），但绝无 completed 行
    const ledgerLines = readFileSync(join(dir, 'roll-ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.equal(ledgerLines.some(row => row.type === 'parent_finalized'), true);
    assert.equal(ledgerLines.some(row => row.type === 'completed'), false);

    // 同一消息重投仍报 ROLL_RETRACTED（零新增 gh 写入），换消息或独立开拍仍报 DUPLICATE_ROLL（不盲目重开同版）
    const writesBefore = mock.stats.createIssue + mock.stats.linkSubIssue + mock.stats.patchIssue;
    assert.throws(() => open(payload, mock.gh, opts), (err) => err.ruleCode === 'ROLL_RETRACTED');
    const otherPayload = makeCommandInput(input, sourcePath, { text: '确认开拍', message_id: 'syn-r3-other', target });
    assert.throws(() => open(otherPayload, mock.gh, opts), (err) => err.ruleCode === 'DUPLICATE_ROLL');
    assert.throws(() => open({ ...input, text: '开拍' }, mock.gh), (err) => err.ruleCode === 'DUPLICATE_ROLL');
    assert.equal(mock.stats.createIssue + mock.stats.linkSubIssue + mock.stats.patchIssue, writesBefore);
  }
});

test('F1/F2 回归：独立开拍保留首尾换行/纵向空白兼容，私有原件支持单行与多行 JSONL 并校验末行完整与坏行', { skip: noVideo }, (t) => {
  // F1: 首尾换行与 \u2028 纵向空白保持与旧版一致；句内换行仍被拒绝
  {
    const { input } = fixture(t);
    for (const raw of ['开拍\n', '\n开拍\n', '\u2028开拍！\u2028']) {
      assert.equal(triggered(raw), true, `独立开拍含首尾空白应保持兼容：${JSON.stringify(raw)}`);
      assert.equal(classifyTrigger(raw), 'standalone');
      const checked = check({ ...input, text: raw });
      assert.equal(checked.code, input.code);
    }
    assert.equal(triggered('确认 开拍\n'), true);
    assert.equal(classifyTrigger('确认 开拍\n'), 'combined');
    assert.equal(triggered('确认\n开拍'), false);
    assert.equal(triggered('开\n拍'), false);
  }

  // F2: 单行 JSONL、多行 JSONL（含撤回事件）、末行缺换行、坏行与混入输入字段
  {
    const { input, dir } = fixture(t);
    const digest = boardContentDigest(input.board);
    const target = { code: input.code, revision: 'v1', content_sha256: digest };
    const rec = {
      message_id: 'syn-jsonl-1',
      role: 'user',
      sender: 'syn-owner',
      private: true,
      kind: 'direct',
      text: '确认 开拍',
      at: '2026-12-29T08:00:00Z',
      target,
    };

    // 单行合法 JSONL（带末尾换行）
    const singleJsonl = join(dir, 'single.jsonl');
    writeFileSync(singleJsonl, `${JSON.stringify(rec)}\n`, 'utf8');
    const singlePayload = makeCommandInput(input, singleJsonl, { text: '确认 开拍', message_id: 'syn-jsonl-1', target });
    const checked = check(singlePayload, trustedOpts(singleJsonl));
    assert.equal(checked.command?.message_id, 'syn-jsonl-1');

    // 多行合法 JSONL（含撤回行 -> 撤回优先拒收）
    const multiJsonl = join(dir, 'multi.jsonl');
    writeFileSync(
      multiJsonl,
      `${JSON.stringify(rec)}\n${JSON.stringify({ type: 'retract', target_message_id: 'syn-jsonl-1', at: '2026-12-29T08:01:00Z' })}\n`,
      'utf8',
    );
    const multiPayload = makeCommandInput(input, multiJsonl, { text: '确认 开拍', message_id: 'syn-jsonl-1', target });
    assert.throws(() => check(multiPayload, trustedOpts(multiJsonl)), (err) => err.ruleCode === 'ROLL_RETRACTED');

    // 末行缺换行 -> INVALID_ROLL_SOURCE
    const noEolJsonl = join(dir, 'noeol.jsonl');
    writeFileSync(noEolJsonl, `${JSON.stringify(rec)}\n${JSON.stringify({ type: 'retract', target_message_id: 'other' })}`, 'utf8');
    const noEolPayload = makeCommandInput(input, noEolJsonl, { text: '确认 开拍', message_id: 'syn-jsonl-1', target });
    assert.throws(() => check(noEolPayload, trustedOpts(noEolJsonl)), (err) => err.ruleCode === 'INVALID_ROLL_SOURCE' && /末行不完整/.test(err.message));

    // 单行无换行 -> 同样按末行不完整拒收
    const singleNoEol = join(dir, 'single-noeol.jsonl');
    writeFileSync(singleNoEol, JSON.stringify(rec), 'utf8');
    const singleNoEolPayload = makeCommandInput(input, singleNoEol, { text: '确认 开拍', message_id: 'syn-jsonl-1', target });
    assert.throws(() => check(singleNoEolPayload, trustedOpts(singleNoEol)), (err) => err.ruleCode === 'INVALID_ROLL_SOURCE' && /末行不完整/.test(err.message));

    // JSONL 坏行 -> INVALID_ROLL_SOURCE
    const badLineJsonl = join(dir, 'badline.jsonl');
    writeFileSync(badLineJsonl, `${JSON.stringify(rec)}\n{broken\n`, 'utf8');
    const badLinePayload = makeCommandInput(input, badLineJsonl, { text: '确认 开拍', message_id: 'syn-jsonl-1', target });
    assert.throws(() => check(badLinePayload, trustedOpts(badLineJsonl)), (err) => err.ruleCode === 'INVALID_ROLL_SOURCE' && /JSONL 解析失败/.test(err.message));

    // JSONL 行中混入开拍输入字段 -> UNTRUSTED_ROLL_SOURCE
    const forgedLineJsonl = join(dir, 'forged.jsonl');
    writeFileSync(forgedLineJsonl, `${JSON.stringify({ ...rec, repo: input.repo })}\n`, 'utf8');
    const forgedPayload = makeCommandInput(input, forgedLineJsonl, { text: '确认 开拍', message_id: 'syn-jsonl-1', target });
    assert.throws(() => check(forgedPayload, trustedOpts(forgedLineJsonl)), (err) => err.ruleCode === 'UNTRUSTED_ROLL_SOURCE');
  }
});

test('SC7 open 在视频镜之后缺镜时退出 2，建单前核完契约', { skip: noVideo }, t => {
  const {input, dir} = fixture(t, 2);
  const file = join(dir, 'shots.json');
  writeFileSync(file, JSON.stringify({shots:[{id:'S01',mode:'A'}]}));
  const trap = makeGhTrap(dir);
  const request = join(dir, 'request.json');
  writeFileSync(request, JSON.stringify(input));
  const cli = spawnSync(process.execPath, [ROLL_CLI, 'open', request], {encoding:'utf8', env:trap.env});
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stderr, /S02/);
  assert.equal(trap.calls(), 0);

  writeFileSync(file, JSON.stringify({shots:[{id:'S01',mode:'C'}, {id:'S02',mode:'C'}]}));
  const bodies = [];
  open(input, (path, data, mode) => {
    if (!data) return mode === 'pages' ? [[]] : {private:true,full_name:input.repo};
    if (data.body) bodies.push(data.body);
    return {number:bodies.length,id:bodies.length};
  });
  assert.equal(bodies.length, 3);
  assert.match(bodies[1], /^- \[ \] SC1 核对当前版本本机渲染记录/m);
  assert.doesNotMatch(bodies[1], /升 1080P|两次订单|^>.*SC1/m);
});

test('SC7 绑定开拍指令时后段缺镜不能先建总单，补全后可用原指令开单', { skip: noVideo }, t => {
  const {input, dir} = twoSegmentFixture(t);
  const target = {code:input.code, revision:'v1', content_sha256:boardContentDigest(input.board)};
  const source = makePrivateSource(dir, [{
    message_id:'syn-msg-001', role:'user', sender:'syn-owner', private:true, kind:'direct',
    text:'确认 开拍', at:'2026-12-29T08:00:00Z', target,
  }]);
  const payload = makeCommandInput({...input, film:dir}, source, {target});
  writeFileSync(join(dir, 'film.json'), JSON.stringify({codename:input.code}));
  const mock = makeStatefulMockGh(input.repo);
  const start = () => open(payload, mock.gh, trustedOpts(source));
  assert.throws(start, e => e.exitCode === 2 && /shots.json/.test(e.message));
  const shots = [{id:'S01',mode:'A'}];
  writeFileSync(join(dir, 'shots.json'), JSON.stringify(shots));
  assert.throws(start, e => e.exitCode === 2 && /S02/.test(e.message));
  assert.equal(mock.stats.createIssue, 0);
  shots.push({id:'S02',mode:'C'});
  writeFileSync(join(dir, 'shots.json'), JSON.stringify(shots));
  const {children} = start();
  assert.deepEqual(children, [11,12]);
  assert.match(mock.issues[1].body, /升 1080P/);
  assert.doesNotMatch(mock.issues[2].body, /升 1080P|两次订单/);
  assert.match(mock.issues[2].body, /^- \[ \] SC1 核对当前版本本机渲染记录/m);
});

test('SC7 新片按已确认的分镜契约选条款，不把尚未初始化的纯渲染段当视频段', { skip: noVideo }, t => {
  const { input } = fixture(t, 1, {mode:'C'});
  const mock = makeStatefulMockGh(input.repo);
  open(input, mock.gh);
  assert.match(mock.issues[1].body, /^- \[ \] SC1 核对当前版本本机渲染记录/m);
  assert.doesNotMatch(mock.issues[1].body, /升 1080P|两次订单/);
});
