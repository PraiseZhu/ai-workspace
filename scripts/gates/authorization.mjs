// 共享实现随 approve-exec 一起分发，独立技能副本不依赖仓库根目录。
export { checkException, exceptionBasis, submitException } from '../../skills/approve-exec/scripts/lib/authorization-execution.mjs';
