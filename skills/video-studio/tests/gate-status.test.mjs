import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, makeSyntheticVideo, runVs } from './fixtures/helpers.mjs';

function buildG2FixtureFilm(root) {
  const manifest = JSON.parse(
    readFileSync(join(FIXTURES_DIR, 'approvals', 'g2-manifest.json'), 'utf8'),
  );
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');

  // Update codename & shots to include all 3 sample shots
  const filmPath = join(filmDir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.codename = manifest.codename;
  film.duration_sec = 15;
  writeFileSync(filmPath, JSON.stringify(film, null, 2), 'utf8');

  writeFileSync(
    join(filmDir, 'shots.json'),
    JSON.stringify(
      {
        schema: 1,
        shots: manifest.samples.map((s, idx) => ({
          id: s.shot,
          act: 1,
          scene: 'SC01',
          start_sec: idx * 5,
          end_sec: (idx + 1) * 5,
          duration_sec: 5,
          title: `Sample ${s.shot}`,
          mode: 'A',
        })),
      },
      null,
      2,
    ),
    'utf8',
  );

  // Create synthetic animatic file
  const animaticAbs = join(filmDir, manifest.animatic);
  mkdirSync(dirname(animaticAbs), { recursive: true });
  writeFileSync(animaticAbs, makeSyntheticVideo('synthetic-animatic-bytes'));

  // Create synthetic QC reports and all declared evidence files for the 3 samples
  for (const sample of manifest.samples) {
    const qcDir = join(filmDir, 'qc', sample.shot, `v${sample.attempt}`);
    mkdirSync(qcDir, { recursive: true });
    writeFileSync(
      join(qcDir, 'report.json'),
      JSON.stringify(
        {
          schema: 1,
          shot: sample.shot,
          attempt: sample.attempt,
          kind: 'video',
          result: sample.qc,
          evidence: sample.evidence,
          defects: [],
          needs_human: [],
        },
        null,
        2,
      ),
      'utf8',
    );
    for (const rel of sample.evidence) {
      const abs = join(filmDir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, `synthetic-evidence:${rel}`, 'utf8');
    }
  }

  return { filmDir, manifest, animaticAbs };
}

test('SC5 gate status --gate g2 computes request.samples, qc, evidence_missing, and request.animatic live from disk', () => {
  const tmp = createTempEnv('vs-gate-status-sc5-');
  try {
    const { filmDir, manifest, animaticAbs } = buildG2FixtureFilm(tmp.root);

    // Create g2 request referencing the 3 samples and animatic
    const reqRes = runVs(
      [
        'gate', 'request', '--film', filmDir, '--gate', 'g2',
        '--samples', manifest.samples.map((s) => s.shot).join(','),
        '--animatic', manifest.animatic,
        '--videos', '19', '--video-sec', '95',
        '--json',
      ],
      tmp.env,
    );
    assert.equal(reqRes.status, 0, reqRes.stderr);

    // 1. All files present -> 3 samples all qc==="pass", evidence_missing===0, animatic!=null
    const s1 = runVs(['gate', 'status', '--film', filmDir, '--gate', 'g2', '--json'], tmp.env);
    assert.equal(s1.status, 0, s1.stderr);
    const data1 = JSON.parse(s1.stdout);
    assert.equal(data1.ok, true);
    assert.equal(data1.gate, 'g2');
    assert.equal(data1.request.samples.length, 3);
    assert.ok(data1.request.samples.every((s) => s.qc === 'pass' && s.evidence_missing === 0));
    assert.notEqual(data1.request.animatic, null);
    assert.equal(data1.request.animatic.path, manifest.animatic);
    assert.equal(data1.request.animatic.exists, true);

    // 2. Delete 1 evidence file of S06 -> S06 evidence_missing increments by 1 (0 -> 1)
    const deletedEvidence = manifest.samples[0].evidence[1]; // qc/S06/v1/contact.jpg
    rmSync(join(filmDir, deletedEvidence));

    const s2 = runVs(['gate', 'status', '--film', filmDir, '--gate', 'g2', '--json'], tmp.env);
    assert.equal(s2.status, 0, s2.stderr);
    const data2 = JSON.parse(s2.stdout);
    const s06After1 = data2.request.samples.find((s) => s.shot === 'S06');
    const s15After1 = data2.request.samples.find((s) => s.shot === 'S15');
    const s20After1 = data2.request.samples.find((s) => s.shot === 'S20');
    assert.equal(s06After1.evidence_missing, 1);
    assert.deepEqual(s06After1.missing_evidence, [deletedEvidence]);
    assert.equal(s15After1.evidence_missing, 0);
    assert.equal(s20After1.evidence_missing, 0);

    // 3. Delete a 2nd evidence file of S06 -> S06 evidence_missing increments to 2
    rmSync(join(filmDir, manifest.samples[0].evidence[0]));
    const s3 = runVs(['gate', 'status', '--film', filmDir, '--gate', 'g2', '--json'], tmp.env);
    assert.equal(s3.status, 0, s3.stderr);
    const s06After2 = JSON.parse(s3.stdout).request.samples.find((s) => s.shot === 'S06');
    assert.equal(s06After2.evidence_missing, 2);

    // 4. Delete animatic -> request.animatic becomes null live
    rmSync(animaticAbs);
    const s4 = runVs(['gate', 'status', '--film', filmDir, '--gate', 'g2', '--json'], tmp.env);
    assert.equal(s4.status, 0, s4.stderr);
    assert.equal(JSON.parse(s4.stdout).request.animatic, null);

    // 5. Updating a sample's QC report on disk is reflected immediately (live computation)
    const s15ReportPath = join(filmDir, 'qc', 'S15', 'v1', 'report.json');
    const s15Report = JSON.parse(readFileSync(s15ReportPath, 'utf8'));
    s15Report.result = 'fail';
    writeFileSync(s15ReportPath, JSON.stringify(s15Report, null, 2), 'utf8');

    const s5 = runVs(['gate', 'status', '--film', filmDir, '--gate', 'g2', '--json'], tmp.env);
    assert.equal(s5.status, 0, s5.stderr);
    const s15AfterFail = JSON.parse(s5.stdout).request.samples.find((s) => s.shot === 'S15');
    assert.equal(s15AfterFail.qc, 'fail');
  } finally {
    tmp.cleanup();
  }
});

test('SC5 gate status --gate g2 auto-discovers samples and animatic from disk even before gate request', () => {
  const tmp = createTempEnv('vs-gate-status-auto-');
  try {
    const { filmDir, manifest } = buildG2FixtureFilm(tmp.root);
    const res = runVs(['gate', 'status', '--film', filmDir, '--gate', 'g2', '--json'], tmp.env);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.request.samples.length, 3);
    assert.deepEqual(data.request.samples.map((s) => s.shot), ['S06', 'S15', 'S20']);
    assert.ok(data.request.samples.every((s) => s.qc === 'pass' && s.evidence_missing === 0));
    assert.equal(data.request.animatic.path, manifest.animatic);
  } finally {
    tmp.cleanup();
  }
});
