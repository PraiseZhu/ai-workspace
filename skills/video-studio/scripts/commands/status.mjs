import { computeStatus } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '从片子文件现算每个镜头所在阶段（只读不写）';
export const usage = 'vs.mjs status --film <目录> [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'status 需要提供 --film <目录>');
  }
  const res = computeStatus(flags.film);
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const lines = [
      `film=${res.codename} status=${res.status} shots=${res.shot_count} passed=${res.passed_shots} pending_orders=${res.pending_orders}`,
      ...res.shots.map((s) => `  ${s.id} [${s.mode}] ${s.stage} (pending=${s.pending_orders}, qc=${s.latest_qc ?? '-'})`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}
