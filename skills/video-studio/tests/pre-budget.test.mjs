import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeFixturePreview } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';

test('#750 开拍前按任务号跨版本去重，只认验签通过的加额', t => {
  const tmp = createTempEnv('vs-pre-budget-');
  t.after(tmp.cleanup);
  const film = join(tmp.root, 'film');
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const run = (...args) => signing.runVs([...args, '--film', film, '--json'], signing.envVerify);
  const check = (used, limit) => {
    const res = run('budget', 'pre');
    assert.equal(res.status, used > limit ? 2 : 0, res.stdout + res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { ok: used <= limit, used, limit, remaining: limit - used });
  };
  const save = (version, rows) => {
    mkdirSync(join(film, version), { recursive: true });
    writeFileSync(join(film, version, 'receipts.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  };
  save('v1', Array.from({ length: 59 }, (_, i) => ({ task_id: String(i) })));
  save('v2', [{ task_id: '1' }, { accepted: false }]);
  check(59, 60);
  save('v3', [{ task_id: '59' }]);
  check(60, 60);
  save('v4', [{ task_id: '60' }]);
  check(61, 60);

  cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
  const old = grantSignedBudget(film, signing, { gate: 'budget', images: 4 });
  const legacy = JSON.parse(readFileSync(old.signed.approval_path));
  assert.deepEqual(legacy.payload.budget, { images: 4, videos: 10, video_sec: 50 });
  const verify = run('gate', 'verify', '--gate', 'budget');
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  check(61, 60);
  const other = run('gate', 'request', '--gate', 'g1', '--images', '2');
  assert.equal(other.status, 0, other.stdout + other.stderr);
  const rejected = signing.runVs(['gate', 'sign', '--request', JSON.parse(other.stdout).request_path,
    '--decision', 'pass', '--words', '同意', '--pre-tasks', '20', '--json'], signing.envSign);
  assert.equal(rejected.status, 3, rejected.stdout + rejected.stderr);
  assert.match(rejected.stdout, /INVALID_PRE_TASKS/);
  const req = run('gate', 'request', '--gate', 'budget', '--file', writeFixturePreview(film));
  assert.equal(req.status, 0, req.stdout + req.stderr);
  const sign = amount => signing.runVs(['gate', 'sign', '--request', JSON.parse(req.stdout).request_path,
    '--decision', 'pass', '--words', '再加二十次', '--pre-tasks', amount, '--json'], signing.envSign);
  for (const invalid of ['0', '-2', '1.2', '1e3', '9007199254740992']) assert.equal(sign(invalid).status, 3);
  const res = sign('20');
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const path = JSON.parse(res.stdout).approval_path;
  const approval = JSON.parse(readFileSync(path));
  assert.equal(approval.payload.budget.pre_tasks, 20);
  check(61, 80);
  writeFileSync(join(film, 'approvals', 'budget-v3.json'), JSON.stringify({ payload: approval.payload }));
  check(61, 80);
  approval.payload.budget.pre_tasks = 200;
  writeFileSync(path, JSON.stringify(approval));
  check(61, 60);
  save('v5', [{}]);
  assert.match(run('budget', 'pre').stdout, /BAD_RECEIPT/);
});
