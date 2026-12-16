import { buildShotContract } from '../lib/contract.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';

export const summary = '合成单个镜头的镜头契约并输出 contract_sha256';
export const usage = 'vs.mjs contract --film <目录> --shot <镜头号> [--bible <设定卡.json>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'contract 需要提供 --film <目录>');
  }
  if (!flags.shot) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'contract 需要提供 --shot <镜头号>');
  }
  const contract = buildShotContract(flags.film, flags.shot, {
    biblePath: flags.bible,
    env: ctx.env,
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(contract, null, 2)}\n`);
  } else {
    const lines = [
      `shot=${contract.shot} mode=${contract.mode} frames=${contract.frames} action_by_sec=${contract.action_by_sec}`,
      `contract_sha256=${contract.contract_sha256}`,
      ...contract.items.map((it) => `  [${it.kind}/${it.detector}] ${it.id}: ${it.question}`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}
