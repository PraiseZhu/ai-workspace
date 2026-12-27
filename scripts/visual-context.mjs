// 只由宿主绑定发布清单、经核验的查询副本和收件人。独立进程没有绑定时保持关闭。
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, expand, queryCopy } from './lib/visual-context/resolve.mjs';
export { resolve, expand };

export function doctor(host = {}) {
  const {manifest,provider} = host;
  const copies = ['query','daily','review'].map(kind => {
    const copy = kind === 'query' ? provider : host.copies?.[kind];
    const present = copy?.kind === kind;
    const compatible = present && copy.schema === 1 && !!manifest?.generation &&
      copy.generation === manifest.generation && copy.version === manifest.version &&
      typeof copy.version === 'string' && !!copy.version.trim();
    const readable = compatible && kind === 'query' && copy.scope == null && queryCopy(host,copy);
    return {kind,present,compatible,readable};
  });
  const enabled = manifest?.schema === 1 && manifest.mode === 'active' &&
    process.env.VISUAL_CONTEXT_DISABLE !== '1' && copies[0].readable;
  return {schema:1,status:enabled ? 'ok' : 'off',enabled,copies,legacy:true};
}

export function main(args, host = {role:'advisor'}, stdin = () => readFileSync(0,'utf8')) {
  try {
    if (args.join(' ') === 'doctor --json') return {code:0,result:doctor(host)};
    if (!['resolve --stdin --json','expand --stdin --json'].includes(args.join(' ')))
      return {code:2,result:{status:'denied'}};
    const raw = stdin();
    let input;
    try { input = JSON.parse(raw); }
    catch { return {code:2,result:{status:'denied'}}; }
    const result = args[0] === 'expand' ? expand(input,host) : resolve(input,host);
    const code = ['denied','stale_ref'].includes(result.status) ? 2 :
      ['invalid','unavailable'].includes(result.status) ? 1 : 0;
    return {code,result};
  } catch {
    return {code:1,result:{status:'unavailable'}};
  }
}

function isEntry() {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
}
if (isEntry()) {
  const {code,result} = main(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode = code;
}
