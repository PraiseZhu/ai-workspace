import { verifyGate } from '../scripts/lib/approvals.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readPauses, sha256File } from '../scripts/lib/film.mjs';
import { FIXTURES_DIR, SKILL_ROOT, VS_BIN, createTempEnv, runVs } from './fixtures/helpers.mjs';

test('init creates film template in git project and rejects non-git directory', () => {
  const tmp = createTempEnv('vs-film-init-');
  try {
    const nonGit = join(tmp.root, 'not-a-repo');
    mkdirSync(nonGit, { recursive: true });
    const bad = runVs(['init', '--project', nonGit, '--title', 'Test Film'], tmp.env);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /NOT_A_PROJECT/);

    const repoDir = join(tmp.root, 'film-repo');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    const ok = runVs(['init', '--project', repoDir, '--title', 'Synthetic Film', '--json'], tmp.env);
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(existsSync(join(repoDir, 'film.json')), true);
    assert.equal(existsSync(join(repoDir, 'shots.json')), true);
    assert.equal(existsSync(join(repoDir, 'edit', 'edl.json')), true);
    assert.equal(existsSync(join(repoDir, 'orders.jsonl')), true);

    const val = runVs(['validate', '--film', repoDir, '--json'], tmp.env);
    assert.equal(val.status, 0, val.stderr);

    // P2 regression: init must NOT overwrite a pre-existing shots.json
    const preRepoDir = join(tmp.root, 'film-repo-with-shots');
    mkdirSync(join(preRepoDir, '.git'), { recursive: true });
    const shotsPath = join(preRepoDir, 'shots.json');
    writeFileSync(
      shotsPath,
      JSON.stringify({ schema: 1, shots: [{ id: 'CUSTOM01', mode: 'A', start_sec: 0, end_sec: 10, duration_sec: 10 }] }, null, 2),
      'utf8',
    );
    const beforeSha = sha256File(shotsPath);
    const okPre = runVs(['init', '--project', preRepoDir, '--title', 'Keep Custom Shots', '--json'], tmp.env);
    assert.equal(okPre.status, 0, okPre.stderr);
    assert.equal(sha256File(shotsPath), beforeSha);
  } finally {
    tmp.cleanup();
  }
});

test('validate catches SHOT_OVERLAP, DURATION_MISMATCH, BAD_MODE, and BAD_EGRESS', () => {
  const tmp = createTempEnv('vs-film-validate-');
  try {
    const base = join(tmp.root, 'base');
    cpSync(join(FIXTURES_DIR, 'film-sample'), base, { recursive: true });

    assert.equal(runVs(['validate', '--film', base], tmp.env).status, 0);

    // SHOT_OVERLAP
    const overlapDir = join(tmp.root, 'overlap');
    cpSync(base, overlapDir, { recursive: true });
    const sOverlap = JSON.parse(readFileSync(join(overlapDir, 'shots.json'), 'utf8'));
    sOverlap.shots[1].start_sec = 4.0;
    writeFileSync(join(overlapDir, 'shots.json'), JSON.stringify(sOverlap, null, 2));
    const rOverlap = runVs(['validate', '--film', overlapDir], tmp.env);
    assert.equal(rOverlap.status, 2);
    assert.match(rOverlap.stderr, /SHOT_OVERLAP/);

    // DURATION_MISMATCH
    const durDir = join(tmp.root, 'duration');
    cpSync(base, durDir, { recursive: true });
    const fDur = JSON.parse(readFileSync(join(durDir, 'film.json'), 'utf8'));
    fDur.duration_sec = 12;
    writeFileSync(join(durDir, 'film.json'), JSON.stringify(fDur, null, 2));
    const rDur = runVs(['validate', '--film', durDir], tmp.env);
    assert.equal(rDur.status, 2);
    assert.match(rDur.stderr, /DURATION_MISMATCH/);

    // BAD_MODE (mode B was dropped in v1.3)
    const modeDir = join(tmp.root, 'mode');
    cpSync(base, modeDir, { recursive: true });
    const sMode = JSON.parse(readFileSync(join(modeDir, 'shots.json'), 'utf8'));
    sMode.shots[0].mode = 'B';
    writeFileSync(join(modeDir, 'shots.json'), JSON.stringify(sMode, null, 2));
    const rMode = runVs(['validate', '--film', modeDir], tmp.env);
    assert.equal(rMode.status, 2);
    assert.match(rMode.stderr, /BAD_MODE/);

    // BAD_EGRESS
    const egressDir = join(tmp.root, 'egress');
    cpSync(base, egressDir, { recursive: true });
    const fEgress = JSON.parse(readFileSync(join(egressDir, 'film.json'), 'utf8'));
    fEgress.egress_allowlist = [];
    writeFileSync(join(egressDir, 'film.json'), JSON.stringify(fEgress, null, 2));
    const rEgress = runVs(['validate', '--film', egressDir], tmp.env);
    assert.equal(rEgress.status, 2);
    assert.match(rEgress.stderr, /BAD_EGRESS/);
  } finally {
    tmp.cleanup();
  }
});

test('scope ignores prompt edits and changes when duration or mode changes; status is read-only', () => {
  const tmp = createTempEnv('vs-film-scope-');
  try {
    const dir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });

    const s1 = runVs(['scope', '--film', dir, '--json'], tmp.env);
    assert.equal(s1.status, 0);
    const sha1 = JSON.parse(s1.stdout).scope_sha256;

    // Changing style prompt must NOT change scope_sha256
    const film = JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8'));
    film.style.prompt_zh = '改动提示词不影响批准范围';
    writeFileSync(join(dir, 'film.json'), JSON.stringify(film, null, 2));
    const s2 = runVs(['scope', '--film', dir, '--json'], tmp.env);
    assert.equal(JSON.parse(s2.stdout).scope_sha256, sha1);

    // Changing shot duration MUST change scope_sha256
    const shots = JSON.parse(readFileSync(join(dir, 'shots.json'), 'utf8'));
    shots.shots[0].duration_sec = 6;
    writeFileSync(join(dir, 'shots.json'), JSON.stringify(shots, null, 2));
    const s3 = runVs(['scope', '--film', dir, '--json'], tmp.env);
    assert.notEqual(JSON.parse(s3.stdout).scope_sha256, sha1);

    // status computes from files without creating new state files
    const st = runVs(['status', '--film', dir, '--json'], tmp.env);
    assert.equal(st.status, 0);
    const stData = JSON.parse(st.stdout);
    assert.equal(stData.shot_count, 2);
    assert.equal(existsSync(join(dir, 'status.json')), false);
  } finally {
    tmp.cleanup();
  }
});

test('P1 regression: status reports pending_qc when keyframe passed and video collected without video QC report, then passed after video QC pass', () => {
  const tmp = createTempEnv('vs-film-status-p1-');
  try {
    const dir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });

    // Keyframe QC passed (v1)
    mkdirSync(join(dir, 'qc', 'S06', 'v1'), { recursive: true });
    writeFileSync(
      join(dir, 'qc', 'S06', 'v1', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', result: 'pass' }),
    );

    // Video order collected for S06 (no video QC report yet)
    writeFileSync(
      join(dir, 'orders.jsonl'),
      `${JSON.stringify({ type: 'order', order_id: 'v-1', shot: 'S06', version: 1, step: 'video' })}\n` +
        `${JSON.stringify({ type: 'collect', source: 'collect', order_id: 'v-1', shot: 'S06', version: 1, step: 'video', files: [{ path: 'shots/S06/v1/clip.mp4', sha256: 'a'.repeat(64) }] })}\n`,
    );

    // Must be pending_qc (NOT passed) before video QC report exists
    const stBefore = runVs(['status', '--film', dir, '--json'], tmp.env);
    assert.equal(stBefore.status, 0, stBefore.stderr);
    const beforeData = JSON.parse(stBefore.stdout);
    const s06Before = beforeData.shots.find((s) => s.id === 'S06');
    assert.equal(s06Before.stage, 'pending_qc');
    assert.equal(beforeData.passed_shots, 0);

    // Add video QC pass report (v2, kind: "video") -> must become passed
    mkdirSync(join(dir, 'qc', 'S06', 'v2'), { recursive: true });
    writeFileSync(
      join(dir, 'qc', 'S06', 'v2', 'report.json'),
      JSON.stringify({ schema: 1, shot: 'S06', attempt: 2, kind: 'video', result: 'pass' }),
    );

    const stAfter = runVs(['status', '--film', dir, '--json'], tmp.env);
    assert.equal(stAfter.status, 0, stAfter.stderr);
    const afterData = JSON.parse(stAfter.stdout);
    const s06After = afterData.shots.find((s) => s.id === 'S06');
    assert.equal(s06After.stage, 'passed');
    assert.equal(afterData.passed_shots, 1);
  } finally {
    tmp.cleanup();
  }
});

test('SC8 egress check blocks real photos outside mivo and delivery to google-drive without g3 approval', () => {
  const tmp = createTempEnv('vs-film-egress-');
  try {
    const dir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });

    mkdirSync(join(dir, 'refs/photos'), { recursive: true });
    writeFileSync(join(dir, 'refs/photos/portrait.jpg'), 'synthetic');
    // Real photo to mivo -> allowed (exit 0)
    const photoMivo = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'refs/photos/portrait.jpg', '--service', 'mivo'],
      tmp.env,
    );
    assert.equal(photoMivo.status, 0, photoMivo.stderr);

    // Real photo to non-mivo service -> rejected (exit 3, EGRESS_DENIED)
    const photoOther = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'refs/photos/portrait.jpg', '--service', 'google-drive'],
      tmp.env,
    );
    assert.equal(photoOther.status, 3);
    assert.match(photoOther.stderr, /EGRESS_DENIED/);

    const photoVision = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'refs/photos/portrait.jpg', '--service', 'external-vision'],
      tmp.env,
    );
    assert.equal(photoVision.status, 3);
    assert.match(photoVision.stderr, /EGRESS_DENIED/);

    // Delivery package to google-drive without Gate 3 approval -> rejected (exit 3)
    const deliveryNoGate = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'edit/delivery-v1.mp4', '--service', 'google-drive'],
      tmp.env,
    );
    assert.equal(deliveryNoGate.status, 3);
    assert.match(deliveryNoGate.stderr, /EGRESS_DENIED/);

    // P1-2 regression: relative paths containing ./ or .. must still be caught by hard egress rules
    const filmCfg = JSON.parse(readFileSync(join(dir, 'film.json'), 'utf8'));
    filmCfg.egress_allowlist.push({ pattern: 'refs/**', services: ['google-drive'] });
    writeFileSync(join(dir, 'film.json'), JSON.stringify(filmCfg, null, 2));

    const photoDot = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'refs/./photos/portrait.jpg', '--service', 'google-drive'],
      tmp.env,
    );
    assert.equal(photoDot.status, 3);
    assert.match(photoDot.stderr, /EGRESS_DENIED/);

    const photoParent = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'refs/sub/../photos/portrait.jpg', '--service', 'google-drive'],
      tmp.env,
    );
    assert.equal(photoParent.status, 3);
    assert.match(photoParent.stderr, /EGRESS_DENIED/);

    const deliveryDotNoGate = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'edit/./delivery-v1.mp4', '--service', 'google-drive'],
      tmp.env,
    );
    assert.equal(deliveryDotNoGate.status, 3);
    assert.match(deliveryDotNoGate.stderr, /EGRESS_DENIED/);

    // An unsigned Gate 3 approval file is NOT an approval (PraiseZhu/ai-workspace#290): still exit 3.
    // Signed / wrong-signature / correctly-signed cases live in tests/egress.test.mjs.
    mkdirSync(join(dir, 'approvals'), { recursive: true });
    writeFileSync(join(dir, 'approvals', 'g3-v1.json'), JSON.stringify({ gate: 'g3', decision: 'pass' }));
    const deliveryUnsignedGate = runVs(
      ['egress', 'check', '--film', dir, '--asset', 'edit/delivery-v1.mp4', '--service', 'google-drive', '--json'],
      tmp.env,
    );
    assert.equal(deliveryUnsignedGate.status, 3, deliveryUnsignedGate.stdout);
    assert.equal(JSON.parse(deliveryUnsignedGate.stdout).code, 'EGRESS_DENIED');
  } finally {
    tmp.cleanup();
  }
});

const BASE_COMMANDS = [
  'adopt',
  'audit',
  'contract',
  'egress',
  'import',
  'init',
  'order',
  'scope',
  'status',
  'validate',
];

function listCommandFiles() {
  return readdirSync(join(SKILL_ROOT, 'scripts', 'commands'), { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.mjs') && !d.name.startsWith('_'))
    .map((d) => d.name.slice(0, -4))
    .sort();
}

test('P0-1 regression: vs.mjs and run-tests.mjs execute properly when invoked via symlinked path', () => {
  const tmp = createTempEnv('vs-symlink-');
  try {
    const linkedSkill = join(tmp.root, 'linked-video-studio');
    symlinkSync(SKILL_ROOT, linkedSkill, 'dir');

    const vsViaLink = spawnSync(process.execPath, [join(linkedSkill, 'scripts', 'vs.mjs'), '--help', '--json'], {
      env: tmp.env,
      encoding: 'utf8',
    });
    assert.equal(vsViaLink.status, 0, vsViaLink.stderr);
    const parsed = JSON.parse(vsViaLink.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(
      parsed.commands.map((c) => c.name).sort(),
      [...listCommandFiles(), 'pause', 'resume', 'rehearse', 'replica'].sort(),
    );

    const vsFailViaLink = spawnSync(
      process.execPath,
      [join(linkedSkill, 'scripts', 'vs.mjs'), 'validate', '--film', join(tmp.root, 'nonexistent')],
      { env: tmp.env, encoding: 'utf8' },
    );
    assert.notEqual(vsFailViaLink.status, 0);

    const runnerViaLink = spawnSync(
      process.execPath,
      [join(linkedSkill, 'scripts', 'run-tests.mjs'), '--help'],
      { env: tmp.env, encoding: 'utf8' },
    );
    assert.equal(runnerViaLink.status, 0, runnerViaLink.stderr);
    assert.match(runnerViaLink.stdout, /ALL PASS/);
  } finally {
    tmp.cleanup();
  }
});

test('vs.mjs auto-registers all scripts/commands/*.mjs commands including the 10 base commands', () => {
  const tmp = createTempEnv('vs-help-');
  try {
    const res = runVs(['--help', '--json'], tmp.env);
    assert.equal(res.status, 0);
    const data = JSON.parse(res.stdout);
    const names = data.commands.map((c) => c.name).sort();
    const expected = [...listCommandFiles(), 'pause', 'resume', 'rehearse', 'replica'].sort();
    assert.deepEqual(names, expected);
    for (const baseCmd of BASE_COMMANDS) {
      assert.ok(names.includes(baseCmd), `missing base command: ${baseCmd}`);
    }
  } finally {
    tmp.cleanup();
  }
});

test('多片仓初始化仅写新片目录，重复代号拒绝', t => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  mkdirSync(join(tmp.root, '.git'));
  mkdirSync(join(tmp.root, 'films'));
  const init = () => runVs(['init', '--project', tmp.root, '--title', 'T', '--codename', 'T01', '--json']);
  const result = init();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).film_dir, join(tmp.root, 'films/T01'));
  assert.ok(existsSync(join(tmp.root, 'films/T01/orders.jsonl')));
  assert.ok(!existsSync(join(tmp.root, 'film.json')));
  assert.notEqual(init().status, 0);
});

test('暂停和恢复只追加记录，已签批准保持有效', () => {
  const tmp = createTempEnv('pause-');
  try {
    const dir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    grantSignedBudget(dir, signing, { gate: 'g1', images: 3, videos: 0, videoSec: 0 });
    const verify = () => verifyGate(dir, 'g1', { env: signing.envVerify, pubPath: signing.pubPath });
    const before = verify();
    const hash = sha256File(join(dir, 'film.json'));
    for (const action of ['pause', 'resume']) {
      const r = runVs([action, '--film', dir, '--by', '导演', '--quote', action], tmp.env);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(sha256File(join(dir, 'film.json')), hash);
      assert.deepEqual(verify(), before);
    }
    const rows = readFileSync(join(dir, 'pauses.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(r => r.quote), ['pause', 'resume']);
  } finally { tmp.cleanup(); }
});

test('仅恢复开拍前要求有效暂停，保留整段暂停区间', t => {
  const tmp = createTempEnv('pause-scope-');
  t.after(tmp.cleanup);
  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });
  const control = (action, ...args) => runVs([action, '--film', dir, '--by', '导演', '--quote', action, ...args], tmp.env);
  const limited = () => control('resume', '--scope', 'preproduction');
  assert.equal(limited().status, 3);
  assert.equal(control('pause').status, 0);
  const start = readPauses(dir).current;
  for (const scope of ['video', '']) assert.notEqual(control('resume', '--scope', scope).status, 0);
  assert.equal(limited().status, 0);
  assert.equal(limited().status, 3);
  assert.deepEqual(readPauses(dir), { current: start, intervals: [], preproduction_resumed: true });
  assert.equal(control('pause').status, 0);
  assert.equal(readPauses(dir).preproduction_resumed, false);
  assert.equal(limited().status, 0);
  const end = JSON.parse(control('resume').stdout);
  assert.deepEqual(readPauses(dir), {
    current: null, intervals: [[Date.parse(start.at), Date.parse(end.at)]], preproduction_resumed: false,
  });
});
