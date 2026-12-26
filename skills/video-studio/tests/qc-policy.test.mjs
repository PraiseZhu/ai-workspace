import { createRequire } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../scripts/lib/film.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

const MUSE = 'meta/muse-ember-1.1';
const VERIFIER_A = 'claude-opus-5-5';
const VERIFIER_B = 'gemini-4-neon';

function receipt(session_id, harness, model) {
  return { ok: true, session_id, current_route: { harness, model } };
}

function makeSandbox() {
  const e = setupVisionEnv('vs-qc-policy-');
  const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
  cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config/defects.json'));
  for (const file of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
    cpSync(new URL(`../../../${file}`, import.meta.url), join(e.root, file));
  }

  // 给非脸部特写镜头 S07 也准备一张关键帧和下单收取记录
  const s07Kf = join(e.filmDir, 'shots', 'S07', 'keyframes', 'S07_first.png');
  writePng(s07Kf, syntheticScene(9));
  const s07Sha = sha256File(s07Kf);
  const ordersPath = join(e.filmDir, 'orders.jsonl');
  const existingOrders = readFileSync(ordersPath, 'utf8').trim();
  const s07Orders = [
    { type: 'order', order_id: 'O-S07-1', shot: 'S07', version: 1, step: 'gen', maker_model: 'nano-banana-pro', input_sha: null, created_at: '2026-12-16T00:00:00.000Z' },
    { type: 'collect', source: 'collect', order_id: 'O-S07-1', shot: 'S07', version: 1, step: 'gen', input_sha: null, files: [{ path: 'shots/S07/keyframes/S07_first.png', sha256: s07Sha }], collected_at: '2026-12-16T00:01:00.000Z' },
  ];
  writeFileSync(ordersPath, `${existingOrders}\n${s07Orders.map((o) => JSON.stringify(o)).join('\n')}\n`, 'utf8');

  const run = (...args) => signing.runVs([...args, '--film', e.filmDir, '--json'], signing.envVerify);
  const runOk = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, `${args.join(' ')} failed: ${r.stdout}\n${r.stderr}`);
    return JSON.parse(r.stdout);
  };

  function writeProgram(shotId, attempt = 1, extra = {}) {
    const dir = join(e.filmDir, 'qc', shotId, `v${attempt}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'program.json'),
      JSON.stringify({
        schema: 1,
        shot: shotId,
        attempt,
        kind: 'keyframe',
        pass: true,
        auto_pass: true,
        defects: [],
        suspicious_frames: [],
        ...extra,
      }),
    );
  }

  function writeTrust(suites) {
    mkdirSync(join(e.libDir, 'data'), { recursive: true });
    writeFileSync(join(e.libDir, 'data', 'trust.json'), JSON.stringify({ schema: 1, suites }));
  }

  function writePolicy(doc, { sign = true, decision = 'pass', includeFile = true } = {}) {
    const dir = join(e.filmDir, 'qc');
    mkdirSync(dir, { recursive: true });
    const policyPath = join(dir, 'policy.json');
    writeFileSync(policyPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    if (sign) {
      const reqArgs = ['gate', 'request', '--gate', 'scope'];
      if (includeFile) reqArgs.push('--file', 'qc/policy.json');
      else reqArgs.push('--file', 'shots.json');
      const req = runOk(...reqArgs);
      const signRes = signing.runVs(
        ['gate', 'sign', '--request', req.request_path, '--decision', decision, '--words', '同意验片约定', '--json'],
        signing.envSign,
      );
      assert.equal(signRes.status, 0, signRes.stdout + signRes.stderr);
    }
    return policyPath;
  }

  function writeFilmJsonFile(rel, doc) {
    const abs = join(e.filmDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    return { rel, abs, sha256: sha256File(abs) };
  }

  function writeArbiter(shotId, attempt, doc) {
    return writeFilmJsonFile(`qc/${shotId}/v${attempt}/arbiter.json`, doc);
  }

  function writeDigests(obj) {
    const p = join(e.root, `digests-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(p, JSON.stringify(obj), 'utf8');
    return p;
  }

  function recordVisionCli(shotId, attempt, vision, { model = MUSE, route = 'video-qc', digestsFile = null, extraArgs = [] } = {}) {
    const p = join(e.root, `vision-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(p, JSON.stringify(vision), 'utf8');
    const args = ['qc', 'record', '--shot', shotId, '--attempt', String(attempt), '--vision', p, '--verifier-model', model, '--route', route];
    if (digestsFile) args.push('--digests', digestsFile);
    args.push(...extraArgs);
    return run(...args);
  }

  return {
    e,
    signing,
    s07Kf,
    s07Sha,
    run,
    runOk,
    writeProgram,
    writeTrust,
    writePolicy,
    writeFilmJsonFile,
    writeArbiter,
    writeDigests,
    recordVisionCli,
    cleanup: () => e.cleanup(),
  };
}

const TRUST_MUSE = {
  grain: { kind: 'program', status: 'trusted' },
  motion: { kind: 'program', status: 'trusted' },
  hands: {
    kind: 'vision',
    status: 'trusted',
    by_route: {
      'video-qc': { status: 'trusted', model_readback: 'gemini-helium' },
      'video-qc-b': { status: 'trusted', model_readback: MUSE },
    },
  },
  'likeness-synth-series': {
    kind: 'vision',
    status: 'trusted',
    by_route: {
      'video-qc': { status: 'trusted', model_readback: 'gemini-helium' },
      'video-qc-b': { status: 'trusted', model_readback: MUSE },
    },
  },
};

const TRUST_DIFF = {
  grain: { kind: 'program', status: 'trusted' },
  motion: { kind: 'program', status: 'trusted' },
  hands: {
    kind: 'vision',
    status: 'trusted',
    by_route: {
      'video-qc': { status: 'trusted', model_readback: VERIFIER_A },
      'video-qc-b': { status: 'trusted', model_readback: VERIFIER_B },
    },
  },
  'likeness-synth-series': {
    kind: 'vision',
    status: 'trusted',
    by_route: {
      'video-qc': { status: 'trusted', model_readback: VERIFIER_A },
      'video-qc-b': { status: 'trusted', model_readback: VERIFIER_B },
    },
  },
};

test('SC1 规则 3：同型号双卷条件齐全得出 pass；逐项去掉任一条件都得不出 pass', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);

  ctx.writeTrust(TRUST_MUSE);
  ctx.writeProgram('S06', 1);
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: [] });
  ctx.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const key = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S06', 1));

  const goodDigests = {
    make: receipt('sess-make', 'acp', 'gemini-4-neon'),
    qc: receipt('sess-qc-1', 'pi', MUSE),
    qc_b: receipt('sess-qc-2', 'pi', MUSE),
    lead: receipt('sess-lead', 'codex', 'gpt-6.3-astra'),
  };
  assert.equal(ctx.recordVisionCli('S06', 1, perfectVision(key), { model: MUSE, route: 'video-qc', digestsFile: ctx.writeDigests({ make: goodDigests.make, qc: goodDigests.qc }) }).status, 0);
  assert.equal(ctx.recordVisionCli('S06', 1, perfectVision(key), { model: MUSE, route: 'video-qc-b', digestsFile: ctx.writeDigests({ make: goodDigests.make, qc_b: goodDigests.qc_b }) }).status, 0);
  const arbiter = ctx.writeArbiter('S06', 1, {
    schema: 1,
    shot: 'S06',
    attempt: 1,
    pack_id: key.pack_id,
    verdict: 'pass',
    reason: '主控核过原图与两份独立会话答卷，结论通过',
  });

  // 条件齐全 → pass
  const passRep = ctx.runOk(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctx.writeDigests(goodDigests),
    '--arbiter', arbiter.rel,
    '--arbiter-sha256', arbiter.sha256,
  );
  assert.equal(passRep.result, 'pass', JSON.stringify(passRep));
  assert.equal(passRep.pass_mode, 'same_model_arbiter');
  assert.equal(passRep.same_model_arbiter.arbiter_sha256, arbiter.sha256);
  assert.equal(passRep.same_model_arbiter.pack_id, key.pack_id);
  assert.equal(passRep.same_model_arbiter.crew.qc.session_id, 'sess-qc-1');
  assert.equal(passRep.same_model_arbiter.crew.qc_b.session_id, 'sess-qc-2');

  // #691: 主控若为 Opus 5.6（含别名），裁定条件必须拒绝不得通过
  for (const alias of ['claude-opus-5-6', 'claude-opus-5.6', 'opus56']) {
    const opus56LeadRep = ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests({ ...goodDigests, lead: receipt('sess-lead-56', 'cc', alias) }),
      '--arbiter', arbiter.rel,
      '--arbiter-sha256', arbiter.sha256,
    );
    assert.equal(opus56LeadRep.result, 'needs_human', `Opus 5.6 别名 ${alias} 禁任主控`);
    assert.match(JSON.stringify(opus56LeadRep.needs_human_detail), /Opus 5\.6/);
  }

  // 1. 去掉任一回执 → needs_human
  for (const dropKey of ['make', 'qc', 'qc_b', 'lead']) {
    const partial = { ...goodDigests };
    delete partial[dropKey];
    const r = ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests(partial),
      '--arbiter', arbiter.rel,
      '--arbiter-sha256', arbiter.sha256,
    );
    assert.equal(r.result, 'needs_human', `缺回执 ${dropKey} 不得通过`);
    assert.ok(r.needs_human.includes('same_verifier'));
  }

  // 2. 去掉主控独立 → needs_human
  for (const badLead of [
    receipt('sess-lead', 'acp', 'gemini-helium'),
    receipt('sess-lead', 'pi', 'qwen4-35b-a3b'),
    receipt('sess-lead', 'cc', MUSE),
  ]) {
    const r = ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests({ ...goodDigests, lead: badLead }),
      '--arbiter', arbiter.rel,
      '--arbiter-sha256', arbiter.sha256,
    );
    assert.equal(r.result, 'needs_human', `不独立主控 ${JSON.stringify(badLead)} 不得通过`);
  }

  // 3. 验片员与制作不独立 → needs_human
  assert.equal(
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests({ ...goodDigests, make: receipt('sess-make', 'pi', 'qwen4-35b-a3b') }),
      '--arbiter', arbiter.rel,
      '--arbiter-sha256', arbiter.sha256,
    ).result,
    'needs_human',
  );

  // 4. 去掉会话不同 → needs_human
  assert.equal(
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests({ ...goodDigests, qc_b: receipt('sess-qc-1', 'pi', MUSE) }),
      '--arbiter', arbiter.rel,
      '--arbiter-sha256', arbiter.sha256,
    ).result,
    'needs_human',
  );

  // 5. 去掉裁定文件 / 裁定结论非 pass → needs_human
  assert.equal(
    ctx.runOk('qc', 'report', '--shot', 'S06', '--attempt', '1', '--digests', ctx.writeDigests(goodDigests)).result,
    'needs_human',
  );
  const wrongVerdict = ctx.writeArbiter('S06', 1, {
    schema: 1, shot: 'S06', attempt: 1, pack_id: key.pack_id, verdict: 'fail',
  });
  assert.equal(
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests(goodDigests),
      '--arbiter', wrongVerdict.rel,
      '--arbiter-sha256', wrongVerdict.sha256,
    ).result,
    'needs_human',
  );

  // 6. 去掉裁定指纹 / 裁定指纹不匹配 → needs_human
  const arbiterAgain = ctx.writeArbiter('S06', 1, {
    schema: 1, shot: 'S06', attempt: 1, pack_id: key.pack_id, verdict: 'pass',
  });
  assert.equal(
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests(goodDigests),
      '--arbiter', arbiterAgain.rel,
    ).result,
    'needs_human',
  );
  assert.equal(
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests(goodDigests),
      '--arbiter', arbiterAgain.rel,
      '--arbiter-sha256', '0'.repeat(64),
    ).result,
    'needs_human',
  );

  // 7. 去掉约定（不在 same_model_arbiter_shots）→ needs_human
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: [], hand_correction_shots: [] });
  assert.equal(
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests(goodDigests),
      '--arbiter', arbiterAgain.rel,
      '--arbiter-sha256', arbiterAgain.sha256,
    ).result,
    'needs_human',
  );

  // 8. 有一份卷判不过 → fail，不能靠主控裁定变成 pass
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: [] });
  const failingVision = perfectVision(key, { defectFor: () => [{ type: 'hands_count', where: 'P01-1', note: '少一指' }] });
  assert.equal(ctx.recordVisionCli('S06', 1, failingVision, { model: MUSE, route: 'video-qc-b' }).status, 0);
  const failRep = ctx.runOk(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctx.writeDigests(goodDigests),
    '--arbiter', arbiterAgain.rel,
    '--arbiter-sha256', arbiterAgain.sha256,
  );
  assert.equal(failRep.result, 'fail');

  // 9. 去掉签名覆盖 → 退出码 2
  writeFileSync(join(ctx.e.filmDir, 'qc', 'policy.json'), JSON.stringify({ schema: 1, same_model_arbiter_shots: ['S06', 'S07'] }));
  const tampered = ctx.run(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctx.writeDigests(goodDigests),
    '--arbiter', arbiterAgain.rel,
    '--arbiter-sha256', arbiterAgain.sha256,
  );
  assert.equal(tampered.status, 2);
  assert.equal(JSON.parse(tampered.stdout).code, 'POLICY_FINGERPRINT_MISMATCH');
});

test('SC1 & 规则 2/3：两份卷都按真实路由登记为 video-qc-b（非脸部特写也在 dual_qc_shots）照样得出 pass；同一会话登两次不行', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);

  ctx.writeTrust(TRUST_MUSE);
  ctx.writeProgram('S07', 1);
  ctx.writePolicy({
    schema: 1,
    dual_qc_shots: ['S06', 'S07'],
    same_model_arbiter_shots: ['S06', 'S07'],
    hand_correction_shots: [],
  });
  ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  const key = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 1));

  const makeRec = receipt('sess-make', 'acp', 'gemini-4-neon');
  const qcb1 = receipt('sess-qcb-1', 'pi', MUSE);
  const qcb2 = receipt('sess-qcb-2', 'pi', MUSE);
  const leadRec = receipt('sess-lead', 'codex', 'gpt-6.3-astra');

  // 同一会话 sess-qcb-1 登记两次 video-qc-b → 不能算两份，仍为 pending
  const d1File = ctx.writeDigests({ make: makeRec, qc_b: qcb1 });
  const r1 = ctx.recordVisionCli('S07', 1, perfectVision(key), { model: MUSE, route: 'video-qc-b', digestsFile: d1File });
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(JSON.parse(r1.stdout).result, 'pending');

  const r1Dup = ctx.recordVisionCli('S07', 1, perfectVision(key), { model: MUSE, route: 'video-qc-b', digestsFile: d1File });
  assert.equal(r1Dup.status, 0, r1Dup.stdout + r1Dup.stderr);
  assert.equal(JSON.parse(r1Dup.stdout).result, 'pending');

  const arbiter = ctx.writeArbiter('S07', 1, {
    schema: 1, shot: 'S07', attempt: 1, pack_id: key.pack_id, verdict: 'pass', reason: '主控裁定通过',
  });
  const dupReport = ctx.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctx.writeDigests({ make: makeRec, qc_b: [qcb1, qcb1], lead: leadRec }),
    '--arbiter', arbiter.rel,
    '--arbiter-sha256', arbiter.sha256,
  );
  assert.equal(dupReport.result, 'pending', '同一会话登两次不能算两份');

  // 换第二个不同会话 sess-qcb-2 再登记成 video-qc-b → 两路齐，主控裁定后得出 pass
  const d2File = ctx.writeDigests({ make: makeRec, qc_b: qcb2 });
  const r2 = ctx.recordVisionCli('S07', 1, perfectVision(key), { model: MUSE, route: 'video-qc-b', digestsFile: d2File });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.equal(JSON.parse(r2.stdout).result, 'pending');

  // 用 qc_b 数组形式和 qc + qc_b 形式都能得出 pass，且不要求把其中一份改记成 video-qc
  const passArray = ctx.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctx.writeDigests({ make: makeRec, qc_b: [qcb1, qcb2], lead: leadRec }),
    '--arbiter', arbiter.rel,
    '--arbiter-sha256', arbiter.sha256,
  );
  assert.equal(passArray.result, 'pass', JSON.stringify(passArray));
  assert.equal(passArray.pass_mode, 'same_model_arbiter');
  assert.ok(passArray.vision.every((v) => v.route === 'video-qc-b'), '路由如实保留 video-qc-b');

  const passPair = ctx.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctx.writeDigests({ make: makeRec, qc: qcb1, qc_b: qcb2, lead: leadRec }),
    '--arbiter', arbiter.rel,
    '--arbiter-sha256', arbiter.sha256,
  );
  assert.equal(passPair.result, 'pass', JSON.stringify(passPair));
});

test('SC2 规则 2：非脸部特写镜头写进 dual_qc_shots 后等两路；未写进的镜头与改动前一致', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);

  ctx.writeTrust(TRUST_DIFF);
  ctx.writeProgram('S07', 1);

  ctx.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: [], hand_correction_shots: [] });
  const packBefore = ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  assert.deepEqual(packBefore.required_routes, ['video-qc']);
  const key1 = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 1));
  const recSingle = ctx.recordVisionCli('S07', 1, perfectVision(key1), { model: VERIFIER_A, route: 'video-qc' });
  assert.equal(recSingle.status, 0, recSingle.stdout);
  assert.equal(JSON.parse(recSingle.stdout).result, 'pass');

  ctx.writeProgram('S07', 2);
  ctx.writePolicy({
    schema: 1,
    dual_qc_shots: ['S06', 'S07'],
    same_model_arbiter_shots: [],
    hand_correction_shots: [],
  });
  const packDual = ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '2', '--kind', 'keyframe');
  assert.deepEqual(packDual.required_routes, ['video-qc', 'video-qc-b']);
  const key2 = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 2));

  const recA = JSON.parse(ctx.recordVisionCli('S07', 2, perfectVision(key2), { model: VERIFIER_A, route: 'video-qc' }).stdout);
  assert.equal(recA.result, 'pending');
  assert.deepEqual(recA.report.awaiting_routes, ['video-qc-b']);

  const recB = JSON.parse(ctx.recordVisionCli('S07', 2, perfectVision(key2), { model: VERIFIER_B, route: 'video-qc-b' }).stdout);
  assert.equal(recB.result, 'pass');

  ctx.writeProgram('S07', 3);
  ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '3', '--kind', 'keyframe');
  const key3 = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 3));
  const recOnlyB = JSON.parse(ctx.recordVisionCli('S07', 3, perfectVision(key3), { model: VERIFIER_B, route: 'video-qc-b' }).stdout);
  assert.equal(recOnlyB.result, 'pending');
  assert.deepEqual(recOnlyB.report.awaiting_routes, ['video-qc']);
});

test('SC3 规则 1：qc/policy.json 存在但未签或签后改动 → 登记与合成报错并说明原因', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);

  ctx.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const key = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S06', 1));

  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: [], hand_correction_shots: [] }, { sign: false });
  const r1 = ctx.recordVisionCli('S06', 1, perfectVision(key), { model: VERIFIER_A, route: 'video-qc' });
  assert.equal(r1.status, 2);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.code, 'POLICY_NOT_COVERED');
  assert.match(out1.message, /改范围批准/);

  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: [], hand_correction_shots: [] }, { sign: true, includeFile: false });
  const r2 = ctx.run('qc', 'report', '--shot', 'S06', '--attempt', '1');
  assert.equal(r2.status, 2);
  assert.equal(JSON.parse(r2.stdout).code, 'POLICY_NOT_COVERED');

  const policyPath = ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: [], hand_correction_shots: [] }, { sign: true, includeFile: true });
  writeFileSync(policyPath, JSON.stringify({ schema: 1, dual_qc_shots: ['S07', 'S06'], same_model_arbiter_shots: [], hand_correction_shots: [] }));
  const r3 = ctx.recordVisionCli('S06', 1, perfectVision(key), { model: VERIFIER_A, route: 'video-qc' });
  assert.equal(r3.status, 2);
  const out3 = JSON.parse(r3.stdout);
  assert.equal(out3.code, 'POLICY_FINGERPRINT_MISMATCH');
  assert.match(out3.message, /指纹/);

  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: [], hand_correction_shots: [] }, { sign: true, includeFile: true });
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: [], hand_correction_shots: [] }, { sign: true, includeFile: false });
  const r4 = ctx.run('qc', 'report', '--shot', 'S06', '--attempt', '1');
  assert.equal(r4.status, 2);
  assert.equal(JSON.parse(r4.stdout).code, 'POLICY_NOT_COVERED');
});

function signProduction(ctx) {
  // 签 g0 开拍定稿成为新片
  const ordersNewPath = join(ctx.e.filmDir, 'orders.jsonl');
  const savedOrders = readFileSync(ordersNewPath);
  writeFileSync(ordersNewPath, '');
  const boardDir = join(ctx.e.filmDir, 'review', 'pack');
  writeSyntheticPng(join(boardDir, 'board.png'), 1920, 1080, 'board');
  const g0Req = ctx.runOk('gate', 'request', '--gate', 'g0', '--pack', boardDir, '--video-model', 'minimax-h3');
  assert.equal(
    ctx.signing.runVs(['gate', 'sign', '--request', g0Req.request_path, '--decision', 'pass', '--words', '同意开拍', '--json'], ctx.signing.envSign).status,
    0,
  );
  writeFileSync(ordersNewPath, savedOrders);
}

test('SC8 规则 4 & 5（静帧 + 同型号叠加）：手部更正齐全得出 pass 且保留原判；逐项去条件与新片都得不出 pass', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);

  ctx.writeTrust(TRUST_MUSE);
  ctx.writeProgram('S06', 1);
  ctx.writePolicy({
    schema: 1,
    dual_qc_shots: ['S06'],
    same_model_arbiter_shots: ['S06'],
    hand_correction_shots: ['S06'],
  });
  ctx.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const key = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S06', 1));
  const inputItemId = key.items.find((it) => it.source === 'input').id;
  const handsQid = Object.entries(key.question_sources).find(([, src]) => src === 'hands.count')[0];
  const styleQid = Object.entries(key.question_sources).find(([, src]) => src === 'style.flat_cel')[0];
  assert.ok(handsQid && styleQid);

  // 卷 1（video-qc-b, sess-qcb-1）：只因为手部（hands_count + 手部题）判不过；对照格已查出
  const handFailVision = perfectVision(key, {
    defectFor: () => [{ type: 'hands_count', where: 'P01-3', note: '误把遮挡拇指漏数' }],
  });
  for (const a of handFailVision.answers) {
    if (a.id === handsQid) Object.assign(a, { pass: false, items: [inputItemId], note: '手部计数不符' });
  }
  const makeRec = receipt('sess-make', 'acp', 'gemini-4-neon');
  const qcb1 = receipt('sess-qcb-1', 'pi', MUSE);
  const qcb2 = receipt('sess-qcb-2', 'pi', MUSE);
  const leadRec = receipt('sess-lead', 'codex', 'gpt-6.3-astra');

  const d1File = ctx.writeDigests({ make: makeRec, qc_b: qcb1 });
  const d2File = ctx.writeDigests({ make: makeRec, qc_b: qcb2 });
  const fullDigests = { make: makeRec, qc_b: [qcb1, qcb2], lead: leadRec };

  // 先登记两份卷（卷 1 报手部误报，卷 2 正常通过）
  const rec1Res = ctx.recordVisionCli('S06', 1, handFailVision, { model: MUSE, route: 'video-qc-b', digestsFile: d1File });
  assert.equal(rec1Res.status, 0, rec1Res.stdout + rec1Res.stderr);
  const rec1Obj = JSON.parse(rec1Res.stdout).record;
  const origVisionPath = join(ctx.e.filmDir, 'qc', 'S06', 'v1', rec1Obj.file);
  const origVisionRaw = readFileSync(origVisionPath, 'utf8');
  const origVisionSha = sha256File(origVisionPath);

  const rec2Res = ctx.recordVisionCli('S06', 1, perfectVision(key), { model: MUSE, route: 'video-qc-b', digestsFile: d2File });
  assert.equal(rec2Res.status, 0, rec2Res.stdout + rec2Res.stderr);

  const arbiter = ctx.writeArbiter('S06', 1, {
    schema: 1, shot: 'S06', attempt: 1, pack_id: key.pack_id, verdict: 'pass', reason: '两份独立会话同型号卷（一过一手部更正）裁定通过',
  });

  const makeHandFiles = ({
    recOverrides = {},
    corrOverrides = {},
    overrideHandSha = null,
    overrideCorrSha = null,
  } = {}) => {
    const hr = ctx.writeFilmJsonFile('qc/S06/v1/hand-record.json', {
      schema: 1,
      shot: 'S06',
      attempt: 1,
      pack_id: key.pack_id,
      session_id: 'sess-hand-observer',
      verdict: 'pass',
      items: [{ id: inputItemId, hands: [{ where: '左手', fingers: 5 }], pass: true }],
      ...recOverrides,
    });
    const hc = ctx.writeFilmJsonFile('qc/S06/v1/hand-correction.json', {
      schema: 1,
      shot: 'S06',
      attempt: 1,
      pack_id: key.pack_id,
      vision_sha256: origVisionSha,
      items: [{ id: inputItemId, reason: '放大原图核对五指齐全，拇指半遮挡但指根清晰' }],
      questions: [{ id: handsQid, reason: '仅涉及已更正条目手部计数题' }],
      hand_record_file: hr.rel,
      hand_record_sha256: overrideHandSha ?? hr.sha256,
      ...corrOverrides,
    });
    return {
      hr,
      hc,
      args: [
        '--hand-correction', hc.rel,
        '--hand-correction-sha256', overrideCorrSha ?? hc.sha256,
        '--hand-record', hr.rel,
        '--hand-record-sha256', overrideHandSha ?? hr.sha256,
      ],
    };
  };

  // 条件齐全 → pass，报告保留原判并标明手部更正和依据，原卷一个字不改
  const goodFiles = makeHandFiles();
  const okRep = ctx.runOk(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctx.writeDigests(fullDigests),
    '--arbiter', arbiter.rel,
    '--arbiter-sha256', arbiter.sha256,
    ...goodFiles.args,
  );
  assert.equal(okRep.result, 'pass', JSON.stringify(okRep));
  assert.equal(okRep.pass_mode, 'same_model_arbiter+hand_correction');
  assert.equal(okRep.defects.length, 0);
  assert.ok(okRep.original_defects.some((d) => d.type === 'hands_count' && d.item === inputItemId));
  assert.ok(okRep.original_defects.some((d) => d.type === 'hands_count' && d.question === handsQid));
  assert.equal(okRep.hand_corrections.length, 1);
  assert.equal(okRep.hand_corrections[0].vision_sha256, origVisionSha);
  assert.equal(okRep.hand_corrections[0].hand_record_sha256, goodFiles.hr.sha256);
  assert.equal(okRep.hand_corrections[0].hand_record_session_id, 'sess-hand-observer');
  assert.equal(okRep.vision.find((v) => v.file === rec1Obj.file).original_verdict, 'fail');
  assert.equal(okRep.vision.find((v) => v.file === rec1Obj.file).hand_corrected, true);
  assert.equal(readFileSync(origVisionPath, 'utf8'), origVisionRaw, '原卷必须一个字不改');

  // 逐项去掉一个条件，每种都得不出 pass：
  const runReport = (extraArgs, digestsObj = fullDigests) =>
    ctx.runOk(
      'qc', 'report', '--shot', 'S06', '--attempt', '1',
      '--digests', ctx.writeDigests(digestsObj),
      '--arbiter', arbiter.rel,
      '--arbiter-sha256', arbiter.sha256,
      ...extraArgs,
    );

  // 1. 题号未写全（漏写 handsQid）
  assert.notEqual(runReport(makeHandFiles({ corrOverrides: { questions: [] } }).args).result, 'pass');
  // 2. 卷的指纹不对
  assert.notEqual(runReport(makeHandFiles({ corrOverrides: { vision_sha256: 'a'.repeat(64) } }).args).result, 'pass');
  // 3. 包号不对（裁定包号不对 & 手部记录包号不对）
  assert.notEqual(runReport(makeHandFiles({ corrOverrides: { pack_id: 'wrong-pack' } }).args).result, 'pass');
  assert.notEqual(runReport(makeHandFiles({ recOverrides: { pack_id: 'wrong-pack' } }).args).result, 'pass');
  // 4. 手部记录指纹不对 / 缺手部记录
  assert.notEqual(runReport(makeHandFiles({ overrideHandSha: 'b'.repeat(64) }).args).result, 'pass');
  assert.notEqual(runReport(['--hand-correction', goodFiles.hc.rel, '--hand-correction-sha256', goodFiles.hc.sha256]).result, 'pass');
  // 5. 会话相同（分别与 make / qc_b[0] / qc_b[1] / lead 同会话）
  for (const sameSid of ['sess-make', 'sess-qcb-1', 'sess-qcb-2', 'sess-lead']) {
    assert.notEqual(
      runReport(makeHandFiles({ recOverrides: { session_id: sameSid } }).args).result,
      'pass',
      `手部记录与 ${sameSid} 同会话不得通过`,
    );
  }
  // 6. 程序检查未通过
  ctx.writeProgram('S06', 1, { pass: false, auto_pass: false, defects: [{ type: 'grain' }] });
  assert.notEqual(runReport(makeHandFiles().args).result, 'pass');
  ctx.writeProgram('S06', 1, { pass: true, auto_pass: true, defects: [] });

  // 7. 镜头不在 hand_correction_shots 表里
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: [] });
  assert.notEqual(runReport(makeHandFiles().args).result, 'pass');

  // 8. 签名覆盖去掉 → 退出码 2
  writeFileSync(join(ctx.e.filmDir, 'qc', 'policy.json'), JSON.stringify({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: ['S06'] }));
  const unsigned = ctx.run(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctx.writeDigests(fullDigests),
    '--arbiter', arbiter.rel,
    '--arbiter-sha256', arbiter.sha256,
    ...makeHandFiles().args,
  );
  assert.equal(unsigned.status, 2);

  // 恢复签名
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: ['S06'] });

  // 9. 包含手部以外的缺陷（style_drift）→ 绝不能更正
  const mixedVision = perfectVision(key, {
    defectFor: () => [
      { type: 'hands_count', where: 'P01-3', note: '手' },
      { type: 'style_drift', where: 'P01-0', note: '画风偏移' },
    ],
  });
  const mixRec = JSON.parse(ctx.recordVisionCli('S06', 1, mixedVision, { model: MUSE, route: 'video-qc-b', digestsFile: d1File }).stdout).record;
  const mixSha = sha256File(join(ctx.e.filmDir, 'qc', 'S06', 'v1', mixRec.file));
  assert.equal(
    runReport(makeHandFiles({ corrOverrides: { vision_sha256: mixSha, questions: [] } }).args).result,
    'fail',
    '含非手部缺陷绝不能更正',
  );

  // 9b. 条目只有 hands_count，但答不过的题包含非手部题（style.flat_cel）→ 绝不能更正
  const nonHandQVision = perfectVision(key, {
    defectFor: () => [{ type: 'hands_count', where: 'P01-3', note: '手' }],
  });
  for (const a of nonHandQVision.answers) {
    if (a.id === styleQid) Object.assign(a, { pass: false, items: [inputItemId], note: '画风不对' });
  }
  const nonHandQRec = JSON.parse(ctx.recordVisionCli('S06', 1, nonHandQVision, { model: MUSE, route: 'video-qc-b', digestsFile: d1File }).stdout).record;
  const nonHandQSha = sha256File(join(ctx.e.filmDir, 'qc', 'S06', 'v1', nonHandQRec.file));
  assert.equal(
    runReport(makeHandFiles({ corrOverrides: { vision_sha256: nonHandQSha, questions: [{ id: styleQid, reason: '试图更正非手部题' }] } }).args).result,
    'fail',
    '非手部题绝不能更正',
  );

  // 10. 对照格没查出（CANARY_MISSED）→ 登记直接无效（exit 2），绝不能更正
  const missedCanary = perfectVision(key, { defectFor: () => [{ type: 'hands_count', where: 'P01-3', note: '手' }] });
  const canaryItem = missedCanary.items.find((it) => it.id === key.canary.item_id);
  canaryItem.defects = [];
  canaryItem.pass = true;
  const missedRes = ctx.recordVisionCli('S06', 1, missedCanary, {
    model: MUSE, route: 'video-qc-b', digestsFile: d1File, extraArgs: makeHandFiles().args,
  });
  assert.equal(missedRes.status, 2);
  assert.equal(JSON.parse(missedRes.stdout).reason, 'CANARY_MISSED');

  // 11. 新片（签开拍定稿）用不了手部更正
  const ctxNew = makeSandbox();
  t.after(ctxNew.cleanup);
  ctxNew.writeTrust(TRUST_MUSE);
  ctxNew.writeProgram('S06', 1);
  ctxNew.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: [], hand_correction_shots: ['S06'] });
  ctxNew.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const keyNew = readJson(keyPath(ctxNew.e.libDir, 'synth-film', 'S06', 1));
  const inputNew = keyNew.items.find((it) => it.source === 'input').id;
  signProduction(ctxNew);

  const newDigests = {
    make: receipt('n-make', 'acp', 'gemini-4-neon'),
    qc: receipt('n-qc', 'pi', MUSE),
    lead: receipt('n-lead', 'codex', 'gpt-6.3-astra'),
  };
  const newFail = perfectVision(keyNew, { defectFor: () => [{ type: 'hands_count', where: 'P01-1', note: '手' }] });
  const newRec = JSON.parse(ctxNew.recordVisionCli('S06', 1, newFail, {
    model: MUSE, route: 'video-qc-b', digestsFile: ctxNew.writeDigests(newDigests),
  }).stdout).record;
  const newVisionSha = sha256File(join(ctxNew.e.filmDir, 'qc', 'S06', 'v1', newRec.file));
  const newHr = ctxNew.writeFilmJsonFile('qc/S06/v1/hand-record.json', {
    schema: 1, shot: 'S06', attempt: 1, pack_id: keyNew.pack_id, session_id: 'n-hand', verdict: 'pass', items: [{ id: inputNew, pass: true }],
  });
  const newHc = ctxNew.writeFilmJsonFile('qc/S06/v1/hand-correction.json', {
    schema: 1, shot: 'S06', attempt: 1, pack_id: keyNew.pack_id, vision_sha256: newVisionSha,
    items: [{ id: inputNew, reason: '试图更正新片' }], questions: [],
    hand_record_file: newHr.rel, hand_record_sha256: newHr.sha256,
  });
  const newRep = ctxNew.runOk(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctxNew.writeDigests(newDigests),
    '--hand-correction', newHc.rel, '--hand-correction-sha256', newHc.sha256,
    '--hand-record', newHr.rel, '--hand-record-sha256', newHr.sha256,
  );
  assert.notEqual(newRep.result, 'pass', '新片用不了手部更正');
});

test('SC8 规则 4 & 5（视频用例）：旧片视频包只因手部误报时经手部更正得出 pass 且保留原判', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);

  ctx.writeTrust(TRUST_MUSE);
  ctx.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: [], hand_correction_shots: ['S07'] });

  // 构造旧片 S07（非脸部特写，单路 video-qc）的视频验片包答案 key.json
  const fakeVideoRel = 'shots/S07/clips/S07_v1.mp4';
  mkdirSync(join(ctx.e.filmDir, 'shots', 'S07', 'clips'), { recursive: true });
  writeFileSync(join(ctx.e.filmDir, fakeVideoRel), Buffer.from('synthetic-video-clip-bytes'));
  const fakeVideoSha = sha256File(join(ctx.e.filmDir, fakeVideoRel));
  const packId = 'S07-v1-vidpack';
  const key = {
    schema: 1,
    type: 'qc',
    pack_id: packId,
    film: 'synth-film',
    shot: 'S07',
    attempt: 1,
    kind: 'video',
    stage: 'final',
    required_routes: ['video-qc'],
    pack_dir: 'qc/S07/v1/pack',
    contract_sha256: 'c'.repeat(64),
    inputs: [{ file: fakeVideoRel, sha256: fakeVideoSha }],
    canary: { item_id: 'P02', defect: 'hands_count', suite: 'hands' },
    items: [
      { id: 'P01', code: '1234', source: 'input', frame: 12, files: ['P01-0.png'] },
      { id: 'P02', code: '5678', source: 'canary', canary: { defect: 'hands_count', suite: 'hands' }, files: ['P02-0.png'] },
    ],
    question_ids: ['Q01'],
    question_sources: { Q01: 'hands.count' },
    answer_items: true,
  };
  const keyDir = join(ctx.e.libDir, 'data', 'qc-keys', 'synth-film', 'S07', 'v1');
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, 'key.json'), JSON.stringify(key, null, 2));
  ctx.writeProgram('S07', 1, { kind: 'video', pass: true, auto_pass: true, defects: [] });

  const vidFail = {
    schema: 1,
    pack_id: packId,
    items: [
      { id: 'P01', code: '1234', hands: [], defects: [{ type: 'hands_count', where: 'P01-0', note: '动作模糊误判缺指' }], pass: false },
      { id: 'P02', code: '5678', hands: [], defects: [{ type: 'hands_count', where: 'P02-0', note: '对照格缺指' }], pass: false },
    ],
    answers: [{ id: 'Q01', pass: false, items: ['P01'], note: '第 12 帧手指被挡' }],
  };

  // 先写入独立手部记录和更正裁定，在 qc record 时直接用参数传入
  const visionTmp = join(ctx.e.root, 'vid-vision.json');
  writeFileSync(visionTmp, JSON.stringify(vidFail));
  const visionSha = sha256File(visionTmp);

  const hr = ctx.writeFilmJsonFile('qc/S07/v1/hand-record.json', {
    schema: 1,
    shot: 'S07',
    attempt: 1,
    pack_id: packId,
    session_id: 'sess-vid-hand',
    verdict: 'pass',
    items: [{ id: 'P01', hands: [{ where: '右手', fingers: 5 }], pass: true }],
  });
  const hc = ctx.writeFilmJsonFile('qc/S07/v1/hand-correction.json', {
    schema: 1,
    shot: 'S07',
    attempt: 1,
    pack_id: packId,
    vision_sha256: visionSha,
    items: [{ id: 'P01', reason: '逐帧核查第 12 帧，五指完整，动态模糊导致误判' }],
    questions: [{ id: 'Q01', reason: '仅涉及已更正条目 P01 手部题' }],
    hand_record_file: hr.rel,
    hand_record_sha256: hr.sha256,
  });

  const digests = {
    make: receipt('v-make', 'acp', 'gemini-4-neon'),
    qc: receipt('v-qc', 'pi', MUSE),
    lead: receipt('v-lead', 'codex', 'gpt-6.3-astra'),
  };
  const dFile = ctx.writeDigests(digests);

  // 登记时通过 --hand-correction / --hand-record 参数传入（不改原卷）
  const recRes = ctx.run(
    'qc', 'record', '--shot', 'S07', '--attempt', '1',
    '--vision', visionTmp,
    '--verifier-model', MUSE,
    '--route', 'video-qc',
    '--digests', dFile,
    '--hand-correction', hc.rel, '--hand-correction-sha256', hc.sha256,
    '--hand-record', hr.rel, '--hand-record-sha256', hr.sha256,
  );
  assert.equal(recRes.status, 0, recRes.stdout + recRes.stderr);

  // 主控合成 report.json（无需再重传 --hand-* 参数，自动读取登记时保存的更正引用并从磁盘重验）
  const rep = ctx.runOk('qc', 'report', '--shot', 'S07', '--attempt', '1', '--digests', dFile);
  assert.equal(rep.result, 'pass', JSON.stringify(rep));
  assert.equal(rep.kind, 'video');
  assert.equal(rep.pass_mode, 'hand_correction');
  assert.equal(rep.hand_corrections.length, 1);
  assert.equal(rep.hand_corrections[0].vision_sha256, visionSha);
  assert.equal(rep.original_defects.length, 2);
});

test('单审回归：双 video-qc-b 异型号或未知型号不绕过规则 3、单份 video-qc-b 报缺 video-qc、无 crew 旧记录带 --digests 判 invalid', (t) => {
  // 1. 双 video-qc-b 异型号与未知型号不能绕过规则 3 直接 pass；单份 video-qc-b 报 awaiting_routes: ['video-qc']
  const ctx = makeSandbox();
  t.after(ctx.cleanup);
  ctx.writeTrust({
    ...TRUST_MUSE,
    hands: {
      status: 'trusted',
      verdict: 'trusted',
      model: 'claude-opus-5-5',
      routes: {
        'video-qc': { status: 'trusted', model: 'claude-opus-5-5' },
        'video-qc-b': { status: 'trusted', model: 'claude-opus-5-5' },
      },
    },
  });
  ctx.writeProgram('S07', 1);
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: ['S07'] });
  ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  const key = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 1));

  // 只登 1 份 video-qc-b → 报缺 video-qc（不报缺 video-qc-b）
  const firstOnly = JSON.parse(
    ctx.recordVisionCli('S07', 1, perfectVision(key), { model: 'claude-opus-5-5', route: 'video-qc-b' }).stdout,
  );
  assert.equal(firstOnly.report.result, 'pending');
  assert.deepEqual(firstOnly.report.awaiting_routes, ['video-qc']);

  // 再登第 2 份 video-qc-b 但型号不同（不带 --digests / --arbiter）→ 仍报 pending 缺 video-qc，绝不能 pass
  const diffModel = JSON.parse(
    ctx.recordVisionCli('S07', 1, perfectVision(key), { model: 'gemini-4-neon', route: 'video-qc-b' }).stdout,
  );
  assert.equal(diffModel.report.result, 'pending');
  assert.deepEqual(diffModel.report.awaiting_routes, ['video-qc']);
  const diffRep = ctx.runOk('qc', 'report', '--shot', 'S07', '--attempt', '1');
  assert.equal(diffRep.result, 'pending');
  assert.deepEqual(diffRep.awaiting_routes, ['video-qc']);

  // 两份都是 unknown 的 video-qc-b → 同样绝不能绕过规则 3 得出 pass
  ctx.writeProgram('S07', 2);
  ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '2', '--kind', 'keyframe');
  const key2 = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 2));
  ctx.recordVisionCli('S07', 2, perfectVision(key2), { model: 'unknown', route: 'video-qc-b' });
  ctx.recordVisionCli('S07', 2, perfectVision(key2), { model: 'unknown', route: 'video-qc-b' });
  const unkRep = ctx.runOk('qc', 'report', '--shot', 'S07', '--attempt', '2');
  assert.equal(unkRep.result, 'pending');
  assert.deepEqual(unkRep.awaiting_routes, ['video-qc']);

  // 2. 镜头只在 same_model_arbiter_shots（不在 dual_qc_shots）且两份不同会话同型号 video-qc-b → 走规则 3
  const ctxOnlyArb = makeSandbox();
  t.after(ctxOnlyArb.cleanup);
  ctxOnlyArb.writeTrust(TRUST_MUSE);
  ctxOnlyArb.writeProgram('S07', 1);
  ctxOnlyArb.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: ['S07'] });
  ctxOnlyArb.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  const key3 = readJson(keyPath(ctxOnlyArb.e.libDir, 'synth-film', 'S07', 1));
  const d1 = { make: receipt('o-make', 'acp', 'gemini-4-neon'), qc_b: receipt('o-qcb-1', 'pi', MUSE) };
  const d2 = { make: receipt('o-make', 'acp', 'gemini-4-neon'), qc_b: receipt('o-qcb-2', 'pi', MUSE) };
  const dAll = {
    make: d1.make,
    qc_b: [d1.qc_b, d2.qc_b],
    lead: receipt('o-lead', 'codex', 'gpt-6.3-astra'),
  };
  ctxOnlyArb.recordVisionCli('S07', 1, perfectVision(key3), { model: MUSE, route: 'video-qc-b', digestsFile: ctxOnlyArb.writeDigests(d1) });
  ctxOnlyArb.recordVisionCli('S07', 1, perfectVision(key3), { model: MUSE, route: 'video-qc-b', digestsFile: ctxOnlyArb.writeDigests(d2) });
  // 无裁定 → needs_human
  const noArbRep = ctxOnlyArb.runOk('qc', 'report', '--shot', 'S07', '--attempt', '1', '--digests', ctxOnlyArb.writeDigests(dAll));
  assert.equal(noArbRep.result, 'needs_human');
  // 补齐裁定 → pass
  const arb3 = ctxOnlyArb.writeFilmJsonFile('qc/S07/v1/arbiter.json', {
    schema: 1, shot: 'S07', attempt: 1, pack_id: key3.pack_id, verdict: 'pass', reason: '双席同型号独立通过',
  });
  const okArbRep = ctxOnlyArb.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctxOnlyArb.writeDigests(dAll),
    '--arbiter', arb3.rel, '--arbiter-sha256', arb3.sha256,
  );
  assert.equal(okArbRep.result, 'pass', JSON.stringify(okArbRep));
  assert.equal(okArbRep.pass_mode, 'same_model_arbiter');

  // 3. 无 policy 旧片：登记时未带 --digests（无 crew），事后 qc report 传 --digests → 与 base 一致返回 invalid/NOT_INDEPENDENT
  const ctxLegacy = makeSandbox();
  t.after(ctxLegacy.cleanup);
  ctxLegacy.writeTrust(TRUST_MUSE);
  ctxLegacy.writeProgram('S07', 1);
  ctxLegacy.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  const keyL = readJson(keyPath(ctxLegacy.e.libDir, 'synth-film', 'S07', 1));
  ctxLegacy.recordVisionCli('S07', 1, perfectVision(keyL), { model: MUSE, route: 'video-qc' });
  const legDigests = {
    make: receipt('l-make', 'acp', 'gemini-4-neon'),
    qc: receipt('l-qc', 'pi', MUSE),
    lead: receipt('l-lead', 'codex', 'gpt-6.3-astra'),
  };
  const legRep = ctxLegacy.runOk('qc', 'report', '--shot', 'S07', '--attempt', '1', '--digests', ctxLegacy.writeDigests(legDigests));
  assert.equal(legRep.result, 'invalid');
  assert.equal(legRep.invalid_reason, 'NOT_INDEPENDENT');

  // 4. e2e P2 #1：无 policy 单路旧片额外登了报缺陷的 video-qc-b → 仍须保留缺陷判 fail（与 base 一致）
  ctxLegacy.writeProgram('S07', 2);
  ctxLegacy.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '2', '--kind', 'keyframe');
  const keyStray = readJson(keyPath(ctxLegacy.e.libDir, 'synth-film', 'S07', 2));
  ctxLegacy.recordVisionCli('S07', 2, perfectVision(keyStray), { model: MUSE, route: 'video-qc' });
  const badB = perfectVision(keyStray, { defectFor: () => [{ type: 'hands_count', where: 'P01-0', note: '多指' }] });
  ctxLegacy.recordVisionCli('S07', 2, badB, { model: MUSE, route: 'video-qc-b' });
  const strayRep = ctxLegacy.runOk('qc', 'report', '--shot', 'S07', '--attempt', '2');
  assert.equal(strayRep.result, 'fail');
  assert.ok(strayRep.defects.some((d) => d.type === 'hands_count'));

  // 5. e2e P2 #2：无 policy 旧片 qc record 传含 lead 的 --digests → 保存并核对 lead 会话，换 lead 会话判 invalid，不独立 lead 登记即拒
  ctxLegacy.writeProgram('S07', 3);
  ctxLegacy.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '3', '--kind', 'keyframe');
  const keyLead = readJson(keyPath(ctxLegacy.e.libDir, 'synth-film', 'S07', 3));
  const badLeadDigests = {
    make: receipt('l3-make', 'acp', 'gemini-4-neon'),
    qc: receipt('l3-qc', 'pi', MUSE),
    lead: receipt('l3-lead-bad', 'acp', 'gemini-4-neon'),
  };
  const badLeadRec = ctxLegacy.recordVisionCli('S07', 3, perfectVision(keyLead), {
    model: MUSE, route: 'video-qc', digestsFile: ctxLegacy.writeDigests(badLeadDigests),
  });
  assert.notEqual(badLeadRec.status, 0, '不独立 lead 在登记时就应被拒');

  const dLead1 = {
    make: receipt('l3-make', 'acp', 'gemini-4-neon'),
    qc: receipt('l3-qc', 'pi', MUSE),
    lead: receipt('l3-lead-1', 'codex', 'gpt-6.3-astra'),
  };
  const okLeadRec = ctxLegacy.recordVisionCli('S07', 3, perfectVision(keyLead), {
    model: MUSE, route: 'video-qc', digestsFile: ctxLegacy.writeDigests(dLead1),
  });
  assert.equal(okLeadRec.status, 0, okLeadRec.stdout + okLeadRec.stderr);
  assert.equal(JSON.parse(okLeadRec.stdout).record.crew.lead.session_id, 'l3-lead-1');
  const dLeadSwapped = { ...dLead1, lead: receipt('l3-lead-2', 'codex', 'gpt-6.3-astra') };
  const swappedRep = ctxLegacy.runOk('qc', 'report', '--shot', 'S07', '--attempt', '3', '--digests', ctxLegacy.writeDigests(dLeadSwapped));
  assert.equal(swappedRep.result, 'invalid');
  assert.equal(swappedRep.invalid_reason, 'NOT_INDEPENDENT');

  // 6. 二轮单审 P2：旧片双路镜头先登带 crew 的 video-qc，再登带 {make, qc_b, lead} 的 video-qc-b → report 为 pending/video-lead（非 invalid）
  const ctxDualLead = makeSandbox();
  t.after(ctxDualLead.cleanup);
  ctxDualLead.writeTrust(TRUST_MUSE);
  ctxDualLead.writeProgram('S06', 1);
  ctxDualLead.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: [] });
  ctxDualLead.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const keyDL = readJson(keyPath(ctxDualLead.e.libDir, 'synth-film', 'S06', 1));
  const dlA = {
    make: receipt('dl-make', 'acp', 'gemini-4-neon'),
    qc: receipt('dl-qc', 'pi', MUSE),
  };
  const dlB = {
    make: dlA.make,
    qc_b: receipt('dl-qcb', 'pi', MUSE),
    lead: receipt('dl-lead', 'codex', 'gpt-6.3-astra'),
  };
  assert.equal(
    ctxDualLead.recordVisionCli('S06', 1, perfectVision(keyDL), {
      model: MUSE, route: 'video-qc', digestsFile: ctxDualLead.writeDigests(dlA),
    }).status,
    0,
  );
  const recBRes = ctxDualLead.recordVisionCli('S06', 1, perfectVision(keyDL), {
    model: MUSE, route: 'video-qc-b', digestsFile: ctxDualLead.writeDigests(dlB),
  });
  assert.equal(recBRes.status, 0, recBRes.stdout + recBRes.stderr);
  const recBJson = JSON.parse(recBRes.stdout);
  assert.equal(recBJson.record.crew.lead.session_id, 'dl-lead');
  assert.equal(recBJson.report.result, 'pending', JSON.stringify(recBJson.report));
  assert.deepEqual(recBJson.report.awaiting_routes, ['video-lead']);

  // 7. 终审回归 P1：不带 --digests 登记的两份 video-qc-b（无 crew 会话）不能在 report 时凭两个假会话回执绕过同会话去重得出 pass
  const ctxNoCrew = makeSandbox();
  t.after(ctxNoCrew.cleanup);
  ctxNoCrew.writeTrust(TRUST_MUSE);
  ctxNoCrew.writeProgram('S07', 1);
  ctxNoCrew.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: ['S07'] });
  ctxNoCrew.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  const keyNC = readJson(keyPath(ctxNoCrew.e.libDir, 'synth-film', 'S07', 1));
  ctxNoCrew.recordVisionCli('S07', 1, perfectVision(keyNC), { model: MUSE, route: 'video-qc-b' });
  ctxNoCrew.recordVisionCli('S07', 1, perfectVision(keyNC), { model: MUSE, route: 'video-qc-b' });
  const ncArb = ctxNoCrew.writeArbiter('S07', 1, {
    schema: 1, shot: 'S07', attempt: 1, pack_id: keyNC.pack_id, verdict: 'pass', reason: '试图绕过无 crew 限制',
  });
  const ncDigests = {
    make: receipt('nc-make', 'acp', 'gemini-4-neon'),
    qc_b: [receipt('nc-qcb-1', 'pi', MUSE), receipt('nc-qcb-2', 'pi', MUSE)],
    lead: receipt('nc-lead', 'codex', 'gpt-6.3-astra'),
  };
  const ncRep = ctxNoCrew.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctxNoCrew.writeDigests(ncDigests),
    '--arbiter', ncArb.rel, '--arbiter-sha256', ncArb.sha256,
  );
  assert.notEqual(ncRep.result, 'pass', '无 crew 会话的两份 video-qc-b 绝不能得出 pass');
  assert.equal(ncRep.result, 'pending');
  assert.deepEqual(ncRep.awaiting_routes, ['video-qc']);

  // video-qc + video-qc-b 同样必须各自带 --digests 登记才能走规则 3
  ctxNoCrew.recordVisionCli('S07', 1, perfectVision(keyNC), { model: MUSE, route: 'video-qc' });
  const ncMixedDigests = {
    make: receipt('nc-make', 'acp', 'gemini-4-neon'),
    qc: receipt('nc-qc-1', 'pi', MUSE),
    qc_b: receipt('nc-qcb-2', 'pi', MUSE),
    lead: receipt('nc-lead', 'codex', 'gpt-6.3-astra'),
  };
  const ncMixedRep = ctxNoCrew.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctxNoCrew.writeDigests(ncMixedDigests),
    '--arbiter', ncArb.rel, '--arbiter-sha256', ncArb.sha256,
  );
  assert.equal(ncMixedRep.result, 'needs_human', '无 crew 会话的同型号双卷不得走规则 3 得出 pass');

  // 8. 终审回归 P2 #1：手部更正时 report 传入的 qc_b 会话与记录 crew.qc_b 会话不一致 → 拒收（不降级按 route 放行）
  const ctxHandBind = makeSandbox();
  t.after(ctxHandBind.cleanup);
  ctxHandBind.writeTrust(TRUST_MUSE);
  ctxHandBind.writeProgram('S06', 1);
  ctxHandBind.writePolicy({ schema: 1, dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: ['S06'] });
  ctxHandBind.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const keyHB = readJson(keyPath(ctxHandBind.e.libDir, 'synth-film', 'S06', 1));
  const hbInput = keyHB.items.find((it) => it.source === 'input').id;
  const hbMake = receipt('hb-make', 'acp', 'gemini-4-neon');
  const hbQcA = receipt('hb-qc-a', 'pi', MUSE);
  const hbQcBOld = receipt('hb-qcb-OLD', 'pi', MUSE);
  const hbQcBNew = receipt('hb-qcb-NEW', 'pi', MUSE);
  const hbLead = receipt('hb-lead', 'codex', 'gpt-6.3-astra');
  assert.equal(
    ctxHandBind.recordVisionCli('S06', 1, perfectVision(keyHB), {
      model: MUSE, route: 'video-qc', digestsFile: ctxHandBind.writeDigests({ make: hbMake, qc: hbQcA }),
    }).status,
    0,
  );
  const hbFailVision = perfectVision(keyHB, { defectFor: () => [{ type: 'hands_count', where: 'P01-0', note: '误报手' }] });
  const hbRecB = JSON.parse(
    ctxHandBind.recordVisionCli('S06', 1, hbFailVision, {
      model: MUSE, route: 'video-qc-b', digestsFile: ctxHandBind.writeDigests({ make: hbMake, qc_b: hbQcBOld }),
    }).stdout,
  ).record;
  const hbVisionSha = sha256File(join(ctxHandBind.e.filmDir, 'qc', 'S06', 'v1', hbRecB.file));
  const hbHr = ctxHandBind.writeFilmJsonFile('qc/S06/v1/hb-hand-record.json', {
    schema: 1, shot: 'S06', attempt: 1, pack_id: keyHB.pack_id, session_id: 'hb-hand-sess', verdict: 'pass',
    items: [{ id: hbInput, pass: true }],
  });
  const hbHc = ctxHandBind.writeFilmJsonFile('qc/S06/v1/hb-hand-corr.json', {
    schema: 1, shot: 'S06', attempt: 1, pack_id: keyHB.pack_id, vision_sha256: hbVisionSha,
    items: [{ id: hbInput, reason: '核查确认手部正常' }], questions: [],
    hand_record_file: hbHr.rel, hand_record_sha256: hbHr.sha256,
  });
  const hbArb = ctxHandBind.writeArbiter('S06', 1, {
    schema: 1, shot: 'S06', attempt: 1, pack_id: keyHB.pack_id, verdict: 'pass', reason: '主控裁定',
  });
  const hbSwappedRep = ctxHandBind.runOk(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctxHandBind.writeDigests({ make: hbMake, qc: hbQcA, qc_b: hbQcBNew, lead: hbLead }),
    '--arbiter', hbArb.rel, '--arbiter-sha256', hbArb.sha256,
    '--hand-correction', hbHc.rel, '--hand-correction-sha256', hbHc.sha256,
    '--hand-record', hbHr.rel, '--hand-record-sha256', hbHr.sha256,
  );
  assert.equal(hbSwappedRep.result, 'fail', '手部更正中 qc_b 回执会话与登记 crew 不一致必须拒收');

  // 9. 终审回归 P2 #2：旧片 video-qc-b 登记只认 video-qc-b 路由候选（仅 Muse），拒绝 video-qc 的 gemini-helium
  const wrongCandDigests = {
    make: receipt('wc-make', 'codex', 'gpt-6.3-astra'),
    qc_b: receipt('wc-qcb', 'acp', 'gemini-helium'),
  };
  const wrongCandRes = ctxHandBind.recordVisionCli('S06', 1, perfectVision(keyHB), {
    model: 'gemini-helium', route: 'video-qc-b', digestsFile: ctxHandBind.writeDigests(wrongCandDigests),
  });
  assert.equal(wrongCandRes.status, 2, 'video-qc-b 登记不得接受非 video-qc-b 候选 gemini-helium');
  assert.equal(JSON.parse(wrongCandRes.stdout).code, 'WAIT_FOR_CREW');
});

test('#534 SC1：手部缺陷连带镜头契约题（shot_contract）答不过时，静帧与视频均可更正通过并保留原判', (t) => {
  // 1. 静帧用例（S06，双路同型号 + 手部更正 + shot_contract 连带答不过）
  const ctxKf = makeSandbox();
  t.after(ctxKf.cleanup);
  ctxKf.writeTrust(TRUST_MUSE);
  ctxKf.writeProgram('S06', 1);
  ctxKf.writePolicy({
    schema: 1,
    dual_qc_shots: ['S06'],
    same_model_arbiter_shots: ['S06'],
    hand_correction_shots: ['S06'],
  });
  ctxKf.runOk('qc', 'pack', '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe');
  const kfKey = readJson(keyPath(ctxKf.e.libDir, 'synth-film', 'S06', 1));
  const kfInputId = kfKey.items.find((it) => it.source === 'input').id;
  const kfShotEntry = Object.entries(kfKey.question_sources).find(([, src]) => src.startsWith('shot.'));
  assert.ok(kfShotEntry, `S06 应包含 shot.* 契约题：${JSON.stringify(kfKey.question_sources)}`);
  const kfShotQid = kfShotEntry[0];
  const kfHandsQid = Object.entries(kfKey.question_sources).find(([, src]) => src === 'hands.count')?.[0];

  const kfFailVision = perfectVision(kfKey, {
    defectFor: () => [{ type: 'hands_count', where: `${kfInputId}-3`, note: '把小指误认成拇指' }],
  });
  for (const a of kfFailVision.answers) {
    if (a.id === kfShotQid) Object.assign(a, { pass: false, items: [kfInputId], note: '因手部误认连带答不过镜头契约题' });
    if (kfHandsQid && a.id === kfHandsQid) Object.assign(a, { pass: false, items: [kfInputId], note: '手部计数不符' });
  }

  const kfMake = receipt('sc1-kf-make', 'acp', 'gemini-4-neon');
  const kfQcb1 = receipt('sc1-kf-qcb1', 'pi', MUSE);
  const kfQcb2 = receipt('sc1-kf-qcb2', 'pi', MUSE);
  const kfLead = receipt('sc1-kf-lead', 'codex', 'gpt-6.3-astra');

  const kfRec1 = JSON.parse(
    ctxKf.recordVisionCli('S06', 1, kfFailVision, {
      model: MUSE,
      route: 'video-qc-b',
      digestsFile: ctxKf.writeDigests({ make: kfMake, qc_b: kfQcb1 }),
    }).stdout,
  ).record;
  const kfOrigPath = join(ctxKf.e.filmDir, 'qc', 'S06', 'v1', kfRec1.file);
  const kfOrigRaw = readFileSync(kfOrigPath, 'utf8');
  const kfOrigSha = sha256File(kfOrigPath);

  assert.equal(
    ctxKf.recordVisionCli('S06', 1, perfectVision(kfKey), {
      model: MUSE,
      route: 'video-qc-b',
      digestsFile: ctxKf.writeDigests({ make: kfMake, qc_b: kfQcb2 }),
    }).status,
    0,
  );

  const kfHr = ctxKf.writeFilmJsonFile('qc/S06/v1/sc1-hand-record.json', {
    schema: 1, shot: 'S06', attempt: 1, pack_id: kfKey.pack_id,
    session_id: 'sc1-kf-hand-observer', verdict: 'pass',
    items: [{ id: kfInputId, pass: true }],
  });
  const kfCorrQuestions = [
    { id: kfShotQid, reason: '该契约题仅因把小指误认成拇指判不过，其余契约要素均满足' },
    ...(kfHandsQid ? [{ id: kfHandsQid, reason: '仅涉及同一条手部误认' }] : []),
  ];
  const kfHc = ctxKf.writeFilmJsonFile('qc/S06/v1/sc1-hand-correction.json', {
    schema: 1, shot: 'S06', attempt: 1, pack_id: kfKey.pack_id,
    vision_sha256: kfOrigSha,
    items: [{ id: kfInputId, reason: '放大原图核对五指完整，靠镜头一根是小指而非拇指' }],
    questions: kfCorrQuestions,
    hand_record_file: kfHr.rel, hand_record_sha256: kfHr.sha256,
  });
  const kfArb = ctxKf.writeArbiter('S06', 1, {
    schema: 1, shot: 'S06', attempt: 1, pack_id: kfKey.pack_id, verdict: 'pass', reason: '静帧同型号双卷经手部更正通过',
  });

  const kfRep = ctxKf.runOk(
    'qc', 'report', '--shot', 'S06', '--attempt', '1',
    '--digests', ctxKf.writeDigests({ make: kfMake, qc_b: [kfQcb1, kfQcb2], lead: kfLead }),
    '--arbiter', kfArb.rel, '--arbiter-sha256', kfArb.sha256,
    '--hand-correction', kfHc.rel, '--hand-correction-sha256', kfHc.sha256,
    '--hand-record', kfHr.rel, '--hand-record-sha256', kfHr.sha256,
  );
  assert.equal(kfRep.result, 'pass', JSON.stringify(kfRep));
  assert.equal(kfRep.pass_mode, 'same_model_arbiter+hand_correction');
  assert.deepEqual(kfRep.defects, []);
  assert.ok(kfRep.original_defects.some((d) => d.type === 'hands_count' && d.item === kfInputId));
  assert.ok(kfRep.original_defects.some((d) => d.type === 'shot_contract' && d.question === kfShotQid));
  assert.equal(kfRep.hand_corrections.length, 1);
  assert.ok(kfRep.hand_corrections[0].corrected_questions.some((q) => q.id === kfShotQid));
  assert.equal(kfRep.vision.find((v) => v.file === kfRec1.file).original_verdict, 'fail');
  assert.equal(kfRep.vision.find((v) => v.file === kfRec1.file).hand_corrected, true);
  assert.equal(readFileSync(kfOrigPath, 'utf8'), kfOrigRaw, '静帧原卷必须一个字不改');

  // 2. 视频用例（S07，单路 video-qc + 手部更正 + shot_contract 连带答不过）
  const ctxVid = makeSandbox();
  t.after(ctxVid.cleanup);
  ctxVid.writeTrust(TRUST_MUSE);
  ctxVid.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: [], hand_correction_shots: ['S07'] });

  const vidRel = 'shots/S07/clips/S07_sc1.mp4';
  mkdirSync(join(ctxVid.e.filmDir, 'shots', 'S07', 'clips'), { recursive: true });
  writeFileSync(join(ctxVid.e.filmDir, vidRel), Buffer.from('synthetic-video-sc1'));
  const vidSha = sha256File(join(ctxVid.e.filmDir, vidRel));
  const vidPackId = 'S07-v1-sc1-vid';
  const vidKey = {
    schema: 1, type: 'qc', pack_id: vidPackId, film: 'synth-film', shot: 'S07', attempt: 1,
    kind: 'video', stage: 'final', required_routes: ['video-qc'], pack_dir: 'qc/S07/v1/pack',
    contract_sha256: 'd'.repeat(64),
    inputs: [{ file: vidRel, sha256: vidSha }],
    canary: { item_id: 'F03', defect: 'hands_count', suite: 'hands' },
    items: [
      { id: 'F01', code: '1111', source: 'input', frame: 8, files: ['F01-0.png'] },
      { id: 'F02', code: '2222', source: 'input', frame: 16, files: ['F02-0.png'] },
      { id: 'F03', code: '3333', source: 'canary', canary: { defect: 'hands_count', suite: 'hands' }, files: ['F03-0.png'] },
    ],
    question_ids: ['Q01', 'Q02'],
    question_sources: { Q01: 'hands.count', Q02: 'shot.S07.must.1' },
    answer_items: true,
  };
  const vidKeyDir = join(ctxVid.e.libDir, 'data', 'qc-keys', 'synth-film', 'S07', 'v1');
  mkdirSync(vidKeyDir, { recursive: true });
  writeFileSync(join(vidKeyDir, 'key.json'), JSON.stringify(vidKey, null, 2));
  ctxVid.writeProgram('S07', 1, { kind: 'video', pass: true, auto_pass: true, defects: [] });

  const vidFail = {
    schema: 1, pack_id: vidPackId,
    items: [
      { id: 'F01', code: '1111', hands: [], defects: [{ type: 'hands_count', where: 'F01-0', note: '误判缺指' }], pass: false },
      { id: 'F02', code: '2222', hands: [], defects: [], pass: true },
      { id: 'F03', code: '3333', hands: [], defects: [{ type: 'hands_count', where: 'F03-0', note: '对照格缺指' }], pass: false },
    ],
    answers: [
      { id: 'Q01', pass: false, items: ['F01', 'F03'], note: 'F01 手指异常' },
      { id: 'Q02', pass: false, items: ['F01'], note: '仅因 F01 手部误认判契约不满足' },
    ],
  };
  const vidDigests = {
    make: receipt('sc1-v-make', 'acp', 'gemini-4-neon'),
    qc: receipt('sc1-v-qc', 'pi', MUSE),
    lead: receipt('sc1-v-lead', 'codex', 'gpt-6.3-astra'),
  };
  const vidRec = JSON.parse(
    ctxVid.recordVisionCli('S07', 1, vidFail, {
      model: MUSE, route: 'video-qc', digestsFile: ctxVid.writeDigests(vidDigests),
    }).stdout,
  ).record;
  const vidOrigPath = join(ctxVid.e.filmDir, 'qc', 'S07', 'v1', vidRec.file);
  const vidOrigRaw = readFileSync(vidOrigPath, 'utf8');
  const vidOrigSha = sha256File(vidOrigPath);

  const vidHr = ctxVid.writeFilmJsonFile('qc/S07/v1/sc1-vid-hand-record.json', {
    schema: 1, shot: 'S07', attempt: 1, pack_id: vidPackId,
    session_id: 'sc1-vid-hand-observer', verdict: 'pass',
    items: [{ id: 'F01', pass: true }],
  });
  const vidHc = ctxVid.writeFilmJsonFile('qc/S07/v1/sc1-vid-hand-correction.json', {
    schema: 1, shot: 'S07', attempt: 1, pack_id: vidPackId,
    vision_sha256: vidOrigSha,
    items: [{ id: 'F01', reason: '逐帧核查第 8 帧五指齐全' }],
    questions: [
      { id: 'Q01', reason: '仅涉及 F01 手部误判' },
      { id: 'Q02', reason: '契约题仅因 F01 手部误判答不过' },
    ],
    hand_record_file: vidHr.rel, hand_record_sha256: vidHr.sha256,
  });

  const vidRep = ctxVid.runOk(
    'qc', 'report', '--shot', 'S07', '--attempt', '1',
    '--digests', ctxVid.writeDigests(vidDigests),
    '--hand-correction', vidHc.rel, '--hand-correction-sha256', vidHc.sha256,
    '--hand-record', vidHr.rel, '--hand-record-sha256', vidHr.sha256,
  );
  assert.equal(vidRep.result, 'pass', JSON.stringify(vidRep));
  assert.equal(vidRep.kind, 'video');
  assert.equal(vidRep.pass_mode, 'hand_correction');
  assert.deepEqual(vidRep.defects, []);
  assert.ok(vidRep.original_defects.some((d) => d.type === 'hands_count' && d.item === 'F01'));
  assert.ok(vidRep.original_defects.some((d) => d.type === 'shot_contract' && d.question === 'Q02'));
  assert.equal(vidRep.vision.find((v) => v.file === vidRec.file).original_verdict, 'fail');
  assert.equal(vidRep.vision.find((v) => v.file === vidRec.file).hand_corrected, true);
  assert.equal(readFileSync(vidOrigPath, 'utf8'), vidOrigRaw, '视频原卷必须一个字不改');
});

function correctionFixture(t) {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);
  ctx.writeTrust(TRUST_MUSE);
  ctx.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: [], hand_correction_shots: ['S07'] });

  const vidRel = 'shots/S07/clips/S07_sc2.mp4';
  mkdirSync(join(ctx.e.filmDir, 'shots', 'S07', 'clips'), { recursive: true });
  writeFileSync(join(ctx.e.filmDir, vidRel), Buffer.from('synthetic-video-sc2'));
  const vidSha = sha256File(join(ctx.e.filmDir, vidRel));

  const digests = {
    make: receipt('sc2-make', 'acp', 'gemini-4-neon'),
    qc: receipt('sc2-qc', 'pi', MUSE),
    lead: receipt('sc2-lead', 'codex', 'gpt-6.3-astra'),
  };
  const digestsFile = ctx.writeDigests(digests);

  function runCase(attempt, { items, answers, corrItems, corrQuestions, hrItems, kind = 'video', rule, tamper = false, inProcess = false, modern = false }) {
    const packId = `S07-v${attempt}-sc2`;
    const key = {
      schema: 1, type: 'qc', pack_id: packId, film: 'synth-film', shot: 'S07', attempt,
      kind, stage: 'final', required_routes: ['video-qc'], pack_dir: `qc/S07/v${attempt}/pack`,
      contract_sha256: 'e'.repeat(64),
      inputs: [{ file: vidRel, sha256: vidSha }],
      canary: { item_id: 'F03', defect: 'hands_count', suite: 'hands' },
      items: [
        { id: 'F01', code: '1111', source: 'input', frame: 8, files: ['F01-0.png'] },
        { id: 'F02', code: '2222', source: 'input', frame: 16, files: ['F02-0.png'] },
        { id: 'F03', code: '3333', source: 'canary', canary: { defect: 'hands_count', suite: 'hands' }, files: ['F03-0.png'] },
      ],
      question_ids: ['Q_HAND', 'Q_SHOT', 'Q_STYLE', 'Q_FACE', 'Q_PROPS'],
      question_sources: {
        Q_HAND: 'hands.count',
        Q_SHOT: 'shot.S07.must.1',
        Q_STYLE: 'style.flat_cel',
        Q_FACE: 'face.closeup',
        Q_PROPS: 'props.continuity',
      },
      answer_items: true,
    };
    if (rule) {
      key.question_ids.push('Q_RULE');
      key.question_sources.Q_RULE = 'film.iron_rule.1';
      key.questions_sha256 = ctx.writeFilmJsonFile(key.pack_dir + '/questions.json', {
        pack_id: packId, questions: [{ id: 'Q_RULE', source: key.question_sources.Q_RULE, question: rule }],
      }).sha256;
      if (tamper) key.questions_sha256 = '0'.repeat(64);
    }
    const keyDir = join(ctx.e.libDir, 'data', 'qc-keys', 'synth-film', 'S07', `v${attempt}`);
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(join(keyDir, 'key.json'), JSON.stringify(key, null, 2));
    ctx.writeProgram('S07', attempt, { kind, pass: true, auto_pass: true, defects: [] });

    const defaultAnswers = key.question_ids.map((id) => ({ id, pass: true, items: [], note: '' }));
    for (const ov of answers) {
      const target = defaultAnswers.find((a) => a.id === ov.id);
      Object.assign(target, ov);
    }
    const vision = {
      schema: 1,
      pack_id: packId,
      items: [
        ...items,
        { id: 'F03', code: '3333', hands: [], defects: [{ type: 'hands_count', where: 'F03-0', note: '对照格' }], pass: false },
      ],
      answers: defaultAnswers,
    };
    if (modern) signProduction(ctx);
    const route = modern ? 'video-qc-b' : 'video-qc';
    const rec = JSON.parse(
      ctx.recordVisionCli('S07', attempt, vision, { model: MUSE, route, digestsFile }).stdout,
    ).record;
    const visionSha = sha256File(join(ctx.e.filmDir, 'qc', 'S07', `v${attempt}`, rec.file));
    const hr = ctx.writeFilmJsonFile(`qc/S07/v${attempt}/hr.json`, {
      schema: 1, shot: 'S07', attempt, pack_id: packId,
      session_id: `sc2-hand-${attempt}`, verdict: 'pass',
      items: hrItems,
    });
    const hc = ctx.writeFilmJsonFile(`qc/S07/v${attempt}/hc.json`, {
      schema: 1, shot: 'S07', attempt, pack_id: packId,
      vision_sha256: visionSha,
      items: corrItems,
      questions: corrQuestions,
      hand_record_file: hr.rel, hand_record_sha256: hr.sha256,
    });
    if (inProcess) {
      const { synthesizeReport } = createRequire(import.meta.url)(join(ctx.signing.sandboxRoot, 'scripts/lib/qc-vision.mjs'));
      return synthesizeReport({
        filmDir: ctx.e.filmDir, shotId: 'S07', attempt, env: ctx.signing.envVerify,
        libDir: ctx.e.libDir, key, digests,
        handCorrection: {
          correctionFile: hc.rel, correctionSha256: hc.sha256,
          handRecordFile: hr.rel, handRecordSha256: hr.sha256,
        },
      }).report;
    }
    return ctx.runOk(
      'qc', 'report', '--shot', 'S07', '--attempt', String(attempt),
      '--digests', digestsFile,
      '--hand-correction', hc.rel, '--hand-correction-sha256', hc.sha256,
      '--hand-record', hr.rel, '--hand-record-sha256', hr.sha256,
    );
  }

  const f1Hand = { id: 'F01', code: '1111', hands: [], defects: [{ type: 'hands_count', where: 'F01-0', note: '手误判' }], pass: false };
  const f2Clean = { id: 'F02', code: '2222', hands: [], defects: [], pass: true };
  return { runCase, f1Hand, f2Clean };
}

test('#556 SC1/SC2：左右与远近误判的独立记录及原题核对', (t) => {
  const { runCase, f1Hand, f2Clean } = correctionFixture(t);
  const mark = { misread: 'left_right', reason: '右手接右臂，左右看反' };
  const prop = { type: 'props_continuity', where: 'F01-0', note: '手臂左右' };
  const base = {
    rule: '道具连续',
    items: [{ ...f1Hand, defects: [...f1Hand.defects, prop] }, f2Clean],
    answers: ['Q_HAND', 'Q_SHOT', 'Q_PROPS', 'Q_RULE'].map(id => ({ id, pass: false, items: ['F01'], note: '手臂左右' })),
    corrItems: [{ id: 'F01', ...mark }],
    corrQuestions: ['Q_HAND', 'Q_SHOT', 'Q_PROPS', 'Q_RULE'].map(id => ({ id, ...mark })),
    hrItems: [{ id: 'F01', pass: true, arm: 'right', hand: 'right' }],
  };
  let n = 0;
  const run = changes => runCase(++n, { ...base, ...changes });
  const only = (...defects) => [{ ...f1Hand, defects }, f2Clean];
  assert.equal(run({ inProcess: true }).result, 'pass', '进程内重算使用本次传入的题包');
  for (const kind of ['keyframe', 'video']) {
    for (const items of [base.items, only(prop), only({ ...prop, type: 'spatial' })]) {
      const report = run({ kind, items });
      assert.equal(report.result, 'pass', JSON.stringify(report.hand_correction_errors));
      const [entry] = report.hand_corrections;
      assert.equal(entry.original_verdict, 'fail');
      assert.equal(entry.corrected_items[0].misread, mark.misread);
      assert.deepEqual(entry.corrected_questions, base.corrQuestions);
    }
  }
  assert.equal(run({ corrItems: [{ id: 'F01', reason: '远近看反', misread: 'near_far' }] }).result, 'pass');
  for (const changes of [
    { rule: '画风一致' },
    { tamper: true },
    { corrItems: [{ id: 'F01', reason: '颜色错误' }] },
    { corrItems: [{ id: 'F01', ...mark, misread: 'other' }] },
    { corrQuestions: base.corrQuestions.map(q => q.id === 'Q_RULE' ? { ...q, misread: undefined } : q) },
    { hrItems: [{ id: 'F02', pass: true }] },
    { hrItems: [{ id: 'F01', pass: true, hand: 'right' }] },
    { hrItems: [{ id: 'F01', pass: true, arm: 'right' }] },
    { answers: [{ ...base.answers[2], items: ['F02'] }] },
    ...['style_drift', 'character_drift', 'motion_distortion'].map(type => ({ items: only(prop, { ...prop, type }) })),
  ]) assert.equal(run(changes).result, 'fail', JSON.stringify(changes));
  const modernReport = run({ modern: true });
  assert.equal(modernReport.result, 'fail');
  assert.equal(modernReport.hand_corrections, undefined);
  assert.ok(modernReport.defects.some(d => d.question === 'Q_RULE'));
});

test('#534 SC2：契约题涉及非手部条目、条目含其他缺陷、契约题漏写、画风/脸/道具题答不过、无条目报手部缺陷均拒收', (t) => {
  const { runCase, f1Hand, f2Clean } = correctionFixture(t);
  // 1. 契约题涉及的条目（F02）没报手部缺陷 → 拒收
  const r1 = runCase(1, {
    items: [f1Hand, f2Clean],
    answers: [{ id: 'Q_SHOT', pass: false, items: ['F01', 'F02'], note: 'F02 也答不过' }],
    corrItems: [{ id: 'F01', reason: '手部正常' }, { id: 'F02', reason: '试图连带更正' }],
    corrQuestions: [{ id: 'Q_SHOT', reason: '试图更正契约题' }],
    hrItems: [{ id: 'F01', pass: true }, { id: 'F02', pass: true }],
  });
  assert.equal(r1.result, 'fail', '契约题涉及未报手部缺陷的条目必须拒收');

  // 2. 条目还报了别的缺陷（style_drift）→ 拒收
  const r2 = runCase(2, {
    items: [
      { id: 'F01', code: '1111', hands: [], defects: [{ type: 'hands_count', where: 'F01-0', note: '手' }, { type: 'style_drift', where: 'F01-0', note: '画风偏' }], pass: false },
      f2Clean,
    ],
    answers: [{ id: 'Q_SHOT', pass: false, items: ['F01'], note: '契约不过' }],
    corrItems: [{ id: 'F01', reason: '只更正手' }],
    corrQuestions: [{ id: 'Q_SHOT', reason: '试图更正契约题' }],
    hrItems: [{ id: 'F01', pass: true }],
  });
  assert.equal(r2.result, 'fail', '条目还报了非手部缺陷必须拒收');

  // 3. 契约题漏写进裁定 → 拒收
  const r3 = runCase(3, {
    items: [f1Hand, f2Clean],
    answers: [{ id: 'Q_SHOT', pass: false, items: ['F01'], note: '契约不过' }],
    corrItems: [{ id: 'F01', reason: '手部正常' }],
    corrQuestions: [],
    hrItems: [{ id: 'F01', pass: true }],
  });
  assert.equal(r3.result, 'fail', '契约题漏写进更正裁定必须拒收');

  // 4a/4b/4c. 画风、脸、道具类题答不过 → 每种都拒收
  for (const [idx, qid, label] of [[4, 'Q_STYLE', '画风题'], [5, 'Q_FACE', '脸部题'], [6, 'Q_PROPS', '道具题']]) {
    const r = runCase(idx, {
      items: [f1Hand, f2Clean],
      answers: [{ id: qid, pass: false, items: ['F01'], note: `${label}不过` }],
      corrItems: [{ id: 'F01', reason: '手部正常' }],
      corrQuestions: [{ id: qid, reason: `试图更正${label}` }],
      hrItems: [{ id: 'F01', pass: true }],
    });
    assert.equal(r.result, 'fail', `${label}（${qid}）答不过绝不能随手部更正通过`);
  }

  // 5. 没有任何条目报手部缺陷（只有契约题答不过）→ 拒收
  const r7 = runCase(7, {
    items: [{ id: 'F01', code: '1111', hands: [], defects: [], pass: true }, f2Clean],
    answers: [{ id: 'Q_SHOT', pass: false, items: ['F01'], note: '只有契约题不过' }],
    corrItems: [{ id: 'F01', reason: '手部正常' }],
    corrQuestions: [{ id: 'Q_SHOT', reason: '试图在无条目手部缺陷时更正契约题' }],
    hrItems: [{ id: 'F01', pass: true }],
  });
  assert.equal(r7.result, 'fail', '无任何条目报手部缺陷、只有契约题答不过必须拒收');

  // 5b. 没有任何条目报手部缺陷（有手部题 + 契约题答不过，但条目本身无 hands_count）→ 同样拒收
  const r8 = runCase(8, {
    items: [{ id: 'F01', code: '1111', hands: [], defects: [], pass: true }, f2Clean],
    answers: [
      { id: 'Q_HAND', pass: false, items: ['F01'], note: '手部题不过' },
      { id: 'Q_SHOT', pass: false, items: ['F01'], note: '契约题不过' },
    ],
    corrItems: [{ id: 'F01', reason: '手部正常' }],
    corrQuestions: [
      { id: 'Q_HAND', reason: '手部正常' },
      { id: 'Q_SHOT', reason: '试图无条目手部缺陷时连带更正契约题' },
    ],
    hrItems: [{ id: 'F01', pass: true }],
  });
  assert.equal(r8.result, 'fail', '无任何条目报 hands_count 时不得连带更正 shot_contract');

  // 6. 条目本身直接报 shot_contract（非题目）→ 拒收
  const r9 = runCase(9, {
    items: [
      { id: 'F01', code: '1111', hands: [], defects: [{ type: 'shot_contract', where: 'F01-0', note: '条目契约缺陷' }], pass: false },
      f2Clean,
    ],
    answers: [],
    corrItems: [{ id: 'F01', reason: '试图把条目 shot_contract 当手部更正' }],
    corrQuestions: [],
    hrItems: [{ id: 'F01', pass: true }],
  });
  assert.equal(r9.result, 'fail', '条目报 shot_contract 绝不能被手部更正');
});

test('#534 SC3：程序检查仅报 event 且已校准时手部更正成立但结论为 needs_human；spike/cut/未校准/缺失/无缺陷 fail 均拒收', (t) => {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);
  ctx.writeTrust(TRUST_MUSE);
  ctx.writePolicy({ schema: 1, dual_qc_shots: [], same_model_arbiter_shots: [], hand_correction_shots: ['S07'] });

  const vidRel = 'shots/S07/clips/S07_sc3.mp4';
  mkdirSync(join(ctx.e.filmDir, 'shots', 'S07', 'clips'), { recursive: true });
  writeFileSync(join(ctx.e.filmDir, vidRel), Buffer.from('synthetic-video-sc3'));
  const vidSha = sha256File(join(ctx.e.filmDir, vidRel));
  const packId = 'S07-v1-sc3-event';
  const key = {
    schema: 1, type: 'qc', pack_id: packId, film: 'synth-film', shot: 'S07', attempt: 1,
    kind: 'video', stage: 'final', required_routes: ['video-qc'], pack_dir: 'qc/S07/v1/pack',
    contract_sha256: 'f'.repeat(64),
    inputs: [{ file: vidRel, sha256: vidSha }],
    canary: { item_id: 'F02', defect: 'hands_count', suite: 'hands' },
    items: [
      { id: 'F01', code: '1234', source: 'input', frame: 20, files: ['F01-0.png'] },
      { id: 'F02', code: '5678', source: 'canary', canary: { defect: 'hands_count', suite: 'hands' }, files: ['F02-0.png'] },
    ],
    question_ids: ['Q01'],
    question_sources: { Q01: 'hands.count' },
    answer_items: true,
  };
  const keyDir = join(ctx.e.libDir, 'data', 'qc-keys', 'synth-film', 'S07', 'v1');
  mkdirSync(keyDir, { recursive: true });
  writeFileSync(join(keyDir, 'key.json'), JSON.stringify(key, null, 2));

  const eventOnlyProgram = {
    kind: 'video',
    calibration: 'calibrated',
    uncalibrated: false,
    uncalibrated_items: [],
    pass: false,
    auto_pass: false,
    checks: {
      spec: { pass: true, auto_pass: true, calibration: 'calibrated', uncalibrated: false },
      spike: { pass: true, auto_pass: true, calibration: 'calibrated', uncalibrated: false },
      cut: { pass: true, auto_pass: true, calibration: 'calibrated', uncalibrated: false },
      event: { pass: false, auto_pass: false, calibration: 'calibrated', uncalibrated: false, count: 1, findings: [{ type: 'event', frames: [20, 26], peak_frac: 0.01 }] },
    },
    defects: [{ type: 'event', frames: [20, 26], peak_frac: 0.01 }],
    suspicious_frames: [20, 21, 22, 23, 24, 25, 26],
    vision_questions: [],
  };
  ctx.writeProgram('S07', 1, eventOnlyProgram);

  const vision = {
    schema: 1, pack_id: packId,
    items: [
      { id: 'F01', code: '1234', hands: [], defects: [{ type: 'hands_count', where: 'F01-0', note: '误认缺指' }], pass: false },
      { id: 'F02', code: '5678', hands: [], defects: [{ type: 'hands_count', where: 'F02-0', note: '对照格' }], pass: false },
    ],
    answers: [{ id: 'Q01', pass: false, items: ['F01'], note: 'F01 误认缺指' }],
  };
  const digests = {
    make: receipt('sc3-make', 'acp', 'gemini-4-neon'),
    qc: receipt('sc3-qc', 'pi', MUSE),
    lead: receipt('sc3-lead', 'codex', 'gpt-6.3-astra'),
  };
  const digestsFile = ctx.writeDigests(digests);
  const rec = JSON.parse(
    ctx.recordVisionCli('S07', 1, vision, { model: MUSE, route: 'video-qc', digestsFile }).stdout,
  ).record;
  const visionSha = sha256File(join(ctx.e.filmDir, 'qc', 'S07', 'v1', rec.file));
  const hr = ctx.writeFilmJsonFile('qc/S07/v1/sc3-hr.json', {
    schema: 1, shot: 'S07', attempt: 1, pack_id: packId,
    session_id: 'sc3-hand-observer', verdict: 'pass',
    items: [{ id: 'F01', pass: true }],
  });
  const hc = ctx.writeFilmJsonFile('qc/S07/v1/sc3-hc.json', {
    schema: 1, shot: 'S07', attempt: 1, pack_id: packId,
    vision_sha256: visionSha,
    items: [{ id: 'F01', reason: '逐帧核查五指完整' }],
    questions: [{ id: 'Q01', reason: '仅涉及 F01 手部误认' }],
    hand_record_file: hr.rel, hand_record_sha256: hr.sha256,
  });

  const runRep = () =>
    ctx.runOk(
      'qc', 'report', '--shot', 'S07', '--attempt', '1',
      '--digests', digestsFile,
      '--hand-correction', hc.rel, '--hand-correction-sha256', hc.sha256,
      '--hand-record', hr.rel, '--hand-record-sha256', hr.sha256,
    );

  // 1. 仅 event 且已校准 → 手部更正成立，整份报告结论为 needs_human，原因只剩程序检查（绝不能为 pass）
  const evRep = runRep();
  assert.equal(evRep.result, 'needs_human', JSON.stringify(evRep));
  assert.deepEqual(evRep.needs_human, ['program'], '原因应只剩程序检查');
  assert.deepEqual(evRep.defects, []);
  assert.equal(evRep.pass_mode, undefined);
  assert.equal(evRep.hand_corrections.length, 1);
  assert.ok(evRep.original_defects.some((d) => d.type === 'hands_count' && d.item === 'F01'));
  assert.equal(evRep.vision.find((v) => v.file === rec.file).original_verdict, 'fail');
  assert.equal(evRep.vision.find((v) => v.file === rec.file).hand_corrected, true);

  // 2. 换成 spike → 拒收
  ctx.writeProgram('S07', 1, { ...eventOnlyProgram, defects: [{ type: 'spike', frame: 20 }] });
  const spikeRep = runRep();
  assert.equal(spikeRep.result, 'fail', '程序检查报 spike 必须拒收手部更正');
  assert.equal(spikeRep.hand_corrections, undefined);

  // 3. 换成 cut → 拒收
  ctx.writeProgram('S07', 1, { ...eventOnlyProgram, defects: [{ type: 'cut', frame: 20 }] });
  const cutRep = runRep();
  assert.equal(cutRep.result, 'fail', '程序检查报 cut 必须拒收手部更正');
  assert.equal(cutRep.hand_corrections, undefined);

  // 4. event 混 spike → 拒收
  ctx.writeProgram('S07', 1, { ...eventOnlyProgram, defects: [{ type: 'event', frames: [20, 26] }, { type: 'spike', frame: 30 }] });
  const mixedRep = runRep();
  assert.equal(mixedRep.result, 'fail', '程序检查含 event 以外缺陷必须拒收手部更正');
  assert.equal(mixedRep.hand_corrections, undefined);

  // 5. 未校准（顶层 uncalibrated、uncalibrated_items、checks 子项未校准）→ 拒收
  for (const patch of [
    { uncalibrated: true, calibration: 'uncalibrated' },
    { uncalibrated_items: ['event'] },
    { checks: { ...eventOnlyProgram.checks, event: { ...eventOnlyProgram.checks.event, uncalibrated: true, calibration: 'uncalibrated' } } },
  ]) {
    ctx.writeProgram('S07', 1, { ...eventOnlyProgram, ...patch });
    const uncalRep = runRep();
    assert.equal(uncalRep.result, 'fail', `程序检查未校准必须拒收手部更正：${JSON.stringify(patch)}`);
    assert.equal(uncalRep.hand_corrections, undefined);
  }

  // 6. pass 为 false 却没有列出任何缺陷 → 拒收
  ctx.writeProgram('S07', 1, { ...eventOnlyProgram, pass: false, auto_pass: false, defects: [] });
  const emptyFailRep = runRep();
  assert.equal(emptyFailRep.result, 'fail', 'pass 为 false 且无缺陷列表必须拒收手部更正');
  assert.equal(emptyFailRep.hand_corrections, undefined);

  // 7. event 却标 auto_pass: true（异常状态，防止借此变 pass）→ 拒收
  ctx.writeProgram('S07', 1, { ...eventOnlyProgram, auto_pass: true });
  const bogusAutoPassRep = runRep();
  assert.equal(bogusAutoPassRep.result, 'fail', '含 event 却标 auto_pass: true 绝不能得出 pass');
  assert.equal(bogusAutoPassRep.hand_corrections, undefined);

  // 8. 缺失 program.json → 拒收
  const progPath = join(ctx.e.filmDir, 'qc', 'S07', 'v1', 'program.json');
  rmSync(progPath, { force: true });
  const missingRep = runRep();
  assert.equal(missingRep.result, 'fail', '缺失 program.json 必须拒收手部更正');
  assert.equal(missingRep.hand_corrections, undefined);
});

function voidFixture(t, {target = 1, other, duplicate = false} = {}) {
  const ctx = makeSandbox();
  t.after(ctx.cleanup);
  ctx.writeTrust(TRUST_MUSE);
  ctx.writeProgram('S07');
  ctx.writePolicy({ schema: 1, dual_qc_shots: ['S07'], same_model_arbiter_shots: ['S07'], hand_correction_shots: [] });
  ctx.runOk('qc', 'pack', '--shot', 'S07', '--attempt', '1', '--kind', 'keyframe');
  const key = readJson(keyPath(ctx.e.libDir, 'synth-film', 'S07', 1));
  const make = receipt('maker', 'acp', 'gemini-4-neon');
  const lead = receipt('leader', 'codex', 'gpt-6.3-astra');
  const seats = [1, 2, 3, 4].map(i => receipt('reader-' + i, 'pi', MUSE));
  const dir = join(ctx.e.filmDir, 'qc/S07/v1');
  function add(i) {
    const v = perfectVision(key);
    if (i === target || i === other) {
      const item = v.items.find(x => x.id !== key.canary.item_id);
      item.pass = false;
      item.defects = [{ type: 'grain', where: item.id, note: '颗粒' }];
    }
    const r = ctx.recordVisionCli('S07', 1, v, { model: MUSE, route: 'video-qc-b', digestsFile: ctx.writeDigests({ make, qc_b: seats[i] }) });
    assert.equal(r.status, 0, r.stderr + r.stdout);
  }
  add(0);
  add(1);
  if (duplicate) seats[2] = seats[0];
  const evidence = ctx.writeFilmJsonFile('qc/check.json', { checked: true });
  const doc = { schema: 1, shot: 'S07', attempt: 1, pack_id: key.pack_id, session_id: seats[target].session_id,
    vision_sha256: sha256File(join(dir, `vision-${target + 1}.json`)), reason: '复核未见颗粒', lead_session_id: lead.session_id,
    evidence_file: evidence.rel, evidence_sha256: evidence.sha256 };
  const arb = ctx.writeArbiter('S07', 1, { schema: 1, shot: 'S07', attempt: 1, pack_id: key.pack_id, verdict: 'pass', reason: '复核通过' });
  const digests = { make, lead, qc_b: seats.slice(0, 3).filter((_, i) => i !== target) };
  function args(overrides = {}, withArbiter = true) {
    return ['qc', 'report', '--shot', 'S07', '--attempt', '1',
      ...(withArbiter ? ['--arbiter', arb.rel, '--arbiter-sha256', arb.sha256] : []),
      '--digests', ctx.writeDigests({ ...digests, ...overrides })];
  }
  function flags(change = {}) {
    const f = ctx.writeFilmJsonFile('qc/void.json', { ...doc, ...change });
    return ['--void-ruling', f.rel, '--void-ruling-sha256', f.sha256];
  }
  function reject(options, overrides, reason) {
    const report = join(dir, 'report.json');
    const before = sha256File(report);
    const r = ctx.run(...args(overrides), ...options);
    assert.equal(r.status, 2, r.stdout);
    const err = JSON.parse(r.stdout);
    assert.equal(err.code, 'VOID_RULING_INVALID');
    if (reason) assert.match(err.message, reason);
    assert.equal(sha256File(report), before);
  }
  return { add, flags, reject, args, ctx, doc, evidence, digests };
}

test('SC2 作废裁定缺参、指纹和登记不符时拒收，不覆盖报告', t => {
  const { add, flags, reject, doc, evidence, ctx } = voidFixture(t);
  reject(flags(), {}, /三份/);
  add(2);
  reject(flags().slice(0, 2));
  reject(flags().slice(2));
  reject([...flags().slice(0, 3), '0'.repeat(64)]);
  for (const change of [{ shot: 'S06' }, { attempt: 2 }, { pack_id: 'other' }, { session_id: 'unregistered' },
    { vision_sha256: evidence.sha256 }, { lead_session_id: 'other' }, { reason: ' ' },
    { evidence_file: 'missing' }, { evidence_sha256: doc.vision_sha256 }]) reject(flags(change));
  const broken = join(ctx.e.filmDir, 'qc/void.json');
  writeFileSync(broken, '{');
  reject(['--void-ruling', 'qc/void.json', '--void-ruling-sha256', sha256File(broken)], {}, /JSON/);
});

test('SC2 作废前已有四份有效卷，拒收超额登记', t => {
  const { add, flags, reject } = voidFixture(t);
  add(2);
  add(3);
  reject(flags(), {}, /三份/);
});

test('SC2 作废后两份来自同一会话，不能充数', t => {
  const { add, flags, reject } = voidFixture(t, { duplicate: true });
  add(2);
  reject(flags(), {}, /独立/);
});

test('SC2 作废裁定不可选通过卷', t => {
  const { add, flags, reject, digests, ctx } = voidFixture(t);
  add(2);
  const file = join(ctx.e.filmDir, 'qc/S07/v1/vision-1.json');
  const [a, c] = digests.qc_b;
  reject(flags({ session_id: a.session_id, vision_sha256: sha256File(file) }),
    { qc_b: [{ ...a, session_id: 'reader-2' }, c] }, /通过卷/);
});

test('SC2 剩余卷报缺陷也要核验回执和独立性', t => {
  const { add, flags, reject, digests } = voidFixture(t, { other: 0 });
  add(2);
  for (const session_id of ['maker', 'reader-2', 'reader-1']) {
    reject(flags({ lead_session_id: session_id }), { lead: { ...digests.lead, session_id } }, /独立/);
  }
  reject(flags(), { lead: { session_id: digests.lead.session_id } });
  reject(flags(), { lead: { ...digests.make, session_id: digests.lead.session_id } });
  reject(flags(), { qc_b: digests.qc_b.map(({ session_id }) => ({ session_id })) });
});

test('SC2 作废待主控裁定时允许重试，结论落盘后才拒收第二次作废', t => {
  const { add, flags, reject, ctx, args } = voidFixture(t);
  add(2);
  assert.equal(ctx.runOk(...args({}, false), ...flags()).result, 'needs_human');
  assert.equal(ctx.runOk(...args(), ...flags()).result, 'pass');
  reject(flags(), {}, /已作废/);
});
