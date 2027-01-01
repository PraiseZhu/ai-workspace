import { recordEgress } from '../lib/egress-log.mjs';
import { addEgressAllowlistRule, checkEgress } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '按片子外传白名单与关卡批准状态检查素材是否允许发往目标服务';
export const usage = 'vs.mjs egress allowlist-add --film <目录> --pattern <文件> --services <服务列表> --reason <原因> [--standing-intent <整片授权编号>] [--requires-gate <关卡>] [--insert-before <规则>] [--request <申请>] [--dry-run] [--json]\nvs.mjs egress check --film <目录> --asset <素材路径> --service <服务名> [--shot <镜号>] [--again <原因>] [--json]';

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!['check', 'allowlist-add'].includes(sub)) {
    throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `egress 仅支持 check、allowlist-add，收到：${sub}`);
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help', 'dry-run'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'egress check 需要提供 --film <目录>');
  }
  if (sub === 'allowlist-add') {
    const result = addEgressAllowlistRule({
      filmDir: flags.film, env: ctx.env || process.env, pattern: flags.pattern, services: flags.services, reason: flags.reason,
      requiresGate: flags['requires-gate'], insertBefore: flags['insert-before'],
      standingIntent: flags['standing-intent'], request: flags.request, dryRun: flags['dry-run'],
    });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return EXIT_CODES.OK;
  }
  const res = checkEgress(flags.film, {
    asset: flags.asset,
    service: flags.service,
    shot: flags.shot ?? null,
    env: ctx.env || process.env,
  });
  await recordEgress(flags.film, res, flags.again);
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`EGRESS_ALLOWED asset=${res.asset} service=${res.service}\n`);
  }
  return EXIT_CODES.OK;
}
