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
