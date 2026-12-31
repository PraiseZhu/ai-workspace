import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { checkReadiness, formatReadinessHuman } from '../lib/readiness.mjs';

export const summary = '开拍前全片就绪只读检查：特写角色对照图、所需考卷路由可信度与开拍前出图额度';
export const usage = 'vs.mjs ready --film <目录> --gate g0 [--json]';

export async function run(argv, ctx = {}) {
  const { flags, positionals } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (positionals.length > 0 || typeof flags.film !== 'string' || !flags.film.trim() || typeof flags.gate !== 'string' || !flags.gate.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_ARGUMENTS', `用法：${usage}`);
  }
  const result = checkReadiness(flags.film, {
    gate: flags.gate,
    env: ctx.env ?? process.env,
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReadinessHuman(result)}\n`);
  }
  return result.exit_code;
}
