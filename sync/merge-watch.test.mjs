// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WATCHED_REPOS, completion, dispatchNotice, runEngine, watch } from './merge-watch.mjs';

test('scheduler receives one complete frame for a silent round', () => {
  const frame = completion({ status: 'PENDING', notify: false });
  assert.deepEqual(frame, {
    protocol: 'cindy-script/1', type: 'complete',
    resultText: '{"status":"PENDING","notify":false}',
  });
});

// The watch logic handles any number of repos; production watches only this repo (WATCHED_REPOS).
const skills = 'second-repo';
const rules = 'ai-workspace';

test('the merge watch follows only this repo since skills moved in (PraiseZhu/ai-workspace#242)', () => {
  assert.deepEqual(WATCHED_REPOS, ['ai-workspace']);
});
const green = { name: 'personal-ci', status: 'completed', conclusion: 'success' };

function fixture(t) {
  mkdirSync('_tmp', { recursive: true });
  const dir = mkdtempSync('_tmp/merge-watch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heads = { [skills]: 'a'.repeat(40), [rules]: 'b'.repeat(40) };
  /** @type {Record<string, {name?:string, status:string, conclusion?:string}[]>} */
  const runs = { [skills]: [green], [rules]: [green] };
  const calls = [];
  const notices = [];
  /** @type {{head: (repo:string) => string, checks: (repo:string) => object, sync: (versions:object) => ReturnType<typeof runEngine>}} */
  const deps = {
    head: repo => heads[repo],
    checks: repo => ({ runs: runs[repo], statuses: [] }),
    sync: versions => { calls.push(versions); return 'OK'; },
  };
  return {
    dir, heads, runs, calls, deps, notices,
    tick: (send = msg => notices.push(msg)) => watch(dir, () => deps, send, { repos: [skills, rules] }),
    state: () => JSON.parse(readFileSync(join(dir, 'merge-watch.json'), 'utf8')),
  };
}

test('SC1 either repository can trigger one sync and persist both versions', async t => {
  const f = fixture(t);
  for (const repo of [skills, rules]) {
    f.heads[repo] = 'c'.repeat(40);
    assert.equal((await f.tick()).status, 'OK');
    assert.deepEqual(f.calls.splice(0), [f.heads]);
    assert.deepEqual(f.state().synced, f.heads);
  }
});

test('SC6 same warnings across commits stay quiet until the list changes', async t => {
  const f = fixture(t);
  let alerts = ['A', 'B'];
  f.deps.sync = () => ({ status: 'ATTENTION', alerts });
  assert.equal((await f.tick()).notify, true);
  f.heads[skills] = 'c'.repeat(40);
  alerts = ['B', 'A'];
  assert.equal((await f.tick()).notify, false);
  f.heads[skills] = 'd'.repeat(40);
  alerts = ['C'];
  assert.equal((await f.tick()).notify, true);
  assert.equal(f.notices.length, 2);
});

test('SC2 a second invocation reads state and skips the same pair', async t => {
  const f = fixture(t);
  await f.tick();
  assert.equal((await f.tick()).status, 'UNCHANGED');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.notices, []);
});

test('SC3 wait for both repositories, including missing checks and reruns', async t => {
  const f = fixture(t);
  for (const runs of [[], [{ ...green, status: 'in_progress' }], [green, { status: 'queued' }]]) {
    f.runs[rules] = runs;
    assert.equal((await f.tick()).status, 'PENDING');
    assert.equal(f.calls.length, 0);
  }
  f.runs[rules] = [green];
  await f.tick();
  assert.equal(f.calls.length, 1);
});

test('SC4 notify once per failed commit, even when the other branch advances', async t => {
  const f = fixture(t);
  f.runs[skills] = [green, { ...green, name: 'scan', conclusion: 'failure' }];
  assert.equal((await f.tick()).notify, true);
  f.heads[rules] = 'd'.repeat(40);
  assert.equal((await f.tick()).notify, false);
  f.heads[skills] = 'e'.repeat(40);
  assert.equal((await f.tick()).notify, true);
  assert.equal(f.calls.length, 0);
});

test('SC5 lock contention is silent and leaves the next round runnable', async t => {
  const f = fixture(t);
  const sync = f.deps.sync;
  f.deps.sync = () => 'SKIPPED_LOCKED';
  assert.equal((await f.tick()).notify, false);
  f.deps.sync = sync;
  await f.tick();
  assert.equal(f.calls.length, 1);
});

test('SC6 notify once, stop on ATTENTION and limit engine errors to one retry', async t => {
  for (const result of ['ATTENTION', 'ERROR']) {
    const f = fixture(t);
    const sync = f.deps.sync;
    let attempts = 0;
    f.deps.sync = () => { attempts++; return result; };
    assert.equal((await f.tick()).notify, true);
    for (let i = 0; i < 4; i++) assert.equal((await f.tick()).notify, false);
    assert.equal(attempts, result === 'ATTENTION' ? 1 : 2);
    assert.deepEqual(f.state().synced, {});
    f.heads[rules] = 'd'.repeat(40);
    f.deps.sync = sync;
    assert.equal((await f.tick()).notify, false);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.state().synced, f.heads);
  }
});

test('a lock does not consume the retry after an engine failure', async t => {
  const f = fixture(t);
  const sync = f.deps.sync;
  f.deps.sync = () => 'ERROR';
  assert.equal((await f.tick()).notify, true);
  f.deps.sync = () => 'SKIPPED_LOCKED';
  assert.equal((await f.tick()).notify, false);
  f.deps.sync = sync;
  assert.equal((await f.tick()).status, 'OK');
  assert.deepEqual(f.state().synced, f.heads);
});

test('a failing commit status or skipped job never starts the engine', async t => {
  const f = fixture(t);
  f.deps.checks = () => ({ runs: [green], statuses: [{ state: 'failure' }] });
  await f.tick();
  f.deps.checks = () => ({ runs: [{ ...green, conclusion: 'skipped' }], statuses: [] });
  await f.tick();
  assert.equal(f.calls.length, 0);
});

test('SC10 if either main moves before launch, wait and recheck the new pair next round', async t => {
  for (const repo of [skills, rules]) {
    const f = fixture(t);
    f.deps.checks = () => {
      f.heads[repo] = 'f'.repeat(40);
      return { runs: [green], statuses: [] };
    };
    assert.equal((await f.tick()).status, 'MOVED');
    assert.equal(f.calls.length, 0);
    assert.equal((await f.tick()).status, 'OK');
    assert.deepEqual(f.calls, [f.heads]);
  }
});

test('check --briefing distinguishes lock, timeout, missing summary and attention', () => {
  for (const [status, stderr, expected] of /** @type {[number|null,string,string][]} */ ([
    [0, 'status=OK | online=5/5', 'OK'],
    [0, 'status=ATTENTION | online=5/5', 'ATTENTION'],
    [2, '', 'SKIPPED_LOCKED'], [null, '', 'ERROR'], [1, '', 'ERROR'], [0, '', 'ERROR'],
  ])) {
    const actual = runEngine('fleet state', (bin, args, options) => {
      assert.equal(bin, process.execPath);
      assert.match(args[0], /sync-fleet\.mjs$/);
      assert.deepEqual(args.slice(1), ['check', '--briefing', '--state-dir', 'fleet state']);
      assert.equal(options.timeout, 540000);
      return { status, stderr, stdout: 'CINDY_PRECHECK_OK\n' };
    });
    assert.equal(/** @type {{status?:string}} */ (actual).status ?? actual, expected);
  }
});

test('a rejected delivery is retried without repeating the sync', async t => {
  const f = fixture(t);
  f.deps.sync = () => { f.calls.push(1); return 'ATTENTION'; };
  await assert.rejects(f.tick(() => { throw Error('rejected'); }), /rejected/);
  assert.equal((await f.tick()).status, 'RETRY_NOTICE');
  assert.equal((await f.tick()).status, 'UNCHANGED');
  assert.equal(f.calls.length, 1);
  assert.equal(f.notices.length, 1);
});

test('script errors notify once per incident and never relay exception text', async t => {
  const f = fixture(t);
  const fail = () => watch(f.dir, () => { throw Error('private details'); }, msg => f.notices.push(msg));
  await fail();
  await fail();
  assert.equal(f.notices.length, 1);
  assert.doesNotMatch(f.notices[0], /private/);
  await f.tick();
  await fail();
  assert.equal(f.notices.length, 2);
});

test('send only to the configured session and require a successful receipt', async () => {
  const frames = [];
  const send = ok => dispatchNotice('manager', 'notice', {
    next: async () => ({ value: JSON.stringify({
      type: 'call_result', id: 'dispatch-1', ok: true, result: { ok },
    }) }),
  }, frame => frames.push(frame));
  await send(true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].method, 'sessions.dispatch');
  assert.deepEqual(frames[0].params, { target_session_id: 'manager', message: 'notice' });
  await assert.rejects(send(false), /dispatch failed/);
});

test('deduplicate actual warning details regardless of job timing', () => {
  const result = runEngine('example', () => ({
    status: 0, stdout: 'CINDY_PRECHECK_OK',
    stderr: 'status=ATTENTION | duration=300s\nalerts_detail=first；second\n',
  }));
  assert.deepEqual(result, { status: 'ATTENTION', alerts: ['first', 'second'] });
});

test('SC6 recovery ends the current incident', async t => {
  const f = fixture(t);
  f.deps.sync = () => ({ status: 'ATTENTION', alerts: ['offline'] });
  await f.tick();
  const attention = f.deps.sync;
  f.deps.sync = () => 'OK';
  f.heads[rules] = 'd'.repeat(40);
  await f.tick();
  assert.equal(f.notices.length, 1);
  f.heads[rules] = 'e'.repeat(40);
  f.deps.sync = attention;
  await f.tick();
  assert.equal(f.notices.length, 2);
});

test('SC6 preserve alerts after multiline errors but exclude notices', () => {
  const result = runEngine('example', () => ({
    status: 0, stdout: 'CINDY_PRECHECK_OK',
    stderr: 'status=ATTENTION | duration=1s\nalerts_detail=A\nB；C\nnotices=info\n',
  }));
  assert.deepEqual(/** @type {{alerts:string[]}} */ (result).alerts, ['A\nB', 'C']);
});

test('with the default list a new ai-workspace head alone starts one sync, and a red ai-workspace head names the workbench repo', async t => {
  const f = fixture(t);
  const tick = () => watch(f.dir, () => f.deps, msg => f.notices.push(msg));
  assert.equal((await tick()).status, 'OK');
  assert.deepEqual(f.calls.splice(0), [{ [rules]: f.heads[rules] }]);
  f.heads[rules] = 'e'.repeat(40);
  f.runs[rules] = [green, { ...green, name: 'scan', conclusion: 'failure' }];
  assert.equal((await tick()).status, 'FAILED');
  assert.match(f.notices.at(-1), /工作台仓 eeeeeeeeee 的主分支检查失败/);
  assert.equal(f.calls.length, 0);
});
