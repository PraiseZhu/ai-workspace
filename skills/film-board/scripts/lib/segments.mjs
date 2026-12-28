import assert from 'node:assert/strict';

const named = s => typeof s === 'string' && s.trim().length > 0;

// 只对签名前明确标记为同一表演的草案做折叠。原镜号留在节拍中。
export function planPerformances(shots, { fps, maxFrames, model } = {}) {
  if (shots.some(s => s.signed || s.version != null || s.beats !== undefined)) return shots;
  const segments = split(shots);
  const result = [];
  let i = 0;
  for (const [index, segment] of segments.entries()) {
    const limit = i + segment.ids.length;
    while (i < limit) {
      const first = shots[i++];
      const eligible = s => Number.isSafeInteger(fps) && fps > 0 && Number.isSafeInteger(maxFrames) &&
        named(model) && s.model === model && named(s.performance) && named(s.axis) &&
        named(s.first) && named(s.last) && named(s.cast) && !s.interaction && !s.contact &&
        !s.complexContact && !s.requiresTail && !s.dependsOn?.length &&
        Number.isSafeInteger(s.seconds * fps);
      const group = [first];
      let length = first.seconds * fps;
      while (eligible(first) && i < limit) {
        const s = shots[i];
        if (!eligible(s) || (s.segment != null && s.segment !== String(index+1)) || s.performance !== first.performance || s.axis !== first.axis ||
            s.cast !== first.cast || s.first !== group.at(-1).last ||
            s.segment !== first.segment || s.listener !== first.listener ||
            length + s.seconds * fps > maxFrames) break;
        length += s.seconds * fps;
        group.push(s);
        i++;
      }
      if (group.length === 1) { result.push(first); continue; }
      let end = 0;
      const beats = group.map(s => {
        const start = end;
        end += s.seconds * fps;
        return { id:s.id, sourceShot:s.id, start, end, action:s.action, first:s.first, last:s.last };
      });
      result.push({ ...first, beats, fps, segment:String(index + 1), seconds:length / fps,
        action:group.map(s => s.action).join('，'), last:group.at(-1).last,
        lines:group.flatMap(s => s.lines ?? []) });
    }
  }
  const aliases = new Map(result.flatMap(s => (s.beats ?? []).map(b => [b.sourceShot, s.id])));
  return result.map(s => s.dependsOn?.length
    ? { ...s, dependsOn:[...new Set(s.dependsOn.map(id => aliases.get(id) ?? id))] } : s);
}

function beatFields(shot, segment) {
  const { beats, fps } = shot;
  if (beats === undefined) return {};
  assert(Array.isArray(beats) && beats.length && Number.isSafeInteger(fps) && fps > 0 &&
    (shot.segment == null || shot.segment === segment), '节拍分段或帧率错误');
  const seen = new Set();
  let end = 0;
  for (const b of beats) {
    assert(named(b.id) && !seen.has(b.id) && named(b.sourceShot) && b.start === end &&
      Number.isSafeInteger(b.end) && b.end > end, '节拍缺失、重复或越界');
    seen.add(b.id);
    end = b.end;
  }
  assert(end === Math.round(shot.seconds * fps), '节拍越界或未覆盖镜长');
  return { beats, fps, segment };
}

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
    const performances = group.filter(s => s.beats !== undefined)
      .map(s => ({ id:s.id, ...beatFields(s, String(result.length + 1)) }));
    result.push({
      ...(performances.length ? { performances } : {}),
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
  const performances = new Map();
  if (script.shots.some(s => s.beats !== undefined || s.performancePlan === true)) {
    for (const [index, segment] of split(script.shots).entries()) {
      for (const id of segment.ids) performances.set(id, { segment:String(index+1) });
      for (const p of segment.performances ?? []) performances.set(p.id, p);
    }
  }
  return { schema: 1, shots: script.shots.map(({ id, scene, seconds, action, direction = {} }, i) => {
    const start = cursor;
    cursor += Math.round(seconds * 1000);
    return { act: 1, title: action, shot_type: 'medium', camera: 'static', mode: 'A',
      hands_visible: false, face_closeup: false, camera_move: false, owner: '',
      props: [], must_keep: [], intentional: [], expected_events: [],
      ...direction,
      ...(performances.has(id) ? { ...performances.get(id),
        performanceInput: Object.fromEntries(['action','lines','axis','first','last','listener','interaction',
          'contact','dependsOn','cast','requiresTail'].filter(k => Object.hasOwn(script.shots[i], k))
          .map(k => [k, script.shots[i][k]])) } : {}),
      targets: { hero_image: frames[i].images[0].file, avg_luma: null, warmth_rb: null, palette: [],
        ...direction.targets,
        ...(frames[i].images.length > 1 ? { last_image: frames[i].images.at(-1).file } : {}) },
      id, scene, version, frames: frames[i].images.length > 1 ? 'first_last' : 'first',
      start_sec: start / 1000, end_sec: cursor / 1000, duration_sec: seconds };
  }) };
}
