// lethe#9：国际版 Cindy 把会话库写在 CindyGlobal，选库要认出正在用的那个目录。
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectCindyDatabases, selectProfileMainDatabases } from '../scripts/lib/cindy-profile.mjs';

const HASH_SYNC = fileURLToPath(new URL('../scripts/cindy-hash-sync', import.meta.url));
const roots = [];
afterAll(() => roots.forEach((p) => rmSync(p, { recursive: true, force: true })));

// helpers

function appData() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'lethe-profile-'))); roots.push(tmp);
  return tmp;
}

function file(root, rel, minutesAgo) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, '');
  const t = new Date(Date.now() - minutesAgo * 60_000);
  utimesSync(full, t, t);
  return full;
}

function hashSync(root, call) {
  const code = [
    'import sys, sqlite3, importlib.machinery, importlib.util',
    'from pathlib import Path',
    `loader = importlib.machinery.SourceFileLoader("hash_sync", ${JSON.stringify(HASH_SYNC)})`,
    'spec = importlib.util.spec_from_loader("hash_sync", loader)',
    'mod = importlib.util.module_from_spec(spec); loader.exec_module(mod)',
    'root = Path(sys.argv[1])',
    call,
  ].join('\n');
  const r = spawnSync('python3', ['-c', code, root], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

function sessionsDb(root, rel, minutesAgo) {
  const db = join(root, rel);
  mkdirSync(join(db, '..'), { recursive: true });
  const r = spawnSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("create table sessions (id text, status text, worktree_path text, source text, remote_host_id text, updated_at integer)"); c.commit()', db], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  const t = new Date(Date.now() - minutesAgo * 60_000);
  utimesSync(db, t, t);
}

function liveProfileFromHashSync(root) {
  const code = [
    'import sys, importlib.machinery, importlib.util',
    'from pathlib import Path',
    `loader = importlib.machinery.SourceFileLoader("hash_sync", ${JSON.stringify(HASH_SYNC)})`,
    'spec = importlib.util.spec_from_loader("hash_sync", loader)',
    'mod = importlib.util.module_from_spec(spec); loader.exec_module(mod)',
    'p = mod.live_profile(Path(sys.argv[1]))',
    'print(p.name if p else "")',
  ].join('\n');
  const r = spawnSync('python3', ['-c', code, root], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

describe('selectCindyDatabases', () => {
  it('SC1 只有 Cindy 目录时选该目录里最新的库', () => {
    const root = appData();
    file(root, 'Cindy/cindy-local-v1.db', 600);
    const main = file(root, 'Cindy/cindy-abc.db', 5);
    file(root, 'Cindy/cindy-abc.db.bak.2026-11-09', 1);
    expect(selectCindyDatabases(root).map((d) => d.db)).toEqual([main, join(root, 'Cindy/cindy-local-v1.db')]);
  });

  it('SC2 两个目录都有库时，按库文件与 -wal 中较新的时间选', () => {
    const root = appData();
    file(root, 'Cindy/cindy-abc.db', 10);
    file(root, 'Cindy/cindy-abc.db-wal', 10);
    const global = file(root, 'CindyGlobal/cindy-abc.db', 180);
    file(root, 'CindyGlobal/cindy-abc.db-wal', 2);
    const [first] = selectCindyDatabases(root);
    expect(first.db).toBe(global);
    expect(first.profile).toBe(join(root, 'CindyGlobal'));
  });

  it('SC2 旧目录最近被写过时选旧目录', () => {
    const root = appData();
    const legacy = file(root, 'Cindy/cindy-abc.db', 1);
    file(root, 'CindyGlobal/cindy-abc.db', 30);
    file(root, 'CindyGlobal/cindy-abc.db-wal', 20);
    expect(selectCindyDatabases(root)[0].db).toBe(legacy);
  });

  it('同名的目录不当成库', () => {
    const root = appData();
    mkdirSync(join(root, 'CindyGlobal/cindy-dir.db'), { recursive: true });
    const main = file(root, 'Cindy/cindy-abc.db', 30);
    expect(selectCindyDatabases(root).map((d) => d.db)).toEqual([main]);
  });

  it('SC3 两个目录都没有库时返回空', () => {
    const root = appData();
    mkdirSync(join(root, 'Cindy'));
    file(root, 'CindyGlobal/worktrees.json', 1);
    expect(selectCindyDatabases(root)).toEqual([]);
  });
});

// scripts/cindy-hash-sync 是 macOS 专属 Python 3 工具（依赖 defaults / Cindy.app / python3），Windows 平台不支持。
describe.skipIf(process.platform === 'win32')('cindy-hash-sync protocol_ok', () => {
  const check = (root) => hashSync(root, 'ok, why = mod.protocol_ok(root); print(("OK " if ok else "NO ") + why)');

  it('国际版：会话表在新库、定位记录在旧目录、租约只在旧目录时通过', () => {
    const root = appData();
    sessionsDb(root, 'Cindy/cindy-abc.db', 600);
    sessionsDb(root, 'CindyGlobal/cindy-abc.db', 1);
    mkdirSync(join(root, 'Cindy/shared-worktree-recycle-journals'));
    mkdirSync(join(root, 'Cindy/worktree-runtime-leases'));
    file(root, 'CindyGlobal/worktrees.json', 1);
    expect(check(root)).toBe('OK ok');
  });

  it('定位记录只在 CindyGlobal 时不通过（session-evidence 不读那里）', () => {
    const root = appData();
    sessionsDb(root, 'CindyGlobal/cindy-abc.db', 1);
    mkdirSync(join(root, 'Cindy'));
    mkdirSync(join(root, 'CindyGlobal/shared-worktree-recycle-journals'));
    mkdirSync(join(root, 'CindyGlobal/worktree-runtime-leases'));
    file(root, 'CindyGlobal/worktrees.json', 1);
    expect(check(root)).toBe('NO 缺运行时产物: shared-worktree-recycle-journals');
  });

  it('正在用的库缺列时不通过', () => {
    const root = appData();
    sessionsDb(root, 'Cindy/cindy-abc.db', 600);
    file(root, 'CindyGlobal/cindy-abc.db', 1);
    expect(check(root)).toMatch(/^NO /);
  });
});

describe('selectProfileMainDatabases', () => {
  it('每个数据目录只取最近写入的主库，同目录的旧本地库不算', () => {
    const root = appData();
    file(root, 'Cindy/cindy-local-v1.db', 900);
    const legacy = file(root, 'Cindy/cindy-abc.db', 60);
    const global = file(root, 'CindyGlobal/cindy-abc.db', 180);
    file(root, 'CindyGlobal/cindy-abc.db-wal', 2);
    expect(selectProfileMainDatabases(root).map((d) => d.db)).toEqual([global, legacy]);
  });
});

describe.skipIf(process.platform === 'win32')('cindy-hash-sync live_profile', () => {
  it('SC4 与 selectCindyDatabases 选同一个目录', () => {
    const root = appData();
    file(root, 'Cindy/cindy-abc.db', 10);
    file(root, 'CindyGlobal/cindy-abc.db', 180);
    file(root, 'CindyGlobal/cindy-abc.db-wal', 2);
    expect(liveProfileFromHashSync(root)).toBe('CindyGlobal');
    const only = appData();
    file(only, 'Cindy/cindy-abc.db', 10);
    expect(liveProfileFromHashSync(only)).toBe('Cindy');
    expect(liveProfileFromHashSync(appData())).toBe('');
  });
});
