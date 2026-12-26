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

// 已定（用户，2026-12-26）。只认首次章程，试点记录只能由 BUILD 追加。
export const pilotRoot = 'PraiseZhu/ai-workspace#758';
export const pilotRun = 8096291129;
export const pilotModel = 'claude-sonnet-5-6';
const opus = 'claude-opus-5-5';
const marker = 'approve-exec:pilot758';
const order = { unused: ['prepare'], prepare: ['activate', 'revoke'], activate: ['revoke'], revoke: ['restored'] };

export function requirePilot(ok) {
  if (!ok) throw new Error('无法核实 #758 试点记录或当前回执，停止并由 BUILD 对账');
}

export function pilotBody(record) {
  return '总控试点 ' + record.phase + ' · 已定（用户，2026-12-26）\n\n<!-- ' +
    marker + ' v1 ' + JSON.stringify(record) + ' -->';
}

export function pilotHistory(comments, binding) {
  let last = null;
  for (const c of comments.filter(c => c.body?.includes(marker)).sort((a,b) => a.id - b.id)) {
    if (c.user?.login !== 'praisebuild[bot]') continue;
    const match = /<!-- approve-exec:pilot758 v1 (\{.*\}) -->/.exec(c.body);
    requirePilot(match && c.id > pilotRun && c.created_at === c.updated_at && Number.isFinite(Date.parse(c.created_at)));
    const r = JSON.parse(match[1]);
    requirePilot(c.body === pilotBody(r) && r.root === pilotRoot && r.run === pilotRun &&
      r.binding === binding && r.model === pilotModel && r.provider === 'anthropic' && r.effort === 'high' &&
      r.until === 'revoke-or-close' && /^[a-f0-9]{32}$/.test(r.nonce) &&
      r.previous === (last?.id ?? pilotRun) && order[last?.phase ?? 'unused']?.includes(r.phase) &&
      Number.isSafeInteger(r.before) && r.before >= 0 &&
      (!last || (r.nonce === last.nonce && r.before === last.before && r.source === last.source)));
    const valid = r.phase === 'prepare' ? r.generation === r.before :
      r.phase === 'activate' ? r.generation === r.before + 1 :
      r.phase === 'revoke' ? r.generation === last.generation :
      (r.generation === r.before + 2 || (last.generation === r.before && r.generation === r.before));
    requirePilot(valid && /^[A-Za-z0-9_-]{43}$/.test(r.source) && /^[A-Za-z0-9_-]{43}$/.test(r.inventory) &&
      (!last || r.inventory === last.inventory));
    last = { ...r, id: c.id };
  }
  return last;
}

export function pilotInventory(raw) {
  const status = JSON.parse(raw);
  requirePilot(status?.ok === true && status.kind === 'parent' && status.root === pilotRoot &&
    Array.isArray(status.items) && status.items.length === assignments.length &&
    status.items.some(i => i.state === 'in_progress'));
  return assignments.map(([number]) => {
    const item = status.items.find(i => i.ref === 'PraiseZhu/ai-workspace#' + number);
    requirePilot(item && (item.state === 'done' || (item.state === 'in_progress' && item.session &&
      Array.isArray(item.prs) && item.prs.length <= 1 &&
      item.prs.every(pr => Number.isSafeInteger(pr.number) && /^[a-f0-9]{40}$/.test(pr.head)))));
    return [item.ref, item.state, item.session, item.prs?.map(pr => [pr.number, pr.head])];
  });
}

export function pilotRuntime(raw, expected, model) {
  const r = JSON.parse(raw);
  const route = r?.effective;
  const group = r?.route_source?.model_group;
  requirePilot(r?.ok === true && [expected, expected.split('::').at(-1)].includes(r.session_id) &&
    r.record_status === 'active' && r.active === false && r.pending === null &&
    Number.isSafeInteger(r.generation) && r.generation >= 0 &&
    route?.harness === 'claude-code' && route.model === model && route.provider_id === 'anthropic' &&
    route.effort === 'high' && route.provider_device_id && r.route_source &&
    (model === opus ? (group?.id ?? group) === 'praise-decide' : group == null));
  return r;
}

export function verifyPilot758(pilot, digest) {
  requirePilot(pilot.root === pilotRoot && typeof pilot.current === 'function');
  const { charter, record, source } = pilot.current(digest.current_route.provider_device_id);
  const lead = charter.lead_session;
  requirePilot(record?.phase === 'activate' && record.source === source &&
    [lead, lead.split('::').at(-1)].includes(pilot.lead) &&
    digest.runtime_generation === record.generation && digest.current_route.source_kind === 'device' &&
    digest.current_route.model_group == null && digest.current_route.harness === 'claude-code');
  if (pilot.action === 'verifyStart') {
    return;
  }
  requirePilot(['brief','claim','session-request'].includes(pilot.action) &&
    assignments.some(([number]) => pilot.item === 'PraiseZhu/ai-workspace#' + number));
}
