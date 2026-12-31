// @ts-check
// build-dispatch-footer.mjs — BUILD 直派会话统一尾注的唯一真源。
// start.mjs（总 issue lead / direct）、main-red.mjs（修复派单模板）、dispatch.mjs（补界面稿出稿要求）
// 与 charter.mjs（parseBuildStart 剥离尾注）共用此处定义。

// 跨机 Antigravity 可能只收到项目规则。由执行端判断当前引擎，兼容派发后的路由切换。
export const AGY_RULE_HINT = '仅限 Antigravity：开工前先读这台电脑上的 ~/AI-Agent/Claude/capabilities/source/global-rules/antigravity-AGENTS.md，照里面的规则做；上下文里已经有这份规则就不用再读。';

export const BUILD_DISPATCH_FOOTER_PREFIX = '发给 BUILD 的消息约束：';

const legacyFooter = `${BUILD_DISPATCH_FOOTER_PREFIX}只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。`;

const previousFooter = legacyFooter + '发送前过 to-build.mjs 本机 30 分钟去重，direct 禁发改总 issue 范围，退出码 2 不发送。';
const splitFooter = previousFooter + '直派遇到新增独立交付时，用「事故或卡住」报告「需要拆分」，不要自行开第二个 PR。';
const decideFooter = splitFooter +
  '按章程、决策表和已有先例能定的事自己定并写进 issue，不发给 BUILD（例如换电脑重开会话、选测试账号或样本位置、照已定先例放行、作者被切换模型后新建与作者不同模型的审查和测试助手）；需要用户点名只用于 admin 合并、跳过门禁、改 CI、用户本人操作、用户看画面。';
export const BUILD_DISPATCH_FOOTER = decideFooter +
  '不许用单子里没有的停止条件停下；要用户本人操作前先确认用户账号真能做。';

/** 从消息尾部行数组中剥离统一尾注行（用于 charter.mjs parseBuildStart 解析附带修复要求时不误拒尾注）。 */
export function stripBuildDispatchFooterLines(lines) {
  // 只解析当前版与历史上已在途的完整尾注，不接受任意后缀。
  const retired = splitFooter + '独立单例外：交接、点名和事故一律发给生成器返回的独立单' +
    '主控，由主控验收。';
  const hints = [AGY_RULE_HINT, BUILD_DISPATCH_FOOTER, decideFooter, retired, splitFooter, previousFooter, legacyFooter];
  return (Array.isArray(lines) ? lines : []).filter(line => !hints.includes(String(line ?? '').trim()));
}
