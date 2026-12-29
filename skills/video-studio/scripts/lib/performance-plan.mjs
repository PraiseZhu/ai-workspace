import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { EXIT_CODES, VsError } from './paths.mjs';
import { planPilot } from './pilot.mjs';

const named = s => typeof s === 'string' && s.trim().length > 0;
const hash = s => named(s) && /^[a-f0-9]{64}$/.test(s);
const frame = Number.isSafeInteger;
const preparation = new Set(['prepare', 'dialogue', 'ambience', 'music', 'edit']);

function beatsOf(s) {
  const beats = s.beats ?? [{ id:s.id, sourceShot:s.id, start:0, end:s.end-s.start }];
  assert(named(s.id) && named(s.segment) && /^[1-9]\d*$/.test(s.segment) &&
    frame(s.fps) && s.fps > 0 && frame(s.version) && s.version > 0 &&
    frame(s.start) && s.start >= 0 && frame(s.end) && Array.isArray(beats) && beats.length &&
    new Set(beats.map(b => b.id)).size === beats.length, '制作镜或节拍无效');
  let end = 0;
  for (const b of beats) {
    assert(named(b.id) && named(b.sourceShot) && b.start === end && frame(b.end) && b.end > end,
      '节拍重叠、缺失或乱序');
    end = b.end;
  }
  assert(end === s.end-s.start, '节拍未覆盖制作镜');
  return beats;
}

// 源边界来自验过动作的收片记录。整句时码仍按全片定位，跨切点不截短。
export function mapPerformanceCuts(shot, receipt) {
  const beats = beatsOf(shot);
  assert(receipt?.verified === true && receipt.shot === shot.id && receipt.version === shot.version &&
    named(receipt.orderId) && hash(receipt.sha256) && frame(receipt.frames) &&
    Array.isArray(receipt.cuts) && receipt.cuts.length === beats.length+1 &&
    receipt.cuts[0] === 0 && receipt.cuts.at(-1) === receipt.frames, '缺同版实收源或实测切点');
  return beats.map((b,i) => {
    const sourceStart = receipt.cuts[i], sourceEnd = receipt.cuts[i+1];
    assert(frame(sourceEnd) && sourceEnd > sourceStart, '实测切点越界');
    const start = shot.start+b.start, end = shot.start+b.end;
    return { id:shot.id + '/' + b.id, shot:shot.id, segment:shot.segment, beat:b.id,
      sourceShot:b.sourceShot, sha256:receipt.sha256, sourceStart, sourceEnd, start, end,
      fps:shot.fps, speed:(sourceEnd-sourceStart)/(end-start), version:shot.version,
      orderId:receipt.orderId, dependsOn:shot.dependsOn,
      cues:shot.cues.filter(c => c.start < end && c.end > start) };
  });
}

function recovery(task, group, receipts, rows) {
  if (receipts.some(r => r.orderId === task.orderId && r.version !== group.version) ||
      rows.some(r => r.type === 'order' && r.order_id === task.orderId &&
        (r.version !== group.version || r.shot !== task.shot || r.step !== 'video' || task.kind !== 'video')))
    return { wait:'订单版本过期或归属不符' };
  const orders = rows.filter(r => r.type === 'order' && r.shot === task.shot &&
    r.version === group.version && r.step === 'video' && task.kind === 'video');
  const collected = orders.flatMap(o => rows.filter(r => r.type === 'collect' && r.order_id === o.order_id));
  // 只排除当前单明确引用的前序订单。并列的未知单仍须先查，不能按时间猜最新一单。
  const byOrder = new Map(orders.map(o => [o.order_id,o]));
  const ancestors = new Set();
  let active = byOrder.get(task.orderId);
  const current = active;
  while (active) {
    const upgrade = active.phase === 'upgrade';
    const parentId = upgrade ? active.draft_id : active.supersedes;
    if (!upgrade && !parentId) break;
    const parent = byOrder.get(parentId);
    if (!parent || ancestors.has(parentId) || parentId === task.orderId ||
        (upgrade && (parent.phase !== 'draft' || parent.input_sha !== active.input_sha ||
          !collected.some(c => c.order_id === parentId))))
      return { wait:'升档或返修来路不明，先查原单' };
    ancestors.add(parentId);
    active = parent;
  }
  const records = receipts.filter(r => (r.id === task.id || r.orderId === task.orderId) &&
    r.version === group.version && !ancestors.has(r.orderId));
  if (records.some(r => r.id !== task.id || r.shot !== group.id))
    return { wait:'回执归属不一致，先查原单' };
  const live = orders.filter(o => !ancestors.has(o.order_id) && !rows.some(r => r.type === 'fail' && r.order_id === o.order_id));
  if (records.some(r => r.inputSha !== task.inputSha || r.orderId !== task.orderId) ||
      live.some(o => o.input_sha !== task.inputSha || o.order_id !== task.orderId))
    return { wait:'订单或输入摘要变更，先查原单' };
  const done = records.filter(r => r.status === 'received' && r.verified === true);
  if (done.length) {
    if (task.kind !== 'video') return { done:true };
    const r = done[0];
    if (!live.includes(current) || done.some(d => d.sha256 !== r.sha256 || !isDeepStrictEqual(d.cuts,r.cuts)) ||
        !collected.some(c => c.order_id === task.orderId && c.files.some(f => f.sha256 === r.sha256)))
      return { wait:'实收源不一致，先查原单' };
    const clips = mapPerformanceCuts(group,r);
    return { done:true, clips:clips.map(c => ({ ...c, phase:current.phase ?? 'video' })) };
  }
  if (collected.length || live.length || records.some(r => r.status !== 'failed' || r.verified !== true))
    return { wait:'在途或结果未知，先查原单' };
  if (orders.some(o => o.order_id === task.orderId)) return { wait:'失败订单须核对重排' };
  return {};
}

export function checkShotFields(shot, checks) {
  const field = Object.keys(checks).find(key => !checks[key]);
  if (!field) return;
  const label = { version: '版本', segment: '制作段', beats: '节拍', fps: '帧率' }[field];
  const detail = label ? `${label}（${field}）` : field;
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_TIMELINE', `镜头 ${shot} 的 ${detail} 不符`);
}

// 只生成当前轮的制作数据，不持有发单、计费、升档或写回执的能力。
export function performancePlan(plan, { film, board, rows, paused }) {
  const { pilot, tasks, receipts = [], seats = 4, occupied = [] } = plan;
  const { version, fps } = pilot;
  assert(plan.codename === film.codename && fps === film.fps && frame(seats) && seats > 0 && seats <= 4 &&
    Array.isArray(occupied) && occupied.length <= seats, '片名、帧率或席位上限不符');
  const result = planPilot(pilot);
  const invalid = result.blocked.filter(b => !['缺当前版本带声试片','缺当前试片批准','任务暂停'].includes(b));
  assert(result.progress && !invalid.length, result.blocked.join('，'));
  const groups = new Map();
  const segments = new Set();
  let previous;
  assert(board.length === result.timeline.length, '分镜数量不符');
  for (const [i,s] of result.timeline.entries()) {
    const base = board[i];
    if (s.segment !== previous) {
      checkShotFields(base.id, { segment: !segments.has(s.segment) });
      segments.add(s.segment);
      previous = s.segment;
    }
    checkShotFields(base.id, {
      id: base.id === s.id, version: base.version === version, scene: base.scene === s.scene,
      start: Math.round(base.start_sec * fps) === s.start, end: Math.round(base.end_sec * fps) === s.end,
      segment: base.segment === s.segment, beats: isDeepStrictEqual(base.beats, s.beats),
      fps: !s.beats || base.fps === fps,
    });
    for (const [key,value] of Object.entries(base.performanceInput ?? {}))
      checkShotFields(base.id, { [key]: isDeepStrictEqual(value, s[key]) });
    const { id, scene, action, segment, start, end, beats, first, last, axis, cast, listener,
      interaction, contact, lines, cues, audio, dependsOn, requiresTail } = s;
    const group = { id, scene, action, segment, start, end, beats, first, last, axis, cast, listener,
      interaction, contact, lines, cues, audio, dependsOn, requiresTail, version, fps };
    group.beats = beatsOf(group);
    groups.set(s.id,group);
  }
  const byId = new Map(), state = new Map(), keys = new Set(), orders = new Set();
  for (const t of tasks) {
    const g = groups.get(t.shot);
    if (g?.requiresTail && t.kind === 'video') assert(g.dependsOn.length, '缺依赖尾帧');
    assert(g && named(t.id) && !byId.has(t.id) && named(t.orderId) && !orders.has(t.orderId) &&
      hash(t.inputSha) && Array.isArray(t.dependsOn) && (preparation.has(t.kind) || t.kind === 'video'),
      '任务、输入摘要或订单标识错误');
    const key = t.kind + '/' + t.shot;
    assert(!keys.has(key), '同一制作镜重复任务');
    keys.add(key);
    orders.add(t.orderId);
    byId.set(t.id,t);
    state.set(t.id,recovery(t,g,receipts,rows));
  }
  const deps = new Map(tasks.map(t => [t.id,new Set(t.dependsOn)]));
  for (const t of tasks.filter(t => t.kind === 'video')) {
    for (const id of groups.get(t.shot).dependsOn) {
      const prior = tasks.find(p => p.shot === id && p.kind === 'video');
      deps.get(t.id).add(prior?.id ?? null);
    }
  }
  const seen = new Set(), visiting = new Set();
  function check(id) {
    assert(byId.has(id), '缺依赖 ' + id);
    assert(!visiting.has(id), '依赖成环 ' + id);
    if (seen.has(id)) return;
    visiting.add(id);
    for (const dep of deps.get(id)) check(dep);
    visiting.delete(id);
    seen.add(id);
  }
  for (const id of byId.keys()) check(id);
  assert(occupied.every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id)) &&
    new Set(occupied).size === occupied.length, '已占席位重复或无效');
  const busy = new Set(occupied);
  for (const t of tasks) if (state.get(t.id).wait) busy.add(groups.get(t.shot).segment);
  const batches = new Map(), blocked = [], completed = [], clips = [];
  for (const t of tasks) {
    const g = groups.get(t.shot), current = state.get(t.id);
    if (current.done) {
      completed.push(t.id);
      clips.push(...current.clips ?? []);
      continue;
    }
    const missing = [...deps.get(t.id)].filter(id => !state.get(id).done);
    let reason = current.wait;
    if (paused || result.progress.paused) reason = '任务暂停';
    else if (!reason && missing.length) reason = '等待依赖 ' + missing.join(',');
    else if (!reason && t.kind === 'video' && !result.ready) reason = '等待试片批准';
    else if (!reason && (busy.has(g.segment) || (!batches.has(g.segment) && busy.size+batches.size >= seats)))
      reason = '制作席位已满或本段在途';
    if (reason) { blocked.push({ id:t.id, reason }); continue; }
    if (!batches.has(g.segment)) batches.set(g.segment,[]);
    const { id, kind, orderId, inputSha } = t;
    batches.get(g.segment).push({ id, kind, orderId, inputSha, dependsOn:[...deps.get(id)], group:g });
  }
  return { batches:[...batches.values()], blocked, completed, clips };
}
