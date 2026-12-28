import { canonicalJson, sha256Buffer } from './film.mjs';
import { isReadbackKnown, reviewContinuity } from './qc-vision.mjs';

const label = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => label(value) && /^[0-9a-f]{64}$/.test(value);
const frame = Number.isSafeInteger;
const overlaps = (a, b) => a.start < b.end && b.start < a.end;
const fingerprint = data => sha256Buffer(canonicalJson(data));

// 只缓存同一批次中相同输入的程序读数。复核人始终从入剪版本独立重解码。
export function createContinuityReader(decode) {
  const cache = new Map();
  return (check, { independent = false } = {}) => {
    if (!digest(check?.key) || check.status === 'waiting') throw new Error('入剪版本未就绪');
    if (independent) return decode(check, { independent });
    if (!cache.has(check.key)) {
      const result = decode(check, { independent });
      if (result == null || typeof result.then === 'function') throw new Error('缺少同步解码结果');
      cache.set(check.key, structuredClone(result));
    }
    return structuredClone(cache.get(check.key));
  };
}

function plan({ shots, track, cuts, fps, usage }) {
  if (!frame(fps) || fps < 1 || !['pilot', 'candidate', 'delivery'].includes(usage) ||
      !Array.isArray(shots) || !shots.length || !Array.isArray(track?.lines) || !Array.isArray(cuts)) {
    throw new Error('缺帧率、用途、入剪镜头、混音台词或切点清单');
  }
  if ([track, ...shots].some(s => s?.usage !== undefined && s.usage !== usage)) {
    throw new Error('混音或镜头未获当前用途许可');
  }
  const duration = shots.at(-1)?.end;
  const ids = new Set();
  const windows = [];
  const boundaries = new Map();
  let cursor = 0;
  for (const shot of shots) {
    if (!label(shot?.id) || ids.has(shot.id) || shot.start !== cursor ||
        !frame(shot.end) || shot.end <= cursor) throw new Error('镜头标识重复、区间错误或时间线不连续');
    ids.add(shot.id);
    const { id, start, end, contact } = shot;
    if (contact != null && (!label(contact.pose) || !frame(contact.frame) ||
        contact.frame < start || contact.frame >= end)) throw new Error(id + ' 接触帧或姿态错误');
    windows.push({ kind: 'shot', id, start, end, contact });
    if (start) boundaries.set(start, { frame: start });
    // 后期检测到的镜内切点也要查，不能仅信分镜表。
    if (shot.cutFrames !== undefined && !Array.isArray(shot.cutFrames)) throw new Error(id + ' 切点格式错误');
    for (const f of shot.cutFrames ?? []) {
      if (!frame(f) || f <= start || f >= end) throw new Error(id + ' 镜内切点越界');
      boundaries.set(f, { frame: f });
    }
    cursor = end;
  }
  const lines = track.lines;
  ids.clear();
  for (const line of lines) {
    if (!label(line?.id) || ids.has(line.id) || !label(line.speaker) || !label(line.text) ||
        typeof line.visible !== 'boolean' || !frame(line.start) || !frame(line.end) ||
        line.start < 0 || line.start >= line.end || line.end > duration) throw new Error('对白身份、可见性、台词或帧区间错误');
    ids.add(line.id);
    windows.push({ kind: 'line', id: line.id, start: line.start, end: line.end, line });
  }

  for (const shot of shots) {
    if (shot.lines === undefined) continue;
    if (!Array.isArray(shot.lines) || shot.lines.some(l => !lines.some(c =>
      c.id === l?.id && c.speaker === l.speaker && c.visible === l.visible && overlaps(shot, c)))) {
      throw new Error(shot.id + ' 入剪对白与分镜不符');
    }
  }

  const declared = new Set();
  for (const cut of cuts) {
    const f = cut?.frame;
    if (!frame(f) || f <= 0 || f >= duration || declared.has(f) ||
        (cut.sceneChange !== undefined && typeof cut.sceneChange !== 'boolean')) throw new Error('切点越界、重复或换景标记错误');
    declared.add(f);
    boundaries.set(f, cut);
  }
  const half = Math.ceil(fps / 2);
  for (const [f, cut] of [...boundaries].sort(([a], [b]) => a - b)) {
    const { start = f, end = f } = cut;
    if (!frame(start) || !frame(end) || start < 0 || start > f || end < f || end > duration) {
      throw new Error('动作上下文未覆盖切点 ' + f);
    }
    // 延伸到整句及动作上下文。短镜需要相邻素材时也纳入版本指纹。
    const window = { kind: 'cut', frame: f, sceneChange: cut.sceneChange === true,
      start: Math.max(0, Math.min(f - half, start)), end: Math.min(duration, Math.max(f + half, end)) };
    for (const line of lines) {
      if (line.start < f && line.end > f) {
        window.start = Math.min(line.start, window.start);
        window.end = Math.max(line.end, window.end);
      }
    }
    windows.push(window);
  }
  return windows;
}

// 所有帧坐标为入剪时间线上的 [start,end)。第一次返回待复核窗口，第二次按 key 收取观察。
// previous 只用来计算变化范围，绝不从旧报告继承通过状态。
export function checkContinuity(input = {}) {
  const { shots, track, fps, usage, cuts = [], reviews = [], previous } = input ?? {};
  let windows;
  try {
    windows = plan({ shots, track, fps, usage, cuts });
    if (!Array.isArray(reviews)) throw new Error('缺复核清单');
  } catch (error) {
    return { ok: false, usage: null, checks: [], affected: [], blocked: [error.message] };
  }

  const byKey = new Map();
  for (const r of reviews) {
    if (!digest(r?.key)) continue;
    byKey.set(r.key, byKey.has(r.key) ? null : r);
  }
  const checks = windows.map(window => {
    const sources = shots.filter(shot => overlaps(shot, window));
    const waiting = sources.filter(s => !digest(s.source) || !digest(s.post) ||
      !label(s.maker) || !isReadbackKnown(s.maker)).map(s => s.id);
    if (!digest(track.sha256)) waiting.push('混音');
    // 删掉整条台词或镜内切点时，旧镜头观察也不能顶替新版的空清单。
    const cues = window.kind === 'shot' ? track.lines.filter(line => overlaps(line, window)) : undefined;
    const edits = window.kind === 'shot'
      ? cuts.filter(cut => window.start < cut.frame && cut.frame < window.end) : undefined;
    const key = fingerprint({ fps, usage, mix: track.sha256, window, sources, cues, edits });
    const check = { ...window, key, usage, shots: sources.map(s => s.id) };
    if (waiting.length) return { ...check, status: 'waiting', reason: '等待入剪版本 ' + waiting.join(',') };
    const review = byKey.get(key);
    if (review === null) return { ...check, status: 'insufficient', reason: '复核记录重复' };
    const verdict = reviewContinuity(check, review, sources.map(s => s.maker));
    return { ...check, ...verdict, reviewer: review?.reviewer, decodeId: review?.decodeId };
  });
  // 同一段混音没有可听证据时，不能单凭逐句报告宣称口型通过。
  const missingAudio = checks.filter(c => c.kind === 'shot' && c.status !== 'pass');
  for (const c of checks) {
    if (c.kind === 'line' && c.status === 'pass' && missingAudio.some(s => overlaps(c, s))) {
      c.status = 'waiting';
      c.reason = '等待所属镜头的混音和画面复核';
      delete c.lipSync;
    }
  }
  const prior = new Set(previous?.checks?.map(c => c.key));
  const affected = checks.filter(c => !prior.has(c.key)).map(({ kind, start, end, key }) => ({ kind, start, end, key }));
  const blocked = checks.filter(c => c.status !== 'pass')
    .map(c => c.kind + ' ' + (c.id ?? c.frame) + ' [' + c.start + ',' + c.end + ') ' + c.reason);
  return { ok: !blocked.length, usage: blocked.length ? null : usage, checks, affected, blocked };
}

// 契约中的主体用稳定 id 指代。事件在入剪帧生效，闪回可引用一个较早的状态帧。
export function subjectWindows(rows) {
  const history = new Map();
  const windows = [];
  let cursor = 0;
  for (const shot of rows) {
    if (shot.start !== cursor || !frame(shot.end) || shot.end <= cursor || !label(shot.id))
      throw new Error('入剪区间不连续');
    cursor = shot.end;
    const subjects = [...(shot.props ?? []), ...(shot.must_keep ?? [])].filter(s => label(s?.subject));
    for (const s of subjects) {
      const prior = history.get(s.subject) ?? [];
      const changes = [...(shot.expected_events ?? []), ...(shot.intentional ?? [])]
        .filter(e => e.subject === s.subject).sort((a,b) => a.frame - b.frame);
      const at = s.frame ?? Math.floor((shot.start + shot.end) / 2);
      const times = new Set([at, ...changes.map(e => e.frame)]);
      for (const f of [...times].sort((a,b) => a-b)) {
        if (!frame(f) || f < shot.start || f >= shot.end || prior.at(-1)?.frame >= f)
          throw new Error('主体观察帧重复或越界');
        const base = s.flashback === undefined ? prior.at(-1) : prior.find(w => w.frame === s.flashback);
        if (s.flashback !== undefined && !base) throw new Error('闪回缺原帧');
        const state = { ...base?.state };
        for (const [k,v] of Object.entries(f === Math.min(...times) ? s.state ?? {} : {})) {
          if (Object.hasOwn(state,k) && state[k] !== v) throw new Error('改变锁定状态需要事件');
          state[k] = v;
        }
        for (const e of changes.filter(e => e.frame === f)) {
          if (!label(e.reason) || !Object.keys(e.state ?? {}).length) throw new Error('状态变化缺依据');
          Object.assign(state,e.state);
        }
        if (!Object.keys(state).length || Object.values(state).some(v => v == null || typeof v === 'object'))
          throw new Error('主体缺锁定状态');
        const w = { shot:shot.id, subject:s.subject, frame:f, state, previous:base?.frame };
        windows.push(w);
        if (s.flashback === undefined) prior.push(w);
      }
      history.set(s.subject,prior);
    }
  }
  if (!windows.length) throw new Error('缺跨场主体');
  return windows.sort((a,b) => a.frame-b.frame);
}

export function compareSubjects(windows, observations) {
  return windows.map(w => {
    const found = observations.filter(o => o.frame === w.frame && o.subject === w.subject);
    const o = found[0];
    const point = { shot:w.shot, frame:w.frame, previous:w.previous, subject:w.subject };
    if (found.length !== 1 || o.visible !== true || !label(o.evidence))
      return { ...point, status:'waiting' };
    const wrong = [], missing = [];
    for (const [key,value] of Object.entries(w.state)) {
      let actual = o.state?.[key];
      if (key === 'side' && o.mirrored === true && ['左','右'].includes(actual))
        actual = actual === '左' ? '右' : '左';
      if (actual == null) missing.push(key);
      else if (actual !== value) wrong.push(key);
    }
    const status = wrong.length ? 'fail' : missing.length ? 'waiting' : 'pass';
    const result = { ...point, status, wrong, missing, evidence:o.evidence };
    if (wrong.length) {
      result.action = o.cameraExplains ? 'check_camera' : o.spliceFailed ? 'repair_seam' :
        o.firstFrameWrong ? 'repair_keyframe' : o.sourceWrong ? 'repair_source' : 'compare_source';
    }
    return result;
  });
}
