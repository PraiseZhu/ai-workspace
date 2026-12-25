// 来源只存在派单机。登记不可覆盖，提醒回执和渠道回执分别落盘。
import { mkdirSync, readFileSync, readdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { readRoot, readIssueComments } from '../../approve-exec/scripts/lib/github.mjs';
import { parseIssueRef } from '../../approve-exec/scripts/lib/issue.mjs';
import { history, linkedPulls } from './accept.mjs';
import { defaultGhFactory } from './dispatch.mjs';

const fields = ['channel', 'session', 'thread', 'url'];
export function validateSource(source) {
  if (!source || typeof source !== 'object' || Object.keys(source).length !== fields.length ||
      fields.some(k => typeof source[k] !== 'string' || !source[k].trim() || /[\r\n\0]/.test(source[k])) ||
      !['group','slack','feishu'].includes(source.channel) || !/^https?:\/\//.test(source.url) || !URL.canParse(source.url))
    throw Error('source 需要 channel（group/slack/feishu）、session、thread、url（线程链接）');
}

function base() {
  return join(process.env.BUILD_ACCEPT_STATE_DIR || join(homedir(), '.claude/state/build-accept'), 'backfill');
}
function key(ref) {
  if (parseIssueRef(ref).ref !== ref) throw Error('登记需要 owner/repo#号');
  return encodeURIComponent(ref.toLowerCase());
}
function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') throw e; throw Error('无法读取回填登记或回执'); }
}
// 先写完再原子发布，同单重跑不会覆盖原地址或清空已送达记录。
function publish(file, data) {
  const temp = join(base(), '.' + randomUUID());
  writeFileSync(temp, JSON.stringify(data), {mode:0o600, flag:'wx'});
  try { linkSync(temp, file); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  finally { unlinkSync(temp); }
}
function registration(file) {
  const row = read(join(base(), file));
  validateSource(row?.source);
  if (file !== key(row.ref)+'.json') throw Error('回填登记与单号不一致');
  return row;
}
export function registerSource(ref, source) {
  validateSource(source);
  const file = key(ref)+'.json';
  mkdirSync(join(base(),'receipts'), {recursive:true,mode:0o700});
  publish(join(base(),file), {ref,source});
  if (!isDeepStrictEqual(registration(file).source,source)) throw Error('已有不同的回填地址，请核实来源');
}
function receipt(ref, moment, kind) {
  if (!/^(?:(?:opened|merged):[\w.-]+\/[\w.-]+#\d+|verdict:\d+|closed)$/.test(moment))
    throw Error('请使用 pending 返回的时刻');
  return join(base(),'receipts',key(ref)+'-'+encodeURIComponent(moment.toLowerCase())+'.'+kind);
}
function recorded(file) {
  try {
    const row = read(file);
    if (!['done','sent'].includes(row?.kind) || receipt(row.ref,row.moment,row.kind)!==file || !Number.isFinite(Date.parse(row.at))) throw Error('回填回执格式错误');
    return true;
  } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
export function mark(ref, moment, kind='done') {
  registration(key(ref)+'.json');
  publish(receipt(ref,moment,kind), {at:new Date().toISOString(),ref,moment,kind});
}

function facts(ref, ghFor) {
  const gh = ghFor(ref.split('/')[0]);
  const {root,children} = readRoot(gh,ref);
  const result = new Map();
  for (const {repo,issue} of [root,...children]) {
    const task = {...parseIssueRef(repo+'#'+issue.number),issue};
    for (const pr of linkedPulls(ghFor(repo.split('/')[0]),task)) {
      result.set('opened:'+pr.ref, '已开 PR '+pr.ref);
      if (pr.merged) result.set('merged:'+pr.ref, '已合入 PR '+pr.ref);
    }
  }
  const {verdicts} = history(readIssueComments(gh,root.repo,root.number));
  for (const v of verdicts) result.set('verdict:'+v.comment.id, '第 '+v.number+' 次验收'+v.result);
  if (root.issue.state === 'closed') result.set('closed','issue 已关闭');
  return result;
}

export function pending(ghFor=defaultGhFactory()) {
  const rows = [];
  const files = readdirSync(base()).filter(f=>!f.startsWith('.') && f!=='receipts');
  if (!files.length) throw Error('缺少回填登记');
  if (!readdirSync(base()).includes('receipts')) throw Error('缺少回填回执目录');
  for (const {ref} of files.map(registration)) {
    for (const [moment,summary] of facts(ref,ghFor)) {
      if (!recorded(receipt(ref,moment,'done')))
        rows.push({ref,moment,summary,notified:recorded(receipt(ref,moment,'sent'))});
    }
  }
  return rows;
}

if (isMain(import.meta.url)) {
  const [cmd,ref,arg] = process.argv.slice(2);
  if (cmd === 'pending') console.log(JSON.stringify(pending()));
  else if (cmd === 'source') console.log(JSON.stringify(registration(key(ref)+'.json').source));
  else if (cmd === 'register') registerSource(ref,read(arg).source);
  else if (cmd === 'mark') mark(ref,arg);
  else if (cmd === 'sent') mark(ref,arg,'sent');
  else throw Error('请用 pending、source、register 或 mark');
}
