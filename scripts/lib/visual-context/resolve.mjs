import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { routeFor, strings } from './routes.mjs';
import { bytes, checkView, combine, engineering, once } from './brief.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const valid = x => typeof x === 'string' && !!x.trim();

// 路径来自受信宿主的装配结果。纯内存提供方不声明磁盘目录。
export function queryCopy(host, provider, privateRead = false) {
  if (provider?.kind !== 'query' || provider.schema !== 1 || !valid(provider.version) ||
      provider.version !== host.manifest?.version || !valid(provider.generation) ||
      provider.generation !== host.manifest?.generation ||
      typeof provider.search !== 'function' || typeof provider.read !== 'function') return false;
  const expected = privateRead ? host.privateRoot : host.queryRoot;
  if (!expected && !provider.root) return true;
  try {
    if (!isAbsolute(expected) || !isAbsolute(provider.root)) return false;
    const root = realpathSync(provider.root);
    if (!lstatSync(root).isDirectory() || realpathSync(expected) !== root) return false;
    const otherRoot = privateRead ? host.queryRoot ?? host.provider?.root : host.privateRoot ?? host.privateProvider?.root;
    if (otherRoot && realpathSync(otherRoot) === root) return false;
    return ['daily','review'].every(kind => {
      const other = host.copies?.[kind]?.root;
      return !other || realpathSync(other) !== root;
    });
  } catch { return false; }
}

function registration(host) {
  if (!host.artifactRoot) return null;
  if (!isAbsolute(host.artifactRoot)) return false;
  const dir = join(host.artifactRoot, 'visual');
  const file = join(dir, 'project.v1.json');
  try {
    if (!lstatSync(host.artifactRoot).isDirectory() || !lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) return false;
    const p = JSON.parse(readFileSync(file, 'utf8'));
    return p.schema === 1 && p.scope_ref === host.scope && valid(p.scope_ref) &&
      [p.allowed_domains,p.locked_refs,p.delivery_constraints].every(strings) &&
      ['off','read'].includes(p.private_policy) ? p : false;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function empty(status, route = null, brief = '') {
  return {schema:1, route, status, generation:null, brief, refs:[], checks:[], missing:[],
    next_allowed:[], trace:[], view:null};
}
const unavailable = route => ({...empty('unavailable', route.task), missing:['Iris'], next_allowed:[route.fallback]});
const refKey = r => JSON.stringify([r.type,r.id,r.revision,r.generation]);
function accepted(ref, type, generation) {
  return ref && Object.keys(ref).sort().join() === 'generation,id,revision,type' &&
    ref.type === type && valid(ref.id) && (valid(ref.revision) || Number.isSafeInteger(ref.revision)) &&
    ref.generation === generation;
}

// 索引和有效源由同一只读提供方核实；绝不切换副本、项目或授权。
function query(provider, command, options) {
  const result = provider[command](options);
  if (result?.status !== 'bad_index') return result;
  const source = provider.source;
  if (source?.kind !== 'query' || source.schema !== 1 || source.version !== provider.version ||
      source.root !== provider.root || source.generation !== provider.generation || source.scope !== provider.scope ||
      typeof source[command] !== 'function') return {status:'unavailable'};
  return source[command](options);
}

function run(input, host, page) {
  const row = routeFor(input, host.role);
  if (!row) return empty('denied');
  const base = row.task === 'qc' ? '' : engineering(host);
  if (base === null) return empty('stale_ref');
  const skip = status => page ? empty('stale_ref') : empty(status,row.task,base);
  if (row.task === 'bypass') return skip('bypass');
  if (!row.read_sets.length) return skip('ok');
  const m = host.manifest;
  if (m && m.schema !== 1) return empty('denied');
  if (!m || process.env.VISUAL_CONTEXT_DISABLE === '1' || m.mode === 'off') return skip('off');
  if (!['shadow','active'].includes(m.mode) ||
      ![host.receiver,host.round,host.policy,host.scope,m.generation].every(valid) ||
      !strings(host.domains) || !host.domains.includes('visual')) return empty('denied');
  const project = registration(host);
  if (project === false || (project && !project.allowed_domains.includes('visual'))) return empty('denied');
  const privateRead = input.need.includes('private');
  if (privateRead && (!project || project.private_policy !== 'read' || host.privateScope !== host.scope ||
      host.privateEnabled !== true || m.mode !== 'active')) return empty('denied');
  if (privateRead && host.feedback) {
    if (page || host.role !== 'coordinator' || input.intent !== 'execute' ||
        row.task === 'qc' || host.feedback.scope !== host.scope) return empty('denied');
    const {target,loadAuthority} = host.feedback;
    if (!['image','video'].includes(row.stage) || target?.view?.audience!==host.scope ||
        target.conditions?.stage!==(row.stage==='image' ? 'keyframe' : 'video')) return empty('denied');
    const result = finish({...empty('ok',row.task,base),generation:m.generation,
      checks:[...new Set([...input.constraints,...project.delivery_constraints])],trace:[row.output_profile]},
      input,host,row,project);
    if (result.missing.length || target.conditions.model!==host.modelVersion) return result;
    const { submissionAdvice } = createRequire(import.meta.url)('../../../skills/video-studio/scripts/lib/director-recall.mjs');
    const check = submissionAdvice(target,loadAuthority,host.packageVersion);
    if (check) result.checks.push(check);
    return result;
  }
  const provider = privateRead ? host.privateProvider : host.provider;
  if (!provider && (privateRead || m.mode === 'shadow')) return skip(privateRead ? 'denied' : 'shadow');
  if (!provider) return page ? empty('stale_ref') : {...unavailable(row),brief:base};
  if (provider.generation !== m.generation) return empty('stale_ref');
  if (!queryCopy(host,provider,privateRead) || (privateRead ? provider.scope !== host.scope : provider.scope != null))
    return empty('denied');
  const budget = Math.min(2048,provider.budget ?? 2048);
  if (!Number.isSafeInteger(budget) || budget < 1) return empty('invalid');
  const generation = provider.generation;

  const view = {
    audience:digest([host.scope,host.receiver,host.role,host.round,host.domains,privateRead]),
    version:digest([host.policy,m,project,input,base,host.engineering?.view,host.modelVersion,
      host.evidence,host.required,host.blocked,host.facts,budget,provider.version,provider.root])
  };
  if (page && (!checkView(page.view,view) || m.mode !== 'active')) return empty('stale_ref');
  const type = row.read_sets[0];
  const opts = {type,stage:row.stage,query:input.terms.join(' '),facts:host.facts ?? [],budget};
  let data;
  try {
    data = once(privateRead ? undefined : host.cache,provider,digest([view,'search']),() => query(provider,'search',opts));
  } catch (error) {
    if (m.mode === 'shadow') return skip('shadow');
    throw error;
  }
  if (m.mode === 'shadow') return skip('shadow');
  if (data?.status === 'unavailable') return privateRead || page ? empty('unavailable') : {...unavailable(row),brief:base};
  if (data?.schema !== 1 || data.generation !== generation) return empty('stale_ref');
  if (bytes(data) > budget || !Array.isArray(data.items)) return empty('invalid');
  if (!['pending','ok'].includes(data.status)) return empty(data.status === 'stale_ref' ? 'stale_ref' : 'invalid');
  const locks = project?.locked_refs ?? [];
  const seen = new Set();
  const items = [];
  for (const item of data.items) {
    if (!accepted(item.ref,type,generation) || !strings(item.limits) || typeof item.summary !== 'string')
      return empty('invalid');
    if (item.disabled || (item.status && item.status !== 'active') || host.blocked?.includes(item.ref.id) ||
        (type === 'combo' && locks.length && !locks.includes(item.ref.id)) || seen.has(refKey(item.ref))) continue;
    seen.add(refKey(item.ref));
    items.push(item);
  }
  const result = {...empty(data.status,row.task),generation,view,
    ...combine(base,items,budget,data.truncated),trace:[row.output_profile],
    checks:[...new Set([...input.constraints,...(project?.delivery_constraints ?? []),
      ...items.flatMap(i => i.limits)])]};
  if (page) {
    if (!Array.isArray(page.refs) || !page.refs.length || page.refs.length > result.refs.length ||
        !page.refs.every(r => accepted(r,type,generation) && result.refs.some(x => refKey(x) === refKey(r))) ||
        new Set(page.refs.map(refKey)).size !== page.refs.length) return empty('stale_ref');
    const body = once(privateRead ? undefined : host.cache,provider,digest([view,page.refs]),() => query(provider,'read',{refs:page.refs,budget}));
    if (body?.status === 'stale_ref' || body?.status === 'unavailable') return empty(body.status);
    if (body?.schema !== 1 || body.generation !== generation || body.status !== 'ok' || bytes(body)>budget ||
        !Array.isArray(body.items) || (!body.truncated && body.items.length !== page.refs.length) || body.items.length > page.refs.length ||
        body.items.some((i,n) => !accepted(i.ref,type,generation) || refKey(i.ref) !== refKey(page.refs[n]) || !i.body)) return empty('invalid');
    return {...empty('ok',row.task),generation,view,items:body.items,truncated:body.truncated === true};
  }
  return finish(result,input,host,row,project);
}

function finish(result,input,host,row,project) {
  const m=host.manifest;
  if (row.read_sets[0] === 'combo' && project?.locked_refs?.length && !result.refs.length) result.missing.push('锁定套装');
  if (row.task === 'film-cast' && !input.terms.length) result.missing.push('角色');
  if (row.task === 'reference') {
    if (!input.terms.length) result.missing.push('参考图');
    for (const term of input.terms) if (!input.constraints.some(c => c.startsWith(term+'=') && c.slice(term.length+1).trim()))
      result.missing.push('用途:'+term);
  }
  for (const need of new Set([...input.need,...(host.required ?? [])])) if (need !== 'private' && !host.evidence?.includes(need)) result.missing.push(need);
  const needsModel = ['image','video'].includes(row.stage);
  if (input.intent === 'execute' && needsModel && (!valid(host.modelVersion) ||
      /^(unknown|unverified|未知)$/i.test(host.modelVersion.trim()) ||
      !strings(m.models) || !m.models.includes(host.modelVersion))) result.missing.push('modelVersion');
  result.next_allowed = input.intent === 'consult' ? ['advice'] :
    input.intent === 'draft' || result.missing.length || result.status !== 'ok' || !result.refs.length ?
      ['draft'] : ['preflight'];
  return result;
}

export function resolve(input,host = {}) {
  try { return run(input,host,null); } catch { return empty('unavailable'); }
}
export function expand(input,host = {}) {
  if (!input || Object.keys(input).sort().join() !== 'input,refs,view') return empty('denied');
  try { return run(input.input,host,input); } catch { return empty('unavailable'); }
}
