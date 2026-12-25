// @ts-check
// 建单后调用 board-handoff.mjs owner/repo#N。仅在有 message 时交给 target 指定的主控，
// 按宿主回执再调用同一命令 --receipt delivered|failed|unknown。夜间只做内部交接。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain, parseArgs } from '../../../approve-exec/scripts/lib/common.mjs';
import { authorAllowed, ghAuthors, readIssueComments } from '../../../approve-exec/scripts/lib/github.mjs';
import { declaredParent, parseIssueRef } from '../../../approve-exec/scripts/lib/issue.mjs';
import { read as readCharter } from '../../../approve-exec/scripts/charter.mjs';
import { activeDispatch } from '../../../approve-exec/scripts/batch.mjs';
import { approvedSource, OWNER, syncBoardIssue } from '../board-sync.mjs';
import { isAssignedToOthers } from './board-fields.mjs';
import { DEFAULT_STATE_DIR, checkDispatchAuthorization, defaultGhFactory, isAllowedRepo, isChildBoardItem, restrictedDispatchMessage, runDispatch } from '../dispatch.mjs';

const prefix = '看板交接 · ';
const cooldown = 24 * 3600_000;
const stalePending = 16 * 60_000;
const maxReconcileReminders = 3;

// GitHub 评论按创建顺序读取。并发方都必须回读自己的记录，只有首条记录的写入方可投递。
// 先留痕再发送。即使发送方崩溃或回执丢失，后续也只能发对账请求。
export function reserve({gh, repo, number, receipt = undefined, now = Date.now(), recheck = false, beforeRetry = () => {}}) {
  const trusted = ghAuthors(gh);
  const events = () => readIssueComments(gh,repo,number).filter(c =>
    authorAllowed(c.user,trusted) && c.body?.startsWith(prefix));
  const post = state => {
    const body = prefix + state;
    const c = gh(['api','-X','POST',`repos/${repo}/issues/${number}/comments`,'-f',`body=${body}`]);
    if (!c?.id || c.body !== body || !authorAllowed(c.user,trusted)) throw new Error('无法核实交接记录');
    return c.id;
  };
  // 迟到的相同抢占记录不能覆盖已记录的回执或延长重试窗口。
  const claims = new Set();
  const history = events().filter(c => {
    if (c.body === prefix + '待投递' || c.body.startsWith(prefix + '仅对账 ') || c.body.startsWith(prefix + '重投 ')) {
      if (claims.has(c.body)) return false;
      claims.add(c.body);
      return true;
    }
    return [prefix + '已投递', prefix + '送达待核', prefix + '投递失败'].includes(c.body);
  });
  const claim = history.find(c => c.body === prefix + '待投递');
  const cycleStart = history.findLastIndex(c => c.body.startsWith(prefix + '重投 ') || c.body === prefix + '已投递');
  const reconciles = history.slice(cycleStart + 1).filter(c => c.body.startsWith(prefix + '仅对账 '));
  const delivered = history[cycleStart]?.body === prefix + '已投递';
  const last = history.at(-1);
  const retry = last?.body === prefix + '投递失败';
  const sending = last?.body === prefix + '待投递' || last?.body.startsWith(prefix + '重投 ');
  const reconciling = Boolean(last?.body.startsWith(prefix + '仅对账 '));
  if (receipt) {
    if (!claim || !['unknown','delivered','failed'].includes(receipt)) throw new Error('交接回执无效');
    if (delivered) return reconciling && receipt !== 'delivered' ? 'unknown' : 'delivered';
    // 对账请求被拒绝不代表原开工消息未送达。
    if (receipt === 'failed') {
      if (sending) post('投递失败');
      return sending || retry ? 'failed' : 'unknown';
    }
    // 对账本身也未确认时沿用原对账时间，不能每轮重置为立即重试。
    if (receipt === 'unknown' && history.at(-1)?.body.startsWith(prefix + '仅对账 ')) return 'unknown';
    const state = receipt === 'delivered' ? '已投递' : '送达待核';
    if (history.at(-1)?.body !== prefix + state) post(state);
    return receipt;
  }
  if (recheck) {
    if (!claim || (delivered && !reconciling)) return delivered ? 'delivered' : 'pending';
    if (sending) return 'verified';
    return last.body.startsWith(prefix + '仅对账 ') ? 'verify_reconcile' : 'pending';
  }
  const waitWindow = !delivered && (sending || reconciling) ? stalePending : cooldown;
  if (claim && !retry && (delivered || last.body !== prefix + '送达待核')
      && !(now - Date.parse(last.created_at) >= waitWindow)) return delivered && !reconciling ? 'delivered' : 'pending';
  if (claim && !retry && !delivered && reconciles.length >= maxReconcileReminders) {
    if (last.body !== prefix + '送达待核') post('送达待核');
    return 'todo';
  }
  if (retry) beforeRetry();
  const action = retry ? `重投 ${last.id}` : claim ? `仅对账 ${last.id}` : '待投递';
  const id = post(action);
  const after = events();
  if (!after.some(c => c.id === id)) throw new Error('交接写入尚未回读');
  if (after.find(c => c.body === prefix + action)?.id !== id) return 'pending';
  return claim && !retry ? 'reconcile' : 'send';
}

export function handoff(raw, {
  receipt = undefined, scheduled = false, recheck = false, sync = syncBoardIssue, plan = runDispatch,
  stateDir = process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR,
  dispatch = undefined,
  ghForOwner = defaultGhFactory(), charter = readCharter, now = Date.now(),
} = {}) {
  const parsed = parseIssueRef(raw);
  const {repo,ref,number} = parsed;
  const gh = ghForOwner(repo.split('/')[0]);
  // 原文及收件人只保存在派单机，公开评论仅用于跨进程抢占。
  const dir = join(stateDir,'handoff');
  const file = join(dir,encodeURIComponent(ref.toLowerCase()) + '.json');
  if (receipt) {
    const status = reserve({...parsed,gh,receipt});
    if (status !== 'failed') rmSync(file,{force:true});
    return {ref,status};
  }
  const item = sync(parsed);
  if (!('body' in item)) return {ref,status:'closed',archived:item.archived};
  const result = {ref, status:'registered', archived:item.archived, parent:item.parent};
  if (item.archived || item.state !== 'OPEN' || !isAllowedRepo(repo) || isChildBoardItem(item)
      || declaredParent(item.body,repo) || item.labels.some(l => l.toLowerCase() === 'hold')
      || isAssignedToOthers(item.assignees,OWNER)) return result;
  const owner = item.author?.toLowerCase() === OWNER.toLowerCase();
  if (!owner && !approvedSource(item,ref,readIssueComments(gh,repo,number))) return result;
  if (checkDispatchAuthorization(item.body)?.revoked) return result;
  const accepted = () => {
    const current = charter({gh,rootRef:ref});
    if (!current?.ok || !Object.hasOwn(current,'charter')) throw new Error('无法核实归属');
    return current.charter || activeDispatch(readIssueComments(gh,repo,number),ref,ghAuthors(gh));
  };
  if (accepted()) return {...result,status:'accepted'};
  let message;
  const target = 'BUILD';
  if (scheduled && process.env.BOARD_EXPECTED_TARGET && process.env.BOARD_EXPECTED_TARGET !== target) {
    throw new Error('根单收件人已变化，请刷新计划');
  }
  if (!scheduled) {
    const report = plan({handoffItem:item,ghForOwner,verifySource: candidate => candidate === item});
    const match = x => x.ref.toLowerCase() === ref.toLowerCase();
    const next = report.toDispatch.find(match);
    if (!next) return {...result, reason:report.excluded.find(match)?.reason ??
      (report.takeovers.some(match) ? 'existing_work' : 'queued')};
    if (next.target !== target) throw new Error('根单收件人与派单计划不一致');
    message = owner ? next.message : restrictedDispatchMessage(ref, next.reminders);
  }
  if (scheduled && !owner) message = restrictedDispatchMessage(ref);
  if (recheck) {
    if (!scheduled) throw new Error('仅定时恢复可复查原认领');
    return {...result,status:reserve({...parsed,gh,now,recheck}),target};
  }
  let replay = false;
  const destination = dispatch?.destination;
  const status = reserve({...parsed,gh,now,beforeRetry:()=>{
    const saved = JSON.parse(readFileSync(file,'utf8'));
    if (saved.target !== target || saved.owner !== owner || !saved.message ||
        (saved.destination && saved.destination !== destination)) throw new Error('原投递对象或授权已变化');
    message = saved.message;
    replay = true;
  }});
  if (status === 'reconcile') message = `请接管 ${ref}。仅核实原投递、授权与归属，禁止重复派单。`;
  if (!['send','reconcile'].includes(status)) return {...result,status,...(status === 'todo' ? {todo:true} : {})};
  // 计划计算和抢占期间可能已由原会话手工接管，不能再向另一个入口发开工消息。
  if (accepted()) return {...result,status:'accepted'};
  if (status === 'send' && !replay) {
    const original = scheduled && dispatch
      ? (owner ? dispatch.message : [message,...dispatch.reminders].join('\n')) : message;
    if (original) {
      mkdirSync(dir,{recursive:true,mode:0o700});
      writeFileSync(file,JSON.stringify({target,owner,destination,message:original}),{mode:0o600});
    }
  }
  return {...result,status,target,message,...(replay ? {replay:true} : {})};
}

if (isMain(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args._.length !== 1) throw new Error('需要一个 issue 引用');
    console.log(JSON.stringify(handoff(args._[0], {dispatch:process.env.BOARD_DISPATCH ? JSON.parse(process.env.BOARD_DISPATCH) : undefined,
      receipt:args.receipt,scheduled:args.scheduled === true,recheck:args.recheck === true})));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
