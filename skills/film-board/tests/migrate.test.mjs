import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../scripts/lib/flow.mjs';

const BOARD_CLI = fileURLToPath(new URL('../scripts/board.mjs', import.meta.url));
const media = ['ffmpeg', 'ffprobe'].every((tool) => spawnSync(tool, ['-version']).status === 0);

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
