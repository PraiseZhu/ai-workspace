import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTrustForCheck } from '../scripts/lib/exam.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { recordVision, synthesizeReport, validateVisionReport } from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { MAKER_MODEL, keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

const VERIFIER = 'claude-opus-5-5';
const VERIFIER_B = 'gemini-4-neon';

function setup() {
  const e = setupVisionEnv();
  const res = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  return { e, key };
}

function record(e, vision, { model = VERIFIER, route = 'video-qc', raw } = {}) {
  const p = join(e.root, `vision-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, raw !== undefined ? raw : JSON.stringify(vision));
  const res = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', p, '--verifier-model', model, '--route', route, '--json'], e.env);
  return { res, out: res.stdout ? JSON.parse(res.stdout) : null };
}

function reportJson(e) {
  return readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json'));
}

function writeProgram(e, extra = {}) {
  const dir = join(e.filmDir, 'qc', 'S06', 'v1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'program.json'), JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [], ...extra }));
}

function writeTrust(e, suites) {
  mkdirSync(join(e.libDir, 'data'), { recursive: true });
  writeFileSync(join(e.libDir, 'data', 'trust.json'), JSON.stringify({ schema: 1, suites }));
}

const TRUSTED_HANDS = {
  kind: 'vision',
  status: 'trusted',
  by_route: {
    'video-qc': { status: 'trusted', model_readback: VERIFIER },
    'video-qc-b': { status: 'trusted', model_readback: VERIFIER_B },
  },
};
const TRUSTED_LIKENESS = { ...TRUSTED_HANDS };
const TRUSTED_GRAIN = { kind: 'program', status: 'trusted' };

test('SC1 合格报告退出码 0；读回模型时标 readback，读不回时报告标 independence: route_only', () => {
  const { e, key } = setup();
  try {
    const ok = record(e, perfectVision(key));
    assert.equal(ok.res.status, 0, ok.res.stdout);
    assert.equal(ok.out.ok, true);
    assert.equal(ok.out.independence, 'readback');
    const r1 = reportJson(e);
    assert.equal(r1.vision[0].independence, 'readback');
    assert.equal(r1.vision[0].canary, 'caught');
    assert.equal(r1.vision[0].codes_ok, true);
    // 主角脸部特写：还差第二位验片员
    assert.equal(r1.result, 'pending');
    assert.deepEqual(r1.awaiting_routes, ['video-qc-b']);

    const unknown = record(e, perfectVision(key), { model: 'unknown', route: 'video-qc-b' });
    assert.equal(unknown.res.status, 0, unknown.res.stdout);
    assert.equal(unknown.out.independence, 'route_only');
    const r2 = reportJson(e);
    assert.equal(r2.vision[1].independence, 'route_only');
    assert.equal(r2.vision[1].model_readback, null);
  } finally {
    e.cleanup();
  }
});

test('SC1 编号抄错 1 个 → 退出码 2、REPORT_INVALID、CODE_MISMATCH；report.json 写 result invalid', () => {
  const { e, key } = setup();
  try {
    const v = perfectVision(key);
    const first = v.items[0];
    first.code = first.code === '9999' ? '1000' : String(Number(first.code) + 1).padStart(4, '0').slice(-4);
    const { res, out } = record(e, v);
    assert.equal(res.status, 2);
    assert.equal(out.code, 'REPORT_INVALID');
    assert.equal(out.reason, 'CODE_MISMATCH');
    assert.deepEqual(out.reasons, ['CODE_MISMATCH']);
    assert.deepEqual(out.details.CODE_MISMATCH, [first.id]);
    const rep = reportJson(e);
    assert.equal(rep.result, 'invalid');
    assert.equal(rep.valid, false);
    assert.equal(rep.invalid_reason, 'CODE_MISMATCH');
    assert.ok(!Number.isNaN(Date.parse(rep.recorded_at)));
  } finally {
    e.cleanup();
  }
});

test('SC1 没判出对照图的具体缺陷 → CANARY_MISSED（报了别的缺陷也不算判出）', () => {
  const { e, key } = setup();
  try {
    const v = perfectVision(key);
    const canary = v.items.find((i) => i.id === key.canary.item_id);
    canary.defects = [];
    canary.pass = true;
    const missed = record(e, v);
    assert.equal(missed.res.status, 2);
    assert.equal(missed.out.code, 'REPORT_INVALID');
    assert.equal(missed.out.reason, 'CANARY_MISSED');

    canary.defects = [{ type: 'grain', where: 'P01-0', note: '颗粒' }];
    canary.pass = false;
    const wrong = record(e, v);
    assert.equal(wrong.res.status, 2);
    assert.equal(wrong.out.reason, 'CANARY_MISSED');
  } finally {
    e.cleanup();
  }
});

test('SC1 验片模型等于这一镜下单时记的 maker_model → NOT_INDEPENDENT（大小写和连字符不同也认）', () => {
  const { e, key } = setup();
  try {
    const { res, out } = record(e, perfectVision(key), { model: 'Nano Banana Pro' });
    assert.equal(MAKER_MODEL, 'nano-banana-pro');
    assert.equal(res.status, 2);
    assert.equal(out.code, 'REPORT_INVALID');
    assert.equal(out.reason, 'NOT_INDEPENDENT');
    assert.equal(out.independence, 'same_as_maker');
    assert.equal(reportJson(e).invalid_reason, 'NOT_INDEPENDENT');
  } finally {
    e.cleanup();
  }
});

test('SC1 格式不对 → BAD_SCHEMA（不是 JSON、缺条目、pack_id 不符、pass 不是布尔）', () => {
  const { e, key } = setup();
  try {
    const notJson = record(e, null, { raw: '{"schema":1, items:' });
    assert.equal(notJson.res.status, 2);
    assert.equal(notJson.out.code, 'REPORT_INVALID');
    assert.equal(notJson.out.reason, 'BAD_SCHEMA');

    const missing = perfectVision(key);
    missing.items = missing.items.filter((i) => i.id === key.canary.item_id);
    const m = record(e, missing);
    assert.equal(m.res.status, 2);
    assert.equal(m.out.reasons[0], 'BAD_SCHEMA');

    const wrongPack = perfectVision(key);
    wrongPack.pack_id = 'ffffffffffff';
    assert.equal(record(e, wrongPack).out.reason, 'BAD_SCHEMA');

    const badPass = perfectVision(key);
    badPass.items[0].pass = 'yes';
    assert.equal(record(e, badPass).out.reason, 'BAD_SCHEMA');
  } finally {
    e.cleanup();
  }
});

test('同一镜连续 2 份无效报告 → 这一镜写「待你看」（needs_human）', () => {
  const { e, key } = setup();
  try {
    const v = perfectVision(key);
    v.items.find((i) => i.id === key.canary.item_id).defects = [];
    assert.equal(record(e, v).res.status, 2);
    assert.equal(reportJson(e).result, 'invalid');
    assert.equal(record(e, v).res.status, 2);
    const rep = reportJson(e);
    assert.equal(rep.result, 'needs_human');
    assert.equal(rep.invalid_streak, 2);
    assert.deepEqual(rep.needs_human, ['vision_report']);
    assert.equal(rep.needs_human_detail[0].label, '待你看');
  } finally {
    e.cleanup();
  }
});

test('合成结论：两位验片都过、考卷都 trusted、读回模型一致、程序检查自动放行 → pass；报出缺陷 → fail', () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    writeTrust(e, { hands: TRUSTED_HANDS, grain: TRUSTED_GRAIN, 'likeness-synth-series': TRUSTED_LIKENESS });
    assert.equal(record(e, perfectVision(key), { model: VERIFIER }).res.status, 0);
    assert.equal(record(e, perfectVision(key), { model: VERIFIER_B, route: 'video-qc-b' }).res.status, 0);
    const rep = reportJson(e);
    assert.equal(rep.result, 'pass', JSON.stringify(rep.needs_human_detail));
    assert.deepEqual(rep.trust, { grain: 'trusted', hands: 'trusted', 'likeness-synth-series': 'trusted' });
    assert.equal(rep.inputs[0].sha256, key.inputs[0].sha256);
    assert.deepEqual(rep.inputs[0].lineage, ['gen']);

    const bad = perfectVision(key, { defectFor: () => [{ type: 'hands', where: 'P0x-3', note: '左手 4 根手指' }] });
    assert.equal(record(e, bad, { model: VERIFIER }).res.status, 0);
    const rep2 = reportJson(e);
    assert.equal(rep2.result, 'fail');
    assert.equal(rep2.defects[0].type, 'hands_count');
  } finally {
    e.cleanup();
  }
});

test('SC6 读回的模型和 trust.json 记的不同 → 该项按 untrusted 处理，结论写「待你看」并附放大裁图', () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    writeTrust(e, { hands: TRUSTED_HANDS, grain: TRUSTED_GRAIN, 'likeness-synth-series': TRUSTED_LIKENESS });
    // video-qc 这次读回的是另一个模型（例如路由换了候选）
    assert.equal(record(e, perfectVision(key), { model: 'gpt-6-3-astra' }).res.status, 0);
    assert.equal(record(e, perfectVision(key), { model: VERIFIER_B, route: 'video-qc-b' }).res.status, 0);
    const rep = reportJson(e);
    assert.equal(rep.result, 'needs_human');
    assert.equal(rep.trust.hands, 'untrusted');
    assert.equal(rep.trust.grain, 'trusted');
    assert.ok(rep.needs_human.includes('hands'));
    const hands = rep.needs_human_detail.find((n) => n.item === 'hands');
    assert.equal(hands.label, '待你看');
    assert.match(hands.reason, /gpt-6-3-astra/);
    assert.ok(hands.crops.length >= 4, '附放大裁图');
    for (const c of hands.crops) {
      assert.match(c, /-[1-4]\.png$/);
      assert.ok(existsSync(join(e.filmDir, c)), `裁图存在：${c}`);
    }
    // 对照图的放大图不当成这一镜的裁图
    const canaryFiles = key.items.find((k) => k.source === 'canary').files;
    for (const c of hands.crops) assert.ok(!canaryFiles.some((f) => c.endsWith(`/${f}`)));
  } finally {
    e.cleanup();
  }
});

test('SC6 resolveTrustForCheck：没考过、考试状态不是 trusted、读不回模型、模型不同都按 untrusted', () => {
  const trust = { suites: { hands: TRUSTED_HANDS, grain: TRUSTED_GRAIN, motion: { kind: 'program', status: 'pending_retest' } } };
  assert.equal(resolveTrustForCheck(trust, 'hands', { route: 'video-qc', modelReadback: 'Claude Opus 5.5' }).status, 'trusted');
  assert.equal(resolveTrustForCheck(trust, 'hands', { route: 'video-qc', modelReadback: VERIFIER_B }).status, 'untrusted');
  assert.equal(resolveTrustForCheck(trust, 'hands', { route: 'video-qc', modelReadback: null }).status, 'untrusted');
  assert.equal(resolveTrustForCheck(trust, 'hands', { route: 'video-qc-b', modelReadback: VERIFIER_B }).status, 'trusted');
  assert.equal(resolveTrustForCheck(trust, 'grain', { route: 'video-qc' }).status, 'trusted');
  assert.equal(resolveTrustForCheck(trust, 'motion', {}).status, 'untrusted');
  assert.equal(resolveTrustForCheck(trust, 'likeness-x', {}).status, 'untrusted');
});

test('validateVisionReport：多处问题时按 BAD_SCHEMA → CODE_MISMATCH → CANARY_MISSED → NOT_INDEPENDENT 列全', () => {
  const key = {
    pack_id: 'p1',
    canary: { item_id: 'P02', defect: 'hands_count' },
    items: [
      { id: 'P01', code: '1234', source: 'input' },
      { id: 'P02', code: '5678', source: 'canary' },
    ],
    question_ids: [],
  };
  const report = {
    schema: 1,
    pack_id: 'p1',
    items: [
      { id: 'P01', code: '1235', defects: [], pass: true },
      { id: 'P02', code: '5678', defects: [], pass: 'x' },
    ],
  };
  const r = validateVisionReport(report, key, { verifierModel: 'm1', makerModels: ['M-1'] });
  assert.deepEqual(r.reasons, ['BAD_SCHEMA', 'CODE_MISMATCH', 'CANARY_MISSED', 'NOT_INDEPENDENT']);
  assert.equal(r.valid, false);
});

test('预审 P1-2：条目 pass:false 却没写缺陷（或 pass:true 却写了缺陷）→ BAD_SCHEMA，不能被合成为 pass', () => {
  const { e, key } = setup();
  try {
    const v = perfectVision(key);
    const input = v.items.find((i) => i.id !== key.canary.item_id);
    input.pass = false;
    input.defects = [];
    input.hands = [{ where: '左手', fingers: 4 }];
    const r = record(e, v);
    assert.equal(r.res.status, 2);
    assert.equal(r.out.reason, 'BAD_SCHEMA');
    assert.equal(reportJson(e).result, 'invalid');

    const v2 = perfectVision(key);
    v2.items.find((i) => i.id !== key.canary.item_id).defects = [{ type: 'hands_count' }];
    assert.equal(record(e, v2).out.reason, 'BAD_SCHEMA');
  } finally {
    e.cleanup();
  }
});

test('预审 P1-3：qc pack --force 重出包后，旧包的验片记录作废，不凑数、不错挂缺陷', () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    assert.equal(record(e, perfectVision(key), { model: VERIFIER }).res.status, 0);
    const re = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--force', '--json'], e.env);
    assert.equal(re.status, 0, re.stdout);
    const key2 = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    assert.notEqual(key2.pack_id, key.pack_id);
    assert.equal(record(e, perfectVision(key2), { model: VERIFIER_B, route: 'video-qc-b' }).res.status, 0);
    const rep = reportJson(e);
    assert.equal(rep.pack_id, key2.pack_id);
    assert.equal(rep.result, 'pending', '旧包的 video-qc 记录不算');
    assert.deepEqual(rep.awaiting_routes, ['video-qc']);
    assert.deepEqual(rep.defects, []);
    // 旧包报告用旧包号，再交一份也是 BAD_SCHEMA
    assert.equal(record(e, perfectVision(key), { model: VERIFIER }).out.reason, 'BAD_SCHEMA');
  } finally {
    e.cleanup();
  }
});

test('预审 P1-4：题目答「不过」按题目来源归到缺陷表 id，多题不过都保留，repair plan 能接着规划', async () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    const q = readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'pack', 'questions.json'));
    const handsQ = q.questions.find((x) => x.source === 'hands.count');
    const styleQ = q.questions.find((x) => x.source === 'style.flat_cel');
    assert.ok(handsQ && styleQ);
    const v = perfectVision(key, { defectFor: () => [{ type: 'hands_count', where: 'P-3', note: '4 根' }] });
    // 新包答「不过」要写出不满足的本镜条目（items）
    const inputId = key.items.find((k) => k.source === 'input').id;
    for (const a of v.answers) if (a.id === handsQ.id || a.id === styleQ.id) Object.assign(a, { pass: false, items: [inputId] });
    assert.equal(record(e, v).res.status, 0);
    assert.equal(record(e, perfectVision(key), { model: VERIFIER_B, route: 'video-qc-b' }).res.status, 0);
    const rep = reportJson(e);
    assert.equal(rep.result, 'fail');
    const qTypes = rep.defects.filter((d) => d.question).map((d) => d.type).sort();
    assert.deepEqual(qTypes, ['hands_count', 'style_drift']);
    const { planRepair } = await import('../scripts/lib/repair.mjs');
    const plan = planRepair(e.filmDir, 'S06');
    assert.ok(plan, 'repair plan 不抛 NEW_DEFECT_TYPE');
  } finally {
    e.cleanup();
  }
});

test('预审 P2-5：出包后契约改了，report.json 仍记出包时的契约指纹（下单门禁才能拦 CONTRACT_CHANGED）', () => {
  const { e, key } = setup();
  try {
    const shotsPath = join(e.filmDir, 'shots.json');
    const shots = readJson(shotsPath);
    shots.shots.find((s) => s.id === 'S06').must_keep.push('新增一条要求');
    writeFileSync(shotsPath, JSON.stringify(shots));
    assert.equal(record(e, perfectVision(key)).res.status, 0);
    assert.equal(reportJson(e).contract_sha256, key.contract_sha256);
  } finally {
    e.cleanup();
  }
});

test('预审 P2-7：考卷清单省略 defect 字段时，对照图缺陷按考卷默认（hands → hands_count）', () => {
  const e = setupVisionEnv();
  try {
    const mp = join(e.libDir, 'data', 'exam-manifest.json');
    const m = readJson(mp);
    delete m.suites.hands.defect;
    delete m.suites.hands.kind;
    writeFileSync(mp, JSON.stringify(m));
    assert.equal(runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env).status, 0);
    const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    assert.equal(key.canary.defect, 'hands_count');
    assert.equal(record(e, perfectVision(key)).res.status, 0);
  } finally {
    e.cleanup();
  }
});

test('合并前审 P2-5：脸部特写镜头的 hands 要核对两条路由的读回模型，video-qc-b 换了模型也按 untrusted', () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    // likeness 的 video-qc-b 考试时就是 gpt-x，这一项保持 trusted；hands 的 video-qc-b 考试时是 gemini
    const likeness = { ...TRUSTED_HANDS, by_route: { ...TRUSTED_HANDS.by_route, 'video-qc-b': { status: 'trusted', model_readback: 'gpt-x' } } };
    writeTrust(e, { hands: TRUSTED_HANDS, grain: TRUSTED_GRAIN, 'likeness-synth-series': likeness });
    assert.equal(record(e, perfectVision(key), { model: VERIFIER }).res.status, 0);
    assert.equal(record(e, perfectVision(key), { model: 'gpt-x', route: 'video-qc-b' }).res.status, 0);
    const rep = reportJson(e);
    assert.equal(rep.trust['likeness-synth-series'], 'trusted');
    assert.equal(rep.trust.hands, 'untrusted', 'video-qc-b 读回 gpt-x，和 hands 考试时的 gemini 不同');
    assert.equal(rep.result, 'needs_human');
    assert.match(rep.needs_human_detail.find((n) => n.item === 'hands').reason, /gpt-x/);
  } finally {
    e.cleanup();
  }
});

test('合并前审 P2-7：qc pack --force 重出包时，旧包的 report.json 和验片记录挪进 superseded/<旧包号>/，下单门禁读不到旧 pass', () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    writeTrust(e, { hands: TRUSTED_HANDS, grain: TRUSTED_GRAIN, 'likeness-synth-series': TRUSTED_LIKENESS });
    assert.equal(record(e, perfectVision(key), { model: VERIFIER }).res.status, 0);
    assert.equal(record(e, perfectVision(key), { model: VERIFIER_B, route: 'video-qc-b' }).res.status, 0);
    assert.equal(reportJson(e).result, 'pass');
    const aDir = join(e.filmDir, 'qc', 'S06', 'v1');
    const re = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--force', '--json'], e.env);
    assert.equal(re.status, 0, re.stdout);
    const out = JSON.parse(re.stdout);
    assert.equal(existsSync(join(aDir, 'report.json')), false, '旧包的 report.json 不能留在原处');
    assert.equal(existsSync(join(aDir, 'vision-records.jsonl')), false);
    const old = join(aDir, 'superseded', key.pack_id);
    assert.equal(out.superseded.dir, `superseded/${key.pack_id}`);
    assert.equal(readJson(join(old, 'report.json')).pack_id, key.pack_id);
    assert.ok(existsSync(join(old, 'vision-records.jsonl')));
    assert.ok(existsSync(join(old, 'vision-1.json')));
    // 新包交第一份报告，记录从 vision-1 重新开始，不覆盖旧文件
    const key2 = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
    assert.equal(record(e, perfectVision(key2), { model: VERIFIER }).res.status, 0);
    assert.equal(reportJson(e).pack_id, key2.pack_id);
    assert.equal(reportJson(e).result, 'pending');
    assert.equal(readJson(join(old, 'report.json')).pack_id, key.pack_id);
  } finally {
    e.cleanup();
  }
});

test('#375 两条验片路由即使各自考试通过，读回同一模型仍须人工看', () => {
  const { e, key } = setup();
  try {
    writeProgram(e);
    const same = structuredClone(TRUSTED_HANDS);
    same.by_route['video-qc'].model_readback = VERIFIER_B;
    writeTrust(e, { hands: same, grain: TRUSTED_GRAIN, 'likeness-synth-series': same });
    for (const route of ['video-qc', 'video-qc-b']) {
      assert.equal(record(e, perfectVision(key), { model: VERIFIER_B, route }).res.status, 0);
    }
    const report = reportJson(e);
    assert.equal(report.result, 'needs_human');
    assert.ok(report.needs_human.includes('same_verifier'));
  } finally {
    e.cleanup();
  }
});

test('#530 旧片带 --digests 登记 video-qc-b 验片报告时校验独立性与模型一致', () => {
  const { e, key } = setup();
  try {
    const p = join(e.root, 'vision-qcb.json');
    writeFileSync(p, JSON.stringify(perfectVision(key)));
    const digestsFile = join(e.root, 'digests-qcb.json');
    writeFileSync(digestsFile, JSON.stringify({
      make: { ok: true, session_id: 's-make', current_route: { harness: 'acp', model: 'gemini-4-neon' } },
      qc_b: { ok: true, session_id: 's-qcb', current_route: { harness: 'pi', model: 'meta/muse-ember-1.1' } },
    }));
    const ok = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', p, '--verifier-model', 'meta/muse-ember-1.1', '--route', 'video-qc-b', '--digests', digestsFile, '--json'], e.env);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const out = JSON.parse(ok.stdout);
    assert.equal(out.record.crew.qc_b.session_id, 's-qcb');
    assert.equal(out.result, 'pending');
    assert.deepEqual(out.report.awaiting_routes, ['video-qc']);

    const mismatch = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', p, '--verifier-model', 'gemini-helium', '--route', 'video-qc-b', '--digests', digestsFile, '--json'], e.env);
    assert.equal(mismatch.status, 2);
    assert.equal(JSON.parse(mismatch.stdout).code, 'NOT_INDEPENDENT');
  } finally {
    e.cleanup();
  }
});

for (const [target, remainingDefect] of [[0], [1], [2], [1, true]]) {
  test(`SC1/3/4 作废第 ${target + 1} 份后${remainingDefect ? '剩余卷报缺陷仍失败' : '保留两份通过卷'}，原登记不变`, t => {
    const { e, key } = setup();
    t.after(() => e.cleanup());
    const model = 'meta/muse-ember-1.1';
    const trusted = { kind: 'vision', status: 'trusted', by_route: { 'video-qc-b': { status: 'trusted', model_readback: model } } };
    writeTrust(e, { hands: trusted, 'likeness-synth-series': trusted, grain: TRUSTED_GRAIN, motion: TRUSTED_GRAIN });
    writeProgram(e);
    const receipt = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
    const make = receipt('maker', 'acp', 'gemini-4-neon');
    const lead = receipt('leader', 'codex', 'gpt-6.3-astra');
    const seats = [0, 1, 2].map(i => receipt('reader-' + i, 'pi', model));
    const common = { filmDir: e.filmDir, env: e.env, shotId: 'S06', attempt: 1 };
    const dir = join(e.filmDir, 'qc/S06/v1');
    const visionPath = join(e.root, 'input.json');
    for (const [i, qc_b] of seats.entries()) {
      const v = perfectVision(key);
      if (i === target || (remainingDefect && i === 0)) {
        const item = v.items.find(x => x.id !== key.canary.item_id);
        item.pass = false;
        item.defects = [{ type: 'grain', where: item.id, note: '颗粒' + i }];
      }
      writeFileSync(visionPath, JSON.stringify(v));
      const { record } = recordVision({ ...common, visionPath, verifierModel: model, route: 'video-qc-b', digests: { make, qc_b } });
      assert.equal(record.valid, true);
    }
    const hashes = () => ['vision-1.json', 'vision-2.json', 'vision-3.json', 'vision-records.jsonl'].map(f => sha256File(join(dir, f)));
    const before = hashes();
    const save = (file, data) => {
      const path = join(e.filmDir, file);
      writeFileSync(path, JSON.stringify(data));
      return sha256File(path);
    };
    const base = { schema: 1, shot: 'S06', attempt: 1, pack_id: key.pack_id };
    const args = {
      ...common,
      policy: { dual_qc_shots: ['S06'], same_model_arbiter_shots: ['S06'], hand_correction_shots: [] },
      digests: { make, lead, qc_b: seats.filter((_, i) => i !== target) },
      arbiterPath: 'arb.json', arbiterSha256: save('arb.json', { ...base, verdict: 'pass' }),
    };
    if (target === 1) assert.equal(synthesizeReport(args).report.result, 'fail');
    const doc = {
      ...base, reason: '复核未见颗粒', session_id: seats[target].session_id, lead_session_id: lead.session_id,
      vision_sha256: before[target], evidence_file: 'check.json', evidence_sha256: save('check.json', { checked: true }),
    };
    const voidRuling = { file: 'void.json', sha256: save('void.json', doc) };
    const { report } = synthesizeReport({ ...args, voidRuling });
    assert.equal(report.result, remainingDefect ? 'fail' : 'pass', JSON.stringify(report.needs_human_detail));
    if (remainingDefect) assert.equal(report.defects[0].note, '颗粒0');
    assert.deepEqual(report.vision.map(v => v.selected), seats.map((_, i) => i !== target));
    assert.equal(report.voided.original_result, 'fail');
    assert.equal(report.voided.original_defects[0].note, '颗粒' + target);
    assert.equal(report.voided.ruling_sha256, voidRuling.sha256);
    for (const field of ['session_id', 'vision_sha256', 'reason', 'evidence_sha256']) assert.equal(report.voided[field], doc[field]);
    assert.deepEqual(hashes(), before);
  });
}
