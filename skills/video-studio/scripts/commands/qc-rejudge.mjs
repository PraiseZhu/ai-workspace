import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { QC_REJUDGE_HELP, QC_REJUDGE_SUMMARY, rejudgeVisionManifest } from '../lib/qc-rejudge.mjs';

export const summary = QC_REJUDGE_SUMMARY;
export const usage = QC_REJUDGE_HELP;

function need(flags, names) {
  for (const n of names) {
    const v = flags[n];
    if (v === undefined || v === true || (typeof v === 'string' && !v.trim())) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `qc-rejudge 需要 --${n}`);
    }
  }
}

function formatTextOutput(res) {
  if (res.code === 'REJUDGE_INPUT_INVALID') {
    const lines = [`[REJUDGE_INPUT_INVALID] ${res.message}`];
    for (const err of res.errors) {
      lines.push(
        `  - ${err.section}[${err.index}] (${err.id}) [${err.code}] ${err.message}`,
      );
    }
    return lines.join('\n');
  }
  const lines = [
    `QC_REJUDGE mode=readonly total=${res.summary.total} valid=${res.summary.valid} invalid=${res.summary.invalid} rebuilt_choices=${res.summary.rebuilt_choices_count} canary_missed=${res.summary.canary_missed}`,
  ];
  for (const item of res.results) {
    const reasonText = item.valid ? 'ok' : item.reasons.join(',');
    lines.push(
      `  [${item.valid ? 'VALID' : 'INVALID'}] ${item.id} ${item.shot} v${item.attempt} pack=${item.pack_id} reasons=${reasonText} canary=${item.canary}`,
    );
  }
  if (res.counterexamples.length > 0) {
    lines.push(
      `COUNTEREXAMPLES total=${res.counterexample_summary.total} rejected=${res.counterexample_summary.rejected} accepted=${res.counterexample_summary.accepted} all_rejected=${res.counterexample_summary.all_rejected}`,
    );
    for (const ce of res.counterexamples) {
      const tag = ce.rejected && ce.matched_expected ? 'REJECTED' : 'UNEXPECTED';
      lines.push(
        `  [${tag}] ${ce.id}${ce.label ? ` (${ce.label})` : ''} reasons=${ce.reasons.join(',') || 'none'}`,
      );
    }
  }
  return lines.join('\n');
}

export async function run(argv, ctx = {}) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  need(flags, ['film', 'input']);
  const res = rejudgeVisionManifest({
    filmDir: flags.film,
    inputPath: flags.input,
    env: ctx.env || process.env,
  });
  const wantJson = Boolean(flags.json || ctx.json);
  const { exitCode, ...payload } = res;
  if (wantJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (res.ok) {
    process.stdout.write(`${formatTextOutput(res)}\n`);
  } else {
    process.stderr.write(`${formatTextOutput(res)}\n`);
  }
  return exitCode;
}
