// 只读核对、去重、差异预览、冲突检测与恢复回读；绝不直写私人记忆、规则文件或历史原件。
import { isDeepStrictEqual } from 'node:util';
import { decideSource } from './decision-source.mjs';

export const CORRECTION_CATEGORIES = Object.freeze([
  'division-misattribution',
  'partial-as-full-verification',
  'local-block-as-exemption',
  'other-verified-error',
]);

const CATEGORY_SET = new Set(CORRECTION_CATEGORIES);
const NO_CHANGE_VALID_STATUSES = new Set(['已更正', '已失效', '无需更正', '可沿用']);
const FORBIDDEN_AUTH_KEYS = new Set([
  'entries',
  'admin',
  'changeCI',
  'skipGate',
  'allowException',
  'exemption',
  'bypass',
  'grant',
  'permission',
  'authorize',
]);

const label = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const validScope = value => value === 'global'
  || (label(value) && /^(project|task):[^\s:]+$/u.test(value));
const timestamp = value => label(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function safeClone(value) {
  if (value === undefined) return { ok: true, value: undefined };
  try {
    return { ok: true, value: structuredClone(value) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function hasForbiddenAuthKeys(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some(item => hasForbiddenAuthKeys(item, seen));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_AUTH_KEYS.has(key)) return true;
    if (hasForbiddenAuthKeys(value[key], seen)) return true;
  }
  for (const key of FORBIDDEN_AUTH_KEYS) {
    if (key in value && value[key] !== undefined) return true;
  }
  return false;
}

function isExcludedLegacyTarget(candidate) {
  if (!isPlainObject(candidate)) return false;
  if (candidate.excludedRepo === true) return true;
  for (const field of [candidate.scope, candidate.targetRef, candidate.repo,
    candidate.supersedes, candidate.basisRef, candidate.basis?.scope,
    candidate.basis?.ref, candidate.replacement?.ref, candidate.replacement?.scope]) {
    if (typeof field === 'string' && /mivo-canvas/i.test(field)) return true;
  }
  return false;
}

function scopeCovers(basisScope, targetScope) {
  if (!validScope(basisScope) || !validScope(targetScope)) return false;
  return basisScope === 'global' || basisScope === targetScope;
}

function snapshotHasPartialUnreadable(snapshot) {
  if (!isPlainObject(snapshot)) return true;
  if (snapshot.readable === false || snapshot.partialRead === true) return true;
  if (Array.isArray(snapshot.unreadableScopes) && snapshot.unreadableScopes.length > 0) return true;
  if (Array.isArray(snapshot.unreadableRefs) && snapshot.unreadableRefs.length > 0) return true;
  if (Array.isArray(snapshot.entries) && snapshot.entries.some(e => isPlainObject(e) && e.readable === false)) {
    return true;
  }
  return false;
}

function sameOriginalFingerprint(a, b) {
  return isDeepStrictEqual(a, b);
}

function protectedOriginal(target) {
  return target.origin === 'task-history' || target.immutable === true
    || (typeof target.scope === 'string' && target.scope.startsWith('task:') && target.taskClosed === true);
}

function occupied(ref, snapshot, evidence) {
  return evidence.has(ref) || snapshot.entries.some(entry => entry?.ref === ref)
    || (Array.isArray(snapshot.corrections) && snapshot.corrections.some(entry => entry?.ref === ref));
}

function sanitizeFacts(facts) {
  if (facts === undefined) return { ok: true, value: undefined };
  if (hasForbiddenAuthKeys(facts)) return { ok: false, value: undefined };
  return safeClone(facts);
}

// 仅采信独立来源 evidence 中的撤回/替代状态，或自身已在 evidence 核验通过且事项/范围/版本/时序匹配的追加更正。
// 未登记独立来源的条目（即使携带合法 basisRef）绝不能使其他决定失效。
function collectSupersededTargets(entries, evidence) {
  const supersededBy = new Map();
  const revokedRefs = new Set();
  const entriesByRef = new Map();

  for (const entry of entries) {
    if (!isPlainObject(entry) || !label(entry.ref)) continue;
    if (!entriesByRef.has(entry.ref)) entriesByRef.set(entry.ref, []);
    entriesByRef.get(entry.ref).push(entry);
  }

  for (const [ref, record] of evidence.entries()) {
    if (!label(ref) || !isPlainObject(record)) continue;
    if (record.state === 'revoked') {
      revokedRefs.add(ref);
    } else if (record.state === 'superseded' && label(record.replacedBy) && record.replacedBy !== ref) {
      supersededBy.set(ref, record.replacedBy);
    }
  }

  for (const entry of entries) {
    if (!isPlainObject(entry) || !label(entry.ref) || !label(entry.supersedes)) continue;
    if (entry.supersedes === entry.ref) continue;
    // 内容不可读时仍核对替代元数据，读取阶段单独将新项列为待核。

    // 替代条目自身必须经独立来源 evidence 核验，且来源为本人直接决定或明确采纳。
    const entryCheck = decideSource(
      { ref: entry.ref, subject: entry.subject, scope: entry.scope, version: entry.version },
      evidence,
    );
    const verifiedOwnerEntry = entryCheck.status === '可沿用'
      || (entryCheck.status === '已失效' && ['direct', 'adopted'].includes(entryCheck.source));
    if (!verifiedOwnerEntry || entryCheck.subject !== entry.subject
        || entryCheck.scope !== entry.scope || entryCheck.version !== entry.version) continue;
    const registered = evidence.get(entry.ref);
    if (registered.supersedes !== undefined && registered.supersedes !== entry.supersedes) continue;

    // 核对被替代目标的事项、范围、版本与时序，禁止跨事项/跨范围或以旧压新。
    const targetRef = entry.supersedes;
    const targetEv = evidence.get(targetRef);
    const targetEntries = entriesByRef.get(targetRef) ?? [];
    const targetSample = isPlainObject(targetEv) ? targetEv : targetEntries[0];
    if (!isPlainObject(targetSample)) continue;

    if (targetSample.subject !== entryCheck.subject) continue;
    if (!scopeCovers(entryCheck.scope, targetSample.scope)) continue;
    if (!label(entry.replacesVersion) || entry.replacesVersion !== targetSample.version) {
      continue;
    }
    if (isPlainObject(targetEv) && ['direct', 'adopted'].includes(targetEv.source)
        && timestamp(targetEv.at) && Date.parse(entryCheck.at) < Date.parse(targetEv.at)) {
      continue;
    }

    if (!supersededBy.has(targetRef)) {
      supersededBy.set(targetRef, entry.ref);
    }
  }

  return { supersededBy, revokedRefs };
}

function sanitizeActiveItem(entry, sourceCheck) {
  const factsCopy = sanitizeFacts(entry.facts);
  const item = {
    ref: entry.ref,
    subject: sourceCheck.subject,
    scope: sourceCheck.scope,
    version: sourceCheck.version,
    at: sourceCheck.at,
    source: sourceCheck.source,
    state: 'active',
    status: '可沿用',
    reason: sourceCheck.reason,
  };
  if (label(sourceCheck.confirmedVersion)) item.confirmedVersion = sourceCheck.confirmedVersion;
  if (label(entry.supersedes)) item.supersedes = entry.supersedes;
  if (label(entry.replacesVersion)) item.replacesVersion = entry.replacesVersion;
  if (label(entry.basisRef)) item.basisRef = entry.basisRef;
  if (label(entry.summary)) item.summary = entry.summary;
  if (factsCopy.ok && factsCopy.value !== undefined) item.facts = factsCopy.value;
  return item;
}

/**
 * 模拟并核验“下一次实际读取 / 恢复重读”会采用哪些条目。
 * 结合 decideSource 与替代/撤回关系，确保已作废项不再参与读取、旧副本恢复不复活错误。
 */
export function resolveEffectiveDecisions(entries, evidence, options = {}) {
  if (!Array.isArray(entries) || !(evidence instanceof Map)) {
    return { ok: false, reason: '缺少独立来源或条目清单', active: [], obsolete: [], pending: [] };
  }

  const { supersededBy, revokedRefs } = collectSupersededTargets(entries, evidence);
  const grouped = new Map();
  const invalidEntries = [];

  for (const entry of entries) {
    if (!isPlainObject(entry) || !label(entry.ref)) {
      invalidEntries.push({ ref: null, status: '待核', reason: '条目缺少有效脱敏引用' });
      continue;
    }
    if (!grouped.has(entry.ref)) grouped.set(entry.ref, []);
    grouped.get(entry.ref).push(entry);
  }

  const active = [];
  const obsolete = [];
  const pending = [...invalidEntries];
  const filterScope = label(options?.scope) ? options.scope : null;
  const filterSubject = label(options?.subject) ? options.subject : null;

  for (const [ref, copies] of grouped.entries()) {
    const primary = copies[0];
    if (filterScope && primary.scope !== filterScope) continue;
    if (filterSubject && primary.subject !== filterSubject) continue;

    // 替代与撤回优先：即使旧副本以 active 形态恢复，也必须归入已失效，不得复活。
    if (revokedRefs.has(ref)) {
      obsolete.push({ ref, status: '已失效', reason: '本人已撤回', replacedBy: null });
      continue;
    }
    if (supersededBy.has(ref)) {
      obsolete.push({
        ref,
        status: '已失效',
        reason: '已被更正替代，不再参与读取',
        replacedBy: supersededBy.get(ref),
      });
      continue;
    }

    const unreadable = copies.some(copy => copy.readable === false);
    if (unreadable) {
      pending.push({ ref, status: '待核', reason: '条目不可读' });
      continue;
    }

    const conflictingCopies = copies.slice(1).some(copy => !sameOriginalFingerprint(primary, copy));
    if (conflictingCopies) {
      pending.push({ ref, status: '待核', reason: '同引用存在冲突副本' });
      continue;
    }

    if (hasForbiddenAuthKeys(primary) || hasForbiddenAuthKeys(primary.facts)) {
      pending.push({ ref, status: '待核', reason: '条目含未授权例外字段，拒绝采用' });
      continue;
    }

    const sourceCheck = decideSource(
      { ref: primary.ref, subject: primary.subject, scope: primary.scope, version: primary.version },
      evidence,
    );

    if (sourceCheck.status === '已失效' || primary.state === 'revoked' || primary.state === 'superseded') {
      obsolete.push({
        ref,
        status: '已失效',
        reason: sourceCheck.status === '已失效' ? sourceCheck.reason : '条目已作废，不再参与读取',
        replacedBy: sourceCheck.replacedBy ?? (label(primary.replacedBy) ? primary.replacedBy : null),
      });
      continue;
    }

    if (sourceCheck.status === '可沿用') {
      active.push(sanitizeActiveItem(primary, sourceCheck));
    } else {
      pending.push({
        ref,
        subject: label(primary.subject) ? primary.subject : undefined,
        scope: validScope(primary.scope) ? primary.scope : undefined,
        version: label(primary.version) ? primary.version : undefined,
        status: '待核',
        reason: sourceCheck.reason,
      });
    }
  }

  return { ok: true, active, obsolete, pending };
}

function findExistingCorrection(candidate, snapshot, evidence) {
  const pool = [];
  if (Array.isArray(snapshot.corrections)) pool.push(...snapshot.corrections);
  if (Array.isArray(snapshot.entries)) pool.push(...snapshot.entries);

  const evidenceTarget = evidence.get(candidate.targetRef);
  const replacedByRef = isPlainObject(evidenceTarget) && evidenceTarget.state === 'superseded'
    && label(evidenceTarget.replacedBy)
    ? evidenceTarget.replacedBy
    : null;

  const matches = [];
  const seenRefs = new Set();
  for (const item of pool) {
    if (!isPlainObject(item) || !label(item.ref)) continue;
    const isSupersedingTarget = item.supersedes === candidate.targetRef
      || (replacedByRef !== null && item.ref === replacedByRef);
    if (!isSupersedingTarget) continue;
    if (seenRefs.has(item.ref)) continue;
    seenRefs.add(item.ref);
    matches.push(item);
  }
  return matches;
}

function matchesPlannedReplacement(existing, candidate) {
  return existing.ref === candidate.replacement.ref
    && existing.version === candidate.replacement.version
    && existing.subject === candidate.subject && existing.scope === candidate.scope
    && existing.supersedes === candidate.targetRef && existing.replacesVersion === candidate.expectedVersion
    && existing.basisRef === candidate.basis.ref
    && (existing.summary ?? null) === candidate.replacement.summary
    && isDeepStrictEqual(existing.facts ?? null, candidate.replacement.facts ?? null);
}

function findNewerOwnerDecision({ subject, scope, excludeRefs = [] }, basisCheck, snapshot, evidence) {
  const basisMs = Date.parse(basisCheck.at);
  const excluded = new Set(excludeRefs);
  const { supersededBy, revokedRefs } = collectSupersededTargets(snapshot.entries, evidence);

  for (const [ref, record] of evidence.entries()) {
    if (!label(ref) || !isPlainObject(record)) continue;
    if (excluded.has(ref) || ref === basisCheck.ref) continue;
    if (revokedRefs.has(ref) || supersededBy.has(ref)) continue;
    if (record.state !== 'active') continue;
    if (!['direct', 'adopted'].includes(record.source)) continue;
    if (record.subject !== subject) continue;
    if (!scopeCovers(record.scope, scope) && record.scope !== scope) continue;
    if (!timestamp(record.at)) return { conflict: true, ref, reason: '存在时间戳异常的同类决定，禁止覆盖' };
    if (record.source === 'adopted' && record.confirmedVersion !== record.version) continue;
    if (Date.parse(record.at) > basisMs) {
      return { conflict: true, ref, reason: '存在较新本人决定，不覆盖' };
    }
  }

  for (const entry of snapshot.entries) {
    if (!isPlainObject(entry) || !label(entry.ref)) continue;
    if (excluded.has(entry.ref)) continue;
    if (revokedRefs.has(entry.ref) || supersededBy.has(entry.ref)) continue;
    if (entry.subject !== subject || entry.scope !== scope) continue;
    if (entry.state !== 'active') continue;
    if (entry.at !== undefined && !timestamp(entry.at)) {
      return { conflict: true, ref: entry.ref, reason: '同类生效条目时间不可核，禁止覆盖' };
    }
    const check = decideSource(
      { ref: entry.ref, subject: entry.subject, scope: entry.scope, version: entry.version },
      evidence,
    );
    if (check.status === '可沿用' && Date.parse(check.at) > basisMs) {
      return { conflict: true, ref: entry.ref, reason: '存在较新本人决定，不覆盖' };
    }
  }

  return { conflict: false, ref: null, reason: null };
}

function candidateFingerprint(candidate) {
  return {
    targetRef: candidate.targetRef,
    subject: candidate.subject,
    scope: candidate.scope,
    expectedVersion: candidate.expectedVersion,
    expectedDigest: candidate.expectedDigest ?? null,
    category: candidate.category,
    basis: candidate.basis,
    replacement: {
      ref: candidate.replacement?.ref,
      version: candidate.replacement?.version,
      summary: candidate.replacement?.summary,
      facts: candidate.replacement?.facts ?? null,
    },
  };
}

/**
 * 只读核对更正候选项：执行去重、来源联查、权限与原件保护、并发/版本/不可读冲突检测，
 * 输出追加更正计划（绝不直接修改私人记忆或历史原件）。
 */
export function planCorrections(candidates, snapshot, evidence) {
  if (!Array.isArray(candidates) || !isPlainObject(snapshot)
      || !Array.isArray(snapshot.entries) || !(evidence instanceof Map)) {
    return {
      ok: false,
      readOnly: true,
      reason: '输入缺失或非独立来源 Map',
      toApply: [],
      skipped: [],
      pending: [],
      conflicts: [],
      netNew: 0,
      deduplicated: 0,
      counts: { toApply: 0, skipped: 0, pending: 0, conflicts: 0, deduplicated: 0 },
    };
  }

  const toApply = [];
  const skipped = [];
  const pending = [];
  const conflicts = [];
  let deduplicated = 0;

  // 第一轮：先校验结构与安全红线，再按 targetRef 与 replacement.ref 去重并发现批内冲突。
  const validCandidates = [];
  for (const raw of candidates) {
    if (!isPlainObject(raw)) {
      pending.push({ targetRef: null, action: 'hold', status: '待核', reason: '候选项格式无效' });
      continue;
    }
    if (isExcludedLegacyTarget(raw)) {
      conflicts.push({
        targetRef: label(raw.targetRef) ? raw.targetRef : null,
        action: 'hold',
        status: '禁止处理',
        conflictType: 'excluded-repo',
        reason: '老画布仓完全排除，不查改不触发',
      });
      continue;
    }
    if (raw.mode !== undefined && raw.mode !== 'append') {
      conflicts.push({
        targetRef: label(raw.targetRef) ? raw.targetRef : null,
        action: 'hold',
        status: '禁止重写原件',
        conflictType: 'immutable-original',
        reason: '原始证据只读，禁止改写、删除、重写时间或补签',
      });
      continue;
    }
    if (raw.authAmbiguity === true || raw.grantsException === true
        || raw.category === 'authorization-ambiguity'
        || hasForbiddenAuthKeys(raw) || hasForbiddenAuthKeys(raw.replacement)) {
      pending.push({
        targetRef: label(raw.targetRef) ? raw.targetRef : null,
        action: 'hold',
        status: '待核',
        reason: '存在授权歧义，不得新增例外',
      });
      continue;
    }
    if (raw.custodianAccess === false) {
      pending.push({
        targetRef: label(raw.targetRef) ? raw.targetRef : null,
        action: 'hold',
        status: '待核',
        reason: '超出现有权限，保持待核',
      });
      continue;
    }
    if (!label(raw.targetRef) || !label(raw.subject) || !validScope(raw.scope)
        || !label(raw.expectedVersion) || !CATEGORY_SET.has(raw.category)
        || !isPlainObject(raw.basis) || !isPlainObject(raw.replacement)
        || !label(raw.replacement.ref) || raw.replacement.ref === raw.targetRef
        || !label(raw.replacement.version) || raw.replacement.version === raw.expectedVersion
        || !label(raw.replacement.summary)) {
      pending.push({
        targetRef: label(raw.targetRef) ? raw.targetRef : null,
        action: 'hold',
        status: '待核',
        reason: '候选项字段不完整或替代引用无效',
      });
      continue;
    }
    if (raw.basis.ref === raw.targetRef || raw.basis.ref === raw.replacement.ref) {
      pending.push({
        targetRef: raw.targetRef, action: 'hold', status: '待核',
        reason: '更正依据必须独立于目标和拟追加的条目',
      });
      continue;
    }
    const clonedFacts = sanitizeFacts(raw.replacement.facts);
    if (!clonedFacts.ok) {
      pending.push({
        targetRef: raw.targetRef,
        action: 'hold',
        status: '待核',
        reason: '替代事实含非法或未授权字段',
      });
      continue;
    }
    validCandidates.push({
      targetRef: raw.targetRef,
      subject: raw.subject,
      scope: raw.scope,
      expectedVersion: raw.expectedVersion,
      expectedDigest: label(raw.expectedDigest) ? raw.expectedDigest : null,
      category: raw.category,
      basis: {
        ref: raw.basis.ref,
        subject: raw.basis.subject,
        scope: raw.basis.scope,
        version: raw.basis.version,
      },
      replacement: {
        ref: raw.replacement.ref,
        version: raw.replacement.version,
        summary: raw.replacement.summary,
        ...(clonedFacts.value !== undefined ? { facts: clonedFacts.value } : {}),
      },
    });
  }

  const byTarget = new Map();
  const batchConflictedTargets = new Set();
  for (const candidate of validCandidates) {
    if (!byTarget.has(candidate.targetRef)) {
      byTarget.set(candidate.targetRef, candidate);
      continue;
    }
    const existing = byTarget.get(candidate.targetRef);
    if (isDeepStrictEqual(candidateFingerprint(existing), candidateFingerprint(candidate))) {
      deduplicated += 1;
    } else {
      batchConflictedTargets.add(candidate.targetRef);
    }
  }

  const byReplacementRef = new Map();
  for (const [targetRef, candidate] of byTarget.entries()) {
    if (batchConflictedTargets.has(targetRef)) continue;
    const repRef = candidate.replacement.ref;
    if (byReplacementRef.has(repRef)) {
      batchConflictedTargets.add(targetRef);
      batchConflictedTargets.add(byReplacementRef.get(repRef));
    } else {
      byReplacementRef.set(repRef, targetRef);
    }
  }

  const unreadableScopes = new Set(Array.isArray(snapshot.unreadableScopes) ? snapshot.unreadableScopes : []);
  const unreadableRefs = new Set(Array.isArray(snapshot.unreadableRefs) ? snapshot.unreadableRefs : []);

  for (const [targetRef, candidate] of byTarget.entries()) {
    if (batchConflictedTargets.has(targetRef)) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'batch-conflict',
        reason: '候选批次内存在重复或替代引用冲突',
      });
      continue;
    }

    if (snapshot.readable === false || snapshot.partialRead === true
        || unreadableScopes.has(candidate.scope)
        || unreadableRefs.has(targetRef)
        || unreadableRefs.has(candidate.replacement.ref)) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '待核',
        conflictType: 'partial-unreadable',
        reason: '部分不可读，禁止覆盖',
      });
      continue;
    }

    const existingCorrections = findExistingCorrection(candidate, snapshot, evidence);
    if (existingCorrections.length > 0) {
      const exact = existingCorrections.find(item => matchesPlannedReplacement(item, candidate));
      const originalStillPresent = snapshot.entries.some(
        entry => isPlainObject(entry) && entry.ref === targetRef,
      );
      if (exact && existingCorrections.length === 1 && originalStillPresent) {
        if (exact.readable === false) {
          conflicts.push({
            targetRef,
            action: 'hold',
            status: '待核',
            conflictType: 'partial-unreadable',
            reason: '已有替代条目不可读，拒绝跳过或覆盖',
          });
          continue;
        }
        const existingCheck = decideSource(
          { ref: exact.ref, subject: exact.subject, scope: exact.scope, version: exact.version },
          evidence,
        );
        const current = resolveEffectiveDecisions(snapshot.entries, evidence);
        if (existingCheck.status !== '可沿用'
            || !current.active.some(item => item.ref === exact.ref && matchesPlannedReplacement(item, candidate))
            || !current.obsolete.some(item => item.ref === targetRef && item.replacedBy === exact.ref)) {
          conflicts.push({
            targetRef,
            action: 'hold',
            status: '冲突',
            conflictType: 'unverified-replacement',
            reason: '已有替代条目未经独立来源核验生效，拒绝跳过或覆盖',
          });
          continue;
        }
        skipped.push({
          targetRef,
          action: 'skip',
          status: '已更正',
          replacementRef: exact.ref,
          originalPreserved: true,
          reason: '已存在相同追加更正且经独立来源生效，无需重复处理',
        });
      } else {
        conflicts.push({
          targetRef,
          action: 'hold',
          status: '冲突',
          conflictType: 'already-superseded-differently',
          reason: originalStillPresent
            ? '目标条目已被其他更正替代，拒绝覆盖'
            : '已存在更正记录但原件缺失，需人工核对',
        });
      }
      continue;
    }

    const matchingTargets = snapshot.entries.filter(
      entry => isPlainObject(entry) && entry.ref === targetRef,
    );
    if (matchingTargets.length === 0) {
      const targetCheck = decideSource(
        { ref: targetRef, subject: candidate.subject, scope: candidate.scope, version: candidate.expectedVersion },
        evidence,
      );
      if (targetCheck.status === '已失效') {
        skipped.push({
          targetRef,
          action: 'skip',
          status: '已失效',
          reason: '目标已作废且不再参与读取',
        });
      } else {
        pending.push({
          targetRef,
          action: 'hold',
          status: '待核',
          reason: '未在当前生效记录中找到目标条目',
        });
      }
      continue;
    }

    if (matchingTargets.length > 1) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'duplicate-target',
        reason: '当前存储存在多个同引用目标副本，拒绝自动处理',
      });
      continue;
    }

    const target = matchingTargets[0];
    if (target.readable === false) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '待核',
        conflictType: 'partial-unreadable',
        reason: '目标条目不可读，禁止覆盖',
      });
      continue;
    }

    if (protectedOriginal(target)) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '禁止重写原件',
        conflictType: 'immutable-original',
        reason: '原任务旧记录只读，不得重写',
      });
      continue;
    }

    const targetSource = decideSource(
      { ref: target.ref, subject: target.subject, scope: target.scope, version: target.version },
      evidence,
    );

    // 独立来源已标撤回/替代，或条目本身已作废：一律阻断追加，不重复处理。
    if (target.state === 'revoked' || target.state === 'superseded' || targetSource.status === '已失效') {
      skipped.push({
        targetRef,
        action: 'skip',
        status: '已失效',
        replacedBy: targetSource.replacedBy ?? null,
        reason: targetSource.status === '已失效'
          ? '独立来源已标作废，不重复追加更正'
          : '条目已作废，不重复处理',
      });
      continue;
    }

    // 目标在独立来源中缺失、损坏或状态异常（非 active 记录）：标待核，不能凭空追加更正。
    if (targetSource.state !== 'active') {
      pending.push({
        targetRef,
        action: 'hold',
        status: '待核',
        reason: '目标条目缺少可核独立来源：' + targetSource.reason,
      });
      continue;
    }

    if (targetSource.subject !== target.subject || targetSource.scope !== target.scope
        || targetSource.version !== target.version) {
      conflicts.push({
        targetRef, action: 'hold', status: '冲突',
        conflictType: targetSource.version !== target.version ? 'version-conflict' : 'target-mismatch',
        reason: '独立来源与目标事项、范围或版本不一致',
      });
      continue;
    }
    if (target.version !== candidate.expectedVersion) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'version-conflict',
        expectedVersion: candidate.expectedVersion,
        actualVersion: label(target.version) ? target.version : null,
        reason: '版本冲突，拒绝覆盖',
      });
      continue;
    }

    if (candidate.expectedDigest !== null) {
      if (!label(target.digest) || target.digest !== candidate.expectedDigest) {
        conflicts.push({
          targetRef,
          action: 'hold',
          status: '冲突',
          conflictType: 'version-conflict',
          reason: !label(target.digest)
            ? '目标原件缺少可核摘要，拒绝覆盖'
            : '原件摘要变化，存在并发冲突',
        });
        continue;
      }
    }

    if (target.subject !== candidate.subject || target.scope !== candidate.scope) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'target-mismatch',
        reason: '目标事项或范围与当前记录不符',
      });
      continue;
    }

    // 联查独立来源模块：更正依据必须来自独立原件且为本人直接决定或明确采纳同版方案。
    const basisCheck = decideSource(candidate.basis, evidence);
    if (basisCheck.status !== '可沿用') {
      pending.push({
        targetRef,
        action: 'hold',
        status: '待核',
        basisStatus: basisCheck.status,
        reason: '更正依据不足：' + basisCheck.reason,
      });
      continue;
    }
    if (basisCheck.subject !== candidate.subject) {
      pending.push({
        targetRef,
        action: 'hold',
        status: '待核',
        reason: '更正依据事项不符，不能跨事项代下结论',
      });
      continue;
    }
    if (!scopeCovers(basisCheck.scope, candidate.scope)) {
      pending.push({
        targetRef,
        action: 'hold',
        status: '待核',
        reason: '更正依据范围不足，不得跨范围升格',
      });
      continue;
    }

    const newerCheck = findNewerOwnerDecision(
      { subject: candidate.subject, scope: candidate.scope, excludeRefs: [candidate.replacement.ref, targetRef] },
      basisCheck,
      snapshot,
      evidence,
    );
    if (newerCheck.conflict) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'newer-user-decision',
        newerRef: newerCheck.ref,
        reason: newerCheck.reason,
      });
      continue;
    }
    // 若目标本身是比更正依据更新的本人决定，也不得覆盖。
    if (['direct', 'adopted'].includes(targetSource.source)
        && Date.parse(targetSource.at) > Date.parse(basisCheck.at)) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'newer-user-decision',
        newerRef: targetRef,
        reason: '目标本身为较新本人决定，不覆盖',
      });
      continue;
    }

    const replacementCollision = occupied(candidate.replacement.ref, snapshot, evidence);
    if (replacementCollision) {
      conflicts.push({
        targetRef,
        action: 'hold',
        status: '冲突',
        conflictType: 'replacement-collision',
        reason: '替代引用已被占用，拒绝覆盖',
      });
      continue;
    }

    const replacementFacts = candidate.replacement.facts !== undefined
      ? structuredClone(candidate.replacement.facts)
      : undefined;
    toApply.push({
      action: 'append-correction',
      mode: 'append',
      preservesOriginal: true,
      recalculatesAcceptance: false,
      targetRef,
      targetVersion: candidate.expectedVersion,
      subject: candidate.subject,
      scope: candidate.scope,
      category: candidate.category,
      targetSourceStatus: targetSource.status,
      targetSourceReason: targetSource.reason,
      basisRef: basisCheck.ref,
      basisSource: basisCheck.source,
      basisVersion: basisCheck.version,
      basisAt: basisCheck.at,
      replacement: {
        ref: candidate.replacement.ref,
        subject: candidate.subject,
        scope: candidate.scope,
        version: candidate.replacement.version,
        state: 'active',
        supersedes: targetRef,
        replacesVersion: candidate.expectedVersion,
        basisRef: basisCheck.ref,
        summary: candidate.replacement.summary,
        ...(replacementFacts !== undefined ? { facts: replacementFacts } : {}),
      },
      expectedDiff: {
        operation: 'append-only',
        originalPreserved: true,
        before: {
          ref: target.ref,
          version: target.version,
          state: target.state,
          summary: label(target.summary) ? target.summary : null,
        },
        after: {
          original: {
            ref: target.ref,
            version: target.version,
            unchanged: true,
            excludedFromActiveRead: true,
          },
          appended: {
            ref: candidate.replacement.ref,
            version: candidate.replacement.version,
            state: 'active',
            supersedes: targetRef,
          },
        },
      },
    });
  }

  return {
    ok: true,
    readOnly: true,
    toApply,
    skipped,
    pending,
    conflicts,
    netNew: toApply.length,
    deduplicated,
    counts: {
      toApply: toApply.length,
      skipped: skipped.length,
      pending: pending.length,
      conflicts: conflicts.length,
      deduplicated,
    },
  };
}

function sortByRef(items) {
  return [...items].sort((a, b) => String(a?.ref ?? '').localeCompare(String(b?.ref ?? '')));
}

function activeMatchesPlanned(actual, plannedReplacement) {
  if (!isPlainObject(actual) || !isPlainObject(plannedReplacement)) return false;
  return actual.ref === plannedReplacement.ref
    && actual.subject === plannedReplacement.subject
    && actual.scope === plannedReplacement.scope
    && actual.version === plannedReplacement.version
    && (actual.summary ?? null) === (plannedReplacement.summary ?? null)
    && (actual.supersedes ?? null) === (plannedReplacement.supersedes ?? null)
    && (actual.replacesVersion ?? null) === (plannedReplacement.replacesVersion ?? null)
    && (actual.basisRef ?? null) === (plannedReplacement.basisRef ?? null)
    && isDeepStrictEqual(actual.facts ?? null, plannedReplacement.facts ?? null);
}

function checkOriginalsAgainstSnapshot(beforeEntries, targetEntries, labelName, reasons) {
  const byRef = new Map();
  for (const entry of targetEntries) {
    if (!isPlainObject(entry) || !label(entry.ref)) continue;
    if (!byRef.has(entry.ref)) byRef.set(entry.ref, []);
    byRef.get(entry.ref).push(entry);
  }

  const results = new Map();
  for (const orig of beforeEntries) {
    if (!isPlainObject(orig) || !label(orig.ref)) continue;
    const copies = byRef.get(orig.ref) ?? [];
    const unchanged = copies.length > 0 && copies.every(copy => sameOriginalFingerprint(orig, copy));
    if (!unchanged) {
      reasons.push(`${labelName}中检测到原件 ${orig.ref} 被删除或改写`);
    }
    results.set(orig.ref, unchanged);
  }
  return results;
}

/**
 * 核对归属方经原通道落实后的实际回读与二次核对结果（脱敏）。
 * 检查：两轮原件未变、快照完整性、已作废项不再参与读取、新更正项在首读与重读均生效且内容与计划逐项一致；
 * 若无需更正须提供逐项有效依据；存在待核/越权/冲突项时禁止虚报通过。
 */
export function verifyReadback({ before, after, secondRead, plan, evidence, noChangeBasis = null } = {}) {
  const reasons = [];
  if (!isPlainObject(before) || !Array.isArray(before.entries)
      || !isPlainObject(after) || !Array.isArray(after.entries)
      || !isPlainObject(secondRead) || !Array.isArray(secondRead.entries)
      || !isPlainObject(plan) || !(evidence instanceof Map)
      || [before, after, secondRead].some(snapshot =>
        Array.from(snapshot.entries).some(entry => !isPlainObject(entry) || !label(entry.ref)))) {
    return {
      ok: false,
      status: '未通过',
      originalUnchanged: false,
      originalProof: [],
      diff: [],
      firstReadback: null,
      secondReadback: null,
      pending: [],
      conflicts: [],
      noChangeBasis: [],
      falsePassBlocked: true,
      reasons: ['回读校验输入不完整或条目缺少有效引用'],
    };
  }

  if (snapshotHasPartialUnreadable(before)
      || snapshotHasPartialUnreadable(after)
      || snapshotHasPartialUnreadable(secondRead)) {
    reasons.push('回读快照存在部分不可读，禁止通过');
  }

  const firstOriginals = checkOriginalsAgainstSnapshot(before.entries, after.entries, '首读', reasons);
  const secondOriginals = checkOriginalsAgainstSnapshot(before.entries, secondRead.entries, '二次核对', reasons);

  const originalProof = [];
  let originalUnchanged = true;
  for (const orig of before.entries) {
    if (!isPlainObject(orig) || !label(orig.ref)) continue;
    const unchanged = firstOriginals.get(orig.ref) === true && secondOriginals.get(orig.ref) === true;
    if (!unchanged) originalUnchanged = false;
    originalProof.push({
      ref: orig.ref,
      version: label(orig.version) ? orig.version : null,
      at: label(orig.at) ? orig.at : null,
      unchanged,
    });
  }

  const first = resolveEffectiveDecisions(after.entries, evidence);
  const second = resolveEffectiveDecisions(secondRead.entries, evidence);
  if (!first.ok || !second.ok) {
    reasons.push('实际回读或二次核对失败');
  }

  const firstActiveSorted = sortByRef(first.active);
  const secondActiveSorted = sortByRef(second.active);
  const firstObsoleteSorted = sortByRef(first.obsolete);
  const secondObsoleteSorted = sortByRef(second.obsolete);
  const firstPendingSorted = sortByRef(first.pending);
  const secondPendingSorted = sortByRef(second.pending);

  const consistent = isDeepStrictEqual(sortByRef(after.entries), sortByRef(secondRead.entries))
    && isDeepStrictEqual(firstActiveSorted, secondActiveSorted)
    && isDeepStrictEqual(firstObsoleteSorted, secondObsoleteSorted)
    && isDeepStrictEqual(firstPendingSorted, secondPendingSorted);
  if (!consistent) reasons.push('首读与二次核对的实际内容或状态不一致');

  const firstActiveByRef = new Map(firstActiveSorted.map(item => [item.ref, item]));
  const secondActiveByRef = new Map(secondActiveSorted.map(item => [item.ref, item]));
  const firstObsoleteByRef = new Map(firstObsoleteSorted.map(item => [item.ref, item]));
  const secondObsoleteByRef = new Map(secondObsoleteSorted.map(item => [item.ref, item]));

  const diff = [];
  const toApply = Array.isArray(plan.toApply) ? plan.toApply : [];
  const expectedRefs = new Set(before.entries.map(entry => entry?.ref));
  for (const item of toApply) {
    expectedRefs.add(item.replacement.ref);
    const originals = before.entries.filter(entry => entry?.ref === item.targetRef);
    const original = originals[0];
    const hasOriginal = originals.length === 1 && original.version === item.targetVersion
      && original.subject === item.subject && original.scope === item.scope;
    if (!hasOriginal) {
      originalUnchanged = false;
      reasons.push(`更正目标 ${item.targetRef} 缺少对应版本的唯一原件`);
    }
    const oldObsFirst = firstObsoleteByRef.get(item.targetRef);
    const oldObsSecond = secondObsoleteByRef.get(item.targetRef);
    const oldExcludedFirst = !firstActiveByRef.has(item.targetRef)
      && Boolean(oldObsFirst) && oldObsFirst.replacedBy === item.replacement.ref;
    const oldExcludedSecond = !secondActiveByRef.has(item.targetRef)
      && Boolean(oldObsSecond) && oldObsSecond.replacedBy === item.replacement.ref;

    const actualFirst = firstActiveByRef.get(item.replacement.ref);
    const actualSecond = secondActiveByRef.get(item.replacement.ref);
    const contentMatchedFirst = activeMatchesPlanned(actualFirst, item.replacement);
    const contentMatchedSecond = activeMatchesPlanned(actualSecond, item.replacement);

    if (!oldExcludedFirst || !oldExcludedSecond) {
      reasons.push(`旧项 ${item.targetRef} 未在两轮回读中按替代关系排除`);
    }
    if (!actualFirst || !actualSecond) {
      reasons.push(`新更正 ${item.replacement.ref} 未在首读和二次核对中生效`);
    } else if (!contentMatchedFirst || !contentMatchedSecond) {
      reasons.push(`新更正 ${item.replacement.ref} 实际回读版本、事实或替代关系与计划不符`);
    }

    diff.push({
      targetRef: item.targetRef,
      beforeVersion: item.targetVersion,
      afterRef: item.replacement.ref,
      afterVersion: actualFirst?.version ?? null,
      plannedVersion: item.replacement.version,
      mode: 'append-only',
      originalUnchanged: hasOriginal && originalProof.find(p => p.ref === item.targetRef)?.unchanged === true,
      oldExcluded: oldExcludedFirst && oldExcludedSecond,
      newActive: Boolean(actualFirst) && Boolean(actualSecond),
      contentMatched: contentMatchedFirst && contentMatchedSecond,
    });
  }

  const pendingList = Array.isArray(plan.pending) ? plan.pending : [];
  const conflictList = Array.isArray(plan.conflicts) ? plan.conflicts : [];
  const skippedList = Array.isArray(plan.skipped) ? plan.skipped : [];

  for (const snapshot of [after, secondRead]) {
    if (snapshot.entries.length !== before.entries.length + toApply.length
        || snapshot.entries.some(entry => !expectedRefs.has(entry?.ref))) {
      reasons.push('回读条目与计划追加范围不一致');
    }
  }

  function matchesRead(ref, status, replacementRef) {
    return [first, second].every(read => {
      const obsolete = read.obsolete.find(item => item.ref === ref);
      if (status === '已更正') {
        return Boolean(obsolete?.replacedBy) && (!replacementRef || obsolete.replacedBy === replacementRef)
          && read.active.some(item => item.ref === obsolete.replacedBy && item.supersedes === ref);
      }
      if (status === '已失效') {
        return Boolean(obsolete) || (!read.pending.some(item => item.ref === ref)
          && !read.active.some(item => item.ref === ref) && decideSource({ ref }, evidence).status === '已失效');
      }
      return read.active.some(item => item.ref === ref);
    });
  }

  const verifiedNoChangeBasis = [];
  let pendingNoChangeCount = 0;
  for (const skip of skippedList) {
    if (!matchesRead(skip.targetRef, skip.status, skip.replacementRef)) {
      pendingNoChangeCount += 1;
      reasons.push(`跳过项 ${skip.targetRef} 未在两次回读中得到验证`);
    }
  }
  if (toApply.length === 0 && pendingList.length === 0 && conflictList.length === 0) {
    const inspectedRefs = new Set([
      ...before.entries.filter(e => isPlainObject(e) && label(e.ref)).map(e => e.ref),
      ...skippedList.filter(s => isPlainObject(s) && label(s.targetRef)).map(s => s.targetRef),
    ]);
    const basisMap = new Map();
    if (Array.isArray(noChangeBasis)) {
      for (const b of noChangeBasis) {
        if (isPlainObject(b) && label(b.ref) && label(b.status) && label(b.reason)) {
          basisMap.set(b.ref, { ref: b.ref, status: b.status, reason: b.reason });
        }
      }
    }
    for (const ref of inspectedRefs) {
      if (!basisMap.has(ref)) {
        reasons.push(`无需更正项 ${ref} 缺少逐项依据`);
      } else {
        const entryBasis = basisMap.get(ref);
        if (!NO_CHANGE_VALID_STATUSES.has(entryBasis.status) || !matchesRead(ref, entryBasis.status)
            || skippedList.some(skip => skip.targetRef === ref && skip.status !== entryBasis.status)) {
          pendingNoChangeCount += 1;
          reasons.push(`无需更正项 ${ref} 依据状态为「${entryBasis.status}」，不得报通过`);
        } else {
          verifiedNoChangeBasis.push(entryBasis);
        }
      }
    }
    if (inspectedRefs.size === 0 && verifiedNoChangeBasis.length === 0) {
      reasons.push('无需更正时须提供逐项核对依据，不能止于输出建议');
    }
  }

  const hasUnresolved = pendingList.length > 0
    || conflictList.length > 0
    || pendingNoChangeCount > 0;
  let status;
  if (!originalUnchanged || reasons.length > 0) {
    status = '未通过';
  } else if (hasUnresolved) {
    // 存在待核、超权或冲突项时禁止虚报通过。
    status = toApply.length > 0 ? '部分待核' : '待核';
  } else {
    status = '通过';
  }

  return {
    ok: status === '通过',
    status,
    originalUnchanged,
    originalProof,
    diff,
    firstReadback: {
      activeRefs: firstActiveSorted.map(item => item.ref),
      obsoleteRefs: firstObsoleteSorted.map(item => item.ref),
      pendingRefs: firstPendingSorted.map(item => item.ref).filter(Boolean),
    },
    secondReadback: {
      activeRefs: secondActiveSorted.map(item => item.ref),
      obsoleteRefs: secondObsoleteSorted.map(item => item.ref),
      pendingRefs: secondPendingSorted.map(item => item.ref).filter(Boolean),
      consistent,
    },
    pending: pendingList.map(item => ({ targetRef: item.targetRef ?? null, status: item.status, reason: item.reason })),
    conflicts: conflictList.map(item => ({ targetRef: item.targetRef ?? null, status: item.status, reason: item.reason })),
    noChangeBasis: verifiedNoChangeBasis,
    falsePassBlocked: hasUnresolved || reasons.length > 0,
    reasons,
  };
}

/**
 * 规划纠错本身的追加式回退：不删除历史原件、不删除已追加记录、不恢复错误权限；
 * 复用与正向更正一致的权限、部分不可读、来源状态与较新本人决定并发检查。
 */
export function planAppendRollback(correctionRef, snapshot, evidence, rollbackRequest) {
  if (!label(correctionRef) || !isPlainObject(snapshot) || !Array.isArray(snapshot.entries)
      || !(evidence instanceof Map) || !isPlainObject(rollbackRequest)) {
    return { ok: false, action: 'hold', status: '待核', reason: '回退参数不完整' };
  }
  if (isExcludedLegacyTarget(rollbackRequest) || /mivo-canvas/i.test(correctionRef)) {
    return { ok: false, action: 'hold', status: '禁止处理', reason: '老画布仓完全排除，不查改不触发' };
  }
  if (rollbackRequest.mode !== undefined && rollbackRequest.mode !== 'append') {
    return { ok: false, action: 'hold', status: '禁止重写原件', reason: '纠错回退只能追加新更正，禁止删改历史' };
  }
  if (rollbackRequest.restoresInvalidPermission === true
      || rollbackRequest.authAmbiguity === true
      || rollbackRequest.grantsException === true
      || hasForbiddenAuthKeys(rollbackRequest) || hasForbiddenAuthKeys(rollbackRequest.replacement)) {
    return { ok: false, action: 'hold', status: '待核', reason: '回退不得恢复错误权限或新增例外' };
  }
  if (rollbackRequest.custodianAccess === false) {
    return { ok: false, action: 'hold', status: '待核', reason: '超出现有权限，保持待核' };
  }

  const rep = rollbackRequest.replacement;
  if (!isPlainObject(rep) || !label(rep.ref) || rep.ref === correctionRef
      || !label(rep.version) || !label(rep.summary)) {
    return { ok: false, action: 'hold', status: '待核', reason: '回退追加条目字段不完整' };
  }

  const unreadableScopes = new Set(Array.isArray(snapshot.unreadableScopes) ? snapshot.unreadableScopes : []);
  const unreadableRefs = new Set(Array.isArray(snapshot.unreadableRefs) ? snapshot.unreadableRefs : []);
  if (snapshot.readable === false || snapshot.partialRead === true
      || unreadableRefs.has(correctionRef) || unreadableRefs.has(rep.ref)) {
    return { ok: false, action: 'hold', status: '待核', conflictType: 'partial-unreadable', reason: '部分不可读，禁止覆盖' };
  }

  const matches = snapshot.entries.filter(e => isPlainObject(e) && e.ref === correctionRef);
  if (matches.length === 0) {
    return { ok: false, action: 'hold', status: '待核', reason: '未找到待回退的更正条目' };
  }
  if (matches.length > 1) {
    return { ok: false, action: 'hold', status: '冲突', conflictType: 'duplicate-target', reason: '待回退条目存在重复副本冲突' };
  }
  const target = matches[0];
  if (isExcludedLegacyTarget(target)) {
    return { ok: false, action: 'hold', status: '禁止处理', reason: '老画布仓完全排除，不查改不触发' };
  }
  if (target.readable === false || unreadableScopes.has(target.scope)) {
    return { ok: false, action: 'hold', status: '待核', conflictType: 'partial-unreadable', reason: '待回退条目或范围不可读，禁止覆盖' };
  }
  if (rep.version === target.version) {
    return { ok: false, action: 'hold', status: '待核', reason: '回退版本不得与待回退版本相同' };
  }

  const targetSource = decideSource(
    { ref: target.ref, subject: target.subject, scope: target.scope, version: target.version },
    evidence,
  );
  if (target.state === 'revoked' || target.state === 'superseded' || targetSource.status === '已失效') {
    return { ok: false, action: 'hold', status: '已失效', reason: '待回退条目已失效，无需重复回退' };
  }
  if (targetSource.state !== 'active') {
    return { ok: false, action: 'hold', status: '待核', reason: '待回退条目缺少可核独立来源：' + targetSource.reason };
  }

  const original = evidence.get(target.supersedes);
  if (protectedOriginal(target) || targetSource.status !== '可沿用'
      || !label(target.basisRef) || !label(target.supersedes) || !label(target.replacesVersion)
      || original?.state !== 'superseded' || original.replacedBy !== correctionRef
      || original.version !== target.replacesVersion || original.subject !== target.subject
      || original.scope !== target.scope
      || !resolveEffectiveDecisions(snapshot.entries, evidence).active.some(e => e.ref === correctionRef)) {
    return { ok: false, action: 'hold', status: '待核', reason: '无法确认目标为当前有效且可回退的更正' };
  }
  const basisCheck = decideSource(rollbackRequest.basis, evidence);
  if (basisCheck.ref === correctionRef || basisCheck.ref === rep.ref
      || basisCheck.status !== '可沿用' || basisCheck.subject !== target.subject
      || !scopeCovers(basisCheck.scope, target.scope)) {
    return { ok: false, action: 'hold', status: '待核', reason: '缺少有效的独立回退依据' };
  }

  if (timestamp(targetSource.at) && Date.parse(basisCheck.at) < Date.parse(targetSource.at)) {
    return {
      ok: false,
      action: 'hold',
      status: '冲突',
      conflictType: 'newer-user-decision',
      newerRef: correctionRef,
      reason: '回退依据早于待回退条目，不覆盖',
    };
  }

  const newerCheck = findNewerOwnerDecision(
    { subject: target.subject, scope: target.scope, excludeRefs: [rep.ref, correctionRef] },
    basisCheck,
    snapshot,
    evidence,
  );
  if (newerCheck.conflict) {
    return {
      ok: false,
      action: 'hold',
      status: '冲突',
      conflictType: 'newer-user-decision',
      newerRef: newerCheck.ref,
      reason: newerCheck.reason,
    };
  }

  if (occupied(rep.ref, snapshot, evidence)) {
    return { ok: false, action: 'hold', status: '冲突', reason: '回退新引用已被占用' };
  }

  return {
    ok: true,
    action: 'append-rollback',
    mode: 'append',
    preservesOriginal: true,
    preservesCorrectionHistory: true,
    supersedes: correctionRef,
    basisRef: basisCheck.ref,
    replacement: {
      ref: rep.ref,
      subject: target.subject,
      scope: target.scope,
      version: rep.version,
      state: 'active',
      supersedes: correctionRef,
      replacesVersion: target.version,
      basisRef: basisCheck.ref,
      summary: rep.summary,
    },
  };
}
