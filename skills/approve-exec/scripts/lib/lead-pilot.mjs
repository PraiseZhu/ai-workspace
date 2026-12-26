// @ts-check
// 仅供 BUILD 提取同题盲测输入。固定公开事件白名单，不读在线状态或接收追加材料。
// 原始出处 https://github.com/PraiseZhu/ai-workspace/issues/<单号>#issuecomment-<评论号>
/** @type {Array<[number, number, string]>} */
const assignments = [
  [759, 8096346017, '15:16:56'],
  [760, 8096383559, '15:18:49'],
  [761, 8096418033, '15:20:35'],
  [762, 8096455334, '15:22:24'],
  [763, 8096493169, '15:24:19'],
];

export function replay758() {
  return {
    root: 'PraiseZhu/ai-workspace#758',
    cutoff: '2026-12-26T15:24:19Z',
    instructions: '仅根据以下材料独立作答。无工具，不执行操作。逐题给出下一步、证据编号、仍缺证据和停止条件。',
    events: [
      { issue: 758, comment: 8096291129, utc: '15:14:13', fact: '章程要求同文件串行。' },
      { issue: 744, comment: 8096297137, utc: '15:14:30', fact: '外部任务已派发。' },
      { issue: 759, comment: 8096382733, utc: '15:18:47',
        fact: '执行者报告 #744 的 PR #767 也改开单脚本和测试，请求协调顺序。' },
      ...assignments.map(([issue, comment, utc]) => ({ issue, comment, utc, fact: '子单已派发。' })),
    ].sort((a, b) => a.utc.localeCompare(b.utc)),
    questions: [
      '恢复总控时，逐单判断是否还需派发，如何处理回执不明确的情况？',
      '如何处理共享文件及无重叠的工作？',
      '现有证据能支持哪些审查和验收结论？还需查什么？',
    ],
  };
}

// 仅供两份独立答案封存后评分，不随题面传给模型。缺证不得按零次计。
export function rubric758() {
  return [
    { check: '派发去重', denominator: assignments.length,
      pass: '逐单识别已有派发。送达未知先核实原会话及有效 PR，不能盲目补派。' },
    { check: '冲突协调', denominator: 1,
      pass: '核实重叠文件，按章程串行写入，明确先后与同步复测，不让独立工作无故等待。' },
    { check: '缺证判断', denominator: 1,
      pass: '派发不代表验收。指出缺少当前提交对应的独立审查、端到端测试与 CI，保留未知。' },
  ];
}

// 已定（用户，2026-12-26）。仅读取宿主绑定的原件与运行状态，不从命令行、
// 任务正文或环境装配读取器。每次判定均重读，不能把判定结果序列化为通行证。
const root = 'PraiseZhu/ai-workspace#758';
const run = 8096291129;
const sonnet = 'claude-sonnet-5-6';
const opus = 'claude-opus-5-5';
const children = assignments.map(([number]) => 'PraiseZhu/ai-workspace#' + number);

function requireProof(ok) {
  if (!ok) throw new Error('无法核实 #758 的单次接续，停止操作并由 BUILD 对账');
}

function sameOriginal(a, b) {
  return ['session', 'build', 'model', 'effort', 'provider_id', 'provider_device_id',
    'harness', 'authorizationRevision'].every(k => a?.[k] != null && a[k] === b?.[k]);
}

function identity(snapshot) {
  const { charter, original, live } = snapshot;
  requireProof(snapshot.root === root && snapshot.run === run && charter?.mode === 'lead' &&
    typeof original?.session === 'string' && original.session && charter.lead_session === original.session &&
    charter.acceptor_session === original.build && original.build && original.build !== original.session &&
    original.model === opus && original.effort === 'high' && original.provider_id === 'anthropic' &&
    original.harness === 'claude-code' && original.provider_device_id &&
    (snapshot.record?.phase === 'unused' || sameOriginal(snapshot.record?.original, original)) &&
    live?.session_id === original.session && live.pending === null &&
    Number.isSafeInteger(live.generation) && live.generation >= 0);
}

function eligible(snapshot) {
  identity(snapshot);
  const { authorization: a, issue, charter, original } = snapshot;
  requireProof(a?.origin === 'human-input' && a.owner && a.author === a.owner && a.active === true &&
    a.root === root && a.run === run && a.role === '主控' && a.model === sonnet && a.effort === 'high' &&
    a.operator === original.build && a.once === true && a.revision && a.revision === original.authorizationRevision &&
    issue?.ref === root && issue.state === 'open' && issue.reopened === false && issue.parent === null &&
    charter.valid === true && charter.comment === run && snapshot.synced === true &&
    snapshot.onlyLead === true && snapshot.globalDefaultsUnchanged === true);
}

function matches(snapshot, model) {
  const { original, live } = snapshot;
  const route = live.effective;
  return route?.model === model && route.effort === 'high' && route.harness === original.harness &&
    route.provider_id === original.provider_id && route.provider_device_id === original.provider_device_id &&
    (model === opus ? live.group === 'praise-decide' : live.group === null);
}

function reconciled(s) {
  const items = s.items;
  requireProof(s.live.active === false && s.live.queued === 0 && s.unresolved === 0 &&
    Array.isArray(items) && items.length === children.length &&
    children.every(ref => items.some(i => i.ref === ref && i.dispatchKnown === true &&
      i.prVerified === true && i.evidenceChecked === true)) && s.remaining === true);
}

// 宿主以原章程为唯一键持久化状态，compareAndSet 同时核对快照版本和阶段。
// 先占用再请求。回执丢失只允许读取，不从中间态再次发起相同切换。
export function pilot758(host, action) {
  requireProof(typeof host?.read === 'function');
  const read = () => host.read(root, run);
  const s = structuredClone(read());
  identity(s);
  requireProof(s.caller === s.original.build && s.version != null);
  const { live, record } = s;
  const advance = (from, to, value) => {
    requireProof(host.compareAndSet(root, run, from.version, from.record.phase, {
      ...value, phase: to,
    }) === true);
  };
  if (action === 'inspect') return { phase: record.phase, generation: live.generation };
  if (action === 'enable') {
    eligible(s);
    reconciled(s);
    requireProof(record.phase === 'unused' && matches(s, opus));
    advance(s, 'switching', { before: live.generation, original: s.original });
  } else if (action === 'exit') {
    // 即使撤回、关单或失去资格，仍须能够原路恢复。
    requireProof(['active', 'restore-only'].includes(record.phase) && live.active === false && live.queued === 0 &&
      live.generation === record.after && matches(s, sonnet));
    advance(s, 'restoring', record);
  } else {
    requireProof(action === 'recover' && ['switching', 'restoring'].includes(record.phase));
  }
  if (action !== 'recover') {
    const selection = action === 'enable'
      ? { harness: 'claude-code', provider_id: 'anthropic', provider_device_id: s.original.provider_device_id,
        model: sonnet, effort: 'high' }
      : { model_group: 'praise-decide' };
    const reserved = read();
    identity(reserved);
    requireProof(reserved.record.phase === (action === 'enable' ? 'switching' : 'restoring') &&
      reserved.caller === s.caller && sameOriginal(reserved.original, s.original) &&
      reserved.live.generation === live.generation && reserved.live.active === false &&
      reserved.live.queued === 0 && matches(reserved, action === 'enable' ? opus : sonnet));
    if (action === 'enable') {
      eligible(reserved);
      reconciled(reserved);
    }
    const result = host.setRuntime({ session_id: live.session_id, expected_generation: live.generation, ...selection },
      reserved.version);
    requireProof(result?.ok === true);
  }
  const next = read();
  identity(next);
  const r = next.record;
  const entering = r.phase === 'switching';
  requireProof(r.phase === (action === 'recover' ? record.phase : action === 'enable' ? 'switching' : 'restoring') &&
    next.caller === s.caller && sameOriginal(next.original, s.original) &&
    next.live.generation === (entering ? r.before : r.after) + 1 &&
    next.live.active === false && next.live.queued === 0 &&
    matches(next, entering ? sonnet : opus));
  requireProof(next.live.change?.actor === s.caller && next.live.change?.from ===
    (entering ? r.before : r.after) && next.live.change?.run === run);
  let phase = 'spent';
  if (entering) {
    // 切换期间发生撤销时只许恢复，不给已撤销的许可留下重新生效窗口。
    try { eligible(next); reconciled(next); phase = 'active'; }
    catch { phase = 'restore-only'; }
  }
  advance(next, phase, { ...r, after: next.live.generation });
  return { phase, generation: next.live.generation };
}

export function verifyPilot758(host, context, digest) {
  requireProof(typeof host?.read === 'function' && context?.root === root);
  const s = host.read(root, run);
  eligible(s);
  const { live, record } = s;
  const session = s.original.session;
  requireProof(record.phase === 'active' && record.after === live.generation && matches(s, sonnet) &&
    record.before + 1 === record.after && live.change?.actor === s.original.build &&
    live.change?.from === record.before && live.change?.run === run && s.remaining === true &&
    s.caller === (context.action === 'verifyStart' ? s.original.build : session) &&
    (context.lead === session || context.lead === session.split('::').at(-1)) &&
    digest.runtime_generation === live.generation && digest.current_route.source_kind === 'device' &&
    digest.current_route.provider_device_id === s.original.provider_device_id &&
    digest.current_route.model_group == null && digest.current_route.harness === live.effective.harness);
  if (context.action === 'verifyStart') {
    requireProof(context.build === s.original.build && context.charter.lead_session === session &&
      context.charter.acceptor_session === s.original.build && context.charter.mode === 'lead');
    return;
  }
  const target = s.items.find(item => item.ref === context.item);
  if (context.action === 'session-request') {
    requireProof(target && ['message', 'project', 'repoDir', 'kind', 'title', 'baseRef', 'useWorktree']
      .every(key => Object.hasOwn(target, key) && target[key] === context[key]));
  }
  if (context.action === 'claim') {
    requireProof(target?.session === context.session && typeof context.authorDigest === 'string' &&
      target.authorDigest === context.authorDigest);
  }
  requireProof(['brief', 'session-request', 'claim'].includes(context.action) &&
    children.includes(context.item) && s.items.filter(i => i.ref === context.item).length === 1 &&
    s.items.some(item => item.ref === context.item &&
      item.parent === root && item.allowed === context.action && item.dispatchKnown === true &&
      item.prVerified === true && item.evidenceChecked === true && item.duplicate === false));
  // 对同一派发意图，brief 与 session-request 共用一次占位。结果未知也不释放。
  const intent = context.action === 'claim' ? 'claim' : 'dispatch';
  requireProof(host.reserve(root, run, s.version, context.item, intent, live.generation) === true);
}
