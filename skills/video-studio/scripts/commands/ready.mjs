import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { checkReadiness, formatReadinessHuman } from '../lib/readiness.mjs';

export const summary = '开拍前全片就绪只读检查：管线前提、验片能力试答与对照题体检、代表性样片清单、签批承接演练';
export const usage = 'vs.mjs ready --film <目录> --gate g0 [--trials <路径>] [--carryover-report <路径>] [--json]';

const ALLOWED_FLAGS = new Set(['film', 'gate', 'trials', 'carryover-report', 'json', 'help']);

export async function run(argv, ctx = {}) {
  const { flags, positionals } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const unknownFlags = Object.keys(flags).filter((k) => !ALLOWED_FLAGS.has(k));
  if (
    unknownFlags.length > 0 ||
    positionals.length > 0 ||
    typeof flags.film !== 'string' ||
    !flags.film.trim() ||
    typeof flags.gate !== 'string' ||
    !flags.gate.trim()
  ) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_ARGUMENTS', `用法：${usage}`);
  }
  if (flags.trials !== undefined && (typeof flags.trials !== 'string' || !flags.trials.trim())) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_ARGUMENTS', `--trials 需要提供单个非空文件路径。用法：${usage}`);
  }
  if (
    flags['carryover-report'] !== undefined &&
    (typeof flags['carryover-report'] !== 'string' || !flags['carryover-report'].trim())
  ) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'BAD_ARGUMENTS',
      `--carryover-report 需要提供单个非空文件路径。用法：${usage}`,
    );
  }
  const result = checkReadiness(flags.film, {
    gate: flags.gate,
    trialsPath: flags.trials,
    carryoverReportPath: flags['carryover-report'],
    env: ctx.env ?? process.env,
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReadinessHuman(result)}\n`);
  }
  return result.exit_code;
}
