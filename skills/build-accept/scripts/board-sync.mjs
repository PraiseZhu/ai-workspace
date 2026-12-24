#!/usr/bin/env node
// board-sync.mjs — 把 PraiseZhu 建的 issue 同步进项目 #1（任务看板）。
// 范围：PraiseZhu 建的所有 issue（任何仓，含组织仓和别人的仓），30 天内有动静的（排除看门狗状态类 issue）。
//   开着的上看板；已关闭的只有「父 issue 还开着的子 issue」上看板，其余已关闭的（独立 issue、总 issue）不上。
//   交接仓（aj / 天哥）近 30 天带 handoff 标签的 issue 也上看板。
// Kind：标题以「[总]」开头 → 总issue；有父 issue → 子issue；其余（独立 issue）留空，和总 issue 排在一起。
// 30 天规则：一组（总 issue 或独立 issue 连同它的子 issue）30 天没有任何动静就从看板归档；之后有新动静自动放回。
//   不是 PraiseZhu 建的 issue 条目、看门狗状态类 issue 一律归档（不删除）。归档只动看板，不关 issue。
// 四栏写入：
//   - 优先级：照抄正文「优先级：Px」，缺行填 P2；用户手动改过的不覆盖（状态文件记录脚本上次写的值）。
//   - 关联 PR：恢复写入，格式 🟣 已合并 🟢 开着 ⚪ 草稿 🔴 关了没合；总 issue 并上子 issue 的 PR。
//   - 验收、裁决：按 BUILD 账号（praisebuild[bot]）最新验收评论首行写；「验收」缺「待手测」时补齐且保留已有选项 id。
// 分组：handoff 仓 → Grok Bot Handoff；指派人非空且不含 PraiseZhu → 交给别人；其余 → Praise Issue。
// Status：只往前推（有开着/已合并关联 PR、有批准执行章程、「验收」有 BUILD 结论、子 issue 推进中，或手动设的 In Progress），不降回 Todo。
// 60 天没动静清单：每周一第一轮（Asia/Shanghai）列出 60 天没动静的总 issue 和独立 issue，同一条 60 天内只列一次。
// PR 关了没合：写入状态目录 pending.json，交给兜底任务处理。
// 用法：node skills/build-accept/scripts/board-sync.mjs [--dry-run] [--cindy-script] [--target-session <id>] [--state-dir <目录>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { AppTokenError, INSTALLATION_OWNERS, getInstallationToken } from '../../approve-exec/scripts/lib/app-token.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ghAppEnv, personalGhEnv } from '../../approve-exec/scripts/lib/github.mjs';
import {
  ACCEPTANCE_BY_VERDICT,
  DEFAULT_OWNER,
  DEFAULT_TIME_ZONE,
  HANDOFF_REPOS,
  REQUIRED_ACCEPTANCE_OPTIONS,
  REQUIRED_GROUP_OPTIONS,
  alignSingleSelectOptions,
  computeGroup,
  decidePriority,
  extractLatestBuildVerdict,
  formatLinkedPrs,
  isWatchdogStatusIssue,
  repoFromIssueUrl,
  selectStale60Issues,
  shortIssueUrl,
  shouldCheckStale60,
} from './lib/board-fields.mjs';

export const OWNER = DEFAULT_OWNER;
export const PROJECT_NUMBER = 1;
export const STALE_DAYS = 30;
export const STALE60_DAYS = 60;
export const TRIAGE_APP = 'praisetriage';

// 已永久删除的旧仓名单（以后再删仓时手动追加）。
// 父单落在名单仓里时不再发起读取，直接当作已关闭处理；名单以外的 404 仍按读不全处理，绝不放宽。
export const DELETED_REPOS = Object.freeze([
  'PraiseZhu/project-skills',
  'PraiseZhu/lethe',
  'PraiseZhu/praise-merge',
]);

export const FAILURE_STATE_FILE_NAME = 'board-sync-failures.json';
export const FAILURE_ALERT_THRESHOLD = 2;

function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), '.config', 'ai-workspace', 'local-values.json');
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return {};
}
export const DEFAULT_BUILD_SESSION_ID = String(loadLocalValues().session_ids?.build ?? '').trim();

export function isDeletedRepo(repoOrOwner, repoName = null, deletedRepos = DELETED_REPOS) {
  const full = repoName == null ? String(repoOrOwner ?? '') : `${repoOrOwner}/${repoName}`;
  const normalized = full.trim().toLowerCase();
  if (!normalized) return false;
  for (const r of deletedRepos) {
    if (String(r).trim().toLowerCase() === normalized) return true;
  }
  return false;
}

export const DEFAULT_STATE_DIR = join(
  homedir(),
  'AI-Agent',
  'Claude',
  'capabilities',
  'source',
  'scripts',
  'task-dashboard-state',
);

// The default state dir is in the five-device sync. Only M4 PRO, where the 8-minute schedule runs, may write it
// (or the board); when two devices write it between sync rounds the sync records a conflict (#215).
export const STATE_WRITER_HOST_RE = /^m4[-_ ]?pro\b/i;

/**
 * Decide whether this run may write the board and the state files. A run elsewhere that uses the default (synced)
 * state dir becomes a dry run; a custom TASK_DASHBOARD_STATE_DIR is the caller's own copy and stays writable.
 */
export function resolveBoardWriteMode({
  dryRun = false,
  host = hostname(),
  stateDir = process.env.TASK_DASHBOARD_STATE_DIR || DEFAULT_STATE_DIR,
  defaultStateDir = DEFAULT_STATE_DIR,
} = {}) {
  if (dryRun) return { dryRun: true, readOnlyReason: null };
  if (resolve(stateDir) !== resolve(defaultStateDir) || STATE_WRITER_HOST_RE.test(String(host ?? ''))) {
    return { dryRun: false, readOnlyReason: null };
  }
  return {
    dryRun: true,
    readOnlyReason: `本机 ${host} 不是 M4 PRO：默认状态目录在五机同步范围内，只有 M4 PRO 改看板和写状态，这次按只读试跑（#215）`,
  };
}

const ITEM_FIELDS_FRAGMENT = `
  kind:fieldValueByName(name:"Kind"){... on ProjectV2ItemFieldSingleSelectValue{name}}
  status:fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}
  group:fieldValueByName(name:"分组"){... on ProjectV2ItemFieldSingleSelectValue{optionId name}}
  prs:fieldValueByName(name:"关联 PR"){... on ProjectV2ItemFieldTextValue{text}}
  priority:fieldValueByName(name:"优先级"){... on ProjectV2ItemFieldSingleSelectValue{name}}
  acceptance:fieldValueByName(name:"验收"){... on ProjectV2ItemFieldSingleSelectValue{name}}
  verdict:fieldValueByName(name:"裁决"){... on ProjectV2ItemFieldTextValue{text}}
`;

const toHtml = (apiUrl) => apiUrl.replace('https://api.github.com/repos/', 'https://github.com/');
const parseIssueUrl = (url) => {
  const m = String(url).match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (!m) throw new Error(`无效 issue URL: ${url}`);
  return { owner: m[1], repo: m[2], num: Number(m[3]) };
};

function isAppTokenFailure(error) {
  return Boolean(error && (error instanceof AppTokenError || error.name === 'AppTokenError' || error.isAppTokenError));
}

function makeAppTokenError(targetOwner, app, error) {
  if (error instanceof AppTokenError && String(error.message ?? '').includes(targetOwner)) return error;
  const detail = error?.message ?? String(error);
  const msg = detail.includes(targetOwner)
    ? detail
    : `PraiseTriage 令牌获取失败（owner ${targetOwner}）：${detail}`;
  return new AppTokenError(msg, {
    owner: targetOwner,
    app,
    code: error?.code ?? null,
    cause: error,
  });
}

// 看板（GitHub Projects v2）专用个人身份客户端。
// 原因：GitHub App 安装令牌无法读取用户个人名下的 Projects v2
// （2026-12-13 实测报「Could not resolve to a ProjectV2 with the number 1」），
// 因此看板读写（`gh project …` 与 `projectV2` / `projectItems` GraphQL）必须保留个人登录。
// 本客户端仅限看板调用，禁止用于普通 `search/issues`、`repos/<owner>/<repo>/issues/<n>` 或评论分页读取。
export function createPersonalBoardClient(exec = execFileSync, { env = process.env } = {}) {
  const gh = (args, options = {}) => exec('gh', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: personalGhEnv(env),
    ...options,
  });
  const ghJson = (args, options = {}) => JSON.parse(gh(args, options));
  const graphql = (query, vars = {}) => {
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [k, v] of Object.entries(vars)) args.push('-F', `${k}=${v}`);
    const parsed = ghJson(args);
    if (parsed.errors?.length) {
      throw new Error(`GraphQL 错误: ${JSON.stringify(parsed.errors).slice(0, 300)}`);
    }
    return parsed.data;
  };
  const graphqlInput = (query, variables = {}) => {
    const body = JSON.stringify({ query, variables });
    const parsed = ghJson(['api', 'graphql', '--input', '-'], { input: body });
    if (parsed.errors?.length) {
      throw new Error(`GraphQL 错误: ${JSON.stringify(parsed.errors).slice(0, 300)}`);
    }
    return parsed.data;
  };
  return { identity: 'personal', gh, ghJson, graphql, graphqlInput };
}

export const createGhClient = createPersonalBoardClient;

// 非看板读取专用 PraiseTriage GitHub App 客户端。
// 用于 `search/issues`、`repos/<owner>/<repo>/issues/<n>`、关联 PR 批量查询与评论分页读取。
// 已安装 App 的 owner（PraiseZhu、xindong）强制走 PraiseTriage（`fallback: false`），
// 取不到令牌时抛 AppTokenError 并在消息中写明 owner，绝不静默改用个人账号；
// 仅对显式声明 `allowUninstalledPersonal` 且未安装 App 的外部私有仓（交接仓及非已装 owner 的外部私有仓）回退个人并记 `personal_fallback`。
export function createTriageClient({
  owner = OWNER,
  app = TRIAGE_APP,
  exec = execFileSync,
  getToken = getInstallationToken,
  env = process.env,
  installedOwners = INSTALLATION_OWNERS,
  onPersonalFallback = (fallbackOwner) => process.stderr.write(`personal_fallback: ${fallbackOwner}\n`),
} = {}) {
  const installedSet = new Set(installedOwners.map((o) => String(o).toLowerCase()));
  const isInstalled = (targetOwner) => installedSet.has(String(targetOwner ?? '').toLowerCase());

  const strictGetToken = (targetOwner, options = {}) => {
    const token = getToken(targetOwner, options);
    if (typeof token !== 'string' || !token) {
      throw new AppTokenError(`PraiseTriage 未返回有效令牌（owner ${targetOwner}）`, { owner: targetOwner, app });
    }
    return token;
  };

  const resolveEnv = ({ owner: callOwner = owner, allowUninstalledPersonal = false } = {}) => {
    const effectiveOwner = callOwner || owner;
    if (allowUninstalledPersonal && !isInstalled(effectiveOwner)) {
      onPersonalFallback(effectiveOwner);
      return personalGhEnv(env);
    }
    const tokenOwner = isInstalled(effectiveOwner) ? effectiveOwner : owner;
    try {
      return ghAppEnv(tokenOwner, { app, write: false, env, getToken: strictGetToken });
    } catch (error) {
      throw makeAppTokenError(tokenOwner, app, error);
    }
  };

  const gh = (args, { owner: callOwner = owner, allowUninstalledPersonal = false, ...options } = {}) => exec('gh', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: resolveEnv({ owner: callOwner, allowUninstalledPersonal }),
    ...options,
  });
  const ghJson = (args, options = {}) => JSON.parse(gh(args, options));
  const graphql = (query, vars = {}, callOptions = {}) => {
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [k, v] of Object.entries(vars)) args.push('-F', `${k}=${v}`);
    const parsed = ghJson(args, callOptions);
    if (parsed.errors?.length) {
      throw new Error(`GraphQL 错误: ${JSON.stringify(parsed.errors).slice(0, 300)}`);
    }
    return parsed.data;
  };
  return { identity: 'app', app, isInstalled, gh, ghJson, graphql };
}

import { videoHeader } from '../../approve-exec/scripts/lib/exec-kind.mjs';
export function mapProjectItemNode(n) {
  const issue = n.content;
  if (!issue?.url) return null;
  return {
    ...(videoHeader(issue.body) ? { exec_kind: '视频' } : {}),
    itemId: n.id,
    url: issue.url,
    title: issue.title ?? '',
    state: issue.state ?? null,
    createdAt: issue.createdAt ?? null,
    updatedAt: issue.updatedAt ?? null,
    author: issue.author?.login ?? null,
    assignees: (issue.assignees?.nodes ?? []).map((u) => u?.login).filter(Boolean),
    labels: (issue.labels?.nodes ?? []).map((l) => l?.name).filter(Boolean),
    kind: n.kind?.name ?? null,
    status: n.status?.name ?? null,
    group: n.group?.optionId ?? null,
    groupName: n.group?.name ?? null,
    prs: n.prs?.text ?? '',
    priority: n.priority?.name ?? null,
    acceptance: n.acceptance?.name ?? null,
    verdict: n.verdict?.text ?? '',
  };
}

/**
 * 仅读取看板元信息（id、updatedAt 与字段定义），1 次个人 GraphQL 调用。
 * 用于无变化快速短路：若 issue 更新时间与 projectV2.updatedAt 都与上轮一致，则不再分页拉取看板条目。
 */
export function readBoardMeta(boardClient = createPersonalBoardClient(), { owner = OWNER, projectNumber = PROJECT_NUMBER } = {}) {
  const proj = boardClient.graphql(
    `query($login:String!,$n:Int!){user(login:$login){projectV2(number:$n){id updatedAt
      fields(first:50){nodes{... on ProjectV2SingleSelectField{id name options{id name description color}} ... on ProjectV2Field{id name}}}}}}`,
    { login: owner, n: projectNumber },
  )?.user?.projectV2;
  if (!proj) {
    throw new Error(`未找到用户 ${owner} 的项目 #${projectNumber}`);
  }

  const fields = new Map();
  for (const f of proj.fields?.nodes ?? []) {
    if (f?.name) fields.set(f.name, f);
  }
  return { project: proj, fields };
}

function readBoardItems(boardClient, projectId) {
  const items = new Map();
  let cursor = null;
  do {
    const page = boardClient.graphql(
      `query($id:ID!,$after:String){node(id:$id){... on ProjectV2{items(first:100,after:$after){pageInfo{hasNextPage endCursor}
        nodes{id content{... on Issue{url title body state createdAt updatedAt author{login} assignees(first:20){nodes{login}} labels(first:30){nodes{name}}}} ${ITEM_FIELDS_FRAGMENT}}}}}}`,
      { id: projectId, ...(cursor ? { after: cursor } : {}) },
    ).node.items;
    for (const n of page.nodes) {
      const mapped = mapProjectItemNode(n);
      if (mapped) items.set(mapped.url, mapped);
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return items;
}

/**
 * 读取 GitHub ProjectV2（看板）的字段定义和当前全部条目（含优先级、验收、裁决、关联 PR、分组、标签、指派人）。
 * 导出供派单脚本（#146）复用。
 */
export function readBoard(boardClient = createPersonalBoardClient(), { owner = OWNER, projectNumber = PROJECT_NUMBER } = {}) {
  const { project: proj, fields } = readBoardMeta(boardClient, { owner, projectNumber });
  const items = readBoardItems(boardClient, proj.id);
  return { project: proj, fields, items };
}

function requireField(fields, name) {
  const f = fields.get(name);
  if (!f) throw new Error(`项目缺少字段 ${name}`);
  return f;
}

function optionIdOf(field, name) {
  const found = field.options?.find((o) => o.name === name);
  if (!found) throw new Error(`字段 ${field.name} 缺少选项 ${name}`);
  return found.id;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function readJsonStrict(file, fallback, validate = null) {
  if (!existsSync(file)) return { ok: true, data: fallback };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (validate && !validate(parsed)) {
      return { ok: false, error: `状态文件结构无效 ${file}` };
    }
    return { ok: true, data: parsed };
  } catch (error) {
    return { ok: false, error: `读取状态文件失败 ${file}: ${error.message}` };
  }
}

function isValidLastSync(data) {
  if (!isPlainObject(data)) return false;
  if (typeof data.owner !== 'string' || !data.owner) return false;
  if (!Number.isInteger(data.projectNumber) || data.projectNumber <= 0) return false;
  if (typeof data.since !== 'string' || !data.since) return false;
  if (typeof data.projectUpdatedAt !== 'string' || !data.projectUpdatedAt) return false;
  if (typeof data.issuesFingerprint !== 'string' || !data.issuesFingerprint) return false;
  if (data.handledFingerprint !== undefined && typeof data.handledFingerprint !== 'string') return false;
  if (data.kept !== undefined && (!Number.isInteger(data.kept) || data.kept < 0)) return false;
  return true;
}

function isValidBoardState(data) {
  if (!isPlainObject(data)) return false;
  if (data.priorities !== undefined && !isPlainObject(data.priorities)) return false;
  if (data.stale60 !== undefined) {
    if (!isPlainObject(data.stale60)) return false;
    if (data.stale60.notified !== undefined && !isPlainObject(data.stale60.notified)) return false;
  }
  if (data.lastSync !== undefined && data.lastSync !== null && !isValidLastSync(data.lastSync)) return false;
  return true;
}

function isValidHandledState(data) {
  if (!isPlainObject(data)) return false;
  if (data.items !== undefined && !Array.isArray(data.items)) return false;
  return true;
}

function writeJsonAtomic(file, data) {
  const body = JSON.stringify(data, null, 2);
  if (existsSync(file) && readFileSync(file, 'utf8') === body) return false;
  mkdirSync(join(file, '..'), { recursive: true });
  const tmpFile = `${file}.${process.pid}.tmp`;
  writeFileSync(tmpFile, body);
  renameSync(tmpFile, file);
  return true;
}

function computeSyncFingerprint({ active, info, keep, prsOfUrl, closingPrsOfUrl, latestVerdictByUrl, hasCharterByUrl, hasMergedTaskPrByUrl }) {
  const activeEntries = [...active.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([url, meta]) => [
      url,
      meta.updatedAt ?? '',
      meta.state ?? '',
      meta.title ?? '',
      meta.body ?? '',
      meta.parent ?? '',
      [...(meta.assignees ?? [])].sort(),
      meta.author ?? '',
    ]);
  const keepEntries = [...keep]
    .sort((a, b) => a.localeCompare(b))
    .map((url) => {
      const meta = info.get(url);
      const prs = [...(prsOfUrl.get(url) ?? [])]
        .map((p) => `${p.repository?.nameWithOwner ?? ''}#${p.number}:${p.state}:${Boolean(p.isDraft)}`)
        .sort();
      const closing = [...(closingPrsOfUrl.get(url) ?? [])]
        .map((p) => `${p.repository?.nameWithOwner ?? ''}#${p.number}:${p.state}:${Boolean(p.isDraft)}`)
        .sort();
      const verdict = latestVerdictByUrl.get(url);
      const hasCharter = hasCharterByUrl?.has(url) ?? false;
      const hasMergedTaskPr = hasMergedTaskPrByUrl?.has(url) ?? false;
      return [
        url,
        meta?.state ?? '',
        meta?.title ?? '',
        meta?.body ?? '',
        meta?.updatedAt ?? '',
        meta?.parent ?? '',
        prs,
        closing,
        verdict ? `${verdict.acceptance}|${verdict.verdictText}` : '',
        hasCharter,
        hasMergedTaskPr,
      ];
    });
  return createHash('sha256').update(JSON.stringify({ activeEntries, keepEntries })).digest('hex');
}

function computeHandledFingerprint(handledKeys) {
  return createHash('sha256').update(JSON.stringify([...handledKeys].sort())).digest('hex');
}

function hasHandoffLabel(item) {
  return (item?.labels ?? []).some((l) => String(typeof l === 'string' ? l : l?.name ?? '').toLowerCase() === 'handoff');
}

function mergeAuthorSearchItems(primaryItems, extraItemsList) {
  const seen = new Set();
  const primary = [];
  for (const item of primaryItems) {
    if (!item?.html_url || seen.has(item.html_url)) continue;
    seen.add(item.html_url);
    primary.push(item);
  }
  const extraNew = [];
  for (const list of extraItemsList) {
    for (const item of list) {
      if (!item?.html_url || seen.has(item.html_url)) continue;
      seen.add(item.html_url);
      extraNew.push(item);
    }
  }
  if (extraNew.length === 0) return primary;
  const tsOf = (item) => {
    const t = Date.parse(item?.updated_at ?? '');
    return Number.isFinite(t) ? t : 0;
  };
  extraNew.sort((a, b) => tsOf(b) - tsOf(a));
  const merged = [];
  let i = 0;
  let j = 0;
  while (i < primary.length && j < extraNew.length) {
    if (tsOf(extraNew[j]) > tsOf(primary[i])) {
      merged.push(extraNew[j++]);
    } else {
      merged.push(primary[i++]);
    }
  }
  while (i < primary.length) merged.push(primary[i++]);
  while (j < extraNew.length) merged.push(extraNew[j++]);
  return merged;
}

function boardSnapshotMatchesExpected(afterFields, afterItems, expectedItems, keptUrls, archivedUrls, expectedCount) {
  const afterGroup = afterFields?.get('分组');
  const afterAcc = afterFields?.get('验收');
  if (!afterGroup || alignSingleSelectOptions(afterGroup.options, REQUIRED_GROUP_OPTIONS).changed) return false;
  if (!afterAcc || alignSingleSelectOptions(afterAcc.options, REQUIRED_ACCEPTANCE_OPTIONS).changed) return false;
  if (afterItems.size !== expectedCount) return false;
  for (const url of archivedUrls) {
    if (afterItems.has(url)) return false;
  }
  for (const url of keptUrls) {
    const expected = expectedItems.get(url);
    const actual = afterItems.get(url);
    if (!expected || !actual) return false;
    if (expected.itemId && actual.itemId !== expected.itemId) return false;
    if ((actual.kind ?? null) !== (expected.kind ?? null)) return false;
    if ((actual.status ?? null) !== (expected.status ?? null)) return false;
    if ((actual.groupName ?? null) !== (expected.groupName ?? null)) return false;
    if ((actual.priority ?? null) !== (expected.priority ?? null)) return false;
    if ((actual.prs ?? '') !== (expected.prs ?? '')) return false;
    if ((actual.acceptance ?? null) !== (expected.acceptance ?? null)) return false;
    if ((actual.verdict ?? '') !== (expected.verdict ?? '')) return false;
  }
  return true;
}

function searchIssueMeta(item) {
  return {
    state: String(item.state ?? '').toUpperCase(),
    title: item.title ?? '',
    body: item.body ?? '',
    parent: item.parent_issue_url ? toHtml(item.parent_issue_url) : null,
    assignees: (item.assignees ?? []).map((u) => u?.login).filter(Boolean),
    updatedAt: item.updated_at ?? null,
    author: item.user?.login ?? null,
  };
}

function isValidIssueState(state) {
  return typeof state === 'string' && /^(open|closed)$/i.test(state);
}

// 仅匹配明确的未授权/私仓不可见响应（404 / Resource not accessible by integration），
// 排除 5xx、限流、超时、解析错误与字段校验错误，防止异常读失败被静默回退个人掩盖。
function isRepoNotAccessibleError(err) {
  const msg = String(err?.stderr ?? err?.message ?? '');
  if (!msg || /rate limit/i.test(msg)) return false;
  return /\bHTTP 404\b|\b404 Not Found\b|\bNot Found \(HTTP 404\)\b|\bResource not accessible by integration\b/i.test(msg);
}

function isValidPrefetchedParentNode(d, expectedUrl) {
  if (!d || typeof d !== 'object') return false;
  if (typeof d.url !== 'string' || d.url.toLowerCase() !== String(expectedUrl).toLowerCase()) return false;
  if (!isValidIssueState(d.state)) return false;
  if (typeof d.title !== 'string') return false;
  if (typeof d.body !== 'string') return false;
  if (typeof d.updatedAt !== 'string' || !d.updatedAt) return false;
  if (!Object.hasOwn(d, 'author')) return false;
  if (d.author !== null && (typeof d.author !== 'object' || typeof d.author.login !== 'string' || !d.author.login)) {
    return false;
  }
  if (!d.assignees || typeof d.assignees !== 'object' || !Array.isArray(d.assignees.nodes)) return false;
  if (d.assignees.nodes.some((n) => !n || typeof n !== 'object' || typeof n.login !== 'string' || !n.login)) {
    return false;
  }
  if (!Object.hasOwn(d, 'parent')) return false;
  if (d.parent !== null && (typeof d.parent !== 'object' || typeof d.parent.url !== 'string' || !d.parent.url)) {
    return false;
  }
  return true;
}

function searchIssuesAllPages(triageClient, q, callOptions = {}) {
  const out = [];
  const seenUrls = new Set();
  let firstTotalCount = null;
  for (let page = 1; page <= 10; page++) {
    const res = triageClient.ghJson([
      'api', '-X', 'GET', 'search/issues',
      '-f', `q=${q}`,
      '-f', 'per_page=100',
      '-f', `page=${page}`,
    ], callOptions);
    if (!Array.isArray(res?.items) || res.incomplete_results) {
      throw new Error(`GitHub search/issues 结果不完整: ${q}`);
    }
    if (typeof res.total_count !== 'number' || !Number.isInteger(res.total_count) || res.total_count < 0) {
      throw new Error(`GitHub search/issues 第 ${page} 页缺少有效 total_count: ${q}`);
    }
    if (firstTotalCount === null) {
      firstTotalCount = res.total_count;
    } else if (res.total_count !== firstTotalCount) {
      throw new Error(`GitHub search/issues 分页期间总数漂移（首页 ${firstTotalCount}，第 ${page} 页 ${res.total_count}）: ${q}`);
    }
    for (const item of res.items) {
      if (!item || typeof item !== 'object' || typeof item.html_url !== 'string' || !item.html_url || !isValidIssueState(item.state)) {
        throw new Error(`GitHub search/issues 条目缺少关键字段（html_url/state）: ${q}`);
      }
      seenUrls.add(item.html_url);
      out.push(item);
    }
    if (res.items.length < 100) break;
    if (page === 10 && seenUrls.size < firstTotalCount) {
      throw new Error(`GitHub search/issues 结果超 1000 条上限不完整: ${q}（total_count=${firstTotalCount}）`);
    }
  }
  if (firstTotalCount !== null && seenUrls.size < firstTotalCount) {
    throw new Error(`GitHub search/issues 去重条目数不足（实际 ${seenUrls.size}，total_count=${firstTotalCount}）: ${q}`);
  }
  return out;
}

const BUILD_ACCEPTANCE_VALUES = new Set(Object.values(ACCEPTANCE_BY_VERDICT));
const ISSUE_REF_RE = /(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\/?|(?:[\w.-]+\/[\w.-]+)?#\d+)/.source;
const TASK_ISSUE_LINE_RE = new RegExp(`^任务 issue[：:][ \\t]*<?(${ISSUE_REF_RE})`, 'mi');
const CLOSES_ISSUE_RE = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[：:]?[ \\t]+<?(${ISSUE_REF_RE})`, 'gi');

function normalizeIssueRef(rawRef, defaultRepo) {
  const s = String(rawRef ?? '').trim().replace(/\/+$/, '');
  const urlMatch = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/i.exec(s);
  if (urlMatch) return `${urlMatch[1].toLowerCase()}#${Number(urlMatch[2])}`;
  const fullMatch = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(s);
  if (fullMatch) return `${fullMatch[1].toLowerCase()}#${Number(fullMatch[2])}`;
  const shortMatch = /^#(\d+)$/.exec(s);
  if (shortMatch && defaultRepo) return `${String(defaultRepo).toLowerCase()}#${Number(shortMatch[1])}`;
  return null;
}

function matchesIssuePull(rawBody, prRepo, issueUrl) {
  if (!rawBody) return false;
  const { owner, repo, num } = parseIssueUrl(issueUrl);
  const target = `${owner}/${repo}#${num}`.toLowerCase();
  const body = String(rawBody).replace(/<!--[\s\S]*?-->/g, '');
  const refs = [];
  const taskMatch = TASK_ISSUE_LINE_RE.exec(body);
  if (taskMatch) refs.push(taskMatch[1]);
  for (const match of body.matchAll(CLOSES_ISSUE_RE)) refs.push(match[1]);
  return refs.some((raw) => normalizeIssueRef(raw, prRepo) === target);
}

function toCharterComment(node, index) {
  if (!node || typeof node !== 'object') return { id: index + 1, user: null, body: '' };
  let user = node.user ?? null;
  if (!user && node.author && typeof node.author === 'object' && typeof node.author.login === 'string') {
    const rawLogin = node.author.login;
    const login = node.author.__typename === 'Bot' && !rawLogin.toLowerCase().endsWith('[bot]')
      ? `${rawLogin}[bot]`
      : rawLogin;
    user = { login };
  }
  return { id: node.id ?? index + 1, user, body: node.body ?? '' };
}

function extractCharter(nodes, owner) {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const allowed = new Set([String(owner ?? OWNER).toLowerCase(), 'praisebuild[bot]']);
  return selectCharter(nodes.map((node, index) => toCharterComment(node, index)), allowed);
}

function fetchEarlierCommentSignals(
  triageClient,
  url,
  startCursor,
  { timeZone, owner, needVerdict, needCharter },
  callOptions = {},
) {
  const { owner: repoOwner, repo, num } = parseIssueUrl(url);
  let before = startCursor;
  let verdict = null;
  let charter = null;
  while (before && ((needVerdict && !verdict) || (needCharter && !charter && !verdict))) {
    const data = triageClient.graphql(
      `query($o:String!,$r:String!,$n:Int!,$before:String!){repository(owner:$o,name:$r){issue(number:$n){
        comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{createdAt author{__typename login} body}}}}}`,
      { o: repoOwner, r: repo, n: num, before },
      callOptions,
    );
    const conn = data?.repository?.issue?.comments;
    if (
      !conn
      || typeof conn !== 'object'
      || !Array.isArray(conn.nodes)
      || conn.nodes.some((n) => !n || typeof n !== 'object')
      || !conn.pageInfo
      || typeof conn.pageInfo !== 'object'
      || typeof conn.pageInfo.hasPreviousPage !== 'boolean'
      || (conn.pageInfo.hasPreviousPage && (typeof conn.pageInfo.startCursor !== 'string' || !conn.pageInfo.startCursor))
    ) {
      throw new Error(`评论回溯返回缺少有效节点或分页字段: ${shortIssueUrl(url)}`);
    }
    if (needVerdict && !verdict) {
      verdict = extractLatestBuildVerdict(conn.nodes, { timeZone });
    }
    if (needCharter && !charter) {
      charter = extractCharter(conn.nodes, owner);
    }
    before = conn.pageInfo.hasPreviousPage ? conn.pageInfo.startCursor : null;
  }
  return { verdict, charter };
}

export function syncBoard({
  client = null,
  boardClient = null,
  triageClient = null,
  dryRun = false,
  owner = OWNER,
  projectNumber = PROJECT_NUMBER,
  staleDays = STALE_DAYS,
  stale60Days = STALE60_DAYS,
  now = Date.now(),
  timeZone = DEFAULT_TIME_ZONE,
  stateDir = process.env.TASK_DASHBOARD_STATE_DIR || DEFAULT_STATE_DIR,
  extraSearchOwners = null,
  handoffRepos = HANDOFF_REPOS,
  deletedRepos = DELETED_REPOS,
  searchUninstalledPrivate = true,
  getToken = undefined,
} = {}) {
  const resolvedBoardClient = boardClient ?? client ?? createPersonalBoardClient();
  const resolvedTriageClient = triageClient ?? client ?? createTriageClient({
    owner,
    ...(getToken ? { getToken } : {}),
  });

  const installedSet = new Set(INSTALLATION_OWNERS.map((o) => String(o).toLowerCase()));
  const isInstalledOwner = (targetOwner) => (
    typeof resolvedTriageClient.isInstalled === 'function'
      ? resolvedTriageClient.isInstalled(targetOwner)
      : installedSet.has(String(targetOwner ?? '').toLowerCase())
  );
  const handoffSet = new Set([...handoffRepos].map((r) => String(r).toLowerCase()));
  const isUninstalledHandoffRepo = (repoOwner, repoName) => (
    handoffSet.has(`${repoOwner}/${repoName}`.toLowerCase()) && !isInstalledOwner(repoOwner)
  );
  const deletedRepoSet = new Set([...deletedRepos].map((r) => String(r).trim().toLowerCase()).filter(Boolean));
  const isDeletedParentRepo = (repoOwner, repoName) => (
    deletedRepoSet.has(`${repoOwner}/${repoName}`.toLowerCase())
  );
  const searchExtraOwners = Array.isArray(extraSearchOwners)
    ? extraSearchOwners
    : INSTALLATION_OWNERS.filter((o) => o.toLowerCase() !== String(owner).toLowerCase());

  const since = new Date(now - staleDays * 86400e3).toISOString().slice(0, 10);

  const stateFile = join(stateDir, 'board-sync-state.json');
  const stateRead = readJsonStrict(stateFile, {
    schemaVersion: 1,
    priorities: {},
    stale60: { lastRunDate: null, notified: {} },
    lastSync: null,
  }, isValidBoardState);
  let stateCorrupted = false;
  let boardState;
  if (stateRead.ok) {
    boardState = {
      schemaVersion: 1,
      priorities: { ...(stateRead.data?.priorities ?? {}) },
      stale60: {
        lastRunDate: stateRead.data?.stale60?.lastRunDate ?? null,
        notified: { ...(stateRead.data?.stale60?.notified ?? {}) },
      },
      lastSync: stateRead.data?.lastSync ?? null,
    };
  } else {
    stateCorrupted = true;
    boardState = {
      schemaVersion: 1,
      priorities: {},
      stale60: { lastRunDate: null, notified: {} },
      lastSync: null,
    };
  }

  const handledRead = readJsonStrict(join(stateDir, 'handled.json'), { items: [] }, isValidHandledState);
  const handledKeys = new Set(((handledRead.ok ? handledRead.data?.items : null) ?? []).map((h) => h.key));

  // 先用 PraiseTriage 搜活跃 issue（不先碰个人看板客户端；若 App 令牌失败或搜索不全，直接非 0 退出且 0 次看板写入）。
  const primaryAuthorItems = searchIssuesAllPages(
    resolvedTriageClient,
    `author:${owner} is:issue updated:>=${since}`,
    { owner },
  );
  const extraAuthorLists = [];
  for (const extraOwner of searchExtraOwners) {
    extraAuthorLists.push(searchIssuesAllPages(
      resolvedTriageClient,
      `org:${extraOwner} author:${owner} is:issue updated:>=${since}`,
      { owner: extraOwner },
    ));
  }
  const uninstalledPersonalUrls = new Set();
  const uninstalledPersonalRepos = new Set();
  const markUninstalledPersonal = (targetUrl) => {
    uninstalledPersonalUrls.add(targetUrl);
    uninstalledPersonalRepos.add(repoFromIssueUrl(targetUrl).toLowerCase());
  };
  const uninstalledExcludeQualifiers = [
    ...(isInstalledOwner(owner) ? [`-user:${owner}`] : []),
    ...searchExtraOwners.filter((o) => isInstalledOwner(o)).map((o) => `-org:${o}`),
  ].join(' ');
  const uninstalledPrivateLists = [];
  if (searchUninstalledPrivate) {
    // 非已装 App owner（如 PraiseZhu、xindong 之外）的外部私有仓 App 看不到：
    // 用 is:private 排除已装 owner 后走一次个人 search（占 search 桶，0 个人 core REST / 0 GraphQL），
    // 确保任何外部私有仓新建或归档后重新活跃的本人任务都能正常发现、放回并纳入无变化指纹。
    const externalPrivateQuery = [
      `author:${owner}`,
      'is:issue',
      'is:private',
      uninstalledExcludeQualifiers,
      `updated:>=${since}`,
    ].filter(Boolean).join(' ');
    const externalPrivateItems = searchIssuesAllPages(
      resolvedTriageClient,
      externalPrivateQuery,
      { owner: 'external-private', allowUninstalledPersonal: true },
    );
    for (const i of externalPrivateItems) {
      const { owner: itemOwner } = parseIssueUrl(i.html_url);
      if (!isInstalledOwner(itemOwner)) markUninstalledPersonal(i.html_url);
    }
    uninstalledPrivateLists.push(externalPrivateItems);
  }
  const active = new Map();
  for (const i of mergeAuthorSearchItems(primaryAuthorItems, [...extraAuthorLists, ...uninstalledPrivateLists])) {
    active.set(i.html_url, searchIssueMeta(i));
  }
  // 交接仓（aj / 天哥）的交接单由 QA 机器人建，按作者搜不到；且两仓为未装 App 的外部私有仓，
  // 一次搜索全仓 30 天内活跃 issue 再按 handoff 标签或本人作者筛选。
  const installedHandoffByOwner = new Map();
  const uninstalledHandoffRepos = [];
  for (const fullRepo of handoffRepos) {
    const repoOwner = String(fullRepo).split('/')[0];
    if (isInstalledOwner(repoOwner)) {
      const key = repoOwner.toLowerCase();
      if (!installedHandoffByOwner.has(key)) installedHandoffByOwner.set(key, { owner: repoOwner, repos: [] });
      installedHandoffByOwner.get(key).repos.push(fullRepo);
    } else {
      uninstalledHandoffRepos.push(fullRepo);
    }
  }
  for (const { owner: hOwner, repos } of installedHandoffByOwner.values()) {
    const q = `${repos.map((r) => `repo:${r}`).join(' ')} is:issue label:handoff updated:>=${since}`;
    for (const i of searchIssuesAllPages(resolvedTriageClient, q, { owner: hOwner })) {
      active.set(i.html_url, searchIssueMeta(i));
    }
  }
  if (uninstalledHandoffRepos.length > 0) {
    const ownersLabel = [...new Set(uninstalledHandoffRepos.map((r) => String(r).split('/')[0]))].join(',');
    const handoffQuery = `${uninstalledHandoffRepos.map((r) => `repo:${r}`).join(' ')} is:issue updated:>=${since}`;
    for (const i of searchIssuesAllPages(resolvedTriageClient, handoffQuery, { owner: ownersLabel, allowUninstalledPersonal: true })) {
      const isOwnerAuthor = String(i?.user?.login ?? '').toLowerCase() === String(owner).toLowerCase();
      if (!hasHandoffLabel(i) && !isOwnerAuthor) continue;
      markUninstalledPersonal(i.html_url);
      active.set(i.html_url, searchIssueMeta(i));
    }
  }

  const log = {
    since,
    active: active.size,
    kept: 0,
    skippedNoChange: false,
    added: [],
    unarchived: [],
    kindSet: [],
    statusSet: [],
    groupSet: [],
    groupsUpdated: false,
    acceptanceOptionsUpdated: false,
    prioritySet: [],
    prioritySkippedManual: [],
    prsSet: [],
    acceptanceSet: [],
    verdictSet: [],
    watchdogExcluded: [],
    archived: [],
    prClosedPending: [],
    stale60Checked: false,
    stale60: [],
    errors: [],
  };
  if (stateCorrupted) log.errors.push(stateRead.error);
  if (!handledRead.ok) log.errors.push(handledRead.error);

  const info = new Map(active);
  function getInfo(url, { allowUninstalledPersonal = null } = {}) {
    if (info.has(url)) return info.get(url);
    const { owner: o, repo: r, num } = parseIssueUrl(url);
    const allowPersonal = allowUninstalledPersonal ?? (isUninstalledHandoffRepo(o, r) || uninstalledPersonalUrls.has(url));
    const i = resolvedTriageClient.ghJson(
      ['api', `repos/${o}/${r}/issues/${num}`],
      { owner: o, allowUninstalledPersonal: allowPersonal },
    );
    if (!i || typeof i !== 'object' || !isValidIssueState(i.state)) {
      throw new Error(`GitHub issue 详情缺少有效 state: ${shortIssueUrl(url)}`);
    }
    const a = searchIssueMeta(i);
    info.set(url, a);
    return a;
  }

  // 上看板：开着的 issue；已关闭的子 issue 只在父 issue 还开着时上（等总 issue 验收）。
  // 看门狗状态类 issue 不上看板（已在看板上的会在归档阶段被归档）。
  let readIncomplete = false;

  // 批量预拉未装 App 私有仓中窗口外（不在 active）的父 issue：用单次 GraphQL 替代逐条个人 core REST，
  // 避免有多个窗口外外部私有仓父项时在短路前消耗多次个人 core REST 额度。
  const missingPersonalParents = [];
  const seenMissingPersonalParents = new Set();
  for (const [u, a] of active) {
    if (isWatchdogStatusIssue(a.body) || !a.parent || info.has(a.parent) || seenMissingPersonalParents.has(a.parent)) {
      continue;
    }
    const { owner: pOwner, repo: pRepo } = parseIssueUrl(a.parent);
    if (isDeletedParentRepo(pOwner, pRepo)) continue;
    const parentAllowPersonal = !isInstalledOwner(pOwner)
      && (isUninstalledHandoffRepo(pOwner, pRepo) || uninstalledPersonalUrls.has(u) || uninstalledPersonalUrls.has(a.parent));
    if (parentAllowPersonal) {
      seenMissingPersonalParents.add(a.parent);
      missingPersonalParents.push(a.parent);
    }
  }
  for (let i = 0; i < missingPersonalParents.length; i += 25) {
    const batch = missingPersonalParents.slice(i, i + 25);
    const ownersLabel = [...new Set(batch.map((u) => parseIssueUrl(u).owner))].join(',');
    const q = batch.map((u, j) => (
      `p${j}:resource(url:${JSON.stringify(u)}){... on Issue{url state title body updatedAt author{login} assignees(first:20){nodes{login}} parent{url}}}`
    )).join('\n');
    try {
      const data = resolvedTriageClient.graphql(`query{${q}}`, {}, { owner: ownersLabel, allowUninstalledPersonal: true });
      batch.forEach((u, j) => {
        const d = data?.[`p${j}`];
        if (!isValidPrefetchedParentNode(d, u)) {
          readIncomplete = true;
          log.errors.push(`外部私有仓父 issue 批量读取缺失有效字段或 URL 不匹配: ${shortIssueUrl(u)}`);
          return;
        }
        info.set(u, {
          state: String(d.state).toUpperCase(),
          title: d.title,
          body: d.body,
          parent: d.parent ? d.parent.url : null,
          assignees: d.assignees.nodes.map((n) => n.login),
          updatedAt: d.updatedAt,
          author: d.author ? d.author.login : null,
        });
        markUninstalledPersonal(u);
      });
    } catch (e) {
      if (isAppTokenFailure(e)) throw e;
      readIncomplete = true;
      log.errors.push(`外部私有仓父 issue 批量读取失败: ${String(e.message).slice(0, 200)}`);
    }
  }

  const keep = new Set();
  for (const [u, a] of active) {
    try {
      if (isWatchdogStatusIssue(a.body)) {
        log.watchdogExcluded.push(shortIssueUrl(u));
        continue;
      }
      let parentInfo = null;
      if (a.parent) {
        const { owner: pOwner, repo: pRepo } = parseIssueUrl(a.parent);
        if (isDeletedParentRepo(pOwner, pRepo)) {
          // 父单在已删旧仓名单内：不发起读取，直接当作已关闭，不把已删父单加入 keep。
          parentInfo = { state: 'CLOSED', deletedRepo: true };
        } else {
          const parentAllowPersonal = !isInstalledOwner(pOwner)
            && (isUninstalledHandoffRepo(pOwner, pRepo) || uninstalledPersonalUrls.has(u) || uninstalledPersonalUrls.has(a.parent));
          if (parentAllowPersonal && !info.has(a.parent)) {
            // 批量预拉该父项已失败并记入 readIncomplete，不再逐条重复发起个人 REST
            readIncomplete = true;
            keep.add(u);
            continue;
          }
          parentInfo = getInfo(a.parent, { allowUninstalledPersonal: parentAllowPersonal });
          if (parentAllowPersonal) markUninstalledPersonal(a.parent);
        }
      }
      if (a.state === 'OPEN' || parentInfo?.state === 'OPEN') {
        keep.add(u);
        if (a.parent && parentInfo && !parentInfo.deletedRepo && !isWatchdogStatusIssue(parentInfo.body)) {
          keep.add(a.parent);
        }
      }
    } catch (e) {
      if (isAppTokenFailure(e)) throw e;
      readIncomplete = true;
      log.errors.push(`${shortIssueUrl(u)}: ${String(e.message).slice(0, 200)}`);
      keep.add(u);
    }
  }

  // 批量查关联 PR 与评论（非子 issue 用于「验收」「裁决」和批准执行章程；子 issue 用于自身批准执行章程）。
  // - PraiseTriage App 桶（0 个人调用）与非交接外部私有仓桶均在无变化短路前批量查询并纳入指纹，
  //   确保仅关联 PR 状态变化（含影响 pending.json 的关闭事件）或评论变化时绝不漏同步；
  // - 未装 App 的 HANDOFF_REPOS 交接仓桶留到确认全量同步后再查（已声明交接仓无变化仅按 issue updated_at + projectV2.updatedAt 判变化）。
  const prsOfUrl = new Map();
  const closingPrsOfUrl = new Map();
  const hasMergedTaskPrByUrl = new Set();
  const commentsPageOfUrl = new Map();
  const latestVerdictByUrl = new Map();
  const hasCharterByUrl = new Set();
  const keepList = [...keep];
  const appBuckets = new Map();
  const externalPrivateBuckets = new Map();
  const handoffPersonalBuckets = new Map();
  for (const u of keepList) {
    const { owner: o, repo: r } = parseIssueUrl(u);
    const isHandoffPersonal = isUninstalledHandoffRepo(o, r);
    const isExternalPersonal = !isInstalledOwner(o) && !isHandoffPersonal && uninstalledPersonalUrls.has(u);
    const allowUninstalledPersonal = isHandoffPersonal || isExternalPersonal;
    const callOwner = allowUninstalledPersonal ? o : (isInstalledOwner(o) ? o : owner);
    const bucketKey = `${allowUninstalledPersonal ? 'personal' : 'app'}:${callOwner.toLowerCase()}`;
    const targetMap = isHandoffPersonal
      ? handoffPersonalBuckets
      : (isExternalPersonal ? externalPrivateBuckets : appBuckets);
    if (!targetMap.has(bucketKey)) targetMap.set(bucketKey, { callOptions: { owner: callOwner, allowUninstalledPersonal }, urls: [] });
    targetMap.get(bucketKey).urls.push(u);
  }

  const fetchBatchBuckets = (bucketMap) => {
    for (const { callOptions, urls } of bucketMap.values()) {
      for (let i = 0; i < urls.length; i += 25) {
        const batch = urls.slice(i, i + 25);
        const PR = 'number state isDraft url repository{nameWithOwner}';
        const TIMELINE_PR = `${PR} body`;
        const q = batch.map((u, j) => {
          const commentsSel = '\n      comments(last:100){pageInfo{hasPreviousPage startCursor} nodes{createdAt author{__typename login} body}}';
          return `i${j}:resource(url:${JSON.stringify(u)}){... on Issue{
      closedByPullRequestsReferences(first:20,includeClosedPrs:true){nodes{${PR}}}
      timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT]){nodes{... on CrossReferencedEvent{source{... on PullRequest{${TIMELINE_PR}}}}}}${commentsSel}}}`;
        }).join('\n');
        try {
          const data = resolvedTriageClient.graphql(`query{${q}}`, {}, callOptions);
          batch.forEach((u, j) => {
            const d = data?.[`i${j}`];
            if (
              !d
              || typeof d !== 'object'
              || !Array.isArray(d.closedByPullRequestsReferences?.nodes)
              || !Array.isArray(d.timelineItems?.nodes)
              || d.closedByPullRequestsReferences.nodes.some((n) => !n || typeof n !== 'object')
              || d.timelineItems.nodes.some((n) => !n || typeof n !== 'object')
            ) {
              readIncomplete = true;
              log.errors.push(`关联 PR / 验收评论查询缺失资源、连接数组或含空节点: ${shortIssueUrl(u)}`);
              return;
            }
            const c = d.comments;
            if (
              !c
              || typeof c !== 'object'
              || !Array.isArray(c.nodes)
              || c.nodes.some((n) => !n || typeof n !== 'object')
              || !c.pageInfo
              || typeof c.pageInfo !== 'object'
              || typeof c.pageInfo.hasPreviousPage !== 'boolean'
              || (c.pageInfo.hasPreviousPage && (typeof c.pageInfo.startCursor !== 'string' || !c.pageInfo.startCursor))
            ) {
              readIncomplete = true;
              log.errors.push(`关联 PR / 验收评论查询缺失有效评论节点或分页字段: ${shortIssueUrl(u)}`);
              return;
            }
            const closingPrs = d.closedByPullRequestsReferences.nodes;
            const timelinePrs = d.timelineItems.nodes.map((n) => n.source).filter((p) => p?.number);
            const prs = [...closingPrs, ...timelinePrs].filter((p) => p?.number);
            prsOfUrl.set(u, prs);
            closingPrsOfUrl.set(u, closingPrs);
            if (
              closingPrs.some((p) => p.state === 'MERGED')
              || timelinePrs.some((p) => p.state === 'MERGED' && matchesIssuePull(p.body, p.repository?.nameWithOwner, u))
            ) {
              hasMergedTaskPrByUrl.add(u);
            }
            commentsPageOfUrl.set(u, c);
          });
        } catch (e) {
          if (isAppTokenFailure(e)) throw e;
          readIncomplete = true;
          log.errors.push(`关联 PR / 验收评论批量查询: ${String(e.message).slice(0, 200)}`);
        }
      }
    }
  };

  const resolveVerdictsForUrls = (urls, { forceAllowUninstalledPersonal = false } = {}) => {
    for (const url of urls) {
      const conn = commentsPageOfUrl.get(url);
      if (!conn) continue;
      const needVerdict = !info.get(url)?.parent;
      let latest = needVerdict ? extractLatestBuildVerdict(conn.nodes ?? [], { timeZone }) : null;
      let charter = extractCharter(conn.nodes ?? [], owner);
      const stillNeedVerdict = needVerdict && !latest;
      const stillNeedCharter = !charter && !latest;
      if ((stillNeedVerdict || stillNeedCharter) && conn.pageInfo?.hasPreviousPage) {
        if (!conn.pageInfo.startCursor) {
          readIncomplete = true;
          log.errors.push(`${shortIssueUrl(url)}: 评论声明存在上一页但缺少 startCursor`);
          continue;
        }
        try {
          const { owner: o, repo: r } = parseIssueUrl(url);
          const earlier = fetchEarlierCommentSignals(
            resolvedTriageClient,
            url,
            conn.pageInfo.startCursor,
            { timeZone, owner, needVerdict: stillNeedVerdict, needCharter: stillNeedCharter },
            {
              owner: o,
              allowUninstalledPersonal: forceAllowUninstalledPersonal
                || (!isInstalledOwner(o) && (isUninstalledHandoffRepo(o, r) || uninstalledPersonalUrls.has(url))),
            },
          );
          if (!latest && earlier.verdict) latest = earlier.verdict;
          if (!charter && earlier.charter) charter = earlier.charter;
        } catch (e) {
          if (isAppTokenFailure(e)) throw e;
          readIncomplete = true;
          log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
          continue;
        }
      }
      if (latest) latestVerdictByUrl.set(url, latest);
      if (charter) hasCharterByUrl.add(url);
    }
  };

  fetchBatchBuckets(appBuckets);
  resolveVerdictsForUrls([...appBuckets.values()].flatMap((b) => b.urls));
  if (externalPrivateBuckets.size > 0) {
    fetchBatchBuckets(externalPrivateBuckets);
    resolveVerdictsForUrls([...externalPrivateBuckets.values()].flatMap((b) => b.urls));
  }

  // 每周一第一轮（Asia/Shanghai）的 60 天没动静搜索也前置到任何看板写入之前，
  // 确保 App 搜索失败或令牌失败时 0 次看板写入；仅在本轮无任何错误时才落盘去重。
  let pendingStale60Result = null;
  const stale60Gate = shouldCheckStale60({ now, state: boardState.stale60, timeZone });
  if (!stateCorrupted && !readIncomplete && log.errors.length === 0 && stale60Gate.shouldRun) {
    try {
      const cutoffDate = new Date(now - (stale60Days - 1) * 86400e3).toISOString().slice(0, 10);
      const stalePrimary = searchIssuesAllPages(
        resolvedTriageClient,
        `author:${owner} is:issue is:open updated:<=${cutoffDate}`,
        { owner },
      );
      const staleExtras = [];
      for (const extraOwner of searchExtraOwners) {
        staleExtras.push(searchIssuesAllPages(
          resolvedTriageClient,
          `org:${extraOwner} author:${owner} is:issue is:open updated:<=${cutoffDate}`,
          { owner: extraOwner },
        ));
      }
      if (searchUninstalledPrivate) {
        const staleExternalQuery = [
          `author:${owner}`,
          'is:issue',
          'is:open',
          'is:private',
          uninstalledExcludeQualifiers,
          `updated:<=${cutoffDate}`,
        ].filter(Boolean).join(' ');
        staleExtras.push(searchIssuesAllPages(
          resolvedTriageClient,
          staleExternalQuery,
          { owner: 'external-private', allowUninstalledPersonal: true },
        ));
      }
      const staleRaw = mergeAuthorSearchItems(stalePrimary, staleExtras);
      const staleCandidates = staleRaw.map((i) => ({ url: i.html_url, ...searchIssueMeta(i) }));
      pendingStale60Result = selectStale60Issues(staleCandidates, {
        now,
        state: boardState.stale60,
        timeZone,
        staleDays: stale60Days,
      });
    } catch (e) {
      if (isAppTokenFailure(e)) throw e;
      readIncomplete = true;
      log.errors.push(`60 天没动静扫描失败: ${String(e.message).slice(0, 200)}`);
    }
  }

  // 前置 App 读取任一失败即中止，不碰看板写入与归档，非 0 退出。
  if (readIncomplete) {
    return { dryRun, at: new Date(now).toISOString(), ...log };
  }

  // 只读 1 次看板元信息（id、updatedAt、字段定义）；若 issue/PR/评论指纹与 projectV2.updatedAt 都没变，直接短路，不拉看板条目、不写看板。
  const { project: proj, fields } = readBoardMeta(resolvedBoardClient, { owner, projectNumber });
  const issuesFingerprint = computeSyncFingerprint({
    active,
    info,
    keep,
    prsOfUrl,
    closingPrsOfUrl,
    latestVerdictByUrl,
    hasCharterByUrl,
    hasMergedTaskPrByUrl,
  });
  const handledFingerprint = computeHandledFingerprint(handledKeys);
  const prevSync = !stateCorrupted ? boardState.lastSync : null;
  const canSkipNoChange = Boolean(
    !stateCorrupted
    && handledRead.ok
    && prevSync
    && proj.updatedAt
    && prevSync.owner === owner
    && prevSync.projectNumber === projectNumber
    && prevSync.since === since
    && prevSync.projectUpdatedAt === proj.updatedAt
    && prevSync.issuesFingerprint === issuesFingerprint
    && (prevSync.handledFingerprint ?? null) === handledFingerprint
  );
  if (canSkipNoChange) {
    log.skippedNoChange = true;
    log.kept = prevSync.kept ?? 0;
    if (pendingStale60Result && log.errors.length === 0) {
      log.stale60Checked = pendingStale60Result.checked;
      log.stale60 = pendingStale60Result.items;
      boardState.stale60 = pendingStale60Result.nextState;
    }
    if (!dryRun && !stateCorrupted && log.errors.length === 0) {
      writeJsonAtomic(stateFile, boardState);
    }
    return { dryRun, at: new Date(now).toISOString(), ...log };
  }

  const kindF = requireField(fields, 'Kind');
  const statusF = requireField(fields, 'Status');
  const groupF = requireField(fields, '分组');
  const prsF = requireField(fields, '关联 PR');
  const priorityF = requireField(fields, '优先级');
  const acceptanceF = requireField(fields, '验收');
  const verdictF = requireField(fields, '裁决');
  const items = readBoardItems(resolvedBoardClient, proj.id);

  // 全量同步时再补查未装 App 交接仓（HANDOFF_REPOS）的关联 PR/评论。
  if (handoffPersonalBuckets.size > 0) {
    fetchBatchBuckets(handoffPersonalBuckets);
    resolveVerdictsForUrls([...handoffPersonalBuckets.values()].flatMap((b) => b.urls));
  }

  // 全部活跃项与父项已进入 keep 后，判定非活跃子 issue 的归档保留例外：
  // - 已知未装 App 私有仓（交接仓或本次外部私有仓搜索命中的仓）直接走 allowUninstalledPersonal；
  // - 其他未装 App 外部仓（如公开外部仓 outside/public）优先走 PraiseTriage App，仅 App 读不到（跨仓私有）时回退个人一次；
  // - 已装 App owner（PraiseZhu / xindong）严格走 PraiseTriage，绝不回退个人。
  const preserveOnBoard = new Set();
  for (const [url, it] of items) {
    if (keep.has(url) || active.has(url)) continue;
    const isOwnerAuthored = String(it.author ?? '').toLowerCase() === String(owner).toLowerCase();
    if (it.kind !== '子issue' || !isOwnerAuthored) continue;
    const { owner: itemOwner, repo: itemRepo } = parseIssueUrl(url);
    const fullRepo = `${itemOwner}/${itemRepo}`.toLowerCase();
    const knownPersonalRepo = !isInstalledOwner(itemOwner)
      && (isUninstalledHandoffRepo(itemOwner, itemRepo) || uninstalledPersonalRepos.has(fullRepo) || uninstalledPersonalUrls.has(url));
    try {
      let a;
      if (knownPersonalRepo) {
        a = getInfo(url, { allowUninstalledPersonal: true });
      } else if (!isInstalledOwner(itemOwner)) {
        try {
          a = getInfo(url, { allowUninstalledPersonal: false });
        } catch (appErr) {
          if (isAppTokenFailure(appErr) || !isRepoNotAccessibleError(appErr)) throw appErr;
          a = getInfo(url, { allowUninstalledPersonal: true });
        }
      } else {
        a = getInfo(url, { allowUninstalledPersonal: false });
      }
      if (!isWatchdogStatusIssue(a.body) && a.parent && keep.has(a.parent)) {
        const { owner: pOwner, repo: pRepo } = parseIssueUrl(a.parent);
        if (!isDeletedParentRepo(pOwner, pRepo)) {
          const parentAllowPersonal = !isInstalledOwner(pOwner)
            && (isUninstalledHandoffRepo(pOwner, pRepo) || uninstalledPersonalRepos.has(`${pOwner}/${pRepo}`.toLowerCase()) || uninstalledPersonalUrls.has(a.parent));
          const parentInfo = getInfo(a.parent, { allowUninstalledPersonal: parentAllowPersonal });
          if (a.state === 'OPEN' || parentInfo.state === 'OPEN') {
            preserveOnBoard.add(url);
          }
        }
      }
    } catch (e) {
      if (isAppTokenFailure(e)) throw e;
      readIncomplete = true;
      log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
    }
  }

  // 读不全时整轮不写看板、不归档、不覆盖状态，由调用方以非 0 退出。
  if (readIncomplete) {
    return { dryRun, at: new Date(now).toISOString(), ...log };
  }

  function archivedItem(url) {
    const { owner: o, repo: r, num } = parseIssueUrl(url);
    const nodes = resolvedBoardClient.graphql(
      `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){issue(number:$n){
        projectItems(first:50,includeArchived:true){nodes{id isArchived project{id} ${ITEM_FIELDS_FRAGMENT}}}}}}`,
      { o, r, n: num },
    ).repository.issue.projectItems.nodes;
    return nodes.find((n) => n.project?.id === proj.id) ?? null;
  }

  function ensureItem(url) {
    const existing = items.get(url);
    if (existing) return existing;
    const found = archivedItem(url);
    if (found?.isArchived) {
      if (!dryRun) resolvedBoardClient.gh(['project', 'item-archive', String(projectNumber), '--owner', owner, '--id', found.id, '--undo']);
      log.unarchived.push(shortIssueUrl(url));
    } else if (!found) {
      if (!dryRun) resolvedBoardClient.ghJson(['project', 'item-add', String(projectNumber), '--owner', owner, '--url', url, '--format', 'json']);
      log.added.push(shortIssueUrl(url));
    }
    const again = found ?? (dryRun ? null : archivedItem(url));
    const it = {
      itemId: again?.id ?? null,
      url,
      kind: again?.kind?.name ?? null,
      status: again?.status?.name ?? null,
      group: again?.group?.optionId ?? null,
      groupName: again?.group?.name ?? null,
      prs: again?.prs?.text ?? '',
      priority: again?.priority?.name ?? null,
      acceptance: again?.acceptance?.name ?? null,
      verdict: again?.verdict?.text ?? '',
      author: owner,
    };
    items.set(url, it);
    return it;
  }

  const editSingleSelect = (it, f, optionName) => {
    if (dryRun || !it.itemId) return;
    resolvedBoardClient.gh([
      'project', 'item-edit',
      '--project-id', proj.id,
      '--id', it.itemId,
      '--field-id', f.id,
      '--single-select-option-id', optionIdOf(f, optionName),
    ]);
  };

  const editText = (it, f, text) => {
    if (dryRun || !it.itemId) return;
    resolvedBoardClient.gh([
      'project', 'item-edit',
      '--project-id', proj.id,
      '--id', it.itemId,
      '--field-id', f.id,
      ...(text ? ['--text', text] : ['--clear']),
    ]);
  };

  const updateFieldOptions = (f, requiredOptions, flagKey) => {
    const aligned = alignSingleSelectOptions(f.options, requiredOptions);
    if (!aligned.changed) return;
    log[flagKey] = true;
    if (!dryRun) {
      const data = resolvedBoardClient.graphqlInput(
        `mutation($f:ID!,$o:[ProjectV2SingleSelectFieldOptionInput!]!){updateProjectV2Field(input:{fieldId:$f,singleSelectOptions:$o}){
          projectV2Field{... on ProjectV2SingleSelectField{options{id name description color}}}}}`,
        { f: f.id, o: aligned.options },
      );
      f.options = data.updateProjectV2Field.projectV2Field.options;
    }
  };

  // 确保条目标记与 Kind
  for (const url of keep) {
    try {
      const a = getInfo(url);
      const it = ensureItem(url);
      const kind = /^\s*\[总\]/.test(a.title) ? '总issue' : a.parent ? '子issue' : null;
      if (kind && it.kind !== kind) {
        editSingleSelect(it, kindF, kind);
        log.kindSet.push(`${shortIssueUrl(url)} -> ${kind}`);
        it.kind = kind;
      }
      log.kept++;
    } catch (e) {
      log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
    }
  }

  // 对齐「分组」和「验收」单选字段选项（保留所有已有选项 id，不删旧选项）
  try {
    updateFieldOptions(groupF, REQUIRED_GROUP_OPTIONS, 'groupsUpdated');
  } catch (e) {
    log.errors.push(`更新分组选项失败: ${String(e.message).slice(0, 200)}`);
  }
  try {
    updateFieldOptions(acceptanceF, REQUIRED_ACCEPTANCE_OPTIONS, 'acceptanceOptionsUpdated');
  } catch (e) {
    log.errors.push(`更新验收选项失败: ${String(e.message).slice(0, 200)}`);
  }

  // 分组写入
  for (const url of keep) {
    const a = info.get(url);
    const it = items.get(url);
    if (!a || !it) continue;
    if (!dryRun && !it.itemId) continue;
    const wantGroup = computeGroup({ repo: repoFromIssueUrl(url), assignees: a.assignees, owner });
    const currentGroupName = it.groupName ?? groupF.options?.find((o) => o.id === it.group)?.name ?? null;
    if (currentGroupName === wantGroup) continue;
    try {
      editSingleSelect(it, groupF, wantGroup);
      log.groupSet.push(`${shortIssueUrl(url)} -> ${wantGroup}`);
      it.groupName = wantGroup;
      const newOptId = groupF.options?.find((o) => o.name === wantGroup)?.id ?? null;
      if (newOptId) it.group = newOptId;
    } catch (e) {
      log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
    }
  }

  // 优先级写入（不覆盖用户手动修改的值；状态文件损坏时跳过，避免写入后无法落盘而永久误判为手动值）
  if (!stateCorrupted) {
    for (const url of keep) {
      const a = info.get(url);
      const it = items.get(url);
      if (!a || !it) continue;
      if (!dryRun && !it.itemId) continue;
      const decision = decidePriority({
        body: a.body,
        currentBoardValue: it.priority,
        lastScriptValue: boardState.priorities[url] ?? null,
      });
      if (decision.reason === 'manual-preserved' && decision.desired !== it.priority) {
        log.prioritySkippedManual.push(`${shortIssueUrl(url)}: 保留手动 ${it.priority}（正文/默认 ${decision.desired}）`);
      }
      if (!decision.shouldWrite) {
        if (decision.nextRecorded) boardState.priorities[url] = decision.nextRecorded;
        continue;
      }
      try {
        editSingleSelect(it, priorityF, decision.value);
        log.prioritySet.push(`${shortIssueUrl(url)}: ${it.priority ?? '空'} -> ${decision.value}`);
        it.priority = decision.value;
        if (decision.nextRecorded) boardState.priorities[url] = decision.nextRecorded;
      } catch (e) {
        log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
      }
    }
  }

  // 关联 PR 写入（恢复写入）
  for (const url of keep) {
    if (!prsOfUrl.has(url)) continue; // 查询失败的不动，免得清空
    const kids = [...keep].filter((u) => info.get(u)?.parent === url);
    if (kids.some((k) => !prsOfUrl.has(k))) continue; // 任一子 issue 批次查询失败时不动父 issue，免得用残缺列表覆盖或清空
    const text = formatLinkedPrs(url, [...prsOfUrl.get(url), ...kids.flatMap((k) => prsOfUrl.get(k) ?? [])]);
    const it = items.get(url);
    if (!it || (!dryRun && !it.itemId) || it.prs === text) continue;
    try {
      editText(it, prsF, text);
      log.prsSet.push(`${shortIssueUrl(url)} -> ${text || '（清空）'}`);
      it.prs = text;
    } catch (e) {
      log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
    }
  }

  // 验收、裁决写入（按 BUILD 验收评论首行）
  for (const url of keep) {
    const latest = latestVerdictByUrl.get(url);
    if (!latest) continue;
    const it = items.get(url);
    if (!it || (!dryRun && !it.itemId)) continue;
    if (it.acceptance !== latest.acceptance) {
      try {
        editSingleSelect(it, acceptanceF, latest.acceptance);
        log.acceptanceSet.push(`${shortIssueUrl(url)}: ${it.acceptance ?? '空'} -> ${latest.acceptance}`);
        it.acceptance = latest.acceptance;
      } catch (e) {
        log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
      }
    }
    if (it.verdict !== latest.verdictText) {
      try {
        editText(it, verdictF, latest.verdictText);
        log.verdictSet.push(`${shortIssueUrl(url)} -> ${latest.verdictText}`);
        it.verdict = latest.verdictText;
      } catch (e) {
        log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
      }
    }
  }

  // 状态：只往前推。关闭 → Done；开着且满足任一推进迹象 → In Progress：
  //   有开着的会关闭它的 PR（Closes）、有已合并的关联 PR、有批准执行章程、「验收」列已有 BUILD 结论（含「待上线后核」「待手测」），
  //   或（父 issue）任一子 issue 已关闭 / 在执行；子 issue 只看自身迹象，不因父 issue 有章程就推。
  // 开着却是空或 Done（新加入、被重新打开）→ 没有推进迹象就回 Todo。手动设的 In Progress 不降回 Todo。
  const hasOpenPr = (u) => (closingPrsOfUrl.get(u) ?? []).some((p) => p.state === 'OPEN');
  const hasMergedPr = (u) => hasMergedTaskPrByUrl.has(u);
  const hasCharter = (u) => hasCharterByUrl.has(u);
  const hasBuildAcceptance = (u) => Boolean(
    latestVerdictByUrl.has(u) || BUILD_ACCEPTANCE_VALUES.has(items.get(u)?.acceptance),
  );
  const hasOwnProgress = (u) => (
    hasOpenPr(u)
    || hasMergedPr(u)
    || hasCharter(u)
    || hasBuildAcceptance(u)
  );
  const moving = (u) => (
    info.get(u)?.state === 'CLOSED'
    || hasOwnProgress(u)
    || items.get(u)?.status === 'In Progress'
  );
  for (const url of keep) {
    const a = info.get(url);
    const it = items.get(url);
    if (!a || !it || (!dryRun && !it.itemId)) continue;
    const kids = [...keep].filter((k) => info.get(k)?.parent === url);
    const want = a.state === 'CLOSED' ? 'Done'
      : hasOwnProgress(url) || kids.some(moving) ? 'In Progress'
      : !it.status || it.status === 'Done' ? 'Todo' : null;
    if (!want || it.status === want) continue;
    try {
      editSingleSelect(it, statusF, want);
      log.statusSet.push(`${shortIssueUrl(url)}: ${it.status ?? '空'} -> ${want}`);
      it.status = want;
    } catch (e) {
      log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
    }
  }

  // 看板上其余的 issue 条目归档：已关闭且不在等总 issue 验收的、30 天没动静的、看门狗状态类的、不是本人建的。
  // 例外：子 issue 自己 30 天没动静，但它那组还在看板上，且它自己或父 issue 还开着，就留着；未装 App 外部私有仓上的本人活跃条目也保留。
  const archivedUrls = new Set();
  for (const [url, it] of items) {
    if (keep.has(url) || preserveOnBoard.has(url)) continue;
    try {
      if (!dryRun) resolvedBoardClient.gh(['project', 'item-archive', String(projectNumber), '--owner', owner, '--id', it.itemId]);
      log.archived.push(shortIssueUrl(url));
      archivedUrls.add(url);
    } catch (e) {
      log.errors.push(`${shortIssueUrl(url)}: ${String(e.message).slice(0, 200)}`);
    }
  }

  // PR 关了没合待判断：issue 开着、至少关联一个 PR（Closes 或提到），而这些 PR 全是关了没合、没有开着或已合并的。
  const pending = [];
  for (const url of keep) {
    const a = info.get(url);
    const prs = prsOfUrl.get(url);
    if (!a || a.state !== 'OPEN' || /^\s*\[总\]/.test(a.title) || !prs?.length) continue;
    const unique = [...new Map(prs.map((p) => [p.url, p])).values()];
    if (!unique.every((p) => p.state === 'CLOSED')) continue;
    const key = `${url}|${unique.map((p) => p.url).sort().join(',')}`;
    if (handledKeys.has(key)) continue;
    pending.push({ key, issue: url, title: a.title, parent: a.parent, closedPrs: unique.map((p) => p.url).sort() });
    log.prClosedPending.push(shortIssueUrl(url));
  }
  if (!dryRun && handledRead.ok) {
    writeJsonAtomic(join(stateDir, 'pending.json'), { schemaVersion: 1, items: pending });
  }

  // 仅在本轮无任何错误时才落盘周一 60 天没动静去重结果，留待下一轮无错运行输出。
  if (pendingStale60Result && !stateCorrupted && log.errors.length === 0) {
    log.stale60Checked = pendingStale60Result.checked;
    log.stale60 = pendingStale60Result.items;
    boardState.stale60 = pendingStale60Result.nextState;
  }

  const hadBoardWrites = (
    log.added.length > 0
    || log.unarchived.length > 0
    || log.kindSet.length > 0
    || log.groupsUpdated
    || log.acceptanceOptionsUpdated
    || log.groupSet.length > 0
    || log.prioritySet.length > 0
    || log.prsSet.length > 0
    || log.acceptanceSet.length > 0
    || log.verdictSet.length > 0
    || log.statusSet.length > 0
    || log.archived.length > 0
  );

  if (!dryRun && !stateCorrupted) {
    if (log.errors.length === 0 && handledRead.ok && proj.updatedAt) {
      let finalProjectUpdatedAt = proj.updatedAt;
      if (hadBoardWrites) {
        // 写入后重读完整看板快照并逐项核实与预期一致，才可把写后 updatedAt 记为已同步；
        // 若期间存在外部并发改动，则不缓存 updatedAt，保证下一轮自动全量纠正。
        try {
          const after = readBoard(resolvedBoardClient, { owner, projectNumber });
          const expectedCount = items.size - archivedUrls.size;
          const verified = Boolean(after.project?.updatedAt)
            && boardSnapshotMatchesExpected(after.fields, after.items, items, keep, archivedUrls, expectedCount);
          finalProjectUpdatedAt = verified ? after.project.updatedAt : null;
        } catch {
          finalProjectUpdatedAt = null;
        }
      }
      boardState.lastSync = finalProjectUpdatedAt
        ? {
          owner,
          projectNumber,
          since,
          projectUpdatedAt: finalProjectUpdatedAt,
          issuesFingerprint,
          handledFingerprint,
          kept: log.kept,
        }
        : null;
    } else if (log.errors.length > 0) {
      boardState.lastSync = null;
    }
    writeJsonAtomic(stateFile, boardState);
  }

  return { dryRun, at: new Date(now).toISOString(), ...log };
}

export function formatCindyResultText(report) {
  const list = (xs) => (xs.length ? ` ${xs.join(' ')}` : '');
  const parts = [
    `30 天内有动静 ${report.active} 条，看板显示 ${report.kept} 条${report.skippedNoChange ? '（无变化跳过看板读取）' : ''}`,
    `新加入 ${report.added.length}${list(report.added)}`,
    `放回 ${report.unarchived.length}${list(report.unarchived)}`,
    `标层级 ${report.kindSet.length}`,
    `设状态 ${report.statusSet.length}`,
    `分组 ${report.groupSet.length}${report.groupsUpdated ? '（组选项已对齐）' : ''}`,
    `优先级 ${report.prioritySet.length}`,
    `关联 PR ${report.prsSet.length}`,
    `验收 ${report.acceptanceSet.length}${report.acceptanceOptionsUpdated ? '（验收选项已对齐）' : ''}`,
    `裁决 ${report.verdictSet.length}`,
    `归档 ${report.archived.length}${list(report.archived)}`,
    `PR 关了没合待判断 ${report.prClosedPending.length}${list(report.prClosedPending)}`,
  ];
  if (report.stale60?.length) {
    parts.push(`60 天没动静 ${report.stale60.length} 条：${report.stale60.map((s) => `${s.ref}（${s.daysStale}天）`).join('、')}`);
  }
  return parts.join('；');
}

export function emptyFailureState() {
  return {
    schemaVersion: 1,
    consecutiveFailures: 0,
    firstFailedAt: null,
    lastFailedAt: null,
    firstError: null,
    lastError: null,
    alertedAt: null,
  };
}

function isValidFailureState(data) {
  if (!isPlainObject(data)) return false;
  if (!Number.isInteger(data.consecutiveFailures) || data.consecutiveFailures < 0) return false;
  if (data.firstFailedAt !== null && data.firstFailedAt !== undefined && typeof data.firstFailedAt !== 'string') return false;
  if (data.lastFailedAt !== null && data.lastFailedAt !== undefined && typeof data.lastFailedAt !== 'string') return false;
  if (data.firstError !== null && data.firstError !== undefined && typeof data.firstError !== 'string') return false;
  if (data.lastError !== null && data.lastError !== undefined && typeof data.lastError !== 'string') return false;
  if (data.alertedAt !== null && data.alertedAt !== undefined && typeof data.alertedAt !== 'string') return false;
  return true;
}

export function readFailureState(file) {
  if (!existsSync(file)) return { ok: true, existed: false, data: emptyFailureState() };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!isValidFailureState(parsed)) {
      return { ok: false, existed: true, data: emptyFailureState(), error: `连续失败状态文件结构无效 ${file}` };
    }
    return {
      ok: true,
      existed: true,
      data: {
        schemaVersion: 1,
        consecutiveFailures: parsed.consecutiveFailures,
        firstFailedAt: parsed.firstFailedAt ?? null,
        lastFailedAt: parsed.lastFailedAt ?? null,
        firstError: parsed.firstError ?? null,
        lastError: parsed.lastError ?? null,
        alertedAt: parsed.alertedAt ?? null,
      },
    };
  } catch (error) {
    return { ok: false, existed: true, data: emptyFailureState(), error: `读取连续失败状态文件失败 ${file}: ${error.message}` };
  }
}

export function formatLocalTimestamp(isoOrMs, timeZone = DEFAULT_TIME_ZONE) {
  const date = new Date(isoOrMs);
  if (!Number.isFinite(date.getTime())) return String(isoOrMs ?? '');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')} (${timeZone})`;
}

export function formatFailureAlertMessage({
  firstFailedAt,
  consecutiveFailures,
  firstError,
  timeZone = DEFAULT_TIME_ZONE,
}) {
  const startedAt = formatLocalTimestamp(firstFailedAt, timeZone);
  const errLine = String(firstError || '未知错误').replace(/\s+/g, ' ').trim().slice(0, 300);
  return [
    `[看板同步失败] 连续失败 ${consecutiveFailures} 轮`,
    `开始时间：${startedAt}`,
    `连续失败：${consecutiveFailures} 轮`,
    `首条错误：${errLine}`,
  ].join('\n');
}

export function isDeliveredReceipt(receipt, targetSessionId = '') {
  if (!isPlainObject(receipt)) return false;
  if (Object.hasOwn(receipt, 'ok')) return receipt.ok === true;
  if (targetSessionId && receipt.target_session_id !== targetSessionId) return false;
  return receipt.wake_kind === 'queued'
    || receipt.wake_kind === 'resumed'
    || receipt.wake_kind === 'already-active';
}

export async function dispatchViaProtocol({ targetSessionId, message, callId, input, write }) {
  if (!targetSessionId) throw new Error('缺少 BUILD 主会话 ID（targetSessionId）');
  write({
    protocol: 'cindy-script/1',
    type: 'call',
    id: callId,
    method: 'sessions.dispatch',
    params: { target_session_id: targetSessionId, message },
  });
  const next = await input.next();
  if (next.done || !next.value) {
    throw new Error(`sessions.dispatch(${callId}) 未收到宿主回执`);
  }
  let response;
  try {
    response = JSON.parse(next.value);
  } catch (error) {
    throw new Error(`sessions.dispatch(${callId}) 回执 JSON 解析失败：${error.message}`);
  }
  const receipt = response?.result;
  if (
    response?.type !== 'call_result'
    || response?.id !== callId
    || response?.ok !== true
    || !isDeliveredReceipt(receipt, targetSessionId)
  ) {
    throw new Error(`sessions.dispatch(${callId}) 失败：${JSON.stringify(response)}`);
  }
  return receipt;
}

/**
 * 记录本轮同步成败并在达到连续失败阈值时向 BUILD 发送一次提醒。
 * - 成功一轮后清零计数与已提醒标记；
 * - 连续失败达到阈值且尚未成功提醒时发送一条消息，未拿到送达回执不标记已提醒、下一轮重试；
 * - 提醒或状态文件读写失败绝不影响同步本身的结果。
 */
export async function recordSyncOutcomeAndAlert({
  ok,
  firstError = null,
  stateDir = process.env.TASK_DASHBOARD_STATE_DIR || DEFAULT_STATE_DIR,
  dryRun = false,
  now = Date.now(),
  timeZone = DEFAULT_TIME_ZONE,
  threshold = FAILURE_ALERT_THRESHOLD,
  targetSessionId = '',
  dispatch = null,
} = {}) {
  const failureFile = join(stateDir, FAILURE_STATE_FILE_NAME);
  if (dryRun) {
    return {
      state: null,
      alert: { attempted: false, sent: false, skippedReason: 'dry_run', error: null, message: null },
    };
  }

  const read = readFailureState(failureFile);
  const prev = read.data;
  const nowIso = new Date(now).toISOString();

  if (ok) {
    const clean = emptyFailureState();
    const needsResetWrite = read.existed && (
      !read.ok
      || prev.consecutiveFailures !== 0
      || prev.firstFailedAt !== null
      || prev.lastFailedAt !== null
      || prev.firstError !== null
      || prev.lastError !== null
      || prev.alertedAt !== null
    );
    let writeError = null;
    if (needsResetWrite) {
      try {
        writeJsonAtomic(failureFile, clean);
      } catch (error) {
        writeError = error?.message || String(error);
      }
    }
    return {
      state: clean,
      alert: { attempted: false, sent: false, skippedReason: 'ok', error: writeError, message: null },
    };
  }

  const normalizedError = String(firstError || '看板同步失败').replace(/\s+/g, ' ').trim().slice(0, 300);
  const prevCount = prev.consecutiveFailures > 0 ? prev.consecutiveFailures : 0;
  const nextState = {
    schemaVersion: 1,
    consecutiveFailures: prevCount + 1,
    firstFailedAt: prevCount > 0 && prev.firstFailedAt ? prev.firstFailedAt : nowIso,
    lastFailedAt: nowIso,
    firstError: prevCount > 0 && prev.firstError ? prev.firstError : normalizedError,
    lastError: normalizedError,
    alertedAt: prevCount > 0 ? (prev.alertedAt ?? null) : null,
  };

  let stateWriteError = null;
  try {
    writeJsonAtomic(failureFile, nextState);
  } catch (error) {
    stateWriteError = error?.message || String(error);
  }

  if (nextState.consecutiveFailures < threshold) {
    return {
      state: nextState,
      alert: { attempted: false, sent: false, skippedReason: 'below_threshold', error: stateWriteError, message: null },
    };
  }
  if (nextState.alertedAt) {
    return {
      state: nextState,
      alert: { attempted: false, sent: false, skippedReason: 'already_alerted', error: stateWriteError, message: null },
    };
  }

  const message = formatFailureAlertMessage({
    firstFailedAt: nextState.firstFailedAt,
    consecutiveFailures: nextState.consecutiveFailures,
    firstError: nextState.firstError,
    timeZone,
  });

  if (typeof dispatch !== 'function') {
    return {
      state: nextState,
      alert: {
        attempted: false,
        sent: false,
        skippedReason: 'no_dispatch',
        error: stateWriteError || '未提供 dispatch 通道',
        message,
      },
    };
  }

  try {
    const receipt = await dispatch(message, 'board-sync-failure-alert');
    if (!isDeliveredReceipt(receipt, targetSessionId)) {
      throw new Error(`未拿到有效送达回执：${JSON.stringify(receipt)}`);
    }
    nextState.alertedAt = nowIso;
    try {
      writeJsonAtomic(failureFile, nextState);
    } catch (error) {
      stateWriteError = error?.message || String(error);
    }
    return {
      state: nextState,
      alert: { attempted: true, sent: true, skippedReason: null, error: stateWriteError, message },
    };
  } catch (error) {
    return {
      state: nextState,
      alert: {
        attempted: true,
        sent: false,
        skippedReason: null,
        error: error?.message || String(error),
        message,
      },
    };
  }
}

export async function runBoardSync({
  syncOptions = {},
  syncFn = syncBoard,
  stateDir = syncOptions.stateDir || process.env.TASK_DASHBOARD_STATE_DIR || DEFAULT_STATE_DIR,
  dryRun = Boolean(syncOptions.dryRun),
  now = syncOptions.now ?? Date.now(),
  timeZone = syncOptions.timeZone || DEFAULT_TIME_ZONE,
  failureThreshold = FAILURE_ALERT_THRESHOLD,
  targetSessionId = process.env.BUILD_ACCEPT_TARGET_SESSION_ID || DEFAULT_BUILD_SESSION_ID,
  dispatch = null,
} = {}) {
  let report = null;
  let thrownError = null;
  try {
    report = await syncFn({ ...syncOptions, dryRun, stateDir, now, timeZone });
  } catch (error) {
    thrownError = error;
  }

  const ok = !thrownError && Array.isArray(report?.errors) && report.errors.length === 0;
  const firstError = thrownError
    ? (thrownError?.message || String(thrownError))
    : (report?.errors?.[0] ?? null);

  const outcome = await recordSyncOutcomeAndAlert({
    ok,
    firstError,
    stateDir,
    dryRun,
    now,
    timeZone,
    threshold: failureThreshold,
    targetSessionId,
    dispatch,
  });

  return {
    ok,
    threw: Boolean(thrownError),
    error: thrownError,
    report,
    failureState: outcome.state,
    alert: outcome.alert,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    cindyScript: false,
    stateDir: process.env.TASK_DASHBOARD_STATE_DIR || DEFAULT_STATE_DIR,
    targetSessionId: String(process.env.BUILD_ACCEPT_TARGET_SESSION_ID ?? '').trim(),
    nowMs: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`参数 ${arg} 缺少取值`);
      }
      return argv[++i];
    };
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--cindy-script') {
      opts.cindyScript = true;
    } else if (arg === '--state-dir') {
      opts.stateDir = nextVal();
    } else if (arg === '--target-session') {
      opts.targetSessionId = nextVal().trim();
    } else if (arg === '--now') {
      const raw = nextVal();
      const ms = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(ms)) throw new Error(`--now 不是合法时间：${raw}`);
      opts.nowMs = ms;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

if (isMain(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const mode = resolveBoardWriteMode({ dryRun: opts.dryRun, stateDir: opts.stateDir });
    // Say it up front, so the note is visible even if the run fails later (e.g. an expired gh login).
    if (mode.readOnlyReason) console.error(mode.readOnlyReason);
    if (opts.cindyScript) {
      const lines = createInterface({ input: process.stdin });
      const input = lines[Symbol.asyncIterator]();
      const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
      try {
        const first = await input.next();
        const start = JSON.parse(first.value || '{}');
        if (start?.type !== 'start') {
          throw new Error('缺少 cindy-script/1 start 帧');
        }
        const targetSessionId = opts.targetSessionId
          || String(start?.context?.targetSessionId ?? '').trim()
          || DEFAULT_BUILD_SESSION_ID;
        const result = await runBoardSync({
          syncOptions: {
            dryRun: mode.dryRun,
            stateDir: opts.stateDir,
            ...(opts.nowMs !== undefined ? { now: opts.nowMs } : {}),
          },
          stateDir: opts.stateDir,
          dryRun: mode.dryRun,
          now: opts.nowMs ?? Date.now(),
          targetSessionId,
          dispatch: (message, callId) => dispatchViaProtocol({
            targetSessionId,
            message,
            callId,
            input,
            write,
          }),
        });
        if (result.report) {
          if (mode.readOnlyReason) result.report.readOnlyReason = mode.readOnlyReason;
          console.error(JSON.stringify(result.report, null, 2));
        } else if (result.error) {
          console.error(result.error?.stack || result.error?.message || String(result.error));
        }
        if (result.alert?.sent) {
          console.error(`已向 BUILD 发送连续失败提醒（第 ${result.failureState?.consecutiveFailures ?? '?'} 轮）`);
        } else if (result.alert?.error) {
          console.error(`连续失败提醒未送达：${result.alert.error}`);
        }
        if (!result.ok) {
          process.exitCode = 1;
        } else {
          const resultText = (mode.readOnlyReason ? `${mode.readOnlyReason}；` : '') + formatCindyResultText(result.report);
          write({ protocol: 'cindy-script/1', type: 'complete', resultText });
        }
      } finally {
        lines.close();
      }
    } else {
      const targetSessionId = opts.targetSessionId || DEFAULT_BUILD_SESSION_ID;
      const result = await runBoardSync({
        syncOptions: {
          dryRun: mode.dryRun,
          stateDir: opts.stateDir,
          ...(opts.nowMs !== undefined ? { now: opts.nowMs } : {}),
        },
        stateDir: opts.stateDir,
        dryRun: mode.dryRun,
        now: opts.nowMs ?? Date.now(),
        targetSessionId,
        dispatch: null,
      });
      if (result.report) {
        if (mode.readOnlyReason) result.report.readOnlyReason = mode.readOnlyReason;
        console.log(JSON.stringify(result.report, null, 2));
      } else if (result.error) {
        console.error(result.error?.stack || result.error?.message || String(result.error));
      }
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error?.stack || error?.message || String(error));
    process.exitCode = 1;
  }
}
