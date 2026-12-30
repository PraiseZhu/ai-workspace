import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUITE_DEFAULTS, suiteConfig } from '../scripts/lib/exam.mjs';
import { defectVocabulary, questionDefectType } from '../scripts/lib/qc-vision.mjs';
import { resolveDefect } from '../scripts/lib/repair.mjs';
import { FIXTURES_DIR, createTempEnv, runVs } from './fixtures/helpers.mjs';

test('SC1 验片词表、视觉考卷和程序题的缺陷都有返修条目', () => {
  const vocabulary = defectVocabulary().slice(0, -1);
  const suites = [...Object.values(SUITE_DEFAULTS), suiteConfig('likeness-sample')];
  const types = new Set([
    ...vocabulary.map(line => line.split('：')[0]),
    ...suites.filter(s => s.kind === 'vision').map(s => s.defect),
    ...['program.suspicious.1', 'program.vision.ref_stats', 'program.vision.grain',
      'face.closeup', 'hands.count'].map(questionDefectType),
  ]);
  assert.deepEqual([...types].filter(type => !resolveDefect(type)), []);
  assert.equal(resolveDefect('brightness_drift')?.id, 'style_drift');
  for (const type of ['typography', 'spatial']) {
    const entry = resolveDefect(type);
    assert.equal(entry.id, type);
    assert.ok(entry.fix_1);
    assert.equal(entry.max_attempts, 1);
  }
  const style = vocabulary.find(line => line.startsWith('style_drift：'));
  for (const word of ['亮度', '冷暖', '调色']) assert.ok(style.includes(word));
});

function fixture(t) {
  const tmp = createTempEnv('vs-defects-');
  t.after(() => tmp.cleanup());
  const film = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), film, { recursive: true });
  const reports = new Map();
  function report(attempt, types) {
    const dir = join(film, 'qc', 'S06', 'v' + attempt);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'report.json');
    const bytes = Buffer.from(JSON.stringify({
      schema: 1, shot: 'S06', attempt, kind: 'keyframe', endpoint: 'first',
      contract_sha256: 'b'.repeat(64), result: 'fail',
      defects: types.map(type => ({ type, source: 'video-qc-b' })),
    }));
    writeFileSync(path, bytes);
    reports.set(path, bytes);
  }
  function plan(status = 0) {
    const result = runVs(['repair', 'plan', '--film', film, '--shot', 'S06', '--json'], tmp.env);
    for (const [path, bytes] of reports) assert.deepEqual(readFileSync(path), bytes);
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  }
  return { report, plan };
}

test('SC2 同一报告的画风和亮度只计一次，接续旧报告且不改写两份报告', t => {
  const { report, plan } = fixture(t);
  report(7, ['style_drift']);
  report(8, ['style_drift', 'style_drift', 'brightness_drift']);
  const result = plan();
  assert.deepEqual(result.actions.map(a => [a.defect_id, a.occurrence]), [['style_drift', 2]]);
  assert.deepEqual(result.counting_scope.counted_attempts, [7]);
});

for (const type of ['typography', 'spatial']) {
  test('SC2 单独返修 ' + type, t => {
    const { report, plan } = fixture(t);
    report(1, [type]);
    assert.deepEqual(plan().actions.map(a => a.defect_id), [type]);
  });
}

test('SC2 未登记的新词仍拦截', t => {
  const { report, plan } = fixture(t);
  report(1, ['foo_bar']);
  assert.equal(plan(3).code, 'NEW_DEFECT_TYPE');
});
