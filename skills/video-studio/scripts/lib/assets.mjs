import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { VsError, checkedDirectory, checkedFile } from './paths.mjs';
import { join } from 'node:path';
import { media } from '../../templates/repo/media.mjs';

export { checkedDirectory, checkedFile } from './paths.mjs';

function invalid(message) {
  return new VsError(2, 'INVALID_ASSET', message);
}

async function inventory(root, dir, rows) {
  const base = join(root, dir);
  if (!lstatSync(base).isDirectory()) throw invalid('素材目录无效：' + dir);
  for (const name of readdirSync(base).sort()) {
    const path = dir + '/' + name;
    const file = join(root, path);
    const stat = lstatSync(file);
    if (stat.isDirectory()) {
      if (name === '.previews' || name === 'tmp' || /\/qc\/[^/]+\/v[^/]*\/pack$/.test(path)) continue;
      await inventory(root, path, rows);
      continue;
    }
    if (!stat.isFile()) throw invalid('不支持链接或特殊文件：' + path);
    if (path === 'lab/.gitkeep' || name === '.DS_Store') continue;
    if (!path.startsWith('lab/') && !media.test(name) && !/\/refs\/photos\//i.test(path)) continue;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    rows.push({ name, path, size: stat.size, sha256: hash.digest('hex') });
  }
}

export async function assets(root, action) {
  checkedDirectory(root);
  const file = join(root, 'assets.json');
  const rows = [];
  for (const dir of ['films', 'lab']) await inventory(root, dir, rows);
  if (action === 'record') {
    if (!rows.length && lstatSync(file, { throwIfNoEntry: false })) {
      const saved = JSON.parse(readFileSync(checkedFile(root, 'assets.json'), 'utf8'));
      if (!Array.isArray(saved) || saved.length) throw invalid('空目录不能覆盖已有素材清单');
    }
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, file);
    return { ok: true, count: rows.length };
  }
  if (action !== 'check' || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw invalid('检查需要 assets.json');
  let saved;
  try { saved = JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw invalid('清单无法读取'); }
  if (!Array.isArray(saved) || saved.some(row => typeof row?.path !== 'string')) throw invalid('清单格式错误');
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
