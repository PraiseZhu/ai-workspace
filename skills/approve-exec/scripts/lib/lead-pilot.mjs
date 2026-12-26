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
