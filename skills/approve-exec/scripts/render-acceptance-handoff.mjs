#!/usr/bin/env node
// 全部子 PR 合入后，lead 贴交接评论，BUILD 按总 issue 逐条验收。
// CLI:
//   node scripts/render-acceptance-handoff.mjs post --root <总 issue> --round <n> --json <交接证据文件> [--resubmit] [--supplement-url <补证评论链接>]
//   node scripts/render-acceptance-handoff.mjs cleanup-remote-branches --root <总 issue> [--json <交接证据文件>] [--gh-fixture <夹具>] [--owner <login>]
import { execFileSync } from 'node:child_process';
import { mergedKnowledge, knowledgeLines } from './lib/knowledge-refresh.mjs';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { selectCharter, directHistoryEnd } from './charter.mjs';
import {
  CLOSEOUT_STEPS,
  auditMergedPrEntries,
  buildRunWhitelist,
  closeoutProblems,
  runtimeRows,
  normalizeAutomationCleanup,
} from './lib/closeout.mjs';
import { directAcceptor } from './lib/session-ref.mjs';
import { toBuild } from './to-build.mjs';
import { isMain, nowIso, parseArgs } from './lib/common.mjs';
import { authorAllowed, ghAuthors, ghRunner, personalGhEnv, readComments, readIssue } from './lib/github.mjs';
import { parseIssueRef, sectionText, splitSections } from './lib/issue.mjs';
import { selectChildEvents } from './lib/reconcile-rules.mjs';
import { readFacts } from './reconcile.mjs';

const requireFromHere = createRequire(import.meta.url);
let cachedVerification = null;
function loadVerification() {
  if (!cachedVerification) cachedVerification = requireFromHere('../../build-accept/scripts/lib/verification.mjs');
  return cachedVerification;
}

export { CLOSEOUT_STEPS };

/** 八个二级标题，顺序固定。 */
export const HANDOFF_SECTIONS = Object.freeze(['结论', '子 PR', '整体验收项', '请重点查', 'lead 没验到的', '上线后验证', '范围核对', '收尾清单']);
/** lead 对总 issue 每条 SC 的结论。「未通过」不交接：先补子 issue。 */
export const SC_RESULTS = Object.freeze(['通过', '未通过', '人工手测']);
/**
 * 本机绝对路径：交接发到 GitHub，不能带。只认独立出现的路径开头（前面不是字母、数字、`.`、`/`、`:`、`-`），
 * URL 里的 `/tmp/` 这类不算；盘符 `C:\` 和 `C:/` 都算（review-pr82）。
 */
export const LOCAL_PATH_RE = /(?<![\w.\/:-])(?:\/Users\/|\/home\/|\/tmp\/|\/private\/|\/var\/folders\/|[A-Za-z]:[\\/])/;

const SC_LINE = /^\s*[-*]\s*\[[ xX]\]\s*(?:\*\*)?(SC\d+)\b(?:\*\*)?\s*(.*)$/;

export function handoffFirstLine(n) {
  return `[批准执行] 交接验收 · 第 ${n} 次`;
}

/** 总 issue（或独立 issue）正文里的验收项：`- [ ] SC<n> …` 行。 */
export function rootScs(body) {
  const out = [];
  for (const line of String(body ?? '').replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const m = SC_LINE.exec(line);
    if (m && !out.some((s) => s.id === m[1])) out.push({ id: m[1], text: m[2].trim() });
  }
  return out;
}

const list = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : null);

/** lead 填的结果：结论、每条 SC 一行（覆盖总 issue 的全部 SC、没有「未通过」）、其余几节是字符串数组；带主体来源时同步校验实际执行主体与原件。返回不合格的地方。 */
export function validateResult({
  result,
  scs,
  rootRef = null,
  mergedPrs = [],
  originals = null,
  readOriginal = null,
  claimant = 'lead',
  checkProvenance = true,
}) {
  const problems = [];
  if (!result || typeof result !== 'object') return ['结果文件不是 JSON 对象'];
  if (!String(result.conclusion ?? '').trim()) problems.push('缺 conclusion（结论）');
  const rows = Array.isArray(result.sc) ? result.sc : [];
  if (!Array.isArray(result.sc)) problems.push('sc 必须是数组 [{"id":"SC1","result":"通过","evidence":"…"}]');
  const want = scs.map((s) => s.id);
  const got = rows.map((r) => r?.id);
  const missing = want.filter((id) => !got.includes(id));
  const extra = got.filter((id) => !want.includes(id));
  if (missing.length) problems.push(`缺总 issue 的 ${missing.join('、')}`);
  if (extra.length) problems.push(`总 issue 没有 ${extra.join('、')}`);
  if (new Set(got).size !== got.length) problems.push('sc 有重复的 SC');
  for (const r of rows) {
    if (!SC_RESULTS.includes(r?.result)) problems.push(`${r?.id} 的 result 只能是 ${SC_RESULTS.join(' / ')}（当前: ${r?.result}）`);
    else if (r.result === '未通过') problems.push(`${r.id} 未通过：总 issue 没验过就补子 issue，不交接`);
    if (!String(r?.evidence ?? '').trim()) problems.push(`${r?.id} 缺 evidence（lead 的证据或亲眼看到的情况）`);
  }
  for (const key of ['focus', 'not_verified', 'post_launch', 'scope']) {
    if (result[key] !== undefined && list(result[key]) === null) problems.push(`${key} 必须是字符串数组`);
  }
  if (result.closeout !== undefined) {
    const c = result.closeout;
    if (!c || typeof c !== 'object' || Array.isArray(c)) problems.push('closeout 必须是对象 {"residual_schedules":0,"prs":{…}}');
    else {
      if (!Number.isSafeInteger(c.residual_schedules) || c.residual_schedules < 0) problems.push('closeout.residual_schedules 必须是非负整数');
      if (!c.prs || typeof c.prs !== 'object' || Array.isArray(c.prs)) problems.push('closeout.prs 必须是按 owner/repo#PR号 分的对象');
    }
  }
  const hasProvenance = result.verification_schema !== undefined
    || originals !== null
    || typeof readOriginal === 'function'
    || (Array.isArray(result.evidence_records) && result.evidence_records.length > 0)
    || rows.some((r) => r && typeof r === 'object' && (
      r.claim_mode !== undefined
      || r.source_actor !== undefined
      || r.claimed_scope !== undefined
      || (Array.isArray(r.evidence_records) && r.evidence_records.length > 0)
      || (r.verification && typeof r.verification === 'object')
    ));
  if (result.verification_schema !== undefined) {
    const { VERIFICATION_VERSION } = loadVerification();
    if (result.verification_schema !== VERIFICATION_VERSION) {
      problems.push(`不认识的 verification_schema：${result.verification_schema}（只认 ${VERIFICATION_VERSION}）`);
    }
  }
  if (checkProvenance && hasProvenance) {
    const { evaluateVerificationBundle, hasVerificationProvenanceInput } = loadVerification();
    if (hasVerificationProvenanceInput(result, { originals, readOriginal })) {
      const bundle = evaluateVerificationBundle({
        rootRef,
        mergedPrs,
        scItems: scs,
        rows,
        claimant,
        evidenceRecords: result.evidence_records ?? [],
        originals,
        readOriginal,
        requireOriginal: true,
      });
      for (const p of bundle.problems) {
        problems.push(p.message);
      }
    }
  }
  return problems;
}

const stepCell = (step) => {
  if (!step || typeof step !== 'object') return '缺';
  const status = step.status === 'not_needed' ? '不需要；' : '';
  return cell(`${status}${step.target ?? '缺目标'}（来源：${step.source ?? '缺'}，${step.checked_at ?? '缺查询时间'}）`);
};

// 公开交接只传角色、环境类别和计数，不把本机身份、原始输出或回退指令带进隐藏标记。
function publicCloseout(closeout) {
  const safe = structuredClone(closeout);
  for (const entry of Object.values(safe.prs ?? {})) {
    const deploy = entry?.deploy;
    const first = entry?.first_run;
    const additional = first?.additional ?? [];
    if (!Array.isArray(additional)) throw new Error('首轮 additional 必须是数组');
    if (first && !additional.length) delete first.additional;
    for (const step of [deploy, first, ...additional]) {
      if (!step || typeof step !== 'object') continue;
      if ('environment' in step && !['mac', 'linux', 'windows', 'service', 'github'].includes(step.environment)) {
        delete step.environment;
      }
      for (const key of ['expected_version', 'actual_version', 'version']) {
        if (key in step && !/^(?:[a-f0-9]{7,64}|v?\d+(?:\.\d+){1,3})$/i.test(String(step[key]))) delete step[key];
      }
    }
    if (deploy && typeof deploy === 'object' && 'rollback' in deploy) deploy.rollback = deploy.rollback === true;
    for (const run of [first, ...additional]) {
      if (!run || typeof run !== 'object') continue;
      if (run !== first && 'additional' in run) throw new Error('首轮记录不能嵌套 additional');
      for (const field of ['actor', 'source_actor']) {
        if (field in run && !loadVerification().normalizeActor(run[field])) delete run[field];
      }
      delete run.output;
      delete run.raw;
    }
  }
  return safe;
}

/** 收尾清单：lead 填 result.closeout，表格给人看，标记给 accept.mjs 读；没填时只留待填说明、不带标记。 */
function closeoutLines(closeout, automationCleanup = null) {
  const cleanup = normalizeAutomationCleanup(automationCleanup);
  if (!closeout || typeof closeout !== 'object') {
    return [
      '- lead 待填：每个已合并子 PR 的部署、首轮证据、删定时任务、清工作树、归档，各带目标对象、来源和查询时间（`closeout_schema: 1`）。',
      ...(cleanup ? ['', `自动化删除清单：${cleanup}`] : []),
    ];
  }
  closeout = publicCloseout(closeout);
  const rows = Object.entries(closeout.prs ?? {}).map(([pr, entry]) => (
    `| ${cell(pr)} | ${Object.keys(CLOSEOUT_STEPS).map((key) => stepCell(entry?.[key])).join(' | ')} |`
  ));
  return [
    `| 子 PR | ${Object.values(CLOSEOUT_STEPS).join(' | ')} |`,
    `|---|${Object.keys(CLOSEOUT_STEPS).map(() => '---').join('|')}|`,
    ...rows,
    ...Object.entries(closeout.prs ?? {}).flatMap(([pr, entry]) => runtimeRows(entry).map((r, index) => {
      return '\n- ' + cell(pr) + '（' + (r.environment ?? '环境待核') + '）' + r.status +
        '，版本 ' + (r.expected_version ?? '未知') + ' → ' + (r.actual_version ?? '未知') +
        '，开关 ' + (r.enabled === true ? '开' : r.enabled === false ? '关' : '未知') +
        '，输入 ' + (Number.isSafeInteger(r.input_count) ? r.input_count : '未知') +
        '，输出 ' + (Number.isSafeInteger(r.output_count) ? r.output_count : '未知') +
        '，执行者 ' + ((r.mode === 'cited' ? r.source_actor : r.actor) ?? '未知') +
        (r.mode === 'cited' ? '（引用）' : '') + (index ? '，' + stepCell(entry.first_run.additional[index - 1]) : '，来源见首轮证据栏');
    })),
    '',
    `本 run 残留定时任务：${closeout.residual_schedules} 个`,
    ...(cleanup ? ['', `自动化删除清单：${cleanup}`] : []),
    '',
    `<!-- approve-exec:closeout v1 ${JSON.stringify({ closeout_schema: 1, closeout }).replace(/-->/g, '--\\u003e')} -->`,
  ];
}

function beijing(iso) {
  return new Date(Date.parse(iso) + 8 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim() || '—';

function prRows(check) {
  return check.rows.map((r) => {
    if (r.state === 'closed') return `| ${r.ref} | — | — | — | — | 计划时已关闭 |`;
    const pr = `#${r.pr}${r.merged ? '（已合并）' : ''}`;
    const current = `${r.current_head}${r.head_moved ? '（之后有新提交）' : ''}`;
    const pushers = r.pushed_after_ready ? '会（盯梢按审查意见推）' : '否';
    return `| ${r.ref} | ${pr} | ${r.accepted_head} | ${current} | ${r.lane ?? '—'} | ${pushers} |`;
  });
}

const bullets = (items, numbered = false) => {
  const xs = list(items) ?? [];
  if (!xs.length) return ['- 无'];
  return xs.map((x, i) => (numbered ? `${i + 1}. ${x}` : `- ${x}`));
};

/** 交接评论正文。调用前先过 validateResult；调用后再查一遍 LOCAL_PATH_RE。带结构化证据归属时保留实际主体并附脱敏标记。 */
export function renderAcceptanceHandoff({ knowledge = [], ledger, check, result, scs, n, now, claimant = 'lead', verificationBundle: precomputedBundle = null }) {
  const byId = new Map((result.sc ?? []).map((r) => [r.id, r]));
  const moved = check.rows.filter((r) => r.head_moved).map((r) => `#${r.pr}`);
  const maybeHasProvenance = precomputedBundle !== null
    || result?.verification_schema !== undefined
    || (Array.isArray(result?.evidence_records) && result.evidence_records.length > 0)
    || (Array.isArray(result?.sc) && result.sc.some((r) => r && typeof r === 'object' && (
      r.claim_mode !== undefined
      || r.source_actor !== undefined
      || r.claimed_scope !== undefined
      || (Array.isArray(r.evidence_records) && r.evidence_records.length > 0)
      || (r.verification && typeof r.verification === 'object')
    )));
  const verificationMod = maybeHasProvenance ? loadVerification() : null;
  const hasProvenance = precomputedBundle !== null || Boolean(verificationMod?.hasVerificationProvenanceInput(result));
  const checkMergedPrs = (check?.rows ?? [])
    .filter((r) => r?.ref)
    .map((r) => ({
      item: r.ref,
      ref: r.pr != null ? `${r.pr_repo || parseIssueRef(r.ref).repo}#${r.pr}` : null,
      head: r.current_head ?? r.accepted_head ?? null,
    }));
  const verificationBundle = precomputedBundle ?? (hasProvenance
    ? verificationMod.evaluateVerificationBundle({
        rootRef: ledger?.root?.ref ?? null,
        mergedPrs: checkMergedPrs,
        scItems: scs,
        rows: result.sc ?? [],
        claimant,
        evidenceRecords: result.evidence_records ?? [],
      })
    : null);
  const provBySc = new Map((verificationBundle?.sc_results ?? []).map((s) => [s.sc_id, s]));
  return [
    handoffFirstLine(n),
    `总 issue：${ledger.root.ref} · lead 验收：${beijing(now)} · 台账 ${ledger.run_id}`,
    '',
    '## 结论',
    '',
    String(result.conclusion).trim(),
    '',
    '## 子 PR',
    '',
    '| 子 issue | PR | lead 通过时的 head | 当前 head | 车道 | Ready 后还会有人推送吗 |',
    '|---|---|---|---|---|---|',
    ...prRows(check),
    ...(moved.length ? ['', `${moved.join('、')} 在 lead 通过之后又有提交（交接车道，盯梢推的）：这些提交 lead 没看过，请重点查。`] : []),
    '',
    '## 整体验收项',
    '',
    '| SC | lead 结果 | lead 证据 | 给验收机的提示 |', // 2026-10-30 交接表头，沿用既有正文格式。
    '|---|---|---|---|',
    ...scs.map((s) => {
      const r = byId.get(s.id);
      const provTag = hasProvenance ? verificationMod.formatProvenanceTag(provBySc.get(s.id)) : '';
      const evidenceCell = provTag ? `[${provTag}] ${String(r.evidence ?? '').trim()}` : r.evidence;
      return `| ${s.id} | ${cell(r.result)} | ${cell(evidenceCell)} | ${cell(r.hint)} |`;
    }),
    ...(verificationBundle ? ['', verificationMod.formatHandoffVerificationMarker(verificationBundle)] : []),
    '',
    '## 请重点查',
    '',
    ...bullets(result.focus, true),
    '',
    '## lead 没验到的',
    '',
    ...bullets(result.not_verified),
    '',
    '## 上线后验证',
    '',
    ...bullets(result.post_launch),
    '',
    '## 范围核对',
    '',
    ...bullets(result.scope),
    ...knowledgeLines(knowledge),
    '',
    '## 收尾清单',
    '',
    ...closeoutLines(result.closeout, result.automation_cleanup),
    '',
  ].join('\n');
}

const SHA_RE = /^[0-9a-f]{40}$/;

function readGithubOrThrow(label, fn) {
  try {
    return fn();
  } catch (error) {
    throw new Error(`读不到${label}：${error?.message ?? error}`);
  }
}

function validateSupplementUrl(supplementUrl, root, comments, authors) {
  const url = String(supplementUrl ?? '').trim();
  const escapedRepo = root.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^https://github\\.com/${escapedRepo}/issues/${root.number}#issuecomment-(\\d+)$`, 'i').exec(url);
  if (!match) {
    throw new Error(`--supplement-url 必须指向 ${root.ref} 的评论链接（https://github.com/${root.repo}/issues/${root.number}#issuecomment-<id>），当前：${url}`);
  }
  const commentId = Number(match[1]);
  const found = (Array.isArray(comments) ? comments : []).find(
    (c) => c?.id === commentId && authorAllowed(c.user, authors),
  );
  if (!found) {
    throw new Error(`在 ${root.ref} 上找不到对应的补证评论 #issuecomment-${commentId}（或作者不在受信任列表）`);
  }
  return found.html_url || url;
}

/**
 * 交接前只读自检（绝不写 GitHub、不改任何状态）：
 * 核对总 issue SC、子 PR 合并状态与审测记录、收尾清单、自动化删除清单及无本机路径。
 * 任一 GitHub 读取失败或任一缺项都返回错误，绝不放行。
 */
export function preflightHandoff({ gh, pullReader = gh, root, comments, authors, charter, check, result, originals = null, readOriginal = null }) {
  const issue = readGithubOrThrow(`总 issue ${root.ref}`, () => readIssue(gh, root.repo, root.number));
  if (!issue || typeof issue !== 'object' || typeof issue.body !== 'string') {
    throw new Error(`读不到总 issue ${root.ref} 正文`);
  }
  const sections = splitSections(issue.body);
  const scs = rootScs(sectionText(sections, '整体验收') ?? sectionText(sections, '验收标准'));
  if (!scs.length) throw new Error(`${root.ref} 没有带编号的整体验收项`);

  const problems = [...validateResult({ result, scs, checkProvenance: false })];

  if (!Array.isArray(check?.rows) || !check.rows.length) {
    throw new Error('证据文件缺 check.rows（子 PR 核对结果）');
  }
  if (check.rows.some((row) => row?.state !== 'closed' && row?.merged !== true)) {
    throw new Error('还有子 PR 未合入');
  }

  // 只读核实每个已合并子 PR 的 GitHub 真值与对应子 issue 事件。
  const merged = [];
  const eventsCache = new Map();
  const eventsFor = (itemRef) => {
    const key = itemRef.toLowerCase();
    if (!eventsCache.has(key)) {
      const parsed = parseIssueRef(itemRef);
      const itemComments = key === root.ref.toLowerCase()
        ? comments
        : readGithubOrThrow(`子 issue ${parsed.ref} 评论`, () => readComments(gh, `repos/${parsed.repo}/issues/${parsed.number}/comments`));
      eventsCache.set(key, selectChildEvents(itemComments, parsed.ref, authors));
    }
    return eventsCache.get(key);
  };

  for (const row of check.rows) {
    if (row?.state === 'closed' && row?.pr == null) continue;
    const item = parseIssueRef(row?.ref);
    const prNumber = Number(row?.pr);
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
      problems.push(`${item.ref} 缺有效的 PR 编号`);
      continue;
    }
    const prRepo = typeof row?.pr_repo === 'string' && row.pr_repo.trim() ? row.pr_repo.trim() : item.repo;
    const prRef = `${prRepo}#${prNumber}`;
    const pull = readGithubOrThrow(`PR ${prRef}`, () => pullReader(['api', `repos/${prRepo}/pulls/${prNumber}`]));
    if (!pull || typeof pull !== 'object' || Array.isArray(pull)) {
      throw new Error(`读不到 PR ${prRef} 详情`);
    }
    if (!pull.merged_at) {
      problems.push(`PR ${prRef} 在 GitHub 上尚未合并`);
      continue;
    }
    const head = typeof pull.head?.sha === 'string' && SHA_RE.test(pull.head.sha) ? pull.head.sha : null;
    if (!head) {
      throw new Error(`读不到 PR ${prRef} 的合并 head`);
    }
    merged.push({ item: item.ref, ref: prRef, head, pull });
    // 立即预读子 issue 评论，确保任何 GitHub 读失败在此 fail-closed 暴露读不到的对象。
    eventsFor(item.ref);
  }

  const direct = charter?.mode === 'direct';
  let verificationBundle = null;
  const hasPreflightProv = originals !== null
    || typeof readOriginal === 'function'
    || result?.verification_schema !== undefined
    || (Array.isArray(result?.evidence_records) && result.evidence_records.length > 0)
    || (Array.isArray(result?.sc) && result.sc.some((r) => r && typeof r === 'object' && (
      r.claim_mode !== undefined
      || r.source_actor !== undefined
      || r.claimed_scope !== undefined
      || (Array.isArray(r.evidence_records) && r.evidence_records.length > 0)
      || (r.verification && typeof r.verification === 'object')
    )));
  if (hasPreflightProv) {
    const { evaluateVerificationBundle, hasVerificationProvenanceInput } = loadVerification();
    if (hasVerificationProvenanceInput(result, { originals, readOriginal })) {
      verificationBundle = evaluateVerificationBundle({
        rootRef: root.ref,
        mergedPrs: merged,
        scItems: scs,
        rows: Array.isArray(result?.sc) ? result.sc : [],
        claimant: direct ? 'executor' : 'lead',
        evidenceRecords: result?.evidence_records ?? [],
        originals,
        readOriginal,
        requireOriginal: true,
      });
      for (const p of verificationBundle.problems) {
        problems.push(p.message);
      }
    }
  }
  const end = directHistoryEnd(comments, authors);
  const auditIssues = merged.flatMap(entry => auditMergedPrEntries({
    merged: [entry], eventsFor, gh,
    direct: direct || Boolean(end && entry.item.toLowerCase() === root.ref.toLowerCase() && Date.parse(entry.pull.merged_at) < end),
  }));
  for (const entry of auditIssues) {
    problems.push(`子 PR 审测记录缺失：${entry.pr}：${entry.problem}（${entry.evidence}）`);
  }

  const whitelist = buildRunWhitelist({ charter, merged, eventsFor });
  problems.push(...closeoutProblems(result?.closeout, merged, whitelist));

  const cleanupText = normalizeAutomationCleanup(result?.automation_cleanup);
  if (!cleanupText) {
    problems.push('缺自动化删除清单（result.automation_cleanup）：请逐条写明已删定时任务的 id + 名称 + 设备，或显式写「已核查 M3 MAX / M4 PRO，本 run 无残留自动化（0 条）」');
  } else if (LOCAL_PATH_RE.test(cleanupText)) {
    problems.push('自动化删除清单含本机绝对路径');
  }

  const latestRunReport = (Array.isArray(comments) ? comments : [])
    .filter((c) => authorAllowed(c.user, authors) && /^批准执行运行报告[：:]/.test(String(c.body ?? '').trim()))
    .at(-1);
  if (latestRunReport && !String(latestRunReport.body ?? '').includes('自动化删除清单')) {
    problems.push('运行报告缺自动化删除清单：请在总 issue 运行报告补上自动化删除清单后再交接');
  }

  return { scs, merged, cleanupText, verificationBundle, problems };
}

export const RESERVED_REMOTE_BRANCH_RE = /^(?:main|master|release\/.*|integration\/.*)$/i;
const MODEL_CLAIMED_DELETED_RE = /(?:远端分支[^，。；;\n]*(?:平台已删|已删|不存在|已清|无残留|没有残留|未见残留|0\s*(?:个|条)?\s*残留)|平台已删)/;
const MODEL_CLAIMED_RESIDUAL_RE = /远端分支[^，。；;\n]*(?:仍残留|(?<!无|零|没有|未见|不存在|0|0\s|0个|0条)残留|保留|仍在|未删)/;

export function isBranchNotFoundError(error) {
  if (!error) return false;
  if (error.status === 404 || error.statusCode === 404) return true;
  const text = [error.stderr, error.stdout, error.message, error.cause?.stderr, error.cause?.message]
    .filter((part) => part !== undefined && part !== null)
    .map(String)
    .join('\n');
  return /\bHTTP\s+404\b/i.test(text)
    || /Branch not found/i.test(text)
    || /Reference does not exist/i.test(text)
    || /\bNot Found\b/i.test(text);
}

function encodeRefPath(branch) {
  return String(branch).split('/').map(encodeURIComponent).join('/');
}

export function readRemoteBranch(gh, repo, branch) {
  try {
    const info = gh(['api', `repos/${repo}/branches/${encodeURIComponent(branch)}`]);
    if (info == null) return { exists: false, info: null };
    if (typeof info !== 'object' || Array.isArray(info)) {
      throw new Error(`读远端分支 ${repo}:${branch} 返回的不是对象`);
    }
    return { exists: true, info };
  } catch (error) {
    if (isBranchNotFoundError(error)) return { exists: false, info: null };
    throw error;
  }
}

/**
 * 严格只读核对单个已合并子 PR 的远端 head 分支状态与安全可删条件。
 * 供 closeout-preflight.mjs（只读预检，checkOpenPrs=false）与交接清理（checkOpenPrs=true）共用。
 */
export function inspectMergedPrRemoteBranch({ gh, repo, prNumber, headSha, pull, checkOpenPrs = false }) {
  const prRef = `${repo}#${prNumber}`;
  const branch = typeof pull?.head?.ref === 'string' ? pull.head.ref.trim() : '';
  const mergedHead = typeof headSha === 'string' && SHA_RE.test(headSha)
    ? headSha
    : (typeof pull?.head?.sha === 'string' && SHA_RE.test(pull.head.sha) ? pull.head.sha : null);
  if (!branch) {
    return {
      pr: prRef,
      repo,
      number: prNumber,
      branch: null,
      merged_head: mergedHead,
      status: 'unknown',
      exists: null,
      tip_sha: null,
      matches_merged_head: null,
      protected: null,
      deletable: false,
      reason: 'PR 详情缺少 head.ref',
      skipped: true,
    };
  }
  if (pull?.head?.repo === null) {
    return {
      pr: prRef,
      repo,
      number: prNumber,
      branch,
      merged_head: mergedHead,
      status: 'already_deleted',
      exists: false,
      tip_sha: null,
      matches_merged_head: false,
      protected: false,
      deletable: false,
      reason: '源仓库已不存在',
    };
  }
  const sourceFullName = typeof pull?.head?.repo?.full_name === 'string' ? pull.head.repo.full_name.trim() : '';
  if (sourceFullName && sourceFullName.toLowerCase() !== repo.toLowerCase()) {
    return {
      pr: prRef,
      repo,
      number: prNumber,
      branch,
      merged_head: mergedHead,
      status: 'external_repo',
      exists: false,
      tip_sha: null,
      matches_merged_head: false,
      protected: false,
      deletable: false,
      reason: `非同仓分支（来自 ${sourceFullName}）`,
    };
  }

  const { exists, info } = readRemoteBranch(gh, repo, branch);
  if (!exists) {
    return {
      pr: prRef,
      repo,
      number: prNumber,
      branch,
      merged_head: mergedHead,
      status: 'already_deleted',
      exists: false,
      tip_sha: null,
      matches_merged_head: false,
      protected: false,
      deletable: false,
      reason: '平台已删（远端不存在）',
    };
  }

  const tipSha = typeof info?.commit?.sha === 'string' ? info.commit.sha : null;
  const matchesMergedHead = Boolean(tipSha && mergedHead && tipSha.toLowerCase() === mergedHead.toLowerCase());
  const defaultBranch = typeof pull?.base?.repo?.default_branch === 'string' ? pull.base.repo.default_branch.trim() : '';
  const baseRef = typeof pull?.base?.ref === 'string' ? pull.base.ref.trim() : '';

  let retainReason = null;
  if (!pull?.merged_at) {
    retainReason = 'PR 尚未合并';
  } else if (!mergedHead) {
    retainReason = '缺少有效的合并 head';
  } else if (defaultBranch && branch === defaultBranch) {
    retainReason = '默认分支';
  } else if (baseRef && branch === baseRef) {
    retainReason = '与 PR base 分支同名';
  } else if (RESERVED_REMOTE_BRANCH_RE.test(branch)) {
    retainReason = '受保留分支规则保护（main/master/release/*/integration/*）';
  } else if (info?.protected !== false) {
    retainReason = '受保护分支';
  } else if (info?.name !== branch) {
    retainReason = `远端分支名不匹配（实返 ${info?.name ?? '未知'}）`;
  } else if (!matchesMergedHead) {
    retainReason = `末端提交号（${tipSha ? tipSha.slice(0, 10) : '未知'}）不等于合并 head（${mergedHead.slice(0, 10)}）`;
  }

  if (!retainReason && checkOpenPrs) {
    const owner = repo.split('/')[0];
    const openHead = readGithubOrThrow(
      `${repo} 以 ${branch} 为 head 的开着 PR`,
      () => gh(['api', `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=1`]),
    );
    const openBase = readGithubOrThrow(
      `${repo} 以 ${branch} 为 base 的开着 PR`,
      () => gh(['api', `repos/${repo}/pulls?state=open&base=${encodeURIComponent(branch)}&per_page=1`]),
    );
    if (!Array.isArray(openHead) || !Array.isArray(openBase)) {
      retainReason = '无法核对开着的 PR，保守保留';
    } else if (openHead.length > 0) {
      retainReason = `仍有开着的 PR（#${openHead[0]?.number ?? '?'}）以此分支为 head`;
    } else if (openBase.length > 0) {
      retainReason = `仍有开着的 PR（#${openBase[0]?.number ?? '?'}）以此分支为 base`;
    }
  }

  return {
    pr: prRef,
    repo,
    number: prNumber,
    branch,
    merged_head: mergedHead,
    status: 'residual',
    exists: true,
    tip_sha: tipSha,
    matches_merged_head: matchesMergedHead,
    protected: info?.protected === true,
    deletable: !retainReason,
    reason: retainReason || '末端等于合并 head 且满足安全条件，可删',
  };
}

function deleteRemoteBranchRef({ gh, repo, branch, sha, repoNodeId, deleteRef }) {
  if (typeof deleteRef === 'function') {
    deleteRef({ repo, branch, sha, repoNodeId });
    return;
  }
  if (gh?.__supportsGraphql === true) {
    const env = personalGhEnv();
    if (repoNodeId && SHA_RE.test(String(sha ?? ''))) {
      const payload = JSON.stringify({
        query: 'mutation($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}',
        variables: {
          input: {
            repositoryId: repoNodeId,
            refUpdates: [{ name: `refs/heads/${branch}`, beforeOid: sha, afterOid: '0'.repeat(40) }],
          },
        },
      });
      const stdout = execFileSync('gh', ['api', 'graphql', '--input', '-'], {
        env,
        input: payload,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        throw new Error(`删除远端分支 ${repo}:${branch} 失败：${parsed.errors.map((e) => e.message).join('；')}`);
      }
      if (!parsed?.data?.updateRefs) {
        throw new Error(`删除远端分支 ${repo}:${branch} 未返回 updateRefs 确认`);
      }
      return;
    }
    execFileSync('gh', ['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${encodeRefPath(branch)}`], {
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return;
  }
  gh(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${encodeRefPath(branch)}`]);
}

/**
 * 核对并按安全条件清理已合并子 PR 残留的远端 head 分支，删除后回查确认不存在。
 * 不发任何评论；供 postHandoff 与单独清理入口共用。
 */
export function cleanupMergedRemoteBranches({ gh, merged, deleteRef = null }) {
  const results = [];
  for (const entry of merged ?? []) {
    const { repo, number } = parseIssueRef(entry.ref);
    const inspected = inspectMergedPrRemoteBranch({
      gh,
      repo,
      prNumber: number,
      headSha: entry.head,
      pull: entry.pull,
      checkOpenPrs: true,
    });
    if (inspected.skipped) continue;
    if (!inspected.exists) {
      results.push({
        ...inspected,
        action: 'none',
        exists_before: false,
        exists_after: false,
        deleted: false,
        verified_absent: inspected.status === 'already_deleted',
      });
      continue;
    }
    if (!inspected.deletable) {
      results.push({
        ...inspected,
        status: 'retained',
        action: 'retained',
        exists_before: true,
        exists_after: true,
        deleted: false,
        verified_absent: false,
      });
      continue;
    }

    deleteRemoteBranchRef({
      gh,
      repo,
      branch: inspected.branch,
      sha: inspected.merged_head,
      repoNodeId: entry.pull?.base?.repo?.node_id ?? null,
      deleteRef,
    });
    const after = readRemoteBranch(gh, repo, inspected.branch);
    if (!after.exists) {
      results.push({
        ...inspected,
        status: 'deleted',
        action: 'deleted',
        exists_before: true,
        exists_after: false,
        tip_sha_before: inspected.tip_sha,
        tip_sha_after: null,
        deleted: true,
        verified_absent: true,
        reason: '末端等于合并 head，已删除并回查不存在',
      });
    } else {
      results.push({
        ...inspected,
        status: 'delete_failed',
        action: 'delete_failed',
        exists_before: true,
        exists_after: true,
        tip_sha_before: inspected.tip_sha,
        tip_sha_after: after.info?.commit?.sha ?? null,
        deleted: false,
        verified_absent: false,
        reason: '执行删除后回查分支仍在远端',
      });
    }
  }
  return results;
}

/** 独立清理入口（不发评论）：读取总 issue 或独立 issue 下所有已合并子 PR，按安全条件清理远端分支并回查。 */
export function cleanupRemoteBranchesForRoot({ gh, rootRef, check = null, deleteRef = null, now = nowIso() }) {
  const root = parseIssueRef(rootRef);
  const facts = readFacts({ gh, rootRef: root.ref, now });
  const authorizedByItem = new Map();
  for (const child of facts.children ?? []) {
    const pr = child.pr && !child.pr.closed_unmerged ? child.pr : null;
    if (!pr?.merged) continue;
    const prRepo = parseIssueRef(child.ref).repo;
    authorizedByItem.set(child.ref.toLowerCase(), {
      item: child.ref,
      prRepo,
      prNumber: pr.number,
      head: pr.head ?? null,
    });
  }

  const targets = [];
  if (Array.isArray(check?.rows) && check.rows.length > 0) {
    for (const row of check.rows) {
      if (row?.state === 'closed' && row?.pr == null) continue;
      if (row?.merged !== true) continue;
      const item = parseIssueRef(row?.ref);
      const prNumber = Number(row?.pr);
      if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
        throw new Error(`证据文件里 ${item.ref} 缺少有效的 PR 编号，已拒绝清理`);
      }
      const prRepo = typeof row?.pr_repo === 'string' && row.pr_repo.trim() ? row.pr_repo.trim() : item.repo;
      const auth = authorizedByItem.get(item.ref.toLowerCase());
      if (!auth || auth.prNumber !== prNumber || auth.prRepo.toLowerCase() !== prRepo.toLowerCase()) {
        throw new Error(`证据文件里的 ${item.ref} / PR ${prRepo}#${prNumber} 不属于 ${root.ref} 的已合并子 PR，已拒绝清理`);
      }
      targets.push(auth);
    }
  } else {
    targets.push(...authorizedByItem.values());
  }

  const merged = [];
  for (const target of targets) {
    const prRef = `${target.prRepo}#${target.prNumber}`;
    const pull = readGithubOrThrow(`PR ${prRef}`, () => gh(['api', `repos/${target.prRepo}/pulls/${target.prNumber}`]));
    if (!pull?.merged_at) continue;
    merged.push({ item: target.item, ref: prRef, head: pull?.head?.sha ?? target.head ?? null, pull });
  }

  const branches = cleanupMergedRemoteBranches({ gh, merged, deleteRef });
  const deleted = branches.filter((b) => b.status === 'deleted');
  const alreadyDeleted = branches.filter((b) => b.status === 'already_deleted');
  const retained = branches.filter((b) => b.status === 'retained');
  const failed = branches.filter((b) => b.status === 'delete_failed');
  return {
    ok: failed.length === 0,
    root: root.ref,
    checked_count: branches.length,
    deleted_count: deleted.length,
    already_deleted_count: alreadyDeleted.length,
    retained_count: retained.length,
    failed_count: failed.length,
    branches,
  };
}

/**
 * 将脚本实查与清理后的远端分支状态写入交接清单「清工作树」一栏（不改原 result 对象）。
 * 模型原填与实查不符时，以脚本实查为准并显式标出。
 */
export function applyRemoteBranchFactsToCloseout(result, remoteBranchResults) {
  if (!result?.closeout?.prs || !Array.isArray(remoteBranchResults) || remoteBranchResults.length === 0) {
    return result;
  }
  const byPr = new Map(remoteBranchResults.map((r) => [r.pr.toLowerCase(), r]));
  const cloned = structuredClone(result);
  for (const [prKey, entry] of Object.entries(cloned.closeout.prs)) {
    const fact = byPr.get(prKey.toLowerCase());
    if (!fact || !entry?.worktree_cleaned || typeof entry.worktree_cleaned !== 'object') continue;
    const origTarget = String(entry.worktree_cleaned.target ?? '').trim();
    const claimedDeleted = MODEL_CLAIMED_DELETED_RE.test(origTarget);
    const claimedResidual = !claimedDeleted && MODEL_CLAIMED_RESIDUAL_RE.test(origTarget);
    let summary;
    let mismatch = false;
    if (fact.status === 'already_deleted') {
      summary = `远端分支 ${fact.branch}：平台已删（脚本实查不存在）`;
      mismatch = claimedResidual;
    } else if (fact.status === 'deleted') {
      const tipShort = fact.tip_sha_before ? fact.tip_sha_before.slice(0, 10) : (fact.tip_sha ? fact.tip_sha.slice(0, 10) : '未知');
      summary = `远端分支 ${fact.branch}：交接前实查残留（末端 ${tipShort}），脚本已删除并回查不存在`;
      mismatch = claimedDeleted;
    } else if (fact.status === 'retained') {
      const tipShort = fact.tip_sha ? fact.tip_sha.slice(0, 10) : '未知';
      summary = `远端分支 ${fact.branch}：仍残留（末端 ${tipShort}，未删：${fact.reason}）`;
      mismatch = claimedDeleted;
    } else if (fact.status === 'external_repo') {
      summary = `远端分支 ${fact.branch}：${fact.reason}，未删`;
    } else {
      continue;
    }
    const verdictNote = mismatch ? `${summary}（原填写与实查不符，以实查为准）` : summary;
    entry.worktree_cleaned.target = origTarget ? `${origTarget}；${verdictNote}` : verdictNote;
    entry.worktree_cleaned.remote_branch = {
      branch: fact.branch,
      status: fact.status,
      exists_before: fact.exists_before,
      exists_after: fact.exists_after,
      tip_sha: fact.tip_sha_after !== undefined ? fact.tip_sha_after : fact.tip_sha,
      deleted: fact.deleted,
      mismatch,
      reason: fact.reason,
    };
  }
  return cloned;
}

/** 核对所有待清理的已合并子 PR 均归属目标根 issue，避免 post / 独立清理越过任务边界删他单分支。 */
export function assertMergedEntriesBelongToRoot({ gh, root, charter, merged, end = null }) {
  const entries = Array.isArray(merged) ? merged : [];
  if (entries.length === 0) return;
  if (charter?.mode === 'direct') {
    for (const entry of entries) {
      if (String(entry.item ?? '').toLowerCase() !== root.ref.toLowerCase()) {
        throw new Error(`交接证据里的 ${entry.item} / PR ${entry.ref} 不属于独立 issue ${root.ref}，已拒绝清理远端分支与发交接`);
      }
    }
    return;
  }
  const subs = readGithubOrThrow(
    `总 issue ${root.ref} 子 issue 列表`,
    () => gh(['api', `repos/${root.repo}/issues/${root.number}/sub_issues?per_page=100`]),
  );
  if (!Array.isArray(subs)) {
    throw new Error(`读总 issue ${root.ref} 子 issue 列表返回的不是数组`);
  }
  const allowedItems = new Set();
  for (const sub of subs) {
    const subRepo = String(sub?.repository_url ?? '').split('/').slice(-2).join('/') || root.repo;
    if (/^[^/]+\/[^/]+$/.test(subRepo) && Number.isSafeInteger(Number(sub?.number))) {
      allowedItems.add(`${subRepo}#${Number(sub.number)}`.toLowerCase());
    }
  }
  for (const entry of entries) {
    if (end && entry.item.toLowerCase() === root.ref.toLowerCase() && Date.parse(entry.pull?.merged_at) < end &&
        entry.pull.body?.split(/\r?\n/).some(line => line.trim().toLowerCase() === '任务 issue：' + root.ref.toLowerCase())) continue;
    if (!allowedItems.has(String(entry.item ?? '').toLowerCase())) {
      throw new Error(`交接证据里的 ${entry.item} / PR ${entry.ref} 不属于 ${root.ref} 的子 issue，已拒绝清理远端分支与发交接`);
    }
  }
}

/** 先做只读自检，全齐后核对归属并清理可删的残留远端分支且回查，以实查结果生成交接评论，再返回可原样发送的 BUILD 消息。同一轮重试复用已发的交接。 */
export function postHandoff({ knowledgeFile, gh, pullReader = gh, rootRef, round, check, result, now = nowIso(), stateDir, resubmit = false, supplementUrl = null, deleteRef = null, originals = null, readOriginal = null }) {
  const root = parseIssueRef(rootRef);
  if (!Number.isSafeInteger(round) || round < 1) throw new Error('--round 要填正整数');
  const path = `repos/${root.repo}/issues/${root.number}/comments`;
  const comments = readGithubOrThrow(`总 issue ${root.ref} 评论`, () => readComments(gh, path));
  const authors = ghAuthors(gh);
  const charter = selectCharter(comments, authors);
  if (charter?.mode === 'direct') directAcceptor(charter.acceptor_session);
  if (!charter?.acceptor_session) return { ok: true, root: root.ref };

  const preflight = preflightHandoff({ gh, pullReader, root, comments, authors, charter, check, result, originals, readOriginal });
  if (preflight.problems.length) {
    throw new Error(`交接前只读自检不通过，未发交接评论：\n- ${preflight.problems.join('\n- ')}`);
  }

  const knowledge = mergedKnowledge(gh, preflight.merged, knowledgeFile);
  const firstLine = handoffFirstLine(round);
  const existing = comments
    .filter((c) => authorAllowed(c.user, authors) && c.body?.split(/\r?\n/, 1)[0] === firstLine)
    .at(-1);
  if (existing && !resubmit && process.env.APPROVE_EXEC_SPECIALTY) {
    const prior = existing.body.split(/\r?\n/).filter(line => line.startsWith('任务索引 '));
    if (JSON.stringify(prior.sort()) !== JSON.stringify(knowledgeLines(knowledge).sort()))
      throw new Error('交接索引已变化，核对后重交');
  }
  const verifiedSupplementUrl = supplementUrl !== null && supplementUrl !== undefined
    ? validateSupplementUrl(supplementUrl, root, comments, authors)
    : null;

  const hasRemoteBranchRefs = preflight.merged.some((m) => typeof m.pull?.head?.ref === 'string' && m.pull.head.ref.trim() !== '');
  if (hasRemoteBranchRefs) {
    assertMergedEntriesBelongToRoot({ gh, root, charter, merged: preflight.merged, end: directHistoryEnd(comments, authors) });
  }
  // post 对外仓仅核对 PR。即使源分支就在上游仓，也不查询或清理该分支。
  const rootOwner = root.repo.split('/')[0].toLowerCase();
  const local = [];
  const external = [];
  for (const entry of preflight.merged) {
    const { repo } = parseIssueRef(entry.ref);
    if (repo.split('/')[0].toLowerCase() === rootOwner) {
      local.push(entry);
      continue;
    }
    const branch = entry.pull?.head?.ref?.trim();
    if (branch) external.push({
      pr: entry.ref, branch, merged_head: entry.head, status: 'external_repo',
      action: 'none', deleted: false, verified_absent: false, deletable: false,
      exists_before: null, exists_after: null, reason: '外仓 PR 仅核对合并提交，未查询分支',
    });
  }
  const remoteBranches = [...cleanupMergedRemoteBranches({ gh, merged: local, deleteRef }), ...external];
  const failedDeletes = remoteBranches.filter((b) => b.status === 'delete_failed');
  if (failedDeletes.length > 0) {
    throw new Error(`远端分支删除后回查仍在，未发交接评论：${failedDeletes.map((b) => `${b.pr} (${b.branch})`).join('、')}`);
  }
  const effectiveResult = applyRemoteBranchFactsToCloseout(result, remoteBranches);

  const body = renderAcceptanceHandoff({
    knowledge,
    ledger: { root, run_id: '—' },
    check,
    result: effectiveResult,
    scs: preflight.scs,
    n: round,
    now,
    claimant: charter?.mode === 'direct' ? 'executor' : 'lead',
    verificationBundle: preflight.verificationBundle,
  });
  if (LOCAL_PATH_RE.test(body)) throw new Error('交接正文含本机绝对路径');

  // 普通重试按已发布的证据去重。重交只比较正文，忽略自动生成的验收时间。
  const published = existing && !resubmit ? existing.body : body;
  const evidence = published.split(/\r?\n/).slice(2).join('\n');
  const topic = JSON.stringify([verifiedSupplementUrl, evidence]);
  let targetUrl;
  const { message } = toBuild({
    charter, mode: charter.mode ?? 'lead', kind: 'handoff', ref: root.ref, round, topic, stateDir, now: Date.parse(now),
    body() {
      let commentUrl = existing?.html_url;
      if (!existing) {
        commentUrl = gh(['api', '-X', 'POST', path, '-f', `body=${body}`])?.html_url;
      } else if (resubmit) {
        if (!Number.isSafeInteger(existing.id) || existing.id < 1) {
          throw new Error(`无法更新 ${root.ref} 第 ${round} 次交接评论：缺少有效的评论 id`);
        }
        const updated = gh(['api', '-X', 'PATCH', `repos/${root.repo}/issues/comments/${existing.id}`, '-f', `body=${body}`]);
        commentUrl = updated?.html_url || existing.html_url;
      }
      targetUrl = verifiedSupplementUrl || commentUrl;
      if (!targetUrl) throw new Error(`${root.ref} 第 ${round} 次交接评论缺链接，请核对 GitHub 回执`);
      return targetUrl + '\n自动化删除清单：' + preflight.cleanupText;
    },
  });
  return {
    ok: true,
    root: root.ref,
    comment_url: targetUrl,
    target_session_id: charter.acceptor_session,
    message,
    ...(remoteBranches.length > 0 ? { remote_branches: remoteBranches } : {}),
  };
}

if (isMain(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const cmd = args._[0];
    if (cmd === 'cleanup-remote-branches') {
      if (typeof args.root !== 'string' || !args.root.trim()) {
        throw new Error('用法：cleanup-remote-branches --root <总 issue> [--json <交接证据文件>] [--gh-fixture <夹具>] [--owner <login>]');
      }
      const gh = ghRunner(typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null, {
        ...(typeof args.owner === 'string' && args.owner.trim() ? { owner: args.owner.trim() } : {}),
      });
      const check = typeof args.json === 'string' ? JSON.parse(readFileSync(args.json, 'utf8'))?.check ?? null : null;
      const out = cleanupRemoteBranchesForRoot({ gh, rootRef: args.root, check });
      console.log(JSON.stringify(out));
      if (!out.ok) process.exitCode = 2;
    } else if (cmd === 'post') {
      if (typeof args.json !== 'string' || !/^[1-9]\d*$/.test(args.round)) {
        throw new Error('用法：post --root <总 issue> --round <n> --json <交接证据文件> [--resubmit] [--supplement-url <补证评论链接>]');
      }
      if (Object.hasOwn(args, 'resubmit') && args.resubmit !== true) {
        throw new Error('--resubmit 是开关参数，不接受值');
      }
      let supplementUrl = null;
      if (Object.hasOwn(args, 'supplement-url')) {
        if (typeof args['supplement-url'] !== 'string' || !args['supplement-url'].trim()) {
          throw new Error('--supplement-url 需要非空的评论链接');
        }
        supplementUrl = args['supplement-url'];
      }
      let originals = null;
      if (Object.hasOwn(args, 'originals')) {
        if (typeof args.originals !== 'string' || !args.originals.trim()) {
          throw new Error('--originals 需要非空的原件文件路径');
        }
        originals = JSON.parse(readFileSync(args.originals, 'utf8'));
      }
      const { check, result } = JSON.parse(readFileSync(args.json, 'utf8'));
      const fixture = typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null;
      console.log(JSON.stringify(postHandoff({
        gh: ghRunner(fixture),
        pullReader: ghRunner(fixture, { owner: parseIssueRef(args.root).repo.split('/')[0], externalPullReads: true }),
        rootRef: args.root,
        knowledgeFile: args['knowledge-refresh'],
        round: Number(args.round),
        check,
        result,
        resubmit: args.resubmit === true,
        supplementUrl,
        originals,
      })));
    } else {
      throw new Error('用法：post --root <总 issue> --round <n> --json <交接证据文件> [--resubmit] [--supplement-url <补证评论链接>] | cleanup-remote-branches --root <总 issue>');
    }
  } catch (error) {
    console.error(`[REJECT] ${error.message}`);
    process.exitCode = 2;
  }
}
