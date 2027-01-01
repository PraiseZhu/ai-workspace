import { importAsset } from '../lib/audit.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '登记手工片段或外部产物（来路记 import，积分记 0；本机派生可附 --derive 由工具空目录复现放行）';
export const usage = 'vs.mjs import --film <目录> --shot <镜头号> --file <文件路径> --source flow|manual [--derive <派生说明.json>] [--note <说明>] [--step <步骤>] [--version <N>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'import 需要提供 --film <目录>');
  }
  const res = importAsset(flags.film, {
    shot: flags.shot,
    file: flags.file,
    source: flags.source,
    note: flags.note,
    step: flags.step || 'import',
    version: flags.version !== undefined ? Number(flags.version) : 1,
    ...(Object.hasOwn(flags, 'derive') ? { derive: flags.derive } : {}),
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `IMPORT_OK shot=${res.record.shot} source=${res.record.source} credits=${res.record.credits} sha256=${res.record.files[0].sha256}\n`,
    );
  }
  return EXIT_CODES.OK;
}
