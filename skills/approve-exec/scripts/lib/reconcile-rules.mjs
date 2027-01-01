// @ts-check
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
// reconcile-rules.mjs — 对账器的判定规则（PraiseZhu/approve-exec#103）：事实进，阶段和到期动作出。
// 不读 GitHub、不读时钟、不写任何东西。判停滞只看提交、检查、标签、review 这些 GitHub 上的事实，
// 不看「多久没有评论」（旧续跑脚本按台账写入时间判停滞，误报过 3 次）。
import { EVENT_MARK_RE, parseEvents } from '../event.mjs';
import { CHARTER_MARK_RE, baseAllowed, selectCharter, toCharter } from '../charter.mjs';
import { videoHeader } from './exec-kind.mjs';
import { authorAllowed } from './github.mjs';
import {
  containsSensitiveId,
  deviceAliasForId,
  deviceIdForAlias,
  extractChildDeviceAlias,
  isChildSessionRef,
  isKnownPublicRepo,
  isLocalSlotRef,
  isRawAddress,
  parseChildSessionRef,
  parseLeadSessionRef,
  resolveChildSession,
  splitRawAddress,
} from './session-ref.mjs';

// 每个等待阶段的期限（分钟）、在等谁和到期负责方（lead / owner）。改期限只改这张表。
export const DEADLINES = Object.freeze({
  not_started: { minutes: 15, waiting_on: 'lead', target: 'lead' },
  awaiting_lead: { minutes: 15, waiting_on: 'lead', target: 'lead' },
  awaiting_verdict: { minutes: 15, waiting_on: 'lead', target: 'lead' },
  accepted_draft: { minutes: 30, waiting_on: 'owner', target: 'owner' },
  in_review: { minutes: 120, waiting_on: 'reviewer', target: 'lead' },
  merge_ready: { minutes: 10, waiting_on: 'lead', target: 'lead' },
  merge_queued: { minutes: 30, waiting_on: 'partner', target: 'lead' },
  in_dev: { minutes: 360, waiting_on: 'owner', target: 'owner' },
  in_dev_idle: { minutes: 30, waiting_on: 'owner', target: 'owner' },
  revising: { minutes: 360, waiting_on: 'owner', target: 'owner' },
  root_handoff: { minutes: 30, waiting_on: 'lead', target: 'lead' },
});
export const STAGES = ['not_started', 'in_dev', 'awaiting_verdict', 'revising', 'accepted_draft', 'in_review', 'merge_ready', 'merged', 'closed'];
export const TERMINAL_STAGES = Object.freeze(['merged', 'closed']);
export const ROOT_STAGES = Object.freeze(['root_handoff']);
export const ACTIONS = ['wake_lead', 'wake_owner', 'recheck', 'request_merge'];
export const HANDOFF_PREFIX = '[批准执行] 交接验收';
export const BUILD_ACCEPT_PREFIX = '[BUILD] 总 issue 验收';
const BUILD_ACCEPT_SETTLED_RE = /^\[BUILD\] 总 issue 验收(?:\s*·\s*第\s*\d+\s*次)?[：:]\s*(通过|待人工手测|待上线后核)$/;

/** 校验所有非终态子阶段和总 issue 收尾阶段都配置了正期限与负责人（lead 或 owner）。 */
export function findUncoveredStages(
  stages = STAGES,
  deadlines = DEADLINES,
  { terminal = TERMINAL_STAGES, rootStages = ROOT_STAGES } = {},
) {
  const terminalSet = new Set(terminal);
  const required = [...stages.filter((stage) => !terminalSet.has(stage)), ...rootStages];
  const missing = [];
  for (const stage of required) {
    const rule = deadlines?.[stage];
    if (!rule || !Number.isFinite(rule.minutes) || rule.minutes <= 0 || !['lead', 'owner'].includes(rule.target)) {
      missing.push(stage);
    }
  }
  return missing;
}
export const MERGE_READY_LABEL = 'review:merge-ready';
export const MIVO_REPO = 'xindong/mivo-canvas-plugin';
export const MIVO_NEW_REPO = 'xindong/cindy-mivo-plugin';
export const MIVO_REPOS = new Set([MIVO_REPO, MIVO_NEW_REPO]);
export const mergeReadyLabelForRepo = (repo) => String(repo ?? '').toLowerCase() === MIVO_NEW_REPO
  ? 'mivo-review:merge-ready' : MERGE_READY_LABEL;
// 这些仓不在运行章程自动合并范围内，仍须用户当次明确授权。
export const MERGE_EXCLUDED_REPOS = new Set(['makecindy/cindy', 'xindong/mivo-canvas', 'xindong/xdmaker']);
// 上游主干强制要求审查讨论全部标为已解决才能合入的仓库（#1066）。
export const UPSTREAM_THREAD_RESOLUTION_REPOS = new Set(['makecindy/cindy']);
export const requiresReviewThreadResolution = (repo) => UPSTREAM_THREAD_RESOLUTION_REPOS.has(String(repo ?? '').toLowerCase());
// 兼容 build-accept 的只读验收报告；新的对账与阀门不再调用这条 BUILD 路径。
export const BUILD_PREMERGE_EXCLUDED_REPOS = MERGE_EXCLUDED_REPOS;
export const mergeRoute = (repo) => {
  const name = String(repo ?? '').toLowerCase();
  if (MIVO_REPOS.has(name)) return 'partner';
  if (MERGE_EXCLUDED_REPOS.has(name)) return null;
  return name.startsWith('praisezhu/') || name.startsWith('xindong/') ? 'self' : null;
};
export const isBuildPreMergeNonMivoRepo = (repo) => {
  const name = String(repo ?? '').toLowerCase();
  return name.startsWith('xindong/') && !MIVO_REPOS.has(name) && !MERGE_EXCLUDED_REPOS.has(name);
};
export const NOTE_MARK_RE = /<!-- approve-exec:note v1 (\{.*?\}) -->/s;
export const REMIND_MARK_RE = /<!-- approve-exec:remind v1 (\{.*?\}) -->/s;
export const REMIND_DONE_MARK_RE = /<!-- approve-exec:reminddone v1 (\{.*?\}) -->/s;
export const NOTE_SUMMARY_MAX = 240;
const NOTE_HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const NOTE_HTML_STRAY_RE = /<!--|-->/g;
const NOTE_HEADER_RE = /^批准执行笔记：[^\n]*(?:\n|$)/;
const REMIND_HEADER_RE = /^批准执行提醒：[^\n]*(?:\n|$)/;
const NOTE_RAW_ADDRESS_RE = /[0-9a-f]{64}::[\w-]+/gi;
const NOTE_HEX64_RE = /[0-9a-f]{64,}/gi;
const NOTE_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const HOLD_PREFIX = '暂缓转正式：';
const MIVO_AUTO_BASE_RE = /^(?:main|integration\/[^/]+)$/;
function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
const MIVO_NO_ORDER_BASE = ['praise-qa[bot]'];
function getMivoNoOrderAuthors() {
  const out = new Set(MIVO_NO_ORDER_BASE);
  const people = loadLocalValues().people ?? {};
  if (Array.isArray(people.mivo_no_order_authors)) {
    for (const a of people.mivo_no_order_authors) if (typeof a === 'string' && a.trim()) out.add(a.trim());
  }
  for (const alias of ['maintainer-c', 'maintainer-f', 'maintainer-g']) {
    const real = people[alias];
    if (typeof real === 'string' && real.trim()) out.add(real.trim());
  }
  for (const a of (process.env.MIVO_NO_ORDER_AUTHORS ?? '').split(',')) if (a.trim()) out.add(a.trim());
  return out;
}
const MERGE_ORDER_LINE_RE = /^\s*(?:[-*]\s*)?合并顺序\s*[：:]\s*(.*?)\s*$/;
const MERGE_ORDER_REF_RE = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/g;
const MERGE_ORDER_NONE_RE = /^(无|无依赖|none)(?:[\s，,。.（(].*)?$/i;

/** PR 正文是否带有一行合法的「合并顺序：」声明（与 praise-merge/src/merge-order.mjs 口径一致）。 */
export function hasValidMergeOrder(body, repo, number) {
  const clean = String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const lines = clean.split(/\r?\n/).map((line) => line.match(MERGE_ORDER_LINE_RE)).filter(Boolean);
  if (lines.length !== 1) return false;
  const value = lines[0][1];
  const refs = [...value.matchAll(MERGE_ORDER_REF_RE)]
    .map((m) => `${(m[1] ?? repo).toLowerCase()}#${Number(m[2])}`);
  if (refs.length === 0) return MERGE_ORDER_NONE_RE.test(value);
  return !refs.includes(`${repo.toLowerCase()}#${number}`);
}

/** 判断 Mivo PR 的作者、目标分支和正文是否符合合并伙伴的自动接单条件。 */
export function isMivoAutoQueued({ repo, number, base, body, author = null }) {
  if (mergeRoute(repo) !== 'partner') return false;
  const login = String(author ?? '');
  if (repo.toLowerCase() === MIVO_NEW_REPO) {
    return login.toLowerCase() === 'praisezhu' && base === 'main' && hasValidMergeOrder(body, repo, number);
  }
  if (!MIVO_AUTO_BASE_RE.test(String(base ?? ''))) return false;
  if (getMivoNoOrderAuthors().has(login)) return true;
  if (login && login.toLowerCase() !== 'praisezhu') return false;
  return hasValidMergeOrder(body, repo, number);
}

/** 当前开着 PR（且代码版本匹配）最近一次已交合并请求事件。 */
export function currentMergeRequest(child, pr) {
  if (!pr || pr.merged || pr.draft || pr.closed_unmerged) return null;
  const req = (child.events ?? []).filter((e) => e.type === 'merge_requested' && e.pr === pr.number).at(-1) ?? null;
  if (!req) return null;
  if (pr.head && req.head !== pr.head) return null;
  return req;
}

const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const minutesBetween = (from, to) => Math.floor((ms(to) - ms(from)) / 60000);
const latest = (...isos) => isos.filter(Boolean).sort((a, b) => ms(a) - ms(b)).at(-1) ?? null;
const selfCheckNote = (note) => {
  const text = String(note ?? '');
  return /(?:审查\s*[:：]?\s*(?:通过|放行)|review\s*:?\s*(?:pass|passed|success))/i.test(text)
    && /(?:e2e\s*[:：]?\s*(?:通过|pass(?:ed)?|success)|e2e通过)/i.test(text)
    && !/(?:审查|review)[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)|e2e[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)/i.test(text);
};

// helpers

/** 改版前手写的评论首行 → 事件（legacy: true）。带 v3 标记的评论不走这里。 */
export function toLegacyEvent(comment, ref, options = {}) {
  const body = String(comment.body ?? '');
  if (EVENT_MARK_RE.test(body)) return null;
  const first = body.split('\n')[0];
  const head = /head ([0-9a-f]{40})/.exec(first)?.[1] ?? null;
  const pr = Number(/PR #(\d+)/.exec(first)?.[1]) || null;
  const base = { ref, pr, head, at: comment.created_at ?? null, legacy: true, comment_id: comment.id ?? null };
  const d = /^批准执行派发：\S+ (\S+#\d+) → (?:会话 ((?:local:[a-z0-9._-]+@)?[\w-]+)|(?:local:([a-z0-9._-]+)@)?本地会话 #([1-9]\d*))/i.exec(first);
  if (d && d[1] === ref) {
    const rawSession = d[2] ?? (d[3] ? `local:${d[3].toLowerCase()}@local:${d[4]}` : `local:${d[4]}`);
    const ev = { ...base, type: 'dispatch', session: resolveChildSession(ref, rawSession, options) };
    if (isChildSessionRef(rawSession)) Object.defineProperty(ev, 'raw_session', { value: rawSession, enumerable: false });
    return ev;
  }
  if (/^批准执行撤回：/.test(first)) return { ...base, type: 'withdraw' };
  const a = /^批准执行归档：\S+ (\S+#\d+) (?:会话 ((?:local:[a-z0-9._-]+@)?[\w-]+)|(?:local:([a-z0-9._-]+)@)?本地会话 #([1-9]\d*))/i.exec(first);
  if (a && a[1] === ref) {
    const rawSession = a[2] ?? (a[3] ? `local:${a[3].toLowerCase()}@local:${a[4]}` : `local:${a[4]}`);
    const ev = { ...base, type: 'archived', session: resolveChildSession(ref, rawSession, options) };
    if (isChildSessionRef(rawSession)) Object.defineProperty(ev, 'raw_session', { value: rawSession, enumerable: false });
    return ev;
  }
  if (/^批准执行归档：/.test(first)) return { ...base, type: 'archived' };
  if (/^批准执行验收：通过/.test(first) || /^批准执行通过 /.test(first)) return { ...base, type: 'verdict_pass' };
  if (/^批准执行验收：要改/.test(first) || /^批准执行要改 /.test(first)) return { ...base, type: 'verdict_revise' };
  return null;
}

/** 子 issue 的评论 → 按时间排好的事件（v3 标记优先，认不到再认旧手写首行）。只认 login 本人发的。 */
export function selectChildEvents(comments, ref, login, options = {}) {
  const own = (Array.isArray(comments) ? comments : []).filter((c) => authorAllowed(c.user, login));
  // 评论都来自同一 issue；GitHub 仓名不区分大小写，ref 按小写比较。
  const key = String(ref ?? '').toLowerCase();
  const marked = parseEvents(own, login, options).events.filter((e) => String(e.ref ?? '').toLowerCase() === key);
  const legacy = own.map((c) => toLegacyEvent(c, ref, options)).filter(Boolean);
  return [...marked, ...legacy].sort((a, b) => (ms(a.at) - ms(b.at)) || ((a.comment_id ?? 0) - (b.comment_id ?? 0)));
}

/** 总 issue 的评论 → 最新一条合法章程的创建时间。没有返回 null。 */
export function selectCharterAt(comments, login) {
  let latestAt = null;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    if (!authorAllowed(c.user, login)) continue;
    const m = CHARTER_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    try {
      toCharter(JSON.parse(m[1]));
      latestAt = c.created_at ?? latestAt;
    } catch { /* 坏掉的章程评论不采信 */ }
  }
  return latestAt;
}

/** 总 issue 的评论 → 最新一条「[批准执行] 交接验收」开头评论的时间。没有返回 null。 */
export function selectHandoffAt(comments, login) {
  const hits = [];
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!authorAllowed(c.user, login)) continue;
    if (String(c.body ?? '').trimStart().startsWith(HANDOFF_PREFIX) && c.created_at) hits.push(c.created_at);
  }
  return latest(...hits);
}

function selectLatestBuildAccept(comments, login) {
  let chosen = null;
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!authorAllowed(c.user, login)) continue;
    const trimmed = String(c.body ?? '').trimStart();
    if (!trimmed.startsWith(BUILD_ACCEPT_PREFIX) || !c.created_at) continue;
    const t = ms(c.created_at);
    if (!Number.isFinite(t)) continue;
    if (!chosen || t > chosen.ms || (t === chosen.ms && (c.id ?? 0) >= chosen.id)) {
      const firstLine = trimmed.split(/\r?\n/)[0].trim();
      chosen = {
        at: c.created_at,
        ms: t,
        id: c.id ?? 0,
        settled: BUILD_ACCEPT_SETTLED_RE.test(firstLine),
      };
    }
  }
  return chosen;
}

/** 总 issue 的评论 → 最新一条「[BUILD] 总 issue 验收」开头评论的时间。没有返回 null。 */
export function selectBuildAcceptAt(comments, login) {
  return selectLatestBuildAccept(comments, login)?.at ?? null;
}

/** 清洗笔记正文：去标题与 HTML 注释、脱敏敏感 ID、折叠为空格单行并按上限截断。 */
export function summarizeNoteText(raw, { stripHeader = false, maxLength = NOTE_SUMMARY_MAX, headerRe = NOTE_HEADER_RE } = {}) {
  let body = String(raw ?? '').replace(/\r\n?/g, '\n');
  body = body.replace(NOTE_HTML_COMMENT_RE, '').replace(NOTE_HTML_STRAY_RE, '');
  if (stripHeader) {
    body = body.replace(/^\s+/, '').replace(headerRe, '');
  }
  body = body
    .replace(NOTE_RAW_ADDRESS_RE, '[已脱敏]')
    .replace(NOTE_HEX64_RE, '[已脱敏]')
    .replace(NOTE_UUID_RE, '[已脱敏]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!body) return { text: '', truncated: false };
  const chars = [...body];
  if (chars.length <= maxLength) return { text: body, truncated: false };
  const sliceLen = Math.max(1, maxLength - 1);
  const head = chars.slice(0, sliceLen).join('').trimEnd();
  return { text: `${head}…`, truncated: true };
}

/** 总 issue 的评论 → 运行笔记。 */
export function selectNotes(comments, login) {
  const notes = [];
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!authorAllowed(c.user, login)) continue;
    const m = NOTE_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    try {
      const n = JSON.parse(m[1]);
      if (typeof n.from === 'string') {
        const { text, truncated } = summarizeNoteText(c.body, { stripHeader: true });
        notes.push({
          from: n.from,
          kind: n.kind ?? 'pitfall',
          broadcast: n.broadcast === true,
          at: n.at ?? c.created_at ?? null,
          id: c.id ?? null,
          text,
          truncated,
        });
      }
    } catch { /* 坏标记不采信 */ }
  }
  return notes;
}

/** 总 issue 的评论 → 到点提醒列表（含已做标记聚合）。 */
export function selectReminders(comments, login) {
  const list = Array.isArray(comments) ? comments : [];
  const doneIds = new Set();
  for (const c of list) {
    if (!authorAllowed(c.user, login)) continue;
    const dm = REMIND_DONE_MARK_RE.exec(String(c.body ?? ''));
    if (!dm) continue;
    try {
      const d = JSON.parse(dm[1]);
      const id = Number(d?.id);
      if (Number.isSafeInteger(id) && id > 0) doneIds.add(id);
    } catch { /* 坏标记不采信 */ }
  }
  const reminders = [];
  for (const c of list) {
    if (!authorAllowed(c.user, login)) continue;
    const m = REMIND_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      if (typeof r?.at !== 'string' || !Number.isFinite(ms(r.at))) continue;
      const commentId = c.id ?? null;
      const done = commentId !== null && doneIds.has(Number(commentId));
      const { text, truncated } = summarizeNoteText(c.body, { stripHeader: true, headerRe: REMIND_HEADER_RE });
      reminders.push({
        id: commentId,
        from: typeof r.from === 'string' ? r.from : null,
        at: r.at,
        created_at: r.created_at ?? c.created_at ?? null,
        text,
        truncated,
        done,
      });
    } catch { /* 坏标记不采信 */ }
  }
  return reminders;
}

/** 录下来的 PR 在某个时间点的样子。at 之前还没建的 PR 返回 null。 */
export function toPrAt(pr, at, { atCapture = false } = {}) {
  if (!pr || ms(pr.created_at) > ms(at)) return null;
  const before = (list) => (list ?? []).filter((e) => ms(e.at) <= ms(at));
  const events = before(pr.events);
  const commits = before(pr.commits);
  const readyEvents = events.filter((e) => e.event === 'ready_for_review' || e.event === 'convert_to_draft');
  const lastReady = readyEvents.at(-1);
  const everReady = (pr.events ?? []).some((e) => e.event === 'ready_for_review');
  // 时间线里没有任何转正式事件：PR 要么一直是 Draft，要么建出来就是正式的，按当前状态算。
  const draft = lastReady ? lastReady.event === 'convert_to_draft' : (everReady ? true : pr.draft === true);
  const mergeReadyLabel = mergeReadyLabelForRepo(pr.repo);
  const labelEvents = events.filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label === mergeReadyLabel);
  const lastLabel = labelEvents.at(-1);
  const isNewMivo = String(pr.repo ?? '').toLowerCase() === MIVO_NEW_REPO;
  const head = (atCapture ? pr.head_sha : commits.at(-1)?.sha) ?? pr.head_sha ?? null;
  const approval = pr.merge_ready;
  let labelAt = lastLabel?.event === 'labeled' ? lastLabel.at : null;
  if (isNewMivo) {
    // 录制时的放行只覆盖当时核实的 head。
    labelAt = head && head === pr.head_sha && ms(approval?.at) <= ms(at) ? approval.at : null;
  }
  const merged = Boolean(pr.merged_at) && ms(pr.merged_at) <= ms(at);
  return {
    ...(pr.repo ? { repo: pr.repo } : {}),
    number: pr.number,
    base: pr.base ?? null,
    draft: merged ? false : atCapture ? pr.draft === true : draft,
    ...(pr.change ? {change:pr.change,changed_at:pr.changed_at} : {}),
    ...(pr.merge_sha ? {merge_sha:pr.merge_sha} : {}),
    ...(pr.draft_green !== undefined ? {draft_green:pr.draft_green} : {}),
    merged,
    merged_at: merged ? pr.merged_at : null,
    closed_unmerged: !merged && Boolean(pr.closed_at) && ms(pr.closed_at) <= ms(at),
    head,
    ready_at: lastReady?.event === 'ready_for_review' ? lastReady.at : null,
    label_at: labelAt,
    ...(isNewMivo && labelAt ? { auto_queued: pr.matches_auto_queue === true } : {}),
    ...(isNewMivo && approval?.reason ? { merge_ready_label_reason: approval.reason } : {}),
    first_label_at: labelEvents.find((e) => e.event === 'labeled')?.at ?? null,
    commits: commits.map((c) => ({ sha: c.sha, at: c.at })),
    reviews: before(pr.reviews).map((r) => ({ at: r.at, user: r.user ?? null })),
    review_since: pr.review_since ?? null,
    conflict_since: pr.conflict_since ?? null,
    pending_checks: pr.pending_checks === true,
    failed_checks: pr.failed_checks === true && (!pr.last_check_completed_at || ms(pr.last_check_completed_at) <= ms(at)),
    last_check_completed_at: pr.last_check_completed_at && ms(pr.last_check_completed_at) <= ms(at) ? pr.last_check_completed_at : null,
    ...(pr.unresolved_review_threads === null
      || (Number.isInteger(pr.unresolved_review_threads) && pr.unresolved_review_threads >= 0)
      ? { unresolved_review_threads: pr.unresolved_review_threads } : {}),
  };
}

/** 回放数据（replay-capture.mjs 的输出）→ 某个时间点的事实。只用 at 之前的评论、事件、提交。 */
/**
 * @param {object} data
 * @param {number} at
 * @param {{charter?: object, childOptions?: object}} [options]
 */
export function toFacts(data, at, { charter, childOptions } = {}) {
  const login = data.login ? new Set([String(data.login).toLowerCase(), 'praisebuild[bot]']) : null;
  // 回放数据里评论的 user 是登录名字符串，这里还原成 GitHub 评论的形状，后面的解析函数两边通用。
  const upTo = (comments) => (comments ?? []).filter((c) => ms(c.created_at) <= ms(at)).map((c) => (typeof c.user === 'string' || c.user === null ? { ...c, user: { login: c.user } } : c));
  const standaloneRaw = !data.root?.comments?.length
    && data.children?.length === 1
    && Boolean(data.root?.ref)
    && data.children[0].ref?.toLowerCase() === data.root.ref.toLowerCase();
  const rootComments = upTo(standaloneRaw ? data.children[0].comments : data.root?.comments);
  const resolvedCharter = charter === undefined ? selectCharter(rootComments, login) : charter;
  const leadRaw = resolvedCharter?.lead_session;
  const remoteDeviceAlias = parseLeadSessionRef(leadRaw)?.deviceAlias
    ?? (isRawAddress(leadRaw) ? deviceAliasForId(leadRaw.split('::')[0]) : null);
  const childOpts = { ...(remoteDeviceAlias ? { resolveRemote: true, remoteDeviceAlias } : {}), ...childOptions };
  const children = (data.children ?? []).map((child) => {
    const closed = Boolean(child.closed_at) && ms(child.closed_at) <= ms(at);
    const prs = (data.prs ?? []).filter((p) => p.task_ref === child.ref)
      .map((p) => toPrAt(p, at, { atCapture: at === data.captured_at })).filter(Boolean);
    // 一个子 issue 应该只有一个 PR；多个时取没被关掉的最新一个。
    // 关掉没合的 PR 不算数（标签可能还留着）：只剩这种 PR 时当成没有 PR，阶段由事件决定。
    const comments = upTo(child.comments);
    const events = selectChildEvents(comments, child.ref, login, childOpts);
    const assigned = events.filter(e => ['dispatch', 'withdraw'].includes(e.type)).at(-1);
    if (assigned?.type === 'dispatch' && videoHeader(child.body ?? '')) {
      for (const c of comments.filter(c => c.id > assigned.comment_id && authorAllowed(c.user, login))
        .sort((a, b) => a.id - b.id)) {
        const marker = String(c.body ?? '').trim();
        if (['视频等待确认', '视频恢复制作'].includes(marker)) {
          events.push({ type: marker === '视频等待确认' ? 'video_wait' : 'video_resume', at: c.created_at, comment_id: c.id });
        }
      }
      events.sort((a, b) => a.comment_id - b.comment_id);
    }
    const pr = prs.filter((p) => !p.closed_unmerged).at(-1) ?? null;
    return {
      ref: child.ref,
      closed,
      closed_at: closed ? child.closed_at : null,
      ...(child.pr_problem ? {pr_problem:child.pr_problem} : {}),
      ...(child.state_reason !== undefined ? { state_reason: child.state_reason } : {}),
      events,
      pr,
      ...(child.deps !== undefined ? { deps: child.deps } : {}),
      ...(child.ui_confirm !== undefined ? { ui_confirm: child.ui_confirm } : {}),
      ...(child.ui_confirmed_at !== undefined ? { ui_confirmed_at: child.ui_confirmed_at } : {}),
    };
  });
  const selfChild = children.find((c) => data.root?.ref && c.ref?.toLowerCase() === data.root.ref.toLowerCase()) ?? null;
  const rootClosedAt = data.root?.closed_at
    ? (ms(data.root.closed_at) <= ms(at) ? data.root.closed_at : null)
    : (selfChild?.closed ? selfChild.closed_at : null);
  const rootClosed = Boolean(
    data.root?.closed_at ? ms(data.root.closed_at) <= ms(at) : (data.root?.state === 'closed' || selfChild?.closed),
  );
  const rootStateReason = data.root?.state_reason ?? selfChild?.state_reason ?? null;
  const charterAt = selectCharterAt(rootComments, login);
  const buildAccept = selectLatestBuildAccept(rootComments, login);
  const latestWorkEventAt = selfChild
    ? latest(
      ...(selfChild.events ?? [])
        .filter((e) => ['dispatch', 'prereview', 'ready', 'ready_for_verdict'].includes(e.type))
        .map((e) => e.at),
    )
    : null;
  const selfMergedAt = selfChild?.pr?.merged ? selfChild.pr.merged_at : null;
  const workStartAt = latest(charterAt, latestWorkEventAt, selfMergedAt);
  const buildAcceptSettled = Boolean(
    buildAccept?.settled && (!workStartAt || ms(buildAccept.at) >= ms(workStartAt)),
  );
  const repoPublic = data.repo_public === true || data.root?.private === false;
  return {
    root: data.root?.ref ?? null,
    root_closed: rootClosed,
    ...(rootClosedAt ? { root_closed_at: rootClosedAt } : {}),
    ...(rootStateReason ? { root_state_reason: rootStateReason } : {}),
    at,
    charter: resolvedCharter,
    charter_at: charterAt,
    root_waiting: selectChildEvents(rootComments, data.root?.ref, login, childOpts).findLast(e => e.type === 'waiting'),
    handoff_at: selectHandoffAt(rootComments, login),
    build_accept_at: buildAccept?.at ?? null,
    ...(buildAcceptSettled ? { build_accept_settled: true } : {}),
    children,
    notes: selectNotes(rootComments, login),
    reminders: selectReminders(rootComments, login),
    ...(repoPublic ? { repo_public: true } : {}),
  };
}

// stage

/** 一个子 issue 现在处在哪个阶段、从什么时候开始、在等谁。 */
export function selectStage(child, root = null, charter = null) {
  const { events = [] } = child;
  const pr = child.pr?.closed_unmerged ? null : (child.pr ?? null);
  const of = (...types) => events.filter((e) => types.includes(e.type));
  const dispatch = of('dispatch', 'withdraw').at(-1);
  const verdict = of('verdict_pass', 'verdict_revise').at(-1) ?? null;
  const pass = verdict?.type === 'verdict_pass' ? verdict : null;
  const directSession = charter?.mode === 'direct' && charter.lead_session
    ? String(charter.lead_session).split('::').at(-1)
    : null;
  const latestDispatch = of('dispatch').at(-1) ?? null;
  const session = latestDispatch?.session ?? directSession;
  const rawDispatchSession = latestDispatch?.raw_session ?? latestDispatch?.session ?? null;
  const parsedDevice = isRawAddress(session) ? splitRawAddress(session).deviceId : null;
  const deviceAlias = extractChildDeviceAlias(rawDispatchSession) ?? (parsedDevice ? deviceAliasForId(parsedDevice) : null);
  const device = parsedDevice ?? (deviceAlias ? deviceIdForAlias(deviceAlias) : null);
  const base = { verdict, pass, session, ...(device ? { device } : {}), ...(deviceAlias ? { device_alias: deviceAlias } : {}) };
  if (child.closed) return { ...base, stage: 'closed', since: child.closed_at };
  if (pr?.merged) return { ...base, stage: 'merged', since: pr.merged_at };
  if (pr && !pr.draft) {
    const repo = child.pr?.repo ?? child.ref.split('#')[0];
    const route = mergeRoute(repo);
    const isSubIssue = Boolean(root && root.toLowerCase() !== child.ref.toLowerCase());
    const direct = charter?.mode === 'direct' && !isSubIssue;
    const latestSelfCheck = direct ? of('prereview').filter((event) => event.head).at(-1) : null;
    const selfCheck = latestSelfCheck && selfCheckNote(latestSelfCheck.note) ? latestSelfCheck : null;
    if (direct && selfCheck?.pr === pr.number && selfCheck.head === pr.head
      && (route !== 'partner' || pr.label_at)) {
      return { ...base, stage: 'merge_ready', since: latest(pr.ready_at, selfCheck.at) };
    }
    if (direct) return { ...base, stage: 'in_review', since: latest(pr.ready_at, pr.commits[0]?.at) };
    if (route === 'self' && isSubIssue && pass?.pr === pr.number) {
      return { ...base, stage: 'merge_ready', since: latest(pr.ready_at, pass.at) };
    }
    if (pr.label_at) return { ...base, stage: 'merge_ready', since: pr.label_at };
    return { ...base, stage: 'in_review', since: latest(pr.ready_at, verdict?.at) ?? pr.commits[0]?.at ?? null };
  }
  if (pass && pr && (pass.legacy || (pass.head === pr.head && pass.pr === pr.number)) && !pr.conflict_since) return { ...base, stage: 'accepted_draft', since: pass.at };
  const asked = of('ready_for_verdict').at(-1);
  if (asked && (!verdict || ms(asked.at) > ms(verdict.at))) return { ...base, stage: 'awaiting_verdict', since: asked.at };
  if (verdict) return { ...base, stage: 'revising', since: verdict.at };
  if (dispatch?.type === 'dispatch' || pr) return { ...base, stage: 'in_dev', since: dispatch?.type === 'dispatch' ? dispatch.at : pr.commits[0]?.at ?? null };
  return { ...base, stage: 'not_started', since: null };
}

// reconcile

export function isParked(labels) {
  return (labels ?? []).some((label) => (label?.name ?? label) === '批准执行:搁置');
}

export function videoWaiting(child) {
  return child.waiting_user || (child.events ?? []).filter(e =>
    ['dispatch', 'withdraw', 'video_wait', 'video_resume'].includes(e.type)).at(-1)?.type === 'video_wait';
}

/** 计算章程 max_parallel 的当前占用状态与最近一次名额从满变空的时间（与 batch.mjs in_progress 口径一致）。 */
export function parallelSlotState(children, charter, at) {
  const limit = Number.isInteger(charter?.max_parallel) ? charter.max_parallel : null;
  if (limit === null) return { full: false, slotFreedAt: null };
  const atMs = ms(at);
  const deltasByTime = new Map();
  let baseline = 0;
  let currentInProgress = 0;

  const addDelta = (tMs, iso, delta) => {
    const entry = deltasByTime.get(tMs) ?? { delta: 0, iso };
    entry.delta += delta;
    deltasByTime.set(tMs, entry);
  };

  for (const child of children ?? []) {
    const closeMs = child.closed && child.closed_at ? ms(child.closed_at) : NaN;
    const events = (child.events ?? []).filter(e =>
      ['dispatch', 'withdraw', 'video_wait', 'video_resume'].includes(e.type));
    if (!child.closed && !videoWaiting(child) && ['dispatch', 'video_resume'].includes(events.at(-1)?.type)) currentInProgress += 1;

    let activeStart = null;
    for (const e of events) {
      const tMs = ms(e.at);
      if (Number.isFinite(closeMs) && Number.isFinite(tMs) && tMs > closeMs) break;
      if (e.type === 'dispatch' || e.type === 'video_resume') {
        if (activeStart === null) activeStart = { ms: tMs, iso: e.at ?? null };
      } else if (activeStart !== null) {
        if (Number.isFinite(tMs) && (!Number.isFinite(activeStart.ms) || tMs > activeStart.ms)) {
          if (Number.isFinite(activeStart.ms)) addDelta(activeStart.ms, activeStart.iso, 1);
          else baseline += 1;
          addDelta(tMs, e.at, -1);
        }
        activeStart = null;
      }
    }
    if (activeStart !== null) {
      if (child.closed) {
        if (Number.isFinite(closeMs) && (!Number.isFinite(activeStart.ms) || closeMs > activeStart.ms)) {
          if (Number.isFinite(activeStart.ms)) addDelta(activeStart.ms, activeStart.iso, 1);
          else baseline += 1;
          addDelta(closeMs, child.closed_at, -1);
        }
      } else if (Number.isFinite(activeStart.ms)) {
        addDelta(activeStart.ms, activeStart.iso, 1);
      } else {
        baseline += 1;
      }
    }
  }

  if (currentInProgress >= limit) return { full: true, slotFreedAt: null };

  let count = baseline;
  let slotFreedAt = null;
  const times = [...deltasByTime.keys()]
    .filter((t) => !Number.isFinite(atMs) || t <= atMs)
    .sort((a, b) => a - b);
  for (const t of times) {
    const prev = count;
    const entry = deltasByTime.get(t);
    count += entry.delta;
    if (prev >= limit && count < limit) slotFreedAt = entry.iso;
  }
  return { full: false, slotFreedAt };
}

// 前置未齐只允许继续开发，不能推进验收或合并。
export function waitingDraft(child, stage) {
  const deps = child.deps;
  if (deps?.ready !== false || !child.pr?.draft || !['in_dev', 'revising'].includes(stage)) return false;
  // 全部合入后由复判接管。旧事实可能没有 pending 字段。
  return Boolean(deps.pending?.length || (!deps.reviews?.length && !deps.problems?.length && !deps.review));
}

const progressEvents = new Set(['dispatch', 'upstream_ack', 'self_check', 'prereview', 'ready_for_verdict',
  'verdict_pass', 'verdict_revise', 'ready']);

export function lastProgressAt(c, child) {
  const times = [c.since, ...(child.pr?.commits ?? []).map(commit => commit.at)];
  for (const e of child.events ?? []) {
    if (progressEvents.has(e.type) || (e.type === 'ask_lead' && e.resolves)) times.push(e.at);
  }
  return times.map(Date.parse).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), -Infinity);
}

/**
 * 事实 → 每个子 issue 的阶段 + 到期动作。同一份事实永远得到同一份输出。
 * 到期动作按子 issue、动作和所等待的事项去重。复核提醒包含需要复核的 head。
 */
export function reconcile(facts) {
  const { at, charter = null } = facts;
  const children = [];
  const due = [];
  const add = (ref, action, target, since, reason, details) => due.push({ key: `${ref}|${action}|${since ?? ''}`, ref, action, target, reason, ...details });
  // 只包装按停留时间发出的动作，异常、请示、复核等仍走原路径。
  function onDeadline(wait, job) {
    if (wait && ms(at) < ms(wait.until)) return;
    if (wait) job.reason += `。此前等待：${wait.what}，截至 ${wait.until}，凭据：${wait.evidence}`;
    due.push(job);
  }
  const { full: parallelFull, slotFreedAt } = parallelSlotState(facts.children, charter, at);

  for (const child of facts.children ?? []) {
    const s = selectStage(child, facts.root, charter);
    const direct = charter?.mode === 'direct' && facts.root?.toLowerCase() === child.ref?.toLowerCase();
    const repo = child.pr?.repo ?? child.ref.split('#')[0];
    const pr = child.pr?.closed_unmerged ? null : (child.pr ?? null);
    const upstreamPr = !pr && child.upstream_pr && !child.upstream_pr.draft && !child.upstream_pr.merged ? child.upstream_pr : null;
    const trackedPr = pr ?? upstreamPr;
    const prRepo = trackedPr?.repo ?? repo;
    const route = mergeRoute(repo);
    const rule = DEADLINES[s.stage] ?? null;
    const rawUnresolved = trackedPr && !trackedPr.draft && !trackedPr.merged && !child.closed && requiresReviewThreadResolution(prRepo)
      ? trackedPr.unresolved_review_threads
      : undefined;
    const unresolvedThreads = Number.isInteger(rawUnresolved) && rawUnresolved >= 0 ? rawUnresolved : null;
    let stageSince = s.since;
    if (s.stage === 'not_started' && !direct && !child.ui_confirm && child.deps?.ready === true) {
      if (parallelFull) {
        stageSince = null;
      } else {
        const withdraw = (child.events ?? []).filter((e) => e.type === 'withdraw').at(-1);
        stageSince = latest(child.deps.last_merged_at, facts.charter_at, withdraw?.at, slotFreedAt, child.ui_confirmed_at);
      }
    }
    const waited = stageSince ? minutesBetween(stageSince, at) : null;
    children.push({
      ref: child.ref, stage: s.stage, waiting_on: (s.stage === 'not_started' && child.ui_confirm) ? null : (rule?.waiting_on ?? null), since: stageSince,
      ...(!child.closed && (child.pr_problem || child.recovery?.state === 'unknown') ? {recovery_unknown:true} : {}),
      waited_min: waited, pr: pr?.number ?? null, session: s.session,
      ...(s.device ? { device: s.device } : {}),
      ...(s.device_alias ? { device_alias: s.device_alias } : {}),
      ...(child.ui_confirm ? { ui_confirm: child.ui_confirm } : {}),
      ...(pr?.merge_blockers?.length ? { merge_blockers: pr.merge_blockers } : {}),
      ...(pr?.merge_ready_label_reason ? { merge_ready_label_reason: pr.merge_ready_label_reason } : {}),
      ...(unresolvedThreads !== null ? { unresolved_review_threads: unresolvedThreads } : {}),
    });
    if (facts.root_closed || videoWaiting(child)) continue;
    if (!child.closed && child.pr_problem) {
      add(child.ref, s.session ? 'wake_owner' : 'wake_lead', s.session ? 'owner' : 'lead',
        'verify-pr:' + child.pr_problem, 'PR 待核：' + child.pr_problem + '，查原反链，勿重复派发');
      continue;
    }
    const requests = (child.events ?? []).filter((event) => event.type === 'ask_lead');
    const answered = new Set(requests.filter((event) => event.resolves).map((event) => event.resolves));
    if (s.stage !== 'closed' && s.stage !== 'merged') {
      for (const request of requests) {
        if (request.resolves || answered.has(request.id)) continue;
        const requestWait = minutesBetween(request.at, at);
        if (requestWait >= DEADLINES.awaiting_lead.minutes && !direct) {
          due.push({ key: `${child.ref}|wake_lead|ask_lead:${request.id}`, ref: child.ref, action: 'wake_lead', target: 'lead', reason: `请示 ${request.id} 已等 ${requestWait} 分钟` });
        }
      }
    }
    const watchDraft = pr && waitingDraft(child, s.stage);
    const developing = s.stage === 'in_dev' || s.stage === 'revising';
    let waitingForReview = false;
    let canRequestReview = !watchDraft;
    if (child.deps) {
      const { reviews, problems, review, versions, decision, deliveryId } = child.deps;
      const reviewAction = direct ? 'wake_owner' : 'wake_lead';
      const reviewTarget = direct ? 'owner' : 'lead';
      for (const update of child.deps.updates ?? []) {
        add(child.ref, 'wake_owner', 'owner', 'draft:' + update.version,
          `${update.dep} 草稿 PR #${update.pr} 版本变化，核实分支和提交，已同步则跳过。保持 Draft。`);
      }
      for (const problem of problems ?? []) {
        add(child.ref, reviewAction, reviewTarget, 'dependency:' + problem, problem + '，核实前保持草稿，勿重复派单');
      }
      const items = reviews ?? (review || decision ? [{ head: review, versions, decision, delivery: { id: deliveryId } }] : []);
      const seenReviewHeads = new Set();
      for (const item of items) {
        if (item.ok) continue;
        if (!item.decision) {
          if (item.head && seenReviewHeads.has(item.head)) continue;
          if (item.head) seenReviewHeads.add(item.head);
          const reviewSince = direct ? 'draft:review:' + item.head : 'review:' + item.head;
          add(child.ref, reviewAction, reviewTarget, reviewSince,
            '上游已合入，请复判并登记 upstream_review --head ' + item.head + ' --note 不用改：依据 或 --pr 下游号 --note 要改：差异和受影响验收项。实际合入 ' +
            (item.versions ?? []).join('、'));
          continue;
        }
        const { head, note, id } = item.decision;
        const delivery = item.delivery.id ?? id;
        const received = item.delivery.received;
        if (received && (pr?.pending_checks || (item.status !== 'stale' &&
            minutesBetween(item.delivery.receipt.at, at) < 15))) continue;
        const key = received ? `resume:${head}:${delivery}:${pr?.head ?? ''}` : `review:${head}:${delivery}`;
        const ack = `node ~/.claude/skills/approve-exec/scripts/event.mjs emit --type upstream_ack --item ${child.ref} --head ${head} --note ${delivery} --session <本会话号>`;
        add(child.ref, 'wake_owner', 'owner', key,
          `上游复判（${head}）${note}。${received ? '已签收，核实已有进度，只续办缺项' : '原执行会话先签收：'+ack+'。重复通知只核实未完成项'}。同步目标分支，按结论修改并复测，CI 全绿后登记完工：${ack} --pr <本单号> --done-head <实测提交>。前置未齐保持草稿。`);
      }
      waitingForReview = (child.deps.ready === false && pr && !watchDraft) || (!reviews && review);
      if (waitingForReview) {
        if (!pr || !developing) continue;
        const outstanding = items.filter(item => !item.ok);
        canRequestReview = !watchDraft && !problems?.length && outstanding.length > 0 &&
          outstanding.every(item => /^不用改(?:：\S|$)/.test(item.decision?.note ?? '') &&
            !item.needsChange && !item.delivery?.received);
      }
    }
    if (s.stage === 'not_started' && !direct && !parallelFull && !child.ui_confirm
        && charter?.early_start && child.deps?.early_heads?.length) {
      add(child.ref, 'wake_lead', 'lead', 'early:' + child.deps.early_heads.join(','),
        '可以预开工，复查 batch.mjs status 后用 brief --early 派发草稿任务');
      continue;
    }
    if (s.pass && pr?.draft && child.deps?.ready === false) continue;
    if (child.recovery && pr && !child.closed && !pr.merged && !waitingForReview && !watchDraft) {
      const wait = child.events.findLast(e => e.type === 'waiting');
      const recovery = child.recovery;
      const key = 'recovery:' + wait.id + ':' + pr.head;
      const advanced = recovery.state === 'resolved' && (recovery.progress === true ||
        child.events.some(e => ['prereview','ready_for_verdict','ready','self_check'].includes(e.type) &&
          e.head === pr.head && e.pr === pr.number && ms(e.at) > ms(recovery.at)));
      if (!advanced) {
        if (recovery.state === 'unknown' || (recovery.state === 'waiting' && ms(at) >= ms(wait.until))) {
          add(child.ref, 'wake_lead', direct ? 'build' : 'lead', 'verify:' + key,
            '外部等待证据不足或已到期，核对修复提交和原失败检查：' + wait.evidence, {blocker:'tech'});
        } else if (recovery.state === 'resolved' && !pr.pending_checks && ms(at) >= ms(recovery.at)) {
          add(child.ref, 'wake_owner', 'owner', key, '上游修复已核实，核对原 PR #' + pr.number +
            ' 的同步与复验进度，未开始才同步主干、重跑原失败检查并重新送验。');
        }
        continue;
      }
    }
    if (!rule || !stageSince) continue;

    const wait = child.events?.findLast(e => e.type === 'waiting');
    const relevantWait = Boolean(wait && !wait.external && !pr?.failed_checks && lastProgressAt({ since: stageSince }, child) <= ms(wait.at));
    const activeWait = relevantWait && ms(at) < ms(wait.until);
    const deadline = (ref, action, target, since, reason) => {
      onDeadline(relevantWait && wait, { key: `${ref}|${action}|${since ?? ''}`, ref, action, target, reason });
    };

    if (s.stage === 'not_started') {
      if (!direct && !child.ui_confirm && child.deps?.ready === true && waited >= rule.minutes) {
        deadline(
          child.ref, 'wake_lead', 'lead', stageSince,
          `依赖已合入，等待派发已 ${waited} 分钟（期限 ${rule.minutes}）：派执行会话`,
        );
      }
      continue;
    }

    // 判通过后代码变了：只认 v3 事件里记的版本（旧手写评论不产生复核）。
    // 合并伙伴路线（route === 'partner'）在审查中不每推一次就复核，等进入 merge_ready 再复核最终要合入的版本（#319）。
    const isSubIssue = Boolean(facts.root && facts.root.toLowerCase() !== child.ref.toLowerCase());
    const stale = Boolean(s.pass && !s.pass.legacy && s.pass.head && pr && !pr.merged && pr.head && pr.head !== s.pass.head);
    if (pr?.draft && s.pass && !s.pass.legacy && !waitingForReview && !watchDraft && !pr.conflict_since) {
      if (pr.pending_checks) continue;
      if (activeWait || (charter?.conflict?.same_file !== 'parallel' && String(s.pass.note ?? '').startsWith(HOLD_PREFIX))) continue;
      if (pr.failed_checks) {
        add(child.ref, 'wake_owner', 'owner', 'verify-ci:' + pr.head, '核对当前提交的检查和可合并状态，保持草稿');
        continue;
      }
      if (stale || s.pass.pr !== pr.number || !s.pass.head || !pr.head) {
        add(child.ref, direct ? 'wake_owner' : 'recheck', direct ? 'owner' : 'lead', 'version:' + pr.number + ':' + pr.head,
          '草稿版本或关联变更，按当前提交核对基线、冲突与补丁，重新验收');
        continue;
      }
    }
    if (stale && !pr.draft && !waitingForReview && !watchDraft && !direct && !(route === 'self' && s.stage === 'merge_ready') && !(route === 'partner' && s.stage === 'in_review')) add(child.ref, 'recheck', 'lead', s.pass.at, `判通过时的版本是 ${s.pass.head.slice(0, 7)}，PR #${pr.number} 现在是 ${pr.head.slice(0, 7)}：对新增改动跑一次 check-pr.mjs --stage recheck`);

    const lastCommit = pr?.commits.at(-1)?.at ?? null;
    if (developing || s.stage === 'in_review' || s.stage === 'accepted_draft' || s.stage === 'merge_ready') {
      const progress = lastProgressAt({ since: stageSince }, child);
      const blockers = developing ? (child.events ?? []).filter(e => e.type === 'blocked' && !answered.has(e.id) && ms(e.at) >= progress) : [];
      const conflict = pr?.conflict_since && !(ms(lastCommit) > ms(pr.conflict_since));
      const review = developing && canRequestReview && pr?.review_since && !(ms(lastCommit) > ms(pr.review_since));
      if (blockers.length || conflict || review) {
        if (pr?.pending_checks) continue;
        // 新事件满 30 分钟后接替旧原因，尚未到期时不打断旧事件的去重。
        const blocked = blockers.findLast(e => minutesBetween(e.at, at) >= 30);
        if (blocked) {
          const blocker = blocked.blocker;
          const label = blocker === 'tech' ? '技术卡住' : blocker === 'need-user' ? '要用户点名' : '未注明';
          const note = blocked.note ?? '';
          const hint = /connection closed|MCP_CONNECTION_CLOSED/i.test(note)
            ? '。原执行会话工具已断，续发消息恢复不了，按会话失联接手' : '';
          add(child.ref, 'wake_lead', direct ? 'build' : 'lead', `blocked:${pr?.head ?? '-'}:${blocked.id ?? blocked.at}`,
            `卡住类型：${label}\n执行会话卡住已满 30 分钟：${note}${hint}`, { blocker });
        }
        // 冲突先于派审，避免同一版本同时催两件互相依赖的事。
        if (conflict && minutesBetween(pr.conflict_since, at) >= 15) {
          add(child.ref, 'wake_owner', 'owner', 'conflict:' + pr.head, `PR #${pr.number} 冲突已满 15 分钟，合并 ${pr.base} 解冲突后复测`);
        } else if (!blockers.length && !conflict && review && minutesBetween(pr.review_since, at) >= 30) {
          deadline(child.ref, 'wake_owner', 'owner', 'local-review:' + pr.head, `PR #${pr.number} local-review 已等待 30 分钟，请派审查`);
        }
        continue;
      }
    }
    // 等上游复判时仍检查卡住、冲突和审查排队，其余推进动作继续等签收。
    if (waitingForReview) continue;
    // 上游仓（如 makecindy/cindy）要求讨论全部解决才能合入：登记等待后仍有未解决讨论时，等待不再挡叫醒，单独去重（#1066）。
    if (activeWait && unresolvedThreads !== null && unresolvedThreads > 0 && !trackedPr?.pending_checks) {
      const action = direct ? 'wake_owner' : 'wake_lead';
      const target = direct ? 'owner' : 'lead';
      const threadHead = trackedPr.head ?? s.pass?.head ?? child.events?.findLast((e) => e.pr === trackedPr.number && e.head)?.head ?? '';
      add(
        child.ref,
        action,
        target,
        `unresolved_threads:${trackedPr.number}:${threadHead}:${unresolvedThreads}`,
        `PR #${trackedPr.number} 有 ${unresolvedThreads} 条讨论没标已解决，上游要求讨论全部解决才能合。此前等待：${wait.what}，截至 ${wait.until}，凭据：${wait.evidence}`,
      );
      continue;
    }
    if (developing && pr?.change && !watchDraft && !activeWait && !pr.pending_checks && !pr.conflict_since &&
        lastProgressAt({since:stageSince}, child) < ms(pr.changed_at)) {
      add(child.ref, 'wake_owner', 'owner', 'changed:' + pr.change + ':' + pr.head + ':' + pr.changed_at,
        (pr.change === 'conflict' ? '冲突已解除' : '检查已结束') + '，按当前提交核实检查结果，复测后重新送验');
      continue;
    }
    const mergeReq = route === 'partner' ? currentMergeRequest(child, pr) : null;
    const autoQueued = !direct && route === 'partner' && s.stage === 'merge_ready' && pr?.auto_queued === true && !pr?.closed_unmerged;
    const mergeQueuedSince = mergeReq && autoQueued
      ? (ms(mergeReq.at) <= ms(pr.label_at) ? mergeReq.at : pr.label_at)
      : (mergeReq?.at ?? (autoQueued ? pr.label_at : null));

    if (mergeQueuedSince && (s.stage === 'merge_ready' || s.stage === 'in_review')) {
      if (pr.merge_blockers?.length) continue;
      const queuedWait = minutesBetween(mergeQueuedSince, at);
      if (queuedWait > DEADLINES.merge_queued.minutes) {
        const why = mergeReq && autoQueued
          ? `PR #${pr.number} 已交合并请求并进入合并伙伴队列 ${queuedWait} 分钟仍未合入（期限 ${DEADLINES.merge_queued.minutes}）：查合并伙伴队列与车道状态`
          : mergeReq
            ? `PR #${pr.number} 已交合并请求 ${queuedWait} 分钟仍未合入（期限 ${DEADLINES.merge_queued.minutes}）：查合并伙伴队列与车道状态`
            : `PR #${pr.number} 已带 ${mergeReadyLabelForRepo(child.ref.split('#')[0])} 进入合并伙伴队列 ${queuedWait} 分钟仍未合入（期限 ${DEADLINES.merge_queued.minutes}）：查合并伙伴队列与车道状态`;
        deadline(child.ref, direct ? 'wake_owner' : 'wake_lead', direct ? 'owner' : 'lead', `merge_queued:${mergeQueuedSince}`, why);
      }
    } else if (s.stage === 'awaiting_verdict' && waited > rule.minutes) {
      deadline(child.ref, direct ? 'wake_owner' : 'wake_lead', direct ? 'owner' : 'lead', s.since, direct ? `自检记录已等 ${waited} 分钟（期限 ${rule.minutes}）：执行会话继续完成审查与 e2e` : `待验收已等 ${waited} 分钟（期限 ${rule.minutes}）`);
    } else if (s.stage === 'accepted_draft' && waited > rule.minutes) {
      const held = charter?.conflict?.same_file !== 'parallel' && String(s.pass?.note ?? '').startsWith(HOLD_PREFIX);
      if (!held && (s.pass.legacy || pr.draft_green !== true)) {
        deadline(child.ref, 'wake_owner', 'owner', 'verify:' + pr.head, '历史记录或检查不完整，先核对当前版本并重新送验，保持草稿');
      } else if (!held && !pr.conflict_since) deadline(child.ref, 'wake_owner', 'owner', s.since, `判通过已 ${waited} 分钟，PR #${pr?.number ?? '?'} 还是 Draft（期限 ${rule.minutes}）`);
    } else if (s.stage === 'in_review') {
      const active = latest(s.since, lastCommit, pr.reviews.at(-1)?.at);
      const idle = minutesBetween(active, at);
      if (idle > rule.minutes && !pr.pending_checks) {
        deadline(child.ref, direct ? 'wake_owner' : 'wake_lead', direct ? 'owner' : 'lead', active, `PR #${pr.number} 转正式后 ${idle} 分钟没有新提交也没有新的审查结论（期限 ${rule.minutes}）：${direct ? '执行会话继续跟进本 PR' : '查审查机和本 PR 的跟进会话'}`);
      }
    } else if (s.stage === 'merge_ready' && (route === 'self' ? waited >= 0 : waited > rule.minutes)) {
      if (pr.merge_blockers?.length) continue;
      const currentPass = s.pass?.pr === pr.number && pr.head && s.pass.head === pr.head;
      if (route === 'self' && s.pass?.pr === pr.number && !currentPass) {
        add(child.ref, direct ? 'wake_owner' : 'wake_lead', direct ? 'owner' : 'lead', `recheck:${pr.head ?? s.since}`, direct ? `PR #${pr.number} 当前 head 缺少自检记录：执行会话重新跑审查与 e2e` : `PR #${pr.number} 当前 head 缺少通过裁决：lead 要重新判。先跑 check-pr.mjs --stage recheck`);
        continue;
      }
      if (route === 'self' && pr.checks_green !== true) continue;
      if (direct && pr.checks_green !== true) continue;
      const lacks = [];
      if (!charter) lacks.push('没有运行章程');
      else if (!charter.merge.auto_request) lacks.push('章程没有授权自动交合并请求');
      else if (!baseAllowed(charter, pr.base)) lacks.push(`章程的 merge.bases 不含目标分支 ${pr.base}`);
      if (stale) lacks.push('判通过后的改动还没复核');
      if (!route && (!direct || repo.toLowerCase() !== child.ref.split('#')[0].toLowerCase())) lacks.push('等用户说「合并」');
      if (route === 'partner' && pr.auto_queued === false) {
        if (repo.toLowerCase() === MIVO_NEW_REPO) {
          lacks.push('未满足新仓自动接单条件，等用户说「合并」');
        } else {
          lacks.push('未写「合并顺序」，等用户说「合并」');
        }
      }
      if (!direct && route === 'self' && (!currentPass || !isSubIssue)) lacks.push('章程只授权已判通过的本次子 PR');
      if (lacks.length === 0) deadline(child.ref, 'request_merge', direct ? 'owner' : 'lead', s.since, `PR #${pr.number} 审查放行已 ${waited} 分钟，${direct ? '执行会话应自行通过合并门' : '章程已授权：交合并请求'}`);
      else deadline(child.ref, direct ? 'wake_owner' : 'wake_lead', direct ? 'owner' : 'lead', s.since, `PR #${pr.number} 审查放行已 ${waited} 分钟还没进合并队列（${lacks.join('；')}）`);
    } else if (s.stage === 'in_dev' || s.stage === 'revising') {
      const active = latest(stageSince, lastCommit);
      const lastCheck = pr?.last_check_completed_at ?? null;
      if (watchDraft && pr.failed_checks) {
        add(child.ref, 'wake_owner', 'owner', 'ci:' + pr.head,
          `PR #${pr.number} 检查失败，请修复后复测。前置未齐，保持草稿。`);
      } else if (!watchDraft && pr && lastCheck && !pr.pending_checks) {
        const idleSince = latest(active, lastCheck);
        const checkIdle = minutesBetween(idleSince, at);
        if (checkIdle >= DEADLINES.in_dev_idle.minutes) {
          deadline(
            child.ref, 'wake_owner', 'owner', idleSince,
            `PR #${pr.number} 检查完成后 ${checkIdle} 分钟没有新提交也没有「待验收」（期限 ${DEADLINES.in_dev_idle.minutes}）：确认执行会话还在推进`,
          );
        }
      } else {
        const idle = minutesBetween(active, at);
        if (idle > rule.minutes && !pr?.pending_checks) {
          deadline(child.ref, 'wake_owner', 'owner', active, `${idle} 分钟没有新提交、没有在跑的检查、也没有「卡住」（期限 ${rule.minutes}）：确认执行会话还在`);
        }
      }
    }
  }

  // 总 issue 收尾交接（SC3）：总 issue 开着、子 issue 至少 1 个且全部关闭、最后关闭满 30 分钟且之后没有交接验收评论。
  const subChildren = (facts.children ?? []).filter((c) => !facts.root || c.ref?.toLowerCase() !== facts.root.toLowerCase());
  if (facts.root && !facts.root_closed && subChildren.length > 0 && subChildren.every((c) => c.closed)) {
    const lastClosedAt = latest(...subChildren.map((c) => c.closed_at));
    const hasHandoffAfter = Boolean(facts.handoff_at && lastClosedAt && ms(facts.handoff_at) >= ms(lastClosedAt));
    if (lastClosedAt && !hasHandoffAfter) {
      const handoffWait = minutesBetween(lastClosedAt, at);
      if (handoffWait >= DEADLINES.root_handoff.minutes) {
        onDeadline(facts.root_waiting, {
          key: `${facts.root}|handoff|${lastClosedAt}`,
          ref: facts.root,
          action: 'wake_lead',
          target: 'lead',
          reason: `全部子 issue 已关闭 ${handoffWait} 分钟，总 issue 尚未交接验收（期限 ${DEADLINES.root_handoff.minutes}）：清理自动化、归档会话并发交接验收`,
        });
      }
    }
  }

  // direct 模式收尾交接（#315）：独立 issue 已关闭（或 PR 已合并）满 30 分钟，且之后没有交接验收评论也没有 BUILD 验收评论，叫醒执行会话。
  if (facts.root && charter?.mode === 'direct') {
    const directChild = (facts.children ?? []).find((c) => c.ref?.toLowerCase() === facts.root.toLowerCase()) ?? null;
    const directRef = directChild?.ref ?? facts.root;
    const issueClosed = Boolean(facts.root_closed || directChild?.closed);
    const prMerged = Boolean(directChild?.pr?.merged);
    const stateReason = facts.root_state_reason ?? directChild?.state_reason ?? null;
    const cancelled = !prMerged && (stateReason === 'not_planned' || stateReason === 'duplicate');
    if (!cancelled && (issueClosed || prMerged)) {
      const closedAt = issueClosed ? (facts.root_closed_at ?? directChild?.closed_at ?? null) : null;
      const mergedAt = prMerged ? (directChild?.pr?.merged_at ?? null) : null;
      const doneAt = latest(closedAt, mergedAt);
      const hasHandoffAfter = Boolean(facts.handoff_at && doneAt && ms(facts.handoff_at) >= ms(doneAt));
      const hasBuildAcceptAfter = Boolean(facts.build_accept_at && doneAt && ms(facts.build_accept_at) >= ms(doneAt));
      const hasBuildAcceptSettled = facts.build_accept_settled === true;
      if (doneAt && !hasHandoffAfter && !hasBuildAcceptAfter && !hasBuildAcceptSettled) {
        const handoffWait = minutesBetween(doneAt, at);
        if (handoffWait >= DEADLINES.root_handoff.minutes) {
          const reason = issueClosed
            ? `PR 已合并、issue 已关闭，还没交接验收（已 ${handoffWait} 分钟，期限 ${DEADLINES.root_handoff.minutes}）：完成收尾并向 BUILD 发交接验收`
            : `PR #${directChild.pr.number} 已合并，还没交接验收（已 ${handoffWait} 分钟，期限 ${DEADLINES.root_handoff.minutes}）：完成收尾并向 BUILD 发交接验收`;
          const wait = directChild?.events?.findLast(e => e.type === 'waiting') ?? facts.root_waiting;
          onDeadline(wait && ms(wait.at) >= ms(doneAt) ? wait : null, {
            key: `${directRef}|handoff|${doneAt}`,
            ref: directRef,
            action: 'wake_owner',
            target: 'owner',
            reason,
          });
        }
      }
    }
  }

  // 带广播标志的笔记：敲一次还在开发的兄弟会话（PraiseZhu/approve-exec#108、PraiseZhu/ai-workspace#320）。
  if (!facts.root_closed) {
    for (const note of facts.notes ?? []) {
      if (!note.broadcast) continue;
      const kindLabel = note.kind === 'decision' ? '决定' : '坑';
      const { text, truncated: textTruncated } = summarizeNoteText(note.text ?? '');
      const truncated = note.truncated === true || textTruncated;
      const reason = !text
        ? `${note.from} 记了一条${kindLabel}，可能和你有关：node scripts/note.mjs list --root ${facts.root}`
        : truncated
          ? `${note.from} 记了一条${kindLabel}：${text}（已截断，完整内容：node scripts/note.mjs list --root ${facts.root}）`
          : `${note.from} 记了一条${kindLabel}：${text}`;
      for (const c of children) {
        if (c.ref === note.from || !['in_dev', 'revising'].includes(c.stage)) continue;
        due.push({ key: `${c.ref}|note|${note.id ?? note.at}`, ref: c.ref, action: 'wake_owner', target: 'owner', reason });
      }
    }
  }

  // 到点提醒（PraiseZhu/ai-workspace#328）：到点且未标「已做」的提醒，叫醒 lead（direct 章程叫醒 owner）；
  // 同一条提醒用评论号作稳定去重键，由 reconcile-tick.py 门铃缓存保证只叫一次。
  if (facts.root && !facts.root_closed) {
    const directMode = charter?.mode === 'direct';
    const directChild = directMode
      ? (facts.children ?? []).find((c) => c.ref?.toLowerCase() === facts.root.toLowerCase()) ?? null
      : null;
    const remindRef = directMode ? (directChild?.ref ?? facts.root) : facts.root;
    const remindTarget = directMode ? 'owner' : 'lead';
    const remindAction = directMode ? 'wake_owner' : 'wake_lead';
    const nowMs = ms(at);
    for (const reminder of facts.reminders ?? []) {
      if (reminder.done === true) continue;
      const remindAtMs = ms(reminder.at);
      if (!Number.isFinite(remindAtMs) || !Number.isFinite(nowMs) || nowMs < remindAtMs) continue;
      const idPart = reminder.id ?? reminder.at;
      const { text, truncated: textTruncated } = summarizeNoteText(reminder.text ?? '');
      const truncated = reminder.truncated === true || textTruncated;
      const idTag = reminder.id != null ? `（#${reminder.id}）` : '';
      const doneHint = reminder.id != null
        ? `；做完用 node scripts/note.mjs remind-done --root ${facts.root} --id ${reminder.id}`
        : '';
      const bodyText = text || '见总 issue 提醒评论';
      const truncNote = truncated ? '（已截断，完整内容见总 issue 提醒评论）' : '';
      const reason = `到点提醒${idTag}：${bodyText}${truncNote}${doneHint}`;
      due.push({
        key: `${remindRef}|remind|${idPart}`,
        ref: remindRef,
        action: remindAction,
        target: remindTarget,
        reason,
      });
    }
  }
  return { ok: true, root: facts.root, at, children, due };
}

// report

const hours = (from, to) => (from && to && ms(to) >= ms(from) ? Math.round(((ms(to) - ms(from)) / 3600000) * 10) / 10 : null);
const cell = (v, unit = '') => (v === null || v === undefined ? '无记录' : `${v}${unit}`);

/** 一个子 issue 的各段用时与计数（没有数据的格子是 null，不写 0）。 */
export function toReportRow(child) {
  const { events = [], pr } = child;
  const first = (type) => events.find((e) => e.type === type) ?? null;
  const dispatch = first('dispatch');
  const actualRoute = events.filter((e) => e.type === 'dispatch').at(-1)?.route;
  const pass = events.filter((e) => e.type === 'verdict_pass').at(0) ?? null;
  const idx = pass?.head && pr ? pr.commits.findIndex((c) => c.sha === pass.head) : -1;
  const after = !pass || !pr ? null : idx >= 0 ? pr.commits.length - idx - 1 : pr.commits.filter((c) => ms(c.at) > ms(pass.at)).length;
  const pre = events.filter((e) => e.type === 'prereview');
  const preRounds = pre.length ? Number(/(\d+)\s*轮/.exec(pre.at(-1).note ?? '')?.[1] ?? pre.length) : null;
  const scopeNote = /范围外\s*(\d+)/.exec(events.filter((e) => e.type === 'verdict_pass' || e.type === 'verdict_revise').map((e) => e.note ?? '').join(' '))?.[1];
  return {
    ref: child.ref,
    pr: pr?.number ?? null,
    kind: actualRoute?.kind ?? '未记录',
    model: actualRoute?.model ?? '未记录',
    dev_h: hours(dispatch?.at, pass?.at),
    to_ready_h: hours(pass?.at, pr?.ready_at),
    review_h: hours(pr?.ready_at, pr?.first_label_at),
    merge_h: hours(pr?.first_label_at, pr?.merged_at),
    review_rounds: pr?.ready_at ? pr.reviews.filter((r) => ms(r.at) >= ms(pr.ready_at)).length : null,
    commits_after_pass: after,
    out_of_scope: scopeNote === undefined ? null : Number(scopeNote),
    prereview_rounds: preRounds,
    dispatched_at: dispatch?.at ?? null,
    merged_at: pr?.merged_at ?? null,
  };
}

/** 事实 → 运行报告（Markdown）。 */
export function toReport(facts) {
  const rows = (facts.children ?? []).map(toReportRow);
  const start = rows.map((r) => r.dispatched_at).filter(Boolean).sort()[0] ?? null;
  const end = rows.map((r) => r.merged_at).filter(Boolean).sort().at(-1) ?? null;
  const leadSessionId = facts.charter?.lead_session ? String(facts.charter.lead_session).split('::').at(-1) : null;
  const sessions = [...new Set([
    ...(leadSessionId ? [leadSessionId] : []),
    ...(facts.children ?? []).flatMap((c) => (c.events ?? []).filter((e) => e.type === 'dispatch' && e.session).map((e) => String(e.session).split('::').at(-1))),
  ])];
  const prs = [...new Set(
    rows.filter((r) => r.pr).map((r) => `https://github.com/${r.ref.split('#')[0]}/pull/${r.pr}`),
  )];
  const rootRepo = typeof facts.root === 'string' && facts.root.includes('#') ? facts.root.split('#')[0] : null;
  const isPrivateOrg = String(rootRepo ?? '').toLowerCase().startsWith('xindong/');
  const redactSessions = facts.repo_public === true
    || isKnownPublicRepo(rootRepo)
    || Boolean(facts.charter?.__redacted)
    || (facts.children ?? []).some((c) => (c.events ?? []).some((e) => {
      if (e.type !== 'dispatch') return false;
      const raw = e.raw_session ?? e.session;
      return isLocalSlotRef(raw) || (parseChildSessionRef(raw)?.slot ?? null) !== null;
    }))
    || (facts.repo_public !== false && !isPrivateOrg && sessions.some((s) => containsSensitiveId(s)));
  const sessionLine = redactSessions
    ? `- 本 run 会话：${sessions.length ? `${sessions.length} 个（公开仓不列编号）` : '无记录'}`
    : `- 本 run 会话 ID：${sessions.length ? sessions.join('、') : '无记录'}`;
  const lines = [
    `批准执行运行报告：${facts.root}`,
    '',
    `- 从第一次派发到最后一次合入：${cell(hours(start, end), ' 小时')}`,
    `- 运行笔记：${(facts.notes ?? []).length} 条`,
    sessionLine,
    `- 本 run PR 链接：${prs.length ? prs.join('、') : '无记录'}`,
    '',
    '| 子 issue | PR | 类型 | 模型 | 派发到判通过 | 判通过到转正式 | 转正式到审查放行 | 审查放行到合入 | 审查轮数 | 判通过后新增提交 | 范围外文件 | 预审轮数 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.ref} | ${r.pr ? `#${r.pr}` : '无记录'} | ${r.kind} | ${r.model} | ${cell(r.dev_h, ' 小时')} | ${cell(r.to_ready_h, ' 小时')} | ${cell(r.review_h, ' 小时')} | ${cell(r.merge_h, ' 小时')} | ${cell(r.review_rounds)} | ${cell(r.commits_after_pass)} | ${cell(r.out_of_scope)} | ${cell(r.prereview_rounds)} |`),
  ];
  return { rows, sessions, prs, markdown: lines.join('\n') };
}

// 定时宿主只允许投递。静默检查员回传 get_task_digest 的状态字段，
// 这里不推测最后一句对话的含义，也不把一次查询失败等同于空闲。
export function sessionDecision(digest, job, state = {}, detail = {}) {
  const action = candidateAction(digest, job, state);
  if ((action === 'switch' || action === 'replace') && job.dispatched !== true) {
    if (state.reported) return 'hold';
    detail.reason = 'missing_dispatch_record';
    return 'report';
  }
  return action;
}

function candidateAction(digest, job, state) {
  if (!digest || digest.ok !== true || digest.session_id !== job.session) return 'missing';
  const { phase, error } = digest;
  if (digest.archived || digest.closed || digest.concluded || digest.pending_question || digest.waiting_user ||
      ['waiting-permission', 'waiting-answer', 'archived'].includes(phase)) return 'rest';
  if (phase === 'running' || phase === 'provisioning' || digest.tool_in_flight || digest.running) return 'busy';
  if (!['idle', 'finished', 'completed', 'errored', 'usage-limit'].includes(phase)) return 'missing';
  if (digest.queue_paused || digest.queue_block || digest.queued_count > 0) return 'busy';
  if (digest.queued_count !== 0 || (digest.queue_paused != null && digest.queue_paused !== false)) return 'missing';
  if (['idle', 'finished', 'completed'].includes(phase)) return job.expected && !state.idleSent ? 'resume' : 'rest';
  if (phase === 'usage-limit' || /quota|usage[-_ ]limit|insufficient[-_ ]balance|balance[-_ ]exhausted|unauthori[sz]ed|invalid.api.key|auth.*(fail|expired)|\b401\b|额度|账号失效|登录过期/i.test(JSON.stringify(error))) {
    if (state.reported) return 'hold';
    return digest.suggested_route && !state.switched ? 'switch' : 'report';
  }
  if ((state.attempts || 0) < 2) return 'resume';
  if (state.reported) return 'hold';
  return digest.pinned ? 'report' : 'replace';
}
