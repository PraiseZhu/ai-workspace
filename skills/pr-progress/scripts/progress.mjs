#!/usr/bin/env node
// progress.mjs — 「进展」：按总 issue 列出全部子 issue 和关联 PR，按完成度从上到下排成表。
// 只读：读批准执行台账、Cindy 本地库和 GitHub，不改任何东西。
//
// 总 issue：只汇总本会话「领了」的总 issue（用户 2026-11-07 定：只在聊天里提到过的不算，别人的总 issue 不算）。
//   手动 `--issue owner/repo#n`（可重复）；否则按下面的领取凭据认，GitHub 标题以「[总]」开头的才算：
//   1) 运行章程（批准执行写在总 issue 上的评论）里，本人发的最新一条合法章程的 lead_session 是本会话；
//   2) 批准执行台账里 lead_session_id 是本会话的那个总 issue；
//   3) 本会话用户消息里的批准执行入口（「批准执行 owner/repo#n」或「/approve-exec owner/repo#n」）；
//   4) 本会话派出的执行会话的开工消息（「批准执行开工：<子 issue>」「# 开工包：<子 issue>」）；
//   以上指向子 issue 时只算这个子 issue（连同挂在它下面的修正 issue），另列；不把它的总 issue 整个算成领了。
// 每个子 issue 一行或按 PR 分行；没 PR 的开着写「未开工」，关了写「已关闭（无 PR）」。
// 修正 issue（子 issue 再挂一层）的 PR 算到所属子 issue。
// 有领了的总 issue 时，对不上它们子 issue 的会话 PR 不列。「派出的会话」只算首条用户消息由本会话发出的；
// 只收到过本会话跟进消息的会话（别的 lead、被问过话的会话）不算，它名下的 PR 是别的任务的。
// 总 issue 正文「变更记录」里开工后的记录，作为「计划变化」列在表格后面。
// 本会话自己用 gh 新建或关闭、又不属于上面总 issue 的 issue，另列一张表（同样的列）。新建的 [总] issue 算领了。
//
// 没有总 issue 时仍按会话收 PR：
//   1) 批准执行台账（~/.claude/.goal/*/ledger*.json）里 lead_session_id 是本会话的；
//   2) 本会话用 send_to_session 派出的会话里的 PR；
//   3) 本会话自己开的 PR。
// 每个仓一次 GraphQL 查 PR 状态、检查和未解决的评审讨论。
//
// 用法：
//   node progress.mjs [--session <会话 id>] [--issue owner/repo#n] [--json]
//   不带 --session 时，取「正在运行、最新一条用户消息以『进展』开头」的那个会话；几个会话同时在跑「进展」时认不出来，
//   所以调用方要先用 cindy_helper 的 get_current_session_id 取本会话 id，每次都带 --session。
//   exit 0 出表 / 2 找不到会话或找到多个 / 1 出错
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { APP_CONFIG, DEFAULT_OWNER, getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs';
import { ghEnvFor, personalGhEnv } from '../../approve-exec/scripts/lib/github.mjs';

export const GH_APP = 'PraiseBuild';

// 会话库查询（找库、查 SQL、会话关联的 PR）复用扫地僧的 dispatched-sessions.mjs，不另写一份。它不在本仓：
// 2026-11-22 技能搬进总仓后，原来的相对路径引用失效，脚本一启动就报错（2026-11-26 复盘）。
// 改成在 main 里按家目录下的固定位置加载；单测只测纯函数，用不到它。
export const SESSIONS_LIB = join(homedir(), 'AI-Agent/Claude/capabilities/source/scripts/dispatched-sessions.mjs');
let isRunning;
let selectNewestDb;
let sessionPrRefs;
let sql;
let toTitlePr;

/**
 * 加载会话查询脚本。它一导入就把扫地僧的 sweeper-gh 放到 PATH 最前；进展要用本人的 gh 登录
 *（sessionPrRefs 里的 gh pr list 经 sweeper-gh 走会报「换 App 令牌失败」并拖慢），所以加载完把 PATH 还原。
 */
export async function loadSessionsLib(path = process.env.PR_PROGRESS_SESSIONS_LIB || SESSIONS_LIB) {
  if (!existsSync(path)) throw new Error(`找不到会话查询脚本：期望在 ${path}（可用环境变量 PR_PROGRESS_SESSIONS_LIB 指到别处）`);
  const pathBefore = process.env.PATH;
  const lib = await import(pathToFileURL(path).href);
  process.env.PATH = pathBefore;
  ({ isRunning, selectNewestDb, sessionPrRefs, sql, toTitlePr } = lib);
  return lib;
}

const GOAL_DIR = join(homedir(), '.claude/.goal');
const ID_RE = /^[\w-]+$/;
const TASK_LINE_RE = /任务 issue[：:]\s*(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/)(\d+)/;
const ISSUE_ARG_RE = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
// 合并后 QA 开的修正 PR：标题带「(QA #原 PR 号)」，正文有一行「QA: #原 PR 号」，通常没有「任务 issue」行（2026-11-16 复盘：漏报 #2409）。
const QA_TITLE_RE = /\(QA #(\d+)\)/;
const QA_BODY_RE = /^QA:\s*#(\d+)\s*$/m;
const REF_TOKEN = String.raw`(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)|([\w.-]+\/[\w.-]+)#(\d+))`;
// 批准执行入口：消息开头是「批准执行 <ref>」或「/approve-exec <ref>」（可带 --dry-run）。「批准执行续跑唤醒」这类不算。
const ENTRY_RE = new RegExp(String.raw`^(?:批准执行|\/approve-exec)\s+(?:--dry-run\s+)?${REF_TOKEN}`);
// 派出的执行会话的第一条消息：新流程「批准执行开工：<ref>」，旧流程「# 开工包：<ref>」。
const KICKOFF_RE = new RegExp(String.raw`^(?:批准执行开工：|#\s*开工包：)\s*${REF_TOKEN}`);
// 有审查机的仓 → 审查机在 PR 上留的检查名（用户 2026-11-06 定）。其他仓没有审查机，审查栏写「无审查机」，
// CI 绿且没有没解决的讨论就算可合并，不写「等审查机审」。
export const REVIEW_MACHINES = { 'xindong/mivo-canvas-plugin': 'review-pr', 'xindong/cindy-mivo-plugin': 'review-pr', 'makecindy/cindy': 'Greptile Review' };
export const selectReviewCheck = (repo) => REVIEW_MACHINES[String(repo ?? '').toLowerCase()] ?? null;
// 审查机不写检查时（合进 integration/* 的 PR）只在 PR 上留审查报告，按报告里的机器标记认结论。
// 只认审查账号发的：别人引用报告原文不算。审查机先后用过个人账号 PraiseZhu 和 App 账号 praisebuild；
// App 账号只在 GraphQL 给出 __typename=Bot 时认，防同名的人类账号冒充。
export const REVIEW_REPORTS = {
  'xindong/mivo-canvas-plugin': { authors: ['PraiseZhu'], bots: ['praisebuild'], pass: 'mivo-review:report', fail: 'review-pr:findings' },
  'xindong/cindy-mivo-plugin': { authors: ['PraiseZhu'], bots: ['praisebuild'], pass: 'mivo-review:report', fail: 'review-pr:findings' },
};
const isReportAuthor = (cfg, author) => cfg.authors.includes(author?.login)
  || (author?.__typename === 'Bot' && cfg.bots.includes(author?.login));
const selectReviewReport = (repo) => REVIEW_REPORTS[String(repo ?? '').toLowerCase()] ?? null;
const TZ = 'Asia/Shanghai';

// 阶段按完成度排：越靠前越接近完成。没 PR 的已关闭子 issue 单独一档，排在已关闭 PR 后面。
export const STAGES = ['已合并', '可合并', 'Ready 待审', '审查要改', 'CI 红', 'Draft', '未开工', '已关闭', '已关闭（无 PR）', '读不到'];

class UsageError extends Error {}

// helpers

const tryJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
const userText = (content) => String(tryJson(content)?.text ?? content ?? '').trim();
const prUrl = (repo, n) => `https://github.com/${repo}/pull/${n}`;
const issueUrl = (repo, n) => `https://github.com/${repo}/issues/${n}`;
const splitRef = (ref) => { const [repo, n] = String(ref).split('#'); return { repo, number: Number(n) }; };

/** issue 标题、PR 标题 → 说清做什么的短名：去标签、括号补充和提交类型前缀，取冒号前一段。 */
export function toTaskName(title, max = 16) {
  const s = String(title ?? '')
    .replace(/^\w+(\([^)]*\))?!?:\s*/, '')
    .replace(/^(\[[^\]]*\]\s*)+/, '')
    .replace(/[（(][^）)]*([）)]|$)/g, '')
    .split(/[：:；;]/)[0]
    .trim();
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 修正 issue 标题 → 「修正 #号 SC…」：去标签，仓名省略，冒号后的号和验收项都留着。 */
export function toFixName(title, max = 20) {
  const s = String(title ?? '').replace(/^(\[[^\]]*\]\s*)+/, '').trim();
  const m = s.match(/^修正[：:]\s*(?:[\w.-]+\/[\w.-]+)?#(\d+)\s*(.*)$/);
  if (!m) return toTaskName(title, max);
  const name = m[2].trim() ? `修正 #${m[1]} ${m[2].trim()}` : `修正 #${m[1]}`;
  return name.length > max ? `${name.slice(0, max)}…` : name;
}

/** 会话标题 → 人话任务名。只认 2026-11-04 起的 `#<PR号>-<名>丨<MMDD>` / `<名>丨<MMDD>`；带项目前缀的旧标题返回空，改用 issue 标题。 */
export function toSessionTaskName(title) {
  const s = String(title ?? '').replace(/^#\d+-/, '');
  if (!s.includes('丨') || /^[A-Za-z][\w]*-/.test(s)) return '';
  return toTaskName(s.replace(/\s*丨.*$/, ''));
}

/** 检查项 → pass / fail / pending。 */
export function toBucket(ctx) {
  if (ctx.__typename === 'StatusContext') {
    if (ctx.state === 'SUCCESS') return 'pass';
    return ['PENDING', 'EXPECTED'].includes(ctx.state) ? 'pending' : 'fail';
  }
  if (ctx.status !== 'COMPLETED') return 'pending';
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(ctx.conclusion) ? 'pass' : 'fail';
}

/** 审查账号发的最后一份审查报告 → { verdict: 'pass' | 'fail', head }；没有返回 null。 */
export function selectLastReport(pr, repo) {
  const cfg = selectReviewReport(repo);
  if (!cfg) return null;
  const re = new RegExp(`<!-- (${cfg.pass}|${cfg.fail}) head=([0-9a-f]+)`);
  const reports = (pr.reviews?.nodes ?? [])
    .filter((r) => isReportAuthor(cfg, r.author))
    .map((r) => String(r.body ?? '').match(re))
    .filter(Boolean);
  const last = reports.at(-1);
  return last ? { verdict: last[1] === cfg.pass ? 'pass' : 'fail', head: last[2] } : null;
}

/** PR 的 GraphQL 结果 → 阶段、CI、审查、卡在哪（纯函数）。repo 决定有没有审查机、看哪个检查。 */
export function toPrStatus(pr, repo) {
  const reviewCheck = selectReviewCheck(repo);
  const all = (pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [])
    .map((c) => ({ name: c.name ?? c.context, required: Boolean(c.isRequired), bucket: toBucket(c) }));
  // 同名检查重跑过时 GitHub 会给多条，取最后一条。
  const byName = new Map(all.map((c) => [c.name, c]));
  const checks = [...byName.values()];
  const review = reviewCheck ? byName.get(reviewCheck) ?? null : null;
  const required = checks.filter((c) => c.required && c.name !== reviewCheck);
  const ciChecks = required.length ? required : checks.filter((c) => c.name !== reviewCheck);
  const failed = ciChecks.filter((c) => c.bucket === 'fail').map((c) => c.name);
  const ci = failed.length ? 'fail' : ciChecks.some((c) => c.bucket === 'pending') ? 'pending' : ciChecks.length ? 'pass' : 'none';
  const unresolved = (pr.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).length;
  // 没有审查检查时退回读报告：已合并的认最后一份，没合的只认当前 head 的那份。
  const lastReport = reviewCheck && !review ? selectLastReport(pr, repo) : null;
  const report = lastReport && (pr.state === 'MERGED' || lastReport.head === pr.headRefOid) ? lastReport : null;
  const reviewFailed = review?.bucket === 'fail' || report?.verdict === 'fail';
  const reviewState = reviewFailed || pr.reviewDecision === 'CHANGES_REQUESTED' || unresolved > 0 ? 'changes'
    : !reviewCheck ? 'none' : review?.bucket === 'pass' || report?.verdict === 'pass' ? 'pass' : review ? 'running' : 'queued';

  const ciCell = { pass: '✅', fail: `❌ ${failed[0]}${failed.length > 1 ? ` 等 ${failed.length} 项` : ''}`, pending: '⏳ 在跑', none: '—' }[ci];
  const failCell = report ? '❌ 报告有问题' : '❌ 没过';
  const reviewCell = pr.isDraft && pr.state === 'OPEN' ? '—'
    : { pass: report ? '✅ 报告' : '✅', changes: unresolved ? `❌ ${unresolved} 条没解决` : reviewFailed ? failCell : '❌ 要求修改', running: '审查中', queued: '排队中', none: '无审查机' }[reviewState];

  if (pr.state === 'MERGED') return { stage: '已合并', ci: ciCell, review: !reviewCheck ? '无审查机' : review || report ? reviewCell : '未审', next: '—' };
  if (pr.state === 'CLOSED') return { stage: '已关闭', ci: ciCell, review: '—', next: '关了没合' };
  if (ci === 'fail') return { stage: 'CI 红', ci: ciCell, review: reviewCell, next: `检查没过：${failed.join('、')}` };
  if (pr.isDraft) return { stage: 'Draft', ci: ciCell, review: '—', next: ci === 'pending' ? '检查在跑，还没转 Ready' : '还在写，没转 Ready' };
  if (reviewState === 'changes') {
    const why = unresolved ? `${reviewCheck ? '审查提了' : '有'} ${unresolved} 条${reviewCheck ? '要改' : '讨论没解决'}`
      : reviewFailed ? (report ? '审查报告提了问题' : '审查没过') : '评审要求修改';
    return { stage: '审查要改', ci: ciCell, review: reviewCell, next: why };
  }
  // 没有审查机的仓：检查不红、没有没解决的讨论就等合并。
  if ((reviewState === 'pass' || reviewState === 'none') && ['pass', 'none'].includes(ci)) return { stage: '可合并', ci: ciCell, review: reviewCell, next: '等合并' };
  const next = ci === 'pending' ? '检查在跑' : reviewState === 'running' ? '审查机在审' : '等审查机审';
  return { stage: 'Ready 待审', ci: ciCell, review: reviewCell, next };
}

/** Asia/Shanghai 的 MM-DD HH:mm。 */
export function toClock(iso) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function toAgo(iso, nowMs) {
  const min = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 60_000));
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} 小时前`;
  return `${Math.floor(min / 1440)} 天前`;
}

/** 行排序：阶段完成度；已合并按合并时间，其余按 PR 开出时间，未开工按 issue 号。 */
export function toSortedRows(rows) {
  const key = (r) => r.mergedAt ?? r.createdAt ?? '';
  return [...rows].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage)
    || key(a).localeCompare(key(b))
    || (a.issue?.number ?? 0) - (b.issue?.number ?? 0)
    || (a.pr?.number ?? 0) - (b.pr?.number ?? 0));
}

const cell = (s) => String(s ?? '—').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const issueKey = (repo, n) => `${repo}#${n}`.toLowerCase();

const TABLE_HEAD = [
  '| # | PR | 子 issue | 做什么 | 阶段 | CI | 审查 | 卡在哪 / 下一步 | 时间 |',
  '|---|---|---|---|---|---|---|---|---|',
];

function tableLines(rows, nowMs) {
  const sorted = toSortedRows(rows);
  return [
    ...TABLE_HEAD,
    ...sorted.map((r, i) => {
      const pr = r.pr ? `[#${r.pr.number}](${r.pr.url ?? prUrl(r.pr.repo, r.pr.number)})` : '—';
      const issue = r.issue ? `[#${r.issue.number}](${issueUrl(r.issue.repo, r.issue.number)})` : '临时';
      const time = r.stage === '已合并' && r.mergedAt ? `${toClock(r.mergedAt)} 合并` : r.updatedAt ? toAgo(r.updatedAt, nowMs) : '—';
      return `| ${i + 1} | ${pr} | ${issue} | ${cell(r.name)} | ${r.stage === '已合并' ? '✅ 已合并' : r.stage} | ${cell(r.ci)} | ${cell(r.review)} | ${cell(r.next)} | ${time} |`;
    }),
  ];
}

function rowCountSummary(rows, nowMs) {
  const sorted = toSortedRows(rows);
  const count = (stage) => sorted.filter((r) => r.stage === stage).length;
  const merged = count('已合并');
  const todo = count('未开工');
  const closed = count('已关闭') + count('已关闭（无 PR）');
  const unknown = count('读不到');
  const doing = sorted.length - merged - todo - closed - unknown;
  const tail = [closed && `已关闭 ${closed} 项`, unknown && `读不到 ${unknown} 项`].filter(Boolean).map((s) => `，${s}`).join('');
  return `截至 ${toClock(new Date(nowMs).toISOString())}：共 ${sorted.length} 项，已合并 ${merged} 项，进行中 ${doing} 项，未开工 ${todo} 项${tail}。`;
}

export function formatIssueStats(s) {
  return `总 issue #${s.number}：子 issue 共 ${s.total} 个，已关闭 ${s.closed} 个，开着 ${s.open} 个（有 PR 在推 ${s.openWithPr} 个，已合并但验收没过、等修正 ${s.awaitingFix} 个，没 PR ${s.openWithoutPr} 个）；PR 共 ${s.prCount} 个，已合并 ${s.prMerged} 个。`;
}

const toMatchedRef = (m) => (m ? { repo: m[1] ?? m[3], number: Number(m[2] ?? m[4]) } : null);

/** 领取凭据里的 issue：用户消息里的批准执行入口、派出会话的开工消息首行。只认消息开头，聊天里顺带提到的不算。 */
export function selectClaimRefs({ userTexts = [], kickoffTexts = [] }) {
  const refs = new Map();
  const add = (ref) => { if (ref?.repo && ref.number) refs.set(issueKey(ref.repo, ref.number), ref); };
  for (const t of userTexts) add(toMatchedRef(String(t ?? '').trim().match(ENTRY_RE)));
  for (const t of kickoffTexts) add(toMatchedRef(String(t ?? '').trim().match(KICKOFF_RE)));
  return [...refs.values()];
}

/** 消息是不是这个会话发的（纯函数）。发送方记成会话 id，或跨电脑地址 <deviceId>::<会话 id>。 */
export function isSentBy(sender, leadId) {
  const s = String(sender ?? '');
  return Boolean(leadId) && (s === leadId || s.endsWith(`::${leadId}`));
}

/** 本会话真正派出的会话：首条用户消息是本会话发的（纯函数）。只收到过本会话跟进消息的别的会话不算。 */
export function selectOwnKickoffs(kickoffs, leadId) {
  return kickoffs.filter((k) => isSentBy(k.sender, leadId));
}

/**
 * 本会话派出的会话（纯函数）：首条用户消息是本会话发的，或旧台账里登记在本会话名下的。
 * children 是收到过本会话消息的会话，kickoffs 是它们各自的首条用户消息 [{ id, sender }]。
 * 只收到过跟进消息的会话（别的 lead、被问过话的会话）不算：它名下的 PR 是别的任务的
 *（2026-11-26 复盘：两个 lead 互发对接消息后，对方名下的 PR 被收进候选）。
 */
export function selectDispatched(children, kickoffs, leadId, ledgerSessionIds = new Set()) {
  const own = new Set(selectOwnKickoffs(kickoffs, leadId).map((k) => k.id));
  return children.filter((s) => own.has(s.id) || ledgerSessionIds.has(s.id));
}

/** 评论里本人发的最新一条合法运行章程，lead 是不是这个会话（纯函数）。lead_session 是 <deviceId>::<会话 id>，只比会话 id。 */
export function isCharterLead(comments, login, leadId) {
  const charter = selectCharter(comments, login);
  return Boolean(charter && leadId && String(charter.lead_session).endsWith(`::${leadId}`));
}

/**
 * 总 issue 正文「变更记录」一节里开工后的记录（纯函数）。这一节是「| 日期 | 变化 | 原因 |」的表，「首次创建」那行不算。
 * 没有这一节返回 null（读不到）；有这一节、没有新记录返回 []。按日期从早到晚，同一天保持正文里的先后。
 */
export function selectPlanChanges(body) {
  const lines = String(body ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s*变更记录/.test(l));
  if (start < 0) return null;
  const changes = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    // 按没转义的竖线切格；「变化」里自己带竖线时，第一格是日期、最后一格是原因，中间的都算变化。
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (cells.length < 2 || !/^\d{4}-\d{2}-\d{2}$/.test(cells[0])) continue;
    const change = (cells.length > 2 ? cells.slice(1, -1) : cells.slice(1)).join(' | ');
    if (!change || change.startsWith('首次创建')) continue;
    changes.push({ date: cells[0], change, reason: cells.length > 2 ? cells.at(-1) : '' });
  }
  return changes.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 已派出执行会话、会话还在的子 issue（纯函数）。kickoffs 是本会话派出的 [{ text, status }]：开工消息首行指向的子 issue，
 * 会话状态是 active 才算。旧台账里有会话、还没收工、也没记 PR 的子 issue，会话仍是 active 时也算。
 * sessionStatus：会话 id → Cindy 里的状态（active / archived / deleted）；查不到的会话不算。
 */
export function selectStartedIssueKeys({ kickoffs = [], ledgerItems = [], sessionStatus = new Map() }) {
  const keys = new Set();
  for (const { text, status } of kickoffs) {
    if (status !== 'active') continue;
    const ref = toMatchedRef(String(text ?? '').trim().match(KICKOFF_RE));
    if (ref?.repo && ref.number) keys.add(issueKey(ref.repo, ref.number));
  }
  for (const item of ledgerItems) {
    if (!item.session_id || sessionStatus.get(item.session_id) !== 'active') continue;
    if (['archived', 'closed'].includes(item.state) || item.checkpoint?.pr || item.pr) continue;
    keys.add(String(item.ref).toLowerCase());
  }
  return keys;
}

/**
 * 旧台账里停在 needs_lead / blocked_user 的子 issue → 「卡在哪」要写的话（纯函数）。
 * 2026-11-07 复盘：#1464 等 lead 裁决一整晚，进展表只写「会话已开工，还没开 PR」，看不出在等谁。
 */
export function selectWaitingNotes(ledgerItems = []) {
  const notes = new Map();
  for (const item of ledgerItems) {
    const who = { needs_lead: '等 lead 裁决', blocked_user: '等用户' }[item.state];
    if (!who || !item.ref) continue;
    const reason = String(item.blocked?.reason ?? '').replace(/\s+/g, ' ').trim();
    notes.set(String(item.ref).toLowerCase(), reason ? `${who}：${reason.length > 40 ? `${reason.slice(0, 40)}…` : reason}` : who);
  }
  return notes;
}

const ISSUE_URL_ALL_RE = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)(?![\d#])/g;
const REPO_ISSUES_RE = /repos\/([\w.-]+\/[\w.-]+)\/issues(?:\/(\d+))?(?![\w])/g;
const REPO_FLAG_ALL_RE = /(?:^|\s)(?:-R|--repo)[\s=]+['"]?([\w.-]+\/[\w.-]+)/g;
// 命令里有新建 issue 的写法（只是粗筛：真新建还要输出里的编号和 GitHub 记录都对上）。
const CREATE_HINT_RE = /\bgh\s+issue\s+create\b|\/issues\b[^\n]*?(?:-f|-F|--field|--raw-field)\s+['"]?title=/;

/** 一次调用里出现的仓：repos/<o>/<r>/issues、-R / --repo、命令里的 issue 链接；都没有时用默认仓。 */
function toCallRepos(cmd, defaultRepo) {
  const repos = new Set([...cmd.matchAll(REPO_ISSUES_RE)].map((m) => m[1]));
  for (const m of cmd.matchAll(REPO_FLAG_ALL_RE)) repos.add(m[1]);
  for (const m of cmd.matchAll(ISSUE_URL_ALL_RE)) repos.add(m[1]);
  if (!repos.size && defaultRepo) repos.add(defaultRepo);
  return [...repos];
}

/** 命令里新建 issue 的目标仓，按出现先后（gh api repos/<o>/<r>/issues 带 title；gh issue create 用 -R 或默认仓）。 */
function toCreateTargets(cmd, defaultRepo) {
  const found = [];
  for (const m of cmd.matchAll(/repos\/([\w.-]+\/[\w.-]+)\/issues(?![\w/])[^\n;&|]*?(?:-f|-F|--field|--raw-field)\s+['"]?title=/g)) found.push([m.index, m[1]]);
  for (const m of cmd.matchAll(/\bgh\s+issue\s+create\b([^\n;&|]*)/g)) {
    found.push([m.index, m[1].match(/(?:^|\s)(?:-R|--repo)[\s=]+['"]?([\w.-]+\/[\w.-]+)/)?.[1] ?? defaultRepo]);
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, repo]) => repo).filter(Boolean);
}

/** 输出里不带仓名的新建编号：issue=N、"number": N，都没有时取纯数字行；按出现先后。 */
function toBareNumbers(out) {
  const tagged = [...out.matchAll(/\bissue=(\d+)\b|"number"\s*:\s*(\d+)/g)].map((m) => Number(m[1] ?? m[2]));
  if (tagged.length) return tagged;
  return out.split('\n').map((l) => l.trim()).filter((l) => /^\d+$/.test(l)).map(Number);
}

/**
 * 本会话可能用 gh 新建 / 关闭过的 issue 候选（纯函数）。calls 是 [{ command, output, from, to }]：
 * 一次工具调用的命令、输出，和调用开始 / 结果返回的时间（毫秒）。
 * 两样证据都有才算本会话做的。这里收第一样：执行后输出里留下、能定到确切仓和号的痕迹；
 * 第二样由调用方拿 GitHub 记录核对（新建看作者和建立时间，关闭看关闭事件的操作人和时间）。
 * - 新建（命令里有新建 issue 的写法）：输出里的 issue 链接；不带仓名的编号，调用只涉及一个仓时归它，
 *   涉及多个仓时只有编号个数和新建命令个数一致才按先后一一对上，否则不收（宁漏不错）。
 * - 关闭：命令里有 issue close 时，输出里的成功行「Closed issue [owner/repo]#N」（没仓名时调用只涉及一个仓才收）；
 *   或同一段命令里 repos/<o>/<r>/issues/N 带 state=closed，且输出里有这个 N（JSON 的 "number": N 或 --jq 输出的纯数字）。
 *   「already closed」不是成功行，不收。
 * 每个候选记下它出现过的调用时间窗。
 */
export function selectSessionIssueOps(calls, defaultRepo) {
  const created = new Map();
  const closed = new Map();
  const add = (map, repo, number, call) => {
    if (!repo || !number) return;
    const k = issueKey(repo, number);
    const cur = map.get(k) ?? { repo, number: Number(number), windows: [] };
    cur.windows.push({ from: call.from ?? null, to: call.to ?? null });
    map.set(k, cur);
  };
  for (const call of calls) {
    // 反斜杠续行在 shell 里就是同一行命令，先拼回去。
    const cmd = String(call.command ?? '').replace(/\\\r?\n/g, ' ');
    const out = String(call.output ?? '');
    const repos = toCallRepos(cmd, defaultRepo);
    const onlyRepo = repos.length === 1 ? repos[0] : null;
    if (CREATE_HINT_RE.test(cmd)) {
      for (const m of out.matchAll(ISSUE_URL_ALL_RE)) add(created, m[1], Number(m[2]), call);
      const nums = toBareNumbers(out);
      const targets = toCreateTargets(cmd, defaultRepo);
      if (onlyRepo) for (const n of nums) add(created, onlyRepo, n, call);
      else if (nums.length && nums.length === targets.length) nums.forEach((n, i) => add(created, targets[i], n, call));
    }
    if (/\bissue\s+close\b/.test(cmd)) {
      for (const m of out.matchAll(/Closed issue (?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g)) add(closed, m[1] ?? onlyRepo, Number(m[2]), call);
    }
    if (/state=['"]?closed\b/.test(cmd)) {
      const outNums = new Set([...out.matchAll(/"number"\s*:\s*(\d+)/g)].map((m) => Number(m[1])));
      for (const l of out.split('\n')) if (/^\s*\d+\s*$/.test(l)) outNums.add(Number(l.trim()));
      // 只认和 state=closed 写在同一段里的 issue 地址；同一次调用里顺带查的别的 issue 不算。
      for (const seg of cmd.split(/[;\n]|&&|\|\|/)) {
        if (!/state=['"]?closed\b/.test(seg)) continue;
        for (const m of seg.matchAll(REPO_ISSUES_RE)) if (m[2] && outNums.has(Number(m[2]))) add(closed, m[1], Number(m[2]), call);
      }
    }
  }
  return { created: [...created.values()], closed: [...closed.values()] };
}

// GitHub 上的建立 / 关闭时间要落在某次调用的时间窗里，才认是本会话做的。调用开始前只放 30 秒（容纳时钟差），
// 结果返回后放 2 分钟（结果写库可能比 GitHub 落盘早）。
const CALL_LEAD_MS = 30 * 1000;
const CALL_SLACK_MS = 2 * 60 * 1000;
const CALL_NO_RESULT_MS = 30 * 60 * 1000;

/** GitHub 时间戳是否落在候选记下的某次调用时间窗里（纯函数）。 */
export function isWithinCall(iso, windows = []) {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return false;
  return windows.some(({ from, to }) => {
    if (!Number.isFinite(from)) return false;
    const end = Number.isFinite(to) ? to : from + CALL_NO_RESULT_MS;
    return t >= from - CALL_LEAD_MS && t <= end + CALL_SLACK_MS;
  });
}

/** 修正 issue → 所属子 issue。 */
export function mapNestedToParent(subIssues) {
  const parentByNested = new Map();
  for (const sub of subIssues) {
    for (const n of sub.nested ?? []) parentByNested.set(issueKey(n.repo, n.number), issueKey(sub.repo, sub.number));
  }
  return parentByNested;
}

/** 任务 issue 行或 GitHub 关闭关联 → 所属子 issue；修正 issue 归到父级。 */
export function resolveIssueForPr({ taskIssue, closingIssues, parentByNested, subIssueKeys }) {
  for (const c of [taskIssue, ...(closingIssues ?? [])].filter(Boolean)) {
    const k = issueKey(c.repo, c.number);
    const mapped = parentByNested.get(k) ?? k;
    if (subIssueKeys.has(mapped)) return mapped;
  }
  return null;
}

const ACTIVE_PR_STAGES = new Set(['可合并', 'Ready 待审', '审查要改', 'CI 红', 'Draft']);
const nestedKey = (n) => issueKey(n.repo, n.number);

function nestedHasPr(nested, prs) {
  if ((nested.closedBy ?? []).length) return true;
  const k = nestedKey(nested);
  return prs.some((r) => {
    if (r.taskIssue && issueKey(r.taskIssue.repo, r.taskIssue.number) === k) return true;
    return (r.closingIssues ?? []).some((c) => issueKey(c.repo, c.number) === k);
  });
}

function nestedPlaceholder(sub, nested) {
  const link = `[#${nested.number}](${issueUrl(nested.repo, nested.number)})`;
  return {
    pr: null,
    issue: { repo: sub.repo, number: sub.number },
    fixIssue: { repo: nested.repo, number: nested.number },
    name: toFixName(nested.title),
    stage: '未开工',
    ci: '—',
    review: '—',
    next: `验收没过，修正 ${link} 还没开 PR`,
  };
}

function selectNoPrNext(sub, startedKeys) {
  if (sub.state !== 'OPEN') return '关了没开 PR';
  if (startedKeys.has(issueKey(sub.repo, sub.number))) return '会话已开工，还没开 PR';
  return '还没开 PR';
}

/**
 * 每个子 issue 至少一行：有 PR 就按 PR 分行，没有就占「未开工」或「已关闭（无 PR）」。开着且没 PR 的修正 issue 另占一行。
 * 会话里对不上子 issue 的 PR 仍保留。startedKeys 里的子 issue（已派出执行会话、还没开 PR）写「会话已开工，还没开 PR」。
 */
export function buildIssueRows({ subIssues, prRowsBySubKey, extraRows = [], startedKeys = new Set(), waitingNotes = new Map() }) {
  const rows = [];
  const used = new Set();
  for (const sub of subIssues) {
    const prs = prRowsBySubKey.get(issueKey(sub.repo, sub.number)) ?? [];
    // 台账可能没跟上：issue 已经关了就不再写等谁
    const waiting = sub.state === 'OPEN' ? waitingNotes.get(issueKey(sub.repo, sub.number)) : undefined;
    if (prs.length) {
      for (const r of prs) {
        rows.push({ ...r, issue: { repo: sub.repo, number: sub.number }, ...(waiting ? { next: waiting } : {}) });
        if (r.pr) used.add(issueKey(r.pr.repo, r.pr.number));
      }
    } else {
      rows.push({
        pr: null,
        issue: { repo: sub.repo, number: sub.number },
        name: toTaskName(sub.title),
        stage: sub.state === 'OPEN' ? '未开工' : '已关闭（无 PR）',
        ci: '—',
        review: '—',
        next: waiting ?? selectNoPrNext(sub, startedKeys),
      });
    }
    for (const nested of sub.nested ?? []) {
      if (nested.state !== 'OPEN' || nestedHasPr(nested, prs)) continue;
      rows.push(nestedPlaceholder(sub, nested));
    }
  }
  for (const r of extraRows) {
    const k = r.pr ? issueKey(r.pr.repo, r.pr.number) : null;
    if (k && used.has(k)) continue;
    rows.push(r);
  }
  return rows;
}

function subPrRows(rows, sub) {
  return rows.filter((r) => r.pr && r.issue && issueKey(r.issue.repo, r.issue.number) === issueKey(sub.repo, sub.number));
}

/** 按子 issue 计数，不按表格行数。开着且还有未合 PR 的才算「有 PR 在推」；PR 都合了但还开着的算等修正。 */
export function toIssueStats(parent, subIssues, rows) {
  const subKeys = new Set(subIssues.map((s) => issueKey(s.repo, s.number)));
  const closed = subIssues.filter((s) => s.state === 'CLOSED').length;
  const openIssues = subIssues.filter((s) => s.state === 'OPEN');
  let openWithPr = 0;
  let awaitingFix = 0;
  let openWithoutPr = 0;
  for (const sub of openIssues) {
    const prs = subPrRows(rows, sub);
    if (prs.some((r) => ACTIVE_PR_STAGES.has(r.stage))) openWithPr += 1;
    else if (prs.length) awaitingFix += 1;
    else openWithoutPr += 1;
  }
  const prRows = rows.filter((r) => r.pr && r.issue && subKeys.has(issueKey(r.issue.repo, r.issue.number)));
  return {
    repo: parent.repo,
    number: parent.number,
    total: subIssues.length,
    closed,
    open: openIssues.length,
    openWithPr,
    awaitingFix,
    openWithoutPr,
    prCount: prRows.length,
    prMerged: prRows.filter((r) => r.stage === '已合并').length,
  };
}

export const SESSION_ISSUES_LABEL = '本会话另外经手的 issue（单独领的子 issue，或本会话新建、关闭的），不属于上面的总 issue。';
// 一个总 issue 也没认出时，上面没有总 issue 的段，另列段不能再说「不属于上面的总 issue」。
export const SESSION_ISSUES_ALONE_LABEL = '本会话经手的 issue（单独领的子 issue，或本会话新建、关闭的）。';
export const NO_ROOT_NOTICE = '没认出本会话领的总 issue：运行章程、批准执行台账、批准执行入口消息、本会话派出的开工消息、本会话新建的 [总] issue 里都没有。下面只是本会话经手的 issue 和 PR，不是哪个总 issue 的全貌；本会话确实负责某个总 issue 时，加 --issue owner/repo#n 重跑。';

const PLAN_CHANGE_SHOWN = 5;
const PLAN_CHANGE_MAX = 80;

/** 「计划变化」几行（纯函数）。plan：undefined 不出（不是总 issue 的段）；null 是正文没有「变更记录」一节；数组是开工后的记录。 */
export function toPlanChangeLines(plan, root) {
  if (plan === undefined) return [];
  const head = `计划变化（总 issue #${root.number}）：`;
  if (plan === null) return [`${head}总 issue 正文没有「变更记录」一节，读不到。`];
  if (!plan.length) return [`${head}开工后「变更记录」里没有新记录。`];
  const shown = plan.slice(-PLAN_CHANGE_SHOWN);
  const clip = (text) => (text.length > PLAN_CHANGE_MAX ? `${text.slice(0, PLAN_CHANGE_MAX)}…` : text);
  return [
    `${head}开工后「变更记录」记了 ${plan.length} 条${plan.length > shown.length ? `，最近 ${shown.length} 条` : ''}：`,
    ...shown.map((c) => `- ${c.date.slice(5)} ${clip(c.change)}`),
  ];
}

/** 行 → Markdown（纯函数）。有总 issue 统计时改按子 issue 计数；多个总 issue 就每段一张表；不属于总 issue 的段带 label。 */
export function toMarkdown({ leadTitle, roots = [], rows = [], nowMs, issueStats, sections, planChanges, notice }) {
  const rootList = sections?.length ? sections.map((s) => s.root).filter(Boolean) : roots;
  const rootText = rootList.map((r) => ` · 总 issue [#${r.number}](${issueUrl(r.repo, r.number)})`).join('');
  const head = `**进展｜${leadTitle}${rootText}**`;
  const noticeLines = notice ? ['', notice] : [];
  if (sections?.length) {
    const lines = [head, `截至 ${toClock(new Date(nowMs).toISOString())}。`, ...noticeLines, ''];
    for (const sec of sections) {
      if (sec.stats) lines.push(formatIssueStats(sec.stats));
      else if (sec.label) lines.push(sec.label);
      lines.push('', ...tableLines(sec.rows, nowMs), '');
      const plan = sec.root ? toPlanChangeLines(sec.planChanges, sec.root) : [];
      if (plan.length) lines.push(...plan, '');
    }
    return lines.join('\n').replace(/\n+$/, '');
  }
  const summary = issueStats?.length
    ? [`截至 ${toClock(new Date(nowMs).toISOString())}。`, ...issueStats.map(formatIssueStats)].join('\n')
    : rowCountSummary(rows, nowMs);
  const plan = roots.length === 1 ? toPlanChangeLines(planChanges, roots[0]) : [];
  return [head, summary, ...noticeLines, '', ...tableLines(rows, nowMs), ...(plan.length ? ['', ...plan] : [])].join('\n');
}

// cindy db

/** 找 lead 会话：给了 id 就用它；没给就取正在运行、最新用户消息以「进展」开头的会话。 */
export function selectLeadSession(db, sessionId) {
  if (sessionId) {
    if (!ID_RE.test(sessionId)) throw new UsageError(`--session 只能是字母数字和 -（当前：${sessionId}）`);
    const row = sql(db, `SELECT id, title, working_dir FROM sessions WHERE id = '${sessionId}'`)[0];
    if (!row) throw new UsageError(`Cindy 库里没有会话 ${sessionId}`);
    return row;
  }
  const running = sql(db, `SELECT id, title, working_dir, active_turn_started_at, last_turn_ended_at FROM sessions
    WHERE status = 'active' AND active_turn_started_at IS NOT NULL
      AND (last_turn_ended_at IS NULL OR active_turn_started_at > last_turn_ended_at)`).filter(isRunning);
  const hits = running.filter((s) => {
    const last = sql(db, `SELECT content FROM messages WHERE session_id = '${s.id}' AND role = 'user' ORDER BY created_at DESC LIMIT 1`)[0];
    return userText(last?.content).startsWith('进展');
  });
  if (hits.length === 1) return hits[0];
  throw new UsageError(toAmbiguousLeadMessage(hits));
}

/** 认不出当前会话时的提示（纯函数）。几个会话前后脚发「进展」时候选不止一个，按标题挑会挑到别的任务。 */
export function toAmbiguousLeadMessage(hits) {
  const list = hits.map((s) => `${s.id}（${s.title}）`).join('、') || '无';
  return `认不出当前会话：正在运行且最新消息是「进展」的会话有 ${hits.length} 个（${list}）。先用 cindy_helper 的 get_current_session_id 取本会话 id，再加 --session <会话 id> 重跑；不要按标题挑。`;
}

function childSessions(db, leadId) {
  return sql(db, `SELECT DISTINCT s.id, s.title, s.working_dir, s.status FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE m.role = 'user' AND (s.orca_role IS NULL OR s.orca_role != 'worker') AND m.agent_meta LIKE '%${leadId}%'
      AND (json_extract(m.agent_meta, '$.origin.senderSessionId') = '${leadId}'
        OR json_extract(m.agent_meta, '$.origin.senderSessionId') LIKE '%::${leadId}')`);
}

// ledgers

/** 本会话当 lead 的批准执行台账；同一个总 issue 有多份时取 version 最大的，备份文件不算。 */
export function selectLedgers(leadId, goalDir = GOAL_DIR) {
  const byRoot = new Map();
  if (!existsSync(goalDir)) return [];
  for (const run of readdirSync(goalDir)) {
    let files = [];
    try { files = readdirSync(join(goalDir, run)).filter((f) => /^ledger.*\.json$/.test(f) && !/before|bak|backup/i.test(f)); } catch { continue; }
    for (const f of files) {
      const ledger = tryJson(readFileSync(join(goalDir, run, f), 'utf8'));
      if (ledger?.schema !== 'issue-run-v1' || ledger.lead_session_id !== leadId) continue;
      const prev = byRoot.get(ledger.root?.ref);
      if (!prev || Number(ledger.version ?? 0) > Number(prev.version ?? 0)) byRoot.set(ledger.root?.ref, ledger);
    }
  }
  return [...byRoot.values()];
}

// github

function selectOriginRepo(dir) {
  if (!dir || !existsSync(dir)) return null;
  try {
    const url = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return url.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] ?? null;
  } catch { return null; }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 5xx 和超时才重试；4xx、查不到号不重试。 */
export function isGithubTransient(err) {
  if (!err) return false;
  if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') return true;
  return /HTTP 5\d\d|ETIMEDOUT|timed? ?out/i.test(`${err.stderr ?? ''} ${err.message ?? ''}`);
}

export function withGithubRetry(fn, { wait = sleepMs } = {}) {
  try {
    return fn();
  } catch (err) {
    if (!isGithubTransient(err)) throw err;
    wait(3000);
    return fn();
  }
}

/**
 * 本脚本自己的 gh 调用去掉 sweeper-gh：dispatched-sessions.mjs 把它加进了 PATH（扫地僧用）。经它走时 graphql 没有 -R，
 * 仓外运行认不出账号；能跑时 viewer 是 App 机器人，「作者是自己」永远对不上，本会话新建的总 issue 认不出来（2026-11-15 复盘）。
 */
const SWEEPER_GH_BIN = `${process.env.HOME}/.local/share/sweeper-gh/bin`;
export const toGhEnv = (env = process.env, sweeperBin = SWEEPER_GH_BIN) => ({
  ...env,
  PATH: String(env.PATH ?? '').split(delimiter).filter((d) => d && d !== sweeperBin).join(delimiter),
});

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase());

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`);
    error.code = 'MISSING_INSTALLATION';
    throw error;
  }
  return getInstallationToken(owner, options);
}

/** App 令牌下 GraphQL viewer 是机器人，过滤本人建的 issue/PR 时换回用户登录名。 */
export function resolveHumanViewer(rawViewer, env = process.env) {
  const fallback = (env.APPROVE_EXEC_OWNER || DEFAULT_OWNER).toLowerCase();
  const value = String(rawViewer ?? '').trim().toLowerCase();
  if (!value || value.endsWith('[bot]') || value === 'praisebuild') return fallback;
  return value;
}

/** 跨仓查询结束后统一选定过滤用登录名：优先复用真实个人查询缓存的 viewer，避免 App 仓先查时锁定默认值。 */
export function resolveBatchViewer(viewers, { gh = defaultGh, env = process.env } = {}) {
  const real = gh?.getPersonalViewer?.();
  if (real) return real.toLowerCase();
  const first = [...(viewers ?? [])].find(Boolean)?.toLowerCase() ?? null;
  return first ?? resolveHumanViewer(null, env);
}

export function coveredCharterExclusions() {
  const repos = APP_CONFIG[GH_APP]?.repositories ?? {};
  const terms = [];
  for (const [owner, scope] of Object.entries(repos)) {
    if (scope === '*') terms.push(`-user:${owner}`);
    else if (Array.isArray(scope)) for (const repo of scope) terms.push(`-repo:${repo}`);
  }
  return terms;
}

export function createGhClient({ exec = execFileSync, env = process.env, getToken } = {}) {
  const envCache = new Map();
  const baseEnv = toGhEnv(env);
  let personalViewer = null;
  const recordPersonalViewer = (login) => {
    const value = String(login ?? '').trim().toLowerCase();
    if (value && !value.endsWith('[bot]') && value !== 'praisebuild') personalViewer = value;
  };
  const envFor = (owner, repo = '') => {
    const targetOwner = owner || (repo ? repo.split('/')[0] : (env.APPROVE_EXEC_OWNER || DEFAULT_OWNER));
    const key = `${targetOwner.toLowerCase()}\0${String(repo ?? '').toLowerCase()}`;
    if (!envCache.has(key)) {
      envCache.set(key, ghEnvFor(targetOwner, {
        app: GH_APP,
        repository: repo,
        env: baseEnv,
        getToken: getToken ?? resolveAppToken,
      }));
    }
    return envCache.get(key);
  };
  return {
    getPersonalViewer() {
      return personalViewer;
    },
    setPersonalViewer(login) {
      recordPersonalViewer(login);
    },
    isPersonal(owner, repo = '') {
      return !envFor(owner, repo).GH_APP;
    },
    gql(query, { owner, repo = '', personal = false } = {}) {
      // 非 App 仓主补查等必须走个人身份的调用使用 personalGhEnv，其余均走 ghEnvFor(PraiseBuild)
      const childEnv = personal ? personalGhEnv(baseEnv) : envFor(owner, repo);
      try {
        const raw = withGithubRetry(() => exec('gh', ['api', 'graphql', '-f', `query=${query}`], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv }));
        const parsed = JSON.parse(raw);
        if (!childEnv.GH_APP && parsed?.data?.viewer?.login) recordPersonalViewer(parsed.data.viewer.login);
        return parsed;
      } catch (err) {
        // 部分号查不到时 gh 退出码非 0，但 stdout 里仍有其余结果。
        const partial = tryJson(String(err.stdout ?? ''));
        if (partial?.data) {
          if (!childEnv.GH_APP && partial.data.viewer?.login) recordPersonalViewer(partial.data.viewer.login);
          return partial;
        }
        throw new Error(`GitHub 查询失败：${String(err.stderr ?? err.message).trim().split('\n')[0]}`);
      }
    },
    fetchCharterComments(repo, number) {
      const owner = String(repo ?? '').split('/')[0];
      const childEnv = envFor(owner, repo);
      const raw = withGithubRetry(() => exec('gh', ['api', '--paginate', `repos/${repo}/issues/${number}/comments?per_page=100`,
        '--jq', '.[] | select(.body | contains("approve-exec:charter")) | {id, user: {login: .user.login}, body}'],
      { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv }));
      return raw.split('\n').filter(Boolean).map(tryJson).filter(Boolean);
    },
  };
}

const defaultGh = createGhClient();

function gql(query, opts) {
  return defaultGh.gql(query, opts);
}

const PR_FIELDS = (n, repo) => `number title url state isDraft author { login } createdAt mergedAt updatedAt reviewDecision body headRefOid
  reviewThreads(first: 100) { nodes { isResolved } }
  closingIssuesReferences(first: 20) { nodes { number repository { nameWithOwner } } }
  ${selectReviewReport(repo) ? 'reviews(last: 100) { nodes { author { __typename login } body } }' : ''}
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename
    ... on CheckRun { name status conclusion isRequired(pullRequestNumber: ${n}) }
    ... on StatusContext { context state isRequired(pullRequestNumber: ${n}) } } } } } } }`;

const SUB_ISSUE_FIELDS = `number title state repository { nameWithOwner }
  closedByPullRequestsReferences(includeClosedPrs: true, first: 30) { nodes { number title url state repository { nameWithOwner } } }
  subIssues(first: 20) {
    nodes {
      number title state repository { nameWithOwner }
      closedByPullRequestsReferences(includeClosedPrs: true, first: 20) { nodes { number title url state repository { nameWithOwner } } }
    }
  }`;

function gqlRepo(owner, name, inner, gh = defaultGh) {
  const repo = `${owner}/${name}`;
  const viewerClause = gh.isPersonal(owner, repo) ? 'viewer { login } ' : '';
  return gh.gql(`query { ${viewerClause}repository(owner: "${owner}", name: "${name}") { ${inner} } }`, { owner, repo });
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** 每个仓一次查询：PR 全量状态 + 依赖 issue 的开关状态。号多时按 40 个一组。 */
export function fetchRepo(repo, prNumbers, issueNumbers, { gh = defaultGh, env = process.env } = {}) {
  const [owner, name] = repo.split('/');
  const prs = new Map();
  const issues = new Map();
  const prsAll = [...new Set(prNumbers)];
  const issuesAll = [...new Set(issueNumbers)];
  if (!prsAll.length && !issuesAll.length) return { viewer: null, prs, issues };
  const prChunks = prsAll.length ? chunk(prsAll, 40) : [[]];
  const issueChunks = issuesAll.length ? chunk(issuesAll, 40) : [[]];
  const n = Math.max(prChunks.length, issueChunks.length);
  for (let i = 0; i < n; i++) {
    const pns = prChunks[i] ?? [];
    const ins = issueChunks[i] ?? [];
    const parts = [
      ...pns.map((num) => `p${num}: pullRequest(number: ${num}) { ${PR_FIELDS(num, repo)} }`),
      ...ins.map((num) => `i${num}: issue(number: ${num}) { number title state }`),
    ];
    if (!parts.length) continue;
    const res = gqlRepo(owner, name, parts.join('\n'), gh).data ?? {};
    const data = res.repository ?? {};
    for (const num of pns) prs.set(num, data[`p${num}`] ?? null);
    for (const num of ins) issues.set(num, data[`i${num}`] ?? null);
  }
  return { viewer: gh.getPersonalViewer() ?? resolveHumanViewer(null, env), prs, issues };
}

// GraphQL 部分返回时，缺失仓库的节点不能借用父仓拼链接。
const hasRepository = (node) => Boolean(node?.repository?.nameWithOwner && node.number);

function toClosedBy(node) {
  return (node?.closedByPullRequestsReferences?.nodes ?? []).filter(hasRepository).map((p) => ({ repo: p.repository.nameWithOwner, number: p.number }));
}

function toNested(node) {
  return (node?.subIssues?.nodes ?? []).filter(hasRepository).map((n) => ({
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    state: n.state,
    closedBy: toClosedBy(n),
  }));
}

/** 总 issue → 子 issue（含下一层修正 issue）和它们关闭关联的 PR。同仓多个总 issue 一次查。 */
export function fetchParentTrees(repo, numbers, gh = defaultGh) {
  const [owner, name] = repo.split('/');
  const uniq = [...new Set(numbers)];
  if (!uniq.length) return [];
  const first = gqlRepo(owner, name, uniq.map((n) => `t${n}: issue(number: ${n}) {
    number title state body
    subIssues(first: 50) { pageInfo { hasNextPage endCursor } nodes { ${SUB_ISSUE_FIELDS} } }
  }`).join('\n'), gh).data?.repository ?? {};
  return uniq.map((n) => {
    const issue = first[`t${n}`];
    if (!issue) return { repo, number: n, title: '', state: '', subIssues: [], missing: true };
    let nodes = [...(issue.subIssues?.nodes ?? [])];
    let page = issue.subIssues?.pageInfo;
    while (page?.hasNextPage) {
      const more = gqlRepo(owner, name, `t${n}: issue(number: ${n}) {
        subIssues(first: 50, after: "${page.endCursor}") { pageInfo { hasNextPage endCursor } nodes { ${SUB_ISSUE_FIELDS} } }
      }`, gh).data?.repository?.[`t${n}`];
      nodes = nodes.concat(more?.subIssues?.nodes ?? []);
      page = more?.subIssues?.pageInfo;
    }
    return {
      repo,
      number: n,
      title: issue.title,
      state: issue.state,
      missing: false,
      planChanges: selectPlanChanges(issue.body),
      subIssues: nodes.filter(hasRepository).map((s) => ({
        repo: s.repository.nameWithOwner,
        number: s.number,
        title: s.title,
        state: s.state,
        closedBy: toClosedBy(s),
        nested: toNested(s),
      })),
    };
  });
}

/** 一个 issue 上带运行章程标记的评论，按 REST 的形状返回（id、user.login、body），给 selectCharter 用。翻页读全，章程可能埋在很多评论前面。 */
function fetchCharterComments(repo, number) {
  return defaultGh.fetchCharterComments(repo, number);
}

/**
 * 运行章程把本会话记成 lead 的总 issue。批准执行把章程写成总 issue 上的一条评论，lead 换人时新 lead 发新章程。
 * 接替的 lead 没有「批准执行 owner/repo#n」入口消息，只能靠它认（2026-11-26 复盘：接替的 lead 只被认出自己派过的两三个子 issue）。
 * 先按会话 id 搜带「总issue」标签的 issue 的评论（和对账任务认总 issue 的口径一致），再逐个读章程：
 * 只认本人或 PraiseBuild 发的最新一条合法章程，旧 lead 留下的章程不算。
 */
/**
 * 章程搜索的结果 → 候选 issue（纯函数）。gql 在 GitHub 部分失败时仍会返回拿到的那部分 data；
 * 这里缺了账号或搜索结果就报错，不当成「没搜到」：否则接替的 lead 会被悄悄说成没领总 issue。
 */
export function toCharterCandidates(data) {
  if (!data?.viewer?.login || !Array.isArray(data?.search?.nodes)) throw new Error('GitHub 查询失败：运行章程搜索没有返回完整结果（缺账号或搜索结果），这次认不了本会话领的总 issue');
  return data.search.nodes;
}

export function fetchCharterRoots(leadId, { gh = defaultGh, env = process.env } = {}) {
  if (!ID_RE.test(String(leadId ?? ''))) return [];
  const seen = new Set();
  const roots = [];
  const checkCandidates = (candidates, authors) => {
    for (const node of candidates) {
      const repo = node?.repository?.nameWithOwner;
      if (!repo || !node.number) continue;
      const key = issueKey(repo, node.number);
      if (seen.has(key)) continue;
      seen.add(key);
      if (isCharterLead(gh.fetchCharterComments(repo, node.number), authors, leadId)) roots.push({ repo, number: node.number });
    }
  };
  // 先以个人身份补查 PraiseBuild 未覆盖的仓（如 makecindy/cindy、xindong/xdmaker），同时拿到真实个人 viewer 登录名复用给后续过滤
  const excludedScope = coveredCharterExclusions().join(' ');
  const otherRes = gh.gql(`query { viewer { login } search(query: "${excludedScope} \\"${leadId}\\" in:comments is:issue label:总issue", type: ISSUE, first: 20) {
    nodes { ... on Issue { number repository { nameWithOwner } } } } }`, { personal: true }).data ?? {};
  const humanLogin = resolveHumanViewer(otherRes.viewer?.login, env);
  if (otherRes.viewer?.login) gh.setPersonalViewer(otherRes.viewer.login);
  const authors = new Set([humanLogin, 'praisebuild[bot]']);
  for (const owner of INSTALLATION_OWNERS) {
    const res = gh.gql(`query { search(query: "user:${owner} \\"${leadId}\\" in:comments is:issue label:总issue", type: ISSUE, first: 20) {
      nodes { ... on Issue { number repository { nameWithOwner } } } } }`, { owner }).data ?? {};
    checkCandidates(toCharterCandidates({ viewer: { login: humanLogin }, search: res.search }), authors);
  }
  checkCandidates(toCharterCandidates(otherRes), authors);
  return roots;
}

/** issue 的标题、作者、状态和所属总 issue（判断领取凭据指向哪个总 issue、新建/关闭是不是真的）。查不到（例如号是 PR）记 null。 */
export function fetchIssueMeta(repo, numbers, { gh = defaultGh, env = process.env } = {}) {
  const [owner, name] = repo.split('/');
  const out = new Map();
  for (const part of chunk([...new Set(numbers)], 40)) {
    const res = gqlRepo(owner, name, part.map((n) => `m${n}: issue(number: ${n}) {
      number title state createdAt author { login }
      parent { number title repository { nameWithOwner } }
      timelineItems(itemTypes: [CLOSED_EVENT], last: 10) { nodes { ... on ClosedEvent { createdAt actor { login } } } }
    }`).join('\n'), gh);
    for (const n of part) {
      const m = res.data?.repository?.[`m${n}`] ?? null;
      out.set(n, m && { ...m, closedEvents: m.timelineItems?.nodes ?? [] });
    }
  }
  return { viewer: gh.getPersonalViewer() ?? resolveHumanViewer(null, env), issues: out };
}

/** 不属于总 issue 的单个 issue，按子 issue 的字段查（关闭关联的 PR、修正 issue），好用同一套行逻辑。 */
function fetchIssueNodes(repo, numbers) {
  const [owner, name] = repo.split('/');
  const uniq = [...new Set(numbers)];
  if (!uniq.length) return [];
  const data = gqlRepo(owner, name, uniq.map((n) => `s${n}: issue(number: ${n}) { ${SUB_ISSUE_FIELDS} }`).join('\n')).data?.repository ?? {};
  return uniq.map((n) => data[`s${n}`]).filter(Boolean).map((s) => ({
    repo,
    number: s.number,
    title: s.title,
    state: s.state,
    closedBy: toClosedBy(s),
    nested: toNested(s),
  }));
}

/** 合并后 QA 修正 PR 指向的原 PR 号；不是 QA 修正 PR 返回 null。 */
export function selectQaOrigin(pr) {
  const m = String(pr?.title ?? '').match(QA_TITLE_RE) ?? String(pr?.body ?? '').match(QA_BODY_RE);
  return m ? Number(m[1]) : null;
}

/** 从已知 PR 出发，收齐挂在它们后面的 QA 修正 PR（QA 修正的 QA 修正也算）。返回 QA PR 号 → 原 PR 号。 */
export function selectQaChain(knownNumbers, qaPrs) {
  const known = new Set(knownNumbers);
  const chain = new Map();
  for (let grew = true; grew;) {
    grew = false;
    for (const { number, origin } of qaPrs) {
      if (chain.has(number) || !known.has(origin) || number === origin) continue;
      chain.set(number, origin);
      known.add(number);
      grew = true;
    }
  }
  return chain;
}

function searchQaPrs(repo) {
  const [owner] = repo.split('/');
  const found = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const after = cursor ? `, after: "${cursor}"` : '';
    const res = gql(`query { search(query: "repo:${repo} is:pr in:title \\"QA #\\"", type: ISSUE, first: 100${after}) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest { number title body } }
    } }`, { owner, repo }).data?.search;
    for (const n of res?.nodes ?? []) {
      const origin = selectQaOrigin(n);
      if (origin) found.push({ number: n.number, origin });
    }
    if (!res?.pageInfo?.hasNextPage) break;
    cursor = res.pageInfo.endCursor;
  }
  return found;
}

/** 每个仓搜一次 QA 修正 PR，挂到 byRepo 里已有的 PR 后面。返回 `repo#QA 号` → 原 PR 号。 */
function collectQaPrs(byRepo) {
  const qaOrigins = new Map();
  for (const w of byRepo.values()) {
    if (!w.prs.size) continue;
    for (const [number, origin] of selectQaChain([...w.prs], searchQaPrs(w.repo))) {
      w.prs.add(number);
      qaOrigins.set(issueKey(w.repo, number), origin);
    }
  }
  return qaOrigins;
}

const toQaName = (origin, title) => `QA 修 #${origin}：${toTaskName(String(title ?? '').replace(QA_TITLE_RE, '').trim(), 12)}`;

/** 同仓搜正文带「任务 issue」的 PR，只留下指向本次子 issue / 修正 issue 的。 */
function searchTaskPrs(repo, issueKeys) {
  const [owner] = repo.split('/');
  const found = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const after = cursor ? `, after: "${cursor}"` : '';
    const res = gql(`query { search(query: "repo:${repo} is:pr 任务 issue", type: ISSUE, first: 100${after}) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest { number body } }
    } }`, { owner, repo }).data?.search;
    for (const n of res?.nodes ?? []) {
      const task = String(n?.body ?? '').match(TASK_LINE_RE);
      if (!task) continue;
      const key = issueKey(task[1], task[2]);
      if (issueKeys.has(key)) found.push({ repo, number: n.number, taskIssue: { repo: task[1], number: Number(task[2]) } });
    }
    if (!res?.pageInfo?.hasNextPage) break;
    cursor = res.pageInfo.endCursor;
  }
  return found;
}

export function parseIssueArgs(argv) {
  const refs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--issue') continue;
    const v = argv[++i];
    const m = String(v ?? '').match(ISSUE_ARG_RE);
    if (!m) throw new UsageError(`--issue 必须是 owner/repo#号（当前：${v}）`);
    refs.push({ repo: m[1], number: Number(m[2]) });
  }
  return refs;
}

function leadUserTexts(db, leadId) {
  return sql(db, `SELECT content FROM messages WHERE session_id = '${leadId}' AND role = 'user'`).map((r) => userText(r.content));
}

/** 每个收到过本会话消息的会话：第一条用户消息（派出时就是开工消息）、它的发送方和会话状态。 */
function selectKickoffs(db, children) {
  return children.map((s) => {
    const first = sql(db, `SELECT content, json_extract(agent_meta, '$.origin.senderSessionId') AS sender FROM messages
      WHERE session_id = '${s.id}' AND role = 'user' ORDER BY created_at ASC LIMIT 1`)[0];
    return { id: s.id, text: userText(first?.content), sender: first?.sender ?? null, status: s.status };
  });
}

/** 旧台账里登记的执行会话 → Cindy 里的状态。 */
function selectSessionStatus(db, ids) {
  const ok = [...new Set(ids)].filter((id) => ID_RE.test(String(id ?? '')));
  if (!ok.length) return new Map();
  return new Map(sql(db, `SELECT id, status FROM sessions WHERE id IN (${ok.map((id) => `'${id}'`).join(', ')})`).map((r) => [r.id, r.status]));
}

/** 本会话 Bash 里跑过的 gh issue 相关命令，和它们的输出配对。 */
function sessionGhCalls(db, leadId) {
  return sql(db, `SELECT u.content AS use, u.created_at AS from_ms, r.content AS result, r.created_at AS to_ms FROM messages u
    LEFT JOIN messages r ON r.session_id = u.session_id AND r.role = 'tool_result' AND r.tool_use_id = json_extract(u.content, '$.toolUseId')
    WHERE u.session_id = '${leadId}' AND u.role = 'tool_use'
      AND json_extract(u.content, '$.toolName') LIKE '%Bash'
      AND (u.content LIKE '%gh issue%' OR u.content LIKE '%/issues%')`)
    .map((r) => ({ command: tryJson(r.use)?.input?.command ?? '', output: r.result ?? '', from: Number(r.from_ms), to: r.to_ms == null ? null : Number(r.to_ms) }));
}

function uniqueRefs(refs) {
  const map = new Map();
  for (const r of refs) {
    if (!r?.repo || !r?.number) continue;
    map.set(issueKey(r.repo, r.number), { repo: r.repo, number: r.number });
  }
  return [...map.values()];
}

// collect

function collectSessionPrs({ db, lead, items, children, leadRepo }) {
  const prs = new Map();
  const addPr = (ref, info = {}) => {
    const key = ref.toLowerCase();
    const cur = prs.get(key) ?? { ref };
    prs.set(key, { ref: cur.ref, name: cur.name || info.name, issue: cur.issue ?? info.issue ?? null, fromLedger: cur.fromLedger || Boolean(info.fromLedger) });
  };
  const itemBySession = new Map(items.filter((i) => i.session_id).map((i) => [i.session_id, i]));
  for (const item of items) {
    const pr = item.checkpoint?.pr ?? item.pr;
    if (pr) addPr(`${item.repo}#${pr}`, { issue: splitRef(item.ref), name: toSessionTaskName(item.session_title) || toTaskName(item.title), fromLedger: true });
  }
  const idleChildren = [];
  for (const s of children) {
    const item = itemBySession.get(s.id);
    const refs = new Set(sessionPrRefs(db, s));
    const titlePr = toTitlePr(s.title);
    const fallbackRepo = item?.repo ?? leadRepo;
    if (titlePr && fallbackRepo && ![...refs].some((r) => r.endsWith(`#${titlePr}`))) refs.add(`${fallbackRepo}#${titlePr}`);
    const sessionName = toSessionTaskName(s.title);
    for (const ref of refs) {
      const own = refs.size === 1 || splitRef(ref).number === Number(titlePr);
      addPr(ref, { name: (own && sessionName) || (item ? toTaskName(item.title) : ''), issue: item ? splitRef(item.ref) : null });
    }
    if (!refs.size && s.status === 'active' && !item) idleChildren.push(s);
  }
  for (const ref of sessionPrRefs(db, lead)) addPr(ref, {});
  return { prs, idleChildren };
}

function fetchByRepo(byRepo) {
  const fetched = new Map();
  for (const [key, w] of byRepo) fetched.set(key, fetchRepo(w.repo, [...w.prs], [...w.issues]));
  return fetched;
}

function wantRepo(byRepo, repo) {
  const key = repo.toLowerCase();
  if (!byRepo.has(key)) byRepo.set(key, { repo, prs: new Set(), issues: new Set() });
  return byRepo.get(key);
}

function toFetchedPrRow(info, pr, repo, number) {
  if (!pr) return { pr: { repo, number }, issue: info.issue, name: info.name, stage: '读不到', ci: '—', review: '—', next: 'GitHub 上查不到这个 PR' };
  const task = pr.body?.match(TASK_LINE_RE);
  const closing = (pr.closingIssuesReferences?.nodes ?? []).map((n) => ({ repo: n.repository?.nameWithOwner ?? repo, number: n.number }));
  const issue = info.issue ?? (task ? { repo: task[1], number: Number(task[2]) } : closing[0] ?? null);
  return {
    pr: { repo, number, url: pr.url },
    issue,
    name: info.name || toTaskName(pr.title),
    createdAt: pr.createdAt,
    mergedAt: pr.mergedAt,
    updatedAt: pr.updatedAt,
    taskIssue: task ? { repo: task[1], number: Number(task[2]) } : null,
    closingIssues: closing,
    ...toPrStatus(pr, repo),
  };
}

const isRootIssue = (issue) => String(issue?.title ?? '').startsWith('[总]');

/**
 * 领取凭据 → 本会话领的总 issue；本会话新建/关闭的 issue → 另列（纯函数）。
 * meta：issueKey → GitHub 上的 { title, state, author, parent }；查不到的号（PR 号、删了的）不算。
 * 运行章程和台账的总 issue（都从 ledgerRoots 传进来）、批准执行入口、开工消息指向的 issue：是 [总] 就领它，是子 issue 就只列这个子 issue（另列）。
 * 新建的：作者是自己、GitHub 建立时间落在那次调用的时间窗里才算；新建的 [总] 算领了，其余另列。
 * 关闭的：GitHub 上确实关着，而且时间线上有一次关闭事件，操作人是自己、时间落在那次调用的时间窗里，才算，另列。
 * 本会话明确用批准执行入口领的总 issue，不管谁建的都算领了。
 */
export function toClaimedParents({ ledgerRoots = [], claimRefs = [], created = [], closed = [], meta, viewer }) {
  const parents = new Map();
  const sessionIssues = new Map();
  const add = (map, ref) => { if (ref?.repo && ref.number) map.set(issueKey(ref.repo, ref.number), { repo: ref.repo, number: Number(ref.number) }); };
  const metaOf = (ref) => meta.get(issueKey(ref.repo, ref.number)) ?? null;
  // 凭据指向子 issue 时只算这个子 issue，不把它的总 issue 整个算成领了（2026-11-07 复盘：只做过 #1309 却把 #1306 全列成自己的）。
  // 它属于另一个已领的总 issue 时（如开工消息指向的子 issue），出表前会并进那个总 issue 的段。
  for (const ref of [...ledgerRoots, ...claimRefs]) {
    const m = metaOf(ref);
    if (isRootIssue(m)) add(parents, ref);
    else if (m) add(sessionIssues, ref);
  }
  for (const ref of created) {
    const m = metaOf(ref);
    if (!m || !viewer || String(m.author?.login ?? '').toLowerCase() !== viewer) continue;
    if (!isWithinCall(m.createdAt, ref.windows)) continue;
    add(isRootIssue(m) ? parents : sessionIssues, ref);
  }
  for (const ref of closed) {
    const m = metaOf(ref);
    if (m?.state !== 'CLOSED' || !viewer) continue;
    const mine = (m.closedEvents ?? []).some((e) => String(e?.actor?.login ?? '').toLowerCase() === viewer && isWithinCall(e.createdAt, ref.windows));
    if (mine) add(sessionIssues, ref);
  }
  for (const k of parents.keys()) sessionIssues.delete(k);
  return { parents: [...parents.values()], sessionIssues: [...sessionIssues.values()] };
}

function selectParentRefs({ explicit, db, lead, leadRepo, ledgers, kickoffs }) {
  const ops = selectSessionIssueOps(sessionGhCalls(db, lead.id), leadRepo);
  const ledgerRoots = explicit.length ? [] : [...fetchCharterRoots(lead.id), ...ledgers.map((l) => l.root?.ref).filter(Boolean).map(splitRef)];
  const claimRefs = explicit.length ? [] : selectClaimRefs({ userTexts: leadUserTexts(db, lead.id), kickoffTexts: kickoffs.map((k) => k.text) });
  const all = uniqueRefs([...ledgerRoots, ...claimRefs, ...ops.created, ...ops.closed]);
  const meta = new Map();
  const viewers = [];
  const byRepo = new Map();
  for (const r of all) wantRepo(byRepo, r.repo).issues.add(r.number);
  for (const { repo, issues } of byRepo.values()) {
    const res = fetchIssueMeta(repo, [...issues]);
    if (res.viewer) viewers.push(res.viewer);
    for (const [n, m] of res.issues) meta.set(issueKey(repo, n), m);
  }
  const viewer = byRepo.size ? resolveBatchViewer(viewers) : null;
  const claimed = toClaimedParents({ ledgerRoots, claimRefs, created: ops.created, closed: ops.closed, meta, viewer });
  return { parents: explicit.length ? uniqueRefs(explicit) : claimed.parents, sessionIssues: claimed.sessionIssues };
}

export function collectParentSections({ parents, sessionPrs, fetched, viewer, startedKeys, waitingNotes, qaOrigins = new Map() }) {
  const sections = [];
  const usedPrs = new Set();
  const addToSub = (map, key, row) => {
    if (!key) return;
    const list = map.get(key) ?? [];
    if (row.pr && list.some((r) => r.pr && issueKey(r.pr.repo, r.pr.number) === issueKey(row.pr.repo, row.pr.number))) return;
    list.push(row);
    map.set(key, list);
    if (row.pr) usedPrs.add(issueKey(row.pr.repo, row.pr.number));
  };
  const skipSessionNoise = (info, pr, fromGithub) =>
    !fromGithub && pr && info && !info.fromLedger && viewer && pr.author?.login?.toLowerCase() !== viewer;

  for (const parent of parents) {
    const subIssues = parent.subIssues ?? [];
    const parentByNested = mapNestedToParent(subIssues);
    const subIssueKeys = new Set(subIssues.map((s) => issueKey(s.repo, s.number)));
    const prRowsBySubKey = new Map();
    const seen = new Set();
    const consider = (repo, number, info, fromGithub, hintIssue = null) => {
      const k = issueKey(repo, number);
      if (usedPrs.has(k) || (seen.has(k) && !hintIssue)) return;
      const pr = fetched.get(repo.toLowerCase())?.prs.get(number);
      if (skipSessionNoise(info, pr, fromGithub)) return;
      const row = toFetchedPrRow(info ?? { ref: `${repo}#${number}` }, pr, repo, number);
      const key = resolveIssueForPr({
        taskIssue: row.taskIssue ?? info?.issue ?? null,
        closingIssues: [...(row.closingIssues ?? []), hintIssue].filter(Boolean),
        parentByNested,
        subIssueKeys,
      });
      if (key) {
        seen.add(k);
        addToSub(prRowsBySubKey, key, row);
      }
    };
    for (const info of sessionPrs.values()) {
      const { repo, number } = splitRef(info.ref);
      consider(repo, number, info, false);
    }
    for (const sub of subIssues) {
      for (const p of sub.closedBy) consider(p.repo, p.number, sessionPrs.get(issueKey(p.repo, p.number)), true, { repo: sub.repo, number: sub.number });
      for (const n of sub.nested) {
        for (const p of n.closedBy) consider(p.repo, p.number, sessionPrs.get(issueKey(p.repo, p.number)), true, { repo: n.repo, number: n.number });
      }
    }
    // 另列段可能跨仓：每个涉及的仓都扫一遍查到的 PR（正文「任务 issue」行搜到的 PR 只在这里对上）。
    const sectionRepos = new Map([parent.repo, ...subIssues.flatMap((s) => [s.repo, ...(s.nested ?? []).map((n) => n.repo)])].map((r) => [r.toLowerCase(), r]));
    for (const [key, repo] of sectionRepos) {
      for (const [number] of fetched.get(key)?.prs ?? []) consider(repo, number, sessionPrs.get(issueKey(repo, number)), true);
    }
    // QA 修正 PR 跟着原 PR 走：原 PR 落在哪个子 issue，它就排在哪个子 issue 下面。
    for (let grew = true; grew;) {
      grew = false;
      for (const [qaKey, origin] of qaOrigins) {
        if (usedPrs.has(qaKey)) continue;
        const { repo, number } = splitRef(qaKey);
        const originKey = issueKey(repo, origin);
        const subKey = [...prRowsBySubKey].find(([, list]) => list.some((r) => r.pr && issueKey(r.pr.repo, r.pr.number) === originKey))?.[0];
        if (!subKey) continue;
        const pr = fetched.get(repo.toLowerCase())?.prs.get(number);
        const row = toFetchedPrRow({ ref: qaKey, name: pr ? toQaName(origin, pr.title) : '' }, pr, repo, number);
        addToSub(prRowsBySubKey, subKey, row);
        grew = true;
      }
    }
    const rows = buildIssueRows({ subIssues, prRowsBySubKey, startedKeys, waitingNotes });
    sections.push(parent.sessionIssues
      ? { root: null, rows, stats: null, label: parents.some((p) => !p.sessionIssues) ? SESSION_ISSUES_LABEL : SESSION_ISSUES_ALONE_LABEL }
      : { root: { repo: parent.repo, number: parent.number }, rows, stats: toIssueStats(parent, subIssues, rows), planChanges: parent.planChanges });
  }
  // 对不上领了的总 issue 的会话 PR 不列（用户 2026-11-07 定：只汇总领了的总 issue）。
  return { sections };
}

export function collect({ db, lead, ledgers, nowMs, parentRefs = [] }) {
  const leadRepo = ledgers[0]?.root?.ref?.split('#')[0] ?? selectOriginRepo(lead.working_dir);
  const items = ledgers.flatMap((l) => Object.values(l.items ?? {}));
  const children = childSessions(db, lead.id);
  const firstMessages = selectKickoffs(db, children);
  const kickoffs = selectOwnKickoffs(firstMessages, lead.id);
  const dispatched = selectDispatched(children, firstMessages, lead.id, new Set(items.map((i) => i.session_id).filter(Boolean)));
  const { prs, idleChildren } = collectSessionPrs({ db, lead, items, children: dispatched, leadRepo });
  const leadTitle = String(lead.title ?? '').replace(/\s*丨.*$/, '');
  const explicitParents = uniqueRefs(parentRefs);
  const { parents, sessionIssues } = selectParentRefs({ explicit: explicitParents, db, lead, leadRepo, ledgers, kickoffs });
  const sessionStatus = selectSessionStatus(db, items.map((i) => i.session_id).filter(Boolean));
  const startedKeys = selectStartedIssueKeys({ kickoffs, ledgerItems: items, sessionStatus });

  const byRepo = new Map();
  for (const { ref } of prs.values()) { const { repo, number } = splitRef(ref); wantRepo(byRepo, repo).prs.add(number); }
  for (const item of items) for (const dep of item.hard_deps ?? []) { const { repo, number } = splitRef(dep); wantRepo(byRepo, repo).issues.add(number); }

  let trees = [];
  if (parents.length) {
    const byParentRepo = new Map();
    for (const p of parents) {
      if (!byParentRepo.has(p.repo.toLowerCase())) byParentRepo.set(p.repo.toLowerCase(), { repo: p.repo, numbers: [] });
      byParentRepo.get(p.repo.toLowerCase()).numbers.push(p.number);
    }
    trees = [...byParentRepo.values()].flatMap((g) => fetchParentTrees(g.repo, g.numbers));
    const found = new Set(trees.filter((t) => !t.missing).map((t) => issueKey(t.repo, t.number)));
    const missing = parents.filter((p) => !found.has(issueKey(p.repo, p.number)));
    if (missing.length) throw new Error(`GitHub 上查不到总 issue ${missing.map((p) => `${p.repo}#${p.number}`).join('、')}`);
    trees = trees.filter((t) => !t.missing);
  }

  // 本会话新建/关闭、又不在领了的总 issue 里的 issue，另列一段。
  const claimedKeys = new Set();
  for (const t of trees) {
    claimedKeys.add(issueKey(t.repo, t.number));
    for (const s of t.subIssues) {
      claimedKeys.add(issueKey(s.repo, s.number));
      for (const n of s.nested) claimedKeys.add(issueKey(n.repo, n.number));
    }
  }
  const looseByRepo = new Map();
  for (const r of sessionIssues) {
    if (claimedKeys.has(issueKey(r.repo, r.number))) continue;
    const g = looseByRepo.get(r.repo.toLowerCase()) ?? { repo: r.repo, numbers: [] };
    g.numbers.push(r.number);
    looseByRepo.set(r.repo.toLowerCase(), g);
  }
  const looseIssues = [...looseByRepo.values()].flatMap((g) => fetchIssueNodes(g.repo, g.numbers));
  const sectionParents = [...trees];
  if (looseIssues.length) sectionParents.push({ repo: looseIssues[0].repo, number: null, sessionIssues: true, subIssues: looseIssues });

  const taskByRepo = new Map();
  for (const t of sectionParents) {
    for (const s of t.subIssues) {
      for (const item of [s, ...s.nested]) {
        const key = item.repo.toLowerCase();
        const group = taskByRepo.get(key) ?? { repo: item.repo, keys: new Set() };
        group.keys.add(issueKey(item.repo, item.number));
        taskByRepo.set(key, group);
      }
      for (const p of [...s.closedBy, ...s.nested.flatMap((n) => n.closedBy)]) wantRepo(byRepo, p.repo).prs.add(p.number);
    }
  }
  for (const { repo, keys } of taskByRepo.values()) {
    for (const hit of searchTaskPrs(repo, keys)) wantRepo(byRepo, hit.repo).prs.add(hit.number);
  }

  const qaOrigins = collectQaPrs(byRepo);
  const fetched = fetchByRepo(byRepo);
  const viewer = fetched.size ? resolveBatchViewer([...fetched.values()].map((r) => r.viewer)) : null;

  if (sectionParents.length) {
    const { sections } = collectParentSections({ parents: sectionParents, sessionPrs: prs, fetched, viewer, startedKeys, waitingNotes: selectWaitingNotes(items), qaOrigins });
    if (sections.length === 1 && sections[0].root) {
      return {
        leadTitle,
        roots: [{ repo: trees[0].repo, number: trees[0].number }],
        rows: sections[0].rows,
        nowMs,
        issueStats: [sections[0].stats],
        planChanges: sections[0].planChanges,
      };
    }
    return {
      leadTitle,
      roots: trees.map((t) => ({ repo: t.repo, number: t.number })),
      rows: sections.flatMap((s) => s.rows),
      nowMs,
      issueStats: sections.map((s) => s.stats).filter(Boolean),
      sections,
      ...(trees.length ? {} : { notice: NO_ROOT_NOTICE }),
    };
  }

  const rows = [];
  const coveredIssues = new Set();
  for (const info of prs.values()) {
    const { repo, number } = splitRef(info.ref);
    const pr = fetched.get(repo.toLowerCase())?.prs.get(number);
    if (!pr) {
      rows.push({ pr: { repo, number }, issue: info.issue, name: info.name, stage: '读不到', ci: '—', review: '—', next: 'GitHub 上查不到这个 PR' });
      continue;
    }
    if (!info.fromLedger && viewer && pr.author?.login?.toLowerCase() !== viewer) continue;
    const row = toFetchedPrRow(info, pr, repo, number);
    if (row.issue) coveredIssues.add(`${row.issue.repo}#${row.issue.number}`.toLowerCase());
    rows.push(row);
  }
  // QA 修正 PR 的作者是 QA 的 App，不按本人作者过滤；原 PR 已经在表里才列。
  for (const [qaKey, origin] of qaOrigins) {
    const { repo, number } = splitRef(qaKey);
    if (!rows.some((r) => r.pr && issueKey(r.pr.repo, r.pr.number) === issueKey(repo, origin))) continue;
    const pr = fetched.get(repo.toLowerCase())?.prs.get(number);
    rows.push(toFetchedPrRow({ ref: qaKey, name: pr ? toQaName(origin, pr.title) : '' }, pr, repo, number));
  }
  for (const item of items) {
    if (coveredIssues.has(item.ref.toLowerCase()) || item.checkpoint?.pr || item.pr) continue;
    const openDeps = (item.hard_deps ?? []).filter((d) => { const { repo, number } = splitRef(d); return fetched.get(repo.toLowerCase())?.issues.get(number)?.state !== 'CLOSED'; });
    const next = openDeps.length ? `要等 ${openDeps.map((d) => `#${splitRef(d).number}`).join('、')} 先完成`
      : item.session_id && !['archived', 'closed'].includes(item.state) ? '会话已开工，还没开 PR' : '还没派会话';
    rows.push({ pr: null, issue: splitRef(item.ref), name: toTaskName(item.title), stage: '未开工', ci: '—', review: '—', next });
  }
  for (const s of idleChildren) rows.push({ pr: null, issue: null, name: toSessionTaskName(s.title) || toTaskName(s.title), stage: '未开工', ci: '—', review: '—', next: '会话已开工，还没开 PR' });

  return { leadTitle, roots: [], rows, nowMs, notice: NO_ROOT_NOTICE };
}

// main

/** 什么都没找到（纯函数）：没有行，也没有认出的总 issue。认出了总 issue、只是还没有子 issue 时照常出表，不能说成没认出。 */
export function isEmptyReport(report) {
  return !report.rows.length && !(report.roots ?? []).length;
}

async function main(argv) {
  const i = argv.indexOf('--session');
  const sessionId = i >= 0 ? argv[i + 1] : null;
  await loadSessionsLib();
  const db = selectNewestDb();
  const lead = selectLeadSession(db, sessionId);
  const report = collect({ db, lead, ledgers: selectLedgers(lead.id), nowMs: Date.now(), parentRefs: parseIssueArgs(argv) });
  if (isEmptyReport(report)) {
    process.stdout.write(`**进展｜${report.leadTitle}**\n没认出这个会话领的总 issue，也没找到它负责的 PR：运行章程、批准执行台账、它派出的会话、它自己开的 PR 里都没有。\n`);
    return 0;
  }
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : `${toMarkdown(report)}\n`);
  return 0;
}

// 经 ~/.claude/skills 软链调用时 argv[1] 是链接路径，要比真实路径。
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`progress: ${err.message}\n`);
    process.exitCode = err instanceof UsageError ? 2 : 1;
  }
}
