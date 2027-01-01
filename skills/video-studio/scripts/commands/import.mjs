import { importAsset } from '../lib/audit.mjs';
import { withOrderLock } from '../lib/orders.mjs';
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
  const params = {
    shot: flags.shot,
    file: flags.file,
    source: flags.source,
    note: flags.note,
    step: flags.step || 'import',
    version: flags.version !== undefined ? Number(flags.version) : 1,
    ...(Object.hasOwn(flags, 'derive') ? { derive: flags.derive } : {}),
  };
  // 派生导入从读账本、复现到追加记录全程持订单锁，期间 import-void、收图更正不能插进来作废父图。
  const res = Object.hasOwn(flags, 'derive')
    ? withOrderLock(flags.film, () => importAsset(flags.film, params))
    : importAsset(flags.film, params);
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `IMPORT_OK shot=${res.record.shot} source=${res.record.source} credits=${res.record.credits} sha256=${res.record.files[0].sha256}\n`,
    );
  }
  return EXIT_CODES.OK;
}
