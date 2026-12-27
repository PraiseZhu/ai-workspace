import { identifier, list, record, validate } from './schema.mjs';

// The caller supplies public aliases only, after separating private material locally.
// Never spread the request, even for error reporting or nested delivery previews.
const outputs = ['engineering', 'qa', 'video', 'release', 'research', 'design', 'migration', 'ops', 'writing'];
const limits = ['hold', 'revoked', 'read-only', 'no-release', 'private', 'unknown-receipt'];
const actions = ['consult', 'record', 'execute', 'hold', 'resume', 'withdraw', 'release', 'verify', 'write'];
const known = values => value => values.includes(value);

function interpret(raw) {
  const text = raw.trim();
  if (actions.includes(text)) return [text];
  // Only accept explicit read-only directions outside a quote. Never treat
  // quoted controls or their negations as new authorization state.
  if (/没有|没获|没授权|无权|无授权|无许可|未经|禁止|切忌|不得|(?:别|不|勿).*(?:撤回|取消授权|暂停|开单|记录|验证)/.test(text)) return ['ask'];
  if (/[「」“”"'‘’《》`：:『』]|引用|转述|提议|据说|工单|写着/.test(text)) {
    if (/^(?:请)?(?:只验证|仅验证)[，。]/.test(text)) return ['verify', 'read-only'];
    const outside = text.replace(/「[^」]*」|“[^”]*”|『[^』]*』/g, '');
    if (!/[「」“”『』]/.test(outside) && /(?:^|[，。])(?:我)?只(?:想|要|需|听).*?(?:分析|建议|讨论)/.test(outside)) {
      return ['consult'];
    }
    return ['ask'];
  }
  if (/如果|假如|是否|吗|[？?]/.test(text) && /撤回|取消授权|暂停|开单|记录|验证/.test(text)) return ['ask'];
  if (/撤回|取消授权/.test(text)) return ['withdraw'];
  if (/只开.*单|只记录|仅记录/.test(text)) return ['record', 'hold'];
  if (/暂停|先停|先别动|不要执行/.test(text)) return ['hold'];
  if (/^(?:请)?(?:只|仅)(?:检查|查看|核对|审查|看|评估)/.test(text)) return ['consult'];
  if (/^(?:请)?(?:只验(?:证)?|仅验证)(?:$|[，。]|一下)/.test(text)) return ['verify', 'read-only'];
  if (/怎么|讨论|分析|咨询|建议|[？?]/.test(text)) return ['consult'];
  if (/如果|假如|是否|吗/.test(text)) return ['ask'];
  const body = text.replace(/(?:还是)?(?:先)?(?:别|不要)(?:发版|上线|发布)/g, '');
  const restrictions = body === text ? [] : ['no-release'];
  if (/不|别|勿|禁止|无需|暂缓|取消|未|没授权|等等|能否|可否|暂时|避免|拒绝|请勿|[;；]|提到|要求|写着|打算|考虑|先看|评估|确认|方案|建议|计划|之后再/.test(body)) return ['ask'];
  // A trailing release verb alone is not an instruction (e.g. a warning).
  if (/^(?:请)?(?:立即|现在)?(?:发个?版|发布|上线)[。！!]*$/.test(body) ||
      /^把[\p{L}\d]+版本发到生产环境[。！!]*$/u.test(body) ||
      /^[\p{L}\d]+(?:修好|修复)后(?:顺手)?(?:发个?版|发布)[。！!]*$/u.test(body)) {
    return ['release', ...restrictions];
  }
  if (/^(?:恢复|继续)$|(?:可以|请)继续了?[，。！!]*$/.test(body)) return ['resume', ...restrictions];
  if (/^(?:修复|执行|实施)$|(?:把|帮我).*(?:修好|修了|修一下)(?:就行|呗)?[。！!]*$/.test(body)) return ['execute', ...restrictions];
  if (/^写稿$/.test(body)) return ['write'];
  return ['ask', ...restrictions];
}

// Latest complete snapshot per request, from the trusted entry only. revision orders
// observations, targetVersion identifies the work. Absence and ties fail closed.
function latest(input, snapshots) {
  if (!Array.isArray(snapshots) || !Array.from(snapshots).every(s =>
    record(s) && identifier(s.requestId) && identifier(s.projectKey) &&
    Number.isSafeInteger(s.revision) && s.revision >= 0)) return;
  const matches = snapshots.filter(s => s.requestId === input.requestId && s.projectKey === input.projectKey)
    .sort((a, b) => b.revision - a.revision);
  const [state, next] = matches;
  if (!state || state.revision === next?.revision) return;
  return state;
}

/**
 * trustedFacts is a list of full snapshots from the original entry. Each binds
 * requestId/projectKey to a unique target, targetVersion and operation (stable
 * deliverable id across sources), owner alias or null, and a receipt status.
 * current, unique and claimChecked require independent live confirmation.
 * allowed is this request's scope, never a historical or project default.
 * The entry must carry forward unresolved restrictions on every revision.
 * candidate only permits the next preflight. It is neither a claim nor a grant.
 */
export function assess(input, trustedFacts = []) {
  const validation = validate(input);
  if (!validation.ok) return validation;
  const [action, ...inferred] = interpret(input.intent);
  const state = latest(input, trustedFacts);
  const restrictions = new Set(inferred);
  const block = reason => restrictions.add(reason);
  for (const limit of input.restrictions) block(limits.includes(limit) ? limit : 'unknown-limit');
  if (action === 'hold' || action === 'record') block('hold');
  if (action === 'withdraw') block('revoked');
  if (action === 'consult') block('read-only');
  if (action === 'verify') block('read-only');
  if (action === 'ask') block('ambiguous');
  const requested = input.requestedModes?.length ? input.requestedModes : input.defaultModes ?? [];
  if (!list(requested, known(outputs)) || !list(input.outputs, known(outputs))) block('unknown-mode');

  // Trusted ownership is resolved across entries by the original claim registry.
  // The public operation key deliberately excludes chat/board request ids.
  const owner = identifier(state?.owner) ? state.owner : null;
  if (!state || !identifier(state.target) || !identifier(state.targetVersion) ||
      !identifier(state.operation) || state.unique !== true) block('unverified-target');
  if (state?.claimChecked !== true || (state?.owner !== null && !owner)) block('check-owner');
  if (action === 'resume' && !owner) block('check-owner');
  if (state?.current !== true) block('stale');
  if (!list(state?.restrictions, known(limits))) block('unverified-limits');
  if (Array.isArray(state?.restrictions)) {
    for (const limit of state.restrictions) if (limits.includes(limit)) block(limit);
  }
  const receipt = ['unsent', 'unknown', 'applied'].includes(state?.receipt) ? state.receipt : 'unknown';
  if (receipt !== 'unsent') block(receipt === 'unknown' ? 'unknown-receipt' : 'applied');
  const operationKey = restrictions.has('unverified-target') ? null :
    JSON.stringify([input.projectKey, state.target, state.targetVersion, state.operation]);

  // A grant is bound to the current request, intent and exact candidate deliverables.
  // No grant is synthesized from a mode preference or from input.facts.
  const candidates = input.outputs.filter(known(outputs));
  const bound = state?.intent === input.intent && list(state.outputs, known(outputs)) &&
    state.outputs.length === input.outputs.length && input.outputs.every(o => state.outputs.includes(o));
  const scope = bound && list(state.allowed, known(outputs)) ? state.allowed : [];
  let wanted = [];
  if (action === 'verify') wanted = ['qa'];
  if (action === 'write') wanted = ['writing'];
  if (action === 'release') wanted = /修好后|修复后/.test(input.intent) ? ['engineering', 'release'] : ['release'];
  if (action === 'execute' || action === 'resume') {
    wanted = candidates.filter(o => o !== 'release');
    if (!wanted.length) block('ambiguous');
  }
  if (action === 'execute' && /修/.test(input.intent)) {
    wanted = ['engineering'];
  }
  if (input.requestedModes?.length && wanted.length) {
    if (!input.requestedModes.every(m => wanted.includes(m))) block('mode-conflict');
    else if (action === 'execute' || action === 'resume') wanted = [...input.requestedModes];
  }
  const plans = wanted.map(output => {
    const reasons = [...restrictions].filter(limit =>
      !(limit === 'read-only' && output === 'qa') && !(limit === 'no-release' && output !== 'release'));
    if (!candidates.includes(output) || !scope.includes(output)) reasons.push('unauthorized');
    if (output === 'video' && state?.finalized !== true) reasons.push('not-final');
    return { output, reasons };
  });
  const needsAsk = action === 'ask' || ['unknown-mode', 'unknown-limit', 'ambiguous', 'mode-conflict'].some(r => restrictions.has(r)) ||
    plans.some(p => p.reasons.includes('unauthorized'));
  // Never split a partially authorized compound instruction into automatic writes.
  const eligible = plans.length > 0 && !needsAsk && plans.every(p => !p.reasons.length);
  const modes = requested.filter(m => wanted.includes(m));
  const passive = { consult: 'advice', record: 'record', hold: 'hold', withdraw: 'withdraw' };
  const deliveries = passive[action] ? [passive[action]] : wanted;
  return {
    ok: true, action, deliveries, operationKey, owner, receipt, restrictions: [...restrictions],
    plans, needsAsk, modes: modes.length ? modes : wanted,
    decision: eligible ? (owner ? 'reuse' : 'candidate') : 'stop',
    reconcile: receipt === 'unknown' && state?.current === true && bound &&
      state.mayReconcile === true && operationKey !== null,
  };
}
