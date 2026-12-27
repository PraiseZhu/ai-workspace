import { record, reconcile } from '../../../../scripts/visual-feedback.mjs';
import { merge, rows } from '../../../../scripts/lib/visual-context/events.mjs';
import { authorized, matches } from '../../../../scripts/lib/visual-context/policy.mjs';

// 延迟访问私库，片内登记不依赖私库在线。
const filmHost = host => Object.create(host ?? null,{medium:{value:'video'}});

export function coverage(host) {
  host=filmHost(host);
  try {
    if (!authorized(host)) return {status:'unknown'};
    const data = merge(rows(host,'local').filter(e=>matches(e,host)),[]);
    if (data.conflicts.length) return {status:'conflict'};
    const open = data.events.find(e=>e.phase==='open');
    if (!open) return {status:data.events.length ? 'incomplete' : 'unknown'};
    const missing = open.expected.filter(shot=>!data.events.some(e=>e.phase!=='open' && e.shot===shot));
    return {status:missing.length ? 'incomplete' : 'settled',missing,
      phases:data.events.map(({event_id,phase,shot})=>({event_id,phase,shot}))};
  } catch { return {status:'unknown'}; }
}

export function close(input,host,commit=false,api) {
  const result = record(input,filmHost(host),commit,api);
  return {...result,coverage:coverage(host)};
}

export function recover(host,commit=false,api) {
  host=filmHost(host);
  try {
    if (!authorized(host,api)) return {status:'unknown'};
    const events = rows(host,'local').filter(e=>matches(e,host));
    if (!events.length) return {status:'unknown',results:[]};
    const results = events.map(e=>reconcile(e,host,commit,api));
    return {...coverage(host),results};
  } catch { return {status:'unknown'}; }
}
