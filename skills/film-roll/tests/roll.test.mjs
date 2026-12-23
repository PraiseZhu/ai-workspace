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
  for (const override of [{segment:'2'},{card:'b'},{decision:'要改'}])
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

import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { run } from '../../film-board/scripts/lib/flow.mjs';
import { hash } from '../../film-cast/scripts/lib/trace.mjs';
import { sessionTitle, leadSessionTitle } from '../../approve-exec/scripts/lib/session-title.mjs';
import { previewSegment } from '../../video-studio/scripts/lib/assemble.mjs';
import { prepare } from '../../video-studio/scripts/lib/deliver.mjs';
import { sha256File } from '../../video-studio/scripts/lib/film.mjs';

const noVideo = ['ffmpeg','ffprobe'].some(cmd => spawnSync(cmd,['-version']).status !== 0);
function fixture(t) {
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
  run('preview',board,{shots:[{id:'S01',scene:'A',action:'色块移动',seconds:10,lines:[],images,audio}]});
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
  return {input, dir, board, ff, manifest};
}

test('开单标题直接供主控和分段会话使用，缺代号或图数不齐不开单',{skip:noVideo},t=>{
  const {input,manifest} = fixture(t);
  const titles = [];
  open(input,(path,data,method) => {
    if (!data) return method === 'pages' ? [[]] : {private:true};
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
  const plan = prepare(dir,{final,user:'me',messages:[{role:'user',private:true,sender:'me',device:'phone',platform:'phone'}]});
  assert.equal(sha256File(plan.video),plan.sha256);
  assert.deepEqual(readdirSync(join(dir,'delivery')),['final.mp4']);
});

test('查重只匹配同代号同版本的任务，忽略 PR 和相似标题',{skip:noVideo},t=>{
  const {input} = fixture(t);
  const attempt = existing => open({...input,code:'cat'}, (path,data,mode) => {
    if (!data) return mode === 'pages' ? [[],existing] : {private:true};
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
