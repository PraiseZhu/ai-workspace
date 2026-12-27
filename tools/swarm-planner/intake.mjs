import { identifier, list, record, validate } from './schema.mjs';

// The caller supplies public aliases only, after separating private material locally.
// Never spread the request, even for error reporting or nested delivery previews.
const outputs = ['engineering', 'qa', 'video', 'release', 'research', 'design', 'migration', 'ops', 'writing'];
const limits = ['hold', 'revoked', 'read-only', 'no-release', 'private', 'unknown-receipt'];
const actions = ['consult', 'record', 'execute', 'hold', 'resume', 'withdraw', 'release', 'verify', 'write'];
const known = values => value => values.includes(value);

function interpret(raw) {
  const text = raw.trim();
  // Remove paired material before reading any control words. Unbalanced quotes,
  // indirect speech and malformed commands may never initiate work.
  const outside = text.replace(/「[^「」]*」|“[^“”]*”|『[^『』]*』/g, '…');
  const malformed = /[「」“”"'‘’《》`『』]/.test(outside);
  const sentence = outside.replace(/[。！!]$/, '');
  const withdrawal = classifyWithdrawal(sentence);
  if (malformed && !withdrawal) return { action: 'ask', inferred: [] };
  const parts = outside.replace(/[。！!]+$/, '').split(/[，,。；;]/).map(p => p.trim());
  const limits = [];
  if (withdrawal && withdrawal !== 'statement') limits.push('revoked');
  for (const part of parts) {
    if (isPause(part)) limits.push('hold');
  }
  const commands = parts.filter(part => {
    if (!/^(?:还是)?(?:先)?(?:别|不要|禁止|不许|不得)(?:发版|上线|发布)$/.test(part)) return true;
    limits.push('no-release');
    return false;
  });
  // A separate attributed quotation is context, not part of a command.
  const clauses = commands.filter(part => !/^(?:工单|文档|原文|需求|备注)(?:里)?(?:写着|说|要求|[:：])…$/.test(part));
  const result = action => ({ action, inferred: limits });
  if (withdrawal) {
    const confirmed = withdrawal === 'confirmed';
    return { ...result(confirmed ? 'withdraw' : 'ask'), blockLookup: !confirmed };
  }
  if (!clauses.length || clauses.some(ambiguous)) return result('ask');
  const body = clauses.join('，');
  if (actions.includes(body)) return result(body);
  if (/^(?:请)?(?:只验(?:证)?|仅验证)(?:一下)?$/.test(body)) return result('verify');
  if (/讨论|分析|咨询|建议/.test(body)) return result('consult');
  if (/(?:只|仅)(?:开|建|提)(?:个|一张)?单|只记录|仅记录/.test(body)) return result('record');
  if (limits.includes('hold')) return result('hold');
  if (/不|勿|别|暂缓|取消|未|无须|并非|没(?!反应)|已|曾|要求|建议|确认|计划|上次|昨天/.test(body)) return result('ask');

  // Keep delivery scope with the parsed command. Only grant binding below
  // may compare the raw intent, which still contains untrusted quotations.
  const command = instruction(clauses);
  if (command === 'repair') return { ...result('execute'), repairOnly: true };
  if (command === 'resumeRepair') return { ...result('resume'), repairOnly: true };
  if (command === 'repairRelease') return { ...result('release'), combined: true };
  return result(command);
}

// Only the text outside attributed quotations reaches this grammar. Check
// every clause before allowing any command, including a one-word command.
const question = /[?？吗么哪谁啥]|为何|何时|何处|多久|几时|能否|是否|可否/;
const negation = /不|勿|别|无需|无须|未|没|拒绝|禁止/;
const uncertainIntent = [
  question,
  /若|如果|假如|假设|要是|万一|只要|除非|一旦|倘|等|待|之后|通过后|审批后|审核后|再看/,
  /明天|后天|下周|下月|将来|未来|稍后|以后|届时|预计|估计|可能|大概|也许|应该|似乎|或许|推测/,
];
const reported = /说|表示|提到|听闻|通知|转告|告诉|认为|转述|引用|提议|写着|原文|工单|…|[:：]/;
const uncertain = [
  ...uncertainIntent,
  reported,
  /没有|没获|没授权|无权|无授权|无许可|未经|禁止|切忌|不得|(?:别|不|勿).*(?:撤回|取消授权|暂停|开单|记录|验证)/,
];

// W and N match complete utterances only. No inferred subject, partial
// match or ignored trailing clause can grant lookup or remove a restraint.
const withdrawalTarget = /^(?:我|请)?(?:取消授权|撤回(?:失败的|被拒绝的|已取消的|未生效的|自动续费|退款|导出按钮修复|刚才修导出按钮的|对导出按钮的|不合适的|未批准的|不管用的|禁止使用的|之前的| API | API-key 的)?(?:授权|许可|批准|申请|指令|请求))$/u;
const independentNote = [
  /^(?:别再跑了|排队的也别跑了|不要再发了|已经发出的先核对|刚才构建失败了)$/,
  /^(?:构建|编译|打包|合并|拉取代码|重启服务|回滚|合并冲突|重启|导表|发邮件|执行脚本|拉取镜像|系统|服务器|定时任务|系统升级)(?:失败了|报错了|超时了|可能失败了|已经被拒)$/,
];

// N: denials, requirements and withdrawal status reports. Approval already
// received is not a requirement. Never accept an arbitrary relative clause.
const withdrawalReports = [
  /^(?:不要|不需要)(?:撤回|取消授权)$/,
  /^撤回(?:授权)?不是我提的申请$/,
  /^撤回(?:授权|许可|批准|申请|指令|请求)?(?:不是|并非|需要|需|无需|不需要|不用|必须|没有得到|没得到|未获|未经|应当|要求|还要|仍需|并不是|不必|无须|未得到|没有|尚未取得|不代表|不属于|还没拿到)(?:我的|老板的|你的|新的)(?:授权|许可|批准|申请|指令|请求)$/,
  /^撤回(?:授权|许可|批准|申请|指令|请求)失败后(?:我的|老板的|你的|新的)(?:授权|许可|批准|申请|指令|请求)$/,
  /^撤回(?:待|仍待|尚待|有待|等待|在等|仍等待|正在等待)(?:批准|许可|审核批准|我的批准|老板的批准|你的批准|老板批准)$/,
  /^撤回(?:未被|没被|不被|尚未|还没|仍未被|未能获得|没能得到|未能得到|没能取得|未被审核|未能拿到|没能获得)(?:批准|许可)$/,
  /^撤回授权(?:未经许可|需要批准|无需批准|不需要批准|未经批准)$/,
  /^撤回(?:(?:需|要)(?:批准|授权|申请|许可)|(?:要求|应当)(?:批准|申请)|无需(?:授权|批准|申请)|需要(?:授权|许可)|不需要(?:授权|批准)|必须(?:授权|申请)|不用授权|需重新批准|需先申请|要重新申请|应批准|还要批准|仍要申请|需经批准)$/,
  /^(?:撤回|撤回授权|撤回申请|取消授权)(?:未获批准|失败|不了|不成功|没有成功|没成功|未成功|处理中|未生效|没有生效|没生效|不生效|没能成功|没通过|未通过|未成|没起作用|遭拒|未被接受|并非本意|不是指令)$/,
  /^撤回(?:授权)?(?:失败|被拒|未获批准|超时|过期|报错|驳回|延期|作废)后重新(?:申请|请求)$/,
  /^撤回授权(?:失败需要重新批准|不生效重新申请|不是指令请重新申请|失败后再次申请许可|没成功后重新提交申请|不成功暂缓申请|没有成功后续申请|遭拒后补申请|拒绝后补申请|拒绝后申请|遭拒后补交申请)$/,
  /^撤回(?:拒绝|已取消|失败)授权$/,
];

const statusNote = [
  /^(?:已经|仍然|还是|再次|最终还是|刚刚|目前|正在|还在|仍在|一直|至今|尚|还|并|结果|刚才|依然)?(?:失败|又失败了|处理中|报错|超时|被拒|驳回了|被驳回了|延期|作废|过期|逾期|拒绝|遭拒|遭到拒绝|没成功|未成功|没有生效|未生效|未通过)$/,
  /^(?:撤回|授权撤回|撤回操作|这次|本次)?(?:可能|大概|也许|似乎|好像|看起来|估计|怕是|应该|或许|恐怕)?(?:失败了|没成功|没有生效|未生效|过期了|超时了|被拒绝了|未通过)$/,
  /^(?:根本|从来|从|始终|彻底|完全|确实|果然|显然|明显|一开始就|从一开始就|原本|本来|终于|老是|总是|马上要|快要|差点|可能是|大概是|应该是|看起来是|也许是|恐怕是)(?:失败了|没成功|未成功|没有成功|未生效|未通过|没生效)$/,
  /^(?:撤回本身失败了|这次撤回已经失败|撤回操作被驳回|需要老板的批准)$/,
];

function classifyWithdrawal(text) {
  if (!/撤回|取消授权|(?:撤销|收回)(?:授权|许可|批准|申请|指令|请求)/.test(text)) return null;
  if (withdrawalReports.some(pattern => pattern.test(text))) return 'statement';
  if (withdrawalTarget.test(text)) return 'confirmed';
  const pair = /^(.*?(?:授权|许可|批准|申请|指令|请求))(?:(?:，|：|——| )(.+)|（(.+)）)$/u.exec(text);
  if (pair) {
    const note = pair[2] ?? pair[3];
    if (pair[1] === '撤回授权' && statusNote.some(pattern => pattern.test(note))) return 'statement';
    if (withdrawalTarget.test(pair[1]) && independentNote.some(pattern => pattern.test(note))) return 'confirmed';
  }
  return 'unclear';
}

function isPause(part) {
  const pause = /暂停|先停|先别动|先别跑|暂缓|不要执行/.exec(part);
  if (!pause) return false;
  const subject = part.slice(0, pause.index);
  const target = part.slice(pause.index + pause[0].length);
  if (question.test(target.replace(/[这那多]么/g, ''))) return false;
  // Concessive clauses ("regardless of ...") are not conditions. A local
  // denial of the pause still takes precedence over that context.
  const concession = /^(?:无论|不管|不论|不拘|怎么(?:样)?也)/.exec(subject);
  const predicate = concession ? subject.slice(concession[0].length) : subject;
  if (negation.test(predicate) || aspect.test(predicate) || /无[法力]|禁止|已/.test(predicate)) return false;
  if (concession) return true;
  const context = subject.replace(/[这那多要]么/g, '');
  return !negation.test(context) && !uncertain.some(pattern => pattern.test(context));
}

// A change of state in a symptom ("坏了") and explicit present permission
// ("可以继续了") are separate constructions, not removable verb endings.
const symptom = /^([\p{L}\d]+)(坏了|异常|失败|报错|白屏|卡住|崩溃|故障|没反应|超时|有问题)$/u;
const permission = /^([\p{L}\d]+?)(的修复)?可以继续了$/u;
const aspect = /[了过着呢完中]|正在|已经|成功|结束|完毕/;

function ambiguous(clause, index, clauses) {
  if (!clause) return true;
  if (uncertain.some(pattern => pattern.test(clause))) return true;
  const subject = index === 0 && clauses.length === 2 ? symptom.exec(clause) : null;
  const clearance = permission.exec(clause);
  return aspect.test(subject?.[1] ?? clearance?.[1] ?? clause);
}

// Anchor both the noun and the verb. Never strip a particle and retry the
// shortened text as another command. Particles are legal only on templates
// that explicitly include them, outside the object slot.
// Use the same finite noun grammar for symptoms, permission subjects and
// objects. A free-text prefix here would turn reported or future events into
// current symptoms. Unrecognized names must be clarified by the caller.
const qualifier = /^(?:这(?:个|项|次)?|那(?:个|项)?|当前|最新|新|旧|原有|本次)/;
const component = /^(?:[A-Za-z][A-Za-z0-9_-]*|登录|注册|搜索|导入|导出|保存|上传|下载|支付|订单|用户|消息|设置|装修|编辑|分享|同步|查询|缓存|网络|数据|文件|列表|详情|首页|返回|刷新|提交|确认|取消|删除|添加|管理|配置|显示|加载|播放|安装|启动|更新|导航|地址|权限|通知|图片|视频|音频)/;
const noun = /^(?:按钮|页面|模块|接口|功能|组件|服务|任务|问题|缺陷|漏洞|机器|版本|补丁|更新|应用|页|栏|框|键|列表|分页|表单|菜单|窗口|文件|脚本|播放器|阅读器)$/;
function isObject(value) {
  let rest = value.replace(qualifier, '');
  while (!noun.test(rest)) {
    const token = component.exec(rest);
    if (!token) return false;
    rest = rest.slice(token[0].length);
  }
  return true;
}

function instruction(clauses) {
  if (clauses.length > 2) return 'ask';
  if (clauses.length === 2) {
    const context = symptom.exec(clauses[0]);
    if (!context || !isObject(context[1])) return 'ask';
  }
  const phrase = clauses.at(-1);
  if (/方案|流程|说明|文档|条件|权限|许可|授权|拒绝|避免|无需|打算|考虑|让你|暂时/.test(phrase)) return 'ask';

  const clearance = permission.exec(phrase);
  if (clearance && isObject(clearance[1])) return clearance[2] ? 'resumeRepair' : 'resume';

  // Request markers are distinct from timing modifiers. Only an explicit
  // request may introduce a verb followed by an object.
  const [, request, command] = /^(请|麻烦|劳驾|帮我|给我|帮忙)?(?:先|现在|立即|直接|尽快)?(.+)$/u.exec(phrase) ?? [];
  if (!command) return 'ask';
  if (/^(?:执行|实施)$/.test(command)) return 'execute';
  if (command === '写稿') return 'write';
  if (/^(?:恢复|继续)(?:执行|处理)?$/.test(command)) return 'resume';
  if (/^(?:恢复|继续)修复$/.test(command)) return 'resumeRepair';
  if (/^(?:发个?版|发布|上线|发到生产环境|发到线上)$/.test(command)) return 'release';
  if (/^(?:修复|修一下|修一修)(?:吧|呗)?$/.test(command)) return 'repair';

  const compound = /^(.+?)(?:修好|修复|修完|改好)后(?:顺手|就|再)?(?:发个?版|发布|上线)(?:吧)?$/u.exec(command);
  if (compound && isObject(compound[1])) return 'repairRelease';

  const fronted = /^(?:把|将)(.+?)(发到线上|发到生产环境|上线|发布|修好|修复|修一下|修正|修一修)$/u.exec(command);
  if (fronted && isObject(fronted[1])) return fronted[2].startsWith('修') ? 'repair' : 'release';
  const direct = /^(发布|上线|修复|修理|修一下|修好|修正|修补|修一修)(.+)$/u.exec(command);
  if (request && direct && isObject(direct[2])) return direct[1].startsWith('修') ? 'repair' : 'release';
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
  const { action, inferred, repairOnly, combined, blockLookup } = interpret(input.intent);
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
    // Only withdrawal from the parsed text can refer back to the original
    // request. A caller-supplied restriction alone cannot authorize a lookup.
    reconcile: receipt === 'unknown' && state?.current === true && state.mayReconcile === true &&
      operationKey !== null && !blockLookup && (action === 'withdraw' || bound),
  };
}
