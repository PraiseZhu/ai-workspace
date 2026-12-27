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
  if (/[「」“”"'‘’《》`『』]/.test(outside)) return { action: 'ask', inferred: [] };
  const parts = outside.replace(/[。！!]+$/, '').split(/[，,。；;]/).map(p => p.trim());
  // Restraints cannot grant a write. Read each independently so that
  // ambiguity elsewhere cannot erase a prior withdrawal or pause.
  const limits = [];
  const withdrawals = parts.map((part, i) => classifyWithdrawal(part, parts[i + 1])).filter(Boolean);
  if (withdrawals.some(kind => kind !== 'statement')) limits.push('revoked');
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
  if (withdrawals.length) {
    const confirmed = withdrawals.every(kind => kind === 'confirmed');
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

// Keep a restraint separate from the permission to look up a receipt.
// "statement" reports on withdrawal itself, while "unclear" names a
// possible target but cannot establish which operation the user meant.
// A denial, an approval requirement or a failed/pending outcome describes
// withdrawal itself. Never use that statement as a receipt lookup request.
function withdrawalStatement(modifier) {
  const predicate = modifier.replace(/^(?:还|仍然?|并|也|都|再|先|本来|已经|尚|曾经|根本)+/u, '');
  if (/^(?:不是|非|不属于|不代表)/u.test(predicate)) return true;
  if (/^(?:失败|已取消|拒绝|已被)$/u.test(predicate)) return true;
  const requirement = /^(?:(?:正在|还在|在|有)?(?:等待?|待)|不必|不需(?:要)?|不用|无需|无须|需要?|要求?|必须|须|应当?|可以|不能|不可|不?允许|(?:没有|没|未|已|不)?(?:获得?|经|得到?|取得|征得|拿到)|没有|(?:没|未|不)(?:能|被)?)(.*)$/u.exec(predicate);
  if (!requirement) return false;
  const complement = requirement[1];
  // A predicate with no target is a report (未被批准). In 未被批准的授权
  // the approval verb belongs to the target. An owner denotes a requirement.
  if (!complement.endsWith('的')) return true;
  return /(?:我|你|他|她|您|们|老板|主管|领导|负责人)的$|^新的$/u.test(complement);
}

const outcomeModifier = /^(?:这次|本次|此次|刚刚|刚才|刚|目前|现在|之前|上次|昨天|至今|一直|最终|最后|结果|已经|已|仍然|仍|还是|还|正在|在|再次|又|依然|尚|并|也许|也|却|暂时|遭到|被|可能|大概|似乎|好像|看起来|估计|怕是|应该|或许|恐怕|是|根本|从来|从?一开始就|从|始终|彻底|完全|确实|果然|显然|明显|原本|本来|终于|老是|总是|马上要|快要|差点)/;

// Only a recognized independent subject can leave a clear request intact.
// Unknown subjects retain the restraint but cannot authorize a lookup.
const businessSubject = /^(?:登录|备份|测试|导出|那条|申请|验证|发版|构建|编译|打包|合并冲突|合并|拉取代码|重启服务|回滚|重启|导表|发邮件|执行脚本|拉取镜像|系统升级|系统|服务器|定时任务)/;

function classifyNote(note) {
  if (!note || /^(?:因为|原因|由于|请|别|不要|先)/.test(note)) return null;
  const outcome = /失败|报错|过期|逾期|驳回|延期|作废|超时|遭拒|被拒|拒绝|处理中|审批中|未完成|未获|未被|未成|没能|没起作用|(?:不|没|没有|未)(?:成功|生效|通过)/.exec(note);
  if (!outcome) {
    const statement = /^(?:并非|不是)/.test(note) ||
      (/(?:授权|许可|批准|审批|申请|指令|请求)$/.test(note) && withdrawalStatement(note));
    return statement ? 'statement' : null;
  }
  let prefix = note.slice(0, outcome.index).trim();
  if (/撤回|取消授权/.test(prefix)) return 'statement';
  if (/再(?:处理|看|说)/.test(note.slice(outcome.index))) return null;
  prefix = prefix.split('导致').pop().trim();
  let independent = false;
  while (prefix) {
    const modifier = outcomeModifier.exec(prefix);
    const subject = !modifier && !independent && businessSubject.exec(prefix);
    if (!modifier && !subject) return 'unclear';
    if (subject) independent = true;
    prefix = prefix.slice((modifier || subject)[0].length).trimStart();
  }
  return independent ? null : 'statement';
}

function classifyWithdrawal(part, following) {
  const match = /^(?:我|请)?(撤回|取消授权)(.*)$/u.exec(part.trim());
  if (!match) return null;
  const annotated = match[2].match(/^(.*?(?:授权|许可|批准|申请|指令|请求))(?:[：:（(]|——|\s+)\s*(.+)$/u);
  const note = classifyNote(annotated?.[2].replace(/[）)]$/, '').trim()) || classifyNote(following);
  if (note) return note;
  const text = annotated ? annotated[1] : match[2];
  const target = text.trim().replace(/[吧呗啊呀哦啦嘛]+$/, '').replace(/^了|了$/g, '').trim();
  const uncertainTarget = uncertainIntent.some(pattern => pattern.test(text));
  if (!target) return uncertainTarget ? 'unclear' : 'confirmed';
  if (match[1] === '取消授权') return 'statement';
  if (/^(?:刚才|之前|上次)?(?:这个|那个|这条|那条)$/.test(target)) return 'confirmed';

  const object = /^(.*?)(授权|许可|批准|申请|指令|请求)(?:[吗呢？?]+)?$/u.exec(target);
  if (!object) return 'statement';
  const modifier = object[1].replace(/\s+/gu, '');
  const subject = /^(?:授权|许可|批准|申请|指令|请求)(?!的)/u.exec(modifier);
  const predicate = subject ? modifier.slice(subject[0].length) : modifier;
  // 失败后重新申请 is a report; 失败后重新提交的申请 names a target.
  const relative = predicate.endsWith('的') && !/后(?:我|你|他|她|老板|新)的$/.test(predicate);
  if (withdrawalStatement(predicate)) return 'statement';
  if (!relative && (classifyNote(predicate) === 'statement' || (subject && /重[新试]|再次|后续|暂缓/.test(predicate)))) return 'statement';
  if (uncertainTarget || subject) return 'unclear';
  if (!modifier) return 'confirmed';
  if (/授权|许可|批准|申请|指令|请求/u.test(modifier) && !/(?:授权|许可|批准|申请|指令|请求)的/u.test(modifier)) return 'unclear';

  const name = modifier.slice(modifier.lastIndexOf('的') + 1);
  if (!name || /^(?:…|该|本次|刚才|上次|之前|这次|原|[a-zA-Z0-9_-]+)$/.test(name)) return 'confirmed';
  if (isObject(name)) return 'confirmed';
  const task = /^(.*?)(修复|改造|上线|发版|发布|执行|部署|修改|开发|测试|迁移|同步|退款|续费|导入|导出)$/u.exec(name);
  if (task && (!task[1] || /^(?:自动|手动|批量|定时|…)$/.test(task[1]) || isObject(task[1]))) return 'confirmed';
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
