import { escapeAdd } from '../lib/exam.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '漏检回灌：把用户发现的漏网问题收进考卷、写标准答案，该项标为待重考';
export const usage =
  'vs.mjs escape add --film <目录> --shot <镜头号> --file <图或视频> [--frame <帧号>] [--character <角色>] --defect <缺陷或考卷名> --words "<用户原话>" [--json]\n' +
  '  白闪、回跳、突变（motion|flash|jump|motion_distortion）必须带 --frame <缺陷帧号>';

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
  if (sub !== 'add') {
    throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_SUBCOMMAND', `escape 不支持子动作：${sub}（仅支持 add）`);
  }
  for (const n of ['film', 'shot', 'file', 'defect', 'words']) {
    if (typeof flags[n] !== 'string' || !flags[n].trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FLAG_VALUE', `escape add 需要 --${n}`);
    }
  }
  const res = escapeAdd({
    filmDir: flags.film,
    shotId: flags.shot,
    file: flags.file,
    frame: flags.frame,
    character: typeof flags.character === 'string' ? flags.character : undefined,
    defect: flags.defect,
    words: flags.words,
    env: ctx.env || process.env,
  });
  if (flags.json || ctx.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  else process.stdout.write(`ESCAPE_ADDED suite=${res.suite} item=${res.exam_item} status=${res.status} -> ${res.file}\n`);
  return EXIT_CODES.OK;
}
