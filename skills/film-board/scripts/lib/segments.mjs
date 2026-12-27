import assert from 'node:assert/strict';

// 从尾部找可行切点，避免贪心切出不足十秒的尾段。
export function split(shots) {
  const ids = new Set();
  for (const shot of shots) {
    assert(shot.id && !ids.has(shot.id), '缺少或重复镜号');
    ids.add(shot.id);
    assert(Number.isFinite(shot.seconds) && Math.round(shot.seconds * 1000) > 0, '镜长不足一毫秒');
  }
  const next = new Map([[shots.length, null]]);
  for (let i = shots.length - 1; i >= 0; i--) {
    let ms = 0;
    for (let j = i; j < shots.length && shots[j].scene === shots[i].scene; j++) {
      ms += Math.round(shots[j].seconds * 1000);
      if (ms > 30000) break;
      // 短场理由只认场景首镜，不能把同场的短尾单独豁免。
      const reason = shots[i].shortSceneReason;
      const independent = typeof reason === 'string' && reason.trim() &&
        (i === 0 || shots[i - 1].scene !== shots[i].scene) &&
        (j + 1 === shots.length || shots[j + 1].scene !== shots[i].scene);
      if ((ms >= 10000 || independent) && next.has(j + 1)) next.set(i, j + 1);
    }
  }
  assert(shots.length && next.has(0), '无法按场景切成 10–30 秒的段，请调整镜长或拆镜');
  const result = [];
  let cursor = 0;
  for (let i = 0; i < shots.length; i = next.get(i)) {
    const group = shots.slice(i, next.get(i));
    const start = cursor;
    for (const shot of group) cursor += Math.round(shot.seconds * 1000);
    result.push({
      ...(cursor - start < 10000 ? { shortSceneReason: group[0].shortSceneReason } : {}),
      scene: group[0].scene, ids: group.map(s => s.id),
      start_sec: start / 1000, end_sec: cursor / 1000, duration_sec: (cursor - start) / 1000 });
  }
  return result;
}

// 预览可跨制作段或在段内切镜，映射按镜号保留两个分组的归属。
export function mapPreviews(shots, segments, previews) {
  assert.deepEqual(segments, split(shots), '制作段与分镜不一致');
  assert.deepEqual(previews.flatMap(p => p.ids), shots.map(s => s.id), '预览缺镜、重叠或乱序');
  const production = new Map(segments.flatMap((s, index) => s.ids.map(id => [id, index])));
  const seen = new Set();
  let cursor = 0;
  let productionCursor = 0;
  return previews.map(({ id, ids }) => {
    assert(typeof id === 'string' && id.trim() && !seen.has(id) && Array.isArray(ids) && ids.length,
      '预览段缺镜或编号重复');
    seen.add(id);
    return { id, shots: ids.map(shotId => {
      const start = cursor;
      cursor += Math.round(shots[productionCursor++].seconds * 1000);
      return { id: shotId, segment: production.get(shotId), start_sec: start / 1000, end_sec: cursor / 1000 };
    }) };
  });
}

export function validateFrames(segments, frames) {
  const used = new Map();
  const byId = new Map(frames.map(f => [f.id, f.images]));
  for (const segment of segments) {
    for (const id of segment.ids) {
      const images = byId.get(id);
      assert(images?.length, id + ' 缺分镜图');
      for (const { sha256, final } of images) {
        const prior = used.get(sha256);
        const shared = prior && (prior.shared || prior.segment !== segment);
        const locked = final === true && (!prior || prior.locked);
        assert(!shared || locked, id + ' 跨段共用未定稿图');
        used.set(sha256, { segment, shared, locked });
      }
    }
    if (segment.ids.length === 1) assert(byId.get(segment.ids[0]).length >= 2, segment.ids[0] + ' 缺尾帧');
  }
}

export function exportShots(script, frames, version) {
  let cursor = 0;
  return { schema: 1, shots: script.shots.map(({ id, scene, seconds, action, direction = {} }, i) => {
    const start = cursor;
    cursor += Math.round(seconds * 1000);
    return { act: 1, title: action, shot_type: 'medium', camera: 'static', mode: 'A',
      hands_visible: false, face_closeup: false, camera_move: false, owner: '',
      props: [], must_keep: [], intentional: [], expected_events: [],
      ...direction,
      targets: { hero_image: frames[i].images[0].file, avg_luma: null, warmth_rb: null, palette: [],
        ...direction.targets,
        ...(frames[i].images.length > 1 ? { last_image: frames[i].images.at(-1).file } : {}) },
      id, scene, version, frames: frames[i].images.length > 1 ? 'first_last' : 'first',
      start_sec: start / 1000, end_sec: cursor / 1000, duration_sec: seconds };
  }) };
}
