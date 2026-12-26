// @ts-check
// closeout.mjs — 收尾清单与已合并子 PR 审测记录的共用核对（approve-exec 交接前只读自检与 build-accept/accept.mjs 共用）。
import { parseIssueRef } from './issue.mjs';
import { checkPassRecord, isNewMivoRepo, readNewMivoReviewMachine } from './pass-record.mjs';

/** 收尾清单五步，顺序即 lead / direct 的收尾顺序。 */
export const CLOSEOUT_STEPS = Object.freeze({
  deploy: '部署',
  first_run: '首轮证据',
  schedules_deleted: '删定时任务',
  worktree_cleaned: '清工作树',
  archived: '归档',
});

/** BUILD 退回与 lead/direct 退回后重交的统一说明。 */
export const RESUBMIT_INSTRUCTION = '补证写进 issue 评论，再只发一条 `[批准执行] 交接验收 · 第 N 次 <ref>` 重交；不发没带 4 种前缀的消息，每次退回后只发这一条';

const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

// 只读组合部署与首轮。旧清单仍按原协议校验，缺少运行信息不推断成功。
export function runtimeEvidence(entry, mergeCommit) {
  const deploy = entry?.deploy ?? {};
  const run = entry?.first_run ?? {};
  const expected = deploy.expected_version ?? mergeCommit;
  const actual = deploy.actual_version;
  const isSha = value => nonEmpty(value) && /^[a-f0-9]{7,40}$/i.test(value);
  const matches = value => {
    if (!nonEmpty(value) || !nonEmpty(expected)) return false;
    if (!isSha(expected)) return /^v?\d+(?:\.\d+){1,3}$/.test(expected) && value === expected;
    const full = mergeCommit ?? expected;
    return isSha(full) && isSha(value) && full.toLowerCase().startsWith(expected.toLowerCase()) &&
      full.toLowerCase().startsWith(value.toLowerCase());
  };
  const loaded = deploy.status === 'done' && deploy.loaded === true &&
    matches(actual) && nonEmpty(deploy.source);
  const sameTarget = nonEmpty(deploy.environment) && run.environment === deploy.environment;
  const current = loaded && sameTarget && matches(run.version) && run.status === 'done' &&
    Date.parse(run.checked_at) >= Date.parse(deploy.checked_at) && nonEmpty(run.source);
  const ran = current && deploy.enabled === true && run.mode === 'real' && run.online === true &&
    Number.isSafeInteger(run.input_count) && run.input_count > 0 && ['executor', 'lead', 'build', 'user', 'service'].includes(run.actor);
  const effect = ran && Number.isSafeInteger(run.output_count) && run.output_count >= 0 && run.passed === true;
  return {
    environment: deploy.environment ?? null, expected_version: expected ?? null,
    actual_version: actual ?? null, enabled: deploy.enabled ?? null,
    loaded, ran, effect, input_count: run.input_count ?? null, output_count: run.output_count ?? null,
    actor: run.actor ?? null, source: run.source ?? null, checked_at: run.checked_at ?? null,
    check_at: run.check_at ?? null, check_how: run.check_how ?? null,
    rollback: deploy.rollback ?? null,
    status: run.status === 'not_needed' ? '不适用' : effect ? '效果已核实' :
      ran ? '已运行，效果待核' : loaded ? '已加载，运行待核' : '加载待核',
  };
}

/** 校验单步收尾记录（部署、首轮证据、删定时任务、清工作树、归档）。 */
export function stepProblems(prRef, key, step) {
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

/** 本 run 的定时任务归属白名单：章程 lead 会话、各子 issue 派发过的会话，以及本 run 的已合并子 PR。 */
export function buildRunWhitelist({ charter, merged, eventsFor }) {
  const sessions = new Set();
  if (charter?.lead_session) {
    // 章程存 <deviceId>::<会话 id>，派发事件和定时任务里常是裸会话 id，两种都认。
    sessions.add(charter.lead_session);
    sessions.add(charter.lead_session.split('::').at(-1));
  }
  for (const item of new Set((merged ?? []).map(({ item: ref }) => ref))) {
    for (const event of eventsFor(item)) {
      if (event?.type === 'dispatch' && event.session) sessions.add(event.session);
    }
  }
  return { sessions, prs: new Set((merged ?? []).map(({ ref: prRef }) => prRef.toLowerCase())) };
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
  const sessions = whitelist?.sessions ?? new Set();
  const prSet = whitelist?.prs ?? new Set();
  for (const { ref: prRef } of merged ?? []) {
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
          } else if (!sessions.has(owner) && !prSet.has(owner.toLowerCase())) {
            problems.push(`${prRef} 的「删定时任务」${item.id} 的 owner ${owner} 不在本 run 的会话和 PR 白名单里`);
          }
        }
      }
    }
  }
  return problems;
}

/** 已合并子 PR 事后/交接前审测核查：合并 head 等于 lead 最新判定（direct 为 prereview）的 head，且该 head 有审查与 e2e 通过的记录。 */
export function auditMergedPrEntries({ merged, direct = false, eventsFor, gh = null }) {
  const kind = direct ? 'prereview' : 'verdict_pass';
  const problems = [];
  for (const { item, ref: prRef, head, pull = null } of merged ?? []) {
    const { repo, number } = parseIssueRef(prRef);
    const events = eventsFor(item);
    let pullData = pull;
    if (gh && (!pullData || typeof pullData !== 'object' || !pullData.merged_at)) {
      try { pullData = gh(['api', `repos/${repo}/pulls/${number}`]); } catch { pullData = pull; }
    }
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
      ? readNewMivoReviewMachine(gh, { repo, pr: number, head, prData: pull, atMerge: true })
      : null;
    const pass = checkPassRecord(events, { pr: number, head, repo, reviewMachine, gh, pull: pullData, atMerge: true });
    if (!pass.ok) {
      problems.push({
        pr: prRef,
        problem: newMivo
          ? `合并 head ${head} 上审查与 e2e 核查不通过`
          : `合并 head ${head} 上没有审查与 e2e 通过的记录`,
        evidence: pass.detail || (newMivo
          ? pass.detail
          : `${item} 在该 head 上的事件备注都没写「审查：通过」和「e2e：通过」`),
      });
    }
  }
  return problems;
}

/** 只读展示已合并子 PR 的审测依据，供 accept inspect 输出可核查的 local-review 链接。 */
/** @param {{merged?: object[], gh?: Function, eventsFor?: (item: string) => object[]}} [options] */
export function mergedPrPassEvidence({ merged, gh = null, eventsFor = () => [] } = {}) {
  return (merged ?? []).map(({ item, ref: prRef, head, pull = null }) => {
    const { repo, number } = parseIssueRef(prRef);
    let pullData = pull;
    if (gh && (!pullData || typeof pullData !== 'object' || !pullData.merged_at)) {
      try { pullData = gh(['api', `repos/${repo}/pulls/${number}`]); } catch { pullData = pull; }
    }
    let events = [];
    try { events = eventsFor(item); } catch { events = []; }
    const pass = checkPassRecord(events, { pr: number, head, repo, gh, pull: pullData, atMerge: true });
    return {
      pr: prRef, head, ok: pass.ok,
      detail: pass.detail ?? '未找到合并 head 上的 local-review 依据',
      ...(pass.review_source === 'local-review' ? { source: 'local-review' } : {}),
    };
  });
}

/** 规范化交接证据里的自动化删除清单（非空字符串或非空字符串数组）；缺失或空返回 null。 */
export function normalizeAutomationCleanup(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  }
  if (Array.isArray(raw)) {
    const items = raw.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
    return items.length ? items.join('；') : null;
  }
  return null;
}
