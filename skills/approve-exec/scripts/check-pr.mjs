#!/usr/bin/env node
// check-pr.mjs — 批准执行（2026-11-07 改版）lead 的确定性检查，不读台账。只读 GitHub。
//   --stage acceptance：执行会话发来「待验收」时跑。PR 必须还是 Draft，当前 head 全部检查跑完且通过，改动在子 issue 范围内，
//                       PR 正文有「任务 issue」一行、「验收对照」覆盖全部 SC，ready 档正文检查通过（每条 SC 有状态和证据），
//                       子 issue 待定问题都已写「已定」。
//   --stage ready：执行会话发来「已转正式」时跑。PR 已不是 Draft（已合并也算过），当前 head 全部检查跑完且通过。
//   --stage recheck：判通过后 PR 又有新提交时跑（v3，#104）。只看判通过的版本到当前版本之间的新增改动：
//                    范围、存量测试有没有被删行（存量只算 base 上已有的测试文件，#117）、CI。
//   --stage merge：lead 合并子 PR 或发合并请求前跑（#233）。检查当前 head 上必须有写明审查通过和 e2e 通过的
//                  verdict_pass 或 prereview 事件（与 build-accept/scripts/accept.mjs 共用同一判据）。
// 「CI 全绿」两端同一口径：全部检查（不只必需检查）跑完，pass 或 skipping（astra 审查 #7）。
// 检查全过只是必要条件：lead 还要对照子 issue 的「目标」「原因」「不做」看 diff 是否做对了事。
//
// CLI: node scripts/check-pr.mjs --item <owner/repo#号> --pr <PR 号> [--head <40 位 sha>] [--stage acceptance|ready|recheck|merge]
//        [--accepted-head <40 位 sha>（recheck 必填，取自最新的 verdict_pass 事件）]
//        [--repo-dir <本机仓库目录>（acceptance 供 verify-pr.mjs 跑本机命令与反证）]
//        [--gh-fixture <夹具>]
// 输出：一行 JSON {ok, stage, ref, pr, head, checks:[{name, ok, detail}], judgement?:[…], verify?:{…}}；全部通过 exit 0，否则 exit 2。
// 范围判定（#114）：在子 issue「范围」里或命中仓库卡 always_allowed 的通过；范围外但 PR 正文「范围对照」写了说明且不撞车的自动放行，
// 可能撞车（兄弟未关闭子 issue 范围 / 同仓其他开着的任务 PR / 仓库卡 hot_files，或读不到数据时）记 judgement 交 lead 判断；没写说明的不过。
import { execFileSync, spawnSync } from 'node:child_process';
import { reviewKnowledge } from './lib/knowledge-refresh.mjs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMain, parseArgs } from './lib/common.mjs';
import { isRegressionIssue, parseDeps, parseHeader, parseIssueRef, pendingQuestions, sectionText, splitSections, toScList, toScope } from './lib/issue.mjs';
import { personalGhEnv, ghAppEnv, ghAuthors, ghRunner, readIssue, readComments, readOpenTaskPrFiles, readPrFileEntries, readSiblingIssues } from './lib/github.mjs';
export { ciAllVerdict } from './event.mjs';
import { ciAllVerdict, parseEvents, validSelfCheck } from './event.mjs';
import * as batch from './batch.mjs';
import * as taskIssue from './lib/issue.mjs';
import { selectCharter } from './charter.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolveRepoDirs } from './closeout-preflight.mjs';
import { productAuthor, runProductCheck, withProductTree, readRepoCard, selectAlwaysAllowed, selectReadyPendingAllowed } from './lib/repo-card.mjs';
import { detectScopeCollisions, filterRecheckOwnFiles, ghChecksRunner, outOfScope, scRowsInBody } from './lib/pr-checks.mjs';
import { checkPassRecord, isNewMivoRepo, readNewMivoReviewMachine } from './lib/pass-record.mjs';
import { selectChildEvents } from './lib/reconcile-rules.mjs';
import { createRequire } from 'node:module';
import { verifyPr } from './verify-pr.mjs';

export const STAGES = ['acceptance', 'ready', 'recheck', 'merge'];
const SHA_RE = /^[0-9a-f]{40}$/;
const TEST_FILE_RE = /\.test\.[A-Za-z0-9]+$/;
const NON_SOURCE_RES = [/\.test\.[A-Za-z0-9]+$/, /(^|\/)__tests__\//, /\.md$/, /^docs\//];
const MAX_FILE_PAGES = 30; // GitHub 的 PR 文件列表最多 3000 条
const PR_BODY_CHECK = join(homedir(), 'AI-Agent/Claude/capabilities/source/scripts/check-pr-body.sh');

/** ready 档 PR 正文检查（与执行会话转正式前跑的同一脚本）：每条 SC 有状态和证据、人工手测写清谁验何时验。 */
export function runBodyReadyCheck(prRef, issueRef) {
  const owner = parseIssueRef(prRef).repo.split('/')[0];
  const res = spawnSync('bash', [PR_BODY_CHECK, '--stage', 'ready', prRef, issueRef], {
    encoding: 'utf8',
    timeout: 120_000,
    env: owner.toLowerCase() === issueRef.split('/')[0].toLowerCase() ? ghAppEnv(owner) : personalGhEnv(),
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
  return { ok: res.status === 0, detail: out.split('\n').slice(0, 6).join(' ') || `check-pr-body.sh 退出码 ${res.status}` };
}

// 对照原始验收引用，删除或重命名后失效的路径也要命中。
function touchesRuleReference(directory, paths) {
  const changed = new Set(paths);
  return readdirSync(directory).filter(name => name.endsWith('.md')).some(name => {
    const text = readFileSync(join(directory, name), 'utf8');
    return [...text.matchAll(/`([^`\n]+)`/g)].some(([, raw]) => {
      const path = raw.replace(/#L\d+.*$/, '').replace(/^\.\//, '');
      return changed.has(path) || changed.has('modules/canvas/' + path);
    });
  });
}

// 只认第一父提交为已查版本、第二父来自目标分支的合并。逐一比对 PR 自身的补丁，
// GitHub compare 截断或缺少文本补丁时不能证明相同，回到重新自查。
function onlyMergedBase(gh, repo, before, head, base) {
  if (!SHA_RE.test(base)) return false;
  const read = path => gh(['api', `repos/${repo}/${path}`]);
  const parents = read(`commits/${head}`)?.parents;
  if (parents?.length !== 2 || parents[0].sha !== before) return false;
  const merged = parents[1].sha;
  if (!SHA_RE.test(merged)) return false;
  if (merged !== base && read(`compare/${merged}...${base}`)?.status !== 'ahead') return false;
  function patch(commit) {
    const files = read(`compare/${merged}...${commit}`)?.files;
    if (!Array.isArray(files) || !files.length || files.length >= 300) return null;
    if (files.some(f => !f.filename || !f.status || !f.patch || !f.sha)) return null;
    return JSON.stringify(files.map(f => [f.filename, f.previous_filename, f.status, f.patch, f.sha]));
  }
  const old = patch(before);
  return old !== null && old === patch(head);
}

function checkSelfRecord(gh, ref, repo, pr, pull, entries, add) {
  const paths = entries.flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
  if (paths.length && paths.every(path => NON_SOURCE_RES.some(re => re.test(path))
    || /(^|\/)(tests?|fixtures)\/|\.spec\.\w+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/.test(path))) return;
  const head = pull.head.sha;
  const { events } = parseEvents(readComments(gh, commentsPath(ref)), ghAuthors(gh));
  const records = events.filter(e => e.type === 'self_check' && e.ref === ref && e.pr === pr && validSelfCheck(e.note));
  const ok = records.some(e => e.head === head)
    || records.some(e => onlyMergedBase(gh, repo, e.head, head, pull.base?.sha));
  add('self_check', ok, ok ? '四类自查齐全' : '缺当前提交的四类自查，按 self-check.md 补齐');
}

const commentsPath = (ref) => { const { repo, number } = parseIssueRef(ref); return `repos/${repo}/issues/${number}/comments`; };

/** PR 正文「范围对照」一节里，哪些范围外文件带了说明（那一行除了路径还有至少 4 个非空白字符）。 */
export function selectExplained(body, files) {
  const lines = String(body ?? '').split('\n');
  const start = lines.findIndex((l) => /^#{2,4}\s*范围对照/.test(l.trim()));
  if (start < 0) return new Map();
  const endRel = lines.slice(start + 1).findIndex((l) => /^#{2,4}\s/.test(l.trim()));
  const section = lines.slice(start + 1, endRel < 0 ? undefined : start + 1 + endRel);
  const out = new Map();
  for (const f of files) {
    const line = section.find((l) => l.includes(f) && l.replace(f, '').replace(/[\s|`*\-：:]/g, '').length >= 4);
    if (line) out.set(f, line.trim());
  }
  return out;
}

/** 收集三种撞车来源；读不到兄弟子 issue 或开着的 PR 时写入 lookupErrors，交 detectScopeCollisions fail-closed。 */
function collectCollisionContext({ gh, repo, ref, pr, parent, openPrsFor, card }) {
  const siblings = [];
  const openPrFiles = [];
  const lookupErrors = [];
  if (parent) {
    try {
      const sibs = readSiblingIssues(gh, parent, { excludeRef: ref });
      for (const s of sibs) {
        const siblingRepo = taskIssue.pullDeclaration(s.issue.body).pr_repo ?? s.repo;
        if (siblingRepo.toLowerCase() !== repo.toLowerCase()) continue;
        const sScope = toScope(sectionText(splitSections(s.issue.body ?? ''), '范围'), s.ref);
        siblings.push({ ref: s.ref, scope: sScope });
      }
    } catch (err) {
      lookupErrors.push(`读不到兄弟子 issue（${String(err.message ?? err).slice(0, 80)}）`);
    }
  }
  try {
    const openPrs = openPrsFor(repo);
    openPrFiles.push(...readOpenTaskPrFiles(gh, repo, openPrs, { excludePr: pr }));
  } catch (err) {
    lookupErrors.push(`读不到同仓开着的任务 PR（${String(err.message ?? err).slice(0, 80)}）`);
  }
  return { siblings, openPrFiles, hotFiles: card?.hot_files ?? [], lookupErrors };
}

/**
 * 范围撞车判定（#114）：
 * 返回 { outside（没写说明的范围外文件）, autoAllowed（写了说明且不撞车，自动放行）, judgement（写了说明但可能撞车或读不到数据，交 lead 判断）}。
 */
export function scopeVerdict({ files, scope, repo, pr, body, card, collision = null }) {
  const allowed = card ? selectAlwaysAllowed(card, pr) : [`docs/pr/${pr}/`];
  const beyond = outOfScope(files, [...scope, ...allowed]);
  const explained = selectExplained(body, beyond);
  const outside = beyond.filter((f) => !explained.has(f));
  const explainedFiles = beyond.filter((f) => explained.has(f));
  if (explainedFiles.length === 0) {
    return { outside, autoAllowed: [], judgement: [], repo };
  }
  const ctx = typeof collision === 'function' ? collision() : collision;
  if (!ctx) {
    // 未提供撞车上下文时保守交 lead 判，不自动放行。
    return {
      outside,
      autoAllowed: [],
      judgement: explainedFiles.map((f) => ({ kind: 'scope_collision', file: f, note: explained.get(f), reasons: ['未提供撞车检查上下文'] })),
      repo,
    };
  }
  const { safe, colliding } = detectScopeCollisions({
    files: explainedFiles,
    siblings: ctx.siblings,
    openPrFiles: ctx.openPrFiles,
    hotFiles: ctx.hotFiles,
    lookupErrors: ctx.lookupErrors,
  });
  return {
    outside,
    autoAllowed: safe,
    judgement: colliding.map((c) => ({ kind: 'scope_collision', file: c.file, note: explained.get(c.file), reasons: c.reasons })),
    repo,
  };
}

/** 章程是否要求这个 PR 预审：all，或 feature 且改了非测试、非文档的源码文件。 */
export function needsPrereview(charter, files) {
  if (!charter || charter.prereview === 'off') return false;
  if (charter.prereview === 'all') return true;
  return files.some((f) => !NON_SOURCE_RES.some((re) => re.test(f)));
}

function readBaseCompareFiles(gh, repo, baseRef, baseSha, acceptedHead) {
  const candidates = [];
  if (baseRef) candidates.push(encodeURIComponent(baseRef));
  if (baseSha && baseSha !== baseRef) candidates.push(baseSha);
  for (const base of candidates) {
    try {
      const cmp = gh(['api', `repos/${repo}/compare/${base}...${acceptedHead}`]);
      if (Array.isArray(cmp?.files)) return cmp.files;
    } catch {
      // 尝试下一个基线引用
    }
  }
  return null;
}

/**
 * PR 自己新加的文件（#117）：base 分支和判通过版本的三点对比里状态是 added 的文件，在 base 上不存在。
 * 读不到对比、或对比结果不像样时返回 null，调用方按原规则判（不放宽）。
 * 对比的文件清单可能被 GitHub 截断：漏掉的文件只会被当成存量测试，判得更严，不会放宽。
 */
export function selectAddedSinceBase(gh, repo, baseRef, acceptedHead, baseSha = null) {
  const files = readBaseCompareFiles(gh, repo, baseRef, baseSha, acceptedHead);
  if (!files) return null;
  return new Set(files.filter((f) => f.status === 'added').map((f) => f.filename));
}

function formatScopeDetail({ outside, autoAllowed, judgement }, baseOkText) {
  const extra = [];
  if (autoAllowed.length) extra.push(`已放行 ${autoAllowed.length} 个有说明且不撞车的范围外文件：${autoAllowed.join('、')}`);
  if (judgement.length) extra.push(`另有 ${judgement.length} 个范围外文件可能撞车，记 needs_judgement 交 lead 判断：${judgement.map((j) => j.file).join('、')}`);
  const tail = extra.length ? `；${extra.join('；')}` : '';
  return outside.length
    ? `超出子 issue 范围且没在 PR 正文「范围对照」说明：${outside.join('、')}${tail}`
    : `${baseOkText}${tail}`;
}

/** 判通过后的复核（#104，#114）：只看 PR 自己相对目标分支在 accepted..head 之间的新增改动。 */
function recheck({ refresh, gh, checks, repo, ref, sections, prOwnFiles, pr, acceptedHead, actualHead, baseRef, baseSha, card, prBody, add }) {
  if (!SHA_RE.test(String(acceptedHead ?? ''))) throw new Error(`--stage recheck 要带 --accepted-head <40 位 sha>（当前：${acceptedHead}）`);
  if (actualHead === acceptedHead) {
    Object.assign(refresh, { reason: '头提交未变', affected: [] });
    add('unchanged', true, `PR 当前版本就是判通过的版本 ${acceptedHead.slice(0, 7)}`);
    return;
  }
  let cmp;
  try { cmp = gh(['api', `repos/${repo}/compare/${acceptedHead}...${actualHead}`]); } catch (err) {
    add('compare', false, `验收时的版本已不在分支上，需要整体重新验收（${String(err.message).slice(0, 80)}）`);
    return;
  }
  // 只有「当前版本在判通过的版本之后」才能只查新增改动：回退到旧版本（behind）或分叉（diverged）都要整体重新验收。
  if (cmp?.status !== 'ahead' || !Array.isArray(cmp?.files)) {
    add('compare', false, `PR 当前版本不是在判通过的版本上往前加提交（compare 状态 ${cmp?.status ?? '未知'}），需要整体重新验收`);
    return;
  }
  const acceptedBaseFiles = readBaseCompareFiles(gh, repo, baseRef, baseSha, acceptedHead);
  const own = filterRecheckOwnFiles({ comparedFiles: cmp.files, prOwnFiles, acceptedBaseFiles });
  const changed = own.files;
  if (acceptedBaseFiles && cmp.files.length < 300 && acceptedBaseFiles.length < 300) {
    const paths = f => [f.previous_filename, f.filename].filter(Boolean);
    const previous = new Set(acceptedBaseFiles.flatMap(paths));
    const current = new Set(prOwnFiles.flatMap(paths));
    const withdrawn = cmp.files.filter(f => paths(f).some(path => previous.has(path) && !current.has(path)));
    refresh.affected = [...new Set([...changed, ...withdrawn].flatMap(paths))];
    refresh.reason = refresh.affected.length ? '补丁变化，重验关联项及原必测项' : '未发现自身补丁变化，保留原必测项';
  }
  const syncNote = own.syncedCount > 0 ? `（已排除同步目标分支带进来的 ${own.syncedCount} 个文件）` : '';

  const scope = toScope(sectionText(sections, '范围'), ref);
  const parent = parseHeader(sections, parseIssueRef(ref).repo).parent;
  const openByRepo = new Map();
  const openPrsFor = (r, options = { external: r.toLowerCase() !== parseIssueRef(ref).repo.toLowerCase() }) => {
    if (!openByRepo.has(r)) openByRepo.set(r, batch.selectOpenTaskPrs(gh, r, options));
    return openByRepo.get(r);
  };
  const sv = scopeVerdict({
    files: changed.map((f) => f.filename),
    scope,
    repo,
    pr,
    body: prBody,
    card,
    collision: () => collectCollisionContext({ gh, repo, ref, pr, parent, openPrsFor, card }),
  });
  const scopeDetail = sv.outside.length
    ? `判通过后的新增改动超出范围：${sv.outside.join('、')}${syncNote}`
    : formatScopeDetail(sv, `判通过后的新增改动（${changed.length} 个文件）都在范围内${syncNote}`);
  add('scope', sv.outside.length === 0, scopeDetail);
  // 改名也算：判通过时已有的测试文件被改名成非测试文件，或改名的同时删了行，都按存量测试被动处理。
  const wasTest = (f) => TEST_FILE_RE.test(f.previous_filename ?? f.filename);
  const candidates = changed.filter((f) => f.status !== 'added' && wasTest(f) && ((f.deletions ?? 0) > 0 || !TEST_FILE_RE.test(f.filename)));
  // 存量只算 base 上已有的测试文件（#117）：PR 自己新加的测试，判通过后按审查意见改断言不算删存量。
  // 只在真有候选时才用 base 对比；读不到就全部按存量判。
  const addedByPr = candidates.length
    ? (acceptedBaseFiles ? new Set(acceptedBaseFiles.filter((f) => f.status === 'added').map((f) => f.filename)) : null)
    : null;
  // 改名前后两个名字都得是 PR 自己新加的才排除：改名落到 base 原有路径上（或任何判不清是否新加的路径），一律按存量判。
  const isOwn = (f) => addedByPr.has(f.filename) && (!f.previous_filename || addedByPr.has(f.previous_filename));
  const ownNew = addedByPr ? candidates.filter(isOwn) : [];
  const touched = candidates.filter((f) => !ownNew.includes(f));
  const ownNote = ownNew.length ? `；PR 自己新加的测试改动不算存量：${ownNew.map((f) => f.previous_filename ?? f.filename).join('、')}` : '';
  const baseNote = candidates.length && !addedByPr ? '；读不到和 base 的对比，按存量测试判' : '';
  add('existing_tests', touched.length === 0, touched.length ? `判通过后存量测试被删了行或被改名：${touched.map((f) => `${f.previous_filename && f.previous_filename !== f.filename ? `${f.previous_filename} → ` : ''}${f.filename}（删 ${f.deletions ?? 0} 行）`).join('、')}${baseNote}${ownNote}` : `判通过后没有删改存量测试${syncNote}${ownNote}`);
  const ci = ciAllVerdict(checks, repo, pr);
  add('ci', ci.ok, ci.detail);
  return sv.judgement;
}

export function checkPr({
  gh,
  checks,
  bodyCheck = runBodyReadyCheck,
  ref: rawRef,
  pr,
  head = null,
  stage = 'acceptance',
  acceptedHead = null,
  cardsDir,
  repoDir = null,
  knowledgeFile,
  governanceApproval = null,
  verifyTimeoutMs,
}) {
  if (!STAGES.includes(stage)) throw new Error(`--stage 只能是 ${STAGES.join(' / ')}（当前：${stage}）`);
  if (!Number.isInteger(pr) || pr < 1) throw new Error(`--pr 要填 PR 号（当前：${pr}）`);
  const { repo: issueRepo, number, ref } = parseIssueRef(rawRef);
  const issue = readIssue(gh, issueRepo, number);
  const target = taskIssue.pullDeclaration(issue.body);
  const repo = target.pr_repo ?? issueRepo;
  const out = [];
  const add = (name, ok, detail) => out.push({ name, ok, detail });

  const p = gh(['api', `repos/${repo}/pulls/${pr}`]);
  if (target.pr_repo && !batch.declaredPullMatches(p, target, ref, ghAuthors(gh))) {
    add('pr_source', false, 'PR 来源仓、作者或任务归属不符');
    return { ok: false, stage, ref, pr, head: null, checks: out };
  }
  const actualHead = p?.head?.sha ?? null;
  if (head) add('pr_head', actualHead === head, `PR head ${actualHead ?? '未知'}，消息里的 head ${head}`);
  const card = readRepoCard(repo, cardsDir);
  if (card?.product_rules && productAuthor(p?.user?.login)) {
    try {
      const entries = readPrFileEntries(gh, repo, pr);
      const paths = entries.flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
      const rules = card.product_rules.dir;
      const direct = paths.some(path => path.startsWith(rules + '/'));
      const dir = repoDir || resolveRepoDirs([repo]).get(repo.toLowerCase())?.dir;
      if (!dir || !existsSync(join(dir, '.git'))) {
        if (direct) throw new Error('缺少目标仓检出，无法校验规则目录改动');
        add('product_rules', true, '跳过：未改动规则目录，缺少目标仓检出，无法核对引用路径');
      } else {
        const detail = withProductTree(dir, actualHead, root => {
          if (!direct && !touchesRuleReference(join(root, rules), paths)) {
            return '跳过：未改动规则目录，未命中规则引用路径';
          }
          // 只在一次性检出中恢复目标分支检查器，保留候选版本的被检数据。
          const base = p?.base?.sha;
          const check = card.product_rules.check;
          if (SHA_RE.test(base)) {
            const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args],
              { cwd: root, stdio: 'pipe', timeout: 90000 });
            try {
              git('cat-file', '-e', base + '^{commit}');
            } catch {
              // PR head 已在本机也不保证有最新目标提交。只取 API 给出的固定版本，不改跟踪分支。
              try {
                git('fetch', '--no-tags', '--no-write-fetch-head', 'origin', base);
                git('cat-file', '-e', base + '^{commit}');
              } catch {
                throw new Error('无法取得产品检查器的目标提交，请核对远端与本机检出');
              }
            }
            git('restore', '--source=' + base, '--worktree', '--', check);
          } else if (paths.includes(check) || stage === 'acceptance' || stage === 'recheck') {
            throw new Error('缺少检查器的目标分支基线');
          }
          runProductCheck(card, root);
          return '产品规则检查通过';
        });
        add('product_rules', true, detail);
      }
    } catch (error) {
      add('product_rules', false, '请修复产品规则或引用路径后复查：' + error.message);
    }
  }
  const refresh = { reason: '影响未知，沿用完整复核', affected: null, upstream: null };
  // 已判通过的草稿在复查、转正式、合并前仍可能遇到上游补合。
  if (stage !== 'acceptance') {
    const records = selectChildEvents(readComments(gh, commentsPath(ref)), ref, ghAuthors(gh));
    if (records.some(e => e.type === 'dispatch' && e.note === '预开工')) {
      const deps = parseDeps(sectionText(splitSections(issue.body), '依赖'), issueRepo, ref);
      const required = [...deps.hard, ...deps.after];
      const ready = required.every(d => batch.selectDepStatus(gh, d, (r, options) => batch.selectOpenTaskPrs(gh, r, options), deps.completed).ok);
      const review = ready && batch.upstreamReview(gh, required, records, actualHead, pr);
      if (review?.reviews) refresh.upstream = review.reviews.map(r => ({ versions: r.versions, fingerprint: r.head, ok: r.ok }));
      if (review !== null) add('upstream_review', Boolean(review?.ok), review?.ok ? '已复判' : '上游未合入、缺复判或要求修改后未更新提交并复测');
    }
  }
  // 每轮都重新绑定完整差异和当前版本，包括同 head 的复核。
  function checkGovernance(entries, sections) {
    // 独立技能副本也会通过 batch 导入本模块。只有实际检查范围才需要工作台门禁，缺失时不得放行。
    const { governanceScope } = createRequire(import.meta.url)('../../../scripts/gates/governance-scope.mjs');
    const result = governanceScope({
      repo, ref, pr, head: actualHead, base: p?.base?.sha, repoDir, entries, card,
      scope: toScope(sectionText(sections, '范围'), ref), approval: governanceApproval,
    });
    if (result.files.length) {
      const { denied, judgement } = result;
      add('governance_scope', !denied.length, denied.length
        ? `受保护改动未获本任务精确范围或当前版本核准：${denied.join('、')}`
        : judgement.length ? `${judgement.length} 个受保护文件待核，须由 lead 逐项判断` : '独立治理范围与变更前基线相符');
    }
    return result.judgement;
  }
  function reviewIndex(issue, entries) {
    if (knowledgeFile === undefined || !process.env.APPROVE_EXEC_SPECIALTY) return;
    try {
      const checked = reviewKnowledge({ file: knowledgeFile, ref, author: issue.user.login, role: 'lead',
        head: actualHead, pr, upstream: p.base.sha, body: issue.body, entries });
      const latest = gh(['api', `repos/${repo}/pulls/${pr}`]);
      if (!productAuthor(p.user.login) || p.changed_files !== entries.length || latest.head.sha !== actualHead || latest.base.sha !== p.base.sha)
        throw new Error('版本变化');
      add('knowledge', checked.result.ok, JSON.stringify(checked.result));
    } catch {
      add('knowledge', false, '范围、版本或权限待核，保留开工基准');
    }
  }
  if (stage === 'recheck') {
    const entries = readPrFileEntries(gh, repo, pr);
    checkSelfRecord(gh, ref, repo, pr, p, entries, add);
    reviewIndex(issue, entries);
    const sections = splitSections(issue.body ?? '');
    const pending = checkGovernance(entries, sections);
    add('pr_open', p?.state === 'open', `PR 状态 ${p?.state ?? '未知'}`);
    const judgement = recheck({
      refresh, gh, checks, repo, ref, sections, prOwnFiles: entries, pr, acceptedHead, actualHead,
      baseRef: p?.base?.ref ?? null, baseSha: p?.base?.sha ?? null,
      card, prBody: String(p?.body ?? ''), add,
    }) ?? [];
    judgement.push(...pending);
    return { ok: out.every((c) => c.ok), stage, ref, pr, head: actualHead, accepted_head: acceptedHead, refresh, checks: out, ...(judgement.length ? { judgement } : {}) };
  }
  if (stage === 'merge') {
    const ci = ciAllVerdict(checks, repo, pr);
    add('ci', ci.ok, ci.detail);
    add('pr_open', p?.state === 'open', `PR 状态 ${p?.state ?? '未知'}`);
    add('pr_not_draft', p?.draft === false, p?.draft === false ? 'PR 已是正式' : 'PR 还是 Draft 或状态未知：还没转正式');
    const login = ghAuthors(gh);
    const events = selectChildEvents(readComments(gh, commentsPath(ref)), ref, login);
    const reviewMachine = isNewMivoRepo(repo)
      ? readNewMivoReviewMachine(gh, { repo, pr, head: actualHead, prData: p })
      : null;
    const pass = checkPassRecord(events, { pr, head: actualHead, repo, reviewMachine, gh, pull: p });
    add('review_e2e_record', pass.ok, pass.detail);
    return {
      ok: out.every((c) => c.ok),
      stage,
      ref,
      pr,
      head: actualHead,
      ...(pass.missing.length ? { missing: pass.missing } : {}),
      checks: out,
    };
  }
  const merged = stage === 'ready' && p?.merged === true;
  add('pr_open', p?.state === 'open' || merged, merged ? 'PR 已合并' : `PR 状态 ${p?.state ?? '未知'}`);
  if (stage === 'acceptance') add('pr_draft', p?.draft === true, p?.draft === true ? 'PR 还是 Draft' : 'PR 已不是 Draft：lead 判通过之前不该转正式');
  if (stage === 'ready') add('pr_not_draft', p?.draft === false, p?.draft ? 'PR 还是 Draft：还没转正式' : 'PR 已是正式');
  if (!merged) {
    const ci = ciAllVerdict(checks, repo, pr, stage === 'ready'
      ? { pendingAllowed: selectReadyPendingAllowed(card) }
      : {});
    add('ci', ci.ok, ci.detail);
  }
  const entries = readPrFileEntries(gh, repo, pr, { maxPages: MAX_FILE_PAGES });
  checkSelfRecord(gh, ref, repo, pr, p, entries, add);
  if (stage === 'ready') return { ok: out.every((c) => c.ok), stage, ref, pr, head: actualHead, checks: out };

  reviewIndex(issue, entries);
  const sections = splitSections(issue.body ?? '');
  const { parent, base_ref: declaredBase } = parseHeader(sections, issueRepo);
  const openByRepo = new Map();
  const openPrsFor = (r, options = { external: r.toLowerCase() !== parseIssueRef(ref).repo.toLowerCase() }) => {
    if (!openByRepo.has(r)) openByRepo.set(r, batch.selectOpenTaskPrs(gh, r, options));
    return openByRepo.get(r);
  };

  // 范围撞车判定（#114）：子 issue 范围、仓库卡 always_allowed 放行；写了说明且不撞车的放行；可能撞车或读不到数据进 judgement；没写说明不过。
  const body = String(p?.body ?? '');
  const files = entries.map(f => f.filename);
  const sv = scopeVerdict({
    files,
    scope: toScope(sectionText(sections, '范围'), ref),
    repo,
    pr,
    body,
    card,
    collision: () => collectCollisionContext({ gh, repo, ref, pr, parent, openPrsFor, card }),
  });
  add('scope', sv.outside.length === 0, formatScopeDetail(sv, '改动文件都在子 issue 范围内'));

  const hasLine = body.split('\n').some((l) => l.trim() === `任务 issue：${ref}`);
  add('body_issue_line', hasLine, `PR 正文${hasLine ? '有' : '缺'}「任务 issue：${ref}」一行`);
  const { sc, manual } = toScList(sectionText(sections, '验收标准'), ref);
  const scIds = [...sc, ...manual].map((s) => s.id);
  const rows = scRowsInBody(body);
  const missing = scIds.filter((id) => !rows.has(id));
  add('body_sc_rows', missing.length === 0, missing.length ? `PR 正文「验收对照」缺 ${missing.join('、')}` : `「验收对照」覆盖 ${scIds.length} 条 SC`);
  // 只查 SC 编号不够：状态还是「待验证」也会放行（astra 审查 #8）。用执行会话转正式前的同一个脚本复核。
  const bodyReady = bodyCheck(`${repo}#${pr}`, ref);
  add('body_ready', bodyReady.ok, bodyReady.detail);

  const open = pendingQuestions(sectionText(sections, '待定问题'));
  add('pending_questions', open.length === 0, open.length ? `子 issue 还有没写「已定」的待定问题：${open.join('；')}` : '待定问题都已写回结论');

  // 预审（#107）：章程要求时，子 issue 上要有 head 等于当前版本的 prereview 事件。
  const login = ghAuthors(gh);
  const charter = parent ? selectCharter(readComments(gh, commentsPath(parent)), login) : null;
  if (needsPrereview(charter, files)) {
    const done = selectChildEvents(readComments(gh, commentsPath(ref)), ref, login)
      .some((e) => e.type === 'prereview' && e.pr === pr && e.head === actualHead);
    add('prereview', done, done ? '当前版本有预审记录' : '当前版本没有预审记录：按 owner-protocol.md「预审」审完再发待验收');
  } else add('prereview', true, '章程未要求预审');

  // 预开工（#107）：上游子 issue 全部合入（关闭）之前不验收。
  // 直接用 batch.mjs 的依赖判定：上游 issue 已关闭、不是「不做」、且没有还开着的任务 PR 才算合入。
  const deps = parseDeps(sectionText(sections, '依赖'), issueRepo, ref);
  // 发布分支要等上游内容同步后才能验收；普通并行任务的先后顺序仅在合并时检查。
  const release = (p?.base?.ref ?? declaredBase ?? '').startsWith('release/');
  const records = selectChildEvents(readComments(gh, commentsPath(ref)), ref, login);
  // 撤回不解除预开工 PR 的上游合入与复判要求。
  const dispatch = records.findLast(e => e.type === 'dispatch');
  const required = release || dispatch?.note === '预开工' ? [...deps.hard, ...deps.after] : deps.hard;
  const upstream = required.filter((d) => !batch.selectDepStatus(gh, d, openPrsFor, deps.completed).ok);
  const passed = required.length ? '验收前必须合入的上游均已合入' : '没有验收前必须合入的上游';
  add('upstream_merged', upstream.length === 0, upstream.length ? `上游还没合入或被关成不做：${upstream.join('、')}（预开工的 PR 等上游合入、同步目标分支后再发待验收；上游不做了就发「卡住」）` : passed);

  if (!upstream.length && required.length) {
    const review = batch.upstreamReview(gh, required, records, actualHead, pr);
    if (review) add('upstream_review', review.ok, review.ok ? 'Lead 已复判' :
      review.head ? '待 Lead 复判 ' + review.head : '缺少实际合入记录');
  }

  // 完成证明与反证（#114 SC8）：有仓库卡时调用 verify-pr.mjs；无仓库卡写「无仓库卡，未检查」并通过。
  // 只读 issue，排除说明文字中引用的标记（如「（回归）」）。
  const regression = isRegressionIssue({ title: issue.title, sc, manual });
  const verifyRes = verifyPr({
    regression,
    repo,
    pr,
    head: actualHead,
    base: p?.base?.sha ?? p?.base?.ref ?? null,
    repoDir,
    card,
    checks,
    ...(verifyTimeoutMs !== undefined ? { timeoutMs: verifyTimeoutMs } : {}),
  });
  add('verify', verifyRes.ok, verifyRes.detail);

  const judgement = [...checkGovernance(entries, sections), ...sv.judgement, ...(verifyRes.judgement ?? [])];
  return {
    ok: out.every((c) => c.ok),
    stage,
    ref,
    pr,
    head: actualHead,
    checks: out,
    ...(judgement.length ? { judgement } : {}),
    ...(verifyRes.has_card ? { verify: verifyRes } : {}),
  };
}

const oneLine = value => String(value).replace(/[\r\n\u0085\u2028\u2029]/g, ' ');

export function formatRejections(res) {
  const { repo, number } = parseIssueRef(res.ref);
  const target = `${res.pr} --repo ${repo}`;
  const lines = [];
  for (const { name, ok, detail } of res.checks) {
    if (ok) continue;
    let next = `gh pr view ${target} --json state,isDraft,headRefOid`;
    if (name === 'self_check') next = `node ~/.claude/skills/approve-exec/scripts/event.mjs emit --type self_check --item ${res.ref} --pr ${res.pr} --head ${res.head} --note "$(cat _tmp/self-check.txt)"`;
    if (name === 'ci' || name === 'verify') next = `gh pr checks ${target}`;
    if (['scope', 'existing_tests', 'compare', 'product_rules'].includes(name)) next = `gh pr diff ${target} --name-only`;
    if (name.startsWith('body_')) next = `gh pr view ${target} --json body`;
    if (['prereview', 'review_e2e_record', 'pending_questions', 'upstream_merged'].includes(name)) {
      next = `gh issue view ${number} --repo ${repo} --comments`;
    }
    lines.push(`[REJECT] ${name}: ${oneLine(detail)}\n下一步：${next}\n`);
  }
  return lines.join('');
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const fixture = typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null;
  try {
    const res = checkPr({
      gh: ghRunner(fixture, { externalPullReads: true, owner: typeof args.owner === 'string' ? args.owner : undefined }),
      checks: ghChecksRunner(fixture, args.item?.split('/')[0]),
      knowledgeFile: args['knowledge-refresh'],
      ref: args.item,
      pr: Number(args.pr),
      head: typeof args.head === 'string' ? args.head : null,
      stage: typeof args.stage === 'string' ? args.stage : 'acceptance',
      acceptedHead: typeof args['accepted-head'] === 'string' ? args['accepted-head'] : null,
      repoDir: typeof args['repo-dir'] === 'string' ? args['repo-dir'] : null,
    });
    process.stdout.write(`${JSON.stringify(res)}\n`);
    if (!res.ok) process.stderr.write(formatRejections(res));
    return res.ok ? 0 : 2;
  } catch (err) {
    process.stderr.write(`[REJECT] ${oneLine(err.message)}\n下一步：head -n 18 ~/.claude/skills/approve-exec/scripts/check-pr.mjs\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
