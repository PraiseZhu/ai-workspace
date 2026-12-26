import { recordEgress } from '../lib/egress-log.mjs';
import { checkEgress } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '按片子外传白名单与关卡批准状态检查素材是否允许发往目标服务';
export const usage = 'vs.mjs egress check --film <目录> --asset <素材路径> --service <服务名> [--again <原因>] [--json]';

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (sub !== 'check') {
    throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `egress 仅支持 check，收到：${sub}`);
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'egress check 需要提供 --film <目录>');
  }
  const res = checkEgress(flags.film, {
    asset: flags.asset,
    service: flags.service,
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
