import { adoptProject } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '把已有项目接管为片子（只新增文件，不改动已有文件）';
export const usage = 'vs.mjs adopt --project <目录> --asset-list <清单.json> [--title <片名>] [--codename <代号>] [--series <系列>] [--aspect 16:9] [--fps 24] [--resolution 1920x1080] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.project) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_PROJECT', 'adopt 需要提供 --project <目录>');
  }
  const res = adoptProject({
    projectDir: flags.project,
    assetListPath: flags['asset-list'],
    title: flags.title,
    codename: flags.codename,
    series: flags.series,
    aspect: flags.aspect || '16:9',
    fps: flags.fps !== undefined ? Number(flags.fps) : 24,
    resolution: flags.resolution || '1920x1080',
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`ADOPT_OK ${res.film_dir} shots=${res.shot_count}\n`);
  }
  return EXIT_CODES.OK;
}
