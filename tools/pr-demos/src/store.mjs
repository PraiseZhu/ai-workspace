// 有副作用的部分：读 PR 信息（gh）、写 pr-demos 仓（git）、读线上站点（fetch）。
// 写仓库一律在 <仓>/.worktrees/ 下的临时工作树里基于最新 origin/main 完成，只提交本条，不碰主检出里的未提交内容。
import { execFileSync } from 'node:child_process';
import { rmdirSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SITE_URL, isIssueEntry, isJunkFile, parseIssueRef, selectConfirmedVersion, toBeijingDate, toDemoPath, toDemoUrl, toDraftSlug,
  toEntryJson, toEntryPath, toIssueEntryJson, toIssueRef, toTarget, toVersionPath, validateDemoDir, validateNote, validateOwnerRepo,
  validateTask, validateTier,
} from './lib.mjs';
import { inspectSnapshot, buildSite, checkOutDirReusable } from './site.mjs';

const STORE = process.env.PR_DEMOS_HOME;
const GH = process.env.PR_DEMOS_GH || 'gh';
const PUSH_RETRIES = 3;

export class UserError extends Error {}

// helpers
function run(cmd, args, { cwd, allowFail = false } = {}) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
  } catch (err) {
    if (allowFail) return null;
    const msg = (err.stderr || err.stdout || err.message || '').toString().trim();
    throw new UserError(`${cmd} ${args.join(' ')} 失败（目录 ${cwd || process.cwd()}）：${msg}`);
  }
}
const git = (cwd, ...args) => run('git', args, { cwd });
const gitTry = (cwd, ...args) => run('git', args, { cwd, allowFail: true });
// 跑命令并保留输出和错误原文，不抛异常（推送失败要把原因原样交给用户）
function runCapture(cmd, args, { cwd } = {}) {
  try {
    const out = execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    return { ok: true, out: out.trim(), err: '' };
  } catch (err) {
    return { ok: false, out: String(err.stdout || '').trim(), err: String(err.stderr || err.message || '').trim() };
  }
}
const ghJson = (cwd, args) => { const out = run(GH, args, { cwd, allowFail: true }); return out ? JSON.parse(out) : null; };
const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);

function copyDemo(src, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (isJunkFile(name)) continue;
    cpSync(join(src, name), join(dest, name), { recursive: true, filter: (p) => !isJunkFile(p.split(/[\\/]/).pop()) });
  }
}

// 当前目录（PR 的 worktree）→ 目标仓、PR 号、分支、提交号
export function selectPrContext({ cwd, pr, repo, draft = false }) {
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd, allowFail: true });
  if (!top) throw new UserError(`当前目录不是 git 仓库：${cwd}。请在 PR 的 worktree 里运行`);
  const headSha = git(top, 'rev-parse', 'HEAD');
  const localBranch = gitTry(top, 'symbolic-ref', '--short', '-q', 'HEAD');
  if (draft && pr) throw new UserError('--draft 和 --pr 不能同时用');
  if (repo && pr) {
    const [owner, name] = repo.split('/');
    return { owner, repo: name, pr: Number(pr), branch: localBranch, headSha, top };
  }
  // 给了 --repo 时按该仓查（fork 场景本地 origin 不是 PR 的目标仓）；没开 PR 的分支按分支名查
  const repoArgs = repo ? ['--repo', repo] : [];
  const prArg = pr ? [String(pr)] : repo && localBranch ? [localBranch] : [];
  const prView = draft ? null : ghJson(top, ['pr', 'view', ...prArg, ...repoArgs, '--json', 'number,url,headRefName']);
  if (pr && !prView) throw new UserError(`找不到 PR #${pr}（gh pr view ${pr}${repo ? ` --repo ${repo}` : ''} 失败）。fork 场景加 --repo <owner>/<repo>`);
  if (repo && !draft && !prView) {
    throw new UserError(`在 ${repo} 里找不到分支 ${localBranch || '（detached HEAD）'} 的 PR。已开 PR 就加 --pr <号>；确实还没开 PR、要存草稿就加 --draft`);
  }
  let target;
  if (prView) target = toTarget({ prView });
  else if (repo) { const [owner, name] = repo.split('/'); target = { owner, repo: name, pr: null }; }
  else target = toTarget({ repoView: ghJson(top, ['repo', 'view', '--json', 'nameWithOwner,isFork,parent']) });
  const branch = prView?.headRefName || localBranch;
  if (!target.pr && (!branch || branch === 'HEAD')) throw new UserError('还没开 PR，且读不到当前分支名（detached HEAD），无法生成草稿地址');
  return { ...target, branch, headSha, top };
}

// 在临时工作树里改好并提交本条；返回本次的条目 id 和是否有改动
export function applyEntry(wt, { owner, repo, pr, branch, headSha, demo, task, tier, by, today, issueLink = null }) {
  const draftId = `draft-${toDraftSlug(branch)}`;
  const id = pr ? `pr-${pr}` : draftId;
  const entryRel = toEntryPath(owner, repo, id);
  const demoRel = toDemoPath(owner, repo, id);
  const prev = readJson(join(wt, entryRel));
  let base = prev;
  let redirectFrom = prev?.redirectFrom || [];
  const touched = [entryRel, demoRel];

  // 草稿转正：PR 开出后同一分支的 draft-<短串> 改名为 pr-<号>，旧地址记进 redirectFrom
  if (pr && existsSync(join(wt, toEntryPath(owner, repo, draftId)))) {
    const draft = readJson(join(wt, toEntryPath(owner, repo, draftId)));
    base = prev || draft;
    redirectFrom = [...new Set([...redirectFrom, ...(draft.redirectFrom || []), draftId])];
    touched.push(toEntryPath(owner, repo, draftId), toDemoPath(owner, repo, draftId));
    if (!prev && existsSync(join(wt, toDemoPath(owner, repo, draftId)))) {
      mkdirSync(dirname(join(wt, demoRel)), { recursive: true });
      git(wt, 'mv', toDemoPath(owner, repo, draftId), demoRel);
      git(wt, 'mv', toEntryPath(owner, repo, draftId), entryRel);
    } else {
      git(wt, 'rm', '-r', '-q', '--ignore-unmatch', toDemoPath(owner, repo, draftId), toEntryPath(owner, repo, draftId));
    }
  }

  const finalTask = task ?? base?.task;
  if (!finalTask) throw new UserError('第一次登记要给 --task "<任务名>"');
  const taskErr = validateTask(finalTask);
  if (taskErr) throw new UserError(taskErr);
  if (demo) copyDemo(demo, join(wt, demoRel));
  else if (!existsSync(join(wt, demoRel, 'index.html'))) throw new UserError('第一次登记要给 --demo <目录>');

  const entry = {
    owner, repo, pr: pr || null, slug: pr ? undefined : toDraftSlug(branch),
    task: finalTask.trim(), date: base?.date || today, tier: tier || base?.tier || 'interaction',
    headSha, by, branch, redirectFrom,
    // PR 关闭的 issue 有 issue 稿时才写；每次 add 重新读，确认晚到时重跑 add 即可补上
    issue: pr && issueLink ? issueLink.ref : undefined, confirmedVersion: pr && issueLink ? issueLink.confirmedVersion ?? undefined : undefined,
  };
  mkdirSync(dirname(join(wt, entryRel)), { recursive: true });
  writeFileSync(join(wt, entryRel), toEntryJson(entry));

  // 草稿已被 git mv / git rm 处理过的旧路径不在磁盘上，只 add 还存在的
  git(wt, 'add', '-A', '--', ...[...new Set(touched)].filter((p) => existsSync(join(wt, p))));
  const ignored = git(wt, 'ls-files', '--others', '--ignored', '--exclude-standard', '--', demoRel);
  if (ignored) throw new UserError(`这些 demo 文件被 .gitignore 挡住，没进仓库：\n${ignored}`);
  const changed = Boolean(git(wt, 'diff', '--cached', '--name-only'));
  if (changed) git(wt, 'commit', '-q', '-m', `demo: ${owner}/${repo} ${id} ${entry.task}`);
  return { id, entry, changed };
}

// issue 稿：每次存成新一版 v<N>（N = 已有最大版本 + 1），旧版本目录一个字节都不动
export function applyIssueEntry(wt, { owner, repo, issue, demo, task, tier, note, by, today }) {
  const id = `issue-${issue}`;
  const entryRel = toEntryPath(owner, repo, id);
  const prev = readJson(join(wt, entryRel));
  if (prev && !isIssueEntry(prev)) throw new UserError(`${entryRel} 不是 issue 稿条目，没有改动`);
  const finalTask = task ?? prev?.task;
  if (!finalTask) throw new UserError('第一次存 issue 稿要给 --task "<任务名>"');
  const taskErr = validateTask(finalTask);
  if (taskErr) throw new UserError(taskErr);
  if (!demo) throw new UserError('add --issue 每次都要给 --demo <目录>：每次存成新一版');
  const versions = prev?.versions || [];
  const v = versions.reduce((m, x) => Math.max(m, x.v), 0) + 1;
  const demoRel = toVersionPath(owner, repo, issue, v);
  if (existsSync(join(wt, demoRel))) throw new UserError(`${demoRel} 已存在但条目里没有 v${v}，不覆盖。先核对 ${entryRel}`);
  copyDemo(demo, join(wt, demoRel));
  const entry = {
    owner, repo, issue, task: finalTask.trim(), tier: tier || prev?.tier || 'interaction',
    versions: [...versions, { v, date: today, by, note: String(note ?? '').trim() }], latest: v,
  };
  mkdirSync(dirname(join(wt, entryRel)), { recursive: true });
  writeFileSync(join(wt, entryRel), toIssueEntryJson(entry));
  git(wt, 'add', '-A', '--', entryRel, demoRel);
  const ignored = git(wt, 'ls-files', '--others', '--ignored', '--exclude-standard', '--', demoRel);
  if (ignored) throw new UserError(`这些 demo 文件被 .gitignore 挡住，没进仓库：\n${ignored}`);
  git(wt, 'commit', '-q', '-m', `demo: ${owner}/${repo} ${id} v${v} ${entry.task}`, '-m', `Save: ${randomUUID()}`);
  return { id, v, entry, changed: true };
}

// PR 关闭的 issue 里，在演示站有 issue 稿的那一个（按 GitHub 返回顺序取第一个）；再读它的评论找最新一条有效确认。
// 读不到 PR 或评论时直接报错：宁可不登记，也不把「未确认」写错进条目
export function selectIssueLink(wt, { owner, repo, pr, cwd }) {
  const ghRead = (args, what) => {
    const r = runCapture(GH, args, { cwd });
    if (!r.ok) throw new UserError(`${what}失败（${GH} ${args.join(' ')}）：${r.err || r.out}`);
    try { return JSON.parse(r.out); } catch { throw new UserError(`${what}：${GH} 返回的不是 JSON`); }
  };
  const view = ghRead(['pr', 'view', String(pr), '--repo', `${owner}/${repo}`, '--json', 'closingIssuesReferences'], `读 ${owner}/${repo}#${pr} 关闭的 issue `);
  for (const r of view.closingIssuesReferences || []) {
    const ref = { owner: r.repository?.owner?.login, repo: r.repository?.name, issue: r.number };
    if (validateOwnerRepo(ref.owner, ref.repo) || !Number.isInteger(ref.issue)) continue;
    const sheet = readJson(join(wt, toEntryPath(ref.owner, ref.repo, `issue-${ref.issue}`)));
    if (!isIssueEntry(sheet)) continue;
    if (!process.env.PR_DEMOS_CONFIRM_AUTHOR) throw new UserError('缺少 PR_DEMOS_CONFIRM_AUTHOR');
    const { comments } = ghRead(['issue', 'view', String(ref.issue), '--repo', `${ref.owner}/${ref.repo}`, '--json', 'comments'], `读 ${toIssueRef(ref)} 的评论`);
    return { ref: toIssueRef(ref), confirmedVersion: selectConfirmedVersion(comments, sheet.versions) };
  }
  return null;
}

// 只有「别人刚推过」才值得变基重试：git 自己的拒绝行写着 fetch first / non-fast-forward，
// 或两边几乎同时推、远端更新引用时旧值已变（incorrect old value provided / cannot lock ref / failed to update ref）。
// 其余拒绝（分支保护、大文件、钩子、权限、网络）重试也没用。只认行首的 git 拒绝行，不认远端钩子打印的 remote: 内容。
const RACE_RE = /^\s*! \[(?:rejected|remote rejected)\][^\n]*\((?:fetch first|non-fast-forward|incorrect old value provided|cannot lock ref[^)]*|failed to update ref)\)\s*$/m;
export const isNonFastForward = (stderr) => RACE_RE.test(stderr);

// 推送本条；被别人抢先就变基后重试（最多 3 次），同一条目真冲突时不覆盖，直接报出冲突文件。失败时带上 git 的原始报错。
// 给了 redo 时不变基：退回最新 origin/main 后重新生成本次提交（issue 稿要按最新的版本号重新编号，变基可能把两边同号的版本目录拼到一起）
export function pushWithRetry(wt, { retries = PUSH_RETRIES, log = () => {}, redo = null } = {}) {
  for (let attempt = 0; ; attempt++) {
    inspectSnapshot(wt);
    verifySource();
    const push = runCapture('git', ['push', 'origin', 'HEAD:main'], { cwd: wt });
    if (push.ok) return attempt;
    if (!isNonFastForward(push.err)) throw new UserError(`推送 pr-demos 被拒绝，重试也不会成功。git 原始报错：\n${push.err}`);
    if (attempt >= retries) throw new UserError(`推送 pr-demos 失败，已变基重试 ${retries} 次仍被抢先。最后一次 git 报错：\n${push.err}\n稍后重跑同一条命令`);
    git(wt, 'fetch', '-q', 'origin', 'main');
    if (redo) {
      log(`推送被拒（别人刚推过），按最新 main 重新生成后第 ${attempt + 1} 次重试…`);
      // 临时工作树必须完全等于最新 main：reset 不清未跟踪文件和空目录（复制 demo 时跳过 .DS_Store 留下的空目录会让重新编号撞号或混进旧版本）
      git(wt, 'reset', '-q', '--hard', 'origin/main');
      git(wt, 'clean', '-q', '-ffdx');
      inspectSnapshot(wt);
      redo();
      continue;
    }
    log(`推送被拒（别人刚推过），变基后第 ${attempt + 1} 次重试…`);
    if (gitTry(wt, 'rebase', '-q', 'origin/main') === null) {
      const conflicts = gitTry(wt, 'diff', '--name-only', '--diff-filter=U') || '（读不到）';
      gitTry(wt, 'rebase', '--abort');
      throw new UserError(`和别人同时改了同一条 demo，没有覆盖对方。冲突文件：\n${conflicts}\n确认后重跑同一条命令`);
    }
  }
}

// 线上 version.json 记录的提交必须是本地 main 的祖先，否则生成的旧站会盖掉别人刚发的新站
export function checkOnlineVersion(repoDir, onlineSha, ref = 'HEAD') {
  if (!onlineSha) return null;
  if (gitTry(repoDir, 'cat-file', '-e', `${onlineSha}^{commit}`) === null) return `线上版本 ${onlineSha.slice(0, 7)} 在本地找不到，先拉取 pr-demos 最新 main`;
  if (gitTry(repoDir, 'merge-base', '--is-ancestor', onlineSha, ref) === null) return `线上版本 ${onlineSha.slice(0, 7)} 比本地 ${ref} 新或已分叉，先拉取 pr-demos 最新 main 再生成`;
  return null;
}

export async function fetchOnlineVersion() {
  if (process.env.PR_DEMOS_SKIP_ONLINE === '1' && isAbsolute(process.env.PR_DEMOS_ORIGIN)) return null;
  try {
    const res = await fetch(`${SITE_URL}/version.json`, { cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { sha } = await res.json();
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('内容版本无效');
    return sha;
  } catch (err) {
    throw new UserError(`读不到线上版本（${SITE_URL}/version.json）：${err.message}。网络恢复后重跑`);
  }
}

async function withTempWorktree(store, fn) {
  const lock = join(store, '.git', 'pr-demos.lock');
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST' || attempt >= 300) throw err;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  try {
    return await withSnapshot(store, fn);
  } finally {
    rmdirSync(lock);
  }
}

function withSnapshot(store, fn) {
  verifySource();
  git(store, 'fetch', '-q', 'origin', 'refs/heads/main:refs/remotes/origin/main');
  const wt = join(store, '.worktrees', randomUUID());
  mkdirSync(dirname(wt), { recursive: true });
  git(store, 'worktree', 'add', '-q', '--detach', wt, 'origin/main');
  // 只移除自己建的临时工作树，不 prune、不碰仓库里其他工作树的登记
  const done = () => git(store, 'worktree', 'remove', '--force', wt);
  return Promise.resolve().then(() => { inspectSnapshot(wt); return fn(wt); }).finally(done);
}

// 真实路径：从最近的已存在父目录取 realpath（解开软链），再接上还不存在的尾部
function toRealPath(p) {
  let head = p;
  const tail = [];
  while (!existsSync(head)) {
    if (isLink(head)) throw new UserError(`--out 路径里有指向不存在位置的软链：${head}`);
    const up = dirname(head);
    if (up === head) break;
    tail.unshift(head.slice(up.length).replace(/^[\\/]+/, ''));
    head = up;
  }
  return join(realpathSync(head), ...tail);
}
function isLink(p) { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } }
const isInside = (base, p) => { const rel = relative(base, p); return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel); };

export function selectOutDir({ out, cwd, store }) {
  let picked;
  if (out) {
    const outDir = resolve(cwd, out);
    // 按真实路径判断：--out link/site 这类经软链指到工作目录外的路径也拒绝
    if (!isInside(cwd, outDir) || !isInside(realpathSync(cwd), toRealPath(outDir))) {
      throw new UserError(`--out 必须在当前工作目录 ${cwd} 之内（按真实路径算，软链指出去也不行；XD Sites 只收相对会话工作目录的部署路径，不能绝对路径、不能 ..），实际：${toRealPath(outDir)}`);
    }
    picked = { outDir, base: cwd };
  } else {
    const top = store;
    picked = { outDir: join(top, '_tmp', 'pr-demos-site'), base: top };
  }
  validateOutput(picked.outDir, store, picked.base);
  const problem = checkOutDirReusable(picked.outDir);
  if (problem) throw new UserError(problem);
  return picked;
}

async function buildFrom(wt, { outDir, base }) {
  const online = await fetchOnlineVersion();
  let problem = checkOnlineVersion(wt, online);
  if (problem) { git(wt, 'fetch', '-q', 'origin', 'main'); git(wt, 'checkout', '-q', '--detach', 'origin/main'); problem = checkOnlineVersion(wt, online); }
  if (problem) throw new UserError(problem);
  const sha = git(wt, 'rev-parse', 'HEAD');
  const { store, toolSha } = verifySource();
  validateOutput(outDir, store, base);
  const templateSha = git(wt, 'rev-parse', 'HEAD:site');
  const { entries } = buildSite(wt, outDir, { sha, toolSha, templateSha });
  return { outDir, base, sha, count: entries.length };
}

export async function addCommand(opts, log = console.error) {
  if (opts.issue !== undefined) return addIssueCommand(opts, log);
  if (opts.note !== undefined) throw new UserError('--note 只给 --issue 用');
  const tierErr = opts.tier ? validateTier(opts.tier) : null;
  if (tierErr) throw new UserError(tierErr);
  if (opts.task) { const e = validateTask(opts.task); if (e) throw new UserError(e); }
  if (opts.demo) { const errs = validateDemoDir(resolve(opts.demo)); if (errs.length) throw new UserError(`demo 目录不合规：\n- ${errs.join('\n- ')}`); }
  if (opts.repo && !/^[^/]+\/[^/]+$/.test(opts.repo)) throw new UserError(`--repo 要写成 owner/repo，实际「${opts.repo}」`);
  const cwd = opts.cwd || process.cwd();
  const ctx = selectPrContext({ cwd, pr: opts.pr, repo: opts.repo, draft: opts.draft });
  const repoErr = validateOwnerRepo(ctx.owner, ctx.repo);
  if (repoErr) throw new UserError(repoErr);
  const { store } = verifySource();
  const target = selectOutDir({ out: opts.out, cwd: opts.out ? cwd : ctx.top, store }); // 先校验 --out，再写仓库
  return withTempWorktree(store, async (wt) => {
    const issueLink = ctx.pr ? selectIssueLink(wt, { ...ctx, cwd: ctx.top }) : null;
    const res = applyEntry(wt, {
      ...ctx, issueLink, demo: opts.demo ? resolve(opts.demo) : null, task: opts.task, tier: opts.tier,
      by: process.env.PR_DEMOS_BY || 'demo', today: opts.today || toBeijingDate(),
    });
    if (res.changed) pushWithRetry(wt, { log });

    const site = await buildFrom(wt, target);
    return { ...res, ...ctx, url: toDemoUrl(ctx.owner, ctx.repo, res.id), site };
  });
}

// add --issue：给 issue 存界面稿。和 --pr / --draft / --repo 互斥，先校验完所有参数再碰仓库
async function addIssueCommand(opts, log) {
  if (opts.pr !== undefined || opts.draft) throw new UserError('--issue 和 --pr / --draft 不能同时用');
  if (opts.repo) throw new UserError('--issue 已写明仓库，不用再给 --repo');
  const ref = parseIssueRef(opts.issue);
  if (!ref) throw new UserError(`--issue 要写成 owner/repo#号，实际「${opts.issue}」`);
  const tierErr = opts.tier ? validateTier(opts.tier) : null;
  if (tierErr) throw new UserError(tierErr);
  if (opts.task) { const e = validateTask(opts.task); if (e) throw new UserError(e); }
  const noteErr = opts.note !== undefined ? validateNote(opts.note) : null;
  if (noteErr) throw new UserError(noteErr);
  if (!opts.demo) throw new UserError('add --issue 每次都要给 --demo <目录>：每次存成新一版');
  const errs = validateDemoDir(resolve(opts.demo));
  if (errs.length) throw new UserError(`demo 目录不合规：\n- ${errs.join('\n- ')}`);
  const cwd = opts.cwd || process.cwd();
  const { store } = verifySource();
  const target = selectOutDir({ out: opts.out, cwd, store });
  return withTempWorktree(store, async (wt) => {
    let res;
    const apply = () => {
      res = applyIssueEntry(wt, {
        ...ref, demo: resolve(opts.demo), task: opts.task, tier: opts.tier, note: opts.note,
        by: process.env.PR_DEMOS_BY || 'demo', today: opts.today || toBeijingDate(),
      });
    };
    apply();
    pushWithRetry(wt, { log, redo: apply });

    const url = toDemoUrl(ref.owner, ref.repo, `${res.id}/v${res.v}`);
    let site;
    try {
      site = await buildFrom(wt, target);
    } catch (err) {
      // 已推送：重跑 add --issue 会再存一版，所以明确告诉调用方改跑 build
      const why = err instanceof UserError ? err.message : err.stack || String(err);
      throw new UserError(`v${res.v} 已存进 pr-demos main（${url}），但生成发布目录失败：${why}\n不要重跑 add --issue（会再存一版 v${res.v + 1}）。问题解决后跑 build${opts.out ? ` --out ${opts.out}` : ''} 生成发布目录再发布`);
    }
    return { ...res, ...ref, url, latestUrl: toDemoUrl(ref.owner, ref.repo, res.id), site };
  });
}

export async function buildCommand(opts = {}) {
  const { store } = verifySource();
  const target = selectOutDir({ out: opts.out, cwd: opts.cwd || process.cwd(), store });
  return withTempWorktree(store, (wt) => buildFrom(wt, target));
}

// 读线上条目 JSON（不是看页面 200）
async function fetchOnlineEntry(owner, repo, id) {
  const entryUrl = `${SITE_URL}/${toEntryPath(owner, repo, id)}`;
  const res = await fetch(entryUrl, { cache: 'no-store' }).catch((err) => { throw new UserError(`访问 ${entryUrl} 失败：${err.message}`); });
  if (res.status === 404) throw new UserError(`还没上线：${entryUrl} 返回 404。先按 add 打印的步骤发布站点`);
  if (!res.ok) throw new UserError(`读线上条目失败：${entryUrl} 返回 HTTP ${res.status}`);
  return res.json().catch(() => { throw new UserError(`线上条目不是合法 JSON：${entryUrl}`); });
}
async function checkDemoOnline(demoRel) {
  const demoUrl = `${SITE_URL}/${demoRel}/index.html`;
  const demoRes = await fetch(demoUrl, { cache: 'no-store' }).catch(() => null);
  if (!demoRes || !demoRes.ok) throw new UserError(`条目已上线但演示本体打不开：${demoUrl} 返回 ${demoRes ? demoRes.status : '网络错误'}`);
}

// 线上核对：读线上 entries/<owner>/<repo>/<编号>.json，再确认演示本体能打开
export async function checkCommand(ownerRepo, num) {
  const [owner, repo] = String(ownerRepo || '').split('/');
  if (ownerRepo !== owner + '/' + repo || validateOwnerRepo(owner, repo)) throw new UserError(`用法：check <owner/repo> <PR号>，实际「${ownerRepo}」`);
  const id = /^\d+$/.test(String(num)) ? `pr-${num}` : String(num || '');
  if (!/^(pr-\d+|draft-[a-z0-9-]+)$/.test(id)) throw new UserError(`PR 号要是数字（或 draft-<短串>），实际「${num}」`);
  const e = await fetchOnlineEntry(owner, repo, id);
  const expectPr = id.startsWith('pr-') ? Number(id.slice(3)) : null;
  if (isIssueEntry(e) || e.owner !== owner || e.repo !== repo || (e.pr ?? null) !== expectPr || (!expectPr && id !== 'draft-' + e.slug)) {
    throw new UserError(`线上条目对不上：期望 ${owner}/${repo} PR ${expectPr ?? '草稿'}，实际 ${e.owner}/${e.repo} PR ${e.pr ?? '草稿'}`);
  }
  await checkDemoOnline(toDemoPath(owner, repo, id));
  return { entry: e, url: toDemoUrl(owner, repo, id) };
}

// issue 稿线上核对：不给 --version 时核对最新版
export async function checkIssueCommand(issueRef, version) {
  const ref = parseIssueRef(issueRef);
  if (!ref) throw new UserError(`用法：check --issue <owner/repo#号> [--version <N>]，实际「${issueRef}」`);
  if (version !== undefined && !/^[1-9]\d*$/.test(String(version))) throw new UserError(`--version 要是正整数，实际「${version}」`);
  const id = `issue-${ref.issue}`;
  const e = await fetchOnlineEntry(ref.owner, ref.repo, id);
  if (!isIssueEntry(e) || e.owner !== ref.owner || e.repo !== ref.repo || e.issue !== ref.issue) {
    throw new UserError(`线上条目对不上：期望 ${toIssueRef(ref)} 的 issue 稿，实际 ${e.owner}/${e.repo}#${e.issue ?? '?'}`);
  }
  if (!Number.isSafeInteger(e.latest) || !e.latest || e.versions.length !== e.latest || e.versions.some((x,i) => x?.v !== i+1)) {
    throw new UserError('线上版本索引不连续');
  }
  const v = version !== undefined ? Number(version) : e.latest;
  if (!e.versions.some((x) => x.v === v)) throw new UserError(`线上还没有 v${v}（最新 v${e.latest}）。先按 add 打印的步骤发布站点`);
  await checkDemoOnline(toVersionPath(ref.owner, ref.repo, ref.issue, v));
  return { entry: e, v, url: toDemoUrl(ref.owner, ref.repo, `${id}/v${v}`) };
}

const tool = dirname(dirname(fileURLToPath(import.meta.url)));

function assertPrivateOrigin(store) {
  const origin = git(store, 'remote', 'get-url', '--all', 'origin');
  const push = git(store, 'remote', 'get-url', '--push', '--all', 'origin');
  if (origin !== push || origin.includes('\n') || origin !== process.env.PR_DEMOS_ORIGIN) {
    throw new UserError('存储读写来源必须唯一且与 PR_DEMOS_ORIGIN 一致');
  }
  if (git(store, 'remote') !== 'origin') throw new UserError('存储检出只允许唯一来源');
  if (isAbsolute(origin)) {
    const repo = git(tool, 'rev-parse', '--show-toplevel');
    if (isInside(repo, origin) || isInside(store, origin) || isInside(origin, store)) throw new UserError('裸仓必须与程序和存储检出分离');
    if (realpathSync(origin) !== origin || git(origin, 'rev-parse', '--is-bare-repository') !== 'true'
        || git(origin, 'remote') || (lstatSync(origin).mode & 0o077)) {
      throw new UserError('本地存储须为独享的无上游裸仓（0700）');
    }
    return;
  }
  assertPrivateGitHub(store, origin);
}

function assertPrivateGitHub(store, origin) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(origin);
  if (!match) throw new UserError('无法核实存储来源');
  const info = JSON.parse(run('gh', ['repo', 'view', match[1], '--json', 'visibility,nameWithOwner'], { cwd: store }));
  if (info.visibility !== 'PRIVATE' || info.nameWithOwner !== match[1]) throw new UserError('只允许已核实的私有存储');
}

export function verifySource() {
  if (!STORE || !isAbsolute(STORE) || realpathSync(STORE) !== STORE) throw new UserError('PR_DEMOS_HOME 必须是存储仓的真实绝对路径');
  if (!/^https?:\/\/[^/]+$/.test(SITE_URL) || new URL(SITE_URL).origin !== SITE_URL) throw new UserError('请明确配置 PR_DEMOS_SITE_URL');
  const repo = git(tool, 'rev-parse', '--show-toplevel');
  if (tool !== join(repo, 'tools/pr-demos') || STORE === repo || isInside(repo, STORE) || isInside(STORE, repo)
      || git(STORE, 'rev-parse', '--show-toplevel') !== STORE || isLink(join(STORE, '.worktrees'))) {
    throw new UserError('程序仓和存储仓须为独立目录');
  }
  const files = ['bin/pr-demos.mjs', 'src/store.mjs', 'src/site.mjs', 'src/lib.mjs'];
  const toolSha = git(tool, 'rev-parse', 'HEAD');
  for (const file of files) {
    const path = join(tool, file);
    if (realpathSync(path) !== path || git(tool, 'hash-object', '--no-filters', path) !== git(tool, 'rev-parse', toolSha + ':tools/pr-demos/' + file)) {
      throw new UserError('程序文件与提交不一致');
    }
  }
  if (!lstatSync(join(STORE, '.git')).isDirectory()) throw new UserError('请指定存储主检出');
  assertPrivateOrigin(STORE);
  return { store: STORE, toolSha };
}

function validateOutput(dir, store, base) {
  if (toRealPath(dir) !== dir) throw new UserError('输出路径不能经过软链');
  if (dir === store || isInside(dir, store) || isInside(dir, tool)) throw new UserError('不能覆盖存储仓或工具目录');
  const caller = gitTry(base, 'rev-parse', '--show-toplevel');
  const commonDir = cwd => git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  for (let p = dir; ; p = dirname(p)) {
    if (p === tool || p === process.env.PR_DEMOS_ORIGIN || p.endsWith('/.git')
        || (existsSync(join(p, 'HEAD')) && existsSync(join(p, 'objects')))) {
      throw new UserError('禁止向程序目录或 Git 管理目录输出');
    }
    if (existsSync(join(p, '.git'))) {
      if (p !== caller) throw new UserError('禁止向其他仓库输出');
      if (commonDir(p) === commonDir(tool)) throw new UserError('禁止向程序仓输出');
      if (git(p, '--literal-pathspecs', 'ls-files', '--', dir)) throw new UserError('输出目录已有受跟踪文件');
      if (commonDir(p) === commonDir(store)) {
        if (p !== store || !isInside(join(store, '_tmp'), dir)) throw new UserError('内容仓只允许在 _tmp 下输出');
        git(store, 'check-ignore', '-q', join(dir, 'index.html'));
      } else if (git(p, 'remote')) {
        if (git(p, 'remote') !== 'origin') throw new UserError('无法核实调用仓来源');
        const origin = git(p, 'remote', 'get-url', '--all', 'origin');
        if (origin !== git(p, 'remote', 'get-url', '--push', '--all', 'origin')) throw new UserError('调用仓读写来源不一致');
        assertPrivateGitHub(p, origin);
      }
      return;
    }
    if (dirname(p) === p) break;
  }
  if (caller) throw new UserError('输出路径与调用仓不一致');
}
