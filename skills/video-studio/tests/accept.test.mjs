import { recordIntent } from '../scripts/lib/intent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
import { sign } from 'node:crypto';
import { serializeApprovalDoc, signingInput } from '../scripts/lib/approvals.mjs';
import { sha256Json } from '../scripts/lib/film.mjs';
import { makeAcceptReadyFilm, md5Of, signGate } from './fixtures/accept/make-film.mjs';

function accept(f, extra = ['--sessions-closed']) {
  const res = f.runVs(['accept', '--film', f.filmDir, ...extra, '--json'], f.env);
  let data = null;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    data = null;
  }
  return { status: res.status, data, raw: res };
}

function item(data, key) {
  return data.items.find((i) => i.key === key);
}

function withFilm(prefix, opts, fn) {
  const tmp = createTempEnv(prefix);
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, opts);
    if (!opts.legacy) {
      recordIntent(f.filmDir, 'add', { id: 'a', quote: '保留片尾', message: 'm1' });
      recordIntent(f.filmDir, 'answer', { id: 'a', status: '已做', evidence: 'edit/edl.json' });
    }
    fn(f);
  } finally {
    tmp.cleanup();
  }
}

test('SC1 全部合规 → exit 0 ACCEPT_PASS，11 项都通过并写 acceptance/accept-1.json（带指纹）', () => {
  withFilm('vs-accept-pass-', {}, (f) => {
    const r = accept(f);
    assert.equal(r.status, 0, r.raw.stdout + r.raw.stderr);
    assert.equal(r.data.code, 'ACCEPT_PASS');
    assert.equal(r.data.items.length, 11);
    assert.ok(r.data.items.every((i) => i.status === 'pass'), JSON.stringify(r.data.items));
    assert.equal(r.data.record_file, 'acceptance/accept-1.json');
    const record = JSON.parse(readFileSync(join(f.filmDir, 'acceptance', 'accept-1.json'), 'utf8'));
    assert.equal(record.verdict, 'pass');
    assert.ok(record.decided_at);
    assert.match(record.fingerprints.master.sha256, /^[0-9a-f]{64}$/);
    assert.equal(record.fingerprints.delivery[0].path, 'edit/delivery.mp4');

    // 第 7 项要 BUILD 核对执行会话后加 --sessions-closed；不加时未就绪（exit 3），不写结论文件
    const noAttest = accept(f, []);
    assert.equal(noAttest.status, 3);
    assert.equal(noAttest.data.code, 'ACCEPT_NOT_READY');
    assert.deepEqual(noAttest.data.not_ready, [7]);
    assert.deepEqual(readdirSync(join(f.filmDir, 'acceptance')).filter((n) => n.startsWith('accept-')), ['accept-1.json']);
  });
});

test('SC1 母版改 1 个字节 → exit 2 不通过（关卡 3 指纹与母版交接处验片都不过）', () => {
  withFilm('vs-accept-master-', {}, (f) => {
    const master = join(f.filmDir, 'edit', 'master.mov');
    const buf = readFileSync(master);
    buf[0] ^= 0x01;
    writeFileSync(master, buf);
    const r = accept(f);
    assert.equal(r.status, 2, r.raw.stdout);
    assert.equal(r.data.code, 'ACCEPT_FAIL');
    assert.equal(item(r.data, 'g3_signature').status, 'fail');
    assert.equal(item(r.data, 'g3_signature').reason, 'FINGERPRINT_MISMATCH');
    assert.equal(item(r.data, 'master_qc').status, 'fail');
  });
});

test('SC1 片子里的批准文件和批准副本 <代号>/ 下的副本不一致 → exit 2 不通过', () => {
  withFilm('vs-accept-replica-', {}, (f) => {
    const replica = join(f.signing.approvalsDir, 'synth-film', 'g1-v1.json');
    appendFileSync(replica, ' ');
    const r = accept(f);
    assert.equal(r.status, 2, r.raw.stdout);
    assert.equal(item(r.data, 'replica').status, 'fail');
    assert.match(item(r.data, 'replica').detail, /g1-v1\.json 和副本不一致/);
  });
});

test('SC1 某镜最新 report.json 是 needs_human 且没有签名免检记录 → exit 2；有随关卡 3 签名的免检记录 → 通过', () => {
  withFilm('vs-accept-nh-nowaiver-', { needsHuman: true, waive: false }, (f) => {
    const r = accept(f);
    assert.equal(r.status, 2, r.raw.stdout);
    assert.equal(item(r.data, 'shot_qc').status, 'fail');
    assert.match(item(r.data, 'shot_qc').detail, /S07.*needs_human.*没有免检记录/);
  });

  withFilm('vs-accept-nh-waived-', { needsHuman: true, waive: true }, (f) => {
    const r = accept(f);
    assert.equal(r.status, 0, r.raw.stdout);
    assert.deepEqual(item(r.data, 'shot_qc').shots.find((s) => s.shot === 'S07').waived, ['likeness']);

    // 免检记录在关卡 3 签名之后才写（没被签名覆盖）→ 不算
    const late = join(f.filmDir, 'qc', 'S07', 'v1', 'waiver.json');
    const doc = JSON.parse(readFileSync(late, 'utf8'));
    writeFileSync(late, `${JSON.stringify({ ...doc, words: '后补的话' }, null, 2)}\n`);
    const r2 = accept(f);
    assert.equal(r2.status, 2);
    assert.equal(item(r2.data, 'shot_qc').status, 'fail');
  });

  // 只有 needs_human 才能免检
  withFilm('vs-accept-waive-pass-', {}, (f) => {
    const w = f.runVs(['accept', 'waive', '--film', f.filmDir, '--shot', 'S06', '--attempt', '1', '--words', '可以', '--json'], f.env);
    assert.equal(w.status, 3);
    assert.equal(JSON.parse(w.stdout).code, 'NOT_NEEDS_HUMAN');
  });
});

test('SC1 云端读回 md5 和本机不一致 → exit 2 不通过；还没归档 → 未就绪', () => {
  withFilm('vs-accept-cloud-', {}, (f) => {
    appendFileSync(
      join(f.filmDir, 'acceptance', 'cloud.jsonl'),
      `${JSON.stringify({ schema: 1, type: 'cloud', file: 'edit/delivery.mp4', drive_id: 'fake-drive-id-2', md5_readback: '0'.repeat(32), recorded_at: '2026-12-17T09:00:00.000Z' })}\n`,
    );
    const r = accept(f);
    assert.equal(r.status, 2, r.raw.stdout);
    assert.equal(item(r.data, 'cloud').status, 'fail');
    assert.equal(item(r.data, 'cloud').code, 'CLOUD_MISMATCH');
  });

  withFilm('vs-accept-nocloud-', { cloud: false }, (f) => {
    const r = accept(f);
    assert.equal(r.status, 3, r.raw.stdout);
    assert.equal(r.data.code, 'ACCEPT_NOT_READY');
    assert.deepEqual(r.data.not_ready, [10]);
    assert.ok(!existsSync(join(f.filmDir, 'acceptance', 'accept-1.json')), '未就绪不写结论文件');
  });
});

test('SC1 还有没收取的下单 → exit 3 未就绪', () => {
  withFilm('vs-accept-pending-', {}, (f) => {
    const add = f.runVs(
      ['order', 'add', '--film', f.filmDir, '--order', 'acc-2', '--shot', 'S07', '--step', 'keyframe', '--maker-model', 'gpt-test'],
      f.env,
    );
    assert.equal(add.status, 0, add.stderr);
    const r = accept(f);
    assert.equal(r.status, 3, r.raw.stdout);
    assert.equal(r.data.code, 'ACCEPT_NOT_READY');
    assert.deepEqual(r.data.failed, []);
    assert.deepEqual(item(r.data, 'pending_orders').pending_orders, ['acc-2']);
  });
});

test('终验：关卡 3 缺失 → 不通过；在跑的代码渲染 → 未就绪；accept files 列出关卡 3 要覆盖的文件', () => {
  withFilm('vs-accept-nog3-', { signG3: false, cloud: false }, (f) => {
    const r = accept(f);
    assert.equal(r.status, 2);
    assert.equal(item(r.data, 'g3_signature').reason, 'APPROVAL_FILE_MISSING');

    const files = JSON.parse(f.runVs(['accept', 'files', '--film', f.filmDir, '--json'], f.env).stdout).files;
    assert.deepEqual(files.slice(0, 3), ['edit/master.mov', 'edit/edl.json', 'edit/delivery.mp4']);
    assert.ok(files.includes('qc/S06/v1/report.json') && files.includes('qc/S06/v2/report.json') && files.includes('qc/S07/v1/report.json'));
  });

  withFilm('vs-accept-render-', {}, (f) => {
    // 本进程 pid 一定活着：模拟 render 正在用的 Chrome 用户目录
    mkdirSync(join(f.filmDir, 'tmp', 'render', 'S07', `chrome-profile-${process.pid}-abcd1234`), { recursive: true });
    mkdirSync(join(f.filmDir, 'tmp', 'render', 'S07', 'chrome-profile-999999999-dead0000'), { recursive: true });
    const r = accept(f);
    assert.equal(r.status, 3, r.raw.stdout);
    assert.equal(item(r.data, 'running_renders').running.length, 1);
  });
});

test('预审回归：做法 A 只有关键帧 pass、没有视频验片 → 不通过；valid:false 的报告不算 pass', () => {
  withFilm('vs-accept-kfonly-', { signG3: false, cloud: false }, (f) => {
    const p = join(f.filmDir, 'qc', 'S06', 'v1', 'report.json');
    const doc = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(p, `${JSON.stringify({ ...doc, kind: 'keyframe' }, null, 2)}\n`);
    const r = accept(f);
    assert.equal(r.status, 2);
    assert.match(item(r.data, 'shot_qc').detail, /S06：没有视频验片报告/);
  });
  withFilm('vs-accept-invalid-', { signG3: false, cloud: false }, (f) => {
    const p = join(f.filmDir, 'qc', 'S07', 'v1', 'report.json');
    const doc = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(p, `${JSON.stringify({ ...doc, valid: false, invalid_reason: 'CODE_MISMATCH' }, null, 2)}\n`);
    const r = accept(f);
    assert.equal(item(r.data, 'shot_qc').status, 'fail');
    assert.match(item(r.data, 'shot_qc').detail, /验片报告无效（CODE_MISMATCH）/);
  });
});

test('预审回归：关卡 3 签后改 shots.json（删掉不合格的镜头）→ 关卡 3 范围指纹不符，不通过', () => {
  withFilm('vs-accept-scope-', { needsHuman: true, waive: false }, (f) => {
    const shotsPath = join(f.filmDir, 'shots.json');
    const shots = JSON.parse(readFileSync(shotsPath, 'utf8'));
    shots.shots = shots.shots.filter((s) => s.id !== 'S07');
    writeFileSync(shotsPath, `${JSON.stringify(shots, null, 2)}\n`);
    const r = accept(f, ['--sessions-closed', '--dry-run']);
    assert.equal(r.status, 2, r.raw.stdout);
    assert.equal(item(r.data, 'g3_signature').reason, 'SCOPE_MISMATCH');
  });
});

test('预审回归：edit/ 下非交付软链不影响终验；交付包里的软链记为第 1、8、10 项不通过且仍输出 11 项', () => {
  withFilm('vs-accept-symlink-', {}, (f) => {
    symlinkSync('master.mov', join(f.filmDir, 'edit', 'rough-preview.mov'));
    const ok = accept(f, ['--sessions-closed', '--dry-run']);
    assert.equal(ok.status, 0, ok.raw.stdout);

    symlinkSync('master.mov', join(f.filmDir, 'edit', 'delivery-alt.mp4'));
    const bad = accept(f, ['--sessions-closed', '--dry-run']);
    assert.equal(bad.status, 2, bad.raw.stdout);
    assert.equal(bad.data.items.length, 11);
    assert.match(item(bad.data, 'g3_signature').detail, /DELIVERY|软链/);
  });
});

test('预审回归：acceptance/ 是指向片子外的软链时终验拒绝写结论，不写到片子外', () => {
  withFilm('vs-accept-accdir-', {}, (f) => {
    // 片子外放一份真的云端记录：软链目录不能被当成「已归档」，结论也不能写到片子外
    const outside = join(f.filmDir, '..', 'outside-acc');
    mkdirSync(outside, { recursive: true });
    copyFileSync(join(f.filmDir, 'acceptance', 'cloud.jsonl'), join(outside, 'cloud.jsonl'));
    renameSync(join(f.filmDir, 'acceptance'), join(f.filmDir, 'acceptance-real'));
    symlinkSync(outside, join(f.filmDir, 'acceptance'));

    const dry = accept(f, ['--sessions-closed', '--dry-run']);
    assert.equal(dry.status, 2, dry.raw.stdout);
    assert.match(item(dry.data, 'cloud').detail, /acceptance.*真实目录/);

    const plan = f.runVs(['cloud', 'plan', '--film', f.filmDir, '--json'], f.env);
    assert.equal(plan.status, 3, plan.stdout + plan.stderr);
    assert.match(plan.stdout + plan.stderr, /SYMLINK_FORBIDDEN/);

    // 第 10 项判失败 → 结论是 fail，会进写结论分支；写入前必须拒绝软链目录
    const r = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /SYMLINK_FORBIDDEN/);
    assert.deepEqual(readdirSync(outside), ['cloud.jsonl']);
  });
});

test('预审回归：qc-vision 连续 2 份无效升级的 needs_human（valid:false）有签名免检 → 通过；没有免检 → 不通过', () => {
  withFilm('vs-accept-invalid-streak-', { needsHuman: 'invalid_streak' }, (f) => {
    const r = accept(f, ['--sessions-closed', '--dry-run']);
    assert.equal(r.status, 0, r.raw.stdout);
    assert.equal(item(r.data, 'shot_qc').status, 'pass');
  });
  withFilm('vs-accept-invalid-streak-nowaive-', { needsHuman: 'invalid_streak', waive: false }, (f) => {
    const r = accept(f, ['--sessions-closed', '--dry-run']);
    assert.equal(r.status, 2, r.raw.stdout);
    assert.match(item(r.data, 'shot_qc').detail, /S07.*needs_human.*vision_report/);
  });
});

test('#376 SC1/2 本机归档核对实际 md5，交付文件改动或消失时第 10 项指出文件名', () => {
  withFilm('vs-local-', { cloud: false, archive: 'local' }, (f) => {
    assert.equal(item(accept(f).data, 'cloud').status, 'not_ready');
    const run = f.runVs(['cloud', 'local', '--film', f.filmDir, '--json'], f.env);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const result = accept(f);
    assert.equal(result.data.code, 'ACCEPT_PASS', result.raw.stdout);
    assert.equal(item(result.data, 'cloud').status, 'pass');
    const path = join(f.filmDir, 'acceptance', 'local.jsonl');
    const original = readFileSync(path, 'utf8');
    const record = JSON.parse(original);
    record.files[0].md5 = '0'.repeat(32);
    appendFileSync(path, JSON.stringify(record) + '\n');
    assert.equal(item(accept(f).data, 'cloud').code, 'LOCAL_MISMATCH');
    writeFileSync(path, original);
    const file = join(f.filmDir, 'edit', 'delivery.mp4');
    for (const change of [() => appendFileSync(file, 'modified'), () => renameSync(file, file + '.old')]) {
      change();
      const check = item(accept(f).data, 'cloud');
      assert.equal(check.status, 'fail');
      assert.equal(check.code, 'LOCAL_MISMATCH');
      assert.match(check.detail, /delivery\.mp4/);
    }
  });
});

test('#376 SC3/4 默认签名不认本机记录，film.json 不能选择归档方式', () => {
  withFilm('vs-default-', { cloud: false }, (f) => {
    const path = join(f.filmDir, 'film.json');
    const film = JSON.parse(readFileSync(path, 'utf8'));
    mkdirSync(join(f.filmDir, 'acceptance'), { recursive: true });
    const files = [{ path: 'edit/delivery.mp4', md5: md5Of(join(f.filmDir, 'edit', 'delivery.mp4')) }];
    writeFileSync(join(f.filmDir, 'acceptance', 'local.jsonl'), JSON.stringify({ schema: 1, type: 'local', version: 1, files }));
    for (const doc of [film, { ...film, archive: 'local' }]) {
      writeFileSync(path, JSON.stringify(doc));
      const check = item(accept(f).data, 'cloud');
      assert.equal(check.status, 'not_ready');
      assert.match(check.detail, /云端/);
    }
    assert.equal(f.runVs(['cloud', 'local', '--film', f.filmDir], f.env).status, 3);
  });
});

test('#376 SC3 无归档字段的旧版签名仍要求云端记录', () => {
  withFilm('vs-legacy-', { cloud: false }, (f) => {
    const { approval_path, replica_path } = f.g3.signed;
    const doc = JSON.parse(readFileSync(approval_path, 'utf8'));
    delete doc.payload.archive;
    doc.payload_sha256 = sha256Json(doc.payload);
    doc.signature.value = sign(null, signingInput(doc.payload), f.signing.privPem).toString('base64');
    for (const target of [approval_path, replica_path]) writeFileSync(target, serializeApprovalDoc(doc));
    const path = 'edit/delivery.mp4';
    const files = [{ path, md5: md5Of(join(f.filmDir, path)) }];
    mkdirSync(join(f.filmDir, 'acceptance'), { recursive: true });
    writeFileSync(join(f.filmDir, 'acceptance/local.jsonl'), JSON.stringify({ schema: 1, type: 'local', version: 1, files }));
    const result = accept(f);
    assert.equal(item(result.data, 'g3_signature').status, 'pass');
    assert.deepEqual(result.data.not_ready, [10]);
    assert.match(item(result.data, 'cloud').detail, /云端/);
    assert.equal(f.runVs(['cloud', 'local', '--film', f.filmDir], f.env).status, 3);
  });
});

function recordTestPackage(f) {
  const result = f.runVs(['cloud', 'local', '--film', f.filmDir, '--json'], f.env);
  assert.equal(result.status, 0, result.stdout);
  return join(f.filmDir, 'acceptance/local.jsonl');
}

test('#376 第 1 项和本机核对独立报告，范围或母版变动不提示上传', () => {
  withFilm('vs-local-scope-', { cloud: false, archive: 'local' }, (f) => {
    recordTestPackage(f);
    const path = join(f.filmDir, 'shots.json');
    const shots = JSON.parse(readFileSync(path, 'utf8'));
    shots.shots = shots.shots.filter((s) => s.id !== 'S07');
    writeFileSync(path, JSON.stringify(shots));
    const result = accept(f);
    assert.equal(item(result.data, 'g3_signature').reason, 'SCOPE_MISMATCH');
    assert.equal(item(result.data, 'cloud').status, 'pass');
    appendFileSync(join(f.filmDir, 'edit/master.mov'), 'changed');
    assert.equal(item(accept(f).data, 'cloud').status, 'pass');
  });
});

test('#376 拒绝畸形、重复和多文件部分损坏的本机记录', () => {
  withFilm('vs-local-records-', { signG3: false, cloud: false }, (f) => {
    const preview = 'a-preview.txt';
    writeFileSync(join(f.filmDir, preview), 'preview');
    writeFileSync(join(f.filmDir, 'edit/delivery-a.mp4'), 'second');
    const files = f.runVs(['accept', 'files', '--film', f.filmDir, '--csv'], f.env).stdout.trim().split(',');
    signGate(f.signing, f.filmDir, 'g3', [preview, ...files], { archive: 'local' });
    const path = recordTestPackage(f);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const [a, b] = record.files;
    assert.equal(record.files.length, 2);
    for (const invalid of [null, { corrupt: true }, { ...record, version: '1' }, { ...record, files: [a, a, b] }]) {
      appendFileSync(path, JSON.stringify(invalid) + '\n');
      assert.equal(item(accept(f).data, 'cloud').status, 'fail');
    }
    appendFileSync(path, JSON.stringify({ ...record, files: [{ ...b, md5: '0'.repeat(32) }] }) + '\n');
    const check = item(accept(f).data, 'cloud');
    assert.equal(check.code, 'LOCAL_MISMATCH');
    assert.ok(check.detail.includes(b.path));
    appendFileSync(path, JSON.stringify(record) + '\n');
    for (const name of [preview, a.path, b.path]) appendFileSync(join(f.filmDir, name), 'changed');
    const changed = accept(f);
    assert.ok(item(changed.data, 'g3_signature').detail.includes(preview));
    const archive = item(changed.data, 'cloud');
    assert.equal(archive.code, 'LOCAL_MISMATCH');
    assert.ok(archive.detail.includes(a.path) && archive.detail.includes(b.path));
  });
});

test('g3 旧片提示补登，未答复失败，补答后原十项不变', () => {
  withFilm('vs-intent-', { legacy: true }, f => {
    const before = accept(f);
    assert.equal(before.status, 3);
    assert.deepEqual(before.data.not_ready, [11]);
    assert.match(item(before.data, 'intent').detail, /intent add/);
    recordIntent(f.filmDir, 'add', { id: 'a', quote: '保留片尾', message: 'm1' });
    const pending = accept(f);
    assert.equal(pending.status, 2);
    assert.deepEqual(pending.data.failed, [11]);
    recordIntent(f.filmDir, 'answer', { id: 'a', status: '已做', evidence: 'edit/master.mov' });
    const after = accept(f);
    assert.equal(after.status, 0);
    assert.equal(item(after.data, 'intent').status, 'pass');
    assert.deepEqual(after.data.items.slice(0, 10), before.data.items.slice(0, 10));
  });
});

test('迁入预演按定稿的原预览段核对制作段，不补造 preview 或 locks', async t => {
  const { readApprovedPreview } = await import('../scripts/lib/accept.mjs');
  const { sha256File, readFilm } = await import('../scripts/lib/film.mjs');
  const { buildLegacyV8Fixture } = await import('./fixtures/legacy-v8/build.mjs');
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  const { filmDir, boardDir } = buildLegacyV8Fixture(root);
  const approved = join(boardDir, 'approved.json');
  const file = join(boardDir, 'board/board.json');
  const board = JSON.parse(readFileSync(file));
  const preview = { folder: boardDir, approved: sha256File(approved) };
  const film = readFilm(filmDir);
  const edit = { fps: film.fps, cross: { preview } };
  const result = readApprovedPreview(filmDir, edit);
  assert.deepEqual(result.review, board.data.script.migration_preview);
  assert.equal(result.length, Math.round(film.duration_sec * film.fps));
  assert.equal(result.locks, undefined);
  assert.equal(Object.hasOwn(result.bundle.script.data, 'preview'), false);
  assert.equal(sha256File(approved), preview.approved);
  assert.throws(() => readApprovedPreview(filmDir, { ...edit, fps: 1 }), /帧率/);
  writeFileSync(file, JSON.stringify({ ...board, movie: 'changed' }));
  assert.throws(() => readApprovedPreview(filmDir, edit), /指纹/);
  board.data.segments[0].ids.reverse();
  writeFileSync(file, JSON.stringify(board));
  assert.throws(() => readApprovedPreview(filmDir, edit), /四份定稿/);
});
