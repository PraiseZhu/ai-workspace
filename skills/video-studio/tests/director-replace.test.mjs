import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as filmApi from '../scripts/lib/film.mjs';
import { adoptProject, readFilm, readLegacyMigration, sha256File } from '../scripts/lib/film.mjs';
import { createTestSigningEnv } from './fixtures/approvals/signing-helpers.mjs';
import { runVs, writeSyntheticPng } from './fixtures/helpers.mjs';

const read = file => readFileSync(file, 'utf8');
const save = (file, data) => writeFileSync(file, JSON.stringify(data) + '\n');
const digest = { ok: true, session_id: 'new-lead', current_route: { model: 'gpt-6.3-astra', harness: 'codex' } };
const old = { type: 'worker', role: 'lead', model_group: 'video-lead', session_id: 'old-lead' };
const maker = { role: 'make', session_id: 'maker', current_route: { model: 'gemini-4-neon', harness: 'acp' } };

function hashes(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile()).map(e => {
      const path = join(e.parentPath, e.name);
      return [path, sha256File(path)];
    }));
}

function fixture(t) {
  mkdirSync('_tmp', { recursive: true });
  const root = mkdtempSync(resolve('_tmp', 'director-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'film');
  mkdirSync(dir);
  const film = join(dir, 'film.json');
  const marker = join(dir, 'legacy-migration.json');
  const workers = join(dir, 'workers.jsonl');
  const receipt = join(root, 'receipt.json');
  save(film, { schema: 1, title: 'Demo', codename: 'demo', duration_sec: 10, aspect: '16:9', fps: 24,
    resolution: '1920x1080', egress_allowlist: [{ pattern: 'refs/photos/**', services: ['mivo'] }],
    status: 'active', director_session: old.session_id });
  adoptProject({ projectDir: dir, legacyMigrate: true });
  save(receipt, digest);
  writeFileSync(workers, [old, maker].map(x => JSON.stringify(x)).join('\r\n') + '\r\n');
  const replace = (...extra) => runVs(['director', 'replace', '--film', dir, '--from', old.session_id,
    '--to', digest.session_id, '--to-digest', receipt, '--json', ...extra]);
  return { root, dir, film, marker, workers, receipt, replace };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

test('SC1 干跑零写入，正式替换只改导演并追加修订与两条登记', t => {
  const { dir, film, marker, workers, receipt, replace } = fixture(t);
  const before = hashes(dir);
  const original = readFilm(dir);
  const prefix = read(workers);
  const migration = JSON.parse(read(marker));
  const preview = success(replace('--dry-run'));
  assert.equal(preview.revision.to_director, digest.session_id);
  assert.deepEqual(hashes(dir), before);
  success(replace());
  assert.deepEqual(readFilm(dir), { ...original, director_session: digest.session_id });
  const verified = readLegacyMigration(dir, { required: true });
  assert.equal(verified.revisions.length, 1);
  const [rev] = verified.revisions;
  assert.equal(rev.from_film_sha256, before[film]);
  assert.equal(rev.to_film_sha256, sha256File(film));
  assert.equal(rev.sources.director_digest_sha256, sha256File(receipt));
  assert.deepEqual(JSON.parse(read(marker)), { ...migration, revisions: [rev] });
  assert.ok(read(workers).startsWith(prefix));
  const rows = read(workers).slice(prefix.length).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => [r.session_id, r.status]), [['old-lead', 'replaced'], ['new-lead', 'active']]);
  assert.deepEqual(rows[1].current_route, digest.current_route);
  const after = hashes(dir);
  assert.equal(replace().status, 2);
  assert.deepEqual(hashes(dir), after);
});

test('SC2 同片目录队列超时及快照缺 owner 的下一步均改投新导演', t => {
  const { dir, root, replace } = fixture(t);
  const at = '2026-12-16T12:00:00Z';
  const due = '2026-12-16T10:00:00Z';
  save(join(dir, 'orders.jsonl'), { type: 'order', order_id: 'demo-order', shot: 'S01', step: 'video',
    duration_sec: 5, owner: 'maker', created_at: due });
  success(runVs(['next', 'set', '--film', dir, '--version', 'v1', '--step', 'wait', '--owner', 'maker',
    '--due-at', due, '--json']));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../scripts/vs-reconcile.mjs', import.meta.url)), ...args,
    '--at', at, '--director-device', 'local'], { encoding: 'utf8' }));
  function targets() {
    const before = hashes(dir);
    const disk = cli('--film', dir);
    const snapshot = cli('--film', dir, '--dump-snapshot');
    assert.equal(snapshot.films[0].next_steps[0].owner, 'maker');
    delete snapshot.films[0].next_steps[0].owner;
    const copy = join(root, 'snapshot.json');
    save(copy, snapshot);
    const replay = cli('--replay', copy);
    assert.deepEqual(hashes(dir), before);
    return [disk.due.filter(a => a.rule === 'queue_timeout').map(a => a.target),
      replay.due.filter(a => a.rule === 'next_step_due').map(a => a.target),
      [...disk.due, ...replay.due].filter(a => a.target === old.session_id).length];
  }
  assert.deepEqual(targets().slice(0, 2), [['old-lead'], ['old-lead']]);
  const result = replace();
  assert.deepEqual(targets(), [['new-lead'], ['new-lead'], 0]);
  success(result);
});

for (const [label, change] of Object.entries({
  'Opus 5.6': f => save(f.receipt, { ...digest, current_route: { model: 'claude-opus-5-6', harness: 'cc' } }),
  '制作同型号': f => appendFileSync(f.workers, JSON.stringify({ ...maker, model: 'openai/GPT-6.3-Astra', current_route: undefined })),
  '旧地址不符': f => { save(f.film, { ...readFilm(f.dir), director_session: 'other' });
    save(f.marker, { ...JSON.parse(read(f.marker)), film_sha256: sha256File(f.film) }); },
  '无标记': f => rmSync(f.marker),
  '修订断链': f => save(f.marker, { ...JSON.parse(read(f.marker)), revisions: [{ from_film_sha256: '0'.repeat(64),
    to_film_sha256: sha256File(f.film), reason: 'demo', at: new Date().toISOString(), sources: { board: { approved_sha256: '1'.repeat(64) } } }] }),
  '回执缺失': f => rmSync(f.receipt),
  '回执地址不符': f => save(f.receipt, { ...digest, session_id: 'other' }),
  '回执无路由': f => save(f.receipt, { ok: true, session_id: digest.session_id }),
  '未核实制作型号': f => appendFileSync(f.workers, JSON.stringify({ ...maker, current_route: undefined })),
  '已归档': f => save(f.receipt, { ...digest, archived: true }),
  '已开拍': f => save(join(f.dir, 'roll-ledger.jsonl'), { type: 'write_intent', revision: 'v1' }),
  '开拍锁占用': f => mkdirSync(join(f.dir, '.roll-ledger.lock')),
})) {
  test('SC3 拒绝且零写入：' + label, t => {
    const f = fixture(t);
    change(f);
    const before = hashes(f.dir);
    const result = f.replace();
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.deepEqual(hashes(f.dir), before);
  });
}

test('再次换导演保留链头和既有修订，损坏回执指纹后拒绝读取', t => {
  const f = fixture(t);
  success(f.replace());
  const first = JSON.parse(read(f.marker));
  save(f.receipt, { ...digest, session_id: 'third' });
  filmApi.replaceDirector({ filmDir: f.dir, from: 'new-lead', to: 'third', toDigest: f.receipt });
  const second = JSON.parse(read(f.marker));
  assert.equal(second.film_sha256, first.film_sha256);
  assert.deepEqual(second.revisions[0], first.revisions[0]);
  assert.equal(second.revisions[1].from_film_sha256, first.revisions[0].to_film_sha256);
  assert.equal(readLegacyMigration(f.dir).film_sha256, sha256File(f.film));
  second.revisions[0].sources.director_digest_sha256 = '';
  save(f.marker, second);
  assert.throws(() => readLegacyMigration(f.dir), /回执指纹/);
});

test('登记写入一半失败，回滚两个文件和追加的半行并释放开拍锁', t => {
  const f = fixture(t);
  const before = hashes(f.dir);
  const append = fs.appendFileSync;
  fs.appendFileSync = (file, data) => {
    assert.equal(file, f.workers);
    append(file, data.slice(0, 12));
    throw new Error('模拟空间不足');
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => filmApi.replaceDirector({ filmDir: f.dir, from: old.session_id, to: digest.session_id, toDigest: f.receipt }),
      /模拟空间不足/);
  } finally {
    fs.appendFileSync = append;
    syncBuiltinESMExports();
  }
  assert.deepEqual(hashes(f.dir), before);
  success(f.replace());
});

test('dispatch record 只记路由组时，按会话核实制作回执，不拿组名当实际型号', t => {
  const f = fixture(t);
  writeFileSync(f.workers, '');
  for (const [role, session_id] of [['lead', old.session_id], ['make', maker.session_id]]) {
    const receipt = { ok: true, session_id, route_source: { managed_by: 'model-group', model_group: 'video-' + role } };
    const result = success(runVs(['dispatch', 'record', '--film', f.dir, '--role', role,
      '--receipt', JSON.stringify(receipt), '--json']));
    assert.equal(result.record.model, undefined);
  }
  const before = hashes(f.dir);
  const proof = { ok: true, session_id: maker.session_id, current_route: maker.current_route };
  for (const invalid of [[], [{ ...proof, session_id: 'other' }], [{ ...proof, ok: false }],
    [{ ...proof, current_route: digest.current_route }], [proof, proof]]) {
    save(f.receipt, { ...digest, maker_digests: invalid });
    assert.equal(f.replace().status, 2);
    assert.deepEqual(hashes(f.dir), before);
  }
  save(f.receipt, { ...digest, maker_digests: [proof] });
  success(f.replace());
  assert.equal(readFilm(f.dir).director_session, digest.session_id);
});

test('没有开拍账本但新版 g0 已签时，干跑与正式操作均拒绝，原批准仍有效', t => {
  const f = fixture(t);
  const signing = createTestSigningEnv(f.root);
  const pack = join(f.dir, 'review', 'pack');
  mkdirSync(pack, { recursive: true });
  writeSyntheticPng(join(pack, 'board.png'), 64, 64, 'director');
  const request = success(signing.runVs(['gate', 'request', '--film', f.dir, '--gate', 'g0',
    '--pack', pack, '--video-model', 'minimax-h3', '--json']));
  assert.equal(request.request.production.legacy_migrate, true);
  success(signing.runVs(['gate', 'sign', '--request', request.request_path, '--decision', 'pass',
    '--words', '合成片开拍', '--json'], signing.envSign));
  const verify = () => success(signing.runVs(['gate', 'verify', '--film', f.dir, '--gate', 'g0', '--json']));
  verify();
  const before = hashes(f.dir);
  for (const dryRun of [false, true]) {
    assert.throws(() => filmApi.replaceDirector({ filmDir: f.dir, from: old.session_id, to: digest.session_id,
      toDigest: f.receipt, dryRun, env: signing.envVerify, pubPath: signing.pubPath }),
    { ruleCode: 'ACTIVE_PRODUCTION_G0' });
    assert.deepEqual(hashes(f.dir), before);
    verify();
  }
});
