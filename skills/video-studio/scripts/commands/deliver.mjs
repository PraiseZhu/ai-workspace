import { readFileSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { checkedFile } from '../lib/assets.mjs';
import { prepare, verifyDelivery } from '../lib/deliver.mjs';
import { parseCliArgs, expandHome, VsError } from '../lib/paths.mjs';

export const summary = '按最近输入设备准备确认卡并核验送达';
export const usage = 'vs.mjs deliver prepare <片子目录> <来源.json> [--json] | vs.mjs deliver verify <送达计划.json> <设备回执.json> [--json]';

export async function run(argv, { env = process.env } = {}) {
  const { positionals, flags } = parseCliArgs(argv, { booleanFlags: ['help', 'json'] });
  if (flags.help) {
    console.log(usage);
    return 0;
  }
  const [action, path, input] = positionals;
  if (positionals.length !== 3 || !['prepare', 'verify'].includes(action) ||
      !path.trim() || !input.trim() || Object.keys(flags).some(key => key !== 'json'))
    throw new VsError(2, 'INVALID_DELIVERY', usage);
  const read = name => {
    const file = expandHome(name, env);
    try { return JSON.parse(readFileSync(checkedFile(dirname(file), basename(file)), 'utf8')); }
    catch { throw new VsError(2, 'INVALID_DELIVERY', '需要可读取的普通 JSON 文件'); }
  };
  const result = action === 'prepare' ? prepare(expandHome(path, env), read(input), env)
    : verifyDelivery(read(path), read(input));
  console.log(JSON.stringify(result));
  return result.ok === false ? 2 : 0;
}
