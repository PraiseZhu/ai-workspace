import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runVs } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { skipIfCiMissingFfmpeg } from './fixtures/qc/make-fixtures.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv } from './fixtures/vision/make-vision.mjs';
import { createImage, loadImage, writePng } from '../scripts/lib/qc-vision.mjs';
import { sha256File } from '../scripts/lib/film.mjs';

const save = (path, data) => writeFileSync(path, JSON.stringify(data));
function check(res, status = 0, code) {
  const output = res.stderr + res.stdout;
  assert.equal(res.status, status, output.slice(0, 700));
  if (code) assert.match(output, new RegExp(code));
}

function fixture(t) {
  const e = setupVisionEnv('vs-endpoint-', []);
  t.after(e.cleanup);
  const dir = e.filmDir;
  const shots = readJson(join(dir, 'shots.json'));
  const shot = shots.shots[0];
  const images = [];
  const orders = join(dir, 'orders.jsonl');
  writeFileSync(orders, '');
  const paths = {};
  for (const [slot, rgb] of [['first', [64, 48, 40]], ['last', [154, 180, 206]]]) {
    const img = createImage(320, 180);
    for (let i = 0; i < img.data.length; i += 3) img.data.set(rgb, i);
    const file = slot + '.png';
    const ref = join(dir, 'v1', 'board', file);
    writePng(ref, img);
    paths[slot] = join(dir, file);
    copyFileSync(ref, paths[slot]);
    const sha256 = sha256File(ref);
    images.push({ file, sha256 });
    shot.targets[slot === 'first' ? 'hero_image' : 'last_image'] = 'v1/board/' + file;
    appendFileSync(orders, JSON.stringify({ type:'collect', source:'collect', slot, shot:'S06',
      step: slot === 'first' ? 'upscale_4k' : 'polish_sunburst', path:file, sha256 }) + '\n');
  }
  Object.assign(shot.targets, { avg_luma:50, warmth_rb:1.6 });
  save(join(dir, 'shots.json'), shots);
  const approved = join(dir, 'v1', 'approved.json');
  save(approved, { frames:{ data:[{ id:'S06', images }] } });
  save(join(dir, 'legacy-migration.json'), { sources:{ board:{ approved_sha256:sha256File(approved) } } });
  const run = (...args) => runVs([...args, '--film', dir, '--shot', 'S06', '--json'], e.env);
  const qc = (n, ...args) => run('qc-program', '--attempt', String(n), ...args);
  const pack = (n, kind, ...args) => run('qc', 'pack', '--attempt', String(n), '--kind', kind, ...args);
  const path = (n, file) => join(dir, 'qc', 'S06', 'v' + n, file);
  const key = n => readJson(keyPath(e.libDir, 'synth-film', 'S06', n));
  return { ...e, ...paths, dir, shots, approved, orders, run, qc, pack, path, key };
}

test('SC1 首尾独立验片，盲包和报告绑定同一原图', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  for (const [n, slot] of [[1,'first'], [2,'last']]) {
    const image = f[slot];
    check(f.qc(n, '--image', image));
    const program = readJson(f.path(n, 'program.json'));
    assert.equal(program.endpoint, slot);
    assert.equal(program.reference.sha256, sha256File(image));
    assert.deepEqual(program.checks.ref_stats.reference, program.reference);
    assert.ok(!program.vision_questions.some(q => q.id === 'ref_stats'));
    check(f.pack(n, 'keyframe', '--image', image, '--endpoint', slot));
    const key = f.key(n);
    assert.equal(key.endpoint, slot);
    assert.equal(key.reference.source_sha256, sha256File(image));
    const vision = join(f.root, 'answers.json');
    save(vision, perfectVision(key));
    for (const [route, model] of [['video-qc','claude-opus-5-5'], ['video-qc-b','gemini-4-neon']]) {
      check(f.run('qc','record','--attempt',String(n),'--vision',vision,'--route',route,'--verifier-model',model));
    }
    check(f.run('qc','report','--attempt',String(n)));
    const report = readJson(f.path(n, 'report.json'));
    assert.equal(report.endpoint, slot);
    assert.deepEqual(report.reference, key.reference);
    save(f.path(n, 'program.json'), { ...program, endpoint:'changed', auto_pass:true });
    check(f.run('qc','report','--attempt',String(n)));
    assert.ok(readJson(f.path(n,'report.json')).needs_human.includes('program'));
  }
  const dark = join(f.dir, 'cand.png');
  writePng(dark, createImage(320, 180, 20));
  const args = ['--image', dark, '--endpoint', 'last'];
  check(f.qc(3, ...args));
  check(f.pack(3, 'keyframe', ...args));
  const ref = f.path(3, 'pack/reference-ref_stats.png');
  assert.equal(loadImage(ref).data[0], 154);
  assert.equal(f.key(3).reference.pack_sha256, sha256File(ref));
  neutral(f, 3);
});

function neutral(f, n) {
  const q = readJson(f.path(n, 'pack/questions.json')).questions.find(q => q.source === 'program.vision.ref_stats');
  assert.ok(q);
  assert.doesNotMatch(q.question, /\d|容差|超出|程序|偏差|差得明显|判定/);
}

test('SC1 拒绝矛盾、未知、错镜、无尾图、换输入、换参考与非法参数', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  const img = ['--image', f.last];
  check(f.qc(1, ...img, '--endpoint','first'), 3, 'ENDPOINT_MISMATCH');
  check(f.qc(1, ...img, '--endpoint','bad'), 2, 'INVALID_ENDPOINT');
  check(f.qc(1, '--video', f.last, '--endpoint','last'), 2, 'INVALID_ENDPOINT');
  check(f.pack(1,'transition','--endpoint','first'), 2, 'INVALID_ENDPOINT');
  const unknown = join(f.dir, 'cand.png');
  writePng(unknown, createImage(320, 180, 99));
  check(f.qc(1, '--image',unknown), 3, 'ENDPOINT_UNKNOWN');
  check(f.qc(1, ...img));
  check(f.pack(1,'keyframe','--image',f.first), 3, 'ENDPOINT_MISMATCH');
  check(f.pack(1,'keyframe','--image',unknown,'--endpoint','last'), 3, 'PROGRAM_INPUT_MISMATCH');
  copyFileSync(f.last, f.first);
  check(f.qc(2, '--image',f.first), 3, 'ENDPOINT_MISMATCH');
  appendFileSync(f.orders, JSON.stringify({source:'import',shot:'S07',sha256:sha256File(unknown)})+'\n');
  check(f.qc(2, '--image',unknown,'--endpoint','last'), 3, 'ENDPOINT_MISMATCH');
  const tail = join(f.dir, 'v1/board/last.png');
  copyFileSync(unknown, tail);
  check(f.qc(2, ...img), 3, 'REFERENCE_SHA_MISMATCH');
  copyFileSync(f.last, tail);
  const outside = join(f.root,'external.png');
  copyFileSync(tail, outside);
  unlinkSync(tail);
  symlinkSync(outside, tail);
  check(f.qc(2, ...img), 3, 'REFERENCE_SHA_MISMATCH');
  unlinkSync(tail);
  copyFileSync(f.last, tail);
  appendFileSync(f.approved, ' ');
  check(f.qc(2, ...img), 3, 'REFERENCE_SHA_MISMATCH');
  delete f.shots.shots[0].targets.last_image;
  save(join(f.dir,'shots.json'), f.shots);
  check(f.qc(2, ...img, '--endpoint','last'), 3, 'NO_LAST_REFERENCE');
});

test('SC3 整段均值落在双端区间内，偏色仍出中性双图题', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  for (const n of [1,2]) {
    const video = join(f.dir, n+'.mp4');
    const input = n === 1 ? ['-loop','1','-t','1','-i',f.first,'-loop','1','-t','1','-i',f.last,
      '-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0'] : ['-f','lavfi','-i','color=white:s=320x180:d=2'];
    execFileSync('ffmpeg', ['-v','error', ...input, '-pix_fmt','yuv420p',video]);
    check(f.qc(n, '--video',video, '--expected-frames','50','--cuts','25'));
    const p = readJson(f.path(n, 'program.json'));
    assert.equal(p.checks.ref_stats.mode, 'dual_endpoint_range');
    assert.deepEqual(p.checks.ref_stats.references.map(r => r.sha256), [f.first,f.last].map(x => sha256File(x)));
    assert.equal(p.vision_questions.some(q => q.id === 'ref_stats'), n === 2);
    check(f.pack(n,'video','--video',video));
    if (n === 2) {
      neutral(f,n);
      const pair = loadImage(f.path(n,'pack/reference-ref_stats.png'));
      assert.equal(pair.data[0],64);
      assert.equal(pair.data.at(-3),154);
      appendFileSync(join(f.dir,'v1/board/first.png'),'x');
      check(f.pack(n,'video','--video',video,'--force'), 3, 'REFERENCE_SHA_MISMATCH');
    }
  }
});

test('SC2/SC4 下单按槽位和最新报告核验，旧首图兼容，拒收不记账', t => {
  const f = fixture(t);
  unlinkSync(join(f.dir, "legacy-migration.json"));
  const signing = createTestSigningEnv(f.root, f.env);
  grantSignedBudget(f.dir, signing, { gate:'g1', images:40, videos:10, videoSec:50, videoModel:'minimax-h3' });
  const sha = sha256File(f.first);
  const tail = sha256File(f.last);
  appendFileSync(f.orders, JSON.stringify({source:'collect',step:'upscale_4k',slot:'first',sha256:sha,input_sha:tail})+'\n');
  const contract = signing.runVs(['contract','--film',f.dir,'--shot','S06','--json']);
  check(contract);
  const {contract_sha256} = JSON.parse(contract.stdout);
  function report(n, digest, slot, result = 'pass') {
    mkdirSync(f.path(n,''), {recursive:true});
    save(f.path(n,'report.json'), { schema:1, shot:'S06', kind:'keyframe', result, contract_sha256,
      inputs:[{sha256:digest}], ...(slot && {endpoint:slot, reference:{endpoint:slot,
        source:'v1/board/'+slot+'.png', source_sha256:digest}}) });
  }
  let version = 0;
  function order(input, last, code) {
    const before = readFileSync(f.orders,'utf8');
    version++;
    const res = signing.runVs(['order','add','--film',f.dir,'--shot','S06','--order','video'+version,
      '--step','video','--input',input,'--last',last,'--version',String(version),'--maker-model','gpt-test',
      '--video-model','minimax-h3','--capability','mivo.video.minimax-h3','--json']);
    check(res, code ? 3 : 0, code);
    if (code) assert.equal(readFileSync(f.orders,'utf8'),before);
  }
  report(1,sha);
  order(f.first,f.first,'ENDPOINT_MISMATCH');
  order(f.first,f.last,'INPUT_NOT_PASSED');
  const other = join(f.dir,'unknown.png');
  writePng(other,createImage(320,180,45));
  order(f.first,other,'NO_LINEAGE');
  report(2,tail,'last');
  order(f.first,f.last);
  report(3,sha,'first');
  order(f.first,f.last);
  order(f.last,f.first,'ENDPOINT_MISMATCH');
  report(4,tail,'last','fail');
  order(f.first,f.last,'INPUT_NOT_PASSED');
  report(5,tail,'last');
  appendFileSync(join(f.dir,'v1/board/last.png'),'x');
  order(f.first,f.last,'REFERENCE_CHANGED');
});

test('SC1 迁入修订保留的非分镜参考图不套用其他目录的定稿摘要', t => {
  if (skipIfCiMissingFfmpeg(t)) return;
  const f = fixture(t);
  const ref = 'refs/keyframes/S06.png';
  mkdirSync(join(f.dir, 'refs/keyframes'), { recursive:true });
  copyFileSync(f.first, join(f.dir, ref));
  f.shots.shots[0].targets.hero_image = ref;
  save(join(f.dir, 'shots.json'), f.shots);
  save(join(f.dir, 'legacy-migration.json'), {
    revisions:[{ sources:{ board:{ approved_sha256:sha256File(f.approved) } } }],
  });
  check(f.qc(1, '--image', f.first));
  check(f.pack(1, 'keyframe', '--image', f.first));
  assert.equal(f.key(1).reference.source, ref);
  assert.equal(f.key(1).reference.source_sha256, sha256File(f.first));
  unlinkSync(f.approved);
  check(f.qc(2, '--image', f.last), 3, 'REFERENCE_SHA_MISMATCH');
});

test('SC1 先拒绝母版输入，再解析静帧端点', t => {
  const f = fixture(t);
  const image = join(f.dir, 'edit', 'cand.png');
  writePng(image, createImage(320, 180, 87));
  check(f.qc(1, '--image', image), 3, 'RAW_CLIP_ONLY');
  check(f.qc(1, '--image', f.first, '--role', 'master'), 3, 'RAW_CLIP_ONLY');
});

for (const kind of ['keyframe', 'video']) {
  test('SC1/3 双端镜头先出包仍记录例外原因和参考指纹 ' + kind, t => {
    if (skipIfCiMissingFfmpeg(t)) return;
    const f = fixture(t);
    const video = join(f.dir, 'raw.mp4');
    if (kind === 'video') {
      execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=white:s=320x180:d=1',video]);
    }
    const args = kind === 'video' ? ['--video',video] : ['--image', f.last];
    check(f.pack(1, kind, ...args), 3, 'MISSING_PROGRAM');
    check(f.pack(1, kind, ...args, '--no-program', '先出包'));
    const key = f.key(1);
    assert.equal(key.no_program_reason, '先出包');
    assert.equal(key.program_sha256, null);
    if (kind === 'video') {
      assert.deepEqual(key.references.map(r => r.sha256), [sha256File(f.first), sha256File(f.last)]);
    } else {
      assert.equal(key.endpoint, 'last');
      assert.equal(key.reference.source_sha256, sha256File(f.last));
    }
    save(f.path(1, 'program.json'), { kind, shot:'S06', attempt:1, pass:true, auto_pass:true });
    check(f.pack(1, kind, ...args, '--no-program', '先出包', '--force'), 3,
      kind === 'video' ? 'REFERENCE_MISMATCH' : 'ENDPOINT_MISMATCH');
  });
}
