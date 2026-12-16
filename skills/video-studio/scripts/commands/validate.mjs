import { validateFilm } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '校验片子的 film.json 与 shots.json 字段、时长、模式和外传白名单';
export const usage = 'vs.mjs validate --film <目录> [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'validate 需要提供 --film <目录>');
  }
  const res = validateFilm(flags.film);
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`VALIDATE_OK shots=${res.shot_count} duration=${res.total_duration_sec}s\n`);
  }
  return EXIT_CODES.OK;
}
