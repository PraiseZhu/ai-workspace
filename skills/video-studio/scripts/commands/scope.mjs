import { computeScope } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '计算片子的批准范围指纹（scope_sha256）';
export const usage = 'vs.mjs scope --film <目录> [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'scope 需要提供 --film <目录>');
  }
  const res = computeScope(flags.film);
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${res.scope_sha256}\n`);
  }
  return EXIT_CODES.OK;
}
