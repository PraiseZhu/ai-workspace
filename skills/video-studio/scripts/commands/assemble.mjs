import { assembleCandidate, assembleFilm, previewSegment } from '../lib/assemble.mjs';
import { EXIT_CODES, VsError, parseCliArgs, expandHome } from '../lib/paths.mjs';
import { storageOptionsFromFlags } from '../lib/storage-preflight.mjs';

export const summary = '按剪辑表拼接 ProRes 422 HQ 母版与 H.264 交付版（只用配乐轨，按契约裁帧）';
export const usage =
  'vs.mjs assemble --film <目录> --candidate <片内计划.json> [--json]\n' +
  'vs.mjs assemble [--film <目录>] [--edl <剪辑表.json>] [--audio <配乐>] [--master <母版.mov>] [--delivery <交付版.mp4>] [--master-only] [--overwrite] [--transitions-dir <目录>] [--thresholds <配置>] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]\n' +
  'vs.mjs assemble --film <目录> --board <分镜目录> --segment <段号> [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]';

const VALUE_FLAGS = ['candidate', 'film', 'edl', 'audio', 'master', 'delivery', 'transitions-dir', 'thresholds', 'board', 'segment', 'storage-policy', 'est-gb', 'est-bytes', 'min-free-gb', 'min-free-bytes'];

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'master-only', 'overwrite'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  for (const name of VALUE_FLAGS) {
    if (!Object.prototype.hasOwnProperty.call(flags, name)) continue;
    const raw = flags[name];
    const items = Array.isArray(raw) ? raw : [raw];
    if (items.length !== 1 || items.some((v) => typeof v !== 'string' || !v.trim())) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_FLAG_VALUE', `参数 --${name} 缺少有效值`);
    }
  }

  const env = ctx.env || process.env;
  const storage = storageOptionsFromFlags(flags, env);
  if (flags.candidate) {
    const allowed = ['candidate', 'film', 'json', 'storage-policy', 'est-gb', 'est-bytes', 'min-free-gb', 'min-free-bytes'];
    if (!flags.film || Object.keys(flags).some(k => !allowed.includes(k))) throw new VsError(2, 'INVALID_CANDIDATE', usage);
    console.log(JSON.stringify(assembleCandidate(expandHome(flags.film, env), flags.candidate, storage)));
    return EXIT_CODES.OK;
  }
  if (flags.segment || flags.board) {
    if (!flags.film || !flags.board || !flags.segment) throw new VsError(2, 'INVALID_PREVIEW', usage);
    console.log(JSON.stringify(await previewSegment(expandHome(flags.film, env), expandHome(flags.board, env), flags.segment, { storage })));
    return EXIT_CODES.OK;
  }
  const result = assembleFilm({
    filmDir: flags.film,
    edlPath: flags.edl,
    audioTrack: flags.audio,
    masterOut: flags.master,
    deliveryOut: flags.delivery,
    masterOnly: Boolean(flags['master-only']),
    overwrite: Boolean(flags.overwrite),
    transitionsDir: flags['transitions-dir'],
    thresholdsPath: flags.thresholds,
    env,
    storage,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const lines = [
      `ASSEMBLE_OK clips=${result.clips.length} total_frames=${result.total_frames} fps=${result.fps}`,
      `master=${result.master.path} (${result.master.codec}, audio_tracks=${result.master.audio_tracks})`,
    ];
    if (result.delivery) {
      lines.push(`delivery=${result.delivery.path} (${result.delivery.codec}, audio_tracks=${result.delivery.audio_tracks})`);
    }
    if (result.speed_warnings.length > 0) {
      lines.push(`speed_warnings=${result.speed_warnings.length}`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }

  return EXIT_CODES.OK;
}
