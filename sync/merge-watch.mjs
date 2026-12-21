// @ts-check
import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acquireSingleInstanceLock } from './sync-fleet.mjs';

// Skills, the sweeper and the rules all live in this repo since PraiseZhu/ai-workspace#242.
export const WATCHED_REPOS = ['ai-workspace'];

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

function decide(state, { head, checks, sync }, repos) {
  const heads = Object.fromEntries(repos.map(repo => [repo, head(repo)]));
  const result = (status, notify = false) => ({ status, heads, notify });
  if (repos.every(repo => state.synced[repo] === heads[repo])) return result('UNCHANGED');
  const key = repos.map(repo => heads[repo]).join('/');
  if (state.stopped === key) {
    return { ...result('UNCHANGED'), previous: state.lastAttempt ?? 'ALREADY_ATTEMPTED' };
  }

  const outcomes = repos.map(repo => checkState(checks(repo, heads[repo])));
  const failed = repos.filter((_, i) => outcomes[i] === 'FAILED');
  if (failed.length) {
    const fresh = failed.filter(repo => state.alerts[repo] !== heads[repo]);
    for (const repo of failed) state.alerts[repo] = heads[repo];
    return { ...result('FAILED', fresh.length > 0), failed: fresh };
  }
  if (outcomes.includes('PENDING')) return result('PENDING');
  if (repos.some(repo => head(repo) !== heads[repo])) return result('MOVED');

  const pass = sync(heads);
  const status = pass.status ?? pass;
  if (status === 'SKIPPED_LOCKED') return result(status);
  state.lastAttempt = status;
  if (status === 'ATTENTION') {
    // Compare the warning list independently of the commit and device scan order.
    const warnings = JSON.stringify([...(pass.alerts ?? [])].sort());
    const notify = state.warnings !== warnings;
    state.warnings = warnings;
    state.stopped = key;
    return result(status, notify);
  }
  if (status !== 'OK') {
    const notify = state.alerts.sync !== key;
    if (!notify) state.stopped = key;
    state.alerts.sync = key;
    return result(status, notify);
  }
  state.synced = heads;
  delete state.warnings;
  delete state.stopped;
  state.alerts = {};
  return result('OK');
}

function messageFor(result) {
  const prefix = '五机自动同步异常，请按既有规则处理并决定是否通知用户。';
  if (result.status === 'FAILED') {
    const failed = result.failed.map(repo =>
      (repo === 'ai-workspace' ? '工作台仓 ' : `${repo} `) + result.heads[repo].slice(0, 10));
    return prefix + failed.join('、') + ' 的主分支检查失败，未启动同步。';
  }
  if (result.status === 'ATTENTION') return prefix + '本轮告警清单有变化，请核对最新同步报告。';
  if (result.status === 'ERROR') return prefix + '同步引擎异常退出或超时，请检查本轮执行情况。';
  return prefix + '轮询脚本出错，请检查仓库访问及状态目录。';
}

export async function watch(dir, source, dispatch, { repos = WATCHED_REPOS } = {}) {
  let lock;
  try {
    lock = acquireSingleInstanceLock(join(dir, 'merge-watch.lock'));
    if (!lock.acquired) return { status: 'SKIPPED_LOCKED', notify: false };
    const path = join(dir, 'merge-watch.json');
    const state = readState(path);
    const save = () => {
      writeFileSync(path + '.tmp', JSON.stringify(state) + '\n', { mode: 0o600 });
      renameSync(path + '.tmp', path);
    };
    // Persist the decision and message together. Retry delivery without re-running the engine.
    let result;
    if (state.pending) {
      result = { status: 'RETRY_NOTICE', notify: true };
    } else {
      try {
        result = decide(state, await source(), repos);
        delete state.scriptFailed;
      } catch {
        result = { status: 'SCRIPT_ERROR', notify: !state.scriptFailed };
        state.scriptFailed = true;
      }
      if (result.notify) state.pending = messageFor(result);
      save();
    }
    if (state.pending) {
      await dispatch(state.pending);
      delete state.pending;
      save();
    }
    return result;
  } finally {
    if (lock?.acquired) lock.release();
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

/** @param {string} dir
 * @param {(bin:string, args:string[], options:{encoding:'utf8', timeout:number}) => {stdout:string, stderr:string, status:number|null}} [spawn] */
export function runEngine(dir, spawn = spawnSync) {
  const engine = fileURLToPath(new URL('./sync-fleet.mjs', import.meta.url));
  const child = spawn(process.execPath, [engine, 'check', '--briefing', '--state-dir', dir], {
    encoding: 'utf8', timeout: 540000,
  });
  if (child.status === 2 && child.stdout.trim() === 'CINDY_PRECHECK_OK') return 'SKIPPED_LOCKED';
  if (child.status !== 0 || child.stdout.trim() !== 'CINDY_PRECHECK_OK') return 'ERROR';
  // --briefing exits 0 for ATTENTION too. Use this process's summary, not a shared file.
  const status = child.stderr.match(/^status=(OK|ATTENTION) \|/m)?.[1] ?? 'ERROR';
  if (status !== 'ATTENTION') return status;
  const details = child.stderr.split(/(?:^|\n)alerts_detail=/, 2)[1]?.split('\nnotices=', 1)[0].trim();
  const alerts = details ? details.split('；') : [];
  const conflicts = Number(child.stderr.match(/conflicts=(\d+)/)?.[1]);
  if (conflicts) alerts.push('conflicts=' + conflicts);
  return { status, alerts };
}

export function completion(result) {
  return { protocol: 'cindy-script/1', type: 'complete', resultText: JSON.stringify(result) };
}

export async function dispatchNotice(target, message, input, write) {
  if (!target) throw new Error('Missing sync manager destination');
  write({
    protocol: 'cindy-script/1', type: 'call', id: 'dispatch-1', method: 'sessions.dispatch',
    params: { target_session_id: target, message },
  });
  const response = JSON.parse((await input.next()).value);
  const receipt = response.result;
  if (response.type !== 'call_result' || response.id !== 'dispatch-1' ||
      response.ok !== true || !receipt || typeof receipt !== 'object' || receipt.ok === false) {
    throw new Error('Sync manager dispatch failed');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = createInterface({ input: process.stdin });
  const input = lines[Symbol.asyncIterator]();
  const write = frame => console.log(JSON.stringify(frame));
  let attempted = false;
  const dispatch = async message => {
    attempted = true;
    await dispatchNotice(process.env.FLEET_MANAGER_SESSION, message, input, write);
  };
  try {
    const start = JSON.parse((await input.next()).value);
    if (start.type !== 'start' || !process.env.FLEET_MANAGER_SESSION) throw new Error('Invalid scheduler context');
    const [, , flag, dir] = process.argv;
    if (flag !== '--state-dir' || !dir || process.argv.length !== 4) throw new Error('Invalid arguments');
    const result = await watch(dir, async () => ({ ...await github(), sync: () => runEngine(dir) }), dispatch);
    write(completion(result));
  } catch {
    if (!attempted) {
      try {
        await dispatch(messageFor({ status: 'SCRIPT_ERROR' }));
      } catch {
        console.error('Could not report script error to sync manager.');
      }
    }
    console.error('Merge watch failed. Check scheduler dispatch and fleet state.');
    process.exitCode = 1;
  } finally {
    lines.close();
  }
}
