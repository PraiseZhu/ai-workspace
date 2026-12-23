import { leadDecision, assertScopeCovered } from '../lib/approvals.mjs';
import { computeScope } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '计算片子的批准范围指纹（scope_sha256），--check 核对它有没有被有效批准覆盖';
export const usage = 'vs.mjs scope --film <目录> [--check] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'check'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'scope 需要提供 --film <目录>');
  }
  if (flags.decision) {
    const row = leadDecision(flags.film, { decision: flags.decision, actor: flags.actor, basis: flags.basis, env: ctx.env });
    process.stdout.write(JSON.stringify(row) + '\n');
    return EXIT_CODES.OK;
  }
  if (flags.check) {
    // 当前指纹没被有效批准覆盖（规则见 findScopeCoverage）时抛 SCOPE_MISMATCH（exit 2）
    const cov = assertScopeCovered(flags.film, { env: ctx.env || process.env });
    if (flags.json || ctx.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, ...cov }, null, 2)}\n`);
    } else {
      process.stdout.write(`SCOPE_COVERED ${cov.scope_sha256} by=${cov.by.gate}-v${cov.by.version}\n`);
    }
    return EXIT_CODES.OK;
  }
  const res = computeScope(flags.film);
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${res.scope_sha256}\n`);
  }
  return EXIT_CODES.OK;
}
