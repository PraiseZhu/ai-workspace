import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../scripts/lib/flow.mjs';
import { hash as castHash } from '../../film-cast/scripts/lib/trace.mjs';
import { adoptProject } from '../../video-studio/scripts/lib/film.mjs';
import { recordIntent } from '../../video-studio/scripts/lib/intent.mjs';

const BOARD_CLI = fileURLToPath(new URL('../scripts/board.mjs', import.meta.url));
const ROLL_CLI = fileURLToPath(new URL('../../film-roll/scripts/roll.mjs', import.meta.url));
const media = ['ffmpeg', 'ffprobe'].every((tool) => spawnSync(tool, ['-version']).status === 0);

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function snapshotTreeHashes(root) {
  const entries = [];
  function walk(current) {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      const rel = relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        entries.push([rel + '/', 'dir']);
        walk(full);
      } else {
        entries.push([rel, sha256File(full)]);
      }
    }
  }
  walk(root);
  return entries;
}

function makeTemp(t) {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'board-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeMediaAssets(root) {
  const img1 = join(root, 's01.png');
  const img2 = join(root, 's02.png');
  const movie = join(root, 'rough-cut.mp4');
  const silentMovie = join(root, 'silent.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', img1]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', img2]);
  execFileSync('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac',
    movie,
  ]);
  execFileSync('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=2',
    '-c:v', 'libx264', '-preset', 'veryfast',
    silentMovie,
  ]);
  return { img1, img2, movie, silentMovie };
}

function baseMigrateInput({ img1, img2, movie }) {
  return {
    source: '旧片迁入：合成示例片',
    origin: '旧流程 480P 在制分镜',
    script: {
      shots: [
        {
          id: 'S01',
          scene: 'SC01',
          action: '开场画面',
          seconds: 5,
          lines: [{ speaker: '旁白', text: '旧片开场' }],
        },
        {
          id: 'S02',
          scene: 'SC01',
          action: '镜头推进',
          seconds: 5,
          lines: [{ speaker: '旁白', text: '进入新流程' }],
        },
      ],
    },
    frames: [
      { id: 'S01', images: [{ file: img1, final: true }] },
      { id: 'S02', images: [{ file: img2, final: true }] },
    ],
    segments: [
      { scene: 'SC01', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10, duration_sec: 10 },
    ],
    movie,
    approval: {
      approved: true,
      version: 1,
      record: '2026-12-26 模拟用户点头确认迁入版分镜 v1',
    },
  };
}

test('SC3 真实合成媒体下：合法点头通过，缺点头记录或点头版本不符报明确错误、退出码非 0 且不写 approved.json', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const base = baseMigrateInput(assets);

  // 正例基线：同一份真实合成媒体在合法点头下必须成功，避免假媒体制造空洞失败
  const baselineDir = join(root, 'baseline', 'v1');
  const baselineIn = join(root, 'migrate-baseline.json');
  writeFileSync(baselineIn, JSON.stringify(base, null, 2), 'utf8');
  const okCli = spawnSync(process.execPath, [BOARD_CLI, 'migrate', baselineDir, baselineIn], { encoding: 'utf8' });
  assert.equal(okCli.status, 0, okCli.stderr + okCli.stdout);
  assert.equal(existsSync(join(baselineDir, 'approved.json')), true);

  const badCases = [
    ['缺 approval 字段', { ...base, approval: undefined }, /未确认当前版本/],
    ['approved 非 true', { ...base, approval: { approved: false, version: 1, record: '模拟确认' } }, /未确认当前版本/],
    ['缺点头 record', { ...base, approval: { approved: true, version: 1, record: '   ' } }, /缺用户点头记录/],
    ['点头版本不符', { ...base, approval: { approved: true, version: 2, record: '模拟确认' } }, /未确认当前版本/],
  ];

  for (const [idx, [label, payload, expectedErr]] of badCases.entries()) {
    const dir = join(root, `case-${idx}`, 'v1');
    const inFile = join(root, `migrate-bad-${idx}.json`);
    writeFileSync(inFile, JSON.stringify(payload, null, 2), 'utf8');
    const cli = spawnSync(process.execPath, [BOARD_CLI, 'migrate', dir, inFile], { encoding: 'utf8' });
    assert.notEqual(cli.status, 0, `${label} 应返回非 0 退出码`);
    assert.match(cli.stderr, expectedErr, `${label} 应报预期错误`);
    assert.equal(existsSync(join(dir, 'approved.json')), false, `${label} 不得写出 approved.json`);
  }
});

test('SC3 ffprobe 不可用时（隔离 PATH）拒绝批准并报原因，不写 approved.json', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const emptyBin = join(root, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  const isolatedEnv = { ...process.env, PATH: emptyBin };

  for (const [label, movie] of [['无音轨 MP4', assets.silentMovie], ['带声 MP4', assets.movie]]) {
    const dir = join(root, `no-ffprobe-${label}`, 'v1');
    const inFile = join(root, `migrate-noffprobe-${label}.json`);
    writeFileSync(inFile, JSON.stringify(baseMigrateInput({ ...assets, movie }), null, 2), 'utf8');
    const cli = spawnSync(process.execPath, [BOARD_CLI, 'migrate', dir, inFile], {
      encoding: 'utf8',
      env: isolatedEnv,
    });
    assert.notEqual(cli.status, 0, `${label} 在无 ffprobe 时应退出非 0`);
    assert.match(cli.stderr, /ffprobe 不可用/);
    assert.equal(existsSync(join(dir, 'approved.json')), false, `${label} 不得写出 approved.json`);
  }
});

test('SC3 校验剧本台词一致、分段同场与单镜首尾帧规则', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const base = baseMigrateInput(assets);

  // 剧本已有台词但传空 dialogue → 拒绝
  const emptyDlgDir = join(root, 'empty-dlg', 'v1');
  assert.throws(
    () => run('migrate', emptyDlgDir, { ...base, dialogue: [] }),
    /台词与剧本/,
  );
  assert.equal(existsSync(join(emptyDlgDir, 'approved.json')), false);

  // 剧本已有台词但传错内容 → 拒绝
  const wrongDlgDir = join(root, 'wrong-dlg', 'v1');
  assert.throws(
    () =>
      run('migrate', wrongDlgDir, {
        ...base,
        dialogue: [
          { id: 'S01', line: 1, speaker: '旁白', text: '被篡改的台词', seconds: 1 },
          { id: 'S02', line: 1, speaker: '旁白', text: '进入新流程', seconds: 1.25 },
        ],
      }),
    /台词与剧本/,
  );
  assert.equal(existsSync(join(wrongDlgDir, 'approved.json')), false);

  // 分段场景与镜头场景不一致 → 拒绝
  const badSceneDir = join(root, 'bad-scene', 'v1');
  assert.throws(
    () =>
      run('migrate', badSceneDir, {
        ...base,
        segments: [{ scene: 'SC99', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10, duration_sec: 10 }],
      }),
    /与分段场景.*不一致/,
  );
  assert.equal(existsSync(join(badSceneDir, 'approved.json')), false);

  // 单镜独立成段只给一帧 → 拒绝（缺尾帧）
  const singleShotBase = {
    ...base,
    script: {
      shots: [{ id: 'S01', scene: 'SC01', action: '单镜长镜头', seconds: 10, lines: [] }],
    },
    segments: [{ scene: 'SC01', ids: ['S01'], start_sec: 0, end_sec: 10, duration_sec: 10 }],
  };
  const oneFrameDir = join(root, 'one-frame', 'v1');
  assert.throws(
    () => run('migrate', oneFrameDir, { ...singleShotBase, frames: [{ id: 'S01', images: [{ file: assets.img1, final: true }] }] }),
    /缺尾帧/,
  );
  assert.equal(existsSync(join(oneFrameDir, 'approved.json')), false);

  // 单镜独立成段给齐首尾两帧 → 通过
  const twoFrameDir = join(root, 'two-frame', 'v1');
  const okSingle = run('migrate', twoFrameDir, {
    ...singleShotBase,
    frames: [{ id: 'S01', images: [{ file: assets.img1, final: true }, { file: assets.img2, final: true }] }],
  });
  assert.equal(okSingle.complete, true);
  assert.equal(run('check', twoFrameDir).complete, true);

  // 剧本台词含行末空格、缺省 dialogue 时由 timeScript 生成并保留原文，应正常迁入并通过 check
  const trailingSpaceDir = join(root, 'trailing-space', 'v1');
  const okTrailing = run('migrate', trailingSpaceDir, {
    ...base,
    script: {
      shots: [
        { id: 'S01', scene: 'SC01', action: '开场画面', seconds: 5, lines: [{ speaker: '旁白 ', text: '旧片开场 ' }] },
        { id: 'S02', scene: 'SC01', action: '镜头推进', seconds: 5, lines: [{ speaker: '旁白', text: '进入新流程 ' }] },
      ],
    },
  });
  assert.equal(okTrailing.complete, true);
  assert.equal(run('check', trailingSpaceDir).complete, true);
  const trailingApproved = JSON.parse(readFileSync(join(trailingSpaceDir, 'approved.json'), 'utf8'));
  assert.equal(trailingApproved.dialogue.data[0].speaker, '旁白 ');
  assert.equal(trailingApproved.dialogue.data[0].text, '旧片开场 ');

  // 同场两个 5 秒短段即使分段 scene 带尾空格也不得被当成独立短场放行
  const paddedShortDir = join(root, 'padded-short', 'v1');
  assert.throws(
    () =>
      run('migrate', paddedShortDir, {
        ...base,
        frames: [
          { id: 'S01', images: [{ file: assets.img1, final: true }, { file: assets.img2, final: true }] },
          { id: 'S02', images: [{ file: assets.img1, final: true }, { file: assets.img2, final: true }] },
        ],
        segments: [
          { scene: 'SC01 ', ids: ['S01'], start_sec: 0, end_sec: 5, duration_sec: 5, shortSceneReason: '短场一' },
          { scene: 'SC01 ', ids: ['S02'], start_sec: 5, end_sec: 10, duration_sec: 5, shortSceneReason: '短场二' },
        ],
      }),
    /首尾空格|独立短场/,
  );
  assert.equal(existsSync(join(paddedShortDir, 'approved.json')), false);
});

test('SC3 board migrate 写出单一迁入来源与 approved.json，check 通过，缺音轨或篡改被拒', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const input = baseMigrateInput(assets);

  // 缺音轨的无声粗片必须被拒绝，不写 approved.json
  const silentDir = join(root, 'silent', 'v1');
  assert.throws(
    () => run('migrate', silentDir, { ...input, movie: assets.silentMovie }),
    /音轨/,
  );
  assert.equal(existsSync(join(silentDir, 'approved.json')), false);

  // CLI 执行 board migrate v1
  const dir = join(root, 'board', 'v1');
  const inFile = join(root, 'migrate-ok.json');
  writeFileSync(inFile, JSON.stringify(input, null, 2), 'utf8');
  const cli = spawnSync(process.execPath, [BOARD_CLI, 'migrate', dir, inFile], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.complete, true);
  assert.equal(out.version, 1);
  assert.equal(out.migrated, true);

  // choices.json 只记单一迁入来源（绝非三选一）
  const choices = JSON.parse(readFileSync(join(dir, 'choices.json'), 'utf8'));
  assert.equal(Array.isArray(choices), true);
  assert.equal(choices.length, 1);
  assert.deepEqual(choices[0], { source: 'legacy-migrate', story: input.source });

  // pick.json 同样只记迁入来源
  const pick = JSON.parse(readFileSync(join(dir, 'pick.json'), 'utf8'));
  assert.equal(pick.source, 'legacy-migrate');
  assert.equal(pick.story, input.source);
  assert.equal(pick.origin, input.origin);

  // approved.json 包含四项交付且绑定用户点头记录
  const approved = JSON.parse(readFileSync(join(dir, 'approved.json'), 'utf8'));
  assert.deepEqual(Object.keys(approved), ['script', 'dialogue', 'frames', 'segments']);
  for (const key of Object.keys(approved)) {
    assert.equal(approved[key].version, 1);
    assert.deepEqual(approved[key].approval, input.approval);
  }

  // CLI 和库函数 check 均通过
  const cliCheck = spawnSync(process.execPath, [BOARD_CLI, 'check', dir], { encoding: 'utf8' });
  assert.equal(cliCheck.status, 0, cliCheck.stderr + cliCheck.stdout);
  assert.deepEqual(JSON.parse(cliCheck.stdout), { wait: null, complete: true, version: 1 });
  assert.equal(run('check', dir).complete, true);

  // 迁入版本禁止再走 pick/preview/approve 或同目录重跑 migrate
  assert.throws(() => run('pick', dir, { choice: 1, record: '伪造' }), /三选一/);
  assert.throws(() => run('migrate', dir, input), /已存在/);

  // 篡改分镜图或 approved.json 后 check 失败
  const imgPath = join(dir, 'board', 'image-0-0.png');
  const origImg = readFileSync(imgPath);
  writeFileSync(imgPath, 'tampered');
  assert.throws(() => run('check', dir), /素材已变/);
  writeFileSync(imgPath, origImg);
  assert.equal(run('check', dir).complete, true);
});

function makeCrossSceneFixture(root, assets) {
  const shots = [
    { id: 'S01', scene: 'A', action: '开场远景', seconds: 5, lines: [{ speaker: '旁白', text: '第一场起' }] },
    { id: 'S02', scene: 'A', action: '推近主角', seconds: 5, lines: [] },
    { id: 'S03', scene: 'A', action: '转身出门', seconds: 5, lines: [] },
    { id: 'S04', scene: 'A', action: '门框切出', seconds: 5, lines: [] },
    { id: 'S05', scene: 'B', action: '步入长廊', seconds: 5, lines: [{ speaker: '旁白', text: '转入第二场' }] },
    { id: 'S06', scene: 'B', action: '廊尾停步', seconds: 5, lines: [] },
    { id: 'S07', scene: 'C', action: '推门见光', seconds: 5, lines: [] },
    { id: 'S08', scene: 'C', action: '收束定格', seconds: 5, lines: [{ speaker: '旁白', text: '尾声落定' }] },
  ];
  const frames = shots.map((s, idx) => ({
    id: s.id,
    images: [{ file: idx % 2 === 0 ? assets.img1 : assets.img2, final: true }],
  }));
  const segments = [
    { id: 'P1', scene: 'A', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10, duration_sec: 10 },
    { id: 'P2', scene: 'A', ids: ['S03', 'S04', 'S05', 'S06'], start_sec: 10, end_sec: 30, duration_sec: 20 },
    { id: 'P3', scene: 'C', ids: ['S07', 'S08'], start_sec: 30, end_sec: 40, duration_sec: 10 },
  ];
  const segmentMap = [
    {
      preview_segment: 'P1',
      groups: [
        { scene: 'A', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10 },
      ],
    },
    {
      preview_segment: 'P2',
      groups: [
        { scene: 'A', ids: ['S03', 'S04'], start_sec: 10, end_sec: 20 },
        { scene: 'B', ids: ['S05', 'S06'], start_sec: 20, end_sec: 30 },
      ],
    },
    {
      preview_segment: 'P3',
      groups: [
        { scene: 'C', ids: ['S07', 'S08'], start_sec: 30, end_sec: 40 },
      ],
    },
  ];
  return {
    source: '旧片迁入：三段预览跨场景合成片',
    origin: '旧流程已确认预览粗剪',
    script: { shots },
    frames,
    segments,
    segmentMap,
    movie: assets.movie,
    approval: {
      approved: true,
      version: 1,
      record: '2026-12-29 模拟本人确认四项定稿 v1',
    },
  };
}

function makeTailCardVideo(root, name, { frames, fps }) {
  const file = join(root, name);
  execFileSync('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=black:s=64x64:r=${fps}`,
    '-frames:v', String(frames),
    '-c:v', 'libx264', '-preset', 'veryfast',
    file,
  ]);
  return { file, sha256: sha256File(file) };
}

test('SC1 预览 3 段第 2 段跨场景 A/B：带对应表生成 4 个单场景生产段，不带对应表仍报场景不一致', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const payload = makeCrossSceneFixture(root, assets);

  // 不给对应表时，必须保持原报错且不写 approved.json
  const noMapDir = join(root, 'no-map', 'v1');
  const { segmentMap: _omitted, ...withoutMap } = payload;
  assert.throws(
    () => run('migrate', noMapDir, withoutMap),
    /S05 所属场景（B）与分段场景（A）不一致/,
  );
  assert.equal(existsSync(join(noMapDir, 'approved.json')), false);

  // 带对应表时，生成 4 个单场景生产段，保留原镜头顺序与时长
  const okDir = join(root, 'with-map', 'v1');
  const res = run('migrate', okDir, payload);
  assert.equal(res.complete, true);
  assert.equal(res.migrated, true);
  assert.equal(res.dry_run, false);
  assert.equal(run('check', okDir).complete, true);

  const approved = JSON.parse(readFileSync(join(okDir, 'approved.json'), 'utf8'));
  assert.deepEqual(Object.keys(approved), ['script', 'dialogue', 'frames', 'segments']);
  assert.deepEqual(
    approved.script.data.shots.map(s => [s.id, s.scene, s.seconds]),
    payload.script.shots.map(s => [s.id, s.scene, s.seconds]),
  );
  assert.deepEqual(approved.segments.data, [
    { scene: 'A', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10, duration_sec: 10, preview_segment: 'P1' },
    { scene: 'A', ids: ['S03', 'S04'], start_sec: 10, end_sec: 20, duration_sec: 10, preview_segment: 'P2' },
    { scene: 'B', ids: ['S05', 'S06'], start_sec: 20, end_sec: 30, duration_sec: 10, preview_segment: 'P2' },
    { scene: 'C', ids: ['S07', 'S08'], start_sec: 30, end_sec: 40, duration_sec: 10, preview_segment: 'P3' },
  ]);

  // 拆出不足 10 秒的生产段不放宽规则：无 shortSceneReason 拒绝，独立短场给 shortSceneReason 通过
  const shortShots = [
    { id: 'S01', scene: 'A', action: '一', seconds: 10, lines: [] },
    { id: 'S02', scene: 'B', action: '二', seconds: 3, lines: [] },
    { id: 'S03', scene: 'B', action: '三', seconds: 3, lines: [] },
    { id: 'S04', scene: 'C', action: '四', seconds: 10, lines: [] },
  ];
  const shortFrames = shortShots.map(s => ({
    id: s.id,
    images: [{ file: assets.img1, final: true }, { file: assets.img2, final: true }],
  }));
  const shortBase = {
    source: '短场测试',
    script: { shots: shortShots },
    frames: shortFrames,
    segments: [
      { id: 'P1', scene: 'A', ids: ['S01', 'S02', 'S03'], start_sec: 0, end_sec: 16, duration_sec: 16 },
      { id: 'P2', scene: 'C', ids: ['S04'], start_sec: 16, end_sec: 26, duration_sec: 10 },
    ],
    movie: assets.movie,
    approval: { approved: true, version: 1, record: '模拟确认' },
  };
  assert.throws(
    () => run('migrate', join(root, 'short-no-reason', 'v1'), {
      ...shortBase,
      segmentMap: [
        {
          preview_segment: 'P1',
          groups: [
            { scene: 'A', ids: ['S01'], start_sec: 0, end_sec: 10 },
            { scene: 'B', ids: ['S02', 'S03'], start_sec: 10, end_sec: 16 },
          ],
        },
        { preview_segment: 'P2', groups: [{ scene: 'C', ids: ['S04'], start_sec: 16, end_sec: 26 }] },
      ],
    }),
    /不足 10 秒.*shortSceneReason/,
  );
  const shortOkDir = join(root, 'short-with-reason', 'v1');
  const shortOk = run('migrate', shortOkDir, {
    ...shortBase,
    segmentMap: [
      {
        preview_segment: 'P1',
        groups: [
          { scene: 'A', ids: ['S01'], start_sec: 0, end_sec: 10 },
          { scene: 'B', ids: ['S02', 'S03'], start_sec: 10, end_sec: 16, shortSceneReason: '过场短场' },
        ],
      },
      { preview_segment: 'P2', groups: [{ scene: 'C', ids: ['S04'], start_sec: 16, end_sec: 26 }] },
    ],
  });
  assert.equal(shortOk.complete, true);
  assert.equal(run('check', shortOkDir).complete, true);
});

test('SC2 对应表挪镜、改序、漏镜、重复镜均拒绝并指出镜号；生产段起止时码差超 2 毫秒拒绝', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const base = makeCrossSceneFixture(root, assets);
  const clone = () => structuredClone(base);

  // 1. 把 S03 从 P2 挪到相邻分段 P1
  const movedIntoP1 = clone();
  movedIntoP1.segmentMap[0].groups[0].ids = ['S01', 'S02', 'S03'];
  movedIntoP1.segmentMap[0].groups[0].end_sec = 15;
  movedIntoP1.segmentMap[1].groups[0].ids = ['S04'];
  movedIntoP1.segmentMap[1].groups[0].start_sec = 15;
  assert.throws(
    () => run('migrate', join(root, 'move-p1', 'v1'), movedIntoP1),
    /S03/,
  );

  // 2. 把 S02 从 P1 挪到相邻分段 P2
  const movedIntoP2 = clone();
  movedIntoP2.segmentMap[0].groups[0].ids = ['S01'];
  movedIntoP2.segmentMap[0].groups[0].end_sec = 5;
  movedIntoP2.segmentMap[1].groups[0].ids = ['S02', 'S03', 'S04'];
  movedIntoP2.segmentMap[1].groups[0].start_sec = 5;
  assert.throws(
    () => run('migrate', join(root, 'move-p2', 'v1'), movedIntoP2),
    /S02/,
  );

  // 3. 改变顺序（S04 排在 S03 前）
  const reordered = clone();
  reordered.segmentMap[1].groups[0].ids = ['S04', 'S03'];
  assert.throws(
    () => run('migrate', join(root, 'reorder', 'v1'), reordered),
    /顺序.*S03.*S04/,
  );

  // 4. 漏镜（漏掉 S05）
  const missingShot = clone();
  missingShot.segmentMap[1].groups[1].ids = ['S06'];
  missingShot.segmentMap[1].groups[1].start_sec = 25;
  assert.throws(
    () => run('migrate', join(root, 'missing', 'v1'), missingShot),
    /漏镜.*S05/,
  );

  // 5. 重复镜（段内重复 S04；跨段重复 S02）
  const dupWithin = clone();
  dupWithin.segmentMap[1].groups[1].ids = ['S04', 'S05', 'S06'];
  assert.throws(
    () => run('migrate', join(root, 'dup-in', 'v1'), dupWithin),
    /重复.*S04/,
  );
  const dupAcross = clone();
  dupAcross.segmentMap[1].groups[0].ids = ['S02', 'S03', 'S04'];
  assert.throws(
    () => run('migrate', join(root, 'dup-across', 'v1'), dupAcross),
    /重复.*S02/,
  );

  // 6. 生产段起止时码与镜头时长之和相差超过 2 毫秒（3ms）被拒；误差在 2ms 内允许
  const badTimecode = clone();
  badTimecode.segmentMap[1].groups[0].end_sec = 20.003;
  badTimecode.segmentMap[1].groups[1].start_sec = 20.003;
  assert.throws(
    () => run('migrate', join(root, 'bad-tc', 'v1'), badTimecode),
    /超过 2 毫秒/,
  );

  const within2ms = clone();
  within2ms.segmentMap[1].groups[0].end_sec = 20.002;
  within2ms.segmentMap[1].groups[1].start_sec = 20.002;
  const ok2ms = run('migrate', join(root, 'ok-2ms', 'v1'), within2ms);
  assert.equal(ok2ms.complete, true);
  assert.equal(run('check', join(root, 'ok-2ms', 'v1')).complete, true);
});

test('SC3 48 帧 24 fps 品牌尾卡单列不算镜头、总时长为剧情加 2 秒；sha256/位置/帧数不符均拒绝', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const base = makeCrossSceneFixture(root, assets);

  const goodTail = makeTailCardVideo(root, 'tail-48f-24fps.mp4', { frames: 48, fps: 24 });
  const shortTail = makeTailCardVideo(root, 'tail-24f-24fps.mp4', { frames: 24, fps: 24 });
  const wrongFpsTail = makeTailCardVideo(root, 'tail-48f-30fps.mp4', { frames: 48, fps: 30 });

  const withTail = {
    ...structuredClone(base),
    tailCard: {
      file: goodTail.file,
      sha256: goodTail.sha256,
      frames: 48,
      fps: 24,
      start_sec: 40,
      end_sec: 42,
      duration_sec: 2,
      after_shot: 'S08',
    },
  };

  // 正常通过：尾卡单列，不算镜头，总时长 = 40 + 2 = 42 秒
  const okDir = join(root, 'tail-ok', 'v1');
  const out = run('migrate', okDir, withTail);
  assert.equal(out.complete, true);
  assert.equal(out.summary.shot_count, 8);
  assert.equal(out.summary.story_duration_sec, 40);
  assert.equal(out.summary.total_duration_sec, 42);
  assert.equal(out.summary.tail_card.frames, 48);
  assert.equal(out.summary.tail_card.fps, 24);
  assert.equal(out.summary.tail_card.duration_sec, 2);
  assert.equal(out.summary.tail_card.sha256, goodTail.sha256);
  assert.equal(out.summary.tail_card.file, 'tail-card.mp4');
  assert.equal(out.summary.tail_card.after_shot, 'S08');

  const approved = JSON.parse(readFileSync(join(okDir, 'approved.json'), 'utf8'));
  assert.deepEqual(Object.keys(approved), ['script', 'dialogue', 'frames', 'segments', 'tail_card']);
  assert.equal(approved.script.data.shots.length, 8);
  assert.equal(approved.frames.data.length, 8);
  assert.equal(approved.segments.data.length, 4);
  assert.deepEqual(approved.tail_card.data, out.summary.tail_card);
  assert.equal(run('check', okDir).complete, true);

  // 篡改 board/tail-card.mp4 后 check 拒绝
  const snapTailPath = join(okDir, 'board', 'tail-card.mp4');
  const origTailBytes = readFileSync(snapTailPath);
  writeFileSync(snapTailPath, 'tampered-tail');
  assert.throws(() => run('check', okDir), /品牌尾卡素材已变/);
  writeFileSync(snapTailPath, origTailBytes);
  assert.equal(run('check', okDir).complete, true);

  // 静帧图片品牌尾卡同样支持
  const imgTailDir = join(root, 'tail-img', 'v1');
  const imgTailSha = sha256File(assets.img1);
  const imgOut = run('migrate', imgTailDir, {
    ...structuredClone(base),
    tailCard: {
      file: assets.img1,
      sha256: imgTailSha,
      frames: 48,
      fps: 24,
      start_sec: 40,
      end_sec: 42,
    },
  });
  assert.equal(imgOut.summary.total_duration_sec, 42);
  assert.equal(imgOut.summary.tail_card.file, 'tail-card.png');
  assert.equal(run('check', imgTailDir).complete, true);

  // 拒绝情形：sha256 不符、放在两镜之间（start_sec / after_shot / before_shot）、帧数与时长不符（声明或实际文件）
  const rejectCases = [
    ['sha256 不符', { ...withTail.tailCard, sha256: '0'.repeat(64) }, /sha256 不符/],
    ['时码放在两镜之间', { ...withTail.tailCard, start_sec: 20, end_sec: 22 }, /最后一镜之后/],
    ['after_shot 指向中间镜', { ...withTail.tailCard, after_shot: 'S04' }, /最后一镜.*之后/],
    ['带 before_shot', { ...withTail.tailCard, before_shot: 'S05' }, /最后一镜之后/],
    ['声明时长与帧数不符', { ...withTail.tailCard, duration_sec: 3, end_sec: 43 }, /帧数与时长不符/],
    ['实际视频帧数不符（24帧声称48帧）', { ...withTail.tailCard, file: shortTail.file, sha256: shortTail.sha256 }, /帧数不符/],
    ['实际视频帧率导致时长不符（48帧@30fps声称24fps）', { ...withTail.tailCard, file: wrongFpsTail.file, sha256: wrongFpsTail.sha256 }, /帧数与时长不符/],
  ];
  for (const [idx, [label, badTail, pattern]] of rejectCases.entries()) {
    const badDir = join(root, `tail-bad-${idx}`, 'v1');
    assert.throws(
      () => run('migrate', badDir, { ...structuredClone(base), tailCard: badTail }),
      pattern,
      `${label} 应被拒绝`,
    );
    assert.equal(existsSync(join(badDir, 'approved.json')), false, `${label} 不得写 approved.json`);
  }
});

test('SC4 --dry-run 前后目录逐文件 SHA-256 不变且无 .migrating-，摘要与正式写入一致，正式写入后过 film-roll check', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const tail = makeTailCardVideo(root, 'brand-tail.mp4', { frames: 48, fps: 24 });

  // 搭建完整的旧片目录夹具
  const filmDir = join(root, 'film-legacy');
  mkdirSync(filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({
    codename: 'legacy-split-demo',
    duration_sec: 42,
    aspect: '16:9',
    fps: 24,
    resolution: '1920x1080',
    egress_allowlist: [{ pattern: 'refs/photos/**', services: ['mivo'] }],
    status: 'active',
  }, null, 2));
  adoptProject({ projectDir: filmDir, legacyMigrate: true });

  const makeCast = (kind) => {
    const folder = join(filmDir, 'cast', kind);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'asset.png'), 'cast-' + kind);
    const sha = castHash('cast-' + kind);
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
      kind,
      phase: '已定稿',
      labels: ['正面'],
      acceptance: { reply: '通过', sha },
      preview: { file: 'asset.png' },
      images: [{ file: 'asset.png', sha }],
    }));
    return folder;
  };
  const character = makeCast('角色');
  const props = makeCast('道具');
  const scene = makeCast('场景');
  recordIntent(filmDir, 'add', { id: 'i1', quote: '保持跨场景预览切点不变', message: 'm1' });
  recordIntent(filmDir, 'answer', { id: 'i1', status: '已做', evidence: 'cast/场景/asset.png' });

  const migratePayload = {
    ...makeCrossSceneFixture(root, assets),
    tailCard: {
      file: tail.file,
      sha256: tail.sha256,
      frames: 48,
      fps: 24,
      start_sec: 40,
      end_sec: 42,
      duration_sec: 2,
      after_shot: 'S08',
    },
  };
  const migrateFile = join(root, 'migrate-input.json');
  writeFileSync(migrateFile, JSON.stringify(migratePayload, null, 2), 'utf8');
  const boardDir = join(filmDir, 'board', 'v1');

  // 1. 记录干跑前整个片子目录的逐文件 SHA-256
  const beforeHashes = snapshotTreeHashes(filmDir);

  // 2. CLI 执行 migrate --dry-run
  const dryCli = spawnSync(process.execPath, [BOARD_CLI, 'migrate', '--dry-run', boardDir, migrateFile], { encoding: 'utf8' });
  assert.equal(dryCli.status, 0, dryCli.stderr + dryCli.stdout);
  const dryOut = JSON.parse(dryCli.stdout);
  assert.equal(dryOut.dry_run, true);
  assert.equal(dryOut.valid, true);
  assert.equal(dryOut.complete, true);
  assert.equal(dryOut.summary.segments.length, 4);
  assert.equal(dryOut.summary.total_duration_sec, 42);

  // 干跑后目录逐文件 SHA-256 完全不变，没有 v1 目录也没有 .migrating- 临时目录
  const afterHashes = snapshotTreeHashes(filmDir);
  assert.deepEqual(afterHashes, beforeHashes);
  assert.equal(existsSync(boardDir), false);
  const boardEntries = readdirSync(join(filmDir, 'board'));
  assert.equal(boardEntries.some(name => name.startsWith('.migrating-')), false);

  // 校验 --dry-run 放到末尾也有效，非 migrate 命令带 --dry-run 被拒
  const dryTailFlag = spawnSync(process.execPath, [BOARD_CLI, 'migrate', boardDir, migrateFile, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dryTailFlag.status, 0, dryTailFlag.stderr);
  assert.deepEqual(JSON.parse(dryTailFlag.stdout), dryOut);
  assert.deepEqual(snapshotTreeHashes(filmDir), beforeHashes);

  const badDryCmd = spawnSync(process.execPath, [BOARD_CLI, 'check', '--dry-run', boardDir], { encoding: 'utf8' });
  assert.notEqual(badDryCmd.status, 0);
  assert.match(badDryCmd.stderr, /--dry-run 仅支持 migrate/);

  // 3. 正式写入后摘要与干跑一致，且与落盘 approved.json 完全一致
  const writeCli = spawnSync(process.execPath, [BOARD_CLI, 'migrate', boardDir, migrateFile], { encoding: 'utf8' });
  assert.equal(writeCli.status, 0, writeCli.stderr + writeCli.stdout);
  const writeOut = JSON.parse(writeCli.stdout);
  assert.equal(writeOut.dry_run, false);
  assert.deepEqual(writeOut.summary, dryOut.summary);

  const approvedPath = join(boardDir, 'approved.json');
  assert.equal(sha256File(approvedPath), dryOut.summary.approved_sha256);
  const approved = JSON.parse(readFileSync(approvedPath, 'utf8'));
  assert.deepEqual(approved.segments.data, dryOut.summary.segments);
  assert.deepEqual(approved.tail_card.data, dryOut.summary.tail_card);

  // 4. 用 film-roll check（带独立「开拍」）核对通过，返回的 segments 全是单场景生产段
  const rollInputFile = join(root, 'roll-check.json');
  writeFileSync(rollInputFile, JSON.stringify({
    text: '开拍',
    repo: 'demo/legacy-film',
    film: filmDir,
    board: boardDir,
    code: 'legacy-split-demo',
    spec: { model: 'minimax-h3', aspect: '16:9' },
    newModel: false,
    newStyle: false,
    character,
    props,
    scene,
  }, null, 2), 'utf8');
  const rollCli = spawnSync(process.execPath, [ROLL_CLI, 'check', rollInputFile], { encoding: 'utf8' });
  assert.equal(rollCli.status, 0, rollCli.stderr + rollCli.stdout);
  const rollOut = JSON.parse(rollCli.stdout);
  assert.equal(rollOut.code, 'legacy-split-demo');
  assert.equal(rollOut.revision, 'v1');
  assert.equal(rollOut.segments.length, 4);
  const sceneByShot = new Map(approved.script.data.shots.map(s => [s.id, s.scene]));
  for (const seg of rollOut.segments) {
    assert.ok(seg.ids.length > 0);
    assert.ok(seg.ids.every(id => sceneByShot.get(id) === seg.scene), `生产段 ${seg.scene} 不得混入其他场景`);
  }
  assert.deepEqual(rollOut.segments, approved.segments.data);
});

test('迁入边界回归', { skip: !media }, async (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const base = makeCrossSceneFixture(root, assets);
  const tail = { file: assets.img1, sha256: sha256File(assets.img1), frames: 48, fps: 24 };
  function reject(input, pattern) {
    const dir = join(root, 'reject', 'v1');
    for (const dryRun of [true, false]) {
      assert.throws(() => run('migrate', dir, input, { dryRun }), pattern);
      assert.equal(existsSync(dir), false);
    }
  }
  await t.test('无对应表保留原秒数判定', () => {
    const input = structuredClone(base);
    input.segments = input.segmentMap.flatMap(entry => entry.groups.map(group => ({ ...group, duration_sec: 10 })));
    delete input.segmentMap;
    input.segments[0].end_sec = 10.002;
    reject(input, /分段起止时间不一致/);
  });
  await t.test('空镜头组也指出漏镜号', () => {
    const input = structuredClone(base);
    input.segmentMap[1].groups[1].ids = [];
    reject(input, /漏镜 S05/);
  });
  await t.test('尾卡不能提前进入末镜', () => {
    reject({ ...base, tailCard: { ...tail, start_sec: 39.998 } }, /最后一镜之后/);
  });
  await t.test('尾卡不能与末段实际终点重叠', () => {
    const input = structuredClone(base);
    input.segmentMap[2].groups[0].end_sec = 40.002;
    reject({ ...input, tailCard: { ...tail, start_sec: 40 } }, /最后一镜之后/);
  });
  await t.test('截断 PNG 即使哈希匹配也拒绝', () => {
    const file = join(root, 'broken.png');
    writeFileSync(file, readFileSync(assets.img1).subarray(0, 8));
    reject({ ...base, tailCard: { ...tail, file, sha256: sha256File(file) } }, /有效图片/);
  });
});

test('尾卡从实际末段终点计时，干跑、写入和复查一致', { skip: !media }, async (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const cases = [
    ['50 帧向下取整', { frames: 50, fps: 24, start_sec: 40.002 }, 42.085],
    ['非整数帧率', { frames: 48, fps: 23.976, start_sec: 40.002 }, 42.004],
    ['显式终点向上取整', { frames: 49, fps: 24, start_sec: 40.002, end_sec: 42.044 }, 42.044],
    ['对应表缺省起点', { frames: 48, fps: 24 }, 42.002],
    ['无表缺省起点', { frames: 48, fps: 24 }, 42.001, true],
  ];
  for (const [label, timing, expectedEnd, legacy] of cases) {
    await t.test(label, () => {
      const input = makeCrossSceneFixture(root, assets);
      const start = legacy ? 40.001 : 40.002;
      if (legacy) {
        input.segments = input.segmentMap.flatMap(entry => entry.groups.map(group => ({ ...group, duration_sec: 10 })));
        delete input.segmentMap;
        input.segments.at(-1).end_sec = start;
      } else {
        input.segmentMap.at(-1).groups[0].end_sec = start;
      }
      input.tailCard = { file: assets.img1, sha256: sha256File(assets.img1), ...timing };
      const dir = join(root, label, 'v1');
      const dry = run('migrate', dir, input, { dryRun: true });
      const written = run('migrate', dir, input);
      assert.deepEqual(dry.summary, written.summary);
      assert.equal(written.summary.tail_card.start_sec, start);
      assert.equal(written.summary.tail_card.end_sec, expectedEnd);
      assert.equal(run('check', dir).complete, true);
    });
  }
});

test('SC7 D9 同场短段保留原切点，干跑、隔离迁入与重读核对尾卡和原预览', {
  skip: media ? false : '缺 ffmpeg 或 ffprobe，须在有工具的环境补跑',
}, (t) => {
  const root = makeTemp(t);
  const assets = makeMediaAssets(root);
  const shots = [
    { id: 'S01', scene: 'A', seconds: 10, action: '入场', lines: [] },
    { id: 'S02', scene: 'A', seconds: 6, action: '继续行走', lines: [] },
    { id: 'S03', scene: 'B', seconds: 10, action: '抵达', lines: [] },
  ];
  const input = {
    source: '合成审阅边界',
    script: { shots },
    frames: shots.map(({ id }) => ({
      id, images: [{ file: assets.img1, final: true }, { file: assets.img2, final: true }],
    })),
    segments: [
      { id: 'P1', scene: 'A', ids: ['S01'], start_sec: 0, end_sec: 10, duration_sec: 10 },
      { id: 'P2', scene: 'A', ids: ['S02', 'S03'], start_sec: 10, end_sec: 26, duration_sec: 16 },
    ],
    segmentMap: [
      { preview_segment: 'P1', groups: [{ scene: 'A', ids: ['S01'], start_sec: 0, end_sec: 10 }] },
      { preview_segment: 'P2', groups: [
        { scene: 'A', ids: ['S02'], start_sec: 10, end_sec: 16, shortSceneReason: '保留第 10 秒审阅切点，不能向前并段' },
        { scene: 'B', ids: ['S03'], start_sec: 16, end_sec: 26 },
      ] },
    ],
    tailCard: {
      file: assets.img1, sha256: sha256File(assets.img1), frames: 48, fps: 24,
      after_shot: 'S03', start_sec: 26, end_sec: 28,
    },
    movie: assets.movie,
    approval: { approved: true, version: 1, record: '合成夹具确认' },
  };
  function reject(change, pattern) {
    const bad = structuredClone(input);
    change(bad);
    const before = snapshotTreeHashes(root);
    for (const dryRun of [true, false]) {
      assert.throws(() => run('migrate', join(root, 'v1'), bad, { dryRun }), pattern);
      assert.deepEqual(snapshotTreeHashes(root), before);
    }
  }
  const short = /不足 10 秒/;
  reject(bad => {
    bad.segments = bad.segmentMap.flatMap(entry => entry.groups.map(group => ({
      ...group, preview_segment: entry.preview_segment, duration_sec: group.end_sec - group.start_sec,
    })));
    delete bad.segmentMap;
  }, short);
  reject(bad => {
    bad.segments = [{ id: 'P1', ids: ['S01', 'S02', 'S03'], start_sec: 0, end_sec: 26, duration_sec: 26 }];
    bad.segmentMap = [{ preview_segment: 'P1', groups: bad.segmentMap.flatMap(entry => entry.groups) }];
  }, short);
  reject(bad => { bad.segmentMap[1].preview_segment = 'P3'; }, /编号不符/);
  reject(bad => { delete bad.segmentMap[1].groups[0].shortSceneReason; }, short);
  reject(bad => { bad.segmentMap[1].groups[0].shortSceneReason = '  '; }, short);
  reject(bad => { bad.segmentMap[1].groups[0].start_sec = 10.003; }, /时码/);
  reject(bad => {
    bad.segments[0].end_sec = 9.998;
    bad.segments[1].start_sec = 10.002;
  }, short);
  reject(bad => { bad.segmentMap[1].groups[0].scene = 'X'; }, /S02/);
  reject(bad => {
    bad.script.shots.push({ ...bad.script.shots[2], id: 'S04', seconds: 21 });
    bad.frames.push({ ...bad.frames[2], id: 'S04' });
    bad.segments[1].ids.push('S04');
    bad.segmentMap[1].groups[1].ids.push('S04');
    bad.tailCard.after_shot = 'S04';
    bad.segments[1].end_sec = bad.segmentMap[1].groups[1].end_sec = 47;
    bad.segments[1].duration_sec = 37;
    bad.tailCard.start_sec = 47;
    bad.tailCard.end_sec = 49;
  }, /不得超过 30 秒/);
  reject(bad => { bad.tailCard.sha256 = '0'.repeat(64); }, /尾卡文件 sha256/);
  const sameScene = bad => {
    bad.script.shots[2].scene = bad.segmentMap[1].groups[1].scene = 'A';
  };
  reject(sameScene, short);
  const both = structuredClone(input);
  sameScene(both);
  both.segments[1].ids = ['S02'];
  both.segments[1].end_sec = 16;
  both.segments[1].duration_sec = 6;
  both.segments.push({ id: 'P3', scene: 'A', ids: ['S03'], start_sec: 16, end_sec: 26, duration_sec: 10 });
  both.segmentMap.push({ preview_segment: 'P3', groups: [both.segmentMap[1].groups.pop()] });

  for (const [name, fixture] of [['one', input], ['both', both]]) {
    const dir = join(root, name, 'v1');
    const before = snapshotTreeHashes(root);
    const dry = run('migrate', dir, fixture, { dryRun: true });
    assert.deepEqual(snapshotTreeHashes(root), before);
    const written = run('migrate', dir, fixture);
    assert.deepEqual(written.summary, dry.summary);
    const { segments, tail_card: tail } = dry.summary;
    assert.deepEqual(segments.map(s => [s.preview_segment, s.scene, s.ids, s.start_sec, s.end_sec]), [
      ['P1', 'A', ['S01'], 0, 10], ['P2', 'A', ['S02'], 10, 16],
      name === 'one' ? ['P2', 'B', ['S03'], 16, 26] : ['P3', 'A', ['S03'], 16, 26],
    ]);
    assert.equal(segments[1].shortSceneReason, fixture.segmentMap[1].groups[0].shortSceneReason);
    assert.deepEqual([tail.frames, tail.fps, tail.start_sec, tail.end_sec, tail.sha256], [48, 24, 26, 28, input.tailCard.sha256]);
    assert.equal(sha256File(join(dir, 'approved.json')), dry.summary.approved_sha256);
    assert.equal(run('check', dir).complete, true);
    const path = join(dir, 'board', 'board.json');
    const original = readFileSync(path, 'utf8');
    for (const mutate of [
      board => { delete board.data.script.migration_preview; },
      board => { board.data.script.migration_preview.version++; },
      board => { board.data.script.migration_preview.movie = 'wrong'; },
      board => { board.data.script.migration_preview.segments[0].end_sec = 9; },
      board => { board.data.segments[1].preview_segment = 'P1'; },
    ]) {
      const board = JSON.parse(original);
      mutate(board);
      writeFileSync(path, JSON.stringify(board));
      assert.throws(() => run('check', dir), /不足 10 秒|原预览|分段起止时间|混入非本段镜头|对应表条目数与预览分段数不一致/);
    }
    writeFileSync(path, original);
    assert.equal(run('check', dir).complete, true);
  }
});
