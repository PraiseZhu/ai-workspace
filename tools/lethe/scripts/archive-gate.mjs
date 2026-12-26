#!/usr/bin/env node
// archive-gate.mjs — 扫地僧归档会话前的统一闸门（用户 2026-11-09 定）。
// 放行门槛依会话来源及可核实的收尾证据而定，详见 README。
// 「不是用户自己开的」= Orca worker、别的会话用 send_to_session 派出来的会话、盯梢自动化开的会话
// （登记文件里的 lead 字段，加上盯梢写下的已完成会话名单；2026-11-10 起这类会话按盯梢登记的 PR 号判断）。
// 2026-11-11 用户定：盯梢每轮换一个新会话，被同一 PR 更新会话取代的退役会话不会再收到消息，
// 不再要求「PR 已结束」；仍要满足停满 2 小时、非置顶、没在运行、非用户/伙伴开。同一 PR 至少保留最新一个会话。
// 任何一条读不到都按「不归档」处理：宁可留着，也不误归档。
//
// 用法：
//   node scripts/archive-gate.mjs filter < 候选行
//     过滤 ARCHIVE_SESSION|<id>|… / STALE_SESSION|<id>|… / WATCH_LEADS|<id>,<id> … 行，其余行原样输出；
//     被拦下的会话写到 stderr：ARCHIVE_GATE|跳过|<id>|<原因>。读不到会话库时候选行全部丢弃并以 1 退出。
//   node scripts/archive-gate.mjs check <会话 id>...   每个 id 输出一行判定，排查用。
//   node scripts/archive-gate.mjs list [--json [归档门槛的 base64url JSON]]   现场发现候选，不写 PR 缓存。
import { spawnSync } from 'node:child_process';
import { spawnCommandSync } from './lib/spawn-command.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { selectProfileMainDatabases } from './lib/cindy-profile.mjs';
import { inspectReadOnlySqliteMode, openReadOnlyNodeSqlite, sqliteReadOnlyLocation, verifyReadOnlySqliteSnapshot } from './lib/sqlite-readonly.mjs';
import { toSweeperPath } from './lib/sweeper-path.mjs';

const WATCH_IDLE_MIN = 120;
// 对账按需新建的一次性修复员会话（reconcile-tick.py 的 format_fixer_title）。出错停住时写不出【已收尾】，按空闲 2 小时归档（#367）。
const FIXER_TITLE_PREFIX = '修复员 · ';
const FIXER_IDLE_MIN = 120;
export const DEFAULT_ARCHIVE_POLICY = { scheduledQuietMinutes: 5, scheduledNotifiedMinutes: 30, dispatchedMinutes: 10, workerFallbackMinutes: 120 };
const archivePolicy = () => {
  try {
    return JSON.parse(readFileSync(new URL('../config/fleet-sweeper.config.json', import.meta.url), 'utf8')).archivePolicy ?? DEFAULT_ARCHIVE_POLICY;
  } catch (error) {
    if (error?.code === 'ENOENT') return DEFAULT_ARCHIVE_POLICY;
    throw error;
  }
};
// 已合并不会再变，缓存 24 小时；已关闭的 PR 可能被重新打开，不缓存；开着的缓存 10 分钟（只会让会话多留一会儿）。
const CACHE_TTL_MS = { MERGED: 24 * 3600 * 1000, OPEN: 10 * 60 * 1000 };
const CACHE_PATH = () => process.env.LETHE_GATE_CACHE || join(import.meta.dirname, '..', 'state', 'archive-gate-cache.json');
const LOCAL_ARCHIVE_LOG = 'local-archive-candidates.json';
const HOURLY_ARCHIVE_LOG = 'hourly-local-archive-candidates.json';
const ARCHIVE_LOG_AGE_MS = 86_400_000;
const ID_RE = /^[\w-]{1,80}$/;
const SLUG_RE = /^[\w.-]+\/[\w.-]+$/;
const APPROVE_EXEC_FIRST_LINE_RE = /^批准执行[ \t]+([\w.-]+\/[\w.-]+)#([1-9]\d*)$/;
const BUILD_LOGIN = 'praisebuild[bot]';
const APPROVE_EXEC_TRUSTED_LOGINS = new Set(['praisezhu', BUILD_LOGIN]);
const BUILD_VERDICT_FIRST_LINE_RE = /^\[BUILD\] 总 issue 验收 · 第 ([1-9]\d*) 次：(通过|不通过|待人工手测|待上线后核|免测关闭)$/;
const BUILD_VERDICT_MARKER_RE = /(?:^|\n)<!-- build-accept v1(?:\s+[^>\n]+)? -->$/;
const BUILD_WAIVE_FIRST_LINE_RE = /^免测关闭(?:$|（|\(|[：:\s])/;
const BUILD_WAIVE_MARKER_RE = /(?:^|\n)<!-- build-accept(?::waive)? v1(?:\s+[^>\n]+)? -->$/;
const APPROVE_EXEC_CHARTER_MARKER_RE = /(?:^|\n)<!-- approve-exec:charter v1\s+[\s\S]+? -->$/;
const APPROVE_EXEC_EVENT_MARKER_RE = /(?:^|\n)<!-- approve-exec:event v1 (\{[^\n]+\}) -->$/;
const MAX_ISSUE_COMMENT_PAGES = 50;
// 盯梢目录（与 watch-cleanup.mjs 的 WATCHER_HOMES 一致）；测试用 LETHE_WATCH_HOMES 指定，按系统 PATH 分隔符分隔。
const WATCH_HOMES = () => (process.env.LETHE_WATCH_HOMES
  ? process.env.LETHE_WATCH_HOMES.split(delimiter).filter(Boolean)
  : ['Project Mivo Canvas-Plugin/_ops/mivo-watcher', 'Project CINDY/_ops/cindy-watcher'].map((p) => join(homedir(), 'AI-Agent', 'Claude', 'projects', p)));

// helpers

// 国际版电脑上旧目录 Cindy 停写但留着换版前的会话，新目录 CindyGlobal 记着之后的；每个目录的主库都要查，
// 正在用的库排在前面。LETHE_CINDY_DB 可写一个或多个库（按系统 PATH 分隔符分隔）。
export function selectCindyDatabaseList() {
  if (process.env.LETHE_CINDY_DB) return process.env.LETHE_CINDY_DB.split(delimiter).filter(Boolean);
  const dbs = selectProfileMainDatabases().map((d) => d.db);
  if (!dbs.length) throw new Error('找不到 Cindy 会话库');
  return dbs;
}

export function selectCindyDatabase() {
  return selectCindyDatabaseList()[0];
}

function formatSqliteReadError(error) {
  if (error?.code === 'ENOENT') return 'database file not found';
  return String(error?.message || error).trim().slice(0, 120);
}

function sqlWithNodeSqlite(db, query, immutable) {
  let handle;
  try {
    handle = openReadOnlyNodeSqlite(db, { immutable, timeout: 3000 });
    return handle.prepare(query).all().map((row) => ({ ...row }));
  } catch (error) {
    throw new Error(`会话库读不到：${formatSqliteReadError(error)}`);
  } finally {
    try { handle?.close(); } catch { /* ignore close error on failed open/query */ }
  }
}

export function sql(db, query, { afterInspect } = {}) {
  let snapshot;
  try {
    snapshot = inspectReadOnlySqliteMode(db);
  } catch (error) {
    throw new Error(`会话库读不到：${formatSqliteReadError(error)}`);
  }
  if (typeof afterInspect === 'function') afterInspect(db, snapshot);
  const location = sqliteReadOnlyLocation(db, snapshot.immutable);
  const p = spawnSync('sqlite3', ['-readonly', '-json', location, query], { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  let rows;
  if (p.error?.code === 'ENOENT') {
    rows = sqlWithNodeSqlite(db, query, snapshot.immutable);
  } else {
    if (p.error || p.status !== 0) throw new Error(`会话库读不到：${String(p.stderr || p.error?.message || '').trim().slice(0, 120)}`);
    rows = p.stdout.trim() ? JSON.parse(p.stdout) : [];
  }
  try {
    verifyReadOnlySqliteSnapshot(db, snapshot);
  } catch (error) {
    throw new Error(`会话库读不到：${formatSqliteReadError(error)}`);
  }
  return rows;
}

/** 从一份盯梢登记里取出盯梢自己开的 lead 会话：当前 lead、退役 lead、前任 lead。异常事件、排除名单等别处出现的会话 id 不算。 */
export function toWatchLeadIds(record) {
  const ids = [record?.sessionId, record?.retiredSession?.sessionId, ...(Array.isArray(record?.predecessors) ? record.predecessors.map((p) => p?.sessionId) : [])];
  return ids.filter((id) => typeof id === 'string' && ID_RE.test(id));
}

/** git 远端地址 → GitHub 的 owner/repo；主机不是恰好 github.com 或认不出来时为 null。 */
export function toRepoSlug(url) {
  const m = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  const slug = m ? `${m[1]}/${m[2]}` : null;
  return slug && SLUG_RE.test(slug) ? slug : null;
}

function selectRepoSlug(home) {
  const p = spawnSync('git', ['-C', home, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10_000 });
  return p.error || p.status !== 0 ? null : toRepoSlug(p.stdout);
}

/**
 * 盯梢自动化开的会话 → 它负责的 PR，以及这条 PR 上它是否已被盯梢标记退役。只认盯梢自己的记录，不认候选行写了什么：
 * 每个 PR 的登记文件里的 lead 字段，加上盯梢写下的已完成会话名单（state/retired-sessions.json，一个任务一个会话，做完就记进去）。
 * 退役 = 出现在已完成名单里，或是登记里的 retiredSession / predecessors；登记里 sessionId 与 retiredSession 相同
 * 表示当前会话自己也被退役了（任务做完，等下一轮新会话）。
 * 仓库认不出来时照样记下这条 PR，但不带仓库，闸门判「PR 状态读不到」拦下，也不会被另一处的记录盖过去。
 * 登记文件或名单存在却读不出来时直接报错：盯梢记录不全就无法确定哪些会话归盯梢，宁可整轮不放行。
 */
export function selectWatchSessionInfo(homes = WATCH_HOMES()) {
  const sessions = new Map(); // id -> Map<prKey, {slug, number, retired}>
  const add = (id, slug, number, retired = false) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) return;
    if (!sessions.has(id)) sessions.set(id, new Map());
    if (!Number.isInteger(number)) return;
    const key = `${slug ?? '?'}#${number}`;
    const prev = sessions.get(id).get(key);
    sessions.get(id).set(key, { slug, number, retired: retired || prev?.retired === true });
  };
  const fail = (path, error) => new Error(`盯梢记录读不到：${path}（${String(error?.message ?? error).slice(0, 80)}）`);
  const readJson = (path) => {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw fail(path, error); }
  };
  // 只有「确实不存在」才当作没有记录；权限等其他读不到的情况一律报错。
  const present = (path) => {
    try { statSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw fail(path, error); }
  };
  for (const home of homes) {
    if (!present(home)) continue;
    const slug = selectRepoSlug(home);
    const dir = join(home, 'state', 'prs');
    let names = [];
    if (present(dir)) {
      try { names = readdirSync(dir).filter((name) => name.endsWith('.json')); } catch (error) { throw fail(dir, error); }
    }
    for (const name of names) {
      const record = readJson(join(dir, name));
      const current = record?.sessionId;
      add(current, slug, record?.number, record?.retiredSession?.sessionId === current);
      for (const id of toWatchLeadIds(record)) if (id !== current) add(id, slug, record?.number, true);
    }
    const listPath = join(home, 'state', 'retired-sessions.json');
    if (!present(listPath)) continue;
    const retired = readJson(listPath)?.sessions;
    if (!Array.isArray(retired)) throw new Error(`盯梢记录读不到：${listPath}（没有 sessions 列表）`);
    // 只认写了会话 id 的条目；只有标题、靠时间匹配的条目不认。
    for (const item of retired) add(item?.sessionId, slug, item?.number, true);
  }
  return { sessions };
}

/** 兼容旧调用：只要 id → PR 集合，不带退役标记。 */
export function selectWatchSessions(homes = WATCH_HOMES()) {
  const out = new Map();
  for (const [id, prs] of selectWatchSessionInfo(homes).sessions) {
    out.set(id, new Map([...prs].map(([key, { slug, number }]) => [key, { slug, number }])));
  }
  return out;
}

function readCache() {
  try { return JSON.parse(readFileSync(CACHE_PATH(), 'utf8')); } catch { return {}; }
}

function writeCache(cache) {
  const path = CACHE_PATH();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.partial`, JSON.stringify(cache));
    renameSync(`${path}.partial`, path);
  } catch { /* 缓存写不进只影响查询次数，不影响判定 */ }
}

// 查 PR 状态：MERGED / CLOSED / OPEN；查不到为 UNKNOWN。已结束的状态缓存一段时间，免得每 2 分钟重复查。
function prState(slug, number, cache, now) {
  const key = `${slug}#${number}`;
  const hit = cache[key];
  if (hit && now - hit.at < (CACHE_TTL_MS[hit.state] ?? 0)) return hit.state;
  const p = spawnCommandSync('gh', ['api', `repos/${slug}/pulls/${number}`], { encoding: 'utf8', timeout: 30_000 });
  if (p.error || p.status !== 0) return 'UNKNOWN';
  const state = readPullRequestState(p.stdout, number);
  if (CACHE_TTL_MS[state]) cache[key] = { state, at: now };
  return state;
}

function readPullRequestState(stdout, number) {
  let pr;
  try { pr = JSON.parse(stdout); } catch { return 'UNKNOWN'; }
  if (pr?.number !== number) return 'UNKNOWN';
  return pr.merged_at ? 'MERGED' : pr.state === 'closed' ? 'CLOSED' : pr.state === 'open' ? 'OPEN' : 'UNKNOWN';
}

/** 首条用户消息首行是「批准执行 <owner/repo#号>」时返回 { slug, number, ref }，否则返回 null。 */
export function parseApproveExecIssue(content) {
  if (typeof content !== 'string') return null;
  const firstLine = content.split(/\r?\n/, 1)[0].trim();
  const match = APPROVE_EXEC_FIRST_LINE_RE.exec(firstLine);
  if (!match) return null;
  const [, slug, rawNumber] = match;
  if (!SLUG_RE.test(slug) || slug.split('/').some((part) => part === '.' || part === '..')) return null;
  const number = Number(rawNumber);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { slug, number, ref: `${slug}#${number}` };
}

function isRunRestartComment(author, body) {
  if (!APPROVE_EXEC_TRUSTED_LOGINS.has(author)) return false;
  if (APPROVE_EXEC_CHARTER_MARKER_RE.test(body)) return true;
  const eventMatch = APPROVE_EXEC_EVENT_MARKER_RE.exec(body);
  if (!eventMatch) return false;
  try { return JSON.parse(eventMatch[1])?.type === 'dispatch'; } catch { return false; }
}

/**
 * 解析 issue 评论里 BUILD 的最新最终验收结论：
 * - FINAL：最新 BUILD 验收结论是「通过」「待上线后核」或「免测关闭」（且之后没有新章程/派发开始新一轮）
 * - PENDING：还没有 BUILD 最终结论，或最新结论是「不通过」「待人工手测」，或之后开始了新一轮
 * - UNKNOWN：评论列表格式无效（fail-closed）
 */
export function parseBuildFinalVerdict(comments) {
  if (!Array.isArray(comments)) return 'UNKNOWN';
  if (comments.some((comment) => !comment || typeof comment !== 'object')) return 'UNKNOWN';
  const ordered = comments.slice().sort((a, b) => (Number.isFinite(a.id) && Number.isFinite(b.id) ? a.id - b.id : 0));
  let verdict = 'PENDING';
  for (const comment of ordered) {
    const author = String(comment.user?.login ?? '').toLowerCase();
    const body = String(comment.body ?? '').replace(/\r\n?/g, '\n').trimEnd();
    if (!body) continue;
    if (isRunRestartComment(author, body)) {
      verdict = 'PENDING';
      continue;
    }
    if (author !== BUILD_LOGIN) continue;
    const firstLine = body.split('\n', 1)[0].trim();
    const match = BUILD_VERDICT_FIRST_LINE_RE.exec(firstLine);
    if (match && BUILD_VERDICT_MARKER_RE.test(body)) {
      verdict = ['通过', '待上线后核', '免测关闭'].includes(match[2]) ? 'FINAL' : 'PENDING';
      continue;
    }
    if (BUILD_WAIVE_FIRST_LINE_RE.test(firstLine) && BUILD_WAIVE_MARKER_RE.test(body)) {
      verdict = 'FINAL';
    }
  }
  return verdict;
}

function readIssueComments(slug, number) {
  const all = [];
  for (let page = 1; page <= MAX_ISSUE_COMMENT_PAGES; page += 1) {
    const p = spawnCommandSync('gh', ['api', `repos/${slug}/issues/${number}/comments?per_page=100&page=${page}`], { encoding: 'utf8', timeout: 30_000 });
    if (p.error || p.status !== 0) return null;
    let batch;
    try { batch = JSON.parse(p.stdout); } catch { return null; }
    if (!Array.isArray(batch)) return null;
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  return null;
}

// 查批准执行 issue 的状态与 BUILD 最终验收结论；仅缓存 PENDING 10 分钟，FINAL/UNKNOWN 不缓存（fail-closed）。
function approveExecIssueState(slug, number, cache, now) {
  const key = `approve-exec-issue:${slug.toLowerCase()}#${number}`;
  const hit = cache[key];
  if (hit && hit.verdict === 'PENDING' && (hit.state === 'OPEN' || hit.state === 'CLOSED') && now - hit.at < CACHE_TTL_MS.OPEN) {
    return { state: hit.state, verdict: 'PENDING' };
  }
  const p = spawnCommandSync('gh', ['api', `repos/${slug}/issues/${number}`], { encoding: 'utf8', timeout: 30_000 });
  if (p.error || p.status !== 0) return { state: 'UNKNOWN', verdict: 'UNKNOWN' };
  const state = readIssueState(p.stdout, number);
  if (state !== 'OPEN' && state !== 'CLOSED') return { state: 'UNKNOWN', verdict: 'UNKNOWN' };
  const comments = readIssueComments(slug, number);
  if (!comments) return { state, verdict: 'UNKNOWN' };
  const verdict = parseBuildFinalVerdict(comments);
  if (verdict === 'PENDING') cache[key] = { state, verdict, at: now };
  return { state, verdict };
}

function readIssueState(stdout, number) {
  let issue;
  try { issue = JSON.parse(stdout); } catch { return 'UNKNOWN'; }
  if (issue?.number !== number || issue.pull_request) return 'UNKNOWN';
  return issue.state === 'open' ? 'OPEN' : issue.state === 'closed' ? 'CLOSED' : 'UNKNOWN';
}

/** 会话还在跑：本轮开始晚于上轮结束，或记录了运行中的进程。 */
export const isRunning = (s) => Number(s.active_turn_pid) > 0
  || (s.active_turn_started_at != null && (s.last_turn_ended_at == null || Number(s.active_turn_started_at) > Number(s.last_turn_ended_at)));

/** 这个会话是谁开的：worker / dispatched / watch-lead 算别的会话或自动化开的；其余都算用户自己开的。 */
export function toSessionKind({ session, origin, watchLead }) {
  // 首条消息明确标着用户开的，任何名单都不能改判。
  if (origin === 'user') return 'user';
  if (session.orca_role === 'worker') return 'worker';
  if (origin === 'session') return 'dispatched';
  if (watchLead) return 'watch-lead';
  if (origin === 'scheduler') return 'scheduled';
  return 'user';
}

function idleSince(session, nowMs, endedAt) {
  const last = Math.max(...[session.last_activity_at, session.updated_at, session.last_turn_ended_at, endedAt]
    .filter((value) => value != null && value !== '').map(Number).filter(Number.isFinite));
  return Number.isFinite(last) ? (nowMs - last) / 60000 : 0;
}

// 只认最后一个非空行的独立标记。记录围栏状态，防止未闭合代码块的最后一行被认成标记。
export function hasCloseoutMarker(content) {
  if (typeof content !== 'string') return false;
  let fence = null;
  let lastIsMarker = false;
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    lastIsMarker = !fence && line === '【已收尾】';
    if (!delimiter) continue;
    const [, marker, suffix] = delimiter;
    if (!fence) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) fence = null;
  }
  return lastIsMarker;
}

/** 对账修复员：标题以「修复员 · 」开头、由别的会话或定时任务派出来的会话（用户自己开的、Orca worker、盯梢会话都不算）。 */
export function isReconcileFixer({ session, kind }) {
  return (kind === 'dispatched' || kind === 'scheduled') && typeof session?.title === 'string' && session.title.startsWith(FIXER_TITLE_PREFIX);
}

/**
 * 读一份会话库里这些会话的排队消息条数：没有排队记录为 0，排队快照读不懂或排队表认不出来为 null（按读不到处理）。
 * query 是对同一份库的只读查询函数。
 */
export function readQueuedMessages(query, ids) {
  ids = ids.filter((id) => ID_RE.test(id));
  const counts = new Map();
  if (!ids.length) return counts;
  const columns = new Set(query('PRAGMA table_info(agent_input_queue_snapshots)').map((row) => row.name));
  if (!columns.has('session_id') || !columns.has('payload')) {
    for (const id of ids) counts.set(id, null);
    return counts;
  }
  for (const id of ids) counts.set(id, 0);
  const list = ids.map((id) => `'${id}'`).join(',');
  for (const row of query(`SELECT session_id, payload FROM agent_input_queue_snapshots WHERE session_id IN (${list})`)) {
    let payload;
    try { payload = JSON.parse(row.payload); } catch { payload = undefined; }
    counts.set(row.session_id, Array.isArray(payload) ? payload.length : null);
  }
  return counts;
}

/** 检查本地工作树是否有未提交改动；路径在本机不存在视为干净，读取失败或 git 出错按脏处理（fail-closed）。 */
export function isLocalWorktreeDirty(worktreePath, { spawn = spawnSync } = {}) {
  if (typeof worktreePath !== 'string' || !worktreePath.trim()) return false;
  if (!existsSync(worktreePath)) return false;
  const p = spawn('git', ['--no-optional-locks', '-C', worktreePath, 'status', '--porcelain'], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (p.error || p.status !== 0) return true;
  return Boolean(p.stdout && p.stdout.trim());
}

/**
 * 归档判定（纯函数）。缺失的保护证据或 PR 状态按保留处理。
 * queuedMessages 只在本机闸门读过排队表时传：数字为排队条数，null 为读不到；不传时对账修复员沿用原来的派发会话条件。
 */
export function toGateDecision({ session, kind, prStates, botLinked = false, scheduleBound, workerBusy = false,
  superseded = false, scheduledRun, closeout = false, lead, approveExecIssue, queuedMessages,
  userTakenOver = false, pendingInteraction = false, pendingUserTurn = false, lastTurnErrored = false, worktreeDirty = false,
  policy, nowMs = Date.now() }) {
  if (!session) return { archive: false, reason: '会话不存在' };
  if (session.status !== 'active') return { archive: false, reason: '已不是活动会话' };
  if (session.pinned_at != null) return { archive: false, reason: '置顶会话由用户自己归档' };
  if (kind === 'user') return { archive: false, reason: '用户自己开的会话由用户自己归档' };
  if (session.source === 'bot' || botLinked) return { archive: false, reason: '伙伴会话归宿主管理' };
  if (scheduleBound !== false) return { archive: false, reason: '定时任务绑定情况不可确认为无绑定' };
  if (isRunning(session) || workerBusy) return { archive: false, reason: '正在运行' };
  if (userTakenOver) return { archive: false, reason: '用户已亲自发言接管，由用户自己归档' };
  if (queuedMessages !== undefined && queuedMessages !== 0) {
    return { archive: false, reason: Number.isSafeInteger(queuedMessages) && queuedMessages > 0 ? `还有 ${queuedMessages} 条排队消息` : '排队消息读不到' };
  }
  if (pendingInteraction) return { archive: false, reason: '等待用户回答或审批' };
  const fixer = isReconcileFixer({ session, kind }) && queuedMessages !== undefined;
  if (!fixer && kind !== 'scheduled' && pendingUserTurn) return { archive: false, reason: '最新输入尚未完成回复' };
  if (!fixer && kind !== 'scheduled' && lastTurnErrored) return { archive: false, reason: '最近一轮异常中断待排查' };
  const limits = Object.fromEntries(Object.entries(DEFAULT_ARCHIVE_POLICY).map(([name, minimum]) => [
    name, Number.isSafeInteger(policy?.[name]) ? Math.max(minimum, policy[name]) : minimum,
  ]));
  if (kind === 'scheduled' && !fixer && (!Number.isFinite(scheduledRun?.finishedAt) || scheduledRun?.userContinued)) {
    return { archive: false, reason: '定时任务结束时间不可核实或用户已接续' };
  }
  const idleMin = idleSince(session, nowMs, fixer ? undefined : scheduledRun?.finishedAt);
  const threshold = fixer ? FIXER_IDLE_MIN : kind === 'scheduled'
    ? (scheduledRun.notified === false ? limits.scheduledQuietMinutes : limits.scheduledNotifiedMinutes)
    : kind === 'watch-lead' || superseded ? WATCH_IDLE_MIN : limits.dispatchedMinutes;
  if (idleMin < threshold) return { archive: false, reason: `才停了 ${Math.floor(idleMin)} 分钟，不到 ${threshold === WATCH_IDLE_MIN ? '2 小时' : `${threshold} 分钟`}` };
  if (approveExecIssue && !fixer) {
    const label = approveExecIssue.ref || `${approveExecIssue.slug ?? '?'}#${approveExecIssue.number ?? '?'}`;
    if (approveExecIssue.state !== 'OPEN' && approveExecIssue.state !== 'CLOSED') {
      return { archive: false, reason: `批准执行的 issue 状态读不到：${label}` };
    }
    if (approveExecIssue.verdict !== 'FINAL') {
      if (approveExecIssue.verdict === 'PENDING') {
        if (approveExecIssue.state === 'OPEN') return { archive: false, reason: `批准执行的 issue 还开着：${label}` };
        return { archive: false, reason: `批准执行的 issue 还没有 BUILD 最终验收结论：${label}` };
      }
      return { archive: false, reason: `批准执行的 issue 验收结论读不到：${label}` };
    }
  }
  // 盯梢已被更新的会话取代的退役会话不会再收到消息，不用等 PR 结束；上面几条保护仍然生效。
  if (superseded) return { archive: true, reason: '盯梢已退役且被新会话取代' };
  const unknown = prStates.filter((p) => !['MERGED', 'CLOSED', 'OPEN'].includes(p.state));
  if (unknown.length) return { archive: false, reason: `PR 状态读不到：${unknown.map((p) => `#${p.number}`).join('、')}` };
  const open = prStates.filter((p) => p.state === 'OPEN');
  if (open.length) return { archive: false, reason: `PR 还开着：${open.map((p) => `#${p.number}`).join('、')}` };
  // 修复员是一次性的：不看【已收尾】，也不看它要处理的 issue 是否关闭，空闲满 2 小时即归档。
  if (fixer) return { archive: true, reason: '对账修复员空闲满 2 小时' };
  if (kind === 'scheduled') return { archive: true, reason: '定时任务本轮已结束' };
  if (prStates.length) {
    if (!closeout && worktreeDirty) return { archive: false, reason: '会话工作树仍有未提交改动' };
    return { archive: true, reason: `PR 已结束：${prStates.map((p) => `#${p.number}`).join('、')}` };
  }
  if (kind === 'dispatched' && closeout) return { archive: true, reason: '派发会话已标记收尾' };
  if (kind === 'worker' && closeout) return { archive: true, reason: 'Orca worker 已标记收尾' };
  if (kind === 'worker' && lead && !isRunning(lead)) {
    if (lead.status === 'archived') return { archive: true, reason: 'Orca lead 已归档' };
    if (lead.status === 'active' && idleMin >= limits.workerFallbackMinutes
        && idleSince(lead, nowMs) >= limits.workerFallbackMinutes) {
      return { archive: true, reason: 'Orca lead 与 worker 均已达到无 PR 空闲门槛' };
    }
  }
  return { archive: false, reason: '查不到这个会话的 PR 或收尾证据' };
}

// gate

export function judgeSessions(ids, { watchInfo, watchSessions: watchPrsOverride, nowMs = Date.now(), policy = archivePolicy(), fresh = false, deferPrs = false, isWorktreeDirty = isLocalWorktreeDirty } = {}) {
  const info = watchInfo ?? (watchPrsOverride ? { sessions: watchPrsOverride } : selectWatchSessionInfo());
  const watchSessions = info.sessions;
  const valid = [...new Set(ids)].filter((id) => ID_RE.test(id));
  const decisions = new Map(ids.filter((id) => !ID_RE.test(id)).map((id) => [id, { archive: false, reason: '会话 id 格式不对' }]));
  if (!valid.length) return decisions;
  const dbs = selectCindyDatabaseList();
  // 同一个会话在几个库里都有时，以排在前面（正在用）的库为准。
  const allOf = (query) => dbs.flatMap((db) => sql(db, query));
  // 盯梢名单里的会话也要读：判断某个退役会话是否已被同 PR 的更新会话取代，需要它们的创建时间。
  const watchIds = [...watchSessions.keys()].filter((id) => ID_RE.test(id));
  const list = [...new Set([...valid, ...watchIds])].map((id) => `'${id}'`).join(',');
  const validList = valid.map((id) => `'${id}'`).join(',');
  const workers = new Map();
  for (const db of dbs) {
    const wCols = new Set(sql(db, 'PRAGMA table_info(orca_workers)').map((r) => r.name));
    if (!wCols.has('session_id')) continue;
    const tCols = new Set(sql(db, 'PRAGMA table_info(orca_teams)').map((r) => r.name));
    const statusExpr = wCols.has('status') ? 'w.status' : 'NULL AS status';
    const teamIdExpr = wCols.has('team_id') ? 'w.team_id' : 'NULL AS team_id';
    const hasTeamJoin = wCols.has('team_id') && tCols.has('id');
    const leadExpr = hasTeamJoin && tCols.has('lead_session_id') ? 't.lead_session_id' : 'NULL AS lead_session_id';
    const teamStatusExpr = hasTeamJoin && tCols.has('status') ? 't.status AS team_status' : 'NULL AS team_status';
    const joinClause = hasTeamJoin ? ' LEFT JOIN orca_teams t ON t.id = w.team_id' : '';
    const rows = sql(db, `SELECT w.session_id, ${statusExpr}, ${teamIdExpr}, ${leadExpr}, ${teamStatusExpr} FROM orca_workers w${joinClause} WHERE w.session_id IN (${list})`);
    for (const r of rows) if (!workers.has(r.session_id)) workers.set(r.session_id, r);
  }
  const leads = [...new Set([...workers.values()].map((w) => w.lead_session_id).filter((id) => ID_RE.test(id ?? '')))];
  const sessionIds = [...new Set([...valid, ...watchIds, ...leads])].map((id) => `'${id}'`).join(',');
  const sessions = new Map();
  for (const db of dbs) {
    const sCols = new Set(sql(db, 'PRAGMA table_info(sessions)').map((r) => r.name));
    const worktreeExpr = sCols.has('worktree_path') ? 'worktree_path' : 'NULL AS worktree_path';
    const rows = sql(db, `SELECT id, status, source, orca_role, pinned_at, active_turn_started_at, active_turn_pid, last_turn_ended_at, last_activity_at, updated_at, created_at, title, ${worktreeExpr} FROM sessions WHERE id IN (${sessionIds})`);
    for (const r of rows) if (!sessions.has(r.id)) sessions.set(r.id, r);
  }
  const firstMessages = new Map();
  for (const db of dbs) {
    const cols = new Set(sql(db, 'PRAGMA table_info(messages)').map((row) => row.name));
    const metaCol = cols.has('agent_meta') ? 'agent_meta' : 'NULL AS agent_meta';
    const contentCol = cols.has('content') ? 'content' : 'NULL AS content';
    const rewind = cols.has('rewind_at') ? ' AND rewind_at IS NULL' : '';
    const rows = sql(db, `WITH first AS (SELECT session_id, ${metaCol}, ${contentCol}, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at, rowid) rn FROM messages WHERE role = 'user'${rewind} AND session_id IN (${list}))
      SELECT session_id, CASE WHEN json_valid(agent_meta) THEN json_extract(agent_meta, '$.origin.kind') END AS kind, content FROM first WHERE rn = 1`);
    for (const r of rows) if (!firstMessages.has(r.session_id)) firstMessages.set(r.session_id, r);
  }
  const origins = new Map([...firstMessages.values()].map((r) => [r.session_id, r.kind]));
  const linked = new Set(allOf(`SELECT session_id FROM bot_session_links WHERE session_id IN (${list})`).map((r) => r.session_id));
  const activity = new Map();
  const bound = new Set();
  for (const db of dbs) {
    const query = (statement) => sql(db, statement);
    for (const id of readScheduleBindings(query, valid)) bound.add(id);
    for (const { id } of query(`SELECT id FROM sessions WHERE id IN (${validList})`)) {
      if (activity.has(id)) continue;
      const origin = origins.get(id);
      const worker = sessions.get(id)?.orca_role === 'worker';
      activity.set(id, readArchiveActivity(query, id, origin, { worker }));
    }
  }
  // 所有候选会话都要看排队消息：以会话所在的第一份库为准；那份库的排队表认不出来就记为读不到。
  const queued = new Map();
  const presentIds = valid.filter((id) => sessions.has(id));
  for (const db of dbs) {
    const pending = presentIds.filter((id) => !queued.has(id));
    if (!pending.length) break;
    const here = sql(db, `SELECT id FROM sessions WHERE id IN (${pending.map((id) => `'${id}'`).join(',')})`).map((row) => row.id);
    if (here.length) for (const [id, count] of readQueuedMessages((statement) => sql(db, statement), here)) queued.set(id, count);
  }
  for (const id of presentIds) if (!queued.has(id)) queued.set(id, null);
  const refIds = [...valid, ...leads].map((id) => `'${id}'`).join(',');
  const refs = new Map();
  for (const r of allOf(`SELECT session_id, owner, repo, pr_number FROM session_pr_refs WHERE removed_at IS NULL AND session_id IN (${refIds})`)) {
    const slug = `${r.owner}/${r.repo}`;
    if (!refs.has(r.session_id)) refs.set(r.session_id, new Map());
    const validRef = SLUG_RE.test(slug) && Number.isInteger(r.pr_number) && r.pr_number > 0;
    refs.get(r.session_id).set(`${slug}#${r.pr_number}`, { slug: validRef ? slug : null, number: validRef ? r.pr_number : '?' });
  }
  // The hourly check starts with no saved PR state and never writes a cache on the target device.
  const cache = fresh || deferPrs ? {} : readCache();
  const liveStates = new Map();
  const liveIssueStates = new Map();
  // 每个 PR 上最新的活动盯梢会话（按创建时间）；比它旧的退役会话才算「已被取代」，同一 PR 至少留最新一个。
  const createdOf = (id) => {
    const s = sessions.get(id);
    const at = Number(s?.created_at);
    return s?.status === 'active' && Number.isFinite(at) ? at : null;
  };
  const newestAt = new Map();
  for (const [wid, prs] of watchSessions) {
    const at = createdOf(wid);
    if (at == null) continue;
    for (const key of prs.keys()) if (newestAt.get(key) == null || at > newestAt.get(key)) newestAt.set(key, at);
  }
  const isSuperseded = (id) => {
    const prs = watchSessions.get(id);
    const at = createdOf(id);
    if (!prs || !prs.size || at == null) return false;
    for (const [key, meta] of prs) {
      if (meta?.retired !== true) return false; // 这条 PR 上它还是当前会话
      if (!(Number(newestAt.get(key)) > at)) return false; // 它自己就是该 PR 最新的活动会话
    }
    return true;
  };
  for (const id of valid) {
    const session = sessions.get(id);
    const worker = workers.get(id);
    const lead = worker?.lead_session_id ? sessions.get(worker.lead_session_id) : undefined;
    const isOrcaActiveTeam = Boolean(session?.orca_role === 'worker' && worker?.team_status === 'active');
    const isOrcaOrphan = Boolean(
      isOrcaActiveTeam
      && (!lead || lead.status === 'archived' || lead.status === 'deleted'),
    );
    const isOrcaNeedsLeadArchive = Boolean(
      isOrcaActiveTeam
      && lead
      && lead.status !== 'archived'
      && lead.status !== 'deleted',
    );
    const orphanMeta = isOrcaOrphan
      ? { orcaOrphan: true, teamId: worker.team_id ?? null, leadSessionId: worker.lead_session_id ?? null }
      : {};
    if (isOrcaOrphan) {
      decisions.set(id, {
        archive: false,
        reason: 'Orca 活跃团队孤儿 worker（lead 已归档或缺失）',
        ...orphanMeta,
        title: session?.title,
      });
      continue;
    }
    if (isOrcaNeedsLeadArchive) {
      decisions.set(id, {
        archive: false,
        reason: 'Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
        orcaNeedsLeadArchive: true,
        teamId: worker.team_id ?? null,
        leadSessionId: worker.lead_session_id ?? null,
        title: session?.title,
      });
      continue;
    }
    const kind = session ? toSessionKind({ session, origin: origins.get(id), watchLead: watchSessions.has(id) }) : 'user';
    const superseded = isSuperseded(id);
    // 盯梢开的会话按盯梢登记的 PR 判断（会话就是为这个 PR 开的），聊天里顺带提到的其他 PR 不算；
    // worker 自己没记 PR 时，按派它的 lead 记下的 PR 判断。
    const own = watchSessions.get(id) ?? refs.get(id) ?? (worker?.lead_session_id ? (watchSessions.get(worker.lead_session_id) ?? refs.get(worker.lead_session_id)) : undefined);
    // 已被取代的退役会话不看 PR 状态，也就不必去查 GitHub。
    const prRefs = kind === 'user' || !session || superseded ? [] : [...(own?.values() ?? [])];
    const issueRef = kind === 'user' || !session || isReconcileFixer({ session, kind }) ? null : parseApproveExecIssue(firstMessages.get(id)?.content);
    const act = activity.get(id);
    const input = { session, kind, botLinked: linked.has(id), scheduleBound: bound.has(id),
      workerBusy: worker?.status === 'running', lead, superseded, ...act, worktreeDirty: false,
      ...(queued.has(id) && { queuedMessages: queued.get(id) }), policy, nowMs };
    const optimisticArgs = {
      approveExecIssue: issueRef ? { ...issueRef, state: 'CLOSED', verdict: 'FINAL' } : null,
      prStates: prRefs.map(p => ({ number: p.number, state: p.slug ? 'MERGED' : 'UNKNOWN' })),
    };
    // Check cheap local protections before invoking git or doing any network work. An invalid reference stays unknown.
    let eligible = toGateDecision({ ...input, ...optimisticArgs });
    if (!eligible.archive) {
      decisions.set(id, { ...eligible, ...orphanMeta, title: session?.title });
      continue;
    }
    if (prRefs.length > 0 && !act?.closeout && session?.worktree_path) {
      input.worktreeDirty = isWorktreeDirty(session.worktree_path);
      eligible = toGateDecision({ ...input, ...optimisticArgs });
      if (!eligible.archive) {
        decisions.set(id, { ...eligible, ...orphanMeta, title: session?.title });
        continue;
      }
    }
    let approveExecIssue = null;
    if (issueRef) {
      const key = `${issueRef.slug.toLowerCase()}#${issueRef.number}`;
      if (!liveIssueStates.has(key)) liveIssueStates.set(key, approveExecIssueState(issueRef.slug, issueRef.number, cache, nowMs));
      approveExecIssue = { ...issueRef, ...liveIssueStates.get(key) };
      if (approveExecIssue.verdict !== 'FINAL' || (approveExecIssue.state !== 'OPEN' && approveExecIssue.state !== 'CLOSED')) {
        const decision = toGateDecision({
          ...input,
          approveExecIssue,
          prStates: prRefs.map(p => ({ number: p.number, state: p.slug ? 'MERGED' : 'UNKNOWN' })),
        });
        decisions.set(id, { ...decision, ...orphanMeta, title: session?.title });
        continue;
      }
    }
    if (!prRefs.length || deferPrs) {
      decisions.set(id, { ...eligible, ...orphanMeta, title: session?.title,
        ...(deferPrs && prRefs.length && { pendingPrs: prRefs.map(({ slug, number }) => ({ slug, number })) }) });
      continue;
    }
    const prStates = prRefs.map(({ slug, number }) => {
      const key = `${slug.toLowerCase()}#${number}`;
      if (!liveStates.has(key)) liveStates.set(key, prState(slug, number, cache, nowMs));
      return { number, state: liveStates.get(key) };
    });
    const decision = toGateDecision({ ...input, approveExecIssue, prStates });
    decisions.set(id, { ...decision, ...orphanMeta, title: session?.title });
  }
  if (!fresh && !deferPrs) writeCache(cache);
  return decisions;
}

export function readScheduleBindings(query, ids) {
  ids = ids.filter((id) => ID_RE.test(id));
  if (!ids.length) return [];
  const columns = new Set(query('PRAGMA table_info(schedules)').map((row) => row.name));
  const required = ['id', 'target_session_id', 'skip_log_session_id', 'persistent_session'];
  if (!required.every((field) => columns.has(field))) throw new Error('定时任务绑定表或字段读不到');
  const hasStatus = columns.has('status');
  // 已过期的定时不再挡归档；运行中、暂停、空值与未知状态仍算绑定；缺 status 字段时照旧按绑定处理。
  const statusFilter = hasStatus ? " AND COALESCE(LOWER(TRIM(status)), '') != 'expired'" : '';
  const joinStatusFilter = hasStatus ? " AND COALESCE(LOWER(TRIM(s.status)), '') != 'expired'" : '';
  const list = ids.map((id) => `'${id}'`).join(',');
  const result = [];
  for (const field of ['target_session_id', 'skip_log_session_id']) {
    result.push(...query(`SELECT ${field} AS id FROM schedules WHERE ${field} IN (${list})${statusFilter}`).map((row) => row.id));
  }
  result.push(...query(`SELECT DISTINCT r.session_id AS id FROM schedule_runs r JOIN schedules s ON s.id = r.schedule_id
    WHERE s.persistent_session = 1 AND r.session_id IN (${list})${joinStatusFilter}`).map((row) => row.id));
  return result;
}

export function readArchiveActivity(query, id, origin, { worker = false } = {}) {
  if (!ID_RE.test(id)) return {};
  const messages = new Set(query('PRAGMA table_info(messages)').map((row) => row.name));
  const rewind = messages.has('rewind_at') ? ' AND rewind_at IS NULL' : '';
  const result = {};
  if (messages.has('role') && messages.has('created_at')) {
    const metaExpr = messages.has('agent_meta') ? 'agent_meta' : 'NULL';
    const [humanFollowup] = query(`WITH ordered_users AS (
      SELECT ${metaExpr} AS agent_meta, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS rn
      FROM messages
      WHERE session_id = '${id}' AND role = 'user'${rewind}
    )
    SELECT 1 AS hit FROM ordered_users
    WHERE rn > 1 AND (
      CASE WHEN agent_meta IS NULL OR NOT json_valid(agent_meta) THEN 1
        ELSE COALESCE(json_extract(agent_meta, '$.origin.kind'), 'user') = 'user' END
    )
    LIMIT 1`);
    result.userTakenOver = Boolean(humanFollowup);
    const [latestInteraction] = query(`SELECT role FROM messages WHERE session_id = '${id}'
      AND role IN ('ask_user', 'plan_review', 'user', 'assistant')${rewind}
      ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    result.pendingInteraction = latestInteraction?.role === 'ask_user' || latestInteraction?.role === 'plan_review';

    const contentExpr = messages.has('content') ? "CASE WHEN role = 'assistant' THEN content END AS content" : 'NULL AS content';
    const [last, previous] = query(`SELECT role, ${contentExpr}, created_at FROM messages WHERE session_id = '${id}'
      AND role IN ('user', 'assistant')${rewind} ORDER BY created_at DESC, rowid DESC LIMIT 2`);
    result.pendingUserTurn = last?.role === 'user';
    if ((origin === 'session' || (worker && origin !== 'user')) && messages.has('content')) {
      result.closeout = last?.role === 'assistant'
        && !(previous?.role === 'user' && previous.created_at === last.created_at)
        && hasCloseoutMarker(last.content);
    }

    const [lastError] = query(`SELECT created_at FROM messages WHERE session_id = '${id}'
      AND role = 'error'${rewind} ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    const [lastAssistant] = query(`SELECT created_at FROM messages WHERE session_id = '${id}'
      AND role = 'assistant'${rewind} ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    result.lastTurnErrored = Boolean(lastError && (!lastAssistant || lastError.created_at >= lastAssistant.created_at));
  }
  if (origin === 'scheduler' && query('PRAGMA table_info(schedule_runs)').length) {
    const [run, prior] = query(`SELECT id, fired_at, finished_at, status FROM schedule_runs WHERE session_id = '${id}' ORDER BY fired_at DESC LIMIT 2`);
    if (run && !prior && ['success', 'failed', 'aborted', 'interrupted', 'skipped'].includes(run.status) &&
        Number.isFinite(run.fired_at) && Number.isFinite(run.finished_at) && run.finished_at >= run.fired_at) {
      const extra = query(`SELECT COUNT(*) AS count FROM messages WHERE session_id = '${id}' AND role = 'user'${rewind}`)[0];
      // Cindy 在内存里记录本轮的静默决定。只有同一轮留下成功回执且未请求提醒时，才按静默处理。
      let notified = run.status === 'skipped' ? false : undefined;
      if (run.status === 'success' && ID_RE.test(run.id) && messages.has('content')) {
        const toolRows = query(`SELECT role, content FROM messages WHERE session_id = '${id}'
          AND created_at BETWEEN ${run.fired_at} AND ${run.finished_at}${rewind}
          AND ((role = 'tool_use' AND content LIKE '%schedule_notify_current_run%')
            OR (role = 'tool_result' AND CASE WHEN json_valid(content) THEN json_extract(content, '$.data.silenced') = 1 ELSE 0 END))`);
        if (toolRows.some((row) => row.role === 'tool_use')) notified = true;
        else if (toolRows.some((row) => {
          try {
            const parsed = JSON.parse(row.content);
            return parsed?.ok === true && parsed.data?.silenced === true && parsed.data.runId === run.id;
          } catch { return false; }
        })) notified = false;
      }
      result.scheduledRun = { finishedAt: run.finished_at, notified, userContinued: extra.count !== 1 };
    }
  }
  return result;
}

const STALE_USER_IDLE_DAYS = 7;

function discoverStaleUserSessions(db, { nowMs = Date.now(), idleDaysThreshold = STALE_USER_IDLE_DAYS } = {}) {
  const sessionCols = new Set(sql(db, 'PRAGMA table_info(sessions)').map((r) => r.name));
  const msgCols = new Set(sql(db, 'PRAGMA table_info(messages)').map((r) => r.name));
  if (!sessionCols.has('id') || !msgCols.has('session_id') || !msgCols.has('agent_meta')) {
    return { count: 0, sample: [] };
  }
  const hasBotLinks = sql(db, 'PRAGMA table_info(bot_session_links)').some((r) => r.name === 'session_id');
  const botFilter = hasBotLinks ? ' AND NOT EXISTS (SELECT 1 FROM bot_session_links b WHERE b.session_id = s.id)' : '';
  const sourceFilter = sessionCols.has('source') ? " AND (s.source IS NULL OR s.source != 'bot')" : '';
  const pinnedFilter = sessionCols.has('pinned_at') ? ' AND s.pinned_at IS NULL' : '';
  const workerFilter = sessionCols.has('orca_role') ? " AND (s.orca_role IS NULL OR s.orca_role != 'worker')" : '';
  const rewindFilter = msgCols.has('rewind_at') ? ' AND rewind_at IS NULL' : '';
  const pickCol = (col) => (sessionCols.has(col) ? `s.${col}` : `NULL AS ${col}`);
  const rows = sql(db, `
    WITH first_user AS (
      SELECT session_id, agent_meta,
        ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at, rowid) AS rn
      FROM messages
      WHERE role = 'user'${rewindFilter}
    )
    SELECT s.id, ${pickCol('title')}, ${pickCol('active_turn_started_at')}, ${pickCol('active_turn_pid')},
      ${pickCol('last_turn_ended_at')}, ${pickCol('last_activity_at')}, ${pickCol('updated_at')}
    FROM sessions s
    JOIN first_user fu ON fu.session_id = s.id AND fu.rn = 1
    WHERE s.status = 'active'${pinnedFilter}${sourceFilter}${workerFilter}${botFilter}
      AND (fu.agent_meta IS NULL OR CASE WHEN json_valid(fu.agent_meta)
        THEN COALESCE(json_extract(fu.agent_meta, '$.origin.kind'), 'user') = 'user' ELSE 0 END)
  `);
  const candidateIds = rows.map((row) => row.id);
  const scheduleBound = new Set();
  if (candidateIds.length) {
    const schedCols = new Set(sql(db, 'PRAGMA table_info(schedules)').map((r) => r.name));
    const runCols = new Set(sql(db, 'PRAGMA table_info(schedule_runs)').map((r) => r.name));
    const hasSchedules = ['id', 'target_session_id', 'skip_log_session_id', 'persistent_session'].every((c) => schedCols.has(c));
    const hasRuns = ['session_id', 'schedule_id'].every((c) => runCols.has(c));
    if (hasSchedules && hasRuns) {
      for (const id of readScheduleBindings((statement) => sql(db, statement), candidateIds)) scheduleBound.add(id);
    }
  }
  const minIdleMin = idleDaysThreshold * 24 * 60;
  const stale = [];
  for (const row of rows) {
    if (scheduleBound.has(row.id)) continue;
    if (isRunning(row)) continue;
    const idleMin = idleSince(row, nowMs);
    if (idleMin < minIdleMin) continue;
    stale.push({
      id: row.id,
      title: String(row.title || '').slice(0, 80),
      idleDays: Math.floor(idleMin / (24 * 60)),
    });
  }
  stale.sort((a, b) => b.idleDays - a.idleDays || a.id.localeCompare(b.id));
  return { count: stale.length, sample: stale.slice(0, 5) };
}

function discoverArchives({ nowMs = Date.now(), policy, fresh = false, deferPrs = false } = {}) {
  const activeDb = selectCindyDatabase();
  const ids = sql(activeDb, `SELECT s.id FROM sessions s
    WHERE s.status = 'active' AND s.pinned_at IS NULL AND (s.orca_role = 'worker' OR EXISTS (
      SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role = 'user' AND json_valid(m.agent_meta)
      AND json_extract(m.agent_meta, '$.origin.kind') IN ('session', 'scheduler')
    ))`).map((row) => row.id);
  const lines = [];
  const pending = [];
  const orcaOrphans = [];
  const orcaNeedsLeadArchive = [];
  for (const [id, decision] of judgeSessions(ids, { nowMs, policy, fresh, deferPrs })) {
    if (decision.orcaOrphan) {
      orcaOrphans.push({
        id,
        title: decision.title || '',
        teamId: decision.teamId ?? null,
        leadSessionId: decision.leadSessionId ?? null,
        reason: decision.reason || 'Orca 活跃团队孤儿 worker（lead 已归档或缺失）',
      });
      continue;
    }
    if (decision.orcaNeedsLeadArchive) {
      orcaNeedsLeadArchive.push({
        id,
        title: decision.title || '',
        teamId: decision.teamId ?? null,
        leadSessionId: decision.leadSessionId ?? null,
        reason: decision.reason || 'Orca 活跃团队 worker（需 Lead 用 archive_worker 归档）',
      });
      continue;
    }
    if (!decision.archive) continue;
    const line = ['ARCHIVE_SESSION', id, decision.title || '', decision.reason]
      .map((field) => field.replace(/[|\r\n]/g, ' ')).join('|');
    if (decision.pendingPrs) pending.push({ line, refs: decision.pendingPrs });
    else lines.push(line);
  }
  const staleUserSessions = discoverStaleUserSessions(activeDb, { nowMs });
  return { lines, pending, orcaOrphans, orcaNeedsLeadArchive, staleUserSessions };
}

export function listLocalArchives(options) {
  return discoverArchives(options).lines;
}

export function listArchiveEvidence(options) {
  return { version: 2, ...discoverArchives({ ...options, deferPrs: true }) };
}

function readArchiveLog(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export function recordLocalArchiveCandidates(stateDir, lines, nowMs = Date.now(), { retryMs = 0, hourly = false } = {}) {
  // The two schedulers write separate journals so overlapping runs cannot overwrite each other.
  const file = join(stateDir, hourly ? HOURLY_ARCHIVE_LOG : LOCAL_ARCHIVE_LOG);
  const recent = new Map();
  for (const [id, value] of Object.entries(readArchiveLog(file))) {
    const entry = typeof value === 'number' ? { first: value, last: value } : value;
    if (ID_RE.test(id) && Number.isFinite(entry?.first) && Number.isFinite(entry?.last)
        && nowMs - entry.last < ARCHIVE_LOG_AGE_MS) recent.set(id, entry);
  }
  const emitted = new Map();
  for (const line of lines) {
    const [, id] = line.split('|');
    if (!ID_RE.test(id) || emitted.has(id)) continue;
    const prior = recent.get(id);
    if (prior && nowMs - prior.last < retryMs) continue;
    recent.set(id, { first: prior?.first ?? nowMs, last: nowMs });
    emitted.set(id, line);
  }
  if (!emitted.size) return [];
  mkdirSync(stateDir, { recursive: true });
  const temp = `${file}.${randomUUID()}.partial`;
  try {
    writeFileSync(temp, JSON.stringify(Object.fromEntries(recent)), { mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
  return [...emitted.values()];
}

/** 只有前置检查列过且宿主已记为归档的会话才进入本轮观察结果。 */
export function readObservedLocalArchives(stateDir, sinceMs, nowMs) {
  const log = new Map();
  for (const name of [LOCAL_ARCHIVE_LOG, HOURLY_ARCHIVE_LOG]) {
    for (const [id, value] of Object.entries(readArchiveLog(join(stateDir, name)))) {
      const first = typeof value === 'number' ? value : value?.first;
      const last = typeof value === 'number' ? value : value?.last;
      if (!ID_RE.test(id) || !Number.isFinite(first) || !Number.isFinite(last) || nowMs - last >= ARCHIVE_LOG_AGE_MS) continue;
      log.set(id, Math.min(log.get(id) ?? first, first));
    }
  }
  const ids = [...log.keys()];
  if (!ids.length) return [];
  const observed = new Map();
  for (const db of selectCindyDatabaseList()) {
    if (!sql(db, 'PRAGMA table_info(sessions)').some((column) => column.name === 'archived_at')) continue;
    const list = ids.map((id) => `'${id}'`).join(',');
    for (const row of sql(db, `SELECT id, title, status, archived_at FROM sessions WHERE id IN (${list})`)) {
      if (!observed.has(row.id)) observed.set(row.id, row);
    }
  }
  return [...observed.values()].filter((row) => row.status === 'archived' && Number.isFinite(row.archived_at)
    && row.archived_at >= log.get(row.id) && row.archived_at > sinceMs && row.archived_at <= nowMs)
    .map((row) => ({ sessionId: row.id, title: row.title, archivedAt: new Date(row.archived_at).toISOString() }));
}

const CANDIDATE = /^(ARCHIVE_SESSION|STALE_SESSION)\|([^|\s]+)/;
const LEADS = /^WATCH_LEADS\|([^\s]+)(.*)$/;

/** 过滤候选行：只留下闸门放行的会话；不是候选的行原样保留。 */
export function filterLines(lines, judge = judgeSessions) {
  const ids = [];
  for (const line of lines) {
    const one = line.match(CANDIDATE);
    if (one) ids.push(one[2]);
    const many = line.match(LEADS);
    if (many) ids.push(...many[1].split(',').filter(Boolean));
  }
  const decisions = ids.length ? judge(ids) : new Map();
  const kept = [], skipped = [];
  for (const line of lines) {
    const one = line.match(CANDIDATE);
    const many = line.match(LEADS);
    if (one) {
      const d = decisions.get(one[2]);
      if (d?.archive && !d?.orcaOrphan && !d?.orcaNeedsLeadArchive) kept.push(line);
      else skipped.push([one[2], d?.orcaOrphan ? 'Orca 活跃团队孤儿 worker（需先处理所属团队）' : (d?.reason ?? '没有判定结果')]);
    } else if (many) {
      const pass = many[1].split(',').filter(Boolean).filter((id) => {
        const d = decisions.get(id);
        if (!d?.archive || d?.orcaOrphan || d?.orcaNeedsLeadArchive) skipped.push([id, d?.orcaOrphan ? 'Orca 活跃团队孤儿 worker（需先处理所属团队）' : (d?.reason ?? '没有判定结果')]);
        return d?.archive && !d?.orcaOrphan && !d?.orcaNeedsLeadArchive;
      });
      if (pass.length) kept.push(`WATCH_LEADS|${pass.join(',')}${many[2]}`);
    } else kept.push(line);
  }
  return { kept, skipped };
}

// main

function main(argv) {
  process.env.PATH = toSweeperPath({ path: process.env.PATH });
  const [cmd, ...rest] = argv;
  if (cmd === 'list') {
    const json = rest[0] === '--json';
    const policy = json && rest[1] ? JSON.parse(Buffer.from(rest[1], 'base64url').toString('utf8')) : undefined;
    if (json && rest[2] === '--defer-prs') {
      process.stdout.write(`${JSON.stringify(listArchiveEvidence({ policy }))}\n`);
      return 0;
    }
    const discovered = discoverArchives({ policy, fresh: true });
    if (json) {
      process.stdout.write(`${JSON.stringify({ version: 1, lines: discovered.lines })}\n`);
      return 0;
    }
    if (discovered.lines.length) process.stdout.write(`${discovered.lines.join('\n')}\n`);
    for (const item of discovered.orcaNeedsLeadArchive) {
      const line = ['ORCA_NEEDS_LEAD_ARCHIVE', item.id, item.leadSessionId || '', item.teamId || '', item.title || '']
        .map((field) => String(field).replace(/[|\r\n]/g, ' ')).join('|');
      process.stderr.write(`${line}\n`);
    }
    return discovered.lines.length ? 0 : 2;
  }
  if (cmd === 'check') {
    for (const [id, d] of judgeSessions(rest)) process.stdout.write(`${d.archive ? '放行' : '跳过'}|${id}|${d.reason}\n`);
    return 0;
  }
  if (cmd === 'filter') {
    const lines = readFileSync(0, 'utf8').split('\n').filter((line) => line.length);
    try {
      const { kept, skipped } = filterLines(lines);
      for (const line of kept) process.stdout.write(`${line}\n`);
      for (const [id, reason] of skipped) process.stderr.write(`ARCHIVE_GATE|跳过|${id}|${reason}\n`);
      return 0;
    } catch (error) {
      // 闸门本身失败：候选一个都不放，其余行照常输出，并以 1 退出让调用方看见。
      for (const line of lines) if (!CANDIDATE.test(line) && !LEADS.test(line)) process.stdout.write(`${line}\n`);
      process.stderr.write(`ARCHIVE_GATE|失败|${error.message}\n`);
      return 1;
    }
  }
  throw new Error('用法：archive-gate.mjs list | archive-gate.mjs filter < 候选行 | archive-gate.mjs check <会话 id>...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { process.stderr.write(`archive-gate: ${error.message}\n`); process.exitCode = 1; }
}
