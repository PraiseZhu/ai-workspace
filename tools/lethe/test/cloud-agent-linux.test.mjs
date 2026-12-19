import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXCLUDED_REPO_SCAN_PATTERNS,
  isExcludedRepoScanPath,
  normalizePathForCompare,
} from '../scripts/lib/cindy-profile.mjs';
import { companyGitHost } from '../scripts/lib/local-values.mjs';
import { isBenignLsofStderr } from '../scripts/lib/lsof-parse.mjs';
import {
  buildNodeSqliteProbeExpr,
  MIN_NODE_SQLITE_MAJOR,
  readCindyWorkspacePaths,
} from '../scripts/lib/sqlite-readonly.mjs';
import {
  buildLinuxExecPrefix,
  buildNodeResolverSnippet,
  computeScriptsDigest,
  DEFAULT_THIN_AGENT_REL_DIR,
  remoteThinAgentDir,
  remoteThinScriptPath,
  syncThinAgent,
  validateServiceUser,
} from '../scripts/lib/thin-agent-sync.mjs';
import {
  buildProcessOccupancyProbe,
  collectInventory,
  discoverWorkspaceRepos,
  executePlan,
} from '../scripts/lethe-agent.mjs';
import {
  checkFilesOpenViaLsofBatch,
  inspectOrphanProcesses,
  inspectZombieTmux,
  isProtectedCliPath,
  PROTECTED_PROCESS_RE,
  reclaimCliSessions,
  scanCliSessions,
} from '../scripts/cli-session-reclaim.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const temps = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  writeFileSync(join(repoDir, 'README.md'), '# demo\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
}

function touchAgedFile(filePath, content, ageDays, nowMs) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, content);
  const t = new Date(nowMs - ageDays * 86_400_000);
  utimesSync(filePath, t, t);
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

describe('sqlite-readonly extensions', () => {
  it('exposes MIN_NODE_SQLITE_MAJOR=22 and a single-line probe expression passing on Node >= 22', () => {
    expect(MIN_NODE_SQLITE_MAJOR).toBe(22);
    const expr = buildNodeSqliteProbeExpr();
    expect(expr).not.toContain('\n');
    expect(expr).not.toContain("'");
    const res = spawnSync(process.execPath, ['-e', expr], { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
  });

  it('reads deduplicated absolute workspace paths from projects + sessions and handles missing tables/columns safely', () => {
    const dir = makeTempDir('lethe-ws-db-');

    // 1. Full schema with projects + sessions
    const fullDb = join(dir, 'full.db');
    const db1 = new DatabaseSync(fullDb);
    db1.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT);');
    db1.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, working_dir TEXT, worktree_path TEXT);');
    db1.prepare('INSERT INTO projects (id, path) VALUES (?, ?)').run('p1', '/home/cindy/projects/alpha');
    db1.prepare('INSERT INTO projects (id, path) VALUES (?, ?)').run('p2', 'relative/ignored');
    db1.prepare('INSERT INTO sessions (id, status, working_dir, worktree_path) VALUES (?, ?, ?, ?)')
      .run('s1', 'active', '/home/cindy/projects/alpha', '/home/cindy/projects/alpha/.cindy-worktrees/wt1');
    db1.prepare('INSERT INTO sessions (id, status, working_dir, worktree_path) VALUES (?, ?, ?, ?)')
      .run('s2', 'archived', '/home/cindy/work/beta', '');
    db1.close();

    const r1 = readCindyWorkspacePaths(fullDb);
    expect(r1.ok).toBe(true);
    expect(r1.paths).toEqual([
      '/home/cindy/projects/alpha',
      '/home/cindy/projects/alpha/.cindy-worktrees/wt1',
      '/home/cindy/work/beta',
    ]);
    // Immutable read must not create -wal or -shm sidecars
    expect(existsSync(`${fullDb}-wal`)).toBe(false);
    expect(existsSync(`${fullDb}-shm`)).toBe(false);

    // 2. Missing projects table and missing worktree_path column
    const minimalDb = join(dir, 'minimal.db');
    const db2 = new DatabaseSync(minimalDb);
    db2.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT);');
    db2.prepare('INSERT INTO sessions (id, working_dir) VALUES (?, ?)').run('s1', '/home/cindy/only-sessions');
    db2.close();
    const r2 = readCindyWorkspacePaths(minimalDb);
    expect(r2).toEqual({ ok: true, paths: ['/home/cindy/only-sessions'] });

    // 3. Corrupt / missing DB fails closed without throwing
    const badDb = join(dir, 'corrupt.db');
    writeFileSync(badDb, 'not a sqlite file');
    const r3 = readCindyWorkspacePaths(badDb);
    expect(r3.ok).toBe(false);
    expect(r3.paths).toEqual([]);

    const r4 = readCindyWorkspacePaths(join(dir, 'nonexistent.db'));
    expect(r4.ok).toBe(false);
    expect(r4.paths).toEqual([]);
  });
});

describe('local-values companyGitHost override', () => {
  it('prefers opts.companyGitHost then LETHE_COMPANY_GIT_HOST without reading local-values.json', () => {
    const missingFile = join(makeTempDir('lethe-lv-'), 'missing.json');
    expect(companyGitHost({
      companyGitHost: '  git.arg.invalid  ',
      env: { AI_WORKSPACE_LOCAL_VALUES: missingFile, LETHE_COMPANY_GIT_HOST: 'git.env.invalid' },
    })).toBe('git.arg.invalid');

    expect(companyGitHost({
      env: { AI_WORKSPACE_LOCAL_VALUES: missingFile, LETHE_COMPANY_GIT_HOST: '  git.env.invalid  ' },
    })).toBe('git.env.invalid');

    expect(() => companyGitHost({
      env: { AI_WORKSPACE_LOCAL_VALUES: missingFile, LETHE_COMPANY_GIT_HOST: '   ' },
    })).toThrow(/缺本机配置/);
  });
});

describe('cindy-profile repo scan exclusions', () => {
  it('excludes cache, codex memories_v2, config, lethe thin-agent, system dirs, worktrees, and forbidden paths', () => {
    expect(EXCLUDED_REPO_SCAN_PATTERNS.length).toBeGreaterThan(0);
    const shouldExclude = [
      '/home/cindy/.cache/uv/sdists-v11/.git',
      '/home/cindy/.codex/memories_v2',
      '/home/cindy/.codex/memories_v2/nested',
      '/home/cindy/.config/CindyGlobal',
      '/home/cindy/.local/share/lethe/scripts',
      '/usr/local/lib/node_modules',
      '/var/log/syslog',
      '/home/cindy/projects/app/.worktrees/wt1',
      '/home/cindy/projects/app/.cindy-worktrees/wt2',
      '/home/cindy/projects/app/.xdt-worktrees/wt3',
      'D:\\Users\\praise\\repo\\.cindy-worktrees\\pensive',
      'C:\\ProgramData\\LocationLock\\guard.ps1',
      '/home/cindy/.gemini/antigravity',
    ];
    for (const p of shouldExclude) {
      expect(isExcludedRepoScanPath(p), `should exclude ${p}`).toBe(true);
    }

    const shouldAllow = [
      '/home/cindy/projects/my-repo',
      '/home/cindy/AI-Agent/Claude/projects/ProjectDemo',
      '/var/folders/ab/cd123/T/lethe-agent-test/repo',
      '/private/var/folders/ab/cd123/T/lethe-agent-test/repo',
      'D:\\Users\\praise\\AI-Agent\\Claude\\projects\\ProjectDemo',
    ];
    for (const p of shouldAllow) {
      expect(isExcludedRepoScanPath(p), `should allow ${p}`).toBe(false);
    }
  });
});

describe('thin-agent-sync', () => {
  it('validates serviceUser and resolves remote paths safely', () => {
    expect(DEFAULT_THIN_AGENT_REL_DIR).toBe('.local/share/lethe');
    expect(validateServiceUser('cindy')).toBe('cindy');
    expect(validateServiceUser('ubuntu')).toBe('ubuntu');
    expect(validateServiceUser('_svc-1')).toBe('_svc-1');
    for (const bad of ['', 'root;rm -rf /', '../etc', 'Upper', '1user', 'a b']) {
      expect(() => validateServiceUser(bad)).toThrow(/非法/);
    }
    expect(remoteThinAgentDir({ serviceUser: 'cindy' })).toBe('/home/cindy/.local/share/lethe');
    expect(remoteThinScriptPath({ serviceUser: 'cindy' }, 'lethe-agent.mjs'))
      .toBe('/home/cindy/.local/share/lethe/scripts/lethe-agent.mjs');
    expect(remoteThinAgentDir({ serviceUser: 'cindy', thinAgentDir: '/opt/custom/lethe/' }))
      .toBe('/opt/custom/lethe');
  });

  it('computes deterministic SHA-256 skipping .DS_Store, *.tmp, and *.partial', () => {
    const dir = makeTempDir('lethe-digest-');
    mkdirSync(join(dir, 'lib'), { recursive: true });
    writeFileSync(join(dir, 'lethe-agent.mjs'), 'console.log(1);\n');
    writeFileSync(join(dir, 'lib', 'a.mjs'), 'export const a = 1;\n');
    const d1 = computeScriptsDigest(dir);
    expect(d1).toMatch(/^[a-f0-9]{64}$/);

    writeFileSync(join(dir, '.DS_Store'), 'junk');
    writeFileSync(join(dir, 'scratch.tmp'), 'junk');
    writeFileSync(join(dir, 'lib', 'upload.partial'), 'junk');
    expect(computeScriptsDigest(dir)).toBe(d1);

    writeFileSync(join(dir, 'lib', 'a.mjs'), 'export const a = 2;\n');
    expect(computeScriptsDigest(dir)).not.toBe(d1);
  });

  it('builds low-priority non-root serviceUser exec prefix and Node >= 22 resolver snippet', () => {
    const { shellWrap } = buildLinuxExecPrefix({ serviceUser: 'cindy', lowPriority: true });
    const wrapped = shellWrap('echo hi');
    expect(wrapped).toContain('nice -n 19 ionice -c 3');
    expect(wrapped).toContain('nice -n 19');
    expect(wrapped).toContain('if [ "$(id -un)" = \'cindy\' ]');
    expect(wrapped).toContain('sudo -n -u \'cindy\'');
    expect(wrapped).toContain('HOME="/home/cindy"');
    expect(wrapped).toContain('XDG_CONFIG_HOME="/home/cindy/.config"');

    const snippet = buildNodeResolverSnippet(['/custom/node22']);
    expect(snippet).toContain('/custom/node22');
    expect(snippet).toContain('$HOME/.config/CindyGlobal/remote-desktop-service/state/node');
    expect(snippet).toContain('$HOME/.config/Cindy/remote-desktop-service/state/node');
    expect(snippet).toContain('/usr/local/bin/node');
    expect(snippet).toContain('/usr/bin/node');
    expect(snippet).toContain('</dev/null >/dev/null 2>&1');
    expect(snippet).toContain('LETHE_NODE=');
    expect(snippet).toContain('exit 127');
    expect(snippet).not.toContain('do;');

    // Real POSIX sh -n and bash -n syntax verification (regression for P0 syntax bug)
    for (const shBin of ['sh', 'bash']) {
      const probe = spawnSync(shBin, ['--version'], { encoding: 'utf8' });
      if (probe.error) continue;
      const r1 = spawnSync(shBin, ['-n', '-c', snippet], { encoding: 'utf8' });
      expect(r1.status, `${shBin} -n snippet: ${r1.stderr}`).toBe(0);
      const combined = `${snippet}\n"$LETHE_NODE" --version`;
      const r2 = spawnSync(shBin, ['-n', '-c', shellWrap(combined)], { encoding: 'utf8' });
      expect(r2.status, `${shBin} -n wrapped: ${r2.stderr}`).toBe(0);
    }
  });

  it('default tar packer excludes .DS_Store, *.tmp, and *.partial cleanly', async () => {
    const scriptsDir = makeTempDir('lethe-tar-pack-');
    writeFileSync(join(scriptsDir, 'lethe-agent.mjs'), 'export const x = 1;\n');
    writeFileSync(join(scriptsDir, '.DS_Store'), 'mac-junk');
    writeFileSync(join(scriptsDir, 'temp.tmp'), 'tmp-junk');
    writeFileSync(join(scriptsDir, 'upload.partial'), 'partial-junk');

    let capturedTarBuf = null;
    const res = await syncThinAgent(
      { id: 'sg-google', sshHost: 'praise-cloud-sg', serviceUser: 'cindy' },
      {
        scriptsDir,
        runAsyncFn: async (cmd, args, opts) => {
          if (opts?.input) {
            capturedTarBuf = opts.input;
            return { ok: true, status: 0, stdout: '', stderr: '' };
          }
          return { ok: true, status: 0, stdout: '', stderr: '' };
        },
      },
    );
    expect(res.ok).toBe(true);
    expect(res.synced).toBe(true);
    expect(Buffer.isBuffer(capturedTarBuf)).toBe(true);
    const list = spawnSync('tar', ['-tf', '-'], { input: capturedTarBuf, encoding: 'utf8' });
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain('lethe-agent.mjs');
    expect(list.stdout).not.toContain('.DS_Store');
    expect(list.stdout).not.toContain('temp.tmp');
    expect(list.stdout).not.toContain('upload.partial');
  });

  it('syncThinAgent supports dryRun, digest cache hit, sshHostAlt fallback, atomic upload, and cleanup on failure', async () => {
    const scriptsDir = makeTempDir('lethe-sync-scripts-');
    writeFileSync(join(scriptsDir, 'lethe-agent.mjs'), 'export const ok = true;\n');
    const digest = computeScriptsDigest(scriptsDir);
    const dev = { id: 'bwh-la', sshHost: 'bwh-primary', sshHostAlt: 'bwh-alt', serviceUser: 'cindy', lowPriority: true };

    // 1. dryRun
    const dryRes = await syncThinAgent(dev, { scriptsDir, dryRun: true });
    expect(dryRes).toEqual({
      ok: true,
      synced: false,
      dryRun: true,
      digest,
      remoteDir: '/home/cindy/.local/share/lethe',
      host: 'bwh-primary',
    });

    // 2. Cache hit via sshHostAlt fallback
    const hitCalls = [];
    const hitRes = await syncThinAgent(dev, {
      scriptsDir,
      runAsyncFn: async (cmd, args) => {
        const host = args[args.length - 2];
        hitCalls.push(host);
        if (host === 'bwh-primary') {
          return { ok: false, status: 255, stdout: '', stderr: 'ssh: Could not resolve hostname bwh-primary' };
        }
        return { ok: true, status: 0, stdout: `${digest}\n`, stderr: '' };
      },
    });
    expect(hitCalls).toEqual(['bwh-primary', 'bwh-alt']);
    expect(hitRes).toMatchObject({ ok: true, synced: false, digest, host: 'bwh-alt' });

    // 3. Upload & atomic swap when remote digest differs
    const uploadCalls = [];
    const upRes = await syncThinAgent(dev, {
      scriptsDir,
      packTarFn: async () => Buffer.from('fake-tar-payload'),
      runAsyncFn: async (cmd, args, opts) => {
        uploadCalls.push({ cmd, host: args[args.length - 2], remoteCmd: args[args.length - 1], hasInput: Buffer.isBuffer(opts?.input) });
        if (uploadCalls.length === 1) return { ok: true, status: 0, stdout: '', stderr: '' };
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });
    expect(upRes).toMatchObject({ ok: true, synced: true, digest, host: 'bwh-primary' });
    expect(uploadCalls).toHaveLength(2);
    expect(uploadCalls[1].hasInput).toBe(true);
    expect(uploadCalls[1].remoteCmd).toContain('tar -xf - -C');
    expect(uploadCalls[1].remoteCmd).toContain('.stage-');

    // 4. Upload failure triggers staging cleanup
    const failCalls = [];
    const failRes = await syncThinAgent(dev, {
      scriptsDir,
      packTarFn: async () => Buffer.from('fake-tar-payload'),
      runAsyncFn: async (cmd, args) => {
        failCalls.push(args[args.length - 1]);
        if (failCalls.length === 1) return { ok: true, status: 0, stdout: 'old-digest', stderr: '' };
        if (failCalls.length === 2) return { ok: false, status: 1, stdout: '', stderr: 'disk full' };
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });
    expect(failRes).toMatchObject({ ok: false, synced: false, error: 'disk full' });
    expect(failCalls).toHaveLength(3);
    expect(failCalls[2]).toContain('rm -rf');
  });

  it('CLI filters Linux non-workstation devices and prints THIN_SYNC lines in --dry-run mode', () => {
    const dir = makeTempDir('lethe-sync-cli-');
    const cfgPath = join(dir, 'fleet.json');
    writeFileSync(cfgPath, JSON.stringify({
      workstations: [
        { id: 'm4-pro', os: 'darwin', profile: 'workstation', sshHost: 'm4-pro' },
        { id: 'sg-google', os: 'linux', profile: 'cloud-cli-test', sshHost: 'praise-cloud-sg', serviceUser: 'cindy' },
        { id: 'bwh-la', os: 'linux', profile: 'cloud-gateway', sshHost: 'bwh-la', serviceUser: 'cindy', lowPriority: true },
      ],
    }));
    const res = spawnSync(
      process.execPath,
      [join('scripts', 'lib', 'thin-agent-sync.mjs'), '--config', cfgPath, '--only', 'bwh-la', '--dry-run'],
      { cwd: ROOT, encoding: 'utf8' },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toMatch(/^THIN_SYNC\|bwh-la\|DRY_RUN\|[a-f0-9]{8}\|bwh-la:\/home\/cindy\/\.local\/share\/lethe$/);
  });
});

describe('lethe-agent Linux & cloud upgrades', () => {
  it('uses evaluateLsofResult so benign gvfsd/fuse.portal warnings do not false-block and WATCHED_PROCESS_RE detects new CLI/test runners', () => {
    const dir = makeTempDir('lethe-lsof-linux-');
    const wtDir = join(dir, 'wt-a');
    mkdirSync(wtDir);

    // 1. Benign unrelated mount warning -> idle (false)
    const probeIdle = buildProcessOccupancyProbe({
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === 'ps') return { status: 0, stdout: '', stderr: '' };
        return {
          status: 1,
          stdout: '',
          stderr: "lsof: WARNING: can't stat() fuse.portal file system /run/user/1001/doc\n      Output information may be incomplete.\n",
        };
      },
    });
    expect(probeIdle.ok).toBe(true);
    expect(probeIdle.checkPath(wtDir)).toBe(false);

    // 2. Active process in lsof -> occupied (true)
    const probeOcc = buildProcessOccupancyProbe({
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === 'ps') return { status: 0, stdout: '', stderr: '' };
        return { status: 0, stdout: 'p4321\ncnode\n', stderr: '' };
      },
    });
    expect(probeOcc.checkPath(wtDir)).toBe(true);

    // 3. WATCHED_PROCESS_RE catches playwright/opencode/pi/pytest/jest/chromium in ps output
    const wtNorm = normalizePathForCompare(wtDir, 'linux');
    const probeWatched = buildProcessOccupancyProbe({
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === 'ps') {
          return { status: 0, stdout: `99999 playwright playwright test ${wtNorm}\n`, stderr: '' };
        }
        return { status: 1, stdout: '', stderr: '' };
      },
    });
    expect(probeWatched.checkPath(wtDir)).toBe(true);
  });

  it('discoverWorkspaceRepos respects skipGitRepos, scanRoots, dynamicRoots climbing, and excludes .cache/.codex/memories_v2', () => {
    const root = makeTempDir('lethe-discover-');
    const repoA = join(root, 'projects', 'repo-a');
    const subA = join(repoA, 'packages', 'sub');
    initGitRepo(repoA);
    mkdirSync(subA, { recursive: true });

    const cacheRepo = join(root, '.cache', 'uv', 'sdists-v11');
    initGitRepo(cacheRepo);
    const codexMemRepo = join(root, '.codex', 'memories_v2');
    initGitRepo(codexMemRepo);

    expect(discoverWorkspaceRepos({ scanRoots: [join(root, 'projects')], skipGitRepos: true }).repos).toEqual([]);

    const found = discoverWorkspaceRepos({
      scanRoots: [join(root, 'empty-root')],
      dynamicRoots: [subA, cacheRepo, codexMemRepo],
    });
    expect(found.repos).toHaveLength(1);
    expect(normalizePathForCompare(found.repos[0].root)).toBe(normalizePathForCompare(repoA));
  });

  it('discoverWorkspaceRepos never recursively crawls non-Git dynamicRoots (e.g. $HOME) while still resolving repos from subdirs and worktrees', () => {
    const root = makeTempDir('lethe-dyn-nocrawl-');
    const fakeHome = join(root, 'fake-home');
    const depth1Repo = join(fakeHome, '.oh-my-zsh');
    const depth2Repo = join(fakeHome, 'Downloads', 'unrelated-repo');
    initGitRepo(depth1Repo);
    initGitRepo(depth2Repo);

    // Passing non-Git parent directory (simulating $HOME) must NOT discover nested repos at depth 1 or 2
    const fromFakeHome = discoverWorkspaceRepos({
      scanRoots: [join(root, 'empty-scan')],
      dynamicRoots: [fakeHome],
    });
    expect(fromFakeHome.repos).toEqual([]);

    // Passing a path inside an actual Git repo (subdir or linked worktree) MUST still discover its canonical repo
    const activeRepo = join(root, 'custom-work', 'active-repo');
    const activeSubdir = join(activeRepo, 'src', 'nested');
    initGitRepo(activeRepo);
    mkdirSync(activeSubdir, { recursive: true });

    const wtRepo = join(root, 'custom-work', 'wt-owner-repo');
    const linkedWt = join(root, 'external-wt', 'feature-1');
    initGitRepo(wtRepo);
    git(wtRepo, ['worktree', 'add', '-b', 'feat/ext', linkedWt, 'main']);

    const fromGitPaths = discoverWorkspaceRepos({
      scanRoots: [join(root, 'empty-scan')],
      dynamicRoots: [fakeHome, activeSubdir, linkedWt],
    });
    const discoveredRoots = fromGitPaths.repos.map((r) => normalizePathForCompare(r.root)).sort();
    expect(discoveredRoots).toEqual(
      [normalizePathForCompare(activeRepo), normalizePathForCompare(wtRepo)].sort(),
    );
  });

  it('collectInventory supports cloud-gateway profile, Cindy DB dynamic repo discovery, custom retention, and CLI reclaim stats', async () => {
    const root = makeTempDir('lethe-cloud-inv-');
    const appData = join(root, 'config');
    const home = join(root, 'home');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    mkdirSync(home, { recursive: true });

    const dynRepo = join(root, 'custom-work', 'svc-api');
    initGitRepo(dynRepo);

    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT);');
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.prepare('INSERT INTO projects (id, path) VALUES (?, ?)').run('p1', dynRepo);
    db.close();

    // Create 10-day-old recovery item (expired under 7d retention, not under 30d)
    const nowMs = Date.now();
    const recDir = join(appData, 'CindyGlobal', 'worktree-recycle', 'patrol-recovery', 'old-pack');
    mkdirSync(recDir, { recursive: true });
    const tenDaysAgo = new Date(nowMs - 10 * 86_400_000);
    utimesSync(recDir, tenDaysAgo, tenDaysAgo);

    // Create 10-day-old CLI session log
    touchAgedFile(join(home, '.claude', 'projects', 'demo', 'old-session.jsonl'), '{"msg":"old"}\n', 10, nowMs);

    const invCloud = await collectInventory({
      aiAgentDir: join(root, 'empty-ai'),
      profile: 'cloud-cli-test',
      scanRoots: [join(root, 'empty-scan')],
      recoveryRetentionDays: 7,
      cliReclaimMode: 'stats',
      cliRetentionDays: 7,
      fetchOrigin: false,
      appData,
      cliHome: home,
      nowMs,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(invCloud.repoCount).toBe(1);
    expect(invCloud.expiredRecoveryCount).toBe(1);
    expect(invCloud.cliReclaim.totalFiles).toBe(1);
    expect(invCloud.cliReclaim.expiredFiles).toBe(1);

    // cloud-gateway skips git repos automatically
    const invGateway = await collectInventory({
      aiAgentDir: join(root, 'empty-ai'),
      profile: 'cloud-gateway',
      fetchOrigin: false,
      appData,
      cliReclaimMode: 'off',
      nowMs,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(invGateway.repoCount).toBe(0);
    expect(invGateway.cliReclaim).toBeNull();
  });

  it('executePlan enforces low-disk protection while allowing zero-loss deletes, expired recovery pruning, and cliReclaim', async () => {
    const root = makeTempDir('lethe-lowdisk-');
    const appData = join(root, 'config');
    const home = join(root, 'home');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.close();

    const repo = join(root, 'repo');
    initGitRepo(repo);
    git(repo, ['branch', 'feat/needs-recovery', 'main']);
    const headOid = git(repo, ['rev-parse', 'refs/heads/feat/needs-recovery']);
    const commonDir = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);

    // Zombie worktree registration
    const zombieWt = join(repo, '.worktrees', 'zombie-one');
    git(repo, ['worktree', 'add', '-b', 'feat/zombie', zombieWt, 'main']);
    rmSync(zombieWt, { recursive: true, force: true });

    // Expired recovery item (>7 days)
    const recoveryRoot = join(appData, 'CindyGlobal', 'worktree-recycle', 'patrol-recovery');
    const oldRec = join(recoveryRoot, 'pack-10d');
    mkdirSync(oldRec, { recursive: true });
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(oldRec, tenDaysAgo, tenDaysAgo);

    // Old CLI log
    const oldLog = join(home, '.claude', 'projects', 'p', 'expired-1.jsonl');
    touchAgedFile(oldLog, '{"a":1}\n', 10, Date.now());

    const res = await executePlan(
      {
        recoveryRetentionDays: 7,
        minFreeBytes: 10 * 1024 ** 3,
        cliReclaim: { enabled: true, retentionDays: 7 },
        actions: [
          {
            id: 'a1',
            repoRoot: repo,
            commonDir,
            branch: 'feat/needs-recovery',
            headOid,
            worktreePath: null,
            action: 'delete-branch',
            pathKind: 'EMPTY_ABANDONED',
          },
          {
            id: 'a2',
            repoRoot: repo,
            commonDir,
            branch: 'feat/zombie',
            headOid,
            worktreePath: zombieWt,
            action: 'prune-zombie-registration',
            pathKind: 'ZOMBIE_REGISTRATION',
          },
        ],
      },
      {
        appData,
        detectFreeBytesFn: () => 2 * 1024 ** 3, // below 10GB threshold!
        processProbe: { ok: true, checkPath: () => false },
        cliHome: home,
        cliLsofBin: '/usr/bin/lsof',
        cliSpawnFn: (cmd) => {
          if (cmd === '/usr/bin/lsof') return { status: 1, stdout: '', stderr: '' };
          return { error: { code: 'ENOENT' }, status: -1, stdout: '', stderr: '' };
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(res.lowDiskGuardTriggered).toBe(true);
    expect(res.lowDiskSkipped).toBe(1);
    expect(res.reclaimed).toBe(1);
    expect(res.expiredRecoveryPruned).toBe(1);
    expect(existsSync(oldRec)).toBe(false);
    // Recovery-requiring branch was skipped (still exists!)
    expect(git(repo, ['branch', '--list', 'feat/needs-recovery'])).toContain('feat/needs-recovery');
    expect(res.results.find((r) => r.id === 'a1').outcome).toBe('low-disk-skipped');
    expect(res.results.find((r) => r.id === 'a2').outcome).toBe('reclaimed');
    // CLI log reclaimed!
    expect(res.cliReclaimResult.deletedFiles).toBe(1);
    expect(existsSync(oldLog)).toBe(false);
  });

  it('executePlan enforces strictest maxRecoveryBytes cap when plan.maxRecoveryBytes is large and caller passes stricter maxRecoveryBytes=1', async () => {
    const root = makeTempDir('lethe-maxrec-cap-');
    const appData = join(root, 'config');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.close();

    const repo = join(root, 'repo');
    initGitRepo(repo);
    const commonDir = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const wt = join(repo, '.worktrees', 'untracked-wt');
    git(repo, ['worktree', 'add', '-b', 'feat/untracked-cap', wt, 'main']);
    const headOid = git(repo, ['rev-parse', 'refs/heads/feat/untracked-cap']);
    writeFileSync(join(wt, 'payload.txt'), 'must not lose this data\n');

    const basePlan = {
      maxRecoveryBytes: 2 * 1024 ** 3,
      actions: [
        {
          id: 'cap-1',
          repoRoot: repo,
          commonDir,
          defaultBranch: 'main',
          branch: 'feat/untracked-cap',
          headOid,
          worktreePath: wt,
          action: 'remove-worktree-and-branch',
          pathKind: 'MERGED_EQUIVALENT',
          untrackedOnly: true,
          preserveRecovery: true,
        },
      ],
    };

    // 1. Native recovery capture aborts due to caller's stricter maxRecoveryBytes=1 without deleting worktree or branch
    const nativeRes = await executePlan(basePlan, {
      appData,
      maxRecoveryBytes: 1,
      processProbe: { ok: true, checkPath: () => false },
    });
    expect(nativeRes.ok).toBe(false);
    expect(nativeRes.reclaimed).toBe(0);
    expect(nativeRes.failed).toBe(1);
    expect(existsSync(wt)).toBe(true);
    expect(existsSync(join(wt, 'payload.txt'))).toBe(true);
    expect(git(repo, ['branch', '--list', 'feat/untracked-cap'])).toContain('feat/untracked-cap');

    // 2. Linux captureRecoveryFn receives strictest Math.min(caller, plan) in both directions
    const seenMaxBytes = [];
    const linuxRes = await executePlan(basePlan, {
      platform: 'linux',
      appData,
      maxRecoveryBytes: 1,
      processProbe: { ok: true, checkPath: () => false },
      captureRecoveryFn: (opts) => {
        seenMaxBytes.push(opts.maxBytes);
        throw new Error('RECOVERY_BUDGET_EXCEEDED: tree bytes');
      },
    });
    expect(linuxRes.ok).toBe(false);
    expect(linuxRes.failed).toBe(1);
    expect(seenMaxBytes).toEqual([1]);
    expect(existsSync(wt)).toBe(true);

    // 3. Symmetric check: stricter plan.maxRecoveryBytes=1 also wins over larger caller cap
    const symRes = await executePlan(
      { ...basePlan, maxRecoveryBytes: 1 },
      {
        platform: 'linux',
        appData,
        maxRecoveryBytes: 2 * 1024 ** 3,
        processProbe: { ok: true, checkPath: () => false },
        captureRecoveryFn: (opts) => {
          seenMaxBytes.push(opts.maxBytes);
          throw new Error('RECOVERY_BUDGET_EXCEEDED: tree bytes');
        },
      },
    );
    expect(symRes.ok).toBe(false);
    expect(seenMaxBytes).toEqual([1, 1]);
    expect(existsSync(wt)).toBe(true);
  });

  it('lethe-agent CLI accepts --company-git-host and cloud inventory flags without local-values.json', () => {
    const dir = makeTempDir('lethe-cli-flags-');
    const missingLv = join(dir, 'missing-local-values.json');
    const scanRootsB64 = Buffer.from(JSON.stringify([dir]), 'utf8').toString('base64url');
    const res = spawnSync(
      process.execPath,
      [
        join('scripts', 'lethe-agent.mjs'),
        'inventory',
        '--company-git-host', 'git.cloud.invalid',
        '--profile', 'cloud-gateway',
        '--scan-roots', scanRootsB64,
        '--recovery-retention-days', '7',
        '--cli-reclaim-mode', 'off',
        '--no-fetch',
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: missingLv },
      },
    );
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout.trim());
    expect(parsed.profile).toBe('cloud-gateway');
    expect(parsed.recoveryRetentionDays).toBe(7);
    expect(parsed.repoCount).toBe(0);
    expect(parsed.cliReclaim).toBeNull();
  });
});

describe('cli-session-reclaim four hard gates, tmux, and orphan processes', () => {
  it('enforces whitelist, protected denylist, retention, lsof fail-closed, and Cindy active session gates', async () => {
    const root = makeTempDir('lethe-cli-reclaim-');
    const home = join(root, 'home');
    const appData = join(root, 'config');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    const nowMs = Date.now();

    // Cindy DB with one active session and one archived session
    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('active-sess-11111111', 'running', 'desktop', '/home/cindy/p', '');
    db.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('archived-sess-22222222', 'archived', 'desktop', '/home/cindy/p', '');
    db.close();

    // Eligible old files across all whitelisted paths
    const oldClaude = join(home, '.claude', 'projects', 'p1', 'archived-sess-22222222.jsonl');
    const oldClaudeCindy = join(home, '.claude-cindy-1', 'projects', 'p1', 'old-cc.jsonl');
    const oldDebug = join(home, '.claude', 'debug', 'old.log');
    const oldSnap = join(home, '.claude', 'shell-snapshots', 'snap-1.sh');
    const oldCodex = join(home, '.codex', 'sessions', '2026', 'rollout-old.jsonl');
    const oldCodexCindy = join(home, '.codex-cindy-alpha', 'old-codex.jsonl');
    const oldPi = join(home, '.pi', 'agent', 'sessions', 'old-pi.jsonl');
    for (const f of [oldClaude, oldClaudeCindy, oldDebug, oldSnap, oldCodex, oldCodexCindy, oldPi]) {
      touchAgedFile(f, '{"ok":true}\n', 10, nowMs);
    }

    // Must KEEP: fresh (<7d), active Cindy session, open by lsof, protected denylist files
    const freshLog = join(home, '.claude', 'projects', 'p1', 'fresh.jsonl');
    const activeLog = join(home, '.codex', 'sessions', 'rollout-2026-active-sess-11111111.jsonl');
    const openByLsofLog = join(home, '.claude', 'projects', 'p1', 'open-now.jsonl');
    const protectedSettings = join(home, '.claude', 'debug', 'settings.json');
    const protectedEnv = join(home, '.claude', 'debug', '.env');
    const protectedDb = join(home, '.claude', 'debug', 'state.sqlite');
    const protectedOutside = join(home, '.claude', 'CLAUDE.md');
    touchAgedFile(freshLog, '{"fresh":true}\n', 2, nowMs);
    touchAgedFile(activeLog, '{"active":true}\n', 10, nowMs);
    touchAgedFile(openByLsofLog, '{"open":true}\n', 10, nowMs);
    touchAgedFile(protectedSettings, '{}', 20, nowMs);
    touchAgedFile(protectedEnv, 'SECRET=1', 20, nowMs);
    touchAgedFile(protectedDb, 'sqlite', 20, nowMs);
    touchAgedFile(protectedOutside, '# rules', 20, nowMs);

    // Symlink inside whitelist must be rejected
    const targetOutside = join(root, 'outside-keep.jsonl');
    writeFileSync(targetOutside, 'keep me\n');
    const linkInside = join(home, '.claude', 'projects', 'p1', 'link.jsonl');
    try {
      symlinkSync(targetOutside, linkInside);
    } catch {
      // On Windows without symlink privilege, skip symlink creation gracefully
    }

    expect(isProtectedCliPath('/home/cindy/.claude/settings.local.json')).toBe(true);
    expect(isProtectedCliPath('/home/cindy/.claude/skills/foo/a.jsonl')).toBe(true);
    expect(isProtectedCliPath('/home/cindy/.gemini/foo.jsonl')).toBe(true);
    expect(isProtectedCliPath('/home/cindy/.claude/auth.json')).toBe(true);

    const mockSpawn = (cmd, args) => {
      if (cmd === '/usr/bin/lsof') {
        const sepIdx = args.indexOf('--');
        const batchFiles = sepIdx >= 0 ? args.slice(sepIdx + 1) : [args[args.length - 1]];
        if (batchFiles.includes(openByLsofLog)) {
          return { status: 0, stdout: `p555\ncclaude\nn${openByLsofLog}\n`, stderr: '' };
        }
        return {
          status: 1,
          stdout: '',
          stderr: "lsof: WARNING: can't stat() fuse.portal file system /run/user/1001/doc\nOutput information may be incomplete.\n",
        };
      }
      return { error: { code: 'ENOENT' }, status: -1, stdout: '', stderr: '' };
    };

    // Stats mode: NEVER deletes anything and invokes lsof 0 times while counting reclaimableFiles/Bytes
    let statsLsofCalls = 0;
    const statsRes = await scanCliSessions({
      mode: 'stats',
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd, args) => {
        if (cmd === '/usr/bin/lsof') statsLsofCalls += 1;
        return mockSpawn(cmd, args);
      },
    });
    expect(statsLsofCalls).toBe(0);
    expect(statsRes.totalFiles).toBe(10);
    expect(statsRes.expiredFiles).toBe(9);
    expect(statsRes.reclaimableFiles).toBe(8);
    expect(statsRes.reclaimableBytes).toBeGreaterThan(0);
    expect(statsRes.reclaimable).toEqual([]);
    expect(existsSync(oldClaude)).toBe(true);

    // Fail-closed when lsof unavailable
    const noLsofRes = await reclaimCliSessions({
      apply: true,
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: null,
      spawnFn: mockSpawn,
    });
    expect(noLsofRes.deletedFiles).toBe(0);
    expect(existsSync(oldClaude)).toBe(true);

    // Fail-closed when Cindy DB unreadable
    const badDb = join(root, 'broken.db');
    writeFileSync(badDb, 'corrupt');
    const badDbRes = await reclaimCliSessions({
      apply: true,
      retentionDays: 7,
      home,
      databasesOverride: [badDb],
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: mockSpawn,
    });
    expect(badDbRes.cindyCheckOk).toBe(false);
    expect(badDbRes.deletedFiles).toBe(0);
    expect(existsSync(oldClaude)).toBe(true);

    // Full apply with valid DB + lsof
    const applyRes = await reclaimCliSessions({
      apply: true,
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: mockSpawn,
    });
    expect(applyRes.cindyCheckOk).toBe(true);
    expect(applyRes.deletedFiles).toBe(7);
    expect(applyRes.skipped.activeSession).toBe(1);
    expect(applyRes.skipped.openByLsof).toBe(1);

    for (const f of [oldClaude, oldClaudeCindy, oldDebug, oldSnap, oldCodex, oldCodexCindy, oldPi]) {
      expect(existsSync(f), `should be deleted: ${f}`).toBe(false);
    }
    for (const f of [freshLog, activeLog, openByLsofLog, protectedSettings, protectedEnv, protectedDb, protectedOutside, targetOutside]) {
      expect(existsSync(f), `must remain untouched: ${f}`).toBe(true);
    }
  });

  it('batches lsof calls (150 expired files -> 2 invocations: 100 + 50), isolates open files, handles vanished files, and fails closed on bad lsof output', async () => {
    const root = makeTempDir('lethe-cli-lsof-batch-');
    const home = join(root, 'home');
    const appData = join(root, 'config');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    const nowMs = Date.now();

    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('active-batch-sess-999', 'running', 'desktop', '/home/cindy/p', '');
    db.close();

    // 150 expired non-active files + 1 active expired file (excluded by Gate 4 before lsof!)
    const expiredFiles = [];
    for (let i = 0; i < 150; i += 1) {
      const fp = join(home, '.claude', 'projects', 'batch', `sess-${String(i).padStart(3, '0')}.jsonl`);
      touchAgedFile(fp, `{"i":${i}}\n`, 10, nowMs);
      expiredFiles.push(fp);
    }
    const activeExcluded = join(home, '.claude', 'projects', 'batch', 'active-batch-sess-999.jsonl');
    touchAgedFile(activeExcluded, '{"active":true}\n', 10, nowMs);

    const openFileA = expiredFiles[12];
    const openFileB = expiredFiles[125];

    // 1. stats mode invokes lsof 0 times while counting reclaimableFiles/reclaimableBytes
    let statsCalls = 0;
    const statsRes = await scanCliSessions({
      mode: 'stats',
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === '/usr/bin/lsof') statsCalls += 1;
        return { status: 1, stdout: '', stderr: '' };
      },
    });
    expect(statsCalls).toBe(0);
    expect(statsRes.expiredFiles).toBe(151);
    expect(statsRes.reclaimableFiles).toBe(150);
    expect(statsRes.reclaimableBytes).toBeGreaterThan(0);
    expect(statsRes.reclaimable).toEqual([]);

    // 2. Fail-closed cases: truncated p-without-n, process error, and non-benign stderr -> 0 deleted!
    for (const badResponse of [
      { status: 0, stdout: 'p999\ncnode\n', stderr: '' },
      { error: new Error('ETIMEDOUT'), status: null, stdout: '', stderr: '' },
      { status: 1, stdout: '', stderr: 'lsof: permission denied\n' },
      { status: 2, stdout: '', stderr: 'lsof: fatal error\n' },
    ]) {
      const badRes = await reclaimCliSessions({
        apply: true,
        retentionDays: 7,
        home,
        appData,
        nowMs,
        platform: 'linux',
        lsofBin: '/usr/bin/lsof',
        spawnFn: (cmd) => {
          if (cmd === '/usr/bin/lsof') return badResponse;
          return { error: { code: 'ENOENT' }, status: -1, stdout: '', stderr: '' };
        },
      });
      expect(badRes.deletedFiles).toBe(0);
      expect(badRes.skipped.lsofUnknown).toBe(150);
    }

    // 3. Vanished file mid-scan does not poison the rest of the batch
    const vanishedPath = join(home, '.claude', 'projects', 'batch', 'vanished-mid-scan.jsonl');
    const peerA = expiredFiles[0];
    const peerB = expiredFiles[1];
    let vanishedCalls = 0;
    const vanishedStates = checkFilesOpenViaLsofBatch(
      [vanishedPath, peerA, peerB],
      '/usr/bin/lsof',
      (_cmd, args) => {
        vanishedCalls += 1;
        const files = args.slice(args.indexOf('--') + 1);
        if (files.includes(vanishedPath)) {
          return { status: 1, stdout: '', stderr: `lsof: status error on ${vanishedPath}: No such file or directory\n` };
        }
        return { status: 0, stdout: `p42\ncnode\nn${peerA} (deleted)\n`, stderr: '' };
      },
    );
    expect(vanishedCalls).toBe(2);
    expect(vanishedStates.get(vanishedPath)).toBe('unknown');
    expect(vanishedStates.get(peerA)).toBe('occupied');
    expect(vanishedStates.get(peerB)).toBe('idle');

    // 4. Full reclaim on 150 expired files invokes lsof ONLY 2 times (100 + 50), skips the 2 open files, and reclaims 148 idle peers
    const batchSizesSeen = [];
    const applyRes = await reclaimCliSessions({
      apply: true,
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd, args) => {
        if (cmd === '/usr/bin/lsof') {
          const files = args.slice(args.indexOf('--') + 1);
          batchSizesSeen.push(files.length);
          expect(files).not.toContain(activeExcluded);
          const openInBatch = files.filter((f) => f === openFileA || f === openFileB);
          if (openInBatch.length > 0) {
            const out = openInBatch.map((f, idx) => `p${700 + idx}\ncnode\nn${f}\n`).join('');
            return {
              status: 0,
              stdout: out,
              stderr: "lsof: WARNING: can't stat() fuse.portal file system /run/user/1001/doc\nOutput information may be incomplete.\n",
            };
          }
          return { status: 1, stdout: '', stderr: '' };
        }
        return { error: { code: 'ENOENT' }, status: -1, stdout: '', stderr: '' };
      },
    });

    expect(batchSizesSeen).toEqual([100, 50]);
    expect(applyRes.deletedFiles).toBe(148);
    expect(applyRes.skipped.activeSession).toBe(1);
    expect(applyRes.skipped.openByLsof).toBe(2);
    expect(existsSync(activeExcluded)).toBe(true);
    expect(existsSync(openFileA)).toBe(true);
    expect(existsSync(openFileB)).toBe(true);
    expect(existsSync(expiredFiles[0])).toBe(false);
    expect(existsSync(expiredFiles[149])).toBe(false);
  });

  it('P1-1: fails closed to unknown (0 deleted, never idle) when lsof emits an unmatched n<path> (\\xNN UTF-8 escaping or bind mount)', async () => {
    const root = makeTempDir('lethe-lsof-p1-1-');
    const home = join(root, 'home');
    const appData = join(root, 'config');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    const nowMs = Date.now();

    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.close();

    // Case A: \xNN-escaped UTF-8 path (e.g. LC_ALL=C over SSH)
    const utf8A = join(home, '.claude', 'projects', '中文', 'a.jsonl');
    const utf8B = join(home, '.claude', 'projects', '中文', 'b.jsonl');
    touchAgedFile(utf8A, '{"a":1}\n', 10, nowMs);
    touchAgedFile(utf8B, '{"b":2}\n', 10, nowMs);
    const escapedUtf8A = utf8A.replace('中文', '\\xe4\\xb8\\xad\\xe6\\x96\\x87');

    const utf8States = checkFilesOpenViaLsofBatch(
      [utf8A, utf8B],
      '/usr/bin/lsof',
      () => ({ status: 0, stdout: `p300\ncclaude\nf3\nn${escapedUtf8A}\n`, stderr: '' }),
    );
    expect(utf8States.get(utf8A)).toBe('unknown');
    expect(utf8States.get(utf8B)).toBe('unknown');

    const utf8Apply = await reclaimCliSessions({
      apply: true,
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === '/usr/bin/lsof') {
          return { status: 0, stdout: `p300\ncclaude\nf3\nn${escapedUtf8A}\n`, stderr: '' };
        }
        return { error: { code: 'ENOENT' }, status: -1, stdout: '', stderr: '' };
      },
    });
    expect(utf8Apply.deletedFiles).toBe(0);
    expect(utf8Apply.skipped.lsofUnknown).toBe(2);
    expect(existsSync(utf8A)).toBe(true);
    expect(existsSync(utf8B)).toBe(true);

    // Case B: One matched candidate + one bind-mount unmatched n<path> -> matched is occupied, remaining peers are unknown (never idle)
    const home2 = join(root, 'home2');
    const fileA = join(home2, '.claude', 'projects', 'p1', 'a.jsonl');
    const fileB = join(home2, '.claude', 'projects', 'p1', 'b.jsonl');
    const fileC = join(home2, '.claude', 'projects', 'p1', 'c.jsonl');
    for (const f of [fileA, fileB, fileC]) touchAgedFile(f, '{"x":1}\n', 10, nowMs);

    const bindStdout = `p100\ncnode\nf3\nn${fileA}\np200\ncclaude\nf4\nn/mnt/bind/b.jsonl\n`;
    const bindStates = checkFilesOpenViaLsofBatch(
      [fileA, fileB, fileC],
      '/usr/bin/lsof',
      () => ({ status: 0, stdout: bindStdout, stderr: '' }),
    );
    expect(bindStates.get(fileA)).toBe('occupied');
    expect(bindStates.get(fileB)).toBe('unknown');
    expect(bindStates.get(fileC)).toBe('unknown');

    const bindApply = await reclaimCliSessions({
      apply: true,
      retentionDays: 7,
      home: home2,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === '/usr/bin/lsof') return { status: 0, stdout: bindStdout, stderr: '' };
        return { error: { code: 'ENOENT' }, status: -1, stdout: '', stderr: '' };
      },
    });
    expect(bindApply.deletedFiles).toBe(0);
    expect(bindApply.skipped.openByLsof).toBe(1);
    expect(bindApply.skipped.lsofUnknown).toBe(2);
    for (const f of [fileA, fileB, fileC]) expect(existsSync(f)).toBe(true);
  });

  it('P1-2: enforces strict per-process and per-fd lsof -F pcn state machine and fails closed on any incomplete/orphan record', () => {
    const a = '/tmp/lethe-p12/a.jsonl';
    const b = '/tmp/lethe-p12/b.jsonl';
    const c = '/tmp/lethe-p12/c.jsonl';

    // Valid real lsof -F pcn output (with f<fd> lines and deleted suffix) succeeds accurately
    const validStates = checkFilesOpenViaLsofBatch(
      [a, b, c],
      '/usr/bin/lsof',
      () => ({
        status: 0,
        stdout: `p100\ncnode\nf3u\nn${a}\np200\ncclaude\nf4w\nn${b} (deleted)\n`,
        stderr: '',
      }),
    );
    expect(validStates.get(a)).toBe('occupied');
    expect(validStates.get(b)).toBe('occupied');
    expect(validStates.get(c)).toBe('idle');

    // Every malformed multi-process / orphan-n / dangling-f output must fail closed -> whole chunk unknown
    const malformedOutputs = [
      `p100\ncnode\nn${a}\np200\ncclaude\n`,
      `p100\ncnode\np200\ncclaude\nn${b}\n`,
      `n${a}\np200\ncclaude\nn${b}\n`,
      `p100\ncnode\nf3\n`,
      `p100\ncnode\nf3\nf4\nn${a}\n`,
      `p100\ncnode\nf3\nn${a}\nf4\n`,
      `p100\ncnode\nf3\np200\ncclaude\nn${b}\n`,
      `p100\ncnode\nf3\nn\n`,
      `pabc\ncnode\nn${a}\n`,
    ];

    for (const stdout of malformedOutputs) {
      const states = checkFilesOpenViaLsofBatch(
        [a, b],
        '/usr/bin/lsof',
        () => ({ status: 0, stdout, stderr: '' }),
      );
      expect(states.get(a), `expected unknown for a on ${JSON.stringify(stdout)}`).toBe('unknown');
      expect(states.get(b), `expected unknown for b on ${JSON.stringify(stdout)}`).toBe('unknown');
    }
  });

  it('P2-1: checks safeRealpath(f) against lsof can\'t stat() mount warnings so symlinked ancestors fail closed to unknown', () => {
    const root = makeTempDir('lethe-lsof-p2-1-');
    const realDir = join(root, 'real-mount');
    const aliasDir = join(root, 'alias-dir');
    const otherDir = join(root, 'other-dir');
    mkdirSync(realDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    symlinkSync(realDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');

    const realFile = join(realDir, 'sess.jsonl');
    const linkFile = join(aliasDir, 'sess.jsonl');
    const otherFile = join(otherDir, 'other.jsonl');
    writeFileSync(realFile, '{"a":1}\n');
    writeFileSync(otherFile, '{"b":2}\n');

    const resolvedLinkFile = realpathSync(linkFile);
    expect(resolvedLinkFile).not.toBe(linkFile);

    // On POSIX, mount path is realDir ancestor; on Windows, pathsOverlap splits on '/' so match exact resolvedLinkFile
    const warnedMount = process.platform === 'win32' ? resolvedLinkFile : realpathSync(realDir);
    const stderr = `lsof: WARNING: can't stat() fuse.portal file system ${warnedMount}\nOutput information may be incomplete.\n`;

    // Raw linkFile alone would have looked benign, proving realpath check is what catches it
    expect(isBenignLsofStderr(stderr, linkFile)).toBe(true);
    expect(isBenignLsofStderr(stderr, resolvedLinkFile)).toBe(false);

    // Single-file chunk fails closed to unknown
    const singleStates = checkFilesOpenViaLsofBatch(
      [linkFile],
      '/usr/bin/lsof',
      () => ({ status: 1, stdout: '', stderr }),
    );
    expect(singleStates.get(linkFile)).toBe('unknown');

    // Multi-file chunk isolates linkFile as unknown while allowing genuinely unrelated peer to retry
    const multiStates = checkFilesOpenViaLsofBatch(
      [linkFile, otherFile],
      '/usr/bin/lsof',
      () => ({ status: 1, stdout: '', stderr }),
    );
    expect(multiStates.get(linkFile)).toBe('unknown');
    expect(multiStates.get(otherFile)).toBe('idle');
  });

  it('P2-2: stats mode reports exact reclaimableFiles and reclaimableBytes while keeping reclaimable: [] and invoking lsof 0 times', async () => {
    const root = makeTempDir('lethe-cli-stats-p2-2-');
    const home = join(root, 'home');
    const appData = join(root, 'config');
    mkdirSync(join(appData, 'CindyGlobal'), { recursive: true });
    const nowMs = Date.now();

    const dbPath = join(appData, 'CindyGlobal', 'cindy.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, working_dir TEXT, worktree_path TEXT, parent_session_id TEXT, remote_host_id TEXT, extra_dirs TEXT, writable_dirs TEXT);');
    db.prepare('INSERT INTO sessions (id, status, source, working_dir, worktree_path) VALUES (?, ?, ?, ?, ?)')
      .run('active-stats-sess-777', 'running', 'desktop', '/home/cindy/p', '');
    db.close();

    const payload1 = '{"event":"old-1","padding":"1234567890"}\n';
    const payload2 = '{"event":"old-2","padding":"abcdefghij1234567890"}\n';
    const old1 = join(home, '.claude', 'projects', 'p1', 'old-1.jsonl');
    const old2 = join(home, '.codex', 'sessions', '2026', 'old-2.jsonl');
    const active = join(home, '.claude', 'projects', 'p1', 'active-stats-sess-777.jsonl');
    const fresh = join(home, '.claude', 'projects', 'p1', 'fresh.jsonl');
    touchAgedFile(old1, payload1, 10, nowMs);
    touchAgedFile(old2, payload2, 12, nowMs);
    touchAgedFile(active, '{"active":true}\n', 10, nowMs);
    touchAgedFile(fresh, '{"fresh":true}\n', 1, nowMs);

    let lsofCalls = 0;
    const statsRes = await scanCliSessions({
      mode: 'stats',
      retentionDays: 7,
      home,
      appData,
      nowMs,
      platform: 'linux',
      lsofBin: '/usr/bin/lsof',
      spawnFn: (cmd) => {
        if (cmd === '/usr/bin/lsof') lsofCalls += 1;
        return { status: 1, stdout: '', stderr: '' };
      },
    });

    const expectedBytes = Buffer.byteLength(payload1, 'utf8') + Buffer.byteLength(payload2, 'utf8');
    expect(lsofCalls).toBe(0);
    expect(statsRes.totalFiles).toBe(4);
    expect(statsRes.expiredFiles).toBe(3);
    expect(statsRes.skipped.activeSession).toBe(1);
    expect(statsRes.reclaimableFiles).toBe(2);
    expect(statsRes.reclaimableBytes).toBe(expectedBytes);
    expect(statsRes.reclaimable).toEqual([]);
    expect(existsSync(old1)).toBe(true);
    expect(existsSync(old2)).toBe(true);
  });

  it('inspectZombieTmux handles missing tmux cleanly and only kills idle detached zero-child shell sessions', () => {
    const missing = inspectZombieTmux({
      spawnFn: () => ({ error: { code: 'ENOENT' }, status: null, stdout: '', stderr: '' }),
    });
    expect(missing).toEqual({ available: false, sessionsChecked: 0, reclaimable: [], killed: [], kept: [] });

    const nowMs = 1_700_000_000_000;
    const oldActivity = Math.floor(nowMs / 1000) - 30 * 3600;
    const recentActivity = Math.floor(nowMs / 1000) - 2 * 3600;
    const killedNames = [];

    const res = inspectZombieTmux({
      tmuxIdleHours: 24,
      apply: true,
      nowMs,
      spawnFn: (cmd, args) => {
        if (cmd === 'tmux' && args[0] === 'list-sessions') {
          return {
            status: 0,
            stdout: [
              `attached-sess\t1\t${oldActivity}`,
              `recent-sess\t0\t${recentActivity}`,
              `busy-cmd-sess\t0\t${oldActivity}`,
              `child-proc-sess\t0\t${oldActivity}`,
              `zombie-sess\t0\t${oldActivity}`,
            ].join('\n'),
            stderr: '',
          };
        }
        if (cmd === 'tmux' && args[0] === 'list-panes') {
          const target = args[3];
          if (target === 'busy-cmd-sess') return { status: 0, stdout: '101\tvim\n', stderr: '' };
          if (target === 'child-proc-sess') return { status: 0, stdout: '102\tbash\n', stderr: '' };
          if (target === 'zombie-sess') return { status: 0, stdout: '103\t-bash\n104\tzsh\n', stderr: '' };
        }
        if (cmd === 'pgrep') {
          if (args[1] === '102') return { status: 0, stdout: '999\n', stderr: '' };
          return { status: 1, stdout: '', stderr: '' };
        }
        if (cmd === 'tmux' && args[0] === 'kill-session') {
          killedNames.push(args[2]);
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 1, stdout: '', stderr: '' };
      },
    });

    expect(res.available).toBe(true);
    expect(res.sessionsChecked).toBe(5);
    expect(res.reclaimable.map((s) => s.name)).toEqual(['zombie-sess']);
    expect(res.killed.map((s) => s.name)).toEqual(['zombie-sess']);
    expect(killedNames).toEqual(['zombie-sess']);
    expect(res.kept).toHaveLength(4);
  });

  it('inspectOrphanProcesses strictly protects core services and only auto-kills safe headless test/browser orphans', () => {
    expect(PROTECTED_PROCESS_RE.test('/usr/local/bin/xray run')).toBe(true);
    expect(PROTECTED_PROCESS_RE.test('/usr/sbin/unbound -d')).toBe(true);
    expect(PROTECTED_PROCESS_RE.test('/usr/sbin/tailscaled')).toBe(true);
    expect(PROTECTED_PROCESS_RE.test('/home/cindy/.config/CindyGlobal/remote-desktop-service/state/node')).toBe(true);

    const killedPids = [];
    const oldSec = 30 * 3600;
    const youngSec = 3600;
    const psOutput = [
      ` 1001 1 cindy ? ${oldSec} /usr/local/bin/xray run -c /etc/xray/config.json`,
      ` 1002 1 cindy ? ${oldSec} /usr/sbin/unbound -d`,
      ` 1003 1 cindy ? ${oldSec} /usr/sbin/tailscaled`,
      ` 1004 1 cindy ? ${oldSec} /home/cindy/.config/CindyGlobal/remote-desktop-service/server`,
      ` 1005 1 cindy ? ${oldSec} /usr/bin/node /app/node_modules/vitest/vitest.mjs`,
      ` 1006 1 cindy ? ${oldSec} /usr/bin/chromium --headless --remote-debugging-port=0`,
      ` 1007 1 cindy ? ${oldSec} /usr/bin/python3 /opt/work/custom-worker.py`,
      ` 1008 1 cindy ? ${youngSec} /usr/bin/node /app/node_modules/jest/bin/jest.js`,
      ` 1009 200 cindy ? ${oldSec} /usr/bin/node /app/node_modules/vitest/vitest.mjs`,
      ` 1010 1 root ? ${oldSec} /usr/bin/node /app/node_modules/vitest/vitest.mjs`,
      ` 1011 1 cindy pts/0 ${oldSec} /usr/bin/node /app/node_modules/vitest/vitest.mjs`,
    ].join('\n');

    const res = inspectOrphanProcesses({
      orphanMinHours: 24,
      apply: true,
      killOrphans: true,
      currentUser: 'cindy',
      platform: 'linux',
      spawnFn: () => ({ status: 0, stdout: psOutput, stderr: '' }),
      killFn: (pid) => { killedPids.push(pid); },
    });

    expect(res.available).toBe(true);
    expect(res.reclaimable.map((p) => p.pid)).toEqual([1005, 1006]);
    expect(res.killed.map((p) => p.pid)).toEqual([1005, 1006]);
    expect(killedPids).toEqual([1005, 1006]);
    expect(res.reportedOrphans.map((p) => p.pid)).toEqual([1007]);
  });
});
