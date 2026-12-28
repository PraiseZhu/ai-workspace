import { createRequire } from 'node:module';
import { openSync, closeSync, lstatSync, mkdirSync, readFileSync, linkSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sha256Json, readShots, findShot } from './film.mjs';
import { VsError } from './paths.mjs';

export const baseDigest = sha256Json;
const blindQuestions = ['先以正常速度观看同版带声片','复述看到和听到的经过',
  '定位第一处偏差，记录帧号与所见'];
const methods = {
  精确分镜: '按画面位置核对起止构图',
  节拍: '按节拍依次标出转折',
  极简: '只突出一个动作',
  物性: '按接触、受力和结果核对因果',
  声音: '对齐声源、起音和余音',
  连续长镜: '保持镜头轨迹与动作连续',
};
const text = v => typeof v === 'string' && !!v.trim() && !/^(未知|待定|不明|unknown|unverified|\?)$/i.test(v.trim());
const byRisk = { 构图:'精确分镜', 时序:'节拍', 主体:'极简', 接触:'物性', 声画:'声音', 空间连续:'连续长镜' };
const list = a => Array.isArray(a) && a.every(text);
function requireData(ok, message) {
  if (!ok) throw new VsError(2, 'INVALID_SHOT_PACKAGE', message);
}

// 共享片级快照，授权仍由 resolve 在每次取用时核对。缓存寿命限本轮。
export function createDirector(load) {
  const direction = structuredClone(load());
  const cache = new Map();
  return (input, host) => buildShot({ ...input, direction }, host && { ...host, cache });
}

function reference(direction, host, capability) {
  if (!host || !['creator','coordinator'].includes(host.role) ||
      host.manifest?.generation !== direction.generation || host.policy !== direction.policy) return {};
  // 旧版独立安装没有工作台，仍能使用原制作流程。
  let resolve;
  try {
    ({ resolve } = createRequire(import.meta.url)('../../../../scripts/visual-context.mjs'));
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return {};
    throw error;
  }
  const result = resolve({ schema:1, task:'video-studio', stage:'video', intent:'execute',
    terms:[direction.style], constraints:direction.constraints, need:[] }, host);
  // 只有公共库明确允许沿用原流程时，Iris 缺项才不阻断制作。
  if (result.status === 'unavailable' && result.next_allowed.includes('legacy'))
    return { missing:result.missing.filter(item => item !== 'Iris') };
  if (result.status !== 'ok' || result.generation !== direction.generation || result.missing.length ||
      !result.refs.length || host.modelVersion !== capability) return { missing:result.missing };
  return { refs:result.refs, view:result.view };
}

export function buildShot({ base, draft, direction, capability, decline = false }, host) {
  const { shot, revision, base_digest, goal, risk, before, trigger, response, after,
    must, free, avoid, depends_on, reason, supplement } = draft;
  const method = draft.method === undefined ? byRisk[risk] ?? risk : draft.method;
  requireData(text(shot) && shot === base.id && Number.isSafeInteger(revision) && revision > 0 &&
    base_digest === baseDigest(base) && ['A','C'].includes(base.mode), '镜头或导出版本不符');
  requireData([goal,risk,before,trigger,response,after,method,reason].every(text) &&
    [must,free,avoid,depends_on].every(list) && Object.hasOwn(methods,method) &&
    (supplement === undefined || text(supplement)), '底稿缺项或主法不明确');
  requireData([direction.style,direction.generation,direction.policy].every(text) &&
    list(direction.constraints), '全片方向缺项');
  const intent = { shot,revision,base_digest,goal,risk,before,trigger,response,after,
    must,free,avoid,depends_on,method,reason,...(supplement ? { supplement } : {}) };
  const manifest = host?.manifest;
  const verified = !host || (host.modelVersion === capability && (manifest?.mode !== 'active' ||
    (list(manifest.models) && manifest.models.includes(capability))));
  const known = base.mode === 'C' ? text(base.camera) : text(capability) && verified;
  const context = known && base.mode === 'A' && !decline ? reference(direction,host,capability) : {};
  const missing = known ? context.missing ?? [] : ['capability'];
  const lock = { shot,revision,base_digest,method,style:direction.style,generation:direction.generation,
    input:sha256Json({ intent, capability:base.mode === 'A' ? capability : null }),
    policy:sha256Json(direction), refs:context.refs ?? [], view:context.view ?? null };
  // 收件人的授权视图不改变原件版号。
  const version = sha256Json({ ...lock, refs:undefined, view:undefined });
  const events = [before,trigger,response,after];
  const make = { shot,version,goal,events,must,free,avoid,style:direction.style,
    ...(context.refs?.length && host.role === 'creator' ? { refs:context.refs } : {}),
    constraints:direction.constraints, strategy:methods[method], ...(supplement ? { supplement } : {}),
    ...(base.mode === 'C' ? { camera:base.camera } : {}) };
  const questions = [...blindQuestions,...must.map(x => '是否做到：'+x),...avoid.map(x => '是否避免：'+x)];
  return structuredClone({ status:missing.length ? 'needs_evidence' : 'draft', missing, version,
    director:{ direction, intent, lock, make, review:{ shot,version,goal,questions },
      settlement:{ shot,revision,version } } });
}

export function handoff(pkg, role, { original, first, advice } = {}) {
  const { intent,make } = pkg.director;
  requireData(pkg.status === 'draft', '能力待核，仅留草稿');
  if (role === 'make') {
    // 建议由受信方按本版、当前接收人重新授权，不采信输入文件里的建议。
    const suggestion = advice?.(pkg.version);
    return text(suggestion) ? { ...make, suggestion } : make;
  }
  requireData(original?.revision === intent.revision && original.version === pkg.version &&
    text(original.picture) && text(original.mix), '需要同版画面和混音');
  const source = { version:pkg.version,picture:original.picture,mix:original.mix };
  // 旧包的 review 也含导演目标和逐条答案，只向盲验交接中性问题。
  if (role === 'qc' || role === 'qc-b')
    return { shot:intent.shot, version:pkg.version, goal:'按原速独立复述所见所闻', questions:[...blindQuestions], original:source };
  requireData(role === 'repair' && first?.version === pkg.version && Number.isSafeInteger(first.frame) &&
    first.frame >= 0 && text(first.observed), '返修需要同版首偏差');
  return { original:source, first:{ frame:first.frame,observed:first.observed } };
}

// 全片帧 → 裁剪后的源帧，区间右端不含。缺任一实测值都不能套旧时码。
export function locateDeviation({ frame, intentional, mapping, seamChecked, sourceCorrect, spliceFailed }) {
  if (['跳切','静默','错位'].includes(intentional)) return { action:'preserve' };
  if (seamChecked !== true) return { action:'check_cut' };
  const { cut,end,source,fps,sourceFps,speed } = mapping ?? {};
  if (![frame,cut,end,source].every(n => Number.isSafeInteger(n) && n >= 0) ||
      frame < cut || frame >= end || ![fps,sourceFps,speed].every(n => Number.isFinite(n) && n > 0))
    return { action:'needs_mapping' };
  const sourceFrame = source + Math.floor((frame-cut)*speed*sourceFps/fps);
  if (!Number.isSafeInteger(sourceFrame)) return { action:'needs_mapping' };
  if (typeof sourceCorrect !== 'boolean') return { action:'check_source', sourceFrame };
  return { action:sourceCorrect ? 'repair_seam' : 'repair_source', sourceFrame,
    promote:false, ...(spliceFailed ? { blocked:true } : {}) };
}

export function invalidate(previous, next) {
  const result = new Set();
  const old = new Map(previous.map(s => [s.id,s]));
  const changed = new Set(previous.filter(s => !next.some(n => n.id === s.id)).map(s => s.id));
  for (const shot of next) {
    const before = old.get(shot.id);
    if (!before || before.anchor !== shot.anchor) changed.add(shot.id);
    if (before?.dialogue !== shot.dialogue) {
      result.add('lip:'+shot.id);
      result.add('instruction:'+shot.id);
    }
    if (before?.mix !== shot.mix) result.add('mix:'+shot.id);
  }
  // 锚点可经中间镜传递。只扩展到新增依赖，环形依赖也能结束。
  const dependents = new Map();
  for (const shot of next) {
    for (const id of shot.depends_on ?? []) {
      if (!dependents.has(id)) dependents.set(id,[]);
      dependents.get(id).push(shot.id);
    }
  }
  for (const id of changed) for (const child of dependents.get(id) ?? []) changed.add(child);
  for (const shot of next) if (changed.has(shot.id)) result.add('picture:'+shot.id);
  const order = shots => shots.map(s => s.id);
  if (sha256Json(order(previous)) !== sha256Json(order(next))) {
    next.slice(1).forEach((s,i) => {
      if (!previous.some((p,j) => p.id === next[i].id && previous[j+1]?.id === s.id))
        result.add('seam:'+next[i].id+'→'+s.id);
    });
    result.add('final');
  }
  return [...result];
}

export function prepare(dir, shot, input, commit = false) {
  const shots = readShots(dir);
  requireData(shots.filter(s => s.id === shot).length === 1, '镜头必须唯一');
  const base = findShot(shots, shot);
  const pkg = buildShot({ ...input,base });
  if (!commit || pkg.status === 'needs_evidence') return pkg;
  let parent = dir;
  for (const name of ['director','packages']) {
    parent = join(parent,name);
    try { mkdirSync(parent); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    requireData(lstatSync(parent).isDirectory(), '制作包目录不能是链接');
  }
  // 同版重放只比对，不覆盖。先写完再原子发布，避免读到半份。
  const file = join(parent,pkg.version+'.json');
  const temp = join(parent,randomUUID()+'.tmp');
  const data = JSON.stringify(pkg,null,2)+'\n';
  let owned = false;
  try {
    const fd = openSync(temp,'wx',0o600);
    owned = true;
    try { writeFileSync(fd,data); } finally { closeSync(fd); }
    try { linkSync(temp,file); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      requireData(lstatSync(file).isFile() && sha256Json(JSON.parse(readFileSync(file))) === sha256Json(pkg),
        '已有同版包不一致');
    }
  } finally { if (owned) unlinkSync(temp); }
  return { ...pkg,file };
}
