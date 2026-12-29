import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { verifyApprovalFile } from '../scripts/lib/approvals.mjs';
import { SKILL_ROOT } from '../scripts/lib/paths.mjs';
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

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;

function withFixture(t) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'legacy-v8-fx-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  return buildLegacyV8Fixture(tmpDir);
}

test('SC1 生成的夹具与 structure.json 逐项一致（镜头、节拍、台词、分段、签批锁定、账本、清单、暂停、尾卡）', (t) => {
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

  // 2. Root shots.json: 43 shots (40 Mode A with 29 keys, 3 Mode C with 30 keys), no segment/beats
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

  // 3. board/v8/approved.json & exported shots.json
  const approved = JSON.parse(readFileSync(join(fx.boardDir, 'approved.json'), 'utf8'));
  const exported = JSON.parse(readFileSync(join(fx.boardDir, 'board', 'shots.json'), 'utf8'));
  assert.equal(Object.keys(approved).length, spec.keyShapes.approvedTopKeys);
  assert.equal(approved.script.data.shots.length, spec.counts.shots);
  assert.equal(exported.shots.length, spec.counts.shots);

  // Direction key shapes: 40 Mode A = 21 keys, 3 Mode C = 22 keys; exported = 30 keys on all 43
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

  // Frames & images & audios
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

  // 4. Legacy marker, cast manifests, setting changes, character map
  const marker = JSON.parse(readFileSync(join(fx.filmDir, 'legacy-migration.json'), 'utf8'));
  assert.equal(Object.keys(marker).length, spec.keyShapes.legacyMarkerKeys);
  for (const [dirName, expectedCount] of Object.entries(spec.counts.selectedGroupCounts)) {
    const m = JSON.parse(readFileSync(join(fx.filmDir, 'cast', dirName, 'manifest.json'), 'utf8'));
    assert.equal(Object.keys(m).length, spec.keyShapes.castManifestKeys);
    assert.equal(m.images.length, expectedCount);
  }
  const settingChanges = JSON.parse(readFileSync(fx.settingChangesPath, 'utf8'));
  assert.equal(Object.keys(settingChanges).length, spec.keyShapes.settingChangesKeys);
  assert.equal(settingChanges.changes.length, spec.boundaries.changedSelection.length);
  const charMap = JSON.parse(readFileSync(fx.characterMapPath, 'utf8'));
  assert.equal(Object.keys(charMap).length, spec.keyShapes.characterMapKeys);
  assert.equal(charMap.characters.length, 1);

  // 5. Approvals: 5 rebase-touched locks + exact covered counts and intersections + signed with test key (NOT real key)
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

  // 6. orders.jsonl: 524 rows, exact type counts, segmented draft rows have segment === shot, 0 video orders for Mode C
  const orderLines = readFileSync(join(fx.filmDir, 'orders.jsonl'), 'utf8').trim().split('\n');
  assert.equal(orderLines.length, spec.counts.ordersTotal);
  const orders = orderLines.map((l) => JSON.parse(l));
  const byType = {};
  for (const row of orders) byType[row.type] = (byType[row.type] || 0) + 1;
  assert.deepEqual(byType, spec.counts.ordersByType);

  const orderOnly = orders.filter((r) => r.type === 'order');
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
});

test('SC2 夹具在 main 现有工具上跑通 rebase --dry-run / rebase / validate / preflight / check / open（假 gh）', {
  skip: HAS_FFMPEG ? false : '缺 ffmpeg，无法通过 film-board 尾卡图片解码检查',
}, (t) => {
  const fx = withFixture(t);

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

  // 2. Formal adopt rebase (exit 0 + updates CH05 while keeping other 6 characters unchanged)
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
  assert.equal(ghState.subIssues.length, 20, 'must link all 20 child issues to parent');
  const calls = fx.fakeGh.readCalls();
  assert.ok(calls.length > 0, 'fake gh must intercept calls');
  assert.equal(fx.fakeGh.realNetworkCalls(), 0, '0 calls may go to real GitHub');

  // 7. Harness also runs batch.mjs cleanly against fake gh state
  const parentMatch = /#(\d+)$/.exec(openRes.json.message);
  assert.ok(parentMatch);
  const batchRes = runStep(fx, 'batch.mjs', ['status', '--issue', `${fx.repo}#${parentMatch[1]}`]);
  assert.equal(batchRes.status, 0, `batch.mjs status failed: ${batchRes.stderr}\n${batchRes.stdout}`);
  assert.ok(batchRes.json && typeof batchRes.json === 'object');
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
