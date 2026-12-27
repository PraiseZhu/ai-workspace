// 纯逻辑：命名校验、目标仓识别、条目路径、demo 目录检查。没有 git / 网络副作用，测试直接调用。
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

export const SITE_URL = (process.env.PR_DEMOS_SITE_URL || '').replace(/\/+$/, '');
export const TIERS = ['style', 'interaction'];
const TASK_FORBIDDEN = ['[', ']', '#', '丨'];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// 任务名：1–14 个字（按字符计，中英文都算 1 个），不含 [ ] # 丨
export function validateTask(task) {
  const t = String(task ?? '').trim();
  const n = [...t].length;
  if (n < 1 || n > 14) return `任务名要 1–14 个字，实际 ${n} 个字：「${t}」`;
  const bad = TASK_FORBIDDEN.filter((c) => t.includes(c));
  if (bad.length) return `任务名不能含 ${bad.map((c) => `「${c}」`).join('')}，实际：「${t}」`;
  return null;
}

export function validateTier(tier) {
  return TIERS.includes(tier) ? null : `--tier 只能是 ${TIERS.join(' 或 ')}，实际：「${tier}」`;
}

export function validateOwnerRepo(owner, repo) {
  if (!NAME_RE.test(owner || '') || !NAME_RE.test(repo || '')) return `仓库名不合法：「${owner}/${repo}」`;
  return null;
}

// 从 PR 网址拿目标仓：https://github.com/<owner>/<repo>/pull/<号>。这是 PR 提交到的仓（fork 场景下不是本地 origin）。
export function parsePrUrl(url) {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(String(url || '').trim());
  if (!m) return null;
  return { owner: m[1], repo: m[2], pr: Number(m[3]) };
}

// gh pr view / gh repo view 的结果 → 目标仓与 PR 号。有 PR 用 PR 网址；没 PR 时 fork 取上游仓，否则取本仓。
export function toTarget({ prView, repoView }) {
  if (prView && prView.url) {
    const p = parsePrUrl(prView.url);
    if (!p) throw new Error(`读不懂 PR 网址：期望 https://github.com/<owner>/<repo>/pull/<号>，实际「${prView.url}」`);
    return p;
  }
  if (!repoView) throw new Error('既没找到 PR，也读不到当前仓库信息（gh repo view 失败）');
  const name = repoView.isFork && repoView.parent
    ? `${repoView.parent.owner?.login}/${repoView.parent.name}`
    : repoView.nameWithOwner;
  const [owner, repo] = String(name || '').split('/');
  return { owner, repo, pr: null };
}

// 分支名 → 草稿短串：可读部分（小写、只留 a-z0-9 和 -，最多 33 字）+ 原始分支名的 6 位指纹，最长 40。
// 始终带指纹：bugfix/pr2 与 bugfix-pr2 可读部分相同，靠指纹区分，不会互相覆盖。
export function toDraftSlug(branch) {
  const raw = String(branch || '').trim();
  const s = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 33).replace(/-+$/, '') || 'branch';
  return `${s}-${createHash('sha1').update(raw).digest('hex').slice(0, 6)}`;
}

// issue 稿条目带 versions 数组；PR 条目的 issue 字段是字符串「owner/repo#号」，不能拿来判断类型
export const isIssueEntry = (e) => Array.isArray(e?.versions);
export const toEntryId = (e) => (isIssueEntry(e) ? `issue-${e.issue}` : e.pr ? `pr-${e.pr}` : `draft-${e.slug}`);
export const toVersionPath = (owner, repo, issue, v) => `demos/${owner}/${repo}/issue-${issue}/v${v}`;
export const toDemoUrl = (owner, repo, id) => `${SITE_URL}/#/${owner}/${repo}/${id}`;
export const toEntryPath = (owner, repo, id) => `entries/${owner}/${repo}/${id}.json`;
export const toDemoPath = (owner, repo, id) => `demos/${owner}/${repo}/${id}`;

// issue 引用「owner/repo#号」→ { owner, repo, issue }；不合法返回 null
export function parseIssueRef(ref) {
  const m = /^([^/\s#]+)\/([^/\s#]+)#([1-9]\d*)$/.exec(String(ref ?? '').trim());
  if (!m || validateOwnerRepo(m[1], m[2])) return null;
  return { owner: m[1], repo: m[2], issue: Number(m[3]) };
}
export const toIssueRef = ({ owner, repo, issue }) => `${owner}/${repo}#${issue}`;

// 确认评论：作者须匹配受控配置，且首行恰好是「确认 v<N>」（首尾空白不算；「确认v1 吧」「确认 v1 吧」都不算）。返回 N 或 null
export const CONFIRM_AUTHOR = process.env.PR_DEMOS_CONFIRM_AUTHOR;
export function parseConfirmComment(comment) {
  if (!CONFIRM_AUTHOR || comment?.author?.login !== CONFIRM_AUTHOR) return null;
  const first = String(comment.body ?? '').split(/\r?\n/)[0].trim();
  const m = /^确认 v([1-9]\d*)$/.exec(first);
  return m ? Number(m[1]) : null;
}

// 最新一条有效确认的版本号：评论按时间先后排，从后往前找；确认的版本必须在 issue 稿里存在，否则链接打不开，不算
export function selectConfirmedVersion(comments, versions) {
  const have = new Set((versions || []).map((x) => x.v));
  for (const c of [...(comments || [])].reverse()) {
    const v = parseConfirmComment(c);
    if (v && have.has(v)) return v;
  }
  return null;
}

// 版本说明：一句话，最多 60 个字，不换行
export function validateNote(note) {
  const t = String(note ?? '');
  if (/[\r\n]/.test(t)) return `--note 只写一句话，不能换行`;
  const n = [...t.trim()].length;
  return n > 60 ? `--note 最多 60 个字，实际 ${n} 个字` : null;
}

// 北京时间日期 YYYY-MM-DD
export function toBeijingDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// 条目 JSON：固定字段顺序，生成结果可重复
const ENTRY_KEYS = ['owner', 'repo', 'pr', 'slug', 'task', 'date', 'tier', 'headSha', 'by', 'branch', 'redirectFrom', 'issue', 'confirmedVersion'];
export function toEntryJson(e) {
  const o = {};
  for (const k of ENTRY_KEYS) if (e[k] !== undefined && e[k] !== null && !(Array.isArray(e[k]) && !e[k].length)) o[k] = e[k];
  if (o.pr === undefined) o.pr = null;
  return `${JSON.stringify(o, ENTRY_KEYS, 2)}\n`;
}

// issue 稿条目 JSON：固定字段顺序
const ISSUE_KEYS = ['owner', 'repo', 'issue', 'task', 'tier', 'versions', 'latest', 'v', 'date', 'by', 'note'];
export function toIssueEntryJson(e) {
  const o = {
    owner: e.owner, repo: e.repo, issue: e.issue, task: e.task, tier: e.tier,
    versions: e.versions.map((x) => ({ v: x.v, date: x.date, by: x.by, note: x.note ?? '' })), latest: e.latest,
  };
  return `${JSON.stringify(o, ISSUE_KEYS, 2)}\n`;
}

// demo 目录检查：必须有 index.html；不许 node_modules、软链、.git、密钥类文件
const SECRET_RE = /^(\.env(\..*)?|.*\.(pem|key)|\.auth\.json|.*\.token\.json)$/i;
export function validateDemoDir(dir) {
  if (!dir || !existsSync(dir)) return [`demo 目录不存在：${dir}`];
  if (!lstatSync(dir).isDirectory()) return [`--demo 要给目录，实际是文件：${dir}`];
  const errs = [];
  if (!existsSync(join(dir, 'index.html'))) errs.push(`demo 目录里缺 index.html：${dir}`);
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(dir, p);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) { errs.push(`不许软链：${rel}`); continue; }
      if (st.isDirectory()) {
        if (name === 'node_modules') { errs.push(`不许 node_modules：${rel}`); continue; }
        if (name === '.git') { errs.push(`不许 .git：${rel}`); continue; }
        walk(p);
      } else if (SECRET_RE.test(name)) errs.push(`不许密钥类文件：${rel}`);
    }
  };
  walk(dir);
  return errs;
}

// 复制 demo 时跳过的系统垃圾文件
export const isJunkFile = (name) => name === '.DS_Store' || name.startsWith('._');
