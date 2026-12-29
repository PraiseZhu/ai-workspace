import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  LEGACY_MIGRATION_MARKER,
  adoptProject,
  computeScope,
  readFilm,
  readLegacyMigration,
  readShots,
  rebaseLegacyProject,
  sha256File,
} from '../scripts/lib/film.mjs';
import { buildShotContract, extractBibleRefShas } from '../scripts/lib/contract.mjs';
import { FIXTURES_DIR, createTempEnv, runVs, writeSyntheticPng } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';

function snapshotDirHashes(rootDir) {
  const result = {};
  const walk = (cur, prefix = '') => {
    if (!existsSync(cur)) return;
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(cur, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) result[rel] = sha256File(abs);
    }
  };
  walk(rootDir);
  return result;
}

function buildLegacyRebaseFixture(tmpRoot, { withOldSignedG0 = false, signing = null, durationSec = 25, filmCast, bibleCast } = {}) {
  const filmDir = join(tmpRoot, 'legacy-rebase-film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

  // 合成旧版角色 V（含 film.json 和 bible.json）+ 另一位未改动角色 W
  const filmPath = join(filmDir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.codename = 'synth-rebase-film';
  film.duration_sec = durationSec;
  film.characters = filmCast ?? [
    {
      id: 'V',
      name: '旧角色甲',
      description: '旧设定：短发、蓝外套',
      traits: ['短发', '蓝外套'],
      iron_rules: ['外套固定蓝色'],
      never: ['戴草帽'],
      legacy_note: '保留的旧备注',
      anchor_image: 'characters/V/old-front.png',
      refs: [{ label: '正面全身', file: 'characters/V/old-front.png', sha256: 'a'.repeat(64) }],
    },
    {
      id: 'W',
      name: '配角乙',
      traits: ['灰色风衣'],
      iron_rules: ['风衣系腰带'],
    },
  ];
  writeFileSync(filmPath, `${JSON.stringify(film, null, 2)}\n`, 'utf8');

  const biblePath = join(filmDir, 'bible.json');
  const bible = JSON.parse(readFileSync(biblePath, 'utf8'));
  bible.characters = bibleCast ?? [
    {
      id: 'V',
      name: '旧角色甲',
      description: '旧设定：短发、蓝外套',
      traits: ['短发', '蓝外套'],
      iron_rules: ['外套固定蓝色'],
      never: ['戴草帽'],
      approved_refs: [{ label: '正面全身', file: 'characters/V/old-front.png', sha256: 'a'.repeat(64) }],
      refs: [{ label: '正面全身', file: 'characters/V/old-front.png', sha256: 'a'.repeat(64) }],
    },
    {
      id: 'W',
      name: '配角乙',
      traits: ['灰色风衣'],
      iron_rules: ['风衣系腰带'],
    },
  ];
  writeFileSync(biblePath, `${JSON.stringify(bible, null, 2)}\n`, 'utf8');

  // 合成 4 镜，其中 3 镜（S01、S02、S04）引用旧版角色 V，1 镜（S03）无角色引用
  const shotsPath = join(filmDir, 'shots.json');
  const shotsDoc = {
    schema: 1,
    shots: [
      {
        id: 'S01',
        act: 1,
        scene: 'SC01',
        start_sec: 0,
        end_sec: 9.985,
        duration_sec: 9.985,
        title: '角色 V 开场特写',
        shot_type: 'closeup',
        camera: 'static',
        mode: 'A',
        frames: 'first',
        hands_visible: true,
        face_closeup: true,
        camera_move: false,
        version: 1,
        owner: '',
        characters: ['V'],
        props: [{ name: 'coat', detail: '蓝外套' }],
        must_keep: ['旧角色甲正面神情稳定'],
        intentional: [],
        targets: { hero_image: 'refs/keyframes/S01.png', avg_luma: 130, warmth_rb: 1.05, palette: [] },
      },
      {
        id: 'S02',
        act: 1,
        scene: 'SC01',
        start_sec: 9.985,
        end_sec: 14.985,
        duration_sec: 5,
        title: '走廊对话',
        shot_type: 'medium',
        camera: 'pan',
        mode: 'A',
        frames: 'first_last',
        hands_visible: false,
        face_closeup: false,
        camera_move: true,
        version: 1,
        owner: '',
        characters: ['V', 'W'],
        props: [],
        must_keep: ['外套固定蓝色'],
        intentional: [],
        targets: { hero_image: 'refs/keyframes/S02.png', avg_luma: 120, warmth_rb: 1.0, palette: [] },
      },
      {
        id: 'S03',
        act: 1,
        scene: 'SC02',
        start_sec: 14.985,
        end_sec: 19.985,
        duration_sec: 5,
        title: '空镜过场',
        shot_type: 'wide',
        camera: 'static',
        mode: 'C',
        frames: 'first',
        hands_visible: false,
        face_closeup: false,
        camera_move: false,
        version: 1,
        owner: '',
        props: [],
        must_keep: ['转场流畅'],
        intentional: [],
        expected_events: [{ start_frame: 10, end_frame: 20, label: 'fade' }],
        targets: { hero_image: 'refs/keyframes/S03.png', avg_luma: 90, warmth_rb: 0.95, palette: [] },
      },
      {
        id: 'S04',
        act: 1,
        scene: 'SC02',
        start_sec: 19.985,
        end_sec: 24.985,
        duration_sec: 5,
        title: '尾景背影',
        shot_type: 'wide',
        camera: 'tilt',
        mode: 'A',
        frames: 'first_last',
        hands_visible: false,
        face_closeup: false,
        camera_move: false,
        version: 1,
        owner: '',
        props: [],
        must_keep: ['保持角色背影一致'],
        intentional: [],
        targets: { hero_image: 'characters/V/old-front.png', avg_luma: 110, warmth_rb: 1.02, palette: [] },
      },
    ],
  };
  writeFileSync(shotsPath, `${JSON.stringify(shotsDoc, null, 2)}\n`, 'utf8');

  // 既有 approvals/ 文件（旧批准/普通记录）
  mkdirSync(join(filmDir, 'approvals', 'requests'), { recursive: true });
  writeFileSync(join(filmDir, 'approvals', 'legacy-note.txt'), 'keep-approvals-intact\n', 'utf8');

  if (withOldSignedG0 && signing) {
    grantSignedBudget(filmDir, signing, { gate: 'g0', images: null, videos: null, videoSec: null, words: '旧流程开拍' });
    grantSignedBudget(filmDir, signing, { gate: 'g1', videoModel: 'minimax-h3', words: '旧流程预算' });
  }

  // 正式迁入生成 legacy-migration.json
  adoptProject({ projectDir: filmDir, legacyMigrate: true });

  // 准备定角色新版定稿清单（角色 V，编号保持 V）
  const castFinalDir = join(filmDir, 'cast', 'V', 'final-001');
  mkdirSync(castFinalDir, { recursive: true });
  const frontPng = join(castFinalDir, 'front.png');
  const sidePng = join(castFinalDir, 'side.png');
  writeSyntheticPng(frontPng, 64, 64, 'char-v-new-front');
  writeSyntheticPng(sidePng, 64, 64, 'char-v-new-side');
  const frontSha = sha256File(frontPng);
  const sideSha = sha256File(sidePng);
  const previewSvg = join(castFinalDir, 'sheet.svg');
  writeFileSync(previewSvg, '<svg xmlns="http://www.w3.org/2000/svg"><text>V-final</text></svg>\n', 'utf8');
  const previewSha = sha256File(previewSvg);
  const manifest = {
    kind: '角色',
    phase: '已定稿',
    character: {
      id: 'V',
      name: '新版角色甲',
      description: '新设定：长发、红围巾',
      traits: ['长发', '红围巾'],
      iron_rules: ['红围巾固定绕颈两圈'],
      never: ['穿蓝外套'],
    },
    labels: ['正面全身', '侧面'],
    images: [
      { file: 'front.png', sha: frontSha, prompt: '正面全身，长发红围巾', model: 'midjourney', version: '9', channel: 'mivo-9', anchor: frontSha },
      { file: 'side.png', sha: sideSha, prompt: '侧面，长发红围巾', model: 'seedream', version: '5.5', channel: 'mivo-edit', anchor: frontSha },
    ],
    lock: frontSha,
    preview: { file: 'sheet.svg', sha: previewSha },
    acceptance: { sha: previewSha, reply: '本人确认新版角色 V 定稿' },
  };
  writeFileSync(join(castFinalDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 准备迁入后分镜版本 approved.json：
  // - S01 时长为精确 9.985011 秒（绝不可取整成 9.985），首尾帧做法由 first 改为 first_last
  // - S02 由 first_last 改为 first
  // - S04 调到 S03 之前（顺序调整：S01, S02, S04, S03）
  const boardDir = join(filmDir, 'board', 'v1');
  const boardAssetsDir = join(boardDir, 'board');
  mkdirSync(boardAssetsDir, { recursive: true });
  const imgPaths = ['s01-a.png', 's01-b.png', 's02-a.png', 's04-a.png', 's04-b.png', 's03-a.png'];
  const imgShas = {};
  for (const name of imgPaths) {
    const abs = join(boardAssetsDir, name);
    writeSyntheticPng(abs, 32, 32, `board-${name}`);
    imgShas[name] = sha256File(abs);
  }
  const approval = { approved: true, version: 1, record: '本人确认迁入后分镜 v1' };
  const approvedDoc = {
    script: {
      version: 1,
      approval,
      data: {
        shots: [
          { id: 'S01', scene: 'SC01', action: '开场特写', seconds: 9.985011, lines: [] },
          { id: 'S02', scene: 'SC01', action: '走廊对话', seconds: 5, lines: [] },
          { id: 'S04', scene: 'SC02', action: '尾景背影', seconds: 5.01, lines: [] },
          { id: 'S03', scene: 'SC02', action: '空镜过场', seconds: 5, lines: [] },
        ],
      },
    },
    frames: {
      version: 1,
      approval,
      data: [
        { id: 'S01', images: [{ file: 's01-a.png', sha256: imgShas['s01-a.png'] }, { file: 's01-b.png', sha256: imgShas['s01-b.png'] }] },
        { id: 'S02', images: [{ file: 's02-a.png', sha256: imgShas['s02-a.png'] }] },
        { id: 'S04', images: [{ file: 's04-a.png', sha256: imgShas['s04-a.png'] }, { file: 's04-b.png', sha256: imgShas['s04-b.png'] }] },
        { id: 'S03', images: [{ file: 's03-a.png', sha256: imgShas['s03-a.png'] }] },
      ],
    },
    segments: {
      version: 1,
      approval,
      data: [
        { scene: 'SC01', ids: ['S01', 'S02'], start_sec: 0, end_sec: 14.985, duration_sec: 14.985 },
        { scene: 'SC02', ids: ['S04', 'S03'], start_sec: 14.985, end_sec: 25.485, duration_sec: 10.5 },
      ],
    },
  };
  writeFileSync(join(boardDir, 'approved.json'), `${JSON.stringify(approvedDoc, null, 2)}\n`, 'utf8');

  return {
    filmDir,
    castFinalDir,
    boardDir,
    frontSha,
    sideSha,
    previewSha,
    manifest,
  };
}

test('SC1 adopt rebase --dry-run 只输出角色字段、每镜首尾帧/时长、3 镜角色引用和保留字段，夹具逐文件 SHA-256 不变', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc1-');
  try {
    const fx = buildLegacyRebaseFixture(tmp.root);
    const beforeAll = snapshotDirHashes(fx.filmDir);

    const rJson = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--dry-run', '--json'],
      tmp.env,
    );
    assert.equal(rJson.status, 0, rJson.stderr + rJson.stdout);
    const out = JSON.parse(rJson.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.dry_run, true);
    assert.deepEqual(out.updated_files, []);

    // 角色 V 字段差异
    assert.equal(out.characters.length, 1);
    const charV = out.characters[0];
    assert.equal(charV.id, 'V');
    const filmChangedFields = new Set(charV.film_changes.map((c) => c.field));
    assert.ok(filmChangedFields.has('name'));
    assert.ok(filmChangedFields.has('description'));
    assert.ok(filmChangedFields.has('traits'));
    assert.ok(filmChangedFields.has('iron_rules'));
    assert.ok(filmChangedFields.has('never'));
    assert.ok(filmChangedFields.has('refs'));
    assert.ok(charV.preserved_fields.film.includes('legacy_note'));

    const bibleChangedFields = new Set(charV.bible_changes.map((c) => c.field));
    assert.ok(bibleChangedFields.has('name'));
    assert.ok(bibleChangedFields.has('traits'));
    assert.ok(bibleChangedFields.has('approved_refs'));

    // 每镜首尾帧做法与时长差异（9.985011 不取整）
    const s01 = out.shots.find((s) => s.id === 'S01');
    const s02 = out.shots.find((s) => s.id === 'S02');
    const s04 = out.shots.find((s) => s.id === 'S04');
    const s03 = out.shots.find((s) => s.id === 'S03');
    assert.deepEqual(out.shots.map((s) => s.id), ['S01', 'S02', 'S04', 'S03']);
    assert.equal(s01.frames.before, 'first');
    assert.equal(s01.frames.after, 'first_last');
    assert.equal(s01.duration_sec.before, 9.985);
    assert.equal(s01.duration_sec.after, 9.985011);
    assert.equal(s02.frames.before, 'first_last');
    assert.equal(s02.frames.after, 'first');
    assert.equal(s04.order.before, 3);
    assert.equal(s04.order.after, 2);
    assert.ok(s01.preserved_fields.includes('mode'));
    assert.ok(s01.preserved_fields.includes('must_keep'));
    assert.ok(s03.preserved_fields.includes('expected_events'));

    // 恰好 3 镜（S01、S02、S04）引用角色 V / 旧设定
    const refShotIds = out.shot_character_references.map((r) => r.shot_id).sort();
    assert.deepEqual(refShotIds, ['S01', 'S02', 'S04']);
    assert.ok(s01.characters.includes('V'));
    assert.ok(s02.characters.includes('V'));
    assert.ok(s04.characters.includes('V'));
    assert.deepEqual(s03.characters, []);

    // 文本模式同样输出差异且不写文件
    const rText = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--dry-run'],
      tmp.env,
    );
    assert.equal(rText.status, 0, rText.stderr + rText.stdout);
    assert.match(rText.stdout, /LEGACY_REBASE_DRY_RUN/);
    assert.match(rText.stdout, /CHAR V film\.description:/);
    assert.match(rText.stdout, /SHOT S01 .*frames=first->first_last duration_sec=9\.985->9\.985011/);
    assert.match(rText.stdout, /SHOT S04 .*characters=V/);

    // 夹具逐文件 SHA-256 严格不变
    assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeAll);
  } finally {
    tmp.cleanup();
  }
});

test('SC2 正式运行只写三份文件和标记修订，逐位照抄 9.985011、保留编号 V、不改 approvals/ 与 preserve_legacy_rules', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc2-');
  try {
    const fx = buildLegacyRebaseFixture(tmp.root);
    const initialFilmSha = sha256File(join(fx.filmDir, 'film.json'));
    const beforeApprovals = snapshotDirHashes(join(fx.filmDir, 'approvals'));
    const beforeCast = snapshotDirHashes(join(fx.filmDir, 'cast'));
    const beforeBoard = snapshotDirHashes(join(fx.filmDir, 'board'));
    const castManifestSha = sha256File(join(fx.castFinalDir, 'manifest.json'));
    const boardApprovedSha = sha256File(join(fx.boardDir, 'approved.json'));

    const rRun = runVs(
      [
        'adopt',
        'rebase',
        '--project',
        fx.filmDir,
        '--cast',
        fx.castFinalDir,
        '--board',
        fx.boardDir,
        '--reason',
        '签新版 g0 前同步新版角色 V 与分镜 v1',
        '--json',
      ],
      tmp.env,
    );
    assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
    const out = JSON.parse(rRun.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.dry_run, false);
    assert.deepEqual(out.updated_files, ['film.json', 'bible.json', 'shots.json', LEGACY_MIGRATION_MARKER]);

    // film.json 与 bible.json 角色 V 等于定稿清单、编号仍为 V，未改动角色 W 保持原样
    const newFilm = readFilm(fx.filmDir);
    assert.deepEqual(newFilm.characters.map((c) => c.id), ['V', 'W']);
    const filmV = newFilm.characters.find((c) => c.id === 'V');
    assert.equal(filmV.id, 'V');
    assert.equal(filmV.name, '新版角色甲');
    assert.equal(filmV.description, '新设定：长发、红围巾');
    assert.deepEqual(filmV.traits, ['长发', '红围巾']);
    assert.deepEqual(filmV.iron_rules, ['红围巾固定绕颈两圈']);
    assert.deepEqual(filmV.never, ['穿蓝外套']);
    assert.equal(filmV.legacy_note, '保留的旧备注');
    assert.deepEqual(filmV.refs.map((r) => r.sha256), [fx.frontSha, fx.sideSha]);
    assert.equal(newFilm.characters.find((c) => c.id === 'W').name, '配角乙');

    const newBible = JSON.parse(readFileSync(join(fx.filmDir, 'bible.json'), 'utf8'));
    assert.deepEqual(newBible.characters.map((c) => c.id), ['V', 'W']);
    const bibleV = newBible.characters.find((c) => c.id === 'V');
    assert.equal(bibleV.id, 'V');
    assert.equal(bibleV.name, '新版角色甲');
    assert.equal(bibleV.description, '新设定：长发、红围巾');
    assert.deepEqual(bibleV.traits, ['长发', '红围巾']);
    assert.deepEqual(bibleV.iron_rules, ['红围巾固定绕颈两圈']);
    assert.deepEqual(bibleV.never, ['穿蓝外套']);
    assert.deepEqual(bibleV.refs.map((r) => r.sha256), [fx.frontSha, fx.sideSha]);
    assert.deepEqual(bibleV.approved_refs.map((r) => r.sha256), [fx.frontSha, fx.sideSha]);

    // shots.json 顺序、首尾帧做法一致，时长与 approved.json 逐位相等（9.985011 不被改成 9.985）
    const newShots = readShots(fx.filmDir);
    assert.deepEqual(newShots.map((s) => s.id), ['S01', 'S02', 'S04', 'S03']);
    assert.equal(newShots[0].duration_sec, 9.985011);
    assert.equal(String(newShots[0].duration_sec), '9.985011');
    assert.equal(newShots[0].frames, 'first_last');
    assert.equal(newShots[0].targets.hero_image, 'board/v1/board/s01-a.png');
    assert.equal(newShots[0].targets.last_image, 'board/v1/board/s01-b.png');
    assert.equal(newShots[1].duration_sec, 5);
    assert.equal(newShots[1].frames, 'first');
    assert.equal(newShots[1].targets.hero_image, 'board/v1/board/s02-a.png');
    assert.equal(Object.hasOwn(newShots[1].targets, 'last_image'), false);
    assert.equal(newShots[2].duration_sec, 5.01);
    assert.equal(newShots[2].frames, 'first_last');
    assert.equal(newShots[2].targets.hero_image, 'board/v1/board/s04-a.png');
    assert.equal(newShots[2].targets.last_image, 'board/v1/board/s04-b.png');
    assert.equal(newShots[3].duration_sec, 5);
    assert.equal(newShots[3].frames, 'first');
    assert.equal(newShots[3].targets.hero_image, 'board/v1/board/s03-a.png');
    // 更新后整片必须通过 vs.mjs validate 校验
    const rVal = runVs(['validate', '--film', fx.filmDir], tmp.env);
    assert.equal(rVal.status, 0, rVal.stderr + rVal.stdout);
    // 推不出的字段保留原值
    assert.equal(newShots[0].mode, 'A');
    assert.deepEqual(newShots[0].must_keep, ['旧角色甲正面神情稳定']);
    assert.equal(newShots[3].mode, 'C');
    assert.deepEqual(newShots[3].expected_events, [{ start_frame: 10, end_frame: 20, label: 'fade' }]);
    // scope 指纹锁入精确 9.985011
    assert.equal(computeScope(fx.filmDir).payload.shots[0].duration_sec, 9.985011);

    // 迁入标记新增 1 条修订，原始 film_sha256 保持不变，preserve_legacy_rules 不变
    const newFilmSha = sha256File(join(fx.filmDir, 'film.json'));
    const rawMarker = JSON.parse(readFileSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER), 'utf8'));
    assert.equal(rawMarker.film_sha256, initialFilmSha);
    assert.equal(rawMarker.revisions.length, 1);
    const rev = rawMarker.revisions[0];
    assert.equal(rev.from_film_sha256, initialFilmSha);
    assert.equal(rev.to_film_sha256, newFilmSha);
    assert.equal(rev.reason, '签新版 g0 前同步新版角色 V 与分镜 v1');
    assert.ok(Number.isFinite(Date.parse(rev.at)));
    assert.equal(rev.sources.cast[0].character_id, 'V');
    assert.equal(rev.sources.cast[0].manifest_sha256, castManifestSha);
    assert.equal(rev.sources.cast[0].preview_sha256, fx.previewSha);
    assert.deepEqual(rev.sources.cast[0].image_sha256s, [fx.frontSha, fx.sideSha]);
    assert.equal(rev.sources.board.approved_sha256, boardApprovedSha);
    assert.deepEqual(rawMarker.preserve_legacy_rules, {
      canary_version: false,
      legacy_slots: true,
      legacy_egress: true,
      legacy_dual_qc: true,
    });

    // readLegacyMigration 认最新修订并返回最新 film_sha256
    const migration = readLegacyMigration(fx.filmDir, { required: true });
    assert.equal(migration.initial_film_sha256, initialFilmSha);
    assert.equal(migration.film_sha256, newFilmSha);
    assert.deepEqual(migration.preserve_legacy_rules, rawMarker.preserve_legacy_rules);

    // approvals/、cast/、board/ 逐文件 SHA-256 严格不变
    assert.deepEqual(snapshotDirHashes(join(fx.filmDir, 'approvals')), beforeApprovals);
    assert.deepEqual(snapshotDirHashes(join(fx.filmDir, 'cast')), beforeCast);
    assert.deepEqual(snapshotDirHashes(join(fx.filmDir, 'board')), beforeBoard);
  } finally {
    tmp.cleanup();
  }
});

test('SC3 rebase 后 gate request --gate g0 锁入新 characters 与最新 film.json 指纹；无修订记录的旧标记行为不变', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc3-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const fx = buildLegacyRebaseFixture(tmp.root, { withOldSignedG0: true, signing });
    const beforeApprovals = snapshotDirHashes(join(fx.filmDir, 'approvals'));

    // 1. 已有旧流程 g0（无 production）时允许 rebase，且 approvals/ 不变
    const rRebase = signing.runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--json'],
      signing.envVerify,
    );
    assert.equal(rRebase.status, 0, rRebase.stderr + rRebase.stdout);
    assert.deepEqual(snapshotDirHashes(join(fx.filmDir, 'approvals')), beforeApprovals);

    const newFilmSha = sha256File(join(fx.filmDir, 'film.json'));
    const newMarkerSha = sha256File(join(fx.filmDir, LEGACY_MIGRATION_MARKER));

    // 2. 调 vs.mjs gate request --gate g0：production 锁入更新后的 characters、最新 film.json 与标记指纹
    const packDir = join(fx.filmDir, 'review', 'g0-pack');
    mkdirSync(packDir, { recursive: true });
    writeSyntheticPng(join(packDir, 'board.png'), 64, 64, 'g0-pack-board');

    const rReq = signing.runVs(
      ['gate', 'request', '--film', fx.filmDir, '--gate', 'g0', '--pack', packDir, '--video-model', 'minimax-h3', '--json'],
      signing.envVerify,
    );
    assert.equal(rReq.status, 0, rReq.stderr + rReq.stdout);
    const reqOut = JSON.parse(rReq.stdout);
    assert.equal(reqOut.request.production.legacy_migrate, true);
    assert.equal(reqOut.request.production.film_sha256, newFilmSha);
    assert.equal(reqOut.request.production.marker_sha256, newMarkerSha);
    const lockedV = reqOut.request.production.characters.find((c) => c.id === 'V');
    assert.equal(lockedV.name, '新版角色甲');
    assert.deepEqual(lockedV.traits, ['长发', '红围巾']);
    assert.ok(reqOut.request.files.some((f) => f.path === 'film.json' && f.sha256 === newFilmSha));
    assert.ok(reqOut.request.files.some((f) => f.path === LEGACY_MIGRATION_MARKER && f.sha256 === newMarkerSha));

    // 签发新版 g0 并验签通过
    const rSign = signing.runVs(
      ['gate', 'sign', '--request', reqOut.request_path, '--decision', 'pass', '--words', '同意新版开拍', '--json'],
      signing.envSign,
    );
    assert.equal(rSign.status, 0, rSign.stderr + rSign.stdout);
    const rVerify = signing.runVs(['gate', 'verify', '--film', fx.filmDir, '--gate', 'g0', '--json'], signing.envVerify);
    assert.equal(rVerify.status, 0, rVerify.stderr + rVerify.stdout);

    // 3. 没有修订记录的旧标记夹具：readLegacyMigration 与 gate request 与改动前一致
    const plainDir = join(tmp.root, 'plain-legacy-film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), plainDir, { recursive: true });
    adoptProject({ projectDir: plainDir, legacyMigrate: true });
    const plainFilmSha = sha256File(join(plainDir, 'film.json'));
    const plainMarkerSha = sha256File(join(plainDir, LEGACY_MIGRATION_MARKER));
    const plainMigration = readLegacyMigration(plainDir, { required: true });
    assert.equal(plainMigration.film_sha256, plainFilmSha);
    assert.equal(plainMigration.sha256, plainMarkerSha);
    assert.equal(Object.hasOwn(plainMigration, 'initial_film_sha256'), false);
    assert.equal(Object.hasOwn(plainMigration, 'revisions'), false);

    const plainPack = join(plainDir, 'review', 'plain-g0');
    mkdirSync(plainPack, { recursive: true });
    writeSyntheticPng(join(plainPack, 'board.png'), 64, 64, 'plain-board');
    const rPlainReq = signing.runVs(
      ['gate', 'request', '--film', plainDir, '--gate', 'g0', '--pack', plainPack, '--video-model', 'minimax-h3', '--json'],
      signing.envVerify,
    );
    assert.equal(rPlainReq.status, 0, rPlainReq.stderr + rPlainReq.stdout);
    const plainReqOut = JSON.parse(rPlainReq.stdout);
    assert.equal(plainReqOut.request.production.legacy_migrate, true);
    assert.equal(plainReqOut.request.production.film_sha256, plainFilmSha);
    assert.equal(plainReqOut.request.production.marker_sha256, plainMarkerSha);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 六类异常各自退出码 2 且不写文件：图指纹不符、缺镜/多镜、改编号、已有有效新版 g0、手改 film.json、修订链篡改', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc4-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);

    // 4.1 定稿清单图片指纹不符 -> exit 2 且不写文件
    {
      const caseRoot = join(tmp.root, 'case-bad-img');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      writeSyntheticPng(join(fx.castFinalDir, 'front.png'), 64, 64, 'tampered-image');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /CAST_IMAGE_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4.2a approved.json 缺镜 -> exit 2 且不写文件
    {
      const caseRoot = join(tmp.root, 'case-missing-shot');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const approvedPath = join(fx.boardDir, 'approved.json');
      const doc = JSON.parse(readFileSync(approvedPath, 'utf8'));
      doc.script.data.shots.pop();
      doc.frames.data.pop();
      doc.segments.data[1].ids = ['S04'];
      writeFileSync(approvedPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /BOARD_SHOT_SET_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4.2b approved.json 多镜 -> exit 2 且不写文件
    {
      const caseRoot = join(tmp.root, 'case-extra-shot');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const approvedPath = join(fx.boardDir, 'approved.json');
      const doc = JSON.parse(readFileSync(approvedPath, 'utf8'));
      doc.script.data.shots.push({ id: 'S99', scene: 'SC02', action: '多出的镜', seconds: 3, lines: [] });
      doc.frames.data.push({ id: 'S99', frames: 'first' });
      doc.segments.data[1].ids.push('S99');
      writeFileSync(approvedPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /BOARD_SHOT_SET_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4.3 角色编号被改 -> exit 2 且不写文件
    {
      const caseRoot = join(tmp.root, 'case-char-id-changed');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const manifestPath = join(fx.castFinalDir, 'manifest.json');
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      m.character.id = 'V_NEW';
      writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4.4 已有有效新版 g0 -> exit 2 且不写文件
    {
      const caseRoot = join(tmp.root, 'case-active-g0');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const packDir = join(fx.filmDir, 'review', 'g0-active');
      mkdirSync(packDir, { recursive: true });
      writeSyntheticPng(join(packDir, 'board.png'), 64, 64, 'active-g0');
      const rReq = signing.runVs(
        ['gate', 'request', '--film', fx.filmDir, '--gate', 'g0', '--pack', packDir, '--video-model', 'minimax-h3', '--json'],
        signing.envVerify,
      );
      assert.equal(rReq.status, 0, rReq.stderr);
      const reqOut = JSON.parse(rReq.stdout);
      const rSign = signing.runVs(
        ['gate', 'sign', '--request', reqOut.request_path, '--decision', 'pass', '--words', '已签新版开拍', '--json'],
        signing.envSign,
      );
      assert.equal(rSign.status, 0, rSign.stderr);

      const before = snapshotDirHashes(fx.filmDir);
      const r = signing.runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        signing.envVerify,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /ACTIVE_PRODUCTION_G0/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4.5 不经子命令手改 film.json -> readLegacyMigration 与 adopt rebase 均报 FILM_HASH_MISMATCH（exit 2）
    {
      const caseRoot = join(tmp.root, 'case-hand-edit');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      // 先合法 rebase 一次，再手改 film.json
      const rOk = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(rOk.status, 0, rOk.stderr);

      const filmPath = join(fx.filmDir, 'film.json');
      const handEdited = JSON.parse(readFileSync(filmPath, 'utf8'));
      handEdited.title = 'Hand Edited Title';
      writeFileSync(filmPath, `${JSON.stringify(handEdited, null, 2)}\n`, 'utf8');

      assert.throws(
        () => readLegacyMigration(fx.filmDir, { required: true }),
        (err) => err.exitCode === 2 && err.ruleCode === 'FILM_HASH_MISMATCH',
      );
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /FILM_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4.6 修订链被篡改（旧指纹接不上）-> readLegacyMigration 与 adopt rebase 均报错（exit 2）
    {
      const caseRoot = join(tmp.root, 'case-broken-chain');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const rOk = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(rOk.status, 0, rOk.stderr);

      const markerPath = join(fx.filmDir, LEGACY_MIGRATION_MARKER);
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
      marker.revisions[0].from_film_sha256 = 'f'.repeat(64);
      writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');

      assert.throws(
        () => readLegacyMigration(fx.filmDir, { required: true }),
        (err) => err.exitCode === 2 && err.ruleCode === 'INVALID_REVISION_CHAIN',
      );
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /INVALID_REVISION_CHAIN/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }
  } finally {
    tmp.cleanup();
  }
});

test('支持连续两次修订形成多步修订链，且非迁入新片拒绝运行 adopt rebase', () => {
  const tmp = createTempEnv('vs-legacy-rebase-chain-');
  try {
    const fx = buildLegacyRebaseFixture(tmp.root);
    const initialSha = sha256File(join(fx.filmDir, 'film.json'));

    const r1 = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--reason', '第一次更新', '--json'],
      tmp.env,
    );
    assert.equal(r1.status, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);

    // 修改角色 V 新定稿进行第二次 rebase
    const castFinal2 = join(fx.filmDir, 'cast', 'V', 'final-002');
    mkdirSync(castFinal2, { recursive: true });
    const f2 = join(castFinal2, 'front2.png');
    writeSyntheticPng(f2, 64, 64, 'char-v-rev2');
    const f2Sha = sha256File(f2);
    const svg2 = join(castFinal2, 'sheet2.svg');
    writeFileSync(svg2, '<svg xmlns="http://www.w3.org/2000/svg"><text>V-rev2</text></svg>\n', 'utf8');
    const svg2Sha = sha256File(svg2);
    writeFileSync(
      join(castFinal2, 'manifest.json'),
      `${JSON.stringify({
        kind: '角色',
        phase: '已定稿',
        character: { id: 'V', name: '二版角色甲', traits: ['长发', '深红围巾'] },
        labels: ['正面全身'],
        images: [{ file: 'front2.png', sha: f2Sha }],
        lock: f2Sha,
        preview: { file: 'sheet2.svg', sha: svg2Sha },
        acceptance: { sha: svg2Sha, reply: '确认二版' },
      }, null, 2)}\n`,
      'utf8',
    );

    const r2 = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', castFinal2, '--reason', '第二次更新', '--json'],
      tmp.env,
    );
    assert.equal(r2.status, 0, r2.stderr);
    const out2 = JSON.parse(r2.stdout);
    assert.equal(out2.revision_count, 2);

    const rawMarker = JSON.parse(readFileSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER), 'utf8'));
    assert.equal(rawMarker.film_sha256, initialSha);
    assert.equal(rawMarker.revisions[0].from_film_sha256, initialSha);
    assert.equal(rawMarker.revisions[0].to_film_sha256, out1.film_sha256);
    assert.equal(rawMarker.revisions[1].from_film_sha256, out1.film_sha256);
    assert.equal(rawMarker.revisions[1].to_film_sha256, out2.film_sha256);
    assert.equal(readLegacyMigration(fx.filmDir, { required: true }).film_sha256, out2.film_sha256);

    // 破坏中间衔接（把第 1 条 to 改成别的值）-> 报错
    rawMarker.revisions[0].to_film_sha256 = '1'.repeat(64);
    writeFileSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER), `${JSON.stringify(rawMarker, null, 2)}\n`, 'utf8');
    assert.throws(
      () => readLegacyMigration(fx.filmDir, { required: true }),
      (err) => err.exitCode === 2 && err.ruleCode === 'INVALID_REVISION_CHAIN',
    );

    // 非迁入新片拒绝运行 adopt rebase
    const nonLegacyDir = join(tmp.root, 'non-legacy-film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), nonLegacyDir, { recursive: true });
    const rNonLegacy = runVs(
      ['adopt', 'rebase', '--project', nonLegacyDir, '--cast', castFinal2],
      tmp.env,
    );
    assert.equal(rNonLegacy.status, 2);
    assert.match(rNonLegacy.stderr, /LEGACY_MIGRATION_MISSING/);
  } finally {
    tmp.cleanup();
  }
});

test('兼容纯 film-cast 定稿清单（无 character 子对象，按 V=<目录> 匹配）并校验连续时间轴与参数编号冲突', () => {
  const tmp = createTempEnv('vs-legacy-rebase-pure-cast-');
  try {
    const fx = buildLegacyRebaseFixture(tmp.root);
    const pureDir = join(fx.filmDir, 'cast', 'pure-final');
    mkdirSync(pureDir, { recursive: true });
    const p1 = join(pureDir, 'front.png');
    writeSyntheticPng(p1, 64, 64, 'pure-cast-front');
    const p1Sha = sha256File(p1);
    const svg = join(pureDir, 'preview.svg');
    writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"><text>pure</text></svg>\n', 'utf8');
    const svgSha = sha256File(svg);
    writeFileSync(
      join(pureDir, 'manifest.json'),
      `${JSON.stringify({
        kind: '角色',
        phase: '已定稿',
        labels: ['正面全身'],
        images: [{ file: 'front.png', sha: p1Sha, prompt: '纯定稿清单提示词' }],
        lock: p1Sha,
        preview: { file: 'preview.svg', sha: svgSha },
        acceptance: { sha: svgSha, reply: '确认纯定稿清单' },
      }, null, 2)}\n`,
      'utf8',
    );

    // 传错误的显式编号 -> exit 2 且不写文件
    const before = snapshotDirHashes(fx.filmDir);
    const rWrongId = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', `WRONG=${pureDir}`],
      tmp.env,
    );
    assert.equal(rWrongId.status, 2);
    assert.match(rWrongId.stderr, /CHARACTER_ID_CHANGED/);
    assert.deepEqual(snapshotDirHashes(fx.filmDir), before);

    // 显式 V=<目录> + --board 正常运行，时间轴连续且 9.985011 精确不漂移
    const rOk = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', `V=${pureDir}`, '--board', fx.boardDir, '--json'],
      tmp.env,
    );
    assert.equal(rOk.status, 0, rOk.stderr + rOk.stdout);
    const shots = readShots(fx.filmDir);
    assert.equal(shots[0].start_sec, 0);
    assert.equal(shots[0].end_sec, 9.985011);
    assert.equal(shots[1].start_sec, 9.985011);
    assert.equal(shots[1].end_sec, 14.985011);
    assert.equal(shots[2].start_sec, 14.985011);
    assert.equal(shots[2].end_sec, 19.995011);
    assert.equal(shots[3].start_sec, 19.995011);
    assert.equal(shots[3].end_sec, 24.995011);
    const filmV = readFilm(fx.filmDir).characters.find((c) => c.id === 'V');
    assert.deepEqual(filmV.refs.map((r) => r.sha256), [p1Sha]);
  } finally {
    tmp.cleanup();
  }
});

test('SC7 极简定稿清单 + 显式角色对应表 + 设定变更记录：按对应表和变更记录更新且原文件不变；三处指纹任一不符退出码 2 且不写文件', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc7-');
  try {
    const buildSc7Case = (caseName) => {
      const caseRoot = join(tmp.root, caseName);
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);

      // 1. 极简定稿清单：只有 images（label、sha、derivedFrom）和 acceptance 字段
      const minimalCastDir = join(fx.filmDir, 'cast', 'minimal-final');
      mkdirSync(minimalCastDir, { recursive: true });
      const vOrigSha = '1'.repeat(64);
      const wOrigSha = '2'.repeat(64);
      const minimalManifestPath = join(minimalCastDir, 'manifest.json');
      const minimalManifest = {
        images: [
          { label: '角色V-正面', sha: vOrigSha, derivedFrom: '原稿' },
          { label: '角色W-正面', sha: wOrigSha, derivedFrom: '旧稿' },
        ],
        acceptance: { reply: '本人确认旧定稿清单' },
      };
      writeFileSync(minimalManifestPath, `${JSON.stringify(minimalManifest, null, 2)}\n`, 'utf8');

      // 2. 角色 V 在本人确认后又改过设定：独立设定变更记录文件（含变更后图片与字段）
      const changeDir = join(fx.filmDir, 'cast', 'changes');
      mkdirSync(changeDir, { recursive: true });
      const vNewPng = join(changeDir, 'v-revised.png');
      writeSyntheticPng(vNewPng, 64, 64, 'v-revised-after-confirm');
      const vNewSha = sha256File(vNewPng);
      const changeRecordPath = join(changeDir, 'V-change.json');
      const changeRecord = {
        character_id: 'V',
        base_sha: vOrigSha,
        confirmation: { reply: '本人确认角色 V 改为长发红围巾' },
        fields: {
          name: '变更后角色甲',
          description: '变更后设定：长发、红围巾',
          traits: ['长发', '红围巾'],
          iron_rules: ['红围巾固定绕颈两圈'],
          never: ['穿蓝外套'],
        },
        images: [
          { label: '正面全身', file: 'v-revised.png', sha: vNewSha },
        ],
      };
      writeFileSync(changeRecordPath, `${JSON.stringify(changeRecord, null, 2)}\n`, 'utf8');
      const changeRecordSha = sha256File(changeRecordPath);

      // 读取分镜 S01 首帧指纹供对应表交叉核对
      const approved = JSON.parse(readFileSync(join(fx.boardDir, 'approved.json'), 'utf8'));
      const s01BoardSha = approved.frames.data[0].images[0].sha256;

      // 3. 显式角色对应表
      const mapPath = join(fx.filmDir, 'cast', 'character-map.json');
      const mapDoc = {
        schema: 1,
        characters: [
          {
            id: 'V',
            cast_manifest: 'cast/minimal-final/manifest.json',
            images: [{ label: '角色V-正面', sha: vOrigSha }],
            board_images: [{ shot: 'S01', sha: s01BoardSha }],
            change_record: {
              file: 'cast/changes/V-change.json',
              sha256: changeRecordSha,
              images: [{ label: '正面全身', sha: vNewSha }],
            },
          },
          {
            id: 'W',
            cast_manifest: 'cast/minimal-final/manifest.json',
            images: [{ label: '角色W-正面', sha: wOrigSha }],
            fields: {
              name: '更新配角乙',
              traits: ['深灰风衣'],
            },
          },
        ],
      };
      writeFileSync(mapPath, `${JSON.stringify(mapDoc, null, 2)}\n`, 'utf8');

      return {
        ...fx,
        minimalManifestPath,
        changeRecordPath,
        mapPath,
        mapDoc,
        vOrigSha,
        wOrigSha,
        vNewSha,
        changeRecordSha,
        s01BoardSha,
      };
    };

    // 7.1 正常场景：--dry-run 与正式运行都按对应表和变更记录更新角色 V 与 W，原定稿清单与变更记录 SHA-256 不变且无新增批准字段
    {
      const sc7 = buildSc7Case('sc7-ok');
      const beforeAll = snapshotDirHashes(sc7.filmDir);
      const manifestShaBefore = sha256File(sc7.minimalManifestPath);
      const changeShaBefore = sha256File(sc7.changeRecordPath);

      const rDry = runVs(
        ['adopt', 'rebase', '--project', sc7.filmDir, '--character-map', sc7.mapPath, '--board', sc7.boardDir, '--dry-run', '--json'],
        tmp.env,
      );
      assert.equal(rDry.status, 0, rDry.stderr + rDry.stdout);
      const dryOut = JSON.parse(rDry.stdout);
      assert.equal(dryOut.dry_run, true);
      assert.deepEqual(dryOut.characters.map((c) => c.id), ['V', 'W']);
      const dryV = dryOut.characters.find((c) => c.id === 'V');
      assert.equal(dryV.change_record_sha256, sc7.changeRecordSha);
      assert.ok(dryV.film_changes.some((c) => c.field === 'name' && c.after === '变更后角色甲'));
      assert.deepEqual(snapshotDirHashes(sc7.filmDir), beforeAll);

      const rRun = runVs(
        ['adopt', 'rebase', '--project', sc7.filmDir, '--character-map', sc7.mapPath, '--board', sc7.boardDir, '--json'],
        tmp.env,
      );
      assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
      const runOut = JSON.parse(rRun.stdout);
      assert.equal(runOut.ok, true);

      const newFilm = readFilm(sc7.filmDir);
      const filmV = newFilm.characters.find((c) => c.id === 'V');
      const filmW = newFilm.characters.find((c) => c.id === 'W');
      assert.equal(filmV.name, '变更后角色甲');
      assert.deepEqual(filmV.traits, ['长发', '红围巾']);
      assert.deepEqual(filmV.refs.map((r) => r.sha256), [sc7.vNewSha]);
      assert.equal(Object.hasOwn(filmV, 'approval'), false);
      assert.equal(Object.hasOwn(filmV, 'approved'), false);
      assert.equal(filmW.name, '更新配角乙');
      assert.deepEqual(filmW.refs.map((r) => r.sha256), [sc7.wOrigSha]);

      const newBible = JSON.parse(readFileSync(join(sc7.filmDir, 'bible.json'), 'utf8'));
      const bibleV = newBible.characters.find((c) => c.id === 'V');
      assert.equal(bibleV.name, '变更后角色甲');
      assert.deepEqual(bibleV.refs.map((r) => r.sha256), [sc7.vNewSha]);
      assert.equal(Object.hasOwn(bibleV, 'approval'), false);

      // 定稿清单与变更记录文件 SHA-256 严格不变，且未新增任何批准字段
      assert.equal(sha256File(sc7.minimalManifestPath), manifestShaBefore);
      assert.equal(sha256File(sc7.changeRecordPath), changeShaBefore);
      assert.deepEqual(
        Object.keys(JSON.parse(readFileSync(sc7.minimalManifestPath, 'utf8'))).sort(),
        ['acceptance', 'images'],
      );
      assert.equal(readLegacyMigration(sc7.filmDir, { required: true }).film_sha256, runOut.film_sha256);
    }

    // 7.2 对应表图片指纹与定稿清单不符 -> exit 2 且不写文件
    {
      const sc7 = buildSc7Case('sc7-bad-manifest-sha');
      sc7.mapDoc.characters[0].images[0].sha = '9'.repeat(64);
      writeFileSync(sc7.mapPath, `${JSON.stringify(sc7.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc7.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc7.filmDir, '--character-map', sc7.mapPath, '--board', sc7.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /CAST_IMAGE_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc7.filmDir), before);
    }

    // 7.3 对应表图片指纹与分镜 approved.json 不符 -> exit 2 且不写文件
    {
      const sc7 = buildSc7Case('sc7-bad-board-sha');
      sc7.mapDoc.characters[0].board_images[0].sha = '8'.repeat(64);
      writeFileSync(sc7.mapPath, `${JSON.stringify(sc7.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc7.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc7.filmDir, '--character-map', sc7.mapPath, '--board', sc7.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /BOARD_IMAGE_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc7.filmDir), before);
    }

    // 7.4 对应表图片指纹与设定变更记录不符 -> exit 2 且不写文件
    {
      const sc7 = buildSc7Case('sc7-bad-change-record-sha');
      sc7.mapDoc.characters[0].change_record.images[0].sha = '7'.repeat(64);
      writeFileSync(sc7.mapPath, `${JSON.stringify(sc7.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc7.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc7.filmDir, '--character-map', sc7.mapPath, '--board', sc7.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2, r.stderr + r.stdout);
      assert.match(r.stderr, /CHANGE_RECORD_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc7.filmDir), before);
    }
  } finally {
    tmp.cleanup();
  }
});

test('SC8 3 镜角色改名 + 2 镜新增出镜人物：差异分别列出改名和新增，正式运行与分镜一致；无迁入标记退出码 2 并提示先跑 adopt --legacy-migrate', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc8-');
  try {
    const fx = buildLegacyRebaseFixture(tmp.root, { durationSec: 30 });

    // 扩展为 6 镜：
    // - S01/S02/S03：角色改名（旧角色甲 -> 新版角色甲）
    // - S04/S05：新增出镜人物（分别新增 配角乙、新人物丙）
    // - S06：无变化
    const baseShots = readShots(fx.filmDir);
    const makeShot = (id, start, dur, chars, mode = 'A') => ({
      ...structuredClone(baseShots[0]),
      id,
      scene: start < 15 ? 'SC01' : 'SC02',
      start_sec: start,
      end_sec: start + dur,
      duration_sec: dur,
      mode,
      frames: 'first',
      characters: chars,
    });
    const shotsDoc = {
      schema: 1,
      shots: [
        makeShot('S01', 0, 5, ['旧角色甲']),
        makeShot('S02', 5, 5, ['旧角色甲', '配角乙']),
        makeShot('S03', 10, 5, ['旧角色甲']),
        makeShot('S04', 15, 5, ['新版角色甲']),
        makeShot('S05', 20, 5, []),
        makeShot('S06', 25, 5, ['配角乙']),
      ],
    };
    writeFileSync(join(fx.filmDir, 'shots.json'), `${JSON.stringify(shotsDoc, null, 2)}\n`, 'utf8');

    // 分镜 approved.json：S01-S03 改名，S04-S05 新增出镜人物，S06 不变
    const boardDir = join(fx.filmDir, 'board', 'v2');
    mkdirSync(boardDir, { recursive: true });
    const approval = { approved: true, version: 2, record: '本人确认分镜 v2' };
    const approvedDoc = {
      script: {
        version: 2,
        approval,
        data: {
          shots: [
            { id: 'S01', scene: 'SC01', action: '镜1', seconds: 5, characters: ['新版角色甲'] },
            { id: 'S02', scene: 'SC01', action: '镜2', seconds: 5, characters: ['新版角色甲', '配角乙'] },
            { id: 'S03', scene: 'SC01', action: '镜3', seconds: 5, characters: ['新版角色甲'] },
            { id: 'S04', scene: 'SC02', action: '镜4', seconds: 5, characters: ['新版角色甲', '配角乙'] },
            { id: 'S05', scene: 'SC02', action: '镜5', seconds: 5, characters: ['新人物丙'] },
            { id: 'S06', scene: 'SC02', action: '镜6', seconds: 5, characters: ['配角乙'] },
          ],
        },
      },
      frames: {
        version: 2,
        approval,
        data: [
          { id: 'S01', frames: 'first' },
          { id: 'S02', frames: 'first_last' },
          { id: 'S03', frames: 'first' },
          { id: 'S04', frames: 'first' },
          { id: 'S05', frames: 'first' },
          { id: 'S06', frames: 'first' },
        ],
      },
      segments: {
        version: 2,
        approval,
        data: [
          { scene: 'SC01', ids: ['S01', 'S02', 'S03'], start_sec: 0, end_sec: 15, duration_sec: 15 },
          { scene: 'SC02', ids: ['S04', 'S05', 'S06'], start_sec: 15, end_sec: 30, duration_sec: 15 },
        ],
      },
    };
    writeFileSync(join(boardDir, 'approved.json'), `${JSON.stringify(approvedDoc, null, 2)}\n`, 'utf8');

    // --dry-run 差异分别列出 3 镜改名和 2 镜新增
    const beforeDry = snapshotDirHashes(fx.filmDir);
    const rDry = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', boardDir, '--dry-run', '--json'],
      tmp.env,
    );
    assert.equal(rDry.status, 0, rDry.stderr + rDry.stdout);
    const dryOut = JSON.parse(rDry.stdout);
    assert.deepEqual(dryOut.shot_character_changes.renamed, [
      { shot_id: 'S01', from: '旧角色甲', to: '新版角色甲' },
      { shot_id: 'S02', from: '旧角色甲', to: '新版角色甲' },
      { shot_id: 'S03', from: '旧角色甲', to: '新版角色甲' },
    ]);
    assert.deepEqual(dryOut.shot_character_changes.added, [
      { shot_id: 'S04', character: '配角乙' },
      { shot_id: 'S05', character: '新人物丙' },
    ]);
    assert.deepEqual(dryOut.shot_character_changes.removed, []);
    assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeDry);

    const rDryText = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', boardDir, '--dry-run'],
      tmp.env,
    );
    assert.equal(rDryText.status, 0, rDryText.stderr);
    assert.match(rDryText.stdout, /chars_renamed: 旧角色甲->新版角色甲/);
    assert.match(rDryText.stdout, /chars_added: 配角乙/);
    assert.match(rDryText.stdout, /chars_added: 新人物丙/);

    // 正式运行后这 5 镜的角色列表与分镜一致
    const rRun = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', boardDir, '--json'],
      tmp.env,
    );
    assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
    const afterShots = readShots(fx.filmDir);
    assert.deepEqual(
      afterShots.map((s) => ({ id: s.id, characters: s.characters })),
      approvedDoc.script.data.shots.map((s) => ({ id: s.id, characters: s.characters })),
    );

    // 片根没有迁入标记时：退出码 2、提示先跑 vs.mjs adopt --legacy-migrate，且不写文件
    const unmigratedDir = join(tmp.root, 'unmigrated-film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), unmigratedDir, { recursive: true });
    assert.equal(existsSync(join(unmigratedDir, LEGACY_MIGRATION_MARKER)), false);
    const beforeUnmigrated = snapshotDirHashes(unmigratedDir);
    const rNoMarker = runVs(
      ['adopt', 'rebase', '--project', unmigratedDir, '--cast', fx.castFinalDir, '--board', boardDir],
      tmp.env,
    );
    assert.equal(rNoMarker.status, 2, rNoMarker.stderr + rNoMarker.stdout);
    assert.match(rNoMarker.stderr, /LEGACY_MIGRATION_MISSING/);
    assert.match(rNoMarker.stderr, /vs\.mjs adopt --legacy-migrate/);
    assert.equal(existsSync(join(unmigratedDir, LEGACY_MIGRATION_MARKER)), false);
    assert.deepEqual(snapshotDirHashes(unmigratedDir), beforeUnmigrated);
  } finally {
    tmp.cleanup();
  }
});

test('审查回归（P1 #1–#5、P2 #6–#8）：严格白名单、编号冲突、变更记录与路径重合、分镜跨节版本、ENOSPC 回滚、真实路径、不同角色不误报改名、首镜缺起止时间轴', () => {
  const tmp = createTempEnv('vs-legacy-rebase-review-reg-');
  try {
    // P1 #1：禁止通过 fields/manifest.character 注入 crops / sha256 绕过 bible 参考图白名单
    {
      const caseRoot = join(tmp.root, 'p1-1-crops');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const manifestPath = join(fx.castFinalDir, 'manifest.json');
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      m.character.crops = [{ sha256: 'e'.repeat(64) }];
      writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir], tmp.env);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /FORBIDDEN_CHARACTER_FIELD/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      const bibleShas = extractBibleRefShas(JSON.parse(readFileSync(join(fx.filmDir, 'bible.json'), 'utf8')));
      assert.equal(bibleShas.has('e'.repeat(64)), false);
    }

    // P1 #2：bible.characters 对象键与内层 id 冲突、对应表对象键与内层 id 冲突、对应表与清单 id 冲突均拒绝退出 2 零写
    {
      const caseRoot = join(tmp.root, 'p1-2-bible-id');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const biblePath = join(fx.filmDir, 'bible.json');
      const bible = JSON.parse(readFileSync(biblePath, 'utf8'));
      bible.characters = { V: { id: 'W', name: '错编号' } };
      writeFileSync(biblePath, `${JSON.stringify(bible, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir], tmp.env);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);

      // 对应表对象映射内层 id 冲突
      const mapConflict = join(fx.filmDir, 'cast', 'conflict-map.json');
      bible.characters = { V: { id: 'V', name: '旧角色甲' } };
      writeFileSync(biblePath, `${JSON.stringify(bible, null, 2)}\n`, 'utf8');
      writeFileSync(
        mapConflict,
        JSON.stringify({
          schema: 1,
          characters: {
            V: { id: 'W', cast_manifest: 'cast/V/final-001/manifest.json', images: [{ label: '正面全身', sha: fx.frontSha }] },
          },
        }),
        'utf8',
      );
      const before2 = snapshotDirHashes(fx.filmDir);
      const r2 = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapConflict], tmp.env);
      assert.equal(r2.status, 2);
      assert.match(r2.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before2);

      // 对应表声明 W 但指向声明了 id: V 的定稿清单
      const mapManifestConflict = join(fx.filmDir, 'cast', 'manifest-id-conflict.json');
      writeFileSync(
        mapManifestConflict,
        JSON.stringify({
          schema: 1,
          characters: [
            { id: 'W', cast_manifest: 'cast/V/final-001/manifest.json', images: [{ label: '正面全身', sha: fx.frontSha }] },
          ],
        }),
        'utf8',
      );
      const r3 = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapManifestConflict], tmp.env);
      assert.equal(r3.status, 2);
      assert.match(r3.stderr, /CHARACTER_ID_CHANGED/);
    }

    // P1 #3：change_record 必须带 sha256 与本人确认依据；输入路径指向 bible.json 等输出文件时拒绝
    {
      const caseRoot = join(tmp.root, 'p1-3-change-record');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const rawCrPath = join(fx.filmDir, 'cast', 'unconfirmed.json');
      writeFileSync(rawCrPath, JSON.stringify({ fields: { name: '偷改' } }), 'utf8');
      const rawCrSha = sha256File(rawCrPath);

      // 裸字符串 change_record 拒绝
      const mapStr = join(fx.filmDir, 'cast', 'map-str.json');
      writeFileSync(
        mapStr,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_manifest: 'cast/V/final-001/manifest.json',
              images: [{ label: '正面全身', sha: fx.frontSha }],
              change_record: 'cast/unconfirmed.json',
            },
          ],
        }),
        'utf8',
      );
      assert.equal(runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapStr], tmp.env).status, 2);

      // 带 sha256 但缺确认依据拒绝
      const mapNoConf = join(fx.filmDir, 'cast', 'map-noconf.json');
      writeFileSync(
        mapNoConf,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_manifest: 'cast/V/final-001/manifest.json',
              images: [{ label: '正面全身', sha: fx.frontSha }],
              change_record: { file: 'cast/unconfirmed.json', sha256: rawCrSha },
            },
          ],
        }),
        'utf8',
      );
      const rNoConf = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapNoConf], tmp.env);
      assert.equal(rNoConf.status, 2);
      assert.match(rNoConf.stderr, /INVALID_CHANGE_RECORD/);

      // 输入指向 bible.json（即使用合法 confirmation 与正确 sha256）也必须拒绝覆盖依据自身
      const biblePath = join(fx.filmDir, 'bible.json');
      const bibleDoc = JSON.parse(readFileSync(biblePath, 'utf8'));
      bibleDoc.confirmation = { reply: '伪装确认' };
      writeFileSync(biblePath, `${JSON.stringify(bibleDoc, null, 2)}\n`, 'utf8');
      const bibleSha = sha256File(biblePath);
      const mapOverlap = join(fx.filmDir, 'cast', 'map-overlap.json');
      writeFileSync(
        mapOverlap,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_manifest: 'cast/V/final-001/manifest.json',
              images: [{ label: '正面全身', sha: fx.frontSha }],
              change_record: { file: 'bible.json', sha256: bibleSha },
            },
          ],
        }),
        'utf8',
      );
      const beforeOverlap = snapshotDirHashes(fx.filmDir);
      const rOverlap = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapOverlap], tmp.env);
      assert.equal(rOverlap.status, 2);
      assert.match(rOverlap.stderr, /INPUT_OUTPUT_OVERLAP/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeOverlap);
    }

    // P1 #4：approved.json 跨节版本不一致或缺少 approval.record 均退出码 2 零写
    {
      const caseRoot = join(tmp.root, 'p1-4-board-ver');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const approvedPath = join(fx.boardDir, 'approved.json');
      const origApproved = readFileSync(approvedPath, 'utf8');

      const mismatched = JSON.parse(origApproved);
      mismatched.frames.version = 2;
      mismatched.frames.approval.version = 2;
      writeFileSync(approvedPath, `${JSON.stringify(mismatched, null, 2)}\n`, 'utf8');
      assert.equal(runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir], tmp.env).status, 2);

      const noRec = JSON.parse(origApproved);
      delete noRec.script.approval.record;
      writeFileSync(approvedPath, `${JSON.stringify(noRec, null, 2)}\n`, 'utf8');
      assert.equal(runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir], tmp.env).status, 2);
    }

    // P1 #5：阶段 1 第二次写入 ENOSPC 或阶段 2 第二次 rename 失败时完整回滚、零临时残留，且回滚失败不静默吞错
    {
      const caseRoot = join(tmp.root, 'p1-5-enospc');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const before = snapshotDirHashes(fx.filmDir);

      // 模拟阶段 1 第 2 个文件写入 ENOSPC（写一半失败）
      let writeCount = 0;
      assert.throws(
        () =>
          rebaseLegacyProject({
            projectDir: fx.filmDir,
            castDirs: [fx.castFinalDir],
            boardDir: fx.boardDir,
            _fsOps: {
              writeFileSync(p, data, enc) {
                writeCount += 1;
                if (writeCount >= 2) {
                  writeFileSync(p, 'partial', enc);
                  const err = new Error('no space left on device');
                  err.code = 'ENOSPC';
                  throw err;
                }
                return writeFileSync(p, data, enc);
              },
              renameSync,
              unlinkSync,
            },
          }),
        (err) => err.ruleCode === 'REBASE_WRITE_FAILED' && err.details?.rollback_ok === true,
      );
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      assert.equal(readLegacyMigration(fx.filmDir, { required: true }).ok ?? true, true);
      assert.equal(readdirSync(fx.filmDir).some((n) => n.includes('.rebase-')), false);

      // 模拟阶段 2 第 2 个文件 swap 失败 -> 仅靠 rename 回退已切换的第 1 个文件
      let renameCalls = 0;
      assert.throws(
        () =>
          rebaseLegacyProject({
            projectDir: fx.filmDir,
            castDirs: [fx.castFinalDir],
            boardDir: fx.boardDir,
            _fsOps: {
              writeFileSync,
              renameSync(src, dst) {
                renameCalls += 1;
                if (renameCalls === 4) {
                  const err = new Error('simulated swap failure');
                  err.code = 'EIO';
                  throw err;
                }
                return renameSync(src, dst);
              },
              unlinkSync,
            },
          }),
        (err) => err.ruleCode === 'REBASE_WRITE_FAILED' && err.details?.rollback_ok === true,
      );
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      assert.equal(readdirSync(fx.filmDir).some((n) => n.includes('.rebase-')), false);
    }

    // P2 #6：变更图回退到片根命中时写回真实路径（不拼成不存在的 cast/front.png），且软链目录被拦
    {
      const caseRoot = join(tmp.root, 'p2-6-paths');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const rootFront = join(fx.filmDir, 'root-front.png');
      writeSyntheticPng(rootFront, 32, 32, 'root-front');
      const rootFrontSha = sha256File(rootFront);
      const crDir = join(fx.filmDir, 'cast', 'changes');
      mkdirSync(crDir, { recursive: true });
      const crPath = join(crDir, 'v-cr.json');
      writeFileSync(
        crPath,
        JSON.stringify({
          character_id: 'V',
          confirmation: { reply: '确认' },
          images: [{ label: '正面', file: 'root-front.png', sha: rootFrontSha }],
        }),
        'utf8',
      );
      const mapPath = join(fx.filmDir, 'cast', 'map-root-img.json');
      writeFileSync(
        mapPath,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_manifest: 'cast/V/final-001/manifest.json',
              images: [{ label: '正面全身', sha: fx.frontSha }],
              change_record: { file: 'cast/changes/v-cr.json', sha256: sha256File(crPath) },
            },
          ],
        }),
        'utf8',
      );
      const rOk = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapPath, '--json'], tmp.env);
      assert.equal(rOk.status, 0, rOk.stderr + rOk.stdout);
      const filmV = readFilm(fx.filmDir).characters.find((c) => c.id === 'V');
      assert.equal(filmV.refs[0].file, 'root-front.png');
      assert.equal(existsSync(join(fx.filmDir, filmV.refs[0].file)), true);

      // 软链中间目录必须拦截
      const realSub = join(tmp.root, 'outside-real');
      mkdirSync(realSub, { recursive: true });
      writeFileSync(join(realSub, 'x.json'), '{}', 'utf8');
      symlinkSync(realSub, join(fx.filmDir, 'cast', 'symdir'));
      const mapSym = join(fx.filmDir, 'cast', 'map-sym.json');
      writeFileSync(
        mapSym,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_manifest: 'cast/symdir/x.json',
              images: [{ label: '正面全身', sha: fx.frontSha }],
            },
          ],
        }),
        'utf8',
      );
      const rSym = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapSym], tmp.env);
      assert.equal(rSym.status, 2);
      assert.match(rSym.stderr, /SYMLINK_FORBIDDEN/);
    }

    // P2 #7 & P2 #8：不同角色退场+进场报 removed+added（不误报改名）；首镜缺 start_sec/end_sec 时次镜起点仍正确累加 9.985011
    {
      const caseRoot = join(tmp.root, 'p2-7-8');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      delete sDoc.shots[0].start_sec;
      delete sDoc.shots[0].end_sec;
      sDoc.shots[1].characters = ['配角乙'];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');

      const approvedPath = join(fx.boardDir, 'approved.json');
      const aDoc = JSON.parse(readFileSync(approvedPath, 'utf8'));
      aDoc.script.data.shots[1].characters = ['新人物丙'];
      writeFileSync(approvedPath, `${JSON.stringify(aDoc, null, 2)}\n`, 'utf8');

      const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--json'], tmp.env);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const out = JSON.parse(r.stdout);
      const s02Diff = out.shots.find((s) => s.id === 'S02');
      assert.deepEqual(s02Diff.character_changes.renamed, []);
      assert.deepEqual(s02Diff.character_changes.removed, ['配角乙']);
      assert.deepEqual(s02Diff.character_changes.added, ['新人物丙']);

      const afterShots = readShots(fx.filmDir);
      assert.equal(Object.hasOwn(afterShots[0], 'start_sec'), false);
      assert.equal(Object.hasOwn(afterShots[0], 'end_sec'), false);
      assert.equal(afterShots[1].start_sec, 9.985011);
      assert.equal(afterShots[1].end_sec, 14.985011);
    }
  } finally {
    tmp.cleanup();
  }
});

test('审查二轮回归（P1 #1–#3、P2 #4–#6）：显式否决拦截、默认 cast 编号核对、无缺文件窗口切换、片外路径拒绝、bible 编号严格比较与清理失败上报', () => {
  const tmp = createTempEnv('vs-legacy-rebase-r2-');
  try {
    // R2-P1 #1：定稿 acceptance 或变更记录 confirmation 含 { approved: false, reply: '退回' } 必须拒绝且零写
    {
      const caseRoot = join(tmp.root, 'r2-p1-1-veto');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);

      // 1a. 定稿清单 acceptance.approved === false（即使有 reply）
      const mPath = join(fx.castFinalDir, 'manifest.json');
      const origM = readFileSync(mPath, 'utf8');
      const mVeto = JSON.parse(origM);
      mVeto.acceptance = { sha: fx.previewSha, approved: false, reply: '退回' };
      writeFileSync(mPath, `${JSON.stringify(mVeto, null, 2)}\n`, 'utf8');
      const beforeM = snapshotDirHashes(fx.filmDir);
      const rM = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir], tmp.env);
      assert.equal(rM.status, 2);
      assert.match(rM.stderr, /INVALID_CAST_MANIFEST/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeM);
      writeFileSync(mPath, origM, 'utf8');

      // 1b. 设定变更记录 confirmation.approved === false（即使有 reply）
      const crPath = join(fx.filmDir, 'cast', 'v-veto-cr.json');
      writeFileSync(
        crPath,
        JSON.stringify({
          character_id: 'V',
          confirmation: { approved: false, reply: '退回' },
          fields: { name: '被退回的姓名' },
        }),
        'utf8',
      );
      const mapPath = join(fx.filmDir, 'cast', 'map-veto.json');
      writeFileSync(
        mapPath,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_manifest: 'cast/V/final-001/manifest.json',
              images: [{ label: '正面全身', sha: fx.frontSha }],
              change_record: { file: 'cast/v-veto-cr.json', sha256: sha256File(crPath) },
            },
          ],
        }),
        'utf8',
      );
      const beforeCr = snapshotDirHashes(fx.filmDir);
      const rCr = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapPath], tmp.env);
      assert.equal(rCr.status, 2);
      assert.match(rCr.stderr, /INVALID_CHANGE_RECORD/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeCr);
      assert.equal(readFilm(fx.filmDir).characters.find((c) => c.id === 'V').name, '旧角色甲');
    }

    // R2-P1 #2：--cast W=<目录> 配合 --character-map 对 V 使用默认清单（无内置 id）必须报 CHARACTER_ID_CHANGED 且零写
    {
      const caseRoot = join(tmp.root, 'r2-p1-2-default-cast-id');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const bareDir = join(fx.filmDir, 'cast', 'bare-default');
      mkdirSync(bareDir, { recursive: true });
      const p = join(bareDir, 'front.png');
      writeSyntheticPng(p, 32, 32, 'bare-default');
      const pSha = sha256File(p);
      writeFileSync(
        join(bareDir, 'manifest.json'),
        JSON.stringify({
          images: [{ label: '正面', file: 'front.png', sha: pSha }],
          acceptance: { reply: '本人确认' },
        }),
        'utf8',
      );
      const mapPath = join(fx.filmDir, 'cast', 'map-no-manifest.json');
      writeFileSync(
        mapPath,
        JSON.stringify({
          schema: 1,
          characters: [{ id: 'V', images: [{ label: '正面', sha: pSha }] }],
        }),
        'utf8',
      );
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', `W=${bareDir}`, '--character-map', mapPath],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // R2-P1 #3：原子切换期间每次 rename 前后 formal 文件与 legacy-migration.json 永不短暂消失（readLegacyMigration 不返回 null）
    {
      const caseRoot = join(tmp.root, 'r2-p1-3-no-missing-window');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const missingObserved = [];
      let sawRename = 0;
      const res = rebaseLegacyProject({
        projectDir: fx.filmDir,
        castDirs: [fx.castFinalDir],
        boardDir: fx.boardDir,
        _fsOps: {
          writeFileSync,
          renameSync(src, dst) {
            sawRename += 1;
            if (!existsSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER))) missingObserved.push(`before-${sawRename}-marker`);
            if (!existsSync(join(fx.filmDir, 'film.json'))) missingObserved.push(`before-${sawRename}-film`);
            renameSync(src, dst);
            if (!existsSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER))) missingObserved.push(`after-${sawRename}-marker`);
            if (!existsSync(join(fx.filmDir, 'film.json'))) missingObserved.push(`after-${sawRename}-film`);
            // 无论在哪个切换点，标记文件绝不应缺失（不会返回 null）
            let markerPresent = true;
            try {
              if (readLegacyMigration(fx.filmDir, { required: false }) === null) markerPresent = false;
            } catch {
              // 中间态 film.json 已新而 marker 尚旧时抛 FILM_HASH_MISMATCH，但标记本身存在（非 null）
              markerPresent = existsSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER));
            }
            if (!markerPresent) missingObserved.push(`null-marker-${sawRename}`);
          },
          unlinkSync,
        },
      });
      assert.equal(res.ok, true);
      assert.equal(sawRename, 4);
      assert.deepEqual(missingObserved, []);
      assert.deepEqual(res.cleanup_errors, []);
    }

    // R2-P2 #4：对应表 cast_dir 越界（../outside）以及片外 --cast 图片均报 OUTSIDE_FILM_DIR 且零写
    {
      const caseRoot = join(tmp.root, 'r2-p2-4-outside');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const outsideDir = join(caseRoot, 'outside-cast');
      mkdirSync(outsideDir, { recursive: true });
      const outImg = join(outsideDir, 'front.png');
      writeSyntheticPng(outImg, 32, 32, 'outside-front');
      const outImgSha = sha256File(outImg);
      const outSvg = join(outsideDir, 'preview.svg');
      writeFileSync(outSvg, '<svg xmlns="http://www.w3.org/2000/svg"><text>out</text></svg>\n', 'utf8');
      const outSvgSha = sha256File(outSvg);
      writeFileSync(
        join(outsideDir, 'manifest.json'),
        JSON.stringify({
          kind: '角色',
          phase: '已定稿',
          labels: ['正面全身'],
          images: [{ file: 'front.png', sha: outImgSha }],
          lock: outImgSha,
          preview: { file: 'preview.svg', sha: outSvgSha },
          acceptance: { sha: outSvgSha, reply: '确认' },
        }),
        'utf8',
      );

      // 4a. 对应表 cast_dir='../outside-cast'
      const mapOut = join(fx.filmDir, 'cast', 'map-out.json');
      writeFileSync(
        mapOut,
        JSON.stringify({
          schema: 1,
          characters: [
            {
              id: 'V',
              cast_dir: '../outside-cast',
              images: [{ label: '正面全身', sha: outImgSha }],
            },
          ],
        }),
        'utf8',
      );
      const beforeA = snapshotDirHashes(fx.filmDir);
      const rA = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapOut], tmp.env);
      assert.equal(rA.status, 2);
      assert.match(rA.stderr, /OUTSIDE_FILM_DIR/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeA);

      // 4b. 直接传片外 --cast V=<outsideDir>
      const beforeB = snapshotDirHashes(fx.filmDir);
      const rB = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', `V=${outsideDir}`], tmp.env);
      assert.equal(rB.status, 2);
      assert.match(rB.stderr, /OUTSIDE_FILM_DIR/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeB);
    }

    // R2-P2 #5：bible.characters 对象映射中 V.id 为 ' V '（含首尾空白）时严格比较拒绝，不悄悄改写为 'V'
    {
      const caseRoot = join(tmp.root, 'r2-p2-5-strict-id');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const biblePath = join(fx.filmDir, 'bible.json');
      const bible = JSON.parse(readFileSync(biblePath, 'utf8'));
      bible.characters = {
        V: { id: ' V ', name: '旧角色甲' },
        W: { id: 'W', name: '配角乙' },
      };
      writeFileSync(biblePath, `${JSON.stringify(bible, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir], tmp.env);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // R2-P2 #6：提交后备份 unlink 失败时保留 ok:true，并在 cleanup_errors 完整上报残留备份路径
    {
      const caseRoot = join(tmp.root, 'r2-p2-6-cleanup-errors');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const res = rebaseLegacyProject({
        projectDir: fx.filmDir,
        castDirs: [fx.castFinalDir],
        boardDir: fx.boardDir,
        _fsOps: {
          writeFileSync,
          renameSync,
          unlinkSync() {
            const err = new Error('permission denied on backup unlink');
            err.code = 'EACCES';
            throw err;
          },
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.cleanup_errors.length, 4);
      for (const ce of res.cleanup_errors) {
        assert.match(ce.file, /\.rebase-bak\./);
        assert.match(ce.error, /permission denied/);
        assert.equal(existsSync(ce.file), true);
      }
    }
  } finally {
    tmp.cleanup();
  }
});

test('SC9 分镜镜头角色只写在剧本 shots[].direction.characters（顶层无 characters/cast）：dry-run 列出 3 改名 + 2 新增，正式运行 5 镜全部更新无一沿用旧角色', () => checkDirectionCharacters(false));

test('SC9 顶层空数组和空白占位不遮蔽分镜角色，非空冲突仍拒绝', () => checkDirectionCharacters(true));

function checkDirectionCharacters(placeholders) {
  const tmp = createTempEnv('vs-legacy-rebase-sc9-');
  try {
    const fx = buildLegacyRebaseFixture(tmp.root, { durationSec: 30 });
    const baseShots = readShots(fx.filmDir);
    const makeShot = (id, start, dur, chars) => ({
      ...structuredClone(baseShots[0]),
      id,
      scene: start < 15 ? 'SC01' : 'SC02',
      start_sec: start,
      end_sec: start + dur,
      duration_sec: dur,
      mode: 'A',
      frames: 'first',
      characters: chars,
    });
    const shotsDoc = {
      schema: 1,
      shots: [
        makeShot('S01', 0, 5, ['旧角色甲']),
        makeShot('S02', 5, 5, ['旧角色甲', '配角乙']),
        makeShot('S03', 10, 5, ['旧角色甲']),
        makeShot('S04', 15, 5, ['新版角色甲']),
        makeShot('S05', 20, 5, []),
        makeShot('S06', 25, 5, ['配角乙']),
      ],
    };
    writeFileSync(join(fx.filmDir, 'shots.json'), `${JSON.stringify(shotsDoc, null, 2)}\n`, 'utf8');

    // #906 迁入后真实结构：顶层既无 characters 也无 cast，角色列表在 direction.characters
    const boardDir = join(fx.filmDir, 'board', 'v2-dir');
    mkdirSync(boardDir, { recursive: true });
    const approval = { approved: true, version: 2, record: '本人确认分镜 v2' };
    const approvedDoc = {
      script: {
        version: 2,
        approval,
        data: {
          shots: [
            { id: 'S01', scene: 'SC01', action: '镜1', seconds: 5, direction: { shot_type: 'closeup', characters: ['新版角色甲'] } },
            { id: 'S02', scene: 'SC01', action: '镜2', seconds: 5, direction: { shot_type: 'medium', characters: ['新版角色甲', '配角乙'] } },
            { id: 'S03', scene: 'SC01', action: '镜3', seconds: 5, direction: { shot_type: 'wide', characters: ['新版角色甲'] } },
            { id: 'S04', scene: 'SC02', action: '镜4', seconds: 5, direction: { shot_type: 'medium', characters: ['新版角色甲', '配角乙'] } },
            { id: 'S05', scene: 'SC02', action: '镜5', seconds: 5, direction: { shot_type: 'wide', characters: ['新人物丙'] } },
            { id: 'S06', scene: 'SC02', action: '镜6', seconds: 5, direction: { shot_type: 'wide', characters: ['配角乙'] } },
          ],
        },
      },
      frames: {
        version: 2,
        approval,
        data: [
          { id: 'S01', frames: 'first' },
          { id: 'S02', frames: 'first_last' },
          { id: 'S03', frames: 'first' },
          { id: 'S04', frames: 'first' },
          { id: 'S05', frames: 'first' },
          { id: 'S06', frames: 'first' },
        ],
      },
      segments: {
        version: 2,
        approval,
        data: [
          { scene: 'SC01', ids: ['S01', 'S02', 'S03'], start_sec: 0, end_sec: 15, duration_sec: 15 },
          { scene: 'SC02', ids: ['S04', 'S05', 'S06'], start_sec: 15, end_sec: 30, duration_sec: 15 },
        ],
      },
    };
    if (placeholders) {
      const shots = approvedDoc.script.data.shots;
      shots[0].characters = [];
      shots[0].cast = [];
      shots[1].characters = '';
      shots[2].cast = '  ';
      shots[3].cast = [];
      shots[4].characters = null;
      shots[4].cast = '';
    }
    writeFileSync(join(boardDir, 'approved.json'), `${JSON.stringify(approvedDoc, null, 2)}\n`, 'utf8');

    // --dry-run：3 处改名 + 2 处新增全部列出，零写入
    const beforeDry = snapshotDirHashes(fx.filmDir);
    const rDry = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', boardDir, '--dry-run', '--json'],
      tmp.env,
    );
    assert.equal(rDry.status, 0, rDry.stderr + rDry.stdout);
    const dryOut = JSON.parse(rDry.stdout);
    assert.deepEqual(dryOut.shot_character_changes.renamed, [
      { shot_id: 'S01', from: '旧角色甲', to: '新版角色甲' },
      { shot_id: 'S02', from: '旧角色甲', to: '新版角色甲' },
      { shot_id: 'S03', from: '旧角色甲', to: '新版角色甲' },
    ]);
    assert.deepEqual(dryOut.shot_character_changes.added, [
      { shot_id: 'S04', character: '配角乙' },
      { shot_id: 'S05', character: '新人物丙' },
    ]);
    assert.deepEqual(dryOut.shot_character_changes.removed, []);
    assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeDry);

    // 正式运行：5 镜角色列表与分镜 direction.characters 完全一致，没有一镜沿用旧角色
    const rRun = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', boardDir, '--json'],
      tmp.env,
    );
    assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
    const afterShots = readShots(fx.filmDir);
    assert.deepEqual(afterShots.find((s) => s.id === 'S01').characters, ['新版角色甲']);
    assert.deepEqual(afterShots.find((s) => s.id === 'S02').characters, ['新版角色甲', '配角乙']);
    assert.deepEqual(afterShots.find((s) => s.id === 'S03').characters, ['新版角色甲']);
    assert.deepEqual(afterShots.find((s) => s.id === 'S04').characters, ['新版角色甲', '配角乙']);
    assert.deepEqual(afterShots.find((s) => s.id === 'S05').characters, ['新人物丙']);
    assert.deepEqual(afterShots.find((s) => s.id === 'S06').characters, ['配角乙']);
    assert.equal(afterShots.some((s) => (s.characters || []).includes('旧角色甲')), false);

    // 顶层 characters 与 direction.characters 同时存在且冲突时必须退出码 2 零写
    const conflictBoardDir = join(fx.filmDir, 'board', 'v2-conflict');
    mkdirSync(conflictBoardDir, { recursive: true });
    const conflictDoc = structuredClone(approvedDoc);
    conflictDoc.script.data.shots[0][placeholders ? 'cast' : 'characters'] = ['冲突角色'];
    writeFileSync(join(conflictBoardDir, 'approved.json'), `${JSON.stringify(conflictDoc, null, 2)}\n`, 'utf8');
    const beforeConflict = snapshotDirHashes(fx.filmDir);
    const rConflict = runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--board', conflictBoardDir],
      tmp.env,
    );
    assert.equal(rConflict.status, 2);
    assert.match(rConflict.stderr, /INVALID_BOARD_APPROVED/);
    assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeConflict);
  } finally {
    tmp.cleanup();
  }
}

test('SC10 设定变更记录为 changes:[{group,number,id,before,after,range}]（无顶层 images）：实核 before/after/文件指纹只替换对应角色，未改动角色逐字段不变；不符/找不到/多条/手填均退出码 2 零写', () => {
  const tmp = createTempEnv('vs-legacy-rebase-sc10-');
  try {
    const buildSc10Case = (caseName) => {
      const caseRoot = join(tmp.root, caseName);
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);

      // 极简定稿清单（只有 images/label/sha/derivedFrom/acceptance）
      const minimalCastDir = join(fx.filmDir, 'cast', 'minimal-sc10');
      mkdirSync(minimalCastDir, { recursive: true });
      const vOrigSha = '1'.repeat(64);
      const vSideSha = '3'.repeat(64);
      const wOrigSha = '2'.repeat(64);
      const manifestPath = join(minimalCastDir, 'manifest.json');
      writeFileSync(
        manifestPath,
        `${JSON.stringify({
          images: [
            { label: '角色V-正面', sha: vOrigSha, derivedFrom: '旧正稿' },
            { label: '角色V-侧面', sha: vSideSha, derivedFrom: '旧侧稿' },
            { label: '角色W-正面', sha: wOrigSha, derivedFrom: '配角稿' },
          ],
          acceptance: { reply: '本人确认定稿清单' },
        }, null, 2)}\n`,
        'utf8',
      );
      const manifestShaBefore = sha256File(manifestPath);

      // 分镜 approved.json 与 board/ 实体图：含角色 V 变更后的新图指纹
      const boardDir = join(fx.filmDir, 'board', 'v3-sc10');
      const boardAssetDir = join(boardDir, 'board');
      cpSync(join(fx.boardDir, 'board'), boardAssetDir, { recursive: true });
      const vNewBoardImg = join(boardAssetDir, 'image-0-0.png');
      writeSyntheticPng(vNewBoardImg, 64, 64, 'sc10-v-new-board');
      const vNewBoardSha = sha256File(vNewBoardImg);
      const otherShotImg = join(boardAssetDir, 'image-1-0.png');
      writeSyntheticPng(otherShotImg, 64, 64, 'sc10-other-shot');
      const otherShotSha = sha256File(otherShotImg);

      const approvedDoc = JSON.parse(readFileSync(join(fx.boardDir, 'approved.json'), 'utf8'));
      approvedDoc.frames.data[0] = { id: 'S01', images: [{ file: 'image-0-0.png', sha256: vNewBoardSha, final: true }] };
      approvedDoc.frames.data[1] = { id: 'S02', images: [{ file: 'image-1-0.png', sha256: otherShotSha, final: true }] };
      writeFileSync(join(boardDir, 'approved.json'), `${JSON.stringify(approvedDoc, null, 2)}\n`, 'utf8');

      // 真实格式设定变更记录：只有 changes:[{group,number,id,before,after,range}]，无顶层 images，不补造批准字段
      const crDir = join(fx.filmDir, 'cast', 'changes');
      mkdirSync(crDir, { recursive: true });
      const crPath = join(crDir, 'changes-log.json');
      const crDoc = {
        changes: [
          {
            group: 'characters',
            number: 1,
            id: 'chg-v-01',
            before: vOrigSha,
            after: vNewBoardSha,
            range: 'S01-S04',
          },
          {
            group: 'characters',
            number: 2,
            id: 'chg-w-02',
            before: wOrigSha,
            after: otherShotSha,
            range: 'S02',
          },
        ],
      };
      writeFileSync(crPath, `${JSON.stringify(crDoc, null, 2)}\n`, 'utf8');
      const crShaBefore = sha256File(crPath);

      // 显式角色对应表：只映射角色 V 并按 group + number 指到 changes[0]，不手填 before/after
      const mapPath = join(fx.filmDir, 'cast', 'character-map-sc10.json');
      const mapDoc = {
        schema: 1,
        characters: [
          {
            id: 'V',
            cast_manifest: 'cast/minimal-sc10/manifest.json',
            images: [
              { label: '角色V-正面', sha: vOrigSha },
              { label: '角色V-侧面', sha: vSideSha },
            ],
            change_record: {
              file: 'cast/changes/changes-log.json',
              sha256: crShaBefore,
              group: 'characters',
              number: 1,
            },
          },
        ],
      };
      writeFileSync(mapPath, `${JSON.stringify(mapDoc, null, 2)}\n`, 'utf8');

      return {
        fx,
        filmDir: fx.filmDir,
        boardDir,
        manifestPath,
        manifestShaBefore,
        crPath,
        crDoc,
        crShaBefore,
        mapPath,
        mapDoc,
        vOrigSha,
        vSideSha,
        vNewBoardSha,
        wOrigSha,
        otherShotSha,
      };
    };

    // 10.1 正常路径：dry-run + 正式运行只替换角色 V 对应图，未改动的角色 W 逐字段不变，原清单与变更记录原封不动
    {
      const sc10 = buildSc10Case('sc10-happy');
      const beforeFilmW = structuredClone(readFilm(sc10.filmDir).characters.find((c) => c.id === 'W'));
      const beforeBibleW = structuredClone(
        JSON.parse(readFileSync(join(sc10.filmDir, 'bible.json'), 'utf8')).characters.find((c) => c.id === 'W'),
      );

      const beforeDry = snapshotDirHashes(sc10.filmDir);
      const rDry = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir, '--dry-run', '--json'],
        tmp.env,
      );
      assert.equal(rDry.status, 0, rDry.stderr + rDry.stdout);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), beforeDry);

      const rRun = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir, '--json'],
        tmp.env,
      );
      assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);

      const afterFilm = readFilm(sc10.filmDir);
      const afterFilmV = afterFilm.characters.find((c) => c.id === 'V');
      const afterFilmW = afterFilm.characters.find((c) => c.id === 'W');
      assert.deepEqual(
        afterFilmV.refs.map((r) => ({ label: r.label, sha256: r.sha256 })),
        [
          { label: '角色V-正面', sha256: sc10.vNewBoardSha },
          { label: '角色V-侧面', sha256: sc10.vSideSha },
        ],
      );
      assert.equal(afterFilmV.refs[0].file, 'board/v3-sc10/board/image-0-0.png');
      assert.deepEqual(afterFilmW, beforeFilmW);

      const afterBible = JSON.parse(readFileSync(join(sc10.filmDir, 'bible.json'), 'utf8'));
      const afterBibleV = afterBible.characters.find((c) => c.id === 'V');
      const afterBibleW = afterBible.characters.find((c) => c.id === 'W');
      assert.deepEqual(
        afterBibleV.refs.map((r) => r.sha256),
        [sc10.vNewBoardSha, sc10.vSideSha],
      );
      assert.deepEqual(afterBibleW, beforeBibleW);

      // 定稿清单与变更记录逐字节不变，不补造批准字段
      assert.equal(sha256File(sc10.manifestPath), sc10.manifestShaBefore);
      assert.equal(sha256File(sc10.crPath), sc10.crShaBefore);
      const rawMarker = JSON.parse(readFileSync(join(sc10.filmDir, LEGACY_MIGRATION_MARKER), 'utf8'));
      assert.deepEqual(rawMarker.revisions[0].sources.cast[0].change_record_selector, {
        group: 'characters',
        number: 1,
        id: 'chg-v-01',
      });
      assert.equal(readLegacyMigration(sc10.filmDir, { required: true }).revisions.length, 1);
    }

    // 10.2 before 与旧图指纹不符 -> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-bad-before');
      sc10.crDoc.changes[0].before = 'a'.repeat(64);
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHANGE_RECORD_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.3 after 与分镜 approved.json 新图指纹不符 -> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-bad-after');
      sc10.crDoc.changes[0].after = 'b'.repeat(64);
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /BOARD_IMAGE_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.4 变更记录文件指纹与对应表所写不符 -> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-bad-cr-sha');
      sc10.mapDoc.characters[0].change_record.sha256 = 'c'.repeat(64);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHANGE_RECORD_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.5 group 与 number 找不到 -> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-not-found');
      sc10.mapDoc.characters[0].change_record.number = 99;
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHANGE_RECORD_ENTRY_NOT_FOUND/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.6 group 与 number 命中多条 -> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-ambiguous');
      sc10.crDoc.changes.push({
        group: 'characters',
        number: 1,
        id: 'chg-v-dup',
        before: sc10.vOrigSha,
        after: sc10.vNewBoardSha,
        range: 'S01',
      });
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHANGE_RECORD_ENTRY_AMBIGUOUS/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.7 拒绝主控在对应表手填 before/after -> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-handfilled-rejected');
      sc10.mapDoc.characters[0].change_record.before = sc10.vOrigSha;
      sc10.mapDoc.characters[0].change_record.after = sc10.vNewBoardSha;
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /INVALID_CHANGE_RECORD/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.8 变更条目本身显式否决（approved: false）-> 退出码 2 零写
    {
      const sc10 = buildSc10Case('sc10-item-veto');
      sc10.crDoc.changes[0].approved = false;
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /INVALID_CHANGE_RECORD/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.9 审查三轮回归 #1：--cast W=<目录> 搭配对应表显式 cast_manifest 与 cast_dir 指向同一清单均报 CHARACTER_ID_CHANGED 零写
    {
      const sc10 = buildSc10Case('sc10-r3-p1-1-cli-bound');
      const bareCastDir = join(sc10.filmDir, 'cast', 'minimal-sc10');
      const beforeManifest = snapshotDirHashes(sc10.filmDir);
      const rManifest = runVs(
        [
          'adopt', 'rebase', '--project', sc10.filmDir,
          '--cast', `W=${bareCastDir}`,
          '--character-map', sc10.mapPath,
          '--board', sc10.boardDir,
        ],
        tmp.env,
      );
      assert.equal(rManifest.status, 2);
      assert.match(rManifest.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), beforeManifest);

      const mapByDir = structuredClone(sc10.mapDoc);
      delete mapByDir.characters[0].cast_manifest;
      mapByDir.characters[0].cast_dir = 'cast/minimal-sc10';
      const mapByDirPath = join(sc10.filmDir, 'cast', 'map-by-dir.json');
      writeFileSync(mapByDirPath, `${JSON.stringify(mapByDir, null, 2)}\n`, 'utf8');
      const beforeDir = snapshotDirHashes(sc10.filmDir);
      const rDir = runVs(
        [
          'adopt', 'rebase', '--project', sc10.filmDir,
          '--cast', `W=${bareCastDir}`,
          '--character-map', mapByDirPath,
          '--board', sc10.boardDir,
        ],
        tmp.env,
      );
      assert.equal(rDir.status, 2);
      assert.match(rDir.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), beforeDir);
    }

    // 10.10 审查三轮回归 #2：对应表声明 board_images 仅含镜 S01 图 A，但变更条目 after 是镜 S02 另一人物图 B -> BOARD_IMAGE_HASH_MISMATCH 零写
    {
      const sc10 = buildSc10Case('sc10-r3-p1-2-board-scope');
      sc10.crDoc.changes[0].after = sc10.otherShotSha;
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].board_images = [{ shot: 'S01', sha: sc10.vNewBoardSha }];
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /BOARD_IMAGE_HASH_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.11 审查三轮回归 #3：SC10 命中条目含 character:{ id:'W', name:'串台角色' } 与确认回复 -> CHARACTER_ID_CHANGED 零写
    {
      const sc10 = buildSc10Case('sc10-r3-p1-3-char-id');
      sc10.crDoc.changes[0].character = { id: 'W', name: '串台角色' };
      sc10.crDoc.changes[0].confirmation = { reply: '确认' };
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(sc10.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), before);
    }

    // 10.12 审查三轮回归 #4：SC10 after 对象含 { sha256: 有效新指纹, approved: false } 或子批准否决 -> INVALID_CHANGE_RECORD 零写
    {
      const sc10 = buildSc10Case('sc10-r3-p1-4-after-veto');
      sc10.crDoc.changes[0].after = { sha256: sc10.vNewBoardSha, approved: false };
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const beforeA = snapshotDirHashes(sc10.filmDir);
      const rA = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(rA.status, 2);
      assert.match(rA.stderr, /INVALID_CHANGE_RECORD/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), beforeA);

      sc10.crDoc.changes[0].after = { sha256: sc10.vNewBoardSha, acceptance: { approved: false, reply: '退回' } };
      writeFileSync(sc10.crPath, `${JSON.stringify(sc10.crDoc, null, 2)}\n`, 'utf8');
      sc10.mapDoc.characters[0].change_record.sha256 = sha256File(sc10.crPath);
      writeFileSync(sc10.mapPath, `${JSON.stringify(sc10.mapDoc, null, 2)}\n`, 'utf8');
      const beforeB = snapshotDirHashes(sc10.filmDir);
      const rB = runVs(
        ['adopt', 'rebase', '--project', sc10.filmDir, '--character-map', sc10.mapPath, '--board', sc10.boardDir],
        tmp.env,
      );
      assert.equal(rB.status, 2);
      assert.match(rB.stderr, /INVALID_CHANGE_RECORD/);
      assert.deepEqual(snapshotDirHashes(sc10.filmDir), beforeB);
    }
  } finally {
    tmp.cleanup();
  }
});

test('审查四轮回归（P1 #1–#2、P2 #3–#7）：对应表内层 id 与父目录 --cast 冲突、定稿撤销/单图否决、上级软链、坏尾图、总时长失配与重复 --board 均退出码 2 零写', () => {
  const tmp = createTempEnv('vs-legacy-rebase-r4-');
  try {
    // 1a. 对应表外层 id=W、内层 fields.id 或 character.id=V -> CHARACTER_ID_CHANGED 零写
    {
      const caseRoot = join(tmp.root, 'r4-p1-1a-inner-id');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const bareDir = join(fx.filmDir, 'cast', 'bare-r4');
      mkdirSync(bareDir, { recursive: true });
      const p = join(bareDir, 'front.png');
      writeSyntheticPng(p, 32, 32, 'r4-bare');
      const pSha = sha256File(p);
      writeFileSync(
        join(bareDir, 'manifest.json'),
        JSON.stringify({ images: [{ label: '正面', file: 'front.png', sha: pSha }], acceptance: { reply: '确认' } }),
        'utf8',
      );
      for (const variant of [
        { name: 'wrongFields', extra: { fields: { id: 'V', name: 'V PROFILE' } } },
        { name: 'wrongCharacter', extra: { character: { id: 'V', name: 'V PROFILE' } } },
      ]) {
        const mapPath = join(fx.filmDir, 'cast', `map-${variant.name}.json`);
        writeFileSync(
          mapPath,
          JSON.stringify({
            schema: 1,
            characters: [{ id: 'W', cast_manifest: 'cast/bare-r4/manifest.json', images: [{ label: '正面', sha: pSha }], ...variant.extra }],
          }),
          'utf8',
        );
        const before = snapshotDirHashes(fx.filmDir);
        const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--character-map', mapPath], tmp.env);
        assert.equal(r.status, 2, variant.name);
        assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
        assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      }
    }

    // 1b. --cast W=cast/V（父目录含唯一 final-001）搭配对应表将同一清单指给 V -> CHARACTER_ID_CHANGED 零写
    {
      const caseRoot = join(tmp.root, 'r4-p1-1b-parent-cast');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const parentDir = join(fx.filmDir, 'cast', 'parent-v');
      const finalSub = join(parentDir, 'final-001');
      mkdirSync(finalSub, { recursive: true });
      const p = join(finalSub, 'front.png');
      writeSyntheticPng(p, 32, 32, 'r4-parent');
      const pSha = sha256File(p);
      writeFileSync(
        join(finalSub, 'manifest.json'),
        JSON.stringify({ images: [{ label: '正面', file: 'front.png', sha: pSha }], acceptance: { reply: '确认' } }),
        'utf8',
      );
      const mapPath = join(fx.filmDir, 'cast', 'map-parent.json');
      writeFileSync(
        mapPath,
        JSON.stringify({
          schema: 1,
          characters: [{ id: 'V', cast_manifest: 'cast/parent-v/final-001/manifest.json', images: [{ label: '正面', sha: pSha }] }],
        }),
        'utf8',
      );
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', `W=${parentDir}`, '--character-map', mapPath],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /CHARACTER_ID_CHANGED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 2. manifest.revoked=true 或 images[0].approved=false -> INVALID_CAST_MANIFEST 零写
    {
      const caseRoot = join(tmp.root, 'r4-p1-2-manifest-veto');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const mPath = join(fx.castFinalDir, 'manifest.json');
      const origM = readFileSync(mPath, 'utf8');

      const revokedM = JSON.parse(origM);
      revokedM.revoked = true;
      writeFileSync(mPath, `${JSON.stringify(revokedM, null, 2)}\n`, 'utf8');
      const beforeRev = snapshotDirHashes(fx.filmDir);
      const rRev = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir], tmp.env);
      assert.equal(rRev.status, 2);
      assert.match(rRev.stderr, /INVALID_CAST_MANIFEST/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeRev);

      const imgRejM = JSON.parse(origM);
      imgRejM.images[0].approved = false;
      writeFileSync(mPath, `${JSON.stringify(imgRejM, null, 2)}\n`, 'utf8');
      const beforeImg = snapshotDirHashes(fx.filmDir);
      const rImg = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir], tmp.env);
      assert.equal(rImg.status, 2);
      assert.match(rImg.stderr, /INVALID_CAST_MANIFEST/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeImg);
    }

    // 3. 片根下放指向片外目录的上级软链 link -> --cast link/V/final-001 必须报 SYMLINK_FORBIDDEN 零写
    {
      const caseRoot = join(tmp.root, 'r4-p2-3-parent-symlink');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const outsideCastRoot = join(caseRoot, 'outside-cast-root');
      cpSync(join(fx.filmDir, 'cast'), outsideCastRoot, { recursive: true });
      symlinkSync(outsideCastRoot, join(fx.filmDir, 'link'));
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', join(fx.filmDir, 'link', 'V', 'final-001')],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /SYMLINK_FORBIDDEN/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 4. 分镜 frames.data[0].images 第二项为 null -> INVALID_BOARD_APPROVED 零写
    {
      const caseRoot = join(tmp.root, 'r4-p2-4-bad-tail-image');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const appPath = join(fx.boardDir, 'approved.json');
      const appDoc = JSON.parse(readFileSync(appPath, 'utf8'));
      appDoc.frames.data[0].images[1] = null;
      writeFileSync(appPath, `${JSON.stringify(appDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir], tmp.env);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /INVALID_BOARD_APPROVED/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 5. 分镜镜头总时长超出 film.json.duration_sec ±1 帧 -> DURATION_MISMATCH 零写
    {
      const caseRoot = join(tmp.root, 'r4-p2-5-duration-mismatch');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const appPath = join(fx.boardDir, 'approved.json');
      const appDoc = JSON.parse(readFileSync(appPath, 'utf8'));
      appDoc.script.data.shots[2].seconds = 5.5; // 总计 25.485011s，超出 25s ±1 帧
      writeFileSync(appPath, `${JSON.stringify(appDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /DURATION_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 7. 重复传两次 --board -> DUPLICATE_OPTION 零写（绝不静默跳过镜头更新）
    {
      const caseRoot = join(tmp.root, 'r4-p2-7-duplicate-board');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /DUPLICATE_OPTION/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 8. 审查五轮回归 #1：--dry-run 改写首尾图时，JSON preserved_fields 不把 targets 整项标为保留（只列未改子键），文本预览明确列出前后路径
    {
      const caseRoot = join(tmp.root, 'r5-p2-1-targets-preview');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      // 给 S02 预设旧 last_image，验证切到 first 时同样不报 targets 保留且文本展示删除变化
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      sDoc.shots[1].targets.last_image = 'refs/keyframes/S02-last.png';
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');

      const rJson = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--dry-run', '--json'],
        tmp.env,
      );
      assert.equal(rJson.status, 0, rJson.stderr + rJson.stdout);
      const out = JSON.parse(rJson.stdout);
      const s01 = out.shots.find((s) => s.id === 'S01');
      assert.equal(s01.targets.hero_image.changed, true);
      assert.equal(s01.targets.last_image.changed, true);
      assert.equal(s01.preserved_fields.includes('targets'), false);
      assert.equal(s01.preserved_fields.includes('targets.avg_luma'), true);
      const s02 = out.shots.find((s) => s.id === 'S02');
      assert.equal(s02.targets.last_image.before, 'refs/keyframes/S02-last.png');
      assert.equal(s02.targets.last_image.after, null);
      assert.equal(s02.targets.last_image.changed, true);
      assert.equal(s02.preserved_fields.includes('targets'), false);

      const rText = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--dry-run'],
        tmp.env,
      );
      assert.equal(rText.status, 0, rText.stderr + rText.stdout);
      assert.match(rText.stdout, /targets\.hero_image: refs\/keyframes\/S01\.png -> board\/v1\/board\/s01-a\.png/);
      assert.match(rText.stdout, /targets\.last_image: none -> board\/v1\/board\/s01-b\.png/);
      assert.match(rText.stdout, /targets\.last_image: refs\/keyframes\/S02-last\.png -> none/);
    }

    // 9. 审查五轮回归 #2：film.duration_sec 为数字字符串 "25" 时与 validateFilm 共用 Number 解析，超 1 帧同样报 DURATION_MISMATCH 零写
    {
      const caseRoot = join(tmp.root, 'r5-p2-2-string-duration');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot, { durationSec: '25' });
      const appPath = join(fx.boardDir, 'approved.json');
      const appDoc = JSON.parse(readFileSync(appPath, 'utf8'));
      appDoc.script.data.shots[2].seconds = 5.5;
      writeFileSync(appPath, `${JSON.stringify(appDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /DURATION_MISMATCH/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }

    // 10. 审查五轮回归 #3：--cast 缺值搭配 --board 时报 INVALID_OPTION 退出 2 零写（不静默跳过角色更新）
    {
      const caseRoot = join(tmp.root, 'r5-p2-3-empty-cast-flag');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildLegacyRebaseFixture(caseRoot);
      const before = snapshotDirHashes(fx.filmDir);
      const r = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--cast', '--board', fx.boardDir],
        tmp.env,
      );
      assert.equal(r.status, 2);
      assert.match(r.stderr, /INVALID_OPTION/);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
    }
  } finally {
    tmp.cleanup();
  }
});

test('SC11 显式对应表只更新两份角色表中已有的设定文字，其他六人不变', () => {
  const tmp = createTempEnv('vs-rebase-design-');
  try {
    const cast = ['V', 'W', 'A', 'B', 'C', 'D', 'E'].map((id) => ({
      id, name: `旧名${id}`, design: `旧设定${id}`,
    }));
    const fields = { name: '新名', design: '红围巾，长发' };
    function fixture(label, filmV = cast[0], bibleV = cast[0], patch = fields, extra = {}) {
      const filmCast = [filmV, ...cast.slice(1)];
      const bibleCast = [...cast.slice(1), bibleV];
      const fx = buildLegacyRebaseFixture(join(tmp.root, label), { filmCast, bibleCast });
      const map = join(fx.filmDir, 'cast', 'map.json');
      writeFileSync(map, JSON.stringify({ characters: [{
        id: 'V', fields: patch, ...extra, cast_manifest: 'cast/V/final-001/manifest.json',
        images: [{ label: '正面全身', sha: fx.frontSha }],
      }] }));
      const run = (...extra) => runVs([
        'adopt', 'rebase', '--project', fx.filmDir, '--character-map', map, '--json', ...extra,
      ], tmp.env);
      return { run, dir: fx.filmDir, before: snapshotDirHashes(fx.filmDir) };
    }

    const ok = fixture('ok');
    const dry = ok.run('--dry-run');
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    const [diff] = JSON.parse(dry.stdout).characters;
    for (const changes of [diff.film_changes, diff.bible_changes]) {
      for (const [field, after] of Object.entries(fields)) {
        assert.deepEqual(changes.find((c) => c.field === field), { field, before: cast[0][field], after });
      }
    }
    assert.deepEqual(snapshotDirHashes(ok.dir), ok.before);
    const applied = ok.run();
    assert.equal(applied.status, 0, applied.stderr + applied.stdout);
    for (const file of ['film.json', 'bible.json']) {
      const { characters } = JSON.parse(readFileSync(join(ok.dir, file), 'utf8'));
      assert.deepEqual(characters.filter((c) => c.id !== 'V'), cast.slice(1));
      const { id, name, design } = characters.find((c) => c.id === 'V');
      assert.deepEqual({ id, name, design }, { id: 'V', ...fields });
    }

    const missing = { id: 'V', name: '旧名V' };
    const invalid = { ...missing, design: null };
    for (const [label, filmV, bibleV, patch, extra] of [
      ['film-missing', missing], ['bible-missing', undefined, missing],
      ['film-type', invalid], ['bible-type', undefined, invalid],
      ['input-type', undefined, undefined, { ...fields, design: ['长发'] }],
      ['refs', undefined, undefined, { ...fields, refs: [] }],
      ['approval', undefined, undefined, { ...fields, approved: true }],
      ['direct-refs', undefined, undefined, fields, { refs: [] }],
      ['nested-approval', undefined, undefined, fields, { character: { approval: true } }],
    ]) {
      const bad = fixture(label, filmV, bibleV, patch, extra);
      for (const flags of [['--dry-run'], []]) {
        const result = bad.run(...flags);
        assert.equal(result.status, 2, label + result.stderr + result.stdout);
        assert.match(result.stderr + result.stdout, /FORBIDDEN_CHARACTER_FIELD/);
        assert.deepEqual(snapshotDirHashes(bad.dir), bad.before);
      }
    }
  } finally {
    tmp.cleanup();
  }
});

function buildRealisticContractRebaseFixture(tmpRoot, { withOldSignedG0 = false, signing = null } = {}) {
  const fx = buildLegacyRebaseFixture(tmpRoot, { withOldSignedG0, signing, durationSec: 25 });
  const makeOldShot = (overrides) => {
    const base = {
      id: 'S01',
      act: 1,
      scene: 'SC01',
      version: 3,
      start_sec: 0,
      end_sec: 9.985011,
      duration_sec: 9.985011,
      frames: 'first',
      mode: 'A',
      owner: 'lead-a',
      characters: ['V'],
      targets: {
        hero_image: 'refs/keyframes/S01.png',
        avg_luma: 128,
        warmth_rb: 1.04,
        palette: ['#112233', '#cc8844'],
        custom_note: 'keep-target-meta',
      },
      title: '旧标题开场',
      shot_type: 'medium',
      camera: '中景推近旧角色甲正面',
      hands_visible: false,
      face_closeup: false,
      camera_move: false,
      props: ['蓝外套', '铜钥匙'],
      must_keep: ['旧角色甲正面神情稳定', '保留蓝外套质感'],
      intentional: ['轻微眩光'],
      never: ['画面过曝', '旧安全限制：禁止出现尖锐反光'],
      beat_offsets: [0, 3.5],
      source_nodes: ['node-1'],
      request_sec: 10,
      sample: 'sample-a',
      expected_events: [],
      action_by_sec: [{ sec: 0, action: '入画' }],
      legacy_note: 'preserve-me',
    };
    const merged = { ...base, ...overrides };
    assert.equal(Object.keys(merged).length, 29, `oldShot ${merged.id} 必须为 29 键真实结构`);
    return merged;
  };

  const makeDirection = (overrides) => {
    const base = {
      title: '新标题开场',
      shot_type: 'closeup',
      camera: '特写跟拍新版角色甲红围巾',
      hands_visible: true,
      face_closeup: true,
      camera_move: true,
      props: ['红围巾', '铜钥匙'],
      must_keep: ['新版角色甲长发自然垂落', '红围巾固定绕颈两圈'],
      intentional: ['胶片颗粒', '轻微眩光'],
      never: ['穿蓝外套', '画面过曝'],
      beat_offsets: [0, 2.5, 6.25],
      act: 1,
      mode: 'A',
      owner: 'lead-a',
      source_nodes: ['node-1'],
      request_sec: 10,
      sample: 'sample-a',
      characters: ['V'],
      targets: { hero_image: 'board/v1/board/s01-a.png' },
      expected_events: [],
      action_by_sec: [{ sec: 0, action: '入画' }],
      style_tag: 'warm-film',
    };
    const merged = { ...base, ...overrides };
    assert.equal(Object.keys(merged).length, 22, 'direction 必须为 22 键真实结构');
    return merged;
  };

  const oldShots = [
    makeOldShot({
      id: 'S01',
      scene: 'SC01',
      version: 3,
      start_sec: 0,
      end_sec: 9.985011,
      duration_sec: 9.985011,
      frames: 'first',
      characters: ['V'],
    }),
    makeOldShot({
      id: 'S02',
      scene: 'SC01',
      version: 4,
      start_sec: 9.985011,
      end_sec: 14.985011,
      duration_sec: 5,
      frames: 'first_last',
      characters: ['V', 'W'],
      targets: {
        hero_image: 'refs/keyframes/S02.png',
        last_image: 'refs/keyframes/S02-last.png',
        avg_luma: 118,
        warmth_rb: 1.01,
        palette: ['#223344'],
        custom_note: 'keep-s02',
      },
      title: '旧标题走廊',
      shot_type: 'medium',
      camera: '固定中景对话',
      hands_visible: false,
      face_closeup: false,
      camera_move: false,
      props: ['木杯'],
      must_keep: ['双人视线对齐'],
      intentional: [],
      never: ['穿帮话筒'],
      beat_offsets: [0, 2],
    }),
    makeOldShot({
      id: 'S03',
      scene: 'SC02',
      version: 5,
      start_sec: 14.985011,
      end_sec: 19.995011,
      duration_sec: 5.01,
      frames: 'first',
      mode: 'C',
      characters: [],
      targets: {
        hero_image: 'refs/keyframes/S03.png',
        avg_luma: 92,
        warmth_rb: 0.96,
        palette: ['#0a0b0c'],
        custom_note: 'keep-s03',
      },
      title: '桌面特写',
      shot_type: 'closeup',
      camera: '俯拍桌面',
      hands_visible: false,
      face_closeup: false,
      camera_move: false,
      props: ['信封'],
      must_keep: ['信封居中'],
      intentional: ['阴影拉长'],
      never: ['文字模糊'],
      beat_offsets: [1.25],
    }),
    makeOldShot({
      id: 'S04',
      scene: 'SC02',
      version: 6,
      start_sec: 19.995011,
      end_sec: 24.995011,
      duration_sec: 5,
      frames: 'first_last',
      characters: ['W'],
      targets: {
        hero_image: 'refs/keyframes/S04.png',
        avg_luma: 112,
        warmth_rb: 1.02,
        palette: ['#334455'],
        custom_note: 'keep-s04',
      },
      title: '尾景背影',
      shot_type: 'wide',
      camera: '缓推远景',
      hands_visible: false,
      face_closeup: false,
      camera_move: true,
      props: ['灰色风衣'],
      must_keep: ['背影完整'],
      intentional: ['逆光轮廓'],
      never: ['人物出画'],
      beat_offsets: [0, 4.5],
    }),
  ];
  writeFileSync(join(fx.filmDir, 'shots.json'), `${JSON.stringify({ schema: 1, shots: oldShots }, null, 2)}\n`, 'utf8');

  const boardAssetsDir = join(fx.boardDir, 'board');
  const imgShas = {};
  for (const name of ['s01-a.png', 's01-b.png', 's02-a.png', 's03-a.png', 's04-a.png', 's04-b.png']) {
    imgShas[name] = sha256File(join(boardAssetsDir, name));
  }
  const approval = { approved: true, version: 1, record: '本人确认迁入后分镜 v1（含 22 键 direction）' };
  const approvedDoc = {
    script: {
      version: 1,
      approval,
      data: {
        shots: [
          {
            id: 'S01',
            scene: 'SC01',
            action: '新开场特写',
            seconds: 9.985011,
            lines: [],
            direction: makeDirection({
              title: '新标题开场',
              shot_type: 'closeup',
              camera: '特写跟拍新版角色甲红围巾',
              hands_visible: true,
              face_closeup: true,
              camera_move: true,
              props: ['红围巾', '铜钥匙'],
              must_keep: ['新版角色甲长发自然垂落', '红围巾固定绕颈两圈'],
              intentional: ['胶片颗粒', '轻微眩光'],
              never: ['穿蓝外套', '画面过曝'],
              beat_offsets: [0, 2.5, 6.25],
              characters: ['V'],
            }),
          },
          {
            id: 'S02',
            scene: 'SC01',
            action: '走廊对话',
            seconds: 5,
            lines: [],
            direction: makeDirection({
              title: '新标题走廊对话',
              shot_type: 'medium',
              camera: '固定中景对话',
              hands_visible: false,
              face_closeup: false,
              camera_move: false,
              props: ['木杯'],
              must_keep: ['双人视线对齐'],
              intentional: [],
              never: ['穿帮话筒'],
              beat_offsets: [0, 2],
              characters: ['V', 'W'],
            }),
          },
          {
            id: 'S03',
            scene: 'SC02',
            action: '桌面特写',
            seconds: 5.01,
            lines: [],
            direction: makeDirection({
              title: '桌面特写',
              shot_type: 'closeup',
              camera: '俯拍桌面',
              hands_visible: true,
              face_closeup: false,
              camera_move: false,
              props: ['信封'],
              must_keep: ['信封居中'],
              intentional: ['阴影拉长'],
              never: ['文字模糊'],
              beat_offsets: [1.25],
              mode: 'C',
              characters: [],
            }),
          },
          {
            id: 'S04',
            scene: 'SC02',
            action: '尾景背影',
            seconds: 5,
            lines: [],
            direction: makeDirection({
              title: '尾景背影',
              shot_type: 'wide',
              camera: '缓推远景',
              hands_visible: false,
              face_closeup: false,
              camera_move: true,
              props: ['灰色风衣'],
              must_keep: ['背影完整'],
              intentional: ['逆光轮廓'],
              never: ['人物出画'],
              beat_offsets: [0, 4.5],
              characters: ['W'],
            }),
          },
        ],
      },
    },
    frames: {
      version: 1,
      approval,
      data: [
        { id: 'S01', images: [{ file: 's01-a.png', sha256: imgShas['s01-a.png'] }, { file: 's01-b.png', sha256: imgShas['s01-b.png'] }] },
        { id: 'S02', images: [{ file: 's02-a.png', sha256: imgShas['s02-a.png'] }] },
        { id: 'S03', images: [{ file: 's03-a.png', sha256: imgShas['s03-a.png'] }] },
        { id: 'S04', images: [{ file: 's04-a.png', sha256: imgShas['s04-a.png'] }, { file: 's04-b.png', sha256: imgShas['s04-b.png'] }] },
      ],
    },
    segments: {
      version: 1,
      approval,
      data: [
        { scene: 'SC01', ids: ['S01', 'S02'], start_sec: 0, end_sec: 14.985, duration_sec: 14.985 },
        { scene: 'SC02', ids: ['S03', 'S04'], start_sec: 14.985, end_sec: 24.995, duration_sec: 10.01 },
      ],
    },
  };
  writeFileSync(join(fx.boardDir, 'approved.json'), `${JSON.stringify(approvedDoc, null, 2)}\n`, 'utf8');
  return { ...fx, oldShots, approvedDoc };
}

test('Issue #924 SC1/SC2/SC3 真实结构夹具（22 键 direction / 29 键 shots.json）：dry-run 逐镜逐字段前后差异与计数、正式运行照抄 11 字段且 never 只增不减、contract 验片项不含旧设定且 g0 请求退出 0', () => {
  const tmp = createTempEnv('vs-legacy-rebase-924-sc123-');
  try {
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const fx = buildRealisticContractRebaseFixture(tmp.root, { withOldSignedG0: true, signing });
    const beforeAll = snapshotDirHashes(fx.filmDir);
    const beforeApprovals = snapshotDirHashes(join(fx.filmDir, 'approvals'));
    const initialFilmSha = sha256File(join(fx.filmDir, 'film.json'));

    // SC1: --dry-run (JSON + text) 逐镜列出 3 镜不同字段前后值与计数，夹具逐文件 SHA-256 不变
    const rDryJson = signing.runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--dry-run', '--json'],
      signing.envVerify,
    );
    assert.equal(rDryJson.status, 0, rDryJson.stderr + rDryJson.stdout);
    const dryOut = JSON.parse(rDryJson.stdout);
    assert.equal(dryOut.dry_run, true);
    assert.equal(dryOut.shot_contract_changes.changed_shots, 3);
    assert.equal(dryOut.shot_contract_changes.changed_fields_total, 13);
    assert.equal(dryOut.shot_contract_changes.by_field.title, 2);
    assert.equal(dryOut.shot_contract_changes.by_field.hands_visible, 2);
    assert.equal(dryOut.shot_contract_changes.by_field.camera, 1);
    assert.equal(dryOut.shot_contract_changes.by_field.must_keep, 1);
    assert.equal(dryOut.shot_contract_changes.by_field.props, 1);
    assert.equal(dryOut.shot_contract_changes.by_field.never, 1);

    const dryS01 = dryOut.shots.find((s) => s.id === 'S01');
    const dryS02 = dryOut.shots.find((s) => s.id === 'S02');
    const dryS03 = dryOut.shots.find((s) => s.id === 'S03');
    const dryS04 = dryOut.shots.find((s) => s.id === 'S04');
    assert.equal(dryS01.contract_changed_count, 11);
    assert.equal(dryS02.contract_changed_count, 1);
    assert.deepEqual(dryS02.contract_changes, [{ field: 'title', before: '旧标题走廊', after: '新标题走廊对话' }]);
    assert.equal(dryS03.contract_changed_count, 1);
    assert.deepEqual(dryS03.contract_changes, [{ field: 'hands_visible', before: false, after: true }]);
    assert.equal(dryS04.contract_changed_count, 0);
    assert.deepEqual(dryS04.contract_changes, []);

    assert.deepEqual(dryS01.contract_fields.camera, {
      status: 'updated',
      before: '中景推近旧角色甲正面',
      after: '特写跟拍新版角色甲红围巾',
      changed: true,
    });
    assert.deepEqual(dryS01.contract_fields.must_keep, {
      status: 'updated',
      before: ['旧角色甲正面神情稳定', '保留蓝外套质感'],
      after: ['新版角色甲长发自然垂落', '红围巾固定绕颈两圈'],
      changed: true,
    });
    assert.deepEqual(dryS01.contract_fields.never, {
      status: 'updated',
      before: ['画面过曝', '旧安全限制：禁止出现尖锐反光'],
      after: ['穿蓝外套', '画面过曝', '旧安全限制：禁止出现尖锐反光'],
      changed: true,
      appended_from_old: ['旧安全限制：禁止出现尖锐反光'],
    });
    for (const k of ['title', 'shot_type', 'camera', 'hands_visible', 'face_closeup', 'camera_move', 'props', 'must_keep', 'intentional', 'never', 'beat_offsets']) {
      assert.equal(dryS01.preserved_fields.includes(k), false, `已照抄字段 ${k} 不应出现在 preserved_fields`);
    }
    assert.equal(dryS01.preserved_fields.includes('scene'), true);
    assert.equal(dryS01.preserved_fields.includes('version'), true);
    assert.equal(dryS01.preserved_fields.includes('targets.avg_luma'), true);

    const rDryText = signing.runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--dry-run'],
      signing.envVerify,
    );
    assert.equal(rDryText.status, 0, rDryText.stderr + rDryText.stdout);
    assert.match(rDryText.stdout, /contract_changed_count: 11/);
    assert.match(rDryText.stdout, /contract\.camera: "中景推近旧角色甲正面" -> "特写跟拍新版角色甲红围巾"/);
    assert.match(rDryText.stdout, /contract\.title: "旧标题走廊" -> "新标题走廊对话"/);
    assert.match(rDryText.stdout, /contract\.hands_visible: false -> true/);
    assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeAll);

    // SC2: 正式运行
    const rRun = signing.runVs(
      ['adopt', 'rebase', '--project', fx.filmDir, '--cast', fx.castFinalDir, '--board', fx.boardDir, '--reason', '同步 11 个镜头契约字段', '--json'],
      signing.envVerify,
    );
    assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
    const runOut = JSON.parse(rRun.stdout);
    assert.equal(runOut.dry_run, false);
    assert.equal(runOut.revision_count, 1);

    const afterShots = readShots(fx.filmDir);
    const boardShots = fx.approvedDoc.script.data.shots;
    for (let i = 0; i < boardShots.length; i += 1) {
      const bDir = boardShots[i].direction;
      const oldShot = fx.oldShots[i];
      const nextShot = afterShots[i];
      assert.equal(nextShot.id, oldShot.id);
      for (const k of ['title', 'shot_type', 'camera', 'hands_visible', 'face_closeup', 'camera_move', 'props', 'must_keep', 'intentional', 'beat_offsets']) {
        assert.deepEqual(nextShot[k], bDir[k], `${nextShot.id}.${k} 应逐项等于分镜 direction 原值`);
      }
      // 其余保留字段不变
      assert.equal(nextShot.scene, oldShot.scene);
      assert.equal(nextShot.version, oldShot.version);
      assert.equal(nextShot.start_sec, oldShot.start_sec);
      assert.equal(nextShot.end_sec, oldShot.end_sec);
      assert.equal(nextShot.act, oldShot.act);
      assert.equal(nextShot.mode, oldShot.mode);
      assert.equal(nextShot.owner, oldShot.owner);
      assert.deepEqual(nextShot.source_nodes, oldShot.source_nodes);
      assert.equal(nextShot.request_sec, oldShot.request_sec);
      assert.equal(nextShot.sample, oldShot.sample);
      assert.equal(nextShot.legacy_note, oldShot.legacy_note);
      // targets 中未同步的键逐字段不变
      assert.equal(nextShot.targets.avg_luma, oldShot.targets.avg_luma);
      assert.equal(nextShot.targets.warmth_rb, oldShot.targets.warmth_rb);
      assert.deepEqual(nextShot.targets.palette, oldShot.targets.palette);
      assert.equal(nextShot.targets.custom_note, oldShot.targets.custom_note);
    }

    // never 只增不减：分镜原文在前，旧值里分镜没有的条目按原顺序追加
    assert.deepEqual(afterShots[0].never, ['穿蓝外套', '画面过曝', '旧安全限制：禁止出现尖锐反光']);
    assert.deepEqual(afterShots[1].never, ['穿帮话筒']);
    assert.deepEqual(afterShots[2].never, ['文字模糊']);
    assert.deepEqual(afterShots[3].never, ['人物出画']);

    // #914 角色、时长、首尾帧和修订链保持正确，approvals/ 逐文件 SHA-256 不变
    const afterFilm = readFilm(fx.filmDir);
    assert.equal(afterFilm.characters.find((c) => c.id === 'V').name, '新版角色甲');
    assert.equal(afterShots[0].duration_sec, 9.985011);
    assert.equal(afterShots[0].frames, 'first_last');
    assert.equal(afterShots[1].frames, 'first');
    assert.equal(Object.hasOwn(afterShots[1].targets, 'last_image'), false);
    const mig = readLegacyMigration(fx.filmDir, { required: true });
    assert.equal(mig.initial_film_sha256, initialFilmSha);
    assert.equal(mig.revisions.length, 1);
    assert.deepEqual(snapshotDirHashes(join(fx.filmDir, 'approvals')), beforeApprovals);

    // SC3: contract.mjs 为 S01 生成验片项：必保项全部来自分镜新 must_keep，不含角色 V 旧名或旧道具
    const s01Contract = buildShotContract(fx.filmDir, 'S01');
    const shotMustItems = s01Contract.items.filter((item) => item.id.startsWith('shot.S01.must'));
    assert.deepEqual(
      shotMustItems.map((item) => item.text),
      ['新版角色甲长发自然垂落', '红围巾固定绕颈两圈'],
    );
    for (const item of shotMustItems) {
      assert.equal(item.text.includes('旧角色甲'), false);
      assert.equal(item.text.includes('蓝外套'), false);
    }
    const propsItem = s01Contract.items.find((item) => item.id === 'props.continuity');
    assert.ok(propsItem);
    assert.equal(propsItem.text.includes('蓝外套'), false);
    assert.equal(propsItem.text.includes('红围巾'), true);
    const shotNeverItems = s01Contract.items.filter((item) => item.id.startsWith('shot.S01.never'));
    assert.deepEqual(
      shotNeverItems.map((item) => item.text),
      ['穿蓝外套', '画面过曝', '旧安全限制：禁止出现尖锐反光'],
    );

    // gate request --gate g0 退出码 0
    const packDir = join(fx.filmDir, 'review', 'g0-pack');
    mkdirSync(packDir, { recursive: true });
    writeSyntheticPng(join(packDir, 'board.png'), 64, 64, 'g0-pack-board-924');
    const rReq = signing.runVs(
      ['gate', 'request', '--film', fx.filmDir, '--gate', 'g0', '--pack', packDir, '--video-model', 'minimax-h3', '--json'],
      signing.envVerify,
    );
    assert.equal(rReq.status, 0, rReq.stderr + rReq.stdout);
  } finally {
    tmp.cleanup();
  }
});

test('Issue #924 SC4 分镜字段类型无效在 dry-run 和正式运行均退出码 2 报镜号与字段名且零写；分镜缺字段保留旧值并列为保留；未照抄的 6 个字段不等时如实列在差异里且不覆盖', () => {
  const tmp = createTempEnv('vs-legacy-rebase-924-sc4-');
  try {
    const invalidCases = [
      { label: 'hands_visible-string', shotIdx: 0, shotId: 'S01', field: 'hands_visible', value: 'true' },
      { label: 'must_keep-string', shotIdx: 1, shotId: 'S02', field: 'must_keep', value: '单条字符串' },
      { label: 'props-non-string-elem', shotIdx: 0, shotId: 'S01', field: 'props', value: ['红围巾', 123] },
      { label: 'never-non-string-elem', shotIdx: 2, shotId: 'S03', field: 'never', value: ['合法', null] },
      { label: 'intentional-object', shotIdx: 0, shotId: 'S01', field: 'intentional', value: { note: 'bad' } },
      { label: 'beat_offsets-string-elem', shotIdx: 3, shotId: 'S04', field: 'beat_offsets', value: [0, '2.5'] },
      { label: 'title-number', shotIdx: 1, shotId: 'S02', field: 'title', value: 42 },
      { label: 'camera-null', shotIdx: 2, shotId: 'S03', field: 'camera', value: null },
      { label: 'direction-non-object', shotIdx: 0, shotId: 'S01', field: 'direction', value: 'not-an-object', replaceDirection: true },
    ];

    for (const tc of invalidCases) {
      const caseRoot = join(tmp.root, `invalid-${tc.label}`);
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const appPath = join(fx.boardDir, 'approved.json');
      const appDoc = JSON.parse(readFileSync(appPath, 'utf8'));
      if (tc.replaceDirection) {
        appDoc.script.data.shots[tc.shotIdx].direction = tc.value;
      } else {
        appDoc.script.data.shots[tc.shotIdx].direction[tc.field] = tc.value;
      }
      writeFileSync(appPath, `${JSON.stringify(appDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);

      for (const extra of [['--dry-run'], []]) {
        const r = runVs(
          ['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, ...extra],
          tmp.env,
        );
        assert.equal(r.status, 2, `${tc.label} (${extra.join(' ')}) 期望退出码 2，实际 ${r.status}: ${r.stderr}`);
        assert.match(r.stderr, new RegExp(tc.shotId), `${tc.label} 报错应含镜号 ${tc.shotId}`);
        assert.match(r.stderr, new RegExp(tc.field), `${tc.label} 报错应含字段名 ${tc.field}`);
        assert.deepEqual(snapshotDirHashes(fx.filmDir), before, `${tc.label} 不得写入任何文件`);
      }
    }

    // 缺失字段保留旧值，差异列为保留，退出码 0；同时验证 6 个不改处理的字段不等时在差异中如实列出且不覆盖
    {
      const caseRoot = join(tmp.root, 'missing-and-observed');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const appPath = join(fx.boardDir, 'approved.json');
      const appDoc = JSON.parse(readFileSync(appPath, 'utf8'));
      delete appDoc.script.data.shots[1].direction.props;
      delete appDoc.script.data.shots[1].direction.beat_offsets;
      delete appDoc.script.data.shots[1].direction.never;
      appDoc.script.data.shots[2].direction.owner = 'other-owner';
      writeFileSync(appPath, `${JSON.stringify(appDoc, null, 2)}\n`, 'utf8');

      const beforeDry = snapshotDirHashes(fx.filmDir);
      const rDry = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--dry-run', '--json'],
        tmp.env,
      );
      assert.equal(rDry.status, 0, rDry.stderr + rDry.stdout);
      const dryOut = JSON.parse(rDry.stdout);
      const dryS02 = dryOut.shots.find((s) => s.id === 'S02');
      assert.equal(dryS02.contract_fields.props.status, 'preserved');
      assert.deepEqual(dryS02.contract_fields.props.before, ['木杯']);
      assert.equal(dryS02.contract_fields.beat_offsets.status, 'preserved');
      assert.equal(dryS02.contract_fields.never.status, 'preserved');
      assert.equal(dryS02.preserved_fields.includes('props'), true);
      assert.equal(dryS02.preserved_fields.includes('beat_offsets'), true);
      assert.equal(dryS02.preserved_fields.includes('never'), true);

      const dryS03 = dryOut.shots.find((s) => s.id === 'S03');
      assert.deepEqual(dryS03.preserved_direction_diffs, [
        { field: 'owner', before: 'lead-a', board: 'other-owner', kept: 'lead-a' },
      ]);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeDry);

      const rDryText = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--dry-run'],
        tmp.env,
      );
      assert.equal(rDryText.status, 0, rDryText.stderr);
      assert.match(rDryText.stdout, /preserved_diff\.owner: kept="lead-a" board="other-owner"/);

      const rRun = runVs(
        ['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--json'],
        tmp.env,
      );
      assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
      const afterShots = readShots(fx.filmDir);
      assert.deepEqual(afterShots[1].props, ['木杯']);
      assert.deepEqual(afterShots[1].beat_offsets, [0, 2]);
      assert.deepEqual(afterShots[1].never, ['穿帮话筒']);
      assert.equal(afterShots[2].owner, 'lead-a');
    }

    // 审查首轮回归 #1：旧 never 含显式 id 对象且重排后与字符串按位编号冲突时，dry-run 与正式运行均退出码 2 零写；不冲突时 buildShotContract 完整保留全部禁止项
    {
      const caseRoot = join(tmp.root, 'review-r1-never-id-conflict');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      // board S01 never 有 2 条（位置 1、2），old-A 排到位置 3（shot.S01.never.3），与 old-B 显式 id 冲突
      sDoc.shots[0].never = ['old-A', { id: 'shot.S01.never.3', kind: 'never', text: 'old-B' }];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);

      for (const extra of [['--dry-run'], []]) {
        const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, ...extra], tmp.env);
        assert.equal(r.status, 2, `never id conflict (${extra.join(' ')}) 期望退出码 2: ${r.stderr}`);
        assert.match(r.stderr, /SHOT_CONTRACT_ID_CONFLICT/);
        assert.match(r.stderr, /S01/);
        assert.match(r.stderr, /shot\.S01\.never\.3/);
        assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      }

      // 换成不冲突的显式 id 后，正式运行成功且 buildShotContract 保留 old-A 与 old-B
      sDoc.shots[0].never = ['old-A', { id: 'shot.S01.never.custom', kind: 'never', text: 'old-B' }];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
      const rOk = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--json'], tmp.env);
      assert.equal(rOk.status, 0, rOk.stderr + rOk.stdout);
      const contract = buildShotContract(fx.filmDir, 'S01');
      const neverTexts = contract.items.filter((item) => item.id.startsWith('shot.S01.never')).map((item) => item.text);
      assert.deepEqual(neverTexts, ['穿蓝外套', '画面过曝', 'old-A', 'old-B']);
    }

    // 审查二轮回归：跨来源验片项 ID 冲突（hands.count 含分镜缺 never 路径、must_keep 扩展撞旧 never 对象 ID）均双模式退出码 2 零写
    {
      // 1) hands_visible: false -> true 与旧 never.id="hands.count" 冲突（含分镜提供 never 与分镜缺 never 两种路径）
      for (const omitBoardNever of [false, true]) {
        const caseRoot = join(tmp.root, `review-r2-hands-conflict-${omitBoardNever ? 'missing' : 'present'}`);
        mkdirSync(caseRoot, { recursive: true });
        const fx = buildRealisticContractRebaseFixture(caseRoot);
        const shotsPath = join(fx.filmDir, 'shots.json');
        const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
        sDoc.shots[0].hands_visible = false;
        sDoc.shots[0].never = [{ id: 'hands.count', kind: 'never', text: '不得出现手持锐器' }];
        writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
        if (omitBoardNever) {
          const appPath = join(fx.boardDir, 'approved.json');
          const appDoc = JSON.parse(readFileSync(appPath, 'utf8'));
          delete appDoc.script.data.shots[0].direction.never;
          writeFileSync(appPath, `${JSON.stringify(appDoc, null, 2)}\n`, 'utf8');
        }
        const before = snapshotDirHashes(fx.filmDir);
        for (const extra of [['--dry-run'], []]) {
          const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, ...extra], tmp.env);
          assert.equal(r.status, 2, `hands.count conflict (${omitBoardNever}/${extra.join(' ')}) 期望退出码 2: ${r.stderr}`);
          assert.match(r.stderr, /SHOT_CONTRACT_ID_CONFLICT/);
          assert.match(r.stderr, /S01/);
          assert.match(r.stderr, /hands\.count/);
          assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
        }
      }

      // 2) must_keep 从 1 条扩为 2 条时撞旧 never 对象 ID "shot.S01.must.2"
      const caseRoot = join(tmp.root, 'review-r2-must-conflict');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      sDoc.shots[0].must_keep = ['旧单条必保'];
      sDoc.shots[0].never = [{ id: 'shot.S01.must.2', kind: 'never', text: '不得遮挡红围巾' }];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      for (const extra of [['--dry-run'], []]) {
        const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, ...extra], tmp.env);
        assert.equal(r.status, 2, `must.2 conflict (${extra.join(' ')}) 期望退出码 2: ${r.stderr}`);
        assert.match(r.stderr, /SHOT_CONTRACT_ID_CONFLICT/);
        assert.match(r.stderr, /S01/);
        assert.match(r.stderr, /shot\.S01\.must\.2/);
        assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      }
    }

    // 审查三轮回归 #1：无片内 bible.json 时按 contract.mjs 顺序回退读取系列设定卡，新增 hands_visible 撞系列 never 的 hands.count 时双模式退出码 2 零写且不动系列设定卡
    {
      const caseRoot = join(tmp.root, 'review-r3-series-bible-conflict');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      unlinkSync(join(fx.filmDir, 'bible.json'));
      const filmPath = join(fx.filmDir, 'film.json');
      const filmDoc = JSON.parse(readFileSync(filmPath, 'utf8'));
      filmDoc.series = 'synth-r3-series';
      writeFileSync(filmPath, `${JSON.stringify(filmDoc, null, 2)}\n`, 'utf8');
      // 重新迁入让 legacy-migration.json 绑定更新后的 film.json
      unlinkSync(join(fx.filmDir, LEGACY_MIGRATION_MARKER));
      adoptProject({ projectDir: fx.filmDir, legacyMigrate: true });

      const libDir = join(caseRoot, 'video-library');
      const seriesDir = join(libDir, 'data', 'series', 'synth-r3-series');
      mkdirSync(seriesDir, { recursive: true });
      const seriesBiblePath = join(seriesDir, 'bible.json');
      writeFileSync(
        seriesBiblePath,
        `${JSON.stringify({ schema: 1, never: [{ id: 'hands.count', kind: 'never', text: '不得出现手持锐器' }] }, null, 2)}\n`,
        'utf8',
      );
      const seriesEnv = { ...tmp.env, VIDEO_STUDIO_LIB_DIR: libDir };
      const beforeFilm = snapshotDirHashes(fx.filmDir);
      const beforeSeriesSha = sha256File(seriesBiblePath);
      for (const extra of [['--dry-run'], []]) {
        const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, ...extra], seriesEnv);
        assert.equal(r.status, 2, `series bible hands.count conflict (${extra.join(' ')}) 期望退出码 2: ${r.stderr}`);
        assert.match(r.stderr, /SHOT_CONTRACT_ID_CONFLICT/);
        assert.match(r.stderr, /S01/);
        assert.match(r.stderr, /hands\.count/);
        assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeFilm);
        assert.equal(sha256File(seriesBiblePath), beforeSeriesSha);
      }
    }

    // 审查三轮回归 #2：旧 never 已有同号冗余项，分镜前置两条后改为覆盖另一条规则（old-A）时双模式退出码 2 零写
    {
      const caseRoot = join(tmp.root, 'review-r3-shifted-same-id');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      sDoc.shots[0].never = ['old-A', 'old-B', 'old-C', { id: 'shot.S01.never.3', kind: 'never', text: 'old-C' }];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
      const before = snapshotDirHashes(fx.filmDir);
      for (const extra of [['--dry-run'], []]) {
        const r = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, ...extra], tmp.env);
        assert.equal(r.status, 2, `shifted same-id conflict (${extra.join(' ')}) 期望退出码 2: ${r.stderr}`);
        assert.match(r.stderr, /SHOT_CONTRACT_ID_CONFLICT/);
        assert.match(r.stderr, /S01/);
        assert.match(r.stderr, /shot\.S01\.never\.3/);
        assert.deepEqual(snapshotDirHashes(fx.filmDir), before);
      }
    }

    // 审查四轮回归：旧 shots.json 含 null 道具占位时，合法分镜 props 在 dry-run 与正式运行均可正常覆盖不抛错
    {
      const caseRoot = join(tmp.root, 'review-r4-null-old-props');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      sDoc.shots[0].props = [null, '旧道具'];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
      const beforeDry = snapshotDirHashes(fx.filmDir);

      const rDry = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--dry-run', '--json'], tmp.env);
      assert.equal(rDry.status, 0, rDry.stderr + rDry.stdout);
      assert.deepEqual(snapshotDirHashes(fx.filmDir), beforeDry);

      const rRun = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--json'], tmp.env);
      assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
      assert.deepEqual(readShots(fx.filmDir)[0].props, ['红围巾', '铜钥匙']);
    }

    // 审查首轮回归 #2：旧 never 中分镜没有的重复条目按原顺序与次数逐项保留
    {
      const caseRoot = join(tmp.root, 'review-r1-never-dup-old');
      mkdirSync(caseRoot, { recursive: true });
      const fx = buildRealisticContractRebaseFixture(caseRoot);
      const shotsPath = join(fx.filmDir, 'shots.json');
      const sDoc = JSON.parse(readFileSync(shotsPath, 'utf8'));
      sDoc.shots[1].never = ['a', 'b', 'a'];
      writeFileSync(shotsPath, `${JSON.stringify(sDoc, null, 2)}\n`, 'utf8');
      const rOk = runVs(['adopt', 'rebase', '--project', fx.filmDir, '--board', fx.boardDir, '--json'], tmp.env);
      assert.equal(rOk.status, 0, rOk.stderr + rOk.stdout);
      const afterShots = readShots(fx.filmDir);
      assert.deepEqual(afterShots[1].never, ['穿帮话筒', 'a', 'b', 'a']);
    }
  } finally {
    tmp.cleanup();
  }
});
