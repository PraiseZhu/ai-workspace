import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { buildLegacyV8Fixture } from '../fixtures/legacy-v8/build.mjs';
import { diffSnapshots, runStep, snapshot } from '../fixtures/legacy-v8/harness.mjs';
import { skipIfCiMissingFfmpeg } from '../fixtures/qc/make-fixtures.mjs';
import { verifyGate } from '../../scripts/lib/approvals.mjs';
import { decodeMix, nextStudioVersion } from '../../scripts/lib/accept.mjs';
import { buildShotContract } from '../../scripts/lib/contract.mjs';
import { readFilm, readShots, sha256File, sha256Json } from '../../scripts/lib/film.mjs';
import { countPassthroughFrames } from '../../scripts/lib/frames.mjs';
import { readOrders } from '../../scripts/lib/orders.mjs';
import { publishRenderFile } from '../../scripts/lib/render.mjs';
import { appendRenderRecord, sceneSourceSha256 } from '../../scripts/lib/render-record.mjs';
import { SPLIT_FROM } from '../../../approve-exec/scripts/lib/split-check.mjs';

const DAY_MS = 86_400_000;
const VIDEO_STUDIO_DIR = new URL('../../', import.meta.url);
const EGRESS_ASSET = 'refs/approved/ref-01.png';

function mustStep(fx, command, args, options = {}) {
  const res = runStep(fx, command, args, options);
  assert.equal(
    res.status,
    0,
    `${command} ${args.join(' ')} exited ${res.status}:\n${res.stderr}\n${res.stdout}`,
  );
  return res;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
  return filePath;
}

function runFfmpeg(args) {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { stdio: 'pipe' });
}

function hashCoreFiles(filmDir) {
  return Object.fromEntries(
    ['film', 'bible', 'shots'].map((name) => [
      `${name}_sha256`,
      sha256File(join(filmDir, `${name}.json`)),
    ]),
  );
}

function runLoadQcPolicy(fx) {
  return spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import { loadQcPolicy } from './scripts/lib/qc-policy.mjs';
        try {
          console.log(JSON.stringify(loadQcPolicy(process.argv[1], { pubPath: process.argv[2] })));
        } catch (err) {
          console.error(err.ruleCode || 'ERROR', err.message);
          process.exitCode = err.exitCode ?? 1;
        }
      `,
      fx.filmDir,
      fx.signing.pubPath,
    ],
    { cwd: VIDEO_STUDIO_DIR, env: fx.env, encoding: 'utf8' },
  );
}

function recordCurrentModeCRender(filmDir, shotSpec, legacyRenderRow) {
  const shot = shotSpec.id;
  const sceneDir = join(filmDir, 'shots', shot, 'scene');
  assert.equal(existsSync(join(sceneDir, 'scene.js')), true, `Mode C ${shot} 缺少 scene/scene.js`);
  return appendRenderRecord(filmDir, {
    shot,
    version: shotSpec.version,
    files: [legacyRenderRow.files[0].path],
    frameCount: legacyRenderRow.frame_count,
    sceneSha256: sceneSourceSha256(sceneDir).sha256,
    chromeVersion: '1',
    threeVersion: '1',
  });
}

function buildLegacyMapInputs(fx, inputDir) {
  const approved = readJson(join(fx.boardDir, 'approved.json'));
  const groups = approved.segments.data;
  const clip = join(fx.boardDir, 'board', 'preview.mp4');
  const clipSha = sha256File(clip);
  const rows = readOrders(fx.filmDir);
  const shots = readShots(fx.filmDir);
  const expiresUtc = new Date(Date.now() + 7 * DAY_MS).toISOString();

  const entries = [];
  const items = [];
  for (const [index, group] of groups.entries()) {
    const prodSegment = String(index + 1);
    for (const shotId of group.ids) {
      const spec = shots.find((s) => s.id === shotId);
      assert.ok(spec, `shots.json 缺少 ${shotId}`);
      const isLocal = spec.mode === 'C';
      const receipt = rows.findLast(
        (r) => r.shot === shotId && r.type === 'collect' && r.step === 'video',
      );
      const render = rows.findLast(
        (r) => r.shot === shotId && r.type === 'render' && !r.preview && r.step === 'render',
      );
      const sourceRow = isLocal ? render : receipt;
      assert.ok(sourceRow?.files?.[0], `${shotId} 缺少历史来路记录`);
      const file = sourceRow.files[0];
      const draft = isLocal
        ? null
        : {
            message_id: receipt.platform_order_id ?? receipt.order_id,
            source_draft: file.path,
            expires_utc: expiresUtc,
          };
      items.push({ shot: shotId, mivo_drafts: isLocal ? [] : [draft] });
      entries.push({
        shot: shotId,
        prod_segment: prodSegment,
        card_segment: 'old',
        card: clipSha.slice(0, 12),
        cut_file: file.path,
        cut_sha256: file.sha256,
        frame_count: isLocal ? render.frame_count : (receipt.actual_files?.[0]?.frames ?? 121),
        ...(isLocal
          ? { kind: 'local' }
          : {
              order_id: receipt.order_id,
              platform_draft_id: draft.message_id,
              source_draft: file.path,
              expires_utc: draft.expires_utc,
            }),
      });
    }
  }

  const mapPath = writeJson(join(inputDir, 'legacy-map.json'), { entries });
  const manifestPath = writeJson(join(inputDir, 'legacy-manifest.json'), {
    cards: [
      {
        segment: 'old',
        sha256: clipSha,
        video: relative(fx.filmDir, clip),
        shots: items.map((i) => i.shot),
        items,
      },
    ],
  });
  return { mapPath, manifestPath, entries };
}

function makePassReport(shot, attempt, kind, contractSha256, inputs) {
  return {
    schema: 1,
    shot,
    attempt,
    kind,
    pack_id: `syn-pack-${shot}-${attempt}`,
    contract_sha256: contractSha256,
    inputs,
    program: null,
    vision: [],
    recorded_at: '2026-12-29T10:00:00.000Z',
    result: 'pass',
    trust: {},
    defects: [],
    needs_human: [],
    needs_human_detail: [],
  };
}

function buildAudioTracks(filmDir, frames, fps) {
  const durationSec = (frames / fps).toFixed(6);
  const trackSpecs = [
    ['dialogue', 440],
    ['ambience', 520],
    ['foley', 660],
    ['music', 880],
  ];
  return trackSpecs.map(([kind, freq]) => {
    const relPath = `audio/candidate-${kind}.wav`;
    const absPath = join(filmDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    runFfmpeg([
      '-f', 'lavfi',
      '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${durationSec}`,
      '-ac', '2',
      '-c:a', 'pcm_s16le',
      absPath,
    ]);
    return { kind, path: relPath, sha256: sha256File(absPath) };
  });
}

function runCrossReviewFlow(fx, { movieRel, usage, version, fps, storyFrames, approvedSha, rows, lines, cutSha }) {
  const safeTag = `${usage}-${movieRel.replace(/[^a-z0-9]+/gi, '-')}`;
  const planRel = `qc/cross-plan-${safeTag}.json`;
  writeJson(join(fx.filmDir, planRel), {
    movie: movieRel,
    usage,
    version,
    fps,
    rows,
    approved: approvedSha,
    cut: cutSha,
    lines,
  });

  const packed = mustStep(fx, 'vs.mjs', [
    'qc', 'pack',
    '--film', fx.filmDir,
    '--cross', planRel,
    '--json',
  ]).json;
  assert.equal(packed.ok, true);
  assert.equal(packed.original.picture, sha256File(join(fx.filmDir, movieRel)));

  const firstPath = join(fx.filmDir, `qc/cross-first-${safeTag}.json`);
  const firstPayload = {
    key: packed.key,
    listener: '独立首听员',
    listened: true,
    seenAnswer: false,
    speed: 1,
    words: '离线全片原速首看首听记录',
    start: 0,
    end: storyFrames,
    lines: lines.map((line) => ({
      key: packed.key,
      original: packed.original,
      listener: '独立首听员',
      listened: true,
      seenAnswer: false,
      speed: 1,
      start: line.start,
      end: line.end,
      frame: line.start,
      speaker: line.speaker,
      words: line.text,
      attitude: '贴合情境',
      accent: '吐字清晰',
    })),
  };
  writeJson(firstPath, firstPayload);

  const recorded = mustStep(fx, 'vs.mjs', [
    'qc', 'record',
    '--film', fx.filmDir,
    '--cross', planRel,
    '--vision', firstPath,
    '--json',
  ]).json;
  assert.equal(recorded.ok, true);
  assert.ok(recorded.samples.length >= 2);

  const comparison = {
    key: packed.key,
    locked: recorded.locked,
    reviewer: '独立对照员',
    pending: [],
    observations: recorded.windows.map((w) => ({
      frame: w.frame,
      subject: w.subject,
      visible: true,
      evidence: `离线帧 ${w.frame} 主体核对一致`,
      state: w.state,
    })),
    seams: recorded.boundaries.map((frame) => ({
      frame,
      picture: '转场衔接自然',
      sound: '台词与混音连续',
      matches: true,
    })),
    lines: lines.map(() => ({ matches: true, basis: '台词与声线一致' })),
  };
  const compPath = join(fx.filmDir, `qc/cross-compare-${safeTag}.json`);
  writeJson(compPath, comparison);

  const report = mustStep(fx, 'vs.mjs', [
    'qc', 'report',
    '--film', fx.filmDir,
    '--cross', planRel,
    '--vision', compPath,
    '--json',
  ]).json;
  assert.equal(report.ok, true, JSON.stringify(report.first || report));

  return {
    ref: { plan: planRel, comparison, digest: sha256Json(report) },
    original: packed.original,
  };
}

function withFixture(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = buildLegacyV8Fixture(dir);
  return { dir, fx };
}

test('SC1 真实结构夹具按正式顺序从 rebase 贯通到 accept（假 gh、沙盒状态、测试签名钥）', (t) => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const { dir, fx } = withFixture(t, 'legacy-v8-through-sc1-');

  const preRebaseHashes = hashCoreFiles(fx.filmDir);

  // 1. rebase
  const rebaseRes = mustStep(fx, 'vs.mjs', [
    'adopt', 'rebase',
    '--project', fx.filmDir,
    '--character-map', fx.characterMapPath,
    '--board', fx.boardDir,
    '--reason', '离线全链贯通更新定稿',
    '--json',
  ]);
  assert.equal(rebaseRes.json.ok, true);
  assert.equal(rebaseRes.json.dry_run, false);
  assert.equal(rebaseRes.json.revision_count, 1);

  const marker = readJson(join(fx.filmDir, 'legacy-migration.json'));
  assert.deepEqual(marker.revisions.at(-1).previous_files, preRebaseHashes);
  assert.deepEqual(marker.revisions.at(-1).updated_files, hashCoreFiles(fx.filmDir));

  const approvedPath = join(fx.boardDir, 'approved.json');
  const approved = readJson(approvedPath);
  const approvedSha = sha256File(approvedPath);
  const segments = approved.segments.data;
  assert.equal(segments.length, 20);
  const segByShot = new Map(segments.flatMap((g, i) => g.ids.map((id) => [id, String(i + 1)])));

  const shots = readShots(fx.filmDir);
  assert.equal(shots.length, 43);
  for (const s of shots) {
    assert.equal(s.segment, segByShot.get(s.id), `${s.id} 缺少制作段号`);
  }
  assert.equal(shots.at(-1).duration_sec, 9.985011);

  // 核对 #938 设定层并列禁止项逐项拆开且伙伴例外仅限本镜
  const s01Contract = buildShotContract(fx.filmDir, 'S01');
  const s01Bans = s01Contract.items.filter((item) => item.source === 'bible.never.1');
  assert.deepEqual(
    s01Bans.map((item) => item.text),
    ['照片质感', '公众人物肖像', '真人照片', '额外伙伴', '外部水印'],
  );
  const s01Partner = s01Bans.find((item) => item.text === '额外伙伴');
  assert.match(s01Partner.question, /合成白羽鸟/);
  assert.doesNotMatch(s01Partner.question, /合成微光球/);

  // 2. validate
  const validateRes = mustStep(fx, 'vs.mjs', ['validate', '--film', fx.filmDir, '--json']);
  assert.equal(validateRes.json.ok, true);
  assert.equal(validateRes.json.shot_count, 43);
  assert.equal(validateRes.json.total_duration_sec, 329.235011);

  // 3. preflight
  const preflightRes = mustStep(fx, 'roll.mjs', ['preflight', fx.rollInputPath]);
  assert.equal(preflightRes.json.ready, true);

  // 4. check
  const checkRes = mustStep(fx, 'roll.mjs', ['check', fx.rollInputPath]);
  assert.equal(checkRes.json.segments.length, 20);

  // 5. open（假 gh）
  const openRes = mustStep(fx, 'roll.mjs', ['open', fx.rollInputPath]);
  assert.equal(openRes.json.children.length, 20);
  const rootIssue = openRes.json.message.split(' ').at(-1);
  assert.match(rootIssue, new RegExp(`^${fx.repo}#\\d+$`));

  const ghState = fx.fakeGh.readState();
  assert.equal(ghState.issues.length, 21);
  assert.equal(ghState.subIssues.length, 20);
  const [parentIssue, ...childIssues] = ghState.issues;
  assert.match(
    parentIssue.body,
    /剧情 329\.235011 秒、尾卡 2 秒、含尾合计 331\.235011 秒/,
  );
  for (const child of childIssues) {
    assert.ok(Date.parse(child.created_at) >= SPLIT_FROM, `${child.number} created_at 须命中新单判定`);
  }
  assert.equal(fx.fakeGh.realNetworkCalls(), 0);

  // 尾卡 48 帧单列，含尾总长 331.235011 秒，不混入剧情镜头和制作段
  const tail = approved.tail_card.data;
  assert.equal(tail.frames, 48);
  assert.equal(tail.fps, 24);
  assert.equal(tail.duration_sec, 2);
  assert.equal(tail.start_sec, 329.235011);
  assert.equal(tail.end_sec, 331.235011);
  assert.equal(tail.after_shot, 'S43');
  assert.equal(shots.some((s) => s.id === 'END'), false);
  assert.equal(segments.flatMap((g) => g.ids).includes('END'), false);

  // 6. batch.mjs status
  const statusRes = mustStep(fx, 'batch.mjs', ['status', '--issue', rootIssue]);
  assert.deepEqual(
    statusRes.json.items.filter((item) => item.state === 'invalid').map((item) => item.ref),
    [],
  );
  assert.equal(statusRes.json.dispatchable.length, 20);
  assert.equal(fx.fakeGh.realNetworkCalls(), 0);

  // 7. 签开拍关卡（测试钥）
  const g0Req = mustStep(fx, 'vs.mjs', [
    'gate', 'request',
    '--film', fx.filmDir,
    '--gate', 'g0',
    '--file', EGRESS_ASSET,
    '--video-model', 'minimax-h3',
    '--json',
  ]);
  const g0Sign = mustStep(
    fx,
    'vs.mjs',
    [
      'gate', 'sign',
      '--request', g0Req.json.request_path,
      '--decision', 'pass',
      '--words', '同意新版开拍',
      '--json',
    ],
    { sign: true },
  );
  assert.equal(g0Sign.json.ok, true);
  assert.equal(g0Sign.json.decision, 'pass');

  // 8. 完整恢复
  const resumeRes = mustStep(fx, 'vs.mjs', [
    'resume',
    '--film', fx.filmDir,
    '--by', 'BUILD',
    '--quote', '确认 开拍',
    '--json',
  ]);
  assert.equal(resumeRes.json.action, 'resume');
  assert.equal(resumeRes.json.scope ?? null, null);

  // 9. order check
  const orderCheckRes = mustStep(fx, 'vs.mjs', [
    'order', 'check',
    '--film', fx.filmDir,
    '--est-videos', '1',
  ]);
  assert.match(orderCheckRes.stdout, /BUDGET_OK/);

  // 10. egress check
  const egressCheckRes = mustStep(fx, 'vs.mjs', [
    'egress', 'check',
    '--film', fx.filmDir,
    '--asset', EGRESS_ASSET,
    '--service', 'mivo',
    '--json',
  ]);
  assert.equal(egressCheckRes.json.gate_approval.gate, 'egress');

  // 11. 读双路验片策略
  const policyRes = runLoadQcPolicy(fx);
  assert.equal(policyRes.status, 0, `${policyRes.stderr}\n${policyRes.stdout}`);
  const policyDoc = JSON.parse(policyRes.stdout);
  assert.deepEqual(policyDoc.dual_qc_shots, ['S01', 'S02']);
  assert.deepEqual(
    verifyGate(fx.filmDir, 'g1', { env: fx.env, pubPath: fx.signing.pubPath }).succession,
    [
      { path: 'bible.json', revisions: [1], opening: 'approvals/g0-v1.json' },
      { path: 'shots.json', revisions: [1], opening: 'approvals/g0-v1.json' },
    ],
  );

  // 12. 旧稿映射登记 + 按当前 main 契约给本机渲染镜（S18/S35/S43）登记本版渲染记录
  const mapInputDir = join(dir, 'legacy-map-input');
  const { mapPath, manifestPath, entries } = buildLegacyMapInputs(fx, mapInputDir);
  const legacyMapRes = mustStep(fx, 'vs.mjs', [
    'order', 'legacy-map',
    '--film', fx.filmDir,
    '--map', mapPath,
    '--manifest', manifestPath,
    '--json',
  ]);
  assert.equal(legacyMapRes.json.ok, true);
  assert.equal(legacyMapRes.json.summary.draft_entries, 40);
  assert.equal(legacyMapRes.json.summary.local_entries, 3);
  assert.equal(legacyMapRes.json.summary.production_segments, 20);

  const ledgerBeforeRenders = readOrders(fx.filmDir);
  for (const modeCShot of shots.filter((s) => s.mode === 'C')) {
    const legacyRender = ledgerBeforeRenders.findLast(
      (r) => r.shot === modeCShot.id && r.type === 'render' && !r.preview && r.step === 'render',
    );
    assert.ok(legacyRender, `${modeCShot.id} 缺少旧全量渲染记录`);
    recordCurrentModeCRender(fx.filmDir, modeCShot, legacyRender);
  }

  // 13. 20 段分段预览
  const registeredMapSha = legacyMapRes.json.record.map_sha256;
  const previewCardBySegment = new Map();
  for (let seg = 1; seg <= 20; seg += 1) {
    const segStr = String(seg);
    mustStep(fx, 'vs.mjs', [
      'assemble',
      '--film', fx.filmDir,
      '--board', fx.boardDir,
      '--segment', segStr,
      '--min-free-bytes', '1',
      '--json',
    ]);
    const previewRow = readOrders(fx.filmDir).findLast((r) => r.type === 'preview');
    assert.equal(previewRow.segment, segStr);
    previewCardBySegment.set(segStr, previewRow.card);
    const segEntries = entries.filter((e) => e.prod_segment === segStr);
    const expectedDraftIds = segEntries.filter((e) => e.order_id).map((e) => e.order_id);
    const expectedLocalIds = segEntries.filter((e) => e.kind === 'local').map((e) => e.shot);
    assert.deepEqual(previewRow.drafts, expectedDraftIds, `第 ${segStr} 段草稿单号不符`);
    if (expectedLocalIds.length > 0) {
      assert.deepEqual(
        (previewRow.renders || []).map((r) => r.shot),
        expectedLocalIds,
        `第 ${segStr} 段本机渲染镜不符`,
      );
    }
    if (expectedDraftIds.length > 0) {
      assert.equal(previewRow.legacy_map_sha256, registeredMapSha);
    }
  }

  // 14. 候选粗剪（全部 43 镜实收入剪 + 四轨音频 → complete=true、7902 剧情帧）
  const film = readFilm(fx.filmDir);
  const fps = film.fps;
  const toFrame = (sec) => Math.round(sec * fps);
  const timeline = shots.map((s) => {
    const start = toFrame(s.start_sec);
    const end = toFrame(s.end_sec);
    const cues = approved.dialogue.data
      .filter((d) => d.shots.includes(s.id))
      .map((d) => ({
        id: String(d.cue),
        speaker: d.speaker,
        text: d.text,
        start: Math.max(start, toFrame(d.start_sec)),
        end: Math.min(end, toFrame(d.end_sec)),
      }));
    return {
      id: s.id,
      segment: segByShot.get(s.id),
      start,
      end,
      version: s.version,
      fps,
      cues,
      dependsOn: [],
    };
  });
  const storyFrames = timeline.at(-1).end;
  assert.equal(storyFrames, 7902);
  assert.equal(storyFrames + tail.frames, 7950);

  const receipts = shots.map((s) => {
    const entry = entries.find((e) => e.shot === s.id);
    assert.ok(entry, `${s.id} 缺少映射记录`);
    const segCard = previewCardBySegment.get(s.segment);
    assert.ok(segCard, `第 ${s.segment} 段缺少预览卡`);
    const base = {
      shot: s.id,
      usage: 'candidate',
      version: s.version,
      verified: true,
      frames: entry.frame_count,
      cuts: [0, entry.frame_count],
      sha256: entry.cut_sha256,
      card: segCard,
    };
    return s.mode === 'C' ? base : { ...base, orderId: entry.order_id };
  });
  const tracks = buildAudioTracks(fx.filmDir, storyFrames, fps);

  const candidatePlan = {
    usage: 'candidate',
    width: 64,
    height: 32,
    version: shots[0].version,
    fps,
    timeline,
    frames: storyFrames,
    receipts,
    tracks,
  };
  writeJson(join(fx.filmDir, 'candidate-plan.json'), candidatePlan);
  const candRes = mustStep(fx, 'vs.mjs', [
    'assemble',
    '--film', fx.filmDir,
    '--candidate', 'candidate-plan.json',
    '--min-free-bytes', '1',
    '--json',
  ], { timeoutMs: 180_000 });
  assert.equal(candRes.json.usage, 'candidate');
  assert.equal(candRes.json.complete, true);
  assert.equal(candRes.json.gaps.length, 0);
  assert.equal(candRes.json.frames, 7902);
  assert.ok(candRes.json.file && existsSync(join(fx.filmDir, candRes.json.file)));
  assert.equal(candRes.json.review.sha256, sha256File(join(fx.filmDir, candRes.json.file)));
  assert.equal(candRes.json.review.mix, decodeMix(join(fx.filmDir, candRes.json.file)));

  const currentCand = readJson(join(fx.filmDir, 'candidates', 'current.json'));
  assert.equal(currentCand.complete, true);
  assert.equal(currentCand.frames, 7902);
  assert.equal(currentCand.parts.length, 43);

  const candEdlClips = readJson(join(fx.filmDir, 'candidates', currentCand.edl));
  assert.equal(candEdlClips.length, 43);
  assert.equal(candEdlClips.flatMap((c) => c.cues).length, 84);
  let crossSegCueCount = 0;
  for (const d of approved.dialogue.data) {
    const pieces = candEdlClips.flatMap((c) =>
      c.cues.filter((q) => q.id === String(d.cue)).map((q) => ({ ...q, shot: c.shot })),
    );
    assert.deepEqual(pieces.map((q) => q.shot), d.shots);
    if (new Set(d.shots.map((id) => segByShot.get(id))).size > 1) crossSegCueCount += 1;
    let cursor = toFrame(d.start_sec);
    for (const q of pieces) {
      assert.equal(q.start, cursor);
      cursor = q.end;
    }
    assert.equal(cursor, toFrame(d.end_sec));
  }
  assert.equal(crossSegCueCount, 6);

  // 15. 基于完整候选粗剪产出 7902 帧母版与交付版、执行跨场验片、写 schema 3 剪辑表、测试钥签 g3
  const failPendingRes = mustStep(fx, 'vs.mjs', [
    'order', 'fail',
    '--film', fx.filmDir,
    '--order', 'syn-ord-pl-071',
    '--reason', '迁入前未收取旧单清理',
    '--json',
  ]);
  assert.equal(failPendingRes.json.ok, true);

  const candMovieAbs = join(fx.filmDir, candRes.json.file);
  const masterRel = 'edit/master.mov';
  const deliveryRel = 'edit/delivery.mp4';
  const masterAbs = join(fx.filmDir, masterRel);
  const deliveryAbs = join(fx.filmDir, deliveryRel);
  mkdirSync(dirname(masterAbs), { recursive: true });
  runFfmpeg(['-i', candMovieAbs, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-c:a', 'pcm_s16le', masterAbs]);
  runFfmpeg(['-i', candMovieAbs, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', deliveryAbs]);

  const masterProbe = countPassthroughFrames(masterAbs);
  const deliveryProbe = countPassthroughFrames(deliveryAbs);
  assert.equal(masterProbe.frameCount, 7902);
  assert.equal(masterProbe.probe.video.fps, 24);
  assert.equal(deliveryProbe.frameCount, 7902);
  assert.equal(deliveryProbe.probe.video.fps, 24);
  assert.equal(masterProbe.frameCount + tail.frames, 7950);
  assert.equal(deliveryProbe.frameCount + tail.frames, 7950);
  const masterSha = sha256File(masterAbs);
  const deliverySha = sha256File(deliveryAbs);
  assert.notEqual(masterSha, candRes.json.review.sha256);
  assert.notEqual(deliverySha, candRes.json.review.sha256);
  assert.notEqual(masterSha, deliverySha);

  const g3Version = nextStudioVersion(fx.filmDir);
  const boardRel = relative(fx.filmDir, fx.boardDir).split('\\').join('/');
  const boardPreviewAbs = join(fx.boardDir, 'board', 'preview.mp4');
  const previewVersionInfo = {
    approved: approvedSha,
    version: approved.script.data.migration_preview.version,
    picture: approved.script.data.migration_preview.movie,
    mix: decodeMix(boardPreviewAbs),
  };

  const finalClips = candEdlClips.map(({ path: clipPath, ...rest }) => ({
    ...rest,
    file: clipPath,
    expected_frames: rest.end - rest.start,
  }));
  assert.equal(
    finalClips.reduce((sum, clip) => sum + clip.expected_frames, 0),
    7902,
  );
  const crossRows = candEdlClips.map((c, idx) => ({
    id: c.shot,
    sourceShot: c.sourceShot,
    start: c.start,
    end: c.end,
    sha256: c.sha256,
    props: idx === 0 || idx === candEdlClips.length - 1
      ? [{ subject: '合成主道具', state: { intact: true } }]
      : [],
    expected_events: [],
  }));
  const crossLines = approved.dialogue.data.map((d) => ({
    id: String(d.cue),
    speaker: d.speaker,
    text: d.text,
    intent: '对齐迁入定稿整句台词',
    start: toFrame(d.start_sec),
    end: toFrame(d.end_sec),
  }));

  const candCross = runCrossReviewFlow(fx, {
    movieRel: candRes.json.file,
    usage: 'candidate',
    version: shots[0].version,
    fps,
    storyFrames,
    approvedSha,
    rows: crossRows,
    lines: crossLines,
    cutSha: sha256Json(candEdlClips),
  });
  candCross.ref.current = 'candidates/current.json';

  const finals = {};
  const studio = {};
  for (const movieRel of [masterRel, deliveryRel]) {
    const finalCross = runCrossReviewFlow(fx, {
      movieRel,
      usage: 'delivery',
      version: g3Version,
      fps,
      storyFrames,
      approvedSha,
      rows: crossRows,
      lines: crossLines,
      cutSha: sha256Json(finalClips),
    });
    finals[movieRel] = finalCross.ref;
    studio[movieRel] = {
      role: 'BUILD',
      usage: 'delivery',
      result: 'pass',
      version: g3Version,
      sha256: finalCross.original.picture,
      mix: finalCross.original.mix,
      at: Date.now(),
      pending: [],
      fullReplay: true,
      versions: {
        preview: previewVersionInfo,
        candidate: { ...candCross.original, edl: currentCand.review.edit },
        delivery: finalCross.original,
      },
    };
  }

  const editWithoutStudio = {
    schema: 3,
    fps,
    resolution: '64x32',
    audio_track: `candidates/${currentCand.key}/mix.wav`,
    clips: finalClips,
    tail_card: {
      frames: tail.frames,
      fps: tail.fps,
      duration_sec: tail.duration_sec,
      start_sec: tail.start_sec,
      end_sec: tail.end_sec,
      after_shot: tail.after_shot,
    },
    cross: {
      preview: { folder: boardRel, approved: approvedSha },
      candidate: candCross.ref,
      finals,
    },
  };
  const editDigest = sha256Json(editWithoutStudio);
  for (const verdict of Object.values(studio)) {
    verdict.edit = editDigest;
  }
  writeJson(join(fx.filmDir, 'edit', 'edl.json'), { ...editWithoutStudio, studio });

  // 改写剪辑表后、签 g3 覆盖当前剪辑表前，预算核验仍应拒绝
  const preG3OrderCheck = runStep(fx, 'vs.mjs', ['order', 'check', '--film', fx.filmDir, '--est-videos', '1']);
  assert.equal(preG3OrderCheck.status, 3, preG3OrderCheck.stdout + preG3OrderCheck.stderr);
  assert.match(preG3OrderCheck.stdout + preG3OrderCheck.stderr, /FINGERPRINT_MISMATCH/);

  for (const s of shots) {
    const contractSha = buildShotContract(fx.filmDir, s.id).contract_sha256;
    const entry = entries.find((e) => e.shot === s.id);
    writeJson(
      join(fx.filmDir, 'qc', s.id, 'v1', 'report.json'),
      makePassReport(s.id, 1, 'video', contractSha, [
        { file: entry.cut_file, sha256: entry.cut_sha256 },
      ]),
    );
  }
  writeJson(
    join(fx.filmDir, 'qc', 'S01', 'v2', 'report.json'),
    makePassReport('S01', 2, 'transition', s01Contract.contract_sha256, [
      { file: masterRel, sha256: masterSha },
    ]),
  );

  const acceptFilesRes = mustStep(fx, 'vs.mjs', ['accept', 'files', '--film', fx.filmDir, '--csv']);
  const g3FilesCsv = acceptFilesRes.stdout.trim();
  const g3FilesList = g3FilesCsv.split(',');
  assert.equal(g3FilesList.includes(masterRel), true);
  assert.equal(g3FilesList.includes('edit/edl.json'), true);
  assert.equal(g3FilesList.includes(deliveryRel), true);
  assert.equal(g3FilesList.filter((f) => f.endsWith('/report.json')).length, 44);

  const g3Req = mustStep(fx, 'vs.mjs', [
    'gate', 'request',
    '--film', fx.filmDir,
    '--gate', 'g3',
    '--file', g3FilesCsv,
    '--json',
  ]);
  const g3Sign = mustStep(
    fx,
    'vs.mjs',
    [
      'gate', 'sign',
      '--request', g3Req.json.request_path,
      '--decision', 'pass',
      '--archive', 'local',
      '--words', '成片终验通过',
      '--json',
    ],
    { sign: true },
  );
  assert.equal(g3Sign.json.ok, true);

  const cloudLocalRes = mustStep(fx, 'vs.mjs', ['cloud', 'local', '--film', fx.filmDir, '--json']);
  assert.equal(cloudLocalRes.json.ok, true);

  // 16. accept（未带 --sessions-closed 先返回未就绪且不落盘，带 --sessions-closed 后 schema 3 终验通过）
  const acceptNotReady = runStep(fx, 'vs.mjs', ['accept', '--film', fx.filmDir, '--json']);
  assert.equal(acceptNotReady.status, 3, acceptNotReady.stdout + acceptNotReady.stderr);
  assert.equal(acceptNotReady.json.code, 'ACCEPT_NOT_READY');
  assert.deepEqual(acceptNotReady.json.not_ready, [7]);
  assert.equal(acceptNotReady.json.record_file, null);

  const acceptRes = mustStep(fx, 'vs.mjs', [
    'accept',
    '--film', fx.filmDir,
    '--sessions-closed',
    '--json',
  ]);
  assert.equal(acceptRes.json.ok, true);
  assert.equal(acceptRes.json.code, 'ACCEPT_PASS');
  assert.equal(acceptRes.json.verdict, 'pass');
  assert.equal(acceptRes.json.items.length, 11);
  assert.equal(
    acceptRes.json.items.every((item) => item.status === 'pass'),
    true,
    JSON.stringify(acceptRes.json.items),
  );
  assert.equal(acceptRes.json.record_file, 'acceptance/accept-1.json');

  // 核对 accept 第 8 项真正走了 schema 3 三版复核（preview + candidate + delivery）
  const deliverablesItem = acceptRes.json.items.find((item) => item.key === 'deliverables');
  assert.equal(deliverablesItem.fingerprints.master.versions.preview.approved, approvedSha);
  assert.equal(deliverablesItem.fingerprints.master.versions.candidate.edl, currentCand.review.edit);
  assert.equal(deliverablesItem.fingerprints.delivery[0].versions.delivery.picture, deliverySha);

  const acceptRecord = readJson(join(fx.filmDir, acceptRes.json.record_file));
  assert.equal(acceptRecord.verdict, 'pass');
  assert.equal(acceptRecord.fingerprints.master.sha256, masterSha);
  assert.equal(acceptRecord.fingerprints.delivery[0].path, deliveryRel);
  assert.equal(Number((film.duration_sec + tail.duration_sec).toFixed(6)), 331.235011);
  assert.equal(tail.frames, 48);
  assert.equal(fx.fakeGh.realNetworkCalls(), 0);
});

test('SC2 同一夹具反例全部被拒且片子目录逐文件 SHA-256 不变', async (t) => {
  await t.test('没有新开拍关卡时旧签批不承接', (st) => {
    const { fx } = withFixture(st, 'legacy-v8-through-neg-no-g0-');
    mustStep(fx, 'vs.mjs', [
      'adopt', 'rebase',
      '--project', fx.filmDir,
      '--character-map', fx.characterMapPath,
      '--board', fx.boardDir,
      '--reason', '反例：未签新开拍关卡',
      '--json',
    ]);
    mustStep(fx, 'vs.mjs', [
      'resume',
      '--film', fx.filmDir,
      '--by', 'BUILD',
      '--quote', '确认 开拍',
      '--json',
    ]);

    const before = snapshot(fx.filmDir);
    const orderRes = runStep(fx, 'vs.mjs', ['order', 'check', '--film', fx.filmDir, '--est-videos', '1']);
    const egressRes = runStep(fx, 'vs.mjs', [
      'egress', 'check',
      '--film', fx.filmDir,
      '--asset', EGRESS_ASSET,
      '--service', 'mivo',
      '--json',
    ]);
    const policyRes = runLoadQcPolicy(fx);

    assert.equal(orderRes.status, 3, orderRes.stdout + orderRes.stderr);
    assert.match(orderRes.stdout + orderRes.stderr, /FINGERPRINT_MISMATCH/);
    assert.equal(egressRes.status, 3, egressRes.stdout + egressRes.stderr);
    assert.match(egressRes.stdout + egressRes.stderr, /FINGERPRINT_MISMATCH/);
    assert.equal(policyRes.status, 2, policyRes.stdout + policyRes.stderr);
    assert.match(policyRes.stderr, /POLICY_FINGERPRINT_MISMATCH/);

    const diff = diffSnapshots(before, snapshot(fx.filmDir));
    assert.equal(diff.identical, true, JSON.stringify(diff));
  });

  await t.test('rebase 之外改动 bible.json 一个字节后不承接', (st) => {
    const { fx } = withFixture(st, 'legacy-v8-through-neg-bible-');
    mustStep(fx, 'vs.mjs', [
      'adopt', 'rebase',
      '--project', fx.filmDir,
      '--character-map', fx.characterMapPath,
      '--board', fx.boardDir,
      '--reason', '反例：链外改动设定卡',
      '--json',
    ]);
    appendFileSync(join(fx.filmDir, 'bible.json'), ' ');
    const g0Req = mustStep(fx, 'vs.mjs', [
      'gate', 'request',
      '--film', fx.filmDir,
      '--gate', 'g0',
      '--file', EGRESS_ASSET,
      '--video-model', 'minimax-h3',
      '--json',
    ]);
    mustStep(
      fx,
      'vs.mjs',
      [
        'gate', 'sign',
        '--request', g0Req.json.request_path,
        '--decision', 'pass',
        '--words', '同意新版开拍',
        '--json',
      ],
      { sign: true },
    );
    mustStep(fx, 'vs.mjs', [
      'resume',
      '--film', fx.filmDir,
      '--by', 'BUILD',
      '--quote', '确认 开拍',
      '--json',
    ]);

    const before = snapshot(fx.filmDir);
    for (const gate of ['g1', 'scope']) {
      assert.throws(
        () => verifyGate(fx.filmDir, gate, { env: fx.env, pubPath: fx.signing.pubPath }),
        {
          ruleCode: 'NOT_APPROVED',
          message: /FINGERPRINT_MISMATCH.*bible\.json/,
        },
      );
    }
    const orderRes = runStep(fx, 'vs.mjs', ['order', 'check', '--film', fx.filmDir, '--est-videos', '1']);
    const policyRes = runLoadQcPolicy(fx);

    assert.equal(orderRes.status, 3, orderRes.stdout + orderRes.stderr);
    assert.match(orderRes.stdout + orderRes.stderr, /FINGERPRINT_MISMATCH/);
    assert.equal(policyRes.status, 2, policyRes.stdout + policyRes.stderr);
    assert.match(policyRes.stderr, /POLICY_FINGERPRINT_MISMATCH/);

    const diff = diffSnapshots(before, snapshot(fx.filmDir));
    assert.equal(diff.identical, true, JSON.stringify(diff));
  });

  await t.test('本机渲染同版不同指纹不覆盖', (st) => {
    const { dir, fx } = withFixture(st, 'legacy-v8-through-neg-render-');
    mustStep(fx, 'vs.mjs', [
      'adopt', 'rebase',
      '--project', fx.filmDir,
      '--character-map', fx.characterMapPath,
      '--board', fx.boardDir,
      '--reason', '反例：同版不同指纹渲染冲突',
      '--json',
    ]);
    const existingMov = join(fx.filmDir, 'shots', 'S35', 'v1', 'S35-render.mov');
    assert.equal(existsSync(existingMov), true);
    const stagedMov = join(dir, 'staged-different-S35-render.mov');
    writeFileSync(stagedMov, 'synthetic-different-render-bytes\n');

    const before = snapshot(fx.filmDir);
    assert.throws(
      () => publishRenderFile(stagedMov, existingMov),
      (err) => err?.exitCode === 2 && err?.ruleCode === 'RENDER_CONFLICT',
    );
    const diff = diffSnapshots(before, snapshot(fx.filmDir));
    assert.equal(diff.identical, true, JSON.stringify(diff));
  });

  await t.test('旧内容渲染进不了本版预览', (st) => {
    if (skipIfCiMissingFfmpeg(st)) return;
    const { fx } = withFixture(st, 'legacy-v8-through-neg-stale-render-');
    mustStep(fx, 'vs.mjs', [
      'adopt', 'rebase',
      '--project', fx.filmDir,
      '--character-map', fx.characterMapPath,
      '--board', fx.boardDir,
      '--reason', '反例：旧内容渲染拒入本版预览',
      '--json',
    ]);

    // 1) 未登记本版契约与场景源指纹的原始旧记录被拒
    const beforeLegacy = snapshot(fx.filmDir);
    const legacyPreview = runStep(fx, 'vs.mjs', [
      'assemble',
      '--film', fx.filmDir,
      '--board', fx.boardDir,
      '--segment', '14',
      '--min-free-bytes', '1',
      '--json',
    ]);
    assert.equal(legacyPreview.status, 2, legacyPreview.stdout + legacyPreview.stderr);
    assert.equal(legacyPreview.json?.code, 'INVALID_PREVIEW');
    assert.match(legacyPreview.stdout + legacyPreview.stderr, /S35/);
    assert.equal(diffSnapshots(beforeLegacy, snapshot(fx.filmDir)).identical, true);

    // 2) 登记本版渲染记录后改场景源，仍被拒且片子目录不变
    const shots = readShots(fx.filmDir);
    const rows = readOrders(fx.filmDir);
    for (const sid of ['S35', 'S43']) {
      const spec = shots.find((s) => s.id === sid);
      const oldRender = rows.findLast(
        (r) => r.shot === sid && r.type === 'render' && !r.preview && r.step === 'render',
      );
      recordCurrentModeCRender(fx.filmDir, spec, oldRender);
    }

    writeFileSync(join(fx.filmDir, 'shots', 'S35', 'scene', 'scene.js'), '// modified scene source\n');
    const beforeScene = snapshot(fx.filmDir);
    const staleScenePreview = runStep(fx, 'vs.mjs', [
      'assemble',
      '--film', fx.filmDir,
      '--board', fx.boardDir,
      '--segment', '14',
      '--min-free-bytes', '1',
      '--json',
    ]);
    assert.equal(staleScenePreview.status, 2, staleScenePreview.stdout + staleScenePreview.stderr);
    assert.equal(staleScenePreview.json?.code, 'INVALID_PREVIEW');
    assert.match(staleScenePreview.stdout + staleScenePreview.stderr, /场景.*S35/);
    assert.equal(diffSnapshots(beforeScene, snapshot(fx.filmDir)).identical, true);

    // 3) 改镜头契约后沿用旧渲染记录，同样被拒且片子目录不变
    const shotsPath = join(fx.filmDir, 'shots.json');
    const shotsDoc = readJson(shotsPath);
    shotsDoc.shots.find((s) => s.id === 'S43').must_keep.push('新增约束');
    writeJson(shotsPath, shotsDoc);

    const beforeContract = snapshot(fx.filmDir);
    const staleContractPreview = runStep(fx, 'vs.mjs', [
      'assemble',
      '--film', fx.filmDir,
      '--board', fx.boardDir,
      '--segment', '20',
      '--min-free-bytes', '1',
      '--json',
    ]);
    assert.equal(staleContractPreview.status, 2, staleContractPreview.stdout + staleContractPreview.stderr);
    assert.equal(staleContractPreview.json?.code, 'INVALID_PREVIEW');
    assert.match(staleContractPreview.stdout + staleContractPreview.stderr, /契约.*S43/);
    assert.equal(diffSnapshots(beforeContract, snapshot(fx.filmDir)).identical, true);
  });
});
