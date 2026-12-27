#!/usr/bin/env node
// dispatch.mjs — 看板派单脚本：从项目 #1 选出符合常设授权的总 issue 和独立 issue，
// 检查 5 个自动阀门 + GitHub 额度阀门，阀门全开时全部输出给 BUILD（不限个数），
// 有阀门关闭时按优先级排队等待；支持 --dry-run 只输出不写状态文件。
//
// 用法：
//   node skills/build-accept/scripts/dispatch.mjs [--dry-run]
//                                                 [--state-dir <目录>] [--owner <登录名>] [--project <号>]
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs';
import { owned, exception, policy, targetAllowed } from '../../../scripts/gates/build-owner.mjs';
import { isKnownPublicRepo } from '../../approve-exec/scripts/lib/session-ref.mjs';
import { videoBatch } from '../../approve-exec/scripts/lib/exec-kind.mjs';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { isMain, parseArgs } from '../../approve-exec/scripts/lib/common.mjs';
import {
  DEFAULT_RETRY_DELAYS_MS,
  createRetryBudget,
  ghAppEnv,
  ghAuthors,
  ghRunner,
  isReadOnlyGhRequest,
  isTransientGhError,
  readIssue,
  readIssueComments,
  readPrFileEntries,
  readRoot,
} from '../../approve-exec/scripts/lib/github.mjs';
import { pullDeclaration, declaredParent, parseDeps, parseIssueRef, sectionText, splitSections, toScope } from '../../approve-exec/scripts/lib/issue.mjs';
import { readRepoCard } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { authorizationFromBody, read as readCharterApi, selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { batchStatus, confirmedMerged } from '../../approve-exec/scripts/batch.mjs';
import { linkedPulls, linkedPullsFromGraphql } from './accept.mjs';
import { approvedSource, createPersonalBoardClient, OWNER as DEFAULT_OWNER, PROJECT_NUMBER as DEFAULT_PROJECT_NUMBER, readBoard } from './board-sync.mjs';
import { isAssignedToOthers, normalizePriority, parsePriorityFromBody } from './lib/board-fields.mjs';
import {
  VALVE_THRESHOLDS,
  checkBuildPendingAcceptValve,
  checkCodeOverlapValve,
  checkGithubRateLimitValve,
  checkMachineHeadroomValve,
  checkPraiseCloudSessionsValve,
  checkRepoMergeQueueValve,
  collectBuildPendingAccept,
  collectGithubRateLimit,
  collectMachineHeadroom,
  collectPraiseCloudSessions,
  collectRepoMergeQueue,
  evaluateAcceptOnlyActiveRoot,
  scopesOverlap,
} from './lib/valves.mjs';

/** 2026-12-11 用户确认的常设授权原话 + 2026-12-15 追加（与总 issue #143/#241「决策」及 SKILL.md 逐字一致）。 */
export const STANDING_AUTHORIZATION_TEXT = '看板上我本人建的、开着的、优先级 P0–P2、没挂 hold、没指派给别人的总 issue 和独立 issue，BUILD 不用再逐个问我，直接按批准执行开工，推进到总 issue 验收通过。同时推进几个不设上限，由阀门按机器、模型额度、合并口、代码重叠和验收排队的实际情况决定开不开新的。只限 PraiseZhu 和 xindong 名下的仓，不含 Mivo 旧仓和 makecindy/cindy。合并、部署照现有规则；跳过门禁、admin 合并、改 CI 仍要我当次点名。（2026-12-15 用户追加：P3 以后也自动开工）';

export const ALLOWED_REPO_OWNERS = new Set(['praisezhu', 'xindong']);
export const EXCLUDED_REPOS = new Set(['xindong/mivo-canvas-plugin', 'makecindy/cindy']);
export const ALLOWED_PRIORITIES = new Set(['P0', 'P1', 'P2', 'P3']);
export const PRIORITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2, P3: 3 });
export const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STATE_DIR = join(homedir(), '.claude', 'state', 'build-accept');
export const STATE_FILE_NAME = 'dispatch-state.json';

const ROOT_TITLE_RE = /^\s*\[总\]/;
const CHILD_TITLE_RE = /^\s*\[子[^\]]*\]/;

export function formatDispatchMessage(ref, sameFileConflicts = [], warnings = []) {
  return [`批准执行 ${ref}`, STANDING_AUTHORIZATION_TEXT, ...dispatchReminders(sameFileConflicts, warnings)].join('\n');
}

export function restrictedDispatchMessage(ref, reminders = []) {
  return [`批准执行 ${ref}。仅按本人在根单的明确授权办理，先核实最新正文及归属。`, ...reminders].join('\n');
}

function dispatchReminders(sameFileConflicts, warnings) {
  const lines = [];
  for (const conflict of sameFileConflicts) {
    const issue = String(conflict?.withIssue ?? conflict?.withRoot ?? '').trim();
    const file = String(conflict?.file ?? '').trim();
    if (issue && file) {
      lines.push(`与 ${issue} 同改 ${file}：后合的一方先同步 main 再推`);
    }
  }
  return [...lines, ...warnings];
}

function concreteScope(value) {
  const scope = String(value ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/');
  if (!scope || /[*?]/.test(scope) || scope.endsWith('/')) return null;
  return scope;
}

function sameFilePairs(candidate, activeRoot, repo) {
  const scopesForRepo = (entity) => {
    if (entity?.scopesByRepo && typeof entity.scopesByRepo === 'object') {
      return Array.isArray(entity.scopesByRepo[repo]) ? entity.scopesByRepo[repo] : [];
    }
    const entityRepo = String(entity?.repo ?? '').toLowerCase();
    return (!entityRepo || entityRepo === repo) && Array.isArray(entity?.scopes) ? entity.scopes : [];
  };
  const candidateScopes = scopesForRepo(candidate);
  const activeScopes = scopesForRepo(activeRoot);
  const pairs = [];
  for (const candidateScope of candidateScopes) {
    const candidateFile = concreteScope(candidateScope);
    if (!candidateFile) continue;
    for (const activeScope of activeScopes) {
      const activeFile = concreteScope(activeScope);
      if (activeFile && activeFile === candidateFile) {
        pairs.push({ withIssue: activeRoot?.ref ?? 'active-root', file: candidateFile });
      }
    }
  }
  return pairs;
}

export function formatNeedsFormatReason(invalidItems) {
  const items = Array.isArray(invalidItems) ? invalidItems : [];
  const lines = [];
  for (const it of items) {
    const rawReason = String(it?.reason ?? 'invalid').trim() || 'invalid';
    const itemRef = typeof it?.ref === 'string' ? it.ref.trim() : '';
    if (itemRef && !rawReason.includes(itemRef)) {
      lines.push(`${itemRef}: ${rawReason}`);
    } else {
      lines.push(rawReason);
    }
  }
  return lines.join('\n') || 'invalid';
}

export function formatNeedsFormatMessage(ref, reasonText) {
  const body = String(reasonText ?? '').trim() || 'invalid';
  return `补格式 ${ref}\n${body}`;
}

export function formatNeedsUiMockupReason(missingItems) {
  const items = Array.isArray(missingItems) ? missingItems : [];
  const lines = [];
  for (const it of items) {
    const rawReason = String(it?.reason ?? '缺界面稿').trim() || '缺界面稿';
    const itemRef = typeof it?.ref === 'string' ? it.ref.trim() : '';
    if (itemRef && !rawReason.includes(itemRef)) {
      lines.push(`${itemRef}: ${rawReason}`);
    } else {
      lines.push(rawReason);
    }
  }
  return lines.join('\n') || '缺界面稿';
}

export function formatNeedsUiMockupMessage(ref, reasonText) {
  const body = String(reasonText ?? '').trim() || '缺界面稿';
  return `补界面稿 ${ref}\n${body}\n派界面执行会话出稿时须附尾注：${BUILD_DISPATCH_FOOTER}`;
}

export function stateFilePath(stateDir = process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR) {
  return join(stateDir, STATE_FILE_NAME);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseDispatchedEntryTs(entry) {
  if (typeof entry === 'number') {
    return Number.isFinite(entry) && entry > 0 ? entry : null;
  }
  if (!isPlainObject(entry)) return null;
  const hasTs = Object.hasOwn(entry, 'ts');
  const hasAt = Object.hasOwn(entry, 'at');
  if (!hasTs && !hasAt) return null;
  if (hasTs) {
    if (typeof entry.ts !== 'number' || !Number.isFinite(entry.ts) || entry.ts <= 0) return null;
    if (hasAt) {
      if (typeof entry.at !== 'string' || !entry.at.trim()) return null;
      const atTs = Date.parse(entry.at);
      if (!Number.isFinite(atTs) || atTs <= 0) return null;
    }
    return entry.ts;
  }
  if (typeof entry.at !== 'string' || !entry.at.trim()) return null;
  const atTs = Date.parse(entry.at);
  return Number.isFinite(atTs) && atTs > 0 ? atTs : null;
}

function parseTimestampMap(rawMap, fieldName, filePath) {
  if (!isPlainObject(rawMap)) {
    return { ok: false, error: `状态文件 ${fieldName} 字段无效: ${filePath}` };
  }
  const normalized = {};
  for (const [ref, entry] of Object.entries(rawMap)) {
    const ts = parseDispatchedEntryTs(entry);
    if (ts === null) {
      return { ok: false, error: `状态文件 ${fieldName} 条目时间戳无效（${ref}）: ${filePath}` };
    }
    normalized[ref] = ts;
  }
  return { ok: true, map: normalized };
}

/** 读取 24 小时防重发状态文件；不存在返回空映射，损坏、dispatched/needs_format/needs_ui_mockup 非对象或任一条目时间戳非法均报错（fail-closed）。 */
export function readDispatchState(filePath) {
  if (!existsSync(filePath)) return { ok: true, dispatched: {}, needs_format: {}, needs_ui_mockup: {} };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!isPlainObject(parsed)) return { ok: false, error: `状态文件结构无效: ${filePath}` };
    const dispatchedRes = Object.hasOwn(parsed, 'dispatched')
      ? parseTimestampMap(parsed.dispatched, 'dispatched', filePath)
      : { ok: true, map: {} };
    if (!dispatchedRes.ok) return dispatchedRes;
    const needsFormatRes = Object.hasOwn(parsed, 'needs_format')
      ? parseTimestampMap(parsed.needs_format, 'needs_format', filePath)
      : { ok: true, map: {} };
    if (!needsFormatRes.ok) return needsFormatRes;
    const needsUiMockupRes = Object.hasOwn(parsed, 'needs_ui_mockup')
      ? parseTimestampMap(parsed.needs_ui_mockup, 'needs_ui_mockup', filePath)
      : { ok: true, map: {} };
    if (!needsUiMockupRes.ok) return needsUiMockupRes;
    return {
      ok: true,
      dispatched: dispatchedRes.map,
      needs_format: needsFormatRes.map,
      needs_ui_mockup: needsUiMockupRes.map,
    };
  } catch (error) {
    return { ok: false, error: `读取状态文件失败 ${filePath}: ${error.message}` };
  }
}

function pruneAndMergeTimestampMap(existingMap, refs, { now, dedupeWindowMs }) {
  const next = {};
  const lowerToKey = new Map();
  for (const [ref, ts] of Object.entries(existingMap ?? {})) {
    if (now - ts < dedupeWindowMs) {
      const lower = ref.toLowerCase();
      if (!lowerToKey.has(lower) || next[lowerToKey.get(lower)].ts < ts) {
        if (lowerToKey.has(lower)) delete next[lowerToKey.get(lower)];
        next[ref] = { ts, at: new Date(ts).toISOString() };
        lowerToKey.set(lower, ref);
      }
    }
  }
  for (const ref of refs) {
    if (typeof ref === 'string' && ref.trim()) {
      const trimmed = ref.trim();
      const lower = trimmed.toLowerCase();
      if (lowerToKey.has(lower)) delete next[lowerToKey.get(lower)];
      next[trimmed] = { ts: now, at: new Date(now).toISOString() };
      lowerToKey.set(lower, trimmed);
    }
  }
  return next;
}

function writeDispatchState(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
  return payload;
}

/** 原子写回 24 小时防重发状态文件（派单记录），保留未过期的补格式与补界面稿记录并清理过期旧记录。 */
export function markDispatched(filePath, refs, { now = Date.now(), dedupeWindowMs = DEDUPE_WINDOW_MS } = {}) {
  const loaded = readDispatchState(filePath);
  if (!loaded.ok) throw new Error(loaded.error);
  const payload = {
    schemaVersion: 1,
    dispatched: pruneAndMergeTimestampMap(loaded.dispatched, refs, { now, dedupeWindowMs }),
    needs_format: pruneAndMergeTimestampMap(loaded.needs_format, [], { now, dedupeWindowMs }),
    needs_ui_mockup: pruneAndMergeTimestampMap(loaded.needs_ui_mockup, [], { now, dedupeWindowMs }),
  };
  return writeDispatchState(filePath, payload);
}

/** 原子写回 24 小时防重发状态文件（补格式通知记录），保留未过期的派单与补界面稿记录并清理过期旧记录。 */
export function markNeedsFormat(filePath, refs, { now = Date.now(), dedupeWindowMs = DEDUPE_WINDOW_MS } = {}) {
  const loaded = readDispatchState(filePath);
  if (!loaded.ok) throw new Error(loaded.error);
  const payload = {
    schemaVersion: 1,
    dispatched: pruneAndMergeTimestampMap(loaded.dispatched, [], { now, dedupeWindowMs }),
    needs_format: pruneAndMergeTimestampMap(loaded.needs_format, refs, { now, dedupeWindowMs }),
    needs_ui_mockup: pruneAndMergeTimestampMap(loaded.needs_ui_mockup, [], { now, dedupeWindowMs }),
  };
  return writeDispatchState(filePath, payload);
}

/** 原子写回 24 小时防重发状态文件（补界面稿通知记录），保留未过期的派单与补格式记录并清理过期旧记录。 */
export function markNeedsUiMockup(filePath, refs, { now = Date.now(), dedupeWindowMs = DEDUPE_WINDOW_MS } = {}) {
  const loaded = readDispatchState(filePath);
  if (!loaded.ok) throw new Error(loaded.error);
  const payload = {
    schemaVersion: 1,
    dispatched: pruneAndMergeTimestampMap(loaded.dispatched, [], { now, dedupeWindowMs }),
    needs_format: pruneAndMergeTimestampMap(loaded.needs_format, [], { now, dedupeWindowMs }),
    needs_ui_mockup: pruneAndMergeTimestampMap(loaded.needs_ui_mockup, refs, { now, dedupeWindowMs }),
  };
  return writeDispatchState(filePath, payload);
}

function lookupStateTs(stateMap, ref) {
  if (!stateMap || typeof stateMap !== 'object') return null;
  if (Object.hasOwn(stateMap, ref)) return stateMap[ref];
  const lower = ref.toLowerCase();
  for (const [k, v] of Object.entries(stateMap)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

export function isAllowedRepo(repo) {
  const lower = String(repo ?? '').toLowerCase();
  const [repoOwner] = lower.split('/');
  if (!ALLOWED_REPO_OWNERS.has(repoOwner)) return false;
  if (EXCLUDED_REPOS.has(lower)) return false;
  return true;
}

export function isChildBoardItem(item) {
  const title = String(item?.title ?? '');
  const isRootTitle = ROOT_TITLE_RE.test(title);
  if (item?.kind === '子issue') return true;
  if (item?.parent || item?.parent_issue_url) return true;
  const labels = Array.isArray(item?.labels) ? item.labels : [];
  if (!isRootTitle && labels.some((l) => String(l).trim().toLowerCase() === '子issue')) return true;
  if (!isRootTitle && CHILD_TITLE_RE.test(title)) return true;
  return false;
}

export function checkDispatchAuthorization(body) {
  const authorization = authorizationFromBody(body);
  if (!authorization && splitSections(body).some(section => section.heading === '授权单')) {
    throw new Error('授权单格式无效或重复，请核对原始授权，不得新增权限');
  }
  // 看板只消费撤销状态，不能把正文条目转交为执行权限。
  return authorization && { revoked: authorization.revoked === true };
}

export const EXCLUSION_POLICY = Object.freeze({
  invalid_ref: 'skip', not_owner_author: 'skip', not_open: 'skip', child_issue: 'skip',
  repo_excluded: 'skip', hold_label: 'skip', assigned_to_others: 'skip', has_charter: 'skip',
  recently_dispatched: 'skip', needs_ui_confirm: 'skip', all_done: 'skip', invalid_video: 'notify', public_video: 'notify',
  priority_excluded: 'notify', batch_status_invalid: 'notify', invalid_authorization: 'notify',
  source_check_failed: 'retry', charter_check_failed: 'retry', batch_status_failed: 'retry', visibility_failed: 'retry', dependency_failed: 'retry',
});

function bodyVersion(body) {
  return typeof body === 'string' ? createHash('sha256').update(body).digest('hex') : undefined;
}

function auxCacheKey(ref, version) {
  return version ? ref + '|' + version : ref;
}

function requestFormat(list, cache, now, windowMs, issue, reasons) {
  const last = lookupStateTs(cache, auxCacheKey(issue.ref, issue.bodyVersion));
  if (typeof last === 'number' && now - last < windowMs) return last;
  const reason = formatNeedsFormatReason(reasons);
  list.push({ ...issue, target: 'BUILD', reasons, reason, message: formatNeedsFormatMessage(issue.ref, reason) });
  return null;
}

const READ_FAILURES = {
  source_check_failed: '来源授权',
  charter_check_failed: '章程',
  batch_status_failed: '状态',
  visibility_failed: '仓库可见性',
  dependency_failed: '范围或依赖',
};

// 只保留未恢复的故障。公开仓提醒立即发，不能和读取失败互相抵消。
export function planReadFailures(excluded, previous = {}) {
  const failures = {};
  const alerts = [];
  for (const { ref, reason } of excluded) {
    const policy = EXCLUSION_POLICY[reason];
    if (!policy) throw new Error('未归类的跳过原因：' + reason);
    const publicVideo = reason === 'public_video';
    if (policy !== 'retry' && !publicVideo) continue;
    const key = ref.toLowerCase();
    const prior = previous[key];
    const same = (prior?.publicVideo === true) === publicVideo;
    const count = same ? (prior?.count ?? 0) + 1 : 1;
    const notified = same && prior?.notified === true;
    failures[key] = { count, notified, publicVideo };
    if (notified || (!publicVideo && count < 3)) continue;
    const message = publicVideo
      ? '视频任务开在公开仓 ' + ref + '，已停止派发。请核对目标私有仓，不要在公开仓补充视频内容。'
      : '看板读取失败 ' + ref + '\n连续 ' + count + ' 轮读取失败，本轮无法读取' + READ_FAILURES[reason] + '，请排查。看板会继续重试。';
    alerts.push({ ref, message });
  }
  return { failures, alerts };
}

export function selectCandidates(
  boardItems,
  {
    owner = DEFAULT_OWNER,
    readCharter,
    readBatchStatus, readBody = item => item.body,
    verifySource = () => false,
    dispatchedCache = {},
    needsFormatCache = {},
    needsUiMockupCache = {},
    now = Date.now(),
    dedupeWindowMs = DEDUPE_WINDOW_MS,
  } = {},
) {
  const list = boardItems instanceof Map ? [...boardItems.values()] : (Array.isArray(boardItems) ? boardItems : []);
  const ownerLower = String(owner).toLowerCase();
  const candidates = [];
  const takeovers = [];
  const excluded = [];
  const activeRoots = [];
  const needsFormat = [];
  const needsUiMockup = [];
  const seenRefs = new Set();

  for (const item of list) {
    const rawRef = item?.url ?? item?.ref;
    let parsed;
    try {
      parsed = parseIssueRef(rawRef);
    } catch {
      excluded.push({ ref: String(rawRef ?? ''), reason: 'invalid_ref', detail: '无效 issue 引用' });
      continue;
    }
    const { repo, number, ref } = parsed;
    if (seenRefs.has(ref.toLowerCase())) continue;
    seenRefs.add(ref.toLowerCase());

    const title = String(item?.title ?? '');
    const isRoot = ROOT_TITLE_RE.test(title);

    if (String(item?.state ?? '').toUpperCase() !== 'OPEN') {
      excluded.push({ ref, title, reason: 'not_open', detail: `状态不是 OPEN（实际：${item?.state ?? '空'}）` });
      continue;
    }
    if (isChildBoardItem(item)) {
      excluded.push({ ref, title, reason: 'child_issue', detail: '子 issue 由所属总 issue 推进，不单独派单' });
      continue;
    }
    if (!isAllowedRepo(repo)) {
      excluded.push({ ref, title, reason: 'repo_excluded', detail: `仓库不在常设授权范围内（${repo}）` });
      continue;
    }

    const labels = Array.isArray(item?.labels) ? item.labels : [];
    if (labels.some((l) => String(l).trim().toLowerCase() === 'hold')) {
      excluded.push({ ref, title, reason: 'hold_label', detail: '挂有 hold 标签' });
      continue;
    }
    if (isAssignedToOthers(item?.assignees ?? [], owner)) {
      excluded.push({ ref, title, reason: 'assigned_to_others', detail: `已指派给他人（${(item?.assignees ?? []).join(', ')}）` });
      continue;
    }

    if (String(item?.author ?? '').toLowerCase() !== ownerLower) {
      try {
        if (verifySource(item, ref) !== true) {
          excluded.push({ ref, title, reason: 'not_owner_author', detail: '非本人创建，未核实本人授权' });
          continue;
        }
      } catch {
        excluded.push({ ref, title, reason: 'source_check_failed', detail: '无法读取来源授权，稍后重试' });
        continue;
      }
    }

    const hasBoardPriority = item?.priority != null && String(item.priority).trim() !== '';
    let priority = normalizePriority(item?.priority);
    if (typeof readCharter !== 'function') {
      throw new Error('selectCandidates 必须传入 readCharter');
    }
    let charterRes;
    try {
      charterRes = readCharter(ref, item);
      if (!charterRes || charterRes.ok === false || (!charterRes.schema && !Object.hasOwn(charterRes, 'charter'))) {
        throw new Error(charterRes?.error ?? '章程响应无效');
      }
    } catch (error) {
      excluded.push({ ref, title, reason: 'charter_check_failed', detail: `读取章程失败：${error?.message ?? String(error)}` });
      continue;
    }
    const charter = charterRes?.charter ?? (charterRes && charterRes.schema ? charterRes : null);
    if (charter) {
      activeRoots.push({ ref, repo, number, title, charter, item });
      excluded.push({ ref, title, reason: 'has_charter', detail: '已有批准执行章程（已在推进中）' });
      continue;
    }

    const lastDispatchedTs = lookupStateTs(dispatchedCache, ref);
    if (typeof lastDispatchedTs === 'number' && Number.isFinite(lastDispatchedTs) && now - lastDispatchedTs < dedupeWindowMs) {
      excluded.push({
        ref,
        title,
        reason: 'recently_dispatched',
        detail: `24 小时内已派单（上次：${new Date(lastDispatchedTs).toISOString()}）`,
      });
      continue;
    }

    if (typeof readBatchStatus !== 'function') {
      throw new Error('selectCandidates 必须传入 readBatchStatus');
    }
    let cachedBody;
    let bodyLoaded = false;
    const getBody = () => {
      if (!bodyLoaded) {
        cachedBody = readBody(item, ref);
        bodyLoaded = true;
      }
      return cachedBody;
    };
    const version = () => bodyVersion(getBody());
    let statusRes;
    try {
      statusRes = readBatchStatus(ref, item);
    } catch (error) {
      // batchStatus 在返回状态前也会执行 videoBatch，声明错误不能当成网络故障。
      if (/^视频(?:任务存在多个声明|子单执行类型不一致|和普通任务不可混派)/.test(error?.message)) {
        excluded.push({ ref, title, reason: 'invalid_video', detail: error.message });
        requestFormat(needsFormat, needsFormatCache, now, dedupeWindowMs,
          { ref, repo, title, priority, createdAt: item?.createdAt ?? null, bodyVersion: version() }, [{ ref, reason: error.message }]);
        continue;
      }
      excluded.push({ ref, title, reason: 'batch_status_failed', detail: `batch.mjs status 报错：${error?.message ?? String(error)}` });
      continue;
    }
    // 看板可能不带正文，batch 读取的是 GitHub 上的当前内容。
    if (!isRoot && (statusRes?.declared_parent || declaredParent(item.body, repo))) {
      excluded.push({ ref, title, reason: 'child_issue', detail: '首行已声明总 issue，不能当独立 issue 派送' });
      continue;
    }
    const statusItems = Array.isArray(statusRes?.items) ? statusRes.items : null;
    if (statusRes?.ok === false || !statusItems) {
      excluded.push({
        ref,
        title,
        reason: 'batch_status_failed',
        detail: statusRes?.ok === false
          ? `batch.mjs status 返回失败：${statusRes?.error ?? 'ok=false'}`
          : 'batch.mjs status 缺少 items 数组',
      });
      continue;
    }
    const outside = [pullDeclaration(item.body).pr_repo, ...statusItems.map(it => it?.pr_repo)]
      .find(target => target && !isAllowedRepo(target));
    if (outside) {
      excluded.push({ ref, title, reason: 'repo_excluded', detail: '声明的 PR 仓不在常设授权范围内（' + outside + '）' });
      continue;
    }
    const existing = statusItems.some(it => ['needs_owner', 'in_progress'].includes(it?.state));
    if (!hasBoardPriority) {
      try {
        priority = normalizePriority(parsePriorityFromBody(getBody()));
      } catch (error) {
        if (!existing) {
          excluded.push({ ref, title, reason: 'batch_status_failed', detail: `读取正文核对优先级失败：${error?.message ?? String(error)}` });
          continue;
        }
      }
    }
    const issue = { ref, repo, title, priority, createdAt: item?.createdAt ?? null };
    if (!existing && (!priority || !ALLOWED_PRIORITIES.has(priority))) {
      const detail = '优先级缺失或无效，请按范式补齐 P0–P3';
      requestFormat(needsFormat, needsFormatCache, now, dedupeWindowMs, { ...issue, bodyVersion: version() }, [{ ref, reason: detail }]);
      excluded.push({ ref, title, reason: 'priority_excluded', detail });
      continue;
    }
    const invalidItems = statusItems.filter((it) => it?.state === 'invalid');
    if (!existing && invalidItems.length > 0) {
      const detail = invalidItems.map((it) => `${it.ref}: ${it.reason ?? 'invalid'}`).join('；');
      const lastFormatTs = requestFormat(needsFormat, needsFormatCache, now, dedupeWindowMs, { ...issue, bodyVersion: version() },
        invalidItems.map(it => ({ ref: it.ref ?? ref, reason: String(it.reason ?? 'invalid') })));
      excluded.push({
        ref,
        title,
        reason: 'batch_status_invalid',
        detail: lastFormatTs !== null
          ? `存在 invalid 项（${detail}）；24 小时内已通知补格式（上次：${new Date(lastFormatTs).toISOString()}）`
          : `存在 invalid 项（${detail}）`,
      });
      continue;
    }
    const uiConfirmItems = statusItems.filter((it) => it?.state === 'needs_ui_confirm');
    if (!existing && uiConfirmItems.length > 0) {
      const missingItems = uiConfirmItems.filter((it) => String(it?.reason ?? '').trim() === '缺界面稿');
      const detail = uiConfirmItems.map((it) => `${it.ref ?? ref}: ${it.reason ?? 'needs_ui_confirm'}`).join('；');
      let notifiedSuffix = '';
      if (missingItems.length > 0) {
        const bodyHash = version();
        const lastUiTs = lookupStateTs(needsUiMockupCache, auxCacheKey(ref, bodyHash));
        const recentlyNotified = typeof lastUiTs === 'number'
          && Number.isFinite(lastUiTs)
          && now - lastUiTs < dedupeWindowMs;
        if (!recentlyNotified) {
          const reasonText = formatNeedsUiMockupReason(missingItems);
          needsUiMockup.push({
            bodyVersion: bodyHash,
            ref,
            repo,
            title,
            priority,
            createdAt: item?.createdAt ?? null,
            target: 'BUILD',
            reasons: missingItems.map((it) => ({
              ref: it.ref ?? ref,
              reason: String(it.reason ?? '缺界面稿'),
            })),
            reason: reasonText,
            message: formatNeedsUiMockupMessage(ref, reasonText),
          });
        } else {
          notifiedSuffix = `；24 小时内已通知补界面稿（上次：${new Date(lastUiTs).toISOString()}）`;
        }
      }
      excluded.push({
        ref,
        title,
        reason: 'needs_ui_confirm',
        detail: `存在 needs_ui_confirm 项（${detail}）${notifiedSuffix}`,
      });
      continue;
    }
    if (statusItems.length > 0 && statusItems.every((it) => it?.state === 'done')) {
      excluded.push({ ref, title, reason: 'all_done', detail: '子项已全部关闭，待验收而非新开' });
      continue;
    }

    const queue = existing ? takeovers : candidates;
    queue.push({
      ref,
      repo,
      number,
      url: item?.url ?? `https://github.com/${repo}/issues/${number}`,
      title,
      kind: isRoot ? 'parent' : 'single',
      priority,
      createdAt: item?.createdAt ?? null,
      scopesByRepo: item?.scopesByRepo ?? null,
      scopes: item?.scopes ?? null,
      dependencies: Array.isArray(item?.dependencies) ? item.dependencies : [],
      batchStatus: statusRes,
    });
  }

  return { candidates, takeovers, excluded, activeRoots, needs_format: needsFormat, needs_ui_mockup: needsUiMockup };
}

/**
 * SC4 候选排序纯函数：
 * 1) P0 → P1 → P2；
 * 2) 同一档里，被别的候选依赖的先开（传递闭包的被依赖数多的先开，直接/传递依赖方向上游优先）；
 * 3) 再按创建时间早的先开；
 * 4) 兜底按 ref 字典序保证稳定。
 */
export function sortCandidates(candidates) {
  const list = Array.isArray(candidates) ? [...candidates] : [];
  if (list.length <= 1) return list;

  const byKey = new Map(list.map((c) => [c.ref.toLowerCase(), c]));
  const directDeps = new Map();
  const reverseDeps = new Map();
  for (const c of list) {
    const key = c.ref.toLowerCase();
    directDeps.set(key, new Set());
    reverseDeps.set(key, new Set());
  }
  for (const c of list) {
    const from = c.ref.toLowerCase();
    for (const depRef of Array.isArray(c.dependencies) ? c.dependencies : []) {
      const depKey = String(depRef).toLowerCase();
      if (depKey !== from && byKey.has(depKey)) {
        directDeps.get(from).add(depKey);
        reverseDeps.get(depKey).add(from);
      }
    }
  }

  const transitiveDependents = new Map();
  for (const key of byKey.keys()) {
    const visited = new Set();
    const stack = [...reverseDeps.get(key)];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === key || visited.has(cur)) continue;
      visited.add(cur);
      for (const nxt of reverseDeps.get(cur) ?? []) {
        if (!visited.has(nxt)) stack.push(nxt);
      }
    }
    transitiveDependents.set(key, visited);
  }

  const createdMs = (c) => {
    const ts = Date.parse(c?.createdAt ?? '');
    return Number.isFinite(ts) ? ts : Number.MAX_SAFE_INTEGER;
  };
  const prioRank = (c) => PRIORITY_RANK[c?.priority] ?? 99;

  return list.sort((a, b) => {
    const pr = prioRank(a) - prioRank(b);
    if (pr !== 0) return pr;

    const aKey = a.ref.toLowerCase();
    const bKey = b.ref.toLowerCase();
    const bDependsOnA = transitiveDependents.get(aKey)?.has(bKey) ?? false;
    const aDependsOnB = transitiveDependents.get(bKey)?.has(aKey) ?? false;
    if (bDependsOnA !== aDependsOnB) return bDependsOnA ? -1 : 1;

    const depDiff = (transitiveDependents.get(bKey)?.size ?? 0) - (transitiveDependents.get(aKey)?.size ?? 0);
    if (depDiff !== 0) return depDiff;

    const timeDiff = createdMs(a) - createdMs(b);
    if (timeDiff !== 0) return timeDiff;

    return a.ref.localeCompare(b.ref);
  });
}

function extractRootBodyDeps(body, repo, selfRef, completed) {
  const sections = splitSections(body ?? '');
  const depText = sectionText(sections, '依赖');
  if (!depText) return [];
  // 旧总单允许背景引用，逐句兼容，不能因一句不规范而丢弃其他句的合入核验。
  const deps = parseDeps(depText, repo, selfRef, { legacyRoot: true });
  for (const ref of deps.completed) completed.add(ref);
  return deps.hard;
}

function extractScopesAndDepsFromRoot(root, children, { includeClosedChildren = false } = {}) {
  const internalRefs = new Set([
    root.ref.toLowerCase(),
    ...children.map((c) => `${c.repo}#${c.issue.number}`.toLowerCase()),
  ]);
  const scopesByRepo = {};
  const externalDeps = [];
  const completed = new Set();

  const addScope = (repo, list) => {
    if (!list.length) return;
    const key = repo.toLowerCase();
    if (!scopesByRepo[key]) scopesByRepo[key] = [];
    for (const pattern of list) {
      if (!scopesByRepo[key].includes(pattern)) scopesByRepo[key].push(pattern);
    }
  };
  const addExternalDep = (depRef) => {
    const lower = depRef.toLowerCase();
    if (internalRefs.has(lower)) return;
    if (!externalDeps.some((d) => d.toLowerCase() === lower)) externalDeps.push(depRef);
  };

  for (const dep of extractRootBodyDeps(root.issue.body, root.repo, root.ref, completed)) {
    addExternalDep(dep);
  }

  const targets = children.length
    ? children.filter((c) => includeClosedChildren || c.issue?.state !== 'closed')
    : [{ repo: root.repo, issue: root.issue }];

  for (const { repo, issue } of targets) {
    const itemRef = `${repo}#${issue.number}`;
    const sections = splitSections(issue.body ?? '');
    const scopeText = sectionText(sections, '范围');
    if (scopeText) {
      try {
        addScope(repo, toScope(scopeText, itemRef));
      } catch {
        // 已推进的旧 issue 若未严格按范围模板写，不中断其他仓分析；候选自身已由 batch.mjs status 校验过。
      }
    }
    const depText = sectionText(sections, '依赖');
    if (depText) {
      try {
        const parsed = parseDeps(depText, repo, itemRef);
        for (const ref of parsed.completed) completed.add(ref);
        for (const dep of parsed.hard) addExternalDep(dep);
      } catch {
        // 同上
      }
    }
  }

  return {
    rootRef: root.ref,
    repo: root.repo,
    scopesByRepo,
    dependencies: externalDeps,
    ...(completed.size ? { completed } : {}),
  };
}

/** 从总 issue / 独立 issue 提取按仓归类的「范围」与外部依赖（不含本总 issue 内部子 issue 互依）。 */
export function extractIssueScopesAndDeps(gh, ref, { includeClosedChildren = false } = {}) {
  const { root, children } = readRoot(gh, ref);
  return extractScopesAndDepsFromRoot(root, children, { includeClosedChildren });
}

const ACTIVE_ROOT_PRS_GRAPHQL = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issue(number:$number){
      timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT]){
        pageInfo{hasNextPage}
        nodes{
          ... on CrossReferencedEvent{
            source{
              __typename
              ... on PullRequest{
                number
                state
                merged
                headRefOid
                url
                body
                repository{nameWithOwner}
              }
            }
          }
        }
      }
      subIssues(first:100){
        pageInfo{hasNextPage}
        nodes{
          number
          repository{nameWithOwner}
          timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT]){
            pageInfo{hasNextPage}
            nodes{
              ... on CrossReferencedEvent{
                source{
                  __typename
                  ... on PullRequest{
                    number
                    state
                    merged
                    headRefOid
                    url
                    body
                    repository{nameWithOwner}
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

function readActiveRootLinkedPulls(ghByOwner, root, children) {
  const rootTarget = { repo: root.repo, number: root.number, ref: root.ref };
  const childTargets = children.map((c) => ({
    repo: c.repo,
    number: c.issue.number,
    ref: `${c.repo}#${c.issue.number}`,
  }));
  const rootGh = ghByOwner(root.repo.split('/')[0]);

  if (rootGh.__supportsGraphql === true) {
    const [owner, name] = root.repo.split('/');
    const gql = rootGh([
      'api',
      'graphql',
      '-f',
      `query=${ACTIVE_ROOT_PRS_GRAPHQL}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${root.number}`,
    ]);
    if (Array.isArray(gql?.errors) && gql.errors.length > 0) {
      throw new Error(`读取 ${root.ref} 关联 PR 失败（GraphQL errors）`);
    }
    const issueNode = gql?.data?.repository?.issue;
    if (!issueNode) {
      throw new Error(`读取 ${root.ref} 关联 PR 失败（缺少 issue 节点）`);
    }
    const rootPrs = linkedPullsFromGraphql(rootGh, rootTarget, issueNode.timelineItems);
    const subNodes = issueNode.subIssues?.pageInfo?.hasNextPage
      ? null
      : new Map(
        (Array.isArray(issueNode.subIssues?.nodes) ? issueNode.subIssues.nodes : [])
          .filter((n) => n?.repository?.nameWithOwner && Number.isInteger(n?.number))
          .map((n) => [`${n.repository.nameWithOwner}#${n.number}`.toLowerCase(), n]),
      );
    const allPrs = [...rootPrs];
    for (const childTarget of childTargets) {
      const childGh = ghByOwner(childTarget.repo.split('/')[0]);
      const subNode = subNodes?.get(childTarget.ref.toLowerCase());
      const prs = subNode
        ? linkedPullsFromGraphql(childGh, childTarget, subNode.timelineItems)
        : linkedPulls(childGh, childTarget);
      allPrs.push(...prs);
    }
    return allPrs;
  }

  const allPrs = [];
  for (const target of [rootTarget, ...childTargets]) {
    const gh = ghByOwner(target.repo.split('/')[0]);
    allPrs.push(...linkedPulls(gh, target));
  }
  return allPrs;
}

/**
 * 采集在推进总 issue / 独立 issue 的子 issue 与关联 PR 状态，供阀门⑤判断是否「只剩验收或统计」：
 * - 有 GitHub 子 issue 且仍有未关子 issue → 短路返回（无需查 PR）；
 * - 有 GitHub 子 issue 且子 issue 全关 → 复用 accept.mjs 的 linkedPulls / linkedPullsFromGraphql 检查总 issue 与各子 issue 是否还有开着的关联 PR；
 * - 无子 issue 的独立 issue（非 [总] 标题）→ 检查自身关联 PR 是否有已合并 PR 且无开着 PR。
 * 任一 GitHub 读取失败由调用方捕获并标 lookupFailed=true，按仍在推进处理（fail-closed）。
 */
function collectActiveRootWorkStatusWithPrs(ghByOwner, root, children) {
  const childCount = children.length;
  const openChildCount = children.filter((c) => String(c.issue?.state ?? '').toLowerCase() !== 'closed').length;
  if (childCount > 0 && openChildCount > 0) {
    return {
      workStatus: {
        childCount,
        openChildCount,
        openPrCount: null,
        mergedPrCount: null,
        lookupFailed: false,
      },
      prs: null,
    };
  }
  if (childCount === 0 && ROOT_TITLE_RE.test(String(root?.issue?.title ?? ''))) {
    return {
      workStatus: {
        childCount: 0,
        openChildCount: 0,
        openPrCount: null,
        mergedPrCount: null,
        isParentWithoutChildren: true,
        lookupFailed: false,
      },
      prs: null,
    };
  }

  const allPrs = readActiveRootLinkedPulls(ghByOwner, root, children);
  const seenPrs = new Map();
  let openPrCount = 0;
  let mergedPrCount = 0;
  for (const pr of allPrs) {
    const key = String(pr.ref ?? '').toLowerCase();
    if (!key || seenPrs.has(key)) continue;
    seenPrs.set(key, pr);
    const isClosed = String(pr.state ?? '').toLowerCase() === 'closed';
    if (!isClosed) {
      openPrCount += 1;
    } else if (pr.merged === true) {
      mergedPrCount += 1;
    }
  }

  return {
    workStatus: {
      childCount,
      openChildCount,
      openPrCount,
      mergedPrCount,
      lookupFailed: false,
    },
    prs: [...seenPrs.values()],
  };
}

export function collectActiveRootWorkStatus(ghByOwner, root, children) {
  return collectActiveRootWorkStatusWithPrs(ghByOwner, root, children).workStatus;
}

/**
 * 采集在推进总 issue / 独立 issue 开着的关联 PR 的改动文件列表（按仓小写键去重，重命名同时保留新旧路径），
 * 供阀门⑤热点文件规则 (c) 使用；任一 GitHub 读取失败由调用方捕获并按 fail-closed 记为 unknown。
 */
export function collectActiveRootOpenPrFiles(ghByOwner, root, children, { linkedPullsList = null } = {}) {
  const allPrs = linkedPullsList ?? readActiveRootLinkedPulls(ghByOwner, root, children);
  const seenPrs = new Set();
  const filesByRepo = {};
  const seenFilesByRepo = new Map();
  for (const pr of allPrs) {
    const key = String(pr?.ref ?? '').toLowerCase();
    if (!key || seenPrs.has(key)) continue;
    seenPrs.add(key);
    if (String(pr.state ?? '').toLowerCase() === 'closed') continue;
    const { repo, number } = parseIssueRef(pr.ref);
    const repoKey = repo.toLowerCase();
    const entries = readPrFileEntries(ghByOwner(repo.split('/')[0]), repo, number);
    let fileSet = seenFilesByRepo.get(repoKey);
    if (!fileSet) {
      fileSet = new Set();
      seenFilesByRepo.set(repoKey, fileSet);
      filesByRepo[repoKey] = [];
    }
    for (const entry of entries) {
      for (const name of [entry?.filename, entry?.previous_filename]) {
        if (typeof name === 'string' && name.trim() && !fileSet.has(name)) {
          fileSet.add(name);
          filesByRepo[repoKey].push(name);
        }
      }
    }
  }
  return filesByRepo;
}

/**
 * 纯函数编排：结合排序后的候选、全局阀门、每仓阀门与代码重叠/依赖阀门，产出本轮派单与排队结果。
 */
export function planDispatch({
  readPilot,
  candidates = [],
  activeRoots = [],
  globalValves = [],
  repoValves = {},
  repoCardsByRepo = {},
  openIssueRefs = new Set(),
  depLookupFailedByRef = {},
  activeScopeFailedRepos = new Set(),
  codeOverlapEnabled = true,
  codeOverlapDisabledReason = null,
} = {}) {
  const sorted = sortCandidates(candidates);
  const activeRefSet = new Set(activeRoots.map((r) => String(r?.ref ?? '').toLowerCase()).filter(Boolean));
  const eligibleSorted = sorted.filter((c) => !activeRefSet.has(c.ref.toLowerCase()));

  const closedGlobal = globalValves.filter((v) => v.enabled !== false && !v.open);
  const disabledValves = globalValves.filter((v) => v.enabled === false);

  const repoValveMap = new Map();
  for (const [repo, verdict] of Object.entries(repoValves ?? {})) {
    repoValveMap.set(repo.toLowerCase(), verdict);
  }

  const toDispatch = [];
  const planned = new Set();
  const queued = [];
  const candidateValves = {};
  const closedValves = [...closedGlobal];
  const sameFileConflicts = [];

  if (closedGlobal.length > 0) {
    for (const c of eligibleSorted) {
      queued.push({
        ref: c.ref,
        title: c.title,
        priority: c.priority,
        createdAt: c.createdAt,
        blockedBy: closedGlobal.map((v) => ({ valve: v.id, reason: v.reason })),
      });
    }
  } else {
    const effectiveActiveRoots = [...activeRoots];
    for (const c of eligibleSorted) {
      const blockers = [];

      const touchedRepos = new Set([String(c.repo).toLowerCase()]);
      for (const r of Object.keys(c.scopesByRepo ?? {})) touchedRepos.add(r.toLowerCase());

      for (const repo of touchedRepos) {
        const rv = repoValveMap.get(repo);
        if (rv && rv.enabled !== false && !rv.open) {
          blockers.push({ valve: rv.id, repo, reason: rv.reason });
          if (!closedValves.some((v) => v.id === rv.id && v.repo?.toLowerCase() === repo)) {
            closedValves.push(rv);
          }
        }
      }

      const depErr = depLookupFailedByRef[c.ref] ?? depLookupFailedByRef[c.ref.toLowerCase()] ?? null;
      const overlapVerdict = checkCodeOverlapValve({
        candidate: c,
        activeRoots: effectiveActiveRoots,
        repoCardsByRepo,
        openIssueRefs: c.openIssueRefs ?? openIssueRefs,
        depLookupFailed: Boolean(depErr),
        depLookupError: typeof depErr === 'string' ? depErr : null,
        activeScopeFailedRepos,
        enabled: codeOverlapEnabled,
        disabledReason: codeOverlapDisabledReason,
      });
      candidateValves[c.ref] = overlapVerdict;
      if (overlapVerdict.enabled !== false && !overlapVerdict.open) {
        blockers.push({ valve: overlapVerdict.id, reason: overlapVerdict.reason });
        closedValves.push({ ...overlapVerdict, ref: c.ref });
      }

      const candidateSameFiles = [];
      for (const active of effectiveActiveRoots) {
        if (evaluateAcceptOnlyActiveRoot(active).acceptOnly) continue;
        const sameFileRepos = new Set([String(c.repo ?? '').toLowerCase(), ...Object.keys(c.scopesByRepo ?? {}).map((repo) => repo.toLowerCase())]);
        for (const repo of sameFileRepos) {
          for (const pair of sameFilePairs(c, active, repo)) candidateSameFiles.push(pair);
        }
      }
      for (const pair of overlapVerdict.metrics?.sameFiles ?? []) {
        candidateSameFiles.push({ withIssue: pair.withRoot, file: pair.file });
      }
      const dedupedSameFiles = [];
      const seenSameFiles = new Set();
      for (const pair of candidateSameFiles) {
        const key = `${String(pair.withIssue).toLowerCase()}\u0000${pair.file}`;
        if (!pair.file || seenSameFiles.has(key)) continue;
        seenSameFiles.add(key);
        dedupedSameFiles.push({ withIssue: pair.withIssue, file: pair.file });
      }

      let pilot;
      if (!blockers.length && readPilot !== undefined) {
        const { reviewPilot } = createRequire(import.meta.url)('../../../tools/swarm-planner/adapter.mjs');
        const verdict = reviewPilot(readPilot, { phase: 'board', root: c.ref, item: c.ref });
        if (verdict.action !== 'original') {
          if (['hold', 'reuse'].includes(verdict.action) || planned.has(verdict.operationId)) {
            blockers.push({ valve: 'pilot', reason: verdict.action === 'allow' ? 'duplicate' : verdict.reason,
              ...(verdict.action === 'reuse' ? { pilot: verdict } : {}) });
          } else {
            planned.add(verdict.operationId);
            pilot = verdict;
          }
        }
      }
      if (blockers.length > 0) {
        queued.push({
          ref: c.ref,
          title: c.title,
          priority: c.priority,
          createdAt: c.createdAt,
          blockedBy: blockers,
        });
      } else {
        for (const pair of dedupedSameFiles) {
          sameFileConflicts.push({ candidate: c.ref, withIssue: pair.withIssue, file: pair.file });
        }
        const warnings = overlapVerdict.metrics?.warnings ?? [];
        toDispatch.push({
          ...(pilot ? { pilot } : {}),
          ref: c.ref,
          repo: c.repo,
          title: c.title,
          priority: c.priority,
          createdAt: c.createdAt,
          target: 'BUILD',
          message: formatDispatchMessage(c.ref, dedupedSameFiles, warnings),
          reminders: dispatchReminders(dedupedSameFiles, warnings),
          warnings,
          sameFileConflicts: dedupedSameFiles,
        });
        effectiveActiveRoots.push({
          ref: c.ref,
          repo: c.repo,
          scopesByRepo: c.scopesByRepo ?? (c.scopes ? { [c.repo.toLowerCase()]: c.scopes } : {}),
        });
      }
    }
  }

  return {
    candidates: eligibleSorted.map((c) => ({
      ref: c.ref,
      repo: c.repo,
      title: c.title,
      priority: c.priority,
      createdAt: c.createdAt,
      dependencies: c.dependencies ?? [],
    })),
    toDispatch,
    queued,
    valves: {
      global: globalValves,
      byRepo: Object.fromEntries([...repoValveMap.entries()]),
      byCandidate: candidateValves,
      closed: closedValves,
      disabled: disabledValves,
    },
    sameFileConflicts,
  };
}

export function formatDispatchSummary(report) {
  const parts = [
    `候选 ${report.candidates.length} 条`,
    `请接管 ${report.takeovers?.length ?? 0} 条`,
    `本轮派发 ${report.toDispatch.length} 条${report.toDispatch.length ? `（${report.toDispatch.map((d) => d.ref).join('、')}）` : ''}`,
    `排队等待 ${report.queued.length} 条`,
  ];
  for (const entry of report.excluded ?? []) {
    if (entry.reason === 'public_video' || EXCLUSION_POLICY[entry.reason] === 'retry') parts.push(`${entry.ref} ${entry.detail}`);
  }
  const needsFormat = Array.isArray(report.needs_format) ? report.needs_format : [];
  if (needsFormat.length > 0) {
    parts.push(`待补格式 ${needsFormat.length} 条（${needsFormat.map((n) => n.ref).join('、')}）`);
  }
  const needsUiMockup = Array.isArray(report.needs_ui_mockup) ? report.needs_ui_mockup : [];
  if (needsUiMockup.length > 0) {
    parts.push(`待补界面稿 ${needsUiMockup.length} 条（${needsUiMockup.map((n) => n.ref).join('、')}）`);
  }
  const sameFileConflicts = Array.isArray(report.sameFileConflicts) ? report.sameFileConflicts : [];
  if (sameFileConflicts.length > 0) {
    parts.push(`同文件并行提醒 ${sameFileConflicts.length} 条（${sameFileConflicts.map((p) => `${p.candidate}↔${p.withIssue}:${p.file}`).join('、')}）`);
  }
  for (const item of report.toDispatch) {
    for (const warning of item.warnings ?? []) parts.push(`${item.ref} 提醒：${warning}`);
  }
  const closed = report.valves?.closed ?? [];
  if (closed.length > 0) {
    parts.push(`关闭阀门：${closed.map((v) => `${v.id}${v.repo ? `[${v.repo}]` : ''}${v.ref ? `[${v.ref}]` : ''}=${v.reason}`).join('；')}`);
  }
  const disabled = report.valves?.disabled ?? [];
  if (disabled.length > 0) {
    parts.push(`未启用：${disabled.map((v) => v.reason).join('；')}`);
  }
  return parts.join(' | ');
}

export const DEFAULT_READ_CONCURRENCY = 4;
export const MAX_READ_CONCURRENCY = 8;

const WRITE_FLAG_RE = /^(?:-X|--method|-f|-F|--raw-field|--field|--input)(?:=|$)/;
const TASK_ISSUE_LINE_RE = /^任务 issue[：:]\s*([\w.-]+\/[\w.-]+#\d+)\s*$/m;

export function resolveReadConcurrency(raw = process.env.BUILD_DISPATCH_CONCURRENCY) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_READ_CONCURRENCY;
  const parsed = Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_READ_CONCURRENCY;
  return Math.min(parsed, MAX_READ_CONCURRENCY);
}

/** 判定一次 gh 调用是否为本轮可安全复用的纯只读请求（排除写操作与实时 rate_limit）。 */
export function isCacheableGhRead(args) {
  if (!Array.isArray(args) || args.length < 2 || args[0] !== 'api') return false;
  const endpoint = String(args[1] ?? '');
  if (!endpoint || endpoint === 'rate_limit' || endpoint.startsWith('rate_limit?')) return false;
  if (endpoint === 'graphql') {
    let queryText = null;
    for (let i = 2; i < args.length; i++) {
      const arg = String(args[i]);
      if (arg === '-X' || arg === '--method' || arg.startsWith('-X') || arg.startsWith('--method=')) return false;
      if (arg === '--input' || arg.startsWith('--input=')) return false;
      if ((arg === '-f' || arg === '--raw-field') && i + 1 < args.length) {
        const val = String(args[i + 1]);
        if (val.startsWith('query=')) queryText = val.slice(6);
        i += 1;
        continue;
      }
      if (arg.startsWith('-fquery=') || arg.startsWith('--raw-field=query=')) {
        queryText = arg.slice(arg.indexOf('query=') + 6);
      }
    }
    if (!queryText) return false;
    const trimmed = queryText.trim();
    return /^(?:query\b|\{)/.test(trimmed) && !/\bmutation\b/.test(trimmed);
  }
  for (let i = 1; i < args.length; i++) {
    if (WRITE_FLAG_RE.test(String(args[i]))) return false;
  }
  return true;
}

export function ghReadCacheKey(owner, args) {
  const ownerKey = String(owner ?? '').toLowerCase();
  const normalizedArgs = args.map((arg, idx) => {
    const s = String(arg);
    if (idx === 1 && /^repos\//i.test(s)) {
      const m = /^(repos\/[^/]+\/[^/]+)(\/.*)?$/i.exec(s);
      if (m) return `${m[1].toLowerCase()}${m[2] ?? ''}`;
    }
    return s;
  });
  return JSON.stringify([ownerKey, normalizedArgs]);
}

function cloneCachedValue(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

const CACHE_VALUE_TAG = Symbol('dispatch.ghCacheValue');
const CACHE_ERROR_TAG = Symbol('dispatch.ghCacheError');

function cacheSetValue(cache, key, value) {
  cache.set(key, { [CACHE_VALUE_TAG]: true, value: cloneCachedValue(value) });
}

function cacheSetError(cache, key, error) {
  cache.set(key, { [CACHE_ERROR_TAG]: true, error });
}

function cacheReadEntry(cache, key) {
  if (!cache.has(key)) return { hit: false };
  const raw = cache.get(key);
  if (raw && typeof raw === 'object' && raw[CACHE_VALUE_TAG]) {
    return { hit: true, ok: true, value: cloneCachedValue(raw.value) };
  }
  if (raw && typeof raw === 'object' && raw[CACHE_ERROR_TAG]) {
    return { hit: true, ok: false, error: raw.error };
  }
  return { hit: true, ok: true, value: cloneCachedValue(raw) };
}

function cacheGetValue(cache, key) {
  const entry = cacheReadEntry(cache, key);
  return entry.hit && entry.ok ? entry.value : undefined;
}

/** 为单轮 runDispatch 包装只读 gh 缓存：同一轮内重复读取同一 issue/评论/子单只发一次 gh 请求；不可重试错误同样缓存并原样重抛。 */
export function createCachedGhFactory(baseFactory, sharedCache = new Map()) {
  const wrappedByOwner = new Map();
  return (targetOwner) => {
    const ownerKey = String(targetOwner ?? '').toLowerCase();
    if (wrappedByOwner.has(ownerKey)) return wrappedByOwner.get(ownerKey);
    const inner = baseFactory(targetOwner);
    const wrapped = (args) => {
      if (!isCacheableGhRead(args)) return inner(args);
      const key = ghReadCacheKey(ownerKey || inner?.owner, args);
      const cached = cacheReadEntry(sharedCache, key);
      if (cached.hit) {
        if (cached.ok) return cached.value;
        throw cached.error;
      }
      try {
        const result = inner(args);
        cacheSetValue(sharedCache, key, result);
        return result;
      } catch (error) {
        cacheSetError(sharedCache, key, error);
        throw error;
      }
    };
    wrapped.owner = inner.owner;
    wrapped.__login = inner.__login;
    if (inner.__supportsGraphql !== undefined) wrapped.__supportsGraphql = inner.__supportsGraphql;
    wrappedByOwner.set(ownerKey, wrapped);
    return wrapped;
  };
}

/** 有界并发执行器：最多同时跑 concurrency 个任务，返回数组严格保持输入顺序。 */
export async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  async function next() {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}

function formatGhExecError(args, error) {
  const detail = error?.code === 'ETIMEDOUT'
    ? '请求超时'
    : error?.stderr?.trim().split(/\r?\n/)[0] || error?.code || error?.message || String(error);
  return new Error(`gh ${args.join(' ')}: ${detail}`, { cause: error });
}

export function defaultAsyncGhFactory(
  authorOwner = DEFAULT_OWNER,
  { retry = {}, execFileImpl = execFile, envForOwner = null } = {},
) {
  const envCache = new Map();
  const retryDelaysMs = Array.isArray(retry.delaysMs) ? retry.delaysMs : DEFAULT_RETRY_DELAYS_MS;
  const retryBudget = retry.budget ?? createRetryBudget();
  const sleepAsync = retry.sleepAsync ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const resolveEnv = envForOwner ?? ((target) => ghAppEnv(target, { write: false }));
  const getEnv = (targetOwner) => {
    const key = String(targetOwner ?? authorOwner).toLowerCase();
    if (!envCache.has(key)) {
      envCache.set(key, resolveEnv(targetOwner ?? authorOwner));
    }
    return envCache.get(key);
  };
  const execOnce = (args, env) => new Promise((resolve, reject) => {
    execFileImpl(
      'gh',
      args,
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, killSignal: 'SIGKILL', env },
      (error, stdout, stderr) => {
        if (error) {
          if (stderr !== undefined && error.stderr === undefined) error.stderr = stderr;
          if (stdout !== undefined && error.stdout === undefined) error.stdout = stdout;
          if (error.killed && error.signal === 'SIGKILL' && !error.code) error.code = 'ETIMEDOUT';
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
  const factory = (targetOwner = authorOwner) => {
    const resolvedOwner = targetOwner ?? authorOwner;
    const runAsync = async (args) => {
      if (!isCacheableGhRead(args)) {
        throw new Error('仅允许预取只读 gh 请求');
      }
      const env = getEnv(resolvedOwner);
      const canRetry = isReadOnlyGhRequest(args);
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await execOnce(args, env);
        } catch (error) {
          const delayMs = retryDelaysMs[attempt];
          if (
            canRetry
            && delayMs !== undefined
            && isTransientGhError(error)
            && retryBudget.retriesUsed < retryBudget.maxRetries
            && retryBudget.waitUsedMs + delayMs <= retryBudget.maxWaitMs
          ) {
            retryBudget.retriesUsed += 1;
            retryBudget.waitUsedMs += delayMs;
            await sleepAsync(delayMs);
            continue;
          }
          const wrapped = formatGhExecError(args, error);
          wrapped.__ghRetriesExhausted = true;
          throw wrapped;
        }
      }
    };
    runAsync.owner = resolvedOwner;
    runAsync.__login = authorOwner;
    runAsync.__supportsGraphql = true;
    return runAsync;
  };
  factory.warmEnv = (owners) => {
    for (const o of owners) {
      try { getEnv(o); } catch { /* 留待调用阶段按原逻辑报错 */ }
    }
  };
  return factory;
}

function ownerPrSearchArgs(installation, owner) {
  const scope = installation.toLowerCase() === owner.toLowerCase() ? 'user' : 'org';
  const q = encodeURIComponent(`is:pr is:open author:${owner} ${scope}:${installation}`);
  return ['api', `search/issues?q=${q}&per_page=100&page=1`];
}

function activeRootPrsGraphqlArgs(repo, number) {
  const [repoOwner, repoName] = repo.split('/');
  return [
    'api',
    'graphql',
    '-f',
    `query=${ACTIVE_ROOT_PRS_GRAPHQL}`,
    '-f',
    `owner=${repoOwner}`,
    '-f',
    `name=${repoName}`,
    '-F',
    `number=${number}`,
  ];
}

/**
 * 以有界并发预热本轮只读 GitHub 缓存（issue 正文、评论第 1 页、子单、开放 PR 搜索与关联 PR 查询）。
 * 严格遵循原 github.mjs 重试与限流规则：4xx（含 429）、GraphQL 失败、非瞬态错误或已耗尽重试的失败直接写入缓存，
 * 同步消费点按原逻辑收到同一错误，绝不跨波次或回退多发请求；仅未耗尽预算的偶发瞬态只读 REST 错误留给同步阶段补读。
 */
export async function prefetchDispatchReads({
  boardItems = [],
  handoffItem = null,
  owner = DEFAULT_OWNER,
  dispatchedCache = {},
  now = Date.now(),
  dedupeWindowMs = DEDUPE_WINDOW_MS,
  ghAsyncForOwner,
  readCache = new Map(),
  concurrency = DEFAULT_READ_CONCURRENCY,
  supportsGraphql = true,
  retryBudget = null,
} = {}) {
  if (typeof ghAsyncForOwner !== 'function' || concurrency <= 1) return readCache;

  const items = handoffItem
    ? [handoffItem]
    : (boardItems instanceof Map ? [...boardItems.values()] : Array.isArray(boardItems) ? boardItems : []);
  const attemptedKeys = new Set();

  async function runWave(tasks) {
    const unique = [];
    const seenKeys = new Set();
    const waveOwners = new Set();
    for (const task of tasks) {
      if (!isCacheableGhRead(task.args)) continue;
      const key = ghReadCacheKey(task.owner, task.args);
      if (readCache.has(key) || attemptedKeys.has(key) || seenKeys.has(key)) continue;
      seenKeys.add(key);
      waveOwners.add(task.owner);
      unique.push({ ...task, key });
    }
    if (unique.length === 0) return;
    if (typeof ghAsyncForOwner.warmEnv === 'function') {
      ghAsyncForOwner.warmEnv(waveOwners);
    }
    await runWithConcurrency(unique, concurrency, async (task) => {
      attemptedKeys.add(task.key);
      try {
        const gh = ghAsyncForOwner(task.owner);
        const result = await gh(task.args);
        if (result !== undefined) {
          cacheSetValue(readCache, task.key, result);
        }
      } catch (error) {
        const canFallbackRetry = !error?.__ghRetriesExhausted
          && isReadOnlyGhRequest(task.args)
          && isTransientGhError(error)
          && (!retryBudget || retryBudget.retriesUsed < retryBudget.maxRetries);
        if (canFallbackRetry) {
          if (retryBudget) retryBudget.retriesUsed += 1;
        } else {
          cacheSetError(readCache, task.key, error);
        }
      }
    });
  }

  const eligibleItems = [];
  const wave1 = [];
  const ownerLower = String(owner ?? '').toLowerCase();
  for (const item of items) {
    if (String(item?.state ?? '').toUpperCase() !== 'OPEN') continue;
    if (isChildBoardItem(item)) continue;
    let parsed;
    try { parsed = parseIssueRef(item?.url ?? item?.ref); } catch { continue; }
    if (!isAllowedRepo(parsed.repo)) continue;
    const title = String(item?.title ?? '');
    const isInProgressOrParent = item?.status === 'In Progress' || ROOT_TITLE_RE.test(title);
    const hasHold = Array.isArray(item?.labels) && item.labels.some((l) => String(l).trim().toLowerCase() === 'hold');
    const assignedOther = isAssignedToOthers(item?.assignees ?? [], owner);
    if (!isInProgressOrParent && (hasHold || assignedOther)) continue;

    const repoOwner = parsed.repo.split('/')[0];
    const isOwnerAuthor = String(item?.author ?? '').toLowerCase() === ownerLower;
    eligibleItems.push({ item, parsed, repoOwner, title, isInProgressOrParent, hasHold, assignedOther, isOwnerAuthor });
    // wave1 仅预取 base 必然会读的 comments（用于判定章程/来源授权）与开放 PR 搜索；
    // 绝不在确认章程前为 hold / assignedOther 的在推进单投机预取 issue 正文和子单，避免白耗共享重试预算。
    wave1.push({ owner: repoOwner, args: ['api', `repos/${parsed.repo}/issues/${parsed.number}/comments?per_page=100&page=1`] });
  }
  if (!handoffItem) {
    for (const installation of INSTALLATION_OWNERS) {
      wave1.push({ owner: installation, args: ownerPrSearchArgs(installation, owner) });
    }
  }
  await runWave(wave1);

  const trustedCharterAuthors = ghAuthors({ __login: owner, owner }, owner);
  const hasCharterInCache = (entry) => {
    const key = ghReadCacheKey(entry.repoOwner, ['api', `repos/${entry.parsed.repo}/issues/${entry.parsed.number}/comments?per_page=100&page=1`]);
    const comments = cacheGetValue(readCache, key);
    if (!Array.isArray(comments) || comments.length >= 100) return false;
    try {
      return Boolean(selectCharter(comments, trustedCharterAuthors, { resolveRemote: false }));
    } catch {
      return false;
    }
  };
  const hasCommentErrorInCache = (entry) => {
    const key = ghReadCacheKey(entry.repoOwner, ['api', `repos/${entry.parsed.repo}/issues/${entry.parsed.number}/comments?per_page=100&page=1`]);
    const cached = cacheReadEntry(readCache, key);
    return cached.hit && !cached.ok;
  };
  const needsGraphqlPrs = (entry) => {
    if (!supportsGraphql) return false;
    const subKey = ghReadCacheKey(entry.repoOwner, ['api', `repos/${entry.parsed.repo}/issues/${entry.parsed.number}/sub_issues?per_page=100`]);
    const subs = cacheGetValue(readCache, subKey);
    if (!Array.isArray(subs)) return false;
    if (subs.length === 0) return !ROOT_TITLE_RE.test(entry.title);
    return subs.every((s) => String(s?.state ?? '').toLowerCase() === 'closed');
  };

  const wave2 = [];
  const prTaskRefs = [];
  for (const entry of eligibleItems) {
    const { parsed, repoOwner, hasHold, assignedOther, isOwnerAuthor } = entry;
    if (hasCommentErrorInCache(entry)) continue;
    const hasCharter = hasCharterInCache(entry);
    if (!hasCharter && (hasHold || assignedOther || !isOwnerAuthor)) continue;
    const lastTs = lookupStateTs(dispatchedCache, parsed.ref);
    const recentlyDispatched = typeof lastTs === 'number' && Number.isFinite(lastTs) && now - lastTs < dedupeWindowMs;
    if (hasCharter || !recentlyDispatched) {
      wave2.push({ owner: repoOwner, args: ['api', `repos/${parsed.repo}/issues/${parsed.number}`] });
      wave2.push({ owner: repoOwner, args: ['api', `repos/${parsed.repo}/issues/${parsed.number}/sub_issues?per_page=100`] });
    }
  }
  const isBlockedPrOrIssue = (obj) => obj?.user?.login?.toLowerCase() !== ownerLower
    || (Array.isArray(obj?.labels) && obj.labels.some((x) => x?.name?.toLowerCase() === 'hold'))
    || isAssignedToOthers(Array.isArray(obj?.assignees) ? obj.assignees.map((a) => a?.login) : [], owner);
  if (!handoffItem) {
    const prRules = policy().exceptions;
    for (const installation of INSTALLATION_OWNERS) {
      const searchKey = ghReadCacheKey(installation, ownerPrSearchArgs(installation, owner));
      const searchRes = cacheGetValue(readCache, searchKey);
      for (const pr of Array.isArray(searchRes?.items) ? searchRes.items : []) {
        const prRepo = String(pr?.repository_url ?? '').split('/').slice(-2).join('/');
        if (!isAllowedRepo(prRepo) || isBlockedPrOrIssue(pr) || exception({ repo: prRepo, user: pr.user }, prRules)) continue;
        const task = TASK_ISSUE_LINE_RE.exec(pr?.body ?? '')?.[1];
        if (!task) continue;
        let taskParsed;
        try { taskParsed = parseIssueRef(task); } catch { continue; }
        if (!isAllowedRepo(taskParsed.repo)) continue;
        const taskOwner = taskParsed.repo.split('/')[0];
        prTaskRefs.push({ parsed: taskParsed, repoOwner: taskOwner, prRepo });
        wave2.push({ owner: taskOwner, args: ['api', `repos/${taskParsed.repo}/issues/${taskParsed.number}`] });
      }
    }
  }
  await runWave(wave2);

  const wave3 = [];
  for (const entry of eligibleItems) {
    if (hasCharterInCache(entry) && needsGraphqlPrs(entry)) {
      wave3.push({ owner: entry.repoOwner, args: activeRootPrsGraphqlArgs(entry.parsed.repo, entry.parsed.number) });
    }
  }
  for (const { parsed, repoOwner, prRepo } of prTaskRefs) {
    const issueKey = ghReadCacheKey(repoOwner, ['api', `repos/${parsed.repo}/issues/${parsed.number}`]);
    const issueObj = cacheGetValue(readCache, issueKey);
    if (!issueObj || isBlockedPrOrIssue(issueObj)) continue;
    const parentRef = declaredParent(issueObj?.body, parsed.repo);
    if (parentRef) {
      let parentParsed;
      try { parentParsed = parseIssueRef(parentRef); } catch { continue; }
      if (!isAllowedRepo(parentParsed.repo)) continue;
      const parentOwner = parentParsed.repo.split('/')[0];
      wave3.push({ owner: parentOwner, args: ['api', `repos/${parentParsed.repo}/issues/${parentParsed.number}`] });
      continue;
    }
    wave3.push({ owner: repoOwner, args: ['api', `repos/${parsed.repo}/issues/${parsed.number}/sub_issues?per_page=100`] });
    if (
      issueObj.state === 'open'
      && !issueObj.pull_request
      && targetAllowed(parsed.repo, issueObj.body, prRepo)
    ) {
      wave3.push({ owner: repoOwner, args: ['api', `repos/${parsed.repo}/issues/${parsed.number}/comments?per_page=100&page=1`] });
    }
  }
  await runWave(wave3);

  return readCache;
}

export function defaultGhFactory(authorOwner = DEFAULT_OWNER, { retry } = {}) {
  const cache = new Map();
  return (targetOwner = authorOwner) => {
    const key = String(targetOwner ?? authorOwner).toLowerCase();
    if (!cache.has(key)) {
      const gh = ghRunner(null, { externalPullReads: true, owner: targetOwner ?? authorOwner, timeout: () => 30_000, retry });
      // 评论可信人类作者始终是任务发起人（如 PraiseZhu），不因组织仓（如 xindong）覆盖 __login。
      gh.__login = authorOwner;
      cache.set(key, gh);
    }
    return cache.get(key);
  };
}

/** 端到端执行一轮看板派单计算（默认只输出不发消息，发消息由 dispatch-run.py 经 sessions.dispatch 完成）。 */
// 网页或插件开出的 PR 可能没有任务行，只发接管提醒，不创建任务。
export function scanOwnerPrs(ghByOwner, owner, dispatched, now, takeovers) {
  const rules = policy().exceptions;
  const reader = repo => ghByOwner(repo.split('/')[0]);
  const blocked = issue => issue.user?.login?.toLowerCase() !== owner.toLowerCase() ||
    issue.labels?.some(x => x.name?.toLowerCase() === 'hold') ||
    isAssignedToOthers(issue.assignees?.map(a => a.login) ?? [], owner);
  function inspect(pr) {
    const repo = pr.repository_url.split('/').slice(-2).join('/');
    if (!isAllowedRepo(repo) || blocked(pr) || exception({repo, user:pr.user}, rules)) return;
    const task = /^任务 issue[：:]\s*([\w.-]+\/[\w.-]+#\d+)\s*$/m.exec(pr.body ?? '')?.[1];
    let target = 'BUILD';
    let ref = repo + '#' + pr.number;
    if (task) {
      const item = parseIssueRef(task);
      if (!isAllowedRepo(item.repo)) return;
      const gh = reader(item.repo);
      const issue = readIssue(gh, item.repo, item.number);
      if (blocked(issue)) return;
      ref = declaredParent(issue.body, item.repo) ?? task;
      if (ref !== task) {
        const root = parseIssueRef(ref);
        if (!isAllowedRepo(root.repo) || blocked(readIssue(reader(root.repo), root.repo, root.number))) return;
      }
      if (owned(gh, task, repo, reader)) return;
    }
    const last = lookupStateTs(dispatched, ref);
    if (last != null && now - last < DEDUPE_WINDOW_MS) return;
    takeovers.set(ref.toLowerCase(), {ref, target, message:`请接管 ${ref}，核对 ${repo}#${pr.number} 的根任务、授权和原会话。只核对归属，不重新派单。`});
  }
  const errors = [];
  for (const installation of INSTALLATION_OWNERS) {
    try {
      const gh = ghByOwner(installation);
      const scope = installation.toLowerCase() === owner.toLowerCase() ? 'user' : 'org';
      const q = encodeURIComponent(`is:pr is:open author:${owner} ${scope}:${installation}`);
      for (let page = 1; page <= 10; page++) {
        const result = gh(['api', `search/issues?q=${q}&per_page=100&page=${page}`]);
        if (result.incomplete_results || result.total_count > 1000) errors.push(installation);
        for (const pr of result.items) {
          try { inspect(pr); } catch { errors.push(installation + '#' + pr.number); }
        }
        if (result.items.length < 100) break;
      }
    } catch { errors.push(installation); }
  }
  if (errors.length) console.error('开放 PR 归属扫描不完整，需复核 ' + errors.length + ' 项');
  return errors;
}

export function runDispatch({
  readPilot,
  dryRun = false,
  owner = DEFAULT_OWNER,
  projectNumber = DEFAULT_PROJECT_NUMBER,
  stateDir = process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR,
  now = Date.now(),
  boardClient = null,
  board: preloadedBoard = null,
  handoffItem = null,
  verifySource = undefined,
  ghForOwner = null,
  readCache = null,
  collectors = {},
  thresholds = VALVE_THRESHOLDS,
} = {}) {
  const stateFile = stateFilePath(stateDir);
  const stateRead = readDispatchState(stateFile);
  if (!stateRead.ok) {
    throw new Error(stateRead.error);
  }

  const ghByOwner = createCachedGhFactory(ghForOwner ?? defaultGhFactory(owner), readCache ?? new Map());
  // GitHub App 安装令牌无法读取用户个人名下的 Projects v2（2026-12-13 实测报 Could not resolve to a ProjectV2 with the number 1），
  // 因此看板读取必须使用个人身份客户端；其余 issue、章程、阀门与额度读取均经 ghByOwner（App 安装令牌）。
  const projectClient = boardClient ?? createPersonalBoardClient();
  const board = preloadedBoard ?? readBoard(projectClient, { owner, projectNumber });

  const readCharter = (ref) => {
    const repoOwner = parseIssueRef(ref).repo.split('/')[0];
    return readCharterApi({ gh: ghByOwner(repoOwner), rootRef: ref });
  };
  const readBatchStatusFn = (ref) => {
    const repoOwner = parseIssueRef(ref).repo.split('/')[0];
    return batchStatus({ gh: ghByOwner(repoOwner), issueRef: ref, allowPullRepo: isAllowedRepo });
  };

  const explicitlyApproved = new Set();
  const selection = selectCandidates(handoffItem ? [handoffItem] : board.items, {
    verifySource: verifySource ?? ((item, ref) => {
      const {repo, number} = parseIssueRef(ref);
      if (!isAllowedRepo(repo) || item.state !== 'OPEN' || isChildBoardItem(item)) return false;
      const gh = ghByOwner(repo.split('/')[0]);
      if (!approvedSource(item, ref, readIssueComments(gh,repo,number), owner)) return false;
      explicitlyApproved.add(ref.toLowerCase());
      return true;
    }),
    owner,
    readCharter,
    readBatchStatus: readBatchStatusFn,
    readBody(item, ref) {
      if (typeof item.body === 'string') return item.body;
      const { repo, number } = parseIssueRef(ref);
      const body = readIssue(ghByOwner(repo.split('/')[0]), repo, number)?.body;
      if (typeof body !== 'string') throw new Error('无法核实补件正文版本 ' + ref);
      return body;
    },
    dispatchedCache: stateRead.dispatched,
    needsFormatCache: stateRead.needs_format,
    needsUiMockupCache: stateRead.needs_ui_mockup,
    now,
  });

  // 额外发现：看板上优先级尚未同步（或被其它条件跳过）但已有章程的开着总 issue，也纳入 activeRoots 供阀门⑤⑥核查。
  // 任一读章程失败一律 fail-closed：记入 activeScopeFailedRepos（挡同仓阀门⑤）与 activeDiscoveryErrors（挡阀门⑥）。
  const activeRoots = [...selection.activeRoots];
  const seenActive = new Set(activeRoots.map((r) => r.ref.toLowerCase()));
  const activeScopeFailedRepos = new Set();
  const activeDiscoveryErrors = [];
  for (const ex of selection.excluded) {
    if (ex.reason === 'charter_check_failed') {
      try {
        activeScopeFailedRepos.add(parseIssueRef(ex.ref).repo.toLowerCase());
      } catch { /* ignore */ }
      activeDiscoveryErrors.push(`${ex.ref}: ${ex.detail}`);
    }
  }
  const openRootRefs = [];
  for (const item of board.items.values()) {
    if (String(item?.state ?? '').toUpperCase() !== 'OPEN') continue;
    if (isChildBoardItem(item)) continue;
    let parsed;
    try { parsed = parseIssueRef(item.url); } catch { continue; }
    if (!isAllowedRepo(parsed.repo)) continue;
    if (ROOT_TITLE_RE.test(String(item.title ?? ''))) openRootRefs.push(parsed.ref);
    if (seenActive.has(parsed.ref.toLowerCase())) continue;
    if (item.status === 'In Progress' || ROOT_TITLE_RE.test(String(item.title ?? ''))) {
      try {
        const res = readCharter(parsed.ref);
        if (res?.charter) {
          seenActive.add(parsed.ref.toLowerCase());
          activeRoots.push({ ref: parsed.ref, repo: parsed.repo, number: parsed.number, title: item.title, charter: res.charter, item });
        }
      } catch (error) {
        activeScopeFailedRepos.add(parsed.repo.toLowerCase());
        activeDiscoveryErrors.push(`${parsed.ref}: 读取章程失败（${error?.message ?? String(error)}）`);
      }
    }
  }

  // 为候选和在推进的总 issue 提取范围、依赖与子 issue / PR 完成状态
  const activeRootContexts = new Map();
  for (const active of activeRoots) {
    let root;
    let children;
    try {
      ({ root, children } = readRoot(ghByOwner(active.repo.split('/')[0]), active.ref));
      const extracted = extractScopesAndDepsFromRoot(root, children, { includeClosedChildren: false });
      active.scopesByRepo = extracted.scopesByRepo;
      active.childRepos = [...new Set(children.map((child) => String(child.repo ?? '').toLowerCase()).filter(Boolean))];
    } catch (error) {
      activeScopeFailedRepos.add(active.repo.toLowerCase());
      active.workStatus = {
        lookupFailed: true,
        lookupError: error?.message ?? String(error),
      };
      continue;
    }

    try {
      const { workStatus, prs } = collectActiveRootWorkStatusWithPrs(ghByOwner, root, children);
      active.workStatus = workStatus;
      activeRootContexts.set(active.ref.toLowerCase(), { root, children, prs });
    } catch (error) {
      const childCount = children.length;
      const openChildCount = children.filter((c) => String(c.issue?.state ?? '').toLowerCase() !== 'closed').length;
      active.workStatus = {
        childCount,
        openChildCount,
        openPrCount: null,
        mergedPrCount: null,
        lookupFailed: true,
        lookupError: error?.message ?? String(error),
      };
    }
  }

  const depLookupFailedByRef = {};
  const depStateCache = new Map();
  const checkDepOpen = (depRef, completed) => {
    const key = (completed ? 'completed:' : '') + depRef.toLowerCase();
    if (depStateCache.has(key)) return depStateCache.get(key);
    const { repo, number } = parseIssueRef(depRef);
    const gh = ghByOwner(repo.split('/')[0]);
    const isOpen = completed ? !confirmedMerged(gh, depRef)
      : String(readIssue(gh, repo, number)?.state ?? '').toLowerCase() !== 'closed';
    depStateCache.set(key, isOpen);
    return isOpen;
  };

  const takeovers = new Map();
  let scanErrors;
  try {
    scanErrors = handoffItem ? [] : scanOwnerPrs(ghByOwner, owner, stateRead.dispatched, now, takeovers);
  } catch {
    scanErrors = ['开放 PR 归属扫描未完成'];
  }
  const enrichedCandidates = [...selection.takeovers, ...selection.candidates].map((cand) => {
    let extracted, root, children;
    try {
      ({ root, children } = readRoot(ghByOwner(cand.repo.split('/')[0]), cand.ref));
      extracted = extractScopesAndDepsFromRoot(root, children);
    } catch (error) {
      depLookupFailedByRef[cand.ref] = `读取候选范围/依赖失败：${error?.message ?? String(error)}`;
      if (selection.takeovers.includes(cand) || takeovers.has(cand.ref.toLowerCase())) return null;
      return cand;
    }
    const { ref, repo, title, priority, createdAt } = cand;
    let video;
    try {
      video = videoBatch(root.issue.body, children.map(({ issue }) => issue.body), root.repo);
    } catch (error) {
      selection.excluded.push({ ref, title, reason: 'invalid_video', detail: error.message });
      requestFormat(selection.needs_format, stateRead.needs_format, now, DEDUPE_WINDOW_MS,
        { ref, repo, title, priority, createdAt, bodyVersion: bodyVersion(root.issue.body) }, [{ ref, reason: error.message }]);
      return null;
    }
    if (video) {
      let isPrivate = false;
      if (!isKnownPublicRepo(repo)) {
        try {
          isPrivate = ghByOwner(repo.split('/')[0])(['api', 'repos/' + repo])?.private;
          if (typeof isPrivate !== 'boolean') throw new Error('缺少仓库可见性');
        } catch {
          selection.excluded.push({ ref, title, reason: 'visibility_failed', detail: '无法核实视频仓库可见性' });
          return null;
        }
      }
      if (!isPrivate) {
        selection.excluded.push({ ref, title, reason: 'public_video', detail: '视频只接已核实的私有仓' });
        return null;
      }
    }
    try {
      checkDispatchAuthorization(root.issue.body);
    } catch (error) {
      selection.excluded.push({ ref, title, reason: 'invalid_authorization', detail: error.message });
      requestFormat(selection.needs_format, stateRead.needs_format, now, DEDUPE_WINDOW_MS,
        { ref, repo, title, priority, createdAt, bodyVersion: bodyVersion(root.issue.body) }, [{ ref, reason: error.message }]);
      return null;
    }
    if (selection.takeovers.includes(cand)) {
      takeovers.set(ref.toLowerCase(), { ref, target: 'BUILD', message: `请接管 ${ref}。核对授权与原执行会话，补章程并对账，禁止重新派单。` });
      return null;
    }
    if (takeovers.has(ref.toLowerCase())) return null;
    const mergedDeps = [...new Set([...(cand.dependencies ?? []), ...extracted.dependencies])];
    const candidateOpen = new Set();
    for (const depRef of mergedDeps) {
      try {
        if (checkDepOpen(depRef, extracted.completed?.has(depRef.toLowerCase()))) candidateOpen.add(depRef);
      } catch (error) {
        depLookupFailedByRef[cand.ref] = `查询依赖 ${depRef} 失败：${error?.message ?? String(error)}`;
        break;
      }
    }
    return {
      ...cand,
      scopesByRepo: extracted.scopesByRepo,
      dependencies: mergedDeps,
      openIssueRefs: candidateOpen,
    };
  }).filter(Boolean);

  // 加载候选涉及仓库的仓库卡（热文件）与每仓合并口阀门①（按小写去重，保留原始大小写展示）
  const candidateRepos = new Map();
  for (const c of enrichedCandidates) {
    const key = c.repo.toLowerCase();
    if (!candidateRepos.has(key)) candidateRepos.set(key, c.repo);
    for (const r of Object.keys(c.scopesByRepo ?? {})) {
      const rKey = r.toLowerCase();
      if (!candidateRepos.has(rKey)) candidateRepos.set(rKey, r);
    }
  }
  const repoCardsByRepo = {};
  const repoValves = {};
  const readRepoCardFn = collectors.readRepoCard ?? readRepoCard;
  const collectRepoQueueFn = collectors.repoMergeQueue ?? ((repo) => collectRepoMergeQueue(
    ghByOwner(repo.split('/')[0]),
    repo,
    new Set([String(owner).toLowerCase()]),
  ));
  for (const [repoKey, repoName] of candidateRepos.entries()) {
    try {
      const card = readRepoCardFn(repoName);
      if (card) repoCardsByRepo[repoKey] = card;
    } catch {
      // 仓库卡存在但损坏或读取失败时 fail-closed，阻断该仓阀门⑤，不静默跳过 hot_files 检查。
      activeScopeFailedRepos.add(repoKey);
    }
    const snap = collectRepoQueueFn(repoName);
    repoValves[repoKey] = checkRepoMergeQueueValve(snap, thresholds.repoMergeQueue);
  }

  // 候选触碰热点文件，或范围重叠涉及通配符时，为该仓在推进且非「只剩验收」的总 issue
  // 拉取开着关联 PR 的改动文件列表。读取失败按 fail-closed 标记，由阀门⑤返回 unknown。
  const reposRequiringOpenPrFiles = new Set();
  for (const c of enrichedCandidates) {
    const scopesByRepo = c.scopesByRepo ?? (c.scopes ? { [String(c.repo ?? '').toLowerCase()]: c.scopes } : {});
    for (const [rKey, candScopes] of Object.entries(scopesByRepo)) {
      const repoKey = rKey.toLowerCase();
      if (activeScopeFailedRepos.has(repoKey) || !Array.isArray(candScopes) || candScopes.length === 0) continue;
      const hotFiles = repoCardsByRepo[repoKey]?.hot_files ?? [];
      if (hotFiles.some((hot) => hot?.path && candScopes.some((cs) => scopesOverlap(cs, hot.path)))) {
        reposRequiringOpenPrFiles.add(repoKey);
      }
      const candidateHasWildcard = candScopes.some((scope) => /[*?]/.test(String(scope ?? '')) || String(scope ?? '').trim().endsWith('/'));
      if (candidateHasWildcard) {
        reposRequiringOpenPrFiles.add(repoKey);
        continue;
      }
      for (const active of activeRoots) {
        const activeScopes = active?.scopesByRepo?.[repoKey]
          ?? (String(active?.repo ?? '').toLowerCase() === repoKey ? (active?.scopes ?? []) : []);
        if (activeScopes.some((scope) => /[*?]/.test(String(scope ?? '')) || String(scope ?? '').trim().endsWith('/'))
          && candScopes.some((candidateScope) => activeScopes.some((activeScope) => scopesOverlap(candidateScope, activeScope)))) {
          reposRequiringOpenPrFiles.add(repoKey);
          break;
        }
      }
    }
  }
  if (reposRequiringOpenPrFiles.size > 0) {
    for (const active of activeRoots) {
      if (evaluateAcceptOnlyActiveRoot(active).acceptOnly) continue;
      if (active.workStatus?.lookupFailed === true) continue;
      const ctx = activeRootContexts.get(active.ref.toLowerCase());
      if (!ctx) continue;
      const activeRepos = new Set([
        String(active.repo ?? '').toLowerCase(),
        ...Object.keys(active.scopesByRepo ?? {}),
        ...(active.childRepos ?? []),
      ]);
      if (![...activeRepos].some((r) => reposRequiringOpenPrFiles.has(r))) continue;
      try {
        active.openPrFilesByRepo = collectActiveRootOpenPrFiles(ghByOwner, ctx.root, ctx.children, {
          linkedPullsList: ctx.prs,
        });
      } catch (error) {
        active.openPrFilesLookupFailed = true;
        active.openPrFilesLookupError = error?.message ?? String(error);
      }
    }
  }

  // 采集并评估全部全局阀门
  const praiseCloudSnap = (collectors.praiseCloudSessions ?? collectPraiseCloudSessions)();
  const praiseCloudVerdict = checkPraiseCloudSessionsValve(praiseCloudSnap, thresholds.praiseCloudSessions);

  const machineSnap = (collectors.machineHeadroom ?? collectMachineHeadroom)();
  const machineVerdict = checkMachineHeadroomValve(machineSnap, thresholds.machineHeadroom);

  const buildPendingSnap = activeDiscoveryErrors.length > 0 && !collectors.buildPendingAccept
    ? { ok: false, error: `在推进总 issue 章程扫描失败：${activeDiscoveryErrors.join('；')}` }
    : (collectors.buildPendingAccept ?? (() => collectBuildPendingAccept({
      ghForOwner: ghByOwner,
      activeRoots,
      openRootRefs,
    })))();
  const buildPendingVerdict = checkBuildPendingAcceptValve(buildPendingSnap, thresholds.buildPendingAccept);

  const githubRateSnap = (collectors.githubRateLimit ?? (() => collectGithubRateLimit(ghByOwner(owner))))();
  const githubRateVerdict = checkGithubRateLimitValve(githubRateSnap, thresholds.githubRateLimit);

  const globalValves = [
    praiseCloudVerdict,
    machineVerdict,
    buildPendingVerdict,
    githubRateVerdict,
  ];

  const plan = planDispatch({
    readPilot,
    candidates: enrichedCandidates,
    activeRoots,
    globalValves,
    repoValves,
    repoCardsByRepo,
    depLookupFailedByRef,
    activeScopeFailedRepos,
  });

  // 范围或依赖查不到时仍由重叠阀门排队，同时纳入连续失败提醒。
  const excluded = [...selection.excluded];
  for (const [ref, detail] of Object.entries(depLookupFailedByRef)) {
    excluded.push({ ref, reason: 'dependency_failed', detail });
  }
  const failureFile = join(stateDir, 'dispatch-read-failures.json');
  const previous = existsSync(failureFile) ? JSON.parse(readFileSync(failureFile, 'utf8')) : {};
  const report = {
    readFailures: planReadFailures(excluded, previous),
    dryRun,
    at: new Date(now).toISOString(),
    stateFile,
    activeRoots: activeRoots.map((r) => r.ref),
    excluded: selection.excluded,
    needs_format: selection.needs_format,
    needs_ui_mockup: selection.needs_ui_mockup,
    ...plan,
    scanErrors,
    takeovers: [...takeovers.values()],
  };
  for (const item of report.toDispatch) {
    item.boardHandoff = true;
    if (explicitlyApproved.has(item.ref.toLowerCase())) {
      item.message = restrictedDispatchMessage(item.ref, item.reminders);
    }
  }
  report.summaryText = formatDispatchSummary(report);
  return report;
}

/** 异步入口：先按有界并发预热本轮只读 GitHub 缓存，再调用同步 runDispatch 产出完全同序的结果。 */
export async function runDispatchAsync({
  readPilot,
  dryRun = false,
  owner = DEFAULT_OWNER,
  projectNumber = DEFAULT_PROJECT_NUMBER,
  stateDir = process.env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR,
  now = Date.now(),
  boardClient = null,
  board: preloadedBoard = null,
  handoffItem = null,
  verifySource = undefined,
  ghForOwner = null,
  ghAsyncForOwner = null,
  ghAsyncOptions = null,
  retry = null,
  readCache = null,
  concurrency = undefined,
  collectors = {},
  thresholds = VALVE_THRESHOLDS,
} = {}) {
  const stateFile = stateFilePath(stateDir);
  const stateRead = readDispatchState(stateFile);
  if (!stateRead.ok) {
    throw new Error(stateRead.error);
  }
  const projectClient = boardClient ?? createPersonalBoardClient();
  const board = preloadedBoard ?? readBoard(projectClient, { owner, projectNumber });
  const cache = readCache ?? new Map();
  const resolvedConcurrency = resolveReadConcurrency(concurrency);
  const retryBudget = retry?.budget ?? createRetryBudget();
  const effectiveRetry = retry ? { ...retry, budget: retryBudget } : { budget: retryBudget };
  const effectiveGhForOwner = ghForOwner ?? defaultGhFactory(owner, { retry: effectiveRetry });
  const asyncFactory = ghAsyncForOwner
    ?? (ghForOwner && !ghAsyncOptions ? null : defaultAsyncGhFactory(owner, { retry: effectiveRetry, ...(ghAsyncOptions ?? {}) }));
  if (asyncFactory && resolvedConcurrency > 1) {
    const sampleGh = ghForOwner ? ghForOwner(owner) : null;
    const supportsGraphql = sampleGh ? sampleGh.__supportsGraphql === true : true;
    await prefetchDispatchReads({
      boardItems: board.items,
      handoffItem,
      owner,
      dispatchedCache: stateRead.dispatched,
      now,
      ghAsyncForOwner: asyncFactory,
      readCache: cache,
      concurrency: resolvedConcurrency,
      supportsGraphql,
      retryBudget,
    });
  }
  return runDispatch({
    readPilot,
    dryRun,
    owner,
    projectNumber,
    stateDir,
    now,
    boardClient: projectClient,
    board,
    handoffItem,
    verifySource,
    ghForOwner: effectiveGhForOwner,
    readCache: cache,
    collectors,
    thresholds,
  });
}

export const DISPATCH_USAGE = [
  '用法：',
  '  node skills/build-accept/scripts/dispatch.mjs [--dry-run] [--state-dir <目录>] [--owner <登录名>] [--project <号>]',
  '  node skills/build-accept/scripts/dispatch.mjs --mark-dispatched <ref1,ref2,...> [--state-dir <目录>]',
  '  node skills/build-accept/scripts/dispatch.mjs --mark-needs-format <ref1,ref2,...> [--state-dir <目录>]',
  '  node skills/build-accept/scripts/dispatch.mjs --mark-needs-ui-mockup <ref1,ref2,...> [--state-dir <目录>]',
  '  node skills/build-accept/scripts/dispatch.mjs --help | -h',
  '',
  '选项：',
  '  --dry-run                     只计算并输出派单计划，不写状态文件',
  '  --state-dir <目录>            指定状态目录（默认 ~/.claude/state/build-accept）',
  '  --owner <登录名>              看板所属登录名（默认 PraiseZhu）',
  '  --project <号>                GitHub Project 编号（默认 1）',
  '  --mark-dispatched <refs>      记录已派发去重',
  '  --mark-needs-format <refs>    记录已通知补格式去重',
  '  --mark-needs-ui-mockup <refs> 记录已通知补界面稿去重',
  '  -h, --help                    显示本用法说明并退出 0',
].join('\n') + '\n';

export function runDispatchCli(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  if (argv.includes('--help') || argv.includes('-h')) {
    stdout.write(DISPATCH_USAGE);
    return 0;
  }
  const env = deps.env ?? process.env;
  const args = parseArgs(argv);
  const dryRun = args['dry-run'] === true;
  const stateDir = typeof args['state-dir'] === 'string'
    ? args['state-dir']
    : (env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR);

  if (typeof args['mark-dispatched'] === 'string') {
    const refs = args['mark-dispatched'].split(',').map((s) => s.trim()).filter(Boolean);
    const updated = (deps.markDispatched ?? markDispatched)(stateFilePath(stateDir), refs);
    stdout.write(`${JSON.stringify({ ok: true, marked: refs, count: Object.keys(updated.dispatched).length })}\n`);
    return 0;
  }

  if (typeof args['mark-needs-format'] === 'string') {
    const refs = args['mark-needs-format'].split(',').map((s) => s.trim()).filter(Boolean);
    const updated = (deps.markNeedsFormat ?? markNeedsFormat)(stateFilePath(stateDir), refs);
    stdout.write(`${JSON.stringify({ ok: true, marked: refs, count: Object.keys(updated.needs_format).length })}\n`);
    return 0;
  }

  if (typeof args['mark-needs-ui-mockup'] === 'string') {
    const refs = args['mark-needs-ui-mockup'].split(',').map((s) => s.trim()).filter(Boolean);
    const updated = (deps.markNeedsUiMockup ?? markNeedsUiMockup)(stateFilePath(stateDir), refs);
    stdout.write(`${JSON.stringify({ ok: true, marked: refs, count: Object.keys(updated.needs_ui_mockup).length })}\n`);
    return 0;
  }

  const report = (deps.runDispatch ?? runDispatch)({
    dryRun,
    ...(deps.readPilot === undefined ? {} : { readPilot: deps.readPilot }),
    owner: typeof args.owner === 'string' ? args.owner : DEFAULT_OWNER,
    projectNumber: typeof args.project === 'string' ? Number(args.project) : DEFAULT_PROJECT_NUMBER,
    stateDir,
  });
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

export async function runDispatchCliAsync(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  if (argv.includes('--help') || argv.includes('-h')) {
    stdout.write(DISPATCH_USAGE);
    return 0;
  }
  const env = deps.env ?? process.env;
  const args = parseArgs(argv);
  if (
    typeof args['mark-dispatched'] === 'string'
    || typeof args['mark-needs-format'] === 'string'
    || typeof args['mark-needs-ui-mockup'] === 'string'
  ) {
    return runDispatchCli(argv, deps);
  }
  const dryRun = args['dry-run'] === true;
  const stateDir = typeof args['state-dir'] === 'string'
    ? args['state-dir']
    : (env.BUILD_ACCEPT_STATE_DIR || DEFAULT_STATE_DIR);
  const report = await (deps.runDispatchAsync ?? runDispatchAsync)({
    dryRun,
    ...(deps.readPilot === undefined ? {} : { readPilot: deps.readPilot }),
    owner: typeof args.owner === 'string' ? args.owner : DEFAULT_OWNER,
    projectNumber: typeof args.project === 'string' ? Number(args.project) : DEFAULT_PROJECT_NUMBER,
    stateDir,
    concurrency: env.BUILD_DISPATCH_CONCURRENCY,
  });
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

if (isMain(import.meta.url)) {
  try {
    const readPilot = process.env.SWARM_PILOT === '1'
      ? createRequire(import.meta.url)('../../../tools/swarm-planner/adapter.mjs').cliReader()
      : undefined;
    const code = await runDispatchCliAsync(process.argv.slice(2), { readPilot });
    if (code) process.exitCode = code;
  } catch (error) {
    process.stderr.write(`${error?.stack || error?.message || String(error)}\n`);
    process.exitCode = 1;
  }
}
