import { test } from 'node:test';
import assert from 'node:assert/strict';
import { split, mapPreviews, validateFrames } from '../scripts/lib/segments.mjs';

const shots = [
  { id: 'a', scene: '桥', seconds: 18 },
  { id: 'b', scene: '桥', seconds: 12 },
  { id: 'c', scene: '钟', seconds: 2.125, shortSceneReason: '钟声转场' },
  { id: 'd', scene: '钟', seconds: 1.25 },
  { id: 'e', scene: '岸', seconds: 10 },
];

test('segments 独立短场保留理由，普通段和无理由短尾仍受限', () => {
  const segments = split(shots);
  assert.deepEqual(segments.map(s => [s.start_sec, s.end_sec]), [[0, 30], [30, 33.375], [33.375, 43.375]]);
  assert.equal(segments[1].shortSceneReason, '钟声转场');
  assert.deepEqual(split(shots.slice(0, 2)), [
    { scene: '桥', ids: ['a', 'b'], start_sec: 0, end_sec: 30, duration_sec: 30 },
  ]);
  for (const change of [{ shortSceneReason: ' ' }, { scene: '桥' }, { seconds: 31 }, { seconds: 0 }]) {
    assert.throws(() => split(shots.map(s => s.id === 'c' ? { ...s, ...change } : s)));
  }
  assert.throws(() => split([{ ...shots[0], seconds: 30 }, { ...shots[2], scene: '桥' }]));
});

test('segments 预览可跨制作段，不允许漏镜、重复、乱序，跨段复用须全部定稿', () => {
  const segments = split(shots);
  const previews = [{ id: '一', ids: ['a'] }, { id: '二', ids: ['b', 'c', 'd', 'e'] }];
  const mapped = mapPreviews(shots, segments, previews);
  assert.deepEqual(mapped[1].shots.map(s => [s.segment, s.start_sec, s.end_sec]),
    [[0, 18, 30], [1, 30, 32.125], [1, 32.125, 33.375], [2, 33.375, 43.375]]);
  for (const ids of [['b', 'd', 'e'], ['a', 'b', 'c', 'd', 'e'], ['c', 'b', 'd', 'e']]) {
    assert.throws(() => mapPreviews(shots, segments, [previews[0], { id: '二', ids }]), /预览/);
  }
  const frames = shots.map(({ id }) => ({ id, images: [{ sha256: id }, { sha256: 'ref', final: true }] }));
  validateFrames(segments, frames);
  frames[2].images[1].final = false;
  assert.throws(() => validateFrames(segments, frames), /未定稿/);
});

test('定稿底稿绑定完整导出，不覆盖 direction 或改写 schema 1', async () => {
  const { exportShots } = await import('../scripts/lib/segments.mjs');
  const { baseDigest,buildShot } = await import('../../video-studio/scripts/lib/director-shot.mjs');
  const { readFileSync } = await import('node:fs');
  const input = JSON.parse(readFileSync(new URL('../../video-studio/tests/fixtures/director/shot.json',import.meta.url)));
  const script = { shots:[{ id:'rain',scene:'桥',seconds:2,action:'一步',
    direction:{ mode:'C',camera:'track',id:'other',version:0 } }] };
  const frames = [{ images:[{ file:'rain.png' }] }];
  const exported = exportShots(script,frames,3);
  const [base] = exported.shots;
  assert.equal(exported.schema,1);
  assert.equal('last_image' in base.targets, false);
  const pair = [{ images:[...frames[0].images, { file:'end.png' }] }];
  assert.equal(exportShots(script,pair,3).shots[0].targets.last_image, 'end.png');
  assert.deepEqual([base.id,base.mode,base.version,base.targets.hero_image],['rain','C',3,'rain.png']);
  input.draft.base_digest = baseDigest(base);
  assert.equal(buildShot({ ...input,base }).director.make.camera,'track');
  assert.deepEqual(exported,exportShots(script,frames,3));
  assert.throws(() => buildShot({ ...input,base:exportShots(script,frames,4).shots[0] }),/版本/);
});

test('签前连演沿用首镜，签后、跨段或能力不明保留原镜号', async () => {
  const { planPerformances, exportShots } = await import('../scripts/lib/segments.mjs');
  const draft = [3,4,3].map((seconds,i) => ({ id:'S'+i, seconds, scene:'旧屋', action:'举灯',
    performance:'递灯', axis:'东', cast:'父子', first:'p'+i, last:'p'+(i+1), model:'sample' }));
  const cap = { fps:24, model:'sample', maxFrames:240 };
  const grouped = planPerformances(draft,cap);
  assert.equal(grouped.length,1);
  const output = exportShots({shots:grouped},[{images:[{file:'灯'}]}],1);
  assert.deepEqual(output.shots[0].beats.map(b=>[b.sourceShot,b.start,b.end]),
    [['S0',0,72],['S1',72,168],['S2',168,240]]);
  assert.deepEqual(split(grouped)[0].performances[0].beats, output.shots[0].beats);
  for (const patch of [{segment:'2'},{complexContact:true},{requiresTail:true},{version:1},
    {axis:'西'},{cast:'父亲'},{first:'未知',last:'未知'},{model:'other'}]) {
    assert.deepEqual(planPerformances(draft.map((s,i)=>i===1?{...s,...patch}:s),cap),draft.map((s,i)=>i===1?{...s,...patch}:s));
  }
  assert.deepEqual(planPerformances(draft),draft);
  assert.equal(planPerformances(draft,{...cap,maxFrames:239}).length,2);
  grouped[0].beats[2].end++;
  assert.throws(()=>exportShots({shots:grouped},[],1),/节拍/);
});
