// Only the custodian supplies evidence. Never merge a replayed claim into that map.
const label = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const validScope = value => value === 'global'
  || (label(value) && /^(project|task):[^\s:]+$/u.test(value));
const timestamp = value => label(value) && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const pending = reason => ({ status: '待核', reason });

export function decideSource(claim, evidence) {
  const ref = claim?.ref;
  if (!label(ref) || !(evidence instanceof Map) || !evidence.has(ref)) {
    return pending('缺少独立来源');
  }
  const record = evidence.get(ref);
  if (!record || typeof record !== 'object' || Array.isArray(record)) return pending('记录缺失');
  const { subject, scope, version, at, source, state, confirmedVersion, replacedBy } = record;
  if (![subject, version].every(label) || !validScope(scope) || !timestamp(at)
      || !['direct', 'adopted', 'delegated', 'proposed'].includes(source)) {
    return pending('来源、事项、版本、范围或时间不可核');
  }

  // Return only attribution metadata, never an operation or the supplied objects.
  const facts = { ref, subject, scope, version, at, source, state };
  if (label(confirmedVersion)) facts.confirmedVersion = confirmedVersion;
  if (label(replacedBy)) facts.replacedBy = replacedBy;
  const result = (status, reason) => ({ ...facts, status, reason });
  if (state === 'revoked') return result('已失效', '本人已撤回');
  if (state === 'superseded' && label(replacedBy) && replacedBy !== ref) {
    return result('已失效', '已有替代，按新引用另核');
  }
  if (state !== 'active' || replacedBy !== undefined) return pending('状态或替代关系冲突');
  if (source === 'delegated') return result('待核', '代理在授权内决定，不能归为本人');
  if (source === 'proposed') return result('待核', '建议未获采纳');
  if (subject !== claim.subject) return result('待核', '事项不符');
  if (scope !== claim.scope) return result('待核', '超出原范围');
  if (version !== claim.version) return result('待核', '版本不符');
  if (source === 'adopted' && confirmedVersion !== version) {
    return result('待核', '缺少同版采纳');
  }
  if (source === 'direct' && confirmedVersion !== undefined) return pending('直接决定与方案确认混淆');
  return result('可沿用', source === 'direct' ? '本人直接决定' : '本人明确采纳同版方案');
}
