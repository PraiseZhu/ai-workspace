// @ts-check
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
// board-fields.mjs — 看板同步的纯函数：优先级解析与保护、BUILD 验收评论解析、选项对齐、分组、看门狗过滤、关联 PR 格式化与 60 天停滞筛选。

export const DEFAULT_OWNER = 'PraiseZhu';
export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
export const DEFAULT_PRIORITY = 'P2';
export const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2', 'P3']);

function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
function loadHandoffRepos() {
  const out = new Set();
  const priv = loadLocalValues().people?.handoff_repos;
  if (Array.isArray(priv)) for (const r of priv) if (typeof r === 'string' && r.trim()) out.add(r.trim());
  for (const r of (process.env.BUILD_ACCEPT_HANDOFF_REPOS ?? '').split(',')) if (r.trim()) out.add(r.trim());
  return out;
}
export const HANDOFF_REPOS = loadHandoffRepos();

export const GROUP_PRAISE = { name: 'Praise Issue', color: 'PURPLE', description: '' };
export const GROUP_HANDOFF = { name: 'Grok Bot Handoff', color: 'BLUE', description: '' };
export const GROUP_ASSIGNED_OUT = { name: '交给别人', color: 'ORANGE', description: '' };
export const REQUIRED_GROUP_OPTIONS = [GROUP_PRAISE, GROUP_HANDOFF, GROUP_ASSIGNED_OUT];

export const REQUIRED_ACCEPTANCE_OPTIONS = [
  { name: '要修', color: 'RED', description: '没通过，修正子 issue 已开，修正 PR 还没开始' },
  { name: '通过', color: 'GREEN', description: '验收通过' },
  { name: '待手测', color: 'BLUE', description: '待人工手测' },
  { name: '待上线后核', color: 'YELLOW', description: '只剩 BUILD 上线后自核项，不进用户手测汇总' },
];

export const ACCEPTANCE_BY_VERDICT = {
  通过: '通过',
  不通过: '要修',
  待人工手测: '待手测',
  待上线后核: '待上线后核',
};

const PR_MARK = { MERGED: '🟣', OPEN: '🟢', CLOSED: '🔴' };
const DAY_MS = 24 * 60 * 60 * 1000;

const PRIORITY_LINE_RE = /^\s*(?:\*\*)?优先级(?:\*\*)?\s*[：:]\s*(P[0-3])(?=$|[\s（(，,。.;；:：\-—/])/i;
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const BUILD_VERDICT_RE = /^\[BUILD\] 总 issue 验收 · 第 (\d+) 次：(通过|不通过|待人工手测|待上线后核)$/;
const WATCHDOG_FIRST_LINE_RE = /^这个\s*issue\s*由\s*`?\.github\/workflows\/[^\s`]+`?\s*自动维护/;

export function shortIssueUrl(url) {
  return String(url ?? '').replace('https://github.com/', '');
}

export function repoFromIssueUrl(url) {
  const m = String(url ?? '').match(/github\.com\/([^/]+)\/([^/]+)\/issues\/\d+/);
  return m ? `${m[1]}/${m[2]}` : '';
}

export function normalizePriority(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toUpperCase();
  return VALID_PRIORITIES.has(trimmed) ? trimmed : null;
}

/**
 * 从 issue 正文解析优先级行（如「优先级：P1（依据：…）」）。
 * 跳过围栏代码块；只匹配行首声明，避免误命中正文举例或验收标准里的引用。
 */
export function parsePriorityFromBody(body) {
  if (!body) return null;
  let fenceChar = null;
  let fenceLen = 0;
  for (const rawLine of String(body).split(/\r?\n/)) {
    if (fenceChar) {
      const trimmed = rawLine.trim();
      if (trimmed.length >= fenceLen && [...trimmed].every((c) => c === fenceChar)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const fence = FENCE_RE.exec(rawLine);
    if (fence) {
      fenceChar = fence[1][0];
      fenceLen = fence[1].length;
      continue;
    }
    const match = PRIORITY_LINE_RE.exec(rawLine);
    if (match) return match[1].toUpperCase();
  }
  return null;
}

/**
 * 决定看板「优先级」字段是否要写入、写什么值，以及状态文件下一步应记录的值。
 * 规则：
 * - 正文有「优先级：Px」则目标为 Px，否则为 P2；
 * - 看板当前为空 → 写入目标值并记录；
 * - 看板当前有值，且与脚本上次记录的值不同（或脚本从未写过）→ 视作用户手动值，不覆盖；
 * - 看板当前有值，且等于脚本上次记录的值 → 若目标变化则更新并记录，否则不变。
 */
/** @param {{body?: string, currentBoardValue?: string, lastScriptValue?: string}} [options] */
export function decidePriority({ body, currentBoardValue = null, lastScriptValue = null } = {}) {
  const parsed = parsePriorityFromBody(body);
  const desired = parsed ?? DEFAULT_PRIORITY;
  const current = normalizePriority(currentBoardValue);
  const last = normalizePriority(lastScriptValue);

  if (current === null) {
    return {
      desired,
      shouldWrite: true,
      value: desired,
      nextRecorded: desired,
      reason: parsed ? 'from-body' : 'default-p2',
    };
  }

  if (last === null || current !== last) {
    return {
      desired,
      shouldWrite: false,
      value: current,
      nextRecorded: last,
      reason: 'manual-preserved',
    };
  }

  if (desired === current) {
    return {
      desired,
      shouldWrite: false,
      value: current,
      nextRecorded: current,
      reason: 'unchanged',
    };
  }

  return {
    desired,
    shouldWrite: true,
    value: desired,
    nextRecorded: desired,
    reason: parsed ? 'body-updated' : 'default-p2',
  };
}

/**
 * 仅认 BUILD App 账号 praisebuild[bot]：
 * - REST 形态：comment.user.login === 'praisebuild[bot]'
 * - GraphQL 形态：comment.author.__typename === 'Bot' && comment.author.login === 'praisebuild'
 *   （也兼容已规范化为 author.login === 'praisebuild[bot]' 的输入）
 */
export function isBuildAuthor(comment) {
  if (!comment || typeof comment !== 'object') return false;
  const userLogin = comment.user?.login?.toLowerCase();
  if (userLogin === 'praisebuild[bot]') return true;
  const authorLogin = comment.author?.login?.toLowerCase();
  if (authorLogin === 'praisebuild[bot]') return true;
  if (comment.author?.__typename === 'Bot' && authorLogin === 'praisebuild') return true;
  return false;
}

export function formatDateInTimeZone(timestamp, timeZone = DEFAULT_TIME_ZONE) {
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp ?? ''));
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return year && month && day ? `${year}-${month}-${day}` : null;
}

export function getWeekdayInTimeZone(timestamp, timeZone = DEFAULT_TIME_ZONE) {
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(String(timestamp ?? ''));
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(ms));
}

/**
 * 解析 BUILD 验收评论首行（`[BUILD] 总 issue 验收 · 第 N 次：(通过|不通过|待人工手测|待上线后核)`）。
 */
export function parseBuildVerdictLine(line) {
  const first = String(line ?? '').split(/\r?\n/, 1)[0].trim();
  const match = BUILD_VERDICT_RE.exec(first);
  if (!match) return null;
  const round = Number(match[1]);
  const result = match[2];
  return {
    round,
    result,
    acceptance: ACCEPTANCE_BY_VERDICT[result],
  };
}

/**
 * 从评论列表提取最新一条合法 BUILD 验收评论对应的「验收」和「裁决」字段值。
 * 非 BUILD 账号的同格式评论直接忽略。
 */
export function extractLatestBuildVerdict(comments, { timeZone = DEFAULT_TIME_ZONE } = {}) {
  if (!Array.isArray(comments) || comments.length === 0) return null;
  const matched = [];
  comments.forEach((comment, index) => {
    if (!isBuildAuthor(comment)) return;
    const parsed = parseBuildVerdictLine(comment.body);
    if (!parsed) return;
    const createdAt = comment.createdAt ?? comment.created_at ?? null;
    const ts = createdAt ? Date.parse(createdAt) : Number.NaN;
    matched.push({
      ...parsed,
      createdAt,
      ts: Number.isFinite(ts) ? ts : -Infinity,
      index,
    });
  });
  if (matched.length === 0) return null;
  matched.sort((a, b) => a.ts - b.ts || a.round - b.round || a.index - b.index);
  const latest = matched.at(-1);
  const date = formatDateInTimeZone(latest.createdAt, timeZone);
  const verdictText = date
    ? `第 ${latest.round} 次：${latest.result}（${date}）`
    : `第 ${latest.round} 次：${latest.result}`;
  return {
    round: latest.round,
    result: latest.result,
    acceptance: latest.acceptance,
    verdictText,
    date,
  };
}

/**
 * 对齐 ProjectV2 单选字段选项：保留全部已有选项及其 id/color/description，仅追加缺失的必需选项。
 */
export function alignSingleSelectOptions(existingOptions, requiredOptions) {
  const existing = Array.isArray(existingOptions) ? existingOptions : [];
  const required = Array.isArray(requiredOptions) ? requiredOptions : [];
  const merged = existing.map((o) => ({
    ...(o.id ? { id: o.id } : {}),
    name: o.name,
    color: o.color || 'GRAY',
    description: o.description ?? '',
  }));
  const present = new Set(existing.map((o) => o.name));
  const added = [];
  for (const req of required) {
    if (present.has(req.name)) continue;
    merged.push({
      name: req.name,
      color: req.color || 'GRAY',
      description: req.description ?? '',
    });
    present.add(req.name);
    added.push(req.name);
  }
  return {
    changed: added.length > 0,
    added,
    options: merged,
  };
}

/**
 * 判断 issue 是否指派给了其他人（有指派人，且指派人里没有 owner）。
 */
export function isAssignedToOthers(assignees, owner = DEFAULT_OWNER) {
  if (!Array.isArray(assignees) || assignees.length === 0) return false;
  const logins = assignees
    .map((a) => (typeof a === 'string' ? a : a?.login))
    .filter((s) => typeof s === 'string' && s.trim().length > 0);
  if (logins.length === 0) return false;
  const ownerLower = String(owner).toLowerCase();
  return !logins.some((login) => login.toLowerCase() === ownerLower);
}

/**
 * 计算看板「分组」栏取值：
 * - handoff 仓 → Grok Bot Handoff
 * - 指派人非空且不含 owner → 交给别人
 * - 其余 → Praise Issue
 */
/** @param {{repo?: string, assignees?: string[], owner?: string, handoffRepos?: Set<string>}} [options] */
export function computeGroup({ repo, assignees = [], owner = DEFAULT_OWNER, handoffRepos = HANDOFF_REPOS } = {}) {
  if (handoffRepos.has(repo)) return GROUP_HANDOFF.name;
  if (isAssignedToOthers(assignees, owner)) return GROUP_ASSIGNED_OUT.name;
  return GROUP_PRAISE.name;
}

/**
 * 判断是否为看门狗状态类 issue：
 * 正文第一行以「这个 issue 由 `.github/workflows/<文件>` 自动维护」开头。
 */
export function isWatchdogStatusIssue(body) {
  if (!body) return false;
  const firstLine = String(body).replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0].trim();
  return WATCHDOG_FIRST_LINE_RE.test(firstLine);
}

/**
 * 格式化「关联 PR」文本：🟣 已合并、🟢 开着、⚪ 草稿、🔴 关了没合；跨仓带 owner/repo 前缀。
 * 去重并按仓名、PR 号升序排列。总 issue 调用时直接把自身 PR 与子 issue PR 合并传入。
 */
export function formatLinkedPrs(issueUrl, prs) {
  if (!Array.isArray(prs) || prs.length === 0) return '';
  const here = repoFromIssueUrl(issueUrl);
  const seen = new Map();
  for (const p of prs) {
    if (!p?.number || !p?.repository?.nameWithOwner) continue;
    const key = p.url || `${p.repository.nameWithOwner}#${p.number}`;
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()]
    .sort((a, b) => a.repository.nameWithOwner.localeCompare(b.repository.nameWithOwner) || a.number - b.number)
    .map((p) => {
      const prefix = p.repository.nameWithOwner === here ? '' : p.repository.nameWithOwner;
      const mark = p.isDraft && p.state === 'OPEN' ? '⚪' : (PR_MARK[p.state] ?? '');
      return `${prefix}#${p.number}${mark}`;
    })
    .join(' ');
}

/**
 * 判断当前是否应当执行「每周一第一轮」的 60 天没动静扫描。
 */
export function shouldCheckStale60({ now = Date.now(), state = null, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const weekday = getWeekdayInTimeZone(now, timeZone);
  if (weekday !== 'Mon') return { shouldRun: false, reason: 'not-monday', today: formatDateInTimeZone(now, timeZone) };
  const today = formatDateInTimeZone(now, timeZone);
  if (state?.lastRunDate && state.lastRunDate === today) {
    return { shouldRun: false, reason: 'already-ran-today', today };
  }
  return { shouldRun: true, reason: 'monday-first-round', today };
}

/**
 * 筛选 60 天没动静的总 issue 和独立 issue（不含子 issue、不含看门狗状态类 issue、同一条 60 天内只列一次）。
 */
export function selectStale60Issues(
  candidates,
  { now = Date.now(), state = null, timeZone = DEFAULT_TIME_ZONE, staleDays = 60 } = {},
) {
  const gate = shouldCheckStale60({ now, state, timeZone });
  const prevState = {
    lastRunDate: state?.lastRunDate ?? null,
    notified: { ...(state?.notified ?? {}) },
  };
  if (!gate.shouldRun) {
    return {
      checked: false,
      reason: gate.reason,
      items: [],
      nextState: prevState,
    };
  }

  const staleMs = staleDays * DAY_MS;
  const nowIso = new Date(now).toISOString();
  const nextNotified = {};
  for (const [url, notifiedAt] of Object.entries(prevState.notified)) {
    const ts = Date.parse(notifiedAt);
    if (Number.isFinite(ts) && now - ts < staleMs) {
      nextNotified[url] = notifiedAt;
    }
  }

  const seen = new Set();
  const items = [];
  for (const issue of Array.isArray(candidates) ? candidates : []) {
    const url = issue?.url ?? issue?.html_url;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const issueState = String(issue.state ?? '').toUpperCase();
    if (issueState !== 'OPEN') continue;
    if (issue.parent || issue.parent_issue_url) continue; // 只要总 issue 和独立 issue，不含子 issue
    if (isWatchdogStatusIssue(issue.body)) continue;
    const updatedAt = issue.updatedAt ?? issue.updated_at;
    const updatedMs = Date.parse(updatedAt);
    if (!Number.isFinite(updatedMs) || now - updatedMs < staleMs) continue;
    if (nextNotified[url]) continue; // 60 天内已列过

    items.push({
      url,
      ref: shortIssueUrl(url),
      title: issue.title ?? '',
      updatedAt,
      daysStale: Math.floor((now - updatedMs) / DAY_MS),
    });
    nextNotified[url] = nowIso;
  }

  items.sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt) || a.url.localeCompare(b.url));

  return {
    checked: true,
    reason: gate.reason,
    items,
    nextState: {
      lastRunDate: gate.today,
      notified: nextNotified,
    },
  };
}
