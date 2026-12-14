import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireSingleInstanceLock } from './sync-fleet.mjs';

const repos = ['project-skills', 'ai-workspace'];

function checkState({ runs, statuses }) {
  if (runs.some(r => r.status === 'completed' && r.conclusion !== 'success') ||
      statuses.some(s => ['failure', 'error'].includes(s.state))) return 'FAILED';
  // Both workflows finish with personal-ci. A lone early job cannot release a commit.
  if (!runs.some(r => r.name === 'personal-ci') ||
      runs.some(r => r.status !== 'completed') ||
      statuses.some(s => s.state !== 'success')) return 'PENDING';
  return 'OK';
}

function readState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { synced: {}, alerts: {} };
  }
}

export function watch(dir, { head, checks, sync }) {
  // Serialize the read/modify/write even when two scheduler runs start together.
  // The child engine still owns sync.lock, shared with the morning/evening jobs.
  const lock = acquireSingleInstanceLock(join(dir, 'merge-watch.lock'));
  if (!lock.acquired) return { status: 'SKIPPED_LOCKED', notify: false };
  try {
    const path = join(dir, 'merge-watch.json');
    const state = readState(path);
    const heads = Object.fromEntries(repos.map(repo => [repo, head(repo)]));
    const save = () => {
      writeFileSync(path + '.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
      renameSync(path + '.tmp', path);
    };
    const result = (status, notify = false) => ({ status, heads, notify });
    if (repos.every(repo => state.synced[repo] === heads[repo])) return result('UNCHANGED');
    const key = repos.map(repo => heads[repo]).join('/');
    if (state.stopped === key) return result('ALREADY_ATTEMPTED');

    const outcomes = repos.map(repo => checkState(checks(repo, heads[repo])));
    const failed = repos.filter((_, i) => outcomes[i] === 'FAILED');
    if (failed.length) {
      const notify = failed.some(repo => state.alerts[repo] !== heads[repo]);
      for (const repo of failed) state.alerts[repo] = heads[repo];
      if (notify) save();
      return { ...result('FAILED', notify), failed };
    }
    if (outcomes.includes('PENDING')) return result('PENDING');
    if (repos.some(repo => head(repo) !== heads[repo])) return result('MOVED');

    const status = sync(heads);
    if (status === 'SKIPPED_LOCKED') return result(status);
    if (status !== 'OK') {
      // ATTENTION completed the pass. Only an interrupted pass gets one retry.
      const notify = state.alerts.sync !== key;
      if (status === 'ATTENTION' || !notify) state.stopped = key;
      state.alerts.sync = key;
      save();
      return result(status, notify);
    }
    state.synced = heads;
    delete state.stopped;
    state.alerts = {};
    save();
    return result('OK');
  } finally {
    lock.release();
  }
}

export async function github() {
  const helper = join(homedir(), '.claude/skills/approve-exec/scripts/lib/app-token.mjs');
  const { getInstallationToken } = await import(pathToFileURL(helper).href);
  const token = getInstallationToken('PraiseZhu', { app: 'PraiseDEVIN' });
  if (!token) throw new Error('Missing GitHub App installation');
  function api(repo, path, paginate = false) {
    const args = ['api', 'repos/PraiseZhu/' + repo + '/' + path];
    if (paginate) args.push('--paginate', '--slurp');
    const result = spawnSync('gh', args, {
      encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GH_TOKEN: token, GH_HOST: 'github.com' },
    });
    if (result.status !== 0) throw new Error('GitHub query failed: ' + repo);
    return JSON.parse(result.stdout);
  }
  return {
    head(repo) {
      const sha = api(repo, 'git/ref/heads/main').object.sha;
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid HEAD');
      return sha;
    },
    checks(repo, sha) {
      const base = 'commits/' + sha;
      const pages = api(repo, base + '/check-runs?per_page=100', true);
      const combined = api(repo, base + '/status?per_page=100', true);
      const runs = pages.flatMap(p => p.check_runs);
      const statuses = combined.flatMap(p => p.statuses);
      if (runs.length !== pages[0].total_count || statuses.length !== combined[0].total_count ||
          runs.some(r => r.head_sha !== sha) || combined.some(p => p.sha !== sha)) {
        throw new Error('Incomplete check results');
      }
      return { runs, statuses };
    },
  };
}

export function runEngine(dir, spawn = spawnSync) {
  const engine = fileURLToPath(new URL('./sync-fleet.mjs', import.meta.url));
  const child = spawn(process.execPath, [engine, 'check', '--briefing', '--state-dir', dir], {
    encoding: 'utf8', timeout: 540000,
  });
  if (child.status === 2 && child.stdout.trim() === 'CINDY_PRECHECK_OK') return 'SKIPPED_LOCKED';
  if (child.status !== 0 || child.stdout.trim() !== 'CINDY_PRECHECK_OK') return 'ERROR';
  // --briefing exits 0 for ATTENTION too. Use this process's summary, not a shared file.
  return child.stderr.match(/^status=(OK|ATTENTION) \|/m)?.[1] ?? 'ERROR';
}

export function completion(result) {
  return { protocol: 'cindy-script/1', type: 'complete', resultText: JSON.stringify(result) };
}

// Completed passes can carry fleet warnings. Escalate to the scheduler if the
// host cannot post a local notification, as for other failures.
export function needsFailureNotice(result, spawn = spawnSync) {
  if (!result.notify) return false;
  if (result.status !== 'ATTENTION') return true;
  const message = '五机同步已运行，有告警，请查看同步报告。';
  return spawn('/usr/bin/osascript', ['-e', 'display notification "' + message + '" with title "工作台同步"'],
    { timeout: 10000 }).status !== 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , flag, dir] = process.argv;
  if (flag !== '--state-dir' || !dir || process.argv.length !== 4) {
    throw new Error('Usage: node merge-watch.mjs --state-dir <fleet-state-dir>');
  }
  try {
    const result = watch(dir, { ...await github(), sync: () => runEngine(dir) });
    if (needsFailureNotice(result)) {
      console.error('Fleet sync needs attention: ' + JSON.stringify(result));
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(completion(result)));
    }
  } catch {
    console.error('Merge watch failed. Check GitHub App access and fleet state directory.');
    process.exitCode = 1;
  }
}
