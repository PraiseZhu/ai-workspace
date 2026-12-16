// build-dispatch-footer.mjs — BUILD 直派会话统一尾注的唯一真源。
// start.mjs（总 issue lead / direct）、main-red.mjs（修复派单模板）、dispatch.mjs（补界面稿出稿要求）
// 与 charter.mjs（parseBuildStart 剥离尾注）共用此处定义。

export const BUILD_DISPATCH_FOOTER_PREFIX = '发给 BUILD 的消息约束：';

export const BUILD_DISPATCH_FOOTER = `${BUILD_DISPATCH_FOOTER_PREFIX}只向 BUILD 发 4 种消息（[批准执行] 交接验收、[批准执行] 需要用户点名、[批准执行] 改总 issue 范围、[批准执行] 事故或卡住），其余自己拍板；完成、进展、合并结果写在 GitHub，不发给 BUILD。`;

/** 从消息尾部行数组中剥离统一尾注行（用于 charter.mjs parseBuildStart 解析附带修复要求时不误拒尾注）。 */
export function stripBuildDispatchFooterLines(lines) {
  return (Array.isArray(lines) ? lines : []).filter((line) => String(line ?? '').trim() !== BUILD_DISPATCH_FOOTER);
}
