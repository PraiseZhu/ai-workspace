import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createIndex, query, summary } from './lib/knowledge-index.mjs';

try {
  const string = { type: 'string' };
  const { values } = parseArgs({ options: { json: { type: 'boolean' }, offset: string, limit: string, keys: string, version: string } });
  const { grant, task } = JSON.parse(readFileSync(0, 'utf8'));
  const index = createIndex(process.cwd()).read(grant, task);
  const page = query(index, { keys: values.keys?.split(','), version: values.version,
    offset: Number(values.offset ?? 0), limit: Number(values.limit ?? 64) });
  console.log(values.json || values.keys || values.offset || values.limit ? JSON.stringify(page) : summary(index));
} catch {
  console.error('知识索引不可用，请复核来源、版本和权限');
  process.exitCode = 1;
}
