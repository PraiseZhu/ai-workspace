import { voidImport } from '../lib/audit.mjs';
import { withOrderLock } from '../lib/orders.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '作废误登记的导入，只追加记录';
export const usage = 'vs.mjs import-void --film <目录> --shot <镜头号> --sha256 <文件摘要> --reason <原因> [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(usage + '\n');
    return EXIT_CODES.OK;
  }
  if (!flags.film) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', usage);
  const result = withOrderLock(flags.film, () => voidImport(flags.film, flags));
  const label = result.already_voided ? '已作废过' : '已作废';
  process.stdout.write((flags.json || ctx.json ? JSON.stringify(result) : label + ' import 第 ' + result.record.import_line + ' 行') + '\n');
  return EXIT_CODES.OK;
}
