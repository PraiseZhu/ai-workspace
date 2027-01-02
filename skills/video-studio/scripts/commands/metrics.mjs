import { computeMetrics } from '../lib/metrics.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '现算片子 5 项核心指标（一次通过率、每镜尝试次数、每秒积分、漏检数、找人次数）';
export const usage = 'vs.mjs metrics --film <目录> [--lib <资料库目录>] [--write] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'write'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'metrics 需要提供 --film <目录>');
  }

  const res = computeMetrics(flags.film, {
    libDir: flags.lib,
    write: Boolean(flags.write),
    env: ctx.env,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const creditsDisplay =
      typeof res.credits_per_sec === 'number'
        ? String(res.credits_per_sec)
        : res.credits_per_sec?.reason || 'UNKNOWN';
    const lines = [
      `METRICS film=${res.codename} shots=${res.shot_count} duration=${res.duration_sec}s`,
      `  first_pass_rate_keyframe=${res.first_pass_rate_keyframe}`,
      `  first_pass_rate_video=${res.first_pass_rate_video}`,
      `  attempts_per_shot=${res.attempts_per_shot}`,
      `  credits_per_sec=${creditsDisplay}`,
      `  escapes=${res.escapes}`,
      ...res.quarantined.map(row => '  QUARANTINED ' + row.order_id),
      `  user_touches=${res.user_touches}`,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}
