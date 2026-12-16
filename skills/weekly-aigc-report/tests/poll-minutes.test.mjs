import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const poll = join(root, 'scripts', 'poll-minutes.mjs');
const hook = join(root, 'scripts', 'pre-run-hook.sh');
const fixtures = join(root, 'tests', 'fixtures');
const now = '2026-08-17T09:05:00+08:00';

function runPoll(args) {
  return spawnSync(process.execPath, [poll, ...args], { encoding: 'utf8' });
}

function runHook(extraEnv) {
  return spawnSync('bash', [hook], {
    encoding: 'utf8',
    env: { ...process.env, WEEKLY_AIGC_SKIP_DESKTOP: '1', ...extraEnv },
  });
}

const fails = [];

const miss = runPoll(['--from-fixture', join(fixtures, 'wiki-children-miss.json'), '--now', now, '--require-found']);
if (miss.status !== 2 || !String(miss.stderr).includes('minutes_not_found')) {
  fails.push(`miss: status=${miss.status} stderr=${miss.stderr}`);
}

const hit = runPoll(['--from-fixture', join(fixtures, 'wiki-children-hit.json'), '--now', now, '--require-found']);
if (hit.status !== 0) {
  fails.push(`hit: status=${hit.status} stderr=${hit.stderr} stdout=${hit.stdout}`);
}

const ff = runPoll(['--from-fixture', join(fixtures, 'wiki-children-fetch-failed.json'), '--now', now, '--require-found']);
if (ff.status !== 2 || !String(ff.stderr).includes('fetch_failed')) {
  fails.push(`fetch_failed fixture: status=${ff.status} stderr=${ff.stderr}`);
}

const hookMiss = runHook({
  WEEKLY_AIGC_POLL_FIXTURE: join(fixtures, 'wiki-children-miss.json'),
  WEEKLY_AIGC_POLL_NOW: now,
});
if (hookMiss.status !== 2 || !String(hookMiss.stdout).includes('本周纪要还没建')) {
  fails.push(`hook miss: status=${hookMiss.status} stdout=${hookMiss.stdout}`);
}

const hookFf = runHook({
  WEEKLY_AIGC_POLL_FIXTURE: join(fixtures, 'wiki-children-fetch-failed.json'),
  WEEKLY_AIGC_POLL_NOW: now,
});
if (hookFf.status !== 2 || String(hookFf.stdout).includes('还没建') || !String(hookFf.stdout).includes('查询失败')) {
  fails.push(`hook fetch_failed: status=${hookFf.status} stdout=${hookFf.stdout}`);
}

const hookHit = runHook({
  WEEKLY_AIGC_POLL_FIXTURE: join(fixtures, 'wiki-children-hit.json'),
  WEEKLY_AIGC_POLL_NOW: now,
});
if (hookHit.status !== 0) {
  fails.push(`hook hit: status=${hookHit.status} stdout=${hookHit.stdout} stderr=${hookHit.stderr}`);
}

const missingLv = join(fixtures, '__nonexistent_local_values__.json');
const liveNoLv = spawnSync(process.execPath, [poll, '--now', now], {
  encoding: 'utf8',
  env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: missingLv },
});
if (liveNoLv.status === 0 || !String(liveNoLv.stderr).includes('local-values.json')) {
  fails.push(`sc7 poll live without local-values: status=${liveNoLv.status} stderr=${liveNoLv.stderr}`);
}
const locateScript = join(dirname(poll), 'locate-mention.mjs');
const minutesFixture = join(fixtures, 'week-minutes.json');
const locNoLv = spawnSync(process.execPath, [locateScript, '--from', minutesFixture], {
  encoding: 'utf8',
  env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: missingLv },
});
if (locNoLv.status === 0 || !String(locNoLv.stderr).includes('local-values.json')) {
  fails.push(`sc7 locate without local-values: status=${locNoLv.status} stderr=${locNoLv.stderr}`);
}
const tmpLvDir = mkdtempSync(join(tmpdir(), 'weekly-aigc-sc7-'));
const tmpLv = join(tmpLvDir, 'local-values.json');
writeFileSync(tmpLv, JSON.stringify({ feishu_ids: { mention_open_id: 'ou_example0001' } }));
const locWithLv = spawnSync(process.execPath, [locateScript, '--from', minutesFixture], {
  encoding: 'utf8',
  env: { ...process.env, AI_WORKSPACE_LOCAL_VALUES: tmpLv },
});
rmSync(tmpLvDir, { recursive: true, force: true });
if (locWithLv.status !== 0 || !String(locWithLv.stdout).includes('cell-work-example')) {
  fails.push(`sc7 locate with local-values: status=${locWithLv.status} stdout=${locWithLv.stdout} stderr=${locWithLv.stderr}`);
}

if (fails.length) {
  console.error(fails.join('\n'));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, cases: 9 }));
