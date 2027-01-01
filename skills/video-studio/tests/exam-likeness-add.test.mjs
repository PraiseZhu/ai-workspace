import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep, snapshot } from './fixtures/legacy-v8/harness.mjs';
import { normalizeSuiteName } from '../scripts/lib/exam.mjs';
import { sha256File } from '../scripts/lib/film.mjs';
import { loadImage } from '../scripts/lib/qc-vision.mjs';

const read = p => JSON.parse(readFileSync(p));
const asset = 'g0-pack/person.png';
const series = '示例 系列/第一季';
const suite = normalizeSuiteName('likeness-' + series);
const sample = 'refs/sample-01.png';

function fixture(t) {
  const { root, cleanup } = createTempEnv();
  t.after(cleanup);
  const fx = buildLegacyV8Fixture(root);
  const dir = fx.filmDir;
  const lib = fx.videoLibraryDir;
  copyFileSync(new URL('../config/defects.json', import.meta.url), join(fx.signing.sandboxRoot, 'config/defects.json'));
  const filmPath = join(dir, 'film.json');
  const markerPath = join(dir, 'legacy-migration.json');
  const film = read(filmPath);
  film.series = series;
  film.style.anchor_sha256 = sha256File(join(dir, film.style.anchor_image));
  writeFileSync(filmPath, JSON.stringify(film));
  writeFileSync(markerPath, JSON.stringify({ ...read(markerPath), film_sha256: sha256File(filmPath) }));
  function cli(args, status = 0, code, sign = false) {
    const r = runStep(fx, 'vs', [...args, '--json'], { sign });
    assert.equal(r.status, status, (r.stdout + r.stderr).slice(0, 900));
    if (code) assert.equal(r.json.code, code);
    return r.json;
  }
  cli(['adopt', 'rebase', '--project', dir, '--character-map', fx.characterMapPath,
    '--board', fx.boardDir, '--reason', '更新合成定稿']);
  mkdirSync(join(dir, 'g0-pack'), { recursive: true });
  writeFileSync(join(dir, asset), readFileSync(join(dir, 'refs/approved/ref-01.png')));
  function sign(decision = 'pass') {
    const request = cli(['gate', 'request', '--film', dir, '--gate', 'g0', '--file', asset,
      '--file', 'bible.json', '--video-model', 'minimax-h3']);
    cli(['gate', 'sign', '--request', request.request_path, '--decision', decision, '--words', '合成片裁定'], 0, null, true);
  }
  function add(options = {}, status = 0, code) {
    const flags = { suite: 'likeness-' + series, film: dir, file: asset, id: 'face', basis: 'G0', 'has-defect': 'false', ...options };
    const before = status && snapshot(lib);
    const result = cli(['exam', 'add', ...Object.entries(flags).filter(([,v]) => v !== null)
      .flatMap(([k,v]) => ['--' + k, v])], status, code);
    if (status) assert.deepEqual(snapshot(lib), before);
    return result;
  }
  return { dir, lib, cli, add, sign, root };
}

test('迁入片签批后建卷、盲包、双路判卷与重考', t => {
  const { dir, lib, cli, add, sign, root } = fixture(t);
  const biblePath = join(dir, 'bible.json');
  const bible = read(biblePath);
  const indRefFile = 'refs/approved/ref-02.png';
  const ch01 = bible.characters.find(c => c.id === 'CH01');
  ch01.refs = [...(ch01.refs || []), { file: indRefFile, sha256: sha256File(join(dir, indRefFile)) }];
  writeFileSync(biblePath, JSON.stringify(bible));
  sign();
  const manifest = join(lib, 'data/exam-manifest.json');
  const other = { hands: { items: [] }, 'likeness-other': { items: [] } };
  mkdirSync(join(lib, 'data'), { recursive: true });
  writeFileSync(manifest, JSON.stringify({ schema: 1, suites: other }));
  const a = add({ crop: '1,2,8,9', character: 'CH01', note: '正面' });
  assert.equal(a.file, 'assets/exam/' + suite + '/face.png');
  const cropped = loadImage(join(lib, a.file));
  assert.deepEqual([cropped.width, cropped.height], [8, 9]);
  assert.equal(a.sha256, sha256File(join(lib, a.file)));
  assert.equal(a.source.sha256, sha256File(join(dir, asset)));
  assert.equal(a.source.file, asset);
  assert.deepEqual(a.source.crop, [1, 2, 8, 9]);
  assert.equal(a.source.approval_sha256, sha256File(join(dir, a.source.approval)));
  const ref = read(join(dir, 'film.json')).characters.find(c => c.refs).refs[0];
  const b = add({ file: ref.file, id: 'ref', character: 'CH01' });
  assert.equal(b.sha256, ref.sha256);
  writeFileSync(join(dir, 'decision.md'), '脸型走样');
  const c = add({ file: sample, id: 'drift', 'has-defect': 'true', basis: 'decision.md', character: 'CH01' });
  assert.equal(c.source.basis_sha256, sha256File(join(dir, 'decision.md')));
  const { [suite]: bank, ...rest } = read(manifest).suites;
  assert.deepEqual(rest, other);
  assert.equal(bank.items.length, 3);
  for (let i = 2; i <= 10; i += 1) {
    add({ file: sample, id: `drift-${i}`, 'has-defect': 'true', basis: 'decision.md', crop: `0,0,${10 + i},10`, character: 'CH01' });
  }
  const status = ['exam', 'status', '--suite', suite];
  cli(status, 2, 'NO_EXAM_RESULT');
  for (const [route, model] of [['video-qc', 'model-a'], ['video-qc-b', 'model-b']]) {
    const pack = cli(['exam', 'pack', '--suite', suite, '--film', dir]);
    const questions = read(join(pack.pack_dir, 'questions.json'));
    assert.ok(questions.character_settings.length);
    assert.doesNotMatch(JSON.stringify(questions), /has_defect|exam_item|g0_reference|ruling_drift/);
    const key = read(join(lib, 'data/qc-keys/exam', suite, pack.pack_id + '.json'));
    const sheet = join(root, 'sheet.json');
    const items = key.items.map(({ id, code, has_defect }) => ({
      id, code, hands: [], pass: !has_defect, defects: has_defect ? [{ type: 'character_drift', note: '走样' }] : [],
    }));
    writeFileSync(sheet, JSON.stringify({ schema: 1, pack_id: pack.pack_id, items }));
    cli(['exam', 'grade', '--suite', suite, '--route', route, '--verifier-model', model, '--vision', sheet]);
  }
  assert.equal(cli(status).status, 'trusted');
  const trust = () => read(join(lib, 'data/trust.json')).suites[suite];
  const old = trust().by_route;
  add({ id: 'whole' });
  assert.equal(trust().status, 'pending_retest');
  assert.deepEqual(trust().by_route, old);
  add({ id: 'anchor', file: 'refs/style-anchor.png' });
  add({ id: 'board', file: 'board/v8/board/image-0-0.png' });
  add({ id: 'bible', file: 'refs/approved/ref-02.png' });
});

test('拒绝未签、退回、未覆盖、签后改图、重号和重复内容', t => {
  const { add, sign, dir } = fixture(t);
  add({}, 3, 'G0_NOT_APPROVED');
  add({ 'has-defect': 'true' }, 3, 'G0_NOT_APPROVED');
  sign('change');
  add({}, 3, 'G0_NOT_APPROVED');
  sign();
  writeFileSync(join(dir, 'invalid.png'), 'not an image');
  add({ file: 'invalid.png', 'has-defect': 'true' }, 2, 'INVALID_IMAGE');
  add({ file: sample }, 3, 'UNAPPROVED_POSITIVE_SOURCE');
  for (const name of ['hands', 'grain', 'props']) add({ suite: name }, 3, 'UNSUPPORTED_EXAM_ADD_SUITE');
  add({ suite: 'likeness-other' }, 3, 'SERIES_MISMATCH');
  add({ basis: null, 'has-defect': 'true' }, 2, 'MISSING_FLAG_VALUE');
  add({ 'has-defect': '1' }, 2, 'INVALID_HAS_DEFECT');
  for (const crop of ['1,2,3', '0,0,0,1', '-1,0,1,1', '1,1,99,1']) add({ crop }, 2, 'INVALID_CROP');
  add();
  add({}, 3, 'EXAM_ITEM_EXISTS');
  add({ id: 'copy', 'has-defect': 'true' }, 3, 'EXAM_DUPLICATE_CONTENT');
  writeFileSync(join(dir, asset), readFileSync(join(dir, sample)));
  add({}, 3, 'UNAPPROVED_POSITIVE_SOURCE');
});

test('片内来源与资料库写入边界，拒收不改变目录', t => {
  const { add, sign, dir, lib, root } = fixture(t);
  sign();
  symlinkSync(join(dir, asset), join(dir, 'link.png'));
  add({ file: 'link.png' }, 3, 'EXAM_SOURCE_SYMLINK');
  add({ file: join(root, 'outside.png') }, 3, 'EXAM_SOURCE_OUTSIDE');
  add({ file: 'qc/pack.png' }, 3, 'EXAM_SOURCE_FORBIDDEN');
  add({ basis: 'link.png', 'has-defect': 'true' }, 3, 'EXAM_SOURCE_SYMLINK');
  for (const id of ['..', 'a/b', 'a..b']) add({ id }, 2, 'INVALID_ID');
  mkdirSync(join(lib, 'assets/exam'), { recursive: true });
  symlinkSync(dir, join(lib, 'assets/exam', suite), 'dir');
  add({}, 3, 'EXAM_TARGET_SYMLINK');
  assert.match(suite, /^likeness-[\w-]+$/);
});

test('负例依据区分裁定编号、文字和片内报告，验片图片仍拒收', t => {
  const { add, sign, dir, lib } = fixture(t);
  sign();
  const drift = { 'has-defect': 'true', file: sample };
  const rulings = ['PraiseZhu/ai-workspace#960', '2026/12/30', 'S01/v2', 'ruling-v1.2', '脸型/画风偏离'];
  for (const [i, basis] of rulings.entries()) {
    add({ ...drift, id: 'case-' + i, crop: '0,0,8,' + (i + 1), basis });
  }
  mkdirSync(join(dir, 'qc'), { recursive: true });
  const report = 'qc/report.json';
  writeFileSync(join(dir, report), JSON.stringify({ decision: '角色走样' }));
  add({ ...drift, id: 'report', basis: report });
  const { items } = read(join(lib, 'data/exam-manifest.json')).suites[suite];
  assert.deepEqual(items.slice(0, -1).map(i => i.source.basis), rulings);
  assert.ok(items.slice(0, -1).every(i => !Object.hasOwn(i.source, 'basis_sha256')));
  assert.equal(items.at(-1).source.basis_sha256, sha256File(join(dir, report)));
  add({ ...drift, basis: '../outside.md' }, 3, 'EXAM_SOURCE_OUTSIDE');
  add({ ...drift, basis: 'qc/missing.json' }, 2, 'INVALID_BASIS');
  symlinkSync(join(dir, report), join(dir, 'qc/link.json'));
  add({ ...drift, basis: 'qc/link.json' }, 3, 'EXAM_SOURCE_SYMLINK');
  add({ ...drift, file: 'qc/pack.png', basis: report }, 3, 'EXAM_SOURCE_FORBIDDEN');
});

test('迁入分镜只接受片内签批锁定的定稿原图', t => {
  const { dir, root, add, sign } = fixture(t);
  const base = 'review/film-roll/v8';
  mkdirSync(join(dir, 'review/film-roll'), { recursive: true });
  renameSync(join(dir, 'board/v8'), join(dir, base));
  const approval = join(dir, base, 'approved.json');
  const doc = read(approval);
  doc.frames.data[0].images[0].final = false;
  writeFileSync(approval, JSON.stringify(doc));
  const marker = join(dir, 'legacy-migration.json');
  const migration = read(marker);
  migration.revisions.findLast(r => r.sources?.board).sources.board.approved_sha256 = sha256File(approval);
  writeFileSync(marker, JSON.stringify(migration));
  sign();
  const file = base + '/board/image-13-0.png';
  assert.equal(add({ file }).source.type, 'g0_reference');
  const reject = path => add({ id: 'invalid', file: path }, 3, 'UNAPPROVED_POSITIVE_SOURCE');
  reject(base + '/board/image-0-0.png');
  const outside = join(root, 'board/image-13-0.png');
  mkdirSync(join(root, 'board'), { recursive: true });
  copyFileSync(join(dir, file), outside);
  reject(outside);
  copyFileSync(join(dir, sample), join(dir, file));
  reject(file);
  copyFileSync(outside, join(dir, file));
  writeFileSync(approval, JSON.stringify(doc) + ' ');
  reject(file);
  writeFileSync(approval, JSON.stringify(doc));
});
