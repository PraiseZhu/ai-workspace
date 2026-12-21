// @ts-check
// pass-record.mjs — 审查与 e2e 通过记录的共用判定。
// check-pr.mjs --stage merge 与 build-accept/scripts/accept.mjs 共用同一份判据，保证合并前拦查与事后核查口径完全一致。
import { MIVO_NEW_REPO, mergeReadyLabelForRepo } from './reconcile-rules.mjs';

export const REVIEW_PASS_RE = /(?:审查\s*[:：]?\s*(?:通过|放行)|review\s*:?\s*(?:pass|passed|success))/i;
/** 本地审查通过（不含「审查：放行」，用于新 Mivo 仓两处例外：受保护路径自动放行与加急 admin 合并）。 */
export const LOCAL_REVIEW_PASS_RE = /(?:审查\s*[:：]?\s*通过|review\s*:?\s*(?:pass|passed|success))/i;
export const E2E_PASS_RE = /(?:e2e\s*[:：]?\s*(?:通过|pass(?:ed)?|success)|e2e通过)/i;
// 备注按「；;。，,换行」切成片段，任一片段带失败结论就不算通过记录。
// 只放过同一片段明确标了「反证」或「反例」的写法（如「反证：撤掉修复就失败」「5 条反例…失败」），其余带失败词的片段一律拒。
export const FAIL_WORD_RE = /失败|未通过|不通过|没通过|没有通过|\bfail(?:ed|ing|ure|s)?\b/i;
export const REVERT_PROOF_RE = /反证|反例/;
/** 只有通过类事件的备注能当「审查与 e2e 通过」记录；要改、卡住等事件一律不算。 */
export const PASS_RECORD_TYPES = new Set(['verdict_pass', 'prereview']);
export const NEW_MIVO_REVIEW_CHECK = 'review-pr';
export const NEW_MIVO_INTEGRATION_REVIEW_CHECK = 'review-pr (integration)';
export const AUTO_PASS_TITLE_TOKEN = '自动放行';

const REVIEW_SUBJECT_RE = /审查|review/i;
const E2E_SUBJECT_RE = /e2e/i;
const INTEGRATION_BASE_RE = /^integration\/[^/]+$/;
const PRAISEWATCH_APP_ID = 5356740;
const LOCAL_REVIEW_NAME = 'local-review';
const LOCAL_REVIEW_TIER_RE = /^tier=(single|full)$/;
const LOCAL_REVIEW_LABELS = Object.freeze({ single: '审查:单审', full: '审查:单审+e2e' });
const LOCAL_REVIEW_LABEL_SET = new Set(['审查:免审', ...Object.values(LOCAL_REVIEW_LABELS)]);

export function isNewMivoRepo(repo) {
  return String(repo ?? '').toLowerCase() === MIVO_NEW_REPO;
}

export function reviewCheckNameForBase(baseRef) {
  return INTEGRATION_BASE_RE.test(String(baseRef ?? ''))
    ? NEW_MIVO_INTEGRATION_REVIEW_CHECK
    : NEW_MIVO_REVIEW_CHECK;
}

export function findFailSegments(note) {
  return String(note ?? '')
    .split(/[；;。，,\n]+/)
    .filter((part) => FAIL_WORD_RE.test(part) && !REVERT_PROOF_RE.test(part));
}

function evaluateNoteWithReviewRe(note, reviewRe) {
  const text = String(note ?? '');
  const failSegments = findFailSegments(text);
  const failed = failSegments.length > 0;
  const review = reviewRe.test(text) && !failSegments.some((part) => REVIEW_SUBJECT_RE.test(part));
  const e2e = E2E_PASS_RE.test(text) && !failSegments.some((part) => E2E_SUBJECT_RE.test(part));
  const ok = reviewRe.test(text) && E2E_PASS_RE.test(text) && !failed;
  const missing = [];
  if (!review) missing.push('审查');
  if (!e2e) missing.push('e2e');
  return { ok, review, e2e, failed, missing };
}

export function evaluatePassNote(note) {
  return evaluateNoteWithReviewRe(note, REVIEW_PASS_RE);
}

export function evaluateLocalPassNote(note) {
  return evaluateNoteWithReviewRe(note, LOCAL_REVIEW_PASS_RE);
}

export function hasReviewAndE2e(note) {
  return evaluatePassNote(note).ok;
}

const checkStartMs = (run) => {
  const raw = run?.started_at ?? run?.completed_at ?? '';
  if (raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return run?.status === 'completed' ? -Infinity : Infinity;
};

function pickLatestReviewCheckRun(checkRuns, checkName, head) {
  const matched = (Array.isArray(checkRuns) ? checkRuns : []).filter(
    (run) => run && run.name === checkName && (run.head_sha === undefined || run.head_sha === head),
  );
  if (matched.length === 0) return null;
  let best = matched[0];
  for (let i = 1; i < matched.length; i += 1) {
    const cur = matched[i];
    if (Number.isSafeInteger(best.id) && Number.isSafeInteger(cur.id) && cur.id !== best.id) {
      if (cur.id > best.id) best = cur;
      continue;
    }
    const bestMs = checkStartMs(best);
    const curMs = checkStartMs(cur);
    if (curMs !== bestMs) {
      if (curMs > bestMs) best = cur;
      continue;
    }
    best = cur;
  }
  return best;
}

const MAX_EVENT_PAGES = 50;

const compareEventOrder = (a, b) => {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (Number.isSafeInteger(a.ev.id) && Number.isSafeInteger(b.ev.id) && a.ev.id !== b.ev.id) {
    return a.ev.id - b.ev.id;
  }
  return a.index - b.index;
};

/**
 * 按 PR 的完整 issue 事件列表，还原合并那一刻是否带有指定标签。
 * 任一关键信息缺失或无效（非数组、缺少 merged 事件、时间无效）都返回 ok=false（fail-closed）。
 */
export function evaluateLabelAtMerge(issueEvents, labelName, { mergedAt = null } = {}) {
  if (!Array.isArray(issueEvents)) {
    return { ok: false, hasLabel: false, error: '缺少 PR 事件列表，无法核对合并时的标签状态' };
  }
  const mergedEntries = [];
  for (let i = 0; i < issueEvents.length; i += 1) {
    const ev = issueEvents[i];
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
      return { ok: false, hasLabel: false, error: 'PR 事件列表包含无效项，无法核对合并时的标签状态' };
    }
    if (ev.event === 'merged') {
      const rawAt = ev.created_at !== undefined && ev.created_at !== null ? ev.created_at : mergedAt;
      const ms = Date.parse(rawAt);
      if (!Number.isFinite(ms)) {
        return { ok: false, hasLabel: false, error: 'PR merged 事件缺少有效时间，无法核对合并时的标签状态' };
      }
      mergedEntries.push({ ev, ms, index: i });
    }
  }
  if (mergedEntries.length === 0) {
    return { ok: false, hasLabel: false, error: 'PR 事件列表中缺少 merged 事件，无法核对合并时的标签状态' };
  }
  mergedEntries.sort(compareEventOrder);
  const merged = mergedEntries.at(-1);

  const labelEntries = [];
  for (let i = 0; i < issueEvents.length; i += 1) {
    const ev = issueEvents[i];
    if (ev.event !== 'labeled' && ev.event !== 'unlabeled') continue;
    if (typeof ev.label?.name !== 'string' || !ev.label.name) {
      return { ok: false, hasLabel: false, error: 'PR 标签事件缺少标签名称，无法核对合并时的标签状态' };
    }
    if (ev.label.name !== labelName) continue;
    const ms = Date.parse(ev.created_at);
    if (!Number.isFinite(ms)) {
      return { ok: false, hasLabel: false, error: `PR 事件中的 ${labelName} 标签时间无效，无法核对合并时的标签状态` };
    }
    const entry = { ev, ms, index: i };
    if (compareEventOrder(entry, merged) < 0) {
      labelEntries.push(entry);
    }
  }
  labelEntries.sort(compareEventOrder);
  const lastBeforeMerge = labelEntries.at(-1) ?? null;
  return {
    ok: true,
    hasLabel: lastBeforeMerge?.ev.event === 'labeled',
    error: null,
  };
}

/**
 * 判定新 Mivo 仓 PR 当前 head 是否由审查机放行（总 issue #237 约定第 2 条）：
 * review-pr 检查结论为 success、标题不含「自动放行」，且 PR 带 mivo-review:merge-ready 标签。
 * 事后核查已合并 PR（atMerge=true）时，按合并那一刻的事件流还原标签状态（合并后被机器人摘掉不影响合并时的放行状态）。
 */
/** @param {{checkRuns?: object[], labels?: (string|object)[], issueEvents?: object[], atMerge?: boolean, mergedAt?: string, head?: string, baseRef?: string, complete?: boolean, readError?: string}} [options] */
export function evaluateReviewMachine({
  checkRuns,
  labels,
  issueEvents = null,
  atMerge = false,
  mergedAt = null,
  head,
  baseRef = null,
  complete = true,
  readError = null,
} = {}) {
  const labelName = mergeReadyLabelForRepo(MIVO_NEW_REPO);
  if (readError || !complete) {
    return {
      approved: false,
      autoPassed: false,
      reason: readError || '无法完整读取当前 head 的检查列表',
      checkRun: null,
      hasLabel: false,
    };
  }
  let hasLabel;
  if (atMerge) {
    const labelState = evaluateLabelAtMerge(issueEvents, labelName, { mergedAt });
    if (!labelState.ok) {
      return {
        approved: false,
        autoPassed: false,
        reason: labelState.error,
        checkRun: null,
        hasLabel: false,
      };
    }
    hasLabel = labelState.hasLabel;
  } else {
    hasLabel = Array.isArray(labels)
      && labels.some((entry) => (typeof entry === 'string' ? entry : entry?.name) === labelName);
  }
  const checkName = reviewCheckNameForBase(baseRef);
  const run = pickLatestReviewCheckRun(checkRuns, checkName, head);
  if (!run) {
    return {
      approved: false,
      autoPassed: false,
      reason: `当前 head 没有 ${checkName} 检查`,
      checkRun: null,
      hasLabel,
    };
  }
  const title = String(run.output?.title ?? run.title ?? '');
  if (title.includes(AUTO_PASS_TITLE_TOKEN)) {
    return {
      approved: false,
      autoPassed: true,
      reason: `${checkName} 标题含「${AUTO_PASS_TITLE_TOKEN}」（${title}），受保护路径仍须本地审查`,
      checkRun: run,
      hasLabel,
    };
  }
  if (run.status !== 'completed') {
    return {
      approved: false,
      autoPassed: false,
      reason: `${checkName} 检查尚未完成（status=${run.status ?? '未知'}）`,
      checkRun: run,
      hasLabel,
    };
  }
  if (run.conclusion !== 'success') {
    return {
      approved: false,
      autoPassed: false,
      reason: `${checkName} 检查未通过（conclusion=${run.conclusion ?? '未知'}）`,
      checkRun: run,
      hasLabel,
    };
  }
  if (!hasLabel) {
    return {
      approved: false,
      autoPassed: false,
      reason: atMerge ? `PR 合并时缺少 ${labelName} 标签` : `PR 缺少 ${labelName} 标签`,
      checkRun: run,
      hasLabel: false,
    };
  }
  return {
    approved: true,
    autoPassed: false,
    reason: null,
    checkRun: run,
    hasLabel: true,
  };
}

function readIssueEvents(gh, repo, pr, { maxPages = MAX_EVENT_PAGES } = {}) {
  const events = [];
  for (let page = 1; page <= maxPages; page += 1) {
    let batch;
    try {
      batch = gh(['api', `repos/${repo}/issues/${pr}/events?per_page=100&page=${page}`]);
    } catch (err) {
      return {
        events: [],
        complete: false,
        error: `读不到 PR #${pr} 的事件列表（${String(err?.message ?? err).slice(0, 80)}）`,
      };
    }
    if (!Array.isArray(batch)) {
      return { events: [], complete: false, error: `PR #${pr} 的事件列表响应无效` };
    }
    if (batch.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
      return { events: [], complete: false, error: `PR #${pr} 的事件列表包含无效项` };
    }
    events.push(...batch);
    if (batch.length < 100) {
      return { events, complete: true, error: null };
    }
  }
  return {
    events: [],
    complete: false,
    error: `PR #${pr} 的事件列表超过 ${maxPages * 100} 条，无法完整核对合并时的标签状态`,
  };
}

function readHeadCheckRuns(gh, repo, head) {
  const runs = [];
  let totalCount = null;
  for (let page = 1; page <= 10; page += 1) {
    let res;
    try {
      res = gh(['api', `repos/${repo}/commits/${head}/check-runs?per_page=100&page=${page}`]);
    } catch (err) {
      return { runs: [], complete: false, error: `读不到当前 head 的检查列表（${String(err?.message ?? err).slice(0, 80)}）` };
    }
    if (!res || !Array.isArray(res.check_runs)) {
      return { runs: [], complete: false, error: '当前 head 的检查列表响应无效' };
    }
    if (res.total_count !== undefined) {
      if (!Number.isInteger(res.total_count) || res.total_count < 0) {
        return { runs: [], complete: false, error: '当前 head 的检查列表 total_count 无效' };
      }
      totalCount = res.total_count;
    } else if (totalCount === null) {
      if (res.check_runs.length >= 100) {
        return { runs: [], complete: false, error: '当前 head 的检查列表缺少 total_count 且已满页，无法确认完整' };
      }
      totalCount = runs.length + res.check_runs.length;
    }
    runs.push(...res.check_runs);
    if (res.check_runs.length < 100 || runs.length >= totalCount) break;
  }
  const complete = Number.isInteger(totalCount) && runs.length === totalCount;
  return { runs, complete, error: complete ? null : '当前 head 的检查列表不完整，无法核对审查机放行状态' };
}

/** 读取合并 head 上 PraiseWatch 的 local-review，并核对合并时审查档位标签。 */
/** @typedef {{repo?: string, pr?: number, head?: string, pull?: object, atMerge?: boolean}} ReviewTarget */
/**
 * @param {Function} gh
 * @param {ReviewTarget} [options]
 */
export function checkLocalReviewRecord(gh, { repo, pr, head, pull = null, atMerge = false } = {}) {
  if (typeof gh !== 'function' || !head) return { ok: false, reason: '缺少 GitHub 读取客户端或合并 head' };
  const { runs, complete, error } = readHeadCheckRuns(gh, repo, head);
  if (!complete || error) return { ok: false, reason: error || 'local-review 检查列表读取不完整' };
  const candidates = runs.filter((run) => run?.name === LOCAL_REVIEW_NAME && run?.app?.id === PRAISEWATCH_APP_ID && run.head_sha === head);
  if (!candidates.length) return { ok: false, reason: `合并 head ${head.slice(0, 7)} 没有 PraiseWatch local-review 检查` };
  const run = candidates.slice().sort((a, b) => (Number.isSafeInteger(b.id) ? b.id : 0) - (Number.isSafeInteger(a.id) ? a.id : 0))[0];
  const tier = LOCAL_REVIEW_TIER_RE.exec(String(run.external_id ?? ''))?.[1] ?? null;
  if (!tier || !['single', 'full'].includes(tier)) return { ok: false, reason: 'local-review 检查档位无效', checkRun: run };
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return { ok: false, reason: `local-review 检查未成功（status=${run.status ?? '未知'} conclusion=${run.conclusion ?? '未知'}）`, checkRun: run, tier };
  }
  let labels = Array.isArray(pull?.labels) ? pull.labels.map((item) => typeof item === 'string' ? item : item?.name).filter(Boolean) : [];
  if (atMerge) {
    const evRes = readIssueEvents(gh, repo, pr);
    if (!evRes.complete || evRes.error) return { ok: false, reason: evRes.error || '无法完整读取 PR 标签事件', checkRun: run, tier };
    const mergeMs = Date.parse(pull?.merged_at ?? '');
    if (!Number.isFinite(mergeMs)) return { ok: false, reason: 'PR 缺少有效合并时间，无法核对审查档位标签', checkRun: run, tier };
    const tierEvents = evRes.events.filter((event) => LOCAL_REVIEW_LABEL_SET.has(event?.label?.name));
    if (tierEvents.length > 0) {
      const active = new Set();
      for (const event of tierEvents) {
        const eventMs = Date.parse(event.created_at);
        if (!Number.isFinite(eventMs)) return { ok: false, reason: '审查档位标签事件时间无效', checkRun: run, tier };
        if (eventMs > mergeMs) continue;
        if (event.event === 'labeled') active.add(event.label.name);
        else if (event.event === 'unlabeled') active.delete(event.label.name);
      }
      if (active.size > 0 && (active.size !== 1 || !active.has(LOCAL_REVIEW_LABELS[tier]))) {
        return { ok: false, reason: `PR 合并时最后审查档位不是 ${LOCAL_REVIEW_LABELS[tier]}`, checkRun: run, tier };
      }
      if (active.size === 0 && tier !== 'full') return { ok: false, reason: 'PR 合并时审查档位已恢复默认，不能按 single 通过', checkRun: run, tier };
    }
  } else {
    const activeTier = labels.filter((name) => LOCAL_REVIEW_LABEL_SET.has(name));
    if (activeTier.length > 0 && (activeTier.length !== 1 || activeTier[0] !== LOCAL_REVIEW_LABELS[tier])) {
      return { ok: false, reason: `PR 当前审查档位不是 ${LOCAL_REVIEW_LABELS[tier]}`, checkRun: run, tier };
    }
  }
  const url = run.html_url ?? `https://github.com/${repo}/commit/${head}/checks?check_run_id=${run.id}`;
  return { ok: true, tier, checkRun: run, url, detail: `依据合并 head 上的 local-review 检查 ${url}（tier=${tier}，状态 completed/success，档位 ${LOCAL_REVIEW_LABELS[tier]}）` };
}

/**
 * 读取新 Mivo 仓 PR 的当前 head `review-pr` 检查与 PR 标签，并给出审查机放行判定。
 * atMerge=true 用于已合并 PR 的事后核查：分页读取 PR 事件列表以还原合并时刻的标签状态。
 * 任一步读取或响应异常都 fail-closed（approved=false）。
 */
export function readNewMivoReviewMachine(gh, {
  repo,
  pr,
  head,
  prData = null,
  atMerge = false,
  maxEventPages = MAX_EVENT_PAGES,
}) {
  if (!head) {
    return evaluateReviewMachine({ readError: '读不到 PR 当前 head，无法核对审查机放行状态' });
  }
  let pull = prData;
  if (!pull) {
    if (typeof gh !== 'function') {
      return evaluateReviewMachine({ readError: '缺少 GitHub 读取客户端，无法核对审查机放行状态' });
    }
    try {
      pull = gh(['api', `repos/${repo}/pulls/${pr}`]);
    } catch (err) {
      return evaluateReviewMachine({ readError: `读不到 PR #${pr} 信息（${String(err?.message ?? err).slice(0, 80)}）` });
    }
  }
  if (!pull || typeof pull !== 'object') {
    return evaluateReviewMachine({ readError: `PR #${pr} 信息响应无效，无法核对审查机放行状态` });
  }
  if (typeof gh !== 'function') {
    return evaluateReviewMachine({ readError: '缺少 GitHub 读取客户端，无法读取当前 head 的检查列表' });
  }
  const { runs, complete, error } = readHeadCheckRuns(gh, repo, head);
  if (!complete || error) {
    return evaluateReviewMachine({ complete, readError: error });
  }
  if (atMerge) {
    const evRes = readIssueEvents(gh, repo, pr, { maxPages: maxEventPages });
    if (!evRes.complete || evRes.error) {
      return evaluateReviewMachine({
        complete: false,
        readError: evRes.error || `无法完整读取 PR #${pr} 的事件列表`,
      });
    }
    return evaluateReviewMachine({
      checkRuns: runs,
      issueEvents: evRes.events,
      atMerge: true,
      mergedAt: pull.merged_at ?? null,
      head,
      baseRef: pull.base?.ref ?? null,
      complete: true,
      readError: null,
    });
  }
  return evaluateReviewMachine({
    checkRuns: runs,
    labels: pull.labels,
    head,
    baseRef: pull.base?.ref ?? null,
    complete,
    readError: error,
  });
}

function checkNewMivoPassRecord(list, { pr, head, reviewMachine }) {
  const rm = reviewMachine && typeof reviewMachine === 'object'
    ? reviewMachine
    : { approved: false, autoPassed: false, reason: '未核对新 Mivo 仓审查机放行状态' };
  const samePrPassEvents = list.filter((event) => PASS_RECORD_TYPES.has(event?.type) && event?.pr === pr);
  const onHead = samePrPassEvents.filter((event) => event.head === head);

  // 1) 本地审查通过（审查：通过）+ e2e 通过：涵盖自动放行与加急 admin 合并两处例外。
  const localMatched = onHead.find((event) => evaluateLocalPassNote(event.note).ok) ?? null;
  if (localMatched) {
    return {
      ok: true,
      missing: [],
      matched: localMatched,
      review_source: 'local',
      detail: `当前 head ${head.slice(0, 7)} 已有本地审查与 e2e 通过记录（${localMatched.type}）`,
    };
  }

  // 2) 审查机实际放行 + 当前 head 有 e2e 通过记录（且无未豁免失败词）。
  if (rm.approved) {
    const machineMatched = onHead.find((event) => {
      const ev = evaluatePassNote(event.note);
      return ev.e2e && !ev.failed;
    }) ?? null;
    if (machineMatched) {
      return {
        ok: true,
        missing: [],
        matched: machineMatched,
        review_source: 'review_machine',
        detail: `当前 head ${head.slice(0, 7)} 审查机已放行且已有 e2e 通过记录（${machineMatched.type}）`,
      };
    }
    if (onHead.length === 0) {
      const hasStale = samePrPassEvents.some((event) => {
        const ev = evaluatePassNote(event.note);
        return ev.e2e && !ev.failed;
      });
      const staleHint = hasStale ? '（仅在旧 head 上有记录，当前 head 变更后须重新记录）' : '';
      return {
        ok: false,
        missing: ['e2e'],
        matched: null,
        detail: `当前 head ${head.slice(0, 7)} 审查机已放行，但缺「e2e」通过记录${staleHint}：请用 event.mjs emit --type prereview 补记`,
      };
    }
    const evaluated = onHead.map((event) => ({ event, ev: evaluatePassNote(event.note) }));
    const informative = evaluated.filter(({ ev }) => ev.e2e || ev.failed || ev.review).at(-1) ?? evaluated.at(-1);
    const { ev } = informative;
    const missing = ev.e2e ? [] : ['e2e'];
    const reason = missing.length
      ? `缺「e2e」${ev.failed ? '（备注含不通过/失败结论）' : ''}`
      : '备注含不通过/失败结论，不能算作通过记录';
    return {
      ok: false,
      missing,
      matched: null,
      detail: `当前 head ${head.slice(0, 7)} 审查机已放行，但 ${informative.event.type} 记录不完整，${reason}：请用 event.mjs emit --type prereview 补记`,
    };
  }

  // 3) 审查机未放行（含受保护路径「自动放行」）：仍须本地审查（「审查：通过」）+ e2e 通过。
  const prefix = rm.autoPassed
    ? `当前 head ${head.slice(0, 7)} 的 ${rm.reason}`
    : `当前 head ${head.slice(0, 7)} 审查机未放行（${rm.reason ?? '未满足放行条件'}）`;

  if (onHead.length === 0) {
    const hasStale = samePrPassEvents.some((event) => evaluateLocalPassNote(event.note).ok);
    const staleHint = hasStale ? '（仅在旧 head 上有记录，当前 head 变更后须重新记录）' : '';
    return {
      ok: false,
      missing: ['审查', 'e2e'],
      matched: null,
      detail: rm.autoPassed
        ? `${prefix}，缺本地审查和「e2e」通过记录${staleHint}：请完成本地审查并用 event.mjs emit --type prereview 写明「审查：通过；e2e：通过」`
        : `${prefix}，且缺本地审查和「e2e」通过记录${staleHint}：请待审查机放行并补记「e2e：通过」，或走例外补记「审查：通过；e2e：通过」`,
    };
  }

  const evaluated = onHead.map((event) => ({ event, ev: evaluateLocalPassNote(event.note) }));
  const informative = evaluated.filter(({ ev }) => ev.review || ev.e2e || ev.failed).at(-1) ?? evaluated.at(-1);
  const { ev } = informative;
  const anyReview = evaluated.some(({ ev: item }) => item.review);
  const anyE2e = evaluated.some(({ ev: item }) => item.e2e);
  const missing = ev.missing.slice();
  let reason;
  if (missing.length) {
    const labelOf = (item) => (item === '审查' ? '本地「审查」' : `「${item}」`);
    reason = `缺${missing.map(labelOf).join('和')}`;
    if (ev.failed) reason += '（备注含不通过/失败结论）';
    else if (anyReview && anyE2e) reason += '（审查与 e2e 结论分散在不同事件里，须在同一条事件备注中同时写明）';
  } else {
    reason = '备注含不通过/失败结论，不能算作本地审查与「e2e」通过记录';
  }
  return {
    ok: false,
    missing,
    matched: null,
    detail: rm.autoPassed
      ? `${prefix}，${informative.event.type} 记录不完整，${reason}：请补齐后用 event.mjs emit --type prereview 写明「审查：通过；e2e：通过」`
      : `${prefix}，且 ${informative.event.type} 记录不完整，${reason}：请待审查机放行（review-pr 通过且带 mivo-review:merge-ready 标签），或走例外补记「审查：通过；e2e：通过」`,
  };
}

/**
 * 核对给定 PR 的当前 head 上，是否满足「审查」和「e2e」通过要求：
 * - 新 Mivo 仓（xindong/cindy-mivo-plugin）：当前 head 审查机放行（review-pr success、标题不含「自动放行」、PR 带 mivo-review:merge-ready）
 *   + e2e 通过记录即通过；受保护路径「自动放行」与加急 admin 合并两处例外仍须本地「审查：通过」+「e2e：通过」。
 * - 其他仓与老 Mivo 仓：须在同一条 verdict_pass / prereview 事件中写明审查与 e2e 通过。
 * 返回 { ok, missing, matched, detail }。
 */
/**
 * @param {object[]} events
 * @param {ReviewTarget & {reviewMachine?: object, gh?: Function}} [options]
 */
export function checkPassRecord(events, { pr, head, repo = null, reviewMachine = null, gh = null, pull = null, atMerge = false } = {}) {
  const list = Array.isArray(events) ? events : [];
  if (!head) {
    return {
      ok: false,
      missing: ['审查', 'e2e'],
      matched: null,
      detail: '读不到 PR 当前 head，无法核对「审查」和「e2e」通过记录',
    };
  }
  if (isNewMivoRepo(repo)) {
    return checkNewMivoPassRecord(list, { pr, head, reviewMachine });
  }
  const localReview = checkLocalReviewRecord(gh, { repo, pr, head, pull, atMerge });
  if (localReview.ok) {
    return { ok: true, missing: [], matched: null, review_source: 'local-review', detail: localReview.detail };
  }
  const samePrPassEvents = list.filter((event) => PASS_RECORD_TYPES.has(event?.type) && event?.pr === pr);
  const onHead = samePrPassEvents.filter((event) => event.head === head);
  const matched = onHead.find((event) => hasReviewAndE2e(event.note)) ?? null;
  if (matched) {
    return {
      ok: true,
      missing: [],
      matched,
      detail: `当前 head ${head.slice(0, 7)} 已有审查与 e2e 通过记录（${matched.type}）`,
    };
  }
  if (onHead.length === 0) {
    const hasStale = samePrPassEvents.some((event) => hasReviewAndE2e(event.note));
    const staleHint = hasStale ? '（仅在旧 head 上有记录，当前 head 变更后须重新记录）' : '';
    return {
      ok: false,
      missing: ['审查', 'e2e'],
      matched: null,
      detail: `当前 head ${head.slice(0, 7)} 缺「审查」和「e2e」通过记录${staleHint}：请用 event.mjs emit --type prereview 补记`,
    };
  }
  // 当前 head 上已有 verdict_pass / prereview 事件，但没有单条同时写明审查与 e2e 通过。
  // 优先看最近一条写了审查、e2e 或失败结论的记录，以便准确报出缺「审查」还是缺「e2e」。
  const evaluated = onHead.map((event) => ({ event, ev: evaluatePassNote(event.note) }));
  const informative = evaluated.filter(({ ev }) => ev.review || ev.e2e || ev.failed).at(-1) ?? evaluated.at(-1);
  const { ev } = informative;
  const anyReview = evaluated.some(({ ev: item }) => item.review);
  const anyE2e = evaluated.some(({ ev: item }) => item.e2e);
  const missing = ev.missing.slice();
  let reason;
  if (missing.length) {
    reason = `缺${missing.map((item) => `「${item}」`).join('和')}`;
    if (ev.failed) reason += '（备注含不通过/失败结论）';
    else if (anyReview && anyE2e) reason += '（审查与 e2e 结论分散在不同事件里，须在同一条事件备注中同时写明）';
  } else {
    reason = '备注含不通过/失败结论，不能算作「审查」和「e2e」通过记录';
  }
  return {
    ok: false,
    missing,
    matched: null,
    detail: `当前 head ${head.slice(0, 7)} 的 ${informative.event.type} 记录不完整，${reason}：请用 event.mjs emit --type prereview 补记`,
  };
}
