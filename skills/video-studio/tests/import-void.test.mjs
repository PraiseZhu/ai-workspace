import { createLegacyMigrateFixture } from './fixtures/legacy-migrate/make-fixture.mjs';
import { legacyMapAction } from '../scripts/lib/orders.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { computeStatus } from '../scripts/lib/film.mjs';
import { buildLineageIndex, readOrders } from '../scripts/lib/audit.mjs';
import { indexOrders } from '../scripts/lib/reconcile-rules.mjs';

test('SC1 只追加作废，保留其他来路，已删文件也能处理', () => {
  const tmp = createTempEnv('vs-void-');
  try {
    const dir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
    const ledger = join(dir, 'orders.jsonl');
    const raw = () => readFileSync(ledger, 'utf8');
    const render = { type: 'render', source: 'render', shot: 'S06', files: [{ path: 'a', sha256: 'a'.repeat(64) }] };
    writeFileSync(ledger, JSON.stringify(render) + '\n\n');
    const stage = () => computeStatus(dir).shots.find(s => s.id === 'S06').stage;
    const initial = stage();
    const add = name => {
      const file = writeSyntheticPng(join(dir, 'shots/S06/v2', name + '.png'), 32, 32, name);
      const result = runVs(['import', '--film', dir, '--shot', 'S06', '--step', 'keyframe', '--source', 'manual', '--file', file, '--json'], tmp.env);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      return JSON.parse(result.stdout).record.files[0];
    };
    const a = add('first'), b = add('last');
    unlinkSync(join(dir, a.path));
    const revoke = sha => runVs(['import-void', '--film', dir, '--shot', 'S06', '--sha256', sha, '--reason', '误登记', '--json'], tmp.env);
    let before = raw();
    for (const [i, file] of [a, b].entries()) {
      assert.equal(stage(), 'pending_select_or_post');
      const result = revoke(file.sha256);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.ok(raw().startsWith(before));
      const row = JSON.parse(raw().slice(before.length));
      assert.equal(row.type, 'import_void');
      assert.equal(row.import_line, i + 3);
      assert.equal(row.path, file.path);
      assert.equal(row.sha256, file.sha256);
      assert.equal(row.reason, '误登记');
      assert.ok(Date.parse(row.voided_at));
      before = raw();
      const again = revoke(file.sha256);
      assert.equal(again.status, 0);
      assert.equal(JSON.parse(again.stdout).already_voided, true);
      assert.equal(raw(), before);
      assert.equal(buildLineageIndex(readOrders(dir)).has(file.sha256), false);
      assert.equal(indexOrders(before.trim().split(/\n+/).map(JSON.parse)).arrivals.length, 2 - i);
    }
    assert.equal(stage(), initial);
    assert.equal(revoke(render.files[0].sha256).status, 3);
    assert.equal(raw(), before);
    const audit = () => runVs(['audit', '--film', dir, '--json'], tmp.env);
    assert.equal(JSON.parse(audit().stdout).untraced_count, 1);
    unlinkSync(join(dir, b.path));
    assert.equal(audit().status, 0);
    assert.equal(add('first').sha256, a.sha256);
    assert.equal(stage(), 'pending_select_or_post');
  } finally { tmp.cleanup(); }
});

test('SC1 双源镜入剪文件只剩已作废的导入时，剪辑表来路不再成立', t => {
  const f = createLegacyMigrateFixture(t, { withApproved: true });
  const { recordAbs, outputAbs, outputSha, shot } = f.spliceInfo;
  unlinkSync(recordAbs);
  const added = runVs(['import', '--film', f.dir, '--shot', shot, '--file', outputAbs,
    '--source', 'manual', '--note', 'ord-s04-a ord-s04-b'], process.env);
  assert.equal(added.status, 0, added.stderr);
  const check = () => legacyMapAction(f.dir, { check: true }, f.now);
  assert.equal(check().ok, true, JSON.stringify(check().issues));
  const result = runVs(['import-void', '--film', f.dir, '--shot', shot,
    '--sha256', outputSha, '--reason', '误登记'], process.env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(check().ok, false);
  assert.match(JSON.stringify(check()), /CUT_ORDER_MISMATCH/);
});
