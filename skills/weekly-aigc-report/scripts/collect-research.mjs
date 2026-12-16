#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { weekWindow } from './week-window.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_NAMES = new Set(JSON.parse(readFileSync(join(ROOT, 'config', 'report.json'), 'utf8')).research.plugin_repo_names);

function parseArgs(argv) {
  const out = { fromFixture: null, out: null, now: null, db: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from-fixture') out.fromFixture = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--now') out.now = argv[++i];
    else if (argv[i] === '--db') out.db = argv[++i];
  }
  return out;
}

function fail(msg, extra) {
  process.stderr.write(msg + '\n' + (extra || ''));
  process.exit(2);
}

function filterSessions(sessionsDoc) {
  const tmpIn = join(ROOT, 'runs', '_filter-in.json');
  const tmpOut = join(ROOT, 'runs', '_filter-out.json');
  writeFileSync(tmpIn, JSON.stringify(sessionsDoc));
  const filter = join(ROOT, 'scripts', 'filter_sessions.py');
  const r = spawnSync('python3', [filter, tmpIn, tmpOut], { encoding: 'utf8' });
  if (r.status !== 0) fail('fetch_failed filter\n', r.stderr || '');
  return JSON.parse(readFileSync(tmpOut, 'utf8'));
}

function remoteOf(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  const r = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.trim();
}

function repoNameFromRemote(url) {
  if (!url) return null;
  return url.replace(/\.git$/, '').split('/').pop();
}

function looksResearch(title) {
  const t = title || '';
  if (/调研|研究|deep research|摸底|方案对比/.test(t) && !/PR #|提交 PR|修 bug|fix\(/.test(t)) return true;
  return /调研|研究/.test(t);
}

function collectLive(window, db) {
  const tmp = join(mkdtempSync(join(tmpdir(), 'weekly-sessions-')), 'sessions.json');
  const args = [
    join(ROOT, 'scripts', 'list-sessions-local.py'),
    '--from', window.start,
    '--to', window.end,
    '--out', tmp,
  ];
  if (db) args.push('--db', db);
  const r = spawnSync('python3', args, { encoding: 'utf8' });
  if (r.status !== 0) fail('fetch_failed', r.stderr || r.stdout || '');
  try {
    return JSON.parse(readFileSync(tmp, 'utf8'));
  } catch (e) {
    fail('fetch_failed parse', String(e));
  }
}

function coverageOf(raw) {
  const sessions = raw.sessions || [];
  const pages = raw.pages || raw.query_coverage?.pages_fetched || 1;
  const hasMore = raw.hasMore === true || raw.query?.hasMore === true;
  return {
    requested_window: raw.query || raw.query_coverage?.requested_window || {},
    pages_fetched: Number(pages),
    total_raw: sessions.length,
    hasMore: hasMore === true,
  };
}

function assertCoverage(raw, queryCoverage) {
  const sessions = raw.sessions || [];
  const hasMore = queryCoverage.hasMore;
  if (sessions.length === 0 && queryCoverage.pages_fetched === 1 && queryCoverage.hasMore !== false && raw.force_coverage_ok !== true) {
    if (raw.coverage_mode === 'suspect' || hasMore === true || raw.expect_coverage_suspect) {
      fail('coverage_suspect');
    }
  }
  if (hasMore === true && queryCoverage.pages_fetched < 2 && raw.allow_truncated !== true) {
    fail('coverage_suspect');
  }
}

function keepResearch(sessions, raw) {
  const skipped_no_remote = [];
  const pre = [];
  for (const s of sessions) {
    if (s.force_no_remote) {
      skipped_no_remote.push({ title: s.title, cwd: s.workingDir || s.cwd });
      continue;
    }
    pre.push(s);
  }
  const filtered = filterSessions({ query: raw.query || {}, sessions: pre });
  const kept = [];
  for (const s of filtered.sessions || []) {
    const cwd = s.workingDir || s.cwd;
    let name = s.project;
    if (cwd && existsSync(cwd)) {
      const remote = remoteOf(cwd);
      if (!remote) {
        skipped_no_remote.push({ title: s.title, cwd });
        continue;
      }
      name = repoNameFromRemote(remote);
    }
    if (!PLUGIN_NAMES.has(name)) continue;
    if (!looksResearch(s.title)) continue;
    kept.push({ ...s, project: name });
  }
  return { kept, skipped_no_remote };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const window = weekWindow(args.now ? new Date(args.now) : new Date());
  let raw;
  if (args.fromFixture) {
    raw = JSON.parse(readFileSync(args.fromFixture, 'utf8'));
  } else {
    raw = collectLive(window, args.db);
  }
  const sessions = raw.sessions || [];
  const queryCoverage = coverageOf(raw);
  assertCoverage(raw, queryCoverage);
  const { kept, skipped_no_remote } = keepResearch(sessions, raw);
  const body = {
    source: args.fromFixture ? 'fixture' : 'local-db',
    window,
    query_coverage: queryCoverage,
    total_raw: sessions.length,
    kept: kept.length,
    sessions: kept,
    skipped_no_remote,
  };
  const text = JSON.stringify(body, null, 2) + '\n';
  if (args.out) writeFileSync(args.out, text);
  process.stdout.write(text);
}

main();
