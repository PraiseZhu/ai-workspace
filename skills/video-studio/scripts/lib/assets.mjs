import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, createReadStream, lstatSync, realpathSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { VsError } from './paths.mjs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { media } from '../../templates/repo/media.mjs';

function invalid(message) {
  return new VsError(2, 'INVALID_ASSET', message);
}

// 逐层检查，避免中间目录或悬空链接把读写引向目录外。
export function checkedDirectory(dir, create = false) {
  if (typeof dir !== 'string' || !dir.trim()) throw invalid('需要真实目录');
  const path = resolve(dir);
  // 仅接受 macOS 指向固定系统位置的目录别名，子目录仍逐层检查。
  if (process.platform === 'darwin' && ['/var', '/tmp'].includes(path) &&
      realpathSync(path) === '/private' + path) return checkedDirectory('/private' + path);
  const parent = dirname(path);
  if (parent !== path) checkedDirectory(parent, create);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) mkdirSync(path, { mode: 0o700 });
  else if (!stat?.isDirectory()) throw invalid('目录不存在或为链接');
  return path;
}

export function checkedFile(root, name, { optional = false } = {}) {
  if (typeof name !== 'string' || !name.trim() || isAbsolute(name) ||
      name.includes('\\') || name.includes(':') || name.split('/').includes('..'))
    throw invalid('需要目录内的相对路径');
  const path = join(checkedDirectory(root), name);
  checkedDirectory(dirname(path));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return path;
  if (!stat?.isFile() || stat.nlink !== 1) throw invalid('文件不存在、为链接或类型错误');
  return path;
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
