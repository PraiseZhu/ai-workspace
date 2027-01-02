#!/usr/bin/env node
// reconcile.mjs — 批准执行 v3 的对账器（PraiseZhu/approve-exec#103）。
// 给它一个总 issue，它只读 GitHub，算出每个子 issue 走到哪一步、在等谁、等了多久，以及现在该叫醒谁做什么。
// 不存进度状态、不写 GitHub、不发消息、搜索模式缓存可跳过的根判定和当前提交首次观察时间：同一份事实永远得到同一份输出。
// 判定规则在 lib/reconcile-rules.mjs（纯函数）；敲门由 reconcile-tick.py 做。
//
// CLI:
//   node scripts/reconcile.mjs --root <owner/repo#号> [--report]
//   node scripts/reconcile.mjs --replay <回放文件> --at <ISO 时间> [--report] [--charter <章程文件>]
//   node scripts/reconcile.mjs --roots-from-search [--owner <账号>]
//   公共：[--now <ISO>] [--gh-fixture <夹具.json>]
// 输出：stdout 一行 JSON（--report 时是 {ok, root, markdown}）；exit 0 成功（含局部跳过和额度不足）/ 2 参数或全局读取失败。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isMain, nowIso, parseArgs, writeJsonAtomic } from './lib/common.mjs';
import { declaredParent, evaluateUiConfirm, findUiConfirmComment, isUiConfirmOwner, parseDeps, parseHeader, parseIssueRef, parseUiMockup, parseUiTier, PlanError, pullDeclaration, sectionText, splitSections } from './lib/issue.mjs';
import { authorAllowed, countGhCalls, ghAuthors, ghLogin, ghRunner, githubOwner, isPullRead, readComments, readIssue, readIssueComments } from './lib/github.mjs';
import { DEFAULT_OWNER, INSTALLATION_OWNERS } from './lib/app-token.mjs';
import { capture, openPullsByRepo } from './replay-capture.mjs';
import { selectCharter, toCharter } from './charter.mjs';
import { EVENT_MARK_RE, validExternal } from './event.mjs';
import { deviceAliasForId, deviceIdForAlias, extractChildDeviceAlias, isLeadSessionRef, isRawAddress, isSafeChildSessionValue, lookupRemoteChildSession, parseChildSessionRef } from './lib/session-ref.mjs';
import { selectChildEvents, lastProgressAt, waitingDraft, DEADLINES, videoWaiting, parallelSlotState, currentMergeRequest, isMivoAutoQueued, isParked, mergeRoute, reconcile, requiresReviewThreadResolution, selectStage, toFacts, toReport } from './lib/reconcile-rules.mjs';
import * as batch from './batch.mjs';

export class ReconcileError extends Error {}
const reject = (msg) => { throw new ReconcileError(msg); };
const CORE_THRESHOLD = 500;
const CORE_RESERVE = 200;
const ROUND_BUDGET_MS = 520_000;
const REQUEST_TIMEOUT_MS = 12_000;
const PRAISEWATCH_APP_ID = 5356740;
const TIMELINE_PAGES = 10;
const REVIEW_THREADS_MAX_PAGES = 20;
const REVIEW_THREADS_QUERY = `query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$name) { pullRequest(number:$number) {
    state isDraft headRefOid
    reviewThreads(first:50, after:$cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { isResolved }
    }
  } }
}`;
const CLOSED_LOOKBACK_DAYS = 7;
const CLOSED_LOOKBACK_MS = CLOSED_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;

const stripHtmlComments = (text) => String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
const taskRefsInBody = (body) => stripHtmlComments(body).split(/\r?\n/)
  .map((line) => /^任务 issue：(\S+#\d+)$/.exec(line.trim())?.[1]).filter(Boolean);

/** 逗号分隔的对账设备号集合（去重、字典序排序，与 reconcile-tick.py 保持一致）。 */
export function parseReconcileDevices(raw) {
  if (!raw) return [];
  return [...new Set(String(raw).split(',').map((item) => item.trim()).filter(Boolean))].sort();
}

const DISPATCH_HEADLINE_RE = /^批准执行派发：\S+ (\S+#\d+) → (?:会话 ((?:local:[a-z0-9._-]+@)?[\w-]+)|(?:local:([a-z0-9._-]+)@)?本地会话 #([1-9]\d*))/i;
const WITHDRAW_HEADLINE_RE = /^批准执行撤回：\S+ (\S+#\d+)/;

/** 只读检查子 issue 评论里的当前有效派发是否指派给本机（不读本地映射、SQLite 或 SSH）。 */
export function activeDispatchMatchesSelf(comments, ref, authors, { selfDevice, selfAlias }) {
  if (!selfDevice || !selfAlias) return false;
  const selfNorm = selfDevice.toLowerCase();
  const aliasNorm = selfAlias.toLowerCase();
  let current = null;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    if (!authorAllowed(c.user, authors)) continue;
    const body = String(c.body ?? '');
    const m = EVENT_MARK_RE.exec(body);
    if (m) {
      try {
        const payload = JSON.parse(m[1]);
        if (payload?.ref === ref) {
          if (payload.type === 'dispatch' && typeof payload.session === 'string') current = payload.session;
          else if (payload.type === 'withdraw') current = null;
        }
      } catch { /* 坏标记不采信 */ }
      continue;
    }
    const first = body.split('\n')[0];
    const d = DISPATCH_HEADLINE_RE.exec(first);
    if (d && d[1] === ref) {
      current = d[2] ?? (d[3] ? `local:${d[3].toLowerCase()}@local:${d[4]}` : `local:${d[4]}`);
      continue;
    }
    const w = WITHDRAW_HEADLINE_RE.exec(first);
    if (w && w[1] === ref) current = null;
  }
  if (!current) return false;
  const alias = extractChildDeviceAlias(current);
  if (alias) return alias === aliasNorm || deviceIdForAlias(alias) === selfNorm;
  if (isRawAddress(current)) return current.split('::')[0].toLowerCase() === selfNorm;
  return false;
}

/** 根据 APPROVE_EXEC_SELF_DEVICE 和 APPROVE_EXEC_RECONCILE_DEVICES 判断本机是否负责读这个总 issue。 */
export function shouldReadRootOnThisDevice(charter, { selfDevice = null, reconcileDevices = [] } = {}) {
  if (!selfDevice || reconcileDevices.length === 0) return true;
  const leadSession = String(charter?.lead_session ?? '');
  if (!leadSession.includes('::')) return true;
  const leadDevice = leadSession.split('::')[0];
  if (!leadDevice || leadDevice === selfDevice) return true;
  if (!reconcileDevices.includes(leadDevice)) {
    return selfDevice === reconcileDevices[0];
  }
  return false;
}

// helpers

function checkRunsState(runs, head) {
  const list = Array.isArray(runs?.check_runs) ? runs.check_runs : [];
  const waiting = list.filter(run => run.status !== 'completed');
  const reviews = waiting.filter(run => run.name === 'local-review' && run.app?.id === PRAISEWATCH_APP_ID && run.head_sha === head);
  const pending = waiting.length !== reviews.length || runs?.total_count > list.length;
  const review = reviews.at(-1);
  const completedAts = list
    .filter((run) => run.status === 'completed' && run.completed_at)
    .map((run) => run.completed_at)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const failed = list.some(run => run.status === 'completed' &&
    ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(run.conclusion));
  return { pending, failed, review, lastCompletedAt: completedAts.at(-1) ?? null };
}

/** 每个开着 PR 的子 issue 补「有没有还在跑的检查」和「最后一次检查完成时间」（只在现读时有意义）。 */
function withPendingChecks(data, readState, online) {
  const closed = new Set(online ? data.children.filter((child) => Date.parse(child.closed_at) <= Date.parse(data.captured_at)).map((child) => child.ref) : []);
  for (const pr of data.prs) {
    if (pr.state !== 'open' || !pr.head_sha || closed.has(pr.task_ref)) continue;
    const endpoint = `repos/${pr.repo}/commits/${pr.head_sha}/check-runs?per_page=100`;
    try {
      const state = readState(endpoint, pr);
      pr.pending_checks = state.pending;
      pr.failed_checks = state.failed;
      pr.last_check_completed_at = state.lastCompletedAt;
    } catch (error) {
      if (pr.repo.toLowerCase() !== parseIssueRef(pr.task_ref).repo.toLowerCase()) {
        data.children.find(c => c.ref === pr.task_ref).pr_problem = '跨仓检查或版本读取失败';
        continue;
      }
      if (online) throw error;
      pr.pending_checks = false;
      pr.failed_checks = false;
      pr.last_check_completed_at = null;
    }
  }
  return data;
}

function checksGreen(gh, repo, head, readCheckRuns) {
  const runs = readCheckRuns(`repos/${repo}/commits/${head}/check-runs?per_page=100`);
  if (!Number.isInteger(runs.total_count) || runs.total_count !== runs.check_runs.length) return false;
  const isLocalReview = (run) => run.app?.id === PRAISEWATCH_APP_ID && run.name === 'local-review' && run.head_sha === head;
  // 单审和全量审查排队时由 lead 接手。实际合并前仍由 pr-merge 核对全部检查。
  const ci = runs.check_runs.filter((run) => !(isLocalReview(run) && run.status === 'queued'
    && run.conclusion === null && ['tier=single', 'tier=full'].includes(run.external_id)));
  const ciPassed = ci.every((run) => {
    if (run.status !== 'completed') return false;
    if (isLocalReview(run)) {
      return ['tier=none', 'tier=single', 'tier=full'].includes(run.external_id) && run.conclusion === 'success';
    }
    return ['success', 'skipped', 'neutral'].includes(run.conclusion);
  });
  if (!ciPassed) return false;
  const status = gh(['api', `repos/${repo}/commits/${head}/status`]);
  return status.total_count === 0 ? ci.length > 0 : status.total_count > 0 && status.state === 'success';
}

function readMergedDepAt(gh, depRef, data, depMergedAtCache, timelineCache) {
  const key = depRef.toLowerCase();
  if (depMergedAtCache.has(key)) return depMergedAtCache.get(key);
  const siblingMerged = (data.prs ?? [])
    .filter((pr) => pr.task_ref?.toLowerCase() === key && pr.merged_at)
    .map((pr) => pr.merged_at)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1) ?? null;
  if (siblingMerged) {
    depMergedAtCache.set(key, siblingMerged);
    return siblingMerged;
  }
  const { repo, number, ref } = parseIssueRef(depRef);
  const mergedAts = [];
  for (let page = 1; page <= TIMELINE_PAGES; page++) {
    const endpoint = `repos/${repo}/issues/${number}/timeline?per_page=100&page=${page}`;
    if (!timelineCache.has(endpoint)) timelineCache.set(endpoint, gh(['api', endpoint]));
    const timeline = timelineCache.get(endpoint);
    if (!Array.isArray(timeline)) break;
    for (const event of timeline) {
      const source = event.source?.issue;
      if (event.event !== 'cross-referenced' || !source?.pull_request?.merged_at) continue;
      if (!String(source.repository_url ?? '').toLowerCase().endsWith(`/${repo.toLowerCase()}`)) continue;
      if (taskRefsInBody(source.body).some((task) => task.toLowerCase() === ref.toLowerCase())) {
        mergedAts.push(source.pull_request.merged_at);
      }
    }
    if (timeline.length < 100) break;
  }
  const latestAt = mergedAts.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
  depMergedAtCache.set(key, latestAt);
  return latestAt;
}

/** 分页读完 PR 的未解决审查讨论数；读取失败、字段缺失或分页不完整一律返回未知（count: null），不当成 0。 */
export function readUnresolvedReviewThreads(gh, repo, number) {
  const parts = String(repo ?? '').split('/');
  if (typeof gh !== 'function' || parts.length !== 2 || !parts[0] || !parts[1] || !Number.isSafeInteger(number) || number < 1) {
    return { ok: false, count: null };
  }
  const [owner, name] = parts;
  let cursor;
  const seenCursors = new Set();
  let unresolved = 0;
  let state = null;
  let isDraft = null;
  let head = null;
  try {
    for (let pageIndex = 0; pageIndex < REVIEW_THREADS_MAX_PAGES; pageIndex++) {
      const args = ['api', 'graphql', '-f', `query=${REVIEW_THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
      if (cursor) args.push('-f', `cursor=${cursor}`);
      const response = gh(args);
      if (!response || typeof response !== 'object' || response.errors?.length) return { ok: false, count: null };
      const pull = response.data?.repository?.pullRequest;
      const page = pull?.reviewThreads;
      if (!pull || !page || typeof page.pageInfo?.hasNextPage !== 'boolean' || !Array.isArray(page.nodes)) {
        return { ok: false, count: null };
      }
      if (typeof pull.state === 'string') state = pull.state;
      if (typeof pull.isDraft === 'boolean') isDraft = pull.isDraft;
      if (typeof pull.headRefOid === 'string') head = pull.headRefOid;
      for (const thread of page.nodes) {
        if (thread?.isResolved === true) continue;
        if (thread?.isResolved !== false) return { ok: false, count: null };
        unresolved += 1;
      }
      if (!page.pageInfo.hasNextPage) {
        return { ok: true, count: unresolved, state, isDraft, head };
      }
      const next = page.pageInfo.endCursor;
      if (typeof next !== 'string' || !next || seenCursors.has(next)) return { ok: false, count: null };
      seenCursors.add(next);
      cursor = next;
    }
    return { ok: false, count: null };
  } catch {
    return { ok: false, count: null };
  }
}

/** 现读一个总 issue（或独立 issue）→ 事实。 */
// 核实修复仍在目标分支，且同名失败在合入提交上已消失。
export function externalRecovery(gh, wait, pr, readRuns) {
  const unknown = { state: 'unknown' };
  if (!validExternal(wait) || !pr || wait.pr !== pr.number || pr.head !== wait.head ||
      wait.external.repo.toLowerCase() !== pr.repo?.toLowerCase() || wait.external.base !== pr.base) return unknown;
  const { repo, base, fix, replacement, checks } = wait.external;
  const read = suffix => gh(['api', 'repos/' + repo + '/' + suffix]);
  const pull = number => {
    const item = read('pulls/' + number);
    if (item.number !== number || item.base?.ref !== base || item.base.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) return null;
    return item;
  };
  let item = pull(fix);
  if (item?.state === 'closed' && item.merged_at === null && replacement) item = pull(replacement);
  if (item?.state === 'open') return { state: 'waiting' };
  const sha = item?.merge_commit_sha;
  if (item?.state !== 'closed' || !Number.isFinite(Date.parse(item.merged_at)) || !/^[a-f0-9]{40}$/i.test(sha)) return unknown;
  const relation = read('compare/' + encodeURIComponent(base) + '...' + sha);
  if (!['behind','identical'].includes(relation?.status) || relation.merge_base_commit?.sha !== sha) return unknown;
  const runs = readRuns('repos/' + repo + '/commits/' + sha + '/check-runs?per_page=100');
  if (!Array.isArray(runs?.check_runs) || runs.total_count !== runs.check_runs.length) return unknown;
  const matched = checks.map(name => runs.check_runs.filter(r => r.name === name && r.head_sha === sha));
  if (matched.some(rows => rows.length !== 1)) return unknown;
  const verified = matched.flat();
  if (verified.some(r => r.status !== 'completed' || r.conclusion !== 'success')) return {state:'waiting'};
  if (verified.some(r => !Number.isFinite(Date.parse(r.completed_at)))) return unknown;
  const time = Math.max(...[item.merged_at,wait.at,...verified.map(r=>r.completed_at)].map(Date.parse));
  return Number.isFinite(time) ? { state:'resolved', sha, at:new Date(time).toISOString() } : unknown;
}

export function readFacts({ gh, rootRef, now = nowIso(), online = null }) {
  const onlineErrors = new Set();
  const activeGh = online
    ? Object.assign((args) => {
      try {
        return gh(args);
      } catch (error) {
        onlineErrors.add(error);
        throw error;
      }
    }, { owner: gh.owner, __login: gh.__login })
    : gh;
  const checksByHead = new Map();
  const readCheckRuns = online?.checkRuns ?? ((endpoint) => {
    if (!checksByHead.has(endpoint)) checksByHead.set(endpoint, gh(['api', endpoint]));
    return checksByHead.get(endpoint);
  });
  const checkedRuns = new Map();
  const readCheckState = (endpoint, pr) => {
    const runs = readCheckRuns(endpoint);
    const state = checkRunsState(runs, pr.head_sha);
    const key = `${pr.repo}#${pr.number}@${pr.head_sha}`;
    checkedRuns.set(key, runs);
    const previous = online?.previous?.[key];
    const review = state.review;
    if (review) {
      const start = review.started_at ?? review.created_at;
      pr.review_since = previous?.review_id === (review.id ?? null) ? previous.review_since : null;
      pr.review_since ??= Number.isFinite(Date.parse(start)) ? start : now;
    }
    // 列表接口不保证返回 mergeable，详情接口可能暂时为 null。
    const path = `repos/${pr.repo}/pulls/${pr.number}`;
    const detail = details.get(path) ?? activeGh(['api', path]);
    if (pr.repo.toLowerCase() !== parseIssueRef(pr.task_ref).repo.toLowerCase() &&
        (!Array.isArray(runs?.check_runs) || runs.total_count !== runs.check_runs.length ||
         runs.check_runs.some(run => run.head_sha !== pr.head_sha))) throw new Error('当前提交检查不完整');
    if (pr.draft) {
      pr.draft_green = detail?.head?.sha === pr.head_sha && detail.base?.ref === pr.base &&
        detail.mergeable === true && !state.pending && !state.failed && Array.isArray(runs?.check_runs)
        && runs.check_runs.every(r => r.head_sha === pr.head_sha)
        && checksGreen(gh, pr.repo, pr.head_sha, () => runs);
    }
    if (detail?.head?.sha === pr.head_sha && detail.base?.ref === pr.base &&
        (detail.mergeable === false || detail.mergeable === 'CONFLICTING' || detail.mergeable_state === 'dirty')) {
      pr.conflict_since = previous?.conflict_since ?? now;
    }
    if (online?.observations && (pr.draft || review || pr.conflict_since)) {
      online.observations[key] = { review_id: review?.id ?? null, review_since: pr.review_since, conflict_since: pr.conflict_since };
    }
    if (pr.draft && online?.observations) {
      // 同一 PR 可能通过新提交解冲突。只沿用该 PR 上一轮的观察，不跨仓或跨替换单。
      const prefix = pr.repo + '#' + pr.number + '@';
      const last = previous ?? Object.entries(online.previous ?? {}).find(([id]) => id.startsWith(prefix))?.[1];
      const current = online.observations[key];
      current.pending = state.pending;
      // GitHub 计算可合并性期间保留待核变化；未知不等于失败或解除。
      const deferred = last?.conflict_since ? 'conflict' : last?.deferred ?? (last?.pending ? 'ci' : null);
      if (!pr.conflict_since && !state.pending && detail?.mergeable === true && detail.head?.sha === pr.head_sha) {
        if (deferred) {
          current.change = deferred;
          current.changed_at = now;
        } else if (previous?.change) {
          current.change = previous.change;
          current.changed_at = previous.changed_at;
        }
        if (current.change) Object.assign(pr, { change: current.change, changed_at: current.changed_at });
      } else if (!pr.conflict_since) {
        current.deferred = deferred;
        if (previous?.change && !state.pending) {
          current.change = previous.change;
          current.changed_at = previous.changed_at;
        }
      }
    }
    return state;
  };
  // 录制时已经逐个读取过详情的 PR 与时间线，复用同一份快照。
  const details = new Map();

  const captureGh = Object.assign(args => {
    const result = activeGh(args);
    if (args[0] === 'api' && /\/pulls\/\d+$/.test(args[1])) details.set(args[1], result);
    return result;
  }, { owner: activeGh.owner, __login: activeGh.__login });
  const captured = capture({ gh: captureGh, rootRef, light: true, now,
    online: online && { ...online, onExternalFailure: error => onlineErrors.delete(error) },
  });
  if (onlineErrors.size) throw onlineErrors.values().next().value;
  const data = withPendingChecks(captured, readCheckState, Boolean(online));
  // 独立 issue 无 sub_issues 时 capture() 把评论放在 children[0].comments、root.comments 留空；
  // 复用同一份评论供 toFacts 解析章程与笔记，不新增 API 调用。
  const standalone = !data.root?.comments?.length
    && data.children?.length === 1
    && data.children[0].ref?.toLowerCase() === data.root?.ref?.toLowerCase();
  const childOptions = {
    ...(online?.selfDevice ? { selfDevice: online.selfDevice } : {}),
    ...(online?.reconcileDevices?.length ? { reconcileDevices: online.reconcileDevices } : {}),
    ...(online?.remoteRunner ? { remoteRunner: online.remoteRunner } : {}),
  };
  const facts = toFacts(standalone ? {
    ...data,
    root: {
      ...data.root,
      state: data.root.state ?? data.children[0].state,
      state_reason: data.root.state_reason ?? data.children[0].state_reason,
      closed_at: data.root.closed_at ?? data.children[0].closed_at,
      comments: data.children[0].comments,
    },
  } : data, now, {
    ...(online?.charter !== undefined ? { charter: online.charter } : {}),
    childOptions,
  });
  const dependencyCache = online?.dependencyCache ?? new Map();
  const timelineCache = online?.timelineCache ?? new Map();
  const depMergedAtCache = online?.depMergedAtCache ?? new Map();
  const memoGh = Object.assign((args) => {
    if (args[0] === 'api' && args.length === 2 && /\/timeline\?/.test(args[1])) {
      if (!timelineCache.has(args[1])) timelineCache.set(args[1], activeGh(args));
      return timelineCache.get(args[1]);
    }
    return activeGh(args);
  }, { owner: activeGh.owner, __login: activeGh.__login });

  let earlyStatus;
  for (const child of facts.children) {
    const { repo, number: issueNumber } = parseIssueRef(child.ref);
    if (child.pr_problem) continue;
    if (!child.pr && !data.prs.some(p => p.task_ref === child.ref) && child.events.some(e => e.pr) && pullDeclaration(data.children.find(c=>c.ref === child.ref)?.body).pr_repo) {
      child.pr_problem = '已登记 PR 但时间线缺少关联';
      continue;
    }
    const wait = child.events?.findLast(e => e.type === 'waiting');
    if (wait?.external && !child.closed && !child.pr?.merged && child.pr?.head === wait.head) {
      try {
        const assigned = child.events.findLast(e => ['dispatch','withdraw'].includes(e.type));
        child.recovery = !assigned || assigned.type === 'withdraw' || Date.parse(assigned.at) > Date.parse(wait.at)
          ? { state: 'unknown' } : externalRecovery(gh, wait, child.pr, readCheckRuns);
        if (child.recovery.state === 'resolved') {
          const pr = child.pr;
          const list = checkedRuns.get(pr.repo + '#' + pr.number + '@' + pr.head)?.check_runs ?? [];
          child.recovery.progress = list.some(run => run.head_sha === pr.head && wait.external.checks.includes(run.name)
            && Date.parse(run.started_at ?? run.completed_at) > Date.parse(child.recovery.at));
        }
      } catch {
        child.recovery = { state: 'unknown' };
      }
    }
    const stage = selectStage(child, facts.root, facts.charter);
    const direct = facts.charter?.mode === 'direct' && facts.root?.toLowerCase() === child.ref?.toLowerCase();
    const assigned = child.events?.findLast(e => ['dispatch', 'withdraw'].includes(e.type));
    if (!child.closed && !child.pr?.merged && assigned?.type === 'dispatch' && assigned.note === '预开工') {
      try {
        const task = readIssue(memoGh, repo, issueNumber);
        const deps = parseDeps(sectionText(splitSections(task.body), '依赖'), repo, child.ref);
        const required = [...new Set([...deps.hard, ...deps.after])];
        const base = child.pr?.base ?? parseHeader(splitSections(task.body),repo).base_ref ?? 'main';
        if (isParked(task.labels) || task.labels?.some(l => (l.name ?? l) === 'hold')) {
          child.waiting_user = true;
          continue;
        }
        const pending = [], reviews = [], problems = [], updates = [];
        const open = new Map();
        const pulls = (r, options) => {
          if (!open.has(r)) open.set(r, batch.selectOpenTaskPrs(memoGh, r, options));
          return open.get(r);
        };
        for (const dep of required) {
          const status = batch.selectDepStatus(memoGh, dep, pulls, deps.completed);
          if (!status.ok) {
            const upstream = parseIssueRef(dep);
            const upstreamTask = readIssue(memoGh, upstream.repo, upstream.number);
            const { prs: rows, declared, mismatch } = batch.taskPulls(dep, upstreamTask, pulls, ghAuthors(memoGh));
            if (mismatch) {
              problems.push(dep + ' 草稿来源或分支变化，请核实');
              continue;
            }
            const original = assigned.drafts?.find(d => d.ref === dep);
            const [pull] = rows;
            if (status.reason !== 'open' || rows.length > 1 || (original && original.pr !== pull?.number)) {
              problems.push(dep + ' 前置撤回或状态异常');
            } else if (!pull && deps.hard.includes(dep)) {
              problems.push(dep + ' 原草稿不可用');
            } else {
              pending.push(dep);
              if (pull && assigned.drafts && batch.draftVersion(pull) !== original?.version) {
                if (!pull.author || !authorAllowed(pull.author, ghAuthors(memoGh)) ||
                    (!declared && pull.sourceRepo?.toLowerCase() !== repo.toLowerCase()) || !pull.branch || !pull.head ||
                    pull.base !== base) problems.push(dep + ' 草稿来源或分支变化，请核实');
                else updates.push({dep,pr:pull.number,version:batch.draftVersion(pull)});
              }
            }
            continue;
          }
          const review = batch.upstreamReview(memoGh, [dep], child.events, child.pr?.head, child.pr?.number);
          if (!review?.head) problems.push(dep + ' 无法核实实际合入或当前分支');
          else reviews.push(...review.reviews);
        }
        if (!required.length && assigned.drafts?.length) problems.push('前置已从任务移除，核实依赖');
        child.deps = { pending, reviews, problems, updates, ready: required.length > 0 &&
          !pending.length && !problems.length && reviews.every(r => r.ok) };
        const first = reviews.find(r => !r.decision);
        if (first) child.deps.review = first.head;
      } catch {
        child.deps = { ready: false, problems: ['暂时无法核实上游合入记录'] };
      }
    }
    if (online?.ownerOnly) continue;
    if (stage.stage === 'not_started' && !direct) {
      try {
        const rawChild = data.children.find((entry) => entry.ref === child.ref);
        const isSafeRawBody = rawChild
          && !rawChild.truncated
          && typeof rawChild.body === 'string'
          && rawChild.body !== '[REDACTED]'
          && !rawChild.body.includes('[EMAIL]');
        const hasRawUser = Boolean(rawChild && Object.hasOwn(rawChild, 'user'));
        let taskBody;
        let taskUser;
        if (isSafeRawBody && hasRawUser) {
          taskBody = rawChild.body;
          taskUser = rawChild.user;
        } else {
          const liveIssue = readIssue(activeGh, repo, issueNumber);
          taskBody = liveIssue.body;
          taskUser = liveIssue.user?.login ?? null;
        }
        const sections = splitSections(taskBody);
        const rawComments = Array.isArray(rawChild?.comments) && !rawChild.comments.some((c) => c?.body === '[REDACTED]')
          ? rawChild.comments
          : readIssueComments(activeGh, repo, issueNumber);
        const nowMs = Date.parse(now);
        const taskComments = Number.isFinite(nowMs)
          ? rawComments.filter((c) => !c?.created_at || Date.parse(c.created_at) <= nowMs)
          : rawComments;
        const uiConfirm = evaluateUiConfirm({
          issue: { user: taskUser, body: taskBody },
          sections,
          comments: taskComments,
        });
        if (uiConfirm) {
          child.ui_confirm = { tier: uiConfirm.tier, missing: uiConfirm.missing, reason: uiConfirm.reason };
        } else if (isUiConfirmOwner(taskUser)) {
          const uiTier = parseUiTier(sectionText(sections, '界面与交互预期'));
          if (uiTier === 'style' || uiTier === 'interaction') {
            const mockup = parseUiMockup(sectionText(sections, '界面稿'));
            const confirm = mockup ? findUiConfirmComment(taskComments, mockup.version) : null;
            if (confirm?.created_at) child.ui_confirmed_at = confirm.created_at;
          }
        }
        const { hard, after, completed } = parseDeps(sectionText(sections, '依赖'), repo, child.ref);
        const includeAfter = Boolean(facts.charter?.early_start && facts.charter.conflict.same_file === 'serial');
        const required = includeAfter ? [...hard, ...after] : hard;
        const blockers = batch.mergeDependencyBlockers({
          gh: memoGh, repo, number: issueNumber, body: '', taskRef: child.ref, taskBody, cache: dependencyCache, includeAfter,
        });
        if (blockers.length > 0) {
          child.deps = { ready: false, blockers, last_merged_at: null };
          if (facts.charter?.early_start && !child.ui_confirm) {
            // 检查未完成时 gh pr checks 会非零退出，只影响对应的预开工资格。
            earlyStatus ??= batch.batchStatus({ gh, issueRef: rootRef, owner: online?.login });
            const item = earlyStatus.items.find(i => i.ref === child.ref);
            const heads = item?.early_upstreams?.map(u => u.head);
            if (earlyStatus.dispatch_budget > 0 && heads?.length && heads.every(Boolean)) {
              child.deps.early_heads = heads.sort();
            }
          }
        } else if (required.length === 0) {
          child.deps = { ready: true, last_merged_at: null };
        } else {
          const mergedTimes = required
            .map((dep) => {
              if (completed.has(dep.toLowerCase())) {
                const { repo, number } = parseIssueRef(dep);
                if (memoGh(['api', 'repos/' + repo + '/issues/' + number])?.pull_request) {
                  return memoGh(['api', 'repos/' + repo + '/pulls/' + number])?.merged_at;
                }
              }
              return readMergedDepAt(memoGh, dep, data, depMergedAtCache, timelineCache);
            })
            .filter(Boolean)
            .sort((a, b) => Date.parse(a) - Date.parse(b));
          child.deps = { ready: true, last_merged_at: mergedTimes.at(-1) ?? null };
        }
      } catch (error) {
        if (error instanceof PlanError) {
          child.deps = { ready: false, blockers: [`无法解析依赖：${error.message}`], last_merged_at: null };
        } else {
          throw error;
        }
      }
      continue;
    }
    if (!child.closed && !child.pr?.merged) {
      if (child.pr && !child.pr.closed_unmerged) {
        const rawPr = data.prs.find((p) => p.task_ref === child.ref && p.number === child.pr.number);
        const prRepo = child.pr.repo ?? rawPr?.repo ?? repo;
        if (!child.pr.draft && requiresReviewThreadResolution(prRepo)) {
          const res = readUnresolvedReviewThreads(gh, prRepo, child.pr.number);
          child.pr.unresolved_review_threads = res.ok ? res.count : null;
          if (prRepo.toLowerCase() !== repo.toLowerCase() && (!res.ok || res.head !== child.pr.head ||
              res.state !== 'OPEN' || res.isDraft !== false)) {
            child.pr_problem = '跨仓评审或版本待核';
            continue;
          }
        }
      }
    }
    if (!child.pr || child.pr.draft || child.closed || child.pr.merged) continue;
    const { pr } = child;
    // 现读以 GitHub 的 PR head 为准，提交时间线可能含时间晚于本轮的提交。
    pr.head = data.prs.find((p) => p.task_ref === child.ref && p.number === pr.number)?.head_sha ?? null;
    const pullRepo = pr.repo ?? repo;
    const route = mergeRoute(pullRepo);
    if (!route && pullRepo.toLowerCase() !== repo.toLowerCase()) continue;
    const hasMergeRequest = route === 'partner' && Boolean(currentMergeRequest(child, pr));
    if (stage.stage !== 'merge_ready' && !hasMergeRequest) continue;
    try {
      const live = details.get('repos/' + pullRepo + '/pulls/' + pr.number) ?? online?.openPull(pullRepo, pr.number) ?? activeGh(['api', `repos/${pullRepo}/pulls/${pr.number}`]);
      if (live.state !== 'open' || live.draft || live.head?.sha !== pr.head || live.base?.ref !== pr.base) {
        pr.merge_blockers = ['本轮读取期间 PR 状态变化'];
        continue;
      }
      const task = readIssue(activeGh, repo, issueNumber);
      pr.merge_blockers = batch.mergeDependencyBlockers({ gh: memoGh, repo: pullRepo, number: pr.number, body: live.body, taskRef: child.ref, taskBody: task.body, cache: dependencyCache });
      if (route === 'partner') {
        pr.auto_queued = Boolean(pr.label_at) && isMivoAutoQueued({
          repo: pullRepo, number: pr.number, base: pr.base, body: live.body, author: live.user?.login,
        });
      }
      const latestSelfCheck = direct
        ? child.events.filter((event) => event.type === 'prereview'
          && event.head && event.head === pr.head).at(-1)
        : null;
      const selfCheck = latestSelfCheck
        && /(?:审查\s*[:：]?\s*(?:通过|放行)|review\s*:?\s*(?:pass|passed|success))/i.test(String(latestSelfCheck.note ?? ''))
        && /e2e\s*[:：]?\s*(?:通过|pass(?:ed)?|success)/i.test(String(latestSelfCheck.note ?? ''))
        && !/(?:审查|review)[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)|e2e[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)/i.test(String(latestSelfCheck.note ?? ''))
        ? latestSelfCheck : null;
      if ((direct || route === 'self')
        && !pr.merge_blockers.length && pr.head && (direct ? Boolean(selfCheck) : stage.pass?.head === pr.head)) {
        pr.checks_green = checksGreen(activeGh, pullRepo, pr.head, readCheckRuns);
      }
    } catch (error) {
      const syntaxError = error instanceof PlanError || (error instanceof batch.BatchError && /合并顺序/.test(error.message));
      if (pullRepo.toLowerCase() !== repo.toLowerCase()) {
        child.pr_problem = '跨仓合入条件读取失败';
        onlineErrors.delete(error);
        continue;
      }
      if (online && !syntaxError) throw error;
      pr.merge_blockers = [`无法确认合并条件：${error.message}`];
    }
  }
  if (onlineErrors.size) throw onlineErrors.values().next().value;
  return facts;
}

export function searchRoots(gh, login, installationOwner, now = nowIso()) {
  const scope = installationOwner === 'xindong' ? ' org:xindong' : installationOwner ? ' user:PraiseZhu' : '';
  const nowMs = Date.parse(now);
  const closedSinceDate = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) - CLOSED_LOOKBACK_MS).toISOString().slice(0, 10);
  const queries = [
    { q: `is:issue is:open author:${login} label:总issue${scope}`, fromCharterSearch: false, fromClosedCharterSearch: false },
    { q: `is:issue is:open author:${login} -label:总issue -label:子issue "批准执行章程" in:comments${scope}`, fromCharterSearch: true, fromClosedCharterSearch: false },
    { q: `is:issue is:closed author:${login} "批准执行章程" in:comments closed:>=${closedSinceDate}${scope}`, fromCharterSearch: false, fromClosedCharterSearch: true },
  ];
  const byRef = new Map();
  for (const { q, fromCharterSearch, fromClosedCharterSearch } of queries) {
    const res = gh(['api', `search/issues?q=${encodeURIComponent(q)}&per_page=100`]);
    for (const issue of res?.items ?? []) {
      if (fromClosedCharterSearch) {
        const closedMs = Date.parse(issue.closed_at);
        if (!Number.isFinite(closedMs)) continue;
        if (Number.isFinite(nowMs) && nowMs - closedMs > CLOSED_LOOKBACK_MS) continue;
      }
      const repo = String(issue.repository_url ?? '').split('/').slice(-2).join('/');
      if (fromCharterSearch || fromClosedCharterSearch) {
        const hasChildLabel = (issue.labels ?? []).some((l) => String(l?.name ?? l).toLowerCase() === '子issue');
        if (hasChildLabel || declaredParent(issue.body, repo)) continue;
      }
      const ref = `${repo}#${issue.number}`;
      const key = ref.toLowerCase();
      if (!byRef.has(key)) byRef.set(key, { ref, issue, fromCharterSearch, fromClosedCharterSearch });
    }
  }
  return [...byRef.values()].sort((left, right) => (left.ref < right.ref ? -1 : Number(left.ref > right.ref)));
}

// 轻量闭单事实：只基于 issue 与评论算 direct 收尾交接（不查 sub_issues/timeline/PR，state_reason 为 not_planned/duplicate 时直接排除）。
function closedRootFacts({ ref, number, issue, comments, login, now, charter }) {
  const closedIssue = {
    ref,
    number,
    title: issue.title ?? '',
    user: issue.user?.login ?? null,
    state: issue.state ?? 'closed',
    state_reason: issue.state_reason ?? null,
    created_at: issue.created_at ?? null,
    closed_at: issue.closed_at ?? null,
    body: '',
    truncated: false,
    comments: (comments ?? []).map((c) => ({
      id: c.id ?? null,
      user: c.user?.login ?? null,
      created_at: c.created_at ?? null,
      body: String(c.body ?? ''),
      truncated: false,
    })),
  };
  return toFacts({
    login,
    captured_at: now,
    root: closedIssue,
    children: charter?.mode === 'direct' ? [closedIssue] : [],
    prs: [],
  }, now);
}

function installationBudget(counted, calls, deadline, coreRemaining) {
  const core = counted(['api', 'rate_limit'])?.resources?.core;
  if (!Number.isSafeInteger(core?.remaining) || !Number.isSafeInteger(core?.reset) || core.remaining < 0 || core.reset <= 0) {
    reject(`读不到 owner ${counted.owner} 的 GitHub REST core 额度或重置时间`);
  }
  const quota = core.remaining < CORE_THRESHOLD
    ? { remaining: core.remaining, threshold: CORE_THRESHOLD, reset_at: new Date(core.reset * 1000).toISOString() }
    : null;
  let stopReason;
  const gh = (args) => {
    if (quota) reject(`owner ${counted.owner} 安装额度低于 ${CORE_THRESHOLD} 次，跳过该安装覆盖的仓`);
    if (stopReason) reject(stopReason);
    if (performance.now() >= deadline) reject('本轮 GitHub 读取已到 520 秒上限');
    if (coreRemaining() <= CORE_RESERVE || core.remaining - (calls.total - 1) <= CORE_RESERVE) {
      reject(`owner ${counted.owner} 接近 GitHub core 额度预留线（${CORE_RESERVE} 次），停止读取`);
    }
    try {
      return counted(args);
    } catch (error) {
      if (/API rate limit exceeded|secondary rate limit/i.test(error.message)) stopReason = error.message;
      throw error;
    }
  };
  return { gh, quota, login: ghLogin(counted) };
}

// 只保留上轮命中的根。设备分工或账号变化时，旧判定全部失效。
function rootCache(file, context) {
  const scope = createHash('sha256').update(JSON.stringify(context)).digest('hex');
  let previous = {};
  const entries = {};
  if (file) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data?.version === 1 && data.scope === scope && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
        previous = data.entries;
      }
    } catch { /* 缺失或不可读时照常查 GitHub */ }
  }
  return {
    previous, entries,
    save() {
      if (!file) return;
      try { writeJsonAtomic(file, { version: 1, scope, entries }); }
      catch { /* 写缓存失败不影响本轮对账 */ }
    },
  };
}

export function reconcileSearch({ gh, login, installationOwner, now, selfDevice = null, reconcileDevices = [], remoteRunner = undefined, watch = false, cacheFile = null }) {
  const cache = rootCache(cacheFile, [installationOwner, login, selfDevice, reconcileDevices, deviceAliasForId(selfDevice)]);
  const runs = [];
  const skipped = [];
  const otherDeviceRoots = [];
  let parked = 0;
  let cacheHits = 0;
  const authors = ghAuthors(gh, login);
  const openPull = openPullsByRepo(gh);
  const checksByHead = new Map();
  const checkRuns = (endpoint) => {
    if (!checksByHead.has(endpoint)) checksByHead.set(endpoint, gh(['api', endpoint]));
    return checksByHead.get(endpoint);
  };
  const dependencyCache = new Map();
  const timelineCache = new Map();
  const depMergedAtCache = new Map();
  const roots = searchRoots(gh, login, installationOwner, now);
  // 只补查曾实际读到等待的闭单。到期前不扩大全局搜索，读取失败保留下一轮重试。
  const found = new Set(roots.map(root => root.ref.toLowerCase()));
  for (const [ref, entry] of Object.entries(cache.previous)) {
    if (!entry?.waiting_until || found.has(ref.toLowerCase())) continue;
    const age = Date.parse(now) - Date.parse(entry.closed_at);
    if (!Number.isFinite(age) || age > 2 * CLOSED_LOOKBACK_MS) continue;
    // 等待可能改期，复查时以最新评论为准。
    roots.push({ ref, fromClosedCharterSearch: true });
  }
  for (const { ref, issue: listed, fromCharterSearch, fromClosedCharterSearch } of roots) {
    const old = cache.previous[ref];
    try {
      const { repo, number } = parseIssueRef(ref);
      const issue = listed ?? gh(['api', `repos/${repo}/issues/${number}`]);
      if (!listed && (issue.state !== 'closed' || issue.closed_at !== old.closed_at)) continue;
      if (isParked(issue.labels)) {
        if (old?.waiting_until) cache.entries[ref] = old;
        parked += 1;
        continue;
      }
      const updated = issue.updated_at;
      const cacheable = typeof updated === 'string' && Number.isFinite(Date.parse(updated));
      // 闭单即使没有新评论，跨过交接期限也必须重新判断。
      const overdue = Date.parse(now) - Date.parse(issue.closed_at) >= DEADLINES.root_handoff.minutes * 60_000;
      const kind = fromClosedCharterSearch ? (overdue ? 'closed-due' : 'closed') : fromCharterSearch ? 'single' : 'group';
      function skip(decision) {
        if (cacheable) cache.entries[ref] = { updated_at: updated, kind, decision };
        if (decision === 'other') otherDeviceRoots.push(ref);
        if (decision === 'missing' && fromCharterSearch) skipped.push({ root: ref, reason: '评论中未读到有效运行章程' });
      }
      if (cacheable && old?.updated_at === updated && old.kind === kind &&
          (old.decision === 'other' || old.decision === 'missing' || (fromClosedCharterSearch && old.decision === 'closed'))) {
        cacheHits += 1;
        skip(old.decision);
        continue;
      }
      const comments = readComments(gh, `repos/${repo}/issues/${number}/comments`);
      const charter = selectCharter(comments, authors, { warnFallback: true });
      if (!charter) {
        skip('missing');
        continue;
      }
      if (fromClosedCharterSearch && charter.mode !== 'direct') {
        skip('closed');
        continue;
      }
      let ownerOnly = false;
      let localChildRefs = null;
      let rootGh = gh;
      // 定时脚本仅能叫醒本机会话。异机直派只在 BUILD 所在机补读有卡住事件的任务。
      const localLead = shouldReadRootOnThisDevice(charter, { selfDevice, reconcileDevices });
      const buildOnly = !localLead && !fromClosedCharterSearch && charter.mode === 'direct'
        && charter.acceptor_session?.startsWith(selfDevice + '::')
        && selectChildEvents(comments, ref, authors).some(event => (event.type === 'blocked' || event.external));
      if (!localLead && !buildOnly) {
        const leadSession = String(charter?.lead_session ?? '');
        const leadDevice = leadSession.includes('::') ? leadSession.split('::')[0] : null;
        const leadOnOtherReconcileDevice = Boolean(leadDevice && reconcileDevices.includes(leadDevice));
        const selfAlias = selfDevice ? deviceAliasForId(selfDevice) : null;
        if (fromClosedCharterSearch || charter.mode === 'direct' || !leadOnOtherReconcileDevice || !selfAlias) {
          skip('other');
          continue;
        }
        if (fromCharterSearch) {
          if (!activeDispatchMatchesSelf(comments, ref, authors, { selfDevice, selfAlias })) {
            skip('other');
            continue;
          }
          ownerOnly = true;
          localChildRefs = new Set([ref.toLowerCase()]);
        } else {
          const probeCache = new Map();
          const cachedGh = Object.assign((args) => {
            const key = args.join(' ');
            if (probeCache.has(key)) return probeCache.get(key);
            const value = gh(args);
            probeCache.set(key, value);
            return value;
          }, { owner: gh.owner, __login: gh.__login });
          const subPath = `repos/${repo}/issues/${number}/sub_issues?per_page=100`;
          const subs = cachedGh(['api', subPath]);
          const openSubs = (Array.isArray(subs) ? subs : []).filter((s) => s?.state !== 'closed');
          const matchingSubs = [];
          for (const sub of openSubs) {
            const subRepo = String(sub.repository_url ?? '').split('/').slice(-2).join('/');
            if (!/^[^/]+\/[^/]+$/.test(subRepo)) continue;
            const subRef = `${subRepo}#${sub.number}`;
            const subComments = readComments(cachedGh, `repos/${subRepo}/issues/${sub.number}/comments`);
            if (activeDispatchMatchesSelf(subComments, subRef, authors, { selfDevice, selfAlias })) {
              matchingSubs.push(sub);
            }
          }
          // 子单可能独立改派，不能仅凭根的更新时间复用探测结果。
          if (matchingSubs.length === 0) {
            otherDeviceRoots.push(ref);
            continue;
          }
          ownerOnly = true;
          localChildRefs = new Set(matchingSubs.map((s) => `${String(s.repository_url ?? '').split('/').slice(-2).join('/')}#${s.number}`.toLowerCase()));
          probeCache.set(`api ${subPath}`, matchingSubs);
          rootGh = cachedGh;
        }
      }
      const listedIssue = typeof issue.body === 'string' || issue.body === null ? issue : null;
      const ownerOnlyCharter = ownerOnly
        ? selectCharter(comments, authors, { resolveRemote: true, ...(remoteRunner ? { remoteRunner } : {}) })
        : undefined;
      const observations = {};
      const facts = fromClosedCharterSearch
        ? closedRootFacts({ ref, number, issue, comments, login, now, charter })
        : readFacts({
          gh: rootGh, rootRef: ref, now,
          online: {
            login, issue: listedIssue, comments, openPull, checkRuns, observations, previous: old?.observations,
            dependencyCache, timelineCache, depMergedAtCache,
            selfDevice, reconcileDevices, ownerOnly,
            ...(ownerOnly ? { charter: ownerOnlyCharter } : {}),
            ...(remoteRunner ? { remoteRunner } : {}),
          },
        });
      if (facts.charter) {
        if (Object.keys(observations).length) cache.entries[ref] = { observations };
        const reconciled = reconcile(facts);
        if (fromClosedCharterSearch) {
          const wait = facts.root_waiting;
          if (wait && Date.parse(wait.at) >= Date.parse(issue.closed_at) && Date.parse(now) < Date.parse(wait.until)) {
            cache.entries[ref] = { closed_at: issue.closed_at, waiting_until: wait.until };
          } else if (reconciled.due.length === 0) {
            skip('closed');
          }
          if (reconciled.due.length === 0) continue;
        }
        const buildHere = !selfDevice || !reconcileDevices.length || facts.charter.acceptor_session?.startsWith(selfDevice + '::');
        const buildDue = reconciled.due.filter(item => item.target === 'build' && buildHere);
        if (buildOnly && !buildDue.length) continue;
        const filteredChildren = ownerOnly
          ? reconciled.children.filter((c) => localChildRefs.has(String(c.ref ?? '').toLowerCase()))
          : reconciled.children;
        const filteredDue = ownerOnly
          ? reconciled.due.filter((item) => item.target === 'owner' && localChildRefs.has(String(item.ref ?? '').toLowerCase()))
          : reconciled.due.filter(item => item.target !== 'build' && !buildOnly);
        const rawLeadSession = facts.charter.lead_session;
        const safeLeadSession = ownerOnly && (
          typeof rawLeadSession !== 'string'
          || rawLeadSession.endsWith('::skip-peer-reconcile')
          || isLeadSessionRef(rawLeadSession)
        ) ? null : rawLeadSession;
        runs.push({
          ...reconciled,
          children: filteredChildren,
          due: filteredDue,
          ...(ownerOnly ? { owner_only: true } : {}),
          mode: facts.charter.mode ?? 'lead',
          lead_session: safeLeadSession,
          acceptor_session: facts.charter.acceptor_session ?? null,
        });
        const run = runs.at(-1);
        if (watch) run.watch = buildOnly ? [] : prWatch(run, facts);
        // tick 按 run.lead_session 投递非 owner 动作。隔离 BUILD 的收件地址，
        // 保留原执行会话的探活、冲突提醒和失败回退地址。
        if (buildDue.length) {
          // 异机扫描可能只拿到路由占位符。只为到期提醒回查，不改变原来的投递目标。
          const usable = value => isSafeChildSessionValue(value) && !/(^|::)skip-peer-reconcile$/.test(value);
          const resolved = usable(rawLeadSession) ? rawLeadSession
            : selectCharter(comments, authors, { resolveRemote: true, remoteRunner })?.lead_session;
          const due = buildDue.map(item => {
            const child = run.children.find(c => c.ref === item.ref);
            const address = [resolved, child?.session].find(usable);
            if (address) return { ...item, owner_session: address };
            // 常规扫描跳过同伴设备。章程未命中时，只回查本次派发指定的设备和槽位。
            const slot = parseChildSessionRef(child?.session);
            const device = slot?.deviceAlias && deviceIdForAlias(slot.deviceAlias);
            if (!device || device === selfDevice || slot.slot === null) return { ...item, owner_session: null };
            const hit = lookupRemoteChildSession(slot.deviceAlias, item.ref, slot.sessionToken, { remoteRunner });
            const full = hit && !isRawAddress(hit) ? `${device}::${hit}` : hit;
            return { ...item, owner_session: usable(full) && full.startsWith(device + '::') ? full : null };
          });
          const delivery = { ...run, due, lead_session: run.acceptor_session, acceptor_session: null };
          if (watch) delivery.watch = [];
          if (buildOnly) runs.pop();
          runs.push(delivery);
        }
      } else if (fromCharterSearch) skipped.push({ root: ref, reason: '评论中未读到有效运行章程' });
    } catch (error) {
      if (old?.waiting_until) cache.entries[ref] = old;
      skipped.push({ root: ref, reason: error.message });
    }
  }
  cache.save();
  return { runs, skipped, parked, cache_hits: cacheHits, other_device_roots: otherDeviceRoots };
}

// cli

// 搜索只覆盖已配置的安装。外仓只为声明的 PR 查询临时分配额度，不进入搜索列表。
export function searchReader({ installationOwner, installationOwners, budgets, failures, externalBudget }) {
  return command => {
    const target = installationOwner ? githubOwner(command, installationOwner) : null;
    const match = installationOwners.find(candidate => candidate?.toLowerCase() === target?.toLowerCase());
    if (target && !match && isPullRead(command)) return externalBudget(target).gh(command);
    const selected = budgets.get(match ?? target);
    if (!selected) reject(failures.get(match ?? target) ?? `对账未配置 owner ${target} 的安装额度`);
    return selected.gh(command);
  };
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const fixture = typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null;
  const now = typeof args.now === 'string' ? args.now : nowIso();
  try {
    if (args['roots-from-search'] === true) {
      const deadline = performance.now() + ROUND_BUDGET_MS;
      const timeout = () => Math.max(1, Math.min(REQUEST_TIMEOUT_MS, Math.ceil(deadline - performance.now())));
      const selfDevice = String(process.env.APPROVE_EXEC_SELF_DEVICE ?? '').trim() || null;
      const reconcileDevices = parseReconcileDevices(process.env.APPROVE_EXEC_RECONCILE_DEVICES);
      const requestedOwner = typeof args.owner === 'string'
        ? args.owner
        : (process.env.APPROVE_EXEC_OWNER || null);
      const searchOwner = fixture ? null : (requestedOwner ?? DEFAULT_OWNER);
      const installationOwners = fixture ? [null] : INSTALLATION_OWNERS;
      const budgets = new Map();
      const installationCalls = [];
      const failures = new Map();
      const result = {
        ok: true,
        at: now,
        runs: [],
        skipped: [],
        parked: 0,
        cache_hits: 0,
        ...(selfDevice ? { other_device_roots: [] } : {}),
        calls: { total: 0, by_repo: {}, other: 0 },
      };
      const recordFailure = (installationOwner, error) => {
        if (fixture) throw error;
        failures.set(installationOwner, error.message);
        result.skipped.push({ owner: installationOwner, reason: error.message });
      };
      for (const installationOwner of installationOwners) {
        let remaining = Infinity;
        const { gh, calls } = countGhCalls(ghRunner(fixture, {
          externalPullReads: true, timeout,
          ...(installationOwner ? { owner: installationOwner } : {}),
          onCoreRemaining: (value) => { remaining = value; },
        }));
        installationCalls.push(calls);
        try {
          budgets.set(installationOwner, installationBudget(gh, calls, deadline, () => remaining));
        } catch (error) {
          recordFailure(installationOwner, error);
        }
      }
      const rateLimits = [];
      const external = new Map();
      const externalBudget = owner => {
        const key = owner.toLowerCase();
        if (!external.has(key)) {
          if (performance.now() >= deadline) reject('本轮 GitHub 读取已到 520 秒上限');
          let remaining = Infinity;
          const { gh, calls } = countGhCalls(ghRunner(null, {
            owner, timeout, externalBudget: true, onCoreRemaining: value => { remaining = value; },
          }));
          installationCalls.push(calls);
          external.set(key, installationBudget(gh, calls, deadline, () => remaining));
        }
        return external.get(key);
      };
      for (const [installationOwner, budget] of budgets) {
        if (budget.quota) {
          rateLimits.push(installationOwner ? { owner: installationOwner, ...budget.quota } : budget.quota);
          result.skipped.push({ owner: installationOwner ?? budget.login, reason: `安装额度低于 ${CORE_THRESHOLD}，跳过该安装覆盖的仓` });
          continue;
        }
        const gh = searchReader({ installationOwner, installationOwners, budgets, failures, externalBudget });
        try {
          const stateDir = process.env.APPROVE_EXEC_STATE_DIR || join(homedir(), '.claude', 'state', 'approve-exec');
          const run = reconcileSearch({
            watch: process.env.APPROVE_EXEC_TICK_MODE === "ring",
            cacheFile: fixture && !process.env.APPROVE_EXEC_STATE_DIR ? null : join(stateDir, `roots-${installationOwner ?? 'fixture'}.json`),
            gh,
            login: searchOwner ?? budget.login,
            installationOwner,
            now,
            selfDevice,
            reconcileDevices,
          });
          result.runs.push(...run.runs);
          result.skipped.push(...run.skipped);
          result.parked += run.parked;
          result.cache_hits += run.cache_hits;
          if (selfDevice) result.other_device_roots.push(...run.other_device_roots);
        } catch (error) {
          recordFailure(installationOwner, error);
        }
      }
      if (failures.size === installationOwners.length) {
        reject(installationOwners.map((owner) => `owner ${owner}：${failures.get(owner)}`).join('；'));
      }
      for (const calls of installationCalls) {
        result.calls.total += calls.total;
        result.calls.other += calls.other;
        for (const [repo, count] of Object.entries(calls.by_repo)) {
          result.calls.by_repo[repo] = (result.calls.by_repo[repo] ?? 0) + count;
        }
      }
      if (fixture && rateLimits.length) result.rate_limit = rateLimits[0];
      if (!fixture && rateLimits.length) result.rate_limits = rateLimits;
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    let facts;
    if (typeof args.replay === 'string') {
      if (typeof args.at !== 'string' || Number.isNaN(Date.parse(args.at))) reject('--replay 要配 --at <ISO 时间>');
      let data;
      try { data = JSON.parse(readFileSync(args.replay, 'utf8')); } catch (err) { reject(`读不了回放文件 ${args.replay}（${err.code ?? err.message}）`); }
      const charter = typeof args.charter === 'string' ? toCharter(JSON.parse(readFileSync(args.charter, 'utf8'))) : undefined;
      facts = toFacts(data, args.at, { charter });
    } else if (typeof args.root === 'string') {
      facts = readFacts({ gh: ghRunner(fixture, { externalPullReads: true, owner: typeof args.owner === 'string' ? args.owner : undefined }), rootRef: args.root, now });
    } else reject('要填 --root <owner/repo#号>、--replay <回放文件> --at <ISO> 或 --roots-from-search');
    const out = args.report === true ? { ok: true, root: facts.root, markdown: toReport(facts).markdown } : reconcile(facts);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[REJECT] ${err.message}\n`);
    return 2;
  }
}

function validDispatchRoute(route) {
  const nonempty = value => typeof value === 'string' && value.trim().length > 0;
  return nonempty(route) || (!Array.isArray(route) && nonempty(route?.agent) && nonempty(route?.model));
}

export function prWatch(run, facts) {
  if (facts.root_closed) return [];
  const jobs = [];
  const active = run.children.filter(c => !['merged', 'closed'].includes(c.stage));
  const { lead_session: lead, acceptor_session: build } = run;
  const { full } = parallelSlotState(facts.children, facts.charter, run.at);
  const direct = run.mode === 'direct';
  const asking = events => events.some(e => e.type === 'ask_lead' && !e.resolves && !events.some(a => a.resolves === e.id));
  // 以最后一次交接或 BUILD 验收为界。同一时刻的打回优先，重交后重新等待。
  const handoff = Date.parse(facts.handoff_at);
  const acceptance = Date.parse(facts.build_accept_at);
  const latestAcceptance = Number.isFinite(acceptance) && !(handoff > acceptance);
  if (!active.length && latestAcceptance && facts.build_accept_settled === true) return [];
  const settledAt = latestAcceptance
    ? (facts.build_accept_settled === true ? acceptance : NaN) : handoff;
  const handedOff = (c, child) => Number.isFinite(settledAt) && lastProgressAt(c, child) <= settledAt &&
    !child.events?.some(e => e.type === 'ask_lead' && Date.parse(e.at) > settledAt);
  const expected = c => {
    const child = facts.children.find(f => f.ref === c.ref);
    if (child?.deps?.ready === false && child.pr && (!waitingDraft(child, c.stage) || child.events?.some(e => e.type === 'verdict_pass'))) return false;
    if (!child || child.pr_problem || child.recovery || handedOff(c, child) || videoWaiting(child) || c.ui_confirm || child.pr?.pending_checks ||
        c.merge_blockers?.length || child.pr?.merge_blockers?.length) return false;
    const route = mergeRoute(child.pr?.repo ?? c.ref.split('#')[0]);
    // 合作仓直派的正文可能仍指向旧提交，以当前版本的交接事件为准。
    const queuedForMerge = route === 'partner'
      ? Boolean(currentMergeRequest(child, child.pr)) || (!direct && c.stage === 'merge_ready' && child.pr?.auto_queued === true)
      : Boolean(child.pr?.auto_queued);
    if (queuedForMerge) return false;
    if (direct && c.stage === 'in_review' && route === 'partner' && !child.pr?.label_at) {
      const rawLast = Date.parse(child.pr?.commits?.at(-1)?.at ?? child.pr?.ready_at ?? '');
      const lastCommit = Number.isFinite(rawLast) ? rawLast : -Infinity;
      if (!child.pr?.reviews?.some(review => Date.parse(review.at) > lastCommit)) return false;
    }
    if (c.stage === 'not_started') return direct || (!full && child.deps?.ready === true);
    const events = child.events ?? [];
    const lastProgress = lastProgressAt(c, child);
    // 重复报阻塞不重启计时，否则每次被叫醒后都会再次清空 idleSent。
    const firstBlocked = events.find(e => e.type === 'blocked' && !(lastProgress > Date.parse(e.at)));
    if (firstBlocked && !(Date.parse(run.at) - Date.parse(firstBlocked.at) >= 30 * 60 * 1000)) return false;
    const verdict = events.filter(e => e.type === 'verdict_pass').at(-1);
    return !(facts.charter?.conflict?.same_file !== 'parallel' && c.stage === 'accepted_draft' && verdict?.note?.startsWith('暂缓转正式：'));
  };
  const pulls = rows => rows.filter(c => c.pr).map(c => ({ repo: facts.children.find(f => f.ref === c.ref)?.pr?.repo ?? c.ref.split("#")[0], number: c.pr }));
  const progress = c => {
    const reviews = facts.children.find(f => f.ref === c.ref)?.pr?.reviews ?? [];
    return [c.ref, c.stage, c.pr && `未合 PR #${c.pr}，审查记录 ${reviews.length} 条，先查未解决线程`].filter(Boolean).join(' ');
  };
  const fingerprint = c => {
    const child = facts.children.find(f => f.ref === c.ref);
    const pr = child?.pr;
    return [c.ref, c.stage, c.since, pr?.head, pr?.commits?.at(-1)?.sha, pr?.commits?.at(-1)?.at,
      pr?.reviews?.length, lastProgressAt(c, child ?? {})];
  };
  if (!run.owner_only && !direct && lead && lead !== build) {
    const due = active.filter(c => {
      const child = facts.children.find(f => f.ref === c.ref);
      if (!child || videoWaiting(child)) return false;
      if (asking(child.events ?? [])) return !handedOff(c, child);
      return c.waiting_on === 'lead' && expected(c);
    });
    jobs.push({ address: lead, role: 'lead', build, ref: run.root, dispatched: false,
      expected: due.length > 0, progress: due.map(fingerprint),
      pulls: pulls(active), context: active.map(progress).join('；') });
  }
  for (const c of active) {
    const events = facts.children.find(f => f.ref === c.ref)?.events ?? [];
    const assigned = events.filter(e => ['dispatch', 'withdraw'].includes(e.type)).at(-1);
    if (assigned?.type === 'withdraw' || (!direct && (asking(events) || c.stage === 'awaiting_verdict')) || c.ui_confirm) continue;
    const address = run.mode === 'direct' ? lead : c.session;
    if (!address || address === build || (!assigned && run.mode !== 'direct')) continue;
    const matches = !assigned?.session || assigned.session === address ||
      (direct && assigned.session === address.split('::').at(-1));
    if (!direct && !matches) continue;
    const dispatched = matches && assigned?.type === 'dispatch' &&
      Boolean(assigned.session) && validDispatchRoute(assigned.route);
    const device = c.device || (c.device_alias && (deviceIdForAlias(c.device_alias) || c.device_alias))
      || (lead?.includes('::') ? lead.split('::')[0] : null);
    jobs.push({ address, device, progress: fingerprint(c),
      role: 'owner', build, ref: c.ref, dispatched, route: assigned?.route,
      expected: (direct || c.waiting_on === 'owner') && expected(c), pulls: pulls([c]), context: progress(c), lead });
  }
  return jobs;
}

// 只在确实要发续跑消息时读取，避免每轮为每张 PR 抓取评论正文。
export function resumeContext(job, reader) {
  const details = [job.context];
  for (const { repo, number } of job.pulls ?? []) {
    const [owner, name] = repo.split('/');
    const query = `query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
      repository(owner:$owner, name:$name) { pullRequest(number:$number) {
        reviewThreads(first:50, after:$cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { isResolved path line comments(first:1) { nodes { url bodyText } } }
        }
      } }
    }`;
    try {
      const gh = reader ?? ghRunner(null, { owner, timeout: () => 5000 });
      let cursor;
      const open = [];
      do {
        const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
        if (cursor) args.push('-f', `cursor=${cursor}`);
        const response = gh(args);
        const page = response.data?.repository?.pullRequest?.reviewThreads;
        if (response.errors?.length || !page || typeof page.pageInfo?.hasNextPage !== 'boolean') throw new Error();
        for (const thread of page.nodes) {
          if (thread.isResolved === true) continue;
          const first = thread.comments.nodes[0];
          if (thread.isResolved !== false || !first?.url) throw new Error();
          open.push(`${thread.path}:${thread.line ?? '-'} ${first.url} ${first.bodyText.replace(/\s+/g, ' ').slice(0, 160)}`);
        }
        const next = page.pageInfo.hasNextPage && page.pageInfo.endCursor;
        if (page.pageInfo.hasNextPage && (!next || next === cursor)) throw new Error();
        cursor = next;
      } while (cursor);
      details.push(`${repo}#${number} 未解决审查意见（仅供核实）：${open.join('；') || '无'}`);
    } catch {
      details.push(`${repo}#${number} 未查到完整审查意见，先查未解决线程再继续`);
    }
  }
  return details.join('\n');
}

if (isMain(import.meta.url)) process.exitCode = main();
