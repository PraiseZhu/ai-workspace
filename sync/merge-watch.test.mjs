import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { completion, needsFailureNotice, runEngine, watch } from './merge-watch.mjs';

test('attention goes to the local notification service with scheduler fallback', () => {
  const result = { status: 'ATTENTION', notify: true };
  assert.equal(needsFailureNotice(result, () => ({ status: 0 })), false);
  assert.equal(needsFailureNotice(result, () => ({ status: 1 })), true);
  assert.equal(needsFailureNotice({ status: 'ERROR', notify: true }, assert.fail), true);
  assert.equal(needsFailureNotice({ ...result, notify: false }, assert.fail), false);
});

test('scheduler receives one complete frame for a silent round', () => {
  const frame = completion({ status: 'PENDING', notify: false });
  assert.deepEqual(frame, {
    protocol: 'cindy-script/1', type: 'complete',
    resultText: '{"status":"PENDING","notify":false}',
  });
});

const skills = 'project-skills';
const rules = 'ai-workspace';
const green = { name: 'personal-ci', status: 'completed', conclusion: 'success' };

function fixture(t) {
  mkdirSync('_tmp', { recursive: true });
  const dir = mkdtempSync('_tmp/merge-watch-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heads = { [skills]: 'a'.repeat(40), [rules]: 'b'.repeat(40) };
  const runs = { [skills]: [green], [rules]: [green] };
  const calls = [];
  const deps = {
    head: repo => heads[repo],
    checks: repo => ({ runs: runs[repo], statuses: [] }),
    sync: versions => { calls.push(versions); return 'OK'; },
  };
  return {
    dir, heads, runs, calls, deps,
    tick: () => watch(dir, deps),
    state: () => JSON.parse(readFileSync(join(dir, 'merge-watch.json'), 'utf8')),
  };
}

test('SC1 either repository can trigger one sync and persist both versions', t => {
  const f = fixture(t);
  for (const repo of [skills, rules]) {
    f.heads[repo] = 'c'.repeat(40);
    assert.equal(f.tick().status, 'OK');
    assert.deepEqual(f.calls.splice(0), [f.heads]);
    assert.deepEqual(f.state().synced, f.heads);
  }
});

test('SC2 a second invocation reads state and skips the same pair', t => {
  const f = fixture(t);
  f.tick();
  assert.equal(f.tick().status, 'UNCHANGED');
  assert.equal(f.calls.length, 1);
});

test('SC3 wait for both repositories, including missing checks and reruns', t => {
  const f = fixture(t);
  for (const runs of [[], [{ ...green, status: 'in_progress' }], [green, { status: 'queued' }]]) {
    f.runs[rules] = runs;
    assert.equal(f.tick().status, 'PENDING');
    assert.equal(f.calls.length, 0);
  }
  f.runs[rules] = [green];
  f.tick();
  assert.equal(f.calls.length, 1);
});

test('SC4 notify once per failed commit, even when the other branch advances', t => {
  const f = fixture(t);
  f.runs[skills] = [green, { ...green, name: 'scan', conclusion: 'failure' }];
  assert.equal(f.tick().notify, true);
  f.heads[rules] = 'd'.repeat(40);
  assert.equal(f.tick().notify, false);
  f.heads[skills] = 'e'.repeat(40);
  assert.equal(f.tick().notify, true);
  assert.equal(f.calls.length, 0);
});

test('SC5 lock contention is silent and leaves the next round runnable', t => {
  const f = fixture(t);
  const sync = f.deps.sync;
  f.deps.sync = () => 'SKIPPED_LOCKED';
  assert.equal(f.tick().notify, false);
  f.deps.sync = sync;
  f.tick();
  assert.equal(f.calls.length, 1);
});

test('SC6 notify once, stop on ATTENTION and limit engine errors to one retry', t => {
  for (const result of ['ATTENTION', 'ERROR']) {
    const f = fixture(t);
    const sync = f.deps.sync;
    let attempts = 0;
    f.deps.sync = () => { attempts++; return result; };
    assert.equal(f.tick().notify, true);
    for (let i = 0; i < 4; i++) assert.equal(f.tick().notify, false);
    assert.equal(attempts, result === 'ATTENTION' ? 1 : 2);
    assert.deepEqual(f.state().synced, {});
    f.heads[rules] = 'd'.repeat(40);
    f.deps.sync = sync;
    assert.equal(f.tick().notify, false);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.state().synced, f.heads);
  }
});

test('a lock does not consume the retry after an engine failure', t => {
  const f = fixture(t);
  const sync = f.deps.sync;
  f.deps.sync = () => 'ERROR';
  assert.equal(f.tick().notify, true);
  f.deps.sync = () => 'SKIPPED_LOCKED';
  assert.equal(f.tick().notify, false);
  f.deps.sync = sync;
  assert.equal(f.tick().status, 'OK');
  assert.deepEqual(f.state().synced, f.heads);
});

test('a failing commit status or skipped job never starts the engine', t => {
  const f = fixture(t);
  f.deps.checks = () => ({ runs: [green], statuses: [{ state: 'failure' }] });
  f.tick();
  f.deps.checks = () => ({ runs: [{ ...green, conclusion: 'skipped' }], statuses: [] });
  f.tick();
  assert.equal(f.calls.length, 0);
});

test('SC10 if either main moves before launch, wait and recheck the new pair next round', t => {
  for (const repo of [skills, rules]) {
    const f = fixture(t);
    f.deps.checks = () => {
      f.heads[repo] = 'f'.repeat(40);
      return { runs: [green], statuses: [] };
    };
    assert.equal(f.tick().status, 'MOVED');
    assert.equal(f.calls.length, 0);
    assert.equal(f.tick().status, 'OK');
    assert.deepEqual(f.calls, [f.heads]);
  }
});

test('check --briefing distinguishes lock, timeout, missing summary and attention', () => {
  for (const [status, stderr, expected] of [
    [0, 'status=OK | online=5/5', 'OK'],
    [0, 'status=ATTENTION | online=5/5', 'ATTENTION'],
    [2, '', 'SKIPPED_LOCKED'], [null, '', 'ERROR'], [1, '', 'ERROR'], [0, '', 'ERROR'],
  ]) {
    const actual = runEngine('fleet state', (bin, args, options) => {
      assert.equal(bin, process.execPath);
      assert.match(args[0], /sync-fleet\.mjs$/);
      assert.deepEqual(args.slice(1), ['check', '--briefing', '--state-dir', 'fleet state']);
      assert.equal(options.timeout, 540000);
      return { status, stderr, stdout: 'CINDY_PRECHECK_OK\n' };
    });
    assert.equal(actual, expected);
  }
});
