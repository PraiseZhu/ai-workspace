import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { verifyApprovalFile } from '../scripts/lib/approvals.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { resolveVideoApprovalsDir, resolveVideoLibraryDir, SKILL_ROOT } from '../scripts/lib/paths.mjs';
import { buildLegacyV8Fixture, loadStructure } from './fixtures/legacy-v8/build.mjs';
import { diffSnapshots, runStep, snapshot } from './fixtures/legacy-v8/harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(HERE, 'fixtures', 'legacy-v8');
const TRACKED_NEW_FILES = [
  join(FIXTURE_DIR, 'structure.json'),
  join(FIXTURE_DIR, 'build.mjs'),
  join(FIXTURE_DIR, 'harness.mjs'),
  join(HERE, 'legacy-v8-fixture.test.mjs'),
];

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function withFixture(t) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'legacy-v8-fx-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  return buildLegacyV8Fixture(tmpDir);
}

function sizeHistogram(arrays) {
  const counts = {};
  for (const arr of arrays) {
    const key = String(arr.length);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

test('SC1 生成的夹具与 structure.json 逐项一致（镜头、节拍、台词、分段、签批锁定与历史、账本、清单、暂停、尾卡）', (t) => {
  const fx = withFixture(t);
  const spec = loadStructure();

  // 1. film.json & bible.json key shapes and specs
  const film = JSON.parse(readFileSync(join(fx.filmDir, 'film.json'), 'utf8'));
  const bible = JSON.parse(readFileSync(join(fx.filmDir, 'bible.json'), 'utf8'));
  assert.equal(Object.keys(film).length, spec.keyShapes.filmJsonKeys);
  assert.equal(Object.keys(bible).length, spec.keyShapes.bibleJsonKeys);
  assert.equal(film.fps, spec.specs.fps);
  assert.equal(film.resolution, spec.specs.resolution);
  assert.equal(film.aspect, spec.specs.aspect);
  assert.equal(film.total_frames, spec.specs.sourceFrames);
  assert.equal(film.duration_sec, spec.specs.storyBoundarySec);
  assert.equal(film.native_timing.audio_start_us, spec.specs.originalAudioStartUs);
  assert.equal(film.native_timing.duration_us, spec.specs.originalDurationUs);
  assert.equal(film.native_timing.tail_display_sec, spec.specs.lastStoryFrameSeconds);
  assert.equal(film.characters.length, spec.counts.rootCharacters);
  assert.equal(bible.characters.length, spec.counts.rootCharacters);
  for (const ch of [...film.characters, ...bible.characters]) {
    assert.deepEqual(Object.keys(ch).sort(), [...spec.boundaries.characterFieldSet].sort());
  }
  assert.equal(film.egress_allowlist.length, spec.counts.egressAllowlistRules);
  assert.equal(
    film.egress_allowlist.filter((r) => r.services.length === 1).length,
    spec.counts.egressSingleServiceRules,
  );
  assert.equal(
    film.egress_allowlist.filter((r) => r.services.length === 2).length,
    spec.counts.egressDualServiceRules,
  );
  assert.equal(bible.approved_refs.length, spec.counts.bibleApprovedRefs);
  assert.equal(bible.never.length, spec.counts.bibleNeverCount);
  assert.equal(bible.rules.length, spec.counts.bibleRulesCount);

  // 2. Root shots.json: 43 shots (40 Mode A with 29 keys, 3 Mode C with 30 keys), no segment/beats, exact distributions
  const rootShotsDoc = JSON.parse(readFileSync(join(fx.filmDir, 'shots.json'), 'utf8'));
  assert.equal(rootShotsDoc.shots.length, spec.counts.shots);
  let modeACount = 0;
  let modeCCount = 0;
  let totalBeats = 0;
  for (const shot of rootShotsDoc.shots) {
    assert.equal(Object.hasOwn(shot, 'segment'), false, `${shot.id} root shot must not have segment`);
    assert.equal(Object.hasOwn(shot, 'beats'), false, `${shot.id} root shot must not have beats`);
    const keyCount = Object.keys(shot).length;
    if (shot.mode === 'A') {
      modeACount += 1;
      assert.equal(keyCount, spec.keyShapes.rootShotKeysByMode.A, `${shot.id} Mode A root key count`);
      assert.equal(Object.hasOwn(shot, 'expected_events'), false);
    } else if (shot.mode === 'C') {
      modeCCount += 1;
      assert.equal(keyCount, spec.keyShapes.rootShotKeysByMode.C, `${shot.id} Mode C root key count`);
      assert.ok(Array.isArray(shot.expected_events));
    } else {
      assert.fail(`Unexpected mode ${shot.mode}`);
    }
    totalBeats += shot.beat_offsets.length;
  }
  assert.equal(modeACount, spec.counts.modeAShots);
  assert.equal(modeCCount, spec.counts.modeCShots);
  assert.equal(totalBeats, spec.counts.beats);
  assert.equal(rootShotsDoc.shots.at(-1).duration_sec, spec.specs.lastShotOriginalSec);
  assert.deepEqual(
    sizeHistogram(rootShotsDoc.shots.map((s) => s.must_keep)),
    spec.counts.rootMustKeepSizes,
  );
  assert.deepEqual(
    sizeHistogram(rootShotsDoc.shots.map((s) => s.props)),
    spec.counts.rootPropsSizes,
  );

  // Retired character wording ('角色05') appears ONLY in the 3 designated rename shots [S28, S29, S31]
  const retiredShotsBefore = rootShotsDoc.shots
    .filter((s) => s.characters.includes('角色05'))
    .map((s) => s.id);
  assert.deepEqual(
    retiredShotsBefore,
    spec.boundaries.oldGroupsWithRetiredWording.map((o) => `S${String(o).padStart(2, '0')}`),
  );

  // 3. board/v8/approved.json & exported shots.json
  const approved = JSON.parse(readFileSync(join(fx.boardDir, 'approved.json'), 'utf8'));
  const exported = JSON.parse(readFileSync(join(fx.boardDir, 'board', 'shots.json'), 'utf8'));
  assert.equal(Object.keys(approved).length, spec.keyShapes.approvedTopKeys);
  assert.equal(approved.script.data.shots.length, spec.counts.shots);
  assert.equal(exported.shots.length, spec.counts.shots);

  let dirA = 0;
  let dirC = 0;
  let firstLastDiffs = 0;
  for (let i = 0; i < approved.script.data.shots.length; i += 1) {
    const s = approved.script.data.shots[i];
    const dirKeys = Object.keys(s.direction).length;
    if (s.direction.mode === 'A') {
      dirA += 1;
      assert.equal(dirKeys, spec.keyShapes.directionKeysByMode.A, `${s.id} Mode A direction key count`);
    } else {
      dirC += 1;
      assert.equal(dirKeys, spec.keyShapes.directionKeysByMode.C, `${s.id} Mode C direction key count`);
    }
    assert.equal(Object.keys(exported.shots[i]).length, spec.keyShapes.exportShotKeys);
    if (rootShotsDoc.shots[i].frames !== exported.shots[i].frames) {
      firstLastDiffs += 1;
    }
  }
  assert.equal(dirA, spec.counts.modeAShots);
  assert.equal(dirC, spec.counts.modeCShots);
  assert.equal(firstLastDiffs, spec.boundaries.firstLastDifferences);
  assert.equal(approved.script.data.shots.at(-1).seconds, spec.specs.lastShotApprovedSec);

  // Exact shot-by-shot alignment for all 11 ruleChangeShotOrdinals fields between root shots.json and board direction
  for (const [field, expectedOrdinals] of Object.entries(spec.boundaries.ruleChangeShotOrdinals)) {
    const actualOrdinals = [];
    for (let i = 0; i < rootShotsDoc.shots.length; i += 1) {
      const rootVal = rootShotsDoc.shots[i][field];
      const dirVal = approved.script.data.shots[i].direction[field];
      if (JSON.stringify(rootVal) !== JSON.stringify(dirVal)) {
        actualOrdinals.push(i + 1);
      }
    }
    assert.deepEqual(actualOrdinals, expectedOrdinals, `ruleChangeShotOrdinals.${field} mismatch`);
  }

  // Frames, images, audios
  const totalImages = approved.frames.data.reduce((sum, f) => sum + f.images.length, 0);
  const totalAudios = approved.frames.data.filter((f) => Boolean(f.audio)).length;
  assert.equal(totalImages, spec.counts.boardImages);
  assert.equal(totalAudios, spec.counts.shotAudios);
  const singleImgOrdinals = approved.frames.data
    .map((f, idx) => (f.images.length === 1 ? idx + 1 : null))
    .filter((v) => v !== null);
  assert.deepEqual(singleImgOrdinals, spec.counts.singleImageOrdinals);

  // Dialogue cues, slices, across-shot, across-segment
  const dialogue = approved.dialogue.data;
  assert.equal(dialogue.length, spec.counts.dialogueCues);
  assert.equal(new Set(dialogue.map((d) => d.speaker)).size, spec.counts.voiceClasses);
  const totalSlices = dialogue.reduce((sum, d) => sum + d.shots.length, 0);
  assert.equal(totalSlices, spec.counts.dialogueShotSlices);
  const acrossShotCues = dialogue.filter((d) => d.shots.length > 1).map((d) => d.cue);
  assert.deepEqual(acrossShotCues, spec.counts.dialogueAcrossShots);

  // Preview segments (18) vs Production segments (20) & migration_preview shape
  assert.equal(approved.script.data.preview, undefined);
  assert.equal(approved.script.data.selection.locks, undefined);
  assert.equal(approved.script.data.migration_preview.segments.length, spec.counts.previewSegments);
  assert.equal(approved.segments.data.length, spec.counts.productionSegments);
  const segByShot = new Map();
  approved.segments.data.forEach((seg, idx) => {
    for (const sid of seg.ids) segByShot.set(sid, idx + 1);
  });
  const acrossSegCues = dialogue
    .filter((d) => new Set(d.shots.map((sid) => segByShot.get(sid))).size > 1)
    .map((d) => d.cue);
  assert.deepEqual(acrossSegCues, spec.counts.dialogueAcrossSegments);

  // Tail card (48 frames @ 24fps = 2s, after S43, not in shots or segments)
  const tail = approved.tail_card.data;
  assert.equal(tail.frames, spec.specs.tailFrames);
  assert.equal(tail.fps, spec.specs.tailFps);
  assert.equal(tail.duration_sec, spec.specs.tailSeconds);
  assert.equal(tail.start_sec, spec.specs.storyBoundarySec);
  assert.equal(tail.end_sec, spec.specs.totalSec);
  assert.equal(tail.after_shot, 'S43');
  assert.equal(approved.script.data.shots.some((s) => s.id === 'END'), false);

  // 4. Legacy marker, cast manifests (including choice.picks string type), setting changes, character map
  const marker = JSON.parse(readFileSync(join(fx.filmDir, 'legacy-migration.json'), 'utf8'));
  assert.equal(Object.keys(marker).length, spec.keyShapes.legacyMarkerKeys);
  for (const [dirName, expectedCount] of Object.entries(spec.counts.selectedGroupCounts)) {
    const m = JSON.parse(readFileSync(join(fx.filmDir, 'cast', dirName, 'manifest.json'), 'utf8'));
    assert.equal(Object.keys(m).length, spec.keyShapes.castManifestKeys);
    assert.equal(m.images.length, expectedCount);
    assert.equal(m.choice.picks.length, expectedCount);
    assert.ok(m.choice.picks.every((p) => typeof p === 'string' && p.length > 0), `${dirName} choice.picks must be strings`);
  }
  const settingChanges = JSON.parse(readFileSync(fx.settingChangesPath, 'utf8'));
  assert.equal(Object.keys(settingChanges).length, spec.keyShapes.settingChangesKeys);
  assert.equal(settingChanges.changes.length, spec.boundaries.changedSelection.length);
  const charMap = JSON.parse(readFileSync(fx.characterMapPath, 'utf8'));
  assert.equal(Object.keys(charMap).length, spec.keyShapes.characterMapKeys);
  assert.equal(charMap.characters.length, 1);

  // 5. Approvals: history counts, request media counts, 5 rebase-touched locks, exact covered counts & intersections
  const approvalFilesInFilm = readdirSync(join(fx.filmDir, 'approvals')).filter((n) => n.endsWith('.json'));
  const requestFilesInFilm = readdirSync(join(fx.filmDir, 'approvals', 'requests')).filter((n) => n.endsWith('.request.json'));
  for (const [gate, hc] of Object.entries(spec.approvals.historyCounts)) {
    const copies = approvalFilesInFilm.filter((n) => n.startsWith(`${gate}-v`));
    const reqs = requestFilesInFilm.filter((n) => n.startsWith(`${gate}-v`));
    assert.equal(copies.length, hc.copies, `${gate} approval copy count`);
    assert.equal(reqs.length, hc.requests, `${gate} request count`);
  }
  for (const [gate, expectedMediaCount] of Object.entries(spec.approvals.requestMediaCounts)) {
    const reqDoc = JSON.parse(readFileSync(fx.approvals[gate].requestPath, 'utf8'));
    assert.equal(reqDoc.media.length, expectedMediaCount, `${gate} active request media count`);
  }

  const activeDocs = {
    g1: JSON.parse(readFileSync(fx.approvals.g1.filmApprovalPath, 'utf8')),
    scope: JSON.parse(readFileSync(fx.approvals.scope.filmApprovalPath, 'utf8')),
    egress: JSON.parse(readFileSync(fx.approvals.egress.filmApprovalPath, 'utf8')),
  };
  assert.equal(activeDocs.g1.payload.files.length, spec.approvals.coveredFileCounts.g1);
  assert.equal(activeDocs.scope.payload.files.length, spec.approvals.coveredFileCounts.scope);
  assert.equal(activeDocs.egress.payload.files.length, spec.approvals.coveredFileCounts.egress);
  const totalRefs = Object.values(activeDocs).reduce((sum, d) => sum + d.payload.files.length, 0);
  assert.equal(totalRefs, spec.approvals.coveredFileCounts.totalRefs);

  const pairGates = new Map();
  for (const [gate, doc] of Object.entries(activeDocs)) {
    for (const f of doc.payload.files) {
      const key = `${f.path}::${f.sha256}`;
      if (!pairGates.has(key)) pairGates.set(key, []);
      pairGates.get(key).push(gate);
    }
  }
  assert.equal(pairGates.size, spec.approvals.coveredFileCounts.uniquePairs);
  const intersections = {};
  for (const gates of pairGates.values()) {
    const label = ['g1', 'scope', 'egress'].filter((g) => gates.includes(g)).join('+');
    intersections[label] = (intersections[label] || 0) + 1;
  }
  assert.deepEqual(intersections, spec.approvals.intersections);

  let rebaseLockCount = 0;
  for (const lockSpec of spec.approvals.rebaseTouchedLocks) {
    for (const gate of lockSpec.gates) {
      assert.ok(
        activeDocs[gate].payload.files.some((f) => f.path === lockSpec.path),
        `${gate} must lock ${lockSpec.path}`,
      );
      rebaseLockCount += 1;
    }
  }
  assert.equal(rebaseLockCount, spec.approvals.rebaseTouchedLockCount);

  // Verify signatures succeed under test pubkey and fail under production pubkey (if present)
  for (const gate of ['g1', 'scope', 'egress']) {
    const verified = verifyApprovalFile(fx.filmDir, fx.approvals[gate].filmApprovalPath, {
      gate,
      env: fx.env,
      pubPath: fx.signing.pubPath,
      checkCoveredFiles: true,
      checkScope: true,
    });
    assert.equal(verified.ok, true);
    const prodPub = join(SKILL_ROOT, 'config', 'approval.pub');
    if (existsSync(prodPub)) {
      assert.throws(() =>
        verifyApprovalFile(fx.filmDir, fx.approvals[gate].filmApprovalPath, {
          gate,
          env: fx.env,
          pubPath: prodPub,
        }),
      );
    }
  }

  // 6. orders.jsonl: 524 rows, exact distributions, actual_files 4-key shape, materialized files, segment === shot
  const orderLines = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8').trim().split('\n');
  assert.equal(orderLines.length, spec.counts.ordersTotal);
  const orders = orderLines.map((l) => JSON.parse(l));
  const byType = {};
  for (const row of orders) byType[row.type] = (byType[row.type] || 0) + 1;
  assert.deepEqual(byType, spec.counts.ordersByType);

  const orderOnly = orders.filter((r) => r.type === 'order');
  const collectOnly = orders.filter((r) => r.type === 'collect');
  assert.deepEqual(sizeHistogram(orderOnly.map((r) => r.ref_shas)), spec.counts.orderRefShasSizes);
  assert.deepEqual(sizeHistogram(collectOnly.map((r) => r.files)), spec.counts.collectFilesSizes);

  const videoCollects = collectOnly.filter((r) => r.step === 'video');
  assert.equal(videoCollects.length, spec.counts.collectSteps.video);
  for (const vc of videoCollects) {
    assert.equal(vc.actual_files.length, 1);
    const af = vc.actual_files[0];
    assert.deepEqual(Object.keys(af).sort(), ['duration_sec', 'fps', 'frames', 'path']);
    assert.equal(typeof af.duration_sec, 'number');
    assert.equal(Number.isInteger(af.fps) && af.fps === 24, true);
    assert.equal(Number.isInteger(af.frames) && af.frames === 121, true);
    assert.equal(typeof af.path, 'string');
  }

  // Every collect row's input_sha must match its paired order row's input_sha (0 mismatches; 1 keyframe pair with null)
  const orderById = new Map(orderOnly.map((o) => [o.order_id, o]));
  let nullInputPairs = 0;
  for (const col of collectOnly) {
    const ord = orderById.get(col.order_id);
    assert.ok(ord, `collect ${col.order_id} must reference an existing order`);
    assert.equal(col.input_sha, ord.input_sha, `collect ${col.order_id} input_sha must match order input_sha`);
    assert.equal(col.step, ord.step, `collect ${col.order_id} step must match order step`);
    assert.equal(col.shot, ord.shot, `collect ${col.order_id} shot must match order shot`);
    if (col.input_sha === null) {
      assert.equal(col.step, 'keyframe', 'null input_sha collect must be keyframe step');
      nullInputPairs += 1;
    }
  }
  assert.equal(nullInputPairs, 1, 'exact 1 keyframe order+collect pair has input_sha: null');

  // Mode C shots carry synthetic scene/scene.js source files (exact 3 files, non-Mode-C shots have none)
  const modeCShotList = spec.counts.modeCOrdinals.map((o) => `S${String(o).padStart(2, '0')}`);
  let sceneFileCount = 0;
  for (let ord = 1; ord <= spec.counts.shots; ord += 1) {
    const sid = `S${String(ord).padStart(2, '0')}`;
    const scenePath = join(fx.filmDir, 'shots', sid, 'scene', 'scene.js');
    if (modeCShotList.includes(sid)) {
      assert.equal(existsSync(scenePath), true, `Mode C shot ${sid} must have synthetic scene/scene.js`);
      const checkSyntax = spawnSync(process.execPath, ['--check', scenePath], { encoding: 'utf8' });
      assert.equal(checkSyntax.status, 0, `scene.js syntax check failed for ${sid}: ${checkSyntax.stderr}`);
      sceneFileCount += 1;
    } else {
      assert.equal(existsSync(scenePath), false, `Mode A shot ${sid} must not have scene/scene.js`);
    }
  }
  assert.equal(sceneFileCount, spec.counts.modeCSceneFiles);

  // Every file referenced by collect/import/render/trim exists on disk with matching SHA-256
  for (const row of orders) {
    if (!Array.isArray(row.files)) continue;
    for (const f of row.files) {
      const abs = join(fx.filmDir, f.path);
      assert.equal(existsSync(abs), true, `referenced ledger file must exist: ${f.path}`);
      assert.equal(sha256File(abs), f.sha256, `referenced ledger file sha256 mismatch: ${f.path}`);
    }
  }

  const segmentedOrders = orderOnly.filter((r) => typeof r.segment === 'string');
  const unsegmentedOrders = orderOnly.filter((r) => r.segment === undefined);
  const legacyVideoNoPhase = orderOnly.filter((r) => r.step === 'video' && r.phase === undefined);
  const draftOrders = orderOnly.filter((r) => r.phase === 'draft');
  assert.equal(segmentedOrders.length, spec.counts.ordersDraftShape.segmentedRows);
  assert.equal(unsegmentedOrders.length, spec.counts.ordersDraftShape.noExplicitSegment);
  assert.equal(legacyVideoNoPhase.length, spec.counts.ordersDraftShape.legacyVideoRowsWithoutPhase);
  assert.equal(draftOrders.length, spec.counts.ordersDraftShape.draftRows);
  for (const r of segmentedOrders) {
    assert.equal(r.segment, r.shot, `historical order ${r.order_id} segment must equal old shot id`);
    assert.equal(/^\d+$/.test(r.segment), false, 'historical segment must be non-numeric shot id');
  }
  const modeCIds = new Set(spec.counts.modeCOrdinals.map((o) => `S${String(o).padStart(2, '0')}`));
  assert.equal(
    orderOnly.filter((r) => r.step === 'video' && modeCIds.has(r.shot)).length,
    spec.counts.syntheticVideoOrdersForRender,
  );
  const renderRows = orders.filter((r) => r.type === 'render');
  const fullRenderByShot = new Map();
  for (const r of renderRows) {
    if (!r.preview) fullRenderByShot.set(r.shot, r.frame_count);
  }
  assert.deepEqual(
    ['S18', 'S35', 'S43'].map((id) => fullRenderByShot.get(id)),
    spec.counts.renderLatestFullFrameCounts,
  );

  // 7. assets.json: 1132 rows, 477 under films/<codename>/, 295 distinct names, 1081 distinct digests
  const assets = JSON.parse(readFileSync(fx.assetsPath, 'utf8'));
  assert.equal(assets.length, spec.counts.assetsTotal);
  assert.equal(
    assets.filter((a) => a.path.startsWith(`films/${fx.codename}/`)).length,
    spec.counts.assetsForFilmUnderFilms,
  );
  assert.equal(new Set(assets.map((a) => a.name)).size, spec.counts.assetsDistinctNames);
  assert.equal(new Set(assets.map((a) => a.path)).size, spec.counts.assetsDistinctPaths);
  assert.equal(new Set(assets.map((a) => a.sha256)).size, spec.counts.assetsDistinctDigests);
  assert.ok(assets.every((a) => /^[0-9a-f]{64}$/.test(a.sha256)));

  // 8. pauses.jsonl: 2 rows matching pause -> resume(preproduction)
  const pauses = readFileSync(join(fx.filmDir, 'pauses.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(pauses.length, spec.counts.pausesRows);
  assert.deepEqual(
    pauses.map((p) => ({ action: p.action, scope: p.scope ?? null })),
    spec.pausesSequence,
  );

  // 9. When ffmpeg/ffprobe are present, verify synthetic MOV/MP4 media are actually decodable with exact frame counts
  if (HAS_FFMPEG) {
    const probeFrames = (relPath) => {
      const out = execFileSync(
        'ffprobe',
        ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames,r_frame_rate', '-of', 'json', join(fx.filmDir, relPath)],
        { encoding: 'utf8' },
      );
      const stream = JSON.parse(out).streams[0];
      return { frames: Number(stream.nb_read_frames), rate: stream.r_frame_rate };
    };
    assert.deepEqual(probeFrames('shots/S18/v1/S18-render.mov'), { frames: 240, rate: '24/1' });
    assert.deepEqual(probeFrames('shots/S35/v1/S35-render.mov'), { frames: 114, rate: '24/1' });
    assert.deepEqual(probeFrames('shots/S43/v1/S43-render.mov'), { frames: 240, rate: '24/1' });
    assert.deepEqual(probeFrames(videoCollects[0].files[0].path), { frames: 121, rate: '24/1' });
    const firstTrim = orders.find((r) => r.type === 'trim');
    assert.deepEqual(probeFrames(firstTrim.files[0].path), { frames: 120, rate: '24/1' });
  }
});

test('SC2 夹具在 main 现有工具上跑通 rebase --dry-run / rebase / validate / preflight / check / open（假 gh）与沙盒隔离', {
  skip: HAS_FFMPEG ? false : '缺 ffmpeg/ffprobe，无法执行媒体解码与分段预览检查',
}, (t) => {
  // Verify sandbox env completely blocks host VIDEO_STUDIO_APPROVALS_DIR / VIDEO_STUDIO_LIB_DIR overrides (P1 ①)
  const sentinelRoot = mkdtempSync(join(tmpdir(), 'legacy-v8-sentinel-'));
  t.after(() => rmSync(sentinelRoot, { recursive: true, force: true }));
  const prevApprovals = process.env.VIDEO_STUDIO_APPROVALS_DIR;
  const prevLib = process.env.VIDEO_STUDIO_LIB_DIR;
  const prevMigration = process.env.VIDEO_STUDIO_LIBRARY_MIGRATION;
  process.env.VIDEO_STUDIO_APPROVALS_DIR = join(sentinelRoot, 'host-approvals');
  process.env.VIDEO_STUDIO_LIB_DIR = join(sentinelRoot, 'host-lib');
  process.env.VIDEO_STUDIO_LIBRARY_MIGRATION = 'sentinel-override';

  let fx;
  try {
    fx = withFixture(t);
  } finally {
    if (prevApprovals === undefined) delete process.env.VIDEO_STUDIO_APPROVALS_DIR;
    else process.env.VIDEO_STUDIO_APPROVALS_DIR = prevApprovals;
    if (prevLib === undefined) delete process.env.VIDEO_STUDIO_LIB_DIR;
    else process.env.VIDEO_STUDIO_LIB_DIR = prevLib;
    if (prevMigration === undefined) delete process.env.VIDEO_STUDIO_LIBRARY_MIGRATION;
    else process.env.VIDEO_STUDIO_LIBRARY_MIGRATION = prevMigration;
  }

  assert.equal(resolveVideoApprovalsDir({ env: fx.env }), fx.approvalsDir);
  assert.equal(resolveVideoApprovalsDir({ env: fx.envSign }), fx.approvalsDir);
  assert.equal(resolveVideoLibraryDir({ env: fx.env }), fx.videoLibraryDir);
  assert.equal(resolveVideoLibraryDir({ env: fx.envSign }), fx.videoLibraryDir);
  assert.equal(fx.env.VIDEO_STUDIO_LIBRARY_MIGRATION, undefined);
  assert.equal(fx.envSign.VIDEO_STUDIO_LIBRARY_MIGRATION, undefined);
  assert.equal(fx.signing.runVs(['validate', '--film', fx.filmDir, '--json']).status, 0);

  // 1. adopt rebase --dry-run (exit 0 + zero file modifications)
  const beforeDry = snapshot(fx.filmDir);
  const dryRes = runStep(fx, 'vs.mjs', [
    'adopt', 'rebase',
    '--project', fx.filmDir,
    '--character-map', fx.characterMapPath,
    '--board', fx.boardDir,
    '--reason', '合成夹具干跑回归',
    '--dry-run',
    '--json',
  ]);
  assert.equal(dryRes.status, 0, `rebase --dry-run failed: ${dryRes.stderr}\n${dryRes.stdout}`);
  assert.equal(dryRes.json?.ok, true);
  assert.equal(dryRes.json?.dry_run, true);
  const afterDry = snapshot(fx.filmDir);
  const dryDiff = diffSnapshots(beforeDry, afterDry);
  assert.equal(dryDiff.identical, true, `dry-run modified filmDir: ${JSON.stringify(dryDiff)}`);

  // 2. Formal adopt rebase (exit 0 + updates CH05 while keeping other 6 characters unchanged & clearing retired wording)
  const beforeChars = JSON.parse(readFileSync(join(fx.filmDir, 'film.json'), 'utf8')).characters;
  const rebaseRes = runStep(fx, 'vs.mjs', [
    'adopt', 'rebase',
    '--project', fx.filmDir,
    '--character-map', fx.characterMapPath,
    '--board', fx.boardDir,
    '--reason', '合成夹具正式更新',
    '--json',
  ], { snapshotDir: fx.filmDir });
  assert.equal(rebaseRes.status, 0, `rebase failed: ${rebaseRes.stderr}\n${rebaseRes.stdout}`);
  assert.equal(rebaseRes.json?.ok, true);
  assert.equal(rebaseRes.json?.dry_run, false);
  assert.equal(rebaseRes.json?.revision_count, 1);
  assert.ok(rebaseRes.diff.changed.some((c) => c.path === 'film.json'));
  assert.ok(rebaseRes.diff.changed.some((c) => c.path === 'bible.json'));
  assert.ok(rebaseRes.diff.changed.some((c) => c.path === 'shots.json'));
  assert.ok(rebaseRes.diff.changed.some((c) => c.path === 'legacy-migration.json'));

  const afterChars = JSON.parse(readFileSync(join(fx.filmDir, 'film.json'), 'utf8')).characters;
  assert.equal(afterChars.length, 7);
  assert.equal(afterChars[4].name, '角色05-修订');
  assert.equal(afterChars[4].design, '合成角色05-修订外观设定');
  for (const idx of [0, 1, 2, 3, 5, 6]) {
    assert.deepEqual(afterChars[idx], beforeChars[idx], `character index ${idx} must remain unchanged`);
  }
  const validCharNames = new Set(afterChars.map((c) => c.name));
  const afterShots = JSON.parse(readFileSync(join(fx.filmDir, 'shots.json'), 'utf8')).shots;
  for (const s of afterShots) {
    assert.equal(s.characters.includes('角色05'), false, `${s.id} must not retain retired character name after rebase`);
    for (const name of s.characters) {
      assert.equal(validCharNames.has(name), true, `${s.id} character ${name} must exist in updated film.characters`);
    }
  }

  // 3. vs.mjs validate (exit 0)
  const valRes = runStep(fx, 'vs.mjs', ['validate', '--film', fx.filmDir, '--json']);
  assert.equal(valRes.status, 0, `validate failed: ${valRes.stderr}\n${valRes.stdout}`);
  assert.equal(valRes.json?.ok, true);
  assert.equal(valRes.json?.shot_count, 43);

  // 4. roll.mjs preflight (exit 0, ready: true)
  const preRes = runStep(fx, 'roll.mjs', ['preflight', fx.rollInputPath]);
  assert.equal(preRes.status, 0, `preflight failed: ${preRes.stderr}\n${preRes.stdout}`);
  assert.equal(preRes.json?.ready, true, `preflight not ready: ${preRes.stdout}`);

  // 5. roll.mjs check (exit 0, 20 segments)
  const checkRes = runStep(fx, 'roll.mjs', ['check', fx.rollInputPath]);
  assert.equal(checkRes.status, 0, `check failed: ${checkRes.stderr}\n${checkRes.stdout}`);
  assert.equal(checkRes.json?.segments?.length, 20);

  // 6. roll.mjs open with fake gh (exit 0, 1 parent + 20 children, 0 real network calls)
  const openRes = runStep(fx, 'roll.mjs', ['open', fx.rollInputPath]);
  assert.equal(openRes.status, 0, `open failed: ${openRes.stderr}\n${openRes.stdout}`);
  assert.match(openRes.json?.message || '', new RegExp(`^批准执行 ${fx.repo}#\\d+$`));
  assert.equal(openRes.json?.children?.length, 20);

  const ghState = fx.fakeGh.readState();
  assert.equal(ghState.issues.length, 21, 'must create exactly 1 parent + 20 child issues');
  assert.ok(
    ghState.issues.every((item) => typeof item.created_at === 'string' && Date.parse(item.created_at) >= Date.parse('2026-12-26T00:00:00Z')),
    'fake gh issues must carry created_at >= 2026-12-26 for batch status/brief rules',
  );
  assert.equal(ghState.subIssues.length, 20, 'must link all 20 child issues to parent');
  const calls = fx.fakeGh.readCalls();
  assert.ok(calls.length > 0, 'fake gh must intercept calls');
  assert.equal(fx.fakeGh.realNetworkCalls(), 0, '0 calls may go to real GitHub');

  // 7. Harness runs batch.mjs cleanly against fake gh mirror
  const parentMatch = /#(\d+)$/.exec(openRes.json.message);
  assert.ok(parentMatch);
  const batchRes = runStep(fx, 'batch.mjs', ['status', '--issue', `${fx.repo}#${parentMatch[1]}`]);
  assert.equal(batchRes.status, 0, `batch.mjs status failed: ${batchRes.stderr}\n${batchRes.stdout}`);
  assert.ok(batchRes.json && typeof batchRes.json === 'object');

  // 8. Sandboxed vs.mjs resolves sibling film-board without import errors, and synthetic media decodes cleanly via ffprobe.
  //    (Do NOT assert assemble exits 0 under legacy render records — downstream #937 intentionally blocks legacy render provenance.)
  const seg14Res = runStep(fx, 'vs.mjs', [
    'assemble', '--film', fx.filmDir, '--board', fx.boardDir, '--segment', '14', '--min-free-bytes', '1',
  ]);
  const seg14Out = `${seg14Res.stdout}\n${seg14Res.stderr}`;
  assert.doesNotMatch(seg14Out, /ERR_MODULE_NOT_FOUND/, `sandboxed vs.mjs failed sibling module resolution: ${seg14Out}`);
  assert.doesNotMatch(seg14Out, /flow\.mjs/, `sandboxed vs.mjs failed to import film-board/flow.mjs: ${seg14Out}`);
  const s35Probe = JSON.parse(execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=codec_name,nb_read_frames,r_frame_rate', '-of', 'json', join(fx.filmDir, 'shots', 'S35', 'v1', 'S35-render.mov')],
    { encoding: 'utf8' },
  ));
  assert.equal(s35Probe.streams?.[0]?.codec_name, 'h264');
  assert.equal(Number(s35Probe.streams?.[0]?.nb_read_frames), 114);
  assert.equal(s35Probe.streams?.[0]?.r_frame_rate, '24/1');
  const previewProbe = JSON.parse(execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', join(fx.boardDir, 'board', 'preview.mp4')],
    { encoding: 'utf8' },
  ));
  const previewTypes = new Set((previewProbe.streams || []).map((s) => s.codec_type));
  assert.equal(previewTypes.has('video') && previewTypes.has('audio'), true, 'preview.mp4 must have decodable video+audio streams');

  // 9. Negative checks for fake-gh isolation & realNetworkCalls counter (P2 ⑤ — non-tautological!)
  const extUrlAttempt = spawnSync('gh', ['api', 'https://example.invalid/test'], {
    env: fx.env,
    encoding: 'utf8',
  });
  assert.notEqual(extUrlAttempt.status, 0, 'external URL attempt must be blocked');
  assert.equal(fx.fakeGh.realNetworkCalls(), 1, 'external URL attempt must increment realNetworkCalls');

  const otherRepoAttempt = spawnSync('gh', ['api', 'repos/other-org/other-repo/issues'], {
    env: fx.env,
    encoding: 'utf8',
  });
  assert.notEqual(otherRepoAttempt.status, 0, 'non-fixture repo attempt must be blocked');
  assert.equal(fx.fakeGh.realNetworkCalls(), 2, 'non-fixture repo attempt must increment realNetworkCalls');

  // Removing shim fails closed (isolated PATH has NO fallback to host gh)
  unlinkSync(fx.fakeGh.ghPath);
  const missingShim = spawnSync('gh', ['--version'], { env: fx.env, encoding: 'utf8' });
  assert.equal(missingShim.error?.code, 'ENOENT', 'missing fake-gh shim must fail closed with ENOENT');
});

test('SC3 全仓扫描新增文件不含真实摘要值、私钥或用户家目录路径', (t) => {
  const realHome = resolve(homedir());
  const homePatterns = [
    /\/Users\/[A-Za-z0-9._-]+/,
    /\/home\/[A-Za-z0-9._-]+/,
    /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/,
    /~\/AI-Agent\//,
  ];
  const hex64Pattern = /\b[0-9a-f]{64}\b/i;
  const pemKeyPattern = /BEGIN [A-Z ]*PRIVATE KEY/;

  for (const filePath of TRACKED_NEW_FILES) {
    const text = readFileSync(filePath, 'utf8');
    assert.equal(
      hex64Pattern.test(text),
      false,
      `${filePath} must not embed any 64-char hex digest literal`,
    );
    assert.equal(
      pemKeyPattern.test(text),
      false,
      `${filePath} must not embed any private key literal`,
    );
    assert.equal(
      text.includes(realHome),
      false,
      `${filePath} must not contain host home directory`,
    );
    for (const pat of homePatterns) {
      assert.equal(
        pat.test(text),
        false,
        `${filePath} matched forbidden home-path pattern ${pat}`,
      );
    }
  }

  // Also verify generated fixture files contain neither the real host home path nor any private key
  const fx = withFixture(t);
  const snap = snapshot(fx.filmDir);
  for (const rel of Object.keys(snap)) {
    if (!/\.(json|jsonl|md|txt|csv|mjs)$/i.test(rel)) continue;
    const text = readFileSync(join(fx.filmDir, rel), 'utf8');
    assert.equal(text.includes(realHome), false, `generated ${rel} leaked real host home path`);
    assert.equal(pemKeyPattern.test(text), false, `generated ${rel} leaked private key`);
  }
});
