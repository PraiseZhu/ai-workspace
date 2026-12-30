import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadDefectsConfig } from '../scripts/lib/repair.mjs';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const violation = { type: 'shot.S06.must.4' };

function fixture(t) {
  const tmp = createTempEnv('vs-repair-scope-');
  t.after(() => tmp.cleanup());
  const film = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
  writeFileSync(join(film, 'orders.jsonl'), '{"shot":"S06","kind":"keyframe","status":"done"}\n');

  function report(attempt, fields = {}) {
    const dir = join(film, 'qc', 'S06', 'v' + attempt);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'report.json'), JSON.stringify({
      schema: 1, shot: 'S06', attempt, kind: 'keyframe', contract_sha256: B,
      result: 'fail', defects: [violation], ...fields,
    }));
  }

  function snapshot() {
    const files = readdirSync(film, { recursive: true, withFileTypes: true });
    return Object.fromEntries(files.filter(f => f.isFile()).map(f => {
      const path = join(f.parentPath, f.name);
      return [path, createHash('sha256').update(readFileSync(path)).digest('hex')];
    }));
  }

  function plan(status = 0) {
    const before = snapshot();
    const result = runVs(['repair', 'plan', '--film', film, '--shot', 'S06', '--json'], tmp.env);
    assert.deepEqual(snapshot(), before, 'SC3 账本、报告和其他片内文件均不变');
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  }
  return { report, plan };
}

for (const pass of [false, true]) {
  test('SC1 重基准首次失败可修，再次失败超限，中间通过=' + pass, t => {
    const { report, plan } = fixture(t);
    for (const [i, result] of ['pending', 'fail', 'pass', 'pending', 'pass'].entries()) {
      report(i + 1, { contract_sha256: A, kind: i < 3 ? 'keyframe' : 'video',
        result, defects: result === 'fail' ? [violation] : [] });
    }
    report(7, { defects: [{ type: 'character_drift' }, violation,
      { type: 'shot.S06.must.1' }, { type: 'shot.S06.never.2' }] });
    const first = plan();
    assert.deepEqual(first.actions.map(a => [a.defect_id, a.occurrence, a.max_attempts]),
      [['character_drift', 1, 2], ['shot_contract', 1, 1]]);
    assert.equal(first.contract_sha256, B);
    assert.equal(first.kind, 'keyframe');
    assert.deepEqual(first.counting_scope, {
      contract_sha256: B, kind: 'keyframe', endpoint: null, counted_attempts: [],
      excluded_attempts: [1, 2, 3, 4, 5].map(attempt => ({ attempt, reason: 'different_contract' })),
    });
    if (pass) report(8, { result: 'pass', defects: [] });
    report(pass ? 9 : 8);
    const error = plan(3);
    assert.equal(error.code, 'REPAIR_EXHAUSTED');
    assert.equal(error.contract_sha256, B);
    assert.deepEqual(error.counted_attempts, pass ? [7, 8] : [7]);
    assert.deepEqual([error.defect_id, error.occurrence, error.max_attempts], ['shot_contract', 2, 1]);
  });
}

for (const [kind, priorKind] of [['video', 'keyframe'], ['keyframe', 'video']]) {
  test('SC2 ' + kind + ' 排除其他阶段、无效与无指纹报告', t => {
    const { report, plan } = fixture(t);
    report(1, { kind: priorKind, defects: [violation, 'character_drift'] });
    report(2, { kind, valid: false });
    report(3, { kind, result: 'invalid' });
    report(4, { kind, contract_sha256: undefined });
    report(5, { kind: ' ' + kind, contract_sha256: B + ' ', defects: [violation, 'character_drift'] });
    const result = plan();
    assert.deepEqual(result.actions.map(a => a.occurrence), [1, 1]);
    assert.deepEqual(result.counting_scope.excluded_attempts.map(e => e.reason),
      ['different_kind', 'invalid_report', 'invalid_report', 'missing_contract']);
  });
}

for (const endpoint of ['first', undefined, 'last']) {
  test('SC2 首尾帧分开，旧首帧兼容，目标端点=' + endpoint, t => {
    const { report, plan } = fixture(t);
    report(1, { endpoint: endpoint === 'last' ? 'first' : 'last' });
    if (endpoint === 'last') report(2);
    report(3, { endpoint });
    const result = plan();
    assert.equal(result.endpoint, endpoint);
    assert.deepEqual(result.counting_scope.excluded_attempts.map(e => e.reason),
      endpoint === 'last' ? ['different_endpoint', 'different_endpoint'] : ['different_endpoint']);
    report(4, { endpoint: endpoint === 'first' ? undefined : endpoint ?? 'first' });
    const error = plan(3);
    assert.equal(error.code, 'REPAIR_EXHAUSTED');
    assert.deepEqual(error.counted_attempts, [3]);
  });
}

test('SC2 无契约旧报告仅累计同样无契约的历史', t => {
  const { report, plan } = fixture(t);
  report(1);
  report(2, { contract_sha256: ' ', kind: undefined });
  const result = plan();
  assert.equal(result.contract_sha256, null);
  assert.equal(result.kind, null);
  assert.deepEqual(result.counting_scope.excluded_attempts, [{ attempt: 1, reason: 'different_contract' }]);
  report(3, { contract_sha256: undefined, kind: undefined });
  assert.deepEqual(plan(3).counted_attempts, [2]);
});

test('SC3 保持全部缺陷的既有限额', () => {
  const { defects, specialties } = loadDefectsConfig();
  assert.equal(defects.length, 11);
  assert.deepEqual(Object.fromEntries([...defects, ...specialties].map(d => [d.id, d.max_attempts])), {
    typography: 1, spatial: 1, shot_contract: 1, grain: 1, hands_count: 2, character_drift: 2,
    style_drift: 2, motion_distortion: 2, foreground_occlusion: 2, flash: 2, jump: 2,
    video_action_drift: 2, av_sync: null, props_continuity: 2,
  });
});
