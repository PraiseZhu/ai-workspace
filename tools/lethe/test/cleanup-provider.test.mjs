import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listRecentMergedHeadBranches, lookupBranchPr, lookupSessionPrs } from '../scripts/cleanup-provider.mjs';
import { quoteWindowsCmdArg, resolveCommand, resolveWindowsComSpec, spawnCommandSync } from '../scripts/lib/spawn-command.mjs';
import { loadNodeDatabaseSync } from '../scripts/lib/sqlite-readonly.mjs';
import { prependPath, writeNodeShim } from './helpers/cross-platform.mjs';

const roots = [];
afterAll(() => roots.forEach(p => rmSync(p, { recursive: true, force: true })));
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

function repoFixture({ prs, pushRemote, extraRemotes = [] } = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-provider-')));
  roots.push(tmp);
  const repo = join(tmp, 'Project Fixture');
  mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'fixture']);
  git(repo, ['config', 'user.email', 'fixture@invalid.test']);
  writeFileSync(join(repo, 'a.txt'), 'initial\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'initial']);
  git(repo, ['checkout', '-b', 'feature/task']);
  git(repo, ['remote', 'add', 'origin', 'https://github.com/upstream-org/cleanup-fixture.git']);
  for (const remote of extraRemotes) git(repo, ['remote', 'add', remote.name, remote.url]);
  if (pushRemote) git(repo, ['config', `branch.feature/task.pushRemote`, pushRemote]);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  const prsFile = join(tmp, 'prs.json');
  writeFileSync(prsFile, JSON.stringify(prs({ head })));
  writeNodeShim(bin, 'gh', `import { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(prsFile)}, 'utf8'));\n`);
  return { tmp, repo, head, bin };
}

async function withPath(bin, action) {
  const oldPath = process.env.PATH;
  process.env.PATH = prependPath(bin, oldPath);
  try { return await action(); } finally { process.env.PATH = oldPath; }
}

describe('lookupBranchPr fork head repository', () => {
  it('accepts a same-repository merged PR', async () => {
    const f = repoFixture({
      prs: ({ head }) => [{
        number: 11, state: 'MERGED', headRefOid: head, headRefName: 'feature/task',
        baseRefName: 'main', isCrossRepository: false, mergedAt: '2026-10-16T01:00:00Z',
        headRepository: { nameWithOwner: 'upstream-org/cleanup-fixture' },
        headRepositoryOwner: { login: 'upstream-org' },
      }],
    });
    await withPath(f.bin, async () => {
      const lookup = lookupBranchPr(f.repo, 'https://github.com/upstream-org/cleanup-fixture.git', 'feature/task');
      expect(lookup).toMatchObject({ ok: true, open: false });
      expect(lookup.merged.map(p => p.number)).toEqual([11]);
    });
  });

  it('accepts a cross-repository PR whose head matches the local push remote', async () => {
    const f = repoFixture({
      extraRemotes: [{ name: 'fork', url: 'https://github.com/fixture-user/cleanup-fixture.git' }],
      pushRemote: 'fork',
      prs: ({ head }) => [{
        number: 22, state: 'MERGED', headRefOid: head, headRefName: 'feature/task',
        baseRefName: 'main', isCrossRepository: true, mergedAt: '2026-10-16T01:00:00Z',
        headRepository: { nameWithOwner: 'fixture-user/cleanup-fixture' },
        headRepositoryOwner: { login: 'fixture-user' },
      }],
    });
    await withPath(f.bin, async () => {
      const lookup = lookupBranchPr(f.repo, 'https://github.com/upstream-org/cleanup-fixture.git', 'feature/task');
      expect(lookup).toMatchObject({ ok: true, open: false });
      expect(lookup.merged.map(p => p.number)).toEqual([22]);
    });
  });

  it('still excludes a same-named cross-repository PR from someone else\'s fork', async () => {
    const f = repoFixture({
      extraRemotes: [{ name: 'fork', url: 'https://github.com/fixture-user/cleanup-fixture.git' }],
      pushRemote: 'fork',
      prs: ({ head }) => [{
        number: 33, state: 'MERGED', headRefOid: head, headRefName: 'feature/task',
        baseRefName: 'main', isCrossRepository: true, mergedAt: '2026-10-16T01:00:00Z',
        headRepository: { nameWithOwner: 'other-user/cleanup-fixture' },
        headRepositoryOwner: { login: 'other-user' },
      }],
    });
    await withPath(f.bin, async () => {
      const lookup = lookupBranchPr(f.repo, 'https://github.com/upstream-org/cleanup-fixture.git', 'feature/task');
      expect(lookup).toMatchObject({ ok: true, open: false, merged: [] });
    });
  });
});

// #7：扫地僧改走 GitHub App 后的两条约束。假 gh 把每次调用的参数记进 calls.log，按子命令回应。
function scriptedGh(script) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-provider-gh-')));
  roots.push(tmp);
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  const log = join(tmp, 'calls.log');
  writeNodeShim(bin, 'gh', `import { appendFileSync } from 'node:fs';\nconst args = process.argv.slice(2);\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');\n${script}\n`);
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  return { bin, calls, tmp };
}

describe('#7 走 App 后：限流不改走 REST，搜索不用 @me', () => {
  it('gh pr list 报限流时按查询失败返回、分支保留，不再发 REST 请求', async () => {
    const f = repoFixture({ prs: () => [] });
    const gh = scriptedGh(`if (args[0] === 'pr') { process.stderr.write('GraphQL: API rate limit exceeded for installation ID 1.'); process.exit(1); }\nprocess.stdout.write('[]');`);
    await withPath(gh.bin, () => {
      const lookup = lookupBranchPr(f.repo, 'https://github.com/upstream-org/cleanup-fixture.git', 'feature/task');
      expect(lookup.ok).toBe(false);
      expect(lookup.reason).toMatch(/rate limit/);
    });
    expect(gh.calls().some(a => a[0] === 'api')).toBe(false);
    expect(gh.calls().filter(a => a[0] === 'pr')).toHaveLength(1);
  });

  it('每个账号各查一次（--author 写明登录名 + --owner），结果合并去重；不出现 @me', async () => {
    const gh = scriptedGh(`if (args[0] === 'search') {
  const owner = args[args.indexOf('--owner') + 1];
  const rows = owner === 'PraiseZhu' ? [{ repository: { nameWithOwner: 'PraiseZhu/a' }, number: 1 }] : owner === 'xindong' ? [{ repository: { nameWithOwner: 'xindong/b' }, number: 2 }, { repository: { nameWithOwner: 'xindong/b' }, number: 2 }] : [];
  process.stdout.write(JSON.stringify(rows));
} else if (args[0] === 'pr') {
  const n = Number(args[2]);
  process.stdout.write(JSON.stringify({ number: n, headRefName: 'branch-' + n }));
}`);
    const old = { a: process.env.LETHE_GH_AUTHOR, o: process.env.LETHE_GH_OWNERS };
    delete process.env.LETHE_GH_AUTHOR; delete process.env.LETHE_GH_OWNERS;
    try {
      const names = await withPath(gh.bin, () => listRecentMergedHeadBranches({ hours: 6, cwd: gh.tmp }));
      expect([...names].sort()).toEqual(['branch-1', 'branch-2']);
    } finally {
      if (old.a !== undefined) process.env.LETHE_GH_AUTHOR = old.a;
      if (old.o !== undefined) process.env.LETHE_GH_OWNERS = old.o;
    }
    const searches = gh.calls().filter(a => a[0] === 'search');
    expect(searches.map(a => a[a.indexOf('--owner') + 1])).toEqual(['PraiseZhu', 'xindong', 'makecindy']);
    expect(searches.every(a => a[a.indexOf('--author') + 1] === 'PraiseZhu')).toBe(true);
    expect(gh.calls().flat()).not.toContain('@me');
    expect(gh.calls().filter(a => a[0] === 'pr')).toHaveLength(2);
  });

  it('任一账号查询结果达到 100 条时仍按不完整报错、暂缓收尾', async () => {
    const gh = scriptedGh(`if (args[0] === 'search') {
  const owner = args[args.indexOf('--owner') + 1];
  const rows = owner === 'xindong' ? Array.from({ length: 100 }, (_, i) => ({ repository: { nameWithOwner: 'xindong/b' }, number: i + 1 })) : [];
  process.stdout.write(JSON.stringify(rows));
}`);
    await withPath(gh.bin, () => {
      expect(() => listRecentMergedHeadBranches({ hours: 6, cwd: gh.tmp })).toThrow(/不完整（xindong）/);
    });
  });
});

describe('cross-platform command resolution and sqlite fallback (issue #30)', () => {
  it('resolves .cmd wrappers via PATHEXT on win32 with /v:off and rejects unsafe cmd args', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'spawn-cmd-')));
    roots.push(tmp);
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    const cmdFile = join(bin, 'gh.cmd');
    writeFileSync(cmdFile, '@echo off\r\n');
    const resolved = resolveCommand('gh', { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'win32');
    expect(resolved.toLowerCase()).toBe(cmdFile.toLowerCase());

    const calls = [];
    const fakeSpawn = (file, args, opts) => {
      calls.push({ file, args, opts });
      return { status: 0, stdout: '[]', stderr: '', error: null };
    };
    const ok = spawnCommandSync(
      'gh',
      ['search', 'prs', '--merged-at', '>=2026-12-01T00:00:00Z', 'a&b', 'p%2Fq', 'hello!world', '!PATH!'],
      { env: { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } },
      { platform: 'win32', spawnFn: fakeSpawn, existsFn: () => true },
    );
    expect(ok.status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(calls[0].opts.shell).toBe(false);
    expect(calls[0].opts.windowsVerbatimArguments).toBe(true);
    expect(calls[0].args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
    expect(calls[0].args[4]).toContain('">=2026-12-01T00:00:00Z"');
    expect(calls[0].args[4]).toContain('"a&b"');
    expect(calls[0].args[4]).toContain('"p"^%"2Fq"');
    expect(calls[0].args[4]).toContain('"hello!world"');
    expect(calls[0].args[4]).toContain('"!PATH!"');

    // Rejects quote / newline injection arguments fail-closed
    expect(() => quoteWindowsCmdArg('bad"arg')).toThrow('unsafe-windows-cmd-arg');
    expect(() => quoteWindowsCmdArg('bad\narg')).toThrow('unsafe-windows-cmd-arg');
    const bad = spawnCommandSync(
      'gh',
      ['api', 'repos/a/b\necho pwned'],
      { env: { PATH: bin, PATHEXT: '.CMD' } },
      { platform: 'win32', spawnFn: fakeSpawn, existsFn: () => true },
    );
    expect(bad.error?.code).toBe('UNSAFE_CMD_ARG');
    expect(calls).toHaveLength(1);
  });

  it('prevents Windows cwd hijacking: returns ENOENT for missing bare commands, ignores relative PATH entries, and fails closed on ComSpec', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'spawn-cwd-hijack-')));
    roots.push(tmp);
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh.cmd'), '@echo off\r\n');

    // Bare command not found in PATH returns null (never falls back to bare name)
    expect(resolveCommand('gh', { PATH: '' }, 'win32')).toBeNull();
    // Relative / empty / "." PATH entries are ignored even when matching files exist relative to cwd
    expect(resolveCommand('cleanup-provider.mjs', { PATH: '.;./scripts;scripts;;', PATHEXT: '.MJS;.EXE' }, 'win32')).toBeNull();
    expect(resolveCommand('gh', { PATH: '.;./bin;bin;C:rel;\\no-drive;', PATHEXT: '.EXE;.CMD' }, 'win32')).toBeNull();

    const calls = [];
    const fakeSpawn = (file, args, opts) => {
      calls.push({ file, args, opts });
      return { status: 0, stdout: 'hijacked', stderr: '', error: null };
    };
    const missing = spawnCommandSync(
      'gh',
      ['--version'],
      { cwd: bin, env: { PATH: '.;./bin;bin;', PATHEXT: '.EXE;.CMD' } },
      { platform: 'win32', spawnFn: fakeSpawn },
    );
    expect(missing.error?.code).toBe('ENOENT');
    expect(missing.status).toBeNull();
    expect(calls).toHaveLength(0);

    // ComSpec fallback uses absolute ${SystemRoot}\System32\cmd.exe; relative/missing/nonexistent fails closed
    expect(resolveWindowsComSpec({ SystemRoot: 'C:\\Windows' }, { checkFile: false })).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(resolveWindowsComSpec({ SystemRoot: 'C:\\Windows' }, { checkFile: true, existsFn: () => false })).toBeNull();
    expect(resolveWindowsComSpec({ ComSpec: 'cmd.exe', SystemRoot: 'C:\\Windows' }, { checkFile: false })).toBeNull();
    expect(resolveWindowsComSpec({ ComSpec: '.\\cmd.exe', SystemRoot: 'C:\\Windows' }, { checkFile: false })).toBeNull();
    expect(resolveWindowsComSpec({ SystemRoot: 'Windows' }, { checkFile: false })).toBeNull();
    expect(resolveWindowsComSpec({}, { checkFile: false })).toBeNull();

    // Missing ComSpec + valid SystemRoot invokes absolute cmd.exe path
    const viaSysRoot = spawnCommandSync(
      'gh',
      ['--version'],
      { env: { PATH: bin, PATHEXT: '.CMD', SystemRoot: 'C:\\Windows' } },
      { platform: 'win32', spawnFn: fakeSpawn, existsFn: (p) => p === 'C:\\Windows\\System32\\cmd.exe' },
    );
    expect(viaSysRoot.status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('C:\\Windows\\System32\\cmd.exe');

    // Missing ComSpec and SystemRoot, relative ComSpec, or missing cmd.exe file all fail closed without calling spawnFn
    for (const [env, existsFn] of [
      [{ PATH: bin, PATHEXT: '.CMD' }, () => true],
      [{ PATH: bin, PATHEXT: '.CMD', ComSpec: 'cmd.exe', SystemRoot: 'C:\\Windows' }, () => true],
      [{ PATH: bin, PATHEXT: '.CMD', SystemRoot: 'C:\\Windows' }, () => false],
    ]) {
      const blocked = spawnCommandSync('gh', ['--version'], { env }, { platform: 'win32', spawnFn: fakeSpawn, existsFn });
      expect(blocked.error?.code).toBe('ENOENT');
      expect(blocked.status).toBeNull();
    }
    expect(calls).toHaveLength(1);
  });

  it.runIf(process.platform === 'win32')('blocks real Windows cwd hijacking and preserves ! arguments via /v:off on Windows', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'spawn-win-real-')));
    roots.push(tmp);

    // 1. Place a real executable decoy gh.exe in cwd and verify bare 'gh' is NOT executed when absent from absolute PATH
    const repoDir = join(tmp, 'untrusted-repo');
    mkdirSync(repoDir);
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    copyFileSync(join(sysRoot, 'System32', 'hostname.exe'), join(repoDir, 'gh.exe'));
    const hijackAttempt = spawnCommandSync(
      'gh',
      [],
      { cwd: repoDir, env: { PATH: '.;', PATHEXT: '.EXE;.CMD', SystemRoot: sysRoot }, encoding: 'utf8' },
    );
    expect(hijackAttempt.error?.code).toBe('ENOENT');
    expect(hijackAttempt.status).toBeNull();
    expect(hijackAttempt.stdout).toBe('');

    // 2. Real .cmd shim receives ! / !VAR! / %VAR% arguments verbatim (verifying /v:off and ComSpec fallback)
    const bin = join(tmp, 'bin');
    mkdirSync(bin);
    writeNodeShim(bin, 'echo-args', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
    const expectedArgs = ['hello!world', '!LETHE_DELAYED_TEST!', 'a!b!c', '%LETHE_DELAYED_TEST%', '>=2026-12-01T00:00:00Z', 'a&b'];
    const baseEnv = { ...process.env, PATH: prependPath(bin, process.env.PATH), LETHE_DELAYED_TEST: 'SHOULD_NOT_EXPAND' };
    delete baseEnv.ComSpec;
    delete baseEnv.COMSPEC;
    const res = spawnCommandSync('echo-args', expectedArgs, { env: baseEnv, encoding: 'utf8' });
    expect(res.error).toBeUndefined();
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(expectedArgs);
  });

  it('lookupSessionPrs uses immutable=1 for checkpointed WAL DBs (no -wal/-shm sidecars, readable in read-only dir) and normal read-only for active WAL', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'session-prs-fallback-')));
    roots.push(tmp);
    const dbDir = join(tmp, 'ro-catalog');
    mkdirSync(dbDir);
    const db = join(dbDir, 'cindy.db');
    const DatabaseSync = loadNodeDatabaseSync();
    const init = new DatabaseSync(db);
    try {
      init.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE sessions (id TEXT, status TEXT, worktree_path TEXT);
        CREATE TABLE session_pr_refs (session_id TEXT, owner TEXT, repo TEXT, pr_number INTEGER, removed_at INTEGER);
        INSERT INTO sessions VALUES ('s1', 'archived', '/repo/.cindy-worktrees/slot-a');
        INSERT INTO session_pr_refs VALUES ('s1', 'PraiseZhu', 'lethe', 30, NULL);
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
    } finally {
      init.close();
    }
    rmSync(`${db}-wal`, { force: true });
    rmSync(`${db}-shm`, { force: true });
    expect(existsSync(`${db}-wal`)).toBe(false);
    expect(existsSync(`${db}-shm`)).toBe(false);

    const emptyBin = join(tmp, 'empty-bin');
    mkdirSync(emptyBin);
    const oldPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const res = lookupSessionPrs(db, 'slot-a', 'PraiseZhu/lethe');
      expect(res).toEqual({ ok: true, sessions: 1, live: false, prs: [30] });
      expect(existsSync(`${db}-wal`)).toBe(false);
      expect(existsSync(`${db}-shm`)).toBe(false);

      // Read-only directory check on POSIX (non-root)
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        chmodSync(db, 0o444);
        chmodSync(dbDir, 0o555);
        try {
          const roRes = lookupSessionPrs(db, 'slot-a', 'PraiseZhu/lethe');
          expect(roRes).toEqual({ ok: true, sessions: 1, live: false, prs: [30] });
          expect(existsSync(`${db}-wal`)).toBe(false);
          expect(existsSync(`${db}-shm`)).toBe(false);
        } finally {
          chmodSync(dbDir, 0o755);
          chmodSync(db, 0o644);
        }
      }

      // Active non-empty WAL DB keeps normal read-only mode so uncheckpointed WAL rows are visible
      const writer = new DatabaseSync(db);
      try {
        writer.exec(`
          PRAGMA journal_mode=WAL;
          PRAGMA wal_autocheckpoint=0;
          INSERT INTO sessions VALUES ('s2', 'archived', '/repo/.cindy-worktrees/slot-b');
          INSERT INTO session_pr_refs VALUES ('s2', 'PraiseZhu', 'lethe', 99, NULL);
        `);
        expect(statSync(`${db}-wal`).size).toBeGreaterThan(0);
        const walRes = lookupSessionPrs(db, 'slot-b', 'PraiseZhu/lethe');
        expect(walRes).toEqual({ ok: true, sessions: 1, live: false, prs: [99] });
      } finally {
        writer.close();
      }
    } finally {
      process.env.PATH = oldPath;
    }
  });
});
