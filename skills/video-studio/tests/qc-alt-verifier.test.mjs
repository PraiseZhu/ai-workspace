import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cpSync, writeFileSync } from 'node:fs';
import { buildFilmDispatchTemplate, recordDispatchReceipt, checkCrew } from '../scripts/lib/dispatch.mjs';
import { buildExamPack, gradeExam, readTrust, resolveTrustForCheck } from '../scripts/lib/exam.mjs';
import { filmWatch } from '../scripts/lib/reconcile-rules.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { keyPath, perfectVision, setupVisionEnv, readJson, syntheticHand } from './fixtures/vision/make-vision.mjs';

const qwen = 'qwen/qwen4-35b-a3b';
const muse = 'meta/muse-ember-1.1';
const a = 'video-qc';
const b = 'video-qc-b';
const seat = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
const make = seat('make', 'acp', 'gemini-4-neon');
const lead = seat('lead', 'codex', 'gpt-6.3-astra');
const qc = seat('q', 'pi', qwen);

test('旧片显式改派保留原席位，默认模板不受影响，新片拒绝 Qwen4', t => {
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const opts = { env: e.env, digests: { make }, now: new Date(0) };
  const dispatch = (role, extra) => buildFilmDispatchTemplate(e.filmDir, role, { ...opts, ...extra });
  const before = JSON.stringify(dispatch('qc'));
  assert.deepEqual(JSON.parse(before).allowed_readbacks, ['pi/muse-ember-1.1']);
  for (const role of ['qc', 'qc-b']) {
    const tpl = dispatch(role, { qwen: true });
    assert.equal(tpl.model_group, 'video-qc-q');
    assert.equal(tpl.create_worker.model_group, tpl.model_group);
    assert.equal(tpl.route, 'video-' + role);
    assert.deepEqual(tpl.allowed_readbacks, ['pi/qwen4-35b-a3b']);
    const receipt = { model_group: tpl.model_group, managed_by: 'model-group', session_id: role };
    const { record } = recordDispatchReceipt(e.filmDir, { role, receipt, env: e.env });
    assert.equal(record.route, tpl.route);
    const jobs = filmWatch({ status: 'active', workers: [record], shots: [{ id: 's' }],
      qc: [{ shot: 's', kind: 'video', result: 'pending', awaiting_routes: [tpl.route] }] });
    assert.ok(jobs.some(job => job.address === role && job.expected && job.route === 'video-qc-q'));
    assert.equal(checkCrew({ make, qc, lead }, {}, true, { legacyDualQc: true, qcRoute: tpl.route }).qc.model, 'qwen4-35b-a3b');
  }
  assert.equal(JSON.stringify(dispatch('qc')), before);
  assert.deepEqual(dispatch('qc', { qwen: true, unavailable: [muse] }).allowed_readbacks, ['pi/qwen4-35b-a3b']);
  assert.throws(() => checkCrew({ make, qc, lead }, {}, true), /允许组合/);
  assert.throws(() => dispatch('qc', { qwen: true, digests: { make: qc } }), { ruleCode: 'WAIT_FOR_CREW' });
  assert.throws(() => dispatch('qc', { qwen: true, unavailable: [qwen] }), { ruleCode: 'WAIT_FOR_CREW' });
});

function pairedHands(e) {
  const path = join(e.libDir, 'data/exam-manifest.json');
  const manifest = readJson(path);
  const hands = manifest.suites.hands;
  const file = 'assets/exam/hands/other.png';
  writePng(join(e.libDir, file), syntheticHand(5));
  hands.items.push({ ...structuredClone(hands.items[2]), id: 'other', file, sha256: sha256File(join(e.libDir, file)) });
  hands.pair_version = 1;
  hands.items.forEach((item, i) => {
    item.pair = item.split = i % 2 ? 'holdout' : 'calibration';
  });
  writeFileSync(path, JSON.stringify(manifest));
  return hands;
}

function grade(e, split, verifierModel, route, miss = false) {
  const { pack_id } = buildExamPack({ role: 'qc', split, suite: 'hands', env: e.env });
  const key = readJson(join(e.libDir, 'data/qc-keys/exam/hands', pack_id + '.json'));
  const visionPath = join(e.root, 'answers.json');
  const sheet = perfectVision(key, { defectFor: k => k.has_defect && !miss ? [{ type: 'hands_count', note: '' }] : [] });
  writeFileSync(visionPath, JSON.stringify(sheet));
  return gradeExam({ suite: 'hands', visionPath, verifierModel, route, env: e.env });
}

test('两集手部成绩按实际型号隔离，缺考、漏检和题库变化都不能借用其他人的成绩', t => {
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const manifestSuite = pairedHands(e);
  const trust = () => readTrust(e.libDir);
  const status = (route, modelReadback, modern = false) =>
    resolveTrustForCheck(trust(), 'hands', { route, modelReadback, modern, manifestSuite }).status;
  for (const split of ['calibration', 'holdout']) {
    grade(e, split, 'gemini-helium', a);
    grade(e, split, muse, a);
  }
  const original = trust().suites.hands.by_route;
  assert.equal(status(a, 'gemini-helium'), 'trusted');
  assert.equal(status(a, muse), 'trusted');
  assert.equal(status(b, qwen), 'untrusted');
  assert.equal(grade(e, 'calibration', qwen, a).suite_status, 'untrusted');
  assert.equal(status(a, qwen), 'untrusted');
  assert.equal(grade(e, 'holdout', qwen, a, true).suite_status, 'untrusted');
  assert.equal(status(a, qwen), 'untrusted');
  assert.equal(status(b, muse), 'trusted');
  assert.equal(grade(e, 'holdout', qwen, a).suite_status, 'trusted');
  assert.deepEqual(trust().suites.hands.by_route, original);
  assert.equal(status(a, qwen), 'trusted');
  assert.equal(status(b, qwen), 'trusted');
  assert.equal(status(b, qwen, true), 'untrusted');
  manifestSuite.items[0].answer.has_defect = false;
  manifestSuite.items[2].answer.has_defect = true;
  assert.equal(status(a, qwen), 'untrusted');
});

test('新库先判 Qwen4，原双路汇总保持未通过，单独资格有效', t => {
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const manifestSuite = pairedHands(e);
  for (const split of ['calibration', 'holdout']) grade(e, split, qwen, a);
  const trust = readTrust(e.libDir);
  assert.equal(trust.suites.hands.status, 'untrusted');
  assert.equal(resolveTrustForCheck(trust, 'hands', { route: b, modelReadback: qwen, manifestSuite }).status, 'trusted');
});

for (const [first, second, signed, reverse] of [[qwen, muse, false], [muse, qwen, false], [qwen, qwen, false], [qwen, qwen, true], [qwen, qwen, true, true]]) {
  test(`合成手部验片 ${first} + ${second}，同型号裁定签批 ${signed}，逆序 ${!!reverse}`, t => {
    const e = setupVisionEnv();
    t.after(() => e.cleanup());
    const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
    cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config/defects.json'));
    for (const path of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs'])
      cpSync(new URL('../../../' + path, import.meta.url), join(e.root, path));
    const save = (name, data) => {
      const file = join(e.filmDir, name);
      writeFileSync(file, JSON.stringify(data));
      return file;
    };
    function run(args, env = signing.envVerify) {
      const res = signing.runVs([...args, '--film', e.filmDir, '--json'], env);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      return JSON.parse(res.stdout);
    }
    const shots = readJson(join(e.filmDir, 'shots.json'));
    shots.shots.find(s => s.id === 'S06').face_closeup = false;
    save('shots.json', shots);
    const shot = { schema: 1, shot: 'S06', attempt: 1 };
    save('qc/S06/v1/program.json', { ...shot, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [] });
    save('qc/policy.json', { schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: signed ? ['S06'] : [], hand_correction_shots: [] });
    const req = run(['gate', 'request', '--gate', 'scope', '--file', 'qc/policy.json']);
    run(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意'], signing.envSign);
    pairedHands(e);
    writeFileSync(join(e.libDir, 'data/trust.json'), JSON.stringify({ schema: 1, suites: { grain: { kind: 'program', status: 'trusted' } } }));
    for (const split of ['calibration', 'holdout']) {
      if (first !== muse) grade(e, split, 'gemini-helium', a);
      grade(e, split, muse, b);
    }
    const args = ['--shot', 'S06', '--attempt', '1'];
    run(['qc', 'pack', ...args, '--kind', 'keyframe']);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    const readers = { qc: seat('first', 'pi', first), qc_b: seat('second', 'pi', second) };
    for (const [role, reader] of Object.entries(readers)) {
      run(['qc', 'record', ...args, '--route', !reverse && role === 'qc' ? a : b,
        '--vision', save('qc/input.json', perfectVision(key)), '--verifier-model', reader.current_route.model,
        '--digests', save('qc/receipts.json', { make, [reverse ? 'qc_b' : role]: reader })]);
    }
    const arb = 'qc/S06/v1/arbiter.json';
    const hash = sha256File(save(arb, { ...shot, pack_id: key.pack_id, verdict: 'pass', reason: '复核通过' }));
    const report = () => run(['qc', 'report', ...args, '--digests', save('qc/final.json', reverse ? { make, lead, qc_b: [readers.qc_b, readers.qc] } : { make, lead, ...readers }),
      '--arbiter', arb, '--arbiter-sha256', hash]);
    assert.equal(report().trust.hands, 'untrusted');
    for (const split of ['calibration', 'holdout']) grade(e, split, qwen, a);
    const result = report();
    assert.equal(result.trust.hands, 'trusted');
    assert.equal(result.result, first === second && !signed ? 'needs_human' : 'pass', JSON.stringify(result.needs_human));
    assert.equal(Boolean(result.same_model_arbiter), signed);
  });
}
