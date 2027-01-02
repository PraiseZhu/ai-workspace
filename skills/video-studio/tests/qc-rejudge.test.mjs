import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { readJsonFile, sha256File } from '../scripts/lib/film.mjs';
import {
  QC_REJUDGE_HELP,
  rebuildIntentScopeChoices,
  rejudgeVisionManifest,
} from '../scripts/lib/qc-rejudge.mjs';
import {
  buildQcPack,
  createImage,
  filmKey,
  questionChoices,
  validateVisionReport,
  writePng,
} from '../scripts/lib/qc-vision.mjs';
import { runVs } from './fixtures/helpers.mjs';
import { keyPath, perfectVision, setupVisionEnv } from './fixtures/vision/make-vision.mjs';

function snapshotTree(rootDir) {
  const map = new Map();
  if (!existsSync(rootDir)) return map;
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).split(sep).join('/');
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const buf = readFileSync(full);
        map.set(rel, {
          bytes: buf.length,
          sha256: createHash('sha256').update(buf).digest('hex'),
        });
      }
    }
  };
  walk(rootDir);
  return new Map([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * 构造真实双端多时刻验片包夹具：
 * 1. 用正式 buildQcPack 出包，原生生成带契约题与意图题的 intent_scope.choices 作为真值基准；
 * 2. 将磁盘 key.json 中的 intent_scope.choices 删除，模拟历史旧验片包。
 */
function setupLegacyPackFixture(prefix = 'vs-rejudge-') {
  const envCtx = setupVisionEnv(prefix, []);
  const { filmDir, libDir, env } = envCtx;

  const shotsPath = join(filmDir, 'shots.json');
  const shotsDoc = readJsonFile(shotsPath, 'shots.json');
  const s06 = shotsDoc.shots.find((s) => s.id === 'S06');
  const ordersPath = join(filmDir, 'orders.jsonl');
  writeFileSync(ordersPath, '', 'utf8');

  const framePaths = {};
  const boardImages = [];
  for (const [slot, rgb] of [
    ['first', [64, 48, 40]],
    ['last', [154, 180, 206]],
  ]) {
    const img = createImage(320, 180);
    for (let i = 0; i < img.data.length; i += 3) img.data.set(rgb, i);
    const file = `${slot}.png`;
    framePaths[slot] = join(filmDir, file);
    writePng(framePaths[slot], img);
    const sha256 = sha256File(framePaths[slot]);
    const refPath = join(filmDir, 'v1', 'board', file);
    writePng(refPath, img);
    boardImages.push({ file, sha256 });
    s06.targets[slot === 'first' ? 'hero_image' : 'last_image'] = `v1/board/${file}`;
    appendFileSync(
      ordersPath,
      `${JSON.stringify({
        type: 'collect',
        source: 'collect',
        slot,
        shot: 'S06',
        step: slot === 'first' ? 'upscale_4k' : 'polish_sunburst',
        path: file,
        sha256,
      })}\n`,
      'utf8',
    );
  }

  Object.assign(s06, {
    mode: 'A',
    frames: 'first_last',
    face_closeup: false,
    characters: [],
    source_nodes: ['T01', 'T02'],
    props: [{ name: '铜铃手链' }],
    must_keep: ['纸船靠岸。岸边摆着铜铃手链。', '窗外飘雪。'],
    never: ['室内厅堂桌上不得出现现代塑料瓶'],
    intentional: ['远山起雾。船夫摇橹离岸。'],
  });
  writeFileSync(shotsPath, `${JSON.stringify(shotsDoc, null, 2)}\n`, 'utf8');

  const approvedPath = join(filmDir, 'v1', 'approved.json');
  writeFileSync(approvedPath, `${JSON.stringify({ frames: { data: [{ id: 'S06', images: boardImages }] } })}\n`, 'utf8');
  const approvedSha = sha256File(approvedPath);
  writeFileSync(
    join(filmDir, 'legacy-migration.json'),
    `${JSON.stringify({ sources: { board: { approved_sha256: approvedSha } } })}\n`,
    'utf8',
  );

  const attemptDir = join(filmDir, 'qc', 'S06', 'v1');
  mkdirSync(attemptDir, { recursive: true });
  writeFileSync(
    join(attemptDir, 'program.json'),
    `${JSON.stringify(
      {
        schema: 1,
        shot: 'S06',
        attempt: 1,
        kind: 'keyframe',
        endpoint: 'first',
        reference: {
          endpoint: 'first',
          source: 'v1/board/first.png',
          sha256: boardImages[0].sha256,
          approved_file: 'v1/approved.json',
          approved_sha256: approvedSha,
        },
        pass: true,
        auto_pass: false,
        defects: [],
        suspicious_frames: [],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const packRes = buildQcPack({
    filmDir,
    shotId: 'S06',
    attempt: 1,
    kind: 'keyframe',
    endpoint: 'first',
    images: [framePaths.first],
    env,
  });

  const kPath = keyPath(libDir, filmKey(filmDir), 'S06', 1);
  const freshKey = readJsonFile(kPath, 'key.json');
  assert.ok(freshKey.intent_scope?.choices, '新出包应原生含 intent_scope.choices');
  assert.ok(
    Array.isArray(freshKey.intent_scope.contract_ids) && freshKey.intent_scope.contract_ids.length > 0,
    '新出包应原生含 contract_ids',
  );

  const expectedChoices = structuredClone(freshKey.intent_scope.choices);
  const contractQId = freshKey.intent_scope.contract_ids.find((id) =>
    String(freshKey.intent_scope.text[id] || '').includes('铜铃手链'),
  );
  const signedFrameQId = freshKey.intent_scope.contract_ids.find((id) =>
    String(freshKey.intent_scope.text[id] || '').includes('窗外飘雪'),
  );
  const intentQId = freshKey.intent_scope.ids.find((id) => !freshKey.intent_scope.contract_ids.includes(id));
  assert.ok(contractQId, '应包含带道具名称的契约题');
  assert.ok(signedFrameQId, '应包含无对象名的契约题（signed_frame）');
  assert.ok(intentQId, '应包含分镜意图题');

  // 删除 key.json 中的 intent_scope.choices，模拟历史旧验片包
  const legacyKey = structuredClone(freshKey);
  delete legacyKey.intent_scope.choices;
  writeFileSync(kPath, `${JSON.stringify(legacyKey, null, 2)}\n`, 'utf8');

  // 写入原历史答卷、vision-records.jsonl 与 report.json，供 SC2 验证逐字节不变
  const legacyVisionPath = join(attemptDir, 'vision-1.json');
  writeFileSync(legacyVisionPath, `${JSON.stringify(perfectVision(legacyKey), null, 2)}\n`, 'utf8');
  writeFileSync(
    join(attemptDir, 'vision-records.jsonl'),
    `${JSON.stringify({ seq: 1, pack_id: legacyKey.pack_id, valid: false, reasons: ['BAD_SCHEMA'] })}\n`,
    'utf8',
  );
  writeFileSync(
    join(attemptDir, 'report.json'),
    `${JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, result: 'pending', valid: false }, null, 2)}\n`,
    'utf8',
  );

  return {
    ...envCtx,
    packRes,
    keyFile: kPath,
    freshKey,
    legacyKey,
    expectedChoices,
    contractQId,
    signedFrameQId,
    intentQId,
    legacyVisionRel: 'qc/S06/v1/vision-1.json',
    legacyVisionPath,
    legacyVisionSha: sha256File(legacyVisionPath),
  };
}

function makeNumberedNaAnswer(
  key,
  choices,
  { contractQId, signedFrameQId, intentQId },
  { missCanary = false, basisOverride = null } = {},
) {
  const report = perfectVision(key);
  report.choice_version = 1;
  if (missCanary) {
    for (const item of report.items) {
      if (item.id === key.canary.item_id) {
        item.defects = [];
        item.pass = true;
      }
    }
  }
  const cc = choices[contractQId];
  const sc = choices[signedFrameQId];
  const ic = choices[intentQId];
  const contractSentence = cc.sentences.find((s) => s.text.includes('铜铃手链'));
  const contractObj = cc.objects.find((o) => o.sentence_id === contractSentence.id && o.text === '铜铃手链');
  const defaultContractBasis = {
    sentence_id: contractSentence.id,
    moment_id: cc.moments[0].id,
    reference_id: cc.references[0].id,
    object_ids: [contractObj.id],
  };
  const signedFrameSentence = sc.sentences.find((s) => s.text.includes('窗外飘雪'));
  const signedFrameObj = sc.objects.find(
    (o) => o.sentence_id === signedFrameSentence.id && o.kind === 'signed_frame',
  );
  for (const ans of report.answers) {
    if (ans.id === contractQId) {
      ans.applicable = false;
      ans.pass = true;
      ans.items = [];
      ans.note = '首帧尚未出现';
      ans.basis = basisOverride ? { ...defaultContractBasis, ...basisOverride } : defaultContractBasis;
    } else if (ans.id === signedFrameQId) {
      ans.applicable = false;
      ans.pass = true;
      ans.items = [];
      ans.note = '本刻未飘雪';
      ans.basis = {
        sentence_id: signedFrameSentence.id,
        moment_id: sc.moments[0].id,
        reference_id: sc.references[0].id,
        object_ids: [signedFrameObj.id],
      };
    } else if (ans.id === intentQId) {
      ans.applicable = false;
      ans.pass = true;
      ans.items = [];
      ans.note = '属另一时刻';
      ans.basis = {
        sentence_id: ic.sentences[0].id,
        moment_id: ic.moments[0].id,
      };
    }
  }
  return report;
}

test('SC1 questionChoices 已从 qc-vision.mjs 导出，旧包重建选项与真实新出包逐项相同', (t) => {
  assert.equal(typeof questionChoices, 'function', 'qc-vision.mjs 必须导出 questionChoices');

  const fx = setupLegacyPackFixture('vs-rejudge-sc1-rebuild-');
  t.after(fx.cleanup);

  assert.equal(fx.legacyKey.intent_scope.choices, undefined, '旧包磁盘 key.json 不应含 intent_scope.choices');

  // 未重建前直接拿旧 key 调 validateVisionReport 会因缺 choices 拒收编号卷
  const validNumbered = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx);
  const rawCheck = validateVisionReport(validNumbered, fx.legacyKey);
  assert.equal(rawCheck.valid, false);
  assert.deepEqual(rawCheck.reasons, ['BAD_SCHEMA']);

  // 按原 pack_id 重建选项，必须与真实 buildQcPack 原生生成的 intent_scope.choices 逐项相同
  const shot = readJsonFile(join(fx.filmDir, 'shots.json'), 'shots.json').shots.find((s) => s.id === 'S06');
  const rebuilt = rebuildIntentScopeChoices(fx.legacyKey, { shot });
  assert.equal(rebuilt.rebuilt, true);
  assert.deepEqual(rebuilt.rebuilt_question_ids, fx.legacyKey.intent_scope.ids);
  assert.deepEqual(rebuilt.key.intent_scope.choices, fx.expectedChoices);
  // 确认未原地修改入参
  assert.equal(fx.legacyKey.intent_scope.choices, undefined);

  // 重建后再调正式 validateVisionReport，编号卷应通过
  const afterCheck = validateVisionReport(validNumbered, rebuilt.key);
  assert.equal(afterCheck.valid, true, JSON.stringify(afterCheck));
  assert.deepEqual(afterCheck.reasons, []);
  assert.equal(afterCheck.canary, 'caught');
});

test('SC1 离线重判正常卷、对照题漏检卷与三类编号反例（CLI + lib）', (t) => {
  const fx = setupLegacyPackFixture('vs-rejudge-sc1-cli-');
  t.after(fx.cleanup);

  const validReport = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx);
  const canaryMissedReport = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx, {
    missCanary: true,
  });

  // 三类编号反例：编号不在本题选项里、编号属于别的包、缺编号
  const ceWrongOption = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx, {
    basisOverride: { object_ids: [`${fx.legacyKey.pack_id}:${fx.contractQId}:S2M1O99`] },
  });
  const ceOtherPack = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx, {
    basisOverride: { object_ids: [`other-pack-999:${fx.contractQId}:S2M1O1`] },
  });
  const ceMissingId = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx, {
    basisOverride: { object_ids: [] },
  });

  const extDir = join(fx.root, 'external');
  mkdirSync(extDir, { recursive: true });
  const validReportPath = join(extDir, 'valid-report.json');
  writeFileSync(validReportPath, `${JSON.stringify(validReport, null, 2)}\n`, 'utf8');

  const manifestPath = join(extDir, 'manifest.json');
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        schema: 1,
        items: [
          {
            id: 'ans-valid',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: validReportPath,
            report_sha256: sha256File(validReportPath),
          },
          {
            id: 'ans-canary-missed',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: canaryMissedReport,
          },
        ],
        counterexamples: [
          {
            id: 'ce-wrong-option',
            label: '编号不在本题选项里',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: ceWrongOption,
            expected_reason: 'BAD_SCHEMA',
          },
          {
            id: 'ce-other-pack',
            label: '编号属于别的包',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: ceOtherPack,
            expected_reason: 'BAD_SCHEMA',
          },
          {
            id: 'ce-missing-id',
            label: '缺编号',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: ceMissingId,
            expected_reason: 'BAD_SCHEMA',
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const cli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', manifestPath, '--json'], fx.env);
  assert.equal(cli.status, 0, `stderr=${cli.stderr}\nstdout=${cli.stdout}`);
  const out = JSON.parse(cli.stdout);

  assert.equal(out.ok, true);
  assert.equal(out.mode, 'readonly');
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.valid, 1);
  assert.equal(out.summary.invalid, 1);
  assert.equal(out.summary.canary_caught, 1);
  assert.equal(out.summary.canary_missed, 1);
  assert.equal(out.summary.rebuilt_choices_count, 2);
  assert.deepEqual(out.summary.reasons, { CANARY_MISSED: 1 });

  const r0 = out.results.find((r) => r.id === 'ans-valid');
  const r1 = out.results.find((r) => r.id === 'ans-canary-missed');
  assert.equal(r0.valid, true);
  assert.deepEqual(r0.reasons, []);
  assert.equal(r0.choices_rebuilt, true);
  assert.equal(r1.valid, false);
  assert.deepEqual(r1.reasons, ['CANARY_MISSED']);

  assert.equal(out.counterexample_summary.total, 3);
  assert.equal(out.counterexample_summary.rejected, 3);
  assert.equal(out.counterexample_summary.accepted, 0);
  assert.equal(out.counterexample_summary.all_rejected, true);
  assert.match(out.counterexamples[0].details.BAD_SCHEMA.join(), /错对象/);
  assert.match(out.counterexamples[1].details.BAD_SCHEMA.join(), /其他镜头或包的编号/);
  assert.match(out.counterexamples[2].details.BAD_SCHEMA.join(), /缺编号/);

  // 若反例竟然被判有效，命令必须退出非零（防漏放）
  const badCeManifest = join(extDir, 'bad-ce.json');
  writeFileSync(
    badCeManifest,
    `${JSON.stringify(
      {
        schema: 1,
        items: [
          {
            id: 'ans-valid',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: validReport,
          },
        ],
        counterexamples: [
          {
            id: 'ce-actually-valid',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: validReport,
            expected_reason: 'BAD_SCHEMA',
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const badCeCli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', badCeManifest, '--json'], fx.env);
  assert.equal(badCeCli.status, 2);
  const badCeOut = JSON.parse(badCeCli.stdout);
  assert.equal(badCeOut.ok, false);
  assert.equal(badCeOut.code, 'COUNTEREXAMPLE_NOT_REJECTED');
  assert.equal(badCeOut.counterexample_summary.accepted, 1);
  assert.equal(badCeOut.counterexample_summary.all_rejected, false);
});

test('SC2 运行前后片子目录、验片包、判卷清单库、记录与答卷逐字节不变', (t) => {
  const fx = setupLegacyPackFixture('vs-rejudge-sc2-readonly-');
  t.after(fx.cleanup);

  const validReport = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx);
  const extDir = join(fx.root, 'ext-ro');
  mkdirSync(extDir, { recursive: true });
  const reportFile = join(extDir, 'converted-1.json');
  writeFileSync(reportFile, `${JSON.stringify(validReport, null, 2)}\n`, 'utf8');
  const manifestPath = join(extDir, 'manifest.json');
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        schema: 1,
        items: [
          {
            id: 'ro-1',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: reportFile,
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const filmBefore = snapshotTree(fx.filmDir);
  const libBefore = snapshotTree(fx.libDir);
  const extBefore = snapshotTree(extDir);

  const cli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', manifestPath, '--json'], fx.env);
  assert.equal(cli.status, 0, cli.stderr);

  const filmAfter = snapshotTree(fx.filmDir);
  const libAfter = snapshotTree(fx.libDir);
  const extAfter = snapshotTree(extDir);

  assert.deepEqual(
    [...filmAfter.entries()],
    [...filmBefore.entries()],
    '片子目录含 vision-records.jsonl / report.json / pack / 答卷必须逐字节不变',
  );
  assert.deepEqual([...libAfter.entries()], [...libBefore.entries()], '判卷清单库 key.json 必须逐字节不变');
  assert.deepEqual([...extAfter.entries()], [...extBefore.entries()], '外部清单与答卷文件必须逐字节不变');
});

test('SC2 清单项缺包、pack_id 对不上、答卷 SHA-256 对不上或 report 不存在时退出非零并逐项列出，不输出部分汇总', (t) => {
  const fx = setupLegacyPackFixture('vs-rejudge-sc2-reject-');
  t.after(fx.cleanup);

  const validReport = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx);
  const extDir = join(fx.root, 'ext-bad');
  mkdirSync(extDir, { recursive: true });
  const manifestPath = join(extDir, 'bad-manifest.json');
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        schema: 1,
        items: [
          {
            // 合法项混在其中，也不应输出部分汇总冒充全量
            id: 'good-entry',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: validReport,
          },
          {
            id: 'missing-pack',
            shot: 'S06',
            attempt: 9,
            pack_id: 'nonexistent-pack',
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: validReport,
          },
          {
            id: 'wrong-pack-id',
            shot: 'S06',
            attempt: 1,
            pack_id: 'wrong-pack-id-000',
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: validReport,
          },
          {
            id: 'wrong-sha256',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: '0'.repeat(64),
            report: validReport,
          },
          {
            id: 'missing-report-field',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
          },
          {
            id: 'missing-report-file',
            shot: 'S06',
            attempt: 1,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: 'does-not-exist-report.json',
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const filmBefore = snapshotTree(fx.filmDir);
  const libBefore = snapshotTree(fx.libDir);

  const cli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', manifestPath, '--json'], fx.env);
  assert.equal(cli.status, 2);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'REJUDGE_INPUT_INVALID');
  assert.equal(out.summary, undefined, '预检失败时不得输出 summary 冒充全量');
  assert.equal(out.results, undefined, '预检失败时不得输出部分 results');

  const codesById = new Map();
  for (const err of out.errors) {
    const list = codesById.get(err.id) || [];
    list.push(err.code);
    codesById.set(err.id, list);
  }
  assert.ok(
    codesById.get('missing-pack')?.some((c) => c === 'PACK_KEY_NOT_FOUND' || c === 'PACK_NOT_FOUND'),
    `missing-pack 应报缺包：${JSON.stringify(out.errors)}`,
  );
  assert.ok(codesById.get('wrong-pack-id')?.includes('PACK_ID_MISMATCH'));
  assert.ok(codesById.get('wrong-sha256')?.includes('VISION_SHA256_MISMATCH'));
  assert.ok(codesById.get('missing-report-field')?.includes('REPORT_NOT_FOUND'));
  assert.ok(codesById.get('missing-report-file')?.includes('REPORT_NOT_FOUND'));
  assert.equal(codesById.has('good-entry'), false);

  // 文本模式同样退出非零并逐项列出
  const textCli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', manifestPath], fx.env);
  assert.equal(textCli.status, 2);
  assert.match(textCli.stderr, /REJUDGE_INPUT_INVALID/);
  assert.match(textCli.stderr, /missing-pack/);
  assert.match(textCli.stderr, /wrong-pack-id/);
  assert.match(textCli.stderr, /wrong-sha256/);
  assert.match(textCli.stderr, /missing-report-field/);
  assert.match(textCli.stderr, /missing-report-file/);

  // 失败路径同样严格只读
  assert.deepEqual([...snapshotTree(fx.filmDir).entries()], [...filmBefore.entries()]);
  assert.deepEqual([...snapshotTree(fx.libDir).entries()], [...libBefore.entries()]);

  // 直接调 lib 也给出同样的失败结构
  const direct = rejudgeVisionManifest({ filmDir: fx.filmDir, inputPath: manifestPath, env: fx.env });
  assert.equal(direct.ok, false);
  assert.equal(direct.exitCode, 2);
  assert.equal(direct.summary, undefined);
});

test('SC1/SC2 边界形态：末帧三时刻 + 目标角色名、已有 choices 保留、非 Q<数字> 兜底与缺 pack 目录拒收', (t) => {
  const fx = setupLegacyPackFixture('vs-rejudge-edge-');
  t.after(fx.cleanup);

  // 1. 末帧三时刻 + 目标角色名（不依赖磁盘已存在 choices）
  const lastKey = structuredClone(fx.legacyKey);
  lastKey.endpoint = 'last';
  lastKey.target_characters = [{ id: 'CHAR_X', name: '小满' }];
  lastKey.reference.endpoint = 'last';
  lastKey.reference.pack_file = 'reference-storyboard-last.png';
  lastKey.intent_scope = {
    ids: ['Q01', 'CUSTOM_INTENT'],
    nodes: ['T01', 'T02', 'T03'],
    text: {
      Q01: '小满提起铜铃手链。',
      CUSTOM_INTENT: '窗外飘雪。',
    },
    contract_ids: ['Q01'],
  };
  const rebuiltLast = rebuildIntentScopeChoices(lastKey, {
    shot: { id: 'S06', props: [{ name: '铜铃手链' }], source_nodes: ['T01', 'T02', 'T03'] },
  });
  assert.equal(rebuiltLast.rebuilt, true);
  assert.deepEqual(
    rebuiltLast.key.intent_scope.choices.Q01.moments.map((m) => m.node),
    ['T01', 'T02'],
    '末帧应列出除末刻 T03 外的 T01、T02',
  );
  assert.deepEqual(
    [...new Set(rebuiltLast.key.intent_scope.choices.Q01.objects.map((o) => o.text))],
    ['小满', '铜铃手链'],
    '应识别目标角色名与本镜道具名',
  );
  assert.equal(
    rebuiltLast.key.intent_scope.choices.CUSTOM_INTENT.sentences[0].id,
    `${lastKey.pack_id}:CUSTOM_INTENT:S1`,
  );

  // 2. 已有完整 intent_scope.choices 的新包不再重复重建
  const alreadyHas = rebuildIntentScopeChoices(fx.freshKey);
  assert.equal(alreadyHas.rebuilt, false);
  assert.deepEqual(alreadyHas.rebuilt_question_ids, []);
  assert.deepEqual(alreadyHas.key.intent_scope.choices, fx.expectedChoices);

  // 3. key.json 存在但片子内 pack/questions.json 缺失时必须报 PACK_NOT_FOUND
  const missingPackManifest = join(fx.root, 'missing-pack-dir.json');
  const kPathV2 = keyPath(fx.libDir, filmKey(fx.filmDir), 'S06', 2);
  mkdirSync(join(kPathV2, '..'), { recursive: true });
  writeFileSync(
    kPathV2,
    `${JSON.stringify({ ...fx.legacyKey, attempt: 2, pack_dir: 'qc/S06/v2/pack' }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(
    missingPackManifest,
    `${JSON.stringify(
      {
        schema: 1,
        items: [
          {
            id: 'pack-dir-missing',
            shot: 'S06',
            attempt: 2,
            pack_id: fx.legacyKey.pack_id,
            vision_file: fx.legacyVisionRel,
            vision_sha256: fx.legacyVisionSha,
            report: perfectVision(fx.legacyKey),
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const res = rejudgeVisionManifest({ filmDir: fx.filmDir, inputPath: missingPackManifest, env: fx.env });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.summary, undefined);
  assert.ok(res.errors.some((e) => e.id === 'pack-dir-missing' && e.code === 'PACK_NOT_FOUND'));
});

test('SC2 原卷或转换卷错包时逐项拒收，反例不能靠错包命中', (t) => {
  const fx = setupLegacyPackFixture('vs-rejudge-pack-');
  t.after(fx.cleanup);
  const report = makeNumberedNaAnswer(fx.legacyKey, fx.expectedChoices, fx);
  const item = {
    shot: 'S06', attempt: 1, pack_id: fx.legacyKey.pack_id,
    vision_file: fx.legacyVisionRel, vision_sha256: fx.legacyVisionSha, report,
  };
  const foreign = { ...report, pack_id: 'other-pack' };
  const file = join(fx.root, 'foreign.json');
  writeFileSync(file, JSON.stringify(foreign));
  const input = join(fx.root, 'manifest.json');
  writeFileSync(input, JSON.stringify({
    items: [
      item,
      { ...item, id: 'source', vision_file: file, vision_sha256: sha256File(file) },
      { ...item, id: 'inline', report: foreign },
    ],
    counterexamples: [{ ...item, id: 'external', report: file, expected_reason: 'BAD_SCHEMA' }],
  }));
  const cli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', input, '--json'], fx.env);
  assert.equal(cli.status, 2);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.summary, undefined);
  assert.equal(out.results, undefined);
  assert.deepEqual(out.errors.map(e => [e.id, e.code]), [
    ['source', 'PACK_ID_MISMATCH'], ['inline', 'PACK_ID_MISMATCH'], ['external', 'PACK_ID_MISMATCH'],
  ]);
});

test('SC1 旧包对照题信息缺失或指向错误时不得放行漏检卷', (t) => {
  const fx = setupLegacyPackFixture('vs-rejudge-canary-');
  t.after(fx.cleanup);
  const key = fx.legacyKey;
  const input = join(fx.root, 'manifest.json');
  writeFileSync(input, JSON.stringify({ items: [{
    shot: 'S06', attempt: 1, pack_id: key.pack_id,
    vision_file: fx.legacyVisionRel, vision_sha256: fx.legacyVisionSha,
    report: makeNumberedNaAnswer(key, fx.expectedChoices, fx, { missCanary: true }),
  }] }));
  for (const canary of [undefined, { ...key.canary, item_id: 'unknown' }, { ...key.canary, defect: 'wrong' }]) {
    writeFileSync(fx.keyFile, JSON.stringify({ ...key, canary }));
    const cli = runVs(['qc-rejudge', '--film', fx.filmDir, '--input', input, '--json'], fx.env);
    assert.equal(cli.status, 2);
    const out = JSON.parse(cli.stdout);
    assert.equal(out.summary, undefined);
    assert.equal(out.errors[0].code, 'INVALID_PACK_KEY');
  }
});

test('SC4 docs/qc-rejudge.md 与 vs.mjs qc-rejudge --help 写明用途、清单格式、只读保证与 qc record 区别', () => {
  const docPath = join(import.meta.dirname, '..', 'docs', 'qc-rejudge.md');
  assert.ok(existsSync(docPath), 'docs/qc-rejudge.md 必须存在');
  const doc = readFileSync(docPath, 'utf8');

  const helpCli = runVs(['qc-rejudge', '--help']);
  assert.equal(helpCli.status, 0, helpCli.stderr);
  const helpOut = helpCli.stdout;

  for (const [name, text] of [
    ['docs/qc-rejudge.md', doc],
    ['qc-rejudge --help', helpOut],
    ['QC_REJUDGE_HELP', QC_REJUDGE_HELP],
  ]) {
    assert.match(text, /判卷规则改动后.*离线/, `${name} 应写明用途`);
    assert.match(text, /shot.*attempt.*pack_id|pack_id/, `${name} 应写明清单格式`);
    assert.match(text, /vision_file|答卷文件/, `${name} 应写明答卷文件字段`);
    assert.match(text, /report/, `${name} 应写明 report 字段`);
    assert.match(text, /只读/, `${name} 应写明只读保证`);
    assert.match(text, /vision-records\.jsonl/, `${name} 应写明不写 vision-records.jsonl`);
    assert.match(text, /qc record/, `${name} 应写明和 qc record 的区别`);
  }

  // vs.mjs --help 总览中也自动发现 qc-rejudge
  const rootHelp = runVs(['--help', '--json']);
  assert.equal(rootHelp.status, 0);
  const rootJson = JSON.parse(rootHelp.stdout);
  assert.ok(rootJson.commands.some((c) => c.name === 'qc-rejudge'), 'vs.mjs --help 应发现 qc-rejudge');
});
