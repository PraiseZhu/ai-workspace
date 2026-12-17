import { listG3CoverageFiles, runAccept, writeWaiver } from '../lib/accept.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = 'BUILD 交片终验 10 项（含关卡 3 签名覆盖、批准副本、云端 md5）、免检记录与关卡 3 覆盖清单';
export const usage = [
  'vs.mjs accept --film <目录> [--sessions-closed] [--dry-run] [--json]',
  'vs.mjs accept files --film <目录> [--csv] [--json]',
  'vs.mjs accept waive --film <目录> --shot <镜头号> --attempt <N> --words "<用户原话>" [--json]',
].join('\n');

function print(asJson, data, line) {
  process.stdout.write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `${line}\n`);
}

export async function run(argv, ctx = {}) {
  let sub = 'check';
  let rest = argv;
  if (argv[0] === 'files' || argv[0] === 'waive') {
    [sub, ...rest] = argv;
  } else if (argv[0] && !argv[0].startsWith('-')) {
    throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `accept 不支持子动作：${argv[0]}（支持 files|waive，或直接带 --film 终验）`);
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help', 'sessions-closed', 'dry-run', 'csv'] });
  if (flags.help || argv.length === 0) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'accept 需要提供 --film <目录>');
  }
  const asJson = Boolean(flags.json || ctx.json);
  const env = ctx.env || process.env;

  if (sub === 'files') {
    const files = listG3CoverageFiles(flags.film);
    if (asJson) print(true, { ok: true, files });
    else process.stdout.write(flags.csv ? `${files.join(',')}\n` : `${files.join('\n')}\n`);
    return EXIT_CODES.OK;
  }

  if (sub === 'waive') {
    const res = writeWaiver(flags.film, { shot: flags.shot, attempt: flags.attempt, words: flags.words });
    print(asJson, res, `WAIVER_WRITTEN ${res.waiver_file} items=${res.waiver.items.join(',')}`);
    return EXIT_CODES.OK;
  }

  const res = runAccept(flags.film, {
    env,
    sessionsClosed: Boolean(flags['sessions-closed']),
    write: !flags['dry-run'],
  });
  if (asJson) {
    print(true, res);
  } else {
    const lines = [`${res.code} film=${res.codename}${res.record_file ? ` record=${res.record_file}` : ''}`];
    for (const item of res.items) {
      const mark = item.status === 'pass' ? '通过' : item.status === 'fail' ? '不通过' : '未就绪';
      lines.push(`  ${String(item.id).padStart(2)}. [${mark}] ${item.title}${item.detail ? `：${item.detail}` : ''}`);
    }
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return res.exit_code;
}
