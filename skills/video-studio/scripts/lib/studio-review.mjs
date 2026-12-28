import { handoff, invalidate, locateDeviation } from './director-shot.mjs';

// 由实际入剪顺序和音轨生成复核范围。外部只能提供观察结果，不能另传更短的待查清单。
export function reviewInput(pilot, rows, usage, evidence) {
  const { fps, track } = pilot;
  // 有人物选择底稿的片子先核首看原话，再进入带答案的逐窗复核。
  if (pilot.choice && usage === 'delivery') {
    const first = evidence?.first;
    const original = { revision: pilot.choice.director.intent.revision, version: pilot.choice.version,
      picture: evidence?.digest, mix: evidence?.mix };
    const view = blindView(pilot.choice, original, first?.seenAnswer);
    const outcome = compareChoice(view, first);
    if (outcome === '误读' || outcome === '未证实') throw new Error('首看' + outcome + '，请定位首处偏差');
  }
  const offset = rows[0].start;
  const limit = rows.at(-1).end;
  const sample = usage === 'pilot';
  const shots = [];
  const lines = [];
  const cuts = [];
  for (const row of rows) {
    const shot = pilot.shots.find(s => s.id === row.id);
    const { id, start, end, source, sha256, maker, cutFrames = [] } = row;
    const contact = shot.contact && { ...shot.contact, frame: shot.contact.frame - offset };
    shots.push({ id, start: start - offset, end: end - offset, source, post: sha256, maker,
      contact, cutFrames: cutFrames.map(f => f - offset),
      ...(sample || usage === 'delivery' ? { master: evidence?.digest } : {}) });
    for (const line of shot.lines) {
      const cue = track.lines.find(c => c.id === line.id);
      lines.push({ ...line, start: cue.start - offset, end: cue.end - offset });
    }
    for (const cut of shot.cuts ?? []) {
      // 试片首尾只有一侧画面，边界切点留给全片复核。
      if (sample && (cut.frame === offset || cut.frame === limit)) continue;
      const local = { ...cut, frame: cut.frame - offset };
      if (cut.start != null) local.start = cut.start - offset;
      if (cut.end != null) local.end = cut.end - offset;
      if (sample) {
        if (Number.isSafeInteger(cut.start)) local.start = Math.max(0, local.start);
        if (Number.isSafeInteger(cut.end)) local.end = Math.min(limit - offset, local.end);
      }
      cuts.push(local);
    }
  }
  // 原声仅提供预期台词和时码。每种用途都要独立解码其实际混音。
  return { fps, usage, track: { sha256: evidence?.mix, lines }, shots, cuts,
    reviews: evidence?.reviews, previous: evidence?.previous };
}

// 首看包只取原件，连 qc 交接里的目标和核对题也要等复述后再打开。
export function blindView(pkg, original, seenAnswer) {
  if (seenAnswer !== false) throw new Error('需要未看过答案的首看者');
  const source = handoff(pkg, 'qc', { original }).original;
  return { original: source, questions: ['发生了什么？', '你什么时候改变了预期？', '依据是什么？'] };
}

// 主控保存原话后按实际所见归类。情绪含义没有唯一答案。
export function compareChoice(view, record) {
  if (!['version', 'picture', 'mix'].every(k => record?.original?.[k] === view.original[k]) ||
      typeof record.words !== 'string' || !record.words.trim()) throw new Error('缺同版首看复述');
  if (record.contact === true || record.beforeSuccess === false) return '误读';
  if (record.contact !== false || record.beforeSuccess !== true || record.withdrew !== true) return '未证实';
  return record.openMeaning ? '允许歧义' : '核心成立';
}

export function firstRepair(observation) {
  const result = locateDeviation(observation);
  if (result.action === 'repair_seam' && observation.spliceFailed === false &&
      observation.soundWrong === true) return { ...result, action: 'repair_mix' };
  return result;
}

// 保留原锚点依赖传播。裁剪和变速只改变入剪区段，无需重做源镜头。
export function recheck(previous, next) {
  const checks = new Set(invalidate(previous, next));
  const old = new Map(previous.map(s => [s.id, s]));
  for (const shot of next) {
    const before = old.get(shot.id);
    if (['cut', 'end', 'source', 'speed', 'fps', 'sourceFps'].some(k => before?.[k] !== shot[k]))
      checks.add('picture:' + shot.id);
  }
  const affected = s => ['mix', 'picture', 'lip'].some(kind => checks.has(kind + ':' + s.id));
  next.slice(1).forEach((right, i) => {
    const left = next[i];
    if (affected(left) || affected(right)) checks.add('seam:' + left.id + '→' + right.id);
  });
  checks.add('final');
  return [...checks];
}
