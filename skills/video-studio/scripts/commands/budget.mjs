import { parseCliArgs, VsError } from '../lib/paths.mjs';
import { preBudget } from '../lib/pre-budget.mjs';

export const summary = 'pre --film <目录> [--json] 核对开拍前出图次数';

export function run([sub, ...args], ctx = {}) {
  const { flags } = parseCliArgs(args, { booleanFlags: ['json'] });
  if (sub !== 'pre' || typeof flags.film !== 'string' || !flags.film.trim()) {
    throw new VsError(1, 'BAD_ARGUMENTS', '用法：vs.mjs budget ' + summary);
  }
  const result = preBudget(flags.film, { env: ctx.env });
  console.log(flags.json || ctx.json ? JSON.stringify(result)
    : `开拍前出图已用 ${result.used} 次，上限 ${result.limit} 次，余量 ${result.remaining} 次`);
  return result.ok ? 0 : 2;
}
