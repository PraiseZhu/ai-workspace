import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { planRepair } from '../lib/repair.mjs';

export const summary = '按缺陷表和验片报告给出下一步对症修方案（超上限或新缺陷退出码 3）';
export const usage = [
  'vs.mjs repair plan --film <目录> --shot <镜头号> [--defects <文件>] [--report <report.json>] [--json]',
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

  if (sub !== 'plan') {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNKNOWN_SUBCOMMAND',
      `repair 不支持子动作：${sub}（仅支持 plan）`,
    );
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'repair plan 需要提供 --film <目录>');
  }
  if (!flags.shot) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'repair plan 需要提供 --shot <镜头号>');
  }

  const res = planRepair(flags.film, flags.shot, {
    reportPath: flags.report,
    configPath: flags.defects,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.actions.length === 0) {
    process.stdout.write(`REPAIR_NONE shot=${res.shot}\n`);
  } else {
    const lines = [
      `REPAIR_PLAN shot=${res.shot} count=${res.actions.length}`,
      ...res.actions.map(
        (a) =>
          `  [${a.defect_id}] ${a.defect_name} (第 ${a.occurrence} 次 / ${a.step_code}): ${a.fix}`,
      ),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}
