import { assembleFilm } from '../lib/assemble.mjs';
import { EXIT_CODES, parseCliArgs } from '../lib/paths.mjs';

export const summary = '按剪辑表拼接 ProRes 422 HQ 母版与 H.264 交付版（只用配乐轨，按契约裁帧）';
export const usage =
  'vs.mjs assemble [--film <目录>] [--edl <剪辑表.json>] [--audio <配乐>] [--master <母版.mov>] [--delivery <交付版.mp4>] [--master-only] [--transitions-dir <目录>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'master-only'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  const result = assembleFilm({
    filmDir: flags.film,
    edlPath: flags.edl,
    audioTrack: flags.audio,
    masterOut: flags.master,
    deliveryOut: flags.delivery,
    masterOnly: Boolean(flags['master-only']),
    transitionsDir: flags['transitions-dir'],
    thresholdsPath: flags.thresholds,
    env: ctx.env,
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
