import { readFileSync } from 'node:fs';
import { VIDEO_ROLES, buildFilmDispatchTemplate, recordDispatchReceipt } from '../lib/dispatch.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '派工模板与登记：dispatch <角色> 出 video-* 模板，dispatch record 登记回执进 workers.jsonl';
export const usage = [
  `vs.mjs dispatch <${Object.keys(VIDEO_ROLES).join('|')}|qc-b> --film <目录> [--shot <镜头号> --attempt <N> [--dispatcher <制作会话>] [--pack-id <包号>]] [--digests <回执文件>] [--unavailable <模型列表>] [--prompt <任务正文>] [--message <任务正文>] [--json]`,
  '  旧片 qc 或 qc-b 可加 --qwen 单独改派该席，验片仍按原路由登记。',
  '  make 可加 --plan <片内计划 JSON 文件>，按段输出 templates、blocked、completed、clips。',
  '  qc/qc-b 传 --shot 与 --attempt 时输出固定验片派单正文（含包路径、答卷路径与 prompt_sha256），禁止自定义 --prompt/--message。',
  '  --prompt 与 --message 兼容，任务附在角色职责后。同文只写一次，冲突由原派单方合并后重试。',
  '  输出该角色的派工模板（send_to_session / create_worker 参数），只带 model_group，不带 model、agent、模型电脑和 effort。',
  'vs.mjs dispatch record --film <目录> --role <角色> --receipt <回执 JSON 文件或 JSON 文本> [--dispatcher <制作会话>] [--shot <镜头号> --attempt <N> [--pack-id <包号>]] [--prompt <正文>|--prompt-file <文件>|--prompt-sha256 <指纹>] [--digests <回执文件>] [--json]',
  '  回执的 model_group 不是该角色的 video-* 路由、或 managed_by 为空、或验片员与制作同模型/同运行框架时拒收，退出码 2。',
].join('\n');

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help', 'qwen'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  const env = ctx.env || process.env;
  if (!flags.film || flags.film === true) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'dispatch 需要提供 --film <目录>');
  }

  if (flags.plan !== undefined && sub !== 'make') throw new VsError(2, 'INVALID_PLAN_ROLE', '计划仅供 make');
  if (flags.qwen !== undefined && (flags.qwen !== true || !['qc', 'qc-b'].includes(sub))) throw new VsError(2, 'INVALID_VIDEO_ROUTE', '--qwen 仅供旧片验片');
  if (sub === 'record') {
    const res = recordDispatchReceipt(flags.film, {
      role: flags.role,
      receipt: flags.receipt,
      dispatcher: typeof flags.dispatcher === 'string' ? flags.dispatcher : undefined,
      shot: typeof flags.shot === 'string' ? flags.shot : undefined,
      attempt: flags.attempt !== undefined && flags.attempt !== true ? flags.attempt : undefined,
      packId: typeof flags['pack-id'] === 'string' ? flags['pack-id'] : undefined,
      prompt: typeof flags.prompt === 'string' ? flags.prompt : undefined,
      promptFile: typeof flags['prompt-file'] === 'string' ? flags['prompt-file'] : undefined,
      promptSha256: typeof flags['prompt-sha256'] === 'string' ? flags['prompt-sha256'] : undefined,
      digests: typeof flags.digests === 'string' ? flags.digests : undefined,
      env,
    });
    if (flags.json || ctx.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const r = res.record;
      process.stdout.write(
        `WORKER_RECORDED role=${r.role} model_group=${r.model_group} managed_by=${r.managed_by} id=${r.session_id || r.worker_id}\n`,
      );
    }
    return EXIT_CODES.OK;
  }

  const tpl = buildFilmDispatchTemplate(flags.film, sub, {
    env,
    plan: flags.plan === undefined ? undefined : JSON.parse(readFileSync(flags.plan, 'utf8')),
    digests: flags.digests && JSON.parse(readFileSync(flags.digests, 'utf8')),
    shotId: typeof flags.shot === 'string' ? flags.shot : undefined,
    attempt: flags.attempt !== undefined && flags.attempt !== true ? flags.attempt : undefined,
    packId: typeof flags['pack-id'] === 'string' ? flags['pack-id'] : undefined,
    dispatcher: typeof flags.dispatcher === 'string' ? flags.dispatcher : undefined,
    qwen: flags.qwen,
    unavailable: flags.unavailable?.split(','),
    prompt: typeof flags.prompt === 'string' ? flags.prompt : undefined,
    message: typeof flags.message === 'string' ? flags.message : undefined,
  });
  // 模板就是给会话照抄的参数，始终输出 JSON。
  process.stdout.write(`${JSON.stringify(tpl, null, 2)}\n`);
  return EXIT_CODES.OK;
}
