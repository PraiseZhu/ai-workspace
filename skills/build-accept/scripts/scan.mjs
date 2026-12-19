import { selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { DEFAULT_OWNER, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { hashObject, isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ghRunner, readComments, readRoot } from '../../approve-exec/scripts/lib/github.mjs';
import { parseIssueRef, PlanError, splitSections, toScList } from '../../approve-exec/scripts/lib/issue.mjs';
import { history } from './accept.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEDUP_RESULTS = new Set(['待人工手测', '不通过']);
/** lead 会话状态取这几种时算失联：已归档、找不到、设备离线。 */
const LEAD_LOST = new Set(['archived', 'not_found', 'offline']);
const BUILD_LOGIN = 'praisebuild[bot]';
const TRUSTED_AUTHORS = new Set(['praisezhu', BUILD_LOGIN]);
const MANUAL_PASS_VERDICT = /^\[BUILD\] (?:总 issue )?验收 · 第 \d+ 次：通过$/;
const ISSUE_REFERENCE = /(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\/?|(?:[\w.-]+\/[\w.-]+)?#\d+)/.source;
const TASK = new RegExp(`^任务 issue[：:][ \\t]*<?(${ISSUE_REFERENCE})`, 'mi');
const CLOSES = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[：:]?[ \\t]+<?(${ISSUE_REFERENCE})`, 'gi');
const DECLARED_PARENT = new RegExp(
  `^(?:[^·。，,]*?子\\s*issue[·，,：:\\s]+(?:属于\\s*)?)?(?:任务)?总\\s*issue(?:[：:]|\\s+)[\\s<\`]*?(${ISSUE_REFERENCE})`,
  'i',
);
const SC_CHECKBOX = /^(\s*[-*]\s*\[)[ xX](\]\s*(?:\*\*)?(SC\d+)\b)/;

/** 用搜索结果已有字段预筛：无子 issue 或仍有未关闭子 issue 直接跳过，字段缺失则安全回退。 */
export function prefilterSubIssues(issue) {
  if (issue?.state && issue.state !== 'open') return 'skip';
  const summary = issue?.sub_issues_summary;
  if (!summary || typeof summary !== 'object') return 'unknown';
  const { total, completed } = summary;
  if (!Number.isInteger(total) || !Number.isInteger(completed) || total < 0 || completed < 0) return 'unknown';
  if (total === 0 || completed < total) return 'skip';
  return 'ready';
}

function declaredParent(body, repo) {
  const clean = String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const line = clean.split(/\r?\n/).find((item) => item.trim());
  if (!line) return null;
  const head = line.replace(/^(?:>\s*)+/, '').trim();
  if (/^(?:独立|关联项)/.test(head)) return null;
  const match = DECLARED_PARENT.exec(head);
  if (!match) return null;
  const raw = match[1];
  try {
    return parseIssueRef(raw.startsWith('#') ? `${repo}${raw}` : raw).ref;
  } catch {
    return null;
  }
}

function matchesChildPull(rawBody, repo, childRef) {
  const body = String(rawBody ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const task = TASK.exec(body)?.[1];
  const refs = [...(task ? [task] : []), ...Array.from(body.matchAll(CLOSES), ([, value]) => value)];
  return refs.some((value) => {
    const target = parseIssueRef(value.startsWith('#') ? repo + value : value);
    return target.ref.toLowerCase() === childRef.toLowerCase();
  });
}

function linkedPulls(gh, issue) {
  const references = readComments(gh, `repos/${issue.repo}/issues/${issue.number}/timeline`);
  const seen = new Set();
  const prs = [];
  for (const event of references) {
    const src = event.source?.issue;
    if (event.event !== 'cross-referenced' || !src?.pull_request) continue;
    const link = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(src.pull_request.url);
    if (!link) throw new Error(`${issue.ref} 的关联 PR 地址无效`);
    const [, repo, number] = link;
    if (repo.toLowerCase() !== issue.repo.toLowerCase()) continue;
    const ref = `${repo}#${number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!matchesChildPull(src.body, repo, issue.ref)) continue;
    const pr = gh(['api', `repos/${repo}/pulls/${number}`]);
    prs.push({ ref, state: pr.state, merged: Boolean(pr.merged_at), head: pr.head?.sha, url: pr.html_url });
  }
  return prs.sort((a, b) => a.ref.localeCompare(b.ref));
}

function hasManualPassAfterHandoff(comments, handoffId) {
  return comments.some((comment) => {
    const author = comment.user?.login?.toLowerCase();
    if (!TRUSTED_AUTHORS.has(author)) return false;
    if (!Number.isFinite(comment.id) || comment.id <= handoffId) return false;
    const firstLine = String(comment.body ?? '').split(/\r?\n/, 1)[0];
    return MANUAL_PASS_VERDICT.test(firstLine);
  });
}

function markScs(body, heading, checks) {
  let section = '';
  let inFence = false;
  let inComment = false;
  return body.split(/(?<=\n)/).map((line) => {
    const visible = line.replace(/<!--.*?-->/g, '');
    if (inComment || visible.includes('<!--')) {
      inComment = !visible.includes('-->');
      return line;
    }
    if (/^\s*```/.test(visible)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    if (visible.startsWith('## ')) section = visible.slice(3).trim();
    if (section !== heading) return line;
    return line.replace(SC_CHECKBOX, (match, before, after, id) => {
      if (!checks.has(id)) return match;
      return `${before}${checks.get(id) ? 'x' : ' '}${after}`;
    });
  }).join('');
}

function computeStandaloneRevision(ref, rawBody, rootPrs, handoffs) {
  const sections = splitSections(rawBody);
  const section = sections.find(({ heading }) => /^(整体验收|验收标准)/.test(heading));
  const { sc, manual } = toScList(section?.lines.join('\n'), ref);
  const items = [...sc, ...manual];
  const handoff = handoffs.at(-1)?.comment;
  const latestHandoff = handoff && { id: handoff.id, body: handoff.body };
  const body = markScs(rawBody, section.heading, new Map(items.map(({ id }) => [id, true])));
  return hashObject({ ref, body, subIssues: [], prs: rootPrs, latestHandoff });
}

const REMINDER_MS = DAY_MS / 2;
const processReminders = new Map();

function dueRows(comment, now) {
  const rows = [];
  for (const line of comment.body.split(/\r?\n/)) {
    const match = /^- (SC\d+) 上线后核（核对时间：([^；）]+)；核对方式：(.+)）：/.exec(line);
    if (!match) continue;
    const [, id, at, methods] = match;
    if (Date.parse(at) <= now) {
      const fallback = methods.includes('；没有样本时：') ? '' : '；没有样本时：旧单未写演练做法，请按原验收标准补演练';
      rows.push(`${id} 核对时间：${at}；核对方式：${methods}${fallback}`);
    }
  }
  return rows;
}

export function scan(clientFor, {
  reminders = processReminders,
  now = Date.now(), owners = INSTALLATION_OWNERS, onSkip = null, leadStatus = () => null, onLeadCheck = null,
} = {}) {
  // 有待查 lead 时，第一轮只收集状态查询，去重记录由最终轮提交。
  const pending = new Map();
  let needsLookup = false;
  function finish() {
    if (needsLookup) return [];
    for (const [key, at] of pending) reminders.set(key, at);
    return candidates;
  }
  const candidates = [];
  function remind(ref, comment, rows) {
    if (!rows.length) return;
    const key = hashObject({ ref, verdict: comment.id, rows });
    if (reminders.get(key) > now - REMINDER_MS) return;
    candidates.push({ root: ref, message: [`[BUILD] 存量扫描上线后核到期 ${ref}`, ...rows].join('\n') });
    pending.set(key, now);
  }
  const seen = new Set();
  const skippedRoots = [];
  let attemptedRoots = 0;

  for (const owner of owners) {
    const gh = clientFor(owner);
    const scope = owner.toLowerCase() === DEFAULT_OWNER.toLowerCase() ? 'user' : 'org';
    const queries = [
      {
        mode: 'open_parent',
        q: `author:${DEFAULT_OWNER} ${scope}:${owner} is:issue is:open`,
        order: 'asc',
      },
      {
        mode: 'standalone',
        q: `author:${DEFAULT_OWNER} ${scope}:${owner} is:issue -label:总issue in:comments "[批准执行] 交接验收"`,
        order: 'desc',
      },
    ];

    for (const { mode, q, order } of queries) {
      const search = encodeURIComponent(q);
      for (let page = 1; page <= 10; page++) {
        const response = gh(['api', `search/issues?q=${search}&sort=updated&order=${order}&per_page=100&page=${page}`]);
        if (!Array.isArray(response.items) || response.incomplete_results) {
          throw new Error(`${owner} 的总 issue 搜索未完成`);
        }
        for (const issue of response.items) {
          if (issue.user?.login?.toLowerCase() !== DEFAULT_OWNER.toLowerCase()) continue;
          const isParentTitle = /^\[总\]/.test(issue.title ?? '');
          if (mode === 'open_parent' && !isParentTitle) continue;
          if (mode === 'standalone' && isParentTitle) continue;

          const repo = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/.exec(issue.repository_url)?.[1];
          if (!repo) throw new Error(`总 issue #${issue.number} 的仓库地址无效`);
          const ref = `${repo}#${issue.number}`;
          if (seen.has(ref.toLowerCase())) continue;
          seen.add(ref.toLowerCase());

          if (mode === 'open_parent') {
            const prefilter = prefilterSubIssues(issue);
            if (prefilter === 'skip') continue;

            attemptedRoots += 1;
            try {
              let root;
              let children;
              const ensureRoot = () => {
                if (!root) {
                  ({ root, children } = readRoot(gh, ref));
                }
                return root.issue.state === 'open'
                  && children.length > 0
                  && !children.some(({ issue: child }) => child.state !== 'closed');
              };

              if (prefilter === 'unknown' && !ensureRoot()) continue;

              const comments = readComments(gh, `repos/${repo}/issues/${issue.number}/comments`);
              const { verdicts, handoffs } = history(comments);
              const latest = verdicts.at(-1);
              const verdict = latest?.comment;
              const handoff = handoffs.at(-1)?.comment;
              const failures = verdicts.filter(({ result }) => result === '不通过').length;

              // 第 3 次不通过已经停下找用户，扫描不再提醒。
              if (latest?.result === '不通过' && failures >= 3) continue;
              if (handoff && (!verdict || handoff.id > verdict.id)) {
                if (!ensureRoot()) continue;
                candidates.push({ root: ref, message: `[BUILD] 存量扫描待验收 ${ref}` });
                if (candidates.length === 3) return finish();
                continue;
              }
              // 待上线后核已由 BUILD 归档 lead，不按「lead 失联」重复提醒。
              if (latest?.result === '待上线后核') {
                const due = dueRows(verdict, now);
                if (due.length && ensureRoot()) remind(ref, verdict, due);
                if (candidates.length === 3) return finish();
                continue;
              }
              // 没有比最新验收更新的交接：只在子 issue 全关超过 24 小时、从没交接、lead 失联时提醒。
              if (handoff || !ensureRoot()) continue;
              const closedAt = children.map(({ issue: child }) => Date.parse(child.closed_at));
              if (closedAt.some((at) => !Number.isFinite(at)) || Math.max(...closedAt) > now - DAY_MS) continue;
              const leadSession = selectCharter(comments, TRUSTED_AUTHORS)?.lead_session ?? null;
              const status = leadSession ? (leadStatus(leadSession) ?? null) : 'not_found';
              if (!LEAD_LOST.has(status)) {
                if (status === null && typeof onLeadCheck === 'function') {
                  needsLookup = true;
                  onLeadCheck({ root: ref, lead_session: leadSession });
                }
                continue;
              }
              candidates.push({
                root: ref,
                message: `[BUILD] 存量扫描 lead 失联 ${ref}（子 issue 全关超过 24 小时、没有交接，lead ${leadSession ?? '无'} ${status}）`,
              });
              if (candidates.length === 3) return finish();
            } catch (error) {
              const skipped = { root: ref, reason: error.message };
              skippedRoots.push(skipped);
              if (typeof onSkip === 'function') onSkip(skipped);
            }
            continue;
          }

          // BUILD 开出的独立 issue：无子 issue、章程含 acceptor_session、关联 PR 已合并、有交接评论、未验收
          if (issue.pull_request) continue;
          if (issue.state === 'closed' && issue.state_reason === 'not_planned') continue;
          if (issue.sub_issues_summary && Number.isInteger(issue.sub_issues_summary.total) && issue.sub_issues_summary.total > 0) continue;
          if (declaredParent(issue.body, repo)) continue;
          if (typeof issue.comments === 'number' && issue.comments === 0) continue;

          let counted = false;
          try {
            const comments = readComments(gh, `repos/${repo}/issues/${issue.number}/comments`);
            const charter = selectCharter(comments, TRUSTED_AUTHORS);
            if (!charter?.acceptor_session) continue;
            const { verdicts, handoffs } = history(comments);
            if (handoffs.length === 0) continue;

            const latest = verdicts.at(-1);
            const verdict = latest?.comment;
            const handoff = handoffs.at(-1)?.comment;

            // 已验收通过的已关闭独立 issue 直接跳过：不计入待检查根，也不发起多余 readRoot/sub_issues 请求
            if (issue.state === 'closed') {
              if (verdict && handoff.id <= verdict.id && latest.result === '通过') continue;
              if (!verdict && hasManualPassAfterHandoff(comments, handoff.id)) continue;
            }
            const due = latest?.result === '待上线后核' && handoff.id <= verdict.id ? dueRows(verdict, now) : null;
            if (due) {
              if (!due.length || issue.state === 'closed') continue;
            } else if (verdict && handoff.id <= verdict.id && Date.parse(verdict.created_at) > now - DAY_MS) continue;

            attemptedRoots += 1;
            counted = true;

            const { root, children } = readRoot(gh, ref);
            if (root.issue.pull_request || declaredParent(root.issue.body, root.repo) || children.length > 0) continue;
            const isClosed = root.issue.state === 'closed';
            if (root.issue.state !== 'open' && !(isClosed && root.issue.state_reason !== 'not_planned')) continue;

            if (isClosed) {
              if (verdict && handoff.id <= verdict.id && latest.result === '通过') continue;
              if (!verdict && hasManualPassAfterHandoff(comments, handoff.id)) continue;
            }

            const prs = linkedPulls(gh, root);
            if (prs.length === 0 || !prs.every((pr) => pr.state === 'closed') || !prs.some((pr) => pr.merged)) {
              continue;
            }

            if (due) {
              if (!isClosed) remind(ref, verdict, due);
              if (candidates.length === 3) return finish();
              continue;
            }
            if (verdict && handoff.id <= verdict.id && DEDUP_RESULTS.has(latest.result) && latest.revision) {
              let sameRevision = false;
              try {
                sameRevision = computeStandaloneRevision(root.ref, root.issue.body, prs, handoffs) === latest.revision;
              } catch (error) {
                if (!(error instanceof PlanError)) throw error;
              }
              if (sameRevision) continue;
            }

            candidates.push({ root: ref, message: `[BUILD] 存量扫描待验收 ${ref}` });
            if (candidates.length === 3) return finish();
          } catch (error) {
            if (!counted) attemptedRoots += 1;
            const skipped = { root: ref, reason: error.message };
            skippedRoots.push(skipped);
            if (typeof onSkip === 'function') onSkip(skipped);
          }
        }
        if (response.items.length < 100 || page * 100 >= response.total_count) break;
        if (page === 10) throw new Error(`${owner} 的搜索超出 GitHub 的 1000 条上限`);
      }
    }
  }

  if (attemptedRoots > 0 && skippedRoots.length === attemptedRoots) {
    const summary = skippedRoots.map(({ root: skippedRef, reason }) => `${skippedRef}: ${reason}`).join('；');
    throw new Error(`全部 ${skippedRoots.length} 个待检查总 issue 读取失败：${summary}`);
  }
  return finish();
}

if (isMain(import.meta.url)) {
  try {
    // --lead-status <文件>：{ "<lead 会话地址>": "online|offline|archived|not_found" }，由跑扫描的任务按 get_task_digest 填。
    const { values } = parseArgs({ args: process.argv.slice(2), options: { 'lead-status': { type: 'string' } } });
    const statuses = values['lead-status'] ? JSON.parse(readFileSync(values['lead-status'], 'utf8')) : {};
    // 定时扫描每轮启动新进程。只保留近 12 小时的摘要和提醒时间。
    const dir = process.env.BUILD_ACCEPT_STATE_DIR || join(homedir(), '.claude', 'state', 'build-accept');
    const file = join(dir, 'scan-reminders.json');
    const now = Date.now();
    const reminders = new Map();
    try {
      for (const [key, at] of JSON.parse(readFileSync(file, 'utf8'))) {
        if (at > now - REMINDER_MS) reminders.set(key, at);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const count = reminders.size;
    const candidates = scan(
      (owner) => ghRunner(null, { owner, timeout: () => 30_000 }),
      {
        now, reminders,
        onSkip: ({ root, reason }) => console.error(`[scan] 跳过 ${root}：${reason}`),
        leadStatus: (session) => statuses[session] ?? null,
        onLeadCheck: values['lead-status'] ? null : ({ root, lead_session: session }) => console.error(`[scan] 需核实 lead ${root}：${session}`),
      },
    );
    if (reminders.size > count) {
      mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify([...reminders]), { mode: 0o600 });
      renameSync(temp, file);
    }
    console.log(JSON.stringify(candidates, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
