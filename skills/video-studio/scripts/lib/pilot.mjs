import { createHash } from 'node:crypto';
import { pilotClock } from './pilot-clock.mjs';

const label = s => typeof s === 'string' && s.trim().length > 0;
const hash = s => label(s) && /^[a-f0-9]{64}$/.test(s);
const frame = Number.isSafeInteger;
const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function dialogue(shots, track, blocked) {
  const cues = [];
  const ids = new Set();
  let end = 0;
  for (const shot of shots) {
    shot.cues = [];
    for (const line of shot.lines) {
      const cue = track.lines[cues.length];
      if (!label(line.id) || ids.has(line.id) || !label(line.speaker) ||
          typeof line.visible !== 'boolean' || cue?.id !== line.id || cue.speaker !== line.speaker ||
          cue.shot !== shot.id || !frame(cue.start) || !frame(cue.end) ||
          cue.start < Math.max(end, shot.start) || cue.end > shot.end || cue.end <= cue.start) {
        blocked.push(shot.id + ' 对白说话人或时码不匹配');
        return;
      }
      ids.add(line.id);
      let cursor = cue.start;
      if (!Array.isArray(cue.phonemes) || !cue.phonemes.length || cue.phonemes.some(p => {
        if (!label(p.symbol) || !frame(p.start) || !frame(p.end) ||
            p.start < cursor || p.end <= p.start || p.end > cue.end) return true;
        cursor = p.end;
        return false;
      })) blocked.push(line.id + ' 音素缺失、重叠或越界');
      end = cue.end;
      cues.push(cue);
      shot.cues.push(cue);
    }
  }
  if (track.lines.length !== cues.length) blocked.push('原声存在多余对白');
}

function timelineOf({ shots, fps, track, version }, blocked) {
  if (!frame(fps) || fps <= 0 || !frame(version) || version <= 0 ||
      !Array.isArray(shots) || !shots.length || !hash(track?.sha256) || !Array.isArray(track.lines)) {
    throw new Error('缺分镜、版本、帧率或原声音轨摘要与逐句时码');
  }
  const index = new Map();
  let seconds = 0;
  let cursor = 0;
  const timeline = shots.map((shot, i) => {
    const { id, scene, action, dependsOn, lines, contact, interaction, axis, listener } = shot;
    if (!label(id) || index.has(id) || !label(scene) || !label(action) ||
        !Array.isArray(lines) || !Array.isArray(dependsOn) || !Number.isFinite(shot.seconds)) {
      throw new Error('镜号重复或分镜字段缺失，镜序 ' + (i + 1));
    }
    const start = cursor;
    seconds += shot.seconds;
    cursor = Math.round(seconds * fps);
    if (!frame(cursor) || cursor <= start) throw new Error(id + ' 镜长不足一帧');
    if (dependsOn.some(dep => !index.has(dep))) blocked.push(id + ' 依赖缺失、成环或顺序错误');
    index.set(id, i);
    const prev = shots[i - 1];
    if (!label(shot.first) || !label(shot.last) || !label(axis) ||
        (prev?.scene === scene && (prev.last !== shot.first || prev.axis !== axis))) {
      blocked.push(id + ' 首尾状态或机位轴线不连续');
    }
    if (listener != null && (!label(listener) || lines.some(l => l.speaker === listener))) {
      blocked.push(id + ' 听者身份错误');
    }
    if (typeof interaction !== 'boolean' || (interaction &&
        (!label(contact?.pose) || !frame(contact.frame) || contact.frame < start || contact.frame >= cursor)) ||
        (!interaction && contact != null)) blocked.push(id + ' 交互标记或接触姿态错误');
    return { ...shot, start, end: cursor, audio: track.sha256 };
  });
  dialogue(timeline, track, blocked);
  return timeline;
}

// 只取连续区间。优先覆盖同场动作、反应切点和依赖关系，再比较与 30 秒的差距。
function choose(shots, fps) {
  const total = shots.at(-1).end;
  const indices = new Map(shots.map((s, i) => [s.id, i]));
  let best;
  for (let i = 0; i < shots.length; i++) {
    const speakers = new Set();
    const listeners = new Set();
    let contacts = 0;
    let links = 0;
    let cuts = 0;
    for (let j = i; j < shots.length; j++) {
      const s = shots[j];
      const duration = s.end - shots[i].start;
      if (duration > 40 * fps || s.dependsOn.some(id => indices.get(id) < i)) break;
      if (j > i && s.scene === shots[j - 1].scene) cuts++;
      if (s.interaction) contacts++;
      if (s.listener) listeners.add(s.listener);
      for (const line of s.lines) if (line.visible === true) speakers.add(line.speaker);
      links += s.dependsOn.length;
      if (duration < Math.min(total, 20 * fps) || !contacts || !cuts ||
          ![...speakers].some(a => [...listeners].some(b => b !== a))) continue;
      const score = Math.min(contacts, 3) + Math.min(links, 3) + Math.min(cuts, 3)
        - Math.abs(duration / fps - 30);
      if (!best || score > best.score) best = { i, j, score };
    }
  }
  return best ? shots.slice(best.i, best.j + 1) : [];
}

export function planPilot(input) {
  const blocked = [];
  let timeline = [];
  let riskGroup = [];
  let progress = null;
  let digest = null;
  try {
    const { fps, version, track, clock, capabilities, preview, approval } = input;
    timeline = timelineOf(input, blocked);
    riskGroup = choose(timeline, fps);
    if (!riskGroup.length) blocked.push('缺覆盖可见对白、听者、交互和连续剪辑的可行试片');
    digest = digestOf({ version, startedAt: clock?.startedAt, fps, timeline, track, ids: riskGroup.map(s => s.id) });
    for (const key of ['audio', 'pixels', 'playback']) {
      if (capabilities?.[key] !== true) blocked.push('能力不可用：' + key);
    }
    const playable = !blocked.length && preview?.digest === digest && hash(preview.media) &&
      preview.audio === track.sha256 && preview.playable === true && frame(preview.at);
    if (!playable) blocked.push('缺当前版本带声试片');
    if (!playable || approval?.approved !== true || approval.digest !== digest ||
        approval.media !== preview.media || !label(approval.record)) blocked.push('缺当前试片批准');
    progress = pilotClock(clock, digest, playable ? preview.at : null, preview?.media);
  } catch (error) {
    blocked.push(error.message);
    // 分镜或交付证据损坏时仍须报告超时，不能把重试当成任务重启。
    if (input?.clock) {
      try {
        progress = pilotClock({ ...input.clock, events: [] }, null, null);
      } catch (clockError) {
        if (clockError.message !== error.message) blocked.push(clockError.message);
      }
    }
  }
  if (progress?.paused) blocked.push('任务暂停');
  if (progress?.reports.some(r => r.stage === 'pilot' && ['blocked', 'late'].includes(r.status))) blocked.push('两小时未交带声试片');
  return { timeline, riskGroup, digest, progress, ready: blocked.length === 0, blocked };
}
