import { identifier, list, record, validate } from './schema.mjs';

// The caller supplies public aliases only, after separating private material locally.
// Never spread the request, even for error reporting or nested delivery previews.
const outputs = ['engineering', 'qa', 'video', 'release', 'research', 'design', 'migration', 'ops', 'writing'];
const limits = ['hold', 'revoked', 'read-only', 'no-release', 'private', 'unknown-receipt'];
const actions = ['consult', 'record', 'execute', 'hold', 'resume', 'withdraw', 'release', 'verify', 'write'];
const known = values => value => values.includes(value);

function interpret(raw) {
  const text = raw.trim();
  if (actions.includes(text)) return { action: text, inferred: [] };
  // Remove paired material before reading any control words. Unbalanced quotes,
  // indirect speech and malformed commands may never initiate work.
  const outside = text.replace(/「[^「」]*」|“[^“”]*”|『[^『』]*』/g, '…');
  if (/[「」“”"'‘’《》`『』]/.test(outside)) return { action: 'ask', inferred: [] };
  const parts = outside.replace(/[。！!]+$/, '').split(/[，,。；;]/).map(p => p.trim());
  const limits = [];
  for (const part of parts) {
    if (/^(?:我|请)?(?:撤回|取消授权)[^？?吗]*$/.test(part)) limits.push('revoked');
    if (/^(?:且|先)?(?:暂停|先停|先别动|先别跑|暂缓|不要执行)[^？?吗]*$/.test(part)) limits.push('hold');
  }
  const commands = parts.filter(part => {
    if (!/^(?:还是)?(?:先)?(?:别|不要|禁止|不许|不得)(?:发版|上线|发布)$/.test(part)) return true;
    limits.push('no-release');
    return false;
  });
  // A separate attributed quotation is context, not part of a command.
  const body = commands.filter(part => !/^(?:工单|文档|原文|需求|备注)(?:里)?(?:写着|说|要求|[:：])…$/.test(part)).join('，');
  const result = action => ({ action, inferred: limits });
  if (/^(?:请)?(?:只验(?:证)?|仅验证)(?:一下)?$/.test(body)) return result('verify');
  if (/(?:^|，)(?:我)?只(?:想|要|需|听).*?(?:分析|建议|讨论)/.test(body)) return result('consult');
  if (/…|：|:|引用|转述|提议|据说|工单|写着|如果|假如|是否|吗/.test(body)) return result('ask');
  if (/怎么|讨论|分析|咨询|建议|[？?]/.test(body)) return result('consult');
  if (/没有|没获|没授权|无权|无授权|无许可|未经|禁止|切忌|不得|(?:别|不|勿).*(?:撤回|取消授权|暂停|开单|记录|验证)/.test(body)) {
    return result('ask');
  }
  const pause = /暂停|先停|先别动|不要执行/.test(body);
  if (pause && !limits.includes('hold')) limits.push('hold');
  if (/^(?:我|请)?(?:撤回|取消授权)/.test(body)) return result('withdraw');
  if (/(?:只|仅)(?:开|建|提)(?:个|一张)?单|只记录|仅记录/.test(body)) return result('record');
  if (pause) return result('hold');
  if (/不|勿|别|暂缓|取消|未|无须|并非|没(?!反应)|已|曾|要求|建议|确认|计划|上次|昨天/.test(body)) return result('ask');

  // Keep delivery scope with the parsed command. Only grant binding below
  // may compare the raw intent, which still contains untrusted quotations.
  const command = instruction(body);
  if (command === 'repair') return { ...result('execute'), repairOnly: true };
  if (command === 'resumeRepair') return { ...result('resume'), repairOnly: true };
  if (command === 'repairRelease') return { ...result('release'), combined: true };
  return result(command);
}

// Parse a request as optional subject/context + imperative. Do not infer an
// imperative from an arbitrary final verb, a status update or another speaker.
function instruction(body) {
  if (/方案|流程|说明|文档|条件|权限|许可|授权|能否|可以吗|拒绝|避免|无需|之前|过了|打算|考虑|等到|再说|让你|假设|暂时|稍后|等我|再看|完成了|成功了/.test(body)) return 'ask';
  const clauses = body.split('，');
  if (clauses.length > 2) return 'ask';
  if (clauses.length === 2 && !/^[\p{L}\d]+(?:坏了|异常|失败|报错|白屏|卡住|崩溃|故障|没反应|超时|有问题)$/u.test(clauses[0])) return 'ask';
  const phrase = clauses.at(-1);
  // A time adverb is not a request. Retain aspect markers (了、过、着).
  const directive = /^(?:请|麻烦|劳驾|帮我|给我|帮忙)/.test(phrase);
  const command = phrase
    .replace(/^(?:麻烦|劳驾|请)?(?:你)?(?:帮我|给我|帮忙)?(?:先|现在|立即|直接|尽快)?/, '')
    .replace(/(?:就行|吧|呗|啦|啊|哈|哦)$/, '');

  if (/^(执行|实施|写稿)$/.test(command)) return command === '写稿' ? 'write' : 'execute';
  if (/^(?:恢复|继续)(?:执行|处理)?$/.test(command)) return 'resume';
  if (/^(?:恢复|继续)修复$/.test(command)) return 'resumeRepair';

  // Reject indirect, conditional, prospective and reported actions before
  // interpreting a subject. Do not search for a resumable suffix in prose.
  if (/何时|什么时候|哪天|多久|说|表示|提到|听闻|通知|转告|告诉|认为|等|若|通过后|待|将来|未来|明天|下周|预计|估计|可能|大概|也许|应该|似乎|或许|推测/.test(phrase)) return 'ask';
  // A short component name may qualify a present-tense clearance. Longer
  // free-form subjects require clarification. Only an explicit repair noun
  // narrows the requested work; a character inside a name cannot do that.
  const clearance = /^(?:[\p{Script=Han}]{2}|[a-zA-Z][a-zA-Z0-9]*)(?:按钮|页面|模块|接口|功能|组件|服务|任务|问题)(的修复)?可以继续了$/u.exec(command);
  if (clearance) return clearance[1] ? 'resumeRepair' : 'resume';

  const release = /^(?:发个?版|发布|上线|发到(?:生产环境|线上))$/;
  const sequence = command.split(/(?:修好|修复|修完|改好)(?:之后|后)/);
  if (sequence.length === 2 && sequence[0] && release.test(sequence[1].replace(/^(?:顺手|就|再)/, ''))) {
    return 'repairRelease';
  }
  if (/修.*(?:发布|上线|发版)|(?:发布|上线|发版).*修/.test(command)) return 'ask';
  if (release.test(command)) return 'release';

  // Accept an object only with an explicit request or a 把/将 construction.
  // A verb followed by aspect, prerequisite or status text is not an object.
  if (/^(?:发布|上线|修复|修理|修正|修补|修好)(?:了|过|着|完|前|后|中|失败|报错|状态|进度|结果|报告|记录|历史|风险)/.test(command) ||
      /核对|检查|验证|验收|完毕|成功|完成|结束|正常|进度|汇报|报告|状态|日志|故障|失败|报错|异常/.test(command)) return 'ask';
  if ((directive && /^(?:发布|上线)[\p{L}\d]+(?:版本|补丁|更新|服务|应用)$/u.test(command)) ||
      /^(?:把|将)[\p{L}\d]+(?:发到线上|发到生产环境|上线|发布)$/u.test(command)) return 'release';
  if (/发布|发版|上线|生产|部署|撤回|暂停|删除|提交|推送|然后|顺便|同时|并且|之后/.test(command)) return 'ask';
  if (/^(?:修复|修一下|修一修)$/.test(command) ||
      (directive && /^(?:修复|修理|修一下|修好|修正|修补|修一修)[\p{L}\d]+$/u.test(command)) ||
      /^(?:把|将)[\p{L}\d]+(?:修好|修复|修了|修一下|修正|修一修)$/u.test(command)) return 'repair';
  return 'ask';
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
  const { action, inferred, repairOnly, combined } = interpret(input.intent);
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
  if (action === 'release') wanted = combined ? ['engineering', 'release'] : ['release'];
  if (action === 'execute' || action === 'resume') {
    wanted = candidates.filter(o => o !== 'release');
    if (!wanted.length) block('ambiguous');
  }
  const generalAction = action === 'execute' || action === 'resume';
  if (repairOnly) {
    wanted = ['engineering'];
  }
  if (input.requestedModes?.length && wanted.length) {
    if (!input.requestedModes.every(m => wanted.includes(m))) block('mode-conflict');
    else if (action === 'execute' || action === 'resume') wanted = [...input.requestedModes];
  }
  // Release needs its own explicit instruction. Mixed video or release work
  // is returned for splitting, never as one executable claim.
  if (generalAction && !repairOnly && !restrictions.has('no-release') && candidates.includes('release') &&
      !input.requestedModes?.length && wanted.length) wanted = [...wanted, 'release'];
  const split = wanted.length > 1 && (wanted.includes('video') || wanted.includes('release'));
  const plans = wanted.map(output => {
    const reasons = [...restrictions].filter(limit =>
      !(limit === 'read-only' && output === 'qa') && !(limit === 'no-release' && output !== 'release'));
    if (split) reasons.push('split-required');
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
    reconcile: receipt === 'unknown' && state?.current === true && (action === 'withdraw' || bound) &&
      state.mayReconcile === true && operationKey !== null,
  };
}
