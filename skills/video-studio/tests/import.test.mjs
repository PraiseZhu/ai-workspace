import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';

test('SC7 import --source manual records source=import, credits=0, and passes audit', () => {
  const tmp = createTempEnv('vs-import-');
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');

    const manualClip = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'manual_frame.png'), 1920, 1080, 'manual');
    const flowClip = writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'flow_frame.png'), 1920, 1080, 'flow');

    // Before import, audit flags both files as untraced
    const beforeAudit = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(beforeAudit.status, 2);
    assert.equal(JSON.parse(beforeAudit.stdout).untraced_count, 2);

    // Import manual
    const rManual = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--file', manualClip, '--source', 'manual', '--note', '手工片段', '--json'],
      tmp.env,
    );
    assert.equal(rManual.status, 0, rManual.stderr);
    const recManual = JSON.parse(rManual.stdout).record;
    assert.equal(recManual.source, 'import');
    assert.equal(recManual.import_source, 'manual');
    assert.equal(recManual.credits, 0);

    // Import flow
    const rFlow = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--file', flowClip, '--source', 'flow', '--note', '外部导入', '--json'],
      tmp.env,
    );
    assert.equal(rFlow.status, 0, rFlow.stderr);
    const recFlow = JSON.parse(rFlow.stdout).record;
    assert.equal(recFlow.source, 'import');
    assert.equal(recFlow.import_source, 'flow');
    assert.equal(recFlow.credits, 0);

    // Reject unknown import source
    const rBad = runVs(
      ['import', '--film', filmDir, '--shot', 'S06', '--file', manualClip, '--source', 'other'],
      tmp.env,
    );
    assert.equal(rBad.status, 3);
    assert.match(rBad.stderr, /BAD_IMPORT_SOURCE/);

    // Verify orders.jsonl lines directly
    const lines = readFileSync(join(filmDir, 'orders.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].source, 'import');
    assert.equal(lines[0].credits, 0);

    // After importing both, audit passes with 0 untraced files
    const afterAudit = runVs(['audit', '--film', filmDir, '--json'], tmp.env);
    assert.equal(afterAudit.status, 0, afterAudit.stderr);
    assert.equal(JSON.parse(afterAudit.stdout).untraced_count, 0);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 import 按内容拦截审阅图副本，不写账本', () => {
  const tmp = createTempEnv('vs-import-review-');
  try {
    const dir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
    const src = writeSyntheticPng(join(dir, 'review/pack/a.png'), 32, 32, 'review');
    const file = join(dir, 'shots/S06/v2/first.png');
    cpSync(src, file);
    const ledger = join(dir, 'orders.jsonl');
    writeFileSync(ledger, '');
    const res = runVs(['import', '--film', dir, '--shot', 'S06', '--source', 'manual', '--file', file, '--json'], tmp.env);
    assert.equal(res.status, 3, res.stdout);
    assert.match(res.stdout, /REVIEW_COPY_FORBIDDEN/);
    assert.match(res.stdout, /review\/pack\/a.png/);
    assert.equal(readFileSync(ledger, 'utf8'), '');
  } finally { tmp.cleanup(); }
});
