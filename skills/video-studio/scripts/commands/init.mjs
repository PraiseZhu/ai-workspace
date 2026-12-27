import { initFilm } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { storageOptionsFromFlags } from '../lib/storage-preflight.mjs';

export const summary = '在视频仓 films 下按 --codename 新建片子，兼容旧单片仓';
export const usage = 'vs.mjs init --project <目录> --title <片名> [--codename <代号>] [--series <系列>] [--duration <秒>] [--aspect 16:9] [--fps 24] [--resolution 1920x1080] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.project) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_PROJECT', 'init 需要提供 --project <目录>');
  }
  const res = initFilm({
    projectDir: flags.project,
    title: flags.title,
    codename: flags.codename,
    series: flags.series,
    durationSec: flags.duration !== undefined ? Number(flags.duration) : 10,
    aspect: flags.aspect || '16:9',
    fps: flags.fps !== undefined ? Number(flags.fps) : 24,
    resolution: flags.resolution || '1920x1080',
    storage: storageOptionsFromFlags(flags, ctx.env || process.env),
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`INIT_OK ${res.film_dir} (${res.film.codename})\n`);
  }
  return EXIT_CODES.OK;
}
