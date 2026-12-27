import { assessEvidence } from './director-evidence.mjs';
import { merge, rows, id } from '../../../../scripts/lib/visual-context/events.mjs';
import { authorized, enabled, suspended } from '../../../../scripts/lib/visual-context/policy.mjs';
import * as core from '../../../approve-exec/scripts/lib/knowledge-core.mjs';

// 只允许固定检查问题离开私库，绝不拼接回执、方法原文或提示词。
const checks = new Map([
  ['contact','核对接触与反应的先后顺序。'],
  ['continuity','核对相邻镜头的动作方向。'],
  ['timing','核对声音起点与画面时间映射。'],
  ['contrast','核对主体和背景的明暗区分。']
]);
const required = ['goal','risk','motivation','model','channel','reference','style','timebase','mode','stage'];
function comparable(c,target) {
  return required.every(k=>id(c?.[k]) && !/^(unknown|unverified)$/i.test(c[k])) &&
    Object.entries(c).every(([k,v])=>id(v) && Object.hasOwn(target,k) && target[k]===v);
}

function grade(e,s) {
  if (s?.verified !== true || s.task !== e.task_ref || String(s.revision) !== e.revision ||
      s.family !== e.artifact_family || s.method !== e.method || !id(s.origin) ||
      !Array.isArray(s.receipts) || !['video','keyframe'].includes(s.conditions?.stage)) return null;
  const { eligible, excluded } = assessEvidence(s.receipts,{stage:s.conditions.stage});
  const matches = r=>r.scope_ref===e.scope_ref && r.artifact_family===e.artifact_family &&
    String(r.revision)===e.revision && r.shot_family===e.shot && r.mode===s.conditions.mode &&
    r.change===e.change && e.evidence_refs.includes(r.event_id);
  // 已核实但无法归因的结果不参与分级，不能据此否定其他来源。
  if (['random','multiple','unknown'].includes(e.change) &&
      excluded.some(({event,reason})=>reason==='unattributed' && matches(event) &&
        event.intent==='pass' && event.report?.result==='pass')) return {observation:true};
  const last = eligible.find(matches);
  if (!last || last.outcome!=='pass') return null;
  const first = last.first_event;
  const fixed = e.change==='single' && first.intent==='fail' && first.output_ref!==last.output_ref &&
    first.report.ref!==last.report.ref && last.attempt===2 && first.mode===last.mode &&
    s.singleVerified===true && e.evidence_refs.includes(first.event_id);
  return {fixed,origin:s.origin,conditions:s.conditions};
}

function selectMethod(target,h,api) {
  const none = {status:'off'};
  try {
    if (!authorized(h,api) || !enabled(h) || h.read!==true || target?.decline ||
        !id(h.family) || !id(h.task) || !id(h.origin) || target?.version!==h.packageVersion ||
        !id(target?.version) || api.checkView(target.view,h.current)!==true) return none;
    const library = rows(h,'library');
    const data = merge(library,[],api);
    if (data.conflicts.length) return {status:'conflict'};
    const local = Object.create(h,{medium:{value:target.conditions?.stage==='video'?'video':'image'}});
    const pending = merge(library,rows(local,'local'),api);
    if (pending.conflicts.length || pending.events.length!==library.length) return none;
    const { removed,blocked } = suspended(data.events);
    const groups = new Map();
    for (const e of data.events) {
      if (e.phase!=='completed' || e.outcome!=='pass' || removed.has(e.event_id) ||
          !checks.has(e.method) || e.artifact_family===h.family || e.task_ref===h.task) continue;
      const source = grade(e,h.sources?.[e.event_id]);
      if (!source) { blocked.add(e.method); continue; }
      if (source.observation) continue;
      if (source.origin===h.origin || !comparable(source.conditions,target.conditions)) continue;
      const key = JSON.stringify([e.method,Object.entries(source.conditions).sort()]);
      if (!groups.has(key)) groups.set(key,{method:e.method,n:Object.keys(source.conditions).length,
        films:new Set(),families:new Set(),refs:[],fixed:false});
      const group = groups.get(key);
      group.refs.push(e.event_id);
      group.films.add(source.origin);
      group.families.add(e.artifact_family);
      group.fixed ||= source.fixed;
    }
    if (h.mode==='shadow') return {status:'shadow'};
    const candidates = [...groups.values()].filter(g=>!blocked.has(g.method) && g.fixed)
      .sort((a,b)=>b.n-a.n || b.films.size-a.films.size || a.method.localeCompare(b.method));
    const ready = candidates.filter(g=>g.films.size>=2 && g.families.size>=2);
    if (h.exclusive?.some(pair=>pair.filter(m=>ready.some(g=>g.method===m)).length>1))
      return {status:'conflict'};
    if (ready.length) return {status:'reusable',method_id:ready[0].method,method_version:'v1',
      evidence_refs:ready[0].refs.sort(),limits:['仅供本次制作检查，可拒用'],check:checks.get(ready[0].method)};
    return {status:candidates.length ? 'candidate' : blocked.size ? 'paused' : groups.size ? 'observation' : 'none'};
  } catch { return none; }
}

// 只有负责人读取结算引用。制作派发只取核准的问题。
export function recallMethod(target,h,api=core) {
  const result = selectMethod(target,h,api);
  return {method_id:null,method_version:null,reason:result.status,limits:[],evidence_refs:[],...result};
}

export function submissionAdvice(target,load,version) {
  try {
    if (version!==target.version) return;
    return recallMethod(target,load()).check;
  } catch { return; }
}
