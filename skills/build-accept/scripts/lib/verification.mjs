// @ts-check
// verification.mjs — 验收证据主体归属、去重、只读原件交叉复核、更正链与脱敏（PraiseZhu/ai-workspace#724）。
// 核心约束：
// 1. 执行者、Lead、BUILD、用户各自的实测与引用证据逐条分开，绝不跨主体相加。
// 2. 绑定任务、验收项、被测版本、执行主体、方法、时间、范围、有效记录及实际结果；只读核验原件，不认自填数字。
// 3. 合法下游实测可引用并保留实际主体，不强制无意义重跑；要求本人/独立验证时不得替代。
// 4. 零样本、部分、失败、取消、超时、模拟（需实跑时）、豁免与未验证均不得标通过；提交更新使旧结果失效。
// 5. 更正采用追加记录，不覆盖既有历史；输出严格脱敏，不含本机路径与敏感标识。

import { hashObject } from '../../../approve-exec/scripts/lib/common.mjs';
import { LAYER_LEVEL, MANUAL_LAYERS, parseIssueRef } from '../../../approve-exec/scripts/lib/issue.mjs';

export const VERIFICATION_SCHEMA = 'build-accept/verification@1';
export const VERIFICATION_VERSION = 1;

export const VERIFICATION_ACTORS = Object.freeze(['executor', 'lead', 'build', 'user']);
export const CLAIM_MODES = Object.freeze(['direct_run', 'cited', 'waived', 'unverified']);
export const VERIFICATION_OUTCOMES = Object.freeze([
  'passed',
  'zero_sample',
  'partial',
  'failed',
  'cancelled',
  'timed_out',
  'simulated',
  'waived',
  'unverified',
]);
export const NON_PASS_OUTCOMES = Object.freeze([
  'zero_sample',
  'partial',
  'failed',
  'cancelled',
  'timed_out',
  'simulated',
  'waived',
  'unverified',
]);

export const ACTOR_LABELS = Object.freeze({
  executor: '执行者',
  lead: 'Lead',
  build: 'BUILD',
  user: '用户',
});

export const MODE_LABELS = Object.freeze({
  direct_run: '实测',
  cited: '引用',
  waived: '豁免',
  unverified: '未核',
});

export const OUTCOME_LABELS = Object.freeze({
  passed: '通过',
  zero_sample: '零样本',
  partial: '部分验证',
  failed: '失败',
  cancelled: '已取消',
  timed_out: '超时',
  simulated: '模拟',
  waived: '豁免',
  unverified: '未验证',
});

const ACTOR_SET = new Set(VERIFICATION_ACTORS);
const CLAIM_MODE_SET = new Set(CLAIM_MODES);
const OUTCOME_SET = new Set(VERIFICATION_OUTCOMES);

const SC_ID_RE = /^SC[1-9]\d*$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const PR_VERSION_RE = /^([\w.-]+\/[\w.-]+#\d+)@([0-9a-f]{40})$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// Desensitization patterns aligned with approve-exec/scripts/closeout-preflight.mjs & render-acceptance-handoff.mjs
const FILE_URI_LOCAL_PATH_RE = /file:\/\/\/(?:(?:Users|home|tmp|private|var\/folders)\/|[A-Za-z]:[\\/])[^\s"'`<>|)\]},;]*/gi;
const UNIX_HOME_PATH_RE = /(?<![\w./:-])\/(?:Users|home)\/[^/\s"'`<>|)\]},;]+(?:\/[^\s"'`<>|)\]},;]*)?/g;
const UNIX_TMP_PATH_RE = /(?<![\w./:-])\/(?:tmp|private|var\/folders)\/[^\s"'`<>|)\]},;]*/g;
const WIN_ABS_PATH_RE = /(?<![\w./:-])[A-Za-z]:[\\/][^\s"'`<>|)\]},;]*/g;
const RAW_ADDR_RE = /(?<![0-9a-f])[0-9a-f]{64}::[\w-]+/gi;
const HEX64_GLOBAL_RE = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi;
const UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EMAIL_GLOBAL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PRIVATE_HOST_RE = /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:ts\.net|internal|local|lan|home\.arpa)\b/gi;
const PRIVATE_IPV4_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g;
const TOKEN_LITERAL_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{16,})\b/g;

// Contradictory self-claim text patterns (catches misreporting downstream/partial runs as full independent BUILD/Lead runs)
const FALSE_FULL_BUILD_RE = /(?:BUILD\s*(?:已|已完成)?(?:(?:完整|全部|全量)(?:自行|亲自|独立)?|(?:独立|自行|亲自)(?:完整|全部|全量)?)(?:复验|实测|验证|通过|完成)|全部(?:由\s*BUILD\s*)?(?:自行|亲自|独立)(?:验证|复验|实测)|BUILD\s*(?:独立|完整|全部)?(?:复验|实测|验证)(?:全部|完整|全量)|由\s*BUILD\s*(?:完整|全部|全量|独立)(?:复验|实测|验证))/i;
const FALSE_FULL_LEAD_RE = /(?:lead\s*(?:已|已完成)?(?:(?:完整|全部|全量)(?:自行|亲自|独立)?|(?:独立|自行|亲自)(?:完整|全部|全量)?)(?:复验|实测|验证|完成)|lead\s*全部亲测|由\s*lead\s*(?:完整|全部|全量|独立)(?:复验|实测|验证))/i;
const CLAUSE_NEGATION_RE = /(?:未|非|没|没有|并非|不是|不算|不能算|无需|不代表)/;
const CLAUSE_PARTIAL_RE = /(?:部分|仅|只|(?<!无|零|0\s*|没有|未见|不)(?:超时|未核|未完成|中断|失败|取消))/;
const OTHER_ACTOR_START_RE = /^(?:但|而|另|同时|且)?\s*(?:执行者|用户|(?:executor|lead|BUILD|user)\b)/i;
const RATIO_RE = /(\d+)\s*\/\s*(\d+)/g;
const VALID_SC_RESULTS = new Set(['通过', '不通过', '未通过', '人工手测', '上线后核']);

function hasPartialRatio(clause) {
  RATIO_RE.lastIndex = 0;
  let m;
  while ((m = RATIO_RE.exec(clause)) !== null) {
    const num = Number(m[1]);
    const den = Number(m[2]);
    if (den > 0 && num < den) return true;
  }
  return false;
}

function claimsFalseFullIndependent(actor, text) {
  const re = actor === 'build' ? FALSE_FULL_BUILD_RE : (actor === 'lead' ? FALSE_FULL_LEAD_RE : null);
  if (!re) return false;
  for (const sentence of String(text ?? '').split(/[。；;\n]+/)) {
    const clauses = sentence.split(/[，,]+/).map((c) => c.trim()).filter(Boolean);
    for (let i = 0; i < clauses.length; i += 1) {
      const clause = clauses[i];
      if (!re.test(clause)) continue;
      if (CLAUSE_NEGATION_RE.test(clause)) continue;
      let combined = clause;
      for (let j = i + 1; j < clauses.length; j += 1) {
        if (OTHER_ACTOR_START_RE.test(clauses[j])) break;
        combined += `，${clauses[j]}`;
      }
      if (CLAUSE_PARTIAL_RE.test(combined) || hasPartialRatio(combined)) continue;
      return true;
    }
  }
  return false;
}
const REQUIRE_USER_INDEPENDENT_RE = /(?:我自己看|本人独立验证|须本人独立复验|要求本人独立验证)/;
const REQUIRE_BUILD_INDEPENDENT_RE = /(?:要求\s*BUILD\s*独立(?:复验|验证|实测)|须\s*BUILD\s*独立(?:复验|验证|实测))/i;

const HANDOFF_VERIFICATION_MARK_RE = /<!-- approve-exec:verification v1 (\{.*?\}) -->/s;
const VERDICT_VERIFICATION_MARK_RE = /<!-- build-accept:verification v1 (\{.*?\}) -->/s;
const VERDICT_CORRECTION_MARK_RE = /<!-- build-accept:correction v1 (\{.*?\}) -->/s;

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

/** 检测字符串是否包含本机绝对路径（禁止写入公开仓或 record_ref）。 */
export function containsLocalPath(value) {
  const s = String(value ?? '');
  FILE_URI_LOCAL_PATH_RE.lastIndex = 0;
  UNIX_HOME_PATH_RE.lastIndex = 0;
  UNIX_TMP_PATH_RE.lastIndex = 0;
  WIN_ABS_PATH_RE.lastIndex = 0;
  return FILE_URI_LOCAL_PATH_RE.test(s)
    || UNIX_HOME_PATH_RE.test(s)
    || UNIX_TMP_PATH_RE.test(s)
    || WIN_ABS_PATH_RE.test(s);
}

/** 脱敏单段文本：移除本机路径、64 位设备 ID、UUID、邮箱、私有主机/IP 和令牌字面量。 */
export function sanitizeVerificationText(value, { preserveHex64 = false } = {}) {
  let out = String(value ?? '');
  out = out.replace(FILE_URI_LOCAL_PATH_RE, 'file://<local-path>');
  out = out.replace(UNIX_HOME_PATH_RE, '<local-path>');
  out = out.replace(UNIX_TMP_PATH_RE, '<tmp-path>');
  out = out.replace(WIN_ABS_PATH_RE, '<local-path>');
  out = out.replace(RAW_ADDR_RE, '<redacted-session>');
  if (!preserveHex64) out = out.replace(HEX64_GLOBAL_RE, '<redacted-id>');
  out = out.replace(UUID_GLOBAL_RE, '<redacted-uuid>');
  out = out.replace(EMAIL_GLOBAL_RE, '<redacted-email>');
  out = out.replace(PRIVATE_HOST_RE, '<redacted-host>');
  out = out.replace(PRIVATE_IPV4_RE, '<redacted-ip>');
  out = out.replace(TOKEN_LITERAL_RE, '<redacted-token>');
  return out;
}

const HEX64_PRESERVE_FIELDS = new Set(['revision', 'version', 'sha256', 'digest', 'fingerprint', 'head', 'accepted_head']);

/** 递归脱敏验收对象，保留 revision / version / sha256 等合法哈希字段。 */
export function sanitizeVerificationPayload(value, { preserveFields = HEX64_PRESERVE_FIELDS } = {}, fieldName = '') {
  if (typeof value === 'string') {
    const preserveHex64 = preserveFields.has(fieldName) && HEX64_RE.test(value.trim());
    return sanitizeVerificationText(value, { preserveHex64 });
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeVerificationPayload(item, { preserveFields }, fieldName));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeVerificationPayload(v, { preserveFields }, k);
    }
    return out;
  }
  return value;
}

/** 校验并规范化执行主体；不接受未知值，绝不静默回退。 */
export function normalizeActor(actor) {
  if (typeof actor !== 'string') return null;
  const key = actor.trim().toLowerCase();
  return ACTOR_SET.has(key) ? key : null;
}

/** 校验并规范化声明模式。 */
export function normalizeClaimMode(mode) {
  if (typeof mode !== 'string') return null;
  const key = mode.trim().toLowerCase();
  return CLAIM_MODE_SET.has(key) ? key : null;
}

/** 校验并规范化执行结果。 */
export function normalizeOutcome(outcome) {
  if (typeof outcome !== 'string') return null;
  const key = outcome.trim().toLowerCase();
  return OUTCOME_SET.has(key) ? key : null;
}

/** 校验并规范化被测版本（40 位提交 SHA、64 位 revision 或 owner/repo#pr@sha40，统一小写规范化）。 */
export function normalizeVersion(raw) {
  if (!nonEmpty(raw)) return null;
  const trimmed = raw.trim();
  if (SHA40_RE.test(trimmed)) return { raw: trimmed.toLowerCase(), kind: 'sha', sha: trimmed.toLowerCase(), pr: null };
  if (HEX64_RE.test(trimmed)) return { raw: trimmed.toLowerCase(), kind: 'revision', sha: trimmed.toLowerCase(), pr: null };
  const prMatch = PR_VERSION_RE.exec(trimmed);
  if (prMatch) {
    const prLower = prMatch[1].toLowerCase();
    const shaLower = prMatch[2].toLowerCase();
    return {
      raw: `${prLower}@${shaLower}`,
      kind: 'pr_sha',
      pr: prLower,
      sha: shaLower,
    };
  }
  return null;
}

function isValidIsoTimestamp(value) {
  if (!nonEmpty(value)) return false;
  const trimmed = value.trim();
  if (!ISO_TS_RE.test(trimmed)) return false;
  return !Number.isNaN(Date.parse(trimmed));
}

function parseNonNegativeInt(value, field, errors) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    errors.push({ code: 'invalid_scope_count', message: `scope.${field} 必须是非负整数` });
    return null;
  }
  return value;
}

/**
 * 校验单条结构化验收证据记录（强制绑定 9 要素：task, sc_id, version, actor, method, at, scope, record_ref, outcome）。
 */
export function normalizeVerificationRecord(record, { allowedTasks = null } = {}) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return {
      ok: false,
      record: null,
      errors: [{ code: 'invalid_record', message: '证据记录必须是对象' }],
    };
  }

  let taskRef = null;
  if (!nonEmpty(record.task)) {
    errors.push({ code: 'missing_task', message: '证据记录缺 task（任务 issue 引用）' });
  } else {
    try {
      taskRef = parseIssueRef(record.task.trim()).ref;
    } catch {
      errors.push({ code: 'invalid_task', message: `证据记录 task 格式无效：${record.task}` });
    }
  }
  if (taskRef && allowedTasks && allowedTasks.size > 0 && !allowedTasks.has(taskRef.toLowerCase())) {
    errors.push({ code: 'task_mismatch', message: `证据记录 task ${taskRef} 不属于当前任务范围` });
  }

  const scId = nonEmpty(record.sc_id) ? record.sc_id.trim() : '';
  if (!SC_ID_RE.test(scId)) {
    errors.push({ code: 'invalid_sc_id', message: `证据记录缺合法 sc_id（如 SC1）：${record.sc_id ?? '缺失'}` });
  }

  const versionInfo = normalizeVersion(record.version);
  if (!versionInfo) {
    errors.push({ code: 'invalid_version', message: `证据记录缺合法被测版本 version（40 位提交 SHA、64 位 revision 或 repo#pr@sha）：${record.version ?? '缺失'}` });
  }

  const actor = normalizeActor(record.actor);
  if (!actor) {
    errors.push({ code: 'invalid_actor', message: `证据记录缺合法执行主体 actor（仅允许 ${VERIFICATION_ACTORS.join('/')}）：${record.actor ?? '缺失'}` });
  }

  const method = nonEmpty(record.method) ? record.method.trim().toLowerCase() : '';
  if (!method) {
    errors.push({ code: 'missing_method', message: '证据记录缺验证方法 method' });
  }

  const at = nonEmpty(record.at) ? record.at.trim() : '';
  if (!isValidIsoTimestamp(at)) {
    errors.push({ code: 'invalid_timestamp', message: `证据记录缺合法 ISO 时间戳 at：${record.at ?? '缺失'}` });
  }

  const recordRef = nonEmpty(record.record_ref) ? record.record_ref.trim() : '';
  if (!recordRef) {
    errors.push({ code: 'missing_record_ref', message: '证据记录缺有效记录引用 record_ref' });
  } else if (containsLocalPath(recordRef)) {
    errors.push({ code: 'local_path_in_record_ref', message: '证据记录 record_ref 含本机绝对路径，禁止入仓或作为公开引用' });
  }

  const outcome = normalizeOutcome(record.outcome);
  if (!outcome) {
    errors.push({ code: 'invalid_outcome', message: `证据记录缺合法实际结果 outcome（仅允许 ${VERIFICATION_OUTCOMES.join('/')}）：${record.outcome ?? '缺失'}` });
  }

  const rawScope = record.scope;
  let scope = null;
  if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
    errors.push({ code: 'missing_scope', message: '证据记录缺范围对象 scope（须含 total 与 executed）' });
  } else {
    const total = parseNonNegativeInt(rawScope.total, 'total', errors);
    const executed = parseNonNegativeInt(rawScope.executed, 'executed', errors);
    if (total === undefined) errors.push({ code: 'missing_scope_total', message: '证据记录 scope 缺分母 total' });
    if (executed === undefined) errors.push({ code: 'missing_scope_executed', message: '证据记录 scope 缺实跑数 executed' });
    const passed = parseNonNegativeInt(rawScope.passed, 'passed', errors);
    const failed = parseNonNegativeInt(rawScope.failed, 'failed', errors) ?? 0;
    const timedOut = parseNonNegativeInt(rawScope.timed_out, 'timed_out', errors) ?? 0;
    const cancelled = parseNonNegativeInt(rawScope.cancelled, 'cancelled', errors) ?? 0;
    const skipped = parseNonNegativeInt(rawScope.skipped, 'skipped', errors) ?? 0;
    const explicitUnverified = parseNonNegativeInt(rawScope.unverified, 'unverified', errors);

    let items = null;
    if (rawScope.items !== undefined) {
      if (!Array.isArray(rawScope.items) || rawScope.items.some((x) => !nonEmpty(x))) {
        errors.push({ code: 'invalid_scope_items', message: 'scope.items 必须是非空字符串数组' });
      } else {
        const trimmedItems = rawScope.items.map((x) => x.trim());
        const uniqueItems = [...new Set(trimmedItems)];
        if (uniqueItems.length !== trimmedItems.length) {
          errors.push({ code: 'duplicate_scope_items', message: 'scope.items 含重复项，禁止重复计数' });
        }
        items = uniqueItems;
      }
    }

    if (typeof total === 'number' && typeof executed === 'number') {
      if (executed > total) {
        errors.push({ code: 'executed_exceeds_total', message: `scope.executed (${executed}) 不能大于分母 total (${total})` });
      }
      const derivedPassed = passed !== undefined
        ? passed
        : (outcome === 'passed' ? executed : (outcome === 'zero_sample' || outcome === 'unverified' || outcome === 'waived' ? 0 : Math.max(0, executed - failed - timedOut - cancelled - skipped)));
      if (derivedPassed === null) {
        // already recorded invalid_scope_count
      } else {
        if (derivedPassed > executed) {
          errors.push({ code: 'passed_exceeds_executed', message: `scope.passed (${derivedPassed}) 不能大于 executed (${executed})` });
        }
        if (derivedPassed + failed > executed) {
          errors.push({ code: 'counts_exceed_executed', message: `scope.passed + failed (${derivedPassed + failed}) 超过 executed (${executed})` });
        }
        const inRunNotDone = Math.max(0, executed - derivedPassed - failed - skipped);
        const computedUnverified = Math.min(total, Math.max(0, total - executed) + inRunNotDone);
        const unverified = explicitUnverified !== undefined ? Math.max(explicitUnverified, computedUnverified) : computedUnverified;
        if (explicitUnverified !== undefined && explicitUnverified < computedUnverified) {
          errors.push({ code: 'unverified_underreported', message: `scope.unverified (${explicitUnverified}) 小于未核数 (${computedUnverified})` });
        }
        if (items !== null && items.length !== executed) {
          errors.push({ code: 'scope_items_count_mismatch', message: `去重后的 scope.items 数量 (${items.length}) 与 executed (${executed}) 不一致` });
        }
        if (timedOut > total) {
          errors.push({ code: 'timed_out_exceeds_total', message: `scope.timed_out (${timedOut}) 超过 total (${total})` });
        }
        if (cancelled > total) {
          errors.push({ code: 'cancelled_exceeds_total', message: `scope.cancelled (${cancelled}) 超过 total (${total})` });
        }
        if (derivedPassed + failed + skipped > total) {
          errors.push({ code: 'counts_exceed_total', message: `scope.passed + failed + skipped 超过 total (${total})` });
        }

        // Outcome vs scope consistency invariants
        if (outcome === 'passed') {
          if (total === 0 || executed === 0) {
            errors.push({ code: 'zero_sample_cannot_pass', message: '零样本（total=0 或 executed=0）不能标为 passed' });
          }
          if (executed < total || derivedPassed < total || unverified > 0) {
            errors.push({ code: 'partial_cannot_pass', message: `部分执行（${derivedPassed}/${total}，未核 ${unverified}）不能标为 passed` });
          }
          if (failed > 0) {
            errors.push({ code: 'failed_cannot_pass', message: `存在 ${failed} 条失败项，不能标为 passed` });
          }
          if (timedOut > 0) {
            errors.push({ code: 'timed_out_cannot_pass', message: `存在超时项（timed_out=${timedOut}），不能标为 passed` });
          }
          if (cancelled > 0) {
            errors.push({ code: 'cancelled_cannot_pass', message: `存在取消项（cancelled=${cancelled}），不能标为 passed` });
          }
          if (skipped > 0) {
            errors.push({ code: 'skipped_cannot_pass', message: `存在跳过项（skipped=${skipped}），不能标为 passed` });
          }
          if (method === 'simulated') {
            errors.push({ code: 'simulated_cannot_claim_passed', message: '模拟验证（method=simulated）不得直接标为实测 passed，须标 outcome=simulated' });
          }
        } else if (outcome === 'zero_sample') {
          if (total > 0 && executed > 0) {
            errors.push({ code: 'outcome_scope_contradiction', message: 'outcome=zero_sample 但 total 与 executed 均大于 0' });
          }
        } else if (outcome === 'partial') {
          if (total === 0 || (executed === total && derivedPassed === total && failed === 0 && timedOut === 0 && cancelled === 0 && unverified === 0)) {
            errors.push({ code: 'outcome_scope_contradiction', message: 'outcome=partial 但 scope 显示已完成全部或总数为 0' });
          }
        } else if (outcome === 'failed') {
          if (failed === 0 && executed > 0 && derivedPassed === executed && timedOut === 0 && cancelled === 0) {
            errors.push({ code: 'outcome_scope_contradiction', message: 'outcome=failed 但 scope 显示无失败且全部通过' });
          }
        } else if (outcome === 'timed_out') {
          if (timedOut === 0 && executed === total && unverified === 0) {
            errors.push({ code: 'outcome_scope_contradiction', message: 'outcome=timed_out 但 timed_out=0 且无未核剩余项' });
          }
        } else if (outcome === 'cancelled') {
          if (cancelled === 0 && executed === total && unverified === 0) {
            errors.push({ code: 'outcome_scope_contradiction', message: 'outcome=cancelled 但 cancelled=0 且无未核剩余项' });
          }
        }

        scope = {
          total,
          executed,
          passed: derivedPassed,
          failed,
          timed_out: timedOut,
          cancelled,
          skipped,
          unverified,
          ...(items ? { items } : {}),
          ...(nonEmpty(rawScope.label) ? { label: rawScope.label.trim() } : {}),
        };
      }
    }
  }

  const canonicalKey = (taskRef && scId && versionInfo && actor && method && recordRef)
    ? `${taskRef.toLowerCase()}|${scId}|${versionInfo.sha}|${actor}|${method}|${recordRef}`
    : null;

  const id = nonEmpty(record.id)
    ? record.id.trim()
    : (canonicalKey ? `vr-${hashObject(canonicalKey).slice(0, 12)}` : null);

  const normalized = errors.length === 0 ? {
    id,
    task: taskRef,
    sc_id: scId,
    version: versionInfo.raw,
    version_info: versionInfo,
    actor,
    method,
    at,
    scope,
    record_ref: recordRef,
    outcome,
    canonical_key: canonicalKey,
    ...(nonEmpty(record.supersedes_id) ? { supersedes_id: record.supersedes_id.trim() } : {}),
  } : null;

  return { ok: errors.length === 0, record: normalized, errors };
}

/**
 * 核对证据版本是否匹配当前被测版本（提交更新后旧结果自动失效）。
 * expectedVersions 可包含当前 root revision（64 位）以及各已合并子 PR 的 40 位 head SHA（或 prRef@sha）。
 */
export function checkVersionFreshness(record, expectedVersions) {
  if (!expectedVersions || expectedVersions.size === 0) {
    return { fresh: true, reason: null };
  }
  const v = record?.version_info ?? normalizeVersion(record?.version);
  if (!v) return { fresh: false, code: 'invalid_version', reason: '无法解析被测版本' };

  const expected = new Set([...expectedVersions].map((x) => String(x).trim().toLowerCase()));
  if (expected.has(v.raw)) return { fresh: true, reason: null };
  if (v.kind === 'pr_sha' && expected.has(v.sha)) {
    const prScopedEntries = [...expected].filter((e) => e.includes('@'));
    if (prScopedEntries.length > 0 && !expected.has(v.raw)) {
      return {
        fresh: false,
        code: 'stale_version',
        reason: `证据版本 ${v.raw} 与当前已合并 PR 提交不匹配，须对新提交复测`,
      };
    }
    return { fresh: true, reason: null };
  }
  if (v.kind === 'sha') {
    const expectedShas = new Set([...expected].map((e) => (e.includes('@') ? e.split('@')[1] : e)));
    if (expectedShas.has(v.sha)) return { fresh: true, reason: null };
  }
  return {
    fresh: false,
    code: 'stale_version',
    reason: `证据版本 ${v.raw} 已过期（不匹配当前被测提交/revision），更新提交后须失效复测`,
  };
}

/**
 * 只读核验原件：调用方提供 readOriginal(recordRef, record) 或不可变原件映射 originals。
 * 原件缺失、读取失败，或主体/版本/方法/结果/范围计数与原件不符，一律拒绝，不采信自填数字。
 */
export function verifyEvidenceAgainstOriginal(record, readOriginal) {
  if (typeof readOriginal !== 'function') {
    return { verified: false, skipped: true, original: null, errors: [] };
  }
  let rawOriginal;
  try {
    rawOriginal = readOriginal(record.record_ref, record);
  } catch (err) {
    return {
      verified: false,
      skipped: false,
      original: null,
      errors: [{
        code: 'original_read_error',
        message: `无法只读核验原件 ${record.record_ref}：${err?.message ?? err}`,
      }],
    };
  }
  if (!rawOriginal || typeof rawOriginal !== 'object' || Array.isArray(rawOriginal)) {
    return {
      verified: false,
      skipped: false,
      original: null,
      errors: [{
        code: 'original_not_found',
        message: `找不到可核验原件 ${record.record_ref}，不采信自填数字`,
      }],
    };
  }

  const origNorm = normalizeVerificationRecord({
    task: rawOriginal.task,
    sc_id: rawOriginal.sc_id,
    version: rawOriginal.version,
    actor: rawOriginal.actor,
    method: rawOriginal.method,
    at: rawOriginal.at,
    scope: rawOriginal.scope,
    record_ref: rawOriginal.record_ref,
    outcome: rawOriginal.outcome,
    ...(rawOriginal.id ? { id: rawOriginal.id } : {}),
    ...(nonEmpty(rawOriginal.supersedes_id) ? { supersedes_id: rawOriginal.supersedes_id } : {}),
  });
  if (!origNorm.ok) {
    return {
      verified: false,
      skipped: false,
      original: null,
      errors: [{
        code: 'original_invalid',
        message: `原件 ${record.record_ref} 自身结构无效：${origNorm.errors.map((e) => e.message).join('；')}`,
      }],
    };
  }

  const orig = origNorm.record;
  const errors = [];
  if (orig.actor !== record.actor) {
    errors.push({
      code: 'actor_mismatch_with_original',
      message: `主体错位：原件 ${record.record_ref} 实际执行主体为 ${orig.actor}，不得改写为 ${record.actor}`,
    });
  }
  if (orig.version !== record.version) {
    errors.push({
      code: 'version_mismatch_with_original',
      message: `版本不符：原件 ${record.record_ref} 版本为 ${orig.version}，申报为 ${record.version}`,
    });
  }
  if (orig.task.toLowerCase() !== record.task.toLowerCase()) {
    errors.push({
      code: 'task_mismatch_with_original',
      message: `任务不符：原件 ${record.record_ref} 绑定任务 ${orig.task}，申报为 ${record.task}`,
    });
  }
  if (orig.sc_id !== record.sc_id) {
    errors.push({
      code: 'sc_mismatch_with_original',
      message: `验收项不符：原件 ${record.record_ref} 绑定 ${orig.sc_id}，申报为 ${record.sc_id}`,
    });
  }
  if (orig.method !== record.method) {
    errors.push({
      code: 'method_mismatch_with_original',
      message: `方法不符：原件 ${record.record_ref} 方法为 ${orig.method}，申报为 ${record.method}`,
    });
  }
  if (orig.outcome !== record.outcome) {
    errors.push({
      code: 'outcome_mismatch_with_original',
      message: `结果不符：原件 ${record.record_ref} 实际结果为 ${orig.outcome}，申报为 ${record.outcome}`,
    });
  }
  if (orig.record_ref !== record.record_ref) {
    errors.push({
      code: 'record_ref_mismatch_with_original',
      message: `引用不符：原件记录引用为 ${orig.record_ref}，申报为 ${record.record_ref}`,
    });
  }
  if (Date.parse(orig.at) !== Date.parse(record.at)) {
    errors.push({
      code: 'timestamp_mismatch_with_original',
      message: `时间不符：原件 ${record.record_ref} 执行时间为 ${orig.at}，申报为 ${record.at}`,
    });
  }
  if (nonEmpty(record.supersedes_id) && orig.supersedes_id !== record.supersedes_id) {
    errors.push({
      code: 'supersedes_id_mismatch_with_original',
      message: `复测关联不符：原件 ${record.record_ref} 的 supersedes_id 为 ${orig.supersedes_id ?? '无'}，申报为 ${record.supersedes_id}`,
    });
  }

  const s1 = orig.scope;
  const s2 = record.scope;
  if (
    s1.total !== s2.total
    || s1.executed !== s2.executed
    || s1.passed !== s2.passed
    || s1.failed !== s2.failed
    || s1.timed_out !== s2.timed_out
    || s1.cancelled !== s2.cancelled
    || s1.skipped !== s2.skipped
    || s1.unverified !== s2.unverified
  ) {
    errors.push({
      code: 'self_reported_count_mismatch',
      message: `自填数字与原件不符：原件 ${record.record_ref} 实测 ${s1.executed}/${s1.total}（通过 ${s1.passed}、失败 ${s1.failed}、超时 ${s1.timed_out}、未核 ${s1.unverified}），申报为 ${s2.executed}/${s2.total}（通过 ${s2.passed}、失败 ${s2.failed}、超时 ${s2.timed_out}、未核 ${s2.unverified}）`,
    });
  }
  if (!orig.scope.items && record.scope.items) {
    errors.push({
      code: 'scope_items_not_in_original',
      message: `原件 ${record.record_ref} 未包含条目清单，禁止自行补充 scope.items`,
    });
  } else if (orig.scope.items && !record.scope.items) {
    errors.push({
      code: 'scope_items_omitted_from_claim',
      message: `原件 ${record.record_ref} 包含条目清单，申报不得省略 scope.items`,
    });
  } else if (orig.scope.items && record.scope.items) {
    const a = [...orig.scope.items].sort().join('\0');
    const b = [...record.scope.items].sort().join('\0');
    if (a !== b) {
      errors.push({
        code: 'scope_items_mismatch_with_original',
        message: `原件 ${record.record_ref} 实跑条目清单与申报不一致`,
      });
    }
  }

  return {
    verified: errors.length === 0,
    skipped: false,
    original: orig,
    errors,
  };
}

function recordContentSignature(rec) {
  const items = Array.isArray(rec?.scope?.items) ? [...rec.scope.items].sort().join('\0') : '';
  const ts = Date.parse(rec?.at);
  return [
    rec?.canonical_key ?? '',
    Number.isFinite(ts) ? String(ts) : String(rec?.at ?? ''),
    String(rec?.outcome ?? ''),
    String(rec?.scope?.total ?? ''),
    String(rec?.scope?.executed ?? ''),
    String(rec?.scope?.passed ?? ''),
    String(rec?.scope?.failed ?? ''),
    String(rec?.scope?.timed_out ?? ''),
    String(rec?.scope?.cancelled ?? ''),
    String(rec?.scope?.skipped ?? ''),
    String(rec?.scope?.unverified ?? ''),
    items,
  ].join('|');
}

/**
 * 证据去重：仅合并完全等价的重复记录，先核实同编号和同引用冲突，绝不按不含运行时间/结果的键静默丢弃失败记录。
 */
export function deduplicateEvidenceRecords(records) {
  const byContentKey = new Map();
  const byCanonicalKey = new Map();
  const byId = new Map();
  const unique = [];
  const duplicates = [];
  const conflicts = [];

  for (const rec of records) {
    if (!rec) continue;
    const sig = recordContentSignature(rec);
    const prevById = byId.get(rec.id);
    if (prevById) {
      if (recordContentSignature(prevById) !== sig) {
        conflicts.push({
          code: 'duplicate_record_id_conflict',
          message: `证据编号 ${rec.id} 指向不同的原件记录，禁止复用编号`,
        });
        unique.push(rec);
        continue;
      }
      duplicates.push({
        id: rec.id,
        record_ref: rec.record_ref,
        actor: rec.actor,
        sc_id: rec.sc_id,
      });
      continue;
    }
    const prevByContent = byContentKey.get(sig);
    if (prevByContent) {
      duplicates.push({
        id: rec.id,
        record_ref: rec.record_ref,
        actor: rec.actor,
        sc_id: rec.sc_id,
      });
      continue;
    }
    const prevByCanonical = byCanonicalKey.get(rec.canonical_key);
    if (prevByCanonical) {
      if (prevByCanonical.outcome !== rec.outcome) {
        conflicts.push({
          code: 'conflicting_records_same_ref',
          message: `同一记录引用 ${rec.record_ref} 存在相互矛盾的结果（${prevByCanonical.outcome} 与 ${rec.outcome}），禁止忽略冲突`,
        });
      }
    } else {
      byCanonicalKey.set(rec.canonical_key, rec);
    }
    byId.set(rec.id, rec);
    byContentKey.set(sig, rec);
    unique.push(rec);
  }
  return { unique, duplicates, conflicts };
}

/**
 * 按实际执行主体分别汇总：执行者、Lead、BUILD、用户严格分离，绝不跨主体相加。
 * 同一主体内如提供 scope.items，按条目集合去重；否则取唯一原件中不重复计数的值。
 */
export function summarizeByActor(records, citations = []) {
  const summary = {};
  for (const actor of VERIFICATION_ACTORS) {
    summary[actor] = {
      actor,
      label: ACTOR_LABELS[actor],
      direct_records: 0,
      direct_executed: 0,
      direct_passed: 0,
      direct_total: 0,
      failed: 0,
      timed_out: 0,
      cancelled: 0,
      skipped: 0,
      unverified: 0,
      complete: false,
      outcomes: [],
      record_refs: [],
      cited_records: [],
    };
  }

  const actorBuckets = new Map();
  for (const rec of records ?? []) {
    if (!rec || !ACTOR_SET.has(rec.actor)) continue;
    const list = actorBuckets.get(rec.actor) ?? [];
    list.push(rec);
    actorBuckets.set(rec.actor, list);
  }

  for (const actor of VERIFICATION_ACTORS) {
    const list = actorBuckets.get(actor) ?? [];
    const target = summary[actor];
    target.direct_records = list.length;

    const bySc = new Map();
    for (const rec of list) {
      const key = rec.sc_id;
      const arr = bySc.get(key) ?? [];
      arr.push(rec);
      bySc.set(key, arr);
      target.outcomes.push(rec.outcome);
      target.record_refs.push(rec.record_ref);
    }

    let allScComplete = list.length > 0;
    for (const group of bySc.values()) {
      const realGroup = group.filter((r) => r.outcome !== 'simulated' && r.method !== 'simulated' && r.outcome !== 'waived' && r.outcome !== 'unverified');
      let groupTotal = Math.max(...group.map((r) => Number(r.scope?.total ?? 0)));
      let groupExecuted;
      let groupPassed;
      let groupUnverified;
      let groupFailed = Math.max(...group.map((r) => Number(r.scope?.failed ?? 0)));
      let groupTimedOut = Math.max(...group.map((r) => Number(r.scope?.timed_out ?? 0)));
      let groupCancelled = Math.max(...group.map((r) => Number(r.scope?.cancelled ?? 0)));
      let groupSkipped = Math.max(...group.map((r) => Number(r.scope?.skipped ?? 0)));
      if (realGroup.length === 0) {
        groupExecuted = 0;
        groupPassed = 0;
        groupUnverified = groupTotal;
      } else {
        const hasItems = realGroup.every((r) => Array.isArray(r.scope?.items));
        if (hasItems) {
          groupTotal = Math.max(...realGroup.map((r) => Number(r.scope?.total ?? 0)));
          // 按 scope.items 交集聚类：无交集的分段记录可累加，有交集的分段去重不重复计数
          const visited = new Set();
          const clusters = [];
          for (let i = 0; i < realGroup.length; i += 1) {
            if (visited.has(i)) continue;
            const cluster = [];
            const clusterItems = new Set();
            const queue = [i];
            visited.add(i);
            while (queue.length > 0) {
              const idx = queue.shift();
              const rec = realGroup[idx];
              cluster.push(rec);
              for (const item of rec.scope.items) clusterItems.add(item);
              for (let j = 0; j < realGroup.length; j += 1) {
                if (visited.has(j)) continue;
                if (realGroup[j].scope.items.some((item) => clusterItems.has(item))) {
                  visited.add(j);
                  queue.push(j);
                }
              }
            }
            clusters.push({ records: cluster, items: clusterItems });
          }

          let sumExec = 0;
          let sumPassed = 0;
          let sumFailed = 0;
          let sumSkipped = 0;
          let sumInRunUnv = 0;
          let sumInRunTimedOut = 0;
          let sumInRunCancelled = 0;
          for (const cluster of clusters) {
            const cSorted = cluster.records.slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
            const cExec = cluster.items.size;
            const latestByItem = new Map();
            for (const r of cSorted) {
              for (const item of r.scope.items) latestByItem.set(item, r);
            }
            const ownedCountByRec = new Map();
            for (const r of latestByItem.values()) {
              ownedCountByRec.set(r, (ownedCountByRec.get(r) ?? 0) + 1);
            }
            const inRunNotDone = (r) => Math.max(
              0,
              Number(r.scope?.executed ?? 0)
                - Number(r.scope?.passed ?? 0)
                - Number(r.scope?.failed ?? 0)
                - Number(r.scope?.skipped ?? 0),
            );
            let cPassed = 0;
            let cFailed = 0;
            let cSkipped = 0;
            let cInRunUnv = 0;
            let cInRunTimedOut = 0;
            let cInRunCancelled = 0;
            for (const [r, owned] of ownedCountByRec.entries()) {
              const rExec = Number(r.scope?.executed ?? r.scope.items.length);
              const superseded = Math.max(0, rExec - owned);
              const rPassed = Number(r.scope?.passed ?? 0);
              const rFailed = Number(r.scope?.failed ?? 0);
              const rSkipped = Number(r.scope?.skipped ?? 0);
              const rNotDone = inRunNotDone(r);
              const rInRunTo = Math.min(Number(r.scope?.timed_out ?? 0), rNotDone);
              const rInRunCancel = Math.min(Number(r.scope?.cancelled ?? 0), rNotDone);
              // 至少 guaranteed 通过数（保守不夸大通过），同时保守不低报失败/超时/取消/未核
              cPassed += Math.max(0, rPassed - superseded);
              cFailed += Math.min(owned, rFailed);
              cSkipped += Math.min(owned, rSkipped);
              cInRunUnv += Math.min(owned, rNotDone);
              cInRunTimedOut += Math.min(owned, rInRunTo);
              cInRunCancelled += Math.min(owned, rInRunCancel);
            }
            cPassed = Math.min(cExec, cPassed);
            cFailed = Math.min(cExec - cPassed, cFailed);
            cSkipped = Math.min(cExec - cPassed - cFailed, cSkipped);
            cInRunUnv = Math.min(cExec - cPassed, Math.max(cInRunUnv, cExec - cPassed - cFailed - cSkipped));
            cInRunTimedOut = Math.min(cInRunUnv, cInRunTimedOut);
            cInRunCancelled = Math.min(cInRunUnv, cInRunCancelled);

            sumExec += cExec;
            sumPassed += cPassed;
            sumFailed += cFailed;
            sumSkipped += cSkipped;
            sumInRunUnv += cInRunUnv;
            sumInRunTimedOut += cInRunTimedOut;
            sumInRunCancelled += cInRunCancelled;
          }

          // 各分段可能只声明本段总数，合并后的分母至少包含所有去重实测项。
          groupTotal = Math.max(groupTotal, sumExec);
          groupExecuted = sumExec;
          groupPassed = Math.min(groupExecuted, sumPassed);
          const unexecuted = Math.max(0, groupTotal - groupExecuted);
          groupUnverified = Math.min(groupTotal, unexecuted + sumInRunUnv);
          groupFailed = Math.min(groupTotal, Math.max(groupFailed, sumFailed));
          groupSkipped = Math.min(groupTotal, Math.max(groupSkipped, sumSkipped));
          const unexecTimedOut = Math.max(...realGroup.map((r) => {
            const notDone = Math.max(0, Number(r.scope?.executed ?? 0) - Number(r.scope?.passed ?? 0) - Number(r.scope?.failed ?? 0) - Number(r.scope?.skipped ?? 0));
            return Math.max(0, Number(r.scope?.timed_out ?? 0) - notDone);
          }));
          const unexecCancelled = Math.max(...realGroup.map((r) => {
            const notDone = Math.max(0, Number(r.scope?.executed ?? 0) - Number(r.scope?.passed ?? 0) - Number(r.scope?.failed ?? 0) - Number(r.scope?.skipped ?? 0));
            return Math.max(0, Number(r.scope?.cancelled ?? 0) - notDone);
          }));
          groupTimedOut = Math.min(groupTotal, Math.max(groupTimedOut, sumInRunTimedOut + Math.min(unexecuted, unexecTimedOut)));
          groupCancelled = Math.min(groupTotal, Math.max(groupCancelled, sumInRunCancelled + Math.min(unexecuted, unexecCancelled)));
        } else {
          const sorted = realGroup.slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
          const latest = sorted.at(-1);
          groupTotal = Number(latest.scope?.total ?? 0);
          groupExecuted = Number(latest.scope?.executed ?? 0);
          groupPassed = Number(latest.scope?.passed ?? 0);
          const latestNotDone = Math.max(
            0,
            groupExecuted - groupPassed - Number(latest.scope?.failed ?? 0) - Number(latest.scope?.skipped ?? 0),
          );
          groupUnverified = Math.min(
            groupTotal,
            Math.max(
              Math.max(0, groupTotal - groupExecuted) + latestNotDone,
              Number(latest.scope?.unverified ?? 0),
            ),
          );
        }
      }

      target.direct_total += groupTotal;
      target.direct_executed += groupExecuted;
      target.direct_passed += groupPassed;
      target.failed += groupFailed;
      target.timed_out += groupTimedOut;
      target.cancelled += groupCancelled;
      target.skipped += groupSkipped;
      target.unverified += groupUnverified;

      const groupPassedAll = group.some((r) => r.outcome === 'passed')
        && !group.some((r) => r.outcome !== 'passed')
        && groupTotal > 0
        && groupExecuted === groupTotal
        && groupPassed === groupTotal
        && groupFailed === 0
        && groupUnverified === 0;
      if (!groupPassedAll) allScComplete = false;
    }

    target.complete = allScComplete && target.direct_total > 0 && target.direct_executed === target.direct_total && target.failed === 0 && target.unverified === 0;
    target.outcomes = [...new Set(target.outcomes)];
  }

  for (const cite of citations ?? []) {
    if (!cite || !ACTOR_SET.has(cite.cited_by)) continue;
    summary[cite.cited_by].cited_records.push({
      sc_id: cite.sc_id,
      source_actor: cite.source_actor,
      record_ref: cite.record_ref,
      version: cite.version,
      outcome: cite.outcome,
      executed: cite.executed,
      total: cite.total,
    });
  }

  return summary;
}

/**
 * 构建原件只读查找函数。
 * 优先级：外部 readOriginal > 外部 originals 映射。绝不允许未验证的自填对象覆盖外部原件。
 */
export function createOriginalReader({ readOriginal = null, originals = null } = {}) {
  if (typeof readOriginal === 'function') return readOriginal;
  if (!originals) return null;

  const allItems = Array.isArray(originals)
    ? originals
    : (originals instanceof Map ? [...originals.values()] : (typeof originals === 'object' ? Object.values(originals) : null));
  if (!allItems) return null;

  const idContentByKey = new Map();
  const ambiguousIds = new Set();
  const outcomesByRefActorVer = new Map();
  const outcomesByRefVer = new Map();

  // 一次运行可覆盖多个任务，按编号或按引用查找时都沿用原件校验的任务口径。
  const taskKey = (item) => {
    try {
      return parseIssueRef(item?.task).ref.toLowerCase();
    } catch {
      // 无效任务无法匹配合法任务，原件内容仍由后续校验拒绝。
      return null;
    }
  };
  const itemScopeKeys = (item) => {
    const ref = nonEmpty(item?.record_ref) ? item.record_ref.trim() : '';
    if (!ref) return null;
    const scId = nonEmpty(item?.sc_id) ? item.sc_id.trim() : '';
    const actor = normalizeActor(item?.actor) ?? '';
    const ver = normalizeVersion(item?.version)?.sha ?? '';
    return {
      ref,
      refActorVer: JSON.stringify([ref, taskKey(item), scId, actor, ver]),
      refVer: JSON.stringify([ref, taskKey(item), scId, ver]),
    };
  };

  for (const item of allItems) {
    if (!item || typeof item !== 'object') continue;
    if (nonEmpty(item.id)) {
      const idKey = item.id.trim();
      const rawSig = hashObject(item);
      if (idContentByKey.has(idKey)) {
        if (idContentByKey.get(idKey) !== rawSig) ambiguousIds.add(idKey);
      } else {
        idContentByKey.set(idKey, rawSig);
      }
    }
    const keys = itemScopeKeys(item);
    if (keys) {
      const normOutcome = normalizeOutcome(item.outcome) ?? '<invalid>';
      const addOutcome = (map, key, val) => {
        const set = map.get(key) ?? new Set();
        set.add(val);
        map.set(key, set);
      };
      addOutcome(outcomesByRefActorVer, keys.refActorVer, normOutcome);
      addOutcome(outcomesByRefVer, keys.refVer, normOutcome);
      if (Number(item.scope?.failed ?? 0) > 0 && normOutcome !== 'failed') {
        addOutcome(outcomesByRefActorVer, keys.refActorVer, 'failed');
        addOutcome(outcomesByRefVer, keys.refVer, 'failed');
      }
    }
  }

  const checkFound = (found) => {
    if (!found) return null;
    if (nonEmpty(found.id) && ambiguousIds.has(found.id.trim())) {
      throw new Error(`原件编号 ${found.id.trim()} 存在多条冲突原件，拒绝按顺序选取`);
    }
    const keys = itemScopeKeys(found);
    if (keys) {
      const conflictOutcomes = (outcomesByRefActorVer.get(keys.refActorVer)?.size ?? 0) > 1
        ? outcomesByRefActorVer.get(keys.refActorVer)
        : ((outcomesByRefVer.get(keys.refVer)?.size ?? 0) > 1 ? outcomesByRefVer.get(keys.refVer) : null);
      if (conflictOutcomes) {
        throw new Error(`同一记录引用 ${keys.ref} 在原件库中存在相互矛盾的结果（${[...conflictOutcomes].join(' 与 ')}），禁止择优单报`);
      }
    }
    return found;
  };

  if (originals instanceof Map) {
    return (recordRef, record) => {
      if (record?.id && ambiguousIds.has(record.id)) {
        throw new Error(`原件编号 ${record.id} 存在多条冲突原件，拒绝按顺序选取`);
      }
      const found = (record?.id ? originals.get(record.id) : null) ?? originals.get(recordRef) ?? null;
      return checkFound(found);
    };
  }
  if (Array.isArray(originals)) {
    const byId = new Map();
    const byComposite = new Map();
    const ambiguousComposite = new Set();
    const byRef = new Map();
    const ambiguousRefs = new Set();
    for (const item of originals) {
      if (!item || typeof item !== 'object') continue;
      if (nonEmpty(item.id)) {
        const idKey = item.id.trim();
        if (!byId.has(idKey)) byId.set(idKey, item);
      }
      if (nonEmpty(item.record_ref)) {
        const ref = item.record_ref.trim();
        const scId = nonEmpty(item.sc_id) ? item.sc_id.trim() : '';
        const actor = normalizeActor(item.actor) ?? '';
        if (scId || actor) {
          const compKey = JSON.stringify([ref, taskKey(item), scId, actor]);
          if (byComposite.has(compKey)) ambiguousComposite.add(compKey);
          else byComposite.set(compKey, item);
        }
        if (byRef.has(ref)) ambiguousRefs.add(ref);
        else byRef.set(ref, item);
      }
    }
    return (recordRef, record) => {
      if (record?.id) {
        if (ambiguousIds.has(record.id)) {
          throw new Error(`原件编号 ${record.id} 存在多条冲突原件，拒绝按顺序选取`);
        }
        if (byId.has(record.id)) return checkFound(byId.get(record.id));
      }
      const ref = nonEmpty(recordRef) ? recordRef.trim() : '';
      const scId = nonEmpty(record?.sc_id) ? record.sc_id.trim() : '';
      const actor = normalizeActor(record?.actor) ?? '';
      if (ref && (scId || actor)) {
        const compKey = JSON.stringify([ref, taskKey(record), scId, actor]);
        if (ambiguousComposite.has(compKey)) {
          throw new Error(`原件引用 ${ref}（${scId}/${actor}）存在多条冲突原件，拒绝按顺序选取`);
        }
        if (byComposite.has(compKey)) return checkFound(byComposite.get(compKey));
      }
      if (ref && ambiguousRefs.has(ref)) {
        throw new Error(`原件引用 ${ref} 存在多条歧义原件，请使用唯一编号定位`);
      }
      if (ref && byRef.has(ref)) return checkFound(byRef.get(ref));
      return null;
    };
  }
  if (typeof originals === 'object') {
    return (recordRef, record) => {
      if (record?.id && ambiguousIds.has(record.id)) {
        throw new Error(`原件编号 ${record.id} 存在多条冲突原件，拒绝按顺序选取`);
      }
      if (record?.id && Object.hasOwn(originals, record.id)) return checkFound(originals[record.id]);
      if (Object.hasOwn(originals, recordRef)) return checkFound(originals[recordRef]);
      return null;
    };
  }
  return null;
}

const KNOWN_LAYERS = new Set([...Object.keys(LAYER_LEVEL), ...MANUAL_LAYERS]);
const LAYER_ANCHOR_RE = /验证[：:][ \t]*/;
const LAYER_SEP_RE = /^(?:[ \t]*[、,，/+][ \t]*|[ \t]+)/;
const LAYER_TOKEN_RE = /^([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9_=-]|\.[A-Za-z0-9_-])/;

/** 从验收项正文解析所有声明的验证层（兼容多层如 `cindy-mac、paid`）。 */
export function extractLayersFromText(text) {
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

function allLayersForSc(sc) {
  const set = new Set(extractLayersFromText(sc?.text));
  if (nonEmpty(sc?.layer)) set.add(sc.layer.trim());
  return [...set];
}

/**
 * 判断某条 SC 是否要求本人或指定主体独立验证（不可用下游引用替代）。
 * 规则：验收项本身/验证层要求优先，结果行只能加严、不得放宽或覆盖本人独立验证要求。
 */
export function detectIndependentRequirement(sc, row = {}) {
  const text = String(sc?.text ?? '');
  const layers = allLayersForSc(sc);
  if (layers.includes('paid') || REQUIRE_USER_INDEPENDENT_RE.test(text)) {
    return { required: true, actor: 'user', reason: '验收项要求本人独立验证（或涉及 paid/我自己看）' };
  }
  const rowActor = row?.independent_actor ? (normalizeActor(row.independent_actor) ?? String(row.independent_actor)) : null;
  if (REQUIRE_BUILD_INDEPENDENT_RE.test(text)) {
    if (rowActor === 'user') {
      return { required: true, actor: 'user', reason: '结果行显式加严为本人独立验证' };
    }
    return { required: true, actor: 'build', reason: '验收项要求 BUILD 独立复验' };
  }
  if (rowActor) {
    return { required: true, actor: rowActor, reason: '结果行显式要求指定主体独立验证' };
  }
  if (row?.require_independent === true) {
    return { required: true, actor: 'build', reason: '结果行显式要求独立复验' };
  }
  return { required: false, actor: null, reason: null };
}

function isRealEnvironmentSc(sc) {
  const layers = allLayersForSc(sc);
  const text = String(sc?.text ?? '');
  return layers.some((l) => ['cindy-mac', 'cindy-windows', 'cindy-linux', 'github-live', 'e2e', 'live'].includes(l))
    || /真实环境|主力机|真机/.test(text);
}

/**
 * 校验单条 SC 的验收证据、执行主体、引用关系、范围计数、版本新鲜度与矛盾检测。
 */
export function validateScVerification({
  sc,
  row,
  claimant = 'build',
  expectedVersions = null,
  taskVersionMap = null,
  allowedTasks = null,
  readOriginal = null,
  requireOriginal = false,
  handoffScRecord = null,
  allRecordsForSc = [],
}) {
  const resolveExpectedVersions = (taskRef) => {
    const key = nonEmpty(taskRef) ? taskRef.trim().toLowerCase() : '';
    if (taskVersionMap && key && taskVersionMap.has(key)) {
      return taskVersionMap.get(key);
    }
    return expectedVersions;
  };
  const problems = [];
  const scId = sc?.id ?? row?.id ?? 'SC?';
  const normalizedClaimant = normalizeActor(claimant) ?? 'build';
  const rowResult = String(row?.result ?? '').trim();
  const rawMode = row?.claim_mode ?? row?.verification?.claim_mode ?? null;
  const claimMode = rawMode !== null ? normalizeClaimMode(rawMode) : null;
  if (rawMode !== null && !claimMode) {
    problems.push({
      code: 'invalid_claim_mode',
      sc_id: scId,
      message: `${scId} 的 claim_mode 无效（仅允许 ${CLAIM_MODES.join('/')}）：${rawMode}`,
    });
  }

  const rawSourceActor = row?.source_actor ?? row?.verification?.source_actor ?? null;
  const sourceActor = rawSourceActor !== null ? normalizeActor(rawSourceActor) : null;
  if (rawSourceActor !== null && !sourceActor) {
    problems.push({
      code: 'invalid_source_actor',
      sc_id: scId,
      message: `${scId} 的 source_actor 无效（仅允许 ${VERIFICATION_ACTORS.join('/')}）：${rawSourceActor}`,
    });
  }

  const rawRecords = [
    ...(Array.isArray(row?.evidence_records) ? row.evidence_records : []),
    ...(Array.isArray(row?.verification?.records) ? row.verification.records : []),
    ...allRecordsForSc,
  ];

  const normalizedRecords = [];
  for (const rawRec of rawRecords) {
    const res = normalizeVerificationRecord(rawRec, { allowedTasks });
    if (!res.ok) {
      for (const err of res.errors) {
        problems.push({ code: err.code, sc_id: scId, message: `${scId}：${err.message}` });
      }
      continue;
    }
    if (res.record.sc_id !== scId) {
      problems.push({
        code: 'sc_id_mismatch',
        sc_id: scId,
        message: `${scId} 附带的证据记录绑定了其他验收项 ${res.record.sc_id}`,
      });
      continue;
    }
    normalizedRecords.push(res.record);
  }

  const originalCheckedRecords = [];
  const originalVerifiedSet = new Set();

  for (const rec of normalizedRecords) {
    let effectiveRec = rec;
    if (readOriginal) {
      const check = verifyEvidenceAgainstOriginal(rec, readOriginal);
      if (!check.verified) {
        for (const err of check.errors) {
          problems.push({ code: err.code, sc_id: scId, message: `${scId}：${err.message}` });
        }
        continue;
      }
      effectiveRec = check.original ?? rec;
      originalVerifiedSet.add(effectiveRec.id);
    } else if (requireOriginal) {
      problems.push({
        code: 'original_reader_missing',
        sc_id: scId,
        message: `${scId} 缺少只读原件核验来源（${rec.record_ref}），不采信自填数字`,
      });
      continue;
    }
    originalCheckedRecords.push(effectiveRec);
  }

  const dedup = deduplicateEvidenceRecords(originalCheckedRecords);
  for (const conflict of dedup.conflicts) {
    problems.push({ code: conflict.code, sc_id: scId, message: `${scId}：${conflict.message}` });
  }
  if (dedup.duplicates.length > 0 && row?.claimed_scope?.executed !== undefined) {
    const targetActor = claimMode === 'cited' && sourceActor ? sourceActor : normalizedClaimant;
    const dedupSummary = summarizeByActor(dedup.unique);
    const uniqueSum = dedupSummary[targetActor]?.direct_executed ?? 0;
    if (row.claimed_scope.executed > uniqueSum) {
      problems.push({
        code: 'duplicate_counting_forbidden',
        sc_id: scId,
        message: `${scId} 存在重复证据记录且申报计数 (${row.claimed_scope.executed}) 超过去重后实跑数 (${uniqueSum})，禁止重复计数`,
      });
    }
  }

  const verifiedRecords = [];
  const staleRecords = [];

  for (const effectiveRec of dedup.unique) {
    const freshness = checkVersionFreshness(effectiveRec, resolveExpectedVersions(effectiveRec.task));
    if (!freshness.fresh) {
      staleRecords.push({ record: effectiveRec, reason: freshness.reason });
      if (rowResult === '通过') {
        problems.push({ code: freshness.code, sc_id: scId, message: `${scId}：${freshness.reason}` });
      }
      continue;
    }
    verifiedRecords.push(effectiveRec);
  }

  const citations = [];
  if (claimMode === 'cited') {
    if (!sourceActor) {
      problems.push({ code: 'citation_missing_source_actor', sc_id: scId, message: `${scId} 声明为引用（cited），必须注明实际执行主体 source_actor` });
    } else if (sourceActor === normalizedClaimant) {
      problems.push({ code: 'citation_same_actor', sc_id: scId, message: `${scId} 声明为引用（cited），但 source_actor 与声明方相同（${normalizedClaimant}）` });
    }
    for (const rec of verifiedRecords) {
      if (sourceActor && rec.actor === sourceActor) {
        citations.push({
          sc_id: scId,
          cited_by: normalizedClaimant,
          source_actor: rec.actor,
          record_ref: rec.record_ref,
          version: rec.version,
          outcome: rec.outcome,
          executed: rec.scope.executed,
          total: rec.scope.total,
        });
      }
    }
  }

  const byActor = summarizeByActor(verifiedRecords, citations);
  const claimantStats = byActor[normalizedClaimant];

  const claimedScope = row?.claimed_scope ?? row?.verification?.claimed_scope ?? null;
  if (claimedScope && typeof claimedScope === 'object') {
    const targetActor = claimMode === 'cited' && sourceActor ? sourceActor : normalizedClaimant;
    const targetStats = byActor[targetActor];
    const otherActorsExecuted = VERIFICATION_ACTORS
      .filter((a) => a !== targetActor)
      .reduce((acc, a) => acc + byActor[a].direct_executed, 0);

    if (typeof claimedScope.executed === 'number') {
      if (otherActorsExecuted > 0 && claimedScope.executed === targetStats.direct_executed + otherActorsExecuted && claimedScope.executed > targetStats.direct_executed) {
        problems.push({
          code: 'cross_actor_addition_forbidden',
          sc_id: scId,
          message: `${scId} 禁止跨主体相加：${targetActor} 实跑 ${targetStats.direct_executed} 项，不可与其他主体合并为 ${claimedScope.executed} 项`,
        });
      } else if (claimedScope.executed !== targetStats.direct_executed) {
        problems.push({
          code: 'self_reported_count_mismatch',
          sc_id: scId,
          message: `${scId} 自填实跑数 (${claimedScope.executed}) 与 ${targetActor} 原件核验实跑数 (${targetStats.direct_executed}) 不符`,
        });
      }
    }
    if (typeof claimedScope.total === 'number' && claimedScope.total !== targetStats.direct_total) {
      problems.push({
        code: 'self_reported_count_mismatch',
        sc_id: scId,
        message: `${scId} 自填分母 (${claimedScope.total}) 与 ${targetActor} 原件核验分母 (${targetStats.direct_total}) 不符`,
      });
    }
    if (typeof claimedScope.passed === 'number' && claimedScope.passed !== targetStats.direct_passed) {
      problems.push({
        code: 'self_reported_count_mismatch',
        sc_id: scId,
        message: `${scId} 自填通过数 (${claimedScope.passed}) 与 ${targetActor} 原件核验通过数 (${targetStats.direct_passed}) 不符`,
      });
    }
    if (claimedScope.complete === true && !targetStats.complete) {
      problems.push({
        code: 'false_complete_claim',
        sc_id: scId,
        message: `${scId} 申报 ${targetActor} 完整验证（complete=true），但原件核验仅为 ${targetStats.direct_executed}/${targetStats.direct_total}（未核 ${targetStats.unverified}）`,
      });
    }
  }

  const evidenceText = String(row?.evidence ?? '');
  if (row?.independent_complete === true && !claimantStats.complete) {
    problems.push({
      code: 'false_independent_claim',
      sc_id: scId,
      message: `${scId} 申报 ${normalizedClaimant} 完整独立复验，但 ${normalizedClaimant} 原件实测仅为 ${claimantStats.direct_executed}/${claimantStats.direct_total}（未核 ${claimantStats.unverified}）`,
    });
  }
  if (normalizedClaimant === 'build' && claimsFalseFullIndependent('build', evidenceText) && !claimantStats.complete) {
    problems.push({
      code: 'false_independent_claim',
      sc_id: scId,
      message: `${scId} 证据文案声称 BUILD 完整独立复验，但 BUILD 原件实测仅为 ${claimantStats.direct_executed}/${claimantStats.direct_total}（未核 ${claimantStats.unverified}）`,
    });
  }
  if (normalizedClaimant === 'lead' && claimsFalseFullIndependent('lead', evidenceText) && !claimantStats.complete) {
    problems.push({
      code: 'false_independent_claim',
      sc_id: scId,
      message: `${scId} 证据文案声称 Lead 完整独立复验，但 Lead 原件实测仅为 ${claimantStats.direct_executed}/${claimantStats.direct_total}（未核 ${claimantStats.unverified}）`,
    });
  }

  if (handoffScRecord && typeof handoffScRecord === 'object') {
    const handoffActor = normalizeActor(handoffScRecord.actual_actor ?? handoffScRecord.source_actor ?? handoffScRecord.actor);
    if (claimMode === 'cited' && sourceActor && handoffActor && sourceActor !== handoffActor) {
      const hasMatchingVerified = verifiedRecords.some((r) => r.actor === sourceActor);
      if (!hasMatchingVerified) {
        problems.push({
          code: 'handoff_actor_mismatch',
          sc_id: scId,
          message: `${scId} 交接记录实际执行主体为 ${handoffActor}，引用时不得改写为 ${sourceActor}`,
        });
      }
    }
    if (claimMode === 'direct_run' && claimantStats.direct_records === 0 && handoffActor && handoffActor !== normalizedClaimant) {
      problems.push({
        code: 'actor_misattribution',
        sc_id: scId,
        message: `${scId} 交接证据来自 ${handoffActor}，${normalizedClaimant} 无本人实测原件，不得申报为 direct_run`,
      });
    }
    if (rowResult === '通过' && Array.isArray(handoffScRecord.records) && handoffScRecord.records.length > 0) {
      if (verifiedRecords.length === 0) {
        const handoffHasNonPass = handoffScRecord.records.some((r) => r?.outcome !== 'passed' || (r?.unverified ?? 0) > 0);
        if (handoffHasNonPass) {
          problems.push({
            code: 'handoff_evidence_incomplete',
            sc_id: scId,
            message: `${scId} 交接记录存在未完成或非通过证据，在无新的当前版本有效原件前不得标为通过`,
          });
        }
        const handoffHasStale = handoffScRecord.records.some((r) => !checkVersionFreshness(r, resolveExpectedVersions(r?.task)).fresh);
        if (handoffHasStale) {
          problems.push({
            code: 'stale_version',
            sc_id: scId,
            message: `${scId} 交接记录版本已过期（不匹配当前提交/revision），须提供新提交的有效原件`,
          });
        }
      } else {
        for (const hr of handoffScRecord.records) {
          if (!hr || typeof hr !== 'object') continue;
          const hrExpected = resolveExpectedVersions(hr.task);
          if (!checkVersionFreshness(hr, hrExpected).fresh) continue;
          const hrFailed = hr.outcome === 'failed' || (hr.failed ?? hr.scope?.failed ?? 0) > 0;
          if (!hrFailed) continue;
          const hrTs = isValidIsoTimestamp(hr.at) ? Date.parse(hr.at) : NaN;
          const hrTask = nonEmpty(hr.task) ? hr.task.trim().toLowerCase() : null;
          const hrVer = normalizeVersion(hr.version);
          const hrTotal = Number(hr.total ?? hr.scope?.total ?? 0);
          const hrItemHashes = Array.isArray(hr.item_hashes) && hr.item_hashes.length > 0
            ? hr.item_hashes
            : null;
          let hrOrigItems = null;
          if (!hrItemHashes && typeof readOriginal === 'function') {
            try {
              const hrOrig = readOriginal(hr.record_ref, { ...hr, sc_id: hr.sc_id ?? scId });
              const origMatchesHr = hrOrig && typeof hrOrig === 'object'
                && (!nonEmpty(hr.id) || hrOrig.id === hr.id)
                && (!nonEmpty(hrOrig.sc_id) || hrOrig.sc_id === scId)
                && (!nonEmpty(hr.actor) || normalizeActor(hrOrig.actor) === normalizeActor(hr.actor))
                && (!nonEmpty(hr.task) || !nonEmpty(hrOrig.task) || hrOrig.task.trim().toLowerCase() === hr.task.trim().toLowerCase());
              if (origMatchesHr && Array.isArray(hrOrig.scope?.items) && hrOrig.scope.items.length > 0) {
                hrOrigItems = hrOrig.scope.items;
              }
            } catch { /* ignore lookup failure here; fall back to marker items */ }
          }
          const hrMarkerItems = Array.isArray(hr.items) && hr.items.length > 0
            ? hr.items
            : (Array.isArray(hr.scope?.items) && hr.scope.items.length > 0 ? hr.scope.items : null);
          const hasValidRetest = Number.isFinite(hrTs) && verifiedRecords.some((vr) => {
            if (vr.outcome !== 'passed' || vr.scope.failed > 0 || vr.scope.unverified > 0) return false;
            if (hrTask && vr.task.toLowerCase() !== hrTask) return false;
            const vrVer = vr.version_info ?? normalizeVersion(vr.version);
            if (!hrVer || !vrVer || vrVer.sha !== hrVer.sha) return false;
            if (hrVer.kind === 'pr_sha' && vrVer.kind === 'pr_sha' && vrVer.raw !== hrVer.raw) return false;
            if (hrTotal > 0 && (vr.scope.total < hrTotal || vr.scope.executed < hrTotal || vr.scope.passed < hrTotal)) return false;
            if (hrOrigItems) {
              if (!Array.isArray(vr.scope.items)) return false;
              const vrItemSet = new Set(vr.scope.items);
              if (!hrOrigItems.every((item) => vrItemSet.has(item))) return false;
            } else if (hrItemHashes) {
              if (!Array.isArray(vr.scope.items)) return false;
              const vrHashSet = new Set(vr.scope.items.map((item) => hashObject(String(item)).slice(0, 16)));
              if (!hrItemHashes.every((h) => vrHashSet.has(h))) return false;
            } else if (hrMarkerItems) {
              if (!Array.isArray(vr.scope.items)) return false;
              const vrItemSet = new Set(vr.scope.items);
              if (!hrMarkerItems.every((item) => vrItemSet.has(item))) return false;
            }
            const vrTs = Date.parse(vr.at);
            if (!Number.isFinite(vrTs) || vrTs <= hrTs) return false;
            if (nonEmpty(hr.record_ref) && vr.record_ref === hr.record_ref) return false;
            const supersedesMatch = nonEmpty(hr.id) && vr.supersedes_id === hr.id;
            return supersedesMatch || vr.actor === normalizedClaimant;
          });
          if (!hasValidRetest) {
            problems.push({
              code: 'handoff_contradictory_evidence',
              sc_id: scId,
              message: `${scId} 交接记录在当前版本存在失败证据（${hr.actor ?? 'unknown'}:${hr.record_ref ?? hr.id ?? 'unknown'}），当前提交缺少晚于该失败且有依据的后续复测通过原件，禁止标为通过`,
            });
          }
        }
      }
    }
  }

  if (claimMode === 'waived' && rowResult === '通过') {
    problems.push({
      code: 'waived_cannot_claim_passed',
      sc_id: scId,
      message: `${scId} 属于豁免（waived），关单不得改写为实测通过`,
    });
  }
  if (claimMode === 'unverified' && rowResult === '通过') {
    problems.push({
      code: 'unverified_cannot_claim_passed',
      sc_id: scId,
      message: `${scId} 尚未验证（unverified），不得标为通过`,
    });
  }

  const failedRecords = verifiedRecords.filter((r) => r.outcome === 'failed' || r.scope.failed > 0);
  const cancelledRecords = verifiedRecords.filter((r) => r.outcome === 'cancelled' || r.scope.cancelled > 0);
  const timedOutRecords = verifiedRecords.filter((r) => r.outcome === 'timed_out' || r.scope.timed_out > 0);
  const passedRecords = verifiedRecords.filter((r) => r.outcome === 'passed');

  if (failedRecords.length > 0 && rowResult === '通过') {
    problems.push({
      code: 'failed_evidence_blocks_pass',
      sc_id: scId,
      message: `${scId} 当前版本存在失败记录（${failedRecords.map((r) => `${r.actor}:${r.record_ref}`).join('、')}），禁止标为通过`,
    });
  }
  if (failedRecords.length > 0 && passedRecords.length > 0) {
    problems.push({
      code: 'contradictory_evidence',
      sc_id: scId,
      message: `${scId} 当前版本同时存在通过与失败记录，证据相互矛盾，禁止通过`,
    });
  }

  const indep = detectIndependentRequirement(sc, row);
  if (rowResult === '通过' && indep.required) {
    if (indep.actor === 'user') {
      problems.push({
        code: 'personal_verification_required',
        sc_id: scId,
        message: `${scId} ${indep.reason}，不得由代理实测或下游引用替代通过`,
      });
    } else if (claimMode === 'cited') {
      problems.push({
        code: 'independent_verification_required',
        sc_id: scId,
        message: `${scId} 要求 ${indep.actor} 独立验证，不得用下游引用替代`,
      });
    } else if (!byActor[indep.actor]?.complete) {
      problems.push({
        code: 'independent_verification_incomplete',
        sc_id: scId,
        message: `${scId} 要求 ${indep.actor} 完整独立验证，当前实测 ${byActor[indep.actor]?.direct_executed ?? 0}/${byActor[indep.actor]?.direct_total ?? 0}（未核 ${byActor[indep.actor]?.unverified ?? 0}）`,
      });
    }
  }

  const hasStructuredVerification = claimMode !== null
    || rawSourceActor !== null
    || rawRecords.length > 0
    || claimedScope !== null
    || row?.verification !== undefined
    || handoffScRecord !== null
    || requireOriginal;

  if (rowResult === '通过' && hasStructuredVerification) {
    if (claimMode === 'direct_run') {
      const ownRecords = verifiedRecords.filter((r) => r.actor === normalizedClaimant);
      if (ownRecords.length === 0) {
        const otherActors = [...new Set(verifiedRecords.map((r) => r.actor))];
        problems.push({
          code: 'missing_direct_run_evidence',
          sc_id: scId,
          message: otherActors.length > 0
            ? `${scId} 声明为 ${normalizedClaimant} 实测（direct_run），但只有 ${otherActors.join('/')} 的证据记录，禁止把他人测试写为亲测`
            : `${scId} 声明为 ${normalizedClaimant} 实测（direct_run），缺少 ${normalizedClaimant} 的有效原件记录`,
        });
      } else if (!claimantStats.complete) {
        problems.push({
          code: 'incomplete_direct_run_blocks_pass',
          sc_id: scId,
          message: `${scId} 的 ${normalizedClaimant} 实测未完整通过（实跑 ${claimantStats.direct_executed}/${claimantStats.direct_total}，未核 ${claimantStats.unverified}，结果：${claimantStats.outcomes.join('/')}），禁止标为通过`,
        });
      }
      if (isRealEnvironmentSc(sc) && ownRecords.length > 0 && ownRecords.every((r) => r.outcome === 'simulated' || r.method === 'simulated')) {
        problems.push({
          code: 'simulated_cannot_replace_real',
          sc_id: scId,
          message: `${scId} 涉及真实环境/真机验证，仅模拟记录（simulated）不得标为通过`,
        });
      }
    } else if (claimMode === 'cited') {
      const citedRecords = verifiedRecords.filter((r) => sourceActor && r.actor === sourceActor);
      const validCitedPass = citedRecords.filter((r) => r.outcome === 'passed' && r.scope.total > 0 && r.scope.executed === r.scope.total && r.scope.failed === 0 && r.scope.unverified === 0);
      const sourceComplete = sourceActor ? Boolean(byActor[sourceActor]?.complete) : false;
      if (citedRecords.length === 0) {
        problems.push({
          code: 'missing_cited_evidence',
          sc_id: scId,
          message: `${scId} 引用 ${sourceActor ?? '未知主体'} 证据，但缺少有效的当前版本原件记录`,
        });
      } else if (validCitedPass.length === 0 || !sourceComplete) {
        problems.push({
          code: 'cited_evidence_not_passed',
          sc_id: scId,
          message: `${scId} 引用的 ${sourceActor} 证据未完整通过（结果：${citedRecords.map((r) => r.outcome).join('/')}），禁止标为通过`,
        });
      }
      if (isRealEnvironmentSc(sc) && citedRecords.length > 0 && validCitedPass.length === 0 && citedRecords.every((r) => r.outcome === 'simulated' || r.method === 'simulated')) {
        problems.push({
          code: 'simulated_cannot_replace_real',
          sc_id: scId,
          message: `${scId} 涉及真实环境/真机验证，引用模拟记录（simulated）不得标为通过`,
        });
      }
    } else if (claimMode === null) {
      const nonPassRecords = verifiedRecords.filter((r) => r.outcome !== 'passed');
      const otherActorRecords = verifiedRecords.filter((r) => r.actor !== normalizedClaimant);
      if (verifiedRecords.length === 0) {
        if (staleRecords.length === 0) {
          problems.push({
            code: 'missing_verification_evidence',
            sc_id: scId,
            message: `${scId} 缺少有效原件记录，无法标为通过`,
          });
        }
      } else if (passedRecords.length === 0) {
        const outcomes = [...new Set(verifiedRecords.map((r) => r.outcome))];
        problems.push({
          code: 'non_pass_evidence_blocks_pass',
          sc_id: scId,
          message: `${scId} 仅有非通过证据（${outcomes.join('/')}），禁止标为通过`,
        });
      } else if (nonPassRecords.length > 0 || otherActorRecords.length > 0) {
        problems.push({
          code: 'incomplete_evidence_requires_explicit_mode',
          sc_id: scId,
          message: `${scId} 存在非通过或跨主体证据记录，必须显式声明 claim_mode（direct_run 或 cited + source_actor），禁止默认按亲测通过`,
        });
      }
    }
  }

  const originalVerified = verifiedRecords.length > 0 && verifiedRecords.every((r) => originalVerifiedSet.has(r.id));
  const isRealRunRecord = (r) => r.outcome !== 'waived'
    && r.outcome !== 'unverified'
    && r.outcome !== 'simulated'
    && r.method !== 'simulated'
    && r.scope.executed > 0;
  const hasVerifiedDirect = verifiedRecords.some((r) => r.actor === normalizedClaimant && isRealRunRecord(r));
  const hasVerifiedCited = Boolean(sourceActor && verifiedRecords.some((r) => r.actor === sourceActor && isRealRunRecord(r)));
  let effectiveMode = claimMode
    ?? (rowResult === '人工手测' || rowResult === '上线后核'
      ? 'unverified'
      : (claimantStats.complete ? 'direct_run' : 'unverified'));
  if (rowResult !== '通过') {
    if (effectiveMode === 'direct_run' && !hasVerifiedDirect) effectiveMode = 'unverified';
    if (effectiveMode === 'cited' && !hasVerifiedCited) effectiveMode = 'unverified';
  }

  const effectiveSourceActor = effectiveMode === 'cited'
    ? (sourceActor ?? passedRecords[0]?.actor ?? null)
    : (effectiveMode === 'direct_run' ? normalizedClaimant : null);

  return {
    sc_id: scId,
    result: rowResult,
    claimant: normalizedClaimant,
    claim_mode: effectiveMode,
    actual_actor: effectiveSourceActor,
    cited_from: effectiveMode === 'cited' ? effectiveSourceActor : null,
    original_verified: originalVerified,
    by_actor: byActor,
    records: verifiedRecords.map(({ version_info: _vi, canonical_key: _ck, ...rest }) => ({
      ...rest,
      ...(Array.isArray(rest.scope?.items)
        ? { item_hashes: rest.scope.items.map((item) => hashObject(String(item)).slice(0, 16)) }
        : {}),
    })),
    stale_records: staleRecords.map(({ record, reason }) => ({
      id: record.id,
      actor: record.actor,
      version: record.version,
      record_ref: record.record_ref,
      reason,
    })),
    problems,
    ok: problems.length === 0,
  };
}

/**
 * 校验追加式更正记录：必须引用既有验收轮次或证据编号，含更正前后内容与原因，严禁覆盖历史。
 */
export function validateCorrection(correction, { priorVerdicts = null, priorRecords = null } = {}) {
  const errors = [];
  if (!correction || typeof correction !== 'object' || Array.isArray(correction)) {
    return { ok: false, correction: null, errors: [{ code: 'invalid_correction', message: 'correction 必须是对象' }] };
  }
  if (correction.overwrite === true || correction.mutate_history === true || correction.delete_previous === true) {
    errors.push({ code: 'correction_must_be_append_only', message: '更正禁止覆盖、修改或删除既有历史记录，只能追加更正记录' });
  }

  const supersedesVerdict = correction.supersedes_verdict;
  const supersedesRecordId = nonEmpty(correction.supersedes_record_id) ? correction.supersedes_record_id.trim() : null;

  if (supersedesVerdict === undefined && !supersedesRecordId) {
    errors.push({ code: 'missing_supersedes_target', message: '更正记录必须指明原验收轮次 supersedes_verdict 或原记录 supersedes_record_id' });
  }
  if (supersedesVerdict !== undefined) {
    if (!Number.isSafeInteger(supersedesVerdict) || supersedesVerdict < 1) {
      errors.push({ code: 'invalid_supersedes_verdict', message: 'supersedes_verdict 必须是正整数' });
    } else if (Array.isArray(priorVerdicts)) {
      const matched = priorVerdicts.find((v) => v?.number === supersedesVerdict);
      if (!matched) {
        errors.push({ code: 'unknown_supersedes_verdict', message: `找不到原第 ${supersedesVerdict} 次验收记录，无法建立更正追溯链` });
      }
    }
  }
  if (supersedesRecordId && Array.isArray(priorRecords)) {
    if (!priorRecords.some((r) => r?.id === supersedesRecordId)) {
      errors.push({ code: 'unknown_supersedes_record', message: `找不到原证据记录 ${supersedesRecordId}，无法建立更正追溯链` });
    }
  }

  const correctedBy = normalizeActor(correction.corrected_by);
  if (!correctedBy) {
    errors.push({ code: 'invalid_corrected_by', message: `更正记录缺合法主体 corrected_by（仅允许 ${VERIFICATION_ACTORS.join('/')}）` });
  }
  const correctedAt = nonEmpty(correction.corrected_at) ? correction.corrected_at.trim() : '';
  if (!isValidIsoTimestamp(correctedAt)) {
    errors.push({ code: 'invalid_corrected_at', message: '更正记录缺合法 ISO 时间戳 corrected_at' });
  }
  const reason = nonEmpty(correction.reason) ? correction.reason.trim() : '';
  if (!reason) {
    errors.push({ code: 'missing_correction_reason', message: '更正记录缺非空原因 reason' });
  }
  const before = nonEmpty(correction.before) ? correction.before.trim() : '';
  if (!before) {
    errors.push({ code: 'missing_correction_before', message: '更正记录缺更正前记录 before' });
  }
  const after = nonEmpty(correction.after) ? correction.after.trim() : '';
  if (!after) {
    errors.push({ code: 'missing_correction_after', message: '更正记录缺更正后记录 after' });
  }
  if (before && after && before === after) {
    errors.push({ code: 'noop_correction', message: '更正前后内容完全一致，未体现实际更正差异' });
  }
  if (containsLocalPath(before) || containsLocalPath(after) || containsLocalPath(reason)) {
    errors.push({ code: 'local_path_in_correction', message: '更正记录含本机绝对路径' });
  }

  const normalized = errors.length === 0 ? {
    append_only: true,
    ...(supersedesVerdict !== undefined ? { supersedes_verdict: supersedesVerdict } : {}),
    ...(supersedesRecordId ? { supersedes_record_id: supersedesRecordId } : {}),
    corrected_by: correctedBy,
    corrected_at: correctedAt,
    reason: sanitizeVerificationText(reason),
    before: sanitizeVerificationText(before),
    after: sanitizeVerificationText(after),
    ...(Array.isArray(correction.affected_sc) ? { affected_sc: correction.affected_sc.filter((s) => SC_ID_RE.test(String(s))) } : {}),
  } : null;

  return { ok: errors.length === 0, correction: normalized, errors };
}

/**
 * 整单交叉复核入口：供 accept.mjs、accept-preflight.mjs、render-acceptance-handoff.mjs、closeout-preflight.mjs 共用。
 */
export function evaluateVerificationBundle({
  rootRef,
  revision = null,
  mergedPrs = [],
  scItems = [],
  rows = [],
  claimant = 'build',
  evidenceRecords = [],
  originals = null,
  readOriginal = null,
  requireOriginal = false,
  requireAllScRows = false,
  handoffVerification = null,
  priorVerdicts = null,
  priorRecords = null,
  correction = null,
}) {
  const expectedVersions = new Set();
  const taskVersionMap = new Map();
  const addTaskVersion = (taskKey, versionVal) => {
    if (!taskKey || !nonEmpty(versionVal)) return;
    let set = taskVersionMap.get(taskKey);
    if (!set) {
      set = new Set();
      taskVersionMap.set(taskKey, set);
    }
    set.add(versionVal.trim().toLowerCase());
  };

  let rootKey = null;
  const allowedTasks = new Set();
  if (nonEmpty(rootRef)) {
    try {
      rootKey = parseIssueRef(rootRef).ref.toLowerCase();
      allowedTasks.add(rootKey);
    } catch { /* ignore */ }
  }
  if (nonEmpty(revision)) {
    expectedVersions.add(revision.trim().toLowerCase());
    if (rootKey) addTaskVersion(rootKey, revision);
  }
  for (const pr of mergedPrs ?? []) {
    let itemKey = null;
    if (nonEmpty(pr?.item)) {
      try {
        itemKey = parseIssueRef(pr.item).ref.toLowerCase();
        allowedTasks.add(itemKey);
      } catch { /* ignore */ }
    }
    if (nonEmpty(pr?.head)) {
      const sha = pr.head.trim().toLowerCase();
      const prSha = nonEmpty(pr?.ref) ? `${pr.ref.trim().toLowerCase()}@${sha}` : null;
      expectedVersions.add(sha);
      if (prSha) expectedVersions.add(prSha);
      if (rootKey) {
        addTaskVersion(rootKey, sha);
        if (prSha) addTaskVersion(rootKey, prSha);
      }
      if (itemKey) {
        addTaskVersion(itemKey, sha);
        if (prSha) addTaskVersion(itemKey, prSha);
      }
    }
  }

  const reader = createOriginalReader({ readOriginal, originals });
  const topLevelBySc = new Map();
  const topLevelErrors = [];
  for (const rec of Array.isArray(evidenceRecords) ? evidenceRecords : []) {
    const id = nonEmpty(rec?.sc_id) ? rec.sc_id.trim() : null;
    if (!id || !SC_ID_RE.test(id)) {
      topLevelErrors.push({ code: 'invalid_sc_id', sc_id: null, message: `顶层 evidence_records 缺合法 sc_id：${rec?.sc_id ?? '缺失'}` });
      continue;
    }
    const list = topLevelBySc.get(id) ?? [];
    list.push(rec);
    topLevelBySc.set(id, list);
  }

  const handoffBySc = new Map();
  for (const item of handoffVerification?.sc_results ?? []) {
    if (item?.sc_id) handoffBySc.set(item.sc_id, item);
  }

  const scIdSet = new Set((scItems ?? []).map((s) => s?.id).filter(Boolean));
  const rowMap = new Map();
  const rowList = Array.isArray(rows) ? rows : [];
  if (requireAllScRows && !Array.isArray(rows)) {
    topLevelErrors.push({ code: 'missing_sc_rows', sc_id: null, message: '缺少 sc 结果数组，禁止空对象或缺失结果行通过核查' });
  }
  for (const r of rowList) {
    const rid = nonEmpty(r?.id) ? r.id.trim() : null;
    if (!rid || !SC_ID_RE.test(rid)) {
      topLevelErrors.push({ code: 'invalid_sc_row_id', sc_id: null, message: `结果行缺合法 SC 编号：${r?.id ?? '缺失'}` });
      continue;
    }
    if (scIdSet.size > 0 && !scIdSet.has(rid)) {
      topLevelErrors.push({ code: 'unknown_sc_row', sc_id: rid, message: `结果行包含总单未定义的验收项 ${rid}` });
      continue;
    }
    if (rowMap.has(rid)) {
      topLevelErrors.push({ code: 'duplicate_sc_row', sc_id: rid, message: `${rid} 出现重复结果行，禁止覆盖或重复申报` });
      continue;
    }
    rowMap.set(rid, r);
  }
  if (requireAllScRows && scIdSet.size > 0) {
    for (const sc of scItems ?? []) {
      if (!rowMap.has(sc.id)) {
        topLevelErrors.push({ code: 'missing_sc_row', sc_id: sc.id, message: `结果缺少验收项 ${sc.id}，不得遗漏验收项` });
      } else {
        const r = rowMap.get(sc.id);
        const trimmedResult = nonEmpty(r?.result) ? r.result.trim() : '';
        if (!VALID_SC_RESULTS.has(trimmedResult)) {
          topLevelErrors.push({
            code: 'invalid_sc_row_result',
            sc_id: sc.id,
            message: `${sc.id} 缺少合法结论 result（当前：${r?.result ?? '缺失'}）`,
          });
        }
      }
    }
  }

  const scResults = [];
  const allProblems = [...topLevelErrors];
  const allVerifiedRecords = [];
  const allCitations = [];

  for (const sc of scItems ?? []) {
    const row = rowMap.get(sc.id) ?? {};
    const res = validateScVerification({
      sc,
      row,
      claimant,
      expectedVersions,
      taskVersionMap,
      allowedTasks,
      readOriginal: reader,
      requireOriginal,
      handoffScRecord: handoffBySc.get(sc.id) ?? null,
      allRecordsForSc: topLevelBySc.get(sc.id) ?? [],
    });
    scResults.push(res);
    allProblems.push(...res.problems);
    for (const rec of res.records) {
      const verSha = normalizeVersion(rec.version)?.sha ?? rec.version;
      allVerifiedRecords.push({
        ...rec,
        canonical_key: `${rec.task.toLowerCase()}|${rec.sc_id}|${verSha}|${rec.actor}|${rec.method}|${rec.record_ref}`,
      });
    }
    if (res.claim_mode === 'cited' && res.cited_from) {
      for (const rec of res.records.filter((r) => r.actor === res.cited_from)) {
        allCitations.push({
          sc_id: sc.id,
          cited_by: res.claimant,
          source_actor: rec.actor,
          record_ref: rec.record_ref,
          version: rec.version,
          outcome: rec.outcome,
          executed: rec.scope.executed,
          total: rec.scope.total,
        });
      }
    }
  }

  let validatedCorrection = null;
  if (correction !== null && correction !== undefined) {
    const historicalRecords = [];
    if (Array.isArray(priorRecords)) historicalRecords.push(...priorRecords);
    if (Array.isArray(priorVerdicts)) {
      for (const v of priorVerdicts) {
        const parsed = v?.verification ?? parseVerdictVerification(v?.comment?.body).verification;
        for (const sc of parsed?.sc_results ?? []) {
          for (const rec of sc?.records ?? []) historicalRecords.push(rec);
        }
      }
    }
    const corrRes = validateCorrection(correction, {
      priorVerdicts,
      priorRecords: historicalRecords,
    });
    if (!corrRes.ok) {
      for (const err of corrRes.errors) {
        allProblems.push({ code: err.code, sc_id: null, message: err.message });
      }
    } else {
      validatedCorrection = corrRes.correction;
    }
  }

  const dedupAll = deduplicateEvidenceRecords(allVerifiedRecords);
  for (const conflict of dedupAll.conflicts) {
    allProblems.push({ code: conflict.code, sc_id: null, message: conflict.message });
  }
  const byActor = summarizeByActor(dedupAll.unique, allCitations);

  return sanitizeVerificationPayload({
    schema: VERIFICATION_SCHEMA,
    ok: allProblems.length === 0,
    claimant: normalizeActor(claimant) ?? 'build',
    by_actor: byActor,
    sc_results: scResults,
    ...(validatedCorrection ? { correction: validatedCorrection } : {}),
    problems: allProblems,
  });
}

/** 从交接评论中解析结构化验收主体标记。 */
export function parseHandoffVerification(body) {
  const m = HANDOFF_VERIFICATION_MARK_RE.exec(String(body ?? ''));
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    if (parsed?.verification_schema !== VERIFICATION_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 序列化交接评论中的结构化验收主体标记（已脱敏）。 */
export function formatHandoffVerificationMarker(bundle) {
  const compact = sanitizeVerificationPayload({
    verification_schema: VERIFICATION_VERSION,
    claimant: bundle.claimant,
    by_actor: Object.fromEntries(
      VERIFICATION_ACTORS.map((a) => [a, {
        direct_executed: bundle.by_actor[a]?.direct_executed ?? 0,
        direct_passed: bundle.by_actor[a]?.direct_passed ?? 0,
        direct_total: bundle.by_actor[a]?.direct_total ?? 0,
        unverified: bundle.by_actor[a]?.unverified ?? 0,
        failed: bundle.by_actor[a]?.failed ?? 0,
        timed_out: bundle.by_actor[a]?.timed_out ?? 0,
        complete: Boolean(bundle.by_actor[a]?.complete),
        cited_count: bundle.by_actor[a]?.cited_records?.length ?? 0,
      }]),
    ),
    sc_results: (bundle.sc_results ?? []).map((s) => ({
      sc_id: s.sc_id,
      result: s.result,
      claim_mode: s.claim_mode,
      actual_actor: s.actual_actor,
      cited_from: s.cited_from,
      records: (s.records ?? []).map((r) => ({
        id: r.id,
        ...(nonEmpty(r.task) ? { task: r.task } : {}),
        actor: r.actor,
        version: r.version,
        method: r.method,
        ...(nonEmpty(r.at) ? { at: r.at } : {}),
        outcome: r.outcome,
        executed: r.scope?.executed ?? r.executed ?? 0,
        total: r.scope?.total ?? r.total ?? 0,
        failed: r.scope?.failed ?? r.failed ?? 0,
        unverified: r.scope?.unverified ?? r.unverified ?? 0,
        ...(Array.isArray(r.item_hashes)
          ? { item_hashes: r.item_hashes }
          : (Array.isArray(r.scope?.items ?? r.items)
            ? { item_hashes: (r.scope?.items ?? r.items).map((item) => hashObject(String(item)).slice(0, 16)) }
            : {})),
        record_ref: r.record_ref,
      })),
    })),
  });
  return `<!-- approve-exec:verification v1 ${JSON.stringify(compact).replace(/-->/g, '--\\u003e')} -->`;
}

/** 从 BUILD 验收评论中解析结构化验证与更正标记。 */
export function parseVerdictVerification(body) {
  const vMatch = VERDICT_VERIFICATION_MARK_RE.exec(String(body ?? ''));
  const cMatch = VERDICT_CORRECTION_MARK_RE.exec(String(body ?? ''));
  let verification = null;
  let correction = null;
  if (vMatch) {
    try {
      const parsed = JSON.parse(vMatch[1]);
      if (parsed?.verification_schema === VERIFICATION_VERSION) verification = parsed;
    } catch { /* ignore malformed historical marker */ }
  }
  if (cMatch) {
    try {
      const parsed = JSON.parse(cMatch[1]);
      if (parsed?.append_only === true) correction = parsed;
    } catch { /* ignore malformed historical marker */ }
  }
  return { verification, correction };
}

/** 序列化 BUILD 验收评论中的结构化验收主体标记（已脱敏）。 */
export function formatVerdictVerificationMarker(bundle) {
  const compact = sanitizeVerificationPayload({
    verification_schema: VERIFICATION_VERSION,
    claimant: bundle.claimant,
    by_actor: Object.fromEntries(
      VERIFICATION_ACTORS.map((a) => [a, {
        direct_executed: bundle.by_actor[a]?.direct_executed ?? 0,
        direct_passed: bundle.by_actor[a]?.direct_passed ?? 0,
        direct_total: bundle.by_actor[a]?.direct_total ?? 0,
        unverified: bundle.by_actor[a]?.unverified ?? 0,
        failed: bundle.by_actor[a]?.failed ?? 0,
        timed_out: bundle.by_actor[a]?.timed_out ?? 0,
        complete: Boolean(bundle.by_actor[a]?.complete),
        cited_count: bundle.by_actor[a]?.cited_records?.length ?? 0,
      }]),
    ),
    sc_results: (bundle.sc_results ?? []).map((s) => ({
      sc_id: s.sc_id,
      result: s.result,
      claim_mode: s.claim_mode,
      actual_actor: s.actual_actor,
      cited_from: s.cited_from,
      original_verified: Boolean(s.original_verified),
      records: (s.records ?? []).map((r) => ({
        id: r.id,
        ...(nonEmpty(r.task) ? { task: r.task } : {}),
        actor: r.actor,
        version: r.version,
        method: r.method,
        ...(nonEmpty(r.at) ? { at: r.at } : {}),
        outcome: r.outcome,
        executed: r.scope?.executed ?? r.executed ?? 0,
        total: r.scope?.total ?? r.total ?? 0,
        failed: r.scope?.failed ?? r.failed ?? 0,
        unverified: r.scope?.unverified ?? r.unverified ?? 0,
        ...(Array.isArray(r.item_hashes)
          ? { item_hashes: r.item_hashes }
          : (Array.isArray(r.scope?.items ?? r.items)
            ? { item_hashes: (r.scope?.items ?? r.items).map((item) => hashObject(String(item)).slice(0, 16)) }
            : {})),
        record_ref: r.record_ref,
      })),
    })),
  });
  return `<!-- build-accept:verification v1 ${JSON.stringify(compact).replace(/-->/g, '--\\u003e')} -->`;
}

/** 序列化 BUILD 验收评论中的追加式更正标记（已脱敏）。 */
export function formatVerdictCorrectionMarker(correction) {
  const safe = sanitizeVerificationPayload(correction);
  return `<!-- build-accept:correction v1 ${JSON.stringify(safe).replace(/-->/g, '--\\u003e')} -->`;
}

/** 判断输入是否启用了结构化验收证据归属校验。 */
export function hasVerificationProvenanceInput(input, { handoffVerification = null, originals = null, readOriginal = null } = {}) {
  if (!input || typeof input !== 'object') return false;
  if (input.verification_schema !== undefined) return true;
  if (Array.isArray(input.evidence_records) && input.evidence_records.length > 0) return true;
  if (input.correction !== undefined && input.correction !== null) return true;
  if (originals !== null && originals !== undefined) return true;
  if (typeof readOriginal === 'function') return true;
  if (handoffVerification !== null && handoffVerification !== undefined) return true;
  if (Array.isArray(input.sc)) {
    for (const row of input.sc) {
      if (!row || typeof row !== 'object') continue;
      if (
        row.claim_mode !== undefined
        || row.source_actor !== undefined
        || row.evidence_records !== undefined
        || row.verification !== undefined
        || row.claimed_scope !== undefined
        || row.independent_complete !== undefined
        || row.require_independent !== undefined
        || row.independent_actor !== undefined
      ) {
        return true;
      }
    }
  }
  return false;
}

/** 将单条 SC 的主体归属渲染为简明中文标签（保留实际主体，不改写来源）。 */
export function formatProvenanceTag(scResult) {
  if (!scResult) return '';
  const modeLabel = MODE_LABELS[scResult.claim_mode] ?? scResult.claim_mode;
  const actorLabel = scResult.actual_actor ? (ACTOR_LABELS[scResult.actual_actor] ?? scResult.actual_actor) : null;
  const parts = [];
  const isRealRecord = (r) => r.outcome !== 'waived'
    && r.outcome !== 'unverified'
    && r.outcome !== 'simulated'
    && r.method !== 'simulated'
    && (r.scope?.executed ?? r.executed ?? 0) > 0;
  const hasRealExecutedStats = (actor, st) => {
    if (!st || st.direct_records === 0 || st.direct_executed === 0) return false;
    if (Array.isArray(scResult.records) && scResult.records.length > 0) {
      return scResult.records.some((r) => r.actor === actor && isRealRecord(r));
    }
    return !Array.isArray(st.outcomes)
      || st.outcomes.length === 0
      || st.outcomes.some((o) => o !== 'waived' && o !== 'unverified' && o !== 'simulated');
  };
  if (scResult.claim_mode === 'cited' && scResult.cited_from) {
    const srcStats = scResult.by_actor?.[scResult.cited_from];
    if (hasRealExecutedStats(scResult.cited_from, srcStats)) {
      const countStr = srcStats.direct_total > 0
        ? ` ${srcStats.direct_executed}/${srcStats.direct_total}`
        : '';
      parts.push(`引用${ACTOR_LABELS[scResult.cited_from] ?? scResult.cited_from}实测${countStr}`);
    }
  } else if (scResult.claim_mode === 'direct_run' && actorLabel) {
    const ownStats = scResult.by_actor?.[scResult.actual_actor];
    if (hasRealExecutedStats(scResult.actual_actor, ownStats)) {
      const countStr = ownStats.direct_total > 0
        ? ` ${ownStats.direct_executed}/${ownStats.direct_total}`
        : '';
      parts.push(`${actorLabel}${modeLabel}${countStr}`);
    }
  } else if (scResult.claim_mode === 'waived' && modeLabel) {
    parts.push(modeLabel);
  } else if (scResult.claim_mode === 'unverified' && scResult.records?.some(isRealRecord) && modeLabel) {
    parts.push(modeLabel);
  }
  // If another actor also ran partial/timed-out tests, show separately without adding!
  for (const actor of VERIFICATION_ACTORS) {
    const st = scResult.by_actor?.[actor];
    if (!hasRealExecutedStats(actor, st)) continue;
    if (actor === scResult.actual_actor) continue;
    const suffix = st.unverified > 0 ? `，未核 ${st.unverified}` : '';
    parts.push(`${ACTOR_LABELS[actor]}另跑 ${st.direct_executed}/${st.direct_total}${suffix}`);
  }
  return parts.join('；');
}
