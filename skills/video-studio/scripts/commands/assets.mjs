import { assets } from '../lib/assets.mjs';
import { parseCliArgs, expandHome, EXIT_CODES } from '../lib/paths.mjs';

export const summary = '登记或核对视频仓本机素材';
export const usage = 'vs.mjs assets record|check --project <视频仓>';
export async function run(argv) {
  const { positionals: [action], flags } = parseCliArgs(argv, { booleanFlags: ['json'] });
  if (!flags.project || !['check', 'record'].includes(action)) throw new Error(usage);
  const result = await assets(expandHome(flags.project), action);
  console.log(JSON.stringify(result));
  return result.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
}
