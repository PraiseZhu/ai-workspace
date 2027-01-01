import { auditFilm } from '../lib/audit.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '核查镜头目录文件来路，或按 sha256 / 文件路径打印完整来路链';
export const usage = 'vs.mjs audit --film <目录> [--sha <sha256或文件路径>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'audit 需要提供 --film <目录>');
  }
  const res = auditFilm(flags.film, { sha: flags.sha });
  const asJson = Boolean(flags.json || ctx.json);

  if (res.mode === 'trace') {
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`${res.chain_display}\n`);
    }
    return EXIT_CODES.OK;
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.untraced_count === 0) {
    process.stdout.write(`AUDIT_OK traced=${res.traced_count} untraced=0\n`);
  } else {
    const lines = [
      `AUDIT_FAIL traced=${res.traced_count} untraced=${res.untraced_count}`,
      ...res.untraced.map((item) => `  NO_LINEAGE ${item.path} (${item.sha256})`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  if (!asJson) {
    for (const row of res.quarantined) process.stdout.write('  QUARANTINED ' + row.order_id + '\n');
  }
  return res.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
}
