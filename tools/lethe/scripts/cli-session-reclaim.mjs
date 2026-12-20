#!/usr/bin/env node
// 跨平台 CLI 会话日志回收与云端孤儿资源清理（Claude / Codex / Pi + 僵尸 tmux + 孤儿无头测试进程）：
//   - 四道硬门禁（白名单路径+非软链+黑名单拒绝 / 保留天数 / lsof 占用 fail-closed / Cindy 活跃会话库核验 fail-closed）；
//   - 个人机使用 stats 模式只统计不删；云主机使用 reclaim/apply 模式安全回收；
//   - 严格保护核心系统与网络服务进程（Cindy / Xray / Unbound / Tailscale / sshd / systemd 等绝不触碰）。
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, extname, join, parse, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defaultCindyAppData,
  isForbiddenPath,
  selectProfileMainDatabases,
} from './lib/cindy-profile.mjs';
import { evaluateLsofResult, isBenignLsofStderr } from './lib/lsof-parse.mjs';
import { readSessionsCrossPlatform } from './session-evidence.mjs';

const TERMINAL_STATUSES = new Set(['archived', 'deleted']);
const IDLE_SHELL_RE = /^-?(?:bash|zsh|sh|fish|dash)$/i;

export const PROTECTED_PROCESS_RE = /cindy|xray|unbound|tailscaled?|sshd|systemd|xvfb|x11vnc|vnc|dbus|gvfs|lethe|remote-desktop-service|agent-secret/i;
export const SAFE_ORPHAN_KILL_RE = /(?:vitest|jest|pytest|playwright|chromium.*--headless|chrome.*--headless)/i;

const PROTECTED_SEGMENTS = new Set([
  'settings.json',
  'settings.local.json',
  'claude.md',
  'agents.md',
  'memory.md',
  'skills',
  'rules',
  'auth.json',
  'credentials',
  '.env',
  'locationlock',
  '.gemini',
]);

const PROTECTED_EXTENSIONS = new Set([
  '.db',
  '.sqlite',
  '.sqlite3',
]);

const PROTECTED_SUFFIXES = [
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
];

export function isProtectedCliPath(filePath, rootBase = '') {
  if (!filePath || typeof filePath !== 'string') return true;
  if (isForbiddenPath(filePath)) return true;
  const normalized = filePath.replace(/\\/g, '/');
  const checkPath = rootBase
    ? relative(rootBase, filePath).replace(/\\/g, '/')
    : normalized;
  const segments = checkPath.split('/').filter(Boolean);
  for (const seg of segments) {
    const low = seg.toLowerCase();
    if (PROTECTED_SEGMENTS.has(low)) return true;
    if (low.startsWith('.env.')) return true;
    if (low.startsWith('credentials.')) return true;
  }
  const baseLow = basename(filePath).toLowerCase();
  if (PROTECTED_SEGMENTS.has(baseLow)) return true;
  if (baseLow.startsWith('.env.') || baseLow.startsWith('credentials.')) return true;
  if (PROTECTED_EXTENSIONS.has(extname(baseLow))) return true;
  if (PROTECTED_SUFFIXES.some((s) => baseLow.endsWith(s))) return true;
  return false;
}

function isRealDirectory(dirPath) {
  try {
    const st = lstatSync(dirPath);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function ancestorsAreRealDirs(baseDir, relSegments) {
  let cursor = baseDir;
  if (!isRealDirectory(cursor)) return false;
  for (const seg of relSegments) {
    cursor = join(cursor, seg);
    if (!isRealDirectory(cursor)) return false;
  }
  return true;
}

export function discoverCliWhitelistRoots(home = homedir()) {
  if (!isRealDirectory(home)) return [];
  const roots = [];
  const fixedSpecs = [
    { rel: ['.claude', 'projects'], category: 'claude-projects', requiredExt: '.jsonl' },
    { rel: ['.claude', 'debug'], category: 'claude-debug', requiredExt: null },
    { rel: ['.claude', 'shell-snapshots'], category: 'claude-shell-snapshots', requiredExt: null },
    { rel: ['.codex', 'sessions'], category: 'codex-sessions', requiredExt: '.jsonl' },
    { rel: ['.pi', 'agent', 'sessions'], category: 'pi-sessions', requiredExt: '.jsonl' },
  ];
  for (const spec of fixedSpecs) {
    if (ancestorsAreRealDirs(home, spec.rel)) {
      roots.push({
        dir: join(home, ...spec.rel),
        category: spec.category,
        requiredExt: spec.requiredExt,
      });
    }
  }

  let homeEntries = [];
  try {
    homeEntries = readdirSync(home, { withFileTypes: true });
  } catch {
    return roots;
  }
  for (const entry of homeEntries) {
    const name = entry.name;
    if (/^\.claude-cindy-[^/\\]+$/.test(name)) {
      if (ancestorsAreRealDirs(home, [name, 'projects'])) {
        roots.push({
          dir: join(home, name, 'projects'),
          category: 'claude-cindy-projects',
          requiredExt: '.jsonl',
        });
      }
    } else if (/^\.codex-cindy-[^/\\]+$/.test(name)) {
      if (ancestorsAreRealDirs(home, [name])) {
        roots.push({
          dir: join(home, name),
          category: 'codex-cindy',
          requiredExt: '.jsonl',
        });
      }
    }
  }
  return roots;
}

function collectWhitelistedFiles(home) {
  const roots = discoverCliWhitelistRoots(home);
  const files = [];
  const deniedCount = { count: 0 };

  const walk = (dir, category, requiredExt) => {
    if (!isRealDirectory(dir)) return;
    if (isProtectedCliPath(dir, home)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        deniedCount.count += 1;
        continue;
      }
      if (st.isDirectory()) {
        if (isProtectedCliPath(full, home)) {
          deniedCount.count += 1;
          continue;
        }
        walk(full, category, requiredExt);
        continue;
      }
      if (!st.isFile()) continue;
      if (isProtectedCliPath(full, home)) {
        deniedCount.count += 1;
        continue;
      }
      if (requiredExt && extname(full).toLowerCase() !== requiredExt) continue;
      files.push({ path: full, bytes: st.size, mtimeMs: st.mtimeMs, category });
    }
  };

  for (const r of roots) {
    walk(r.dir, r.category, r.requiredExt);
  }
  return { files, denied: deniedCount.count };
}

async function loadActiveCindySessionIds({ appData, databasesOverride, platform = process.platform, home = homedir() } = {}) {
  const dbs = Array.isArray(databasesOverride)
    ? databasesOverride
    : selectProfileMainDatabases(appData ?? defaultCindyAppData(platform, process.env, home)).map((d) => d.db);

  if (dbs.length === 0) {
    return { ok: true, dbCount: 0, activeIds: new Set(), reason: null };
  }

  const activeIds = new Set();
  for (const db of dbs) {
    const res = await readSessionsCrossPlatform(db);
    if (!res.ok) {
      return { ok: false, dbCount: dbs.length, activeIds: new Set(), reason: res.reason || 'cindy-db-unreadable' };
    }
    for (const row of res.rows) {
      const status = String(row?.status || '').toLowerCase();
      if (!TERMINAL_STATUSES.has(status) && typeof row?.id === 'string' && row.id.trim()) {
        activeIds.add(row.id.trim().toLowerCase());
      }
    }
  }
  return { ok: true, dbCount: dbs.length, activeIds, reason: null };
}

function matchesActiveCindySession(filePath, activeIds) {
  if (!activeIds || activeIds.size === 0) return false;
  const baseLow = basename(filePath).toLowerCase();
  const stemLow = parse(filePath).name.toLowerCase();
  if (activeIds.has(stemLow) || activeIds.has(baseLow)) return true;
  for (const id of activeIds) {
    if (id.length >= 6 && (stemLow.includes(id) || baseLow.includes(id))) return true;
  }
  return false;
}

function safeRealpath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

const MAX_LSOF_BATCH_SIZE = 500;
const MAX_LSOF_BATCH_CHARS = 65_536;

function chunkLsofPaths(filePaths, batchSize = 100) {
  const maxCount = Math.max(1, Math.min(MAX_LSOF_BATCH_SIZE, Math.trunc(Number(batchSize) || 100)));
  const chunks = [];
  let current = [];
  let currentChars = 0;

  for (const fp of filePaths) {
    const len = String(fp).length + 1;
    if (current.length > 0 && (current.length >= maxCount || currentChars + len > MAX_LSOF_BATCH_CHARS)) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(fp);
    currentChars += len;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function parseLsofBatchOpenNames(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  let currentPid = null;
  let pidCount = 0;
  let pidHasName = false;
  let pendingFd = false;
  const names = [];

  for (const line of lines) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);

    if (tag === 'p') {
      if (!/^p\d+$/.test(line)) return { ok: false, names: [] };
      if (currentPid !== null && (!pidHasName || pendingFd)) {
        return { ok: false, names: [] };
      }
      currentPid = val;
      pidCount += 1;
      pidHasName = false;
      pendingFd = false;
      continue;
    }

    if (tag === 'c') {
      if (currentPid === null || pendingFd) return { ok: false, names: [] };
      continue;
    }

    if (tag === 'f') {
      if (currentPid === null || !val || pendingFd) return { ok: false, names: [] };
      pendingFd = true;
      continue;
    }

    if (tag === 'n') {
      if (currentPid === null || !val) return { ok: false, names: [] };
      names.push(val);
      pidHasName = true;
      pendingFd = false;
      continue;
    }

    return { ok: false, names: [] };
  }

  if (pidCount === 0 || !pidHasName || pendingFd) {
    return { ok: false, names: [] };
  }

  return { ok: true, names };
}

function isBenignLsofStderrForFile(stderr, filePath) {
  return isBenignLsofStderr(stderr, filePath) && isBenignLsofStderr(stderr, safeRealpath(filePath));
}

function runLsofBatchChunk(chunk, lsofBin, spawnFn, results, allowRetry = true) {
  if (chunk.length === 0) return;

  const proc = spawnFn(lsofBin, ['-nP', '-F', 'pcn', '--', ...chunk], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!proc || proc.error || proc.signal || (proc.status !== 0 && proc.status !== 1)) {
    for (const f of chunk) results.set(f, 'unknown');
    return;
  }

  const stdout = String(proc.stdout ?? '');
  const stderr = String(proc.stderr ?? '');
  const benignStderr = chunk.every((f) => isBenignLsofStderrForFile(stderr, f));

  if (!benignStderr) {
    if (allowRetry && chunk.length > 1 && /No such file or directory|can't stat/i.test(stderr)) {
      const existing = [];
      const missing = [];
      for (const f of chunk) {
        if (existsSync(f)) existing.push(f);
        else missing.push(f);
      }
      if (missing.length > 0) {
        for (const f of missing) results.set(f, 'unknown');
        runLsofBatchChunk(existing, lsofBin, spawnFn, results, false);
        return;
      }

      const namedInErr = [];
      const notNamed = [];
      for (const f of chunk) {
        const rp = safeRealpath(f);
        if (stderr.includes(f) || (rp !== f && stderr.includes(rp))) namedInErr.push(f);
        else notNamed.push(f);
      }
      if (namedInErr.length > 0 && notNamed.length > 0) {
        for (const f of namedInErr) results.set(f, 'unknown');
        runLsofBatchChunk(notNamed, lsofBin, spawnFn, results, false);
        return;
      }

      const benignSubset = [];
      const nonBenignSubset = [];
      for (const f of chunk) {
        if (isBenignLsofStderrForFile(stderr, f)) benignSubset.push(f);
        else nonBenignSubset.push(f);
      }
      if (benignSubset.length > 0 && nonBenignSubset.length > 0) {
        for (const f of nonBenignSubset) results.set(f, 'unknown');
        runLsofBatchChunk(benignSubset, lsofBin, spawnFn, results, false);
        return;
      }

      if (/No such file or directory/i.test(stderr)) {
        const mid = Math.floor(chunk.length / 2);
        runLsofBatchChunk(chunk.slice(0, mid), lsofBin, spawnFn, results, false);
        runLsofBatchChunk(chunk.slice(mid), lsofBin, spawnFn, results, false);
        return;
      }
    }

    for (const f of chunk) results.set(f, 'unknown');
    return;
  }

  if (proc.status === 1 && stdout === '') {
    for (const f of chunk) results.set(f, 'idle');
    return;
  }

  if (stdout !== '') {
    const parsed = parseLsofBatchOpenNames(stdout);
    if (!parsed.ok || parsed.names.length === 0) {
      for (const f of chunk) results.set(f, 'unknown');
      return;
    }

    const candidateLookup = new Map();
    const addCandidateKey = (key, candidate) => {
      if (!key) return;
      let set = candidateLookup.get(key);
      if (!set) {
        set = new Set();
        candidateLookup.set(key, set);
      }
      set.add(candidate);
    };
    for (const f of chunk) {
      addCandidateKey(f, f);
      const rp = safeRealpath(f);
      if (rp !== f) addCandidateKey(rp, f);
    }

    const occupied = new Set();
    let hasUnmatchedName = false;
    for (const rawName of parsed.names) {
      const cleaned = rawName.replace(/ \(deleted\)$/, '');
      const probeKeys = new Set([
        rawName,
        cleaned,
        safeRealpath(rawName),
        safeRealpath(cleaned),
      ]);
      let matchedCount = 0;
      for (const key of probeKeys) {
        const matched = candidateLookup.get(key);
        if (matched) {
          for (const candidate of matched) {
            occupied.add(candidate);
            matchedCount += 1;
          }
        }
      }
      if (matchedCount === 0) {
        hasUnmatchedName = true;
      }
    }

    const unmatchedState = hasUnmatchedName ? 'unknown' : 'idle';
    for (const f of chunk) {
      results.set(f, occupied.has(f) ? 'occupied' : unmatchedState);
    }
    return;
  }

  for (const f of chunk) results.set(f, 'unknown');
}

export function checkFilesOpenViaLsofBatch(filePaths, lsofBin, spawnFn = spawnSync, { batchSize = 100 } = {}) {
  const results = new Map();
  if (!Array.isArray(filePaths) || filePaths.length === 0) return results;
  if (!lsofBin) {
    for (const f of filePaths) results.set(f, 'unknown');
    return results;
  }
  const chunks = chunkLsofPaths(filePaths, batchSize);
  for (const chunk of chunks) {
    runLsofBatchChunk(chunk, lsofBin, spawnFn, results, true);
  }
  return results;
}

export function checkFileOpenViaLsof(filePath, lsofBin, spawnFn = spawnSync) {
  const proc = spawnFn(lsofBin, ['-nP', '-F', 'pcn', '--', filePath], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const verdict = evaluateLsofResult(proc, filePath);
  if (verdict === 'idle' && isBenignLsofStderrForFile(proc?.stderr, filePath)) return 'idle';
  if (verdict === 'occupied') return 'occupied';
  return 'unknown';
}

export function inspectZombieTmux({
  tmuxIdleHours = 24,
  apply = false,
  nowMs = Date.now(),
  spawnFn = spawnSync,
} = {}) {
  const empty = { available: false, sessionsChecked: 0, reclaimable: [], killed: [], kept: [] };
  const listRes = spawnFn('tmux', ['list-sessions', '-F', '#{session_name}\t#{session_attached}\t#{session_activity}'], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (listRes?.error?.code === 'ENOENT') {
    return empty;
  }
  if (listRes?.error) {
    return empty;
  }
  if (listRes.status !== 0) {
    const stderr = String(listRes.stderr || '');
    if (/no server running|no current client|can't find session|error connecting to/i.test(stderr)) {
      return { available: true, sessionsChecked: 0, reclaimable: [], killed: [], kept: [] };
    }
    return { ...empty, reason: stderr.trim().slice(0, 120) || `exit=${listRes.status}` };
  }

  const lines = String(listRes.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const minIdleSec = Math.max(0, Number(tmuxIdleHours)) * 3600;
  const nowSec = nowMs / 1000;
  const reclaimable = [];
  const killed = [];
  const kept = [];

  for (const line of lines) {
    const [name, attachedRaw, activityRaw] = line.split('\t');
    if (!name) continue;
    const attached = Number(attachedRaw);
    const activitySec = Number(activityRaw);
    if (!Number.isFinite(attached) || attached > 0) {
      kept.push({ name, reason: 'attached' });
      continue;
    }
    const idleSec = Number.isFinite(activitySec) ? nowSec - activitySec : -1;
    if (idleSec < minIdleSec) {
      kept.push({ name, reason: 'recent-activity' });
      continue;
    }

    const panesRes = spawnFn('tmux', ['list-panes', '-s', '-t', name, '-F', '#{pane_pid}\t#{pane_current_command}'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (panesRes?.error || panesRes.status !== 0) {
      kept.push({ name, reason: 'panes-unreadable' });
      continue;
    }
    const paneLines = String(panesRes.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (paneLines.length === 0) {
      kept.push({ name, reason: 'no-panes' });
      continue;
    }

    let allPanesIdle = true;
    let keepReason = null;
    for (const pLine of paneLines) {
      const [pidStr, cmd] = pLine.split('\t');
      if (!/^\d+$/.test(pidStr || '') || !IDLE_SHELL_RE.test(String(cmd || '').trim())) {
        allPanesIdle = false;
        keepReason = `active-command:${cmd || 'unknown'}`;
        break;
      }
      const childrenRes = spawnFn('pgrep', ['-P', pidStr], {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (childrenRes?.error) {
        allPanesIdle = false;
        keepReason = 'pgrep-unavailable';
        break;
      }
      // pgrep 无子进程时退出 1 且 stdout 为空；退出 0 表示存在子进程，其余一律 fail-closed
      if (childrenRes.status !== 1 || String(childrenRes.stdout || '').trim() !== '') {
        allPanesIdle = false;
        keepReason = 'has-child-process';
        break;
      }
    }

    if (!allPanesIdle) {
      kept.push({ name, reason: keepReason || 'busy' });
      continue;
    }

    const info = { name, idleHours: Math.round((idleSec / 3600) * 10) / 10, panes: paneLines.length };
    reclaimable.push(info);
    if (apply) {
      const killRes = spawnFn('tmux', ['kill-session', '-t', name], {
        encoding: 'utf8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (!killRes?.error && killRes.status === 0) {
        killed.push(info);
      }
    }
  }

  return {
    available: true,
    sessionsChecked: lines.length,
    reclaimable,
    killed,
    kept,
  };
}

export function inspectOrphanProcesses({
  orphanMinHours = 24,
  apply = false,
  killOrphans = false,
  currentUser,
  platform = process.platform,
  spawnFn = spawnSync,
  killFn = (pid, sig) => process.kill(pid, sig),
} = {}) {
  const empty = { available: false, checked: 0, reclaimable: [], killed: [], reportedOrphans: [] };
  if (platform === 'win32') return empty;
  let me = currentUser;
  if (!me) {
    try {
      me = userInfo().username;
    } catch {
      return empty;
    }
  }
  const psRes = spawnFn('ps', ['-eo', 'pid=,ppid=,user=,tty=,etimes=,args='], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (psRes?.error || psRes.status !== 0) return empty;

  const minSec = Math.max(0, Number(orphanMinHours)) * 3600;
  const lines = String(psRes.stdout || '').split(/\r?\n/).filter((l) => l.trim());
  const reclaimable = [];
  const killed = [];
  const reportedOrphans = [];

  for (const line of lines) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const user = m[3];
    const tty = m[4];
    const etimes = Number(m[5]);
    const args = m[6].trim();

    if (pid === process.pid) continue;
    if (ppid !== 1) continue;
    if (tty !== '?') continue;
    if (user !== me) continue;
    if (!Number.isFinite(etimes) || etimes < minSec) continue;
    if (PROTECTED_PROCESS_RE.test(args)) continue;

    const procInfo = { pid, ppid, user, tty, etimes, args };
    if (SAFE_ORPHAN_KILL_RE.test(args)) {
      reclaimable.push(procInfo);
      if (apply && killOrphans) {
        try {
          killFn(pid, 'SIGTERM');
          killed.push(procInfo);
        } catch {
          // 进程已退出或权限变化则忽略
        }
      }
    } else {
      reportedOrphans.push(procInfo);
    }
  }

  return {
    available: true,
    checked: lines.length,
    reclaimable,
    killed,
    reportedOrphans,
  };
}

export async function scanCliSessions({
  mode = 'stats',
  retentionDays = 7,
  tmuxIdleHours = 24,
  orphanMinHours = 24,
  home = homedir(),
  appData,
  databasesOverride,
  nowMs = Date.now(),
  platform = process.platform,
  spawnFn = spawnSync,
  lsofBin,
  lsofBatchSize = 100,
  currentUser,
} = {}) {
  const { files, denied } = collectWhitelistedFiles(home);
  const cutoffMs = nowMs - Math.max(0, Number(retentionDays)) * 86_400_000;
  const cindy = await loadActiveCindySessionIds({ appData, databasesOverride, platform, home });

  let totalFiles = 0;
  let totalBytes = 0;
  let expiredFiles = 0;
  let expiredBytes = 0;
  const expiredCandidates = [];
  const skipped = {
    denied,
    activeSession: 0,
    openByLsof: 0,
    lsofUnknown: 0,
    lsofUnavailable: 0,
    cindyUnreadable: 0,
  };

  for (const f of files) {
    totalFiles += 1;
    totalBytes += f.bytes;
    if (f.mtimeMs < cutoffMs) {
      expiredFiles += 1;
      expiredBytes += f.bytes;
      expiredCandidates.push(f);
    }
  }

  const resolvedLsof = lsofBin !== undefined
    ? lsofBin
    : (platform !== 'win32' ? ['/usr/sbin/lsof', '/usr/bin/lsof'].find((p) => existsSync(p)) || null : null);
  const lsofAvailable = Boolean(resolvedLsof);
  const reclaimable = [];
  let reclaimableFiles = 0;
  let reclaimableBytes = 0;

  if (mode === 'stats') {
    // 个人机 stats 模式：只统计体积与可回收量，绝不删除，也不调用 lsof，且保持 reclaimable 为 [] 避免报表膨胀
    for (const f of expiredCandidates) {
      if (!cindy.ok) {
        skipped.cindyUnreadable += 1;
        continue;
      }
      if (matchesActiveCindySession(f.path, cindy.activeIds)) {
        skipped.activeSession += 1;
        continue;
      }
      reclaimableFiles += 1;
      reclaimableBytes += f.bytes;
    }
  } else if (!cindy.ok) {
    // Gate 4 fail-closed: Cindy 会话库存在但不可读，0 删除
    skipped.cindyUnreadable = expiredCandidates.length;
  } else if (!lsofAvailable) {
    // Gate 3 fail-closed: lsof 不可用，0 删除
    skipped.lsofUnavailable = expiredCandidates.length;
  } else {
    // 先过 Gate 4（活跃 Cindy 会话），再批量调用 lsof 检查占用（Gate 3）
    const lsofCandidates = [];
    for (const f of expiredCandidates) {
      if (matchesActiveCindySession(f.path, cindy.activeIds)) {
        skipped.activeSession += 1;
        continue;
      }
      lsofCandidates.push(f);
    }
    const lsofStates = checkFilesOpenViaLsofBatch(
      lsofCandidates.map((f) => f.path),
      resolvedLsof,
      spawnFn,
      { batchSize: lsofBatchSize },
    );
    for (const f of lsofCandidates) {
      const lsofState = lsofStates.get(f.path);
      if (lsofState === 'occupied') {
        skipped.openByLsof += 1;
        continue;
      }
      if (lsofState !== 'idle') {
        skipped.lsofUnknown += 1;
        continue;
      }
      reclaimable.push(f);
      reclaimableFiles += 1;
      reclaimableBytes += f.bytes;
    }
  }

  const tmux = mode === 'stats'
    ? { available: false, sessionsChecked: 0, reclaimable: [], killed: [], kept: [] }
    : inspectZombieTmux({ tmuxIdleHours, apply: false, nowMs, spawnFn });
  const orphans = mode === 'stats'
    ? { available: false, checked: 0, reclaimable: [], killed: [], reportedOrphans: [] }
    : inspectOrphanProcesses({ orphanMinHours, apply: false, killOrphans: false, currentUser, platform, spawnFn });

  return {
    ok: cindy.ok,
    mode,
    retentionDays,
    cindyCheckOk: cindy.ok,
    cindyError: cindy.reason,
    cindyDbCount: cindy.dbCount,
    lsofAvailable,
    totalFiles,
    totalBytes,
    expiredFiles,
    expiredBytes,
    reclaimableFiles,
    reclaimableBytes,
    reclaimable,
    skipped,
    tmux,
    orphans,
  };
}

export async function reclaimCliSessions({
  apply = false,
  retentionDays = 7,
  tmuxIdleHours = 24,
  orphanMinHours = 24,
  killOrphans = false,
  home = homedir(),
  appData,
  databasesOverride,
  nowMs = Date.now(),
  platform = process.platform,
  spawnFn = spawnSync,
  lsofBin,
  lsofBatchSize = 100,
  killFn,
  currentUser,
} = {}) {
  const scan = await scanCliSessions({
    mode: 'reclaim',
    retentionDays,
    tmuxIdleHours,
    orphanMinHours,
    home,
    appData,
    databasesOverride,
    nowMs,
    platform,
    spawnFn,
    lsofBin,
    lsofBatchSize,
    currentUser,
  });

  const deletedPaths = [];
  let deletedBytes = 0;

  if (apply && scan.cindyCheckOk && scan.lsofAvailable) {
    for (const item of scan.reclaimable) {
      try {
        if (isProtectedCliPath(item.path, home)) continue;
        const st = lstatSync(item.path);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        unlinkSync(item.path);
        deletedPaths.push(item.path);
        deletedBytes += st.size;
      } catch {
        // 文件可能并发消失，忽略
      }
    }
  }

  const tmux = apply && scan.cindyCheckOk
    ? inspectZombieTmux({ tmuxIdleHours, apply: true, nowMs, spawnFn })
    : scan.tmux;
  const orphans = apply && scan.cindyCheckOk
    ? inspectOrphanProcesses({ orphanMinHours, apply: true, killOrphans, currentUser, platform, spawnFn, killFn })
    : scan.orphans;

  return {
    ...scan,
    apply,
    deletedFiles: deletedPaths.length,
    deletedBytes,
    reclaimedBytes: deletedBytes,
    deletedPaths,
    tmux,
    orphans,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'stats';
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
  };
  const retentionRaw = getArg('--retention-days');
  const retentionDays = retentionRaw !== null ? Number(retentionRaw) : 7;
  const compactJson = argv.includes('--json');

  let result;
  if (cmd === 'stats') {
    result = await scanCliSessions({ mode: 'stats', retentionDays });
  } else if (cmd === 'preview') {
    result = await reclaimCliSessions({ apply: false, retentionDays });
  } else if (cmd === 'apply') {
    result = await reclaimCliSessions({ apply: true, retentionDays, killOrphans: true });
  } else {
    throw new Error(`未知子命令: ${cmd}（支持 stats | preview | apply）`);
  }

  process.stdout.write(`${compactJson ? JSON.stringify(result) : JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`${err.message || err}\n`);
    process.exit(1);
  });
}
