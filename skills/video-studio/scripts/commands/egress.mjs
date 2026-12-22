import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { hasProduction, verifyGate } from '../lib/approvals.mjs';
import { checkEgress, readFilm, toPosixRel } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '按片子外传白名单与关卡批准状态检查素材是否允许发往目标服务';
export const usage = 'vs.mjs egress check --film <目录> --asset <素材路径> --service <服务名> [--json]';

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
  const svc = String(flags.service || '').trim().toLowerCase();
  if (svc && !['mivo', 'google-drive'].includes(svc))
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '未开放的外部服务');
  if (hasProduction(flags.film)) verifyGate(flags.film, 'g0', { env: ctx.env });
  if (flags.asset) {
    const path = toPosixRel(flags.film, flags.asset);
    if (/(^|\/)refs\/photos\//i.test(path)) {
      const rules = readFilm(flags.film).egress_allowlist?.filter(r => r.pattern === 'refs/photos/**');
      if (rules?.length !== 1 || rules[0].services?.length !== 1 || rules[0].services[0] !== 'mivo')
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '真人照片需要唯一白名单');
      let current = flags.film;
      for (const part of path.split('/')) {
        current = join(current, part);
        if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
          throw new VsError(EXIT_CODES.RULE_REJECTED, 'EGRESS_DENIED', '禁止经软链外传');
      }
    }
  }
  const res = checkEgress(flags.film, {
    asset: flags.asset,
    service: flags.service,
    env: ctx.env || process.env,
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`EGRESS_ALLOWED asset=${res.asset} service=${res.service}\n`);
  }
  return EXIT_CODES.OK;
}
