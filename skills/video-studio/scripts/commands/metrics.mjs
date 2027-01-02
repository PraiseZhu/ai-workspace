import { computeMetrics } from '../lib/metrics.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '现算片子 5 项核心指标及整改基线指标（每天通过片长、首次无效率、验片会话数、程序提示挂起、错单误登记、导入事件）';
export const usage =
  'vs.mjs metrics --film <目录> [--lib <资料库目录>] [--since <ISO>] [--until <ISO>] [--events <事件文件>] [--write] [--json]';

function readOptionalStringFlag(flags, name) {
  if (!Object.hasOwn(flags, name) || flags[name] === undefined) return undefined;
  if (typeof flags[name] !== 'string' || !flags[name].trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `--${name} 需要提供参数值`);
  }
  return flags[name].trim();
}

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'write'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film || typeof flags.film !== 'string') {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'metrics 需要提供 --film <目录>');
  }

  const since = readOptionalStringFlag(flags, 'since');
  const until = readOptionalStringFlag(flags, 'until');
  const eventsPath = readOptionalStringFlag(flags, 'events');

  const res = computeMetrics(flags.film, {
    libDir: flags.lib,
    write: Boolean(flags.write),
    env: ctx.env,
    since,
    until,
    eventsPath,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const creditsDisplay =
      typeof res.credits_per_sec === 'number'
        ? String(res.credits_per_sec)
        : res.credits_per_sec?.reason || 'UNKNOWN';
    const invalidDisplay =
      res.qc_first_invalid_rate === null
        ? 'N/A'
        : `${(res.qc_first_invalid_rate * 100).toFixed(2)}%`;
    const imgMed = res.qc_sessions_per_image?.median ?? 'N/A';
    const imgMax = res.qc_sessions_per_image?.max ?? 0;
    const shotMed = res.qc_sessions_per_shot?.median ?? 'N/A';
    const shotMax = res.qc_sessions_per_shot?.max ?? 0;
    const pp = res.program_prompt_pending;
    const oe = res.order_errors;
    const ev = res.baseline?.events;
    const lines = [
      `METRICS film=${res.codename} shots=${res.shot_count} duration=${res.duration_sec}s`,
      `  first_pass_rate_keyframe=${res.first_pass_rate_keyframe}`,
      `  first_pass_rate_video=${res.first_pass_rate_video}`,
      `  attempts_per_shot=${res.attempts_per_shot}`,
      `  credits_per_sec=${creditsDisplay}`,
      `  escapes=${res.escapes}`,
      ...res.quarantined.map((row) => '  QUARANTINED ' + row.order_id),
      `  user_touches=${res.user_touches}`,
      `  passed_sec_per_day=${res.passed_sec_per_day}`,
      `  qc_first_invalid_rate=${invalidDisplay}`,
      `  qc_sessions_per_image=median:${imgMed},max:${imgMax}`,
      `  qc_sessions_per_shot=median:${shotMed},max:${shotMax}`,
      `  program_prompt_pending=${pp.pending_count} (over_24h=${pp.over_24h_count}, max=${pp.max_hours}h)`,
      `  order_errors=${oe.total} (import_void=${oe.import_void}, collect_correction=${oe.collect_correction}, unknown_acceptance=${oe.unknown_acceptance}, quarantined=${oe.quarantined}, failed=${oe.failed})`,
    ];
    if (ev?.provided) {
      lines.push(
        `  events turns=${ev.turns} wakes=${ev.wakes} user_nudges=${ev.user_nudges} lead_interventions=${ev.lead_interventions}`,
        `  turns_per_passed_sec=${ev.turns_per_passed_sec ?? 'N/A'} wakes_per_passed_sec=${ev.wakes_per_passed_sec ?? 'N/A'}` +
          ` user_nudges_per_passed_sec=${ev.user_nudges_per_passed_sec ?? 'N/A'} lead_interventions_per_passed_sec=${ev.lead_interventions_per_passed_sec ?? 'N/A'}`,
      );
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}
