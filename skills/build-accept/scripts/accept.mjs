import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { mergeDependencyBlockers, readNewMivoMergeReady } from '../../approve-exec/scripts/batch.mjs';
import { baseAllowed, CHARTER_MARK_RE, selectCharter } from '../../approve-exec/scripts/charter.mjs';
import { hashObject, isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { DEFAULT_OWNER, getInstallationToken } from '../../approve-exec/scripts/lib/app-token.mjs';
import { ghRunner, readComments, readIssue, readIssueComments, readRoot } from '../../approve-exec/scripts/lib/github.mjs';
import { findUiConfirmComment, LAYER_LEVEL, MANUAL_LAYERS, parseIssueRef, parseUiMockup, parseUiTier, PlanError, sectionText, splitSections, toScList } from '../../approve-exec/scripts/lib/issue.mjs';
import { checkPassRecord, isNewMivoRepo, readNewMivoReviewMachine } from '../../approve-exec/scripts/lib/pass-record.mjs';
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

const BUILD_LOGIN = 'praisebuild[bot]';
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
const DECLARED_PARENT = new RegExp(
  `^(?:[^·。，,]*?子\\s*issue[·，,：:\\s]+(?:属于\\s*)?)?(?:任务)?总\\s*issue(?:[：:]|\\s+)[\\s<\`]*?(${ISSUE_REFERENCE})`,
  'i',
);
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
// 宁可多问一次用户，也不放过一个看画面：真机层 SC 原文只要出现「看画面」，一律按看画面拦下
const isVisualOnly = (layer, text) => DEVICE_LAYERS.has(layer) && String(text ?? '').includes('看画面');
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

function matchesChildPull(rawBody, repo, childRef) {
  const body = String(rawBody ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const task = TASK.exec(body)?.[1];
  const refs = [...(task ? [task] : []), ...Array.from(body.matchAll(CLOSES), ([, value]) => value)];
  return refs.some((value) => {
    const target = parseIssueRef(value.startsWith('#') ? repo + value : value);
    return target.ref.toLowerCase() === childRef.toLowerCase();
  });
}

export function linkedPulls(gh, child) {
  const path = issuePath(child);
  const references = readComments(gh, `${path}/timeline`);
  const seen = new Set();
  const prs = [];
  for (const event of references) {
    const issue = event.source?.issue;
    if (event.event !== 'cross-referenced' || !issue?.pull_request) continue;
    const link = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(issue.pull_request.url);
    if (!link) throw new Error(`${child.ref} 的关联 PR 地址无效`);
    const [, repo, number] = link;
    // 任务 PR 在子 issue 所在仓提交，时间线也会包含外部仓的任意提及。
    if (repo.toLowerCase() !== child.repo.toLowerCase()) continue;
    const ref = `${repo}#${number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!matchesChildPull(issue.body, repo, child.ref)) continue;
    const pr = gh(['api', `repos/${repo}/pulls/${number}`]);
    prs.push({ ref, state: pr.state, merged: Boolean(pr.merged_at), head: pr.head?.sha, url: pr.html_url });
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
  const charter = selectCharter(compatible, TRUSTED_AUTHORS);
  return charter ? { lead_session: charter.lead_session, user_words: charter.user_words } : null;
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

function computeRevision(ref, rawBody, subIssues, handoffs, rootPrs = null) {
  const scope = scopeOf(rawBody, ref);
  const handoff = handoffs.at(-1)?.comment;
  const latestHandoff = handoff && { id: handoff.id, body: handoff.body };
  const body = markScs(rawBody, scope.heading, new Map(scope.items.map(({ id }) => [id, true])));
  const payload = rootPrs === null
    ? { ref, body, subIssues, latestHandoff }
    : { ref, body, subIssues, prs: rootPrs, latestHandoff };
  const revision = hashObject(payload);
  return { scope, revision };
}

function buildState(gh, root, children, comments, standalone = false) {
  const { verdicts, handoffs } = history(comments);
  const subIssues = children.map(({ repo, issue }) => {
    const child = { repo, number: issue.number, ref: `${repo}#${issue.number}` };
    return { ref: child.ref, state: issue.state, reason: issue.state_reason, prs: linkedPulls(gh, child) };
  }).sort((a, b) => a.ref.localeCompare(b.ref));
  const rootPrs = standalone ? linkedPulls(gh, root) : null;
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
  const seen = new Set();
  const prs = [];
  for (const event of timelineItems.nodes) {
    const src = event?.source;
    if (!src || src.__typename !== 'PullRequest') continue;
    const repo = src.repository?.nameWithOwner;
    if (!repo || repo.toLowerCase() !== child.repo.toLowerCase()) continue;
    const ref = `${repo}#${src.number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (!matchesChildPull(src.body, repo, child.ref)) continue;
    prs.push({
      ref,
      state: src.state === 'OPEN' ? 'open' : 'closed',
      merged: Boolean(src.merged),
      head: src.headRefOid,
      url: src.url,
    });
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
    const child = { repo, number: node.number, ref: `${repo}#${node.number}` };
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

function snapshot(gh, ref) {
  const { root, children } = readRoot(gh, ref);
  if (root.issue.pull_request) throw new Error(`${ref} 需要是 [总] issue`);
  const isParentTitle = /^\[总\]/.test(root.issue.title ?? '');
  if (!isParentTitle && declaredParent(root.issue.body, root.repo)) {
    throw new Error(`${ref} 需要是 [总] issue`);
  }
  const comments = readComments(gh, `${issuePath(root)}/comments`);
  const rawCharter = isParentTitle ? null : selectCharter(comments, TRUSTED_AUTHORS);
  const buildRoot = !isParentTitle && Boolean(rawCharter?.acceptor_session);
  if (!isParentTitle && !buildRoot) throw new Error(`${ref} 需要是 [总] issue`);
  const standalone = buildRoot && children.length === 0;
  const { scope, verdicts, handoffs, subIssues, rootPrs, revision } = buildState(gh, root, children, comments, buildRoot);
  const linkedRefs = new Set(subIssues.map(({ ref: childRef }) => childRef.toLowerCase()));
  const unlinkedChildren = findUnlinkedChildren(gh, root, linkedRefs);
  const rootPrsClosed = !buildRoot || rootPrs.every((pr) => pr.state === 'closed');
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

export function inspect(gh, ref) {
  const report = snapshot(gh, ref);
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
  return {
    root: report.root.ref,
    ...(report.standalone ? { standalone: true } : {}),
    ...(standaloneUiMockup ? { ui_mockup: standaloneUiMockup } : {}),
    state: report.root.issue.state,
    ready: report.ready && isOpenForAccept(report),
    revision: report.revision,
    ...(report.buildRoot ? { prs: report.rootPrs } : {}),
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
  };
}

function checkResult(input, report) {
  if (input?.revision !== report.revision) throw new Error('验收依据已变化，重新读取总 issue 后再判断');
  if (!Array.isArray(input.sc) || input.sc.length !== report.scope.items.length) {
    throw new Error('结果文件需覆盖每条 SC');
  }
  const rows = new Map(input.sc.map((row) => [row?.id, row]));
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
      if (isVisualOnly(item.layer, item.text)) {
        throw new Error(`${item.id}（${item.layer}）已标明「证据：看画面」，只能填人工手测或不通过`);
      }
    }
    if (row.result === '通过' && DEVICE_LAYERS.has(item.layer)) {
      if (row.evidence_kind !== 'auto' || typeof row.evidence_source !== 'string' || !row.evidence_source.trim()) {
        throw new Error(`${item.id}（${item.layer}）填通过时必须提供 evidence_kind: "auto" 和非空 evidence_source，否则只能填人工手测或不通过`);
      }
    }
    if (row.result === '上线后核') {
      const missingFields = [];
      if (typeof row.check_at !== 'string' || !row.check_at.trim()) missingFields.push('check_at');
      if (typeof row.check_how !== 'string' || !row.check_how.trim()) missingFields.push('check_how');
      if (missingFields.length > 0) {
        throw new Error(`${item.id}（上线后核）缺 ${missingFields.join('、')}`);
      }
      if (!isValidIsoDateOrDateTime(row.check_at)) {
        throw new Error(`${item.id}（上线后核）的 check_at 必须是合法的 ISO 日期或日期时间`);
      }
    }
    if (row.result === '不通过' && (typeof row.problem !== 'string' || !row.problem.trim())) {
      throw new Error(`${item.id} 需填写 problem`);
    }
    const problem = row.result === '不通过' ? row.problem.trim() : undefined;
    const isDeviceAutoPass = DEVICE_LAYERS.has(item.layer) && row.result === '通过';
    const isPostLaunch = row.result === '上线后核';
    return {
      ...item,
      result: row.result,
      evidence: row.evidence.trim(),
      problem,
      ...(isDeviceAutoPass ? { evidence_kind: 'auto', evidence_source: row.evidence_source.trim() } : {}),
      ...(isPostLaunch ? { check_at: row.check_at.trim(), check_how: row.check_how.trim() } : {}),
    };
  });
  return filled;
}

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function formatResultLine(row) {
  if (row.evidence_kind === 'auto' && row.evidence_source) {
    return `- ${row.id} ${row.result}（自动化证据；来源：${oneLine(row.evidence_source)}）：${oneLine(row.evidence)}`;
  }
  if (row.result === '上线后核') {
    return `- ${row.id} 上线后核（核对时间：${oneLine(row.check_at)}；核对方式：${oneLine(row.check_how)}）：${oneLine(row.evidence)}`;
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

/** 收尾清单的五步，顺序即 lead 的收尾顺序。 */
export const CLOSEOUT_STEPS = Object.freeze({
  deploy: '部署',
  first_run: '首轮证据',
  schedules_deleted: '删定时任务',
  worktree_cleaned: '清工作树',
  archived: '归档',
});
export const CLOSEOUT_MIGRATION = '旧格式结果：缺 closeout_schema: 1。请 lead 按 render-acceptance-handoff.mjs 的「收尾清单」补齐 closeout'
  + '（每个已合并子 PR 的部署、首轮证据、删定时任务、清工作树、归档，各带 target、source、checked_at，另填 residual_schedules），'
  + '再带 closeout_schema: 1 和 closeout 重跑 --apply；本次未关闭，也不计一次不通过';
const CLOSEOUT_MARK_RE = /<!-- approve-exec:closeout v1 (\{.*?\}) -->/s;
const AUDIT_ID = '子 PR 核查';
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/** 已合并的子 PR：总 issue 取子 issue 的关联 PR，独立 issue 取它自己的关联 PR。 */
function mergedTaskPrs(report) {
  const tasks = report.standalone
    ? [{ ref: report.root.ref, prs: report.rootPrs ?? [] }]
    : report.subIssues;
  return tasks.flatMap(({ ref: item, prs }) => prs.filter((pr) => pr.merged).map((pr) => ({ item, ...pr })));
}

/** 本 run 的白名单：章程 lead 会话、各子 issue 派发过的会话，以及本 run 的已合并子 PR。 */
function runWhitelist(report, merged, eventsFor) {
  const sessions = new Set();
  const charter = selectCharter(report.comments, TRUSTED_AUTHORS);
  if (charter?.lead_session) {
    // 章程存 <deviceId>::<会话 id>，派发事件和定时任务里常是裸会话 id，两种都认。
    sessions.add(charter.lead_session);
    sessions.add(charter.lead_session.split('::').at(-1));
  }
  for (const item of new Set(merged.map(({ item: ref }) => ref))) {
    for (const event of eventsFor(item)) if (event.type === 'dispatch' && event.session) sessions.add(event.session);
  }
  return { sessions, prs: new Set(merged.map(({ ref: prRef }) => prRef.toLowerCase())) };
}

function stepProblems(prRef, key, step) {
  const name = CLOSEOUT_STEPS[key];
  if (!step || typeof step !== 'object' || Array.isArray(step)) return [`${prRef} 缺「${name}」（closeout.prs["${prRef}"].${key}）`];
  const problems = [];
  if (step.status !== undefined && !['done', 'not_needed'].includes(step.status)) {
    problems.push(`${prRef} 的「${name}」status 只能是 done 或 not_needed`);
  }
  if (!nonEmpty(step.target)) problems.push(`${prRef} 的「${name}」缺目标对象 target`);
  if (!nonEmpty(step.source)) problems.push(`${prRef} 的「${name}」缺来源 source`);
  if (!nonEmpty(step.checked_at) || Number.isNaN(Date.parse(step.checked_at))) {
    problems.push(`${prRef} 的「${name}」缺查询时间 checked_at（ISO 时间）`);
  }
  return problems;
}

/** schema 1 收尾清单：缺字段、缺来源、残留定时任务或删了白名单外的定时任务，都列出来。 */
export function closeoutProblems(closeout, merged, whitelist) {
  if (!closeout || typeof closeout !== 'object' || Array.isArray(closeout)) return ['缺 closeout（收尾清单）'];
  const problems = [];
  if (!Number.isSafeInteger(closeout.residual_schedules) || closeout.residual_schedules < 0) {
    problems.push('缺 residual_schedules（本 run 残留定时任务数，非负整数）');
  } else if (closeout.residual_schedules > 0) {
    problems.push(`还有 ${closeout.residual_schedules} 个本 run 定时任务没删（residual_schedules > 0）`);
  }
  const prs = closeout.prs && typeof closeout.prs === 'object' && !Array.isArray(closeout.prs) ? closeout.prs : null;
  if (!prs) problems.push('缺 closeout.prs（按 owner/repo#PR号 填每个已合并子 PR 的五步）');
  const byRef = new Map(Object.entries(prs ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  for (const { ref: prRef } of merged) {
    const entry = byRef.get(prRef.toLowerCase());
    if (!entry || typeof entry !== 'object') {
      problems.push(`${prRef} 缺收尾记录（${Object.values(CLOSEOUT_STEPS).join('、')}）`);
      continue;
    }
    for (const [key, step] of Object.entries(CLOSEOUT_STEPS).map(([k]) => [k, entry[k]])) {
      problems.push(...stepProblems(prRef, key, step));
    }
    const deleted = entry.schedules_deleted;
    if (deleted && typeof deleted === 'object' && deleted.status !== 'not_needed') {
      if (!Array.isArray(deleted.items) || deleted.items.length === 0) {
        problems.push(`${prRef} 的「删定时任务」缺 items（[{ "id": 任务 id, "owner": 会话 id 或 PR }]），没有要删的就填 status: "not_needed"`);
      } else {
        for (const item of deleted.items) {
          const owner = String(item?.owner ?? '').trim();
          if (!nonEmpty(item?.id) || !owner) {
            problems.push(`${prRef} 的「删定时任务」每项要有 id 和 owner`);
          } else if (!whitelist.sessions.has(owner) && !whitelist.prs.has(owner.toLowerCase())) {
            problems.push(`${prRef} 的「删定时任务」${item.id} 的 owner ${owner} 不在本 run 的会话和 PR 白名单里`);
          }
        }
      }
    }
  }
  return problems;
}

/** 已合并子 PR 事后核查：合并 head 等于 lead 最新判定（direct 为 prereview）的 head，且该 head 有审查与 e2e 通过的记录。 */
export function auditMergedPrs(report, merged, eventsFor, gh = null) {
  const direct = selectCharter(report.comments, TRUSTED_AUTHORS)?.mode === 'direct';
  const kind = direct ? 'prereview' : 'verdict_pass';
  const problems = [];
  for (const { item, ref: prRef, head } of merged) {
    const { repo, number } = parseIssueRef(prRef);
    const events = eventsFor(item);
    const verdict = events.filter((event) => event.type === kind && event.pr === number).at(-1) ?? null;
    if (!verdict) {
      problems.push({ pr: prRef, problem: `${item} 没有 ${kind} 记录`, evidence: `合并 head ${head ?? '未知'}` });
      continue;
    }
    if (verdict.pr !== number || !head || verdict.head !== head) {
      problems.push({
        pr: prRef,
        problem: `合并 head ${head ?? '未知'} 不等于 ${item} 最新 ${kind} 的 PR #${verdict.pr} head ${verdict.head}`,
        evidence: verdict.url ?? `${item} 的 ${kind} 事件`,
      });
      continue;
    }
    const newMivo = isNewMivoRepo(repo);
    const reviewMachine = newMivo
      ? readNewMivoReviewMachine(gh, { repo, pr: number, head, atMerge: true })
      : null;
    const pass = checkPassRecord(events, { pr: number, head, repo, reviewMachine });
    if (!pass.ok) {
      problems.push({
        pr: prRef,
        problem: newMivo
          ? `合并 head ${head} 上审查与 e2e 核查不通过`
          : `合并 head ${head} 上没有审查与 e2e 通过的记录`,
        evidence: newMivo
          ? pass.detail
          : `${item} 在该 head 上的事件备注都没写「审查：通过」和「e2e：通过」`,
      });
    }
  }
  return problems;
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

function childEventsReader(gh, report) {
  const cache = new Map();
  return (item) => {
    const key = item.toLowerCase();
    if (!cache.has(key)) {
      const comments = key === report.root.ref.toLowerCase()
        ? report.comments
        : readComments(gh, `${issuePath(parseIssueRef(item))}/comments`);
      cache.set(key, selectChildEvents(comments, item, TRUSTED_AUTHORS));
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

export function apply(gh, ref, input, writer = appWriter) {
  const report = snapshot(gh, ref);
  if (input?.closeout_schema === undefined) {
    return {
      root: report.root.ref, state: report.root.issue.state, migration_required: true, message: CLOSEOUT_MIGRATION,
    };
  }
  if (input.closeout_schema !== 1) throw new Error(`不认识的 closeout_schema：${input.closeout_schema}（只认 1）`);
  const rows = checkResult(input, report);
  const merged = mergedTaskPrs(report);
  const eventsFor = childEventsReader(gh, report);
  const missing = closeoutProblems(input.closeout, merged, runWhitelist(report, merged, eventsFor));
  if (missing.length) throw new Error(`收尾清单不全，不关闭：\n- ${missing.join('\n- ')}`);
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
  const scDecision = rows.map(({ allow_auto_evidence: _ignored, ...rest }) => rest);
  const decision = hashObject(audit.length ? { sc: scDecision, audit } : scDecision);
  const latest = report.verdicts.at(-1);
  const retry = latest?.revision === report.revision && latest.decision === decision;
  const number = retry ? latest.number : (latest?.number ?? 0) + 1;
  const reply = { root: report.root.ref, number, result, comment_url: retry ? latest.comment.html_url : null };
  const path = issuePath(report.root);
  if (report.root.issue.state === 'closed' && retry && result === '通过') {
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
    return { ...reply, state: 'closed', lead_cleanup: leadCleanupOf(report.lead) };
  }
  const canAccept = isOpenForAccept(report) || (retry && canRetryClosedStandalone(report, result, latest));
  if (!canAccept || !report.ready) {
    const extra = report.unlinkedChildren.length
      ? `；发现漏挂的开着子 issue：${report.unlinkedChildren.map(({ ref: childRef }) => childRef).join(', ')}`
      : '';
    throw new Error(`总 issue 未就绪，需等待子 issue 和关联 PR 关闭${extra}`);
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
    const body = [
      `[BUILD] 总 issue 验收 · 第 ${number} 次：${result}`,
      ...rows.map(formatResultLine),
      ...audit.map((row) => row.override
        ? formatAuditOverride({ pr: row.override_pr, reason: row.override_reason, evidence: row.override_evidence })
        : formatResultLine(row)),
      ...(repair ? ['', repair] : []),
      '',
      `<!-- build-accept v1 ${report.revision} ${decision} -->`,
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
  const shouldCleanupLead = state === 'closed' || result === '待上线后核';
  return { ...reply, state, ...(shouldCleanupLead ? { lead_cleanup: leadCleanupOf(report.lead) } : {}) };
}

export function confirmManual(gh, ref, writer = appWriter) {
  const report = snapshot(gh, ref);
  const latest = report.verdicts.at(-1);
  if (latest?.result !== '待人工手测') throw new Error('没有当前的待人工手测验收评论');
  if (!report.ready || latest.revision !== report.revision) throw new Error('验收依据已变化，需要重新验收后确认手测');
  const { postLaunch } = parseVerdictResults(latest.comment.body);
  if (postLaunch.size > 0) {
    throw new Error(`最新验收评论仍有上线后核项（${[...postLaunch].join('、')}），请改用 --apply 重新提交验收结果`);
  }
  // 处理上一轮在写评论后中断的重试。待人工手测表示其它项均已通过。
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
    return { root: report.root.ref, state: 'closed', lead_cleanup: leadCleanupOf(report.lead) };
  }
  const write = writer(report.root.repo.split('/')[0]);
  write('PATCH', issuePath(report.root), { body, state: 'closed', state_reason: 'completed' });
  return { root: report.root.ref, state: 'closed', lead_cleanup: leadCleanupOf(report.lead) };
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

export function parseVerdictResults(body) {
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
    else if (status === '上线后核') postLaunch.add(id);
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
  ];
  if (verdictCommentId !== null && verdictCommentId !== undefined) {
    lines.push('', `<!-- build-accept:waive v1 ${verdictCommentId} -->`);
  }
  return lines.join('\n');
}

export function waiveManual(gh, ref, { writer = appWriter, decision, now = new Date() } = {}) {
  const report = snapshot(gh, ref);
  const latest = report.verdicts.at(-1);
  if (latest?.result !== '待人工手测') throw new Error('没有当前的待人工手测验收评论');
  if (!report.ready || latest.revision !== report.revision) throw new Error('验收依据已变化，需要重新验收后免测关闭');
  if (!latest.comment?.html_url) throw new Error('BUILD 最新验收评论缺少链接');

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
  const fromBuild = Boolean(charter?.acceptor_session);
  const direct = charter?.mode === 'direct';
  if (direct && fromBuild) {
    return { eligible: true, kind: 'build_premerge', reason: null };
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
    if (fromBuild && (direct || !charter.merge?.auto_request || !baseAllowed(charter, pr.base?.ref ?? null))) {
      return { eligible: true, kind: 'build_premerge', reason: null };
    }
    return { eligible: false, kind: 'praisezhu_charter', reason: 'PraiseZhu 仓 PR 走运行章程自动合并，不走 BUILD 合并前验收' };
  }
  if (fromBuild) {
    return { eligible: true, kind: 'build_premerge', reason: null };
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
  const charter = selectCharter(rootComments, TRUSTED_AUTHORS);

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
    const childEvents = selectChildEvents(childComments, childRef, TRUSTED_AUTHORS);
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
      from_build: Boolean(charter?.acceptor_session),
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

const ACCEPT_USAGE = '用法：accept.mjs owner/repo#号 [--apply <结果.json> | --apply --waive-manual [--decision <说明>] | --manual-confirmed | --pr <owner/repo#PR号>]';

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
        'waive-manual': { type: 'boolean' },
        decision: { type: 'string' },
        reason: { type: 'string' },
        'manual-confirmed': { type: 'boolean' },
        pr: { type: 'string' },
        'gh-fixture': { type: 'string' },
        now: { type: 'string' },
      },
    });
    if (values['manual-confirmed'] || values.pr !== undefined) {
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
      apply: { type: 'string' },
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
  const applyRequested = values.apply !== undefined;
  const prRequested = values.pr !== undefined;
  const modeCount = Number(applyRequested) + Number(Boolean(values['manual-confirmed'])) + Number(prRequested);
  if (positionals.length !== 1 || modeCount > 1) {
    throw new Error(ACCEPT_USAGE);
  }
  if (applyRequested && !values.apply.trim()) throw new Error('--apply 需要非空的结果文件路径');
  if (prRequested && !values.pr.trim()) throw new Error('--pr 需要非空的 PR 引用 owner/repo#号');
  return {
    mode: applyRequested ? 'apply' : values['manual-confirmed'] ? 'manual-confirmed' : prRequested ? 'pr' : 'inspect',
    target: positionals[0],
    applyPath: values.apply,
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
    if (cli.mode === 'apply') result = apply(gh, ref, JSON.parse(readFileSync(cli.applyPath, 'utf8')), writer);
    else if (cli.mode === 'waive') {
      result = waiveManual(gh, ref, {
        writer,
        ...(cli.decision !== undefined ? { decision: cli.decision } : {}),
        ...(cli.now !== undefined ? { now: cli.now } : {}),
      });
    }
    else if (cli.mode === 'manual-confirmed') result = confirmManual(gh, ref, writer);
    else if (cli.mode === 'pr') result = inspectPr(gh, ref, cli.prRef);
    else result = inspect(gh, ref);
    console.log(JSON.stringify(result, null, 2));
    // 旧格式结果只给迁移提示：未关闭，退出码 3 让调用方知道这次没有记结论。
    if (result?.migration_required) process.exitCode = 3;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
