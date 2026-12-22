import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { media } from '../../templates/repo/media.mjs';

async function inventory(root, dir, rows) {
  const base = join(root, dir);
  if (!lstatSync(base).isDirectory()) throw new Error('素材目录无效：' + dir);
  for (const name of readdirSync(base).sort()) {
    const path = dir + '/' + name;
    const file = join(root, path);
    const stat = lstatSync(file);
    if (stat.isDirectory()) {
      await inventory(root, path, rows);
      continue;
    }
    if (!stat.isFile()) throw new Error('不支持链接或特殊文件：' + path);
    if (path === 'lab/.gitkeep' || name === '.DS_Store') continue;
    if (!path.startsWith('lab/') && !media.test(name) && !path.includes('/refs/photos/')) continue;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    rows.push({ name, path, size: stat.size, sha256: hash.digest('hex') });
  }
}

export async function assets(root, action) {
  const file = join(root, 'assets.json');
  const rows = [];
  for (const dir of ['films', 'lab']) await inventory(root, dir, rows);
  if (action === 'record') {
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, file);
    return { ok: true, count: rows.length };
  }
  if (action !== 'check' || !lstatSync(file).isFile()) throw new Error('检查需要 assets.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(saved)) throw new Error('清单格式错误');
  const actual = new Map(rows.map(row => [row.path, row]));
  const missing = [], changed = [];
  for (const row of saved) {
    const current = actual.get(row.path);
    if (!current) missing.push(row.path);
    else if (['name', 'size', 'sha256'].some(key => current[key] !== row[key])) changed.push(row.path);
    actual.delete(row.path);
  }
  const extra = [...actual.keys()];
  return { ok: !missing.length && !changed.length && !extra.length, missing, changed, extra };
}
