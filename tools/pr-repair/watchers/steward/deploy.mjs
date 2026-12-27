// Read-only comparison of a staged program with the reviewed source.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadProfile } from './bin/profile.mjs';
import { readOrders, readReceipt, assertReceiptResult } from './bin/outbox.mjs';

export function verify(root, expected, file) {
  if (!root || !/^[a-f0-9]{40}$/.test(expected)
    || readFileSync(join(root, 'VERSION'), 'utf8').trim() !== expected) throw new Error('程序版本不符');
  const source = fileURLToPath(new URL('./bin/', import.meta.url));
  const staged = join(root, 'watchers/steward/bin');
  function compare(dir) {
    if (!lstatSync(join(staged, dir)).isDirectory()) throw new Error('运行目录不符');
    for (const entry of readdirSync(join(source, dir), { withFileTypes: true })) {
      const name = join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== '__pycache__') compare(name);
      if (!/\.(mjs|py)$/.test(name)) continue;
      const target = join(staged, name);
      if (!lstatSync(target).isFile() || !readFileSync(target).equals(readFileSync(join(source, name)))) {
        throw new Error('运行文件不符：' + name);
      }
    }
  }
  compare('');
  const profile = loadProfile({ file });
  if (!lstatSync(profile.stateDir).isDirectory()) throw new Error('原状态目录不可用');
  const reviews = Object.entries(profile.policies).filter(([name, policy]) =>
    policy.reviewTiers && !profile.excludeRepos.includes(name));
  if (!reviews.length) throw new Error('没有生效的审查检查策略');
  const pending = [];
  for (const order of readOrders(profile.stateDir)) {
    const receipt = readReceipt(profile.stateDir, order.id);
    if (!receipt) pending.push(order.id);
    else {
      if (receipt.id !== order.id) throw new Error('回执编号不符');
      assertReceiptResult(order, receipt.result);
    }
  }
  return { version: expected, reviewPolicies: reviews.length, pending };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  console.log(JSON.stringify(verify(...process.argv.slice(2))));
}
