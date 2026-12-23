import { assets } from '../lib/assets.mjs';
import { parseCliArgs, expandHome, EXIT_CODES, VsError } from '../lib/paths.mjs';

export const summary = '登记或核对视频仓本机素材';
export const usage = 'vs.mjs assets record|check --project <视频仓> [--json]';
export async function run(argv) {
  const { positionals, flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    console.log(usage);
    return EXIT_CODES.OK;
  }
  const [action] = positionals;
  if (positionals.length !== 1 || typeof flags.project !== 'string' || !flags.project.trim() || !['check', 'record'].includes(action)) throw new VsError(2, 'INVALID_ASSETS', usage);
  const result = await assets(expandHome(flags.project), action);
  console.log(JSON.stringify(result));
  return result.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
}
