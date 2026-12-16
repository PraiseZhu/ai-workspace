#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_CONFIG, DEFAULT_OWNER, getInstallationToken, INSTALLATION_OWNERS } from '../../approve-exec/scripts/lib/app-token.mjs';
import { ghEnvFor, personalGhEnv } from '../../approve-exec/scripts/lib/github.mjs';
import { weekWindow } from './week-window.mjs';
import { reportRepoName } from './mivo-repo.mjs';

export const GH_APP = 'PraiseTriage';
export const DEFAULT_OWNERS = Object.freeze([...INSTALLATION_OWNERS]);
const PAGE = 100;

export function coveredSearchExclusions() {
  const repos = APP_CONFIG[GH_APP]?.repositories ?? {};
  const terms = [];
  for (const [owner, scope] of Object.entries(repos)) {
    if (scope === '*') terms.push(`-user:${owner}`);
    else if (Array.isArray(scope)) for (const r of scope) terms.push(`-repo:${r}`);
  }
  return terms;
}

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase());

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`);
    error.code = 'MISSING_INSTALLATION';
    throw error;
  }
  return getInstallationToken(owner, options);
}

function defaultAuthor(env = process.env) {
  return env.WEEKLY_AIGC_AUTHOR || env.APPROVE_EXEC_OWNER || DEFAULT_OWNER;
}

function parseArgs(argv) {
  const out = { fromFixture: null, out: null, now: null, owners: [], author: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from-fixture') out.fromFixture = argv[++i];
    else if (argv[i] === '--out') out.out = argv[++i];
    else if (argv[i] === '--now') out.now = argv[++i];
    else if (argv[i] === '--owner') out.owners.push(argv[++i]);
    else if (argv[i] === '--author') out.author = argv[++i];
  }
  return out;
}

function loadFixture(path) {
  const text = readFileSync(path, 'utf8').trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function normalize(rows) {
  return rows.map((r) => ({
    number: r.number,
    title: r.title,
    repo: r.repo || r.repository?.nameWithOwner || r.repository?.name,
    state: String(r.state || '').toLowerCase(),
    url: r.url,
    closedAt: r.closedAt ?? null,
    createdAt: r.createdAt ?? null,
  }));
}

function summarize(prs) {
  const byRepo = {};
  const byState = {};
  for (const p of prs) {
    const name = reportRepoName(p.repo) || p.repo;
    byRepo[name] = (byRepo[name] || 0) + 1;
    byState[p.state] = (byState[p.state] || 0) + 1;
  }
  return { total: prs.length, byRepo, byState };
}

function ymd(iso) {
  return iso.slice(0, 10);
}

function createdQuery(startIso, endExclusiveIso) {
  const start = ymd(startIso);
  const endInclusive = new Date(Date.parse(endExclusiveIso) - 1);
  const end = endInclusive.toISOString().slice(0, 10);
  return `${start}..${end}`;
}

export function ghSearch(createdRange, {
  owner = DEFAULT_OWNER,
  repo = null,
  excludeTerms = null,
  author,
  spawn = spawnSync,
  env = process.env,
  getToken,
  envCache = null,
} = {}) {
  const targetAuthor = author || defaultAuthor(env);
  const isCatchAll = Array.isArray(excludeTerms) && excludeTerms.length > 0;
  const q = ['search', 'prs'];
  let childEnv;
  if (isCatchAll) {
    // PraiseTriage 未覆盖的仓主（如 makecindy、其他外部仓）和未授权仓只能以个人身份补全检索
    q.push(
      `--author=${targetAuthor}`, `--created=${createdRange}`,
      '--sort', 'created', '--order', 'asc', '--limit', String(PAGE),
      '--json', 'number,title,repository,state,url,closedAt,createdAt',
      '--', ...excludeTerms,
    );
    childEnv = personalGhEnv(env);
  } else {
    const targetOwner = repo ? String(repo).split('/')[0] : String(owner);
    const scopeFlag = repo ? `--repo=${repo}` : `--owner=${targetOwner}`;
    q.push(
      scopeFlag, `--author=${targetAuthor}`, `--created=${createdRange}`,
      '--sort', 'created', '--order', 'asc', '--limit', String(PAGE),
      '--json', 'number,title,repository,state,url,closedAt,createdAt',
    );
    const cacheKey = `${targetOwner.toLowerCase()}\0${String(repo || '').toLowerCase()}`;
    childEnv = envCache?.has(cacheKey)
      ? envCache.get(cacheKey)
      : ghEnvFor(targetOwner, {
        app: GH_APP,
        repository: repo || '',
        env,
        getToken: getToken ?? resolveAppToken,
      });
    if (envCache && !envCache.has(cacheKey)) envCache.set(cacheKey, childEnv);
  }
  const r = spawn('gh', q, { encoding: 'utf8', env: childEnv });
  if (r.error || r.status !== 0) {
    const err = new Error('fetch_failed');
    err.detail = r.stderr || r.stdout || r.error?.message || '';
    throw err;
  }
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error('fetch_failed parse');
  }
}

export function collectLive(window, {
  owners = null,
  author,
  spawn = spawnSync,
  env = process.env,
  getToken,
} = {}) {
  const endDay = createdQuery(window.start, window.end).split('..')[1];
  const initialStartDay = ymd(window.start);
  const created = `${initialStartDay}..${endDay}`;
  const seen = new Set();
  const loggedFallbackOwners = new Set();
  const rows = [];
  let pages = 0;
  const envCache = new Map();
  const explicitOwners = Array.isArray(owners) && owners.length > 0;
  const targets = explicitOwners
    ? owners.map((target) => {
      const isRepo = String(target).includes('/');
      return { owner: isRepo ? String(target).split('/')[0] : String(target), repo: isRepo ? String(target) : null, excludeTerms: null };
    })
    : [
      ...DEFAULT_OWNERS.map((owner) => ({ owner, repo: null, excludeTerms: null })),
      { owner: null, repo: null, excludeTerms: coveredSearchExclusions() },
    ];
  for (const target of targets) {
    let startDay = initialStartDay;
    let ownerPages = 0;
    while (ownerPages < 20) {
      ownerPages += 1;
      pages += 1;
      const range = `${startDay}..${endDay}`;
      const batch = ghSearch(range, { ...target, author, spawn, env, getToken, envCache });
      if (!Array.isArray(batch)) throw new Error('fetch_failed parse');
      let lastCreated = null;
      for (const row of batch) {
        lastCreated = row.createdAt || lastCreated;
        const fullRepo = row.repository?.nameWithOwner || row.repo || '';
        if (target.excludeTerms) {
          const rowOwner = fullRepo.split('/')[0];
          const ownerKey = rowOwner.toLowerCase();
          if (rowOwner && !loggedFallbackOwners.has(ownerKey)) {
            loggedFallbackOwners.add(ownerKey);
            process.stderr.write(`personal_fallback: ${rowOwner}\n`);
          }
        }
        const key = `${fullRepo}#${row.number}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }
      if (batch.length < PAGE) break;
      if (!lastCreated) throw new Error('fetch_failed page_cursor');
      const lastDay = lastCreated.slice(0, 10);
      const sameDay = batch.filter((r) => (r.createdAt || '').slice(0, 10) === lastDay).length;
      if (sameDay >= PAGE) throw new Error('fetch_failed page_overflow');
      const next = new Date(`${lastDay}T00:00:00.000Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      const nextDay = next.toISOString().slice(0, 10);
      if (nextDay > endDay || nextDay === startDay) throw new Error('fetch_failed page_stuck');
      startDay = nextDay;
    }
  }
  return { rows, pages, created };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const window = weekWindow(args.now ? new Date(args.now) : new Date());
  let prs;
  let source = 'fixture';
  let created = null;
  let pages = 0;
  if (args.fromFixture) {
    prs = normalize(loadFixture(args.fromFixture));
  } else {
    source = 'gh';
    let live;
    try {
      live = collectLive(window, {
        owners: args.owners.length ? args.owners : null,
        author: args.author || undefined,
      });
    } catch (e) {
      process.stderr.write((e.message.startsWith('fetch_failed') ? e.message : 'fetch_failed') + '\n' + (e.detail || e.message || '') + '\n');
      process.exit(2);
    }
    prs = normalize(live.rows);
    created = live.created;
    pages = live.pages;
  }
  const body = {
    source,
    window,
    created,
    pages,
    gitlab: { status: 'empty', prs: [] },
    prs,
    summary: summarize(prs),
  };
  const text = JSON.stringify(body, null, 2) + '\n';
  if (args.out) writeFileSync(args.out, text);
  process.stdout.write(text);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
