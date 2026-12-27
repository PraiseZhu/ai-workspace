import { isDeepStrictEqual } from 'node:util';
import { mergeEvidence } from '../../../approve-exec/scripts/lib/knowledge-core.mjs';

const present = value => typeof value === 'string' && value.trim().length > 0;
const sourceKey = e => JSON.stringify([e.scope_ref, e.artifact_family, e.shot_family, e.stage]);
const eventKey = e => JSON.stringify(['visual', e.scope_ref, e.event_id]);
const verdict = value => value === 'pass' || value === 'fail';

function gap(e, final) {
  if (e.status !== undefined && e.status !== 'completed') return 'inactive';
  if (!['single', 'none'].includes(e.change)) return 'unattributed';
  if (![e.artifact_family, e.shot_family, e.revision, e.output_ref].every(present) ||
      !Number.isSafeInteger(e.attempt) || e.attempt < 1) return 'missing_source';
  const r = e.report;
  if (!present(r?.ref) || r.independent !== true || !verdict(r.result)) return 'missing_report';
  if (!['video', 'keyframe', 'assembly'].includes(e.stage) || r.stage !== e.stage ||
      r.revision !== e.revision || r.output_ref !== e.output_ref) return 'mismatch';
  if (!verdict(e.intent)) return 'missing_intent';
  if (e.intent !== r.result) return 'disagreement';
  if (!final) return null;
  if (r.result === 'fail') return 'failed_result';
  if (!present(e.final_cut?.ref) || e.final_cut.revision !== e.revision ||
      e.final_cut.result !== 'pass') return 'final_cut';
  if (!present(e.acceptance?.ref) || e.acceptance.cut_ref !== e.final_cut.ref ||
      e.acceptance.result !== 'pass') return 'acceptance';
  return null;
}

// 仅接收调用方已获准的清单。阶段内 attempt 从 1 开始，不能用到达顺序推断首轮。
export function assessEvidence(receipts, { stage = 'video' } = {}) {
  const partitions = new Map();
  const eligible = [], failed = [], unknown = [], excluded = [], duplicates = [], conflicts = [];
  const reasons = {};
  function reject(event, reason, bucket = excluded) {
    bucket.push({ event, reason });
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  for (const e of receipts) {
    if (!present(e?.scope_ref) || !present(e.event_id)) {
      reject(e, 'missing_identity', unknown);
      continue;
    }
    if (!partitions.has(e.scope_ref)) partitions.set(e.scope_ref, []);
    partitions.get(e.scope_ref).push(e);
  }
  for (const rows of partitions.values()) {
    const merged = mergeEvidence([], rows, { key: eventKey, equal: isDeepStrictEqual });
    duplicates.push(...merged.duplicates);
    conflicts.push(...merged.conflicts);
    const blocked = new Set(merged.conflicts.flatMap(({ first, next }) => [sourceKey(first), sourceKey(next)]));
    const failedCuts = new Set(merged.events.filter(e => e.stage === 'assembly' &&
      (e.report?.result === 'fail' || e.intent === 'fail')).map(e => JSON.stringify([e.artifact_family, e.revision])));
    const groups = new Map();
    for (const e of merged.events) {
      if (e.stage !== stage) {
        reject(e, 'missing_stage', unknown);
        continue;
      }
      const key = sourceKey(e);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    for (const [key, events] of groups) {
      const attempts = events.sort((a, b) => a.attempt - b.attempt);
      const first = attempts[0], last = attempts.at(-1);
      const withdrawn = attempts.find(e => ['revoked', 'cancelled', 'superseded'].includes(e.status));
      // 同一次尝试可有多份裁切产出和各自的报告。逐件核对引用，只比较归因事实。
      const ambiguous = attempts.some((e, i) => {
        const prev = attempts[i - 1];
        return prev && e.attempt === prev.attempt && (e.revision !== prev.revision ||
          e.mode !== prev.mode || e.intent !== prev.intent || e.report?.result !== prev.report?.result);
      });
      let reason = withdrawn?.status;
      if (blocked.has(key) || ambiguous) reason = 'conflict';
      if (!reason && first.attempt !== 1) reason = 'missing_first';
      reason ??= attempts.map(e => gap(e, false)).find(Boolean);
      // 首败即使没有获接受的终剪也进入首轮分母，仍不能作为成功来源推广。
      if (!reason && failedCuts.has(JSON.stringify([last.artifact_family, last.revision]))) reason = 'assembly_failed';
      reason ??= attempts.filter(e => e.attempt === last.attempt).map(e => gap(e, true)).find(Boolean);
      if (reason && ['failed_result', 'assembly_failed', 'final_cut', 'acceptance'].includes(reason) &&
          first.report.result === 'fail') {
        failed.push({ ...last, attempts, first_event: first, verified: true, first_pass: false,
          outcome: last.report.result === 'fail' ? 'fail' : 'unknown', reason });
        continue;
      }
      if (reason) {
        reject({ ...last, attempts }, reason, reason.startsWith('missing_') ? unknown : excluded);
        continue;
      }
      eligible.push({ ...last, attempts, verified: true, first_pass: first.report.result === 'pass',
        outcome: last.report.result, first_event: first });
    }
  }
  if (duplicates.length) reasons.duplicate = duplicates.length;
  if (conflicts.length) reasons.conflicting_callback = conflicts.length;
  return { raw_count: receipts.length, eligible_count: eligible.length,
    film_count: new Set(eligible.map(e => JSON.stringify([e.scope_ref, e.artifact_family]))).size,
    eligible, failed, unknown, excluded, excluded_by_reason: reasons, duplicates, conflicts };
}
