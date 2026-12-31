import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { checkStanding, recordStanding, revokeStanding } from '../lib/standing.mjs';

export const summary =
  'check|record|revoke --film <目录> 按片授权核对、依据登记与撤回';

export const usage = [
  '用法：',
  '  vs.mjs standing check --film <目录> --channel <mivo|mj-web> [--shot <镜号>] [--assets <文件…>] [--tasks <次数>] [--request-key <单据键>] [--cast <定角色子目录>] [--json]',
  '  vs.mjs standing record --film <目录> --intent <意图编号> [--at <ISO时间>] [--json]',
  '  vs.mjs standing revoke --film <目录> --by <记录人> --quote <用户原话> [--message <消息号>] [--at <ISO时间>] [--json]',
].join('\n');

function collectAssets(rawRest) {
  const cleaned = [];
  const collected = [];
  for (let i = 0; i < rawRest.length; i += 1) {
    const token = rawRest[i];
    if (token === '--assets' || token === '--asset') {
      let consumed = false;
      while (i + 1 < rawRest.length && !rawRest[i + 1].startsWith('--')) {
        i += 1;
        consumed = true;
        for (const part of rawRest[i].split(',')) {
          if (part.trim()) collected.push(part.trim());
        }
      }
      if (!consumed) {
        throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', `${token} 需要至少一个素材路径`);
      }
      continue;
    }
    if (token.startsWith('--assets=') || token.startsWith('--asset=')) {
      const val = token.slice(token.indexOf('=') + 1);
      const parts = val.split(',').map((p) => p.trim()).filter(Boolean);
      if (!parts.length) {
        throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', `${token.slice(0, token.indexOf('='))} 需要至少一个素材路径`);
      }
      collected.push(...parts);
      continue;
    }
    cleaned.push(token);
  }
  return { cleaned, assets: collected };
}

export function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  if (sub === 'check') {
    const { cleaned, assets } = collectAssets(rest);
    const { flags, positionals } = parseCliArgs(cleaned, { booleanFlags: ['json', 'help'] });
    if (flags.help) {
      process.stdout.write(`${usage}\n`);
      return EXIT_CODES.OK;
    }
    if (!flags.film || typeof flags.film !== 'string' || !flags.film.trim() || positionals.length > 0) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', usage);
    }
    const result = checkStanding(flags.film, {
      channel: flags.channel,
      assets,
      tasks: flags.tasks === undefined ? 1 : flags.tasks,
      requestKey: flags['request-key'] ?? flags['dedupe-key'] ?? null,
      castDir: flags.cast ?? null,
      shot: flags.shot ?? null,
      env: ctx.env || process.env,
    });
    const wantJson = Boolean(flags.json || ctx.json);
    if (wantJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      const rem = result.budget?.remaining === null ? '量产按单记账' : `余量 ${result.budget?.remaining}`;
      process.stdout.write(
        `按片授权核对通过：通道 ${result.channel}，任务数 ${result.tasks}，${rem}，依据意图 ${result.standing.intent_id}\n`,
      );
    } else {
      const detail = result.issues.map((item) => `${item.category}：${item.message}`).join('；');
      process.stdout.write(`按片授权不通过 [${result.category}]：${detail}\n`);
    }
    return result.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
  }

  if (sub === 'record') {
    const { flags, positionals } = parseCliArgs(rest, { booleanFlags: ['json', 'help'] });
    if (flags.help) {
      process.stdout.write(`${usage}\n`);
      return EXIT_CODES.OK;
    }
    if (!flags.film || typeof flags.film !== 'string' || !flags.film.trim() || positionals.length > 0) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', usage);
    }
    const result = recordStanding(flags.film, {
      intent: flags.intent,
      ...(flags.at !== undefined ? { at: flags.at } : {}),
    });
    const wantJson = Boolean(flags.json || ctx.json);
    process.stdout.write(`${JSON.stringify(result, null, wantJson ? 0 : 2)}\n`);
    return EXIT_CODES.OK;
  }

  if (sub === 'revoke') {
    const { flags, positionals } = parseCliArgs(rest, { booleanFlags: ['json', 'help'] });
    if (flags.help) {
      process.stdout.write(`${usage}\n`);
      return EXIT_CODES.OK;
    }
    if (!flags.film || typeof flags.film !== 'string' || !flags.film.trim() || positionals.length > 0) {
      throw new VsError(EXIT_CODES.ERROR, 'BAD_STANDING_ARGS', usage);
    }
    const result = revokeStanding(flags.film, {
      by: flags.by,
      quote: flags.quote,
      ...(flags.message !== undefined ? { message: flags.message } : {}),
      ...(flags.at !== undefined ? { at: flags.at } : {}),
    });
    const wantJson = Boolean(flags.json || ctx.json);
    process.stdout.write(`${JSON.stringify(result, null, wantJson ? 0 : 2)}\n`);
    return EXIT_CODES.OK;
  }

  throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `standing 仅支持 check、record、revoke，收到：${sub}`);
}
