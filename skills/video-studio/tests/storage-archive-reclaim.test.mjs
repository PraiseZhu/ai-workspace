// #752 SC3 & SC4：交付包与工程归档区分、逐项外传授权边界、分卷与独立回读校验、脱离工作目录的恢复索引，
// 以及验收后预览清单、多重防误删护栏（Git/软硬链/路径替换/占位/跨项目引用/在制占用/远端变更）与幂等回收验证。
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createSplitVolumeBuffers,
  createTarBuffer,
  md5Buffer,
  restoreFromRecoveryIndex,
} from '../scripts/lib/archive-verify.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { recordIntent } from '../scripts/lib/intent.mjs';
import { createTempEnv, writeSyntheticPng } from './fixtures/helpers.mjs';
import { makeAcceptReadyFilm, md5Of, signGate } from './fixtures/accept/make-film.mjs';

function seedIntent(filmDir) {
  recordIntent(filmDir, 'add', { id: 'a', quote: '保留片尾', message: 'm1' });
  recordIntent(filmDir, 'answer', { id: 'a', status: '已做', evidence: 'edit/edl.json' });
}

function makeReadbackStore(rootDir) {
  const dir = join(rootDir, 'remote-store');
  mkdirSync(dir, { recursive: true });
  const objects = {};
  return {
    dir,
    put(objectId, buf, meta = {}) {
      writeFileSync(join(dir, objectId), buf);
      objects[objectId] = {
        object_id: objectId,
        exists: true,
        readable: true,
        trashed: false,
        permissions_ok: true,
        service: 'google-drive',
        version: 'v1',
        size: buf.length,
        md5: md5Buffer(buf),
        checked_at: new Date().toISOString(),
        ...meta,
      };
      return objects[objectId];
    },
    state(extra = {}) {
      return { network_available: true, checked_at: new Date().toISOString(), objects: { ...objects }, ...extra };
    },
  };
}

async function loadSandboxLib(signing, rel) {
  return import(pathToFileURL(join(signing.sandboxRoot, 'scripts', 'lib', rel)).href);
}

test('SC3 区分交付包与工程归档：g3 签名不扩大到源图/镜头/母版，真人照片禁传，支持复用远端与不明上传先查', async () => {
  const tmp = createTempEnv('vs-sc3-plan-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: false });
    const { planArchive } = await loadSandboxLib(f.signing, 'archive-verify.mjs');

    // 添加源图、镜头、真人照片
    writeSyntheticPng(join(f.filmDir, 'characters', 'hero.png'), 32, 32, 'hero');
    mkdirSync(join(f.filmDir, 'refs', 'photos'), { recursive: true });
    mkdirSync(join(f.filmDir, 'shots', 'S01'), { recursive: true });
    writeFileSync(join(f.filmDir, 'refs', 'photos', 'person.jpg'), Buffer.from('real-photo'));
    writeFileSync(join(f.filmDir, 'shots', 'S01', 'take1.mp4'), Buffer.from('shot-video-bytes'));

    // 1. 交付包规划：delivery.mp4 合法、若远端已有同摘要合规对象则复用，状态不明上传则先查不盲传
    const delivAbs = join(f.filmDir, 'edit', 'delivery.mp4');
    const delivSha = sha256File(delivAbs);
    const delivMd5 = md5Of(delivAbs);
    const delivSize = readFileSync(delivAbs).length;

    const reusePlan = planArchive(f.filmDir, {
      kind: 'delivery',
      env: f.env,
      existingRemoteObjects: [
        {
          object_id: 'drv-existing-1',
          sha256: delivSha,
          md5: delivMd5,
          size: delivSize,
          target_folder: 'VideoStudio/片子/synth-film/交付/',
          permissions_ok: true,
          trashed: false,
        },
      ],
    });
    assert.equal(reusePlan.archive_kind, 'delivery');
    assert.equal(reusePlan.eligible.length, 1);
    assert.equal(reusePlan.eligible[0].action, 'reuse_existing');
    assert.equal(reusePlan.eligible[0].reused_remote.object_id, 'drv-existing-1');

    const unknownPlan = planArchive(f.filmDir, {
      kind: 'delivery',
      env: f.env,
      unknownUploads: [{ path: 'edit/delivery.mp4', status: 'unknown', attempt_id: 'u-1' }],
    });
    assert.equal(unknownPlan.eligible[0].action, 'query_existing_first');
    assert.equal(unknownPlan.query_first_count, 1);

    // 2. 工程素材规划：尽管 g3 已签，但母版、源图、镜头、剪辑工程均无单独 google-drive 外传签名 → 全部保留本地并报缺口
    const projPlan = planArchive(f.filmDir, { kind: 'project', env: f.env });
    assert.equal(projPlan.archive_kind, 'project');
    assert.equal(projPlan.eligible.length, 0, '未单签工程素材时不得借 g3 打包上云');
    const byPath = new Map(projPlan.retained_local.map((r) => [r.path, r]));
    assert.equal(byPath.get('refs/photos/person.jpg')?.reason_code, 'PHOTOS_FORBIDDEN');
    assert.equal(byPath.get('edit/master.mov')?.reason_code, 'EGRESS_DENIED');
    assert.ok(byPath.has('characters/hero.png'));
    assert.ok(byPath.has('shots/S01/take1.mp4'));

    // 2b. 即使有人在 film.json 把 edit/master.mov 配成 requires_gate: g3 并重签 g3，交片签名仍不得扩大到母版/工程素材
    const filmDoc = JSON.parse(readFileSync(join(f.filmDir, 'film.json'), 'utf8'));
    filmDoc.egress_allowlist.push({ pattern: 'edit/master.mov', services: ['google-drive'], requires_gate: 'g3' });
    writeFileSync(join(f.filmDir, 'film.json'), `${JSON.stringify(filmDoc, null, 2)}\n`);
    const covFiles = JSON.parse(f.runVs(['accept', 'files', '--film', f.filmDir, '--json'], f.env).stdout).files;
    signGate(f.signing, f.filmDir, 'g3', covFiles, { words: '测试交片签名不扩大到母版' });
    const projPlan2 = planArchive(f.filmDir, { kind: 'project', env: f.env });
    const byPath2 = new Map(projPlan2.retained_local.map((r) => [r.path, r]));
    assert.equal(byPath2.get('edit/master.mov')?.reason_code, 'PROJECT_ARCHIVE_NOT_AUTHORIZED');
  } finally {
    tmp.cleanup();
  }
});

test('SC3 分卷与单文件独立回读校验、不安全分卷拦截、断网/缺卷/回读不符/未终验保护，以及脱离工作目录恢复', async () => {
  const tmp = createTempEnv('vs-sc3-verify-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: true });
    seedIntent(f.filmDir);
    const { verifyArchiveManifest } = await loadSandboxLib(f.signing, 'archive-verify.mjs');

    // 先跑一次真正终验，确保 acceptance/accept-1.json 通过并产出统一 archive_verification
    const acc = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc.status, 0, acc.stdout + acc.stderr);
    const accJson = JSON.parse(acc.stdout);
    assert.equal(accJson.archive_verification.delivery_verified, true);
    assert.equal(accJson.archive_verification.archive_mode, 'cloud');

    // 为工程素材补签单独的 egress 授权（验证授权后可通过分卷校验，不借 g3）
    const shotPath = 'shots/S01/v1/raw.bin';
    const shotAbs = join(f.filmDir, shotPath);
    const shotBytes = Buffer.from('S01-raw-master-bytes-0123456789abcdef'.repeat(40));
    mkdirSync(join(f.filmDir, 'shots', 'S01', 'v1'), { recursive: true });
    writeFileSync(shotAbs, shotBytes);

    const filmDoc = JSON.parse(readFileSync(join(f.filmDir, 'film.json'), 'utf8'));
    filmDoc.egress_allowlist.push({ pattern: 'shots/S01/v1/raw.bin', services: ['google-drive'], requires_gate: 'egress' });
    writeFileSync(join(f.filmDir, 'film.json'), `${JSON.stringify(filmDoc, null, 2)}\n`);

    signGate(f.signing, f.filmDir, 'egress', [shotPath], { words: '授权工程素材上云' });
    const covFiles = JSON.parse(f.runVs(['accept', 'files', '--film', f.filmDir, '--json'], f.env).stdout).files;
    signGate(f.signing, f.filmDir, 'g3', covFiles, { words: '重签终验' });
    const acc2 = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc2.status, 0, acc2.stdout + acc2.stderr);

    // 构造 2 卷拆分 TAR 分卷（覆盖工程素材） + 单文件交付包
    const store = makeReadbackStore(tmp.root);
    const delivBytes = readFileSync(join(f.filmDir, 'edit', 'delivery.mp4'));
    store.put('drv-deliv-1', delivBytes, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });

    const split = createSplitVolumeBuffers([{ path: shotPath, content: shotBytes }], { partSizeBytes: 1024 });
    assert.ok(split.parts.length >= 2, '应拆出至少 2 卷');
    const volumeMeta = split.parts.map((p) => {
      const oid = `drv-vol1-part${p.part_index}`;
      store.put(oid, p.buffer, { target_folder: 'VideoStudio/片子/synth-film/工程/', version: 'v1' });
      return {
        volume_id: 'vol-01',
        part_index: p.part_index,
        part_total: p.part_total,
        object_id: oid,
        target_folder: 'VideoStudio/片子/synth-film/工程/',
        version: 'v1',
        size: p.size,
        sha256: p.sha256,
        md5: p.md5,
        members: [{ path: shotPath, size: shotBytes.length, sha256: sha256File(shotAbs), md5: md5Buffer(shotBytes) }],
      };
    });

    const manifest = {
      schema: 1,
      manifest_id: 'arc-sc3-ok',
      codename: 'synth-film',
      project_version: 'g3-v2',
      archive_kind: 'project',
      target_folder: 'VideoStudio/片子/synth-film/工程/',
      volumes: volumeMeta,
      entries: [
        {
          path: 'edit/delivery.mp4',
          category: 'delivery',
          size: delivBytes.length,
          sha256: sha256File(join(f.filmDir, 'edit', 'delivery.mp4')),
          md5: md5Buffer(delivBytes),
          packaging: 'single_file',
          remote: { object_id: 'drv-deliv-1', target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' },
        },
        {
          path: shotPath,
          category: 'shot',
          size: shotBytes.length,
          sha256: sha256File(shotAbs),
          md5: md5Buffer(shotBytes),
          packaging: 'volume_member',
          remote: { volume_id: 'vol-01', target_folder: 'VideoStudio/片子/synth-film/工程/', version: 'v1' },
        },
      ],
    };

    // 正常校验通过并写出脱离工作目录的恢复索引（同时走真实 CLI 验证）
    const manifestPath = join(tmp.root, 'manifest.json');
    const remoteStatePath = join(tmp.root, 'remote-state.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(remoteStatePath, `${JSON.stringify(store.state(), null, 2)}\n`);

    const cliVerify = f.runVs(
      ['storage', 'archive-verify', '--film', f.filmDir, '--manifest', manifestPath, '--readback-dir', store.dir, '--remote-state', remoteStatePath, '--json'],
      f.env,
    );
    assert.equal(cliVerify.status, 0, cliVerify.stdout + cliVerify.stderr);
    const okRes = JSON.parse(cliVerify.stdout);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.restore_verified, true);
    assert.ok(okRes.detached_index_path && !okRes.detached_index_path.startsWith(f.filmDir), '恢复索引必须落在工作目录外');

    assert.match(okRes.recovery_index.film_revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(okRes.recovery_index.entries.map(e => [e.path,e.sha256]),
      manifest.entries.map(e => [e.path,e.sha256]));
    for (const changed of [
      {...manifest, entries:[]},
      {...manifest, film_revision:'0'.repeat(64)},
      {...manifest, entries:manifest.entries.map(e => ({...e,sha256:'0'.repeat(64)}))},
    ]) {
      const rejected = verifyArchiveManifest(f.filmDir, {
        manifest:changed, readbackDir:store.dir, remoteState:store.state(), env:f.env,
      });
      assert.equal(rejected.restore_verified,false);
      assert.equal(rejected.detached_index_path,null);
      assert.deepEqual(readFileSync(shotAbs),shotBytes);
    }

    const incomplete = structuredClone(manifest);
    for (const part of incomplete.volumes) delete part.members;
    const missingMembers = verifyArchiveManifest(f.filmDir, {
      manifest: incomplete, readbackDir: store.dir, remoteState: store.state(), env: f.env,
    });
    assert.equal(missingMembers.code, 'MISSING_VOLUME_MEMBERS');
    assert.equal(missingMembers.detached_index_path, null);

    // 失败场景 1：断网
    const offline = verifyArchiveManifest(f.filmDir, {
      manifest,
      readbackDir: store.dir,
      remoteState: store.state(),
      networkAvailable: false,
      writeIndex: false,
      env: f.env,
    });
    assert.equal(offline.ok, false);
    assert.ok(offline.failures.some((x) => x.code === 'NETWORK_UNAVAILABLE'));

    // 失败场景 2：缺卷（去掉第 2 卷）
    const missingPart = verifyArchiveManifest(f.filmDir, {
      manifest: { ...manifest, volumes: volumeMeta.slice(0, 1) },
      readbackDir: store.dir,
      remoteState: store.state(),
      writeIndex: false,
      env: f.env,
    });
    assert.equal(missingPart.ok, false);
    assert.ok(missingPart.failures.some((x) => x.code === 'VOLUME_INCOMPLETE'));

    // 失败场景 3：回读篡改 1 字节
    const tamperedStoreDir = join(tmp.root, 'tampered-store');
    mkdirSync(tamperedStoreDir, { recursive: true });
    const badDeliv = Buffer.from(delivBytes);
    badDeliv[0] ^= 0xff;
    writeFileSync(join(tamperedStoreDir, 'drv-deliv-1'), badDeliv);
    for (const p of split.parts) writeFileSync(join(tamperedStoreDir, `drv-vol1-part${p.part_index}`), p.buffer);
    const tampered = verifyArchiveManifest(f.filmDir, {
      manifest,
      readbackDir: tamperedStoreDir,
      remoteState: store.state(),
      writeIndex: false,
      env: f.env,
    });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.failures.some((x) => x.code === 'DIGEST_MISMATCH'));

    // 失败场景 4：远端在回收站
    const trashedState = store.state();
    trashedState.objects['drv-deliv-1'] = { ...trashedState.objects['drv-deliv-1'], trashed: true };
    const trashed = verifyArchiveManifest(f.filmDir, {
      manifest,
      readbackDir: store.dir,
      remoteState: trashedState,
      writeIndex: false,
      env: f.env,
    });
    assert.equal(trashed.ok, false);
    assert.ok(trashed.failures.some((x) => x.code === 'REMOTE_TRASHED'));

    // 失败场景 5：恶意分卷含软链条目
    const evilTar = createTarBuffer([{ path: shotPath, content: Buffer.alloc(0), typeFlag: '2' }]);
    const evilStore = makeReadbackStore(join(tmp.root, 'evil'));
    evilStore.put('drv-deliv-1', delivBytes, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });
    evilStore.put('drv-evil-vol', evilTar, { target_folder: 'VideoStudio/片子/synth-film/工程/', version: 'v1' });
    const evilRes = verifyArchiveManifest(f.filmDir, {
      manifest: {
        ...manifest,
        volumes: [
          {
            volume_id: 'vol-01',
            part_index: 1,
            part_total: 1,
            object_id: 'drv-evil-vol',
            target_folder: 'VideoStudio/片子/synth-film/工程/',
            version: 'v1',
            size: evilTar.length,
            sha256: sha256File(join(evilStore.dir, 'drv-evil-vol')),
            md5: md5Buffer(evilTar),
            members: [{ path: shotPath, size: shotBytes.length, sha256: sha256File(shotAbs), md5: md5Buffer(shotBytes) }],
          },
        ],
      },
      readbackDir: evilStore.dir,
      remoteState: evilStore.state(),
      writeIndex: false,
      env: f.env,
    });
    assert.equal(evilRes.ok, false);
    assert.ok(evilRes.failures.some((x) => x.code === 'UNSAFE_ARCHIVE_ENTRY'));

    // 失败场景 6：未通过终验（未产生 accept-pass 记录的片子）保留本地副本
    const unaccepted = makeAcceptReadyFilm(join(tmp.root, 'unacc'), tmp.env, { cloud: true });
    const { verifyArchiveManifest: verifyUnacc } = await loadSandboxLib(unaccepted.signing, 'archive-verify.mjs');
    const unaccRes = verifyUnacc(unaccepted.filmDir, {
      manifest: {
        schema: 1,
        manifest_id: 'arc-unacc',
        codename: 'synth-film',
        project_version: 'g3-v1',
        archive_kind: 'delivery',
        target_folder: 'VideoStudio/片子/synth-film/交付/',
        entries: [manifest.entries[0]],
      },
      readbackDir: store.dir,
      remoteState: store.state(),
      writeIndex: false,
      env: unaccepted.env,
    });
    assert.equal(unaccRes.ok, false);
    assert.ok(unaccRes.failures.some((x) => x.code === 'ACCEPT_NOT_PASSED'));

    // 删除原工作目录中的素材后，仅凭脱离工作目录的恢复索引即可完整恢复并核对
    rmSync(shotAbs);
    const restoreDir = join(tmp.root, 'restored-clean');
    const restored = restoreFromRecoveryIndex({
      indexPath: okRes.detached_index_path,
      targetDir: restoreDir,
      readbackDir: store.dir,
      remoteState: store.state(),
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.restored_count, 2);
    assert.equal(restored.remote_unchanged, true);
    assert.ok(readFileSync(join(restoreDir, shotPath)).equals(shotBytes));
    assert.ok(readFileSync(join(restoreDir, 'edit', 'delivery.mp4')).equals(delivBytes));
  } finally {
    tmp.cleanup();
  }
});

test('SC4 回收预览、受保护项跳过、删前复核路径替换/远端变更、中断重试与第二次回收为零', async () => {
  const tmp = createTempEnv('vs-sc4-reclaim-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: true });
    seedIntent(f.filmDir);
    const { verifyArchiveManifest } = await loadSandboxLib(f.signing, 'archive-verify.mjs');
    const { previewReclaim, executeReclaim } = await loadSandboxLib(f.signing, 'storage-reclaim.mjs');

    // 把片子目录初始化为 git 仓，并把一个文件设为受跟踪
    execFileSync('git', ['init', '-q'], { cwd: f.filmDir });
    const trackedRel = 'shots/S01/tracked-keep.mp4';
    const trackedAbs = join(f.filmDir, trackedRel);
    mkdirSync(join(f.filmDir, 'shots', 'S01'), { recursive: true });
    writeFileSync(trackedAbs, Buffer.from('git-tracked-must-keep'));
    execFileSync('git', ['add', trackedRel], { cwd: f.filmDir });

    // 额外构造：2 个已验证可回收交付文件 + 1 个将被删前替换的交付文件 + 跨项目引用文件 + 软链 + 硬链 + 占位 + 未知文件
    const d1 = join(f.filmDir, 'edit', 'delivery.mp4');
    const d2 = join(f.filmDir, 'edit', 'delivery-extra.mp4');
    const d3Swap = join(f.filmDir, 'edit', 'delivery-swap.mp4');
    const d4Cross = join(f.filmDir, 'edit', 'delivery-cross.mp4');
    writeFileSync(d2, Buffer.from('delivery-extra-payload-1111111111'));
    writeFileSync(d3Swap, Buffer.from('delivery-swap-payload-2222222222'));
    writeFileSync(d4Cross, Buffer.from('delivery-cross-payload-3333333333'));

    // 软链、硬链、占位、未知文件
    const outsideTarget = join(tmp.root, 'outside-secret.bin');
    writeFileSync(outsideTarget, Buffer.from('outside-untouched'));
    symlinkSync(outsideTarget, join(f.filmDir, 'shots', 'S01', 'sym.mp4'));
    linkSync(outsideTarget, join(f.filmDir, 'shots', 'S01', 'hard.mp4'));
    writeFileSync(join(f.filmDir, 'shots', 'S01', '.cloud-item.icloud'), Buffer.from('stub'));
    writeFileSync(join(f.filmDir, 'unknown-notes.txt'), Buffer.from('do-not-delete'));

    // 另一个项目引用了 d4Cross 的 sha256
    const otherFilm = join(tmp.root, 'other-film');
    mkdirSync(otherFilm, { recursive: true });
    writeFileSync(join(otherFilm, 'shots.json'), JSON.stringify({ shots: [{ id: 'X1', ref_sha: sha256File(d4Cross) }] }));

    // 补齐云端记录 + 重签 g3 + 终验 pass
    const store = makeReadbackStore(tmp.root);
    const delivPaths = ['edit/delivery.mp4', 'edit/delivery-extra.mp4', 'edit/delivery-swap.mp4', 'edit/delivery-cross.mp4'];
    const covFiles = JSON.parse(f.runVs(['accept', 'files', '--film', f.filmDir, '--json'], f.env).stdout).files;
    signGate(f.signing, f.filmDir, 'g3', covFiles, { words: '终验通过' });

    const manifestEntries = [];
    for (let i = 0; i < delivPaths.length; i += 1) {
      const rel = delivPaths[i];
      const abs = join(f.filmDir, rel);
      const buf = readFileSync(abs);
      const oid = `drv-d${i + 1}`;
      store.put(oid, buf, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });
      const rec = f.runVs(['cloud', 'record', '--film', f.filmDir, '--file', rel, '--drive-id', oid, '--md5', md5Buffer(buf), '--size', String(buf.length), '--json'], f.env);
      assert.equal(rec.status, 0, rec.stdout + rec.stderr);
      manifestEntries.push({
        path: rel,
        category: 'delivery',
        size: buf.length,
        sha256: sha256File(abs),
        md5: md5Buffer(buf),
        packaging: 'single_file',
        remote: { object_id: oid, target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' },
      });
    }

    const acc = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc.status, 0, acc.stdout + acc.stderr);

    const verified = verifyArchiveManifest(f.filmDir, {
      manifest: {
        schema: 1,
        manifest_id: 'arc-sc4-01',
        codename: 'synth-film',
        project_version: 'g3-v2',
        archive_kind: 'delivery',
        target_folder: 'VideoStudio/片子/synth-film/交付/',
        entries: manifestEntries,
      },
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    });
    assert.equal(verified.ok, true, JSON.stringify(verified.failures));

    // 同步盘根目录被拒
    assert.throws(
      () => previewReclaim(f.filmDir, { indexPath: verified.detached_index_path, remoteState: store.state(), rootKind: 'sync', env: f.env }),
      (err) => err.ruleCode === 'UNSAFE_RECLAIM_ROOT',
    );

    // 预览清单：只读不删，列出 d1, d2, d3Swap（d4Cross 因跨项目引用被跳过，其余 Git/软硬链/占位/未知全跳过）
    const preview = previewReclaim(f.filmDir, {
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      otherFilmDirs: [otherFilm],
      env: f.env,
    });
    assert.equal(preview.ok, true);
    assert.deepEqual(
      preview.candidates.map((c) => c.path).sort(),
      ['edit/delivery-extra.mp4', 'edit/delivery-swap.mp4', 'edit/delivery.mp4'],
    );
    const skipCodes = new Map(preview.skipped.map((s) => [s.path, s.code]));
    assert.equal(skipCodes.get(trackedRel), 'GIT_TRACKED');
    assert.equal(skipCodes.get('shots/S01/sym.mp4'), 'SYMLINK_FORBIDDEN');
    assert.equal(skipCodes.get('shots/S01/hard.mp4'), 'HARDLINK_FORBIDDEN');
    assert.equal(skipCodes.get('shots/S01/.cloud-item.icloud'), 'PLACEHOLDER_FILE');
    assert.equal(skipCodes.get('unknown-notes.txt'), 'UNKNOWN_FILE');
    assert.equal(skipCodes.get('edit/delivery-cross.mp4'), 'CROSS_PROJECT_REFERENCED');
    assert.equal(existsSync(d1), true, '预览阶段不得删除任何文件');

    // 未批准回收直接拒绝
    assert.throws(
      () => executeReclaim(f.filmDir, { plan: preview, indexPath: verified.detached_index_path, remoteState: store.state(), approveReclaim: false, env: f.env }),
      (err) => err.ruleCode === 'RECLAIM_NOT_APPROVED',
    );

    // 在执行前把 d3Swap 替换为指向外部文件的软链（模拟竞态/路径替换）
    rmSync(d3Swap);
    symlinkSync(outsideTarget, d3Swap);

    // 模拟同卷并发写入导致实测磁盘余量不增反降（验证逻辑长度与同卷实测差值分开报告）
    let probeCalls = 0;
    const deltaProbe = () => {
      probeCalls += 1;
      return {
        volume_id: 'vol-sc4',
        pool_id: 'pool-sc4',
        dev: preview.root_dev,
        volume_free_bytes: probeCalls === 1 ? 200_000_000_000 : 199_999_000_000,
        pool_free_bytes: probeCalls === 1 ? 200_000_000_000 : 199_999_000_000,
      };
    };

    // 第 1 次执行：故意在删完第 1 个后中断（stopAfterCount: 1）
    const run1 = executeReclaim(f.filmDir, {
      plan: preview,
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      otherFilmDirs: [otherFilm],
      approveReclaim: true,
      stopAfterCount: 1,
      probeFn: deltaProbe,
      env: f.env,
    });
    assert.equal(run1.interrupted, true);
    assert.equal(run1.reclaimed_count, 1);
    assert.ok(run1.logical_bytes_reclaimed > 0);
    assert.equal(run1.volume_free_delta_bytes, -1_000_000, '逻辑长度与实测同卷可用量差值须分开报告');

    // 中断后重跑：完成剩余合法候选（d2），跳过被软链替换的 d3Swap
    const run2 = executeReclaim(f.filmDir, {
      plan: preview,
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      otherFilmDirs: [otherFilm],
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.interrupted, false);
    assert.equal(run2.reclaimed_count, 1);
    assert.equal(run2.already_reclaimed_count, 1);
    assert.ok(run2.skipped.some((s) => s.path === 'edit/delivery-swap.mp4' && s.code === 'SYMLINK_FORBIDDEN'));

    // 再次重试（第三次）：幂等，回收数量必须为 0
    const run3 = executeReclaim(f.filmDir, {
      plan: preview,
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      otherFilmDirs: [otherFilm],
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(run3.ok, true);
    assert.equal(run3.reclaimed_count, 0, '重试回收必须幂等，第二次完整运行回收为零');
    assert.equal(run3.logical_bytes_reclaimed, 0);
    assert.equal(run3.already_reclaimed_count, 2);

    // 确认外部文件、受跟踪文件、跨项目引用文件、未知文件、film.json 与远端对象均未被改动
    assert.equal(readFileSync(outsideTarget, 'utf8'), 'outside-untouched');
    assert.equal(existsSync(trackedAbs), true);
    assert.equal(existsSync(d4Cross), true);
    assert.equal(existsSync(join(f.filmDir, 'unknown-notes.txt')), true);
    assert.equal(existsSync(join(f.filmDir, 'film.json')), true);
    assert.equal(existsSync(join(store.dir, 'drv-d1')), true);
    assert.equal(existsSync(join(store.dir, 'drv-d2')), true);
  } finally {
    tmp.cleanup();
  }
});

test('SC4 删前远端版本变化或进入回收站、以及 archive=local 只留本机均保护本地副本不被删除', async () => {
  const tmp = createTempEnv('vs-sc4-remote-local-');
  try {
    // 1. 只留本机（archive: local）禁止回收
    const localFilm = makeAcceptReadyFilm(join(tmp.root, 'loc'), tmp.env, { cloud: false, archive: 'local' });
    seedIntent(localFilm.filmDir);
    const { previewReclaim: previewLocal } = await loadSandboxLib(localFilm.signing, 'storage-reclaim.mjs');
    const locRec = localFilm.runVs(['cloud', 'local', '--film', localFilm.filmDir, '--json'], localFilm.env);
    assert.equal(locRec.status, 0, locRec.stdout + locRec.stderr);
    const locAcc = localFilm.runVs(['accept', '--film', localFilm.filmDir, '--sessions-closed', '--json'], localFilm.env);
    assert.equal(locAcc.status, 0, locAcc.stdout + locAcc.stderr);
    assert.equal(JSON.parse(locAcc.stdout).archive_verification.archive_mode, 'local');
    assert.throws(
      () =>
        previewLocal(localFilm.filmDir, {
          index: { schema: 1, manifest_id: 'fake', codename: 'synth-film', restore_verified: true, entries: [] },
          env: localFilm.env,
        }),
      (err) => err.ruleCode === 'LOCAL_ONLY_ARCHIVE',
    );

    // 2. 预览通过后、执行前远端版本变更 → 删前复核跳过该文件，保留本地副本
    const f = makeAcceptReadyFilm(join(tmp.root, 'rem'), tmp.env, { cloud: true });
    seedIntent(f.filmDir);
    const { verifyArchiveManifest } = await loadSandboxLib(f.signing, 'archive-verify.mjs');
    const { previewReclaim, executeReclaim } = await loadSandboxLib(f.signing, 'storage-reclaim.mjs');
    const acc = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc.status, 0, acc.stdout + acc.stderr);

    const store = makeReadbackStore(join(tmp.root, 'rem-store'));
    const delivAbs = join(f.filmDir, 'edit', 'delivery.mp4');
    const delivBuf = readFileSync(delivAbs);
    store.put('drv-live-1', delivBuf, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });

    const options = {
      manifest: {
        schema: 1,
        manifest_id: 'arc-live-1',
        codename: 'synth-film',
        project_version: 'g3-v1',
        archive_kind: 'delivery',
        target_folder: 'VideoStudio/片子/synth-film/交付/',
        entries: [
          {
            path: 'edit/delivery.mp4',
            category: 'delivery',
            size: delivBuf.length,
            sha256: sha256File(delivAbs),
            md5: md5Buffer(delivBuf),
            packaging: 'single_file',
            remote: { object_id: 'drv-live-1', target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' },
          },
        ],
      },
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    };
    const stale = verifyArchiveManifest(f.filmDir, {
      ...options, manifest: { ...options.manifest, project_version: 'g3-v999' },
    });
    assert.equal(stale.code, 'PROJECT_VERSION_MISMATCH');
    assert.equal(stale.detached_index_path, null);
    const moved = structuredClone(options);
    moved.manifest.target_folder = 'other/';
    moved.manifest.entries[0].remote.target_folder = 'other/';
    moved.remoteState.objects['drv-live-1'].target_folder = 'other/';
    assert.equal(verifyArchiveManifest(f.filmDir, moved).code, 'REMOTE_TARGET_MISMATCH');
    const alias = store.state();
    alias.objects['drv-live-1'] = { ...alias.objects['drv-live-1'], local_file: delivAbs };
    const self = verifyArchiveManifest(f.filmDir, { ...options, remoteState: alias });
    assert.equal(self.ok, false, '原件不能充当独立回读');
    assert.equal(self.detached_index_path, null);
    const verified = verifyArchiveManifest(f.filmDir, options);
    assert.equal(verified.ok, true);

    assert.throws(() => restoreFromRecoveryIndex({
      indexPath: verified.detached_index_path, targetDir: join(tmp.root, 'restore-from-original'),
      readbackDir: f.filmDir, remoteState: alias,
    }), { ruleCode: 'UNSAFE_READBACK' });

    const inputs = { indexPath: verified.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env };
    const forged = { ...verified.recovery_index, manifest_id: 'manual' };
    assert.throws(() => previewReclaim(f.filmDir, { ...inputs, index: forged }), { ruleCode: 'RECOVERY_INDEX_UNBOUND' });
    const original = readFileSync(inputs.indexPath);
    writeFileSync(inputs.indexPath, JSON.stringify(forged));
    assert.throws(() => previewReclaim(f.filmDir, inputs), { ruleCode: 'RECOVERY_INDEX_UNBOUND' });
    writeFileSync(inputs.indexPath, original);
    assert.throws(() => verifyArchiveManifest(f.filmDir, {
      ...options, manifest: { ...options.manifest, manifest_id: '../outside' },
    }), { ruleCode: 'UNSAFE_MANIFEST_ID' });

    const plan = previewReclaim(f.filmDir, {
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    });
    assert.equal(plan.candidate_count, 1);

    assert.throws(() => executeReclaim(f.filmDir, {
      ...inputs, plan: { ...plan, candidates: [] }, approveReclaim: true,
    }), { ruleCode: 'PLAN_MISMATCH' });
    const execute = () => executeReclaim(f.filmDir, {
      plan, indexPath: verified.detached_index_path, readbackDir: store.dir,
      remoteState: store.state(), approveReclaim: true, env: f.env,
    });
    writeFileSync(join(store.dir, 'drv-live-1'), Buffer.alloc(delivBuf.length, 42));
    assert.equal(execute().reclaimed_count, 0, '快照不变但回读内容漂移时保留原件');
    assert.equal(existsSync(delivAbs), true);
    writeFileSync(join(store.dir, 'drv-live-1'), delivBuf);

    // 预览后新增的嵌套仓库也要保护，进程意外退出遗留的锁应能安全接管。
    const editDir = join(f.filmDir, 'edit');
    execFileSync('git', ['init', '-q', editDir]);
    execFileSync('git', ['-C', editDir, 'add', 'delivery.mp4']);
    const { resolveStateDir } = await loadSandboxLib(f.signing, 'paths.mjs');
    const hash = createHash('sha256').update(realpathSync(f.filmDir)).digest('hex').slice(0, 24);
    const lock = join(resolveStateDir({ env: f.env }), 'reclaim-locks', 'lock-' + hash);
    mkdirSync(lock, { recursive: true });
    const owner = join(lock, 'owner.json');
    writeFileSync(owner, JSON.stringify({ pid: process.pid }));
    assert.throws(execute, { ruleCode: 'IN_USE_OR_RACE' });
    const deadPid = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
    writeFileSync(owner, JSON.stringify({ pid: deadPid }));
    const nested = execute();
    assert.equal(nested.reclaimed_count, 0);
    assert.equal(nested.skipped[0].code, 'GIT_TRACKED');
    assert.equal(existsSync(delivAbs), true);
    rmSync(join(editDir, '.git'), { recursive: true });

    // 执行前远端进入回收站（P2-6 实测覆盖 previewReclaim 与 executeReclaim）
    const trashedState = store.state();
    trashedState.objects['drv-live-1'] = { ...trashedState.objects['drv-live-1'], trashed: true };
    const trashedPreview = previewReclaim(f.filmDir, {
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: trashedState,
      env: f.env,
    });
    assert.equal(trashedPreview.candidate_count, 0);
    assert.ok(trashedPreview.skipped.some((s) => s.path === 'edit/delivery.mp4' && s.code === 'REMOTE_TRASHED'));

    const trashedExec = executeReclaim(f.filmDir, {
      plan,
      indexPath: verified.detached_index_path,
      readbackDir: store.dir,
      remoteState: trashedState,
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(trashedExec.reclaimed_count, 0);
    assert.equal(trashedExec.skipped[0].code, 'REMOTE_TRASHED');
    assert.equal(existsSync(delivAbs), true, '远端进入回收站时必须保留本地副本');

    // 执行前远端版本漂移为 v2
    const driftedState = store.state();
    driftedState.objects['drv-live-1'] = { ...driftedState.objects['drv-live-1'], version: 'v2' };
    const execRes = executeReclaim(f.filmDir, {
      plan,
      indexPath: verified.detached_index_path,
      remoteState: driftedState,
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(execRes.reclaimed_count, 0);
    assert.equal(execRes.skipped[0].code, 'REMOTE_VERSION_MISMATCH');
    assert.equal(existsSync(delivAbs), true, '远端版本漂移时必须保留本地副本');
  } finally {
    tmp.cleanup();
  }
});

test('SC3/SC4/SC5 回归：分卷夹带禁传、非专项关卡绕过、缺失远端字段默认拒收、篡改索引、同步根/未知 rootKind、回读竞态预留、跨项目失联/自动扫描、恢复软链与恢复空间预检', async () => {
  const tmp = createTempEnv('vs-sc345-regressions-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: true });
    seedIntent(f.filmDir);
    const { planArchive, verifyArchiveManifest } = await loadSandboxLib(f.signing, 'archive-verify.mjs');
    const { assertSafeFilmRoot, previewReclaim, executeReclaim } = await loadSandboxLib(f.signing, 'storage-reclaim.mjs');
    const { acquireStorageReservation, releaseStorageReservation } = await loadSandboxLib(f.signing, 'storage-preflight.mjs');

    const acc = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc.status, 0, acc.stdout + acc.stderr);

    const delivRel = 'edit/delivery.mp4';
    const delivAbs = join(f.filmDir, delivRel);
    const delivBuf = readFileSync(delivAbs);
    const delivSha = sha256File(delivAbs);
    const delivMd5 = md5Of(delivAbs);
    const store = makeReadbackStore(tmp.root);

    // 1. P1-2 / Codex P2-6：分卷声明夹带 refs/photos/person.jpg 且不在 entries 中 → 拒绝，不写恢复索引
    const photoBuf = Buffer.from('real-person-photo-bytes');
    const smuggleVolBuilt = createSplitVolumeBuffers(
      [
        { path: delivRel, content: delivBuf },
        { path: 'refs/photos/person.jpg', content: photoBuf },
      ],
      { partSizeBytes: 1024 },
    );
    const smuggleMembers = [
      { path: delivRel, size: delivBuf.length, sha256: delivSha, md5: delivMd5 },
      { path: 'refs/photos/person.jpg', size: photoBuf.length, sha256: createHash('sha256').update(photoBuf).digest('hex'), md5: md5Buffer(photoBuf) },
    ];
    const smuggleVols = smuggleVolBuilt.parts.map((p) => {
      const oid = `drv-smuggle-${p.part_index}`;
      store.put(oid, p.buffer, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });
      return {
        volume_id: 'vol-smuggle',
        part_index: p.part_index,
        part_total: p.part_total,
        object_id: oid,
        target_folder: 'VideoStudio/片子/synth-film/交付/',
        version: 'v1',
        size: p.size,
        sha256: p.sha256,
        md5: p.md5,
        members: smuggleMembers,
      };
    });
    const smuggleRes = verifyArchiveManifest(f.filmDir, {
      manifest: {
        schema: 1,
        manifest_id: 'arc-smuggle-1',
        codename: 'synth-film',
        project_version: 'g3-v1',
        archive_kind: 'delivery',
        target_folder: 'VideoStudio/片子/synth-film/交付/',
        volumes: smuggleVols,
        entries: [
          { path: delivRel, category: 'delivery', size: delivBuf.length, sha256: delivSha, md5: delivMd5, packaging: 'volume_member', remote: { volume_id: 'vol-smuggle', target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' } },
        ],
      },
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    });
    assert.equal(smuggleRes.ok, false);
    assert.equal(smuggleRes.detached_index_path, null);
    assert.ok(smuggleRes.failures.some((x) => x.code === 'PHOTOS_FORBIDDEN' || x.code === 'UNDECLARED_VOLUME_MEMBER'));

    // 2. P1-3：工程素材挂非专项关卡（如 requires_gate: g2）即使该关卡已签也不得放行
    mkdirSync(join(f.filmDir, 'shots', 'S01', 'v1'), { recursive: true });
    const shotRel = 'shots/S01/v1/frame.png';
    writeSyntheticPng(join(f.filmDir, shotRel), 32, 32, 'g2-shot');
    const filmDoc = JSON.parse(readFileSync(join(f.filmDir, 'film.json'), 'utf8'));
    filmDoc.egress_allowlist.push({ pattern: shotRel, services: ['google-drive'], requires_gate: 'g2' });
    writeFileSync(join(f.filmDir, 'film.json'), `${JSON.stringify(filmDoc, null, 2)}\n`);
    signGate(f.signing, f.filmDir, 'g2', [shotRel], { words: '测试非专项关卡 g2' });
    const covFiles = JSON.parse(f.runVs(['accept', 'files', '--film', f.filmDir, '--json'], f.env).stdout).files;
    signGate(f.signing, f.filmDir, 'g3', covFiles, { words: '重签 g3' });
    const projPlan = planArchive(f.filmDir, { kind: 'project', env: f.env });
    assert.equal(projPlan.eligible.length, 0);
    assert.equal(projPlan.retained_local.find((r) => r.path === shotRel)?.reason_code, 'PROJECT_ARCHIVE_NOT_AUTHORIZED');

    // 3. Codex P1-1：远端状态缺少 exists/readable/permissions_ok/trashed/service 字段必须 fail-closed 拒收
    const acc2 = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc2.status, 0, acc2.stdout + acc2.stderr);
    store.put('drv-good-1', delivBuf, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });
    const sparseState = {
      objects: {
        'drv-good-1': { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1', size: delivBuf.length, md5: delivMd5 },
      },
    };
    const manifestGood = {
      schema: 1,
      manifest_id: 'arc-good-1',
      codename: 'synth-film',
      project_version: 'g3-v2',
      archive_kind: 'delivery',
      target_folder: 'VideoStudio/片子/synth-film/交付/',
      entries: [
        { path: delivRel, category: 'delivery', size: delivBuf.length, sha256: delivSha, md5: delivMd5, packaging: 'single_file', remote: { object_id: 'drv-good-1', target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' } },
      ],
    };
    const sparseRes = verifyArchiveManifest(f.filmDir, { manifest: manifestGood, readbackDir: store.dir, remoteState: sparseState, env: f.env });
    assert.equal(sparseRes.ok, false, '缺失远端状态字段不得默认通过');

    // 合法完整回读验证通过
    const okRes = verifyArchiveManifest(f.filmDir, { manifest: manifestGood, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.failures));

    // 4. P2-1：篡改恢复索引 source_root 后不得用工作原件冒充独立回读（无论是否保留原 manifest_id）
    const tamperedIdx1 = join(tmp.root, 'tampered-1.json');
    writeFileSync(tamperedIdx1, JSON.stringify({ ...okRes.recovery_index, source_root: join(tmp.root, 'fake-other-root') }));
    assert.throws(
      () => restoreFromRecoveryIndex({
        indexPath: tamperedIdx1,
        targetDir: join(tmp.root, 'restore-t1'),
        readbackDir: f.filmDir,
        remoteState: { ...store.state(), objects: { 'drv-good-1': { ...store.state().objects['drv-good-1'], local_file: delivRel } } },
        env: f.env,
      }),
      { ruleCode: 'RECOVERY_INDEX_TAMPERED' },
    );
    const tamperedIdx2 = join(tmp.root, 'tampered-2.json');
    writeFileSync(tamperedIdx2, JSON.stringify({ ...okRes.recovery_index, manifest_id: 'arc-forged', source_root: join(tmp.root, 'fake-other-root') }));
    assert.throws(
      () => restoreFromRecoveryIndex({
        indexPath: tamperedIdx2,
        targetDir: join(tmp.root, 'restore-t2'),
        readbackDir: f.filmDir,
        remoteState: { ...store.state(), objects: { 'drv-good-1': { ...store.state().objects['drv-good-1'], local_file: delivRel } } },
        env: f.env,
      }),
      { ruleCode: 'UNSAFE_READBACK' },
    );

    // 5. Codex P1-5 & P2-8：恢复目标为软链直接拒绝；空间不足时恢复与核验均抛 STORAGE_INSUFFICIENT 且不写盘
    const outsideDir = join(tmp.root, 'outside-target');
    mkdirSync(outsideDir, { recursive: true });
    const symlinkTarget = join(tmp.root, 'symlink-restore');
    symlinkSync(outsideDir, symlinkTarget);
    assert.throws(
      () => restoreFromRecoveryIndex({ indexPath: okRes.detached_index_path, targetDir: symlinkTarget, readbackDir: store.dir, remoteState: store.state(), env: f.env }),
      { ruleCode: 'SYMLINK_FORBIDDEN' },
    );
    assert.equal(existsSync(join(outsideDir, delivRel)), false);

    const tinyProbe = () => ({ volume_id: 'v-tiny', pool_id: 'p-tiny', mount_point: '/Volumes/Tiny', dev: 99, volume_free_bytes: 1, pool_free_bytes: 1 });
    const noSpaceTarget = join(tmp.root, 'restore-nospace');
    assert.throws(
      () => restoreFromRecoveryIndex({
        indexPath: okRes.detached_index_path,
        targetDir: noSpaceTarget,
        readbackDir: store.dir,
        remoteState: store.state(),
        storage: { probeFn: tinyProbe },
        env: f.env,
      }),
      { ruleCode: 'STORAGE_INSUFFICIENT' },
    );
    assert.equal(existsSync(noSpaceTarget), false);

    // 6. P2-2 / Codex P1-4：OneDrive - Personal、Dropbox (Personal)、.dropbox 标记与未识别 rootKind 均被拒绝
    for (const dirName of ['OneDrive - Personal', 'Dropbox (Personal)', 'Google Drive - Work']) {
      const syncFilm = join(tmp.root, dirName, 'film-x');
      mkdirSync(syncFilm, { recursive: true });
      writeFileSync(join(syncFilm, 'film.json'), '{}');
      assert.throws(() => assertSafeFilmRoot(syncFilm), { ruleCode: 'UNSAFE_RECLAIM_ROOT' });
    }
    const markedRoot = join(tmp.root, 'marked-sync');
    const markedFilm = join(markedRoot, 'film-m');
    mkdirSync(markedFilm, { recursive: true });
    writeFileSync(join(markedRoot, '.dropbox'), 'marker');
    writeFileSync(join(markedFilm, 'film.json'), '{}');
    assert.throws(() => assertSafeFilmRoot(markedFilm), { ruleCode: 'UNSAFE_RECLAIM_ROOT' });
    assert.throws(() => assertSafeFilmRoot(f.filmDir, { rootKind: 'unclassified' }), { ruleCode: 'UNSAFE_RECLAIM_ROOT' });

    // 7. Codex P1-3：缺失的 otherFilmDirs 失败关闭；同级兄弟片子引用即使不传 --other-films 也自动检出保护
    assert.throws(
      () => previewReclaim(f.filmDir, { indexPath: okRes.detached_index_path, readbackDir: store.dir, remoteState: store.state(), otherFilmDirs: [join(tmp.root, 'missing-film')], env: f.env }),
      { ruleCode: 'CROSS_REF_SCAN_FAILED' },
    );
    const siblingFilm = join(tmp.root, 'sibling-film');
    mkdirSync(siblingFilm, { recursive: true });
    writeFileSync(join(siblingFilm, 'film.json'), JSON.stringify({ schema: 1, codename: 'sibling-film', ref_sha: delivSha }));
    const autoCrossPreview = previewReclaim(f.filmDir, { indexPath: okRes.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(autoCrossPreview.candidate_count, 0, '同级兄弟项目引用应自动检出');
    assert.ok(autoCrossPreview.skipped.some((s) => s.path === delivRel && s.code === 'CROSS_PROJECT_REFERENCED'));
    rmSync(siblingFilm, { recursive: true, force: true });

    // 8. Codex P1-2：readRemoteBytes 期间启动同片活跃空间预留，回收锁内复核拦截不删文件
    const cleanPlan = previewReclaim(f.filmDir, { indexPath: okRes.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(cleanPlan.candidate_count, 1);
    let raceTriggered = false;
    const racingChannel = {
      statRemote: (id) => store.state().objects[id],
      readRemoteBytes: (id) => {
        if (!raceTriggered) {
          raceTriggered = true;
          acquireStorageReservation(f.filmDir, {
            env: f.env,
            taskKey: 'race-writer-during-readback',
            filmDir: f.filmDir,
            filmCodename: 'synth-film',
            operation: 'render',
            estimatedGb: 1,
            probeFn: () => ({ volume_id: 'v-race', pool_id: 'p-race', mount_point: '/Volumes/Work', dev: 1, volume_free_bytes: 500 * 1024 ** 3, pool_free_bytes: 500 * 1024 ** 3 }),
            isWriterAliveFn: () => 'alive',
          });
        }
        return readFileSync(join(store.dir, id));
      },
    };
    const raceExec = executeReclaim(f.filmDir, {
      plan: cleanPlan,
      indexPath: okRes.detached_index_path,
      channel: racingChannel,
      approveReclaim: true,
      env: f.env,
      isWriterAliveFn: () => 'alive',
    });
    releaseStorageReservation('race-writer-during-readback', { env: f.env, reason: 'completed' });
    assert.equal(raceExec.reclaimed_count, 0, '回读期间出现本片活跃预留必须拦停删除');
    assert.equal(raceExec.skipped[0].code, 'IN_USE_OR_RACE');
    assert.equal(existsSync(delivAbs), true);
  } finally {
    tmp.cleanup();
  }
});

test('R2 回归：--approve-reclaim=false 拒删、打开句柄/相对跨项/回读窗改写保护、远端元信息矛盾与过期快照、通配逐件签名与双签母版、缺版本/缺工程引用/冲突ID/硬链终验', async () => {
  const tmp = createTempEnv('vs-r2-archive-reclaim-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { cloud: true });
    seedIntent(f.filmDir);
    const { planArchive, verifyArchiveManifest, readLatestAcceptResult } = await loadSandboxLib(f.signing, 'archive-verify.mjs');
    const { previewReclaim, executeReclaim } = await loadSandboxLib(f.signing, 'storage-reclaim.mjs');

    const acc = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(acc.status, 0, acc.stdout + acc.stderr);

    const delivRel = 'edit/delivery.mp4';
    const delivAbs = join(f.filmDir, delivRel);
    const delivBuf = readFileSync(delivAbs);
    const delivSha = sha256File(delivAbs);
    const delivMd5 = md5Of(delivAbs);
    const store = makeReadbackStore(tmp.root);
    store.put('drv-r2-deliv', delivBuf, { target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' });

    const manifestDelivery = {
      schema: 1,
      manifest_id: 'arc-r2-deliv',
      codename: 'synth-film',
      project_version: 'g3-v1',
      archive_kind: 'delivery',
      target_folder: 'VideoStudio/片子/synth-film/交付/',
      entries: [
        {
          path: delivRel,
          category: 'delivery',
          size: delivBuf.length,
          sha256: delivSha,
          md5: delivMd5,
          packaging: 'single_file',
          remote: { object_id: 'drv-r2-deliv', target_folder: 'VideoStudio/片子/synth-film/交付/', version: 'v1' },
        },
      ],
    };

    // 1. P1-5 & P2-2：缺 network_available、过期 checked_at、元信息 size/md5 矛盾、缺 version 均拒绝
    const noNetState = { ...store.state() };
    delete noNetState.network_available;
    const noNetRes = verifyArchiveManifest(f.filmDir, { manifest: manifestDelivery, readbackDir: store.dir, remoteState: noNetState, env: f.env });
    assert.equal(noNetRes.ok, false);
    assert.equal(noNetRes.failures[0].code, 'NETWORK_UNAVAILABLE');

    const staleState = { ...store.state(), checked_at: '2001-01-01T00:00:00.000Z' };
    const staleRes = verifyArchiveManifest(f.filmDir, { manifest: manifestDelivery, readbackDir: store.dir, remoteState: staleState, env: f.env });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.failures[0].code, 'REMOTE_STATE_STALE');

    const badMetaState = {
      ...store.state(),
      objects: {
        'drv-r2-deliv': { ...store.state().objects['drv-r2-deliv'], size: delivBuf.length + 99 },
      },
    };
    const badMetaRes = verifyArchiveManifest(f.filmDir, { manifest: manifestDelivery, readbackDir: store.dir, remoteState: badMetaState, env: f.env });
    assert.equal(badMetaRes.ok, false);
    assert.equal(badMetaRes.failures[0].code, 'REMOTE_META_MISMATCH');

    const noVerManifest = {
      ...manifestDelivery,
      manifest_id: 'arc-r2-nover',
      entries: [{ ...manifestDelivery.entries[0], remote: { object_id: 'drv-r2-deliv', target_folder: 'VideoStudio/片子/synth-film/交付/' } }],
    };
    const noVerRes = verifyArchiveManifest(f.filmDir, { manifest: noVerManifest, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(noVerRes.ok, false);
    assert.equal(noVerRes.failures[0].code, 'MISSING_REMOTE_VERSION');

    // 正常验证落盘索引
    const okRes = verifyArchiveManifest(f.filmDir, { manifest: manifestDelivery, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.failures));

    // 2. P2-4：复用同一 manifest_id 写入不同内容必须拒绝（MANIFEST_ID_CONFLICT）
    const conflictManifest = { ...manifestDelivery, retained_local: [{ path: 'shots/extra.png', reason: 'mutated' }] };
    assert.throws(
      () => verifyArchiveManifest(f.filmDir, { manifest: conflictManifest, readbackDir: store.dir, remoteState: store.state(), env: f.env }),
      { ruleCode: 'MANIFEST_ID_CONFLICT' },
    );

    // 3. P1-1：CLI --approve-reclaim=false 及重复 --approve-reclaim 均拒绝且保留文件
    const stateFile = join(tmp.root, 'r2-remote-state.json');
    writeFileSync(stateFile, JSON.stringify(store.state()));
    const falseApprove = f.runVs(
      ['storage', 'reclaim-exec', '--film', f.filmDir, '--index', okRes.detached_index_path, '--readback-dir', store.dir, '--remote-state', stateFile, '--approve-reclaim=false', '--json'],
      f.env,
    );
    assert.notEqual(falseApprove.status, 0, falseApprove.stdout + falseApprove.stderr);
    assert.equal(JSON.parse(falseApprove.stdout).code, 'INVALID_APPROVE_FLAG');
    assert.equal(existsSync(delivAbs), true);

    const dupApprove = f.runVs(
      ['storage', 'reclaim-exec', '--film', f.filmDir, '--index', okRes.detached_index_path, '--readback-dir', store.dir, '--remote-state', stateFile, '--approve-reclaim', '--approve-reclaim', '--json'],
      f.env,
    );
    assert.notEqual(dupApprove.status, 0, dupApprove.stdout + dupApprove.stderr);
    assert.equal(JSON.parse(dupApprove.stdout).code, 'INVALID_APPROVE_FLAG');
    assert.equal(existsSync(delivAbs), true);

    // 4. P1-4：跨项目 edit/edl.json 用相对路径 ../../<filmBasename>/edit/delivery.mp4 引用本片交付文件须检出保护
    const siblingDir = join(tmp.root, 'sibling-rel-ref');
    mkdirSync(join(siblingDir, 'edit'), { recursive: true });
    writeFileSync(join(siblingDir, 'film.json'), JSON.stringify({ schema: 1, codename: 'sibling-rel-ref' }));
    const filmBase = f.filmDir.split('/').pop();
    writeFileSync(
      join(siblingDir, 'edit', 'edl.json'),
      JSON.stringify({ schema: 1, clips: [{ shot: 'S01', file: `../../${filmBase}/edit/delivery.mp4` }] }),
    );
    const relCrossPlan = previewReclaim(f.filmDir, { indexPath: okRes.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(relCrossPlan.candidate_count, 0, '跨项目相对路径引用必须跳过回收');
    assert.ok(relCrossPlan.skipped.some((s) => s.path === delivRel && s.code === 'CROSS_PROJECT_REFERENCED'));
    rmSync(siblingDir, { recursive: true, force: true });

    // 5. P1-3：打开的 r+ 文件句柄须被检测并跳过删除（IN_USE_OR_RACE）
    const openFd = openSync(delivAbs, 'r+');
    try {
      const openPlan = previewReclaim(f.filmDir, { indexPath: okRes.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
      const openExec = executeReclaim(f.filmDir, {
        plan: openPlan,
        indexPath: okRes.detached_index_path,
        readbackDir: store.dir,
        remoteState: store.state(),
        approveReclaim: true,
        env: f.env,
      });
      assert.equal(openExec.reclaimed_count, 0, '正被打开的文件句柄不得删除');
      assert.equal(openExec.skipped[0].code, 'IN_USE_OR_RACE');
      assert.equal(existsSync(delivAbs), true);
    } finally {
      closeSync(openFd);
    }

    // 6. P1-2：readRemoteBytes 回读期间本机文件被改写新内容，删前复核必须拦下并保留新内容
    const overwritePlan = previewReclaim(f.filmDir, { indexPath: okRes.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(overwritePlan.candidate_count, 1);
    const newBytes = Buffer.from('fresh-local-content-written-during-readback');
    let mutated = false;
    const overwriteChannel = {
      statRemote: (id) => store.state().objects[id],
      readRemoteBytes: (id) => {
        const buf = readFileSync(join(store.dir, id));
        if (!mutated) {
          mutated = true;
          writeFileSync(delivAbs, newBytes);
        }
        return buf;
      },
    };
    const overwriteExec = executeReclaim(f.filmDir, {
      plan: overwritePlan,
      indexPath: okRes.detached_index_path,
      channel: overwriteChannel,
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(overwriteExec.reclaimed_count, 0, '回读期间本机被改写不得删除');
    assert.ok(['PATH_REPLACED', 'LOCAL_DRIFT_FROM_MANIFEST'].includes(overwriteExec.skipped[0].code), overwriteExec.skipped[0].code);
    assert.ok(readFileSync(delivAbs).equals(newBytes), '新写入内容必须完整保留');
    // 恢复原交付文件供后续检查
    writeFileSync(delivAbs, delivBuf);

    // 7. P1-6 & P2-1 & P2-3：通配 egress 仅放行逐件签名文件、拒绝新增未签名文件；双签 edit/master.mov 可进 project 归档；edit/edl.json 缺引用在 verifyArchiveManifest 即拦截
    mkdirSync(join(f.filmDir, 'shots', 'S01', 'v1'), { recursive: true });
    const signedShot = 'shots/S01/v1/signed.png';
    const unsignedShot = 'shots/S01/v1/unsigned.png';
    writeSyntheticPng(join(f.filmDir, signedShot), 16, 16, 'signed');
    writeSyntheticPng(join(f.filmDir, unsignedShot), 16, 16, 'unsigned');
    const filmDoc = JSON.parse(readFileSync(join(f.filmDir, 'film.json'), 'utf8'));
    filmDoc.egress_allowlist.push({ pattern: 'shots/**', services: ['google-drive'], requires_gate: 'egress' });
    filmDoc.egress_allowlist.push({ pattern: 'edit/master*', services: ['google-drive'], requires_gate: 'egress' });
    filmDoc.egress_allowlist.push({ pattern: 'edit/edl.json', services: ['google-drive'], requires_gate: 'egress' });
    writeFileSync(join(f.filmDir, 'film.json'), `${JSON.stringify(filmDoc, null, 2)}\n`);

    signGate(f.signing, f.filmDir, 'egress', [signedShot, 'edit/master.mov', 'edit/edl.json'], { words: '专项签批工程归档样本' });
    const covFiles = JSON.parse(f.runVs(['accept', 'files', '--film', f.filmDir, '--json'], f.env).stdout).files;
    signGate(f.signing, f.filmDir, 'g3', covFiles, { words: '重签 g3 覆盖新范围' });
    const accR2 = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(accR2.status, 0, accR2.stdout + accR2.stderr);

    const projPlan = planArchive(f.filmDir, { kind: 'project', env: f.env });
    assert.ok(projPlan.eligible.some((e) => e.path === signedShot), '逐件签名的通配工程素材应放行');
    assert.ok(projPlan.eligible.some((e) => e.path === 'edit/master.mov'), '双签 g3 + egress 的母版应允许进入工程归档');
    assert.equal(projPlan.eligible.some((e) => e.path === unsignedShot), false, '同通配目录下未逐件签名的新增文件不得放行');
    assert.equal(
      projPlan.retained_local.find((r) => r.path === unsignedShot)?.reason_code,
      'PROJECT_ARCHIVE_NOT_AUTHORIZED',
    );

    const projFolder = projPlan.target_folder;
    const masterAbs = join(f.filmDir, 'edit/master.mov');
    const masterBuf = readFileSync(masterAbs);
    store.put('drv-r2-master', masterBuf, { target_folder: projFolder, version: 'v1' });
    const masterVerify = verifyArchiveManifest(f.filmDir, {
      manifest: {
        schema: 1,
        manifest_id: 'arc-r2-proj-master',
        codename: 'synth-film',
        project_version: 'g3-v2',
        archive_kind: 'project',
        target_folder: projFolder,
        entries: [
          {
            path: 'edit/master.mov',
            category: 'project',
            size: masterBuf.length,
            sha256: sha256File(masterAbs),
            md5: md5Of(masterAbs),
            packaging: 'single_file',
            remote: { object_id: 'drv-r2-master', target_folder: projFolder, version: 'v1' },
          },
        ],
      },
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    });
    assert.equal(masterVerify.ok, true, JSON.stringify(masterVerify.failures));

    // P2-3：归档只含 edit/edl.json 而缺少其引用的音轨/片段，verifyArchiveManifest 阶段即拒收（PROJECT_REF_MISSING）
    const edlAbs = join(f.filmDir, 'edit/edl.json');
    const edlBuf = readFileSync(edlAbs);
    store.put('drv-r2-edl', edlBuf, { target_folder: projFolder, version: 'v1' });
    const missingRefVerify = verifyArchiveManifest(f.filmDir, {
      manifest: {
        schema: 1,
        manifest_id: 'arc-r2-proj-edl-only',
        codename: 'synth-film',
        project_version: 'g3-v2',
        archive_kind: 'project',
        target_folder: projFolder,
        entries: [
          {
            path: 'edit/edl.json',
            category: 'project',
            size: edlBuf.length,
            sha256: sha256File(edlAbs),
            md5: md5Of(edlAbs),
            packaging: 'single_file',
            remote: { object_id: 'drv-r2-edl', target_folder: projFolder, version: 'v1' },
          },
        ],
      },
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    });
    assert.equal(missingRefVerify.ok, false, 'edit/edl.json 缺引用不得在核验阶段通过');
    assert.ok(missingRefVerify.failures.some((x) => x.code === 'PROJECT_REF_MISSING'));

    // 8. P1-10：更高轮次的硬链接 accept-99.json 必须报错（ACCEPT_RECORD_CORRUPT），不得静默回退到旧轮次 pass
    const fakeAccSrc = join(tmp.root, 'outside-accept.json');
    writeFileSync(fakeAccSrc, JSON.stringify({ verdict: 'fail' }));
    linkSync(fakeAccSrc, join(f.filmDir, 'acceptance', 'accept-99.json'));
    assert.throws(() => readLatestAcceptResult(f.filmDir), { ruleCode: 'ACCEPT_RECORD_CORRUPT' });
    rmSync(join(f.filmDir, 'acceptance', 'accept-99.json'), { force: true });

    // 9. R3 P1-1..P1-5 回归（基于最新 g3-v2 恢复索引）：
    const manifestDeliveryV2 = { ...manifestDelivery, manifest_id: 'arc-r3-deliv-v2', project_version: 'g3-v2' };

    // (b) 快照与对象均缺失 checked_at / fetched_at 必须 fail-closed（REMOTE_STATE_STALE）
    const noTsObj = { ...store.state().objects['drv-r2-deliv'] };
    delete noTsObj.checked_at;
    delete noTsObj.fetched_at;
    const noTsState = { network_available: true, objects: { 'drv-r2-deliv': noTsObj } };
    const noTsRes = verifyArchiveManifest(f.filmDir, { manifest: manifestDeliveryV2, readbackDir: store.dir, remoteState: noTsState, env: f.env });
    assert.equal(noTsRes.ok, false);
    assert.equal(noTsRes.failures[0].code, 'REMOTE_STATE_STALE');

    const okResV2 = verifyArchiveManifest(f.filmDir, { manifest: manifestDeliveryV2, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(okResV2.ok, true, JSON.stringify(okResV2.failures));

    // (a) CLI --approve-reclaim false（位置参数）拒绝并保留原件
    const posApprove = f.runVs(
      ['storage', 'reclaim-exec', '--film', f.filmDir, '--index', okResV2.detached_index_path, '--readback-dir', store.dir, '--remote-state', stateFile, '--approve-reclaim', 'false', '--json'],
      f.env,
    );
    assert.notEqual(posApprove.status, 0, posApprove.stdout + posApprove.stderr);
    assert.equal(JSON.parse(posApprove.stdout).code, 'UNEXPECTED_POSITIONAL_ARGS');
    assert.equal(existsSync(delivAbs), true);

    // (c) 第 3 次 statRemote 返回 placeholder=true 时必须拦截（PLACEHOLDER_REMOTE）
    const r3Plan = previewReclaim(f.filmDir, { indexPath: okResV2.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    assert.equal(r3Plan.candidate_count, 1);
    let statCallsPlaceholder = 0;
    const placeholderChannel = {
      statRemote: (id) => {
        statCallsPlaceholder += 1;
        const base = store.state().objects[id];
        return statCallsPlaceholder >= 3 ? { ...base, placeholder: true } : base;
      },
      readRemoteBytes: (id) => readFileSync(join(store.dir, id)),
    };
    const phExec = executeReclaim(f.filmDir, {
      plan: r3Plan,
      indexPath: okResV2.detached_index_path,
      channel: placeholderChannel,
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(phExec.reclaimed_count, 0, '末次 statRemote 变为占位对象不得删除');
    assert.equal(phExec.skipped[0].code, 'PLACEHOLDER_REMOTE');
    assert.equal(existsSync(delivAbs), true);

    // (d) 末次 statRemote 回调期间本机写入新内容，删前复核必须拦截并保留新内容
    let statCallsWrite = 0;
    const lateNewBytes = Buffer.from('written-during-final-statRemote-callback');
    const lateWriteChannel = {
      statRemote: (id) => {
        statCallsWrite += 1;
        if (statCallsWrite === 3) {
          writeFileSync(delivAbs, lateNewBytes);
        }
        return store.state().objects[id];
      },
      readRemoteBytes: (id) => readFileSync(join(store.dir, id)),
    };
    const lateWriteExec = executeReclaim(f.filmDir, {
      plan: r3Plan,
      indexPath: okResV2.detached_index_path,
      channel: lateWriteChannel,
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(lateWriteExec.reclaimed_count, 0, '末次外部回调期间写入新内容不得删除');
    assert.equal(lateWriteExec.skipped[0].code, 'PATH_REPLACED');
    assert.ok(readFileSync(delivAbs).equals(lateNewBytes));
    writeFileSync(delivAbs, delivBuf);

    // (e) 回读期间新增更高轮次 accept fail，锁内终验复核必须拦停不删
    let acceptMutated = false;
    const lateFailAcceptPath = join(f.filmDir, 'acceptance', 'accept-50.json');
    const acceptRaceChannel = {
      statRemote: (id) => store.state().objects[id],
      readRemoteBytes: (id) => {
        if (!acceptMutated) {
          acceptMutated = true;
          writeFileSync(lateFailAcceptPath, JSON.stringify({ verdict: 'fail', decided_at: new Date().toISOString() }));
        }
        return readFileSync(join(store.dir, id));
      },
    };
    const acceptRacePlan = previewReclaim(f.filmDir, { indexPath: okResV2.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    const acceptRaceExec = executeReclaim(f.filmDir, {
      plan: acceptRacePlan,
      indexPath: okResV2.detached_index_path,
      channel: acceptRaceChannel,
      approveReclaim: true,
      env: f.env,
    });
    rmSync(lateFailAcceptPath, { force: true });
    assert.equal(acceptRaceExec.reclaimed_count, 0, '回读期间新增失败终验不得删除');
    assert.equal(acceptRaceExec.skipped[0].code, 'ACCEPT_NOT_PASSED');
    assert.equal(existsSync(delivAbs), true);

    // (f) 回读期间文件被 git add 跟踪，锁内 Git 复核必须拦停不删
    execFileSync('git', ['init', '-q'], { cwd: f.filmDir });
    let gitMutated = false;
    const gitRaceChannel = {
      statRemote: (id) => store.state().objects[id],
      readRemoteBytes: (id) => {
        if (!gitMutated) {
          gitMutated = true;
          execFileSync('git', ['add', '-f', delivRel], { cwd: f.filmDir });
        }
        return readFileSync(join(store.dir, id));
      },
    };
    const gitRacePlan = previewReclaim(f.filmDir, { indexPath: okResV2.detached_index_path, readbackDir: store.dir, remoteState: store.state(), env: f.env });
    const gitRaceExec = executeReclaim(f.filmDir, {
      plan: gitRacePlan,
      indexPath: okResV2.detached_index_path,
      channel: gitRaceChannel,
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(gitRaceExec.reclaimed_count, 0, '回读期间被 git add 跟踪的文件不得删除');
    assert.equal(gitRaceExec.skipped[0].code, 'GIT_TRACKED');
    assert.equal(existsSync(delivAbs), true);
    // 移除 git 仓库目录供后续 R4 测试继续
    rmSync(join(f.filmDir, '.git'), { recursive: true, force: true });

    // 10. R4 P1-1..P1-3 回归：
    // (a) P1-2：queuedTasks / openWriters 传入绝对路径或 edit/../edit/delivery.mp4 均须拦截预览与执行
    const absQueuePreview = previewReclaim(f.filmDir, {
      indexPath: okResV2.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      queuedTasks: [delivAbs],
      env: f.env,
    });
    assert.equal(absQueuePreview.candidate_count, 0, '绝对路径排队任务必须拦截回收预览');
    assert.ok(absQueuePreview.skipped.some((s) => s.path === delivRel && s.code === 'IN_USE_OR_RACE'));

    const dotdotWriterPreview = previewReclaim(f.filmDir, {
      indexPath: okResV2.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      openWriters: [{ path: 'edit/../edit/delivery.mp4' }],
      env: f.env,
    });
    assert.equal(dotdotWriterPreview.candidate_count, 0, '含 .. 路径的写入占用必须拦截回收预览');

    const cleanR4Plan = previewReclaim(f.filmDir, {
      indexPath: okResV2.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      env: f.env,
    });
    assert.equal(cleanR4Plan.candidate_count, 1);
    const absQueueExec = executeReclaim(f.filmDir, {
      plan: cleanR4Plan,
      indexPath: okResV2.detached_index_path,
      readbackDir: store.dir,
      remoteState: store.state(),
      queuedTasks: [delivAbs],
      openWriters: [{ path: delivAbs }],
      approveReclaim: true,
      env: f.env,
    });
    assert.equal(absQueueExec.reclaimed_count, 0, '执行时绝对路径占用必须拦停删除');
    assert.equal(absQueueExec.skipped[0].code, 'IN_USE_OR_RACE');
    assert.equal(existsSync(delivAbs), true);

    // (b) P1-3：其他项目 shots.json 为软链时必须 fail-closed（CROSS_REF_SCAN_FAILED），不得静默跳过删除
    const otherSymProj = join(tmp.root, 'other-symlink-shots');
    mkdirSync(otherSymProj, { recursive: true });
    writeFileSync(join(otherSymProj, 'film.json'), JSON.stringify({ schema: 1, codename: 'other-sym' }));
    const realShotsTarget = join(tmp.root, 'external-shots.json');
    writeFileSync(realShotsTarget, JSON.stringify({ schema: 1, shots: [{ id: 'S1', ref: delivAbs }] }));
    symlinkSync(realShotsTarget, join(otherSymProj, 'shots.json'));
    assert.throws(
      () =>
        previewReclaim(f.filmDir, {
          indexPath: okResV2.detached_index_path,
          readbackDir: store.dir,
          remoteState: store.state(),
          otherFilmDirs: [otherSymProj],
          env: f.env,
        }),
      { ruleCode: 'CROSS_REF_SCAN_FAILED' },
    );
    rmSync(otherSymProj, { recursive: true, force: true });

    // (c) P1-1：存在其他项目预留，isWriterAliveFn 回调期间写入 accept-60.json (verdict=fail)，须在零回调复核阶段拦截不删
    const { acquireStorageReservation, releaseStorageReservation } = await loadSandboxLib(f.signing, 'storage-preflight.mjs');
    const otherRsv = acquireStorageReservation(tmp.root, {
      env: f.env,
      filmDir: tmp.root,
      filmCodename: 'other-proj-rsv',
      taskKey: 'other-proj-rsv-key',
      operation: 'render',
      estimatedGb: 1,
      probeFn: () => ({ volume_id: 'v-r4', pool_id: 'p-r4', mount_point: '/Volumes/Work', dev: 1, volume_free_bytes: 500 * 1024 ** 3, pool_free_bytes: 500 * 1024 ** 3 }),
      isWriterAliveFn: () => 'alive',
    });
    const lateAccFromAlive = join(f.filmDir, 'acceptance', 'accept-60.json');
    let aliveCbCount = 0;
    try {
      const aliveRaceExec = executeReclaim(f.filmDir, {
        plan: cleanR4Plan,
        indexPath: okResV2.detached_index_path,
        readbackDir: store.dir,
        remoteState: store.state(),
        approveReclaim: true,
        env: f.env,
        isWriterAliveFn: () => {
          aliveCbCount += 1;
          if (aliveCbCount >= 2) {
            writeFileSync(lateAccFromAlive, JSON.stringify({ verdict: 'fail', decided_at: new Date().toISOString() }));
          }
          return 'alive';
        },
      });
      assert.equal(aliveRaceExec.reclaimed_count, 0, 'isWriterAliveFn 回调期间写入失败终验必须拦截删除');
      assert.equal(aliveRaceExec.skipped[0].code, 'ACCEPT_NOT_PASSED');
      assert.equal(existsSync(delivAbs), true);
    } finally {
      rmSync(lateAccFromAlive, { force: true });
      releaseStorageReservation('other-proj-rsv-key', { env: f.env, reason: 'completed', reservationId: otherRsv.reservation.reservation_id });
    }

    // 11. R5 P1-1..P1-4 回归：
    // (a) P1-1：同级兄弟目录 film.json 为软链且普通 shots.json 引用本片文件 → 自动发现阶段即抛 CROSS_REF_SCAN_FAILED
    const sibSymFilmDir = join(tmp.root, 'sib-sym-film');
    mkdirSync(sibSymFilmDir, { recursive: true });
    const extFilmJson = join(tmp.root, 'ext-film.json');
    writeFileSync(extFilmJson, JSON.stringify({ schema: 1, codename: 'sib-sym-film' }));
    symlinkSync(extFilmJson, join(sibSymFilmDir, 'film.json'));
    writeFileSync(join(sibSymFilmDir, 'shots.json'), JSON.stringify({ schema: 1, shots: [{ id: 'S1', ref: delivAbs }] }));
    assert.throws(
      () =>
        executeReclaim(f.filmDir, {
          plan: cleanR4Plan,
          indexPath: okResV2.detached_index_path,
          readbackDir: store.dir,
          remoteState: store.state(),
          approveReclaim: true,
          env: f.env,
        }),
      { ruleCode: 'CROSS_REF_SCAN_FAILED' },
    );
    assert.equal(existsSync(delivAbs), true);
    rmSync(sibSymFilmDir, { recursive: true, force: true });

    // (b) P1-2：候选路径子目录 edit/.stfolder 存在同步根标记 → 拦截 UNSAFE_RECLAIM_ROOT，不删原件
    const subSyncMarker = join(f.filmDir, 'edit', '.stfolder');
    mkdirSync(subSyncMarker, { recursive: true });
    try {
      const subSyncExec = executeReclaim(f.filmDir, {
        plan: cleanR4Plan,
        indexPath: okResV2.detached_index_path,
        readbackDir: store.dir,
        remoteState: store.state(),
        approveReclaim: true,
        env: f.env,
      });
      assert.equal(subSyncExec.reclaimed_count, 0, '子目录存在 .stfolder 同步标记不得删除');
      assert.equal(subSyncExec.skipped[0].code, 'UNSAFE_RECLAIM_ROOT');
      assert.equal(existsSync(delivAbs), true);
    } finally {
      rmSync(subSyncMarker, { recursive: true, force: true });
    }

    // (c) P1-4：旁车编辑锁 .lck 与 .in-use 均须拦截回收
    for (const suffix of ['.lck', '.in-use']) {
      const lockSidecar = `${delivAbs}${suffix}`;
      writeFileSync(lockSidecar, 'busy');
      try {
        const lckExec = executeReclaim(f.filmDir, {
          plan: cleanR4Plan,
          indexPath: okResV2.detached_index_path,
          readbackDir: store.dir,
          remoteState: store.state(),
          approveReclaim: true,
          env: f.env,
        });
        assert.equal(lckExec.reclaimed_count, 0, `旁车锁 ${suffix} 必须拦截回收`);
        assert.equal(existsSync(delivAbs), true);
      } finally {
        rmSync(lockSidecar, { force: true });
      }
    }

    // (d) P1-3：锁内 isWriterAliveFn 探针期间把 remoteStatePath 更新为 trashed=true，后续远端复核必须拦截 REMOTE_TRASHED
    const liveStatePath = join(tmp.root, 'r5-live-remote-state.json');
    writeFileSync(liveStatePath, JSON.stringify(store.state()));
    const otherRsv2 = acquireStorageReservation(tmp.root, {
      env: f.env,
      filmDir: tmp.root,
      filmCodename: 'other-proj-r5',
      taskKey: 'other-r5',
      operation: 'render',
      estimatedGb: 1,
      probeFn: () => ({ volume_id: 'v-r5', pool_id: 'p-r5', mount_point: '/Volumes/Work', dev: 1, volume_free_bytes: 500 * 1024 ** 3, pool_free_bytes: 500 * 1024 ** 3 }),
      isWriterAliveFn: () => 'alive',
    });
    let r5AliveCalls = 0;
    try {
      const trashRaceExec = executeReclaim(f.filmDir, {
        plan: cleanR4Plan,
        indexPath: okResV2.detached_index_path,
        readbackDir: store.dir,
        remoteStatePath: liveStatePath,
        approveReclaim: true,
        env: f.env,
        isWriterAliveFn: () => {
          r5AliveCalls += 1;
          if (r5AliveCalls >= 2) {
            const mutated = store.state();
            mutated.objects['drv-r2-deliv'] = { ...mutated.objects['drv-r2-deliv'], trashed: true };
            writeFileSync(liveStatePath, JSON.stringify(mutated));
          }
          return 'alive';
        },
      });
      assert.equal(trashRaceExec.reclaimed_count, 0, '探针期间远端变为 trashed=true 必须拦截回收');
      assert.equal(trashRaceExec.skipped[0].code, 'REMOTE_TRASHED');
      assert.equal(existsSync(delivAbs), true);
    } finally {
      releaseStorageReservation('other-r5', { env: f.env, reason: 'completed', reservationId: otherRsv2.reservation.reservation_id });
    }

    // 12. R6 P1-1 回归：跨项目扫描遇到 EACCES（兄弟目录 0600 或共同父目录 0311）必须 fail-closed 抛 CROSS_REF_SCAN_FAILED，不得误删
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const sibLocked = join(tmp.root, 'sib-eacces');
      mkdirSync(sibLocked, { recursive: true });
      writeFileSync(join(sibLocked, 'film.json'), JSON.stringify({ schema: 1, codename: 'sib-eacces' }));
      writeFileSync(join(sibLocked, 'shots.json'), JSON.stringify({ schema: 1, shots: [{ id: 'S1', ref: delivAbs }] }));
      chmodSync(sibLocked, 0o600);
      try {
        assert.throws(
          () =>
            executeReclaim(f.filmDir, {
              plan: cleanR4Plan,
              indexPath: okResV2.detached_index_path,
              readbackDir: store.dir,
              remoteState: store.state(),
              approveReclaim: true,
              env: f.env,
            }),
          { ruleCode: 'CROSS_REF_SCAN_FAILED' },
        );
        assert.equal(existsSync(delivAbs), true);
      } finally {
        chmodSync(sibLocked, 0o755);
        rmSync(sibLocked, { recursive: true, force: true });
      }

      chmodSync(tmp.root, 0o311);
      try {
        assert.throws(
          () =>
            executeReclaim(f.filmDir, {
              plan: cleanR4Plan,
              indexPath: okResV2.detached_index_path,
              readbackDir: store.dir,
              remoteState: store.state(),
              approveReclaim: true,
              env: f.env,
            }),
          { ruleCode: 'CROSS_REF_SCAN_FAILED' },
        );
        assert.equal(existsSync(delivAbs), true);
      } finally {
        chmodSync(tmp.root, 0o755);
      }
    }
  } finally {
    tmp.cleanup();
  }
});
