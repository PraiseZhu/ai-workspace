import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, renameSync, rmdirSync, openSync, readFileSync, readdirSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkedDirectory, checkedFile } from '../../../skills/video-studio/scripts/lib/paths.mjs';
import * as core from '../../../skills/approve-exec/scripts/lib/knowledge-core.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const id = x => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(x);
const refs = a => Array.isArray(a) && a.every(id) && new Set(a).size === a.length;
export function normalize(e) {
  const { schema, scope_ref, task_ref, artifact_family, revision:rawRevision, phase, change,
    evidence_refs, outcome, supersedes, method = 'none', shot = 'all', expected = [] } = e;
  const revision = Number.isSafeInteger(rawRevision) && rawRevision > 0 ? String(rawRevision) : rawRevision;
  if (schema !== 1 || ![scope_ref,task_ref,artifact_family,revision,method,shot].every(id) ||
      !['open','blocked','cancelled','completed','superseded'].includes(phase) ||
      !['single','none','multiple','random','unknown'].includes(change) ||
      !refs(evidence_refs) || !refs(expected) || !refs(supersedes) ||
      (phase === 'open' && (!expected.length || shot !== 'all')) ||
      (phase === 'superseded') !== Boolean(supersedes.length) ||
      !({open:['unknown'],blocked:['fail','unknown'],cancelled:['cancelled'],
        completed:['pass','fail','counterexample','denied','unknown'],
        superseded:['withdrawn','denied','revoked']})[phase].includes(outcome)) throw Error('invalid');
  const key = ['visual',scope_ref,task_ref,artifact_family,shot,revision,phase,method];
  return { schema,scope_ref,task_ref,artifact_family,shot,revision,phase,method,change,
    evidence_refs:[...evidence_refs].sort(),outcome,supersedes:[...supersedes].sort(),
    expected:[...expected].sort(),event_id:hash(key) };
}

// 逻辑键不含投递批次。证据变动而修订未变时保留两个版本，交共用接口判冲突。
export function merge(rows, incoming, api = core) {
  const result = api.mergeEvidence(rows,incoming,{key:e=>e.event_id,equal:isDeepStrictEqual});
  if (!Array.isArray(result?.events) || !Array.isArray(result.conflicts) ||
      !Array.isArray(result.duplicates) ||
      result.events.length + result.conflicts.length + result.duplicates.length !== rows.length + incoming.length)
    throw Error('merge');
  return result;
}

function directory(h, kind, create) {
  const root = h[kind];
  if (!isAbsolute(root) || resolve(root) !== root || root === sep) throw Error('root');
  checkedDirectory(root);
  const parts = kind==='library' ? ['data','director','v1','events'] :
    [h.medium==='video' ? 'director' : 'visual','close'];
  let dir=root;
  if (create && !(statSync(root).mode & 0o222)) throw Error('readonly');
  for (const part of [...parts,hash(['visual',h.scope])]) {
    const parent=dir;
    dir=join(parent,part);
    if (!lstatSync(dir,{throwIfNoEntry:false})) {
      if (!create && kind==='local') return null;
      if (!create) throw Error('unavailable');
      try { mkdirSync(dir,{mode:0o700}); } catch (err) { if (err.code!=='EEXIST') throw err; }
      syncDir(parent);
    }
    checkedDirectory(dir);
    if (create && !(statSync(dir).mode & 0o222)) throw Error('readonly');
  }
  return dir;
}

export function rows(h, kind) {
  const dir = directory(h,kind,false);
  if (!dir) return [];
  return readdirSync(dir).sort().filter(name=>!name.startsWith('.pending-')).map(name=>{
    if (!/^[a-f0-9]{64}$/.test(name)) throw Error('corrupt');
    const value = JSON.parse(readFileSync(checkedFile(join(dir,name),'event.json'),'utf8'));
    const event = normalize(value);
    if (event.scope_ref !== h.scope || hash(event) !== name || !isDeepStrictEqual(event,value))
      throw Error('corrupt');
    return event;
  });
}

function syncDir(dir) {
  const fd = openSync(dir,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function publish(h,kind,event,api) {
  const dir = directory(h,kind,true);
  const before = merge(rows(h,kind),[event],api);
  if (!before.duplicates.length) {
    const temp = join(dir,'.pending-'+randomUUID());
    const dest = join(dir,hash(event));
    syncDir(dir);
    // 排他发布非空目录，避免硬链接发布到解除临时名期间读到双链接文件。
    mkdirSync(temp,{mode:0o700});
    const file = join(temp,'event.json');
    let published = false;
    try {
      const fd = openSync(file,'wx',0o600);
      try { writeFileSync(fd,JSON.stringify(event)); fsyncSync(fd); }
      finally { closeSync(fd); }
      syncDir(temp);
      try { renameSync(temp,dest); published = true; }
      catch (err) { if (!['EEXIST','ENOTEMPTY'].includes(err.code)) throw err; }
    } finally {
      if (!published) {
        if (statSync(file,{throwIfNoEntry:false})) unlinkSync(file);
        rmdirSync(temp);
      }
    }
    syncDir(dir);
  }
  const after = rows(h,kind);
  if (!after.some(row=>isDeepStrictEqual(row,event))) throw Error('pending');
  return merge(after,[],api).conflicts.some(c=>c.first.event_id===event.event_id) ? 'conflict' : 'stored';
}
