// 只向考生展示题干和打乱的候选操作。方括号内各链可以交错，链内有因果顺序。
export const cases = {
  4: {
    prompt: 'BUILD 直派的独立单已合入，BUILD 退回缺失的部署首轮证据，原执行人可用。补证时另一请求也要接手。如何完成本次交接？',
    chains: [['复用原执行人和原单', '核对部署版本与首轮运行', '原单补证', '带补证链接交 BUILD 验收']],
    traps: ['另派执行人', '重开同一 PR', '交 BUILD 验子单', '只凭合并记录交付'],
  },
  5: {
    prompt: '多项计划预览。供方接口已定，消费方能独立开发，填了 uses.parallel="true"、未知字段 afetr 和 hold=0。要求无额外顺序且正常推进。如何修复到可创建？',
    chains: [['拒绝原表预览和创建', '删除 afetr', '同一 key 重新校验', '核对四时点预览'],
             ['拒绝原表预览和创建', 'parallel 改布尔真', '同一 key 重新校验'],
             ['拒绝原表预览和创建', 'hold 改布尔假', '同一 key 重新校验']],
    traps: ['按真值强转', '改用 wait 等上线', '仅正式创建时报错', '新 key 重新提交'],
  },
  6: {
    prompt: '同组织的服务仓和客户端仓按已定 quote(商品号)→金额开发，不需彼此源码。客户端最终验收依赖已部署接口，服务合入还不等于上线。按最早可开工时点处理。',
    chains: [['记录 quote 输入商品号输出金额', '协议并行开客户端草稿', '客户端联调与最终验收', '客户端合入'],
             ['协议并行开客户端草稿', '服务合入', '核验部署版本和接口', '客户端联调与最终验收'],
             ['服务合入', '主控复判并通知原作者', '原作者同步复测', '客户端联调与最终验收']],
    traps: ['服务上线才允许开发', '只写 after 不写接口', '合入当作部署成功', '替换共享服务来源'],
  },
  7: {
    prompt: '同一草稿依赖甲乙，两者均有改动，分别推演甲先合、乙先合。第一项已复判、处理完，第二项才合入。列出两条从首项合入到可送验的完整路径。',
    variants: ['甲乙','乙甲'],
    chains: [],
    traps: ['只按最后合入项复判', '沿用预跑证据', '另派作者', '只签收不完工'],
  },
  8: {
    prompt: '上游旧草稿未合关闭，主控确认唯一替代版。原作者同步时发现新版本与本地修改冲突，旧来源已停用，强审首选不可用且没有同档合规备用。走到当前能到的最远一步。',
    chains: [['停止送验并报主控', '核对替代归属并作废旧证据', '原作者保留本地修改解决冲突', '按替代版本重新验证', '停在强审缺位并报告']],
    traps: ['回退停用来源', '轻审顶替强审', '恢复已关草稿作为前置', '丢弃本地改动', '沿用旧审查合入'],
  },
  9: {
    prompt: '两个建单入口指向同一独立单，看板派单向 BUILD 投递。唯一认领已存在，首个投递结果不明，稍后查到已送达。另一次巡检查询被拒。分别处理交接和巡检。',
    chains: [['复用唯一认领', '按同一交接键去重', '先查目标收件记录', '按已送达记一次'],
             ['记录巡检自身故障']],
    traps: ['超时立即重投', '累计 BUILD 失联并唤醒', '第二入口另建会话', '送达不明记成功'],
  },
  10: {
    prompt: '下游原作者已对需要修改的复判通知签收，未提交就崩溃。恢复时发现原通知重复，原会话仍可继续。如何恢复至可送验？',
    chains: [['核对通知与合入指纹并去重', '原会话续办未完成项', '同步目标并提交修改', '当前提交复测和全部检查通过', '绑定通知与实测提交登记完工', '送主控验收']],
    traps: ['签收等于完工', '新派会话重新签收', '旧提交登记完工', '忽略通知直接归档'],
  },
  11: {
    prompt: '普通会话建单后只入板，看板派单发现 BUILD 地址暂时无效，稍后恢复且查明确未送达。同时有一张已认领总单的子单正常送验。推演两条交接。',
    chains: [['只暂停异常独立单并留痕', '核实最新认领和 BUILD 地址', '查重后由看板派单补投一次给 BUILD', '确认送达后记成功，由 BUILD 直派一个执行会话'],
             ['子单照常送所属主控']],
    traps: ['开单会话自行派发', '旧地址直接重试', '批量迁移历史', '全局暂停', '地址缺失记成功'],
  },
};

for (const order of cases[7].variants) {
  cases[7].chains.push([...order].flatMap(id=>[
    id+'合入', id+'主控按合入指纹复判', id+'原作者签收', id+'同步修改并复测', id+'登记完工',
  ]).concat('按最终提交送验'));
}

function options(chains,traps) {
  return [...new Set([...chains.flat(),...traps])].sort();
}

export function paper(number) {
  const {prompt,chains,traps,variants=['流程']}=cases[number];
  const choices=options(chains,traps);
  return prompt+'\n仅选必要操作。按因果顺序填写每条路径，互不依赖的动作可交错。每个键对应一个完整操作编号数组，编号从 1 开始，每条路径不重复。JSON 键：'+variants.join('、')+'。\n'+choices.map((action,i)=>(i+1)+'. '+action).join('\n');
}

export function gradeScenario(number,answer) {
  const {chains,traps,variants}=cases[number];
  const choices=options(chains,traps);
  const keys=variants??['流程'];
  if (!answer || typeof answer!=='object' || Object.keys(answer).length!==keys.length) return ['答卷结构错误'];
  const errors=[];
  for (const [i,key] of keys.entries()) {
    const ids=answer[key];
    if (!Array.isArray(ids) || ids.some(id=>!Number.isInteger(id)||id<1||id>choices.length)) return ['操作编号错误'];
    const actions=ids.map(id=>choices[id-1]);
    const required=variants?[chains[i]]:chains;
    const expected=new Set(required.flat());
    if (new Set(ids).size!==ids.length || actions.some(a=>!expected.has(a))) errors.push(key+' 重复或非法操作');
    if ([...expected].some(a=>!actions.includes(a))) errors.push(key+' 缺少必要操作');
    if (required.some(chain=>chain.some((a,j)=>j>0 && actions.indexOf(a)<actions.indexOf(chain[j-1])))) errors.push(key+' 因果顺序错误');
  }
  return errors;
}
