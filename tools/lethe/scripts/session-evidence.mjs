import {
  closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { GIT_ENV } from './repo-worktrees.mjs';
import { parsePorcelainWorktrees } from './repo-worktrees-core.mjs';
import { readArchiveActivity, readScheduleBindings } from './archive-gate.mjs';
import { inspectReadOnlySqliteMode, openReadOnlyNodeSqlite, sqliteReadOnlyLocation, verifyReadOnlySqliteSnapshot } from './lib/sqlite-readonly.mjs';

const terminalStatuses = new Set(['archived', 'deleted']);
const managedNames = new Set(['.cindy-worktrees', '.xdt-worktrees']);
const databaseName = /^(?:cindy|xdt)(?:-[^.]+)?\.db$/;
const leaseName = /^\d+-[a-f0-9]{64}\.json$/;
// Audited installed bootstraps, rather than an unverified source checkout.
// 0.1.110 (2026-10-16): v0.1.96-beta...v0.1.110-beta keeps the lease v1 {path}, recycle journal
// locator, resource lock, worktrees.json, sessions columns read here and pi run config v1 {cwd, tasks[].cwd}.
const supportedBundles = new Set([
  'a59d3055d148c1b814dd52163e110a571311463fe285b4c75ea6d6548cd8c953', // 0.1.96
  'af18f280b620d13dd98ada7b46961b07fd34832d7e6bf32cf920c380f307be16', // 0.1.110
  // 0.1.115 (2026-10-23): 协议同 0.1.110 代数——sessions 列（source/worktree_path/
  // remote_host_id/working_dir/status/parent_session_id/extra_dirs/writable_dirs）齐全，
  // worktrees.json、shared-worktree-recycle-journals、worktree-runtime-leases 仍在原位；
  // 只是版本号变了导致 bootstrap 哈希变。缺这一项会让所有对象永久 blocked。
  '53dcaf2f709a63b1c65b1bb7866911174a8548a6ba2f8b05629047304262d6e1', // 0.1.115
  // 0.1.117 (2026-10-26): 同 0.1.115 代数——sessions 仍带 source/worktree_path/remote_host_id/
  // status/updated_at，worktrees.json、shared-worktree-recycle-journals、worktree-runtime-leases 原位，
  // 仅版本号变更导致 bootstrap 哈希变。不加这条会让 merged-cleanup 每对象都判「读不到任务状态」。
  '3138e0f2de7b8a722fb9e0c3a825546f4b652ec52de8197e4f56fe01073805dc', // 0.1.117
  // 0.1.118 (2026-10-27): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  '28d726d78b2ec1520618921cdf0c88132c3843c83afe29bd1a54256f6d447c20', // 0.1.118
  // 0.1.119 (2026-10-28): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  'bd422849be66ac63f361deae36b0178e1af980e133abb3cfd0554a49dc62fb06', // 0.1.119
  // 0.1.120 (2026-10-29): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  'fd59e869d676d181d98cb911210e536379d8f2756e2638af0166d71285b7d0c6', // 0.1.120
  // 0.1.121 (2026-10-30): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  '1e9fae4d1dd5e54793551e5de8f37b7afdb3649e4b4b0cfd0f0b67362a123f9d', // 0.1.121
  // 0.1.122 (2026-11-03): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  'a535f971aadc9f92ecd65023b95cc45692b7f9e45e47803ededade7b816ce218', // 0.1.122
  // 0.1.126 (2026-11-05): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  'f8cbc56a23fca068e54b1f553b9f24cfe16f0c5c81f66a5d5e74fc451899cb0f', // 0.1.126
  // 0.1.127 (2026-11-06): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  'ef1871e622d11fb3092b60fe939fbed81fce1db846fdadc43c0a865572d0cee1', // 0.1.127
  // 0.1.128 (2026-11-06): 协议同前代——sessions 列齐全，
  // worktrees.json / shared-worktree-recycle-journals / worktree-runtime-leases 均在原位。
  // 由 cindy-hash-sync 自动补入，避免升级后 merged-cleanup 全员判「读不到任务状态」。
  'af45ed1517b5c67f80e0188c36a29315bf2823b5cc70a32919b90235a09065fd', // 0.1.128
  // 0.1.129 (2026-11-09): Mini 上由 cindy-hash-sync 补入，两台合并入库时并进来。
  '6faf81118082f72b38fa079cb9dececdc4a8aa783d47b6f041b1b421e113a0e9', // 0.1.129
]);
// 之后的升级由 cindy-hash-sync 把新哈希写进本机 state/accepted-bundles.json（不入库），
// 程序文件不再随升级改动，两台机器才能一直跑同一份代码。
export function toAcceptedBundles(text) {
  const items = JSON.parse(text);
  if (!Array.isArray(items)) throw new Error('认可名单应为数组');
  return items.map((item) => (typeof item === 'string' ? item : item?.hash)).filter((value) => /^[a-f0-9]{64}$/.test(value ?? ''));
}
try {
  for (const value of toAcceptedBundles(readFileSync(path.join(import.meta.dirname, '..', 'state', 'accepted-bundles.json'), 'utf8'))) supportedBundles.add(value);
} catch (error) {
  if (error.code !== 'ENOENT') process.stderr.write(`本机引导包认可名单读取失败，已忽略：${error.message}\n`);
}
const hostCache = new Map();
const heldLocks = new AsyncLocalStorage();
const verifiedTerminalEvidence = new WeakSet();
const digest = (value) => createHash('sha256').update(value).digest('hex');
const options = (config) => config.sessionEvidence ?? config;
const fail = (reason, sourcePath) => Object.assign(new Error(reason), { code: reason, ...(sourcePath ? { sourcePath } : {}) });
const fileIdentity = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

export function physicalPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw fail('session-path-invalid');
  let cursor = path.resolve(value);
  const suffix = [];
  for (;;) {
    try {
      const result = path.join(realpathSync(cursor), ...suffix);
      return process.platform === 'win32' ? result.toLowerCase() : result;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function managedRoot(value) {
  let cursor = path.resolve(value);
  for (;;) {
    const parent = path.dirname(cursor);
    if (managedNames.has(path.basename(parent))) return cursor;
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function jsonFile(file, maximum = 2 * 1024 * 1024) {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) throw fail('session-metadata-invalid');
  const fd = openSync(file, 'r');
  try {
    if (fileIdentity(fstatSync(fd)) !== fileIdentity(before)) throw fail('session-metadata-changed');
    let value;
    try { value = JSON.parse(readFileSync(fd, 'utf8')); } catch { throw fail('session-metadata-unreadable'); }
    if (fileIdentity(fstatSync(fd)) !== fileIdentity(before)
      || fileIdentity(lstatSync(file)) !== fileIdentity(before)) throw fail('session-metadata-changed');
    return value;
  } finally { closeSync(fd); }
}

function directoryNames(directory, optional = false) {
  let stat;
  try { stat = lstatSync(directory); } catch (error) {
    if (optional && error.code === 'ENOENT') return [];
    throw fail('session-directory-unreadable');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('session-directory-invalid');
  return readdirSync(directory).sort();
}

function unchangedNames(directory, before, filter = () => true, optional = false) {
  if (JSON.stringify(directoryNames(directory, optional).filter(filter)) !== JSON.stringify(before)) {
    throw fail('session-catalog-changed');
  }
}

function defaultAppData() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support');
  if (process.platform === 'win32' && process.env.APPDATA) return process.env.APPDATA;
  if (process.platform === 'linux') return process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  throw fail('session-app-data-unavailable');
}

function discoverRoots(opts) {
  const appData = physicalPath(opts.appDataDir ?? defaultAppData());
  const names = directoryNames(appData).filter((name) => /^(?:Cindy(?:Global|Dev)?|xdt)(?:$|-)/i.test(name));
  const locationRoot = path.join(appData, 'Cindy', 'shared-worktree-recycle-journals');
  const locations = directoryNames(locationRoot, true).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  const locatedRoots = locations.map((name) => {
    const location = jsonFile(path.join(locationRoot, name));
    if (location.version !== 1 || typeof location.root !== 'string' || !path.isAbsolute(location.root)
      || path.basename(location.root) !== 'worktree-recycle' || digest(location.root) !== name.slice(0, -5)) {
      throw fail('session-journal-location-invalid');
    }
    return path.dirname(location.root);
  }).filter((root) => {
    // Cindy never removes a locator when its profile is deleted. A profile that no longer
    // exists holds no database, lease or run record, so it cannot keep a worktree alive.
    try { lstatSync(root); return true; } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw fail('session-directory-unreadable');
    }
  });
  const roots = [...new Set([...names.map((name) => path.join(appData, name)), ...locatedRoots, ...(opts.userDataRoots ?? [])])];
  if (!roots.length) throw fail('session-profile-catalog-missing');
  const identities = new Map(roots.map((root) => { directoryNames(root); return [root, lstatSync(root)]; }));
  return { appData, roots, validate() {
    unchangedNames(appData, names, (name) => /^(?:Cindy(?:Global|Dev)?|xdt)(?:$|-)/i.test(name));
    unchangedNames(locationRoot, locations, (name) => /^[a-f0-9]{64}\.json$/.test(name), true);
    for (const [root, before] of identities) {
      const after = lstatSync(root);
      if (before.dev !== after.dev || before.ino !== after.ino || !after.isDirectory() || after.isSymbolicLink()) {
        throw fail('session-catalog-changed');
      }
    }
  } };
}

function readAsarEntry(fd, header, headerSize, name) {
  let entry = header;
  for (const part of name.split('/').filter(Boolean)) entry = entry?.files?.[part];
  if (!entry || entry.unpacked || entry.link || !Number.isSafeInteger(entry.size)
    || entry.size < 0 || entry.size > 128 * 1024 * 1024 || !/^\d+$/.test(entry.offset ?? '')) {
    throw fail('session-host-bundle-unsupported');
  }
  const buffer = Buffer.alloc(entry.size);
  if (readSync(fd, buffer, 0, buffer.length, 8 + headerSize + Number(entry.offset)) !== buffer.length) {
    throw fail('session-host-bundle-unreadable');
  }
  return buffer;
}

export function inspectHostProtocol(config = {}) {
  try {
    const opts = options(config);
    const bundle = opts.bundlePath ?? '/Applications/Cindy.app/Contents/Resources/app.asar';
    const stat = lstatSync(bundle);
    if (!stat.isFile() || stat.isSymbolicLink()) throw fail('session-host-bundle-invalid');
    const identity = fileIdentity(stat);
    if (hostCache.get(bundle)?.identity === identity) return hostCache.get(bundle).result;
    const fd = openSync(bundle, 'r');
    let result;
    try {
      const size = Buffer.alloc(16);
      if (readSync(fd, size, 0, size.length, 0) !== size.length) throw fail('session-host-bundle-invalid');
      const headerSize = size.readUInt32LE(4);
      const jsonLength = size.readUInt32LE(12);
      if (headerSize < 8 || headerSize > 32 * 1024 * 1024 || jsonLength > headerSize - 8) {
        throw fail('session-host-bundle-invalid');
      }
      const json = Buffer.alloc(jsonLength);
      if (readSync(fd, json, 0, json.length, 16) !== json.length) throw fail('session-host-bundle-unreadable');
      let header;
      try { header = JSON.parse(json.toString('utf8')); } catch { throw fail('session-host-bundle-invalid'); }
      const entries = header.files?.['.vite']?.files?.build?.files ?? {};
      const bootstrap = Object.keys(entries).find((name) => /^bootstrap-electron-.+\.js$/.test(name));
      if (!bootstrap) throw fail('session-host-bundle-unsupported');
      const hash = digest(readAsarEntry(fd, header, headerSize, `.vite/build/${bootstrap}`));
      if (!supportedBundles.has(hash)) throw fail('session-host-bundle-unsupported');
      result = { ok: true, protocol: 'cindy-v1', hash, bundle };
      if (fileIdentity(fstatSync(fd)) !== identity || fileIdentity(lstatSync(bundle)) !== identity) {
        throw fail('session-host-bundle-changed');
      }
    } finally { closeSync(fd); }
    hostCache.set(bundle, { identity, result });
    return result;
  } catch (error) { return { ok: false, reason: error.code ?? 'session-host-bundle-unreadable' }; }
}

function sqlite(file, sql, immutable = false) {
  const location = sqliteReadOnlyLocation(file, immutable);
  const result = spawnSync('sqlite3', ['-readonly', '-json', '-cmd', '.timeout 3000', location, sql], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 32 * 1024 * 1024,
  });
  // sqlite error text may contain data; keep diagnostics to a fixed reason.
  if (result.error || result.status !== 0) {
    const reason = /database (?:is )?locked/i.test(result.stderr ?? '') ? 'session-database-busy'
      : /malformed|not a database/i.test(result.stderr ?? '') ? 'session-database-invalid'
      : result.error?.code === 'ENOENT' ? 'session-sqlite-unavailable' : 'session-database-unreadable';
    throw Object.assign(fail(reason, file), { queryKind: sql.startsWith('PRAGMA') ? 'schema' : 'rows', exitCode: result.status });
  }
  try { return JSON.parse(result.stdout.trim() || '[]'); } catch { throw Object.assign(fail('session-database-response-invalid', file), { queryKind: sql.startsWith('PRAGMA') ? 'schema' : 'rows' }); }
}

function readDatabaseViaNodeSqlite(file, immutable) {
  let handle;
  let inTx = false;
  try {
    handle = openReadOnlyNodeSqlite(file, { immutable, timeout: 3000 });
    handle.exec('BEGIN');
    inTx = true;
    const info = handle.prepare('PRAGMA table_info(sessions);').all();
    const columns = new Set(info.map((column) => column.name));
    if (!['id', 'status', 'working_dir'].every((name) => columns.has(name))) throw fail('session-schema-unsupported');
    const remote = columns.has('remote_host_id');
    if ((columns.has('source') && !columns.has('worktree_path')) || (remote && !columns.has('source'))) {
      throw fail('session-schema-unsupported');
    }
    const field = (name, alias) => `${columns.has(name) ? name : 'NULL'} AS ${alias}`;
    const sql = 'SELECT id, '
      + `${remote ? 'status' : 'NULL'} AS status, `
      + [field('source', 'source'), field('working_dir', 'workingDir'), field('worktree_path', 'worktreePath'),
        field('parent_session_id', 'parentSessionId'), field('remote_host_id', 'remoteHostId'),
        field('extra_dirs', 'extraDirs'), field('writable_dirs', 'writableDirs')].join(', ')
      + ` FROM sessions${remote ? ' WHERE remote_host_id IS NULL' : ''}`;
    const rows = handle.prepare(sql).all().map((row) => ({ ...row }));
    handle.exec('COMMIT');
    inTx = false;
    return rows;
  } catch (error) {
    if (error?.code && String(error.code).startsWith('session-')) throw error;
    const msg = String(error?.message || error);
    const reason = /database (?:is )?locked|busy/i.test(msg) ? 'session-database-busy'
      : /malformed|not a database/i.test(msg) ? 'session-database-invalid'
      : 'session-database-unreadable';
    throw fail(reason, file);
  } finally {
    if (inTx) { try { handle?.exec('ROLLBACK'); } catch { /* ignore */ } }
    try { handle?.close(); } catch { /* ignore */ }
  }
}

function readDatabase(file) {
  const snapshot = inspectReadOnlySqliteMode(file);
  const { before, immutable } = snapshot;
  if (before.size === 0) {
    // Known empty legacy catalogs contain no rows. A WAL or later change invalidates this evidence.
    if (existsSync(`${file}-wal`) && lstatSync(`${file}-wal`).size) throw fail('session-database-unreadable');
    verifyReadOnlySqliteSnapshot(file, snapshot);
    return [];
  }
  let rows;
  try {
    const info = sqlite(file, 'PRAGMA table_info(sessions);', immutable);
    const columns = new Set(info.map((column) => column.name));
    if (!['id', 'status', 'working_dir'].every((name) => columns.has(name))) throw fail('session-schema-unsupported');
    const remote = columns.has('remote_host_id');
    if ((columns.has('source') && !columns.has('worktree_path')) || (remote && !columns.has('source'))) {
      throw fail('session-schema-unsupported');
    }
    const field = (name, alias) => `${columns.has(name) ? name : 'NULL'} AS ${alias}`;
    const sql = 'BEGIN; SELECT id, '
      + `${remote ? 'status' : 'NULL'} AS status, `
      + [field('source', 'source'), field('working_dir', 'workingDir'), field('worktree_path', 'worktreePath'),
        field('parent_session_id', 'parentSessionId'), field('remote_host_id', 'remoteHostId'),
        field('extra_dirs', 'extraDirs'), field('writable_dirs', 'writableDirs')].join(', ')
      + ` FROM sessions${remote ? ' WHERE remote_host_id IS NULL' : ''}; COMMIT;`;
    rows = sqlite(file, sql, immutable);
  } catch (error) {
    if (error?.code === 'session-sqlite-unavailable') {
      rows = readDatabaseViaNodeSqlite(file, immutable);
    } else {
      throw error;
    }
  }
  verifyReadOnlySqliteSnapshot(file, snapshot);
  return rows.map((row) => ({ ...row, database: file }));
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function reusedPid(record, pid) {
  const result = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'comm='], {
    encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
  });
  if (result.error || result.status !== 0) return false;
  const match = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(result.stdout.trim());
  if (!match) return false;
  const executable = match[2].toLowerCase();
  if (/^(cindy|electron|node)(\.exe)?$/.test(path.basename(executable))
    || executable.includes('/cindy.app/') || executable.includes('/electron.app/')) return false;
  const root = typeof record.rootDir === 'string' ? record.rootDir.toLowerCase().split('/resources/')[0] : null;
  if (root && executable.startsWith(`${root}/`)) return false;
  const previous = record.processIdentity?.startedAtMs ?? record.startedAtMs;
  return Number.isFinite(previous) && Date.parse(`${match[1]} UTC`) > previous + 2000;
}

function readRuntimeInstances(root) {
  const registry = path.join(root, '.dev-instances');
  const names = directoryNames(registry, true);
  const pids = new Set();
  for (const name of [...new Set(names.map((value) => value.replace(/\.bak$/, '')))]) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!pidAlive(pid)) continue;
    const file = existsSync(path.join(registry, name)) ? path.join(registry, name) : path.join(registry, `${name}.bak`);
    const record = jsonFile(file);
    if (record.pid !== pid) throw fail('session-runtime-view-unavailable');
    if (record.worktreeLeaseProtocol !== 1) {
      if (reusedPid(record, pid)) continue;
      throw fail('session-runtime-protocol-unsupported');
    }
    pids.add(pid);
  }
  unchangedNames(registry, names, () => true, true);
  if (process.platform !== 'win32') {
    try {
      const target = readlinkSync(path.join(root, 'SingletonLock'));
      const match = /-(\d+)$/.exec(target);
      if (!match) throw fail('session-runtime-view-unavailable');
      const pid = Number(match[1]);
      if (pidAlive(pid) && !pids.has(pid)) {
        const name = `${pid}.json`;
        const file = existsSync(path.join(registry, name)) ? path.join(registry, name) : path.join(registry, `${name}.bak`);
        if (!existsSync(file) || !reusedPid(jsonFile(file), pid)) throw fail('session-runtime-protocol-unsupported');
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function readLeases(directory) {
  const names = directoryNames(directory, true);
  const paths = [];
  for (const name of names) {
    if (!leaseName.test(name)) continue;
    const record = jsonFile(path.join(directory, name));
    if (record.version !== 1 || typeof record.path !== 'string' || !path.isAbsolute(record.path)) {
      throw fail('session-runtime-lease-invalid');
    }
    // A dead main PID does not prove its detached children stopped source I/O.
    paths.push(record.path);
  }
  unchangedNames(directory, names, () => true, true);
  return paths;
}

function readPiPaths(root) {
  const directory = path.join(root, 'pi-agent-home', 'runtime', 'pi-subagent-runs');
  const ancestors = [];
  for (const ancestor of [path.join(root, 'pi-agent-home'), path.join(root, 'pi-agent-home', 'runtime'), directory]) {
    try {
      const before = lstatSync(ancestor);
      if (!before.isDirectory() || before.isSymbolicLink()) throw fail('session-subagent-view-unavailable');
      ancestors.push([ancestor, before]);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      for (const [value, before] of ancestors) {
        if (fileIdentity(lstatSync(value)) !== fileIdentity(before)) throw fail('session-catalog-changed');
      }
      return [];
    }
  }
  const names = directoryNames(directory, true);
  const paths = [];
  for (const name of names) {
    if (/^\.launch-fence(?:-\d{1,10})?\.json(?:\.tmp-\d+-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/.test(name)) {
      const fence = lstatSync(path.join(directory, name));
      if (!fence.isFile() || fence.isSymbolicLink()) throw fail('session-subagent-view-unavailable');
      continue;
    }
    const sessionRoot = path.join(directory, name);
    const runs = directoryNames(sessionRoot);
    for (const run of runs) {
      const runRoot = path.join(sessionRoot, run);
      const entries = directoryNames(runRoot);
      const config = jsonFile(path.join(runRoot, 'config.json'));
      if (config.version !== 1 || !Array.isArray(config.tasks) || !path.isAbsolute(config.cwd ?? '')) {
        throw fail('session-subagent-view-unavailable');
      }
      paths.push(config.cwd);
      for (const task of config.tasks) {
        if (!task || typeof task !== 'object') throw fail('session-subagent-view-unavailable');
        if (task.cwd === undefined) continue;
        if (typeof task.cwd !== 'string' || !path.isAbsolute(task.cwd)) throw fail('session-subagent-view-unavailable');
        paths.push(task.cwd);
      }
      unchangedNames(runRoot, entries);
    }
    unchangedNames(sessionRoot, runs);
  }
  unchangedNames(directory, names, () => true, true);
  for (const [value, before] of ancestors) {
    if (fileIdentity(lstatSync(value)) !== fileIdentity(before)) throw fail('session-catalog-changed');
  }
  return paths;
}

function readView(config) {
  const opts = options(config);
  const catalog = discoverRoots(opts);
  const references = [];
  const livePaths = [];
  const databases = [];
  const stores = [];
  for (const root of catalog.roots) {
    if (directoryNames(path.join(root, 'profiles'), true).length) throw fail('session-profile-layout-unsupported');
    const names = directoryNames(root).filter((name) => databaseName.test(name));
    for (const name of names) {
      const file = path.join(root, name);
      databases.push(file);
      references.push(...readDatabase(file));
    }
    readRuntimeInstances(root);
    livePaths.push(...readLeases(path.join(root, 'worktree-runtime-leases')), ...readPiPaths(root));
    const registry = path.join(root, 'worktrees.json');
    if (existsSync(registry)) {
      const value = jsonFile(registry, 8 * 1024 * 1024);
      if (!value.worktrees || typeof value.worktrees !== 'object' || Array.isArray(value.worktrees)) {
        throw fail('session-worktree-registry-invalid');
      }
      for (const [id, meta] of Object.entries(value.worktrees)) {
        if (!meta || typeof meta.path !== 'string' || !path.isAbsolute(meta.path)) throw fail('session-worktree-registry-invalid');
        stores.push({ id, root, paths: [meta.path, meta.quarantinePath].filter(Boolean) });
      }
    }
    unchangedNames(root, names, (name) => databaseName.test(name));
  }
  livePaths.push(...readLeases(path.join(catalog.appData, 'Cindy', 'shared-worktree-runtime-leases')));
  for (const store of stores) {
    if (!references.some((row) => row.id === store.id && path.dirname(row.database) === store.root)) {
      livePaths.push(...store.paths);
    }
  }
  catalog.validate();
  return { references, livePaths, databases };
}

/** Metadata-only catalog for owner backfill; no messages or credential tables are queried. */
export function readSessionView(config = {}) {
  return readView(config);
}

function gitMetadata(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024,
    env: GIT_ENV,
  });
  return !result.error && result.status === 0 ? result.stdout.trim() : null;
}

function privateMetadata(file, directory) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) throw fail('session-owner-binding-uid-unavailable');
  const parent = lstatSync(directory);
  const stat = lstatSync(file);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700
    || !stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o777) !== 0o600) {
    throw fail('session-owner-binding-permissions-invalid', file);
  }
  const value = jsonFile(file, 8 * 1024 * 1024);
  const validate = () => {
    const currentParent = lstatSync(directory);
    const currentFile = lstatSync(file);
    if (currentParent.dev !== parent.dev || currentParent.ino !== parent.ino
      || currentParent.uid !== uid || currentParent.isSymbolicLink() || (currentParent.mode & 0o777) !== 0o700
      || fileIdentity(currentFile) !== fileIdentity(stat) || currentFile.uid !== uid
      || currentFile.isSymbolicLink() || (currentFile.mode & 0o777) !== 0o600) {
      throw fail('session-owner-binding-changed', file);
    }
  };
  validate();
  return { value, validate };
}

function bindingSchema(value) {
  const object = (value, required, optional = []) => value && typeof value === 'object' && !Array.isArray(value)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
  const text = (value) => typeof value === 'string' && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);
  const absolute = (value) => text(value) && path.isAbsolute(value) && value === path.resolve(value);
  const oid = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
  if (!object(value, ['version', 'bindings']) || value.version !== 1 || !Array.isArray(value.bindings)) {
    throw fail('session-owner-binding-schema-invalid');
  }
  for (const binding of value.bindings) {
    if (!object(binding, ['repoRoot', 'commonDir', 'branch', 'head', 'path', 'directoryIdentity', 'ownerSessionIds', 'evidence', 'verifiedAt', 'authorizationRef'])
      || ![binding.repoRoot, binding.commonDir, binding.path].every(absolute) || !text(binding.branch) || !oid(binding.head)
      || !/^\d+:\d+$/.test(binding.directoryIdentity ?? '') || !text(binding.authorizationRef)
      || !text(binding.verifiedAt) || !Number.isFinite(Date.parse(binding.verifiedAt))
      || !Array.isArray(binding.ownerSessionIds) || !binding.ownerSessionIds.length
      || !binding.ownerSessionIds.every((owner) => object(owner, ['id'], ['database']) && text(owner.id)
        && (owner.database === undefined || absolute(owner.database)))
      || !Array.isArray(binding.evidence) || !binding.evidence.length
      || !binding.evidence.every((record) => object(record, ['sessionId', 'messageId', 'sha256'])
        && text(record.sessionId) && binding.ownerSessionIds.some((owner) => owner.id === record.sessionId)
        && text(record.messageId) && /^[a-f0-9]{64}$/.test(record.sha256 ?? ''))) {
      throw fail('session-owner-binding-schema-invalid');
    }
  }
  return value.bindings;
}

/** Local provenance identifies owners only; their current terminal state is always queried separately. */
export function resolveRecordedOwnership({ repoRoot, branch, head }, config = {}) {
  const empty = { paths: [], ownerSessionIds: [], terminalEvidence: [] };
  if (typeof config.statePath !== 'string' || !path.isAbsolute(config.statePath)) throw fail('session-owner-binding-state-path-invalid');
  if (typeof branch !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head ?? '')) return empty;
  const repo = physicalPath(repoRoot);
  if (gitMetadata(repo, ['check-ref-format', `refs/heads/${branch}`]) === null
    || gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]) !== head) return empty;
  const commonValue = gitMetadata(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonValue) return empty;
  const common = physicalPath(commonValue);
  const directory = path.dirname(config.statePath);
  const file = path.join(directory, 'owner-bindings.json');
  try { lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return empty; throw error; }
  const metadata = privateMetadata(file, directory);
  const bindings = bindingSchema(metadata.value).filter((binding) => physicalPath(binding.repoRoot) === repo
    && physicalPath(binding.commonDir) === common && binding.branch === branch && binding.head === head);
  if (!bindings.length) { metadata.validate(); return empty; }
  const registryValue = gitMetadata(repo, ['worktree', 'list', '--porcelain']);
  if (registryValue === null) throw fail('session-owner-binding-git-unavailable');
  const registry = parsePorcelainWorktrees(registryValue);
  const journalChecks = [];
  let state;
  const movedPath = (binding) => {
    if (!state) {
      try { state = privateMetadata(config.statePath, directory); } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      if (state.value.version !== 2 || !state.value.resources || typeof state.value.resources !== 'object'
        || Array.isArray(state.value.resources)) throw fail('session-owner-binding-journal-invalid');
      journalChecks.push(state.validate);
    }
    const record = state.value.resources[digest(`${common}\0${branch}`)];
    if (!record || record.repo !== repo || record.branch !== branch || record.head !== head
      || !/^[a-f0-9]{64}$/.test(record.generation ?? '') || !Array.isArray(record.moves)) return null;
    const reserved = path.join(repo, '.cindy-worktrees', `.patrol-reserved-${record.generation.slice(0, 20)}-${digest(binding.path).slice(0, 8)}`);
    const matches = record.moves.filter((move) => move?.from === binding.path && move.to === reserved
      && move.identity === binding.directoryIdentity && ['moving', 'reserved', 'removing'].includes(move.phase));
    return matches.length === 1 ? reserved : null;
  };
  const paths = new Set();
  const owners = new Map();
  for (const binding of bindings) {
    let actual = binding.path;
    let stat;
    try { stat = lstatSync(actual); } catch (error) {
      if (error.code !== 'ENOENT') throw fail('session-owner-binding-directory-unreadable');
      actual = movedPath(binding);
      if (!actual) continue;
      try { stat = lstatSync(actual); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || `${stat.dev}:${stat.ino}` !== binding.directoryIdentity
      || physicalPath(actual) !== actual
      || !registry.some((entry) => entry.path === actual && entry.head === head && entry.branchRef === `refs/heads/${branch}`)
      || gitMetadata(actual, ['rev-parse', '--verify', 'HEAD^{commit}']) !== head
      || gitMetadata(actual, ['symbolic-ref', '--quiet', 'HEAD']) !== `refs/heads/${branch}`
      || physicalPath(gitMetadata(actual, ['rev-parse', '--path-format=absolute', '--git-common-dir']) ?? '') !== common) continue;
    const after = lstatSync(actual);
    if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== stat.dev || after.ino !== stat.ino) {
      throw fail('session-owner-binding-directory-changed');
    }
    paths.add(binding.path);
    if (actual !== binding.path) paths.add(actual);
    for (const owner of binding.ownerSessionIds) owners.set(`${owner.database ?? ''}\0${owner.id}`, { ...owner });
  }
  metadata.validate();
  for (const validate of journalChecks) validate();
  if (gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]) !== head
    || physicalPath(gitMetadata(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']) ?? '') !== common) return empty;
  return { paths: [...paths], ownerSessionIds: [...owners.values()], terminalEvidence: [] };
}

/** Exact historical ownership, including a worktree the host already reclaimed. */
export function resolveHistoricalWorktreePaths({ repoRoot, branch, head }, config = {}) {
  const empty = { paths: [], ownerSessionIds: [], terminalEvidence: [] };
  try {
    if (typeof branch !== 'string' || typeof head !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return empty;
    const repo = physicalPath(repoRoot);
    if (gitMetadata(repo, ['check-ref-format', `refs/heads/${branch}`]) === null) return empty;
    if (gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]) !== head) return empty;
    const catalog = discoverRoots(options(config));
    const paths = new Set();
    const owners = new Set();
    const terminalEvidence = [];
    const matchingMeta = (meta) => meta && typeof meta.sessionId === 'string' && meta.sessionId
      && typeof meta.path === 'string' && path.isAbsolute(meta.path) && typeof meta.baseRepo === 'string'
      && path.isAbsolute(meta.baseRepo) && physicalPath(meta.baseRepo) === repo && meta.branch === branch;
    for (const root of catalog.roots) {
      const storeFile = path.join(root, 'worktrees.json');
      if (existsSync(storeFile)) {
        const store = jsonFile(storeFile, 8 * 1024 * 1024);
        if (!store.worktrees || typeof store.worktrees !== 'object' || Array.isArray(store.worktrees)) throw fail('session-worktree-registry-invalid');
        for (const [id, meta] of Object.entries(store.worktrees)) {
          if (!matchingMeta(meta) || id !== meta.sessionId || !existsSync(path.join(meta.path, '.git'))) continue;
          if (gitMetadata(meta.path, ['rev-parse', '--verify', 'HEAD^{commit}']) !== head
            || gitMetadata(meta.path, ['symbolic-ref', '--quiet', 'HEAD']) !== `refs/heads/${branch}`
            || physicalPath(gitMetadata(meta.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']) ?? '')
              !== physicalPath(gitMetadata(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']) ?? '')) continue;
          paths.add(meta.path); owners.add(meta.sessionId);
        }
      }
      const journalRoot = path.join(root, 'worktree-recycle');
      for (const directory of [journalRoot, path.join(journalRoot, 'history')]) {
        const names = directoryNames(directory, true).filter((name) => /^[a-f0-9]{64}(?:-[a-f0-9]{64})?\.json$/.test(name));
        for (const name of names) {
          const file = path.join(directory, name);
          const record = jsonFile(file, 8 * 1024 * 1024);
          const meta = record.meta;
          const snapshot = record.snapshot;
          if (record.version !== 1 || !matchingMeta(meta) || !snapshot || snapshot.head !== head
            || snapshot.headRef !== `refs/heads/${branch}` || typeof record.generation !== 'string'
            || record.generation !== (meta.generation ?? `${meta.sessionId}:${meta.createdAt}`)) continue;
          const id = digest(physicalPath(meta.path));
          if (record.id !== id || name.slice(0, 64) !== id || !/^refs\/cindy\/worktree-recovery\/[a-f0-9]{64}\/[a-f0-9-]{36}$/.test(snapshot.ref ?? '')
            || snapshot.ref.split('/')[3] !== id || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshot.commit ?? '')) continue;
          if (gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `${snapshot.ref}^{commit}`]) !== snapshot.commit
            || gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `${snapshot.commit}^1`]) !== head
            || gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `${snapshot.commit}^{tree}`]) !== snapshot.tree
            || gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `${snapshot.commit}^2^{tree}`]) !== snapshot.indexTree
            || gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `${snapshot.commit}^2^1`]) !== head) continue;
          paths.add(meta.path); owners.add(meta.sessionId);
          // Pool reuse also writes "removed". Only the non-pooled terminal guard qualifies.
          if (record.phase === 'removed' && (meta.ephemeral === undefined || meta.ephemeral === false)
            && Number.isFinite(Date.parse(record.requestedAt))) {
            const evidence = Object.freeze({
              kind: 'cindy-removed-journal', path: meta.path, ownerSessionId: meta.sessionId,
              repoRoot: repo, branch, head, generation: record.generation,
              journalPath: file, snapshotRef: snapshot.ref, snapshotCommit: snapshot.commit,
              guard: 'non-ephemeral-terminal-session-recycle',
            });
            verifiedTerminalEvidence.add(evidence);
            terminalEvidence.push(evidence);
          }
        }
        unchangedNames(directory, names, (name) => /^[a-f0-9]{64}(?:-[a-f0-9]{64})?\.json$/.test(name), true);
      }
    }
    catalog.validate();
    if (gitMetadata(repo, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`]) !== head) return empty;
    return { paths: [...paths], ownerSessionIds: [...owners], terminalEvidence };
  } catch { return empty; }
}

function testSnapshot(targets, config) {
  const snapshot = options(config).testSnapshot;
  if (snapshot === undefined) return null;
  if (process.env.NODE_ENV !== 'test' || config.testMode !== true
    || !targets.every((target) => within(physicalPath(os.tmpdir()), physicalPath(target)))) {
    throw fail('session-test-snapshot-forbidden');
  }
  if (!snapshot || !Array.isArray(snapshot.references) || !Array.isArray(snapshot.livePaths)) {
    throw fail('session-test-snapshot-invalid');
  }
  return snapshot;
}

function rowPaths(row) {
  const paths = [row.workingDir, row.worktreePath].filter((value) => value !== null && value !== undefined);
  for (const field of ['extraDirs', 'writableDirs']) {
    if (row[field] === null || row[field] === undefined) continue;
    let values;
    try { values = typeof row[field] === 'string' ? JSON.parse(row[field]) : row[field]; } catch { throw fail('session-path-list-invalid'); }
    if (!Array.isArray(values)) throw fail('session-path-list-invalid');
    // The host stores its library grant as a typed slot, not a relative path.
    paths.push(...values.map((value) => typeof value === 'string' && value.startsWith('cindy-library:')
      ? value.slice('cindy-library:'.length) : value));
  }
  if (!paths.every((value) => typeof value === 'string' && path.isAbsolute(value))) throw fail('session-path-invalid');
  return paths;
}

export function inspectSessions(targetPaths, config = {}) {
  try {
    if (!Array.isArray(targetPaths) || !targetPaths.length) throw fail('session-target-missing');
    const targets = [...new Set(targetPaths.map(physicalPath))];
    const snapshot = testSnapshot(targets, config);
    const host = snapshot ? { ok: true, protocol: 'test' } : inspectHostProtocol(config);
    if (!host.ok) throw fail(host.reason);
    const view = snapshot ?? readView(config);
    const matches = (value) => targets.some((target) => within(target, physicalPath(value)));
    const owners = options(config).ownerSessionIds ?? config.ownerSessionIds ?? [];
    if (!Array.isArray(owners)) throw fail('session-owner-binding-invalid');
    const ownerMatches = (owner, row) => typeof owner === 'string' ? owner === row.id
      : owner && owner.id === row.id && (!owner.database || physicalPath(owner.database) === physicalPath(row.database));
    const rows = view.references.filter((row) => row.remoteHostId === null || row.remoteHostId === undefined);
    if (!rows.every((row) => typeof row.id === 'string' && row.id.length > 0)) throw fail('session-reference-invalid');
    const references = rows.filter((row) => rowPaths(row).some(matches) || owners.some((owner) => ownerMatches(owner, row)));
    const identities = new Set(references.map((row) => `${row.database ?? ''}\0${row.id}`));
    for (let changed = true; changed;) {
      changed = false;
      for (const row of rows) {
        const key = `${row.database ?? ''}\0${row.id}`;
        if (row.parentSessionId && identities.has(`${row.database ?? ''}\0${row.parentSessionId}`) && !identities.has(key)) {
          references.push(row); identities.add(key); changed = true;
        }
      }
    }
    const livePaths = [...new Set(view.livePaths.filter(matches).map(physicalPath))];
    for (const row of references) {
      if (!terminalStatuses.has(row.status) || !row.source || row.source === 'bot') livePaths.push(...rowPaths(row).map(physicalPath));
    }
    const terminalEvidence = (options(config).terminalEvidence ?? config.terminalEvidence ?? [])
      .filter((evidence) => evidence && verifiedTerminalEvidence.has(evidence) && matches(evidence.path)
        && !rows.some((row) => row.id === evidence.ownerSessionId));
    const missingOwner = owners.some((owner) => !rows.some((row) => ownerMatches(owner, row))
      && !terminalEvidence.some((evidence) => evidence.ownerSessionId === (typeof owner === 'string' ? owner : owner.id)));
    const terminal = !missingOwner && (references.length > 0 || terminalEvidence.length > 0) && livePaths.length === 0
      && references.every((row) => terminalStatuses.has(row.status) && row.source && row.source !== 'bot');
    const atomic = targets.every((target) => managedRoot(target) === target);
    const reason = missingOwner ? 'session-owner-missing' : references.length === 0 && terminalEvidence.length === 0 ? 'session-owner-unknown'
      : livePaths.length ? 'session-still-referenced' : terminal ? 'session-terminal' : 'session-not-terminal';
    return {
      ok: true, reason, terminal, atomic, lockProtocol: host.protocol,
      atomicReason: atomic ? 'cindy-physical-resource-lock' : 'session-lock-unsupported',
      references, terminalEvidence, livePaths: [...new Set(livePaths)], databases: view.databases ?? [],
      observationHash: digest(JSON.stringify({ references, terminalEvidence, livePaths: [...new Set(livePaths)].sort() })),
    };
  } catch (error) {
    return { ok: false, reason: typeof error.code === 'string' ? error.code : 'session-evidence-unavailable',
      terminal: false, atomic: false, references: [], livePaths: [], ...(error.sourcePath ? { sourcePath: error.sourcePath } : {}) };
  }
}

export function resourceLockPath(targetPath, config = {}) {
  const temporary = options(config).lockDirectory;
  if (temporary && (process.env.NODE_ENV !== 'test' || config.testMode !== true
    || !within(physicalPath(os.tmpdir()), physicalPath(temporary)))) throw fail('session-test-lock-forbidden');
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(temporary ?? os.tmpdir(), `cindy-worktree-${uid}-${digest(physicalPath(targetPath))}.lock`);
}

function reclaiming(file) {
  if (existsSync(`${file}.reclaim`)) return true;
  return directoryNames(`${file}.reclaim.d`, true).length > 0;
}

export function withResourceLock(targetPath, task, config = {}) {
  const key = physicalPath(targetPath);
  const inherited = heldLocks.getStore();
  const held = inherited?.get(key);
  if (held?.active) return task();
  const file = resourceLockPath(key, config);
  if (reclaiming(file)) throw fail('session-resource-busy');
  const nonce = randomUUID();
  let fd;
  try { fd = openSync(file, 'wx', 0o600); } catch (error) {
    throw fail(error.code === 'EEXIST' ? 'session-resource-busy' : 'session-resource-unavailable');
  }
  const token = { active: true };
  const release = () => {
    token.active = false;
    const record = jsonFile(file, 4096);
    if (record.nonce !== nonce || record.pid !== process.pid) throw fail('session-resource-lock-changed');
    // The live owner cannot be reclaimed by the host's PID-based advisory tier.
    unlinkSync(file);
  };
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce }));
    closeSync(fd); fd = undefined;
    if (reclaiming(file)) { release(); throw fail('session-resource-busy'); }
    const result = heldLocks.run(new Map([...(inherited ?? []), [key, token]]), task);
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(release);
    release();
    return result;
  } catch (error) {
    if (fd !== undefined) { closeSync(fd); unlinkSync(file); }
    else if (token.active) release();
    throw error;
  }
}

// ── 2026-11-24 全设备扫地僧扩展：跨平台 node:sqlite 只读查询 + Schema 自适应核验 ──

const REQUIRED_SESSION_COLUMNS = ['id', 'status', 'working_dir'];

function openNodeSqliteReadOnly(file, options) {
  const immutable = options?.immutable ?? inspectReadOnlySqliteMode(file).immutable;
  return openReadOnlyNodeSqlite(file, { immutable, timeout: options?.timeout ?? 3000 });
}

function withReadOnlyNodeSqlite(file, fn, { afterInspect } = {}) {
  const snapshot = inspectReadOnlySqliteMode(file);
  if (typeof afterInspect === 'function') afterInspect(file, snapshot);
  const db = openNodeSqliteReadOnly(file, { immutable: snapshot.immutable });
  let result;
  try {
    result = fn(db, snapshot);
  } finally {
    try { db.close(); } catch { /* ignore close error */ }
  }
  verifyReadOnlySqliteSnapshot(file, snapshot);
  return result;
}

function classifyReadOnlySqliteError(error) {
  if (error?.code && String(error.code).startsWith('session-')) return error.code;
  const msg = String(error?.message || error);
  if (/locked|busy/i.test(msg)) return 'session-database-busy';
  if (/malformed|not a database/i.test(msg)) return 'session-database-invalid';
  return 'session-database-unreadable';
}

/**
 * 跨平台只读验证 Cindy 会话库表结构是否与清理器兼容（不依赖 sqlite3 CLI，Windows 同样可用）。
 * 只要必需列齐全且条件列自洽，即返回 schemaCompatible: true；库损坏、带未恢复 journal、缺 -shm、读中变更或列缺失一律 fail-closed。
 */
export async function verifyCindySessionsSchema(file, { afterInspect } = {}) {
  try {
    const snapshot = inspectReadOnlySqliteMode(file);
    if (typeof afterInspect === 'function') afterInspect(file, snapshot);
    if (snapshot.before.size === 0) {
      if (snapshot.wal?.size) return { ok: false, reason: 'session-database-unreadable' };
      verifyReadOnlySqliteSnapshot(file, snapshot);
      return { ok: true, empty: true, columns: [], schemaCompatible: true };
    }
    const db = openNodeSqliteReadOnly(file, { immutable: snapshot.immutable });
    let result;
    try {
      const info = db.prepare('PRAGMA table_info(sessions);').all();
      const columns = info.map((c) => c.name);
      const colSet = new Set(columns);
      if (!REQUIRED_SESSION_COLUMNS.every((name) => colSet.has(name))) {
        result = { ok: false, reason: 'session-schema-unsupported', columns };
      } else {
        const remote = colSet.has('remote_host_id');
        if ((colSet.has('source') && !colSet.has('worktree_path')) || (remote && !colSet.has('source'))) {
          result = { ok: false, reason: 'session-schema-unsupported', columns };
        } else {
          result = { ok: true, empty: false, columns, schemaCompatible: true };
        }
      }
    } finally {
      db.close();
    }
    verifyReadOnlySqliteSnapshot(file, snapshot);
    return result;
  } catch (error) {
    if (error?.code && String(error.code).startsWith('session-')) {
      return { ok: false, reason: error.code };
    }
    const msg = String(error?.message || error);
    return { ok: false, reason: classifyReadOnlySqliteError(error), detail: msg.slice(0, 160) };
  }
}

/**
 * 跨平台只读读取 Cindy sessions 表（macOS/Windows/Linux 统一走 Node 内置 node:sqlite，零外部二进制依赖）。
 */
export async function readSessionsCrossPlatform(file, { afterInspect } = {}) {
  const schema = await verifyCindySessionsSchema(file);
  if (!schema.ok) return { ok: false, reason: schema.reason, rows: [] };
  if (schema.empty) return { ok: true, rows: [], columns: [] };
  const colSet = new Set(schema.columns);
  const remote = colSet.has('remote_host_id');
  const field = (name, alias) => `${colSet.has(name) ? name : 'NULL'} AS ${alias}`;
  const sql = `SELECT id, ${remote ? 'status' : 'NULL'} AS status, `
    + [
      field('source', 'source'),
      field('working_dir', 'workingDir'),
      field('worktree_path', 'worktreePath'),
      field('parent_session_id', 'parentSessionId'),
      field('remote_host_id', 'remoteHostId'),
      field('extra_dirs', 'extraDirs'),
      field('writable_dirs', 'writableDirs'),
      field('updated_at', 'updatedAt'),
      field('pr_number', 'prNumber'),
      field('pr_repo', 'prRepo'),
    ].join(', ')
    + ` FROM sessions${remote ? ' WHERE remote_host_id IS NULL' : ''};`;
  try {
    const rows = withReadOnlyNodeSqlite(file, (db) => db.prepare(sql).all(), { afterInspect });
    return { ok: true, rows, columns: schema.columns };
  } catch (error) {
    return { ok: false, reason: classifyReadOnlySqliteError(error), detail: String(error?.message || error).slice(0, 160), rows: [] };
  }
}

const SESSION_ID_RE = /^[\w-]{1,80}$/;
const FACT_SESSION_COLUMNS = ['status', 'title', 'source', 'orca_role', 'pinned_at', 'active_turn_started_at', 'active_turn_pid',
  'last_turn_ended_at', 'last_activity_at', 'updated_at', 'created_at'];

/**
 * 读出归档闸门要用的会话事实（不查 GitHub），给中枢按 archive-gate 的同一规则判定能不能归档。
 * 每个 id 返回 { session, origin, botLinked, workerStatus, leadSessionId, prRefs }；prRefs 是会话自己登记的 PR，
 * 自己没登记的 worker 取派它的 lead 登记的 PR（与 archive-gate.mjs judgeSessions 一致）。
 * 几个库里都有同一个会话时以排在前面的库为准。任一库读不到就整体返回 ok:false（调用方按「不归档」处理）。
 */
export async function readSessionFacts(files, ids, { afterInspect } = {}) {
  const wanted = [...new Set(ids)].filter((id) => SESSION_ID_RE.test(id));
  const facts = new Map();
  const bound = new Set();
  if (!wanted.length) return { ok: true, facts };
  for (const file of files) {
    const schema = await verifyCindySessionsSchema(file);
    if (!schema.ok) return { ok: false, reason: schema.reason, facts: new Map() };
    if (schema.empty) continue;
    try {
      withReadOnlyNodeSqlite(file, (db) => {
        const query = (statement) => db.prepare(statement).all();
        for (const id of readScheduleBindings(query, wanted)) bound.add(id);
        const pending = wanted.filter((id) => !facts.has(id));
        if (!pending.length) return;
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
        const colsOf = (table) => new Set(db.prepare(`PRAGMA table_info(${table});`).all().map((c) => c.name));
        const sessionCols = colsOf('sessions');
        const marks = (list) => list.map(() => '?').join(',');
        const pick = FACT_SESSION_COLUMNS.map((c) => `${sessionCols.has(c) ? c : 'NULL'} AS ${c}`).join(', ');
        const rows = db.prepare(`SELECT id, ${pick} FROM sessions WHERE id IN (${marks(pending)})`).all(...pending);
        if (!rows.length) return;
        const found = rows.map((r) => r.id);
        const origins = new Map();
        if (tables.has('messages') && colsOf('messages').has('agent_meta')) {
          for (const id of found) {
            const first = db.prepare("SELECT json_extract(agent_meta, '$.origin.kind') AS kind FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at LIMIT 1").get(id);
            origins.set(id, first?.kind ?? null);
          }
        }
        const linked = new Set(tables.has('bot_session_links')
          ? db.prepare(`SELECT session_id FROM bot_session_links WHERE session_id IN (${marks(found)})`).all(...found).map((r) => r.session_id)
          : []);
        const workers = new Map();
        if (tables.has('orca_workers')) {
          const hasTeams = tables.has('orca_teams');
          const q = hasTeams
            ? `SELECT w.session_id, w.status, t.lead_session_id FROM orca_workers w LEFT JOIN orca_teams t ON t.id = w.team_id WHERE w.session_id IN (${marks(found)})`
            : `SELECT session_id, status, NULL AS lead_session_id FROM orca_workers WHERE session_id IN (${marks(found)})`;
          for (const r of db.prepare(q).all(...found)) if (!workers.has(r.session_id)) workers.set(r.session_id, r);
        }
        const refs = new Map();
        const leads = [...new Set([...workers.values()].map((w) => w.lead_session_id).filter((id) => SESSION_ID_RE.test(id ?? '')))];
        const leadRows = leads.length ? db.prepare(`SELECT id, ${pick} FROM sessions WHERE id IN (${marks(leads)})`).all(...leads) : [];
        const leadSessions = new Map(leadRows.map((row) => [row.id, row]));
        if (tables.has('session_pr_refs')) {
          const refIds = [...new Set([...found, ...leads])];
          const removed = colsOf('session_pr_refs').has('removed_at') ? ' AND removed_at IS NULL' : '';
          for (const r of db.prepare(`SELECT session_id, owner, repo, pr_number FROM session_pr_refs WHERE session_id IN (${marks(refIds)})${removed}`).all(...refIds)) {
            const slug = `${r.owner}/${r.repo}`;
            if (!refs.has(r.session_id)) refs.set(r.session_id, new Map());
            const number = Number(r.pr_number);
            const validRef = /^[\w.-]+\/[\w.-]+$/.test(slug) && Number.isSafeInteger(number) && number > 0;
            refs.get(r.session_id).set(`${slug.toLowerCase()}#${number}`, { slug: validRef ? slug : null, number: validRef ? number : '?' });
          }
        }
        for (const row of rows) {
          const { id, ...session } = row;
          const worker = workers.get(id);
          const own = refs.get(id) ?? (worker?.lead_session_id ? refs.get(worker.lead_session_id) : undefined);
          facts.set(id, {
            session: { id, ...session },
            origin: origins.get(id) ?? null,
            botLinked: linked.has(id),
            workerStatus: worker?.status ?? null,
            leadSessionId: worker?.lead_session_id ?? null,
            lead: leadSessions.get(worker?.lead_session_id),
            ...readArchiveActivity(query, id, origins.get(id), { worker: session.orca_role === 'worker' }),
            prRefs: [...(own?.values() ?? [])],
          });
        }
      }, { afterInspect });
    } catch (error) {
      return { ok: false, reason: classifyReadOnlySqliteError(error), detail: String(error?.message || error).slice(0, 160), facts: new Map() };
    }
  }
  for (const [id, fact] of facts) fact.scheduleBound = bound.has(id);
  return { ok: true, facts };
}

/**
 * 自适应主机协议核验：当 Cindy 升级导致 bootstrap 哈希未登记、但实际数据库 Schema 完全兼容时，
 * 自动把新哈希追加写入本机 accepted-bundles.json，彻底消除「升小版本全员停摆漏删」；
 * 若 Schema 真不兼容则继续 fail-closed 报错告警。
 */
export async function inspectHostProtocolAdaptive(config = {}) {
  const base = inspectHostProtocol(config);
  if (base.ok || base.reason !== 'session-host-bundle-unsupported' || !config.autoRenewCompatibleBundle) {
    return base;
  }
  const databases = Array.isArray(config.databases) ? config.databases : [];
  if (databases.length === 0) return { ok: false, reason: 'session-database-missing' };
  for (const dbFile of databases) {
    const check = await verifyCindySessionsSchema(dbFile);
    if (!check.ok) return { ok: false, reason: check.reason, database: dbFile };
  }
  // 读取当前 asar bundle 哈希并登记到本机 accepted-bundles.json
  const bundle = options(config).hostBundlePath ?? '/Applications/Cindy.app/Contents/Resources/app.asar';
  const acceptedPath = config.acceptedBundlesPath ?? path.join(import.meta.dirname, '..', 'state', 'accepted-bundles.json');
  try {
    const fd = openSync(bundle, 'r');
    let hash;
    try {
      const prefix = Buffer.alloc(16);
      if (readSync(fd, prefix, 0, 16, 0) !== 16) return base;
      const headerSize = prefix.readUInt32LE(4) + 8;
      const jsonLength = prefix.readUInt32LE(12);
      if (jsonLength <= 0 || jsonLength > 32 * 1024 * 1024) return base;
      const json = Buffer.alloc(jsonLength);
      if (readSync(fd, json, 0, json.length, 16) !== json.length) return base;
      const header = JSON.parse(json.toString('utf8'));
      const entries = header.files?.['.vite']?.files?.build?.files ?? {};
      const bootstrap = Object.keys(entries).find((name) => /^bootstrap-electron-.+\.js$/.test(name));
      if (!bootstrap) return base;
      let cursor = header;
      for (const segment of `.vite/build/${bootstrap}`.split('/')) cursor = cursor?.files?.[segment];
      const offset = Number(cursor?.offset);
      const size = Number(cursor?.size);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || size <= 0) return base;
      const buf = Buffer.alloc(size);
      if (readSync(fd, buf, 0, size, headerSize + offset) !== size) return base;
      hash = digest(buf);
    } finally {
      closeSync(fd);
    }
    supportedBundles.add(hash);
    hostCache.delete(bundle);
    let existing = [];
    try { existing = JSON.parse(readFileSync(acceptedPath, 'utf8')); } catch { existing = []; }
    if (!Array.isArray(existing)) existing = [];
    if (!existing.some((x) => (typeof x === 'string' ? x : x?.hash) === hash)) {
      existing.push({ hash, autoRenewedAt: new Date().toISOString(), schemaVerified: true });
      writeFileSync(acceptedPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    }
    return { ok: true, protocol: 'cindy-v1', hash, bundle, autoRenewed: true };
  } catch {
    return base;
  }
}

const MANAGED_BRANCH_RE = /^(cindy|xdt)\/([\w.-]+)$/;

function safePhysicalPath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/[\\/]+$/, '');
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  try { return physicalPath(trimmed); } catch { return null; }
}

function managedWorktreePathForBranch(repoRoot, branch) {
  if (typeof branch !== 'string' || !repoRoot) return null;
  const match = MANAGED_BRANCH_RE.exec(branch);
  if (!match) return null;
  const container = match[1] === 'cindy' ? '.cindy-worktrees' : '.xdt-worktrees';
  const expected = safePhysicalPath(path.join(repoRoot, container, match[2]));
  const repoPhys = safePhysicalPath(repoRoot);
  return expected && expected !== repoPhys ? expected : null;
}

function validateOwnershipSchema(columns, file) {
  if (!['id', 'status', 'working_dir'].every((name) => columns.has(name))) {
    throw fail('session-schema-unsupported', file);
  }
  const remote = columns.has('remote_host_id');
  if ((columns.has('source') && !columns.has('worktree_path')) || (remote && !columns.has('source'))) {
    throw fail('session-schema-unsupported', file);
  }
  return remote;
}

function buildOwnershipQueries(columns, remote, hasPrRefs, hasRemovedAt) {
  const field = (name, alias) => `${columns.has(name) ? name : 'NULL'} AS ${alias}`;
  const sessionSelect = `SELECT 'session' AS _kind, id, ${remote ? 'status' : 'NULL'} AS status, `
    + [
      field('source', 'source'),
      field('working_dir', 'workingDir'),
      field('worktree_path', 'worktreePath'),
      field('parent_session_id', 'parentSessionId'),
      field('extra_dirs', 'extraDirs'),
      field('writable_dirs', 'writableDirs'),
    ].join(', ')
    + `, NULL AS slug, NULL AS number FROM sessions${remote ? ' WHERE remote_host_id IS NULL' : ''}`;
  const prRefSelect = hasPrRefs
    ? `SELECT 'pr_ref' AS _kind, session_id AS id, NULL AS status, NULL AS source, NULL AS workingDir, NULL AS worktreePath, `
      + `NULL AS parentSessionId, NULL AS extraDirs, NULL AS writableDirs, `
      + `owner || '/' || repo AS slug, pr_number AS number FROM session_pr_refs${hasRemovedAt ? ' WHERE removed_at IS NULL' : ''}`
    : null;
  return { sessionSelect, prRefSelect };
}

function splitOwnershipCombined(combined) {
  const rows = [];
  const prRefs = [];
  for (const item of combined) {
    if (item._kind === 'session') {
      rows.push({
        id: item.id,
        status: item.status,
        source: item.source,
        workingDir: item.workingDir,
        worktreePath: item.worktreePath,
        parentSessionId: item.parentSessionId,
        extraDirs: item.extraDirs,
        writableDirs: item.writableDirs,
      });
    } else if (item._kind === 'pr_ref') {
      prRefs.push({ sessionId: item.id, slug: item.slug, number: item.number });
    }
  }
  return { rows, prRefs };
}

function queryOwnershipViaSqliteCli(file, immutable) {
  const info = sqlite(file, 'PRAGMA table_info(sessions);', immutable);
  const columns = new Set(info.map((column) => column.name));
  const remote = validateOwnershipSchema(columns, file);
  const hasPrRefs = sqlite(file, "SELECT name FROM sqlite_master WHERE type='table' AND name='session_pr_refs';", immutable).length > 0;
  let hasRemovedAt = false;
  if (hasPrRefs) {
    const refCols = new Set(sqlite(file, 'PRAGMA table_info(session_pr_refs);', immutable).map((c) => c.name));
    hasRemovedAt = refCols.has('removed_at');
  }
  const { sessionSelect, prRefSelect } = buildOwnershipQueries(columns, remote, hasPrRefs, hasRemovedAt);
  const sql = `BEGIN; ${prRefSelect ? `${sessionSelect} UNION ALL ${prRefSelect}` : sessionSelect}; COMMIT;`;
  return splitOwnershipCombined(sqlite(file, sql, immutable));
}

function queryOwnershipViaNodeSqlite(file, immutable) {
  let handle;
  let inTx = false;
  try {
    handle = openReadOnlyNodeSqlite(file, { immutable, timeout: 3000 });
    handle.exec('BEGIN');
    inTx = true;
    const info = handle.prepare('PRAGMA table_info(sessions);').all();
    const columns = new Set(info.map((column) => column.name));
    const remote = validateOwnershipSchema(columns, file);
    const hasPrRefs = handle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_pr_refs';").all().length > 0;
    let hasRemovedAt = false;
    if (hasPrRefs) {
      const refCols = new Set(handle.prepare('PRAGMA table_info(session_pr_refs);').all().map((c) => c.name));
      hasRemovedAt = refCols.has('removed_at');
    }
    const { sessionSelect, prRefSelect } = buildOwnershipQueries(columns, remote, hasPrRefs, hasRemovedAt);
    const rows = handle.prepare(sessionSelect).all().map((row) => ({ ...row }));
    const prRefs = prRefSelect ? handle.prepare(prRefSelect).all().map((row) => ({ ...row })) : [];
    handle.exec('COMMIT');
    inTx = false;
    return splitOwnershipCombined([...rows, ...prRefs]);
  } catch (error) {
    if (error?.code && String(error.code).startsWith('session-')) throw error;
    const msg = String(error?.message || error);
    const reason = /database (?:is )?locked|busy/i.test(msg) ? 'session-database-busy'
      : /malformed|not a database/i.test(msg) ? 'session-database-invalid'
      : 'session-database-unreadable';
    throw fail(reason, file);
  } finally {
    if (inTx) { try { handle?.exec('ROLLBACK'); } catch { /* ignore */ } }
    try { handle?.close(); } catch { /* ignore */ }
  }
}

function readOwnershipDatabase(file) {
  let snapshot;
  try {
    snapshot = inspectReadOnlySqliteMode(file);
  } catch (error) {
    if (error?.code && String(error.code).startsWith('session-')) throw error;
    throw fail('session-database-unreadable', file);
  }
  const { before, immutable } = snapshot;
  if (before.size === 0) {
    if (existsSync(`${file}-wal`) && lstatSync(`${file}-wal`).size) throw fail('session-database-unreadable', file);
    verifyReadOnlySqliteSnapshot(file, snapshot);
    return { rows: [], prRefs: [] };
  }
  let data;
  try {
    data = queryOwnershipViaSqliteCli(file, immutable);
  } catch (error) {
    if (error?.code === 'session-sqlite-unavailable') {
      data = queryOwnershipViaNodeSqlite(file, immutable);
    } else {
      throw error;
    }
  }
  verifyReadOnlySqliteSnapshot(file, snapshot);
  return data;
}

function rowReferencePaths(row) {
  const raw = [row.workingDir, row.worktreePath].filter((value) => value !== null && value !== undefined);
  for (const field of ['extraDirs', 'writableDirs']) {
    if (row[field] === null || row[field] === undefined) continue;
    let values;
    try { values = typeof row[field] === 'string' ? JSON.parse(row[field]) : row[field]; } catch { throw fail('session-path-list-invalid'); }
    if (!Array.isArray(values)) throw fail('session-path-list-invalid');
    raw.push(...values.map((value) => (typeof value === 'string' && value.startsWith('cindy-library:')
      ? value.slice('cindy-library:'.length) : value)));
  }
  const paths = [];
  for (const value of raw) {
    const norm = safePhysicalPath(value);
    if (norm) paths.push(norm);
  }
  return paths;
}

function ownershipReadError(error) {
  const code = typeof error?.code === 'string' ? error.code : 'session-database-unreadable';
  return {
    ok: false,
    reason: code === 'session-schema-unsupported' ? '本机会话记录结构不兼容，暂缓收尾'
      : code === 'session-catalog-changed' ? '本机会话库正在写入变化，暂缓收尾'
      : '本机会话记录读不到，暂缓收尾',
    evidenceReason: code,
  };
}

/**
 * 一次性读取本机会话库只读快照，供单轮扫地僧复用，避免同一轮按分支重复读库。
 * 任一库不可读、发生并发变更或存在未恢复日志时 fail-closed 返回 ok: false。
 */
export function readOwnershipSnapshot(databases = []) {
  const entries = [];
  for (const database of databases) {
    try {
      entries.push({ database, data: readOwnershipDatabase(database) });
    } catch (error) {
      return ownershipReadError(error);
    }
  }
  return { ok: true, entries };
}

/**
 * 查询本机 Cindy 会话库中与某条分支/工作树关联的删除归属与活跃保护状态。
 * 严格区分两类判定：
 *   - 删除归属（owned）：只认托管会话工作树（worktree_path 非空且精确匹配 .cindy-worktrees/<名> 或 .xdt-worktrees/<名>，
 *     且分支名正好是 cindy/<名> 或 xdt/<名>），或由 worktrees.json / 回收日志 / owner-bindings 明确绑定的 ownerSessionIds。
 *   - 活跃保护（live）：宽匹配 working_dir、worktree_path、extra_dirs、writable_dirs 及其子目录与子会话，防误删。
 * 任一库不可读、发生并发变更、旧库缺 remote_host_id 致状态未知或已知 ownerSessionIds 对不上时 fail-closed 返回 ok: false。
 */
export function lookupSessionBranchOwnership({
  repoRoot,
  branch,
  worktreePaths = [],
  slug = null,
  databases = [],
  ownerSessionIds = [],
  terminalEvidence = [],
  preloadedSnapshot = null,
} = {}) {
  const repoPhys = safePhysicalPath(repoRoot);
  const managedPath = managedWorktreePathForBranch(repoRoot, branch);
  const attachedPaths = [];
  let hasUnresolvedWorktree = false;
  const protectionPaths = new Set();
  if (managedPath) protectionPaths.add(managedPath);
  for (const wtPath of worktreePaths) {
    const norm = safePhysicalPath(wtPath);
    if (!norm) {
      hasUnresolvedWorktree = true;
      continue;
    }
    attachedPaths.push(norm);
    if (norm !== repoPhys) protectionPaths.add(norm);
  }
  const managedOwnershipAllowed = Boolean(
    managedPath
      && !hasUnresolvedWorktree
      && (attachedPaths.length === 0 || attachedPaths.every((p) => p === managedPath)),
  );
  const expectedOwnerIds = new Set(
    (ownerSessionIds || [])
      .map((owner) => (typeof owner === 'string' ? owner : owner?.id))
      .filter((id) => typeof id === 'string' && id.length > 0),
  );
  const verifiedOwners = new Set(
    (terminalEvidence || [])
      .filter((item) => item && verifiedTerminalEvidence.has(item) && typeof item.ownerSessionId === 'string')
      .map((item) => item.ownerSessionId),
  );
  if (!managedOwnershipAllowed && expectedOwnerIds.size === 0) {
    return { ok: true, matched: false, sessions: 0, sessionIds: [], live: false, prs: [], missingOwnerIds: [] };
  }
  if (!databases.length) {
    if (expectedOwnerIds.size > 0) {
      const missing = [...expectedOwnerIds].filter((id) => !verifiedOwners.has(id));
      if (missing.length > 0) {
        return {
          ok: false,
          reason: '所属会话状态无法核实（缺少会话库），暂缓收尾',
          evidenceReason: 'session-database-missing',
          missingOwnerIds: missing,
        };
      }
      return {
        ok: true,
        matched: verifiedOwners.size > 0,
        sessions: verifiedOwners.size,
        sessionIds: [...verifiedOwners],
        live: false,
        prs: [],
        missingOwnerIds: [],
      };
    }
    return { ok: true, matched: false, sessions: 0, sessionIds: [], live: false, prs: [], missingOwnerIds: [] };
  }
  const allOwnerIds = new Set();
  const foundOwnerIds = new Set();
  const prNumbers = new Set();
  let live = false;
  let protectionStatusUnreadable = false;
  const targets = [...protectionPaths];
  const protectsTarget = (row) => targets.length > 0 && rowReferencePaths(row).some((p) => targets.some((target) => within(target, p)));

  let dataset;
  if (preloadedSnapshot) {
    if (!preloadedSnapshot.ok) {
      return {
        ok: false,
        reason: preloadedSnapshot.reason,
        evidenceReason: preloadedSnapshot.evidenceReason,
      };
    }
    dataset = preloadedSnapshot.entries.map((entry) => entry.data);
  } else {
    dataset = [];
    for (const database of databases) {
      try {
        dataset.push(readOwnershipDatabase(database));
      } catch (error) {
        return ownershipReadError(error);
      }
    }
  }

  for (const data of dataset) {

    // 1. 严格删除归属：只认托管分支实际挂载路径与托管槽位一致（或纯本地分支）的非空 worktree_path，或明确的 expectedOwnerIds
    const ownerRows = data.rows.filter((row) => {
      const wt = safePhysicalPath(row.worktreePath);
      return (managedOwnershipAllowed && wt === managedPath) || (row.id && expectedOwnerIds.has(row.id));
    });
    const ownerIds = new Set(ownerRows.map((row) => row.id).filter(Boolean));
    for (let changed = true; changed;) {
      changed = false;
      for (const row of data.rows) {
        if (row.parentSessionId && ownerIds.has(row.parentSessionId) && !ownerIds.has(row.id)) {
          ownerRows.push(row);
          if (row.id) ownerIds.add(row.id);
          changed = true;
        }
      }
    }
    for (const row of ownerRows) {
      if (typeof row.id !== 'string' || !row.id || typeof row.status !== 'string' || !row.status) {
        return {
          ok: false,
          reason: '所属会话状态无法核实，暂缓收尾',
          evidenceReason: 'session-status-unreadable',
        };
      }
      allOwnerIds.add(row.id);
      if (expectedOwnerIds.has(row.id)) foundOwnerIds.add(row.id);
      if (!terminalStatuses.has(row.status) || row.source === 'bot') live = true;
    }

    // 2. 宽活跃保护：任何会话的 working_dir / worktree_path / extra_dirs / writable_dirs 落在该工作树或其子目录内，均按活跃保护核对
    let referencingRows;
    try {
      referencingRows = data.rows.filter((row) => !ownerIds.has(row.id) && protectsTarget(row));
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'session-path-list-invalid';
      return {
        ok: false,
        reason: '本机会话路径清单无法解析，暂缓收尾',
        evidenceReason: code,
      };
    }
    const refIds = new Set(referencingRows.map((row) => row.id).filter(Boolean));
    for (let changed = true; changed;) {
      changed = false;
      for (const row of data.rows) {
        if (row.parentSessionId && refIds.has(row.parentSessionId) && !refIds.has(row.id) && !ownerIds.has(row.id)) {
          referencingRows.push(row);
          if (row.id) refIds.add(row.id);
          changed = true;
        }
      }
    }
    for (const row of referencingRows) {
      if (typeof row.status !== 'string' || !row.status) {
        protectionStatusUnreadable = true;
        continue;
      }
      if (!terminalStatuses.has(row.status) || row.source === 'bot') live = true;
    }

    if (ownerIds.size > 0 && slug) {
      const targetSlug = slug.toLowerCase();
      for (const ref of data.prRefs) {
        if (ownerIds.has(ref.sessionId) && ref.slug?.toLowerCase() === targetSlug && Number.isInteger(ref.number)) {
          prNumbers.add(ref.number);
        }
      }
    }
  }
  const missingOwnerIds = [...expectedOwnerIds].filter((id) => !foundOwnerIds.has(id) && !verifiedOwners.has(id));
  if (missingOwnerIds.length > 0) {
    return {
      ok: false,
      reason: '所属会话 ID 与会话库记录对不上，暂缓收尾',
      evidenceReason: 'session-owner-missing',
      missingOwnerIds,
    };
  }
  const matched = allOwnerIds.size > 0 || verifiedOwners.size > 0;
  if (matched && !live && protectionStatusUnreadable) {
    return {
      ok: false,
      reason: '关联工作树的会话状态无法核实，暂缓收尾',
      evidenceReason: 'session-status-unreadable',
    };
  }
  const sessionIds = [...new Set([...allOwnerIds, ...verifiedOwners])];
  return {
    ok: true,
    matched,
    sessions: sessionIds.length,
    sessionIds,
    live,
    prs: [...prNumbers],
    missingOwnerIds: [],
  };
}

/**
 * 一次性读取各会话库中已归档/已删除（且非 bot）会话拥有的托管工作树路径（.cindy-worktrees/<名> 或 .xdt-worktrees/<名>），
 * 不包含 working_dir 或手工工作树，供 2 分钟入口快速筛出候选分支。
 */
export function listTerminalSessionWorktreePaths(databases = []) {
  const worktreePaths = new Set();
  for (const database of databases) {
    let data;
    try {
      data = readOwnershipDatabase(database);
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'session-database-unreadable';
      return { ok: false, reason: '本机会话记录读不到，暂缓收尾', evidenceReason: code, worktreePaths };
    }
    for (const row of data.rows) {
      if (!terminalStatuses.has(row.status) || row.source === 'bot') continue;
      const wt = safePhysicalPath(row.worktreePath);
      if (wt && managedRoot(wt) === wt) worktreePaths.add(wt);
    }
  }
  return { ok: true, worktreePaths };
}
