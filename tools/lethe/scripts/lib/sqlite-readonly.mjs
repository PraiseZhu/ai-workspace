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

export const MIN_NODE_SQLITE_MAJOR = 22;

/**
 * 返回用于 `node -e '<expr>'` 的单行探测表达式：
 * 仅当 Node 主版本 >= MIN_NODE_SQLITE_MAJOR 且内置 node:sqlite 提供 DatabaseSync 构造函数时退出 0，否则退出 1。
 */
export function buildNodeSqliteProbeExpr() {
  return `const m = Number(process.versions.node.split(".")[0]); if (!Number.isFinite(m) || m < ${MIN_NODE_SQLITE_MAJOR}) process.exit(1); try { const s = require("node:sqlite"); if (typeof s?.DatabaseSync !== "function") process.exit(1); } catch { process.exit(1); }`;
}

function isAbsoluteWorkspacePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
}

/**
 * 只读提取 Cindy 会话库中登记的工作区绝对路径（projects.path、sessions.working_dir、sessions.worktree_path），
 * 自动兼容缺少 projects 表或部分列的老/新库结构，任何错误均 fail-closed 返回 { ok: false, reason, paths: [] }，永不抛错。
 */
export function readCindyWorkspacePaths(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    return { ok: false, reason: 'invalid-db-path', paths: [] };
  }
  let db;
  try {
    const snapshot = inspectReadOnlySqliteMode(dbPath);
    if (snapshot.before.size === 0) {
      if (snapshot.wal?.size) return { ok: false, reason: 'session-database-unreadable', paths: [] };
      verifyReadOnlySqliteSnapshot(dbPath, snapshot);
      return { ok: true, paths: [] };
    }
    db = openReadOnlyNodeSqlite(dbPath, { immutable: snapshot.immutable, timeout: 3000 });
    const paths = new Set();
    const collect = (raw) => {
      if (!isAbsoluteWorkspacePath(raw)) return;
      paths.add(raw.trim());
    };
    try {
      const projectCols = new Set(db.prepare('PRAGMA table_info(projects);').all().map((c) => c.name));
      if (projectCols.has('path')) {
        for (const row of db.prepare('SELECT path FROM projects WHERE path IS NOT NULL;').all()) {
          collect(row?.path);
        }
      }
      const sessionCols = new Set(db.prepare('PRAGMA table_info(sessions);').all().map((c) => c.name));
      const cols = ['working_dir', 'worktree_path'].filter((c) => sessionCols.has(c));
      if (cols.length > 0) {
        for (const row of db.prepare(`SELECT ${cols.join(', ')} FROM sessions;`).all()) {
          for (const col of cols) collect(row?.[col]);
        }
      }
    } finally {
      try { db.close(); } catch { /* ignore */ }
      db = undefined;
    }
    verifyReadOnlySqliteSnapshot(dbPath, snapshot);
    return { ok: true, paths: [...paths] };
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    const reason = (typeof error?.code === 'string' && error.code)
      ? error.code
      : String(error?.message || error || 'sqlite-readonly-error');
    return { ok: false, reason, paths: [] };
  }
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
