#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, realpathSync, existsSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { snapshotHash, githubRepo, sourceKey } from './context-integrity.mjs';

const APPROVE_EXEC_LIB = join(dirname(realpathSync(fileURLToPath(import.meta.url))), '../../approve-exec/scripts/lib');
const { AppTokenError, getInstallationToken, INSTALLATION_OWNERS } = await import(pathToFileURL(join(APPROVE_EXEC_LIB, 'app-token.mjs')).href);
const { ghEnvFor, personalGhEnv } = await import(pathToFileURL(join(APPROVE_EXEC_LIB, 'github.mjs')).href);

export const GH_APP = 'PraiseTriage';
const isAppTokenError = (err) => err instanceof AppTokenError || err?.name === 'AppTokenError';

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase());

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`);
    error.code = 'MISSING_INSTALLATION';
    throw error;
  }
  return getInstallationToken(owner, options);
}

function repoFromGhArgs(args) {
  let gqlOwner = '';
  let gqlName = '';
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--repo' || arg === '-R') return { repo: String(args[i + 1] ?? ''), owner: String(args[i + 1] ?? '').split('/')[0] };
    if (arg.startsWith('--repo=')) { const repo = arg.slice('--repo='.length); return { repo, owner: repo.split('/')[0] }; }
    if (arg.startsWith('-R=')) { const repo = arg.slice('-R='.length); return { repo, owner: repo.split('/')[0] }; }
    const match = /^\/?repos\/([\w.-]+\/[\w.-]+)(?:\/|$|\?)/.exec(arg);
    if (match) return { repo: match[1], owner: match[1].split('/')[0] };
    if ((arg === '-f' || arg === '-F' || arg === '--field' || arg === '--raw-field') && typeof args[i + 1] === 'string') {
      if (args[i + 1].startsWith('owner=')) gqlOwner = args[i + 1].slice('owner='.length);
      if (args[i + 1].startsWith('name=')) gqlName = args[i + 1].slice('name='.length);
    }
  }
  if (gqlOwner) return { repo: gqlName ? `${gqlOwner}/${gqlName}` : '', owner: gqlOwner };
  return { repo: '', owner: '' };
}

export function parseIssue(value) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/([1-9]\d*)\/?$/.exec(value || '');
  if (!match) throw new Error('issue 必须是 github.com/OWNER/REPO/issues/NUMBER URL');
  return { repo: `${match[1]}/${match[2]}`, owner: match[1], name: match[2], number: Number(match[3]), url: value.replace(/\/$/, '') };
}

function command(bin, args, cwd) {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (r.error || r.status !== 0) throw new Error(`${bin} 读取失败 (${r.error?.code || r.status}); 未保存命令错误正文`);
  return r.stdout;
}

export function createGhRunner({ spawn = spawnSync, env = process.env, getToken } = {}) {
  const envCache = new Map();
  const baseEnv = { ...env, GIT_OPTIONAL_LOCKS: '0' };
  return (args) => {
    const { owner, repo } = repoFromGhArgs(args);
    let childEnv;
    if (!owner) {
      process.stderr.write('personal_fallback: unknown_owner\n');
      childEnv = personalGhEnv(baseEnv);
    } else {
      const key = `${owner.toLowerCase()}\0${repo.toLowerCase()}`;
      if (!envCache.has(key)) {
        envCache.set(key, ghEnvFor(owner, { app: GH_APP, repository: repo, env: baseEnv, getToken: getToken ?? resolveAppToken }));
      }
      childEnv = envCache.get(key);
    }
    const r = spawn('gh', args, { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, env: childEnv });
    if (r.error || r.status !== 0) throw new Error(`gh 读取失败 (${r.error?.code || r.status}); 未保存命令错误正文`);
    return JSON.parse(r.stdout);
  };
}

const gh = createGhRunner();
export function filterComments(comments, { cutoff = null, excludeAuthors = [], exclusionMode = 'legacy', excludeCommentKeys = [], repo = null } = {}) {
  const kept = [], excluded = [];
  const t = cutoff ? Date.parse(cutoff) : Infinity;
  if (!Number.isFinite(t) && cutoff) throw new Error('cutoff 必须是有效 ISO 时间');
  const authors = new Set(excludeAuthors.map(x => x.toLowerCase()));
  if (!['legacy', 'explicit-ids'].includes(exclusionMode)) throw new Error('exclusionMode 无效');
  if (exclusionMode === 'explicit-ids' && !githubRepo(`https://github.com/${repo}`)) throw new Error('精确排除需要 repo');
  if (!Array.isArray(excludeCommentKeys) || excludeCommentKeys.some(k => !k || !/^[\w.-]+\/[\w.-]+$/.test(k.repo || '') || !['discussion','review','inline-review'].includes(k.kind) || !Number.isSafeInteger(k.id) || k.id < 1)) throw new Error('精确排除键无效');
  const keys = new Set(excludeCommentKeys.map(k => `${k.repo.toLowerCase()}:${k.kind}:${k.id}`));
  for (const c of comments) {
    let reason = null;
    if (exclusionMode === 'explicit-ids' && keys.has(`${repo.toLowerCase()}:${c.kind || 'discussion'}:${c.id}`)) reason = 'verified-own-assessment';
    else if (exclusionMode === 'legacy' && (authors.has((c.user?.login || '').toLowerCase()) || /<!--\s*slack-sync\s+type=issue-analysis\b/i.test(c.body || ''))) reason = 'analysis-excluded';
    else if (Date.parse(c.created_at) >= t) reason = 'after-cutoff';
    else if (Date.parse(c.updated_at) >= t) reason = 'edited-after-cutoff';
    if (reason) excluded.push({ id: c.id, reason });
    else kept.push({ id: c.id, author: c.user?.login || 'unknown', url: c.html_url, created_at: c.created_at, updated_at: c.updated_at, body: c.body || '', ...(c.kind ? { kind: c.kind } : {}), ...(c.commit_id ? { commit_id: c.commit_id } : {}), ...(c.path ? { path: c.path, line: c.line ?? c.original_line } : {}), ...(c.review_state ? { review_state: c.review_state } : {}) });
  }
  return { kept, excluded };
}

export function collectRelated(url, { cutoff = null, excludeAuthors = [], exclusionMode = 'legacy', excludeCommentKeys = [], maxPages = 20 } = {}, api = gh) {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/([1-9]\d*)\/?$/.exec(url || '');
  if (!match) throw new Error('related 必须为 GitHub issue/PR URL');
  const repo = `${match[1]}/${match[2]}`, number = Number(match[4]), gaps = [], excluded = [], discussions = [];
  const raw = api(['api', '--method', 'GET', `repos/${repo}/issues/${number}`]);
  const isPr = Boolean(raw.pull_request), cutoffMs = cutoff ? Date.parse(cutoff) : Infinity;
  if (cutoff && (!Number.isFinite(cutoffMs) || Date.parse(raw.created_at) >= cutoffMs)) throw new Error('关联记录在截止时间尚不存在或 cutoff 无效');
  let body = raw.body || '', lastEditedAt = null;
  try {
    const field = isPr ? 'pullRequest' : 'issue';
    const edit = api(['api', 'graphql', '-f', `query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){${field}(number:$number){lastEditedAt}}}`, '-f', `owner=${match[1]}`, '-f', `name=${match[2]}`, '-F', `number=${number}`]);
    const value = edit.data?.repository?.[field];
    if (!value || !Object.hasOwn(value, 'lastEditedAt') || edit.errors) throw new Error('unknown edits');
    lastEditedAt = value.lastEditedAt;
    if (lastEditedAt && Date.parse(lastEditedAt) >= cutoffMs) { body = ''; gaps.push('正文在 cutoff 后编辑，已排除，需另取当时版本。'); }
  } catch (err) { if (isAppTokenError(err)) throw err; if (cutoff) body = ''; gaps.push('正文编辑历史未确认；历史模式已隔离未知版本的正文。'); }
  const feeds = [[`repos/${repo}/issues/${number}/comments`, 'discussion']];
  let pull = null;
  if (isPr) {
    try { const p = api(['api', '--method', 'GET', `repos/${repo}/pulls/${number}`]); pull = { head_sha: p.head?.sha, base_sha: p.base?.sha, merged_at: p.merged_at, state: p.state, updated_at: p.updated_at }; }
    catch (err) { if (isAppTokenError(err)) throw err; gaps.push('PR head/base 状态未取得。'); }
    feeds.push([`repos/${repo}/pulls/${number}/reviews`, 'review'], [`repos/${repo}/pulls/${number}/comments`, 'inline-review']);
  }
  for (const [endpoint, kind] of feeds) {
    let complete = false;
    try {
      for (let page = 1; page <= maxPages; page++) {
        const entries = api(['api', '--method', 'GET', `${endpoint}?per_page=100&page=${page}`]);
        if (!Array.isArray(entries)) throw new Error('invalid page');
        const normalized = entries.filter(c => kind !== 'review' || c.submitted_at).map(c => ({ ...c, kind, created_at: c.created_at || c.submitted_at, updated_at: c.updated_at || c.submitted_at, ...(kind === 'review' ? { review_state: c.state } : {}) }));
        const selected = filterComments(normalized, { cutoff, excludeAuthors, exclusionMode, excludeCommentKeys, repo });
        discussions.push(...selected.kept); excluded.push(...selected.excluded.map(c => ({ ...c, kind })));
        if (entries.length < 100) { complete = true; break; }
      }
      if (!complete) gaps.push(`${kind} 达到分页上限，不能声称讨论完整。`);
    } catch (err) { if (isAppTokenError(err)) throw err; gaps.push(`${kind} 读取失败，不能声称没有反馈。`); }
  }
  if (excluded.some(c => c.reason === 'edited-after-cutoff')) gaps.push('部分讨论在 cutoff 后编辑已排除，历史讨论不完整。');
  if (isPr && cutoff) gaps.push('review 正文的独立编辑历史及线程 resolve 状态未完整还原；PR 状态/head 为当前快照，需核对时间。');
  try {
    const after = api(['api', '--method', 'GET', `repos/${repo}/issues/${number}`]);
    if (after.updated_at !== raw.updated_at || after.body !== raw.body || after.title !== raw.title || after.state !== raw.state) gaps.push('关联记录采集期间发生变化，不是原子快照。');
    if (isPr && pull) {
      const afterPull = api(['api', '--method', 'GET', `repos/${repo}/pulls/${number}`]);
      if (afterPull.head?.sha !== pull.head_sha || afterPull.base?.sha !== pull.base_sha || afterPull.state !== pull.state || afterPull.merged_at !== pull.merged_at) gaps.push('关联 PR 的 head/base/状态在采集期间变化，需重新取证。');
    }
  } catch (err) { if (isAppTokenError(err)) throw err; gaps.push('采集后未能复核关联记录是否变化。'); }
  discussions.sort((a,b) => a.created_at.localeCompare(b.created_at));
  return { url, repo, number, type: isPr ? 'pr' : 'issue', title: raw.title, author: raw.user?.login || 'unknown', body, last_edited_at: lastEditedAt, state: raw.state, created_at: raw.created_at, updated_at: raw.updated_at, observed_at: new Date().toISOString(), pull, discussions, excluded_comments: excluded, data_gaps: gaps };
}

export function collectContext({ issueUrl, repoDir, ref = 'origin/main', cutoff = null, excludeAuthors = [], exclusionMode = 'legacy', excludeCommentKeys = [], maxPages = 20, relatedUrls = [], codeRepo = null, reportedVersion = null, platform = null, supplementalSources = [] }, api = gh, git = command) {
  const issue = parseIssue(issueUrl);
  const expectedRepo = codeRepo || issue.repo;
  if (!/^[\w.-]+\/[\w.-]+$/.test(expectedRepo)) throw new Error('code-repo 必须为 OWNER/REPO');
  if (!/^(?:[a-fA-F0-9]{7,40}|origin\/main|HEAD)$/.test(ref)) throw new Error('ref 只接受 SHA、origin/main 或 HEAD');
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new Error('max-pages 应为 1..100');
  if (cutoff && !Number.isFinite(Date.parse(cutoff))) throw new Error('无效 cutoff');
  const sha = git('git', ['-C', resolve(repoDir), 'rev-parse', '--verify', `${ref}^{commit}`]).trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('无法取得完整 Git SHA');
  const localRepo = githubRepo(git('git', ['-C', resolve(repoDir), 'remote', 'get-url', 'origin']).trim());
  if (localRepo !== expectedRepo.toLowerCase()) throw new Error('本地仓库 origin 与受检仓不符；跨仓评估请明确 --code-repo，未输出 remote 原文');
  const localChanges = Boolean(git('git', ['-C', resolve(repoDir), 'status', '--porcelain', '--untracked-files=normal']).trim());
  const endpoint = `repos/${issue.repo}/issues/${issue.number}`;
  const raw = api(['api', '--method', 'GET', endpoint]);
  if (raw.pull_request) throw new Error('输入是 PR；本技能入口需要 issue');
  if (cutoff && Date.parse(raw.created_at) >= Date.parse(cutoff)) throw new Error('issue 尚未在 cutoff 前创建');
  const dataGaps = [], allComments = [];
  let remoteMainSha = null, remoteCheckedAt = null;
  if (ref === 'origin/main') {
    try {
      const remote = api(['api', '--method', 'GET', `repos/${expectedRepo}/commits/main`]);
      if (!/^[a-f0-9]{40}$/.test(remote.sha || '')) throw new Error('invalid remote SHA');
      remoteMainSha = remote.sha; remoteCheckedAt = new Date().toISOString();
      if (remoteMainSha !== sha) dataGaps.push('本地 origin/main 与当前远端 main 不同；本评估仅适用于所列 SHA，未自动 fetch。');
    } catch (err) { if (isAppTokenError(err)) throw err; dataGaps.push('远端 main 新鲜度未确认；不把本地 origin/main 称为最新主干。'); }
  }
  let complete = false, commentsReadFailed = false;
  for (let page = 1; page <= maxPages; page++) {
    let entries;
    try { entries = api(['api', '--method', 'GET', `${endpoint}/comments?per_page=100&page=${page}`]); }
    catch (err) { if (isAppTokenError(err)) throw err; commentsReadFailed = true; dataGaps.push('评论读取失败，不能声称已核对完整讨论。'); break; }
    if (!Array.isArray(entries)) throw new Error('评论响应不是数组');
    allComments.push(...entries);
    if (entries.length < 100) { complete = true; break; }
  }
  if (!complete && !commentsReadFailed) dataGaps.push(`评论达到 ${maxPages} 页上限，讨论可能不全。`);
  let lastEditedAt = null, editHistoryKnown = false;
  try {
    const edit = api(['api', 'graphql', '-f', 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){lastEditedAt}}}', '-f', `owner=${issue.owner}`, '-f', `name=${issue.name}`, '-F', `number=${issue.number}`]);
    const node = edit.data?.repository?.issue;
    if (!node || !Object.hasOwn(node, 'lastEditedAt') || edit.errors) throw new Error('missing edit metadata');
    lastEditedAt = node.lastEditedAt; editHistoryKnown = true;
  } catch (err) { if (isAppTokenError(err)) throw err; dataGaps.push('正文编辑时间不可得，历史正文是否与 cutoff 时一致尚未确认。'); }
  const excludeBody = Boolean(cutoff && (!editHistoryKnown || (lastEditedAt && Date.parse(lastEditedAt) >= Date.parse(cutoff))));
  if (excludeBody) dataGaps.push('issue 历史正文不可确认或在 cutoff 后编辑，已隔离当前正文；需取得当时版本。');
  const filtered = filterComments(allComments, { cutoff, excludeAuthors, exclusionMode, excludeCommentKeys, repo: issue.repo });
  if (filtered.excluded.some(c => c.reason === 'edited-after-cutoff')) dataGaps.push('部分早期评论在 cutoff 后编辑，已排除，历史讨论因此不完整。');
  try {
    const after = api(['api', '--method', 'GET', endpoint]);
    if (after.updated_at !== raw.updated_at || after.body !== raw.body || after.title !== raw.title) dataGaps.push('采集期间 issue 发生变化，输入不是原子快照。');
  } catch (err) { if (isAppTokenError(err)) throw err; dataGaps.push('采集后未能复核 issue 是否变化。'); }
  const related = [];
  for (const url of [...new Set(relatedUrls)]) {
    try { const item = collectRelated(url, { cutoff, excludeAuthors, exclusionMode, excludeCommentKeys, maxPages }, api); related.push(item); dataGaps.push(...item.data_gaps.map(gap => `${url}：${gap}`)); }
    catch (err) { if (isAppTokenError(err)) throw err; dataGaps.push(`${url}：关联记录读取失败或不在截止时间内，不能判断不存在。`); }
  }
  const sources = [];
  const occupied = new Set([issue.url, ...filtered.kept.map(c => sourceKey(c.url)), ...related.flatMap(r => [sourceKey(r.url), ...r.discussions.map(c => sourceKey(c.url))])]);
  for (const source of supplementalSources) {
    const key = sourceKey(source.url);
    if (!key || occupied.has(key) || !source.body?.trim() || source.body.length > 200000 || !Number.isFinite(Date.parse(source.observed_at)) || Date.parse(source.observed_at) > Date.now()) throw new Error('补充来源需唯一 HTTPS URL、已读取原文和有效获取时间，单份原文最多 200000 字符');
    if (cutoff && Date.parse(source.observed_at) >= Date.parse(cutoff)) { dataGaps.push(`${source.url}：补充来源取得时间晚于 cutoff，已隔离。`); continue; }
    sources.push({url:source.url,title:source.title || '',body:source.body,observed_at:source.observed_at});occupied.add(key);
  }
  const context = {
    schema_version: 2, captured_at: new Date().toISOString(), cutoff,
    issue: { url: issue.url, repo: issue.repo, number: issue.number, title: raw.title, body: excludeBody ? '' : raw.body || '', state: raw.state, author: raw.user?.login || 'unknown', created_at: raw.created_at, updated_at: raw.updated_at, last_edited_at: lastEditedAt, edit_history_known: editHistoryKnown, observed_at: new Date().toISOString() },
    baseline: { repo: expectedRepo, sha, requested_ref: ref },
    scene: { source_scope: 'committed_snapshot', reported_version: reportedVersion, platform, deployment: 'unknown', configuration: 'unknown', local_changes_present: localChanges, remote_main_sha: remoteMainSha, remote_checked_at: remoteCheckedAt,
      unknowns: [...(!reportedVersion ? ['报障构建与受检 SHA 的对应关系未确认。'] : ['报障版本来自调用者，尚未证明与受检 SHA 对应。']), ...(!platform ? ['报障平台未在现场卡中确认。'] : []), '实际部署和有效配置未核实；源码结论不自动适用于线上。', ...(localChanges ? ['工作树有未提交内容，本次只读取固定 Git 对象，不代表当前工作树。'] : [])] },
    comments: filtered.kept, excluded_comments: filtered.excluded,
    pagination: { complete, fetched: allComments.length, reported_count: raw.comments },
    related, sources, data_gaps: dataGaps,
    analysis_policy: { execution: 'none', allowed_run_urls: [], blind: Boolean(cutoff), excluded_authors: excludeAuthors, require_coverage: true }
  };
  if (complete && allComments.length < raw.comments) context.data_gaps.push('取到的评论数少于 issue 元数据，讨论完整性待核实。');
  context.snapshot_sha256 = snapshotHash(context);
  return context;
}

function options(argv) {
  const o = { excludeAuthors: [], relatedUrls: [], supplementalSources: [] }, keys = { '--issue': 'issueUrl', '--repo-dir': 'repoDir', '--ref': 'ref', '--cutoff': 'cutoff', '--out': 'out', '--max-pages': 'maxPages', '--code-repo': 'codeRepo', '--reported-version': 'reportedVersion', '--platform': 'platform', '--exclusion-mode': 'exclusionMode' };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!value || (!keys[key] && !['--exclude-author', '--related', '--source-file', '--exclude-comments-file'].includes(key))) throw new Error(`未知或缺值参数: ${key}`);
    if (key === '--exclude-author') o.excludeAuthors.push(value);
    else if (key === '--related') o.relatedUrls.push(value);
    else if (key === '--exclude-comments-file') { if (!isAbsolute(value)) throw new Error('exclude-comments-file 必须为绝对路径'); o.excludeCommentKeys = JSON.parse(readFileSync(value, 'utf8')); }
    else if (key === '--source-file') { if (!isAbsolute(value)) throw new Error('source-file 必须为绝对路径'); o.supplementalSources.push(JSON.parse(readFileSync(value, 'utf8'))); }
    else o[keys[key]] = value;
  }
  if (!o.issueUrl || !o.repoDir || !o.out) throw new Error('需要 --issue --repo-dir --out');
  if (o.maxPages) o.maxPages = Number(o.maxPages);
  return o;
}
if (process.argv[1] && existsSync(resolve(process.argv[1])) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    const o = options(process.argv.slice(2)), context = collectContext(o);
    mkdirSync(dirname(resolve(o.out)), { recursive: true });
    writeFileSync(o.out, JSON.stringify(context, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ output: resolve(o.out), repo: context.baseline.repo, sha: context.baseline.sha, comments: context.comments.length, gaps: context.data_gaps.length, snapshot_sha256: context.snapshot_sha256 }));
  } catch (e) { console.error(`采集失败：${e.message}`); process.exitCode = 1; }
}
