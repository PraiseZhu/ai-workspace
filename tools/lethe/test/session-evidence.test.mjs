import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inspectSessions, physicalPath, readSessionFacts, readSessionsCrossPlatform, readSessionView, resolveHistoricalWorktreePaths, resolveRecordedOwnership, resourceLockPath, verifyCindySessionsSchema, withResourceLock } from '../scripts/session-evidence.mjs';
import { execSqlite, loadDatabaseSync } from './helpers/cross-platform.mjs';

const temporary = [];
function fixture(managed = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'patrol-session-evidence-'));
  temporary.push(root);
  const target = path.join(root, managed ? '.cindy-worktrees' : '.worktrees', 'task');
  mkdirSync(target, { recursive: true });
  const config = { testMode: true, sessionEvidence: { lockDirectory: root, testSnapshot: { references: [], livePaths: [] } } };
  const row = (id, status = 'archived', overrides = {}) => ({
    id, status, source: 'desktop', database: path.join(root, 'cindy-owner.db'), workingDir: target,
    worktreePath: target, remoteHostId: null, ...overrides,
  });
  return { root, target, config, row, snapshot: config.sessionEvidence.testSnapshot };
}

afterEach(() => { for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('session metadata evidence', () => {
  it('requires explicit business terminal state, including every shared session', () => {
    const f = fixture(true);
    f.snapshot.references.push(f.row('done'), f.row('shared', 'active'));
    expect(inspectSessions([f.target], f.config)).toMatchObject({ ok: true, terminal: false, atomic: true });
    f.snapshot.references[1].status = 'archived';
    expect(inspectSessions([f.target], f.config)).toMatchObject({ ok: true, terminal: true, atomic: true });
    for (const status of ['idle', 'closed', null, 'unknown']) {
      f.snapshot.references[1].status = status;
      expect(inspectSessions([f.target], f.config).terminal).toBe(false);
    }
  });

  it('matches symlinks, descendants, extra directories and children without a cwd', () => {
    const f = fixture(true);
    const alias = path.join(f.root, 'alias');
    symlinkSync(f.target, alias);
    f.snapshot.references.push(f.row('parent', 'archived', { workingDir: alias }),
      f.row('child', 'active', { workingDir: null, worktreePath: null, parentSessionId: 'parent' }));
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
    f.snapshot.references[1].status = 'deleted';
    expect(inspectSessions([f.target], f.config).terminal).toBe(true);
    f.snapshot.references.push(f.row('extra', 'active', { workingDir: f.root, worktreePath: null, extraDirs: JSON.stringify([path.join(f.target, 'child')]) }));
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
  });

  it('does not confuse remote paths or account collisions with a closed local task', () => {
    const f = fixture();
    f.snapshot.references.push(f.row('same'), f.row('same', 'active', { database: path.join(f.root, 'cindy-other.db') }),
      f.row('remote', 'active', { remoteHostId: 'ssh-host' }));
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
    f.snapshot.references[1].status = 'deleted';
    expect(inspectSessions([f.target], f.config)).toMatchObject({ ok: true, terminal: true, atomic: false });
  });

  it('never treats absent owners, bots or a dead-pid lease as closed', () => {
    const f = fixture(true);
    expect(inspectSessions([f.target], f.config)).toMatchObject({ terminal: false, reason: 'session-owner-unknown' });
    f.snapshot.references.push(f.row('closed', 'archived', { source: 'bot' }));
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
    f.snapshot.references[0].source = 'desktop';
    f.snapshot.livePaths.push(f.target);
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
  });

  it('supports explicit owner backfill only through real matching rows', () => {
    const f = fixture();
    f.config.sessionEvidence.ownerSessionIds = ['owner'];
    expect(inspectSessions([f.target], f.config).reason).toBe('session-owner-missing');
    f.snapshot.references.push(f.row('owner', 'archived', { workingDir: null, worktreePath: null }));
    expect(inspectSessions([f.target], f.config).terminal).toBe(true);
    f.config.sessionEvidence.ownerSessionIds.push({ id: 'owner', database: path.join(f.root, 'unread.db') });
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
  });

  it('rejects live fixture injection and malformed path metadata', () => {
    const f = fixture();
    expect(inspectSessions([os.homedir()], f.config).reason).toBe('session-test-snapshot-forbidden');
    expect(inspectSessions([f.target], { ...f.config, testMode: false }).ok).toBe(false);
    f.snapshot.references.push(f.row('bad', 'archived', { extraDirs: 'malformed' }));
    expect(inspectSessions([f.target], f.config)).toMatchObject({ ok: false, terminal: false, reason: 'session-path-list-invalid' });
  });

  it('decodes the host library slot without discarding its directory reference', () => {
    const f = fixture();
    f.snapshot.references.push(f.row('reader', 'active', {
      workingDir: f.root, worktreePath: null, extraDirs: JSON.stringify([`cindy-library:${f.target}`]),
    }));
    expect(inspectSessions([f.target], f.config)).toMatchObject({ ok: true, terminal: false, reason: 'session-still-referenced' });
    f.snapshot.references[0].status = 'archived';
    expect(inspectSessions([f.target], f.config).terminal).toBe(true);
  });
});

describe('Cindy-compatible physical resource lock', () => {
  it('uses the same physical lock for aliases and holds it through nested operations', () => {
    const f = fixture(true);
    const alias = path.join(f.root, 'alias');
    symlinkSync(f.target, alias);
    const file = resourceLockPath(f.target, f.config);
    expect(resourceLockPath(alias, f.config)).toBe(file);
    const result = withResourceLock(f.target, () => {
      const record = JSON.parse(readFileSync(file, 'utf8'));
      expect(record).toMatchObject({ pid: process.pid });
      expect(record.nonce).toBeTypeOf('string');
      return withResourceLock(alias, () => 42, f.config);
    }, f.config);
    expect(result).toBe(42);
    expect(existsSync(file)).toBe(false);
  });

  it('preserves host locks and reclaim gates without claiming cleanup ownership', () => {
    const f = fixture();
    const file = resourceLockPath(f.target, f.config);
    writeFileSync(file, 'host-owned');
    expect(() => withResourceLock(f.target, () => {}, f.config)).toThrow('session-resource-busy');
    expect(readFileSync(file, 'utf8')).toBe('host-owned');
    rmSync(file);
    mkdirSync(`${file}.reclaim.d`);
    writeFileSync(path.join(`${file}.reclaim.d`, 'gate-host.json'), '{}');
    expect(() => withResourceLock(f.target, () => {}, f.config)).toThrow('session-resource-busy');
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the lock until async completion and releases after rejection', async () => {
    const f = fixture();
    const file = resourceLockPath(f.target, f.config);
    const result = withResourceLock(f.target, async () => {
      await Promise.resolve();
      expect(existsSync(file)).toBe(true);
      throw new Error('task-failed');
    }, f.config);
    expect(existsSync(file)).toBe(true);
    await expect(result).rejects.toThrow('task-failed');
    expect(existsSync(file)).toBe(false);
  });

  it('does not mistake an unrelated async operation for reentrant ownership', async () => {
    const f = fixture();
    let finish;
    const result = withResourceLock(f.target, () => new Promise((resolve) => { finish = resolve; }), f.config);
    expect(() => withResourceLock(f.target, () => 0, f.config)).toThrow('session-resource-busy');
    finish(42);
    await expect(result).resolves.toBe(42);
  });

  it('keeps protection through a task returning a thenable', async () => {
    const f = fixture();
    const file = resourceLockPath(f.target, f.config);
    const result = withResourceLock(f.target, () => ({ then(resolve) {
      expect(existsSync(file)).toBe(true);
      resolve(42);
    } }), f.config);
    expect(existsSync(file)).toBe(true);
    await expect(result).resolves.toBe(42);
    expect(existsSync(file)).toBe(false);
  });

  it('blocks a second process using the host wx protocol', () => {
    const f = fixture();
    const file = resourceLockPath(f.target, f.config);
    withResourceLock(f.target, () => {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e',
        'import {openSync} from "node:fs"; try { openSync(process.argv[1], "wx"); process.exit(2); } catch(e) { process.exit(e.code === "EEXIST" ? 0 : 3); }', file]);
      expect(child.status).toBe(0);
    }, f.config);
  });

  it('resolves missing leaves through the nearest real ancestor', () => {
    const f = fixture();
    const alias = path.join(f.root, 'alias');
    symlinkSync(f.root, alias);
    expect(physicalPath(path.join(alias, 'missing', 'child'))).toBe(path.join(physicalPath(f.root), 'missing', 'child'));
  });
});

describe('read-only multi-account catalog', () => {
  function database(file, schema, values) {
    execSqlite(file, `CREATE TABLE sessions (${schema}); INSERT INTO sessions VALUES (${values});`);
  }

  it('reads accounts and profiles, excludes remote rows and preserves legacy unknown status', () => {
    const f = fixture();
    const appData = path.join(f.root, 'app-data');
    const profile = path.join(appData, 'Cindy');
    const oldProfile = path.join(appData, 'Cindy-dev-old');
    mkdirSync(profile, { recursive: true }); mkdirSync(oldProfile);
    database(path.join(profile, 'cindy-account-a.db'), 'id TEXT, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, remote_host_id TEXT',
      "'a','archived','desktop','/repo/a','/repo/a',NULL");
    database(path.join(profile, 'xdt-account-b.db'), 'id TEXT, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, remote_host_id TEXT',
      "'b','active','desktop','/repo/b','/repo/b','ssh-host'");
    database(path.join(oldProfile, 'cindy-local-v1.db'), 'id TEXT, status TEXT, working_dir TEXT', "'legacy','archived','/repo/legacy'");
    writeFileSync(path.join(profile, 'cindy-empty.db'), '');
    const view = readSessionView({ sessionEvidence: { appDataDir: appData } });
    expect(view.references).toHaveLength(2);
    expect(view.references.find((row) => row.id === 'a')).toMatchObject({ status: 'archived', source: 'desktop' });
    expect(view.references.find((row) => row.id === 'legacy')).toMatchObject({ status: null, source: null });
    expect(view.databases).toHaveLength(4);
    expect(existsSync(path.join(profile, 'cindy-account-a.db-wal'))).toBe(false);
  });

  it('keeps durable runtime and subagent cwd references regardless of process or task state', () => {
    const f = fixture();
    const appData = path.join(f.root, 'app-data');
    const profile = path.join(appData, 'Cindy');
    const leases = path.join(profile, 'worktree-runtime-leases');
    const run = path.join(profile, 'pi-agent-home', 'runtime', 'pi-subagent-runs', 'parent', 'run');
    mkdirSync(leases, { recursive: true }); mkdirSync(run, { recursive: true });
    writeFileSync(path.join(leases, `999999-${'a'.repeat(64)}.json`), JSON.stringify({ version: 1, pid: 999999, path: f.target }));
    writeFileSync(path.join(run, 'config.json'), JSON.stringify({ version: 1, cwd: f.target, tasks: [{ cwd: path.join(f.target, 'child') }] }));
    const view = readSessionView({ sessionEvidence: { appDataDir: appData } });
    expect(view.livePaths).toEqual([f.target, f.target, path.join(f.target, 'child')]);
    writeFileSync(path.join(leases, `999999-${'b'.repeat(64)}.json`), '{broken');
    expect(() => readSessionView({ sessionEvidence: { appDataDir: appData } })).toThrow('session-metadata-unreadable');
  });

  it('skips a journal locator whose profile was deleted but keeps one that still exists', () => {
    const f = fixture();
    const appData = path.join(f.root, 'app-data');
    const journals = path.join(appData, 'Cindy', 'shared-worktree-recycle-journals');
    mkdirSync(journals, { recursive: true });
    const locate = (root) => writeFileSync(path.join(journals, `${createHash('sha256').update(root).digest('hex')}.json`),
      JSON.stringify({ version: 1, root }));
    const kept = path.join(f.root, 'other-profile');
    mkdirSync(path.join(kept, 'worktree-runtime-leases'), { recursive: true });
    writeFileSync(path.join(kept, 'worktree-runtime-leases', `999999-${'c'.repeat(64)}.json`), JSON.stringify({ version: 1, pid: 999999, path: f.target }));
    locate(path.join(kept, 'worktree-recycle'));
    locate(path.join(f.root, 'deleted-profile', 'worktree-recycle'));
    expect(readSessionView({ sessionEvidence: { appDataDir: appData } }).livePaths).toEqual([f.target]);
    writeFileSync(path.join(f.root, 'not-a-profile'), '');
    locate(path.join(f.root, 'not-a-profile', 'worktree-recycle'));
    expect(() => readSessionView({ sessionEvidence: { appDataDir: appData } })).toThrow('session-directory-invalid');
  });

  it('fails closed on an unknown profile layout instead of reporting an empty view', () => {
    const f = fixture();
    const appData = path.join(f.root, 'app-data');
    mkdirSync(path.join(appData, 'Cindy', 'profiles', 'owner'), { recursive: true });
    expect(() => readSessionView({ sessionEvidence: { appDataDir: appData } })).toThrow('session-profile-layout-unsupported');
  });

  it('does not initialize WAL sidecars on an inactive WAL-mode database', () => {
    const f = fixture();
    const appData = path.join(f.root, 'app-data');
    const profile = path.join(appData, 'Cindy');
    mkdirSync(profile, { recursive: true });
    const file = path.join(profile, 'cindy-account.db');
    execSqlite(file, 'PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT,status TEXT,source TEXT,working_dir TEXT,worktree_path TEXT,remote_host_id TEXT); PRAGMA wal_checkpoint(TRUNCATE);');
    if (existsSync(`${file}-wal`)) expect(statSync(`${file}-wal`).size).toBe(0);
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
    expect(readSessionView({ sessionEvidence: { appDataDir: appData } }).references).toEqual([]);
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
  });

  it('falls back to read-only node:sqlite without WAL sidecars when sqlite3 CLI is absent', () => {
    const f = fixture();
    const appData = path.join(f.root, 'app-data');
    const profile = path.join(appData, 'Cindy');
    const emptyBin = path.join(f.root, 'empty-bin');
    mkdirSync(profile, { recursive: true });
    mkdirSync(emptyBin, { recursive: true });
    const file = path.join(profile, 'cindy-account.db');
    execSqlite(file, "PRAGMA journal_mode=WAL; CREATE TABLE sessions(id TEXT,status TEXT,source TEXT,working_dir TEXT,worktree_path TEXT,remote_host_id TEXT); INSERT INTO sessions VALUES ('s1','archived','desktop','/repo/s1','/repo/s1',NULL); PRAGMA wal_checkpoint(TRUNCATE);");
    rmSync(`${file}-wal`, { force: true });
    rmSync(`${file}-shm`, { force: true });
    const oldPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const view = readSessionView({ sessionEvidence: { appDataDir: appData } });
      expect(view.references).toHaveLength(1);
      expect(view.references[0]).toMatchObject({ id: 's1', status: 'archived', source: 'desktop' });
      expect(existsSync(`${file}-wal`)).toBe(false);
      expect(existsSync(`${file}-shm`)).toBe(false);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe('historical worktree ownership', () => {
  function journalFixture(ephemeral = false) {
    const f = fixture();
    const repo = path.join(f.root, 'repo');
    mkdirSync(repo);
    const git = (...args) => {
      const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@test.invalid');
    git('commit', '--allow-empty', '-m', 'initial');
    const branch = 'cindy/task';
    git('branch', branch);
    const head = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const indexCommit = git('commit-tree', tree, '-p', head, '-m', 'Worktree index recovery');
    const commit = git('commit-tree', tree, '-p', head, '-p', indexCommit, '-m', 'Worktree content recovery');
    const target = path.join(repo, '.cindy-worktrees', 'task');
    const id = createHash('sha256').update(physicalPath(target)).digest('hex');
    const ref = `refs/cindy/worktree-recovery/${id}/123e4567-e89b-42d3-a456-426614174000`;
    git('update-ref', ref, commit);
    const appData = path.join(f.root, 'app-data');
    const journals = path.join(appData, 'Cindy', 'worktree-recycle');
    mkdirSync(journals, { recursive: true });
    const record = { version: 1, id, generation: 'generation-1', phase: 'removed', requestedAt: '2026-09-30T00:00:00Z',
      meta: { sessionId: 'owner', baseRepo: repo, path: target, branch, generation: 'generation-1', ephemeral },
      snapshot: { head, headRef: `refs/heads/${branch}`, tree, indexTree: tree, commit, ref } };
    const file = path.join(journals, `${id}.json`);
    writeFileSync(file, JSON.stringify(record));
    f.config.sessionEvidence.appDataDir = appData;
    return { ...f, repo, branch, head, target, git, file, record };
  }

  it('binds the exact repository, branch tip and real recovery snapshot to the original owner', () => {
    const f = journalFixture();
    const result = resolveHistoricalWorktreePaths({ repoRoot: f.repo, branch: f.branch, head: f.head }, f.config);
    expect(result.paths).toEqual([f.target]);
    expect(result.ownerSessionIds).toEqual(['owner']);
    expect(result.terminalEvidence).toHaveLength(1);
    const other = path.join(f.root, 'other'); mkdirSync(other);
    expect(resolveHistoricalWorktreePaths({ repoRoot: other, branch: f.branch, head: f.head }, f.config).paths).toEqual([]);
    f.git('commit', '--allow-empty', '-m', 'new generation');
    const next = f.git('rev-parse', 'HEAD'); f.git('update-ref', `refs/heads/${f.branch}`, next);
    expect(resolveHistoricalWorktreePaths({ repoRoot: f.repo, branch: f.branch, head: next }, f.config).paths).toEqual([]);
  });

  it('requires Git evidence and never promotes a pool checkpoint to terminal proof', () => {
    const f = journalFixture(true);
    const result = resolveHistoricalWorktreePaths({ repoRoot: f.repo, branch: f.branch, head: f.head }, f.config);
    expect(result.paths).toEqual([f.target]); expect(result.terminalEvidence).toEqual([]);
    f.record.snapshot.ref = f.record.snapshot.ref.replace('123e4567', '99999999');
    writeFileSync(f.file, JSON.stringify(f.record));
    expect(resolveHistoricalWorktreePaths({ repoRoot: f.repo, branch: f.branch, head: f.head }, f.config).paths).toEqual([]);
  });

  it('accepts verified missing-owner proof only with a complete, unoccupied view', () => {
    const f = journalFixture();
    const result = resolveHistoricalWorktreePaths({ repoRoot: f.repo, branch: f.branch, head: f.head }, f.config);
    f.config.sessionEvidence.ownerSessionIds = result.ownerSessionIds;
    f.config.sessionEvidence.terminalEvidence = JSON.parse(JSON.stringify(result.terminalEvidence));
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
    f.config.sessionEvidence.terminalEvidence = result.terminalEvidence;
    expect(inspectSessions([f.target], f.config).terminal).toBe(true);
    f.snapshot.livePaths.push(f.target);
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
    f.snapshot.livePaths.length = 0;
    f.snapshot.references.push(f.row('owner', 'active', { workingDir: null, worktreePath: null }));
    expect(inspectSessions([f.target], f.config).terminal).toBe(false);
  });
});

// Windows 无 POSIX uid / 0o700 / 0o600 权限位，生产代码 privateMetadata() 明确以 session-owner-binding-uid-unavailable 阻断。
describe.skipIf(process.platform === 'win32')('local recorded worktree ownership', () => {
  function bindingFixture() {
    const f = fixture();
    const repo = physicalPath(path.join(f.root, 'repo'));
    mkdirSync(repo);
    const git = (...args) => {
      const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@test.invalid');
    git('commit', '--allow-empty', '-m', 'initial');
    const branch = 'task/scoped-owner';
    const target = path.join(repo, '.worktrees', 'scoped-owner');
    git('worktree', 'add', '-b', branch, target);
    const head = git('rev-parse', `refs/heads/${branch}`);
    const commonDir = physicalPath(git('rev-parse', '--path-format=absolute', '--git-common-dir'));
    const runtime = path.join(physicalPath(f.root), 'runtime');
    mkdirSync(runtime, { mode: 0o700 });
    const file = path.join(runtime, 'owner-bindings.json');
    const stat = lstatSync(target);
    const binding = { repoRoot: repo, commonDir, branch, head, path: target, directoryIdentity: `${stat.dev}:${stat.ino}`,
      ownerSessionIds: [{ id: 'owner', database: path.join(physicalPath(f.root), 'cindy-owner.db') }],
      evidence: [{ sessionId: 'owner', messageId: 'recorded-tool-message', sha256: 'a'.repeat(64) }],
      verifiedAt: '2026-09-30T00:00:00Z', authorizationRef: 'user-request-pr48-pr49' };
    const config = { ...f.config, statePath: path.join(runtime, 'state.json') };
    const save = (value = { version: 1, bindings: [binding] }) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    save();
    const query = () => resolveRecordedOwnership({ repoRoot: repo, branch, head }, config);
    const scoped = () => {
      const resolved = query();
      return inspectSessions(resolved.paths.length ? resolved.paths : [target],
        { ...config, sessionEvidence: { ...config.sessionEvidence, ownerSessionIds: resolved.ownerSessionIds, terminalEvidence: resolved.terminalEvidence } });
    };
    f.snapshot.references.push(f.row('owner', 'active', { workingDir: repo, worktreePath: null,
      database: binding.ownerSessionIds[0].database }));
    return { ...f, repo, branch, head, commonDir, target, file, binding, config, git, save, query, scoped };
  }

  it('only identifies the exact real owner and never grants terminal evidence', () => {
    const f = bindingFixture();
    expect(f.query()).toEqual({ paths: [f.target], ownerSessionIds: f.binding.ownerSessionIds, terminalEvidence: [] });
    expect(f.scoped()).toMatchObject({ ok: true, terminal: false });
    for (const status of ['idle', 'done', 'closed', 'active']) {
      f.snapshot.references[0].status = status;
      expect(f.scoped().terminal).toBe(false);
    }
    for (const status of ['archived', 'deleted']) {
      f.snapshot.references[0].status = status;
      expect(f.scoped()).toMatchObject({ ok: true, terminal: true });
    }
    f.snapshot.references.length = 0;
    expect(f.scoped()).toMatchObject({ terminal: false, reason: 'session-owner-missing' });
  });

  it('continues checking every live shared reader and durable lease', () => {
    const f = bindingFixture();
    f.snapshot.references[0].status = 'archived';
    f.snapshot.references.push(f.row('reader', 'active', { workingDir: f.repo, worktreePath: null,
      extraDirs: JSON.stringify([`cindy-library:${f.target}`]) }));
    expect(f.scoped()).toMatchObject({ terminal: false, reason: 'session-still-referenced' });
    f.snapshot.references[1].status = 'deleted';
    expect(f.scoped().terminal).toBe(true);
    f.snapshot.livePaths.push(f.target);
    expect(f.scoped()).toMatchObject({ terminal: false, reason: 'session-still-referenced' });
  });

  it('does not carry owner proof across HEAD, repository or path reuse', () => {
    const f = bindingFixture();
    f.git('commit', '--allow-empty', '-m', 'next head');
    const next = f.git('rev-parse', 'HEAD');
    f.git('update-ref', `refs/heads/${f.branch}`, next);
    expect(f.query().paths).toEqual([]);
    expect(resolveRecordedOwnership({ repoRoot: f.repo, branch: f.branch, head: next }, f.config).paths).toEqual([]);
    f.git('update-ref', `refs/heads/${f.branch}`, f.head);
    f.binding.commonDir = path.join(f.repo, '.git', 'unrelated'); f.save();
    expect(f.query().paths).toEqual([]);
    f.binding.commonDir = f.commonDir; f.save();
    renameSync(f.target, `${f.target}-previous`);
    mkdirSync(f.target);
    expect(f.query()).toEqual({ paths: [], ownerSessionIds: [], terminalEvidence: [] });
  });

  it('requires private local metadata and rejects links and unknown schemas', () => {
    const f = bindingFixture();
    chmodSync(f.file, 0o644);
    expect(f.query).toThrow('session-owner-binding-permissions-invalid');
    chmodSync(f.file, 0o600);
    chmodSync(path.dirname(f.file), 0o755);
    expect(f.query).toThrow('session-owner-binding-permissions-invalid');
    chmodSync(path.dirname(f.file), 0o700);
    f.save({ version: 2, bindings: [f.binding] });
    expect(f.query).toThrow('session-owner-binding-schema-invalid');
    f.save({ version: 1, bindings: [{ ...f.binding, terminalEvidence: [{ status: 'archived' }] }] });
    expect(f.query).toThrow('session-owner-binding-schema-invalid');
    f.save();
    renameSync(f.file, `${f.file}.original`);
    symlinkSync(`${f.file}.original`, f.file);
    expect(f.query).toThrow('session-owner-binding-permissions-invalid');
  });

  it('rejects a linked task-state directory and incomplete proof metadata', () => {
    const f = bindingFixture();
    f.binding.evidence[0].sha256 = 'not-a-hash'; f.save();
    expect(f.query).toThrow('session-owner-binding-schema-invalid');
    f.binding.evidence[0].sha256 = 'a'.repeat(64); f.save();
    const runtime = path.dirname(f.file);
    renameSync(runtime, `${runtime}-original`);
    symlinkSync(`${runtime}-original`, runtime);
    expect(f.query).toThrow('session-owner-binding-permissions-invalid');
  });

  it('returns no binding for a missing file, missing branch or unproven missing directory', () => {
    const f = bindingFixture();
    renameSync(f.file, `${f.file}.original`);
    expect(f.query().paths).toEqual([]);
    renameSync(`${f.file}.original`, f.file);
    f.git('worktree', 'remove', f.target);
    expect(f.query().paths).toEqual([]);
    f.git('branch', '-D', f.branch);
    f.save({ version: 999, bindings: [f.binding] });
    expect(f.query()).toEqual({ paths: [], ownerSessionIds: [], terminalEvidence: [] });
  });

  it('follows a live reserved move only through the same private journal, Git registration and inode', () => {
    const f = bindingFixture();
    const digest = (value) => createHash('sha256').update(value).digest('hex');
    const generation = 'b'.repeat(64);
    const reserved = path.join(f.repo, '.cindy-worktrees', `.patrol-reserved-${generation.slice(0, 20)}-${digest(f.target).slice(0, 8)}`);
    mkdirSync(path.dirname(reserved));
    const move = { from: f.target, to: reserved, identity: f.binding.directoryIdentity, phase: 'reserved' };
    const resource = { repo: f.repo, branch: f.branch, head: f.head, generation, moves: [move] };
    const state = { version: 2, resources: { [digest(`${f.commonDir}\0${f.branch}`)]: resource } };
    const saveState = () => writeFileSync(f.config.statePath, JSON.stringify(state), { mode: 0o600 });
    saveState();
    f.git('worktree', 'move', f.target, reserved);
    expect(f.query()).toEqual({ paths: [f.target, reserved], ownerSessionIds: f.binding.ownerSessionIds, terminalEvidence: [] });
    expect(f.scoped().terminal).toBe(false);
    f.snapshot.references[0].status = 'archived';
    expect(f.scoped().terminal).toBe(true);
    move.identity = '0:0'; saveState();
    expect(f.query().paths).toEqual([]);
    move.identity = f.binding.directoryIdentity; resource.head = 'c'.repeat(40); saveState();
    expect(f.query().paths).toEqual([]);
    resource.head = f.head; saveState();
    renameSync(reserved, `${reserved}-previous`); mkdirSync(reserved);
    expect(f.query().paths).toEqual([]);
    rmdirSync(reserved); renameSync(`${reserved}-previous`, reserved);
    mkdirSync(f.target);
    expect(f.query().paths).toEqual([]);
    rmdirSync(f.target);
    chmodSync(f.config.statePath, 0o644);
    expect(f.query).toThrow('session-owner-binding-permissions-invalid');
    chmodSync(f.config.statePath, 0o600);
    f.git('worktree', 'remove', reserved);
    move.phase = 'removed'; saveState();
    expect(f.query().paths).toEqual([]);
  });
});

describe('local recorded worktree ownership on Windows', () => {
  it.runIf(process.platform === 'win32')('fails closed with session-owner-binding-uid-unavailable when owner-bindings.json exists', () => {
    const f = fixture();
    const repo = physicalPath(path.join(f.root, 'repo'));
    mkdirSync(repo);
    const git = (...args) => {
      const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@test.invalid');
    git('commit', '--allow-empty', '-m', 'initial');
    const branch = 'task/win-uid-check';
    git('branch', branch);
    const head = git('rev-parse', `refs/heads/${branch}`);
    const runtime = path.join(physicalPath(f.root), 'runtime');
    mkdirSync(runtime, { recursive: true });
    writeFileSync(path.join(runtime, 'owner-bindings.json'), JSON.stringify({ version: 1, bindings: [] }));
    const config = { ...f.config, statePath: path.join(runtime, 'state.json') };
    expect(() => resolveRecordedOwnership({ repoRoot: repo, branch, head }, config)).toThrow('session-owner-binding-uid-unavailable');
  });
});

describe('shared read-only sqlite opener for cross-platform readers (#33)', () => {
  const WAL_SCHEMA_SQL = `
    PRAGMA journal_mode = WAL;
    CREATE TABLE sessions (
      id TEXT, status TEXT, title TEXT, source TEXT, orca_role TEXT,
      pinned_at INTEGER, active_turn_started_at INTEGER, active_turn_pid INTEGER,
      last_turn_ended_at INTEGER, last_activity_at INTEGER, updated_at INTEGER, created_at INTEGER,
      working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT,
      extra_dirs TEXT, writable_dirs TEXT, pr_number INTEGER, pr_repo TEXT
    );
    CREATE TABLE messages (session_id TEXT, role TEXT, agent_meta TEXT, created_at INTEGER, content TEXT);
    CREATE TABLE schedules (id TEXT, target_session_id TEXT, status TEXT, persistent_session INTEGER, skip_log_session_id TEXT);
    CREATE TABLE schedule_runs (id TEXT, session_id TEXT, schedule_id TEXT, fired_at INTEGER, finished_at INTEGER, status TEXT);
    CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);
    CREATE TABLE orca_workers (session_id TEXT, team_id TEXT, status TEXT);
    CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT, status TEXT);
    CREATE TABLE bot_session_links (session_id TEXT);
  `;

  function createClosedWalDb(dir, name = 'cindy.db') {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const DatabaseSync = loadDatabaseSync();
    const db = new DatabaseSync(file);
    try {
      db.exec(WAL_SCHEMA_SQL);
      db.exec(`
        INSERT INTO sessions (id, status, title, source, working_dir, worktree_path, remote_host_id, updated_at)
        VALUES ('s-base', 'archived', 'base', 'desktop', '/repo/base', '/repo/base', NULL, 1000);
        INSERT INTO messages VALUES ('s-base', 'user', '{"origin":{"kind":"dispatch"}}', 1, 'start');
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
    } finally {
      db.close();
    }
    expect(readdirSync(dir)).toEqual([name]);
    return file;
  }

  it('SC1: reads a closed WAL database without leaving -wal or -shm sidecars', async () => {
    const f = fixture();

    const schemaDir = path.join(f.root, 'wal-closed-schema');
    const schemaDb = createClosedWalDb(schemaDir);
    const schema = await verifyCindySessionsSchema(schemaDb);
    expect(schema).toMatchObject({ ok: true, empty: false, schemaCompatible: true });
    expect(readdirSync(schemaDir)).toEqual(['cindy.db']);

    const crossDir = path.join(f.root, 'wal-closed-cross');
    const crossDb = createClosedWalDb(crossDir);
    const cross = await readSessionsCrossPlatform(crossDb);
    expect(cross.ok).toBe(true);
    expect(cross.rows.map((r) => r.id)).toEqual(['s-base']);
    expect(readdirSync(crossDir)).toEqual(['cindy.db']);

    const factsDir = path.join(f.root, 'wal-closed-facts');
    const factsDb = createClosedWalDb(factsDir);
    const factsRes = await readSessionFacts([factsDb], ['s-base']);
    expect(factsRes.ok).toBe(true);
    expect(factsRes.facts.get('s-base')).toMatchObject({
      origin: 'dispatch',
      session: expect.objectContaining({ id: 's-base', status: 'archived' }),
    });
    expect(readdirSync(factsDir)).toEqual(['cindy.db']);
  });

  it('SC2: reads newly committed rows from an active non-empty -wal before checkpoint', async () => {
    const f = fixture();
    const dbDir = path.join(f.root, 'wal-active');
    mkdirSync(dbDir, { recursive: true });
    const file = path.join(dbDir, 'cindy.db');
    const DatabaseSync = loadDatabaseSync();
    const writer = new DatabaseSync(file);
    try {
      writer.exec(WAL_SCHEMA_SQL);
      writer.exec(`
        INSERT INTO sessions (id, status, title, source, working_dir, worktree_path, remote_host_id, updated_at)
        VALUES ('s-base', 'archived', 'base', 'desktop', '/repo/base', '/repo/base', NULL, 1000);
        PRAGMA wal_checkpoint(TRUNCATE);
        PRAGMA wal_autocheckpoint = 0;
        INSERT INTO sessions (id, status, title, source, working_dir, worktree_path, remote_host_id, updated_at)
        VALUES ('s-wal-live', 'active', 'live', 'desktop', '/repo/live', '/repo/live', NULL, 2000);
        INSERT INTO messages VALUES ('s-wal-live', 'user', '{"origin":{"kind":"dispatch"}}', 2, 'live');
      `);
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
      expect(existsSync(`${file}-shm`)).toBe(true);

      const schema = await verifyCindySessionsSchema(file);
      expect(schema).toMatchObject({ ok: true, empty: false, schemaCompatible: true });

      const cross = await readSessionsCrossPlatform(file);
      expect(cross.ok).toBe(true);
      expect(cross.rows.map((r) => r.id).sort()).toEqual(['s-base', 's-wal-live']);

      const factsRes = await readSessionFacts([file], ['s-base', 's-wal-live']);
      expect(factsRes.ok).toBe(true);
      expect(factsRes.facts.get('s-wal-live')).toMatchObject({
        origin: 'dispatch',
        session: expect.objectContaining({ id: 's-wal-live', status: 'active' }),
      });
    } finally {
      writer.close();
    }
  });

  it('SC3: fails closed on non-empty -journal or non-empty -wal without -shm, and preserves schema error classification', async () => {
    const f = fixture();

    // 1. Non-empty -journal -> session-database-recovery-required
    const journalDir = path.join(f.root, 'with-journal');
    const journalDb = createClosedWalDb(journalDir);
    writeFileSync(`${journalDb}-journal`, Buffer.alloc(512, 0xaa));
    expect(await verifyCindySessionsSchema(journalDb)).toEqual({ ok: false, reason: 'session-database-recovery-required' });
    expect(await readSessionsCrossPlatform(journalDb)).toEqual({ ok: false, reason: 'session-database-recovery-required', rows: [] });
    const journalFacts = await readSessionFacts([journalDb], ['s-base']);
    expect(journalFacts.ok).toBe(false);
    expect(journalFacts.reason).toBe('session-database-recovery-required');
    expect(journalFacts.facts.size).toBe(0);

    // 2. Non-empty -wal without -shm -> session-wal-index-missing
    const noShmDir = path.join(f.root, 'wal-without-shm');
    const noShmDb = createClosedWalDb(noShmDir);
    writeFileSync(`${noShmDb}-wal`, Buffer.alloc(512, 0xbb));
    expect(existsSync(`${noShmDb}-shm`)).toBe(false);
    expect(await verifyCindySessionsSchema(noShmDb)).toEqual({ ok: false, reason: 'session-wal-index-missing' });
    expect(await readSessionsCrossPlatform(noShmDb)).toEqual({ ok: false, reason: 'session-wal-index-missing', rows: [] });
    const noShmFacts = await readSessionFacts([noShmDb], ['s-base']);
    expect(noShmFacts.ok).toBe(false);
    expect(noShmFacts.reason).toBe('session-wal-index-missing');
    expect(noShmFacts.facts.size).toBe(0);
    expect(existsSync(`${noShmDb}-shm`)).toBe(false);

    // 3. Preserved error classification (corrupt, missing, empty)
    const corruptDb = path.join(f.root, 'corrupt.db');
    writeFileSync(corruptDb, 'not a sqlite database');
    expect(await verifyCindySessionsSchema(corruptDb)).toMatchObject({ ok: false, reason: 'session-database-invalid' });

    const missingDb = path.join(f.root, 'missing.db');
    expect(await verifyCindySessionsSchema(missingDb)).toMatchObject({ ok: false, reason: 'session-database-unreadable' });

    const emptyDb = path.join(f.root, 'empty.db');
    writeFileSync(emptyDb, '');
    expect(await verifyCindySessionsSchema(emptyDb)).toEqual({ ok: true, empty: true, columns: [], schemaCompatible: true });
    writeFileSync(`${emptyDb}-wal`, Buffer.alloc(64, 0xcc));
    writeFileSync(`${emptyDb}-shm`, Buffer.alloc(64, 0xdd));
    expect(await verifyCindySessionsSchema(emptyDb)).toEqual({ ok: false, reason: 'session-database-unreadable' });
  });

  it('TOCTOU: fails closed with session-catalog-changed when -wal is written between inspect and read completion', async () => {
    const f = fixture();
    const DatabaseSync = loadDatabaseSync();

    // Helper: opens a live WAL writer that updates s-base -> active without checkpointing, leaving non-empty -wal.
    const commitWalDuringRead = (dbFile, statement = "UPDATE sessions SET status = 'active' WHERE id = 's-base';") => {
      const writer = new DatabaseSync(dbFile);
      writer.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${statement}`);
      expect(statSync(`${dbFile}-wal`).size).toBeGreaterThan(0);
      return writer;
    };

    // 1. verifyCindySessionsSchema (non-empty DB)
    const schemaDb = createClosedWalDb(path.join(f.root, 'toctou-schema'));
    let writer;
    try {
      const res = await verifyCindySessionsSchema(schemaDb, {
        afterInspect: (dbFile, snap) => {
          expect(snap.immutable).toBe(true);
          writer = commitWalDuringRead(dbFile);
        },
      });
      expect(res).toEqual({ ok: false, reason: 'session-catalog-changed' });
    } finally {
      writer?.close();
    }

    // 2. verifyCindySessionsSchema (before.size === 0 empty DB branch)
    const emptyDb = path.join(f.root, 'toctou-empty.db');
    writeFileSync(emptyDb, '');
    const emptyRes = await verifyCindySessionsSchema(emptyDb, {
      afterInspect: (dbFile, snap) => {
        expect(snap.immutable).toBe(true);
        writeFileSync(`${dbFile}-wal`, Buffer.alloc(64, 0xee));
      },
    });
    expect(emptyRes).toEqual({ ok: false, reason: 'session-catalog-changed' });

    // 3. readSessionsCrossPlatform (must not return stale archived row)
    const crossDb = createClosedWalDb(path.join(f.root, 'toctou-cross'));
    writer = undefined;
    try {
      const res = await readSessionsCrossPlatform(crossDb, {
        afterInspect: (dbFile, snap) => {
          expect(snap.immutable).toBe(true);
          writer = commitWalDuringRead(dbFile);
        },
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('session-catalog-changed');
      expect(res.rows).toEqual([]);
    } finally {
      writer?.close();
    }

    // 4. readSessionFacts (both existing row updated in -wal, and missing row inserted in -wal)
    const factsDb = createClosedWalDb(path.join(f.root, 'toctou-facts'));
    writer = undefined;
    try {
      const res = await readSessionFacts([factsDb], ['s-base'], {
        afterInspect: (dbFile, snap) => {
          expect(snap.immutable).toBe(true);
          writer = commitWalDuringRead(dbFile);
        },
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('session-catalog-changed');
      expect(res.facts.size).toBe(0);
    } finally {
      writer?.close();
    }

    const factsMissDb = createClosedWalDb(path.join(f.root, 'toctou-facts-miss'));
    writer = undefined;
    try {
      const res = await readSessionFacts([factsMissDb], ['s-new'], {
        afterInspect: (dbFile, snap) => {
          expect(snap.immutable).toBe(true);
          writer = commitWalDuringRead(
            dbFile,
            "INSERT INTO sessions (id, status, title, source, working_dir, worktree_path, remote_host_id, updated_at) VALUES ('s-new', 'active', 'new', 'desktop', '/repo/new', '/repo/new', NULL, 2000);",
          );
        },
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe('session-catalog-changed');
      expect(res.facts.size).toBe(0);
    } finally {
      writer?.close();
    }
  });
});
