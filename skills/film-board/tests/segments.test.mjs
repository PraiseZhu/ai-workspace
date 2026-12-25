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
