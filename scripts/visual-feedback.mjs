import { readFileSync, statSync } from 'node:fs';
import { dirname, basename, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkedFile } from '../skills/video-studio/scripts/lib/paths.mjs';
import { normalize, merge, publish, rows } from './lib/visual-context/events.mjs';
import { authorized, enabled, matches } from './lib/visual-context/policy.mjs';

// 仅由负责人进程提供。标准输入不接受目录、角色、授权或回执证明。
export function authority(file = process.env.VISUAL_FEEDBACK_AUTHORITY) {
  if (!file || !isAbsolute(file)) return {};
  const path = checkedFile(dirname(file),basename(file));
  const stat = statSync(path);
  if ((stat.mode & 0o077) || stat.uid !== process.getuid?.()) return {};
  return JSON.parse(readFileSync(path,'utf8'));
}

function settle(input,h,commit,repair,api) {
  const out = {event_id:null,local_state:'none',library_state:'none',reason:'invalid'};
  try {
    let event;
    try { event = normalize(input); } catch { return out; }
    if (input.intent === 'consult' || !authorized(h,api) || !matches(event,h))
      return {...out,reason:'denied'};
    out.event_id = event.event_id;
    merge([], [event],api);
    if (!commit && !repair) return {...out,reason:'preview'};
    if (repair && h.read !== true) return {...out,reason:'denied'};
    if (commit && (h.atomic !== true || (repair && h.writer !== true))) return {...out,reason:'readonly'};
    if (repair) {
      const existing = merge(rows(h,'local'),[event],api);
      if (existing.conflicts.length || !existing.duplicates.length) return {...out,reason:'unverified'};
      out.local_state = 'stored';
    } else {
      out.local_state = publish(h,'local',event,api);
    }
    if (!enabled(h)) return {...out,reason:'local_only'};
    out.library_state = 'pending';
    if (!commit) {
      const diff = merge(rows(h,'library'),[event],api);
      if (diff.conflicts.length) return {...out,reason:'conflict'};
      if (diff.duplicates.length) out.library_state='stored';
      return {...out,reason:out.library_state};
    }
    if (h.writer !== true || h.write !== true || h.read !== true || !authorized(h,api)) return {...out,reason:'pending'};
    out.library_state = publish(h,'library',event,api);
    return {...out,reason:out.library_state};
  } catch { return {...out,reason:'pending'}; }
}
export const preview = (e,h,api)=>settle(e,h,false,false,api);
export const record = (e,h,commit=false,api)=>settle(e,h,commit===true,false,api);
export const reconcile = (e,h,commit=false,api)=>settle(e,h,commit===true,true,api);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [cmd,...args] = process.argv.slice(2);
    if (!['preview','record','reconcile'].includes(cmd) || !args.includes('--stdin') ||
        !args.includes('--json') || args.some(x=>!['--json','--stdin','--commit'].includes(x))) throw Error();
    const input = JSON.parse(readFileSync(0,'utf8'));
    const host = authority();
    console.log(JSON.stringify(cmd==='preview' ? preview(input,host) :
      ({record,reconcile})[cmd](input,host,args.includes('--commit'))));
  } catch { console.log(JSON.stringify({event_id:null,local_state:'none',library_state:'none',reason:'invalid'})); process.exitCode=1; }
}
