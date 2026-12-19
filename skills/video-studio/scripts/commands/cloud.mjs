import { cloudPlan, cloudRecord, recordLocal } from '../lib/cloud.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '关卡 3 批准后的归档：local 记录本机交付包，plan 列交付包与本机 md5，record 比对云端读回 md5 并记账';
export const usage = [
  'vs.mjs cloud local --film <目录> [--json]',
  'vs.mjs cloud plan --film <目录> [--json]',
  'vs.mjs cloud record --film <目录> --file <交付文件> --drive-id <云端文件 id> --md5 <读回 md5> [--size <读回字节数>] [--json]',
].join('\n');

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', `cloud ${sub} 需要提供 --film <目录>`);
  }
  const asJson = Boolean(flags.json || ctx.json);
  const env = ctx.env || process.env;

  if (sub === 'local') {
    const res = recordLocal(flags.film, { env });
    process.stdout.write(asJson ? JSON.stringify(res, null, 2) + '\n' : `LOCAL_RECORDED files=${res.files.length}\n`);
    return EXIT_CODES.OK;
  }

  if (sub === 'plan') {
    const res = cloudPlan(flags.film, { env });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const lines = [`CLOUD_PLAN film=${res.codename} target=${res.target_folder} files=${res.files.length} pending=${res.pending.length}`];
      for (const f of res.files) lines.push(`  ${f.recorded ? '已归档' : '待上传'} ${f.path} size=${f.size} md5=${f.md5}${f.drive_id ? ` drive_id=${f.drive_id}` : ''}`);
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    return EXIT_CODES.OK;
  }

  if (sub === 'record') {
    const res = cloudRecord(
      flags.film,
      { file: flags.file, driveId: flags['drive-id'], md5: flags.md5, size: flags.size },
      { env },
    );
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`CLOUD_RECORDED ${res.record.file} drive_id=${res.record.drive_id} md5=${res.record.md5}\n`);
    }
    return EXIT_CODES.OK;
  }

  throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `cloud 不支持子动作：${sub}（支持 local|plan|record）`);
}
