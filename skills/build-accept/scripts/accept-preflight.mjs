#!/usr/bin/env node
// accept-preflight.mjs — BUILD 总 issue 验收 0-token 只读一键预检脚本（PraiseZhu/ai-workspace#352）。
// 严格只读：不删除任何工作树/分支/定时任务，不修改仓库文件，不调用 accept.mjs --apply，不向 GitHub 发送任何写请求。
//
// CLI:
//   node skills/build-accept/scripts/accept-preflight.mjs --issue <owner/repo#号>
//     [--sync-report <path>] [--repo-dir <owner/repo=path>]... [--projects-root <dir>]
//     [--no-repo-discovery] [--result <result.json>] [--expected-commit <sha>]
//     [--gh-fixture <path>] [--owner <login>] [--now <ISO>] [--format <json|summary>]
//
// 退出码：
//   0 = 预检完成且全绿就绪（ready === true）
//   1 = 预检完成但存在阻塞、告警、缺同步/残留或结构未齐（ready === false）
//   2 = 参数错误或 GitHub/输入读取失败（fail-closed，stdout 仍输出结构化 JSON 错误）
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHARTER_MARK_RE, selectCharter } from '../../approve-exec/scripts/charter.mjs';
import {
  capSummaryLines,
  createReadOnlyGh,
  inspectFleetSync,
  inspectLocalRepos,
  parseRepoDirSpecs,
  resolveRepoDirs,
  sanitizeOutput,
  sanitizeSessionRef,
  sanitizeText,
} from '../../approve-exec/scripts/closeout-preflight.mjs';
import { buildRunWhitelist } from '../../approve-exec/scripts/lib/closeout.mjs';
import { isMain, nowIso } from '../../approve-exec/scripts/lib/common.mjs';
import { ghRunner, readIssue, readComments } from '../../approve-exec/scripts/lib/github.mjs';
import { LAYER_LEVEL, MANUAL_LAYERS, parseIssueRef } from '../../approve-exec/scripts/lib/issue.mjs';
import { selectChildEvents } from '../../approve-exec/scripts/lib/reconcile-rules.mjs';
import { deviceAliasForId, isRawAddress, parseLeadSessionRef } from '../../approve-exec/scripts/lib/session-ref.mjs';
import {
  auditMergedPrs,
  CLOSEOUT_MIGRATION,
  closeoutProblems,
  history,
  inspect,
  postLaunchProblem, acceptanceEvidence, drillSteps, readAcceptanceCheckboxes,
} from './accept.mjs';
import {
  VERIFICATION_VERSION,
  evaluateVerificationBundle,
  hasVerificationProvenanceInput,
  parseHandoffVerification,
} from './lib/verification.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DEPLOY_TARGETS_PATH = resolve(SCRIPT_DIR, '../deploy-targets.json');

export const ACCEPT_PREFLIGHT_SCHEMA = 'build-accept/accept-preflight@1';

const TRUSTED_AUTHORS = new Set(['praisezhu', 'praisebuild[bot]']);
const DEVICE_LAYERS = new Set(['cindy-mac', 'cindy-windows', 'cindy-linux']);
const VALID_VERDICT_RESULTS = new Set(['通过', '不通过', '人工手测', '上线后核']);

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

const PAID_ONLY_LAYERS = new Set(['paid']);
const KNOWN_LAYERS = new Set([...Object.keys(LAYER_LEVEL), ...MANUAL_LAYERS]);
const LAYER_ANCHOR_RE = /验证[：:][ \t]*/;
const LAYER_SEP_RE = /^(?:[ \t]*[、,，/+][ \t]*|[ \t]+)/;
const LAYER_TOKEN_RE = /^([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9_=-]|\.[A-Za-z0-9_-])/;

// Keep layer & visual-only detection strictly identical to skills/build-accept/scripts/accept.mjs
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

function hasPaidLayer(layer, text) {
  return PAID_ONLY_LAYERS.has(layer) || extractLayers(text).some((l) => PAID_ONLY_LAYERS.has(l));
}

function validateAuditOverrides(input, auditProblems = []) {
  const problems = [];
  if (input.audit_overrides === undefined) return problems;
  if (!Array.isArray(input.audit_overrides)) {
    problems.push('audit_overrides 必须是数组');
    return problems;
  }
  const known = new Map((auditProblems ?? []).map(({ pr }) => [String(pr).toLowerCase(), pr]));
  const seen = new Set();
  for (const override of input.audit_overrides) {
    if (!override || typeof override !== 'object' || Array.isArray(override)) {
      problems.push('audit_overrides 每项必须是对象');
      continue;
    }
    const prRaw = typeof override.pr === 'string' ? override.pr.trim() : '';
    if (!prRaw) {
      problems.push('audit_overrides 每项缺非空 pr');
      continue;
    }
    if (typeof override.reason !== 'string' || !override.reason.trim()) {
      problems.push(`${prRaw} 的 audit_override 缺非空 reason`);
    }
    if (typeof override.evidence !== 'string' || !override.evidence.trim()) {
      problems.push(`${prRaw} 的 audit_override 缺非空 evidence`);
    }
    const key = prRaw.toLowerCase();
    const canonical = known.get(key);
    if (!canonical) {
      problems.push(`audit_overrides 的 ${prRaw} 没有对应的子 PR 核查不通过项`);
      continue;
    }
    if (seen.has(key)) {
      problems.push(`${canonical} 的 audit_override 重复`);
      continue;
    }
    seen.add(key);
  }
  return problems;
}

export function validateResultPrecheck(input, {
  inspectData,
  merged,
  whitelist,
  auditProblems = [],
  authorization,
  authorizationHost,
  now = Date.now(),
  originals = null,
  readOriginal = null,
  handoffVerification = null,
  priorVerdicts = null,
}) {
  const problems = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { checked: true, ok: false, problems: ['result.json 顶层必须是 JSON 对象'] };
  }
  if (input.closeout_schema === undefined) {
    problems.push(CLOSEOUT_MIGRATION);
  } else if (input.closeout_schema !== 1) {
    problems.push(`不认识的 closeout_schema：${input.closeout_schema}（只认 1）`);
  }
  if (input.verification_schema !== undefined && input.verification_schema !== VERIFICATION_VERSION) {
    problems.push(`不认识的 verification_schema：${input.verification_schema}（只认 ${VERIFICATION_VERSION}）`);
  }
  if (input.revision !== inspectData.revision) {
    problems.push(`revision 不匹配（文件=${String(input.revision ?? '缺失').slice(0, 12)}，当前=${String(inspectData.revision ?? '').slice(0, 12)}）`);
  }
  const scItems = Array.isArray(inspectData.sc) ? inspectData.sc : [];
  if (!Array.isArray(input.sc) || input.sc.length !== scItems.length) {
    problems.push(`sc 条数需覆盖全部 ${scItems.length} 条验收项（当前 ${Array.isArray(input.sc) ? input.sc.length : 0} 条）`);
  }
  const rows = new Map((Array.isArray(input.sc) ? input.sc : []).map((row) => [row?.id, row]));
  for (const item of scItems) {
    const row = rows.get(item.id);
    if (!row || typeof row.evidence !== 'string' || !row.evidence.trim()) {
      problems.push(`${item.id} 缺结论或非空 evidence`);
      continue;
    }
    if (!VALID_VERDICT_RESULTS.has(row.result)) {
      problems.push(`${item.id} 结论无效（当前：${row.result}），只能填通过/不通过/人工手测/上线后核`);
      continue;
    }
    if (row.result === '通过' || row.result === '上线后核') {
      if (hasPaidLayer(item.layer, item.text)) {
        problems.push(`${item.id}（paid）涉及付费操作，只能填人工手测或不通过`);
      }
    }
    let extra;
    try {
      extra = acceptanceEvidence(item, row, inspectData.revision, now, authorization,
        { root: inspectData.root, authorizationHost });
    } catch (error) {
      problems.push(error.message);
      continue;
    }
    if (row.result === '通过' && DEVICE_LAYERS.has(item.layer) && !extra.images) {
      if (row.evidence_kind !== 'auto' || typeof row.evidence_source !== 'string' || !row.evidence_source.trim()) {
        problems.push(`${item.id}（${item.layer}）填通过时须提供 evidence_kind: "auto" 与非空 evidence_source`);
      }
    }
    if (row.result === '上线后核') {
      const problem = postLaunchProblem(item.id, row);
      if (problem) problems.push(problem);
    }
    if (row.result === '不通过' && (typeof row.problem !== 'string' || !row.problem.trim())) {
      problems.push(`${item.id}（不通过）须填写非空 problem`);
    }
  }
  let verification = null;
  if (hasVerificationProvenanceInput(input, { handoffVerification, originals, readOriginal })) {
    verification = evaluateVerificationBundle({
      rootRef: inspectData.root,
      revision: inspectData.revision,
      mergedPrs: merged,
      scItems,
      rows: Array.isArray(input.sc) ? input.sc : [],
      claimant: 'build',
      evidenceRecords: Array.isArray(input.evidence_records) ? input.evidence_records : [],
      originals,
      readOriginal,
      requireOriginal: true,
      handoffVerification,
      priorVerdicts,
      correction: input.correction ?? null,
    });
    if (!verification.ok) {
      for (const p of verification.problems) {
        problems.push(p.message);
      }
    }
  }
  if (input.closeout_schema === 1) {
    problems.push(...closeoutProblems(input.closeout, merged, whitelist));
  }
  problems.push(...validateAuditOverrides(input, auditProblems));
  return {
    checked: true,
    ok: problems.length === 0,
    ...(verification ? { verification } : {}),
    problems,
  };
}

export function runAcceptPreflight({
  gh,
  issueRef,
  now = nowIso(),
  syncReportPath = null,
  repoDirs = [],
  projectsRoot = join(homedir(), 'AI-Agent', 'Claude', 'projects'),
  discoverRepos = true,
  deployTargetsPath = DEFAULT_DEPLOY_TARGETS_PATH,
  resultPath = null,
  resultData = null,
  originalsPath = null,
  originalsData = null,
  authorizationHost,
  readOriginal = null,
  expectedCommit = null,
  env = process.env,
  homeDir = homedir(),
  exec = spawnSync,
} = {}) {
  if (!issueRef) throw new Error('缺少 --issue <owner/repo#号>');
  const parsedRoot = parseIssueRef(issueRef);
  const roGh = createReadOnlyGh(gh);

  // 1. Run read-only accept.mjs inspect()
  const inspectData = inspect(roGh, parsedRoot.ref);
  const rootComments = readComments(roGh, `repos/${parsedRoot.repo}/issues/${parsedRoot.number}/comments`);
  const charter = selectCharter(rootComments, TRUSTED_AUTHORS, { resolveRemote: true });
  const remoteDeviceAlias = charterRemoteDeviceAlias(rootComments, charter);
  const childOpts = { resolveRemote: true, ...(remoteDeviceAlias ? { remoteDeviceAlias } : {}) };

  const eventsCache = new Map();
  const eventsFor = (itemRef) => {
    const key = itemRef.toLowerCase();
    if (!eventsCache.has(key)) {
      const parsed = parseIssueRef(itemRef);
      const comments = key === parsedRoot.ref.toLowerCase()
        ? rootComments
        : readComments(roGh, `repos/${parsed.repo}/issues/${parsed.number}/comments`);
      eventsCache.set(key, selectChildEvents(comments, parsed.ref, TRUSTED_AUTHORS, childOpts));
    }
    return eventsCache.get(key);
  };

  const standalone = inspectData.standalone === true;
  const tasks = standalone
    ? [{ ref: inspectData.root, state: inspectData.state, reason: null, prs: inspectData.prs ?? [] }]
    : [...(inspectData.children ?? []), ...(inspectData.prs?.length
      ? [{ ref: inspectData.root, state: 'closed', reason: null, prs: inspectData.prs }] : [])];

  const reposSet = new Set([parsedRoot.repo]);
  const mergedPrs = [];
  const details = new Map();
  const openChildren = [];
  const openPrs = [];

  for (const task of tasks) {
    const parsedTask = parseIssueRef(task.ref);
    reposSet.add(parsedTask.repo);
    if (!standalone && task.state !== 'closed') {
      openChildren.push(task.ref);
    }
    for (const pr of task.prs ?? []) {
      const parsedPr = parseIssueRef(pr.ref);
      reposSet.add(parsedPr.repo);
      if (pr.merged) {
        // Re-read PR detail from memoized read-only cache (0 extra API calls) so merged_at & merge_commit_sha are available for sync staleness/alignment.
        let prDetail = null;
        try {
          prDetail = roGh(['api', `repos/${parsedPr.repo}/pulls/${parsedPr.number}`]);
        } catch { /* ignore if unavailable in synthetic minimal fixture */ }
        if (prDetail) details.set(pr.ref, prDetail);
        mergedPrs.push({
          item: task.ref,
          repo: parsedPr.repo,
          number: parsedPr.number,
          ref: pr.ref,
          head: pr.head ?? prDetail?.head?.sha ?? null,
          merged_at: prDetail?.merged_at ?? null,
          merge_commit_sha: prDetail?.merge_commit_sha ?? null,
          url: pr.url ?? prDetail?.html_url ?? null,
        });
      } else if (pr.state === 'open') {
        openPrs.push(pr.ref);
      }
    }
  }

  const unlinkedChildren = inspectData.unlinked_children ?? [];
  const allChildrenClosed = standalone ? true : openChildren.length === 0;
  const allPrsClosed = openPrs.length === 0;
  const issueStatusIssues = [];
  if (inspectData.state !== 'open' && !inspectData.ready) {
    issueStatusIssues.push(`总 issue ${inspectData.root} 当前状态为 ${inspectData.state}（非 open，仅做只读复核）`);
  }
  if (openChildren.length > 0) {
    issueStatusIssues.push(`仍有 ${openChildren.length} 个未关闭子 issue：${openChildren.join('、')}`);
  }
  if (openPrs.length > 0) {
    issueStatusIssues.push(`仍有 ${openPrs.length} 个未关闭 PR：${openPrs.join('、')}`);
  }
  if (unlinkedChildren.length > 0) {
    issueStatusIssues.push(`发现 ${unlinkedChildren.length} 个漏挂子 issue：${unlinkedChildren.map((c) => c.ref).join('、')}`);
  }
  if (mergedPrs.length === 0) {
    issueStatusIssues.push(`${inspectData.root} 下没有已合并的任务 PR`);
  }

  // 2. Five-device sync report alignment
  const repos = [...reposSet].sort((a, b) => a.localeCompare(b));
  const cliRepoMap = parseRepoDirSpecs(repoDirs, repos.length === 1 ? repos[0] : null);
  const repoDirMap = resolveRepoDirs(repos, {
    cliRepoDirs: cliRepoMap,
    projectsRoot,
    discover: discoverRepos,
    deployTargetsPath,
    homeDir,
    exec,
  });

  const fleetSync = inspectFleetSync({
    syncReportPath,
    repos,
    expectedCommit,
    mergedPrs,
    repoDirMap,
    env,
    homeDir,
    exec,
  });

  // 3. Local target repo worktrees & residual branches (strictly read-only)
  const localGit = inspectLocalRepos(repos, {
    repoDirMap,
    mergedPrs,
    exec,
    homeDir,
  });

  // 4. accept.mjs structural pre-validation (strictly read-only)
  const whitelist = buildRunWhitelist({ charter, merged: mergedPrs, eventsFor });
  const latestHandoff = (inspectData.handoffs ?? []).at(-1) ?? null;
  const closeoutInfo = inspectData.closeout ?? null;

  let closeoutProblemList = [];
  if (!latestHandoff) {
    closeoutProblemList = ['尚未收到 lead 的交接验收评论（[批准执行] 交接验收）'];
  } else if (!closeoutInfo || closeoutInfo.schema !== 1) {
    closeoutProblemList = [closeoutInfo?.migration || CLOSEOUT_MIGRATION];
  } else {
    closeoutProblemList = closeoutProblems(closeoutInfo.closeout, mergedPrs, whitelist);
  }

  const auditProblems = auditMergedPrs(
    { comments: rootComments, root: parsedRoot, standalone },
    mergedPrs.map(pr => ({ ...pr, pull: details.get(pr.ref) })),
    eventsFor,
    roGh,
  );

  let resolvedOriginals = originalsData;
  let originalsReadError = null;
  if (resolvedOriginals === null && originalsPath) {
    try {
      resolvedOriginals = JSON.parse(readFileSync(originalsPath, 'utf8'));
    } catch (err) {
      originalsReadError = `无法读取或解析 --originals 文件：${err.message}`;
    }
  }

  const handoffVerification = inspectData.handoff_verification
    ?? parseHandoffVerification(latestHandoff?.body);
  const priorVerdicts = history(rootComments).verdicts;

  let resultValidation = { checked: false, ok: true, problems: [] };
  if (originalsReadError) {
    resultValidation = {
      checked: true,
      ok: false,
      problems: [originalsReadError],
    };
  } else if (resultData !== null || resultPath) {
    let parsedInput = resultData;
    if (parsedInput === null && resultPath) {
      try {
        parsedInput = JSON.parse(readFileSync(resultPath, 'utf8'));
      } catch (err) {
        resultValidation = {
          checked: true,
          ok: false,
          problems: [`无法读取或解析 --result 文件：${err.message}`],
        };
      }
    }
    if (parsedInput !== null) {
      resultValidation = validateResultPrecheck(parsedInput, {
        inspectData,
        merged: mergedPrs,
        whitelist,
        authorization: charter?.authorization, authorizationHost, now,
        auditProblems,
        originals: resolvedOriginals,
        readOriginal,
        handoffVerification,
        priorVerdicts,
      });
    }
  }

  const scItems = (inspectData.sc ?? []).map((item) => ({
    id: item.id,
    layer: item.layer,
    manual: Boolean(item.manual),
    allow_auto_evidence: Boolean(item.allow_auto_evidence),
  }));

  const acceptCheckIssues = [];
  if (!inspectData.ready) {
    acceptCheckIssues.push(inspectData.state === 'open'
      ? 'accept.mjs inspect 判未就绪（存在未关子 issue/PR 或漏挂子项）'
      : `accept.mjs inspect 判未就绪（总 issue 状态为 ${inspectData.state}）`);
  }
  acceptCheckIssues.push(...closeoutProblemList);
  for (const ap of auditProblems) {
    acceptCheckIssues.push(`子 PR 核查不通过（${ap.pr}）：${ap.problem}`);
  }
  if (resultValidation.checked && !resultValidation.ok) {
    acceptCheckIssues.push(...resultValidation.problems);
  }

  const acceptCheckOk = Boolean(inspectData.ready)
    && closeoutProblemList.length === 0
    && auditProblems.length === 0
    && (!resultValidation.checked || resultValidation.ok);

  const allIssues = [
    ...issueStatusIssues,
    ...fleetSync.issues,
    ...localGit.issues,
    ...acceptCheckIssues.filter((msg) => !issueStatusIssues.includes(msg)),
  ];
  const uniqueIssues = [...new Set(allIssues)];
  const warnings = [];
  if (fleetSync.degraded) {
    warnings.push(`同步报告降级提示：${fleetSync.error}`);
  }

  const ready = inspectData.ready === true
    && issueStatusIssues.length === 0
    && fleetSync.ok === true
    && localGit.ok === true
    && acceptCheckOk === true;

  const rawSummaryLines = [
    `[验收预检] ${inspectData.root}（rev=${String(inspectData.revision ?? '').slice(0, 8)}）：${ready ? '全绿就绪（可进 accept.mjs 裁决）' : `存在 ${uniqueIssues.length} 项缺口/告警`}`,
    `合并状态：状态=${inspectData.state}，子项 ${tasks.length - openChildren.length}/${tasks.length} 已关，已合 PR ${mergedPrs.length} 个，漏挂 ${unlinkedChildren.length} 个`,
    `五机同步：${fleetSync.present ? `status=${fleetSync.status}，在线 ${fleetSync.online_devices.length} 台，自检 fail=${fleetSync.selfcheck.fail}，提交对齐=${fleetSync.commit_alignment.aligned ? '是' : '否'}` : '缺失（降级告警，不可静默通过）'}`,
    `本地残留：工作树 ${localGit.residual_worktree_count} 个（脏 ${localGit.dirty_worktree_count}）${localGit.dirty_main_count ? `、主检出脏 ${localGit.dirty_main_count}` : ''}，分支 ${localGit.residual_branch_count} 个，缺目录 ${localGit.missing_repos.length} 个`,
    `结构校验：交接=${latestHandoff ? `第${latestHandoff.number}次` : '无'}，closeout=${closeoutInfo?.schema === 1 ? (closeoutProblemList.length ? `缺${closeoutProblemList.length}项` : '齐') : '缺失/旧格式'}，PR审测=${auditProblems.length ? `不通过${auditProblems.length}` : '通过'}，SC=${scItems.length}条`,
    ...(resultValidation.checked ? [`结果预检：${resultValidation.ok ? '通过' : `不通过（${resultValidation.problems.length} 项）`}`] : []),
    ...uniqueIssues.slice(0, 4).map((item) => `缺项：${item}`),
  ];
  const summaryLines = capSummaryLines(rawSummaryLines, 10);

  const payload = {
    schema: ACCEPT_PREFLIGHT_SCHEMA,
    ok: true,
    ready,
    read_only: true,
    checked_at: now,
    issue: inspectData.root,
    issues: uniqueIssues,
    warnings,
    issue_status: {
      root: inspectData.root,
      state: inspectData.state,
      standalone,
      revision: inspectData.revision,
      repos,
      all_children_closed: allChildrenClosed,
      all_prs_closed: allPrsClosed,
      merged_pr_count: mergedPrs.length,
      open_children: openChildren,
      open_prs: openPrs,
      unlinked_children: unlinkedChildren.map((c) => ({ ref: c.ref, state: c.state, url: c.url })),
      children: tasks.map((t) => ({
        ref: t.ref,
        state: t.state,
        reason: t.reason ?? null,
        prs: (t.prs ?? []).map((p) => ({
          ref: p.ref,
          state: p.state,
          merged: Boolean(p.merged),
          head: p.head ?? null,
          url: p.url ?? null,
        })),
      })),
      lead_session: sanitizeSessionRef(inspectData.lead?.lead_session ?? null),
      acceptance_count: inspectData.acceptance_count,
      failure_count: inspectData.failure_count,
      latest_verdict: inspectData.latest_verdict,
      issues: issueStatusIssues,
    },
    fleet_sync: fleetSync,
    local_git: localGit,
    accept_check: {
      ok: acceptCheckOk,
      inspect_ready: Boolean(inspectData.ready),
      has_handoff: Boolean(latestHandoff),
      latest_handoff: latestHandoff
        ? { number: latestHandoff.number, url: latestHandoff.url, created_at: latestHandoff.created_at }
        : null,
      closeout_schema: closeoutInfo?.schema ?? null,
      closeout_problems: closeoutProblemList,
      merged_pr_audit: auditProblems,
      ...(handoffVerification ? { handoff_verification: handoffVerification } : {}),
      ...(inspectData.corrections ? { corrections: inspectData.corrections } : {}),
      sc_summary: {
        total: scItems.length,
        manual_count: scItems.filter((s) => s.manual && !s.allow_auto_evidence).length,
        auto_eligible_count: scItems.filter((s) => !s.manual || s.allow_auto_evidence).length,
        items: scItems,
      },
      result_validation: resultValidation,
      issues: acceptCheckIssues,
    },
    summary_lines: summaryLines,
    summary: summaryLines.join('\n'),
  };

  return sanitizeOutput(payload, undefined, {
    preserveHex64Paths: new Set([
      'issue_status.revision',
      'accept_check.result_validation.verification.sc_results.records.version',
      'accept_check.result_validation.verification.sc_results.stale_records.version',
      'accept_check.result_validation.verification.sc_results.by_actor.executor.cited_records.version',
      'accept_check.result_validation.verification.sc_results.by_actor.lead.cited_records.version',
      'accept_check.result_validation.verification.sc_results.by_actor.build.cited_records.version',
      'accept_check.result_validation.verification.sc_results.by_actor.user.cited_records.version',
      'accept_check.result_validation.verification.by_actor.executor.cited_records.version',
      'accept_check.result_validation.verification.by_actor.lead.cited_records.version',
      'accept_check.result_validation.verification.by_actor.build.cited_records.version',
      'accept_check.result_validation.verification.by_actor.user.cited_records.version',
      'accept_check.handoff_verification.sc_results.records.version',
    ]),
  });
}

// ── CLI ──────────────────────────────────────────────────────────────────────

export function dispatchDrills(body) {
  const { items } = readAcceptanceCheckboxes(body);
  if (!items.length) throw new Error('派单前未读到验收项');
  return items.map(item => ({ id: item.id, steps: drillSteps(item) })).filter(r => r.steps);
}

export function parseAcceptPreflightCliArgs(argv) {
  const opts = {
    issue: null,
    syncReport: null,
    repoDirs: [],
    projectsRoot: join(homedir(), 'AI-Agent', 'Claude', 'projects'),
    discoverRepos: true,
    resultPath: null,
    originalsPath: null,
    expectedCommit: null,
    ghFixture: null,
    owner: null,
    now: null,
    format: 'json',
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`);
      i += 1;
      return argv[i];
    };
    if (a === '--before-dispatch') opts.beforeDispatch = true;
    else if (a === '--issue') opts.issue = next();
    else if (a === '--sync-report') opts.syncReport = next();
    else if (a === '--repo-dir') opts.repoDirs.push(next());
    else if (a === '--projects-root') {
      const raw = next();
      opts.projectsRoot = raw === '~' ? homedir() : (raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw);
    }
    else if (a === '--no-repo-discovery') opts.discoverRepos = false;
    else if (a === '--result') opts.resultPath = next();
    else if (a === '--originals') opts.originalsPath = next();
    else if (a === '--expected-commit') opts.expectedCommit = next();
    else if (a === '--gh-fixture') opts.ghFixture = next();
    else if (a === '--owner') opts.owner = next();
    else if (a === '--now') opts.now = next();
    else if (a === '--format') {
      const fmt = next();
      if (!['json', 'summary'].includes(fmt)) throw new Error('--format 只能是 json 或 summary');
      opts.format = fmt;
    } else if (a.startsWith('--')) {
      throw new Error(`不认识的参数：${a}`);
    } else {
      positionals.push(a);
    }
  }
  if (!opts.issue && positionals.length === 1) opts.issue = positionals[0];
  if (!opts.issue) {
    throw new Error('用法：accept-preflight.mjs --issue <owner/repo#号> [--sync-report <path>] [--repo-dir <repo=path>]... [--result <result.json>] [--format json|summary]');
  }
  return opts;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseAcceptPreflightCliArgs(argv);
    const gh = ghRunner(opts.ghFixture, {
      ...(opts.owner ? { owner: opts.owner } : {}),
    });
    if (opts.beforeDispatch) {
      const { repo, number } = parseIssueRef(opts.issue);
      const runs = dispatchDrills(readIssue(gh, repo, number).body);
      console.log(JSON.stringify({ ready: true, runs }));
      return 0;
    }
    const res = runAcceptPreflight({
      gh,
      issueRef: opts.issue,
      now: opts.now || nowIso(),
      syncReportPath: opts.syncReport,
      repoDirs: opts.repoDirs,
      projectsRoot: opts.projectsRoot,
      discoverRepos: opts.discoverRepos,
      resultPath: opts.resultPath,
      originalsPath: opts.originalsPath,
      expectedCommit: opts.expectedCommit,
    });
    if (opts.format === 'summary') {
      process.stdout.write(`${res.summary}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
    return res.ready ? 0 : 1;
  } catch (err) {
    const errPayload = sanitizeOutput({
      schema: ACCEPT_PREFLIGHT_SCHEMA,
      ok: false,
      ready: false,
      read_only: true,
      error: err?.message ?? String(err),
    });
    process.stdout.write(`${JSON.stringify(errPayload)}\n`);
    process.stderr.write(`[ERROR] ${errPayload.error}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
