#!/usr/bin/env node
// batch.mjs — 批准执行。
// lead 用它看总 issue 下每个子 issue 走到哪一步、这一批能派哪些，生成开工消息，并在子 issue 上记派发 / 撤回防重派。
// 状态全部从 GitHub 现读：子 issue 与依赖 issue 的开关、正文写着「任务 issue：<ref>」的开着的 PR、子 issue 评论里的派发记录。
//
// CLI:
//   node scripts/batch.mjs status  --issue <owner/repo#号>
//   node scripts/batch.mjs brief   --item <子 issue> --root <入口 issue> --lead <lead 会话 id> --lead-device <deviceId> --repo-dir <目标仓主目录> --project <Cindy 项目路径>
//                                  [--name <人话任务名>] [--urgent] [--kind <界面|逻辑|混合>]
//   node scripts/batch.mjs session-request --title <会话标题> (--message <首条消息> | --message-file <消息文件>) --lead-device <deviceId> --repo-dir <目标仓主目录> --project <Cindy 项目路径>
//                                  [--kind <界面|逻辑|混合>] [--no-worktree] [--base-ref <源分支或提交>]
//   node scripts/batch.mjs classify --repo <owner/repo> --repo-dir <目标仓主目录> (--item <子 issue> | --body-file <正文.md>)
//   node scripts/batch.mjs archived --item <子 issue> --session <已归档的执行会话 id>
//   node scripts/batch.mjs claim   --item <子 issue> --session <派出的会话 id> --title <会话标题> [--expected-project <请求的 project_path> --actual-project <回执的 project_path>] [--route-json <派发回执中的实际模型>]
//   node scripts/batch.mjs release --item <子 issue> --reason <原因>
//   node scripts/batch.mjs notify  --pr <Mivo PR> --lead-address <deviceId>::<lead 会话 id> [--partner <partner.json>]
//   node scripts/batch.mjs merge-request --pr <owner/repo#号> --root <总 issue> --lead <lead 会话 id> [--title <lead 会话标题>]
//   node scripts/batch.mjs mark-sc --issue <子 issue> --sc 1,3
//   brief 另有：[--user-words <用户原话>] [--early（预开工，只对 status 列在 early_dispatchable 里的子 issue）] [--headroom-fixture <余量夹具.json>（测试用）]
//   公共：[--now <ISO>] [--gh-fixture <夹具.json>（测试用，代替 gh）]
// 输出：stdout 一行 JSON；exit 0 成功 / 2 拒绝（stderr 写原因）。
import { delivery, localKnowledge } from './lib/knowledge-delivery.mjs';
import { specialtySuffix } from './lib/specialty.mjs';
import { createHash } from 'node:crypto';
import { evaluatePassNote } from './lib/pass-record.mjs';
import { downstreamTarget, reviewDelivery } from './event.mjs';
import { receiptHelp, controller, dispatchGroup, verifyAuthor } from './lib/lead-route.mjs';
import { digestRoute, isOpus56 } from './lib/seat-check.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_RULE_HINT } from './lib/build-dispatch-footer.mjs';
import { isMain, nowIso, parseArgs } from './lib/common.mjs';
import { checkSplit, splitRow, SPLIT_FROM } from './lib/split-check.mjs';
import { CHOICE_HINT, hasChoiceScope, dependencyNotes, assertChildTemplate, assertRealEnv, evaluateUiConfirm, declaredParent, markScBody, parseDeps, parseHeader, pullDeclaration, parseIssueRef, pendingQuestions, sectionText, splitSections, toScList, toScope } from './lib/issue.mjs';
import { authorAllowed, ghAuthors, ghRunner, readIssue, readIssueComments, readRoot, readComments } from './lib/github.mjs';
import { sessionTitle } from './lib/session-title.mjs';
import { EVENT_MARK_RE, emit, parseEvents } from './event.mjs';
import { pilotModel } from './lib/lead-pilot.mjs';
import { baseAllowed, readRootCharter, selectCharter, pilotContext } from './charter.mjs';
import { formatRepoCardForDispatch, productSummary, readRepoCard } from './lib/repo-card.mjs';
import { isMivoAutoQueued, MIVO_NEW_REPO, MIVO_REPO, MIVO_REPOS, mergeReadyLabelForRepo, mergeRoute, selectChildEvents } from './lib/reconcile-rules.mjs';
import { checkPr } from './check-pr.mjs';
import { videoBatch, videoType, videoHeader, EXEC_KINDS, normalizeExecKind, classifyExecKind, checkDeclaredKind } from './lib/exec-kind.mjs';
import { isChildSessionRef, resolveChildSession, sameChildSessionValue } from './lib/session-ref.mjs';

const requireFromHere = createRequire(import.meta.url);
let cachedValves = null;
function loadValves() {
  if (!cachedValves) cachedValves = requireFromHere('../../build-accept/scripts/lib/valves.mjs');
  return cachedValves;
}

export class BatchError extends Error {}
const reject = (msg) => { throw new BatchError(msg); };

// 派发评论用独立前缀，避免被验收机误判为交接登记。
// 同时兼容旧写法（会话 <id>）、公开仓写法（本地会话 #<序号>）与带设备别名写法（local:<别名>@…）。
const DISPATCH_RE = /^批准执行派发：\S+ (\S+#\d+) → (?:会话 ((?:local:[a-z0-9._-]+@)?[\w-]+)|(?:local:([a-z0-9._-]+)@)?本地会话 #([1-9]\d*))/i;
const WITHDRAW_RE = /^批准执行撤回：\S+ (\S+#\d+)/;
const ARCHIVED_RE = /^批准执行归档：\S+ (\S+#\d+) (?:会话 ((?:local:[a-z0-9._-]+@)?[\w-]+)|(?:local:([a-z0-9._-]+)@)?本地会话 #([1-9]\d*))/i;
const DEFAULTS_PATH = join(dirname(fileURLToPath(import.meta.url)), '../config/defaults.json');
const SESSION_RE = /^[\w-]+$/;
const OPEN_PR_PAGES = 10;
const ADDRESS_RE = /^[0-9a-f]{64}::[\w-]+$/;
const PARTNER_PATH = join(homedir(), '.claude/skills/pr-merge/partner.json');
const directSelfCheckNote = (note) => {
  const text = String(note ?? '');
  return /(?:审查\s*[:：]?\s*(?:通过|放行)|review\s*:?\s*(?:pass|passed|success))/i.test(text)
    && /e2e\s*[:：]?\s*(?:通过|pass(?:ed)?|success)/i.test(text)
    && !/(?:审查|review)[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)|e2e[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)/i.test(text);
};

// helpers

const commentsPath = (ref) => { const { repo, number } = parseIssueRef(ref); return `repos/${repo}/issues/${number}/comments`; };
const dateOf = (now) => String(now).slice(0, 10);

function parseDispatchOrArchive(body, ref, options = {}) {
  const m = EVENT_MARK_RE.exec(body);
  if (m) {
    try {
      const payload = JSON.parse(m[1]);
      if (typeof payload?.ref === 'string' && payload.ref.toLowerCase() === ref.toLowerCase() && ['dispatch', 'withdraw', 'archived'].includes(payload.type)) {
        if (payload.type === 'withdraw') return { type: 'withdraw' };
        if (typeof payload.session === 'string' && payload.session) {
          return {
            type: payload.type,
            rawSession: payload.session,
            session: resolveChildSession(ref, payload.session, options),
          };
        }
      }
    } catch { /* 坏标记不采信 */ }
  }
  const d = DISPATCH_RE.exec(body);
  if (d && d[1].toLowerCase() === ref.toLowerCase()) {
    const rawSession = d[2] ?? (d[3] ? `local:${d[3].toLowerCase()}@local:${d[4]}` : `local:${d[4]}`);
    return { type: 'dispatch', rawSession, session: resolveChildSession(ref, rawSession, options) };
  }
  const w = WITHDRAW_RE.exec(body);
  if (w && w[1].toLowerCase() === ref.toLowerCase()) return { type: 'withdraw' };
  const a = ARCHIVED_RE.exec(body);
  if (a && a[1].toLowerCase() === ref.toLowerCase()) {
    const rawSession = a[2] ?? (a[3] ? `local:${a[3].toLowerCase()}@local:${a[4]}` : `local:${a[4]}`);
    return { type: 'archived', rawSession, session: resolveChildSession(ref, rawSession, options) };
  }
  return null;
}

/** 评论 → 该子 issue 当前有效的派发记录（最后一条派发之后没有撤回）。只认 login 本人发的评论。 */
export function activeDispatch(comments, ref, login, options = {}) {
  let current = null;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    if (!authorAllowed(c.user, login)) continue;
    const ev = parseDispatchOrArchive(String(c.body ?? ''), ref, options);
    if (!ev) continue;
    if (ev.type === 'dispatch') { current = { session: ev.session, comment_id: c.id ?? null, url: c.html_url ?? null }; continue; }
    if (ev.type === 'withdraw') current = null;
  }
  return current;
}

/** 评论 → 这个子 issue 派出过、还没记「批准执行归档」的会话（含已撤回的），按派发先后。lead 收工时据此归档。 */
export function unarchivedSessions(comments, ref, login, options = {}) {
  const entries = [];
  const seenSessions = new Set();
  const archivedKeys = new Set();
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    if (!authorAllowed(c.user, login)) continue;
    const ev = parseDispatchOrArchive(String(c.body ?? ''), ref, options);
    if (!ev) continue;
    if (ev.type === 'dispatch' && !seenSessions.has(ev.session)) {
      seenSessions.add(ev.session);
      entries.push({ rawSession: ev.rawSession, session: ev.session });
    }
    if (ev.type === 'archived') {
      archivedKeys.add(ev.rawSession);
      archivedKeys.add(ev.session);
    }
  }
  const archivedList = [...archivedKeys];
  return entries
    .filter((entry) => !archivedKeys.has(entry.rawSession)
      && !archivedKeys.has(entry.session)
      && !archivedList.some((key) => sameChildSessionValue(key, entry.session)))
    .map((entry) => entry.session);
}

/** 子 issue 首行「执行类型」的允许值（旧写法由 normalizeExecKind 兼容）。 */
export { EXEC_KINDS };

function loadDispatchConfig(config) {
  if (config != null) return config;
  try {
    return JSON.parse(readFileSync(DEFAULTS_PATH, 'utf8'));
  } catch (err) {
    reject(`无法读取执行会话配置 config/defaults.json（${err.message}）`);
  }
}

export function selectDispatchRoute(kind = null, config, leadDevice) {
  config = loadDispatchConfig(config);
  const device = config?.executionDevice ?? leadDevice;
  if (typeof device !== 'string' || !/^[a-f0-9]{64}$/.test(device)) {
    if (config?.executionDevice != null) reject('config/defaults.json 的 executionDevice 必须是执行电脑的 deviceId');
    reject('brief 需要 --lead-device（list_machines 里 isSelf 那台的 deviceId）');
  }
  const groups = config.modelGroups;
  for (const key of ['ui', 'logic', 'mixed']) {
    if (typeof groups?.[key] !== 'string' || !/^praise-[a-z0-9-]+$/.test(groups[key])) {
      reject(`config/defaults.json 的 modelGroups.${key} 必须是 praise-* 智能路由 id`);
    }
  }
  const normalized = kind == null ? '混合' : normalizeExecKind(kind);
  if (normalized === '视频') {
    if (groups.video !== 'video-make') reject('视频制作路由必须是 video-make');
    return { device: leadDevice, model_group: groups.video };
  }
  return { device, model_group: groups[{ 界面: 'ui', 逻辑: 'logic', 混合: 'mixed' }[normalized]] };
}

/**
 * brief 选执行电脑：
 * - 配了 executionDevice 时直接用它，不查机器余量；
 * - 未配时调用 valves.mjs 机器余量函数选 M3 MAX 或 M4 PRO；
 * - 两台都不满足时返回 { wait: true, reason }（不给 device）；
 * - 余量采集失败时退回 leadDevice，并标记 machine_check_unknown。
 */
export function selectBriefDevice({
  config,
  leadDevice,
  machineHeadroom,
  collectHeadroom,
} = {}) {
  const resolvedConfig = loadDispatchConfig(config);
  if (resolvedConfig?.executionDevice != null) {
    const device = resolvedConfig.executionDevice;
    if (typeof device !== 'string' || !/^[a-f0-9]{64}$/.test(device)) {
      reject('config/defaults.json 的 executionDevice 必须是执行电脑的 deviceId');
    }
    return {
      device,
      wait: false,
      machine_check_unknown: false,
      reason: '使用 config/defaults.json 的 executionDevice 覆盖，未查机器余量',
    };
  }
  if (typeof leadDevice !== 'string' || !/^[a-f0-9]{64}$/.test(leadDevice)) {
    reject('brief 需要 --lead-device（list_machines 里 isSelf 那台的 deviceId）');
  }
  let valves;
  try {
    valves = loadValves();
  } catch (err) {
    return {
      device: leadDevice,
      wait: false,
      machine_check_unknown: true,
      reason: `machine_check_unknown（无法加载机器余量模块，已退回 lead 所在电脑）：${err?.message ?? String(err)}`,
      metrics: null,
    };
  }
  const collect = collectHeadroom ?? valves.collectMachineHeadroom;
  let snapshot;
  if (machineHeadroom !== undefined) {
    snapshot = machineHeadroom;
  } else {
    try {
      snapshot = collect();
    } catch (err) {
      snapshot = { ok: false, error: err?.message ?? String(err) };
    }
  }
  const decision = valves.selectExecutionMachine(snapshot);
  if (!decision.wait) {
    if (typeof decision.device === 'string' && /^[a-f0-9]{64}$/.test(decision.device)) {
      return {
        device: decision.device,
        wait: false,
        machine_check_unknown: false,
        machine: decision.machine,
        host: decision.host,
        reason: decision.reason,
        metrics: decision.metrics,
      };
    }
    return {
      device: leadDevice,
      wait: false,
      machine_check_unknown: true,
      reason: `machine_check_unknown（未返回有效设备，已退回 lead 所在电脑）：${decision.reason}`,
      metrics: decision.metrics,
    };
  }
  if (decision.unknown) {
    return {
      device: leadDevice,
      wait: false,
      machine_check_unknown: true,
      reason: `machine_check_unknown（已退回 lead 所在电脑）：${decision.reason}`,
      metrics: decision.metrics,
    };
  }
  return {
    wait: true,
    machine_check_unknown: false,
    reason: decision.reason,
    metrics: decision.metrics,
  };
}

/** 某仓开着的 PR → { "<ref>": [{number, draft}] }，按正文里「任务 issue：<ref>」一行归到子 issue。 */
export function selectOpenTaskPrs(gh, repo, { external = false } = {}) {
  // 大型上游可能有数千个开放 PR。分页读完才可判定唯一，达到上限仍拒绝。
  const maxPages = external ? 100 : OPEN_PR_PAGES;
  const byRef = {};
  for (let page = 1; page <= maxPages; page++) {
    const batch = gh(['api', `repos/${repo}/pulls?state=open&per_page=100&page=${page}`]);
    if (!Array.isArray(batch)) reject(`读 ${repo} 开着的 PR 返回的不是数组（第 ${page} 页）`);
    for (const pr of batch) {
      const refs = taskRefs(pr.body);
      for (const line of String(pr.body ?? '').split('\n')) {
        const m = /^任务 issue：(\S+#\d+)$/.exec(line.trim());
        if (m) {
          const taskPr = { number: pr.number, ...(pr.head?.sha ? { head: pr.head.sha } : {}), draft: pr.draft === true, ...(pr.user ? { author: pr.user.login } : {}) };
          Object.defineProperties(taskPr, {
            uniqueTask: {value: refs.length === 1 && refs[0] === m[1]},
            sourceRepo: {value:pr.head?.repo?.full_name},
            branch: {value:pr.head?.ref}, base: {value:pr.base?.ref},
          });
          (byRef[m[1]] ??= []).push(taskPr);
        }
      }
    }
    if (batch.length < 100) return byRef;
  }
  reject(`${repo} 开着的 PR 超过 ${maxPages * 100} 个，无法确认哪些子 issue 已经有 PR`);
}

// 只有声明了 PR 仓才额外核对来源、作者和唯一任务行。
export function declaredPullMatches(pr, target, ref, login) {
  const refs = taskRefs(pr.body);
  return refs.length === 1 && refs[0] === ref && pr.user?.login && authorAllowed(pr.user, login)
    && pr.head?.repo?.full_name?.toLowerCase() === (target.source_repo ?? target.pr_repo).toLowerCase();
}

export function taskPulls(ref, issue, openPrsFor, login) {
  const { repo } = parseIssueRef(ref);
  const target = pullDeclaration(issue.body);
  const pullRepo = target.pr_repo ?? repo;
  const rows = openPrsFor(pullRepo, { external: pullRepo.toLowerCase() !== repo.toLowerCase() })[ref] ?? [];
  if (!target.pr_repo) return { prs: rows, repo };
  const source = (target.source_repo ?? pullRepo).toLowerCase();
  const prs = rows.filter(p => p.uniqueTask && p.author && authorAllowed(p.author, login)
    && p.sourceRepo?.toLowerCase() === source);
  return { prs, repo: target.pr_repo, declared: true, mismatch: rows.length > 0 && !prs.length };
}

// early start

/**
 * 预开工的上游：所需草稿须唯一可信，只约束合入顺序的前置可以稍后补齐，草稿即可，正式验收仍检查依赖合入。
 * 满足返回 [{ref, pr}]，任一不满足返回 null。
 */
export function draftVersion(pull) {
  return createHash('sha256').update(JSON.stringify([pull.number, pull.head, pull.branch, pull.base])).digest('hex').slice(0,40);
}

export function selectEarlyUpstreams({ gh, item, login, openPrsFor }) {
  const block = reason => {
    item.reason = reason;
    return null;
  };
  if (item.unverified_merge) return block('无法核实已声明合入的依赖');
  const ups = [];
  for (const dep of item.waiting_on ?? []) {
    const { repo, number } = parseIssueRef(dep);
    const task = readIssue(gh, repo, number);
    const { prs, declared, mismatch, repo: pullRepo } = taskPulls(dep, task, openPrsFor, login);
    if (mismatch) return block(dep + ' PR 来源不明或不同仓');
    if (item.wait_for_merge?.includes(dep)) return block(dep + ' 明确要求等合入后开工');
    if (!prs.length && item.order_only?.includes(dep)) {
      item.reason = dep + ' 没有开放 PR';
      continue;
    }
    if (!prs.length) return block(dep + ' 没有开放 PR');
    if (prs.length !== 1) return block(dep + ' 有 ' + prs.length + ' 个开放 PR，无法唯一定位');
    const { number: pr, head, author, sourceRepo } = prs[0];
    if (!author || !authorAllowed(author, login)) return block(dep + ' PR 作者不明或不可信');
    if (!declared && (sourceRepo?.toLowerCase() !== repo.toLowerCase() || repo.toLowerCase() !== parseIssueRef(item.ref).repo.toLowerCase())) {
      return block(dep + ' PR 来源不明或不同仓');
    }
    if (!item.release && prs[0].base) {
      const expected = parseHeader(splitSections(task.body ?? ''), repo).base_ref ?? 'main';
      if (prs[0].base !== expected || task.state !== 'open') return block(dep + ' 目标分支或任务状态变化');
    }
    const location = declared ? { pr_repo: pullRepo, source_repo: sourceRepo, branch: prs[0].branch } : {};
    if (item.backports?.includes(dep)) {
      if (!/^[a-f0-9]{40}$/i.test(head ?? '')) return block(dep + ' 缺回补提交');
      try {
        const current = gh(['api', `repos/${pullRepo}/pulls/${pr}`]);
        if (current.state !== 'open' || current.head?.sha !== head) return block(dep + ' 回补提交已变化');
      } catch {
        return block(dep + ' 无法核实回补提交');
      }
      ups.push({ ref: dep, pr, head, ...location, backport: true });
      continue;
    }
    ups.push({ ref: dep, pr, head, ...location, ...(item.release ? { waitOnly: true } : {}) });
  }
  return ups.length ? ups : null;
}

// status

/**
 * 依赖 issue 必须已关闭且未标「不做」，并且没有关联的开放 PR。
 * 只关 issue、PR 还开着不算合入。
 */
// 完成声明只用于选择核验方式。GitHub 的 issues 接口也会返回 PR。
export function confirmedMerged(gh, depRef) {
  const { repo, number, ref } = parseIssueRef(depRef);
  try {
    const issue = readIssue(gh, repo, number);
    if (issue?.state !== 'closed' || issue.state_reason === 'not_planned') return false;
    if (issue.pull_request) return Boolean(gh(['api', 'repos/' + repo + '/pulls/' + number])?.merged_at);
    return hasMergedTaskPr(gh, repo, number, ref);
  } catch {
    return false;
  }
}

// 每次实际合入独立复判。补合不能复用已有回执，已完成的其他前置无需重新裁决。
export function upstreamReview(gh, dependencies, events, currentHead = null, prNumber = null) {
  // 撤回只解除会话归属，原 PR 仍按最后一次派发保留复判义务。
  const dispatch = events.findLast(e => e.type === 'dispatch');
  if (dispatch?.note !== '预开工' || !dependencies.length) return null;
  if (dispatch.id && events.slice(events.indexOf(dispatch) + 1).some(e => e.type === 'withdraw')) return {ok:false,head:null};
  const reviews = [];
  for (const dep of new Set(dependencies)) {
    const { repo, number } = parseIssueRef(dep);
    const merged = new Set();
    const issue = readIssue(gh, repo, number);
    const declaration = pullDeclaration(issue.body);
    const allowed = [(declaration.pr_repo ?? repo).toLowerCase()];
    if (issue.state === 'open' || issue.state_reason === 'not_planned') return {ok:false,head:null};
    if (issue.pull_request) {
      const detail = gh(['api', `repos/${repo}/pulls/${number}`]);
      if (detail.merged && /^[a-f0-9]{40}$/i.test(detail.merge_commit_sha)) {
        merged.add(`${dep}:${dep}:${detail.merge_commit_sha}`);
      }
    }
    for (let page = 1; !issue.pull_request && page <= OPEN_PR_PAGES; page++) {
      const rows = gh(['api', `repos/${repo}/issues/${number}/timeline?per_page=100&page=${page}`]);
      for (const row of rows) {
        const pr = row.source?.issue;
        if (row.event !== 'cross-referenced' || !pr?.pull_request?.merged_at ||
            !allowed.includes(pr.repository_url?.split('/').slice(-2).join('/').toLowerCase()) ||
            !taskRefs(pr.body).some(r => r.toLowerCase() === dep.toLowerCase())) continue;
        const source = pr.repository_url.split('/').slice(-2).join('/');
        const detail = gh(['api', `repos/${source}/pulls/${pr.number}`]);
        if (!detail?.merged || !/^[a-f0-9]{40}$/i.test(detail.merge_commit_sha)) return { ok: false, head: null };
        if (declaration.pr_repo && !declaredPullMatches(detail, declaration, dep, ghAuthors(gh))) continue;
        if (detail.body != null && !taskRefs(detail.body).some(r => r.toLowerCase() === dep.toLowerCase())) continue;
        const target = parseHeader(splitSections(issue.body ?? ''), source).base_ref;
        if (detail.base?.ref && (target ?? 'main') !== detail.base.ref) continue;
        merged.add([`${dep}:${source}#${pr.number}:${detail.merge_commit_sha}`, detail.base?.ref, detail.head?.ref, detail.head?.sha].filter(Boolean).join(':'));
      }
      if (rows.length < 100) break;
      if (page === OPEN_PR_PAGES) reject('无法完整核实上游合入记录');
    }
    if (!merged.size) {
      if (declaration.pr_repo || issue.pull_request || issue.state !== 'closed' || issue.state_reason !== 'completed' ||
          typeof issue.closed_at !== 'string' || !Number.isFinite(Date.parse(issue.closed_at))) {
        return { ok: false, head: null };
      }
      merged.add([dep, issue.state_reason, issue.closed_at].join(':'));
    }
    for (const version of merged) reviews.push(reviewVersion(gh, version, dispatch, events, currentHead, prNumber));
  }
  const next = reviews.find(r => !r.ok) ?? reviews[0];
  return { ...next, reviews };
}

function reviewVersion(gh, version, dispatch, events, currentHead, prNumber) {
  const fingerprint = [version];
  let branch, base, prRepo;
  if (dispatch.id) {
    fingerprint.push(dispatch.id, dispatch.comment_id);
    if (prNumber) {
      const { targetRepo, reader } = downstreamTarget(gh, dispatch.ref);
      prRepo = targetRepo.toLowerCase();
      const pull = reader(['api', `repos/${targetRepo}/pulls/${prNumber}`]);
      branch = pull.head?.ref;
      base = pull.base?.ref;
      const merged = pull.state === 'closed' && pull.merged === true && Boolean(pull.merged_at);
      if (!branch || !base || pull.head.sha !== currentHead || (pull.state !== 'open' && !merged) ||
          !taskRefs(pull.body).some(r => r.toLowerCase() === dispatch.ref.toLowerCase())) return { ok:false, head:null };
      fingerprint.push(prRepo, prNumber, branch, base);
    }
  }
  const head = createHash('sha256').update(fingerprint.join('|')).digest('hex').slice(0,40);
  const latest = events.slice(events.indexOf(dispatch) + 1).findLast(e =>
    e.type === 'upstream_review' && e.head === head);
  const needsChange = /^要改：\S/.test(latest?.note ?? '');
  const evidence = events.slice(events.indexOf(latest) + 1).findLast(e =>
    e.type === 'prereview' && e.pr === prNumber && e.head === currentHead);
  // prereview 写入时已校验当前提交和全量 CI。普通预审使用轮数记录，独立验收使用 e2e 结论。
  const note = evidence?.note?.trim() ?? '';
  const verdict = evaluatePassNote(note);
  const passed = /^[1-9]\d*\s*轮[，,]\s*修了\s*\d+\s*条(?:[，,]\s*留\s*\d+\s*条待核实)?[。.]?$/.test(note)
    || (verdict.e2e && !verdict.failed);
  const retested = needsChange && latest.pr === prNumber && /^[a-f0-9]{40}$/i.test(latest.downstream) &&
    currentHead && latest.downstream !== currentHead && passed;
  const unchanged = /^不用改：\S/.test(latest?.note ?? '') || (!dispatch.drafts && latest?.note === '不用改');
  const decision = needsChange || unchanged ? latest : null;
  const delivery = reviewDelivery(events, decision);
  const done = delivery.completed;
  // 旧手写事件没有投递编号。机器事件必须由原会话签收，并绑定当前 PR 的实测提交。
  const legacy = !dispatch.id && !decision?.id;
  const completed = legacy || Boolean(done && done.pr_repo?.toLowerCase() === prRepo && done.pr === prNumber && done.done_head === currentHead &&
    done.branch === branch && done.base === base && done.owner === dispatch.id && currentHead &&
    /^[a-f0-9]{40}$/.test(done.tested_base ?? '') && done.checks);
  const ok = completed && (unchanged || Boolean(retested));
  return { ok, head, delivery, decision, needsChange, versions: [version],
    status: ok ? 'done' : !decision ? 'review' : !delivery.received ? 'sent' :
      done && !completed ? 'stale' : completed ? 'retest' : 'received' };
}

export function selectDepStatus(gh, depRef, openPrsFor, completed) {
  if (completed?.has(depRef.toLowerCase())) {
    return { ref: depRef, ok: confirmedMerged(gh, depRef), reason: 'verify_merge' };
  }
  const { repo, number, ref } = parseIssueRef(depRef);
  const issue = readIssue(gh, repo, number);
  if (issue.state !== 'closed') return { ref, ok: false, reason: 'open' };
  if (issue.state_reason === 'not_planned') return { ref, ok: false, reason: 'not_planned' };
  if (taskPulls(ref, issue, openPrsFor, ghAuthors(gh)).prs.length) return { ref, ok: false, reason: 'open_pr' };
  return { ref, ok: true };
}

export const STATES = ['done', 'in_progress', 'needs_owner', 'dispatchable', 'needs_ui_confirm', 'needs_decision', 'waiting', 'invalid'];

/** 单个子 issue 的现状。state 只有八种，见 STATES。openPrsFor(repo) 返回那个仓「任务 issue」→ 开着的 PR。 */
export function childStatus({ gh, ref, issue, login, openPrsFor, serial = false, earlyAllowed = false, video = false, now = Date.now() }) {
  const base = { ref, title: issue.title, url: issue.html_url ?? null };
  const { repo, number } = parseIssueRef(ref);
  const { prs, declared, repo: pullRepo } = taskPulls(ref, issue, openPrsFor, login);
  if (declared) base.pr_repo = pullRepo;
  if (issue.state === 'closed') {
    // issue 关了但 PR 还开着：不算合入，不放行依赖、不归档会话。
    if (prs.length) {
      return { ...base, state: 'needs_decision', prs, reason: `issue 已关闭，但 PR ${prs.map((p) => `#${p.number}`).join('、')} 还开着：先核实是合了还是不做了，再重开 issue 或关掉 PR` };
    }
    // PR 合入、子 issue 关闭后，lead 要归档派出过的执行会话。
    const toArchive = unarchivedSessions(readIssueComments(gh, repo, number), ref, login);
    return { ...base, state: 'done', reason: issue.state_reason === 'not_planned' ? '关成不做' : '已关闭', ...(toArchive.length ? { sessions_to_archive: toArchive } : {}) };
  }
  let deps;
  let questions;
  let sections;
  try {
    assertChildTemplate(issue.body ?? '', ref);
    sections = splitSections(issue.body ?? '');
    deps = parseDeps(sectionText(sections, '依赖'), repo, ref);
    const notes = dependencyNotes(sectionText(sections, '依赖'), repo, deps.hard);
    if (notes.backports.length) base.backports = notes.backports;
    // 新模板在四个时点明确等待合入，旧任务仍按原章程处理。
    const start = sectionText(sections, '四个时点')?.split(/\r?\n/).find(line => line.startsWith('开发：')) ?? '';
    const waits = deps.hard.filter(dep => start.includes(dep + ' 合入') && !notes.backports.includes(dep));
    if (waits.length) base.wait_for_merge = waits;
    const hints = [];
    if ((deps.hard.length || deps.after.length) && parseHeader(sections, repo).base_ref?.startsWith('release/')) base.release = true;
    if (deps.hard.length && !notes.backports.length && base.release) {
      hints.push('发布分支有硬依赖，核对是否应加「回补：」标记或改为并行开发、上游先合');
    }
    if (notes.unexplained.length) hints.push(`${notes.unexplained.join('、')} 未在括号中说明等待原因`);
    if (hints.length) base.wait_hints = hints;
    questions = pendingQuestions(sectionText(sections, '待定问题'));
    // 验收时 check-pr 要按「范围」核对改动、按「验收标准」核对 SC：写不对的现在就拦下，不等做完才发现。
    toScope(sectionText(sections, '范围'), ref);
    const { manual } = toScList(sectionText(sections, '验收标准'), ref);
    assertRealEnv({
      sections,
      manual,
      createdAt: issue.created_at ?? issue.createdAt ?? null,
      ref,
    });
  } catch (err) {
    return { ...base, state: 'invalid', reason: err.message };
  }
  const comments = readIssueComments(gh, repo, number);
  const dispatch = activeDispatch(comments, ref, login);
  if (dispatch) {
    const marker = videoHeader(issue.body) && comments.filter(c => c.id > dispatch.comment_id &&
      authorAllowed(c.user, login) && ['视频等待确认', '视频恢复制作'].includes(String(c.body ?? '').trim()))
      .sort((a, b) => b.id - a.id)[0];
    const waitingUser = marker?.body?.trim() === '视频等待确认';
    const wait = video && !waitingUser && parseEvents(comments.filter(c => c.id > dispatch.comment_id), login)
      .events.findLast(e => e.type === 'waiting' && e.ref.toLowerCase() === ref.toLowerCase());
    return {
      ...(waitingUser ? { waiting_user: true } : {}),
      ...(wait && Date.parse(wait.until) > (typeof now === 'string' ? Date.parse(now) : now) ? { registered_waiting: true } : {}),
      ...base, state: 'in_progress', prs, session: dispatch?.session ?? null,
      reason: prs.length > 1 ? `有 ${prs.length} 个开着的 PR，一个子 issue 只能有一个` : '已派出',
    };
  }
  // 只剩 PR、没有有效的派发记录（会话失联后撤回过，或别处开的 PR）：要人接手，不能当成有人在做。
  if (prs.length) {
    const prior = selectChildEvents(comments, ref, login).findLast(e => e.type === 'dispatch');
    return {
      ...(prior?.note === '预开工' ? { review_required: true } : {}),
      ...base, state: 'needs_owner', prs, session: null,
      reason: prs.length > 1 ? `有 ${prs.length} 个开着的 PR、没有执行会话：先关掉多余的 PR` : `PR #${prs[0].number} 开着，但没有在做的执行会话：核实实际负责人，确认没人就用 brief 接手这个 PR`,
    };
  }
  // 界面稿确认关卡：只管作者是 PraiseZhu 的样式/交互档未派出 issue，缺稿或未确认最新版不派。
  const uiConfirm = evaluateUiConfirm({ issue, sections, comments });
  if (uiConfirm) {
    return {
      ...base,
      state: 'needs_ui_confirm',
      ui_tier: uiConfirm.tier,
      ui_mockup: uiConfirm.mockup,
      reason: uiConfirm.reason,
    };
  }
  const required = serial ? [...deps.hard, ...deps.after] : deps.hard;
  const blockers = required.map((d) => selectDepStatus(gh, d, openPrsFor, deps.completed)).filter((d) => !d.ok);
  if (blockers.length) {
    const dropped = blockers.filter((b) => b.reason === 'not_planned').map((b) => b.ref);
    return {
      ...(blockers.some((b) => b.reason === 'verify_merge') ? { unverified_merge: true } : {}),
      ...(!base.release && !videoHeader(issue.body) && serial ? { order_only: deps.after } : {}),
      ...base, state: 'waiting', waiting_on: blockers.map((b) => b.ref), questions,
      reason: dropped.length ? `依赖 ${dropped.join('、')} 被关成不做，要用户决定` : `等 ${blockers.map((b) => b.ref).join('、')} 合进去`,
    };
  }
  if (questions.length) return { ...base, state: 'needs_decision', questions, reason: '待定问题还没写「已定」，派出去会卡住' };
  if (earlyAllowed && !serial && deps.after.some(d => !selectDepStatus(gh, d, openPrsFor, deps.completed).ok)) {
    return { ...base, state: 'dispatchable', review_required: true, reason: '可并行开发，保持草稿等上游合入后复判' };
  }
  return { ...base, state: 'dispatchable', reason: '依赖都已合入，可以开工' };
}

export function batchStatus({ gh, issueRef, owner = undefined, allowPullRepo = null, now = Date.now() }) {
  const { root, children } = readRoot(gh, issueRef);
  if (!children.length && /^\[总\]/.test(root.issue.title ?? '')) reject(`${root.ref} 是总 issue 却没有挂子 issue：先「开 issue」把子 issue 挂上`);
  const video = videoBatch(root.issue.body, children.map(({issue}) => issue.body), root.repo);
  const parent = declaredParent(root.issue.body, root.repo);
  const sources = children.length ? children : [{ repo: root.repo, issue: root.issue }];
  if (allowPullRepo) {
    for (const { issue } of sources) {
      const { pr_repo } = pullDeclaration(issue.body);
      if (pr_repo && !allowPullRepo(pr_repo)) return { items: [{ pr_repo, state: 'repo_excluded' }] };
    }
  }
  const login = ghAuthors(gh, owner);
  const openByRepo = new Map();
  const openPrsFor = (repo, options) => {
    const key = repo.toLowerCase();
    if (!openByRepo.has(key)) openByRepo.set(key, selectOpenTaskPrs(gh, repo, options));
    return openByRepo.get(key);
  };
  const charter = children.length ? selectCharter(readComments(gh, commentsPath(root.ref)), login, { video }) : null;
  const serial = charter?.early_start && charter.conflict.same_file === 'serial';
  const items = sources.map(({ repo, issue }) => childStatus({ gh, ref: `${repo}#${issue.number}`, issue, login, openPrsFor, serial, video, now, earlyAllowed: charter?.early_start }));
  if (children.length) {
    const rows = [];
    const protectedStates = new Set(['in_progress', 'needs_owner', 'done']);
    const formatErrors = [];
    for (const [i, { repo, issue }] of sources.entries()) {
      const item = items[i];
      if (item.state === 'invalid') continue;
      let row;
      try {
        row = splitRow(item.ref, repo, issue.body);
      } catch (error) {
        formatErrors.push({ refs: [item.ref], reason: error.message });
        continue;
      }
      rows.push({ ...row, closed: issue.state === 'closed', allowed: readRepoCard(row.repo)?.always_allowed ?? [] });
    }
    for (const { refs, reason, hint } of [...formatErrors, ...checkSplit(rows)]) {
      for (const ref of refs) {
        const i = items.findIndex(item => item.ref === ref);
        const item = items[i];
        const { issue } = sources[i];
        if (hint || issue.state === 'closed' || protectedStates.has(item.state) || !(Date.parse(issue.created_at ?? issue.createdAt) >= SPLIT_FROM)) {
          (item.wait_hints ??= []).push(reason);
        } else {
          item.reason = item.state === 'invalid' ? item.reason + '。' + reason : reason;
          item.state = 'invalid';
        }
      }
    }
  }
  const early = [];
  for (const item of items) {
    if (!charter?.early_start || item.state !== 'waiting' || /不做/.test(item.reason) || item.questions.length) continue;
    const ups = selectEarlyUpstreams({ gh, item, login, openPrsFor });
    if (!ups) continue;
    item.early_upstreams = ups;
    early.push(item.ref);
  }
  const active = items.filter(i => i.state === 'in_progress');
  const waiting_user = active.filter(i => i.waiting_user).length;
  const registered_waiting = active.filter(i => i.registered_waiting).length;
  const running = active.length - waiting_user - registered_waiting;
  const count = (s) => items.filter((i) => i.state === s).length;
  return {
    ok: true,
    root: root.ref,
    kind: children.length ? 'parent' : 'single',
    ...(parent ? { declared_parent: parent } : {}),
    items,
    dispatchable: items.filter((i) => i.state === 'dispatchable').map((i) => i.ref),
    early_dispatchable: early,
    early_allowed: charter?.early_start === true,
    wait_hints: items.flatMap(i => (i.wait_hints ?? []).map(reason => ({ ref: i.ref, reason }))),
    // 章程的并行上限：还能再派几个会话。没有章程是 null（不限）。brief 在名额用完时拒绝。
    max_parallel: charter?.max_parallel ?? null,
    ...(video ? { slots: { running, waiting_user, registered_waiting } } : {}),
    dispatch_budget: charter ? Math.max(0, charter.max_parallel - running) : null,
    needs_owner: items.filter((i) => i.state === 'needs_owner').map((i) => i.ref),
    needs_ui_confirm: items.filter((i) => i.state === 'needs_ui_confirm').map((i) => i.ref),
    to_archive: items.flatMap((i) => (i.sessions_to_archive ?? []).map((session) => ({ ref: i.ref, session }))),
    // lead 把自己派出的会话开的 PR 都挂到自己会话顶上；重复 attach 无副作用。
    to_attach: items.filter((i) => ['in_progress', 'needs_owner'].includes(i.state))
      .flatMap((i) => (i.prs ?? []).map((pr) => ({ repo: i.pr_repo ?? parseIssueRef(i.ref).repo, number: pr.number }))),
    all_done: items.every((i) => i.state === 'done'),
    summary: Object.fromEntries(STATES.map((s) => [s, count(s)])),
  };
}

// classify：只读 issue、仓库卡及 git 文件清单，不发请求。
function readRepoFiles(repoDir) {
  if (!isAbsolute(String(repoDir ?? ''))) reject('--repo-dir 要填目标仓主目录的绝对路径');
  try {
    return execFileSync('git', ['ls-files', '-z'], {
      cwd: repoDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    }).split('\0').filter(Boolean);
  } catch (err) {
    reject(`无法读取 --repo-dir ${repoDir} 的 git ls-files（${err.code ?? err.status ?? err.signal ?? '未知错误'}）`);
  }
}

export function classifyBody({ body, repo, repoDir, repoFiles, cardsDir, ref = `${repo} 的分类输入` }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repo ?? ''))) reject('--repo 要填 owner/repo');
  const sections = splitSections(body);
  const scopeGlobs = toScope(sectionText(sections, '范围'), ref);
  const { sc, manual } = toScList(sectionText(sections, '验收标准'), ref);
  const scLayers = [...sc, ...manual].map((item) => /验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(item.text)[1]);
  const card = readRepoCard(repo, cardsDir);
  return classifyExecKind({ scopeGlobs, scLayers, repoFiles: repoFiles ?? readRepoFiles(repoDir), uiGlobs: card?.ui_globs });
}

export function classify({ gh, repo, repoDir, itemRef, bodyFile, ...options }) {
  if (Boolean(itemRef) === Boolean(bodyFile)) reject('classify 要且只能给 --item 或 --body-file 中的一个');
  let body;
  let ref;
  if (itemRef) {
    const item = parseIssueRef(itemRef);
    if (item.repo.toLowerCase() !== String(repo).toLowerCase()) reject('--item 的仓库与 --repo 不一致');
    body = readIssue(gh, item.repo, item.number).body;
    ref = item.ref;
  } else body = readFileSync(bodyFile, 'utf8');
  return classifyBody({ body, repo, repoDir, ref, ...options });
}

// brief

/** 开工消息正文：执行会话只靠这条消息开工，要写全边界、做法和给 lead 发消息的格式。 */
function upstreamLabel(up) {
  return up.pr_repo ? `PR ${up.pr_repo}#${up.pr}（来源 ${up.source_repo}）` : `PR #${up.pr}`;
}

export function toOwnerMessage({ choiceScope = false, ref, title, url, lead, parent = null, openPr = null, urgent = false, userWords = null, charter = undefined, card = null, summary = null, early = null, reviewRequired = false }) {
  return [
    `批准执行开工：${ref}「${title}」`,
    ...(url ? [url] : []),
    '',
    AGY_RULE_HINT,
    '你负责把这个子 issue 做成一个 PR，并推到正式 PR（Ready for review）。这是红线：PR 还是 Draft 就不算做完；CI 红了就修到绿。一个子 issue 只对应这一个 PR、这一个会话：不另开第二个 PR。',
    ...(parent ? ['', `总 issue：${parent}。开工前先读它的目标与背景、已定决策、并行/串行原则和相邻子 issue，弄清这个子 issue 在整体里要达成什么；总 issue 和子 issue 说法冲突时按子 issue 做，并发「卡住」说明。`] : []),
    ...(openPr ? ['', `接手：这个子 issue 已经有开着的 PR #${openPr}（上一个会话没做完）。接着这个 PR 做，不开新 PR。`] : []),
    ...(userWords ? ['', '用户原话（lead 原样转来，和子 issue 冲突时按子 issue 做并发「卡住」说明）：', String(userWords)] : []),
    ...(charter === undefined ? [] : ['', charter ? `运行章程：同文件冲突 ${charter.conflict.same_file === 'parallel' ? '不串行（各自转正式，按 PR 正文「合并顺序」排先后）' : '串行'}；预审 ${charter.prereview}；预开工 ${charter.early_start ? '允许' : '不允许'}。` : '运行章程：无章程。']),
    ...(choiceScope && !openPr && !String(userWords).includes(CHOICE_HINT) ? ['', CHOICE_HINT] : []),
    ...(card ? ['', formatRepoCardForDispatch(card)] : []),
    ...(summary ? ['', summary] : []),
    ...(parent ? ['', `运行笔记：开工前读一遍兄弟会话记的决定和坑 \`node ~/.claude/skills/approve-exec/scripts/note.mjs list --root ${parent}\`；你做了会影响兄弟子 issue 的决定、或踩了别人也会踩的坑，用 \`note.mjs add --root ${parent} --from ${ref} --kind <decision|pitfall> --text "…" [--broadcast]\` 记下来。`] : []),
    ...(reviewRequired ? ['', '预开工：可并行开发，PR 保持 Draft；上游全部合入前不发「待验收」。等主控复判通知，按结论同步目标分支、修改并复测。'] : []),
    ...(early?.some(u => u.backport || u.waitOnly) ? ['', `预开工：基于上游草稿，从发布分支开分支，只取标记回补的上游 PR 差异做临时提交，禁止合入整个 main。上游有新提交就重做临时提交，合入后换成 git cherry-pick -x <合并提交>。全程保持 Draft，上游全部合入前不发「待验收」。全部合入后等主控复判，按结论修改并复测再发「待验收」。其他依赖只等合入，不带入发布分支。上游关闭未合就发「卡住」。上游：${early.map(u => `${u.ref} ${upstreamLabel(u)}（${u.backport ? '回补 ' + u.head : '等待'}）`).join('、')}。`] :
      early ? ['', `预开工：上游还没合入，先基于上游草稿开发，上游变更后同步。从目标分支开分支后，把每个上游 PR 的分支合进来：${early.map((u) => `${upstreamLabel(u)}（${u.ref}，分支 ${u.branch ?? '用 gh pr view 查'}）`).join('、')}。PR 的目标分支仍是 main 或子 issue 首行写的分支，不指向上游 PR 的分支；PR 保持 Draft；上游 PR 每有新提交就再合一次。上游全部合入前不发「待验收」；全部合入后等 Lead 复判通知，按结论修正并同步目标分支、等 CI 全绿，再走第 5 步。上游 PR 被关掉没合就发「卡住」。`] : []),
    '',
    '用 git + gh。完整步骤读 `~/.claude/skills/approve-exec/references/owner-protocol.md`，要点：',
    '1. 先读子 issue 全文、「参考」里的文件、目标仓的 AGENTS.md / CLAUDE.md 和 PR 模板，以及它们指向的 PR 门禁规则（如 docs/dev-rules/ 下的文件）；PR 正文要逐项满足这些门禁。只改「范围」里的文件，不做「不做」里的事。',
    `2. 分支：Cindy 已经给你建好工作树和托管分支（cindy/<名>），就在这个分支上工作，不要 git checkout -b 另开分支（换分支会让工作树回收不了）。没有提交前先对齐最新目标分支：git fetch origin 后 git reset --hard origin/<目标分支>（子 issue 首行写了「PR 指向」就用它，否则 main）。${openPr ? `接手时改成对齐 PR 分支：git reset --hard origin/<PR #${openPr} 的分支>。` : ''}推送一律 git push origin HEAD:<PR 分支名>。尽早开 Draft PR（正文按任务 issue 范式，写一行「任务 issue：${ref}」）。开出后马上做两件事：用 cindy_helper 的 \`manage_session_prs\`（action=attach，pr 填 {repo, number}，不传 session_id）把这个 PR 挂到本会话顶上；用 \`set_current_session_title\` 在标题前补 \`#<PR号>-\`，其余命名不变（\`#<PR号>-<人话任务名>丨<MMDD>\`）。`,
    '3. 写代码，按目标仓规则测试，分批提交、推送。PR 正文里每条「已验证」都写实际跑的命令和退出码（例：`pnpm test → exit 0`），只写「通过」不算；没跑过的写进「未执行的验证」。界面有变化按三档附证据（口径见 thread-to-pr 的 ui-evidence.md）：只改静态外观附「改前 | 改后」截图；有部件出现、消失或换样子、要进下一层界面再回来、要连做几步才见结果，任一为是就附截图加 qa-hifi-demo 做的完整流程 demo（照真实界面做、从产品真实入口点起、演到 issue 形态清单的每种样子）。目标仓规定每个 PR 必须附的交接文件（如 Mivo 的 docs/pr/<PR号>/review.md、qa.md）按仓库要求写，不算越界。',
    '4. 等 CI 时不结束本轮：反复跑 `timeout 540 gh pr checks <PR号> --watch --fail-fast`，直到全部检查跑完；红了就修，修完再等。「CI 全绿」指当前 head 的全部检查都跑完且通过（skipping 算通过），不只是必需检查。',
    '4.5 预审：运行章程要求时（预审是 all；或是 feature 且你改了非测试、非文档的源码文件），CI 全绿后先按 owner-protocol.md「预审」找一个不是作者的审查 worker 审一轮，只修确认成立的问题，再用 `node ~/.claude/skills/approve-exec/scripts/event.mjs emit --type prereview --item <子 issue> --pr <号> --head <当前 sha> --note "<轮数> 轮，修了 <n> 条"` 记一条。没有这条记录 lead 验收不过。',
    `4.6 按 ~/.claude/skills/approve-exec/references/self-check.md 自查时序和并发、失败后的收尾、测试没测到东西、边界形态。每类一行写入 _tmp/self-check.txt（类别|仓内文件:行号|具体结论），执行 \`node ~/.claude/skills/approve-exec/scripts/event.mjs emit --type self_check --item ${ref} --pr "$(gh pr view --json number --jq .number)" --head "$(git rev-parse HEAD)" --note "$(cat _tmp/self-check.txt)"\`，登记成功再继续。提交变化后重新自查并登记。`,
    `5. CI 全绿后，先把 PR 正文「验收对照」每条 SC 的状态和证据填好，跑 \`check-pr-body.sh --stage ready <owner/repo#PR号> ${ref}\` 通过（人工手测项在「未执行的验证」写清谁验、何时验），先用 \`event.mjs emit --type ready_for_verdict --item ${ref} --pr <号> --head <当前 sha>\` 把事件记到子 issue 上，再给 lead 发「待验收」，然后结束本轮，等 lead 回复。`,
    [
      '6. lead 回「要改」：改完回到第 4 步。lead 回「通过」：`gh pr ready <PR号>` 转正式，确认 CI 仍全绿。',
      ...(urgent ? ['给 lead 发「已转正式」。'] : [
        '然后先在本会话加载 GitHub 插件的 pr 技能，按「已有 PR」入口接手本 PR 的跟进，拿到技能的回执后再给 lead 发「已转正式」；技能把跟进放进独立任务时，按 owner-protocol.md 第 8 步把那个任务的会话链接写在第二行，发完就结束本轮；否则继续跟进本 PR，直到合并或关闭。只修 CI 失败和确认成立的 P0、P1、P2 意见；每次推送前跑目标仓门禁和受影响的测试，一轮只推一次。',
        'PR 合并或关闭并做完 GitHub 插件的清理检查后，最后给 lead 发「已合并 PR #N」或「PR #N 已关闭未合并」。以 GitHub PR 状态为准，直接发消息，无需运行 event.mjs。确认送达后立即结束本轮。',
      ]),
      '转正式后 lead 又回「要改」（正式档复核没过）：修完、CI 全绿后再发「已转正式」，不要再发「待验收」。',
    ].join(' '),
    '',
    `给 lead 发消息：用 cindy_helper 的 \`send_to_session\`，\`target_session_id\` 填 \`${lead}\`。消息第一行固定写：`,
    `- \`批准执行待验收 ${ref} PR #<号> head <40 位 sha>\``,
    `- \`批准执行已转正式 ${ref} PR #<号>\``,
    ...(urgent ? [] : [
      '- `已合并 PR #<号>`',
      '- `PR #<号> 已关闭未合并`',
    ]),
    `- \`批准执行卡住 ${ref}\`：缺权限、缺环境，或范围、验收标准必须改才能做完。下一行写原因和需要谁做什么。`,
    `- \`批准执行请示 ${ref}\`：先用 \`event.mjs emit --type ask_lead --item ${ref} --note "<问题>"\` 登记。第二行起写问题、选项、建议和事件 id，发完等 lead 回复。`,
    '',
    '发完看回执：ok 才算送到（wake_kind 是 queued 也算）。DELIVERY_UNKNOWN 先用 get_chat_history 查对方收到没有，没收到再发一次；ARCHIVED、DELETED、NOT_FOUND、AGENT_NOT_READY、HOST_NOT_READY 等送不到的，用 gh 在子 issue 上评论「批准执行未送达：<原消息第一行>（<错误码>）」，再结束本轮。',
    '遇到需要裁决的选择，发请示给 lead，不直接问用户。',
    '不合并 PR，不 force push 主分支，不改子 issue 的范围和验收标准。',
    ...(urgent ? ['', '这是加急任务：你转正式、发完「已转正式」就收工，之后由 lead 安排单审和 e2e，通过后直接合并。'] : []),
  ].join('\n');
}

function verifyVideoLead(leadDigest, lead) {
  const actual = digestRoute(leadDigest, '主控', lead);
  if (!(actual.harness === 'codex' && actual.model === 'gpt-6.3-astra')) {
    reject('视频制作只接受 GPT-6.3 Astra 主控（禁用 Opus 5.6）');
  }
  return actual;
}

function assertValidForDispatch(status, ref) {
  const item = status?.items.find(i => i.ref.toLowerCase() === ref.toLowerCase());
  if (item?.state === 'invalid') reject(item.reason);
}

// Only the original caller can provide the live reader, never issue text or CLI JSON.
function pilotGate(readPilot, context) {
  if (readPilot === undefined) return;
  const { reviewPilot } = requireFromHere('../../../tools/swarm-planner/adapter.mjs');
  const verdict = reviewPilot(readPilot, context);
  if (verdict.action === 'original') return;
  if (verdict.action === 'reuse') {
    const error = new BatchError('试点暂停：existing-owner');
    error.pilot = verdict;
    throw error;
  }
  if (verdict.action === 'hold') reject('试点暂停：' + verdict.reason);
  return verdict;
}

function videoInstructions(body, ref) {
  const sections = splitSections(body);
  const scope = toScope(sectionText(sections, '范围'), ref);
  const codes = new Set(scope.map(path => /^films\/([\w-]+)\/shots\/[^/]+\/\*\*$/.exec(path)?.[1]));
  if (codes.size !== 1 || codes.has(undefined)) reject('视频段范围须为同一片子的镜号目录，请主控核对');
  const [code] = codes;
  const { sc, manual } = toScList(sectionText(sections, '验收标准'), ref);
  const criterion = [...sc, ...manual].find(item => item.id === 'SC1')?.text ?? '';
  let workflow;
  if (criterion.startsWith('SC1 480P 草稿')) workflow = '先做 480P，主控取得本段确认后才升档';
  else if (criterion.startsWith('SC1 核对当前版本本机渲染记录')) workflow = '只做本机渲染、双路验片和分段预览，取得本段确认';
  else reject('无法从视频段 SC1 判定制作方式，请主控核对');

  // 沿用对账工具的登记根目录，只认 film.json 明示的代号，不按文件夹名推断。
  const { discoverFilms } = requireFromHere('../../video-studio/scripts/vs-reconcile.mjs');
  const { expandHome } = requireFromHere('../../video-studio/scripts/lib/paths.mjs');
  const roots = (process.env.VIDEO_STUDIO_FILMS_ROOT ?? '~/AI-Agent/Claude/projects').split(',').map(s => s.trim()).filter(Boolean);
  let matches;
  try {
    const dirs = new Set(discoverFilms(roots.map(root => expandHome(root))));
    matches = [...dirs].filter(dir => JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8')).codename === code);
  } catch {
    reject('无法读取片子登记，请主控核对片子根目录与 film.json');
  }
  if (matches.length === 0) reject(`片子 ${code} 的登记匹配到 0 个目录，请主控核对片子代号或设置 VIDEO_STUDIO_FILMS_ROOT 指定片子根目录`);
  if (matches.length !== 1) reject(`片子 ${code} 的登记匹配到 ${matches.length} 个目录，请主控核对后再派发`);
  return `${workflow}。制作和验收运行 vs.mjs 一律用 --film 指向片子工作目录 ${JSON.stringify(matches[0])}。私有仓工作树只提交本段镜号目录，共享账本和素材清单由主控串行汇入。

输入来路与账本分工
输入只用本段镜头契约、当前版本目录和本段自己的出图回执或本机渲染产物；不得把 review/ 下的审阅图、联系表或别段文件复制进 shots/，也不得对它们跑 import 或 egress check，要用旧图先报主控。账本只经 vs.mjs 写入：本段的本机渲染、下单和回执登记由本会话做；import、import-void 和升档登记只由主控做`;
}

export function brief({ readPilot, knowledge, specialty, remoteRunner, leadDigest, failure, logicFailed = false, gh, itemRef, root, lead, leadDevice, config, repoDir, project, name, urgent = false, gateway, routeIndex, kind, userWords = null, early = false, cardsDir, repoFiles, machineHeadroom, collectHeadroom, now = nowIso() }) {
  if (gateway !== undefined || routeIndex !== undefined) reject('--gateway / --route-index 已删除，选路与备选由 Cindy 智能路由处理');
  if (!SESSION_RE.test(String(lead ?? ''))) reject(`--lead 要填 lead 会话 id（get_current_session_id 的 session_id），当前：${lead}`);
  if (!isAbsolute(String(repoDir ?? ''))) reject(`--repo-dir 要填目标仓主目录的绝对路径，当前：${repoDir}`);
  const cleanProject = typeof project === 'string' ? project.trim() : '';
  if (!isAbsolute(cleanProject)) reject(`--project 要填目标仓对应的 Cindy 项目绝对路径（先 list_projects 查，没有就 create_project），当前：${project}`);
  if (!root) reject('--root 要填本次「批准执行」入口的 issue（总 issue、独立 issue 或单个子 issue）');
  const { repo, number, ref } = parseIssueRef(itemRef);
  // 入口 issue 是派发授权边界，不能把无关任务也派出去。
  const rootRef = parseIssueRef(root).ref;
  let video = false;
  if (rootRef.toLowerCase() !== ref.toLowerCase()) {
    const { root: parentIssue, children } = readRoot(gh, rootRef);
    video = videoBatch(parentIssue.issue.body, children.map(c => c.issue.body), parentIssue.repo);
    if (!children.some((c) => `${c.repo}#${c.issue.number}`.toLowerCase() === ref.toLowerCase())) {
      reject(`${ref} 不是 ${rootRef} 的子 issue：只派本次入口 issue 范围内的子 issue，别的 issue 即使也在你名下也不派`);
    }
  }
  const issue = readIssue(gh, repo, number);
  if (issue.state === 'closed') reject(`${ref} 已关闭，不用再派`);
  const { prs } = taskPulls(ref, issue, (r, options) => selectOpenTaskPrs(gh, r, options), ghAuthors(gh));
  if (prs.length > 1) reject(`${ref} 有 ${prs.length} 个开着的 PR（${prs.map((p) => `#${p.number}`).join('、')}）：一个子 issue 只能有一个 PR，先关掉多余的再派`);
  const openPr = prs[0]?.number ?? null;
  let header;
  try { header = parseHeader(splitSections(issue.body ?? ''), repo); }
  catch (err) { reject(`${ref} 首行的${err.message}`); }
  // 子单详情与列表分两次读取。派发前还要核对这次读取的正文。
  const type = videoType(issue.body, repo);
  if (type !== (video ? '子' : null) || (header.exec_kind === '视频') !== video)
    reject('视频声明与总单不符，停止派发');
  // --kind 优先，但不能用覆盖参数绕过首行的逻辑安全检查。
  const classified = classifyBody({ body: issue.body, repo, repoDir, repoFiles, cardsDir, ref });
  checkDeclaredKind(header.exec_kind, classified);
  let declared = header.exec_kind;
  if (kind !== undefined) {
    try { declared = normalizeExecKind(kind); } catch (err) { reject(`--kind ${err.message.replace(/^执行类型 /, '')}`); }
  }
  if ((declared === '视频') !== (header.exec_kind === '视频')) reject('不能跨视频类型覆盖派单');
  const checkedKind = checkDeclaredKind(declared, classified);
  const execKind = checkedKind.kind;
  const resolvedConfig = loadDispatchConfig(config);
  const route = selectDispatchRoute(execKind, resolvedConfig, leadDevice);
  if (execKind === '视频') {
    verifyVideoLead(leadDigest, lead);
  } else {
    const actual = controller(leadDigest, lead, '主控', pilotContext(gh, header.parent === rootRef ? rootRef : null, 'brief', ref));
    if (actual.model === pilotModel && activeDispatch(readComments(gh, commentsPath(ref)), ref, ghAuthors(gh)))
      reject('已有执行会话，不重复派发');
    if (header.exec_kind === '逻辑' && execKind !== '逻辑')
      reject('逻辑单不能通过 --kind 绕过失败改派检查');
    route.model_group = dispatchGroup(actual, execKind, { logicFailed, failure, item: ref });
  }
  const title = sessionTitle({ ref, title: issue.title }, now, { pr: openPr, ...(name ? { name } : {}) });
  const parent = header.parent;
  const login = ghAuthors(gh);
  const checkRoot = parent && rootRef.toLowerCase() === ref.toLowerCase() ? parent : rootRef;
  const charter = checkRoot.toLowerCase() === ref.toLowerCase() ? undefined
    : selectCharter(readComments(gh, commentsPath(checkRoot)), login, { video, resolveRemote: !video, remoteRunner });
  if (!video && charter && charter.lead_session.split('::').at(-1) !== lead)
    reject('主控回执与已登记章程不符，请先完成接手');
  const card = readRepoCard(pullDeclaration(issue.body).pr_repo ?? repo, cardsDir);
  let upstreams = null;
  const status = charter || early || (checkRoot.toLowerCase() !== ref.toLowerCase() && Date.parse(issue.created_at ?? issue.createdAt) >= SPLIT_FROM)
    ? batchStatus({ gh, issueRef: checkRoot, now }) : null;
  assertValidForDispatch(status, ref);
  if (execKind === '视频' && (!status || !status.items.some(item => item.ref.toLowerCase() === ref.toLowerCase() &&
      (item.state === 'dispatchable' || (item.state === 'needs_owner' && item.prs.length === 1))) ||
      parent?.toLowerCase() !== rootRef.toLowerCase())) reject('视频段必须属于当前已登记总单且尚未派出');
  if (status && status.dispatch_budget === 0) reject(`${rootRef} 的章程把同时在跑的执行会话限制在 ${status.max_parallel} 个，现在已经有 ${status.max_parallel} 个在跑：等有会话收工再派 ${ref}`);
  const candidate = status?.items.find(i => i.ref === ref);
  if (!video && logicFailed && activeDispatch(readComments(gh, commentsPath(ref)), ref, login))
    reject('已有执行会话，先核对归属，不能失败改派');
  if (!early && candidate?.state === 'waiting') reject(candidate.reason + '，预开工须用 --early');
  if (early) {
    if (!status.early_dispatchable.includes(ref)) reject(`${ref} 不在 early_dispatchable 里：--early 只用于章程允许预开工、且每个上游都符合预开工条件的子 issue`);
    const item = status.items.find((i) => i.ref === ref);
    upstreams = item.early_upstreams.map((up) => {
      // 跨仓分支取自已核实的同一份草稿，不能到跟踪仓查同号 PR。
      if (up.pr_repo || up.backport || up.waitOnly) return up;
      const { ref: dep, pr } = up;
      const d = parseIssueRef(dep);
      let branch = null;
      try { branch = gh(['api', `repos/${d.repo}/pulls/${pr}`])?.head?.ref ?? null; } catch { branch = null; }
      return { ref: dep, pr, branch };
    });
  }
  const devicePick = execKind === '视频' ? { device: leadDevice, reason: '随视频主控' } : selectBriefDevice({
    config: resolvedConfig,
    leadDevice,
    machineHeadroom,
    ...(collectHeadroom !== undefined ? { collectHeadroom } : {}),
  });
  const baseOut = {
    ok: true,
    ref,
    open_pr: openPr,
    ...(header.pr_repo ? { pr_repo: header.pr_repo, source_repo: header.source_repo ?? header.pr_repo } : {}),
    exec_kind: execKind,
    ...(!Object.hasOwn(checkedKind, 'kind_hint') && header.exec_kind === null ? { kind_hint: classified.kind, kind_hint_reasons: classified.reasons } : {}),
    ...(checkedKind.kind_hint ? { kind_hint: checkedKind.kind_hint, kind_hint_reasons: checkedKind.kind_hint_reasons } : {}),
    ...(upstreams ? { early_upstreams: upstreams } : {}),
  };
  if (devicePick.wait) {
    return {
      ...baseOut,
      wait: true,
      reason: devicePick.reason,
      ...(devicePick.metrics ? { machine_metrics: devicePick.metrics } : {}),
    };
  }
  const fresh = !openPr && !logicFailed && !early && candidate?.state === 'dispatchable';
  const packet = fresh && !video && card ? delivery({ knowledge, repo, ref, role: 'executor',
    author: issue.user?.login, setting: specialty, body: issue.body }) : null;
  const replyTo = devicePick.device === leadDevice ? lead : `${leadDevice}::${lead}`;
  if (replyTo !== lead && !ADDRESS_RE.test(replyTo)) reject('跨机回信需要有效的 --lead-device');
  const output = {
    ...baseOut,
    ...(devicePick.machine ? { machine: devicePick.machine } : {}),
    machine_reason: devicePick.reason,
    ...(devicePick.machine_check_unknown ? { machine_check_unknown: true } : {}),
    request: {
      title,
      message: execKind === '视频'
        ? `视频分段制作 ${ref}，总单 ${rootRef}，主控 ${lead}。读子单和 film-roll、video-studio。一段一会话一 PR，${videoInstructions(issue.body, ref)}。新片验片交 video-qc-b，旧片按原阵容。已有 PR：${openPr ?? '无'}。\n${AGY_RULE_HINT}`
        : toOwnerMessage({ ref, title: issue.title, url: issue.html_url ?? null, lead: replyTo, parent, openPr, urgent, userWords, charter, card, early: upstreams, reviewRequired: candidate?.review_required,
        choiceScope: fresh && !video && knowledge?.newTask !== false && hasChoiceScope(issue.body),
        summary: packet?.text ?? productSummary(card, repoDir, issue, ref, openPr ? prs[0].author ?? null : issue.user?.login),
      }) + (fresh && !packet
        ? specialtySuffix({ repo, ref, body: issue.body, cardsDir, setting: specialty }) : ''),
      working_dir: repoDir,
      project_path: cleanProject,
      use_worktree: true,
      device: devicePick.device,
      model_group: route.model_group,
    },
  };
  const pilot = pilotGate(readPilot, { phase: 'brief', root: rootRef, item: ref, request: output.request });
  return pilot ? { ...output, pilot } : output;
}

/**
 * brief 不适用的场景（接手、修复、同步解冲突、重派等）只生成带 project_path 与智能路由的 send_to_session 请求，
 * 避免手工新建落到「对话」。
 */
export function sessionRequest({
  readPilot,
  gh, root, itemRef,
  lead, leadDigest,
  title,
  message,
  messageFile,
  repoDir,
  project,
  leadDevice,
  config,
  kind = '混合',
  useWorktree = true,
  baseRef = null,
}) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanTitle || /[\r\n]/.test(cleanTitle)) reject('--title 要填单行会话标题');
  if (message !== undefined && messageFile !== undefined) reject('--message 和 --message-file 不能同时传');
  let body = message;
  if (messageFile !== undefined) {
    if (typeof messageFile !== 'string' || !messageFile.trim()) reject('--message-file 要填可读的消息文件路径');
    try { body = readFileSync(messageFile.trim(), 'utf8'); }
    catch (err) { reject(`读不到 --message-file ${messageFile}（${err.code ?? err.message}）`); }
  }
  const cleanMessage = typeof body === 'string' ? body.trim() : '';
  if (!cleanMessage) reject('--message 或 --message-file 要提供非空的首条消息');
  const cleanRepoDir = typeof repoDir === 'string' ? repoDir.trim() : '';
  if (!isAbsolute(cleanRepoDir)) reject(`--repo-dir 要填目标仓主目录的绝对路径，当前：${repoDir}`);
  const cleanProject = typeof project === 'string' ? project.trim() : '';
  if (!isAbsolute(cleanProject)) reject(`--project 要填目标仓对应的 Cindy 项目绝对路径（先 list_projects 查，没有就 create_project），当前：${project}`);
  let normalizedKind;
  try { normalizedKind = normalizeExecKind(kind); }
  catch (err) { reject(`--kind ${err.message.replace(/^执行类型 /, '')}`); }
  if (baseRef != null && !useWorktree) reject('--base-ref 只能在启用 worktree 时传，不能与 --no-worktree 同用');
  const cleanBaseRef = baseRef == null ? null : String(baseRef).trim();
  if (baseRef != null && !cleanBaseRef) reject('--base-ref 不能为空');
  const route = selectDispatchRoute(normalizedKind, config, leadDevice);
  if (normalizedKind === '视频') {
    verifyVideoLead(leadDigest, lead);
  } else {
    const actual = controller(leadDigest, lead, '主控', pilotContext(gh, root, 'session-request', itemRef));
    if (actual.model === pilotModel) {
      const { repo, number } = parseIssueRef(itemRef);
      const issue = readIssue(gh, repo, number);
      if (issue.state !== 'open' || declaredParent(issue.body, repo) !== root ||
          !cleanMessage.startsWith(`批准执行开工：${itemRef}「`) ||
          parseHeader(splitSections(issue.body), repo).exec_kind !== normalizedKind ||
          activeDispatch(readComments(gh, commentsPath(itemRef)), itemRef, ghAuthors(gh)))
        reject('原单归属、派发状态或首行不符，停止接续');
    }
    route.model_group = dispatchGroup(actual, normalizedKind);
  }
  const output = {
    ok: true,
    exec_kind: normalizedKind,
    request: {
      title: cleanTitle,
      message: cleanMessage,
      working_dir: cleanRepoDir,
      project_path: cleanProject,
      use_worktree: Boolean(useWorktree),
      ...(useWorktree && cleanBaseRef ? { base_ref: cleanBaseRef } : {}),
      ...route,
    },
  };
  const pilot = pilotGate(readPilot, { phase: 'session-request', root, item: itemRef, request: output.request });
  return pilot ? { ...output, pilot } : output;
}

// claim / release

export function claim({ readPilot, remoteRunner, requireReceipts = false, takeover = false, lead, leadDigest, authorDigest, logicFailed, failure, kind, gh, itemRef, session, title, earlyStart = false, route = null, expectedProject = undefined, actualProject = undefined, now = nowIso() }) {
  const { ref } = parseIssueRef(itemRef);
  const sessionStr = String(session ?? '');
  if (!SESSION_RE.test(sessionStr) && !ADDRESS_RE.test(sessionStr)) reject(`--session 要填 send_to_session 返回的 target_session_id，当前：${session}`);
  if (!title) reject('--title 要填派出会话的标题');
  if (expectedProject !== undefined || actualProject !== undefined) {
    const expected = typeof expectedProject === 'string' ? expectedProject.trim() : '';
    if (!isAbsolute(expected)) {
      reject(`--expected-project 要填请求里的 Cindy 项目绝对路径，当前：${expectedProject}`);
    }
    const rawActual = typeof actualProject === 'string' ? actualProject.trim() : '';
    const actual = rawActual === 'null' ? '' : rawActual;
    if (!actual || !isAbsolute(actual) || resolve(actual) !== resolve(expected)) {
      reject(`回执的 project_path（${actual || '空/null'}）与请求的 project_path（${expected}）不一致：按派发失败处理，先归档刚建的会话 ${session}，再重派`);
    }
  }
  const login = ghAuthors(gh);
  const comments = readComments(gh, commentsPath(ref));
  const current = activeDispatch(comments, ref, login);
  if (current) reject(`${ref} 已派给会话 ${current.session}（${current.url ?? '子 issue 评论'}）：同一子 issue 只能有一个会话。确认那个会话已不在后，先 release 再派`);
  // 并行上限在登记时再核一次：brief 只看当时的名额，两个子 issue 同时 brief 会都拿到请求。这里超额就拒绝，lead 按「派发失败的会话马上归档」处理。
  const target = parseIssueRef(ref);
  let early = false;
  let drafts;
  const task = readIssue(gh, target.repo, target.number);
  const parent = declaredParent(task.body, target.repo);
  if (parent) {
    const status = batchStatus({ gh, issueRef: parent, now });
    assertValidForDispatch(status, ref);
    const item = status.items.find(i => i.ref === ref);
    if (item?.state === 'waiting' && !status.early_dispatchable.includes(ref)) reject(item.reason);
    if (earlyStart && !status.early_allowed) reject('章程未允许预开工');
    early = status.early_dispatchable.includes(ref) || item?.review_required === true;
    if (early && item?.early_upstreams && !item.release && !videoHeader(task.body)) {
      const byRepo = new Map();
      drafts = item.early_upstreams.map(up => {
        const { repo, number } = parseIssueRef(up.ref);
        const { prs: rows } = taskPulls(up.ref, readIssue(gh, repo, number), (r, options) => {
          if (!byRepo.has(r)) byRepo.set(r, selectOpenTaskPrs(gh, r, options));
          return byRepo.get(r);
        }, login);
        if (rows.length !== 1 || rows[0].number !== up.pr || rows[0].head !== up.head) reject('预开工草稿变化，请重新核实');
        return {ref:up.ref, pr:up.pr, version:draftVersion(rows[0])};
      });
    }
    // brief 与 claim 之间上游可能刚合入。显式 --early 仍需保留后续复判。
    if (earlyStart && !early && item?.state === 'dispatchable') {
      const deps = parseDeps(sectionText(splitSections(task.body), '依赖'), target.repo, ref);
      early = deps.hard.length + deps.after.length > 0;
    }
    if (earlyStart && !early) reject('不满足预开工条件，请重新核对上游');
    if (status.dispatch_budget === 0) reject(`${parent} 的章程把同时在跑的执行会话限制在 ${status.max_parallel} 个，已经派满：归档刚建的会话 ${session}，等有会话收工再派 ${ref}`);
  }
  const declared = parseHeader(splitSections(task.body), target.repo).exec_kind;
  if (declared !== '视频') {
    const charter = parent && selectCharter(readComments(gh, commentsPath(parent)), login, { video: false, resolveRemote: true, remoteRunner });
    // 兼容无章程且未标类型的旧事件导入。命令行登记始终传入 lead。
    if (charter || declared || requireReceipts || takeover || lead != null || leadDigest || authorDigest || route || logicFailed) {
      const expected = charter?.lead_session ?? lead;
      if (lead && expected.split('::').at(-1) !== lead) reject('主控与章程不符');
      const actual = controller(leadDigest, expected, '主控', pilotContext(gh, parent, 'claim', ref));
      const execKind = kind ? normalizeExecKind(kind) : declared ?? '混合';
      if (declared === '逻辑' && execKind !== '逻辑') reject('逻辑单不能覆盖类型改派');
      const verified = verifyAuthor(actual, execKind, authorDigest, session, { takeover, logicFailed, failure, item: ref });
      if (route && (route.agent !== verified.agent || route.model !== verified.model || route.kind !== execKind))
        reject('dispatch route 与作者回执不符');
      route ??= verified;
    }
  } else {
    if (route && isOpus56(route.model)) reject('Opus 5.6 禁止通过工作台派单路由登记');
    const charter = parent && selectCharter(readComments(gh, commentsPath(parent)), login, { video: true, resolveRemote: false, remoteRunner });
    const expectedLead = lead ?? charter?.lead_session;
    if (requireReceipts || leadDigest !== undefined) {
      verifyVideoLead(leadDigest, expectedLead);
    }
    if (requireReceipts || authorDigest !== undefined) {
      digestRoute(authorDigest, '制作', session);
    }
  }
  const pilot = pilotGate(readPilot, { phase: 'claim', root: parent ?? ref, item: ref,
    session, title, expectedProject, actualProject, route });
  if (pilot && activeDispatch(readComments(gh, commentsPath(ref)), ref, login))
    reject('试点暂停：已有认领');
  const posted = emit({ gh, type: 'dispatch', itemRef: ref, session, title, route, drafts, now, note: early ? '预开工' : null });
  return { ok: true, ref, session, ...(pilot ? { pilot } : {}), comment_url: posted.comment_url };
}

export function release({ gh, itemRef, reason, now = nowIso() }) {
  const { ref } = parseIssueRef(itemRef);
  if (!String(reason ?? '').trim()) reject('--reason 要写为什么撤回（例如：会话已删除，list_sessions 查不到）');
  const login = ghAuthors(gh);
  const current = activeDispatch(readComments(gh, commentsPath(ref)), ref, login);
  if (!current) reject(`${ref} 没有有效的派发记录，不用撤回`);
  const posted = emit({ gh, type: 'withdraw', itemRef: ref, session: current.session, note: String(reason).trim(), now });
  return { ok: true, ref, released_session: current.session, comment_url: posted.comment_url };
}

export function archived({ gh, itemRef, session, now = nowIso() }) {
  const { ref } = parseIssueRef(itemRef);
  const sessionStr = String(session ?? '');
  if (!SESSION_RE.test(sessionStr) && !ADDRESS_RE.test(sessionStr) && !isChildSessionRef(sessionStr)) reject(`--session 要填已归档的执行会话 id，当前：${session}`);
  const login = ghAuthors(gh);
  const resolved = isChildSessionRef(sessionStr) ? resolveChildSession(ref, sessionStr) : sessionStr;
  const unarchived = unarchivedSessions(readComments(gh, commentsPath(ref)), ref, login);
  const matched = unarchived.some((item) => item === sessionStr
    || item === resolved
    || sameChildSessionValue(item, sessionStr)
    || sameChildSessionValue(item, resolved));
  if (!matched) {
    reject(`${ref} 没有待归档的会话 ${session}（没派过，或已经记过归档）`);
  }
  const posted = emit({ gh, type: 'archived', itemRef: ref, session: sessionStr, now });
  return { ok: true, ref, session: sessionStr, comment_url: posted.comment_url };
}

// notify

/**
 * Mivo PR 转正式后，lead 把自己的跨电脑地址登记给合并伙伴。
 * 本人 Mivo PR 正文写了「合并顺序」就由伙伴自动合入，没有「合并」请求带 notify_session；不登记，伙伴合入后不知道叫醒谁。
 * 只读 GitHub 和 partner.json，不发消息：lead 把 message 用 send_to_session 发给 target_session_id。
 */
export function notify({ gh, prRef, leadAddress, partnerPath = PARTNER_PATH, now = nowIso() }) {
  const { repo, number, ref } = parseIssueRef(prRef);
  const targetRepo = repo.toLowerCase();
  if (!MIVO_REPOS.has(targetRepo)) reject(`只有 Mivo（${MIVO_REPO}、${MIVO_NEW_REPO}）的 PR 要登记合入通知，当前：${ref}`);
  if (!ADDRESS_RE.test(String(leadAddress ?? ''))) reject(`--lead-address 要填 <deviceId>::<lead 会话 id>（deviceId 取 list_machines 里 isSelf 那台），当前：${leadAddress}`);
  const pr = gh(['api', `repos/${repo}/pulls/${number}`]);
  if (pr?.merged_at) return { ok: true, ref, already_merged: true };
  if (pr?.state !== 'open') reject(`${ref} 已关闭且没合入（state=${pr?.state}），不登记`);
  let partner;
  try {
    partner = JSON.parse(readFileSync(partnerPath, 'utf8'));
  } catch (err) {
    reject(`读不到合并伙伴地址 ${partnerPath}（${err.code ?? err.message}）：伙伴没部署，不登记`);
  }
  if (!ADDRESS_RE.test(String(partner?.session ?? ''))) reject(`${partnerPath} 里的 session 应是 <deviceId>::<会话 id>，当前：${partner?.session}`);
  const registration = { schema: 'praise-merge/notify@1', notify_session: leadAddress, prs: [{ repo: targetRepo, number }], registered_at: now };
  return {
    ok: true,
    ref,
    already_merged: false,
    target_session_id: partner.session,
    message: `praise-merge 通知登记\n\`\`\`json\n${JSON.stringify(registration)}\n\`\`\``,
  };
}

// merge-request

const stripComments = (text) => String(text ?? '').replace(/<!--[\s\S]*?-->/g, '');
const taskRefs = (body) => stripComments(body).split(/\r?\n/)
  .map((line) => /^任务 issue：(\S+#\d+)$/.exec(line.trim())?.[1]).filter(Boolean);

/** 与 PraiseZhu/praise-merge src/merge-order.mjs 的写法一致。批准执行允许缺少此行。 */
export function mergeOrderDeps(body, repo, number) {
  const lines = stripComments(body).split(/\r?\n/)
    .map((line) => line.match(/^\s*(?:[-*]\s*)?合并顺序\s*[：:]\s*(.*?)\s*$/)).filter(Boolean);
  if (lines.length === 0) return [];
  if (lines.length > 1) reject('PR 正文只能有一行「合并顺序」');
  const value = lines[0][1];
  const refs = [...value.matchAll(/(?:([\w.-]+\/[\w.-]+))?#(\d+)/g)]
    .map((m) => (m[1] ?? repo).toLowerCase() + '#' + Number(m[2]));
  if (refs.length === 0 && !/^(无|无依赖|none)(?:[\s，,。.（(].*)?$/i.test(value)) reject('「合并顺序」看不懂：' + value);
  if (refs.includes(repo.toLowerCase() + '#' + number)) reject('「合并顺序」里依赖了自己');
  return [...new Set(refs)];
}

function hasMergedTaskPr(gh, repo, number, ref) {
  for (let page = 1; page <= OPEN_PR_PAGES; page++) {
    const timeline = gh(['api', 'repos/' + repo + '/issues/' + number + '/timeline?per_page=100&page=' + page]);
    if (!Array.isArray(timeline)) reject('读不到 ' + ref + ' 的依赖 issue 时间线');
    for (const event of timeline) {
      const source = event.source?.issue;
      if (event.event !== 'cross-referenced' || !source?.pull_request?.merged_at) continue;
      if (!String(source.repository_url ?? '').toLowerCase().endsWith('/' + repo.toLowerCase())) continue;
      if (taskRefs(source.body).some((task) => task.toLowerCase() === ref.toLowerCase())) return true;
    }
    if (timeline.length < 100) return false;
  }
  reject(ref + ' 的 issue 时间线过长，无法确认依赖是否已合入');
}

/** 批准执行和对账共用依赖读法。每轮可复用已经读过的依赖。 */
export function mergeDependencyBlockers({ gh, repo, number, body, taskRef, taskBody, cache = new Map(), includeAfter = true }) {
  const deps = parseDeps(sectionText(splitSections(stripComments(taskBody)), '依赖'), parseIssueRef(taskRef).repo, taskRef);
  const issueDeps = [];
  const seenIssue = new Set();
  for (const dep of includeAfter ? [...deps.hard, ...deps.after] : deps.hard) {
    const key = dep.toLowerCase();
    if (seenIssue.has(key)) continue;
    seenIssue.add(key);
    issueDeps.push(dep);
  }
  const order = mergeOrderDeps(body, repo, number);
  const blockers = [];
  for (const [kind, refs] of [['issue', issueDeps], ['PR', order]]) {
    for (const dep of refs) {
      const completed = kind === 'issue' && deps.completed.has(dep.toLowerCase());
      const key = (completed ? 'completed' : kind) + ':' + dep.toLowerCase();
      if (!cache.has(key)) {
        const { repo: depRepo, number: depNumber, ref } = parseIssueRef(dep);
        const merged = completed ? confirmedMerged(gh, ref)
          : kind === 'issue' ? hasMergedTaskPr(gh, depRepo, depNumber, ref)
          : Boolean(gh(['api', 'repos/' + depRepo + '/pulls/' + depNumber])?.merged_at);
        cache.set(key, merged);
      }
      if (!cache.get(key)) blockers.push(kind + ' ' + dep);
    }
  }
  return blockers;
}

/** 新仓自动接单还须核对当前 PR 的挂标者和提交推送时间。 */
export function readNewMivoMergeReady(gh, repo, number, pr) {
  const label = mergeReadyLabelForRepo(repo);
  const invalid = (reason) => ({ at: null, reason });
  if (!(pr.labels ?? []).some((entry) => entry?.name === label)) return invalid(`缺少 ${label}`);
  let events;
  try {
    events = readComments(gh, `repos/${repo}/issues/${number}/events`);
  } catch {
    return invalid(`读不到 ${label} 的标签事件`);
  }
  const last = events.findLast((entry) => ['labeled', 'unlabeled'].includes(entry.event) && entry.label?.name === label);
  if (last?.event !== 'labeled' || last.actor?.login !== 'praisebuild[bot]') {
    return invalid(`最后一次 ${label} 事件须由 praisebuild[bot] 挂标`);
  }
  const { sha, ref, repo: headRepo } = pr.head ?? {};
  const unknownPush = '读不到当前 head 的推送时间';
  if (!sha || !ref || headRepo === null) return invalid(unknownPush);
  const branch = encodeURIComponent(`refs/heads/${ref}`);
  let activity;
  try {
    activity = gh(['api', `repos/${headRepo?.full_name ?? repo}/activity?ref=${branch}&per_page=100`]);
  } catch {
    return invalid(unknownPush);
  }
  const pushedAt = Array.isArray(activity) ? activity.find((entry) => entry.after === sha)?.timestamp : null;
  if (!Number.isFinite(Date.parse(pushedAt))) return invalid(unknownPush);
  if (!(Date.parse(last.created_at) > Date.parse(pushedAt))) {
    return invalid(`${label} 的挂标时间未晚于当前 head 的推送时间`);
  }
  return { at: last.created_at, reason: null };
}

/**
 * 按章程核对依赖和授权，生成 pr-merge 的输入。实际合并由各路门禁决定。
 */
export function mergeRequest({ gh, prRef, rootRef, lead, title = null }) {
  const { repo, number, ref } = parseIssueRef(prRef);
  const root = parseIssueRef(rootRef).ref;
  if (!SESSION_RE.test(String(lead ?? ''))) reject(`--lead 要填 lead 会话 id，当前：${lead}`);
  const login = ghAuthors(gh);
  const charter = readRootCharter(gh, root, login);
  if (!charter) reject(`${root} 没有运行章程：没有章程授权就不自动交合并请求，等用户说「合并」`);
  const buildPreMerge = Boolean(charter.acceptor_session || charter.mode === 'direct');
  const fallbackAction = '等用户说「合并」';
  if (!charter.merge.auto_request) reject(`${root} 的章程没有授权自动交合并请求（merge.auto_request 为 false）：${fallbackAction}`);
  const pr = gh(['api', `repos/${repo}/pulls/${number}`]);
  if (pr?.merged_at) return { ok: true, pr: ref, already_merged: true };
  if (pr?.state !== 'open' || pr?.draft === true) reject(`${ref} 不是开着的正式 PR（state=${pr?.state}，draft=${pr?.draft}），不交合并请求`);
  const base = pr?.base?.ref ?? null;
  if (!baseAllowed(charter, base)) reject(`${root} 的章程 merge.bases 是 ${JSON.stringify(charter.merge.bases)}，不含 ${ref} 的目标分支 ${base}：${fallbackAction}`);
  const { root: rootIssue, children } = readRoot(gh, root);
  const route = mergeRoute(repo);
  const isParentTitle = /^\[总\]/.test(rootIssue.issue?.title ?? '');
  const sources = children.length || isParentTitle ? children : [rootIssue];
  const refs = taskRefs(pr.body);
  const task = refs.length === 1 && sources.find((child) => (child.repo + '#' + (child.issue.number ?? child.number)).toLowerCase() === refs[0].toLowerCase());
  if (!task) reject(ref + ' 的正文「任务 issue」是 ' + (refs.join('、') || '空') + '，不是 ' + root + (children.length || isParentTitle ? ' 的子 issue ' : ' ') + '或正文不止一条任务 issue：章程只授权本次 run 的 PR');
  const taskRef = task.repo + '#' + (task.issue.number ?? task.number);
  const blockers = mergeDependencyBlockers({ gh, repo, number, body: pr.body, taskRef, taskBody: task.issue.body });
  if (!route) {
    const suffix = blockers.length ? '。还在等依赖合入：' + blockers.join('、') : '';
    reject(ref + ' 所在仓需要等用户说「合并」' + suffix);
  }
  if (blockers.length) reject(ref + ' 等依赖合入：' + blockers.join('、'));
  if (route === 'partner') {
    const isNewMivo = repo.toLowerCase() === MIVO_NEW_REPO;
    const mergeReadyLabel = mergeReadyLabelForRepo(repo);
    if (isNewMivo) {
      const approval = readNewMivoMergeReady(gh, repo, number, pr);
      if (!approval.at) reject(`${ref} 审查放行无效（${approval.reason}），等审查机在当前提交重新放行`);
    } else if (!(pr.labels ?? []).some((l) => l?.name === mergeReadyLabel)) {
      reject(ref + ' 没有审查放行标签 ' + mergeReadyLabel + '：审查放行后才交合并请求');
    }
    if ((buildPreMerge || isNewMivo) && !isMivoAutoQueued({ repo, number, base, body: pr.body, author: pr.user?.login })) {
      const reason = isNewMivo ? ' 未满足新仓自动接单条件' : ' 正文未写有效「合并顺序」';
      if (buildPreMerge) {
        reject(ref + reason + `，不走自动合并，由 lead（${charter.lead_session}）做合并前验收，验收授权后按 pr-merge 交合并伙伴`);
      }
      reject(ref + reason + '，等用户说「合并」');
    }
  }
  const head = pr.head?.sha;
  const events = selectChildEvents(readComments(gh, commentsPath(taskRef)), taskRef, login);
  const directRun = charter.mode === 'direct' && root.toLowerCase() === taskRef.toLowerCase();
  if (directRun) {
    if (task.repo.toLowerCase() !== repo.toLowerCase()) reject(`${ref} 的 direct 任务 issue 仓库与 PR 仓库不一致：不交合并请求`);
    const selfCheck = events.filter((e) => e.type === 'prereview' && e.pr === number && e.head === head).at(-1);
    if (!head || !selfCheck || !directSelfCheckNote(selfCheck.note)) {
      reject(ref + ' 当前 head 缺少同时写明审查与 e2e 通过的 prereview：先按 direct 协议重新自检');
    }
    const ready = checkPr({
      gh,
      checks: (args) => {
        const result = gh(args);
        return Array.isArray(result) ? result : { status: 0, stdout: JSON.stringify(result) };
      },
      ref: root,
      pr: number,
      stage: 'ready',
      head,
      bodyCheck: () => ({ ok: true, detail: 'direct merge-request 已完成正文门禁' }),
    });
    if (!ready.ok) {
      reject(`${ref} 当前 head 未通过 check-pr --stage ready：${ready.checks.filter((entry) => !entry.ok).map((entry) => entry.detail).join('；')}`);
    }
  } else {
    const pass = events.filter((e) => e.type === 'verdict_pass' || e.type === 'verdict_revise').at(-1);
    if (pass?.type !== 'verdict_pass') reject(`${taskRef} 上最新的裁决不是通过：不交合并请求`);
    // v3 的通过事件必须记着代码版本且等于 PR 当前版本；缺版本的（手写或损坏的标记）一律不放行。
    if ((route === 'self' && (task.repo.toLowerCase() !== repo.toLowerCase() || pass.pr !== number || !head || pass.head !== head))
      || (!pass.legacy && pass.head !== head)) {
      reject(ref + ' 判通过后代码变了或该 PR 当前 head 缺少通过裁决：lead 要重新判。先跑 check-pr.mjs --stage recheck，通过后对当前 head 再记一次通过');
    }
  }
  return {
    ok: true,
    pr: ref,
    already_merged: false,
    route,
    ...(route === 'self' ? { head } : {}),
    pr_merge_input: {
      session_id: lead,
      ...(title ? { session_title: title } : {}),
      notify_session: charter.lead_session,
      authorization_text: route === 'self' ? '批准执行运行章程（' + root + '）：' + charter.user_words : charter.user_words,
      prs: [{ repo, number, ...(route === 'self' ? { scope: { root, task: taskRef, base, head } } : {}) }],
    },
  };
}

// cli

export function markSc({ gh, issueRef, sc }) {
  if (typeof sc !== 'string' || !/^[1-9]\d*(?:,[1-9]\d*)*$/.test(sc)) reject('--sc 要填逗号分隔的正整数编号，例如 1,3');
  const { repo, number, ref } = parseIssueRef(issueRef);
  const issue = readIssue(gh, repo, number);
  if (!issue || issue.pull_request || typeof issue.body !== 'string') reject(`${ref} 没有可勾选的 issue 正文`);
  const ids = [...new Set(sc.split(',').map((id) => `SC${id}`))];
  const { body, marked } = markScBody(issue.body, ids, ref);
  if (marked.length) gh(['api', '-X', 'PATCH', `repos/${repo}/issues/${number}`, '-f', `body=${body}`]);
  return { ok: true, issue: ref, marked };
}

export function main(argv = process.argv.slice(2), { readPilot } = {}) {
  const args = parseArgs(argv);
  const [cmd] = args._;
  const gh = ghRunner(typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null, { externalPullReads: true, owner: typeof args.owner === 'string' ? args.owner : undefined });
  const now = typeof args.now === 'string' ? args.now : nowIso();
  try {
    let out;
    if (readPilot === undefined && process.env.SWARM_PILOT === '1' &&
        ['brief', 'session-request', 'claim'].includes(cmd)) {
      readPilot = requireFromHere('../../../tools/swarm-planner/adapter.mjs').cliReader();
    }
    if (args['gh-fixture'] && args['lead-digest'] && JSON.parse(args['lead-digest']).current_route?.model === pilotModel)
      reject('试点身份不能通过夹具启用');
    if (cmd === 'status') out = batchStatus({ gh, issueRef: args.issue, now });
    else if (cmd === 'classify') out = classify({ gh, repo: args.repo, repoDir: args['repo-dir'], itemRef: args.item, bodyFile: args['body-file'] });
    else if (cmd === 'brief') {
      let machineHeadroom;
      if (args['headroom-fixture'] !== undefined) {
        const fixturePath = typeof args['headroom-fixture'] === 'string' ? args['headroom-fixture'].trim() : '';
        if (!fixturePath) {
          reject('--headroom-fixture 要填可读的 JSON 文件路径');
        }
        try {
          machineHeadroom = JSON.parse(readFileSync(fixturePath, 'utf8'));
        } catch (err) {
          reject(`读不到或无法解析 --headroom-fixture ${fixturePath}（${err.message}）`);
        }
        if (machineHeadroom === null || typeof machineHeadroom !== 'object' || Array.isArray(machineHeadroom)) {
          reject(`--headroom-fixture ${fixturePath} 内容必须是 JSON 对象`);
        }
      }
      out = brief({ readPilot, knowledge: localKnowledge(args.knowledge), specialty: process.env.APPROVE_EXEC_SPECIALTY, failure: args['logic-failure'], leadDigest: args['lead-digest'], logicFailed: args['logic-failed'] === 'yes', gh, itemRef: args.item, root: args.root, lead: args.lead, leadDevice: args['lead-device'], repoDir: args['repo-dir'], project: args.project, name: args.name, urgent: args.urgent === true, gateway: args.gateway, routeIndex: args['route-index'], ...(args.kind !== undefined ? { kind: String(args.kind) } : {}), ...(typeof args['user-words'] === 'string' ? { userWords: args['user-words'] } : {}), early: args.early === true, ...(machineHeadroom !== undefined ? { machineHeadroom } : {}), now });
    }
    else if (cmd === 'session-request') {
      if (args['no-worktree'] !== undefined && args['no-worktree'] !== true) reject('--no-worktree 不接受参数值');
      out = sessionRequest({
        readPilot,
        gh, root: args.root, itemRef: args.item,
        lead: args.lead, leadDigest: args['lead-digest'],
        title: args.title,
        ...(args.message !== undefined ? { message: typeof args.message === 'string' ? args.message : '' } : {}),
        ...(args['message-file'] !== undefined ? { messageFile: typeof args['message-file'] === 'string' ? args['message-file'] : '' } : {}),
        repoDir: args['repo-dir'],
        project: args.project,
        leadDevice: args['lead-device'],
        ...(args.kind !== undefined ? { kind: String(args.kind) } : {}),
        useWorktree: args['no-worktree'] !== true,
        ...(args['base-ref'] !== undefined ? { baseRef: typeof args['base-ref'] === 'string' ? args['base-ref'] : '' } : {}),
      });
    }
    else if (cmd === 'claim') out = claim({
      readPilot,
      requireReceipts: true, takeover: args.takeover === 'yes',
      lead: args.lead ?? null, leadDigest: args['lead-digest'], authorDigest: args['author-digest'],
      kind: args.kind, logicFailed: args['logic-failed'] === 'yes', failure: args['logic-failure'],
      earlyStart: args.early === true,
      gh,
      itemRef: args.item,
      session: args.session,
      title: args.title,
      route: args['route-json'] === undefined ? null : JSON.parse(args['route-json']),
      ...(args['expected-project'] !== undefined ? { expectedProject: typeof args['expected-project'] === 'string' ? args['expected-project'] : '' } : {}),
      ...(args['actual-project'] !== undefined ? { actualProject: typeof args['actual-project'] === 'string' ? args['actual-project'] : '' } : {}),
      now,
    });
    else if (cmd === 'release') out = release({ gh, itemRef: args.item, reason: args.reason, now });
    else if (cmd === 'archived') out = archived({ gh, itemRef: args.item, session: args.session, now });
    else if (cmd === 'notify') out = notify({ gh, prRef: args.pr, leadAddress: args['lead-address'], ...(typeof args.partner === 'string' ? { partnerPath: args.partner } : {}), now });
    else if (cmd === 'merge-request') out = mergeRequest({ gh, prRef: args.pr, rootRef: args.root, lead: args.lead, title: typeof args.title === 'string' ? args.title : null });
    else if (cmd === 'mark-sc') out = markSc({ gh, issueRef: args.issue, sc: args.sc });
    else reject(`子命令只能是 status / classify / brief / session-request / claim / release / archived / notify / merge-request / mark-sc（当前：${cmd ?? '空'}）`);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch (err) {
    if (err.pilot?.action === 'reuse')
      process.stdout.write(JSON.stringify({ ok: false, pilot: err.pilot }) + '\n');
    process.stderr.write(`[REJECT] ${err.message}\n`);
    if (['brief', 'session-request', 'claim'].includes(cmd)) process.stderr.write(receiptHelp(cmd) + '\n');
    return 2;
  }
}

if (isMain(import.meta.url)) queueMicrotask(() => { process.exitCode = main(); });
