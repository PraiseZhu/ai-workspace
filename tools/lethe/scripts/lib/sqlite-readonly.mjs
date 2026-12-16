// 跨平台只读 node:sqlite 公共打开器：
// 对无非空 -wal 的库使用 file:...?mode=ro&immutable=1 打开，避免在旁生成 -wal / -shm 并在只读目录下也可读取；
// 对存在非空 -wal 的活跃 WAL 库保持普通只读打开以读到最新已提交数据；对未恢复 -journal 或缺失 -shm fail-closed。
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

let cachedNodeDatabaseSync;

export function loadNodeDatabaseSync() {
  if (cachedNodeDatabaseSync !== undefined) return cachedNodeDatabaseSync;
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const type = typeof args[0] === 'string' ? args[0] : warning?.name ?? args[0]?.type;
    const message = typeof warning === 'string' ? warning : warning?.message;
    if (type === 'ExperimentalWarning' && /SQLite/i.test(String(message ?? ''))) return;
    return emit.call(process, warning, ...args);
  };
  try {
    cachedNodeDatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
  } finally {
    process.emitWarning = emit;
  }
  return cachedNodeDatabaseSync;
}

function fail(code, sourcePath) {
  return Object.assign(new Error(code), { code, sourcePath });
}

export function readAuxSqliteStat(file, suffix) {
  try {
    const stat = lstatSync(`${file}${suffix}`);
    if (!stat.isFile() || stat.isSymbolicLink()) throw fail('session-database-invalid', file);
    return stat;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 检查 SQLite 主库及 -wal / -journal / -shm 伴随文件，决定是否以 immutable=1 只读打开。
 * 无非空 -wal 时返回 immutable: true（不创建 -wal/-shm，且只读目录可打开）。
 */
export function inspectReadOnlySqliteMode(file) {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink()) throw fail('session-database-invalid', file);
  const wal = readAuxSqliteStat(file, '-wal');
  const journal = readAuxSqliteStat(file, '-journal');
  if (journal?.size) throw fail('session-database-recovery-required', file);
  const immutable = !wal?.size;
  if (!immutable && !readAuxSqliteStat(file, '-shm')) throw fail('session-wal-index-missing', file);
  return { before, wal, journal, immutable };
}

export function sqliteReadOnlyLocation(file, immutable) {
  return immutable ? `${pathToFileURL(file).href}?mode=ro&immutable=1` : file;
}

export function openReadOnlyNodeSqlite(file, { immutable, timeout = 3000 } = {}) {
  const useImmutable = immutable ?? inspectReadOnlySqliteMode(file).immutable;
  const DatabaseSync = loadNodeDatabaseSync();
  return new DatabaseSync(sqliteReadOnlyLocation(file, useImmutable), { readOnly: true, timeout });
}

export function sqliteFileIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/**
 * 只读读取完成后复核主库及 -wal / -journal 伴随文件是否发生变化。
 * 主库被替换/删除，或 immutable=true 期间主库 / -wal / -journal 出现或变更时，一律 fail-closed 抛出 session-catalog-changed。
 */
export function verifyReadOnlySqliteSnapshot(file, { before, wal, journal, immutable }) {
  let after;
  try {
    after = lstatSync(file);
  } catch {
    throw fail('session-catalog-changed', file);
  }
  if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) {
    throw fail('session-catalog-changed', file);
  }
  if (immutable) {
    const afterWal = readAuxSqliteStat(file, '-wal');
    const afterJournal = readAuxSqliteStat(file, '-journal');
    if (sqliteFileIdentity(before) !== sqliteFileIdentity(after) || afterWal?.size || afterJournal?.size
      || (wal ? !afterWal || sqliteFileIdentity(wal) !== sqliteFileIdentity(afterWal) : afterWal !== null)
      || (journal ? !afterJournal || sqliteFileIdentity(journal) !== sqliteFileIdentity(afterJournal) : afterJournal !== null)) {
      throw fail('session-catalog-changed', file);
    }
  }
}
