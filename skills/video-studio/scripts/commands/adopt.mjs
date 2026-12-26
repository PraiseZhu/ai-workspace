import { adoptProject } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { storageOptionsFromFlags } from '../lib/storage-preflight.mjs';

export const summary = '把已有项目接管为片子，或将已有 film.json 的旧片迁入新流程（只新增缺失目录和迁入标记，不改动已有文件）';
export const usage = [
  'vs.mjs adopt --project <目录> --asset-list <清单.json> [--title <片名>] [--codename <代号>] [--series <系列>] [--aspect 16:9] [--fps 24] [--resolution 1920x1080] [--warmth-unit ratio|diff] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]',
  'vs.mjs adopt --project <目录> --legacy-migrate [--check] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]',
].join('\n');
// 冷暖口径：拆解清单的 warmth_rb 是 R/B 比值还是 R − B 差值。不写按清单的 warmth_rb_unit 或数值自动判；差值不写进 targets.warmth_rb。

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'legacy-migrate', 'check'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.project) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_PROJECT', 'adopt 需要提供 --project <目录>');
  }
  const legacyMigrate = Boolean(flags['legacy-migrate']);
  const check = Boolean(flags.check);
  const res = adoptProject({
    projectDir: flags.project,
    assetListPath: flags['asset-list'],
    title: flags.title,
    codename: flags.codename,
    series: flags.series,
    aspect: flags.aspect || '16:9',
    fps: flags.fps !== undefined ? Number(flags.fps) : 24,
    resolution: flags.resolution || '1920x1080',
    warmthUnit: typeof flags['warmth-unit'] === 'string' ? flags['warmth-unit'] : undefined,
    legacyMigrate,
    check,
    storage: storageOptionsFromFlags(flags, ctx.env || process.env),
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (legacyMigrate) {
    if (check) {
      const dirsLabel = res.missing_dirs.length ? res.missing_dirs.join(',') : 'none';
      process.stdout.write(
        `LEGACY_MIGRATE_CHECK ${res.film_dir} missing_dirs=${dirsLabel} marker=${res.marker_exists ? 'exists' : 'will_create'} film_sha=${res.film_sha256.slice(0, 12)}\n`,
      );
    } else {
      const dirsLabel = res.created_dirs.length ? res.created_dirs.join(',') : 'none';
      process.stdout.write(
        `LEGACY_MIGRATE_OK ${res.film_dir} created_dirs=${dirsLabel} marker=${res.marker_file} film_sha=${res.film_sha256.slice(0, 12)}\n`,
      );
    }
  } else {
    process.stdout.write(`ADOPT_OK ${res.film_dir} shots=${res.shot_count}${res.warmth_unit ? ` warmth_unit=${res.warmth_unit}` : ''}\n`);
  }
  return EXIT_CODES.OK;
}
