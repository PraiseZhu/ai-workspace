import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
import { makeAcceptReadyFilm, md5Of } from './fixtures/accept/make-film.mjs';

function cloudLines(filmDir) {
  const p = join(filmDir, 'acceptance', 'cloud.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('SC2 cloud record：md5 不一致 → exit 2 CLOUD_MISMATCH 且不写记录；一致 → exit 0 并写入记录', () => {
  const tmp = createTempEnv('vs-cloud-record-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: false });
    const delivery = join(f.filmDir, 'edit', 'delivery.mp4');
    const localMd5 = md5Of(delivery);
    const wrong = localMd5.replace(/^./, (c) => (c === '0' ? '1' : '0'));

    const bad = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'fake-drive-id-9', '--md5', wrong, '--json'],
      f.env,
    );
    assert.equal(bad.status, 2, bad.stdout);
    const badData = JSON.parse(bad.stdout);
    assert.equal(badData.code, 'CLOUD_MISMATCH');
    assert.equal(badData.md5_local, localMd5);
    assert.deepEqual(cloudLines(f.filmDir), []);

    const ok = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'fake-drive-id-9', '--md5', localMd5.toUpperCase(), '--json'],
      f.env,
    );
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const lines = cloudLines(f.filmDir);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].file, 'edit/delivery.mp4');
    assert.equal(lines[0].drive_id, 'fake-drive-id-9');
    assert.equal(lines[0].md5_readback, localMd5);
    assert.equal(lines[0].target_folder, 'VideoStudio/片子/synth-film/交付/');

    // 读回大小不一致同样拒绝
    const badSize = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'fake-drive-id-9', '--md5', localMd5, '--size', '1', '--json'],
      f.env,
    );
    assert.equal(badSize.status, 2);
    assert.equal(JSON.parse(badSize.stdout).code, 'CLOUD_MISMATCH');

    // 不在交付包里的文件（母版、过程文件）不归档；md5 格式不对是参数错误
    const master = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/master.mov', '--drive-id', 'x', '--md5', md5Of(join(f.filmDir, 'edit', 'master.mov')), '--json'],
      f.env,
    );
    assert.equal(master.status, 3);
    assert.equal(JSON.parse(master.stdout).code, 'NOT_IN_DELIVERY');
    const badMd5 = f.runVs(['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'x', '--md5', 'abc', '--json'], f.env);
    assert.equal(badMd5.status, 1);
    assert.equal(JSON.parse(badMd5.stdout).code, 'BAD_MD5');
  } finally {
    tmp.cleanup();
  }
});

test('cloud plan：关卡 3 没签名 → exit 3 EGRESS_DENIED；签名后列出交付包与本机 md5、目标目录', () => {
  const tmp = createTempEnv('vs-cloud-plan-');
  try {
    const unsigned = makeAcceptReadyFilm(join(tmp.root, 'a'), tmp.env, { signG3: false, cloud: false });
    const denied = unsigned.runVs(['cloud', 'plan', '--film', unsigned.filmDir, '--json'], unsigned.env);
    assert.equal(denied.status, 3, denied.stdout);
    assert.equal(JSON.parse(denied.stdout).code, 'EGRESS_DENIED');
    const deniedRecord = unsigned.runVs(
      ['cloud', 'record', '--film', unsigned.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'x', '--md5', md5Of(join(unsigned.filmDir, 'edit', 'delivery.mp4')), '--json'],
      unsigned.env,
    );
    assert.equal(deniedRecord.status, 3);
    assert.equal(JSON.parse(deniedRecord.stdout).code, 'EGRESS_DENIED');

    const signed = makeAcceptReadyFilm(join(tmp.root, 'b'), tmp.env, { cloud: false });
    const plan = signed.runVs(['cloud', 'plan', '--film', signed.filmDir, '--json'], signed.env);
    assert.equal(plan.status, 0, plan.stdout + plan.stderr);
    const data = JSON.parse(plan.stdout);
    assert.equal(data.target_folder, 'VideoStudio/片子/synth-film/交付/');
    assert.deepEqual(data.files.map((x) => x.path), ['edit/delivery.mp4']);
    assert.equal(data.files[0].md5, md5Of(join(signed.filmDir, 'edit', 'delivery.mp4')));
    assert.equal(data.files[0].recorded, false);
    assert.deepEqual(data.pending, ['edit/delivery.mp4']);
  } finally {
    tmp.cleanup();
  }
});

test('预审回归：cloud.jsonl 是悬空软链、acceptance/ 是软链时 cloud record 拒绝，片子外不产生文件', () => {
  const tmp = createTempEnv('vs-cloud-symlink-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: false });
    const md5 = md5Of(join(f.filmDir, 'edit', 'delivery.mp4'));
    const escaped = join(tmp.root, 'outside-escaped.jsonl');
    mkdirSync(join(f.filmDir, 'acceptance'), { recursive: true });
    symlinkSync(escaped, join(f.filmDir, 'acceptance', 'cloud.jsonl'));
    const r = f.runVs(['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'd1', '--md5', md5, '--json'], f.env);
    assert.equal(r.status, 3, r.stdout);
    assert.equal(JSON.parse(r.stdout).code, 'SYMLINK_FORBIDDEN');
    assert.equal(existsSync(escaped), false);

    rmSync(join(f.filmDir, 'acceptance'), { recursive: true });
    const outsideDir = join(tmp.root, 'outside-dir');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(f.filmDir, 'acceptance'));
    const r2 = f.runVs(['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'd1', '--md5', md5, '--json'], f.env);
    assert.equal(r2.status, 3, r2.stdout);
    assert.deepEqual(readdirSync(outsideDir), []);
  } finally {
    tmp.cleanup();
  }
});

test('预审回归：关卡 3 签后新放进交付包的文件不在签名覆盖里 → cloud plan / record 拒绝', () => {
  const tmp = createTempEnv('vs-cloud-uncovered-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: false });
    writeFileSync(join(f.filmDir, 'edit', 'delivery-unapproved.mp4'), 'not signed\n');
    const plan = f.runVs(['cloud', 'plan', '--film', f.filmDir, '--json'], f.env);
    assert.equal(plan.status, 3, plan.stdout);
    assert.equal(JSON.parse(plan.stdout).reason, 'NOT_COVERED');
    const rec = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery-unapproved.mp4', '--drive-id', 'x', '--md5', md5Of(join(f.filmDir, 'edit', 'delivery-unapproved.mp4')), '--json'],
      f.env,
    );
    assert.equal(rec.status, 3);
    assert.equal(JSON.parse(rec.stdout).reason, 'NOT_COVERED');
  } finally {
    tmp.cleanup();
  }
});

test('审测回归：film.json 把交付规则降成 g1、只签关卡 1 → cloud plan / record 仍 exit 3，不写 cloud.jsonl', () => {
  const tmp = createTempEnv('vs-cloud-lower-gate-');
  try {
    // 夹具已签关卡 1（预算）；不签关卡 3
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { signG3: false, cloud: false });
    const p = join(f.filmDir, 'film.json');
    const film = JSON.parse(readFileSync(p, 'utf8'));
    for (const r of film.egress_allowlist) if (r.services?.includes('google-drive')) r.requires_gate = 'g1';
    writeFileSync(p, `${JSON.stringify(film, null, 2)}\n`);

    const plan = f.runVs(['cloud', 'plan', '--film', f.filmDir, '--json'], f.env);
    assert.equal(plan.status, 3, plan.stdout + plan.stderr);
    assert.equal(JSON.parse(plan.stdout).code, 'EGRESS_DENIED');
    const record = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'x', '--md5', md5Of(join(f.filmDir, 'edit', 'delivery.mp4')), '--json'],
      f.env,
    );
    assert.equal(record.status, 3, record.stdout + record.stderr);
    assert.equal(JSON.parse(record.stdout).code, 'EGRESS_DENIED');
    assert.equal(existsSync(join(f.filmDir, 'acceptance', 'cloud.jsonl')), false);
  } finally {
    tmp.cleanup();
  }
});

test('审测回归：acceptance/cloud.jsonl 是指向片子外文件的硬链接 → cloud record exit 3 HARDLINK_FORBIDDEN，外部文件不变', () => {
  const tmp = createTempEnv('vs-cloud-hardlink-');
  try {
    const f = makeAcceptReadyFilm(join(tmp.root, 'a'), tmp.env, { cloud: false });
    const outside = join(tmp.root, 'outside-cloud.jsonl');
    writeFileSync(outside, 'outside\n');
    mkdirSync(join(f.filmDir, 'acceptance'), { recursive: true });
    linkSync(outside, join(f.filmDir, 'acceptance', 'cloud.jsonl'));
    const r = f.runVs(
      ['cloud', 'record', '--film', f.filmDir, '--file', 'edit/delivery.mp4', '--drive-id', 'x', '--md5', md5Of(join(f.filmDir, 'edit', 'delivery.mp4')), '--json'],
      f.env,
    );
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).code, 'HARDLINK_FORBIDDEN');
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
  } finally {
    tmp.cleanup();
  }
});

test('#376 只记交付包，拒绝上传及链接写入', () => {
  const tmp = createTempEnv('vs-local-record-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: false, archive: 'local' });
    const run = (sub) => f.runVs(['cloud', sub, '--film', f.filmDir, '--json'], f.env);
    assert.equal(run('plan').status, 3);
    const res = run('local');
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(JSON.parse(res.stdout).files, [
      { path: 'edit/delivery.mp4', md5: md5Of(join(f.filmDir, 'edit', 'delivery.mp4')) },
    ]);
    assert.deepEqual(cloudLines(f.filmDir), []);
    const target = join(f.filmDir, 'acceptance', 'local.jsonl');
    const other = join(tmp.root, 'outside');
    writeFileSync(other, 'untouched');
    for (const link of [linkSync, symlinkSync]) {
      rmSync(target);
      link(other, target);
      assert.equal(run('local').status, 3);
      assert.equal(readFileSync(other, 'utf8'), 'untouched');
    }
  } finally {
    tmp.cleanup();
  }
});
