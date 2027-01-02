import { addExamItem, retireExamItem, generateExam, relabelExam, buildExamPack, examStatus, gradeExam, replayCanaryHealth, runProgramExam } from '../lib/exam.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '考卷：程序题开考、看图题出卷与判卷、读可信表 trust.json';
export const usage = [
  'vs.mjs exam add --suite likeness-<系列> --film <目录> --file <片内图片> --has-defect true|false --id <题号> --basis <依据> [--crop x,y,w,h] [--character <角色>] [--note <说明>] [--json]',
  'vs.mjs exam retire --suite likeness-<系列> --item <题号> --reason <原因> --basis <依据文件> [--json]',
  'vs.mjs exam generate --suite typography|props|spatial [--json]',
  'vs.mjs exam relabel --suite <考卷> --item <题号> --reviews <文件> [--json]',
  'vs.mjs exam run --suite grain|motion [--json]',
  'vs.mjs exam pack --role qc --suite hands|likeness-<系列>|typography|props|spatial [--split calibration|holdout] [--film <同系列片子目录>] [--out <空目录>] [--json]',
  '  （likeness-<系列> 必须带 --film：角色设定从片子的设定卡读，和正式验片同一份）',
  'vs.mjs exam grade --suite <考卷> --vision <答卷或包目录> --verifier-model <读回值> --route video-qc|video-qc-b [--pack <包号>] [--json]',
  'vs.mjs exam status --suite <考卷> [--json]',
  'vs.mjs exam canary-replay --film <目录> [--since <ISO>] [--until <ISO>] [--reset] [--json]',
].join('\n');

function need(flags, names, sub) {
  for (const n of names) {
    const v = flags[n];
    if (v === undefined || v === true || (typeof v === 'string' && !v.trim())) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `exam ${sub} 需要 --${n}`);
    }
  }
}

function parseOptionalBooleanFlag(flags, name) {
  if (!(name in flags)) return false;
  const raw = flags[name];
  if (raw === true || raw === false) return raw;
  if (typeof raw === 'string') {
    const lowered = raw.trim().toLowerCase();
    if (lowered === 'true') return true;
    if (lowered === 'false') return false;
  }
  throw new VsError(EXIT_CODES.ERROR, 'INVALID_FLAG_VALUE', `--${name} 只接受 true 或 false`);
}

function singleStringFlag(flags, name, sub, { required = false } = {}) {
  if (!(name in flags)) {
    if (required) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `exam ${sub} 需要 --${name}`);
    }
    return null;
  }
  const v = flags[name];
  if (Array.isArray(v)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_FLAG_VALUE', `exam ${sub} 的 --${name} 不可重复传参`);
  }
  if (typeof v !== 'string' || !v.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `exam ${sub} 需要 --${name}`);
  }
  return v.trim();
}

function emit(ctx, flags, data, line) {
  if (flags.json || ctx.json) process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  else process.stdout.write(`${line}\n`);
}

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags, positionals } = parseCliArgs(rest, { booleanFlags: ['json', 'help', 'reset'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const env = ctx.env || process.env;

  if (sub === 'add') {
    need(flags, ['suite', 'film', 'file', 'id'], sub);
    const res = addExamItem({
      suite: flags.suite, filmDir: flags.film, file: flags.file, id: flags.id,
      hasDefect: flags['has-defect'], basis: flags.basis, crop: flags.crop,
      character: flags.character, note: flags.note, env,
    });
    emit(ctx, flags, res, `EXAM_ADD suite=${res.suite} item=${res.id} -> ${res.file}`);
    return EXIT_CODES.OK;
  }
  if (sub === 'retire') {
    const res = retireExamItem({
      suite: flags.suite,
      item: flags.item,
      reason: flags.reason,
      basis: flags.basis,
      env,
    });
    emit(
      ctx,
      flags,
      res,
      `EXAM_RETIRE suite=${res.suite} item=${res.item} status=${res.status} suite_status=${res.suite_status} basis_sha256=${res.retired.basis_sha256}`,
    );
    return EXIT_CODES.OK;
  }
  if (sub === 'generate' || sub === 'relabel') {
    need(flags, sub === 'generate' ? ['suite'] : ['suite', 'item', 'reviews'], sub);
    const res = sub === 'generate' ? generateExam({ suite: flags.suite, env })
      : relabelExam({ suite: flags.suite, item: flags.item, reviews: flags.reviews, env });
    emit(ctx, flags, res, JSON.stringify(res));
    return EXIT_CODES.OK;
  }
  if (sub === 'run') {
    need(flags, ['suite'], sub);
    const res = runProgramExam({ suite: flags.suite, env });
    emit(ctx, flags, res, `EXAM_RUN suite=${res.suite} status=${res.status} recall=${res.recall} false_positive=${res.false_positive}${res.margin_ratio !== undefined ? ` margin_ratio=${res.margin_ratio}` : ''}${res.events_found !== undefined ? ` events_found=${res.events_found}` : ''}`);
    return EXIT_CODES.OK;
  }
  if (sub === 'pack') {
    need(flags, ['suite'], sub);
    const res = buildExamPack({
      role: flags.role,
      split: flags.split,
      suite: flags.suite,
      out: typeof flags.out === 'string' ? flags.out : undefined,
      filmDir: typeof flags.film === 'string' ? flags.film : undefined,
      env,
    });
    emit(ctx, flags, res, `EXAM_PACK suite=${res.suite} pack_id=${res.pack_id} items=${res.items}${res.character_settings !== undefined ? ` character_settings=${res.character_settings}` : ''} -> ${res.pack_dir}`);
    return EXIT_CODES.OK;
  }
  if (sub === 'grade') {
    need(flags, ['suite', 'vision', 'verifier-model', 'route'], sub);
    const res = gradeExam({
      suite: flags.suite,
      visionPath: flags.vision,
      verifierModel: flags['verifier-model'],
      route: flags.route,
      packId: typeof flags.pack === 'string' ? flags.pack : undefined,
      env,
    });
    emit(ctx, flags, res, `EXAM_GRADE suite=${res.suite} route=${res.route} valid=${res.valid} recall=${res.recall} false_positive=${res.false_positive} route_status=${res.status} suite_status=${res.suite_status}`);
    return res.valid ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
  }
  if (sub === 'status') {
    need(flags, ['suite'], sub);
    const res = examStatus({ suite: flags.suite, env });
    const lines = [`EXAM_STATUS suite=${res.suite} status=${res.status} recall=${res.recall} false_positive=${res.false_positive}`];
    if (res.retired_items?.length) {
      for (const r of res.retired_items) {
        lines.push(`RETIRED item=${r.id} reason=${r.reason} basis=${r.basis} basis_sha256=${r.basis_sha256} at=${r.at}`);
      }
    }
    if (res.canary_health?.paused_items?.length) {
      for (const p of res.canary_health.paused_items) {
        lines.push(`CANARY_PAUSED item=${p.id} status=${p.status} label=${p.status_label} shown=${p.shown} caught=${p.caught} missed=${p.missed} missed_sessions=${p.missed_sessions} at=${p.paused_at || ''}`);
      }
    }
    emit(ctx, flags, res, lines.join('\n'));
    return EXIT_CODES.OK;
  }
  if (sub === 'canary-replay') {
    const allowedFlags = new Set(['film', 'since', 'until', 'reset', 'json', 'help']);
    for (const key of Object.keys(flags)) {
      if (!allowedFlags.has(key)) {
        throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_FLAG', `exam canary-replay 不支持参数：--${key}`);
      }
    }
    if (positionals.length > 0) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'INVALID_FLAG_VALUE',
        `exam canary-replay 不接受多余位置参数：${positionals.join(' ')}（布尔开关请写 --reset 或 --reset=true|false）`,
      );
    }
    const filmDir = singleStringFlag(flags, 'film', sub, { required: true });
    const since = singleStringFlag(flags, 'since', sub, { required: false });
    const until = singleStringFlag(flags, 'until', sub, { required: false });
    const reset = parseOptionalBooleanFlag(flags, 'reset');
    if ('json' in flags) parseOptionalBooleanFlag(flags, 'json');
    const res = replayCanaryHealth({
      filmDir,
      since,
      until,
      reset,
      env,
    });
    const lines = [
      `EXAM_CANARY_REPLAY film=${res.film || ''} scanned=${res.records_scanned} matched=${res.observations_matched} added=${res.observations_added} duplicates=${res.duplicates_skipped} unattributed=${res.unattributed_count}`,
    ];
    for (const [suiteName, suiteSummary] of Object.entries(res.suites || {})) {
      for (const p of suiteSummary?.paused_items || []) {
        lines.push(`CANARY_PAUSED suite=${suiteName} item=${p.id} status=${p.status} label=${p.status_label} shown=${p.shown} caught=${p.caught} missed=${p.missed} missed_sessions=${p.missed_sessions} at=${p.paused_at || ''}`);
      }
    }
    emit(ctx, flags, res, lines.join('\n'));
    return EXIT_CODES.OK;
  }
  throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `exam 不支持子动作：${sub}（add|retire|generate|relabel|run|pack|grade|status|canary-replay）`);
}
