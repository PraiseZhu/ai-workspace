// 仅供旧 productSummary 离线计时。合成仓的固定检查器，不属于新索引。
import { readFileSync } from 'node:fs';
const raw = readFileSync('knowledge.json');
const paths = process.argv.slice(process.argv.indexOf('--for-files') + 1);
const ids = JSON.parse(raw).rules.filter(r => r.status === 'active' &&
  [r.file, ...r.paths].some(p => paths.includes(p))).map(r => r.id);
console.log(JSON.stringify({ ids, bytes: raw.length }));
