#!/usr/bin/env node
// replay-capture.mjs — 把一次批准执行 run 的 GitHub 时间线录成回放数据（PraiseZhu/approve-exec#102）。
// 只读 GitHub（只发 GET）。对账器在线上运行时也用同一个 capture()，所以「现读」和「回放」走同一条判定路径。
//
// CLI:
//   node scripts/replay-capture.mjs --root <owner/repo#号> --out <目录> [--light] [--slim（进仓库的测试数据必须带：只留时间线骨架，去掉标题、正文、提交说明、文件名）]
//   node scripts/replay-capture.mjs --check <目录>
//   公共：[--now <ISO>] [--gh-fixture <夹具.json>]
// 输出：stdout 一行 JSON；exit 0 成功 / 2 拒绝或校验不过（stderr 写原因）。
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMain, nowIso, parseArgs } from './lib/common.mjs';
import { parseIssueRef, pullDeclaration } from './lib/issue.mjs';
import { ghAuthors, ghRunner, readRoot } from './lib/github.mjs';
import { isMivoAutoQueued, MIVO_NEW_REPO } from './lib/reconcile-rules.mjs';
import { declaredPullMatches, readNewMivoMergeReady } from './batch.mjs';

export class CaptureError extends Error {}
const reject = (msg) => { throw new CaptureError(msg); };

export const REPLAY_SCHEMA = 'approve-exec/replay@1';
const BODY_MAX = 4000;
const MAX_PAGES = 10;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const SECRET_RES = [/gh[pousr]_[A-Za-z0-9]{8,}/, /\bsk-[A-Za-z0-9_-]{16,}/, /BEGIN [A-Z ]*PRIVATE KEY/];
const TIMELINE_EVENTS = ['ready_for_review', 'convert_to_draft', 'labeled', 'unlabeled', 'reviewed', 'merged', 'closed'];

// helpers

/** 正文脱敏：命中密钥样式整条换掉；邮箱换成占位；超长截断。 */
export function toSafeText(text) {
  const raw = String(text ?? '');
  if (SECRET_RES.some((re) => re.test(raw))) return { body: '[REDACTED]', truncated: false };
  const noEmail = raw.replace(EMAIL_RE, '[EMAIL]');
  return noEmail.length > BODY_MAX ? { body: noEmail.slice(0, BODY_MAX), truncated: true } : { body: noEmail, truncated: false };
}

function readPaged(gh, path) {
  const all = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = gh(['api', `${path}${sep}per_page=100&page=${page}`]);
    if (!Array.isArray(batch)) reject(`读 ${path} 返回的不是数组（第 ${page} 页）`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  reject(`${path} 超过 ${MAX_PAGES * 100} 条，录不完整`);
}

const toComment = (c) => ({ id: c.id ?? null, user: c.user?.login ?? null, created_at: c.created_at ?? null, ...toSafeText(c.body) });

function toIssue(gh, repo, issue, comments = readPaged(gh, `repos/${repo}/issues/${issue.number}/comments`)) {
  const ref = `${repo}#${issue.number}`;
  return {
    ref,
    number: issue.number,
    title: issue.title ?? '',
    user: issue.user?.login ?? null,
    state: issue.state ?? null,
    state_reason: issue.state_reason ?? null,
    created_at: issue.created_at ?? null,
    closed_at: issue.closed_at ?? null,
    ...toSafeText(issue.body),
    comments: comments.map(toComment),
  };
}

/** 子 issue 的时间线里被哪些 PR 提到过（跨引用），再按 PR 正文「任务 issue：<ref>」一行确认归属。 */
function taskPrRefs(gh, repo, { number }, target) {
  const timeline = readPaged(gh, `repos/${repo}/issues/${number}/timeline`);
  const candidates = new Map();
  let mismatch = false;
  for (const event of timeline) {
    const src = event?.source?.issue;
    if (event?.event !== 'cross-referenced' || !src?.pull_request) continue;
    const actual = String(src.repository_url ?? '').split('/').slice(-2).join('/');
    const linked = taskMatches(src, repo + '#' + number);
    if (actual.toLowerCase() !== (target?.pr_repo ?? repo).toLowerCase()) {
      if (target && linked) mismatch = true;
      continue;
    }
    if (target && !linked) {
      mismatch = true;
      continue;
    }
    if (!Number.isSafeInteger(src.number) || src.number < 1) reject('时间线缺 PR 号');
    candidates.set(src.number, { prRepo: target?.pr_repo ?? repo, source: src });
  }
  if (target && mismatch && !candidates.size) reject('仓库或任务反链不符');
  return [...candidates.values()].sort((a,b) => a.source.number - b.source.number);
}

export function openPullsByRepo(gh) {
  const cache = new Map();
  return (repo, number) => {
    if (!cache.has(repo)) {
      try {
        const open = readPaged(gh, `repos/${repo}/pulls?state=open`);
        cache.set(repo, new Map(open.map((pr) => [pr.number, pr])));
      } catch (error) {
        cache.set(repo, error);
      }
    }
    const listed = cache.get(repo);
    if (listed instanceof Error) throw listed;
    return listed.get(number);
  };
}

const taskMatches = (pr, ref) => String(pr.body ?? '').split('\n').some((line) => line.trim() === `任务 issue：${ref}`);
const closedBy = (item, now) => Boolean(item.closed_at) && Date.parse(item.closed_at) <= Date.parse(now);

function toPr(gh, repo, source, taskRef, { light, online, child, now, target }) {
  const { number } = source;
  const closedSource = !target && online && source.state === 'closed' && closedBy(source, now)
    && typeof source.created_at === 'string' && Object.hasOwn(source, 'body')
    && Object.hasOwn(source.pull_request, 'merged_at');
  const pr = closedSource ? { ...source, merged_at: source.pull_request.merged_at }
    : (!target && online && source.state === 'open' && online.openPull(repo, number)) || gh(['api', `repos/${repo}/pulls/${number}`]);
  if (target) {
    const authors = online?.login ? new Set([online.login.toLowerCase(), 'praisebuild[bot]']) : ghAuthors(gh);
    if (!declaredPullMatches(pr, target, taskRef, authors) || pr.number !== number ||
        pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || !target.base || pr.base.ref !== target.base ||
        !pr.head?.ref || !/^[a-f0-9]{40}$/i.test(pr.head.sha) || !Number.isFinite(Date.parse(pr.created_at)) ||
        !['open','closed'].includes(pr.state) || typeof pr.draft !== 'boolean') reject('来源、作者、目标分支或版本待核');
    if (pr.state === 'open' && (pr.closed_at || pr.merged_at || pr.merged === true)) reject('状态变化，重查 PR');
    if (pr.state === 'closed' && (!closedBy(pr, now) || !Object.hasOwn(pr, 'merged_at') ||
        (pr.merged_at !== null && (!Number.isFinite(Date.parse(pr.merged_at)) || !/^[a-f0-9]{40}$/i.test(pr.merge_commit_sha))))) reject('关闭或合入提交待核');
  }
  if (!taskMatches(pr, taskRef)) return null;
  const facts = {
    repo,
    number,
    task_ref: taskRef,
    title: pr.title ?? '',
    state: pr.state ?? null,
    draft: pr.draft === true,
    base: pr.base?.ref ?? null,
    head_sha: pr.head?.sha ?? null,
    created_at: pr.created_at ?? null,
    closed_at: pr.closed_at ?? null,
    merged_at: pr.merged_at ?? null,
    merged_by: pr.merged_by?.login ?? null,
  };
  if (target && pr.merged_at) facts.merge_sha = pr.merge_commit_sha;
  if ((target && pr.state === 'closed') || (online && (closedBy(pr, now) || closedBy(child, now)))) {
    return { ...facts, events: [], commits: [], reviews: [] };
  }
  const events = readPaged(gh, `repos/${repo}/issues/${number}/timeline`)
    .filter((e) => TIMELINE_EVENTS.includes(e.event))
    .map((e) => ({ event: e.event, at: e.created_at ?? e.submitted_at ?? null, label: e.label?.name ?? null, actor: e.actor?.login ?? e.user?.login ?? null }))
    .filter((e) => e.at);
  const commits = readPaged(gh, `repos/${repo}/pulls/${number}/commits`).map((c) => {
    const merge = (c.parents ?? []).length > 1;
    const base = { sha: c.sha, at: c.commit?.committer?.date ?? c.commit?.author?.date ?? null, message: String(c.commit?.message ?? '').split('\n')[0].slice(0, 160), merge };
    if (light || merge) return base;
    const detail = gh(['api', `repos/${repo}/commits/${c.sha}`]);
    return { ...base, files: (detail.files ?? []).map((f) => ({ filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })) };
  });
  const reviews = readPaged(gh, `repos/${repo}/pulls/${number}/reviews`).map((r) => ({ user: r.user?.login ?? null, state: r.state ?? null, at: r.submitted_at ?? null })).filter((r) => r.at);
  if (repo.toLowerCase() === MIVO_NEW_REPO) {
    facts.merge_ready = readNewMivoMergeReady(gh, repo, number, pr);
    facts.matches_auto_queue = isMivoAutoQueued({ repo, number, base: facts.base, body: pr.body, author: pr.user?.login });
  }
  return { ...facts, events, commits, reviews };
}

// capture

/** 读一个总 issue（或独立 issue）的全部回放数据。light 为真时不逐个读提交的改动文件（线上对账用）。 */
export function capture({ gh, rootRef, light = false, now = nowIso(), online = null }) {
  const { root, children } = readRoot(gh, rootRef, online?.issue);
  const sources = children.length ? children : [{ repo: root.repo, issue: root.issue }];
  const login = online ? online.login : [...ghAuthors(gh)][0] ?? null;
  const prs = [];
  const childData = sources.map(({ repo, issue }) => {
    const child = toIssue(gh, repo, issue, !children.length ? online?.comments : undefined);
    const declaration = pullDeclaration(issue.body);
    const header = String(issue.body ?? '').trimStart().split(/\r?\n/,1)[0];
    const target = /^>\s*(?:独立|子)\s*issue\b/i.test(header) && declaration.pr_repo && declaration.pr_repo.toLowerCase() !== repo.toLowerCase()
      ? { ...declaration, base: /指向\s*\x60?([\w./-]+)/.exec(header)?.[1] } : null;
    try {
      const found = [];
      for (const { prRepo, source } of taskPrRefs(gh, repo, issue, target)) {
        const pr = toPr(gh, prRepo, source, child.ref, { light, online, child, now, target });
        if (pr) found.push(pr);
      }
      if (target && found.filter(p => p.state === 'open' || p.merged_at).length > 1) reject('多个候选 PR');
      if (target && found.length && found.every(p => p.state === 'closed' && !p.merged_at)) child.terminated = true;
      prs.push(...found);
    } catch (error) {
      if (!target) throw error;
      online?.onExternalFailure?.(error);
      child.pr_problem = target.pr_repo + '：' + (error instanceof CaptureError ? error.message : '跨仓读取失败');
    }
    return child;
  });
  return {
    schema: REPLAY_SCHEMA,
    captured_at: now,
    login,
    root: children.length ? toIssue(gh, root.repo, root.issue, online?.comments) : { ref: root.ref, number: root.number, title: root.issue.title ?? '', comments: [] },
    children: childData,
    prs,
  };
}

/**
 * 瘦身：只留对账要用的时间线骨架，进仓库的回放数据必须用它（本仓是公开仓，目标仓可能是私有的）。
 * 留下：编号、状态、时间、目标分支名、标签名、提交哈希、review 时间，以及批准执行自己的协议评论首行和机器标记。
 * 去掉：issue 和 PR 的标题与正文、提交说明、改动文件名、其他评论的全部文字、派发评论里的会话标题、登录名以外的人名。
 */
export function toSlim(data) {
  const MARK_RE = /<!-- approve-exec:[a-z]+ v1 \{.*?\} -->/gs;
  const slimComment = (c) => {
    const body = String(c.body ?? '');
    const marks = body.match(MARK_RE) ?? [];
    let first = body.split('\n')[0];
    first = /^批准执行/.test(first) ? first.replace(/（[^（）]*丨\d{4}）/, '（会话标题已去掉）').slice(0, 200) : '';
    return { id: c.id, user: c.user, created_at: c.created_at, body: marks.length ? `${first}\n\n${marks.join('\n')}` : first, truncated: false };
  };
  const slimIssue = (i) => (i ? { ...i, title: '', body: '', truncated: false, comments: (i.comments ?? []).map(slimComment) } : i);
  const slimPr = (p) => ({
    ...p,
    title: '',
    events: (p.events ?? []).map((e) => ({ event: e.event, at: e.at, label: e.label ?? null })),
    commits: (p.commits ?? []).map((c) => ({ sha: c.sha, at: c.at, merge: c.merge === true })),
    reviews: (p.reviews ?? []).map((r) => ({ state: r.state ?? null, at: r.at })),
  });
  return { ...data, slim: true, root: slimIssue(data.root), children: (data.children ?? []).map(slimIssue), prs: (data.prs ?? []).map(slimPr) };
}

export const toFileName = (ref) => { const { repo, number } = parseIssueRef(ref); return `${repo.replace('/', '__')}__${number}.json`; };

// check

/** 校验一个目录里的全部回放文件。返回问题清单（空 = 通过）。 */
export function checkDir(dir) {
  const problems = [];
  let files;
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch (err) { return [`读不了目录 ${dir}（${err.code ?? err.message}）`]; }
  if (files.length === 0) problems.push(`${dir} 里没有回放文件`);
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    let data;
    try { data = JSON.parse(text); } catch { problems.push(`${f}：不是合法 JSON`); continue; }
    if (data.schema !== REPLAY_SCHEMA) problems.push(`${f}：schema 应是 ${REPLAY_SCHEMA}，实际 ${data.schema}`);
    if (!Array.isArray(data.children) || !Array.isArray(data.prs)) problems.push(`${f}：缺 children 或 prs 数组`);
    if (data.slim !== true) problems.push(`${f}：不是瘦身版（用 --slim 重录）：进仓库的回放数据不能带目标仓的标题、正文、提交说明和文件名`);
    else if ([data.root, ...(data.children ?? [])].some((i) => i?.title || i?.body) || (data.prs ?? []).some((p) => p.title || (p.commits ?? []).some((c) => c.message || c.files))) problems.push(`${f}：标了瘦身却还带着标题、正文、提交说明或文件名`);
    if (text.match(EMAIL_RE)) problems.push(`${f}：有邮箱样式的字符串`);
    const hit = SECRET_RES.find((re) => re.test(text));
    if (hit) problems.push(`${f}：有密钥样式的字符串（${hit.source}）`);
  }
  return problems;
}

// cli

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  try {
    if (typeof args.check === 'string') {
      const problems = checkDir(args.check);
      if (problems.length) { process.stderr.write(`[REJECT] ${problems.join('\n[REJECT] ')}\n`); return 2; }
      process.stdout.write(`${JSON.stringify({ ok: true, dir: args.check })}\n`);
      return 0;
    }
    if (typeof args.root !== 'string' || typeof args.out !== 'string') reject('要么 --root <owner/repo#号> --out <目录>，要么 --check <目录>');
    const gh = ghRunner(typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null, { owner: typeof args.owner === 'string' ? args.owner : undefined });
    const full = capture({ gh, rootRef: args.root, light: args.light === true, now: typeof args.now === 'string' ? args.now : nowIso() });
    const data = args.slim === true ? toSlim(full) : full;
    mkdirSync(args.out, { recursive: true });
    const file = join(args.out, toFileName(args.root));
    writeFileSync(file, `${JSON.stringify(data)}\n`);
    process.stdout.write(`${JSON.stringify({ ok: true, file, children: data.children.length, prs: data.prs.length })}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`[REJECT] ${err.message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
