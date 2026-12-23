import { readFileSync } from 'node:fs';
import { prepare, verifyDelivery } from '../lib/deliver.mjs';
export const summary = '按最近输入设备准备确认卡并核验送达';
export const usage = 'deliver prepare <片子目录> <来源.json> | deliver verify <送达计划.json> <设备回执.json>';
const read = path => JSON.parse(readFileSync(path,'utf8'));
export async function run([action, path, input]) {
  if (!['prepare','verify'].includes(action)) throw Error(usage);
  const result = action === 'prepare' ? prepare(path, read(input)) : verifyDelivery(read(path),read(input));
  console.log(JSON.stringify(result));
  return result.ok === false ? 2 : 0;
}
