#!/usr/bin/env node
// event.mjs — 批准执行 v3 协议事件的唯一写通道（PraiseZhu/approve-exec#104）。
// 每个事件是子 issue 上的一条评论：第一行人话（沿用旧文案，旧解析照常认），后面跟一个机器标记。
// 事件先落在 GitHub，再发消息：消息送丢了事件还在，对账器（reconcile.mjs）只读这些事件。
//
// CLI:
//   node scripts/event.mjs emit --type <类型> --item <子 issue> [--pr <号>] [--head <40 位 sha>]
//                               [--blocker tech|need-user] [--session <会话 id>] [--title <会话标题>] [--note <一段话>]
//   node scripts/event.mjs list --item <子 issue>
//   公共：[--now <ISO>] [--gh-fixture <夹具.json>]
// 输出：stdout 一行 JSON；exit 0 成功 / 2 拒绝（stderr 写原因）。
import { isMain, nowIso, parseArgs, sha256 } from './lib/common.mjs';
import { ghChecksRunner } from './lib/pr-checks.mjs';
import { parseIssueRef } from './lib/issue.mjs';
import { authorAllowed, ghAuthors, ghRunner, readComments } from './lib/github.mjs';
import {
  assertNoSensitiveIds,
  encodeChildSession,
  isChildSessionRef,
  isPublicRepo,
  isRawAddress,
  parseChildSessionRef,
  resolveChildSession,
  sameChildSessionValue,
} from './lib/session-ref.mjs';

export class EventError extends Error {}
const reject = (msg) => { throw new EventError(msg); };

export const EVENT_TYPES = ['dispatch', 'upstream_review', 'upstream_retry', 'upstream_ack', 'ready_for_verdict', 'verdict_pass', 'verdict_revise', 'ready', 'blocked', 'withdraw', 'archived', 'prereview', 'self_check', 'ask_lead', 'merge_requested', 'waiting'];
const NEEDS_PR_HEAD = ['ready_for_verdict', 'verdict_pass', 'verdict_revise', 'ready', 'prereview', 'self_check', 'merge_requested'];
const NEEDS_SESSION = ['dispatch', 'archived'];
const SHA_RE = /^[0-9a-f]{40}$/;
const SESSION_RE = /^[\w-]+$/;
export const EVENT_MARK_RE = /<!-- approve-exec:event v1 (\{.*?\}) -->/s;

const commentsPath = (ref) => { const { repo, number } = parseIssueRef(ref); return `repos/${repo}/issues/${number}/comments`; };
const dateOf = (now) => String(now).slice(0, 10);

// helpers

export function validExternal({ external: e, pr, head }) {
  const positive = n => Number.isSafeInteger(n) && n > 0;
  return positive(pr) && SHA_RE.test(head ?? '') && e && typeof e === 'object'
    && Object.keys(e).every(k => ['repo','base','fix','replacement','checks','owner'].includes(k))
    && /^[\w.-]+\/[\w.-]+$/.test(e.repo) && /^[\w./-]+$/.test(e.base)
    && positive(e.fix) && (e.replacement === undefined || (positive(e.replacement) && e.replacement !== e.fix))
    && e.owner === 'dispatch' && Array.isArray(e.checks) && e.checks.length > 0
    && e.checks.every(name => typeof name === 'string' && name.trim() && !/-->|[\r\n]/.test(name));
}

function validWaiting({ what, until, evidence }, at) {
  if (![what, until, evidence].every(v => typeof v === 'string' && v.trim() && !/-->|[\r\n]/.test(v))) return false;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(until)) return false;
  const duration = Date.parse(until) - Date.parse(at);
  return duration > 0 && duration <= 7 * 86400000
    && new Date(until.slice(0, 10)).toISOString().startsWith(until.slice(0, 10));
}

/** 事件的第一行人话。派发、撤回、归档沿用 batch.mjs 旧正则认的文案，公开仓用「本地会话 #<序号>」避免暴露会话编号。 */
export function toHeadline({ type, ref, pr, head, session, title, note, resolves, resolvedType, at, doneHead = null }) {
  const day = dateOf(at);
  const parsed = parseChildSessionRef(session);
  const slot = parsed?.slot ?? null;
  const aliasPrefix = parsed?.deviceAlias ? `local:${parsed.deviceAlias}@` : '';
  if (type === 'upstream_ack' && doneHead) return `批准执行复判处理完成 ${ref} PR #${pr}（${doneHead}）${note}`;
  if (type === 'upstream_ack') return `批准执行收到复判 ${ref}（${head}）${note}`;
  if (type === 'upstream_retry') return `批准执行重试复判通知 ${ref}（${head}）${note}`;
  if (type === 'upstream_review') return `批准执行上游复判 ${ref}（${head}）${note}`;
  if (type === 'dispatch') {
    return slot !== null
      ? `批准执行派发：${day} ${ref} → ${aliasPrefix}本地会话 #${slot}（${title ?? '执行会话'}）`
      : `批准执行派发：${day} ${ref} → 会话 ${session}（${title ?? '执行会话'}）`;
  }
  if (type === 'withdraw') return `批准执行撤回：${day} ${ref}：${note}`;
  if (type === 'archived') {
    return slot !== null
      ? `批准执行归档：${day} ${ref} ${aliasPrefix}本地会话 #${slot}`
      : `批准执行归档：${day} ${ref} 会话 ${session}`;
  }
  if (type === 'ready_for_verdict') return `批准执行待验收 ${ref} PR #${pr} head ${head}`;
  if (type === 'verdict_pass') return `批准执行通过 ${ref} PR #${pr}（head ${head}）`;
  if (type === 'verdict_revise') return `批准执行要改 ${ref} PR #${pr}（head ${head}）`;
  if (type === 'ready') return `批准执行已转正式 ${ref} PR #${pr}（head ${head}）`;
  if (type === 'self_check') return `批准执行自查 ${ref} PR #${pr}（head ${head}）`;
  if (type === 'prereview') return `批准执行预审 ${ref} PR #${pr}（head ${head}）`;
  if (type === 'merge_requested') return `批准执行已交合并请求 ${ref} PR #${pr}（head ${head}）`;
  if (type === 'waiting') return `批准执行登记等待 ${ref}`;
  if (type === 'ask_lead' && resolvedType === 'blocked') return `批准执行卡住已答 ${ref}`;
  if (type === 'ask_lead') return `批准执行${resolves ? '请示已答' : '请示'} ${ref}`;
  return `批准执行卡住 ${ref}`;
}

/** 同一事件的去重键：类型、子 issue、代码版本、会话；要改和卡住再带上说明（同一版本可以有不同的要改内容）。 */
export function toEventId({ type, ref, head, session, note, resolves, what, until, evidence, external, doneHead = null, pr = null }) {
  const extra = ['upstream_ack', 'upstream_retry', 'upstream_review', 'verdict_revise', 'blocked', 'withdraw', 'prereview', 'self_check', 'ready'].includes(type) ? String(note ?? '') : '';
  const key = [type, ref, head ?? '', session ?? '', extra];
  if (type === 'waiting') key.push(JSON.stringify([what, until, evidence]));
  if (external) key.push(pr, JSON.stringify(external));
  if (doneHead) key.push(String(pr), doneHead);
  if (type === 'ask_lead') key.push(String(resolves ?? ''), String(note ?? ''));
  return sha256(key.join('|')).slice(0, 16);
}

/** 评论 → 事件数组（按评论 id 升序）。只认 login 本人发的、带合法标记的评论；标记坏了的计入 skipped。 */
export function parseEvents(comments, login, options = {}) {
  const events = [];
  let skipped = 0;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    const m = EVENT_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    if (!authorAllowed(c.user, login)) continue;
    let payload;
    try { payload = JSON.parse(m[1]); } catch { skipped += 1; continue; }
    if (!payload || !EVENT_TYPES.includes(payload.type) || typeof payload.ref !== 'string') { skipped += 1; continue; }
    // 必填的代码版本缺了或不是 40 位 sha：按坏标记处理，不采信。
    if (NEEDS_PR_HEAD.includes(payload.type) && !SHA_RE.test(String(payload.head ?? ''))) { skipped += 1; continue; }
    if (payload.type === 'waiting' && !validWaiting(payload, payload.at ?? c.created_at)) { skipped += 1; continue; }
    const rawSession = payload.session;
    const resolvedSession = isChildSessionRef(rawSession)
      ? resolveChildSession(payload.ref, rawSession, options)
      : rawSession;
    const ev = { ...payload, session: resolvedSession, at: payload.at ?? c.created_at ?? null, comment_id: c.id ?? null, url: c.html_url ?? null };
    if (isChildSessionRef(rawSession)) Object.defineProperty(ev, 'raw_session', { value: rawSession, enumerable: false });
    events.push(ev);
  }
  return { events, skipped };
}

/**
 * 当前 head 的全部检查：一项都没有、还在跑、或有失败都不算绿。skipping 算通过。
 * `pendingAllowed`（只在 ready 档传，来自仓库卡 ready_pending_allowed，#121）：这些检查还在跑不算不过，
 * 在 detail 里写明由本会话跟进；它们失败照样不过。
 */
export function ciAllVerdict(checks, repo, pr, { pendingAllowed = [] } = {}) {
  const res = checks(['pr', 'checks', String(pr), '--repo', repo, '--json', 'name,bucket']);
  const text = String((Array.isArray(res) ? JSON.stringify(res) : res?.stdout) ?? '').trim();
  const list = text.startsWith('[') ? JSON.parse(text) : [];
  if (list.length === 0) return { ok: false, detail: '这个 PR 上没有任何检查，无法确认 CI 全绿' };
  const allowed = new Set(pendingAllowed);
  const pendingAll = list.filter((c) => c.bucket === 'pending').map((c) => c.name);
  const pending = pendingAll.filter((n) => !allowed.has(n));
  const tolerated = pendingAll.filter((n) => allowed.has(n));
  const bad = list.filter((c) => !['pass', 'skipping', 'pending'].includes(c.bucket)).map((c) => `${c.name}=${c.bucket}`);
  if (bad.length) return { ok: false, detail: `有检查没过：${bad.join('、')}` };
  if (pending.length) return { ok: false, detail: `还有 ${pending.length} 项检查在跑：${pending.join('、')}` };
  if (!Array.isArray(res) && res?.status !== 0 && !(res?.status === 8 && list.some(c => c.bucket === 'pending'))) {
    return { ok: false, detail: '读取 CI 失败' };
  }
  // 只剩名单里的检查、其他检查一项都还没跑完（还没出现或刚开始）时不放行：不能把「什么都没跑完」当成全绿（#122 单审 P2）。
  if (tolerated.length && list.length === tolerated.length) {
    return { ok: false, detail: `除了 ${tolerated.join('、')} 之外还没有任何检查跑完，无法确认 CI 全绿` };
  }
  const note = tolerated.length ? `；${tolerated.join('、')} 还在跑，转正式后才开始，归本会话的跟进处理` : '';
  return { ok: true, detail: `全部 ${list.length - tolerated.length} 项检查跑完且通过（含 skipping）${note}` };
}

export function validSelfCheck(note) {
  const missing = new Set(['时序和并发', '失败后的收尾', '测试没测到东西', '边界形态']);
  if (typeof note !== 'string' || note.includes('<!--')) return false;
  for (const row of note.trim().split(/\r?\n/)) {
    const [kind, location, result, extra] = row.split('|').map(field => field.trim());
    if (!missing.delete(kind) || extra !== undefined || !result) return false;
    if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|:))[^:|]+:[1-9]\d*$/.test(location)) return false;
    const content = result.replace(/[^\p{L}\p{N}]/gu, '');
    if (content.length < 6 || /^(已检查|检查完毕|通过|无问题|不涉及|ok)+$/i.test(content)) return false;
  }
  return missing.size === 0;
}

// emit

const sameRef = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

// 每次重试引用前一次投递。重放同一请求不会创建新投递，签收后停止提醒。
// GitHub 仓名不区分大小写，ref 按小写比较。
export function reviewDelivery(events, decision) {
  let id = decision?.id;
  if (!id) return { id, received: false };
  let receipt, completed;
  for (const event of events.slice(events.indexOf(decision) + 1)) {
    if (!sameRef(event.ref, decision.ref) || event.head !== decision.head || event.note !== id) continue;
    if (event.type === 'upstream_ack') {
      if (!event.done_head) receipt ??= event;
      else if (receipt) completed = event;
    }
    if (!receipt && event.type === 'upstream_retry' && event.id) id = event.id;
  }
  return { id, received: Boolean(receipt), receipt, completed };
}

// 复判、同步比较和完工检查必须使用任务首行指定的同一张 PR。
export function downstreamTarget(gh, ref, pullReader = gh) {
  const { repo } = parseIssueRef(ref);
  const task = gh(['api', `repos/${repo}/issues/${parseIssueRef(ref).number}`]);
  const header = String(task.body ?? '').trim().split(/\r?\n/)[0];
  const targetRepo = /^>\s*.*?\bPR\s+在\s+`?([\w.-]+\/[\w.-]+)`?(?=$|[\s，,。；;）)·])/i.exec(header)?.[1] ?? repo;
  const external = targetRepo.split('/')[0].toLowerCase() !== repo.split('/')[0].toLowerCase();
  return { targetRepo, reader: external ? pullReader : gh, external };
}

export function emit({ gh, pullReader = gh, checks = gh, type, itemRef, blocker, what, until, evidence, external = null, pr = null, head = null, session = null, title = null, note = null, route = null, drafts = undefined, resolves = null, doneHead = null, now = nowIso() }) {
  if (!EVENT_TYPES.includes(type)) reject(`--type 只能是 ${EVENT_TYPES.join(' / ')}（当前：${type ?? '空'}）`);
  const { repo, ref: inputRef } = parseIssueRef(itemRef);
  let ref = inputRef;
  if (NEEDS_PR_HEAD.includes(type)) {
    if (!Number.isInteger(pr) || pr < 1) reject(`${type} 事件要带 --pr <PR 号>（当前：${pr}）`);
    if (!SHA_RE.test(String(head ?? ''))) reject(`${type} 事件要带 --head <40 位 sha>（当前：${head}）`);
  }
  const sessionStr = String(session ?? '');
  if (NEEDS_SESSION.includes(type) && !SESSION_RE.test(sessionStr) && !isRawAddress(sessionStr) && !isChildSessionRef(sessionStr)) reject(`${type} 事件要带 --session <会话 id>（当前：${session}）`);
  if (type === 'withdraw' && !String(note ?? '').trim()) reject('withdraw 事件要用 --note 写撤回原因');
  if (external !== null && (type !== 'waiting' || !validExternal({ external, pr, head }))) {
    reject('外部等待须指定当前 PR、提交、上游仓、目标分支、修复 PR、检查名称及原执行方');
  }
  const waiting = type === 'waiting' ? { what, until, evidence, ...(external ? { external } : {}) } : null;
  if (waiting && !validWaiting(waiting, now)) {
    reject('waiting 须带 --what、--until（未来 7 天内的带时区时间）、--evidence（提醒编号或链接）');
  }
  const text = waiting ? `等待：${what}，截至 ${until}，凭据：${evidence}` : note == null ? null : String(note).trim();
  if (type === 'upstream_review' && (!SHA_RE.test(head ?? '') || !/^(不用改(?:：\S.*)?|要改：\S.*)$/.test(text ?? ''))) {
    reject('上游复判须带 --head 合入记录指纹，--note 填「不用改：依据」或「要改：差异和受影响验收项」');
  }
  let downstream;
  if (type === 'upstream_review' && text.startsWith('要改：')) {
    if (!Number.isInteger(pr) || pr < 1) reject('要求修改须带 --pr 下游 PR 号');
    const { targetRepo, reader } = downstreamTarget(gh, ref, pullReader);
    const target = reader(['api', `repos/${targetRepo}/pulls/${pr}`]);
    downstream = target?.head?.sha;
    if (!SHA_RE.test(downstream ?? '') || !target.body?.split(/\r?\n/).some(line => line.trim() === '任务 issue：' + ref)) reject('无法绑定下游提交');
  }
  if (type === 'ask_lead' && !text) reject('ask_lead 事件要用 --note 写问题或结论');
  if (resolves !== null && (type !== 'ask_lead' || !/^[a-f0-9]{16}$/.test(resolves))) reject('--resolves 仅用于 ask_lead，须提供请示或卡住的事件 id');
  if (text && text.includes('-->')) reject('--note 里不能有「-->」');
  if (route !== null) {
    if (type !== 'dispatch' || !route || typeof route !== 'object' || Array.isArray(route)
      || !['agent', 'model', 'kind'].every((key) => typeof route[key] === 'string' && route[key].trim())
      || !['codex', 'claude-code', 'pi', 'acp'].includes(route.agent) || !['界面', '逻辑', '混合', '视频'].includes(route.kind)
      || !Number.isSafeInteger(route.route_index) || route.route_index < 0
      || Object.keys(route).some((key) => !['agent', 'model', 'kind', 'route_index'].includes(key))) {
      reject('dispatch route 要含 agent、model、kind 和非负整数 route_index');
    }
  }
  if (type === 'self_check' && !validSelfCheck(text)) {
    reject('自查须按 self-check.md 写四行：类别|文件:行号|具体结论');
  }
  if (['self_check', 'prereview', 'verdict_pass'].includes(type)) {
    const { targetRepo, reader, external } = downstreamTarget(gh, ref, pullReader);
    const current = () => reader(['api', `repos/${targetRepo}/pulls/${pr}`])?.head?.sha;
    if (current() !== head) reject('PR head 已变，请对当前提交重做');
    if (type !== 'self_check' || external) {
      const ci = ciAllVerdict(checks, targetRepo, pr);
      if (!ci.ok) reject(`CI 未通过，不登记审查或 e2e：${ci.detail}`);
      if (current() !== head) reject('检查期间 PR head 已变，请重新派审查和 e2e');
    }
  }
  const login = ghAuthors(gh);
  const { events } = parseEvents(readComments(gh, commentsPath(ref)), login);
  const publicRepo = isPublicRepo(repo, gh);
  const isAck = type === 'upstream_ack';
  if (doneHead !== null && (!isAck || !SHA_RE.test(doneHead) || !Number.isSafeInteger(pr) || pr < 1)) {
    reject('完工须用 upstream_ack --pr 下游号 --done-head 实测提交');
  }
  const assignment = events.findLast(e => sameRef(e.ref, ref) && ['dispatch','withdraw'].includes(e.type));
  if (type === 'upstream_review' && assignment?.drafts && text === '不用改') reject('新草稿复判须写明不用改的依据');
  if (isAck && (assignment || doneHead) && (assignment?.type !== 'dispatch' ||
      !sameChildSessionValue(assignment.session, session))) reject('须由当前原执行会话签收');
  const wireSession = isAck || type === 'upstream_retry' ? null : session && ['dispatch', 'archived', 'withdraw'].includes(type)
    ? encodeChildSession({ ref, session, publicRepo, existingEvents: events, eventType: type })
    : session;
  const decision = ['upstream_retry', 'upstream_ack'].includes(type)
    ? events.findLast(e => sameRef(e.ref, ref) && e.type === 'upstream_review' && e.head === head) : null;
  // 签收和重试沿用复判记录里的仓名写法，换大小写重放得到同一 id，读端也按同一 ref 归档。
  if (decision) ref = decision.ref;
  let id = toEventId({ type, ref, head, ...waiting, session: wireSession, note: text, resolves, doneHead, pr });
  if (type === 'blocked') {
    // 同一说明在答复后才算新一轮。重试沿用当前轮的编号，不重置提醒时间。
    const answered = new Set(events.filter(e => e.ref === ref && e.type === 'ask_lead' && e.resolves).map(e => e.resolves));
    while (answered.delete(id)) id = sha256('blocked:after:' + id).slice(0, 16);
  }
  let completion;
  if (type === 'upstream_retry' || type === 'upstream_ack') {
    const delivery = reviewDelivery(events, decision);
    if (!decision || !SHA_RE.test(head ?? '') || decision.head !== head ||
        !/^[a-f0-9]{16}$/.test(text ?? '') || (delivery.id !== text && !events.some(e => e.id === id))) {
      reject('请用 --head 最新复判指纹 --note 最近一次通知事件 id');
    }
    if (assignment && events.indexOf(assignment) > events.indexOf(decision)) reject('派发已变更，须重新复判');
    if (doneHead) {
      if (!delivery.received || delivery.id !== text || !assignment?.id) reject('先签收当前通知再登记完工');
      if (decision.note.startsWith('要改：') && (decision.pr !== pr || decision.downstream === doneHead)) reject('要求修改后须提交新版本');
      const { targetRepo, reader } = downstreamTarget(gh, ref, pullReader);
      const pull = () => reader(['api', `repos/${targetRepo}/pulls/${pr}`]);
      const target = pull();
      const branch = target?.head?.ref;
      const base = target?.base?.sha;
      if (!branch || !SHA_RE.test(base ?? '') || target.state !== 'open' || target.head.sha !== doneHead ||
          !target.body?.split(/\r?\n/).some(line => sameRef(line.trim(), '任务 issue：'+ref))) reject('无法绑定当前下游 PR');
      const sync = reader(['api', `repos/${targetRepo}/compare/${base}...${doneHead}`]);
      if (!['ahead','identical'].includes(sync?.status) || sync.behind_by !== 0) reject('尚未同步目标分支');
      const ci = ciAllVerdict(checks, targetRepo, pr);
      if (!ci.ok) reject('复测未通过：'+ci.detail);
      const after = pull();
      if (after.head?.sha !== doneHead || after.head.ref !== branch || after.base?.sha !== base ||
          after.base.ref !== target.base.ref || after.state !== 'open') reject('复测期间版本变化');
      completion = {
        done_head: doneHead, pr_repo: targetRepo, owner: assignment.id, branch, base: target.base.ref,
        tested_base: base, checks: ci.detail,
      };
    }
    if (type === 'upstream_retry' && delivery.received && delivery.id === text) reject('执行会话已收到复判');
  }
  const target = resolves && events.find(e => e.ref === ref && e.id === resolves && !e.resolves);
  if (resolves && !['ask_lead', 'blocked'].includes(target?.type)) {
    reject(`${ref} 没有可答复的请示或卡住 ${resolves}`);
  }
  if (target?.type === 'blocked' && events.some(e => e.ref === ref && e.type === 'ask_lead' && e.resolves === resolves)) {
    reject(`${ref} 卡住 ${resolves} 已答复`);
  }
  // 通过可在同一版本被要求修改后重发。只看最近一次通过，避免一次要改放行多次重试。
  const dup = type === 'verdict_pass' ? events.findLast(e => e.id === id) : events.find(e => e.id === id);
  const withdrawn = dup && type === 'dispatch' && events.some(e =>
    e.type === 'withdraw' && (e.comment_id ?? 0) > (dup.comment_id ?? 0));
  const revised = dup && type === 'verdict_pass' && events.some(e =>
    e.type === 'verdict_revise' && sameRef(e.ref, ref) && e.head === head &&
    (e.comment_id ?? 0) > (dup.comment_id ?? 0));
  if (dup && !withdrawn && !revised) {
    return { ok: true, duplicate: true, ref, type, id, comment_url: dup.url ?? null };
  }
  const classified = type === 'blocked' && ['tech', 'need-user'].includes(blocker);
  if (type === 'blocked' && blocker != null && !classified) {
    console.warn('--blocker 仅支持 tech 或 need-user，本次按未注明记录');
  }
  const payload = { type, ...waiting, ...(classified ? { blocker } : {}), ref, pr, head, ...(drafts ? { drafts } : {}), ...completion, ...(downstream ? {downstream} : {}), session: wireSession, at: now, id, ...(text ? { note: text } : {}), ...(route ? { route } : {}), ...(resolves ? { resolves } : {}) };
  const headline = toHeadline({ type, ref, pr, head, session: wireSession, title, note: text, resolves, resolvedType: target?.type, at: now, doneHead });
  const middle = text && !['withdraw'].includes(type) ? `\n\n${text}` : '';
  const body = `${headline}${middle}\n\n<!-- approve-exec:event v1 ${JSON.stringify(payload)} -->`;
  if (publicRepo && ['waiting', 'dispatch', 'archived', 'withdraw', 'self_check', 'upstream_review', 'upstream_ack', 'upstream_retry'].includes(type)) {
    assertNoSensitiveIds(body, `公开仓 ${type} 事件评论`);
  }
  const posted = gh(['api', '-X', 'POST', commentsPath(ref), '-f', `body=${body}`]);
  return { ok: true, duplicate: false, ref, type, id, comment_url: posted?.html_url ?? null };
}

export function list({ gh, itemRef }) {
  const { ref } = parseIssueRef(itemRef);
  const { events, skipped } = parseEvents(readComments(gh, commentsPath(ref)), ghAuthors(gh));
  return { ok: true, ref, events, skipped };
}

// cli

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const [cmd] = args._;
  const str = (k) => (typeof args[k] === 'string' ? args[k] : null);
  try {
    const fixture = str('gh-fixture');
    const gh = ghRunner(fixture, { owner: str('owner') ?? undefined });
    let out;
    if (cmd === 'emit') {
      const issueOwner = parseIssueRef(args.item).repo.split('/')[0];
      const pullReader = ghRunner(fixture, { owner: issueOwner, externalPullReads: true });
      out = emit({ gh, pullReader, checks: ghChecksRunner(fixture, issueOwner), type: str('type'), blocker: args.blocker, external: args.external === undefined ? null : JSON.parse(str('external')) ?? false, what: str('what'), until: str('until'), evidence: str('evidence'), itemRef: args.item, pr: args.pr === undefined ? null : Number(args.pr), head: str('head'), session: str('session'), title: str('title'), note: str('note'), resolves: str('resolves'), doneHead: str('done-head'), now: str('now') ?? nowIso() });
    } else if (cmd === 'list') out = list({ gh, itemRef: args.item });
    else reject(`子命令只能是 emit / list（当前：${cmd ?? '空'}）`);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[REJECT] ${err.message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
