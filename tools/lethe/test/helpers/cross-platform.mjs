// 跨平台测试夹具工具：用 node:sqlite 代替 sqlite3 CLI，用 process.execPath + .cmd 包装代替 POSIX shell 桩。
import { chmodSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import { resolveCommand } from '../../scripts/lib/spawn-command.mjs';

let cachedDatabaseSync;
export function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  const origEmit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
    if (msg.includes('SQLite is an experimental feature')) return;
    return origEmit.call(process, warning, ...rest);
  };
  try {
    cachedDatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
  } finally {
    process.emitWarning = origEmit;
  }
  return cachedDatabaseSync;
}

export function execSqlite(file, sql) {
  const DatabaseSync = loadDatabaseSync();
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

export function findRealBin(name) {
  if (process.platform === 'win32') return resolveCommand(name, process.env, 'win32') ?? name;
  for (const dir of String(process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch { /* try next */ }
  }
  return name;
}

export function writeNodeShim(dir, name, jsSource, { module = true } = {}) {
  const scriptPath = join(dir, `${name}.shim.${module ? 'mjs' : 'cjs'}`);
  writeFileSync(scriptPath, jsSource);
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`);
  chmodSync(binPath, 0o755);
  return binPath;
}

export function prependPath(dir, basePath = process.env.PATH) {
  return basePath ? `${dir}${delimiter}${basePath}` : dir;
}
