// 合成一部「交片就绪」的片子：签批预算、已收取的下单、母版/交付版/剪辑表、每镜验片报告、
// 母版交接处报告、（可选）免检记录、关卡 3 签名批准和云端记录。全部本地合成，不连外部服务。
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FIXTURES_DIR, makeSyntheticVideo, writeSyntheticPng } from '../helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from '../approvals/signing-helpers.mjs';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function md5Of(filePath) {
  return createHash('md5').update(readFileSync(filePath)).digest('hex');
}

function writeFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

function writeJson(filePath, data) {
  return writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function mustRun(signing, args, env = signing.envVerify) {
  const res = signing.runVs(args, env);
  if (res.status !== 0) {
    throw new Error(`vs ${args.join(' ')} 失败（${res.status}）：${res.stderr || res.stdout}`);
  }
  return res;
}

export function signGate(signing, filmDir, gate, files, { words = '可以，收下', archive } = {}) {
  const req = JSON.parse(
    mustRun(signing, ['gate', 'request', '--film', filmDir, '--gate', gate, '--file', files.join(','), '--json']).stdout,
  );
  const signed = JSON.parse(
    mustRun(
      signing,
      ['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', words, ...(archive ? ['--archive', archive] : []), '--json'],
      signing.envSign,
    ).stdout,
  );
  return { request: req, signed };
}

function report(shot, attempt, kind, result, { inputs = [], needsHuman = [], extra = {} } = {}) {
  return {
    schema: 1,
    shot,
    attempt,
    kind,
    pack_id: `pack-${shot}-${attempt}`,
    contract_sha256: sha256(`${shot}-contract`),
    inputs,
    program: null,
    vision: [],
    recorded_at: '2026-12-17T08:00:00.000Z',
    result,
    trust: {},
    defects: [],
    needs_human: needsHuman,
    needs_human_detail: needsHuman.map((item) => ({ item, label: '待你看', reason: '合成夹具', crops: [] })),
    ...extra,
  };
}

// options:
//   needsHuman: S07 最新报告为 needs_human（likeness）；值为 'invalid_streak' 时按 qc-vision 连续 2 份无效升级的格式
//               （needs_human: vision_report、valid: false、invalid_reason）
//   waive:      needsHuman 时由 BUILD 写免检记录（随关卡 3 一起签名）
//   signG3:     签关卡 3（默认 true）
//   cloud:      交付包写云端记录（默认 true，需要 signG3）
export function makeAcceptReadyFilm(root, baseEnv, { needsHuman = false, waive = true, signG3 = true, cloud = true, archive } = {}) {
  const signing = createTestSigningEnv(root, baseEnv);
  const env = signing.envVerify;
  const filmDir = join(root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'orders.jsonl'), '', 'utf8');

  grantSignedBudget(filmDir, signing, { gate: 'g1', images: 3, videos: 2, videoSec: 10, videoModel: 'minimax-h3' });

  // 一单关键帧：下单并收取
  writeSyntheticPng(join(filmDir, 'shots', 'S06', 'v1', 'kf.png'), 1920, 1080, 'accept-kf');
  mustRun(signing, ['order', 'add', '--film', filmDir, '--order', 'acc-1', '--shot', 'S06', '--step', 'keyframe', '--maker-model', 'gpt-test']);
  mustRun(signing, ['order', 'collect', '--film', filmDir, '--order', 'acc-1', '--files', 'shots/S06/v1/kf.png']);

  // 母版、剪辑表、交付版
  const master = writeFile(join(filmDir, 'edit', 'master.mov'), makeSyntheticVideo('synthetic prores master v1\n'));
  writeJson(join(filmDir, 'edit', 'edl.json'), { schema: 1, fps: 24, audio_track: 'audio/score.wav', clips: [{ shot: 'S06' }, { shot: 'S07' }] });
  writeFile(join(filmDir, 'edit', 'delivery.mp4'), makeSyntheticVideo('synthetic h264 delivery v1\n'));
  const masterSha = sha256(readFileSync(master));

  // 每镜验片报告 + 母版交接处报告（交接窗口包的输入是母版本身）
  writeJson(join(filmDir, 'qc', 'S06', 'v1', 'report.json'), report('S06', 1, 'video', 'pass', { inputs: [{ file: 'shots/S06/v1/clip.mp4', sha256: sha256('S06 clip') }] }));
  writeJson(
    join(filmDir, 'qc', 'S07', 'v1', 'report.json'),
    needsHuman === 'invalid_streak'
      ? report('S07', 1, 'video', 'needs_human', {
          inputs: [{ file: 'renders/S07/clip.mov', sha256: sha256('S07 clip') }],
          needsHuman: ['vision_report'],
          extra: { valid: false, invalid_reason: 'CODE_MISMATCH', invalid_streak: 2 },
        })
      : needsHuman
      ? report('S07', 1, 'video', 'needs_human', { inputs: [{ file: 'renders/S07/clip.mov', sha256: sha256('S07 clip') }], needsHuman: ['likeness'] })
      : report('S07', 1, 'video', 'pass', { inputs: [{ file: 'renders/S07/clip.mov', sha256: sha256('S07 clip') }] }),
  );
  writeJson(join(filmDir, 'qc', 'S06', 'v2', 'report.json'), report('S06', 2, 'transition', 'pass', { inputs: [{ file: 'edit/master.mov', sha256: masterSha }] }));

  if (needsHuman && waive) {
    mustRun(signing, ['accept', 'waive', '--film', filmDir, '--shot', 'S07', '--attempt', '1', '--words', 'S07 那镜我看过了，可以']);
  }

  let g3 = null;
  if (signG3) {
    const files = mustRun(signing, ['accept', 'files', '--film', filmDir, '--csv']).stdout.trim().split(',');
    g3 = signGate(signing, filmDir, 'g3', files, { archive });
    if (cloud) {
      const delivery = join(filmDir, 'edit', 'delivery.mp4');
      mustRun(signing, ['cloud', 'record', '--film', filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'fake-drive-id-1', '--md5', md5Of(delivery)]);
    }
  }

  return { signing, env, filmDir, g3, runVs: signing.runVs };
}
