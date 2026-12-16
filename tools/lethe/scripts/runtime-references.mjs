import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_CONFIG_BYTES = 1024 * 1024;
const inside = (root, path) => {
  const suffix = relative(root, path);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
};
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

function canonicalPath(path) {
  try { return realpathSync(path); } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(canonicalPath(parent), relative(parent, path));
  }
}

function readConfig(file) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size > MAX_CONFIG_BYTES) throw new Error('invalid runtime reference file');
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset > MAX_CONFIG_BYTES || offset !== before.size || identity(before) !== identity(fstatSync(descriptor))
      || identity(before) !== identity(lstatSync(file))) throw new Error('runtime reference file changed');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)));
  } finally { closeSync(descriptor); }
}

export function inspectRuntimeReferences(paths, config) {
  try {
    const entries = config.runtimeReferences === undefined ? [] : config.runtimeReferences;
    if (!Array.isArray(entries)) throw new Error('invalid runtime references');
    const targets = paths.map(path => ({ logical: resolve(path), canonical: canonicalPath(resolve(path)) }));
    let referenced = false;
    for (const entry of entries) {
      if (!entry || typeof entry.file !== 'string' || !isAbsolute(entry.file)
        || !Array.isArray(entry.fields) || !entry.fields.length) throw new Error('invalid runtime reference');
      const document = readConfig(entry.file);
      for (const field of entry.fields) {
        if (typeof field !== 'string' || !field || field.split('.').some(key => !key || ['__proto__', 'constructor', 'prototype'].includes(key))) throw new Error('invalid runtime field');
        let value = document;
        for (const key of field.split('.')) {
          if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new Error('missing runtime field');
          value = value[key];
        }
        if (typeof value !== 'string' || !isAbsolute(value)) throw new Error('invalid runtime path');
        const logical = resolve(value), canonical = canonicalPath(logical);
        if (targets.some(target => inside(target.logical, logical) || inside(logical, target.logical)
          || inside(target.canonical, canonical) || inside(canonical, target.canonical))) referenced = true;
      }
    }
    return { ok: true, referenced, ...(referenced && { reason: '运行配置仍引用该工作树，保留' }) };
  } catch {
    return { ok: false, referenced: false, reason: '运行依赖配置无法核实，保留' };
  }
}
