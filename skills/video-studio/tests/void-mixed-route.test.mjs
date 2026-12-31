import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { adoptProject, sha256File } from '../scripts/lib/film.mjs';
import { writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

const A = 'video-qc';
const B = 'video-qc-b';
const model = 'meta/muse-ember-1.1';
const seat = (session_id, harness = 'pi', name = model) => ({ ok: true, session_id, current_route: { harness, model: name } });

function fixture(t, { routes = [A, B, B], target = 0, other, duplicate, different, migrated, wrongLead } = {}) {
  const e = setupVisionEnv('vs-mixed-');
  t.after(() => e.cleanup());
  const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
  cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config/defects.json'));
  for (const file of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
    cpSync(new URL(`../../../${file}`, import.meta.url), join(e.root, file));
  }
  // 仅沙箱增加可独立于制作和主控的异型号候选，让反例走到作废判定。
  if (different) {
    const path = join(e.root, 'sync/video-routes.json');
    const config = readJson(path);
    config.routes.find(r => r.id === A).candidates.push({
      agentKind: 'pi', providerId: 'mock', model: 'qwen/qwen4-35b-a3b', at: 'M4 PRO',
    });
    writeFileSync(path, JSON.stringify(config));
  }
  function run(args, env = signing.envVerify, status = 0) {
    const r = signing.runVs([...args, '--film', e.filmDir, '--json'], env);
    assert.equal(r.status, status, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  }
  function sign(gate, ...args) {
    const req = run(['gate', 'request', '--gate', gate, ...args]);
    run(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意'], signing.envSign);
  }
  const save = (file, data) => {
    writeFileSync(join(e.filmDir, file), JSON.stringify(data));
    return file;
  };
  const hash = file => sha256File(join(e.filmDir, file));
  const dir = 'qc/S06/v1';
  mkdirSync(join(e.filmDir, dir), { recursive: true });
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  const vision = { kind: 'vision', status: 'trusted', by_route: {
    [A]: { status: 'trusted', model_readback: model }, [B]: { status: 'trusted', model_readback: model },
  } };
  const program = { kind: 'program', status: 'trusted' };
  writeFileSync(join(e.libDir, 'data/trust.json'), JSON.stringify({ schema: 1, suites: {
    grain: program, motion: program, hands: vision, 'likeness-synth-series': vision,
  } }));
  const shot = { schema: 1, shot: 'S06', attempt: 1 };
  save(dir + '/program.json', { ...shot, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [] });
  sign('scope', '--file', save('qc/policy.json', {
    schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: [],
  }));
  if (migrated) {
    adoptProject({ projectDir: e.filmDir, legacyMigrate: true });
    signProduction();
  }
  const args = ['--shot', 'S06', '--attempt', '1'];
  run(['qc', 'pack', ...args, '--kind', 'keyframe']);
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  const make = seat('maker', 'acp', 'gemini-4-neon');
  const lead = seat('leader', 'codex', wrongLead ? 'gpt-5' : 'gpt-6.3-astra');
  const readers = routes.map((route, i) => {
    const id = 'reader-' + (duplicate && i === 2 ? 1 : i);
    const reader = different && route === A ? seat(id, 'pi', 'qwen/qwen4-35b-a3b') : seat(id);
    const v = perfectVision(key);
    if (i === target || i === other) {
      const item = v.items.find(x => x.id !== key.canary.item_id);
      item.pass = false;
      item.defects = [{ type: 'grain', where: item.id, note: '左侧颗粒 ' + i }];
    }
    const digests = { make, [route === A ? 'qc' : 'qc_b']: reader };
    run(['qc', 'record', ...args, '--vision', join(e.filmDir, save('qc/input.json', v)), '--route', route,
      '--verifier-model', reader.current_route.model, '--digests', join(e.filmDir, save('qc/receipts.json', digests))]);
    return reader;
  });
  const kept = readers.filter((_, i) => i !== target);
  const a = readers.find((_, i) => i !== target && routes[i] === A);
  const receipts = a ? { qc: a, qc_b: kept.find(x => x !== a) } : { qc_b: migrated ? [...kept].reverse() : kept };
  const pack = { ...shot, pack_id: key.pack_id };
  const evidence = save('qc/check.json', { side: 'left', grain: false });
  const doc = { ...pack, session_id: readers[target].session_id, vision_sha256: hash(dir + '/vision-' + (target + 1) + '.json'),
    reason: '左侧无颗粒', lead_session_id: lead.session_id, evidence_file: evidence, evidence_sha256: hash(evidence) };
  const arb = save(dir + '/arbiter.json', { ...pack, verdict: 'pass', reason: '复核通过' });
  function report(change = {}, status = 0, withArbiter = true) {
    const ruling = save('qc/void.json', { ...doc, ...change });
    const digests = { make, ...receipts, lead: { ...lead, session_id: change.lead_session_id ?? lead.session_id } };
    return run(['qc', 'report', ...args, '--digests', join(e.filmDir, save('qc/final.json', digests)),
      ...(withArbiter ? ['--arbiter', arb, '--arbiter-sha256', hash(arb)] : []),
      '--void-ruling', ruling, '--void-ruling-sha256', hash(ruling)], signing.envVerify, status);
  }
  function reject(change) {
    const before = hash(dir + '/report.json');
    const err = report(change, 2);
    assert.equal(err.code, 'VOID_RULING_INVALID');
    assert.equal(hash(dir + '/report.json'), before);
    return err.message;
  }
  function signProduction() {
    const board = join(e.filmDir, 'review/pack');
    mkdirSync(board, { recursive: true });
    writeSyntheticPng(join(board, 'board.png'), 320, 180, 'board');
    sign('g0', '--pack', board, '--video-model', 'minimax-h3');
  }
  function makeModern() {
    const orders = join(e.filmDir, 'orders.jsonl');
    const saved = readFileSync(orders);
    writeFileSync(orders, '');
    signProduction();
    writeFileSync(orders, saved);
  }
  return { report, reject, doc, makeModern };
}

for (const target of [0, 1, 2]) {
  test('SC1 作废第 ' + (target + 1) + ' 份后只按保留卷的真实路由裁定', t => {
    const { report, reject, doc } = fixture(t, { target });
    const r = report();
    assert.equal(r.result, 'pass');
    assert.ok(r.same_model_arbiter);
    assert.deepEqual(r.vision.map(v => v.selected), [0, 1, 2].map(i => i !== target));
    assert.deepEqual(r.vision.filter(v => v.selected).map(v => v.route), [target === 0 ? B : A, B]);
    for (const field of ['session_id', 'vision_sha256', 'evidence_file', 'evidence_sha256']) assert.equal(r.voided[field], doc[field]);
    assert.equal(r.voided.original_result, 'fail');
    assert.match(JSON.stringify(r.voided.original_defects), /左侧颗粒/);
    assert.match(reject(), /已作废/);
  });
}

test('SC1 B 卷先登记仍按真实两路核对，缺主控裁定时不能通过', t => {
  const { report } = fixture(t, { routes: [B, A, B], target: 2 });
  assert.equal(report({}, 0, false).result, 'needs_human');
  assert.equal(report().result, 'pass');
});

test('SC1 作废最后一份 B 卷不能盖掉保留 B 卷的缺陷', t => {
  const r = fixture(t, { target: 2, other: 1 }).report();
  assert.equal(r.result, 'fail');
  assert.match(JSON.stringify(r.defects), /左侧颗粒 1/);
  assert.match(JSON.stringify(r.voided.original_defects), /左侧颗粒 2/);
});

test('SC1 拒绝依据不符、主控与作废卷同会话、新片，保留报告', t => {
  const { reject, doc, makeModern } = fixture(t);
  assert.match(reject({ evidence_sha256: '0'.repeat(64) }), /依据/);
  assert.match(reject({ lead_session_id: doc.session_id }), /独立/);
  makeModern();
  assert.match(reject(), /不允许作废/);
});

for (const [name, options, reason] of [
  ['两份', { routes: [A, B] }, /三份/],
  ['四份', { routes: [A, B, B, B] }, /三份/],
  ['两份第一路', { routes: [A, A, B] }, /三份/],
  ['重复会话', { duplicate: true }, /独立/],
  ['保留两路异型号', { different: true, target: 2 }, /同型号/],
]) {
  test('SC1 拒绝' + name + '，保留报告', t => assert.match(fixture(t, options).reject(), reason));
}

for (const target of [0, 2]) {
  test('SC1 迁入片作废第 ' + (target + 1) + ' 份，按会话匹配保留卷回执', t => {
    const { report } = fixture(t, { migrated: true, target });
    const r = report();
    assert.equal(r.result, 'pass');
    assert.ok(r.same_model_arbiter);
    assert.deepEqual(r.vision.filter(v => v.selected).map(v => v.route), [target === 0 ? B : A, B]);
  });
}

test('SC1 迁入片主控回执不在允许组合内，拒绝且不覆盖已有报告', t => {
  const { reject } = fixture(t, { migrated: true, wrongLead: true });
  assert.match(reject(), /允许组合/);
});
