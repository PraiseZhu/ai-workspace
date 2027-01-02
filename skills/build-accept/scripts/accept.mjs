import { collectChoices } from './lib/decision-preview.mjs';
import { fileURLToPath } from 'node:url';
import { mergedKnowledge, knowledgeLines } from '../../approve-exec/scripts/lib/knowledge-refresh.mjs';
import { specialtyCandidates } from '../../approve-exec/scripts/lib/specialty.mjs';
import { resolveRepoDirs } from '../../approve-exec/scripts/closeout-preflight.mjs';
import { readRepoCard, productAuthor, runProductCheck, withProductTree } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { createHash } from 'node:crypto';
import { videoType } from '../../approve-exec/scripts/lib/exec-kind.mjs';
import { join, resolve, basename, dirname, sep } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { mergeDependencyBlockers, readNewMivoMergeReady } from '../../approve-exec/scripts/batch.mjs';
import { judge } from './visual-judge.mjs';
import {
  VERIFICATION_VERSION,
  evaluateVerificationBundle,
  createOriginalReader,
  normalizeVersion,
  normalizeVerificationRecord,
  formatProvenanceTag,
  formatVerdictCorrectionMarker,
  formatVerdictVerificationMarker,
  hasVerificationProvenanceInput,
  parseHandoffVerification,
  parseVerdictVerification,
} from './lib/verification.mjs';
import { exceptionBasis } from '../../approve-exec/scripts/lib/authorization-execution.mjs';
import { directHistoryEnd, CHARTER_MARK_RE, selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { deviceAliasForId, isRawAddress, parseLeadSessionRef } from '../../approve-exec/scripts/lib/session-ref.mjs';
import { hashObject, isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { DEFAULT_OWNER, getInstallationToken, MISSING_PERMISSION } from '../../approve-exec/scripts/lib/app-token.mjs';
import { ghAppEnv, ghRunner, readComments, readIssue, readIssueComments, readRoot } from '../../approve-exec/scripts/lib/github.mjs';
import { declaredParent, findUiConfirmComment, LAYER_LEVEL, MANUAL_LAYERS, parseIssueRef, parseUiMockup, parseUiTier, PlanError, sectionText, splitSections, toScList } from '../../approve-exec/scripts/lib/issue.mjs';
import {
  CLOSEOUT_STEPS,
  RESUBMIT_INSTRUCTION,
  auditMergedPrEntries,
  buildRunWhitelist,
  closeoutProblems,
  runtimeRows,
  mergedPrPassEvidence,
} from '../../approve-exec/scripts/lib/closeout.mjs';
import {
  BUILD_PREMERGE_EXCLUDED_REPOS,
  hasValidMergeOrder,
  isBuildPreMergeNonMivoRepo,
  isMivoAutoQueued,
  MIVO_NEW_REPO,
  MIVO_REPOS,
  mergeReadyLabelForRepo,
  mergeRoute,
  selectChildEvents,
} from '../../approve-exec/scripts/lib/reconcile-rules.mjs';

export const BUILD_LOGIN = 'praisebuild[bot]';
const TRUSTED_AUTHORS = new Set(['praisezhu', BUILD_LOGIN]);
const PRAISEWATCH_APP_ID = 5356740;
const LOCAL_REVIEW_NAME = 'local-review';
const TIER_LABELS = new Set(['审查:免审', '审查:单审', '审查:单审+e2e']);
const TIER_EXT_RE = /^tier=(none|single|full)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const HANDOFF = /^\[批准执行\] 交接验收 · 第 (\d+) 次$/;
const VERDICT = /^\[BUILD\] 总 issue 验收 · 第 (\d+) 次：(通过|不通过|待人工手测|待上线后核)$/;
const MARKER = /\n<!-- build-accept v1 ([a-f0-9]{64}) ([a-f0-9]{64}) -->$/;
const WAIVE_MARKER_RE = /\n<!-- build-accept:waive v1 (\d+) -->$/;
const VERDICT_LINE_RE = /^- (SC\d+)\s+(通过|不通过|人工手测|上线后核)(?:[：:]|（.+）[：:])/;
const ISO_DATE_OR_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))?)?$/;

function isValidIsoDateOrDateTime(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const match = ISO_DATE_OR_DATETIME_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return false;
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return false;
    if (match[7] !== undefined) {
      const tzHour = Number(match[7]);
      const tzMinute = Number(match[8]);
      if (tzHour > 23 || tzMinute > 59) return false;
    }
  }
  return !Number.isNaN(Date.parse(trimmed));
}
const DEFAULT_WAIVE_DECISION = '用户决定免做剩余人工手测，直接关闭';
const SC_CHECKBOX = /^(\s*[-*]\s*\[)[ xX](\]\s*(?:\*\*)?(SC\d+)\b)/;
const SC_CHECKBOX_CAPTURE = /^\s*[-*]\s*\[([ xX])\]\s*(?:\*\*)?(SC\d+)\b/;
const ISSUE_REFERENCE = /(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\/?|(?:[\w.-]+\/[\w.-]+)?#\d+)/.source;
const TASK = new RegExp(`^任务 issue[：:][ \\t]*<?(${ISSUE_REFERENCE})`, 'mi');
const CLOSES = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[：:]?[ \\t]+<?(${ISSUE_REFERENCE})`, 'gi');
const DEVICE_LAYERS = new Set(['cindy-mac', 'cindy-windows', 'cindy-linux']);
const PAID_ONLY_LAYERS = new Set(['paid']);
const KNOWN_LAYERS = new Set([...Object.keys(LAYER_LEVEL), ...MANUAL_LAYERS]);
const LAYER_ANCHOR_RE = /验证[：:][ \t]*/;
const LAYER_SEP_RE = /^(?:[ \t]*[、,，/+][ \t]*|[ \t]+)/;
const LAYER_TOKEN_RE = /^([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9_=-]|\.[A-Za-z0-9_-])/;
function extractLayers(text) {
  const s = String(text ?? '');
  const anchor = LAYER_ANCHOR_RE.exec(s);
  if (!anchor) return [];
  let rest = s.slice(anchor.index + anchor[0].length);
  const first = LAYER_TOKEN_RE.exec(rest);
  if (!first || !KNOWN_LAYERS.has(first[1])) return [];
  const layers = [first[1]];
  rest = rest.slice(first[0].length);
  while (rest.length > 0) {
    const sep = LAYER_SEP_RE.exec(rest);
    if (!sep) break;
    const afterSep = rest.slice(sep[0].length);
    const next = LAYER_TOKEN_RE.exec(afterSep);
    if (!next || !KNOWN_LAYERS.has(next[1])) break;
    layers.push(next[1]);
    rest = afterSep.slice(next[0].length);
  }
  return layers;
}
const hasPaidLayer = (layer, text) => PAID_ONLY_LAYERS.has(layer) || extractLayers(text).some((l) => PAID_ONLY_LAYERS.has(l));
const isVisualOnly = (layer, text) => DEVICE_LAYERS.has(layer) && /看画面|请人看|我自己看/.test(text);
// manual 保持与旧版一致只看第一层，确保跨版本 decision 哈希幂等；多层含 paid 由 hasPaidLayer 拦下
const isManualLayer = (layer) => DEVICE_LAYERS.has(layer) || PAID_ONLY_LAYERS.has(layer);
const allowsAutoEvidence = (layer, text) => DEVICE_LAYERS.has(layer) && !hasPaidLayer(layer, text) && !isVisualOnly(layer, text);
const issuePath = ({ repo, number }) => `repos/${repo}/issues/${number}`;
const firstLine = (comment) => String(comment.body ?? '').split(/\r?\n/, 1)[0];
const login = (comment) => comment.user?.login?.toLowerCase();

export function history(comments) {
  const verdicts = [];
  const handoffs = [];
  for (const comment of comments) {
    const verdict = login(comment) === BUILD_LOGIN && VERDICT.exec(firstLine(comment));
    const handoff = TRUSTED_AUTHORS.has(login(comment)) && HANDOFF.exec(firstLine(comment));
    if (verdict) {
      const mark = MARKER.exec(comment.body);
      verdicts.push({ comment, number: Number(verdict[1]), result: verdict[2], revision: mark?.[1], decision: mark?.[2] });
    }
    if (handoff) handoffs.push({ comment, number: Number(handoff[1]) });
  }
  return {
    verdicts: verdicts.sort((a, b) => a.comment.id - b.comment.id),
    handoffs: handoffs.sort((a, b) => a.comment.id - b.comment.id),
  };
}

function scopeOf(body, ref) {
  const sections = splitSections(body);
  const section = sections.find(({ heading }) => /^(整体验收|验收标准)/.test(heading));
  const { sc, manual } = toScList(section?.lines.join('\n'), ref);
  const items = [...sc, ...manual].map(({ id, text }) => {
    const layer = /验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(text)[1];
    return {
      id,
      text,
      layer,
      manual: isManualLayer(layer),
      allow_auto_evidence: allowsAutoEvidence(layer, text),
    };
  });
  return { heading: section.heading, items: items.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2))) };
}

export function markScs(body, heading, checks) {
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

function matchesChildPull(rawBody, repo, childRef) {
  const body = String(rawBody ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const task = TASK.exec(body)?.[1];
  const refs = [...(task ? [task] : []), ...Array.from(body.matchAll(CLOSES), ([, value]) => value)];
  return refs.some((value) => {
    const target = parseIssueRef(value.startsWith('#') ? repo + value : value);
    return target.ref.toLowerCase() === childRef.toLowerCase();
  });
}

// 时间线包含任意提及。只允许首行引用块明确指定的额外仓，仍须核对 PR 正文。
function pullRepos(child) {
  const repos = new Set([child.repo.toLowerCase()]);
  const header = firstLine(child.issue ?? {});
  const match = /^\s*>\s*.*?\bPR\s+在\s+(`?)([\w.-]+\/[\w.-]+)\1(?=$|[\s，,。；;）)·])/i.exec(header);
  if (match) repos.add(match[2].toLowerCase());
  return repos;
}

function toGraphqlPull(ref, src) {
  return {
    ref,
    ...(src.author ? { author: src.author.login } : {}),
    state: src.state === 'OPEN' ? 'open' : 'closed',
    merged: Boolean(src.merged),
    head: src.headRefOid,
    mergeCommit: src.mergeCommit?.oid,
    url: src.url,
  };
}

// 上游可能未安装验收 App。用任务仓已有的只读权限查询时间线中的 PR 节点。
function readCrossRepoPull(gh, id, ref) {
  const query = `query($id:ID!){node(id:$id){... on PullRequest {
    repository{nameWithOwner} number author{login} state merged headRefOid mergeCommit{oid} url
  }}}`;
  const result = gh(['api', 'graphql', '-f', `query=${query}`, '-f', `id=${id}`]);
  const pr = result?.data?.node;
  if (result?.errors?.length || !pr?.headRefOid || `${pr.repository?.nameWithOwner}#${pr.number}` !== ref) {
    throw new Error(`无法核对跨仓 PR ${ref}`);
  }
  return toGraphqlPull(ref, pr);
}

export function linkedPulls(gh, child, onPull) {
  const path = issuePath(child);
  const references = readComments(gh, `${path}/timeline`);
  const repos = pullRepos(child);
  const seen = new Set();
  const prs = [];
  for (const event of references) {
    const issue = event.source?.issue;
    if (event.event !== 'cross-referenced' || !issue?.pull_request) continue;
    const link = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(issue.pull_request.url);
    if (!link) throw new Error(`${child.ref} 的关联 PR 地址无效`);
    const [, repo, number] = link;
    if (!repos.has(repo.toLowerCase())) continue;
    const ref = `${repo}#${number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!matchesChildPull(issue.body, repo, child.ref)) continue;
    if (repo.toLowerCase() !== child.repo.toLowerCase() && issue.node_id) {
      prs.push(readCrossRepoPull(gh, issue.node_id, ref));
      continue;
    }
    const pr = gh(['api', `repos/${repo}/pulls/${number}`]);
    if (repo.toLowerCase() === child.repo.toLowerCase()) onPull?.(ref, child.ref, pr);
    prs.push({ ref, ...(pr.user ? { author: pr.user.login } : {}), state: pr.state, merged: Boolean(pr.merged_at), head: pr.head?.sha, mergeCommit: pr.merge_commit_sha ?? undefined, url: pr.html_url });
  }
  return prs.sort((a, b) => a.ref.localeCompare(b.ref));
}

function leadCharter(comments) {
  // #94 增加 acceptor_session。验收只消费两个既有字段，按旧章程校验其余字段。
  const compatible = comments.map((comment) => ({
    ...comment,
    body: String(comment.body ?? '').replace(CHARTER_MARK_RE, (match, json) => {
      try {
        const { acceptor_session: _acceptor, ...charter } = JSON.parse(json);
        return `<!-- approve-exec:charter v1 ${JSON.stringify(charter)} -->`;
      } catch {
        return match;
      }
    }),
  }));
  const charter = selectCharter(compatible, TRUSTED_AUTHORS, { resolveRemote: true });
  return charter ? { lead_session: charter.lead_session, user_words: charter.user_words } : null;
}

function findUnlinkedChildren(gh, root, linkedRefs) {
  const owner = root.repo.split('/')[0];
  const scope = owner.toLowerCase() === DEFAULT_OWNER.toLowerCase() ? 'user' : 'org';
  const query = encodeURIComponent(`is:issue is:open ${scope}:${owner} in:body "总 issue" ${root.number}`);
  const rootKey = root.ref.toLowerCase();
  const seen = new Set();
  const unlinked = [];
  for (let page = 1; page <= 10; page++) {
    const response = gh(['api', `search/issues?q=${query}&per_page=100&page=${page}`]);
    if (!Array.isArray(response?.items) || response.incomplete_results) {
      throw new Error(`${root.ref} 的漏挂子 issue 搜索未完成`);
    }
    for (const item of response.items) {
      if (item.state !== 'open' || item.pull_request || /^\[总\]/.test(item.title ?? '')) continue;
      const repo = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)$/.exec(item.repository_url)?.[1];
      if (!repo) throw new Error(`搜索结果 #${item.number} 的仓库地址无效`);
      const ref = `${repo}#${item.number}`;
      const key = ref.toLowerCase();
      if (key === rootKey || linkedRefs.has(key) || seen.has(key)) continue;
      const parent = declaredParent(item.body, repo);
      if (parent?.toLowerCase() !== rootKey) continue;
      seen.add(key);
      unlinked.push({ ref, state: item.state, title: item.title ?? '', url: item.html_url });
    }
    if (response.items.length < 100 || page * 100 >= response.total_count) break;
    if (page === 10) throw new Error(`${root.ref} 的漏挂子 issue 搜索超出 GitHub 的 1000 条上限`);
  }
  return unlinked.sort((a, b) => a.ref.localeCompare(b.ref));
}

const ROOT_REVISION_GRAPHQL = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issue(number:$number){
      state
      body
      subIssues(first:100){
        pageInfo{hasNextPage}
        nodes{
          number
          body
          state
          stateReason
          repository{nameWithOwner}
          timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT]){
            pageInfo{hasNextPage}
            nodes{
              ... on CrossReferencedEvent{
                source{
                  __typename
                  ... on PullRequest{
                    number
                    state
                    merged
                    mergeCommit { oid }
                    headRefOid
                    url
                    body
                    repository{nameWithOwner}
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export function computeRevision(ref, rawBody, subIssues, handoffs, rootPrs = null) {
  const scope = scopeOf(rawBody, ref);
  const handoff = handoffs.at(-1)?.comment;
  const latestHandoff = handoff && { id: handoff.id, body: handoff.body };
  const body = markScs(rawBody, scope.heading, new Map(scope.items.map(({ id }) => [id, true])));
  // mergeCommit 只用于校验回执，保持存量扫描和验收去重使用相同的版本依据。
  const revisionPrs = (prs) => prs.map(({ mergeCommit, author, ...pr }) => pr);
  const payload = {
    ref, body, subIssues: subIssues.map(row => ({ ...row, prs: revisionPrs(row.prs) })),
    ...(rootPrs === null ? {} : { prs: revisionPrs(rootPrs) }), latestHandoff,
  };
  const revision = hashObject(payload);
  return { scope, revision };
}

function buildState(gh, root, children, comments, standalone = false, onPull) {
  const { verdicts, handoffs } = history(comments);
  const subIssues = children.map(({ repo, issue }) => {
    const child = { repo, issue, number: issue.number, ref: `${repo}#${issue.number}` };
    return { ref: child.ref, state: issue.state, reason: issue.state_reason, prs: linkedPulls(gh, child, onPull) };
  }).sort((a, b) => a.ref.localeCompare(b.ref));
  // 原直派单拆分后，保留根单的交付历史和版本指纹。
  const upgraded = !standalone && comments.some(c => selectCharter([c], TRUSTED_AUTHORS)?.mode === 'direct');
  const rootPrs = standalone || upgraded ? linkedPulls(gh, root, onPull) : null;
  const { scope, revision } = computeRevision(root.ref, root.issue.body, subIssues, handoffs, rootPrs);
  return { scope, verdicts, handoffs, subIssues, rootPrs, revision };
}

export function revisionOf(gh, root, children, comments) {
  return buildState(gh, root, children, comments).revision;
}

export function linkedPullsFromGraphql(gh, child, timelineItems) {
  if (!timelineItems || !Array.isArray(timelineItems.nodes) || timelineItems.pageInfo?.hasNextPage) {
    return linkedPulls(gh, child);
  }
  const repos = pullRepos(child);
  const seen = new Set();
  const prs = [];
  for (const event of timelineItems.nodes) {
    const src = event?.source;
    if (!src || src.__typename !== 'PullRequest') continue;
    const repo = src.repository?.nameWithOwner;
    if (!repo || !repos.has(repo.toLowerCase())) continue;
    const ref = `${repo}#${src.number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!matchesChildPull(src.body, repo, child.ref)) continue;
    prs.push(toGraphqlPull(ref, src));
  }
  return prs.sort((a, b) => a.ref.localeCompare(b.ref));
}

/** 单次 GraphQL 只读查询总 issue 的状态、正文、全部子 issue 与关联 PR，算出与 revisionOf 字节等价的 revision。 */
export function readRootRevisionGraphql(gh, ref, comments) {
  const parsed = parseIssueRef(ref);
  const [owner, name] = parsed.repo.split('/');
  const gql = gh([
    'api',
    'graphql',
    '-f',
    `query=${ROOT_REVISION_GRAPHQL}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${parsed.number}`,
  ]);
  if (!gql || (Array.isArray(gql.errors) && gql.errors.length > 0)) {
    const detail = gql?.errors?.map((e) => e?.message).filter(Boolean).join('；') || '空响应';
    throw new Error(`${parsed.ref} GraphQL 查询失败：${detail}`);
  }
  const issue = gql.data?.repository?.issue;
  if (!issue) throw new Error(`${parsed.ref} GraphQL 未返回 issue`);
  if (comments.some(c => selectCharter([c], TRUSTED_AUTHORS)?.mode === 'direct')) return { fallback: true };
  const subConn = issue.subIssues;
  if (!subConn || !Array.isArray(subConn.nodes)) {
    throw new Error(`${parsed.ref} GraphQL 未返回 subIssues`);
  }
  if (subConn.pageInfo?.hasNextPage || subConn.nodes.some((n) => !n || !n.repository?.nameWithOwner)) {
    return { fallback: true };
  }
  const rootState = String(issue.state ?? '').toLowerCase();
  if (rootState !== 'open' || subConn.nodes.length === 0) return { ready: false };
  if (subConn.nodes.some((n) => String(n.state ?? '').toLowerCase() !== 'closed')) return { ready: false };
  const subIssues = subConn.nodes.map((node) => {
    const repo = node.repository.nameWithOwner;
    const child = { repo, issue: node, number: node.number, ref: `${repo}#${node.number}` };
    const reason = node.stateReason ? String(node.stateReason).toLowerCase()
      : (node.stateReason === undefined ? undefined : null);
    return {
      ref: child.ref,
      state: String(node.state ?? '').toLowerCase(),
      reason,
      prs: linkedPullsFromGraphql(gh, child, node.timelineItems),
    };
  }).sort((a, b) => a.ref.localeCompare(b.ref));
  const { handoffs } = history(comments);
  const { revision } = computeRevision(parsed.ref, issue.body, subIssues, handoffs);
  return { ready: true, revision };
}

function findWaiveComment(report, latest) {
  if (!latest?.comment?.id) return null;
  return report.comments.find((comment) => {
    if (login(comment) !== BUILD_LOGIN || comment.id <= latest.comment.id) return false;
    const mark = WAIVE_MARKER_RE.exec(String(comment.body ?? ''));
    return Boolean(mark) && Number(mark[1]) === latest.comment.id;
  }) ?? null;
}

function allScsChecked(report) {
  const { items } = readAcceptanceCheckboxes(report.root.issue.body, report.scope.heading);
  const byId = new Map(items.map((item) => [item.id, item.checked]));
  return report.scope.items.length > 0 && report.scope.items.every(({ id }) => byId.get(id) === true);
}

function isOpenForAccept(report) {
  if (report.root.issue.state === 'open') return true;
  if (!report.standalone) return false;
  if (report.root.issue.state !== 'closed' || report.root.issue.state_reason === 'not_planned') return false;
  const latest = report.verdicts.at(-1);
  return !latest || latest.revision !== report.revision;
}

function canRetryClosedStandalone(report, result, latest) {
  if (!report.standalone || report.root.issue.state !== 'closed' || report.root.issue.state_reason === 'not_planned') {
    return false;
  }
  if (result === '不通过') return true;
  if (result === '待人工手测' || result === '待上线后核') return !findWaiveComment(report, latest) && !allScsChecked(report);
  return false;
}

function snapshot(gh, ref, onPull) {
  const { root, children } = readRoot(gh, ref);
  if (root.issue.pull_request) throw new Error(`${ref} 需要是 [总] issue`);
  const isParentTitle = /^\[总\]/.test(root.issue.title ?? '');
  if (!isParentTitle && declaredParent(root.issue.body, root.repo)) {
    throw new Error(`${ref} 需要是 [总] issue`);
  }
  const comments = readComments(gh, `${issuePath(root)}/comments`);
  const rawCharter = isParentTitle ? null : selectCharter(comments, TRUSTED_AUTHORS);
  const buildRoot = !isParentTitle && Boolean(rawCharter?.acceptor_session || rawCharter?.mode === 'direct');
  if (!isParentTitle && !buildRoot) throw new Error(`${ref} 需要是 [总] issue`);
  const standalone = buildRoot && children.length === 0;
  const { scope, verdicts, handoffs, subIssues, rootPrs, revision } = buildState(gh, root, children, comments, buildRoot, onPull);
  const linkedRefs = new Set(subIssues.map(({ ref: childRef }) => childRef.toLowerCase()));
  const unlinkedChildren = findUnlinkedChildren(gh, root, linkedRefs);
  const rootPrsClosed = !rootPrs || rootPrs.every((pr) => pr.state === 'closed');
  const ready = unlinkedChildren.length === 0
    && rootPrsClosed
    && (standalone
      ? rootPrs.length > 0
      : subIssues.length > 0
        && subIssues.every(({ state, prs }) => state === 'closed' && prs.every((pr) => pr.state === 'closed')));
  return {
    root, children, standalone, buildRoot, scope, revision, subIssues, rootPrs, unlinkedChildren, verdicts, handoffs, comments,
    lead: leadCharter(comments),
    ready,
  };
}

function readUiMockupSummary(gh, repo, issue, existingComments = null) {
  const sections = splitSections(issue?.body ?? '');
  const tier = parseUiTier(sectionText(sections, '界面与交互预期'));
  if (tier !== 'style' && tier !== 'interaction') return null;
  const mockup = parseUiMockup(sectionText(sections, '界面稿'));
  if (!mockup) {
    return { version: null, url: null, confirm_comment: null };
  }
  const comments = existingComments ?? readIssueComments(gh, repo, issue.number);
  const confirm = findUiConfirmComment(comments, mockup.version);
  return {
    version: mockup.version,
    url: mockup.url ?? null,
    confirm_comment: confirm?.url ?? null,
  };
}

// 旧表没有类型列。新表中取代关系和 D 编号覆盖统一由目标仓校验器判定。
export function checkProductDecisions(report, check = checkProductMain) {
  const { issue, ref } = report.root;
  if (!report.ready || report.standalone || !productAuthor(issue.user?.login)) return;
  const section = sectionText(splitSections(issue.body ?? ''), '决策') ?? '';
  const rows = section.split('\n').filter(line => /^\s*\|/.test(line))
    .map(line => line.trim().split('|').slice(1).map(cell => cell.trim()));
  const header = rows.find(row => row.includes('编号') && row.includes('类型'));
  if (!header || !rows.some(row => row[header.indexOf('类型')] === '产品')) return;
  const repos = new Set(mergedTaskPrs(report).filter(pr => productAuthor(pr.author))
    .map(pr => parseIssueRef(pr.ref).repo.toLowerCase()));
  for (const repo of repos) {
    const card = readRepoCard(repo);
    if (card?.product_rules) check(repo, card, ref, issue.body);
  }
}

function checkProductMain(repo, card, ref, body) {
  const dir = resolveRepoDirs([repo]).get(repo)?.dir;
  withProductTree(dir, 'main', root => {
    const file = join(root, '.decision-body.md');
    writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
    runProductCheck(card, root, ['--issue', ref, '--issue-body', file]);
  });
}

export function inspect(gh, ref, { decisionPreview = false } = {}) {
  // 仅受信调用者显式指定的根单及其私有回执。正文不参与开关判定。
  const sources = decisionPreview === true ? new Map() : null;
  const report = snapshot(gh, ref, sources && ((pr, task, pull) => {
    sources.set(pr, { task, pull });
  }));
  checkProductDecisions(report);
  const childByRef = new Map(
    report.children.map((entry) => [`${entry.repo}#${entry.issue.number}`.toLowerCase(), entry]),
  );
  const children = report.subIssues.map((sub) => {
    const entry = childByRef.get(sub.ref.toLowerCase());
    if (!entry) return sub;
    const uiMockup = readUiMockupSummary(gh, entry.repo, entry.issue);
    return uiMockup ? { ...sub, ui_mockup: uiMockup } : sub;
  });
  const standaloneUiMockup = report.standalone
    ? readUiMockupSummary(gh, report.root.repo, report.root.issue, report.comments)
    : null;
  const merged = deliveryTasks(report)
    .flatMap(({ ref: item, prs }) => prs.filter((pr) => pr.merged).map((pr) => ({ item, ...pr })));
  const eventsFor = childEventsReader(gh, report);
  const handoffVerification = parseHandoffVerification(report.handoffs.at(-1)?.comment?.body);
  const verificationHistory = [];
  const corrections = [];
  for (const v of report.verdicts) {
    const parsed = parseVerdictVerification(v.comment?.body);
    if (parsed.verification) {
      verificationHistory.push({
        verdict_number: v.number,
        result: v.result,
        revision: v.revision ?? null,
        url: v.comment?.html_url ?? null,
        verification: parsed.verification,
      });
    }
    if (parsed.correction) {
      corrections.push({
        verdict_number: v.number,
        url: v.comment?.html_url ?? null,
        ...parsed.correction,
      });
    }
  }
  // 合并核查本身会再读 PR。沿用原请求次序，以最后一次成功核对的正文为准。
  const auditGh = !sources ? gh : args => {
    const match = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(args[1]);
    const source = match && sources.get(match[1] + '#' + match[2]);
    if (source) source.pull = null;
    const response = gh(args);
    if (source) source.pull = response;
    return response;
  };
  const audit = merged.length ? mergedPrPassEvidence({ merged, gh: auditGh, eventsFor }) : null;
  const result = {
    root: report.root.ref,
    ...(report.standalone ? { standalone: true } : {}),
    ...(standaloneUiMockup ? { ui_mockup: standaloneUiMockup } : {}),
    state: report.root.issue.state,
    ready: report.ready && isOpenForAccept(report),
    revision: report.revision,
    ...(report.rootPrs ? { prs: report.rootPrs } : {}),
    children,
    unlinked_children: report.unlinkedChildren,
    sc: report.scope.items,
    handoffs: report.handoffs.map(({ comment, number }) => ({
      number, url: comment.html_url, body: comment.body, created_at: comment.created_at,
    })),
    acceptance_count: report.verdicts.length,
    failure_count: report.verdicts.filter(({ result }) => result === '不通过').length,
    latest_verdict: report.verdicts.at(-1)?.result ?? null,
    closeout: handoffCloseout(report.handoffs.at(-1)),
    lead: report.lead,
    ...(audit ? { merged_pr_audit: audit } : {}),
    ...(handoffVerification ? { handoff_verification: handoffVerification } : {}),
    ...(verificationHistory.length ? { verification_history: verificationHistory } : {}),
    ...(corrections.length ? { corrections } : {}),
  };
  if (sources) {
    const audience = report.root.ref;
    const entries = (audit ?? []).flatMap(({ pr, head, ok }) => {
      const source = sources.get(pr);
      if (!ok || !source?.pull) return [];
      return [{ pr, head, ...source, view: { audience, version: source.pull.head?.sha } }];
    });
    result.decision_preview = collectChoices(entries, { repo: report.root.repo, audience, authors: TRUSTED_AUTHORS });
  }
  return result;
}

export function postLaunchProblem(id, row, now = Date.now()) {
  const missing = ['check_at', 'check_how', 'rehearse_how']
    .filter(key => typeof row[key] !== 'string' || !row[key].trim());
  if (missing.length) return `${id}（上线后核）缺 ${missing.join('、')}`;
  if (!isValidIsoDateOrDateTime(row.check_at)) {
    return `${id}（上线后核）的 check_at 必须是合法的 ISO 日期或日期时间`;
  }
  if (Date.parse(row.check_at.trim()) > now + 7 * 86400000) {
    return `${id}（上线后核）的 check_at 不能晚于本次判定后 7 天`;
  }
  return null;
}

function waitsForUse(text) {
  // 描述标记本身或明确否定等待的句子，不是给本项安排演练。
  const plain = text.replace(/[「“”」"`\s]/g, '');
  const markers = /(?:要等|等待|等)(?:下一次)?真实使用/g;
  for (const match of plain.matchAll(markers)) {
    const prefix = plain.slice(0, match.index);
    if (/(?:不|不用|不再|不必|无需|无须|免|避免|消除|不需要)$/.test(prefix)) continue;
    if (/(?:标了|标注为|写明|标为)$/.test(prefix) && /^的(?:验收项|项|单子)/.test(plain.slice(match.index + match[0].length))) continue;
    return true;
  }
  return false;
}
const nonblank = s => typeof s === 'string' && s.trim().length > 0;

export function drillSteps({ id, text }) {
  if (!waitsForUse(text)) return null;
  const steps = /演练步骤[：:]([^。\n]+)/.exec(text)?.[1].trim();
  if (!steps || /^(无|待定|待补|略|TODO|<.*>)$/i.test(steps)) throw new Error(id + ' 派单前须写演练步骤');
  return steps;
}

// 预检和正式写回共用。只把可公开的结论写入评论，原始会话回执留在本地。
export function acceptanceEvidence(item, row, revision, now, authorization, context = {}) {
  const { id, text } = item;
  const extra = {};
  if (row.result === '不通过') return extra;
  if (row.compare === 'fail' || row.visual?.compare === 'fail') throw new Error(id + ' 三层比对失败，必须退回');
  if (row.result === '人工手测') return extra;
  const visual = isVisualOnly(item.layer, text) || row.compare === 'review' || row.visual || row.evidence_kind === 'visual';
  if (text.includes('我自己看') && (visual || [item.layer, ...extractLayers(text)]
    .some(layer => layer === 'browser-fixture' || MANUAL_LAYERS.includes(layer)))) {
    throw new Error(id + ' 我自己看，只能填人工手测或不通过');
  }
  if (row.compare !== undefined && !['pass', 'review', 'none'].includes(row.compare)) throw new Error(id + ' 未知比对状态');
  if (visual) {
    if (row.result !== '通过' || row.evidence_kind !== 'visual' || !row.visual ||
        !['review', 'pass', 'none'].includes(row.compare)) {
      throw new Error(id + '（证据：看画面）缺双人代看结论，只能填人工手测或不通过');
    }
    const verdict = judge({ ...row.visual, id, revision });
    if (verdict.result !== '通过') throw new Error(id + ' 看画面 ' + JSON.stringify(verdict));
    extra.evidence_kind = 'visual';
    extra.images = row.visual.images;
  }
  const steps = drillSteps(item);
  if (steps) {
    const d = row.drill;
    if (row.result !== '通过' || d?.date !== shanghaiDate(now) || d.steps !== steps ||
        d.passed !== true || !nonblank(d.record) || !nonblank(d.observe)) {
      throw new Error(id + ' 需验收当天按原步骤演练并记录通过证据、后台观察方式');
    }
    let basis = null;
    if (d.request !== undefined) {
      // 验收证据原件与授权原件各自核验。结果文件不能绑定宿主读取器。
      const request = d.request;
      if (authorization && request?.action === 'local-gate' && request.root === context.root &&
          request.taskVersion === revision) {
        basis = exceptionBasis(request, context.authorizationHost, authorization);
      }
      if (!basis) throw new Error(id + ' 演练操作未获授权单覆盖');
    }
    extra.drill = { date: d.date, steps, record: d.record, observe: d.observe, basis };
  }
  return extra;
}

function expiredUnverified(row) {
  const items = row.expired_unverified;
  if (!Array.isArray(items) || !items.length || items.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(row.id + ' expired_unverified 需列出到期未取证项（非空字符串数组）');
  }
  if (row.result !== '通过') throw new Error(row.id + ' expired_unverified 只用于通过行');
  return items.map(oneLine);
}

function expiredMarker(row) {
  return '<!-- build-accept:expired v1 ' + row.id + ' ' + hashObject(row) + ' -->';
}

function checkExpiredRows(rows, report, now, retry) {
  if (!rows.some(row => row.expired_unverified)) return;
  // 同一决定重试时，最新评论就是本次已写入的结果。
  const latest = report.verdicts.at(retry ? -2 : -1);
  const times = new Map();
  const body = latest?.revision === report.revision ? latest.comment.body : '';
  const { passed } = parseVerdictResults(body, times);
  // 分批到期时只续用同版本上一轮已批准的原行。普通通过行不能补写例外。
  const markers = new Set(body.split(/\r?\n/).filter(line => line.startsWith('<!-- build-accept:expired ')));
  for (const row of rows) {
    if (!row.expired_unverified) continue;
    if (passed.has(row.id) && markers.has(expiredMarker(row))) continue;
    const at = times.get(row.id);
    if (!at || !isValidIsoDateOrDateTime(at) || !(Date.parse(at) <= now)) {
      throw new Error(row.id + ' expired_unverified 只用于上一轮上线后核已到期的通过行');
    }
  }
}

function checkResult(input, report, now, authorizationHost) {
  if (input?.revision !== report.revision) throw new Error('验收依据已变化，重新读取总 issue 后再判断');
  if (!Array.isArray(input.sc) || input.sc.length !== report.scope.items.length) {
    throw new Error('结果文件需覆盖每条 SC');
  }
  const rows = new Map(input.sc.map((row) => [row?.id, row]));
  const pendingIds = report.scope.items
    .filter((item) => rows.get(item.id)?.result === DRAFT_PENDING_RESULT)
    .map((item) => item.id);
  if (pendingIds.length) {
    throw new Error(`${pendingIds.join('、')} 结论无效（仍为「${DRAFT_PENDING_RESULT}」），只能填通过、不通过、人工手测或上线后核`);
  }
  const filled = report.scope.items.map((item) => {
    const row = rows.get(item.id);
    if (!row || typeof row.evidence !== 'string' || !row.evidence.trim()) throw new Error(`${item.id} 缺结论或证据`);
    if (!['通过', '不通过', '人工手测', '上线后核'].includes(row.result)) {
      throw new Error(`${item.id} 结论无效，只能填通过、不通过、人工手测或上线后核`);
    }
    if (row.result === '通过' || row.result === '上线后核') {
      if (hasPaidLayer(item.layer, item.text)) {
        throw new Error(`${item.id}（paid）涉及付费操作，只能填人工手测或不通过`);
      }
    }
    const extra = acceptanceEvidence(item, row, report.revision, now, report.authorization,
      { root: report.root.ref, authorizationHost });
    if (row.result === '通过' && !extra.drill && !extra.images &&
        (item.layer === 'github-live' || DEVICE_LAYERS.has(item.layer))) {
      const negative = /输入(?:数|量)?[：:=为\s]*(?:零|0(?![.\d]))|(?:^|[^\d.])(?:零|0)\s*条(?:真实)?输入|设备离线|仅演练|未运行|^离线/;
      if (negative.test(row.evidence.trim())) throw new Error(item.id + ' 缺实际运行证据，需按原要求填写上线后核或不通过');
    }
    const isDeviceAutoPass = DEVICE_LAYERS.has(item.layer) && row.result === '通过' && !extra.images;
    if (isDeviceAutoPass) {
      if (row.evidence_kind !== 'auto' || typeof row.evidence_source !== 'string' || !row.evidence_source.trim()) {
        throw new Error(`${item.id}（${item.layer}）填通过时必须提供 evidence_kind: "auto" 和非空 evidence_source，否则只能填人工手测或不通过`);
      }
    }
    if (row.result === '上线后核') {
      const problem = postLaunchProblem(item.id, row, now);
      if (problem) throw new Error(problem);
    }
    if (row.result === '不通过' && (typeof row.problem !== 'string' || !row.problem.trim())) {
      throw new Error(`${item.id} 需填写 problem`);
    }
    const problem = row.result === '不通过' ? row.problem.trim() : undefined;
    const isPostLaunch = row.result === '上线后核';
    return {
      ...item,
      ...extra,
      ...(Object.hasOwn(row, 'expired_unverified') ? { expired_unverified: expiredUnverified(row) } : {}),
      result: row.result,
      evidence: row.evidence.trim(),
      problem,
      ...(isDeviceAutoPass ? { evidence_kind: 'auto', evidence_source: row.evidence_source.trim() } : {}),
      ...(isPostLaunch ? { check_at: row.check_at.trim(), check_how: row.check_how.trim(), rehearse_how: row.rehearse_how.trim() } : {}),
    };
  });
  return filled;
}

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function formatResultLine(row) {
  const line = formatEvidenceLine(row);
  return row.expired_unverified
    ? line + '。到期未取证：' + row.expired_unverified.join('、') + '。依据：上线后核不演练，到期无样本按已有结论关单'
    : line;
}

function formatEvidenceLine(row) {
  const provSuffix = row.provenance_tag ? `；${oneLine(row.provenance_tag)}` : '';
  if (row.drill || row.images) {
    const parts = [row.evidence];
    if (row.provenance_tag) parts.push(row.provenance_tag);
    if (row.images) parts.push('画面已核验，图组 ' + hashObject(row.images));
    if (row.drill) {
      const d = row.drill;
      parts.push(d.date + ' 演练 ' + d.steps, d.record, d.basis, '后台观察（仅异常通知）' + d.observe);
    }
    return '- ' + row.id + ' 通过：' + parts.filter(Boolean).map(oneLine).join('。');
  }
  if (row.evidence_kind === 'auto' && row.evidence_source) {
    return `- ${row.id} ${row.result}（自动化证据；来源：${oneLine(row.evidence_source)}${provSuffix}）：${oneLine(row.evidence)}`;
  }
  if (row.result === '上线后核') {
    return `- ${row.id} 上线后核（核对时间：${oneLine(row.check_at)}；核对方式：${oneLine(row.check_how)}；没有样本时：${oneLine(row.rehearse_how)}${provSuffix}）：${oneLine(row.evidence)}`;
  }
  if (row.provenance_tag) {
    return `- ${row.id} ${row.result}（${oneLine(row.provenance_tag)}）：${oneLine(row.evidence)}`;
  }
  return `- ${row.id} ${row.result}：${oneLine(row.evidence)}`;
}

export function appWriter(owner, { tokenFor = getInstallationToken, exec = execFileSync } = {}) {
  let token;
  try {
    token = tokenFor(owner, { write: true, permissions: { issues: 'write' } });
    if (!token) throw new Error('未返回令牌');
  } catch (error) {
    throw new Error(`${owner} 缺少 PraiseBuild App 安装或 Issues 写权限：${error.message}`, { cause: error });
  }
  const env = { ...process.env, GH_TOKEN: token, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' };
  for (const key of ['GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_DEBUG']) delete env[key];
  for (const key of Object.keys(env)) {
    if (/_APP_(?:ID|KEY)$/.test(key)) delete env[key];
  }
  return (method, path, data) => {
    try {
      return JSON.parse(exec('gh', ['api', '-X', method, path, '--input', '-'], {
        env, encoding: 'utf8', input: JSON.stringify(data), timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'],
      }));
    } catch (error) {
      const status = /HTTP (\d{3})/.exec(String(error.stderr ?? ''))?.[1];
      const detail = ['401', '403', '404'].includes(status) ? '检查 App 安装范围和 Issues 写权限' : (status ?? error.code ?? '响应无效');
      throw new Error(`${owner} 的 PraiseBuild App 写入失败（${method} ${path}）：${detail}`);
    }
  };
}

function leadCleanupOf(lead) {
  if (!lead?.lead_session) return null;
  return {
    lead_session: lead.lead_session,
    unpin_first: true,
    archive_after_unpin: true,
  };
}

/** 收尾清单的五步，顺序即 lead 的收尾顺序（与 approve-exec/scripts/lib/closeout.mjs 共用）。 */
export { CLOSEOUT_STEPS, RESUBMIT_INSTRUCTION, closeoutProblems };
export const CLOSEOUT_MIGRATION = '旧格式结果：缺 closeout_schema: 1。请 lead 按 render-acceptance-handoff.mjs 的「收尾清单」补齐 closeout'
  + '（每个已合并子 PR 的部署、首轮证据、删定时任务、清工作树、归档，各带 target、source、checked_at，另填 residual_schedules），'
  + '再带 closeout_schema: 1 和 closeout 重跑 --apply；本次未关闭，也不计一次不通过。'
  + `退回重交说明：${RESUBMIT_INSTRUCTION}`;
const CLOSEOUT_MARK_RE = /<!-- approve-exec:closeout v1 (\{.*?\}) -->/s;
const AUDIT_ID = '子 PR 核查';
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/** 已合并的子 PR：总 issue 取子 issue 的关联 PR，独立 issue 取它自己的关联 PR。 */
function deliveryTasks(report) {
  const tasks = report.standalone ? [] : [...report.subIssues];
  if (report.rootPrs?.length) tasks.push({ ref: report.root.ref, prs: report.rootPrs });
  return tasks;
}

function mergedTaskPrs(report) {
  const tasks = deliveryTasks(report);
  return tasks.flatMap(({ ref: item, prs }) => prs.filter((pr) => pr.merged).map((pr) => ({ item, ...pr })));
}

/** 本 run 的白名单：章程 lead 会话、各子 issue 派发过的会话，以及本 run 的已合并子 PR。 */
function runWhitelist(report, merged, eventsFor) {
  return buildRunWhitelist({
    charter: selectCharter(report.comments, TRUSTED_AUTHORS, { resolveRemote: true }),
    merged,
    eventsFor,
  });
}

/** 已合并子 PR 事后核查：合并 head 等于 lead 最新判定（direct 为 prereview）的 head，且该 head 有审查与 e2e 通过的记录。 */
export function auditMergedPrs(report, merged, eventsFor, gh = null) {
  const direct = selectCharter(report.comments, TRUSTED_AUTHORS)?.mode === 'direct';
  const end = directHistoryEnd(report.comments, TRUSTED_AUTHORS);
  return merged.flatMap(entry => {
    const rootEntry = report.root?.ref?.toLowerCase() === entry.item.toLowerCase();
    let pull = entry.pull;
    if (rootEntry && end && !pull && gh) {
      const { repo, number } = parseIssueRef(entry.ref);
      pull = gh(['api', `repos/${repo}/pulls/${number}`]);
    }
    const historical = Boolean(rootEntry && end && Date.parse(pull?.merged_at) < end);
    return auditMergedPrEntries({ merged: [{...entry, pull}], direct: direct || historical, eventsFor, gh });
  });
}

function auditOverrides(input, audit) {
  if (input.audit_overrides === undefined) return new Map();
  if (!Array.isArray(input.audit_overrides)) throw new Error('audit_overrides 必须是数组');
  const known = new Map(audit.map(({ pr }) => [pr.toLowerCase(), pr]));
  const overrides = new Map();
  for (const override of input.audit_overrides) {
    if (!override || typeof override !== 'object' || Array.isArray(override)) {
      throw new Error('audit_overrides 每项必须是对象');
    }
    if (!nonEmpty(override.pr)) throw new Error('audit_overrides 每项缺非空 pr');
    if (!nonEmpty(override.reason)) throw new Error(`${override.pr} 的 audit_override 缺非空 reason`);
    if (!nonEmpty(override.evidence)) throw new Error(`${override.pr} 的 audit_override 缺非空 evidence`);
    const canonical = known.get(override.pr.trim().toLowerCase());
    if (!canonical) throw new Error(`audit_overrides 的 ${override.pr} 没有对应的子 PR 核查不通过项`);
    const key = canonical.toLowerCase();
    if (overrides.has(key)) throw new Error(`${canonical} 的 audit_override 重复`);
    overrides.set(key, {
      pr: canonical,
      reason: override.reason,
      evidence: override.evidence,
    });
  }
  return overrides;
}

function formatAuditOverride(override) {
  return `- ${AUDIT_ID} 通过（BUILD 改判）：${override.pr}；理由：${override.reason}；证据：${override.evidence}`;
}

function charterRemoteDeviceAlias(comments, charter) {
  let rawAlias = null;
  const sorted = (Array.isArray(comments) ? comments : []).slice().sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  for (const c of sorted) {
    const m = CHARTER_MARK_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    try {
      const parsed = JSON.parse(m[1]);
      const alias = parseLeadSessionRef(parsed?.lead_session)?.deviceAlias;
      if (alias) rawAlias = alias;
    } catch { /* ignore */ }
  }
  if (rawAlias) return rawAlias;
  if (isRawAddress(charter?.lead_session)) {
    return deviceAliasForId(charter.lead_session.split('::')[0]);
  }
  return null;
}

function childEventsReader(gh, report) {
  const cache = new Map();
  const charter = selectCharter(report.comments, TRUSTED_AUTHORS, { resolveRemote: true });
  const remoteDeviceAlias = charterRemoteDeviceAlias(report.comments, charter);
  const childOpts = { resolveRemote: true, ...(remoteDeviceAlias ? { remoteDeviceAlias } : {}) };
  return (item) => {
    const key = item.toLowerCase();
    if (!cache.has(key)) {
      const comments = key === report.root.ref.toLowerCase()
        ? report.comments
        : readComments(gh, `${issuePath(parseIssueRef(item))}/comments`);
      cache.set(key, selectChildEvents(comments, item, TRUSTED_AUTHORS, childOpts));
    }
    return cache.get(key);
  };
}

/** 最新交接评论里 lead 填的收尾清单；旧交接没有时给迁移提示。 */
export function handoffCloseout(handoff) {
  const mark = CLOSEOUT_MARK_RE.exec(String(handoff?.comment?.body ?? ''));
  if (!handoff) return null;
  if (!mark) return { schema: null, migration: CLOSEOUT_MIGRATION };
  try {
    const parsed = JSON.parse(mark[1]);
    if (parsed?.closeout_schema !== 1) return { schema: parsed?.closeout_schema ?? null, migration: CLOSEOUT_MIGRATION };
    return { schema: 1, closeout: parsed.closeout ?? null };
  } catch {
    return { schema: null, migration: `交接评论的收尾清单标记无法解析；${CLOSEOUT_MIGRATION}` };
  }
}

// 验收记录以原件为准。申报可以省略编号，不能据申报编号回查另一份原件。
export function knowledgeOriginals(options) {
  const read = createOriginalReader(options);
  if (!read) return null;
  const seen = new Map();
  const key = r => JSON.stringify([r.record_ref, r.id, r.sc_id, r.task.toLowerCase(), r.actor, r.version, r.method]);
  return {
    capture(ref, claim) {
      const raw = read(ref, claim);
      const original = raw && normalizeVerificationRecord(raw).record;
      if (original) {
        const id = key(original);
        const facts = structuredClone(raw.facts ?? []);
        const prior = seen.get(id);
        if (!seen.has(id)) seen.set(id, { facts });
        else if (prior && hashObject(prior.facts) !== hashObject(facts)) seen.set(id, null);
      }
      return raw;
    },
    lookup(_ref, record) { return seen.get(key(record)); },
  };
}

function writeCandidate(record) {
  const script = fileURLToPath(new URL('../../approve-exec/scripts/evolution-note.mjs', import.meta.url));
  const reply = JSON.parse(execFileSync(process.execPath, [script, 'accepted'], {
    input: JSON.stringify(record), encoding: 'utf8', stdio: 'pipe', timeout: 30000,
  }));
  if (reply.ok !== true || typeof reply.recorded !== 'boolean') throw new Error('候选回执待核');
  return reply.recorded;
}

// 只使用 BUILD 已核原件的通过记录。交接中的摘要不提供事实、主体或授权。
export function recordKnowledge(rows, bundle, receipt, originals, write = writeCandidate) {
  const pending = { status: '待核' };
  if (!rows.length) return {};
  if (!bundle?.ok || receipt.result !== '通过' || receipt.state !== 'closed' ||
      !Number.isSafeInteger(receipt.id) || receipt.id < 1 || receipt.login !== BUILD_LOGIN) return pending;
  const reader = createOriginalReader(typeof originals === 'function' ? { readOriginal: originals } : { originals });
  const candidates = [];
  for (const { record, head, author, item, repo, issue, pr, paths, scope } of rows) {
    if (!record.knowledge.roles.acceptance.specialty || !record.facts?.length) continue;
    for (const { sc, actor, reference, path, fact } of record.facts) {
      const proof = bundle.sc_results.find(r => r.sc_id === sc && r.result === '通过' &&
        r.claimant === 'build' && r.original_verified && r.actual_actor === actor &&
        (r.claim_mode === 'direct_run' ? actor === 'build' : r.claim_mode === 'cited' && r.cited_from === actor));
      const verified = proof?.records.find(r => {
        const v = normalizeVersion(r.version);
        return r.record_ref === reference && r.task?.toLowerCase() === item.toLowerCase() && r.actor === actor && v?.sha === head &&
          (!v.pr || v.pr === repo.toLowerCase() + '#' + pr) && r.outcome === 'passed' && r.scope.executed > 0;
      });
      const original = verified && reader?.(reference, verified);
      if (!verified || !scope.includes(path) || !paths.includes(path) || fact?.kind !== 'engineering' ||
          !original?.facts?.some(f => f.path === path && hashObject(f.fact) === hashObject(fact))) return pending;
      const entry = { repo, author, issue, head, version: 1, workflow: 'task', scope: [path],
        verdict: 'pass', acceptance: { type: 'build_pass', ref: receipt.id, head }, facts: [fact] };
      if (!specialtyCandidates(entry, process.env.APPROVE_EXEC_SPECIALTY).length) return pending;
      candidates.push(entry);
    }
  }
  return { status: '已核', recorded: candidates.filter(entry => write(entry)).length };
}

function finalKnowledge(gh, report, file) {
  const rows = mergedKnowledge(gh, mergedTaskPrs(report), file);
  const published = (report.handoffs.at(-1)?.comment.body ?? '').split(/\r?\n/).filter(l => l.startsWith('任务索引 '));
  if (process.env.APPROVE_EXEC_SPECIALTY &&
      hashObject(published.sort()) !== hashObject(knowledgeLines(rows).sort())) throw new Error('终验索引与交接不符，待核');
  return rows;
}

const manualReplay = Symbol('manualReplay');

function referencedRuns(runtime, row) {
  const known = new Set(runtime.map(r => r.pr.toLowerCase()));
  const references = text => new Set((text.match(/[\w.-]+\/[\w.-]+#\d+\b/g) ?? []).map(ref => ref.toLowerCase()).filter(ref => known.has(ref)));
  const targets = references(row.text);
  const refs = targets.size ? targets : references(row.evidence);
  return runtime.filter(r => r.status !== '不适用' && (!refs.size || refs.has(r.pr.toLowerCase())));
}

export function applicableRuns(runtime, row) {
  return referencedRuns(runtime, row).filter(r => !DEVICE_LAYERS.has(row.layer) || row.layer === 'cindy-' + r.environment);
}

export function apply(gh, ref, input, writer = appWriter, videoGh = gh, options = {}) {
  const now = Date.now();
  const report = snapshot(gh, ref);
  checkProductDecisions(report);
  if (input?.closeout_schema === undefined) {
    return {
      root: report.root.ref, state: report.root.issue.state, migration_required: true, message: CLOSEOUT_MIGRATION,
    };
  }
  if (input.closeout_schema !== 1) throw new Error(`不认识的 closeout_schema：${input.closeout_schema}（只认 1）`);
  if (input.verification_schema !== undefined && input.verification_schema !== VERIFICATION_VERSION) {
    throw new Error(`不认识的 verification_schema：${input.verification_schema}（只认 ${VERIFICATION_VERSION}）`);
  }
  const authorization = selectCharter(report.comments, TRUSTED_AUTHORS, { resolveRemote: true })?.authorization;
  // 手测可能隔日才确认。只按原轮日期重放已签决定，资料的有效期仍用当前时间。
  const evidenceTime = options[manualReplay] ? Date.parse(options[manualReplay].createdAt) : now;
  if (!Number.isFinite(evidenceTime)) throw new Error('原验收时间待核');
  const rows = checkResult(input, { ...report, authorization }, evidenceTime, options.authorizationHost);
  const merged = mergedTaskPrs(report);
  const eventsFor = childEventsReader(gh, report);
  const handoffVerification = parseHandoffVerification(report.handoffs.at(-1)?.comment?.body);
  const externalOriginals = options?.originals ?? null;
  const externalReadOriginal = typeof options?.readOriginal === 'function' ? options.readOriginal : null;
  const useVerification = hasVerificationProvenanceInput(input, {
    handoffVerification,
    originals: externalOriginals,
    readOriginal: externalReadOriginal,
  });
  const snapshotReader = options.knowledgeFile && process.env.APPROVE_EXEC_SPECIALTY
    ? knowledgeOriginals({ originals: externalOriginals, readOriginal: externalReadOriginal }) : null;
  let verificationBundle = null;
  if (useVerification) {
    verificationBundle = evaluateVerificationBundle({
      rootRef: report.root.ref,
      revision: report.revision,
      mergedPrs: merged,
      scItems: report.scope.items,
      rows: input.sc,
      claimant: 'build',
      evidenceRecords: input.evidence_records ?? [],
      originals: externalOriginals,
      readOriginal: snapshotReader?.capture ?? externalReadOriginal,
      requireOriginal: true,
      handoffVerification,
      priorVerdicts: report.verdicts,
      correction: input.correction ?? null,
    });
    if (!verificationBundle.ok) {
      throw new Error(`验收证据核验不通过：\n- ${verificationBundle.problems.map((p) => p.message).join('\n- ')}`);
    }
    const provBySc = new Map(verificationBundle.sc_results.map((s) => [s.sc_id, s]));
    for (const row of rows) {
      const scRes = provBySc.get(row.id);
      if (scRes && (scRes.records.length > 0 || scRes.claim_mode === 'cited' || scRes.claim_mode === 'waived' || input.verification_schema === VERIFICATION_VERSION)) {
        const tag = formatProvenanceTag(scRes);
        if (tag) row.provenance_tag = tag;
      }
    }
  }
  const missing = closeoutProblems(input.closeout, merged, runWhitelist(report, merged, eventsFor));
  if (missing.length) throw new Error(`收尾清单不全，不关闭：\n- ${missing.join('\n- ')}\n退回重交说明：${RESUBMIT_INSTRUCTION}`);
  const entries = new Map(Object.entries(input.closeout.prs).map(([pr, entry]) => [pr.toLowerCase(), entry]));
  const runtime = merged.flatMap(({ ref, mergeCommit }) =>
    runtimeRows(entries.get(ref.toLowerCase()), mergeCommit).map(run => ({ pr: ref, merged: true, ...run })));
  for (const row of rows) {
    if (row.result !== '通过' || row.expired_unverified || row.drill || row.images || (row.layer !== 'github-live' && !DEVICE_LAYERS.has(row.layer))) continue;
    const applicable = applicableRuns(runtime, row);
    // 老清单只有目标和来源，普通线上核对沿用原判据。已有首轮结果时直接核对，不依赖 SC 措辞。
    const hasReceipt = referencedRuns(runtime, row).some(r => {
      const run = entries.get(r.pr.toLowerCase())?.first_run;
      return run && (run.additional?.length || ['online', 'input_count', 'output_count', 'passed', 'version'].some(key => key in run));
    });
    if (!hasReceipt && !/首轮运行|真实运行效果/.test(row.text)) continue;
    if (!applicable.length || applicable.some(r => !r.effect)) {
      throw new Error(row.id + ' 首轮运行效果待核，请按原流程注明复查时间、方法和演练办法');
    }
  }
  const auditProblems = auditMergedPrs(report, merged, eventsFor, gh);
  const overrides = auditOverrides(input, auditProblems);
  const audit = auditProblems.map(({ pr, problem, evidence }) => {
    const override = overrides.get(pr.toLowerCase());
    if (override) {
      return {
        id: AUDIT_ID,
        result: '通过',
        override: true,
        override_pr: override.pr,
        override_reason: override.reason,
        override_evidence: override.evidence,
        evidence: `${override.reason}；证据：${override.evidence}`,
      };
    }
    return {
      id: AUDIT_ID, result: '不通过', problem: `${pr}：${problem}`, evidence: `${pr}：${problem}（${evidence}）`,
    };
  });
  const failed = [...rows.filter(({ result }) => result === '不通过'), ...audit.filter(({ result }) => result === '不通过')];
  const manual = rows.filter(({ result }) => result === '人工手测');
  const postLaunch = rows.filter(({ result }) => result === '上线后核');
  const result = failed.length ? '不通过' : manual.length ? '待人工手测' : postLaunch.length ? '待上线后核' : '通过';
  // allow_auto_evidence 由 (layer, text) 派生，不计入 decision，保持与旧版未完结评论的重试幂等兼容
  const scDecision = rows.map(({ allow_auto_evidence: _ignored, provenance_tag: _provTag, ...rest }) => rest);
  const video = videoType(report.root.issue.body, report.root.repo);
  const archive = video && result === '通过' && input.video ? {
    tag: input.video.tag, asset: basename(input.video.file ?? ''), sha256: input.video.sha256,
  } : null;
  const decisionPayload = verificationBundle
    ? {
        sc: scDecision,
        ...(audit.length ? { audit } : {}),
        ...(archive ? { archive } : {}),
        verification: verificationBundle,
      }
    : (archive ? { sc: scDecision, audit, archive } : audit.length ? { sc: scDecision, audit } : scDecision);
  const knowledge = result === '不通过' ? [] : finalKnowledge(gh, report, options.knowledgeFile);
  const lines = knowledgeLines(knowledge);
  const decision = hashObject(lines.length ? { decisionPayload, lines } : decisionPayload);
  const latest = report.verdicts.at(-1);
  const retry = latest?.revision === report.revision && latest.decision === decision;
  checkExpiredRows(scDecision, report, evidenceTime, retry);
  const number = retry ? latest.number : (latest?.number ?? 0) + 1;
  const reply = {
    root: report.root.ref,
    number,
    runtime,
    result,
    comment_url: retry ? latest.comment.html_url : null,
    ...(verificationBundle ? { verification: verificationBundle } : {}),
  };
  function finishLearning(manualConfirmed = false) {
    if (!knowledge.length || !knowledge.some(k => k.record.facts?.length)) return;
    try {
      const comment = history(readComments(gh, path + '/comments')).verdicts.at(-1);
      if (!comment || comment.revision !== report.revision || comment.decision !== decision ||
          comment.comment.html_url !== reply.comment_url || audit.length ||
          hashObject(knowledgeLines(mergedKnowledge(gh, merged, options.knowledgeFile))) !== hashObject(lines))
        throw new Error('回执待核');
      reply.learning = recordKnowledge(knowledge, verificationBundle, {
        result: manualConfirmed && comment.result === '待人工手测' ? '通过' : comment.result,
        id: comment.comment.id, login: login(comment.comment),
        state: readIssue(gh, report.root.repo, report.root.number).state,
      }, snapshotReader?.lookup, options.writeCandidate);
    } catch {
      reply.learning = { status: '待核' };
    }
  }
  if (result === '通过' && rows.some(r => r.images)) reply.visual_summary = true;
  const observations = rows.filter(r => r.drill).map(r => ({ id: r.id, observe: r.drill.observe }));
  if (result === '通过' && observations.length) reply.background_observations = observations;
  const path = issuePath(report.root);
  if (options[manualReplay]) {
    if (!retry || result !== '待人工手测' || latest.comment.id !== options[manualReplay].id ||
        report.revision !== options[manualReplay].revision) throw new Error('手测前的验收记录已变化，须重新验收');
    return () => {
      finishLearning(true);
      return reply.learning;
    };
  }
  if (report.root.issue.state === 'closed' && retry && result === '通过') {
    if (archive) reply.archive = archive;
    const checks = new Map(rows.map((row) => [row.id, true]));
    const marked = markScs(report.root.issue.body, report.scope.heading, checks);
    if (marked !== report.root.issue.body) {
      const issue = readIssue(gh, report.root.repo, report.root.number);
      if (issue.body !== report.root.issue.body || issue.state !== report.root.issue.state) {
        throw new Error('验收评论已记录，总 issue 随后发生变更，请重新读取');
      }
      const write = writer(report.root.repo.split('/')[0]);
      write('PATCH', path, { body: marked });
    }
    finishLearning();
    return { ...reply, state: 'closed', lead_cleanup: leadCleanupOf(report.lead) };
  }
  const canAccept = isOpenForAccept(report) || (retry && canRetryClosedStandalone(report, result, latest));
  if (!canAccept || !report.ready) {
    const extra = report.unlinkedChildren.length
      ? `；发现漏挂的开着子 issue：${report.unlinkedChildren.map(({ ref: childRef }) => childRef).join(', ')}`
      : '';
    throw new Error(`总 issue 未就绪，需等待子 issue 和关联 PR 关闭${extra}`);
  }

  if (result === '通过' && video) {
    if (input?.video?.repo !== report.root.repo) throw Error('视频归档仓不匹配');
    const final = finalVideo(input.video, videoGh);
    if (!final.close) return final;
    reply.archive = final.archive;
  }

  let repair;
  if (failed.length) {
    reply.failed = failed;
    const failures = report.verdicts.filter((verdict) => verdict.result === '不通过').length + (retry ? 0 : 1);
    if (failures >= 3) reply.action = '停下找用户';
    else {
      repair = [`总 issue 修复要求 ${report.root.ref} · 第 ${number} 次`,
        ...failed.map((row) => `- ${row.id}：${oneLine(row.problem)}；证据：${oneLine(row.evidence)}`)].join('\n');
      const action = report.lead?.lead_session ? '送修复要求' : '新建 lead';
      Object.assign(reply, { action, message: repair, lead: report.lead });
    }
  } else if (manual.length) {
    Object.assign(reply, { action: '等待用户手测', manual });
  } else if (postLaunch.length) {
    Object.assign(reply, { action: '等待上线后核', post_launch: postLaunch });
  }

  const write = writer(report.root.repo.split('/')[0]);
  if (!retry) {
    const correctionLines = verificationBundle?.correction
      ? [
          '',
          `更正记录（追加，不覆盖历史）：原第 ${verificationBundle.correction.supersedes_verdict ?? verificationBundle.correction.supersedes_record_id} 次；主体：${verificationBundle.correction.corrected_by}；时间：${verificationBundle.correction.corrected_at}；原因：${oneLine(verificationBundle.correction.reason)}；更正前：${oneLine(verificationBundle.correction.before)}；更正后：${oneLine(verificationBundle.correction.after)}`,
        ]
      : [];
    const markerLines = [
      ...scDecision.filter(row => row.expired_unverified).map(expiredMarker),
      ...(verificationBundle ? [formatVerdictVerificationMarker(verificationBundle)] : []),
      ...(verificationBundle?.correction ? [formatVerdictCorrectionMarker(verificationBundle.correction)] : []),
      `<!-- build-accept v1 ${report.revision} ${decision} -->`,
    ];
    const body = [
      `[BUILD] 总 issue 验收 · 第 ${number} 次：${result}`,
      ...rows.map(formatResultLine),
      ...runtime.filter(r => entries.get(r.pr.toLowerCase())?.first_run?.additional?.length)
        .map(r => `- ${r.pr}（${r.environment}）${r.status}`),
      ...(archive ? ['视频归档 tag=' + archive.tag + ' asset=' + archive.asset + ' SHA256=' + archive.sha256] : []),
      ...audit.map((row) => row.override
        ? formatAuditOverride({ pr: row.override_pr, reason: row.override_reason, evidence: row.override_evidence })
        : formatResultLine(row)),
      ...(repair ? ['', repair] : []),
      ...correctionLines,
      '',
      ...markerLines,
    ].join('\n');
    reply.comment_url = write('POST', `${path}/comments`, { body }).html_url;
  }
  const issue = readIssue(gh, report.root.repo, report.root.number);
  if (issue.body !== report.root.issue.body || issue.state !== report.root.issue.state) {
    throw new Error('验收评论已记录，总 issue 随后发生变更，请重新读取');
  }
  const checks = new Map(rows.map((row) => [row.id, row.result === '通过']));
  const body = markScs(issue.body, report.scope.heading, checks);
  const state = result === '通过' ? 'closed' : 'open';
  const stateChanged = state !== issue.state;
  if (body !== issue.body || stateChanged) {
    write('PATCH', path, {
      body,
      ...(stateChanged ? (state === 'closed' ? { state, state_reason: 'completed' } : { state }) : {}),
    });
  }
  if (result === '通过') finishLearning();
  const shouldCleanupLead = state === 'closed' || result === '待上线后核';
  return { ...reply, state, ...(shouldCleanupLead ? { lead_cleanup: leadCleanupOf(report.lead) } : {}) };
}

function manualSummary(latest) {
  const reply = {};
  const observations = [...latest.comment.body.matchAll(/^- (SC\d+) 通过：.*后台观察（仅异常通知）(.+)$/gm)]
    .map(([, id, observe]) => ({ id, observe }));
  if (observations.length) reply.background_observations = observations;
  if (/^- SC\d+ 通过：.*，图组 [a-f0-9]{64}(?=。|$)/m.test(latest.comment.body)) reply.visual_summary = true;
  return reply;
}

export function confirmManual(gh, ref, writer = appWriter, options = {}) {
  const report = snapshot(gh, ref);
  if (videoType(report.root.issue.body, report.root.repo)) throw Error('视频须通过 apply 核验成片和发布附件后关单');
  const latest = report.verdicts.at(-1);
  if (latest?.result !== '待人工手测') throw new Error('没有当前的待人工手测验收评论');
  if (!report.ready || latest.revision !== report.revision) throw new Error('验收依据已变化，需要重新验收后确认手测');
  const { postLaunch } = parseVerdictResults(latest.comment.body);
  if (postLaunch.size > 0) {
    throw new Error(`最新验收评论仍有上线后核项（${[...postLaunch].join('、')}），请改用 --apply 重新提交验收结果`);
  }
  const knowledge = finalKnowledge(gh, report, options.knowledgeFile);
  let learn;
  if (knowledge.some(row => row.record.facts?.length) && !findWaiveComment(report, latest) &&
      report.root.issue.state_reason !== 'not_planned') {
    if (options.manualInput?.closeout_schema !== 1) throw new Error('手测确认须用 --manual-evidence 回读原结果文件');
    // 重算原决定和已核原件，保留人工项的原始状态，不重新发评论。
    learn = apply(gh, ref, options.manualInput, writer, gh, {
      ...options, [manualReplay]: { id: latest.comment.id, revision: report.revision, createdAt: latest.comment.created_at },
    });
    if (typeof learn !== 'function') throw new Error('手测前的原件待核');
  }
  // 处理上一轮在写评论后中断的重试。待人工手测表示其它项均已通过。
  const reply = { root: report.root.ref, state: 'closed', lead_cleanup: leadCleanupOf(report.lead) };
  Object.assign(reply, manualSummary(latest));
  const checks = new Map(report.scope.items.map(({ id }) => [id, true]));
  const body = markScs(report.root.issue.body, report.scope.heading, checks);
  if (report.root.issue.state === 'closed') {
    if (
      report.standalone
      && report.root.issue.state_reason !== 'not_planned'
      && !findWaiveComment(report, latest)
      && body !== report.root.issue.body
    ) {
      const issue = readIssue(gh, report.root.repo, report.root.number);
      if (issue.body !== report.root.issue.body || issue.state !== report.root.issue.state) {
        throw new Error('验收评论已记录，总 issue 随后发生变更，请重新读取');
      }
      const write = writer(report.root.repo.split('/')[0]);
      write('PATCH', issuePath(report.root), { body });
    }
    if (learn) reply.learning = learn();
    return reply;
  }
  if (knowledge.length) {
    const issue = readIssue(gh, report.root.repo, report.root.number);
    if (issue.body !== report.root.issue.body || issue.state !== report.root.issue.state)
      throw new Error('手测确认期间任务已变化');
  }
  const write = writer(report.root.repo.split('/')[0]);
  write('PATCH', issuePath(report.root), { body, state: 'closed', state_reason: 'completed' });
  if (learn) reply.learning = learn();
  return reply;
}

function shanghaiDate(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new Error('--now 必须是合法时间');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function readAcceptanceCheckboxes(body, heading = null) {
  const raw = String(body ?? '');
  const visibleLines = raw
    .replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => comment.replace(/[^\r\n]/g, ' '))
    .split('\n');
  let section = '';
  let matchedHeading = null;
  let fence = null;
  const items = [];
  const seen = new Set();
  for (let i = 0; i < visibleLines.length; i += 1) {
    const visible = visibleLines[i].replace(/\r$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(visible);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (visible.startsWith('## ')) {
      section = visible.slice(3).trim();
      if (matchedHeading === null) {
        if (heading ? section === heading : /^(整体验收|验收标准)/.test(section)) {
          matchedHeading = section;
        }
      }
      continue;
    }
    if (matchedHeading === null || section !== matchedHeading) continue;
    const match = SC_CHECKBOX_CAPTURE.exec(visible);
    if (!match) continue;
    const checked = match[1].toLowerCase() === 'x';
    const id = match[2];
    if (seen.has(id)) throw new Error(`验收段中 ${id} 勾选项重复`);
    seen.add(id);
    const text = visible.replace(/^\s*[-*]\s*\[[ xX]\]\s*/, '').trim();
    items.push({ id, checked, text });
  }
  items.sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
  return { heading: matchedHeading, items };
}

export function parseVerdictResults(body, checkTimes = new Map()) {
  const lines = String(body ?? '').split(/\r?\n/);
  const passed = new Set();
  const manual = new Set();
  const postLaunch = new Set();
  const failed = new Set();
  const seen = new Set();
  let started = false;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('<!--')) break;
    if (!line) {
      if (started) break;
      continue;
    }
    const match = VERDICT_LINE_RE.exec(line);
    if (!match) {
      if (started) break;
      continue;
    }
    started = true;
    const [, id, status] = match;
    if (seen.has(id)) throw new Error(`BUILD 最新验收评论中 ${id} 重复`);
    seen.add(id);
    if (status === '通过') passed.add(id);
    else if (status === '人工手测') manual.add(id);
    else if (status === '上线后核') {
      postLaunch.add(id);
      const time = /^- SC\d+\s+上线后核（核对时间：([^；]+)；/.exec(line);
      if (time) checkTimes.set(id, time[1]);
    }
    else failed.add(id);
  }
  return { passed, manual, postLaunch, failed };
}

export function verifyWaiveCheckboxes(body, scope, verdictBody) {
  const { items: checkboxItems } = readAcceptanceCheckboxes(body, scope.heading);
  const checkboxMap = new Map(checkboxItems.map((item) => [item.id, item]));
  const { passed, manual, postLaunch, failed } = parseVerdictResults(verdictBody);
  if (failed.size > 0) {
    throw new Error(`核对失败：BUILD 最新验收仍有不通过项：${[...failed].join('、')}`);
  }
  if (postLaunch.size > 0) {
    throw new Error(`核对失败：BUILD 最新验收仍有上线后核项：${[...postLaunch].join('、')}`);
  }
  if (manual.size === 0) {
    throw new Error('核对失败：BUILD 最新验收评论中没有待人工手测项');
  }
  const scopeIds = new Set(scope.items.map((item) => item.id));
  const missingCheckboxes = scope.items.filter((item) => !checkboxMap.has(item.id)).map((item) => item.id);
  if (missingCheckboxes.length > 0) {
    throw new Error(`核对失败：总 issue 正文缺少勾选项：${missingCheckboxes.join('、')}`);
  }
  const extraCheckboxes = checkboxItems.filter((item) => !scopeIds.has(item.id)).map((item) => item.id);
  if (extraCheckboxes.length > 0) {
    throw new Error(`核对失败：总 issue 正文包含未解析的勾选项：${extraCheckboxes.join('、')}`);
  }
  const missingInVerdict = scope.items
    .filter((item) => !passed.has(item.id) && !manual.has(item.id))
    .map((item) => item.id);
  if (missingInVerdict.length > 0) {
    throw new Error(`核对失败：BUILD 最新验收评论缺少验收项：${missingInVerdict.join('、')}`);
  }
  const extraInVerdict = [...passed, ...manual].filter((id) => !scopeIds.has(id));
  if (extraInVerdict.length > 0) {
    throw new Error(`核对失败：BUILD 最新验收评论包含总 issue 中不存在的验收项：${extraInVerdict.join('、')}`);
  }
  const badChecked = checkboxItems
    .filter((item) => item.checked && !passed.has(item.id))
    .map((item) => item.id);
  if (badChecked.length > 0) {
    throw new Error(`核对失败：已勾的验收项不在 BUILD 最新验收的通过列表里：${badChecked.join('、')}`);
  }
  const badUnchecked = checkboxItems
    .filter((item) => !item.checked && !manual.has(item.id))
    .map((item) => item.id);
  if (badUnchecked.length > 0) {
    throw new Error(`核对失败：未勾的验收项不在 BUILD 最新验收的待手测列表里：${badUnchecked.join('、')}`);
  }
  const passedItems = scope.items
    .filter((item) => passed.has(item.id))
    .map((item) => ({ id: item.id, text: checkboxMap.get(item.id).text }));
  const manualItems = scope.items
    .filter((item) => manual.has(item.id))
    .map((item) => ({ id: item.id, text: checkboxMap.get(item.id).text }));
  return { passedItems, manualItems };
}

export function formatWaiveComment({
  verdictNumber,
  verdictUrl,
  verdictCommentId = null,
  passedItems,
  manualItems,
  decision = DEFAULT_WAIVE_DECISION,
  now = new Date(),
}) {
  const date = shanghaiDate(now);
  const decisionText = oneLine(String(decision ?? '').trim() || DEFAULT_WAIVE_DECISION);
  const lines = [
    `免测关闭（${date} 用户决定）`,
    '',
    `- BUILD 最新验收评论：[第 ${verdictNumber} 次验收评论](${verdictUrl})`,
    `- 用户决定：${decisionText}`,
    '',
    '未验证项（保持不打勾）：',
    ...manualItems.map((item) => `- ${item.text}`),
    '',
    '已验证项（已打勾）：',
    ...(passedItems.length ? passedItems.map((item) => `- ${item.text}`) : ['- 无']),
    '',
    '关单性质：豁免关单（非实测，未验证项不改写为实测通过）',
  ];
  if (verdictCommentId !== null && verdictCommentId !== undefined) {
    lines.push('', `<!-- build-accept:waive v1 ${verdictCommentId} -->`);
  }
  return lines.join('\n');
}

export function waiveManual(gh, ref, { writer = appWriter, knowledgeFile, decision, now = new Date() } = {}) {
  const report = snapshot(gh, ref);
  if (videoType(report.root.issue.body, report.root.repo)) throw Error('视频须通过 apply 核验成片和发布附件后关单');
  const latest = report.verdicts.at(-1);
  if (latest?.result !== '待人工手测') throw new Error('没有当前的待人工手测验收评论');
  if (!report.ready || latest.revision !== report.revision) throw new Error('验收依据已变化，需要重新验收后免测关闭');
  if (!latest.comment?.html_url) throw new Error('BUILD 最新验收评论缺少链接');

  finalKnowledge(gh, report, knowledgeFile);
  const { passedItems, manualItems } = verifyWaiveCheckboxes(
    report.root.issue.body,
    report.scope,
    latest.comment.body,
  );

  const existingWaive = findWaiveComment(report, latest);

  if (report.root.issue.state === 'closed') {
    if (existingWaive) {
      return {
        root: report.root.ref,
        state: 'closed',
        comment_url: existingWaive.html_url,
        verdict_url: latest.comment.html_url,
        ...manualSummary(latest),
        waived: manualItems,
        passed: passedItems,
        lead_cleanup: leadCleanupOf(report.lead),
      };
    }
    throw new Error('总 issue 已关闭，无法免测关闭');
  }

  const write = writer(report.root.repo.split('/')[0]);
  const path = issuePath(report.root);
  let commentUrl = existingWaive?.html_url ?? null;
  if (!commentUrl) {
    const commentBody = formatWaiveComment({
      verdictNumber: latest.number,
      verdictUrl: latest.comment.html_url,
      verdictCommentId: latest.comment.id,
      passedItems,
      manualItems,
      decision,
      now,
    });
    commentUrl = write('POST', `${path}/comments`, { body: commentBody }).html_url;
  }

  const issue = readIssue(gh, report.root.repo, report.root.number);
  if (issue.body !== report.root.issue.body || issue.state !== 'open') {
    throw new Error('免测关闭评论已记录，总 issue 随后发生变更，请重新读取');
  }
  write('PATCH', path, { state: 'closed', state_reason: 'completed' });
  return {
    root: report.root.ref,
    state: 'closed',
    comment_url: commentUrl,
    verdict_url: latest.comment.html_url,
    ...manualSummary(latest),
    waived: manualItems,
    passed: passedItems,
    lead_cleanup: leadCleanupOf(report.lead),
  };
}

function readCheckRuns(gh, repo, head, query = '') {
  const runs = [];
  let totalCount = null;
  const suffix = query ? `${query}&` : '';
  for (let page = 1; page <= 10; page += 1) {
    const res = gh(['api', `repos/${repo}/commits/${head}/check-runs?${suffix}per_page=100&page=${page}`]);
    if (!res || !Array.isArray(res.check_runs) || !Number.isInteger(res.total_count)) {
      return { runs: [], total_count: null, complete: false };
    }
    totalCount = res.total_count;
    runs.push(...res.check_runs);
    if (res.check_runs.length < 100 || runs.length >= totalCount) break;
  }
  return { runs, total_count: totalCount, complete: Number.isInteger(totalCount) && runs.length === totalCount };
}

function readLocalReviewRuns(gh, repo, head) {
  return readCheckRuns(gh, repo, head, `check_name=${LOCAL_REVIEW_NAME}&filter=all`);
}

function preMergeScope(repo, number, pr, charter = null) {
  const name = String(repo ?? '').toLowerCase();
  const fromBuild = Boolean(charter?.acceptor_session || charter?.mode === 'direct');
  const direct = charter?.mode === 'direct';
  if (fromBuild) {
    return { eligible: false, kind: direct ? 'direct_self_check' : 'lead_review', reason: 'BUILD 只验最终交付' };
  }
  if (MIVO_REPOS.has(name)) {
    if (isMivoAutoQueued({ repo, number, base: pr.base?.ref, body: pr.body, author: pr.user?.login })) {
      return { eligible: false, kind: 'mivo_auto', reason: 'Mivo PR 已满足合并伙伴自动接单条件，不走 BUILD 合并前验收' };
    }
    return { eligible: true, kind: name === MIVO_NEW_REPO ? 'mivo_manual' : 'mivo_no_order', reason: null };
  }
  if (isBuildPreMergeNonMivoRepo(name)) {
    return { eligible: true, kind: 'xindong_non_mivo', reason: null };
  }
  if (mergeRoute(name) === 'self') {
    return { eligible: false, kind: 'praisezhu_charter', reason: 'PraiseZhu 仓 PR 走运行章程自动合并，不走 BUILD 合并前验收' };
  }
  if (BUILD_PREMERGE_EXCLUDED_REPOS.has(name)) {
    return { eligible: false, kind: 'excluded', reason: '仓在排除名单里，须等用户说「合并」' };
  }
  return { eligible: false, kind: 'other_owner', reason: '非 xindong 组织仓不在 BUILD 合并前验收范围内，须等用户说「合并」' };
}

function inspectLocalReview(gh, repo, prNumber, head, checkRuns) {
  let latest = null;
  for (const run of checkRuns) {
    if (run?.app?.id !== PRAISEWATCH_APP_ID || run.name !== LOCAL_REVIEW_NAME || run.head_sha !== head) continue;
    if (!Number.isSafeInteger(run.id) || run.id <= 0) {
      return {
        id: null,
        tier: null,
        status: run.status ?? null,
        conclusion: run.conclusion ?? null,
        stale: true,
        reason: 'PraiseWatch 检查编号无效',
        summary: '',
        url: null,
      };
    }
    if (!latest || run.id > latest.id) latest = run;
  }
  if (!latest) return null;
  const tier = TIER_EXT_RE.exec(String(latest.external_id ?? ''))?.[1] ?? null;
  let stale = false;
  let reason = null;
  if (!tier) {
    stale = true;
    reason = `无法识别档位（external_id=${String(latest.external_id ?? '')}）`;
  } else if (tier !== 'full') {
    const checkTime = Date.parse(latest.started_at ?? latest.completed_at);
    if (!Number.isFinite(checkTime)) {
      stale = true;
      reason = '无法核对检查时间';
    } else {
      try {
        const events = readComments(gh, `repos/${repo}/issues/${prNumber}/events`);
        let uncertainTime = false;
        for (const entry of events) {
          if (typeof entry?.event !== 'string') {
            stale = true;
            reason = '无法完整读取档位标签事件';
            break;
          }
          if (entry.event !== 'labeled' && entry.event !== 'unlabeled') continue;
          if (typeof entry.label?.name !== 'string') {
            stale = true;
            reason = '无法完整读取档位标签事件';
            break;
          }
          if (!TIER_LABELS.has(entry.label.name)) continue;
          const eventTime = Date.parse(entry.created_at);
          if (eventTime > checkTime) {
            stale = true;
            reason = '档位标签在检查之后有变化';
            break;
          }
          if (!Number.isFinite(eventTime) || eventTime === checkTime) uncertainTime = true;
        }
        if (!stale && uncertainTime) {
          stale = true;
          reason = '无法核对档位标签与检查的先后顺序';
        }
      } catch {
        stale = true;
        reason = '无法完整读取档位标签事件';
      }
    }
  }
  return {
    id: latest.id,
    tier,
    status: latest.status ?? null,
    conclusion: latest.conclusion ?? null,
    stale,
    reason,
    summary: latest.output?.summary ?? '',
    url: latest.html_url ?? null,
  };
}

function childScInfo(body, ref) {
  try {
    const sections = splitSections(body);
    const section = sections.find(({ heading }) => /^(验收标准|整体验收)/.test(heading));
    if (!section) return { items: [], error: '子 issue 缺少验收标准段' };
    const checkedIds = new Set();
    for (const line of section.lines) {
      const m = /^\s*[-*]\s*\[([ xX])\]\s*(?:\*\*)?(SC\d+)\b/.exec(line);
      if (m && m[1].toLowerCase() === 'x') checkedIds.add(m[2]);
    }
    const { sc, manual } = toScList(section.lines.join('\n'), ref);
    const items = [...sc, ...manual]
      .map(({ id, text }) => {
        const layer = /验证[：:]\s*([A-Za-z][A-Za-z0-9-]*)/.exec(text)?.[1] ?? null;
        return {
          id,
          text,
          checked: checkedIds.has(id),
          layer,
          manual: layer ? isManualLayer(layer) : false,
          allow_auto_evidence: layer ? allowsAutoEvidence(layer, text) : false,
        };
      })
      .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
    return { items, error: null };
  } catch (error) {
    if (error instanceof PlanError) return { items: [], error: error.message };
    throw error;
  }
}

export function inspectPr(gh, rootRef, prRef) {
  const parsedRoot = parseIssueRef(rootRef);
  const parsedPr = parseIssueRef(prRef);
  if (!Number.isSafeInteger(parsedRoot.number) || parsedRoot.number < 1) throw new Error('总 issue 号必须是正整数');
  if (!Number.isSafeInteger(parsedPr.number) || parsedPr.number < 1) throw new Error('PR 号必须是正整数');

  const { root, children } = readRoot(gh, parsedRoot.ref);
  if (root.issue.pull_request) throw new Error(`${parsedRoot.ref} 不是 issue`);
  const isParentRoot = /^\[总\]/.test(root.issue.title ?? '') || children.length > 0;
  const rootComments = readComments(gh, `${issuePath(root)}/comments`);
  const charter = selectCharter(rootComments, TRUSTED_AUTHORS, { resolveRemote: true });

  const pr = gh(['api', `repos/${parsedPr.repo}/pulls/${parsedPr.number}`]);
  const head = SHA_RE.test(String(pr?.head?.sha ?? '')) ? pr.head.sha : null;
  const cleanPrBody = String(pr?.body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const taskMatch = TASK.exec(cleanPrBody)?.[1] ?? null;
  let declaredTaskRef = null;
  if (taskMatch) {
    try {
      declaredTaskRef = parseIssueRef(taskMatch.startsWith('#') ? `${parsedPr.repo}${taskMatch}` : taskMatch).ref;
    } catch {
      declaredTaskRef = null;
    }
  }
  const taskSources = isParentRoot
    ? children
    : [{ repo: root.repo, issue: { ...root.issue, number: root.issue.number ?? parsedRoot.number } }];
  const matchedChild = declaredTaskRef
    ? taskSources.find(({ repo, issue }) => `${repo}#${issue.number}`.toLowerCase() === declaredTaskRef.toLowerCase()) ?? null
    : null;
  const childRef = matchedChild ? `${matchedChild.repo}#${matchedChild.issue.number}` : null;

  let latestVerdict = null;
  let selfCheck = null;
  let matchesCurrentHead = false;
  let mergeBlockers = [];
  let childDetail = null;
  if (matchedChild && childRef) {
    const childComments = childRef.toLowerCase() === root.ref.toLowerCase()
      ? rootComments
      : readComments(gh, `repos/${matchedChild.repo}/issues/${matchedChild.issue.number}/comments`);
    const remoteDeviceAlias = charterRemoteDeviceAlias(rootComments, charter);
    const childEvents = selectChildEvents(
      childComments,
      childRef,
      TRUSTED_AUTHORS,
      { resolveRemote: true, ...(remoteDeviceAlias ? { remoteDeviceAlias } : {}) },
    );
    const direct = charter?.mode === 'direct';
    latestVerdict = childEvents.filter((event) => event.type === 'verdict_pass' || event.type === 'verdict_revise').at(-1) ?? null;
    if (direct) {
      const latestSelfCheck = childEvents.filter((event) => event.type === 'prereview' && event.head).at(-1) ?? null;
      selfCheck = latestSelfCheck && /(?:审查\s*[:：]?\s*(?:通过|放行)|review\s*:?\s*(?:pass|passed|success))/i.test(String(latestSelfCheck.note ?? ''))
        && /e2e\s*[:：]?\s*(?:通过|pass(?:ed)?|success)/i.test(String(latestSelfCheck.note ?? ''))
        && !/(?:审查|review)[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)|e2e[^；;。\n]*(?:不通过|未通过|失败|fail(?:ed)?)/i.test(String(latestSelfCheck.note ?? ''))
        ? latestSelfCheck : null;
    }
    matchesCurrentHead = direct
      ? Boolean(selfCheck?.head && head && selfCheck.head === head && selfCheck.pr === parsedPr.number
        && matchedChild.repo.toLowerCase() === parsedPr.repo.toLowerCase())
      : Boolean(
        latestVerdict?.type === 'verdict_pass'
        && latestVerdict.pr === parsedPr.number
        && head
        && latestVerdict.head === head
        && matchedChild.repo.toLowerCase() === parsedPr.repo.toLowerCase(),
      );
    try {
      mergeBlockers = mergeDependencyBlockers({
        gh,
        repo: parsedPr.repo,
        number: parsedPr.number,
        body: pr?.body ?? '',
        taskRef: childRef,
        taskBody: matchedChild.issue.body ?? '',
      });
    } catch (error) {
      mergeBlockers = [`无法核对合并依赖：${error.message}`];
    }
    const scInfo = childScInfo(matchedChild.issue.body ?? '', childRef);
    const childUiMockup = readUiMockupSummary(gh, matchedChild.repo, matchedChild.issue, childComments);
    childDetail = {
      ref: childRef,
      state: matchedChild.issue.state,
      title: matchedChild.issue.title ?? '',
      url: matchedChild.issue.html_url ?? null,
      sc: scInfo.items,
      ...(childUiMockup ? { ui_mockup: childUiMockup } : {}),
      ...(scInfo.error ? { sc_error: scInfo.error } : {}),
    };
  }

  let checkRuns = { runs: [], total_count: 0, complete: false };
  let localReviewRuns = { runs: [], total_count: 0, complete: false };
  let commitStatus = { state: null, total_count: 0, statuses: [] };
  let localReview = null;
  let allCompleted = false;
  let allGreen = false;
  if (head) {
    checkRuns = readCheckRuns(gh, parsedPr.repo, head);
    localReviewRuns = readLocalReviewRuns(gh, parsedPr.repo, head);
    commitStatus = gh(['api', `repos/${parsedPr.repo}/commits/${head}/status`]) ?? { state: null, total_count: 0, statuses: [] };
    localReview = localReviewRuns.complete
      ? inspectLocalReview(gh, parsedPr.repo, parsedPr.number, head, localReviewRuns.runs)
      : {
          id: null,
          tier: null,
          status: null,
          conclusion: null,
          stale: true,
          reason: '无法完整读取 local-review 检查列表',
          summary: '',
          url: null,
        };
    const statusTotal = Number.isInteger(commitStatus.total_count) ? commitStatus.total_count : -1;
    const localReviewCompleted = localReviewRuns.complete && (!localReview || localReview.status === 'completed');
    const localReviewGreen = localReviewRuns.complete && (
      !localReview || (
        localReview.status === 'completed'
        && localReview.conclusion === 'success'
        && Boolean(localReview.tier)
        && !localReview.stale
      )
    );
    allCompleted = checkRuns.complete
      && localReviewCompleted
      && statusTotal >= 0
      && checkRuns.runs.every((run) => run.status === 'completed')
      && (statusTotal === 0 || commitStatus.state !== 'pending');
    const runsGreen = checkRuns.complete && checkRuns.runs.every((run) => {
      if (run.status !== 'completed') return false;
      if (run.app?.id === PRAISEWATCH_APP_ID && run.name === LOCAL_REVIEW_NAME && run.head_sha === head) {
        return TIER_EXT_RE.test(String(run.external_id ?? '')) && run.conclusion === 'success';
      }
      return ['success', 'skipped', 'neutral'].includes(run.conclusion);
    });
    const statusGreen = statusTotal === 0
      ? checkRuns.runs.length > 0
      : statusTotal > 0 && commitStatus.state === 'success';
    allGreen = runsGreen && statusGreen && localReviewGreen;
  }

  const labels = (pr?.labels ?? []).map((item) => item?.name).filter(Boolean);
  const approval = parsedPr.repo.toLowerCase() === MIVO_NEW_REPO
    ? readNewMivoMergeReady(gh, parsedPr.repo, parsedPr.number, pr ?? {}) : null;
  const scope = preMergeScope(parsedPr.repo, parsedPr.number, pr ?? {}, charter);
  return {
    root: root.ref,
    charter: {
      present: Boolean(charter),
      mode: charter?.mode ?? 'lead',
      from_build: Boolean(charter?.acceptor_session || charter?.mode === 'direct'),
      lead_session: charter?.lead_session ?? null,
      acceptor_session: charter?.acceptor_session ?? null,
      user_words: charter?.user_words ?? null,
    },
    premerge_scope: scope,
    belongs_to_root: Boolean(matchedChild),
    declared_task: declaredTaskRef,
    child: childDetail,
    pr: {
      ref: parsedPr.ref,
      url: pr?.html_url ?? null,
      state: pr?.state ?? null,
      draft: pr?.draft === true,
      merged: Boolean(pr?.merged_at),
      author: pr?.user?.login ?? null,
      base: pr?.base?.ref ?? null,
      head,
      mergeable: pr?.mergeable ?? null,
      mergeable_state: pr?.mergeable_state ?? null,
      labels,
      has_merge_ready_label: approval ? Boolean(approval.at) : labels.includes(mergeReadyLabelForRepo(parsedPr.repo)),
      ...(approval?.reason ? { merge_ready_label_reason: approval.reason } : {}),
      has_valid_merge_order: hasValidMergeOrder(pr?.body ?? '', parsedPr.repo, parsedPr.number),
      body: pr?.body ?? '',
    },
    lead_verdict: {
      type: (charter?.mode === 'direct' ? selfCheck : latestVerdict)?.type ?? null,
      pr: (charter?.mode === 'direct' ? selfCheck : latestVerdict)?.pr ?? null,
      head: (charter?.mode === 'direct' ? selfCheck : latestVerdict)?.head ?? null,
      at: (charter?.mode === 'direct' ? selfCheck : latestVerdict)?.at ?? null,
      note: (charter?.mode === 'direct' ? selfCheck : latestVerdict)?.note ?? null,
      url: (charter?.mode === 'direct' ? selfCheck : latestVerdict)?.url ?? null,
      matches_current_head: matchesCurrentHead,
    },
    self_check: {
      present: Boolean(selfCheck),
      head: selfCheck?.head ?? null,
      pr: selfCheck?.pr ?? null,
      at: selfCheck?.at ?? null,
      note: selfCheck?.note ?? null,
    },
    checks: {
      all_completed: allCompleted,
      all_green: allGreen,
      complete: checkRuns.complete,
      check_runs: checkRuns.runs.map((run) => ({
        name: run.name,
        status: run.status,
        conclusion: run.conclusion ?? null,
        app_id: run.app?.id ?? null,
        external_id: run.external_id ?? null,
        html_url: run.html_url ?? null,
      })),
      statuses: {
        state: commitStatus.state ?? null,
        total_count: Number.isInteger(commitStatus.total_count) ? commitStatus.total_count : 0,
        items: (commitStatus.statuses ?? []).map((item) => ({
          context: item.context,
          state: item.state,
          target_url: item.target_url ?? null,
        })),
      },
    },
    local_review: localReview,
    merge_blockers: mergeBlockers,
  };
}

export const DRAFT_PENDING_RESULT = '待判';
const RERUN_LAYERS = new Set(['unit', 'contract']);
const TEST_POINT_PARENS_RE = /[（(]\s*测试点[：:]\s*([^）)]+?)\s*[）)]/;
const TEST_POINT_FALLBACK_RE = /测试点[：:]\s*([^\n）)]+)/;
const TEST_MJS_PATH_RE = /[A-Za-z0-9_./-]+\.test\.mjs\b/g;

function shortSha(sha) {
  return typeof sha === 'string' && sha.trim() ? sha.trim().slice(0, 8) : '未知';
}

function splitMarkdownTableRow(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('|')) return null;
  const cells = [];
  let cur = '';
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) cells.push(cur.trim());
  return cells;
}

export function parseHandoffScEvidence(body) {
  const out = new Map();
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const section = splitSections(text).find((s) => s.heading.trim() === '整体验收项');
  if (!section) return out;
  const lines = section.lines;
  let headerSeen = false;
  let separatorSeen = false;
  for (const line of lines) {
    const cells = splitMarkdownTableRow(line);
    if (!cells || cells.length < 3) continue;
    const first = cells[0].replace(/[*`]/g, '').trim();
    if (!headerSeen) {
      if (first.toUpperCase() === 'SC') headerSeen = true;
      continue;
    }
    if (!separatorSeen) {
      if (cells.every((c) => /^:?-+:?$/.test(c))) {
        separatorSeen = true;
        continue;
      }
    }
    if (!/^SC\d+$/i.test(first)) continue;
    const scId = first.toUpperCase();
    const evidence = cells[2].trim();
    if (evidence) out.set(scId, evidence);
  }
  return out;
}

function collectFactsMergedPrs(facts) {
  const seen = new Set();
  const prs = [];
  const add = (pr) => {
    if (!pr?.ref || pr.merged === false) return;
    const key = String(pr.ref).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    prs.push(pr);
  };
  for (const pr of facts?.prs ?? []) {
    if (pr?.merged) add(pr);
  }
  for (const child of facts?.children ?? []) {
    for (const pr of child?.prs ?? []) {
      if (pr?.merged) add(pr);
    }
  }
  if (!prs.length && Array.isArray(facts?.merged_pr_audit)) {
    for (const entry of facts.merged_pr_audit) {
      if (entry?.pr) add({ ref: entry.pr, head: entry.head ?? null, mergeCommit: null, merged: true });
    }
  }
  return prs;
}

function selectPrsForSc(item, leadEvidence, mergedPrs, facts) {
  if (mergedPrs.length <= 1) return mergedPrs;
  const haystack = `${item?.text ?? ''}\n${leadEvidence ?? ''}`;
  let rootParsed = null;
  try { rootParsed = parseIssueRef(facts?.root ?? ''); } catch { rootParsed = null; }
  const rootNumber = rootParsed?.number ?? null;
  const rootRepoLower = rootParsed?.repo?.toLowerCase() ?? null;
  const matchedKeys = new Set();

  for (const pr of mergedPrs) {
    const refLower = pr.ref.toLowerCase();
    let parsed;
    try { parsed = parseIssueRef(pr.ref); } catch { continue; }
    const num = parsed.number;
    const sameRepo = rootRepoLower && parsed.repo.toLowerCase() === rootRepoLower;
    const escapedRepo = parsed.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const patterns = [
      new RegExp(`(?<![A-Za-z0-9_/-])${escapedRepo}#${num}(?!\\d)`, 'i'),
      new RegExp(`github\\.com/${escapedRepo}/pull/${num}(?!\\d)`, 'i'),
    ];
    if (sameRepo && num !== rootNumber) {
      patterns.push(new RegExp(`(?<![A-Za-z0-9_/-])#${num}(?!\\d)`));
    }
    if (patterns.some((re) => re.test(haystack))) {
      matchedKeys.add(refLower);
    }
  }

  for (const child of facts?.children ?? []) {
    if (!child?.ref) continue;
    let parsed;
    try { parsed = parseIssueRef(child.ref); } catch { continue; }
    const num = parsed.number;
    const sameRepo = rootRepoLower && parsed.repo.toLowerCase() === rootRepoLower;
    const escapedRepo = parsed.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const childMatch = new RegExp(`(?<![A-Za-z0-9_/-])${escapedRepo}#${num}(?!\\d)`, 'i').test(haystack)
      || new RegExp(`github\\.com/${escapedRepo}/issues/${num}(?!\\d)`, 'i').test(haystack)
      || (sameRepo && num !== rootNumber && new RegExp(`(?<![A-Za-z0-9_/-])#${num}(?!\\d)`).test(haystack));
    if (childMatch) {
      for (const pr of child.prs ?? []) {
        if (pr?.merged && pr?.ref) matchedKeys.add(pr.ref.toLowerCase());
      }
    }
  }

  if (!matchedKeys.size) return mergedPrs;
  return mergedPrs.filter((pr) => matchedKeys.has(pr.ref.toLowerCase()));
}

function extractAutoEvidenceSource(item, selectedPrs, facts, latestHandoff) {
  const parts = [];
  const scMatch = /证据[：:]\s*自动\s*[（(]([^）)]+)[）)]/.exec(String(item?.text ?? ''));
  if (scMatch?.[1]?.trim()) parts.push(oneLine(scMatch[1]));
  const closeoutPrs = facts?.closeout?.closeout?.prs ?? {};
  const prMap = new Map(Object.entries(closeoutPrs).map(([k, v]) => [k.toLowerCase(), v]));
  for (const pr of selectedPrs) {
    const src = prMap.get(String(pr?.ref ?? '').toLowerCase())?.first_run?.source;
    if (typeof src === 'string' && src.trim()) {
      const normalized = oneLine(src);
      if (!parts.includes(normalized)) parts.push(normalized);
    }
  }
  if (!parts.length && typeof latestHandoff?.url === 'string' && latestHandoff.url.trim()) {
    parts.push(latestHandoff.url.trim());
  }
  return parts.join('；') || '交接自动化证据';
}

function formatPrAuditSegment(pr, auditEntry) {
  const ref = pr?.ref ?? auditEntry?.pr ?? '未知 PR';
  const sha = shortSha(pr?.head ?? auditEntry?.head);
  const header = `${ref} 合并 head ${sha}`;
  if (!auditEntry) return `${header}：无审查结论`;
  const status = auditEntry.ok ? '审查通过' : '审查未通过';
  const detail = typeof auditEntry.detail === 'string' && auditEntry.detail.trim()
    ? `（${oneLine(auditEntry.detail)}）`
    : '';
  return `${header}：${status}${detail}`;
}

export function extractTestPointFiles(text) {
  const raw = String(text ?? '');
  const match = TEST_POINT_PARENS_RE.exec(raw) ?? TEST_POINT_FALLBACK_RE.exec(raw);
  if (!match) return [];
  const clause = match[1].replace(/`/g, '');
  const found = clause.match(TEST_MJS_PATH_RE) ?? [];
  const seen = new Set();
  const out = [];
  for (const token of found) {
    if (token.startsWith('/') || token.includes('..') || /^[A-Za-z]:/.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function parseNodeTestCounts(output) {
  const text = String(output ?? '');
  const lastMatch = (re) => {
    let last = null;
    for (const m of text.matchAll(re)) last = Number(m[1]);
    return last;
  };
  const pass = lastMatch(/^[#ℹ]\s+pass\s+(\d+)\s*$/gm);
  const fail = lastMatch(/^[#ℹ]\s+fail\s+(\d+)\s*$/gm);
  const skip = lastMatch(/^[#ℹ]\s+skipped\s+(\d+)\s*$/gm);
  return {
    pass: pass ?? 0,
    fail: fail ?? 0,
    skip: skip ?? 0,
    parsed: pass !== null || fail !== null || skip !== null,
  };
}

function repoFromRemoteUrl(remoteUrl) {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/i.exec(String(remoteUrl ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

function resolveLocalRepoDir(repo, { repoDir = null, resolveDirs = resolveRepoDirs, exec = spawnSync, cwd = process.cwd() } = {}) {
  if (repoDir) return repoDir;
  const key = String(repo ?? '').toLowerCase();
  try {
    const dir = resolveDirs([repo]).get(key)?.dir;
    if (dir && existsSync(dir)) return dir;
  } catch { /* fall through to cwd check */ }
  try {
    const top = exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5_000 });
    if (top.status === 0 && top.stdout?.trim()) {
      const topDir = top.stdout.trim();
      const remote = exec('git', ['-C', topDir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 5_000 });
      if (remote.status === 0 && repoFromRemoteUrl(remote.stdout) === key) {
        return topDir;
      }
    }
  } catch { /* ignore */ }
  return null;
}

function isCommitAncestorOfHead(repoDir, sha, exec = spawnSync) {
  if (!repoDir || !SHA_RE.test(String(sha ?? ''))) return false;
  const res = exec('git', ['-C', repoDir, 'merge-base', '--is-ancestor', sha, 'HEAD'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  return res?.status === 0;
}

function isExistingRepoFile(repoDir, relFile) {
  if (!repoDir || !relFile) return false;
  const root = resolve(repoDir);
  const full = resolve(root, relFile);
  if (full !== root && !full.startsWith(root + sep)) return false;
  try {
    return statSync(full).isFile();
  } catch {
    return false;
  }
}

function runNodeTestFile(repoDir, relFile, exec = spawnSync) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = exec(process.execPath, ['--test', '--test-reporter=tap', relFile], {
    cwd: repoDir,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const combined = `${res?.stdout ?? ''}\n${res?.stderr ?? ''}`;
  const counts = parseNodeTestCounts(combined);
  const exitCode = typeof res?.status === 'number' ? res.status : 1;
  return {
    file: relFile,
    pass: counts.pass,
    fail: exitCode !== 0 && !counts.parsed ? Math.max(counts.fail, 1) : counts.fail,
    skip: counts.skip,
    exitCode,
  };
}

export function buildDraft(facts, {
  rerun = false,
  repoDir = null,
  resolveDirs = resolveRepoDirs,
  exec = spawnSync,
  isAncestor = null,
  runTest = null,
  cwd = process.cwd(),
} = {}) {
  const latestHandoff = Array.isArray(facts?.handoffs) ? facts.handoffs.at(-1) : null;
  const leadEvidenceMap = parseHandoffScEvidence(latestHandoff?.body);
  const mergedPrs = collectFactsMergedPrs(facts);
  const auditByPr = new Map(
    (Array.isArray(facts?.merged_pr_audit) ? facts.merged_pr_audit : [])
      .filter((entry) => entry?.pr)
      .map((entry) => [entry.pr.toLowerCase(), entry]),
  );

  const repoDirCache = new Map();
  const getRepoDir = (repo) => {
    const key = String(repo ?? '').toLowerCase();
    if (!repoDirCache.has(key)) {
      repoDirCache.set(key, resolveLocalRepoDir(repo, { repoDir, resolveDirs, exec, cwd }));
    }
    return repoDirCache.get(key);
  };
  const ancestorCache = new Map();
  const checkAncestor = (dir, sha) => {
    const key = `${dir ?? ''}\0${sha ?? ''}`;
    if (!ancestorCache.has(key)) {
      const ok = isAncestor
        ? Boolean(isAncestor(dir, sha))
        : isCommitAncestorOfHead(dir, sha, exec);
      ancestorCache.set(key, ok);
    }
    return ancestorCache.get(key);
  };
  const testRunCache = new Map();
  const executeTest = (dir, relFile) => {
    const key = `${dir}\0${relFile}`;
    if (!testRunCache.has(key)) {
      const result = runTest
        ? runTest(dir, relFile)
        : runNodeTestFile(dir, relFile, exec);
      testRunCache.set(key, result);
    }
    return testRunCache.get(key);
  };

  const sc = (Array.isArray(facts?.sc) ? facts.sc : []).map((item) => {
    const leadEvidence = leadEvidenceMap.get(String(item.id ?? '').toUpperCase()) ?? null;
    const selectedPrs = selectPrsForSc(item, leadEvidence, mergedPrs, facts);
    const prSegments = selectedPrs.length
      ? selectedPrs.map((pr) => formatPrAuditSegment(pr, auditByPr.get(pr.ref.toLowerCase())))
      : ['无已合并 PR'];
    const leadSegment = leadEvidence ? `lead 证据：${oneLine(leadEvidence)}` : '交接未列';
    const segments = [...prSegments, leadSegment];

    if (rerun && RERUN_LAYERS.has(item.layer)) {
      if (!selectedPrs.length) {
        segments.push('未复跑：本机未同步到 未知');
      } else {
        const missingShas = [];
        const syncedRepoDirs = [];
        for (const pr of selectedPrs) {
          let prRepo = null;
          try { prRepo = parseIssueRef(pr.ref).repo; } catch { prRepo = null; }
          const dir = prRepo ? getRepoDir(prRepo) : repoDir;
          const commitSha = pr.mergeCommit ?? null;
          if (!commitSha || !checkAncestor(dir, commitSha)) {
            missingShas.push(shortSha(commitSha ?? pr.head));
          } else if (dir && !syncedRepoDirs.includes(dir)) {
            syncedRepoDirs.push(dir);
          }
        }
        if (missingShas.length) {
          segments.push(`未复跑：本机未同步到 ${missingShas.join('、')}`);
        } else {
          const candidates = extractTestPointFiles(item.text);
          const runnable = [];
          for (const relFile of candidates) {
            const targetDir = syncedRepoDirs.find((dir) => isExistingRepoFile(dir, relFile));
            if (targetDir) runnable.push({ dir: targetDir, file: relFile });
          }
          if (!runnable.length) {
            segments.push('未复跑：测试点不是文件');
          } else {
            for (const { dir, file } of runnable) {
              const r = executeTest(dir, file);
              segments.push(`复跑 ${file}：pass ${r.pass}、fail ${r.fail}、skip ${r.skip}，exit ${r.exitCode}`);
            }
          }
        }
      }
    }

    const autoDevice = DEVICE_LAYERS.has(item.layer) && item.allow_auto_evidence === true;
    return {
      id: item.id,
      result: DRAFT_PENDING_RESULT,
      ...(autoDevice ? {
        evidence_kind: 'auto',
        evidence_source: extractAutoEvidenceSource(item, selectedPrs, facts, latestHandoff),
      } : {}),
      evidence: segments.join('；'),
    };
  });

  const rawCloseout = facts?.closeout?.closeout;
  return {
    revision: facts?.revision ?? null,
    closeout_schema: 1,
    closeout: rawCloseout !== undefined ? structuredClone(rawCloseout) : null,
    sc,
  };
}

export function writeDraftFile(draftPath, draft) {
  const target = resolve(draftPath);
  if (existsSync(target)) {
    throw new Error(`目标文件已存在，拒绝覆盖：${draftPath}`);
  }
  mkdirSync(dirname(target), { recursive: true });
  try {
    writeFileSync(target, `${JSON.stringify(draft, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error(`目标文件已存在，拒绝覆盖：${draftPath}`, { cause: error });
    }
    throw error;
  }
  return target;
}

export function draftAccept(gh, ref, draftPath, options = {}) {
  const target = resolve(draftPath);
  if (existsSync(target)) {
    throw new Error(`目标文件已存在，拒绝覆盖：${draftPath}`);
  }
  const facts = inspect(gh, ref);
  const draft = buildDraft(facts, options);
  writeDraftFile(draftPath, draft);
  return {
    root: facts.root,
    revision: draft.revision,
    draft: target,
    sc_count: draft.sc.length,
    rerun: Boolean(options.rerun),
  };
}

const ACCEPT_USAGE = '用法：accept.mjs owner/repo#号 [--decision-preview | --draft <草稿.json> [--rerun] | --apply <结果.json> | --apply --waive-manual [--decision <说明>] | --manual-confirmed | --pr <owner/repo#PR号>]';

export function parseAcceptCliArgs(argv) {
  const sepIndex = argv.indexOf('--');
  const beforeSep = sepIndex >= 0 ? argv.slice(0, sepIndex) : argv;
  const hasWaiveFlag = beforeSep.includes('--waive-manual');
  if (hasWaiveFlag) {
    if (beforeSep.some((arg) => arg.startsWith('--apply='))) {
      throw new Error('--waive-manual 不接受结果文件，请使用 --apply --waive-manual');
    }
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        apply: { type: 'boolean' },
        draft: { type: 'string' },
        rerun: { type: 'boolean' },
        'knowledge-refresh': { type: 'string' },
        'waive-manual': { type: 'boolean' },
        decision: { type: 'string' },
        reason: { type: 'string' },
        'manual-confirmed': { type: 'boolean' },
        pr: { type: 'string' },
        'gh-fixture': { type: 'string' },
        now: { type: 'string' },
      },
    });
    if (values['manual-confirmed'] || values.pr !== undefined || values.draft !== undefined || values.rerun) {
      throw new Error(ACCEPT_USAGE);
    }
    if (!values.apply) {
      throw new Error('--waive-manual 只能和 --apply 一起用');
    }
    if (positionals.length !== 1) {
      throw new Error(ACCEPT_USAGE);
    }
    if (values.decision !== undefined && values.reason !== undefined) {
      throw new Error('--decision 和 --reason 不能同时指定');
    }
    const rawDecision = values.decision ?? values.reason;
    if (rawDecision !== undefined && !rawDecision.trim()) {
      throw new Error('--decision / --reason 需要非空说明');
    }
    if (values['gh-fixture'] !== undefined && !values['gh-fixture'].trim()) {
      throw new Error('--gh-fixture 需要非空的夹具文件路径');
    }
    if (values.now !== undefined && (!values.now.trim() || Number.isNaN(Date.parse(values.now)))) {
      throw new Error('--now 必须是合法时间');
    }
    return {
      mode: 'waive',
      knowledgeFile: values['knowledge-refresh'],
      target: positionals[0],
      decision: rawDecision?.trim(),
      ghFixture: values['gh-fixture']?.trim(),
      now: values.now?.trim(),
    };
  }

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'decision-preview': { type: 'boolean' },
      draft: { type: 'string' },
      rerun: { type: 'boolean' },
      apply: { type: 'string' },
      originals: { type: 'string' },
      'manual-evidence': { type: 'string' },
      'knowledge-refresh': { type: 'string' },
      'waive-manual': { type: 'boolean' },
      decision: { type: 'string' },
      reason: { type: 'string' },
      'manual-confirmed': { type: 'boolean' },
      pr: { type: 'string' },
      'gh-fixture': { type: 'string' },
      now: { type: 'string' },
    },
  });
  if (values.decision !== undefined || values.reason !== undefined) {
    throw new Error('--decision / --reason 只能和 --apply --waive-manual 一起用');
  }
  if (values.now !== undefined) {
    throw new Error('--now 只能和 --apply --waive-manual 一起用');
  }
  if (values['gh-fixture'] !== undefined && !values['gh-fixture'].trim()) {
    throw new Error('--gh-fixture 需要非空的夹具文件路径');
  }
  if (values.originals !== undefined && !values.originals.trim()) {
    throw new Error('--originals 需要非空的原件文件路径');
  }
  const draftRequested = values.draft !== undefined;
  const applyRequested = values.apply !== undefined;
  const prRequested = values.pr !== undefined;
  if (values.rerun && !draftRequested) {
    throw new Error('--rerun 只能和 --draft 一起用');
  }
  const modeCount = Number(draftRequested) + Number(applyRequested) + Number(Boolean(values['manual-confirmed'])) + Number(prRequested);
  if (positionals.length !== 1 || modeCount + Number(Boolean(values['decision-preview'])) > 1) {
    throw new Error(ACCEPT_USAGE);
  }
  if (draftRequested && !values.draft.trim()) throw new Error('--draft 需要非空的草稿文件路径');
  if (draftRequested && values['knowledge-refresh'] !== undefined) throw new Error(ACCEPT_USAGE);
  if (applyRequested && !values.apply.trim()) throw new Error('--apply 需要非空的结果文件路径');
  if (values['manual-evidence'] !== undefined && (!values['manual-confirmed'] || !values['manual-evidence'].trim()))
    throw new Error('--manual-evidence 仅供手测确认回读原结果文件');
  if (values.originals !== undefined && !applyRequested && !values['manual-confirmed']) {
    throw new Error('--originals 只能和 --apply 一起用');
  }
  if (prRequested && !values.pr.trim()) throw new Error('--pr 需要非空的 PR 引用 owner/repo#号');
  return {
    ...(values['decision-preview'] ? { decisionPreview: true } : {}),
    mode: draftRequested ? 'draft' : applyRequested ? 'apply' : values['manual-confirmed'] ? 'manual-confirmed' : prRequested ? 'pr' : 'inspect',
    target: positionals[0],
    ...(draftRequested ? { draftPath: values.draft.trim(), rerun: Boolean(values.rerun) } : {}),
    applyPath: values.apply,
    originalsPath: values.originals?.trim(),
    manualPath: values['manual-evidence'],
    knowledgeFile: values['knowledge-refresh'],
    prRef: values.pr?.trim(),
    ghFixture: values['gh-fixture']?.trim(),
    now: undefined,
  };
}

export function fixtureWriter(fixturePath) {
  return () => (method, path, data) => {
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    if (method === 'POST' && /^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(path)) {
      let page = 1;
      let maxId = 0;
      while (Array.isArray(fixture[`api ${path}?per_page=100&page=${page}`])) {
        for (const item of fixture[`api ${path}?per_page=100&page=${page}`]) {
          if (Number.isInteger(item?.id) && item.id > maxId) maxId = item.id;
        }
        if (!Array.isArray(fixture[`api ${path}?per_page=100&page=${page + 1}`])) break;
        page += 1;
      }
      let key = `api ${path}?per_page=100&page=${page}`;
      if ((fixture[key] ?? []).length >= 100) key = `api ${path}?per_page=100&page=${page + 1}`;
      const nextId = Math.max(fixture.__next_comment_id ?? 1000, maxId) + 1;
      fixture.__next_comment_id = nextId;
      const issueBase = path.replace(/^repos\//, '').replace(/\/comments$/, '');
      const comment = {
        id: nextId,
        body: String(data?.body ?? ''),
        created_at: new Date().toISOString(),
        user: { login: BUILD_LOGIN },
        html_url: `https://github.com/${issueBase}#issuecomment-${nextId}`,
      };
      fixture[key] = [...(fixture[key] ?? []), comment];
      writeFileSync(fixturePath, JSON.stringify(fixture));
      return comment;
    }
    if (method === 'PATCH' && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(path)) {
      const key = `api ${path}`;
      if (!Object.hasOwn(fixture, key)) throw new Error(`gh 夹具缺少: ${key}`);
      fixture[key] = { ...fixture[key], ...data };
      writeFileSync(fixturePath, JSON.stringify(fixture));
      return fixture[key];
    }
    throw new Error(`gh 夹具不支持写入: ${method} ${path}`);
  };
}

if (isMain(import.meta.url)) {
  try {
    const cli = parseAcceptCliArgs(process.argv.slice(2));
    const { repo, ref, number } = parseIssueRef(cli.target);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('总 issue 号必须是正整数');
    const gh = cli.ghFixture
      ? ghRunner(cli.ghFixture)
      : ghRunner(null, { owner: repo.split('/')[0], timeout: () => 30_000 });
    const writer = cli.ghFixture ? fixtureWriter(cli.ghFixture) : appWriter;
    let result;
    if (cli.mode === 'draft') {
      result = draftAccept(gh, ref, cli.draftPath, { rerun: cli.rerun });
    }
    else if (cli.mode === 'apply') {
      const originals = cli.originalsPath ? JSON.parse(readFileSync(cli.originalsPath, 'utf8')) : null;
      result = apply(gh, ref, JSON.parse(readFileSync(cli.applyPath, 'utf8')), writer,
        cli.ghFixture ? gh : args => execFileSync('gh', args, {
          env: ghAppEnv(repo.split('/')[0], { write: args[1] === 'upload', permissions: { contents: args[1] === 'upload' ? 'write' : 'read' } }),
          timeout: 120_000, maxBuffer: 1024 ** 3, stdio: ['ignore', 'pipe', 'pipe'],
        }),
        { originals, knowledgeFile: cli.knowledgeFile, ...(cli.ghFixture ? { writeCandidate: () => { throw new Error('隔离回放'); } } : {}) });
    }
    else if (cli.mode === 'waive') {
      result = waiveManual(gh, ref, {
        writer, knowledgeFile: cli.knowledgeFile,
        ...(cli.decision !== undefined ? { decision: cli.decision } : {}),
        ...(cli.now !== undefined ? { now: cli.now } : {}),
      });
    }
    else if (cli.mode === 'manual-confirmed') result = confirmManual(gh, ref, writer, {
      knowledgeFile: cli.knowledgeFile,
      originals: cli.originalsPath ? JSON.parse(readFileSync(cli.originalsPath, 'utf8')) : null,
      manualInput: cli.manualPath ? JSON.parse(readFileSync(cli.manualPath, 'utf8')) : null,
      ...(cli.ghFixture ? { writeCandidate: () => { throw new Error('隔离回放'); } } : {}),
    });
    else if (cli.mode === 'pr') result = inspectPr(gh, ref, cli.prRef);
    else result = inspect(gh, ref, { decisionPreview: cli.decisionPreview });
    console.log(JSON.stringify(result, null, 2));
    // 旧格式结果只给迁移提示：未关闭，退出码 3 让调用方知道这次没有记结论。
    if (result?.migration_required) process.exitCode = 3;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

// 终验、送达、用户确认和发布附件必须指向同一份成片。
export function finalVideo({sha256, verdict, delivery, reply, repo, tag, file}, gh) {
  if (!/^[0-9a-f]{64}$/.test(sha256) || verdict?.role !== 'BUILD' ||
      verdict.result !== 'pass' || verdict.sha256 !== sha256) throw Error('等待 BUILD 终验');
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      repo.split('/').some(part => part === '.' || part === '..') || typeof tag !== 'string' || !/^[\w][\w.-]*$/.test(tag) ||
      String(gh(['repo','view',repo,'--json','visibility','-q','.visibility'])).trim() !== 'PRIVATE') throw Error('只允许私有仓');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  if (digest(readFileSync(file)) !== sha256) throw Error('原片已变更');
  const name = basename(file);
  if (!/^\w[\w.-]*\.mp4$/.test(name)) throw Error('请使用安全的附件名');
  if (!delivery) return {send:true, final:{video:file,sha256}};
  if (delivery.ok !== true || delivery.sha256 !== sha256 || reply?.role !== 'user' ||
      !reply.message_id || reply.decision !== '通过' || reply.sha256 !== sha256) throw Error('等待成片送达及用户确认');
  const data = gh(['release','view',tag,'-R',repo,'--json','assets']);
  const release = data?.assets ? data : JSON.parse(data);
  if (!release.assets.some(a => a.name === name)) {
    try {
      gh(['release','upload',tag,resolve(file),'-R',repo]);
    } catch (error) {
      if (error.code !== MISSING_PERMISSION) throw error;
      return { close: false, upload_required: { repo, tag, asset: name, sha256 },
        action: '请授权发布者上传同名成片，再运行 apply 下载核验' };
    }
  }
  const bytes = gh(['release','download',tag,'-R',repo,'-p',name,'-O','-']);
  if (digest(bytes) !== sha256) throw Error('附件校验失败');
  return {archive: { tag, asset: name, sha256 }, close:true, sha256};
}

// 仅复验离线回读证据，绝不走 apply 的关单或本地附件上传路径。
export function checkStudioArchive(archive, { owner, version, sha256, ref, bytes, message, after, now }) {
  if (archive?.version !== version || archive.message !== message ||
      !Number.isSafeInteger(archive.at) || archive.at < after || archive.at > now ||
      ![archive, archive.readback].every(row => row?.ref === ref && row.owner === owner &&
        row.private === true && row.location === 'cloud' && row.sha256 === sha256 && row.bytes === bytes)) {
    throw new Error('归档未能按本人批准的版本私有回读');
  }
}
