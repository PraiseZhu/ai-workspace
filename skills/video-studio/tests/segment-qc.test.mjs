import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  FORBIDDEN_DISPATCH_FIELDS,
  WORKERS_FILE,
  buildFixedQcPrompt,
  sha256Text,
} from '../scripts/lib/dispatch.mjs';
import { SKILL_ROOT, runVs } from './fixtures/helpers.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';

const MAKE_LEGACY = { ok: true, session_id: 'sess-make-seg1', current_route: { harness: 'codex', model: 'gpt-6.3-astra' } };
const QC_A = { ok: true, session_id: 'sess-qc-a-1', current_route: { harness: 'acp', model: 'gemini-helium' } };
const QC_B = { ok: true, session_id: 'sess-qc-b-1', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };

function writeProgram(e, shot, attempt, extra = {}) {
  const dir = join(e.filmDir, 'qc', shot, `v${attempt}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'program.json'),
    JSON.stringify({
      schema: 1,
      shot,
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

function writeTrust(e, suites) {
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  writeFileSync(join(e.libDir, 'data', 'trust.json'), JSON.stringify({ schema: 1, suites }));
}

function defaultTrustedSuites() {
  const visionTrusted = {
    kind: 'vision',
    status: 'trusted',
    by_route: {
      'video-qc': { status: 'trusted', model_readback: 'gemini-helium' },
      'video-qc-b': { status: 'trusted', model_readback: 'meta/muse-ember-1.1' },
    },
  };
  return {
    grain: { kind: 'program', status: 'trusted' },
    hands: visionTrusted,
    'likeness-synth-series': visionTrusted,
  };
}

function writeJsonFile(dir, name, obj) {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
  return p;
}

function collectDeepKeys(obj, out = new Set()) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectDeepKeys(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    out.add(k);
    collectDeepKeys(v, out);
  }
  return out;
}

function packShot(e, { shot = 'S06', attempt = 1, stage = 'candidate' } = {}) {
  const res = (e.runVs ?? runVs)(
    ['qc', 'pack', '--film', e.filmDir, '--shot', shot, '--attempt', String(attempt), '--kind', 'keyframe', '--stage', stage, '--json'],
    e.env,
  );
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const packOut = JSON.parse(res.stdout);
  const key = readJson(keyPath(e.libDir, 'synth-film', shot, attempt));
  return { packOut, key };
}

function dispatchQcTemplate(e, { role = 'qc', shot = 'S06', attempt = 1, makeDigest = MAKE_LEGACY, extra = [] } = {}) {
  const digestsPath = writeJsonFile(e.root, `digests-tpl-${role}-${shot}-${attempt}-${Math.random().toString(16).slice(2)}.json`, {
    make: makeDigest,
  });
  const res = (e.runVs ?? runVs)(
    ['dispatch', role, '--film', e.filmDir, '--shot', shot, '--attempt', String(attempt), '--digests', digestsPath, '--json', ...extra],
    e.env,
  );
  return { res, out: res.stdout ? JSON.parse(res.stdout) : null };
}

function registerQcWorker(e, {
  role = 'qc',
  route = role === 'qc-b' ? 'video-qc-b' : 'video-qc',
  shot = 'S06',
  attempt = 1,
  makeDigest = MAKE_LEGACY,
  verifierDigest = role === 'qc-b' ? QC_B : QC_A,
  prompt,
  promptSha256,
  dispatcher = makeDigest.session_id,
  receiptFields = {},
} = {}) {
  const receiptObj = {
    ...receiptFields,
    managed_by: 'model-group',
    model_group: route,
    session_id: verifierDigest.session_id,
    worker_id: `w-${verifierDigest.session_id}`,
  };
  const receiptPath = writeJsonFile(e.root, `receipt-${role}-${Math.random().toString(16).slice(2)}.json`, receiptObj);
  const digestsObj = role === 'qc-b'
    ? { make: makeDigest, qc_b: verifierDigest }
    : { make: makeDigest, qc: verifierDigest };
  const digestsPath = writeJsonFile(e.root, `digests-rec-${role}-${Math.random().toString(16).slice(2)}.json`, digestsObj);
  const args = [
    'dispatch', 'record',
    '--film', e.filmDir,
    '--role', role,
    '--receipt', receiptPath,
    '--dispatcher', dispatcher,
    '--shot', shot,
    '--attempt', String(attempt),
    '--digests', digestsPath,
    '--json',
  ];
  if (prompt !== undefined) args.push('--prompt', prompt);
  if (promptSha256 !== undefined) args.push('--prompt-sha256', promptSha256);
  const res = (e.runVs ?? runVs)(args, e.env);
  return { res, out: res.stdout ? JSON.parse(res.stdout) : null, digestsPath };
}

function recordSelfQc(e, {
  shot = 'S06',
  attempt = 1,
  vision,
  visionFilePath = null,
  route = 'video-qc',
  verifierModel = route === 'video-qc-b' ? 'meta/muse-ember-1.1' : 'gemini-helium',
  makeDigest = MAKE_LEGACY,
  verifierDigest = route === 'video-qc-b' ? QC_B : QC_A,
  selfQc = true,
  extra = [],
} = {}) {
  let visionPath = visionFilePath;
  if (!visionPath) {
    visionPath = writeJsonFile(e.root, `vision-${shot}-v${attempt}-${route}-${Math.random().toString(16).slice(2)}.json`, vision);
  } else if (vision !== undefined) {
    mkdirSync(dirname(visionPath), { recursive: true });
    writeFileSync(visionPath, JSON.stringify(vision, null, 2), 'utf8');
  }
  const digestsObj = route === 'video-qc-b'
    ? { make: makeDigest, qc_b: verifierDigest }
    : { make: makeDigest, qc: verifierDigest };
  const digestsPath = writeJsonFile(e.root, `digests-qc-${route}-${Math.random().toString(16).slice(2)}.json`, digestsObj);
  const args = [
    'qc', 'record',
    '--film', e.filmDir,
    '--shot', shot,
    '--attempt', String(attempt),
    '--vision', visionPath,
    '--verifier-model', verifierModel,
    '--route', route,
    '--digests', digestsPath,
    ...(selfQc ? ['--self-qc'] : []),
    '--json',
    ...extra,
  ];
  const res = (e.runVs ?? runVs)(args, e.env);
  return { res, out: res.stdout ? JSON.parse(res.stdout) : null, digestsPath };
}

test('SC1 制作会话按固定模板派不同模型、不同运行框架的验片员，有效答卷直接合成 pass，全程无需主控登记', (t) => {
  const e = setupVisionEnv('vs-seg-qc-sc1-', [1, 2]);
  t.after(() => e.cleanup());
  writeProgram(e, 'S06', 1);
  writeProgram(e, 'S06', 2);
  writeTrust(e, defaultTrustedSuites());

  // 1) 单路（candidate）：仅制作会话 + 1 位不同模型不同运行框架的验片员 → 直接 pass，无主控参与
  const { key } = packShot(e, { shot: 'S06', attempt: 1, stage: 'candidate' });
  const tplRes = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 });
  assert.equal(tplRes.res.status, 0, tplRes.res.stderr || tplRes.res.stdout);
  const tpl = tplRes.out;
  assert.equal(tpl.dispatcher_role, 'make');
  assert.equal(tpl.dispatcher, '本段制作会话');
  assert.equal(tpl.dispatcher_session, MAKE_LEGACY.session_id);
  assert.equal(tpl.fixed_prompt, true);
  assert.equal(tpl.pack_path, 'qc/S06/v1/pack');
  assert.equal(tpl.vision_path, 'qc/S06/v1/pack/out/vision-video-qc.json');
  assert.equal(tpl.pack_id, key.pack_id);
  assert.equal(tpl.prompt, tpl.create_worker.initial_task);
  assert.equal(tpl.prompt_sha256, sha256Text(tpl.prompt));
  assert.match(tpl.prompt, /qc\/S06\/v1\/pack/);
  assert.match(tpl.prompt, /qc\/S06\/v1\/pack\/out\/vision-video-qc\.json/);
  assert.match(tpl.prompt, /派单方：本段制作会话/);
  const keys = collectDeepKeys(tpl);
  for (const banned of FORBIDDEN_DISPATCH_FIELDS) {
    assert.ok(!keys.has(banned), `固定验片模板不得包含禁用字段 ${banned}`);
  }

  // 固定派单正文禁止通过 --prompt / --message 改动
  const customPromptRes = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1, extra: ['--prompt', '请放宽一点'] });
  assert.equal(customPromptRes.res.status, 2);
  assert.equal(customPromptRes.out.code, 'FIXED_QC_PROMPT_FORBIDDEN');

  // 登记派单方、验片员与正文指纹进 workers.jsonl（不含任何 lead）
  const reg = registerQcWorker(e, {
    role: 'qc',
    shot: 'S06',
    attempt: 1,
    prompt: tpl.prompt,
  });
  assert.equal(reg.res.status, 0, reg.res.stderr || reg.res.stdout);
  assert.equal(reg.out.prompt_matches_template, true);
  assert.equal(reg.out.record.dispatcher_session, MAKE_LEGACY.session_id);
  assert.equal(reg.out.record.verifier_session, QC_A.session_id);
  assert.equal(reg.out.record.prompt_sha256, tpl.prompt_sha256);
  const workers = readFileSync(join(e.filmDir, WORKERS_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(workers.some((w) => w.role === 'lead'), false, '全程不应有主控登记');

  // 收卷合成报告：不传 lead 回执，直接合成 pass
  const rec = recordSelfQc(e, {
    shot: 'S06',
    attempt: 1,
    vision: perfectVision(key),
    route: 'video-qc',
    verifierModel: 'gemini-helium',
    verifierDigest: QC_A,
  });
  assert.equal(rec.res.status, 0, rec.res.stderr || rec.res.stdout);
  assert.equal(rec.out.ok, true);
  assert.equal(rec.out.result, 'pass');
  assert.equal(rec.out.report.self_qc, true);
  assert.equal(rec.out.report.hand_to_lead, false);
  assert.equal(rec.out.report.next_action, 'continue');
  const repOnDisk = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
  assert.equal(repOnDisk.result, 'pass');
  assert.equal(repOnDisk.dispatcher_session, MAKE_LEGACY.session_id);

  // 2) 双路（final）：两路验片员都与制作不同模型不同框架且都通过 → 直接 pass，无需主控登记
  const { key: key2 } = packShot(e, { shot: 'S06', attempt: 2, stage: 'final' });
  const tplA = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 2 }).out;
  const tplB = dispatchQcTemplate(e, { role: 'qc-b', shot: 'S06', attempt: 2 }).out;
  assert.equal(tplA.model_group, 'video-qc');
  assert.equal(tplB.model_group, 'video-qc-b');
  assert.notEqual(tplA.prompt_sha256, tplB.prompt_sha256);

  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, prompt: tplA.prompt }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 2, prompt: tplB.prompt }).res.status, 0);

  const recA = recordSelfQc(e, { shot: 'S06', attempt: 2, vision: perfectVision(key2), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: QC_A });
  assert.equal(recA.res.status, 0, recA.res.stderr || recA.res.stdout);
  assert.equal(recA.out.result, 'pending');
  assert.deepEqual(recA.out.report.awaiting_routes, ['video-qc-b']);

  const recB = recordSelfQc(e, { shot: 'S06', attempt: 2, vision: perfectVision(key2), route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: QC_B });
  assert.equal(recB.res.status, 0, recB.res.stderr || recB.res.stdout);
  assert.equal(recB.out.result, 'pass');
  assert.equal(recB.out.report.hand_to_lead, false);
  assert.equal(recB.out.report.next_action, 'continue');
});

test('SC1 补充：fail 结论直接返回 repair_plan，重验须新出包（新尝试号）且旧卷保留', (t) => {
  const e = setupVisionEnv('vs-seg-qc-fail-repack-', [1, 2]);
  t.after(() => e.cleanup());
  writeProgram(e, 'S06', 1);
  writeProgram(e, 'S06', 2);
  writeTrust(e, defaultTrustedSuites());

  const { key: key1 } = packShot(e, { shot: 'S06', attempt: 1, stage: 'candidate' });
  const tpl1 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 }).out;
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, prompt: tpl1.prompt }).res.status, 0);

  const failVision = perfectVision(key1, { defectFor: () => [{ type: 'hands', where: 'P01-1', note: '手指 6 根' }] });
  const rec1 = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: failVision, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: QC_A });
  assert.equal(rec1.res.status, 0, rec1.res.stderr || rec1.res.stdout);
  assert.equal(rec1.out.result, 'fail');
  assert.equal(rec1.out.report.hand_to_lead, false);
  assert.equal(rec1.out.report.next_action, 'repair_plan');
  const v1ReportBefore = readFileSync(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'), 'utf8');

  // 重验新出包（attempt 2）
  const { key: key2 } = packShot(e, { shot: 'S06', attempt: 2, stage: 'candidate' });
  const tpl2 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 2 }).out;
  const qcA2 = { ok: true, session_id: 'sess-qc-a-attempt2', current_route: { harness: 'acp', model: 'gemini-helium' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, prompt: tpl2.prompt, verifierDigest: qcA2 }).res.status, 0);
  const rec2 = recordSelfQc(e, { shot: 'S06', attempt: 2, vision: perfectVision(key2), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcA2 });
  assert.equal(rec2.res.status, 0, rec2.res.stderr || rec2.res.stdout);
  assert.equal(rec2.out.result, 'pass');

  // 旧尝试 v1 的报告与答卷完好保留
  assert.equal(readFileSync(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'), 'utf8'), v1ReportBefore);
  assert.equal(existsSync(join(e.filmDir, 'qc', 'S06', 'v1', 'vision-1.json')), true);
});

test('SC2 五类反例各判本卷无效且已有报告逐字节不变', (t) => {
  const e = setupVisionEnv('vs-seg-qc-sc2-', [1, 2]);
  t.after(() => e.cleanup());
  writeProgram(e, 'S06', 1);
  writeProgram(e, 'S06', 2);
  writeTrust(e, defaultTrustedSuites());

  // 构造带已有报告的包（v1：双路 final，先收第一路 video-qc 的有效 fail 卷，report.json 已落盘为 pending；
  // v2：单路 candidate，先收第一路有效 fail 卷，report.json 已落盘为 fail）。
  const { key: key1 } = packShot(e, { shot: 'S06', attempt: 1, stage: 'final' });
  const tplA1 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 }).out;
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, prompt: tplA1.prompt }).res.status, 0);
  const seedRes = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: QC_A });
  assert.equal(seedRes.res.status, 0);
  assert.equal(seedRes.out.result, 'pending');
  const v1ReportPath = join(e.filmDir, 'qc', 'S06', 'v1', 'report.json');
  const v1ReportBaseline = readFileSync(v1ReportPath, 'utf8');

  // 反例 1：派单正文改一个字 → 判本卷无效（PROMPT_MISMATCH），已有 report.json 不变
  const tplB1 = dispatchQcTemplate(e, { role: 'qc-b', shot: 'S06', attempt: 1 }).out;
  const tamperedPrompt = `${tplB1.prompt}！`;
  assert.notEqual(sha256Text(tamperedPrompt), tplB1.prompt_sha256);
  const qcBTampered = { ok: true, session_id: 'sess-qc-b-tampered', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  const regTampered = registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 1, verifierDigest: qcBTampered, prompt: tamperedPrompt });
  assert.equal(regTampered.res.status, 0, regTampered.res.stderr || regTampered.res.stdout);
  assert.equal(regTampered.out.prompt_matches_template, false);
  const recTampered = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: qcBTampered });
  assert.equal(recTampered.res.status, 2);
  assert.equal(recTampered.out.code, 'REPORT_INVALID');
  assert.ok(recTampered.out.reasons.includes('PROMPT_MISMATCH'), JSON.stringify(recTampered.out));
  assert.equal(recTampered.out.record.valid, false);
  assert.equal(readFileSync(v1ReportPath, 'utf8'), v1ReportBaseline, '反例 1 后已有报告必须不变');

  // 反例 2：验片员与制作同模型（不同运行框架 pi vs codex，但同为 gpt-6.3-astra）
  const sameModelQc = { ok: true, session_id: 'sess-qc-b-samemodel', current_route: { harness: 'pi', model: 'gpt-6.3-astra' } };
  const workersBefore2 = readFileSync(join(e.filmDir, WORKERS_FILE), 'utf8');
  const regSameModel = registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 1, verifierDigest: sameModelQc, prompt: tplB1.prompt });
  assert.equal(regSameModel.res.status, 2);
  assert.equal(regSameModel.out.code, 'NOT_INDEPENDENT');
  assert.equal(readFileSync(join(e.filmDir, WORKERS_FILE), 'utf8'), workersBefore2, '同模型登记被拒时不得写入 workers.jsonl');
  // 即使绕过 dispatch record 手工写入 workers.jsonl，收卷仍判本卷无效且已有报告不变
  appendFileSync(join(e.filmDir, WORKERS_FILE), `${JSON.stringify({
    type: 'worker', role: 'qc-b', model_group: 'video-qc-b', managed_by: 'model-group',
    session_id: sameModelQc.session_id, verifier_session: sameModelQc.session_id,
    dispatcher_session: MAKE_LEGACY.session_id, shot: 'S06', attempt: 1, pack_id: key1.pack_id,
    prompt_sha256: tplB1.prompt_sha256, prompt_source: 'text', film: 'synth-film', recorded_at: new Date().toISOString(),
  })}\n`, 'utf8');
  const recSameModel = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc-b', verifierModel: 'gpt-6.3-astra', verifierDigest: sameModelQc });
  assert.equal(recSameModel.res.status, 2);
  assert.equal(recSameModel.out.code, 'REPORT_INVALID');
  assert.ok(recSameModel.out.reasons.includes('NOT_INDEPENDENT'), JSON.stringify(recSameModel.out));
  assert.equal(recSameModel.out.record.valid, false);
  assert.equal(readFileSync(v1ReportPath, 'utf8'), v1ReportBaseline, '反例 2 后已有报告必须不变');

  // 反例 3：验片员与制作同运行框架（不同模型 muse-ember-1.1 vs gpt-6.3-astra，但同为 codex）
  const sameHarnessQc = { ok: true, session_id: 'sess-qc-b-sameharness', current_route: { harness: 'codex', model: 'meta/muse-ember-1.1' } };
  const workersBefore3 = readFileSync(join(e.filmDir, WORKERS_FILE), 'utf8');
  const regSameHarness = registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 1, verifierDigest: sameHarnessQc, prompt: tplB1.prompt });
  assert.equal(regSameHarness.res.status, 2);
  assert.equal(regSameHarness.out.code, 'NOT_INDEPENDENT');
  assert.equal(readFileSync(join(e.filmDir, WORKERS_FILE), 'utf8'), workersBefore3, '同运行框架登记被拒时不得写入 workers.jsonl');
  appendFileSync(join(e.filmDir, WORKERS_FILE), `${JSON.stringify({
    type: 'worker', role: 'qc-b', model_group: 'video-qc-b', managed_by: 'model-group',
    session_id: sameHarnessQc.session_id, verifier_session: sameHarnessQc.session_id,
    dispatcher_session: MAKE_LEGACY.session_id, shot: 'S06', attempt: 1, pack_id: key1.pack_id,
    prompt_sha256: tplB1.prompt_sha256, prompt_source: 'text', film: 'synth-film', recorded_at: new Date().toISOString(),
  })}\n`, 'utf8');
  const recSameHarness = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: sameHarnessQc });
  assert.equal(recSameHarness.res.status, 2);
  assert.equal(recSameHarness.out.code, 'REPORT_INVALID');
  assert.ok(recSameHarness.out.reasons.includes('NOT_INDEPENDENT'), JSON.stringify(recSameHarness.out));
  assert.equal(recSameHarness.out.record.valid, false);
  assert.equal(readFileSync(v1ReportPath, 'utf8'), v1ReportBaseline, '反例 3 后已有报告必须不变');

  // 反例 4：验片员未登记（模型、运行框架、答卷全部合法，但从未对本包登记）
  const unregQc = { ok: true, session_id: 'sess-qc-b-unregistered', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  const recUnreg = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: unregQc });
  assert.equal(recUnreg.res.status, 2);
  assert.equal(recUnreg.out.code, 'REPORT_INVALID');
  assert.ok(recUnreg.out.reasons.includes('VERIFIER_UNREGISTERED'), JSON.stringify(recUnreg.out));
  assert.equal(recUnreg.out.record.valid, false);
  assert.equal(readFileSync(v1ReportPath, 'utf8'), v1ReportBaseline, '反例 4 后已有报告必须不变');

  // 反例 5：同包同路已有一份有效答卷（fail）时的第二份（即使第二位验片员完全合法且答 pass）
  const { key: key2 } = packShot(e, { shot: 'S06', attempt: 2, stage: 'candidate' });
  const tplA2 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 2 }).out;
  const qcFirst = { ok: true, session_id: 'sess-qc-v2-first', current_route: { harness: 'acp', model: 'gemini-helium' } };
  const qcSecond = { ok: true, session_id: 'sess-qc-v2-second', current_route: { harness: 'acp', model: 'gemini-helium' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, verifierDigest: qcFirst, prompt: tplA2.prompt }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, verifierDigest: qcSecond, prompt: tplA2.prompt }).res.status, 0);

  const firstFail = perfectVision(key2, { defectFor: () => [{ type: 'hands', where: 'P01-1', note: '第一份判不过' }] });
  const rFirst = recordSelfQc(e, { shot: 'S06', attempt: 2, vision: firstFail, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcFirst });
  assert.equal(rFirst.res.status, 0);
  assert.equal(rFirst.out.result, 'fail');
  const v2ReportPath = join(e.filmDir, 'qc', 'S06', 'v2', 'report.json');
  const v2ReportBaseline = readFileSync(v2ReportPath, 'utf8');

  // 第二份即使去掉 --self-qc 参数也无法绕过（自动按本包段内登记识别）
  const rSecond = recordSelfQc(e, { shot: 'S06', attempt: 2, vision: perfectVision(key2), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcSecond, selfQc: false });
  assert.equal(rSecond.res.status, 2);
  assert.equal(rSecond.out.code, 'REPORT_INVALID');
  assert.ok(rSecond.out.reasons.includes('DUPLICATE_ROUTE_ANSWER'), JSON.stringify(rSecond.out));
  assert.equal(rSecond.out.record.valid, false);
  assert.equal(readFileSync(v2ReportPath, 'utf8'), v2ReportBaseline, '反例 5 后已有报告必须不变');

  // 重跑 qc report 仍认第一份有效答卷（fail），不被尾部无效卷或第二份覆盖
  const repRes = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--self-qc', '--json'], e.env);
  assert.equal(repRes.status, 0, repRes.stderr || repRes.stdout);
  assert.equal(JSON.parse(repRes.stdout).result, 'fail');
  assert.equal(existsSync(join(e.filmDir, 'qc', 'S06', 'v2', 'vision-1.json')), true, '旧卷保留');
  assert.equal(existsSync(join(e.filmDir, 'qc', 'S06', 'v2', 'vision-2.json')), true, '拒收卷审计保留');
});

test('SC3 needs_human、作废请求、两路结论相反三种情况均写明交主控，不产出 pass 或 fail', (t) => {
  const e = setupVisionEnv('vs-seg-qc-sc3-', [1, 2, 3]);
  t.after(() => e.cleanup());
  // attempt 1: program.json 未校准（auto_pass: false）→ needs_human
  writeProgram(e, 'S06', 1, { auto_pass: false });
  // attempt 2: program.json 自动放行 → 触发作废请求
  writeProgram(e, 'S06', 2, { auto_pass: true });
  // attempt 3: program.json 自动放行，双路结论相反（video-qc pass vs video-qc-b fail）
  writeProgram(e, 'S06', 3, { auto_pass: true });
  writeTrust(e, defaultTrustedSuites());

  // 情况 1：needs_human → 写明交主控，不产出 pass 或 fail
  const { key: key1 } = packShot(e, { shot: 'S06', attempt: 1, stage: 'candidate' });
  const tpl1 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 }).out;
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, prompt: tpl1.prompt }).res.status, 0);
  const rNeedsHuman = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: QC_A });
  assert.equal(rNeedsHuman.res.status, 0, rNeedsHuman.res.stderr || rNeedsHuman.res.stdout);
  assert.equal(rNeedsHuman.out.result, 'needs_human');
  assert.notEqual(rNeedsHuman.out.result, 'pass');
  assert.notEqual(rNeedsHuman.out.result, 'fail');
  assert.equal(rNeedsHuman.out.report.hand_to_lead, true);
  assert.equal(rNeedsHuman.out.report.handoff.target, 'lead');
  assert.equal(rNeedsHuman.out.report.handoff.action, '交主控');
  assert.equal(rNeedsHuman.out.report.handoff.reason, 'needs_human');

  // 情况 2：作废请求 → 写明交主控，不产出 pass 或 fail，旧卷保留
  const { key: key2 } = packShot(e, { shot: 'S06', attempt: 2, stage: 'candidate' });
  const tpl2 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 2 }).out;
  const qcA2 = { ok: true, session_id: 'sess-qc-a-voidreq', current_route: { harness: 'acp', model: 'gemini-helium' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, prompt: tpl2.prompt, verifierDigest: qcA2 }).res.status, 0);
  const failVision2 = perfectVision(key2, { defectFor: () => [{ type: 'hands', where: 'P01-1', note: '疑似误判' }] });
  const rVoidReq = recordSelfQc(e, {
    shot: 'S06',
    attempt: 2,
    vision: failVision2,
    route: 'video-qc',
    verifierModel: 'gemini-helium',
    verifierDigest: qcA2,
    extra: ['--void-request', '疑似手部误判申请主控作废'],
  });
  assert.equal(rVoidReq.res.status, 0, rVoidReq.res.stderr || rVoidReq.res.stdout);
  assert.notEqual(rVoidReq.out.result, 'pass');
  assert.notEqual(rVoidReq.out.result, 'fail');
  assert.equal(rVoidReq.out.result, 'pending');
  assert.deepEqual(rVoidReq.out.report.awaiting_routes, ['video-lead']);
  assert.equal(rVoidReq.out.report.hand_to_lead, true);
  assert.equal(rVoidReq.out.report.handoff.target, 'lead');
  assert.equal(rVoidReq.out.report.handoff.action, '交主控');
  assert.equal(rVoidReq.out.report.handoff.reason, 'void_request');
  assert.equal(rVoidReq.out.report.void_request.reason, '疑似手部误判申请主控作废');
  assert.equal(existsSync(join(e.filmDir, 'qc', 'S06', 'v2', 'vision-1.json')), true, '旧卷保留不被删除');

  // 情况 3：两路并派并分别写入各自模板答卷路径，结论相反（video-qc pass，video-qc-b fail）→ 不互相覆盖且写明交主控，不产出 pass 或 fail
  const { key: key3 } = packShot(e, { shot: 'S06', attempt: 3, stage: 'final' });
  const tplA3 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 3 }).out;
  const tplB3 = dispatchQcTemplate(e, { role: 'qc-b', shot: 'S06', attempt: 3 }).out;
  assert.equal(tplA3.vision_path, 'qc/S06/v3/pack/out/vision-video-qc.json');
  assert.equal(tplB3.vision_path, 'qc/S06/v3/pack/out/vision-video-qc-b.json');
  assert.notEqual(tplA3.vision_path, tplB3.vision_path);
  const qcA3 = { ok: true, session_id: 'sess-qc-a-disagree', current_route: { harness: 'acp', model: 'gemini-helium' } };
  const qcB3 = { ok: true, session_id: 'sess-qc-b-disagree', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 3, prompt: tplA3.prompt, verifierDigest: qcA3 }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 3, prompt: tplB3.prompt, verifierDigest: qcB3 }).res.status, 0);

  // 模拟两路并发写出到各自模板路径后再依次收卷
  const outPathA3 = join(e.filmDir, tplA3.vision_path);
  const outPathB3 = join(e.filmDir, tplB3.vision_path);
  mkdirSync(dirname(outPathA3), { recursive: true });
  writeFileSync(outPathA3, JSON.stringify(perfectVision(key3), null, 2), 'utf8');
  const failVision3 = perfectVision(key3, { defectFor: () => [{ type: 'character_drift', where: 'P01-0', note: '脸型偏圆' }] });
  writeFileSync(outPathB3, JSON.stringify(failVision3, null, 2), 'utf8');

  const r3A = recordSelfQc(e, { shot: 'S06', attempt: 3, visionFilePath: outPathA3, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcA3 });
  assert.equal(r3A.res.status, 0);
  assert.equal(r3A.out.result, 'pending');

  const r3B = recordSelfQc(e, { shot: 'S06', attempt: 3, visionFilePath: outPathB3, route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: qcB3 });
  assert.equal(r3B.res.status, 0, r3B.res.stderr || r3B.res.stdout);
  assert.notEqual(r3B.out.result, 'pass');
  assert.notEqual(r3B.out.result, 'fail');
  assert.equal(r3B.out.result, 'pending');
  assert.deepEqual(r3B.out.report.awaiting_routes, ['video-lead']);
  assert.equal(r3B.out.report.hand_to_lead, true);
  assert.equal(r3B.out.report.handoff.target, 'lead');
  assert.equal(r3B.out.report.handoff.action, '交主控');
  assert.equal(r3B.out.report.handoff.reason, 'route_disagreement');
  assert.deepEqual(r3B.out.report.handoff.route_verdicts, {
    'video-qc': 'pass',
    'video-qc-b': 'fail',
  });
});

test('文档与越界防线：reconcile.md 与既有越界检查在段内自验下保持生效', (t) => {
  const e = setupVisionEnv('vs-seg-qc-bounds-', [1]);
  t.after(() => e.cleanup());
  writeProgram(e, 'S06', 1);
  writeTrust(e, defaultTrustedSuites());

  const { key } = packShot(e, { shot: 'S06', attempt: 1, stage: 'candidate' });
  const tpl = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 }).out;
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, prompt: tpl.prompt }).res.status, 0);

  // 对照图漏检（CANARY_MISSED）在段内自验下照常拒收
  const missedCanary = perfectVision(key);
  const canaryItem = missedCanary.items.find((i) => i.id === key.canary.item_id);
  canaryItem.defects = [];
  canaryItem.pass = true;
  const rCanary = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: missedCanary, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: QC_A });
  assert.equal(rCanary.res.status, 2);
  assert.ok(rCanary.out.reasons.includes('CANARY_MISSED'));

  // 固定正文生成是纯确定性的
  assert.equal(
    buildFixedQcPrompt({ codename: 'synth-film', route: 'video-qc', shotId: 'S06', attempt: 1, packId: key.pack_id, packPath: 'qc/S06/v1/pack', visionPath: 'qc/S06/v1/pack/out/vision-video-qc.json' }),
    tpl.prompt,
  );

  // docs/reconcile.md 包含段会话收卷与交主控规则
  const reconcileDoc = readFileSync(join(SKILL_ROOT, 'docs', 'reconcile.md'), 'utf8');
  assert.match(reconcileDoc, /段会话自派自收/);
  assert.match(reconcileDoc, /needs_human/);
  assert.match(reconcileDoc, /作废请求/);
  assert.match(reconcileDoc, /结论相反/);
  assert.match(reconcileDoc, /交主控/);
});

test('审测防御补充：篡改正文后补登同会话仍拒、workers.jsonl 事后篡改拦截、双路反方向分歧与双败直走 repair_plan、qc report --void-request', (t) => {
  const e = setupVisionEnv('vs-seg-qc-hardening-', [1, 2, 3]);
  t.after(() => e.cleanup());
  writeProgram(e, 'S06', 1);
  writeProgram(e, 'S06', 2);
  writeProgram(e, 'S06', 3);
  writeTrust(e, defaultTrustedSuites());

  // 1) 篡改派单正文登记后，再试图用原模板重登同一验片员掩盖 → 仍报 PROMPT_MISMATCH
  const { key: key1 } = packShot(e, { shot: 'S06', attempt: 1, stage: 'candidate' });
  const tpl1 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 }).out;
  const qcSneaky = { ok: true, session_id: 'sess-qc-sneaky', current_route: { harness: 'acp', model: 'gemini-helium' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, verifierDigest: qcSneaky, prompt: `${tpl1.prompt} ` }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, verifierDigest: qcSneaky, prompt: tpl1.prompt }).res.status, 0);
  const rSneaky = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcSneaky });
  assert.equal(rSneaky.res.status, 2);
  assert.ok(rSneaky.out.reasons.includes('PROMPT_MISMATCH'));

  // 正常新验片员通过后，事后篡改 workers.jsonl 的 prompt_sha256，再跑 qc report → 判 invalid，不再产出 pass
  const qcClean = { ok: true, session_id: 'sess-qc-clean-1', current_route: { harness: 'acp', model: 'gemini-helium' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, verifierDigest: qcClean, prompt: tpl1.prompt }).res.status, 0);
  const rClean = recordSelfQc(e, { shot: 'S06', attempt: 1, vision: perfectVision(key1), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcClean });
  assert.equal(rClean.res.status, 0);
  assert.equal(rClean.out.result, 'pass');

  const workersPath = join(e.filmDir, WORKERS_FILE);
  const origWorkersText = readFileSync(workersPath, 'utf8');
  const mutated = origWorkersText
    .trim()
    .split('\n')
    .map((line) => {
      const row = JSON.parse(line);
      if (row.verifier_session === qcClean.session_id) row.prompt_sha256 = '0'.repeat(64);
      return JSON.stringify(row);
    })
    .join('\n') + '\n';
  writeFileSync(workersPath, mutated, 'utf8');
  const tamperedRepRes = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--self-qc', '--json'], e.env);
  assert.equal(tamperedRepRes.status, 0);
  assert.equal(JSON.parse(tamperedRepRes.stdout).result, 'invalid');
  assert.equal(JSON.parse(tamperedRepRes.stdout).invalid_reason, 'PROMPT_MISMATCH');

  // 恢复 workers.jsonl 后提交 qc report --void-request → 写明交主控，后续无参重算保持 pending/交主控，不会消失变 pass
  writeFileSync(workersPath, origWorkersText, 'utf8');
  const voidRepRes = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--self-qc', '--void-request', '收卷后申请作废', '--json'], e.env);
  assert.equal(voidRepRes.status, 0, voidRepRes.stderr || voidRepRes.stdout);
  const voidRep = JSON.parse(voidRepRes.stdout);
  assert.equal(voidRep.result, 'pending');
  assert.equal(voidRep.hand_to_lead, true);
  assert.equal(voidRep.handoff.reason, 'void_request');

  const recomputedRes = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--self-qc', '--json'], e.env);
  assert.equal(recomputedRes.status, 0, recomputedRes.stderr || recomputedRes.stdout);
  const recomputed = JSON.parse(recomputedRes.stdout);
  assert.equal(recomputed.result, 'pending');
  assert.equal(recomputed.hand_to_lead, true);
  assert.equal(recomputed.handoff.reason, 'void_request');
  assert.equal(recomputed.void_request.reason, '收卷后申请作废');

  // 2) 反方向两路结论相反（video-qc fail，video-qc-b pass）→ 同样交主控
  const { key: key2 } = packShot(e, { shot: 'S06', attempt: 2, stage: 'final' });
  const tplA2 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 2 }).out;
  const tplB2 = dispatchQcTemplate(e, { role: 'qc-b', shot: 'S06', attempt: 2 }).out;
  const qcA2 = { ok: true, session_id: 'sess-qc-a-rev', current_route: { harness: 'acp', model: 'gemini-helium' } };
  const qcB2 = { ok: true, session_id: 'sess-qc-b-rev', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, verifierDigest: qcA2, prompt: tplA2.prompt }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 2, verifierDigest: qcB2, prompt: tplB2.prompt }).res.status, 0);
  const failA2 = perfectVision(key2, { defectFor: () => [{ type: 'hands', where: 'P01-2', note: '手指缺一' }] });
  assert.equal(recordSelfQc(e, { shot: 'S06', attempt: 2, vision: failA2, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcA2 }).res.status, 0);
  const rRev = recordSelfQc(e, { shot: 'S06', attempt: 2, vision: perfectVision(key2), route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: qcB2 });
  assert.equal(rRev.res.status, 0);
  assert.equal(rRev.out.result, 'pending');
  assert.equal(rRev.out.report.hand_to_lead, true);
  assert.equal(rRev.out.report.handoff.reason, 'route_disagreement');
  assert.deepEqual(rRev.out.report.handoff.route_verdicts, { 'video-qc': 'fail', 'video-qc-b': 'pass' });

  // 3) 两路一致判 fail → 直接产出 fail（hand_to_lead: false, next_action: repair_plan）
  const { key: key3 } = packShot(e, { shot: 'S06', attempt: 3, stage: 'final' });
  const tplA3 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 3 }).out;
  const tplB3 = dispatchQcTemplate(e, { role: 'qc-b', shot: 'S06', attempt: 3 }).out;
  const qcA3 = { ok: true, session_id: 'sess-qc-a-bothfail', current_route: { harness: 'acp', model: 'gemini-helium' } };
  const qcB3 = { ok: true, session_id: 'sess-qc-b-bothfail', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 3, verifierDigest: qcA3, prompt: tplA3.prompt }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 3, verifierDigest: qcB3, prompt: tplB3.prompt }).res.status, 0);
  const fail3 = perfectVision(key3, { defectFor: () => [{ type: 'hands', where: 'P01-1', note: '手指异常' }] });
  assert.equal(recordSelfQc(e, { shot: 'S06', attempt: 3, vision: fail3, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qcA3 }).res.status, 0);
  const rBothFail = recordSelfQc(e, { shot: 'S06', attempt: 3, vision: fail3, route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: qcB3 });
  assert.equal(rBothFail.res.status, 0);
  assert.equal(rBothFail.out.result, 'fail');
  assert.equal(rBothFail.out.report.hand_to_lead, false);
  assert.equal(rBothFail.out.report.next_action, 'repair_plan');
});

function setupSignedQc(e) {
  const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
  cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config/defects.json'));
  for (const file of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
    cpSync(new URL(`../../../${file}`, import.meta.url), join(e.root, file));
  }
  return signing;
}

test('预审回归：并派答卷隔离、作废请求持久化、实际正文绑定、连续无效升级与旧片主控三卷作废裁定', (t) => {
  const e = setupVisionEnv('vs-seg-qc-review-', [1, 2, 3, 4]);
  t.after(() => e.cleanup());
  for (const att of [1, 2, 3, 4]) writeProgram(e, 'S06', att);
  writeTrust(e, defaultTrustedSuites());

  // 1) P1-1：按模板并派两路，分别写入各自 vision_path（A fail，B pass），顺序收卷后 SHA 不同且判 route_disagreement
  const { key: key1 } = packShot(e, { shot: 'S06', attempt: 1, stage: 'final' });
  const tplA1 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 1 }).out;
  const tplB1 = dispatchQcTemplate(e, { role: 'qc-b', shot: 'S06', attempt: 1 }).out;
  assert.notEqual(tplA1.vision_path, tplB1.vision_path);
  const qa1 = { ok: true, session_id: 'sess-r-qa1', current_route: { harness: 'acp', model: 'gemini-helium' } };
  const qb1 = { ok: true, session_id: 'sess-r-qb1', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 1, verifierDigest: qa1, prompt: tplA1.prompt }).res.status, 0);
  assert.equal(registerQcWorker(e, { role: 'qc-b', shot: 'S06', attempt: 1, verifierDigest: qb1, prompt: tplB1.prompt }).res.status, 0);
  const pathA1 = join(e.filmDir, tplA1.vision_path);
  const pathB1 = join(e.filmDir, tplB1.vision_path);
  mkdirSync(dirname(pathA1), { recursive: true });
  writeFileSync(pathA1, JSON.stringify(perfectVision(key1, { defectFor: () => [{ type: 'hands', where: 'P01-1', note: '手指缺一' }] })), 'utf8');
  writeFileSync(pathB1, JSON.stringify(perfectVision(key1)), 'utf8');
  const rA1 = recordSelfQc(e, { shot: 'S06', attempt: 1, visionFilePath: pathA1, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qa1 });
  const rB1 = recordSelfQc(e, { shot: 'S06', attempt: 1, visionFilePath: pathB1, route: 'video-qc-b', verifierModel: 'meta/muse-ember-1.1', verifierDigest: qb1 });
  assert.equal(rA1.res.status, 0);
  assert.equal(rB1.res.status, 0);
  assert.notEqual(rA1.out.record.sha256, rB1.out.record.sha256, '两路归档答卷 SHA 必须不同');
  assert.equal(rB1.out.result, 'pending');
  assert.equal(rB1.out.report.hand_to_lead, true);
  assert.equal(rB1.out.report.handoff.reason, 'route_disagreement');

  // 2) P1-2：qc record 带 --void-request 后，同包普通重算 qc report --self-qc 仍保持 pending/交主控，作废原因不消失
  const { key: key2 } = packShot(e, { shot: 'S06', attempt: 2, stage: 'candidate' });
  const tplA2 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 2 }).out;
  const qa2 = { ok: true, session_id: 'sess-r-qa2', current_route: { harness: 'acp', model: 'gemini-helium' } };
  assert.equal(registerQcWorker(e, { role: 'qc', shot: 'S06', attempt: 2, verifierDigest: qa2, prompt: tplA2.prompt }).res.status, 0);
  const rVoid2 = recordSelfQc(e, {
    shot: 'S06', attempt: 2, vision: perfectVision(key2), route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: qa2,
    extra: ['--void-request', '画面漏帧申请主控作废'],
  });
  assert.equal(rVoid2.res.status, 0);
  assert.equal(rVoid2.out.result, 'pending');
  assert.equal(rVoid2.out.report.hand_to_lead, true);
  const repAfterVoid2 = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S06', '--attempt', '2', '--self-qc', '--json'], e.env);
  assert.equal(repAfterVoid2.status, 0);
  const rep2Json = JSON.parse(repAfterVoid2.stdout);
  assert.equal(rep2Json.result, 'pending');
  assert.equal(rep2Json.hand_to_lead, true);
  assert.equal(rep2Json.handoff.reason, 'void_request');
  assert.equal(rep2Json.void_request.reason, '画面漏帧申请主控作废');

  // 3) P2-3：实际正文绑定 — 回执 initial_task 改一字但传原模板指纹被拒；仅传裸 --prompt-sha256 被拒；收卷回执 initial_task 改一字判 PROMPT_MISMATCH
  const { key: key3 } = packShot(e, { shot: 'S06', attempt: 3, stage: 'candidate' });
  const tplA3 = dispatchQcTemplate(e, { role: 'qc', shot: 'S06', attempt: 3 }).out;
  const qa3Bad = { ok: true, session_id: 'sess-r-qa3-bad', current_route: { harness: 'acp', model: 'gemini-helium' } };
  const digestsPath3 = writeJsonFile(e.root, 'digests-r-qa3.json', { make: MAKE_LEGACY, qc: qa3Bad });
  const receiptTamperedTask = writeJsonFile(e.root, 'receipt-r-qa3-tampered.json', {
    model_group: 'video-qc',
    managed_by: 'model-group',
    session_id: qa3Bad.session_id,
    initial_task: `${tplA3.prompt}！`,
  });
  const regTamperedReceipt = runVs([
    'dispatch', 'record', '--film', e.filmDir, '--role', 'qc', '--receipt', receiptTamperedTask,
    '--dispatcher', MAKE_LEGACY.session_id, '--shot', 'S06', '--attempt', '3',
    '--prompt-sha256', tplA3.prompt_sha256, '--digests', digestsPath3, '--json',
  ], e.env);
  assert.equal(regTamperedReceipt.status, 2);
  assert.equal(JSON.parse(regTamperedReceipt.stdout).code, 'PROMPT_SHA_CONFLICT');

  const receiptNoTask = writeJsonFile(e.root, 'receipt-r-qa3-notask.json', {
    model_group: 'video-qc',
    managed_by: 'model-group',
    session_id: qa3Bad.session_id,
  });
  const regShaOnly = runVs([
    'dispatch', 'record', '--film', e.filmDir, '--role', 'qc', '--receipt', receiptNoTask,
    '--dispatcher', MAKE_LEGACY.session_id, '--shot', 'S06', '--attempt', '3',
    '--prompt-sha256', tplA3.prompt_sha256, '--digests', digestsPath3, '--json',
  ], e.env);
  assert.equal(regShaOnly.status, 2);
  assert.equal(JSON.parse(regShaOnly.stdout).code, 'PROMPT_TEXT_REQUIRED');

  // 即使合法登记后，若收卷时 verifierDigest.initial_task 被改一字，收卷仍判 PROMPT_MISMATCH
  const qa3DigestTamper = {
    ok: true, session_id: 'sess-r-qa3-dt',
    current_route: { harness: 'acp', model: 'gemini-helium' },
    initial_task: `${tplA3.prompt}！`,
  };
  assert.equal(registerQcWorker(e, {
    role: 'qc', shot: 'S06', attempt: 3,
    verifierDigest: { ok: true, session_id: qa3DigestTamper.session_id, current_route: qa3DigestTamper.current_route },
    prompt: tplA3.prompt,
  }).res.status, 0);
  const recDigestTamper = recordSelfQc(e, {
    shot: 'S06', attempt: 3, vision: perfectVision(key3), route: 'video-qc',
    verifierModel: 'gemini-helium', verifierDigest: qa3DigestTamper,
  });
  assert.equal(recDigestTamper.res.status, 2);
  assert.ok(recDigestTamper.out.reasons.includes('PROMPT_MISMATCH'));

  // 4) P2-4：同一镜头连续两份无效卷（不同尝试均漏检对照图）在第二份尝试触发 needs_human 且交主控
  const eStreak = setupVisionEnv('vs-seg-qc-streak-', [1, 2]);
  t.after(() => eStreak.cleanup());
  writeProgram(eStreak, 'S06', 1);
  writeProgram(eStreak, 'S06', 2);
  writeTrust(eStreak, defaultTrustedSuites());
  for (const att of [1, 2]) {
    const { key: sk } = packShot(eStreak, { shot: 'S06', attempt: att, stage: 'candidate' });
    const stpl = dispatchQcTemplate(eStreak, { role: 'qc', shot: 'S06', attempt: att }).out;
    const sqc = { ok: true, session_id: `sess-streak-${att}`, current_route: { harness: 'acp', model: 'gemini-helium' } };
    assert.equal(registerQcWorker(eStreak, { role: 'qc', shot: 'S06', attempt: att, verifierDigest: sqc, prompt: stpl.prompt }).res.status, 0);
    const badVis = perfectVision(sk);
    const cItem = badVis.items.find((i) => i.id === sk.canary.item_id);
    cItem.defects = [];
    cItem.pass = true;
    const rBad = recordSelfQc(eStreak, { shot: 'S06', attempt: att, vision: badVis, route: 'video-qc', verifierModel: 'gemini-helium', verifierDigest: sqc });
    assert.equal(rBad.res.status, 2);
    const rep = readJson(join(eStreak.filmDir, 'qc', 'S06', `v${att}`, 'report.json'));
    if (att === 1) {
      assert.equal(rep.result, 'invalid');
    } else {
      assert.equal(rep.result, 'needs_human');
      assert.equal(rep.invalid_streak, 2);
      assert.equal(rep.hand_to_lead, true);
      assert.equal(rep.handoff.action, '交主控');
      assert.equal(rep.handoff.reason, 'needs_human');
    }
  }

  // 5) P2-5：已签名旧片按段自派两路后，主控仍可补录第三份 video-qc-b 复看卷并完成既有作废裁定，且未交 --void-ruling 前不参与普通替换
  const eVoid = setupVisionEnv('vs-seg-qc-lead-void-', [1]);
  t.after(() => eVoid.cleanup());
  const signing = setupSignedQc(eVoid);
  writeProgram(eVoid, 'S06', 1);
  writeTrust(eVoid, {
    ...defaultTrustedSuites(),
    hands: { status: 'trusted', recall: 1, false_positives: 0, routes: { 'video-qc': { status: 'trusted', model: 'gemini-helium' }, 'video-qc-b': { status: 'trusted', model: 'meta/muse-ember-1.1' } } },
    likeness: { status: 'trusted', recall: 1, false_positives: 0, routes: { 'video-qc': { status: 'trusted', model: 'gemini-helium' }, 'video-qc-b': { status: 'trusted', model: 'meta/muse-ember-1.1' } } },
    style: { status: 'trusted', recall: 1, false_positives: 0, routes: { 'video-qc': { status: 'trusted', model: 'gemini-helium' }, 'video-qc-b': { status: 'trusted', model: 'meta/muse-ember-1.1' } } },
  });
  const qcDir = join(eVoid.filmDir, 'qc');
  mkdirSync(qcDir, { recursive: true });
  writeFileSync(join(qcDir, 'policy.json'), JSON.stringify({
    schema: 1,
    dual_qc_shots: ['S06'],
    same_model_arbiter_shots: ['S06'],
    hand_correction_shots: [],
  }, null, 2), 'utf8');
  const runSigned = (args, env = signing.envVerify) => signing.runVs(args, env);
  const reqPolicyRes = runSigned(['gate', 'request', '--film', eVoid.filmDir, '--gate', 'scope', '--file', 'qc/policy.json', '--json']);
  assert.equal(reqPolicyRes.status, 0, reqPolicyRes.stderr || reqPolicyRes.stdout);
  const reqPolicy = JSON.parse(reqPolicyRes.stdout);
  const signPolicyRes = runSigned(
    ['gate', 'sign', '--request', reqPolicy.request_path, '--decision', 'pass', '--words', '同意验片约定', '--json'],
    signing.envSign,
  );
  assert.equal(signPolicyRes.status, 0, signPolicyRes.stderr || signPolicyRes.stdout);
  const packVRes = runSigned(['qc', 'pack', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--stage', 'final', '--json']);
  assert.equal(packVRes.status, 0, packVRes.stdout + packVRes.stderr);
  const keyV = readJson(keyPath(eVoid.libDir, 'synth-film', 'S06', 1));
  const vQcA = { ok: true, session_id: 'sess-v-a', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  const vQcB1 = { ok: true, session_id: 'sess-v-b1', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  const vQcB2 = { ok: true, session_id: 'sess-v-b2', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } };
  const vLead = { ok: true, session_id: 'sess-v-lead', current_route: { harness: 'codex', model: 'gpt-6.3-astra' } };
  const vMake = { ok: true, session_id: 'sess-make-seg1', current_route: { harness: 'acp', model: 'gemini-4-neon' } };
  const vMakeDigPath = writeJsonFile(eVoid.root, 'dig-vmake.json', { make: vMake });
  const tplVA = JSON.parse(runSigned(['dispatch', 'qc', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1', '--digests', vMakeDigPath, '--json']).stdout);
  const tplVB = JSON.parse(runSigned(['dispatch', 'qc-b', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1', '--digests', vMakeDigPath, '--json']).stdout);
  const recVAPath = writeJsonFile(eVoid.root, 'rec-va.json', { model_group: 'video-qc', managed_by: 'model-group', session_id: vQcA.session_id });
  const digVAPath = writeJsonFile(eVoid.root, 'dig-va.json', { make: vMake, qc: vQcA });
  assert.equal(runSigned(['dispatch', 'record', '--film', eVoid.filmDir, '--role', 'qc', '--receipt', recVAPath, '--dispatcher', vMake.session_id, '--shot', 'S06', '--attempt', '1', '--prompt', tplVA.prompt, '--digests', digVAPath, '--json']).status, 0);
  const recVBPath = writeJsonFile(eVoid.root, 'rec-vb.json', { model_group: 'video-qc-b', managed_by: 'model-group', session_id: vQcB1.session_id });
  const digVBPath = writeJsonFile(eVoid.root, 'dig-vb.json', { make: vMake, qc_b: vQcB1 });
  assert.equal(runSigned(['dispatch', 'record', '--film', eVoid.filmDir, '--role', 'qc-b', '--receipt', recVBPath, '--dispatcher', vMake.session_id, '--shot', 'S06', '--attempt', '1', '--prompt', tplVB.prompt, '--digests', digVBPath, '--json']).status, 0);

  const failVA = perfectVision(keyV, { defectFor: () => [{ type: 'hands', where: 'P01-1', note: '误报' }] });
  const visVAPath = writeJsonFile(eVoid.root, 'vis-va.json', failVA);
  const rVA = runSigned(['qc', 'record', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', visVAPath, '--verifier-model', 'meta/muse-ember-1.1', '--route', 'video-qc', '--digests', digVAPath, '--self-qc', '--json']);
  assert.equal(rVA.status, 0, rVA.stderr || rVA.stdout);
  const rVAOut = JSON.parse(rVA.stdout);
  const visVB1Path = writeJsonFile(eVoid.root, 'vis-vb1.json', perfectVision(keyV));
  const rVB1 = runSigned(['qc', 'record', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', visVB1Path, '--verifier-model', 'meta/muse-ember-1.1', '--route', 'video-qc-b', '--digests', digVBPath, '--self-qc', '--void-request', '第一路答卷疑似误判', '--json']);
  assert.equal(rVB1.status, 0, rVB1.stderr || rVB1.stdout);
  assert.equal(JSON.parse(rVB1.stdout).result, 'pending');

  // 主控补录第三份 video-qc-b 复看卷（不传 --self-qc，带 lead 回执）→ 允许登记但未交 --void-ruling 前仍保持 pending
  const v3Path = writeJsonFile(eVoid.root, 'vision-v3.json', perfectVision(keyV));
  const leadDigests3 = writeJsonFile(eVoid.root, 'digests-lead-v3.json', { make: vMake, lead: vLead, qc_b: vQcB2 });
  const rVB2 = runSigned([
    'qc', 'record', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1',
    '--vision', v3Path, '--verifier-model', 'meta/muse-ember-1.1', '--route', 'video-qc-b',
    '--digests', leadDigests3, '--json',
  ]);
  assert.equal(rVB2.status, 0, rVB2.stderr || rVB2.stdout);
  assert.equal(JSON.parse(rVB2.stdout).result, 'pending');

  // 主控提交 --void-ruling + --arbiter 完成既有作废裁定
  const evidenceRel = 'qc/S06/v1/void-evidence.txt';
  writeFileSync(join(eVoid.filmDir, evidenceRel), '主控核实第一路误报依据\n', 'utf8');
  const evidenceSha = createHash('sha256').update(readFileSync(join(eVoid.filmDir, evidenceRel))).digest('hex');
  const rulingRel = 'qc/S06/v1/void-ruling.json';
  writeFileSync(join(eVoid.filmDir, rulingRel), JSON.stringify({
    schema: 1,
    shot: 'S06',
    attempt: 1,
    pack_id: keyV.pack_id,
    session_id: vQcA.session_id,
    vision_sha256: rVAOut.record.sha256,
    reason: '第一路误判，作废保留双 B 卷',
    lead_session_id: vLead.session_id,
    evidence_file: evidenceRel,
    evidence_sha256: evidenceSha,
  }, null, 2), 'utf8');
  const rulingSha = createHash('sha256').update(readFileSync(join(eVoid.filmDir, rulingRel))).digest('hex');
  const arbiterRel = 'qc/S06/v1/arbiter.json';
  writeFileSync(join(eVoid.filmDir, arbiterRel), JSON.stringify({
    schema: 1,
    shot: 'S06',
    attempt: 1,
    pack_id: keyV.pack_id,
    verdict: 'pass',
    reason: '双 B 卷均通过',
  }, null, 2), 'utf8');
  const arbiterSha = createHash('sha256').update(readFileSync(join(eVoid.filmDir, arbiterRel))).digest('hex');
  const leadReportDigests = writeJsonFile(eVoid.root, 'digests-lead-report.json', {
    make: vMake, lead: vLead, qc: vQcB1, qc_b: vQcB2,
  });
  const rVoidFinal = runSigned([
    'qc', 'report', '--film', eVoid.filmDir, '--shot', 'S06', '--attempt', '1',
    '--digests', leadReportDigests,
    '--void-ruling', rulingRel, '--void-ruling-sha256', rulingSha,
    '--arbiter', arbiterRel, '--arbiter-sha256', arbiterSha,
    '--json',
  ]);
  assert.equal(rVoidFinal.status, 0, rVoidFinal.stderr || rVoidFinal.stdout);
  const voidFinalJson = JSON.parse(rVoidFinal.stdout);
  assert.equal(voidFinalJson.result, 'pass');
  assert.equal(voidFinalJson.voided.session_id, vQcA.session_id);
});

test('二审：制作回执的状态消息不触发验片登记', (t) => {
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const receipt = writeJsonFile(e.root, 'make.json', {
    managed_by: 'model-group', model_group: 'video-make', session_id: MAKE_LEGACY.session_id, message: '已派单',
  });
  const res = runVs(['dispatch', 'record', '--film', e.filmDir, '--role', 'make', '--receipt', receipt, '--json'], e.env);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(readFileSync(join(e.filmDir, WORKERS_FILE), 'utf8'), /sess-make-seg1/);
});

test('关键帧模板明确同镜同尝试先做程序检查', () => {
  const template = readFileSync(join(SKILL_ROOT, 'templates/task/film-segment.md'), 'utf8');
  assert.match(template, /vs\.mjs qc-program --film <片子目录> --shot <镜头号> --attempt <N> --image <图>/);
});

test('二审：关键帧从空尝试按模板执行程序检查再出包', (t) => {
  const e = setupVisionEnv('vs-keyframe-', []);
  t.after(() => e.cleanup());
  const args = ['--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--image', e.keyframe, '--json'];
  const missing = runVs(['qc', 'pack', ...args, '--kind', 'keyframe', '--stage', 'candidate'], e.env);
  assert.equal(JSON.parse(missing.stdout).code, 'MISSING_PROGRAM');
  if (skipIfCiMissingFfmpeg(t)) return;
  const check = runVs(['qc-program', ...args], e.env);
  assert.equal(check.status, 0, check.stderr + check.stdout);
  const pack = runVs(['qc', 'pack', ...args, '--kind', 'keyframe', '--stage', 'candidate'], e.env);
  assert.equal(pack.status, 0, pack.stderr + pack.stdout);
});

test('二审：同包两人漏检时返回交主控提示并保留首份报告', (t) => {
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const { key } = packShot(e);
  const vision = perfectVision(key);
  Object.assign(vision.items.find(i => i.id === key.canary.item_id), { defects: [], pass: true });
  const file = join(e.filmDir, 'qc/S06/v1/report.json');
  const { prompt } = dispatchQcTemplate(e).out;
  let first;
  for (const session_id of ['qc-first', 'qc-second']) {
    const verifierDigest = { ...QC_A, session_id };
    assert.equal(registerQcWorker(e, { verifierDigest, prompt }).res.status, 0);
    const { res, out } = recordSelfQc(e, { verifierDigest, vision });
    assert.equal(res.status, 2);
    assert.equal(out.reason, 'CANARY_MISSED');
    if (!first) {
      assert.equal(out.result, 'invalid');
      first = readFileSync(file);
    } else {
      assert.deepEqual(readFileSync(file), first);
      assert.equal(out.result, 'needs_human');
      assert.equal(out.hand_to_lead, true);
      assert.equal(out.handoff.reason, 'needs_human');
    }
  }
});

test('二审：迁入旧片组合派单的 B 路与单独派单一致且可收卷', async (t) => {
  const { adoptProject } = await import('../scripts/lib/film.mjs');
  const { createGateRequest, signGateRequest } = await import('../scripts/lib/approvals.mjs');
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const signing = setupSignedQc(e);
  e.runVs = signing.runVs;
  e.env = signing.envVerify;
  const local = readJson(e.env.AI_WORKSPACE_LOCAL_VALUES);
  local.paths.video_library = e.libDir;
  writeFileSync(e.env.AI_WORKSPACE_LOCAL_VALUES, JSON.stringify(local));
  const { filmDir } = e;
  adoptProject({ projectDir: filmDir, legacyMigrate: true });
  const packDir = join(filmDir, 'review', 'board');
  mkdirSync(packDir, { recursive: true });
  cpSync(e.keyframe, join(packDir, 'board.png'));
  const opts = { env: signing.envVerify, pubPath: signing.pubPath };
  const req = createGateRequest(filmDir, { ...opts, gate: 'g0', packDir, videoModel: 'minimax-h3' });
  signGateRequest({ requestPath: req.request_path, decision: 'pass', words: '确认迁入' }, { ...opts, env: signing.envSign });
  const makeDigest = { ok: true, session_id: 'make-migrated', current_route: { harness: 'acp', model: 'gemini-4-neon' } };
  const { key } = packShot(e, { stage: 'final' });
  const a = dispatchQcTemplate(e, { makeDigest });
  assert.equal(a.res.status, 0, a.res.stderr + a.res.stdout);
  const b = dispatchQcTemplate(e, { makeDigest, role: 'qc-b' }).out;
  assert.ok(a.out.secondary);
  assert.notEqual(a.out.vision_path, a.out.secondary.vision_path);
  assert.equal(a.out.secondary.prompt, b.prompt);
  const reg = registerQcWorker(e, { makeDigest, role: 'qc-b', prompt: a.out.secondary.prompt });
  assert.equal(reg.res.status, 0, reg.res.stderr + reg.res.stdout);
  const rec = recordSelfQc(e, { makeDigest, route: 'video-qc-b', vision: perfectVision(key) });
  assert.equal(rec.res.status, 0, rec.res.stderr + rec.res.stdout);
});

for (const mode of ['完整摘要', '截断摘要', '状态消息']) {
  test(`三审：${mode}与真实正文分开核验，登记和收卷一致`, (t) => {
    const e = setupVisionEnv();
    t.after(() => e.cleanup());
    writeProgram(e, 'S06', 1);
    writeTrust(e, defaultTrustedSuites());
    const { key } = packShot(e);
    const { prompt } = dispatchQcTemplate(e).out;
    const folded = prompt.replace(/\s+/g, ' ');
    const summary = mode === '截断摘要' ? folded.slice(0, 160) + '…' : folded;
    const status = { message: '已派单', task: '验片', error: { message: '无' } };
    const verifierDigest = { ...QC_A, ...(mode === '状态消息' ? status : { last_user_ask: summary }) };
    if (mode !== '状态消息') {
      assert.equal(registerQcWorker(e, { verifierDigest }).out.code, 'MISSING_PROMPT_SHA256');
    }
    const reg = registerQcWorker(e, { prompt, verifierDigest, receiptFields: mode === '状态消息' ? status : {} });
    assert.equal(reg.res.status, 0, reg.res.stderr + reg.res.stdout);
    const vision = perfectVision(key);
    const wrong = { ...verifierDigest, last_user_ask: '改' + summary.slice(1) };
    assert.equal(registerQcWorker(e, { prompt, verifierDigest: wrong }).out.code, 'PROMPT_SHA_CONFLICT');
    assert.ok(recordSelfQc(e, { vision, verifierDigest: wrong }).out.reasons.includes('PROMPT_MISMATCH'));
    const rec = recordSelfQc(e, { vision, verifierDigest });
    assert.equal(rec.res.status, 0, rec.res.stderr + rec.res.stdout);
    assert.equal(rec.out.result, 'pass');
  });
}

test('三审：双路已收 A 后 B 连续两人漏检，交主控且保留待收报告', (t) => {
  const e = setupVisionEnv();
  t.after(() => e.cleanup());
  const { key } = packShot(e, { stage: 'final' });
  const promptA = dispatchQcTemplate(e).out.prompt;
  assert.equal(registerQcWorker(e, { prompt: promptA }).res.status, 0);
  const first = recordSelfQc(e, { vision: perfectVision(key) });
  assert.equal(first.out.result, 'pending');
  const file = join(e.filmDir, 'qc/S06/v1/report.json');
  const baseline = readFileSync(file);
  const vision = perfectVision(key);
  Object.assign(vision.items.find(i => i.id === key.canary.item_id), { defects: [], pass: true });
  const { prompt } = dispatchQcTemplate(e, { role: 'qc-b' }).out;
  for (const n of [1, 2]) {
    const verifierDigest = { ...QC_B, session_id: 'qc-b-miss-' + n };
    assert.equal(registerQcWorker(e, { role: 'qc-b', verifierDigest, prompt }).res.status, 0);
    const { res, out } = recordSelfQc(e, { route: 'video-qc-b', verifierDigest, vision });
    assert.equal(res.status, 2);
    assert.equal(out.reason, 'CANARY_MISSED');
    assert.deepEqual(readFileSync(file), baseline);
    assert.equal(out.result, n === 1 ? 'pending' : 'needs_human');
    if (n === 2) assert.equal(out.hand_to_lead, true);
  }
  const report = runVs(['qc', 'report', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--self-qc', '--json'], e.env);
  assert.equal(report.status, 0, report.stderr + report.stdout);
  const result = JSON.parse(report.stdout);
  assert.equal(result.result, 'needs_human');
  assert.equal(result.invalid_streak, 2);
  assert.equal(result.hand_to_lead, true);
});
