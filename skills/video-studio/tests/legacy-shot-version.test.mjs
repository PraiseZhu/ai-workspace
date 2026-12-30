import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempEnv, FIXTURES_DIR, SKILL_ROOT } from './fixtures/helpers.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { runStep, snapshot } from './fixtures/legacy-v8/harness.mjs';
import { readLegacyMigration, readShots, sha256File } from '../scripts/lib/film.mjs';
import { DEFAULT_CHROME_PATH, publishRenderFile } from '../scripts/lib/render.mjs';
import { readOrders } from '../scripts/lib/audit.mjs';
import { verifyGate } from '../scripts/lib/approvals.mjs';

const asset = 'refs/approved/ref-01.png';
const reason = '替换本机场景';
function check(result, status = 0) {
  assert.equal(result.status, status, result.error || (result.stdout + result.stderr).slice(0, 900));
  return result.json;
}

function fixture(t) {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  const fx = buildLegacyV8Fixture(tmp.root);
  const dir = fx.filmDir;
  const run = (...args) => runStep(fx, 'vs', [...args, '--json'], { timeoutMs: args[0] === 'render' ? 240000 : 180000 });
  check(run('adopt', 'rebase', '--project', dir, '--character-map', fx.characterMapPath, '--board', fx.boardDir));
  const bump = (id = 'S35', ...flags) => run('adopt', 'shot-version', '--project', dir,
    '--shot', id, '--reason', reason, ...flags);
  const open = () => {
    const req = check(run('gate', 'request', '--film', dir, '--gate', 'g0', '--file', asset, '--video-model', 'minimax-h3'));
    check(runStep(fx, 'vs', ['gate', 'sign', '--request', req.request_path,
      '--decision', 'pass', '--words', '同意新版开拍', '--json'], { sign: true }));
  };
  const resume = () => check(run('resume', '--film', dir, '--by', 'BUILD', '--quote', '恢复全片制作'));
  const order = () => run('order', 'check', '--film', dir, '--est-videos', '1');
  const egress = () => run('egress', 'check', '--film', dir, '--asset', asset, '--service', 'mivo');
  return { fx, dir, run, bump, open, resume, order, egress };
}

test('SC1 试跑无写入，正式升版只改一镜并续接指纹', t => {
  const { dir, bump } = fixture(t);
  const before = snapshot(dir);
  const shots = readShots(dir);
  const prior = readLegacyMigration(dir);
  check(bump('S35', '--dry-run'));
  assert.deepEqual(snapshot(dir), before);
  check(bump());
  shots.find(s => s.id === 'S35').version++;
  assert.deepEqual(readShots(dir), shots);
  const { revisions } = readLegacyMigration(dir);
  assert.deepEqual(revisions.slice(0, -1), prior.revisions);
  const rev = revisions.at(-1);
  assert.equal(rev.type, 'shot-version');
  assert.equal(rev.reason, reason);
  assert.equal(rev.previous_files.shots_sha256, before['shots.json']);
  assert.equal(rev.updated_files.shots_sha256, sha256File(join(dir, 'shots.json')));
  rev.updated_files.bible_sha256 = rev.updated_files.shots_sha256;
  const marker = join(dir, 'legacy-migration.json');
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker)), revisions }));
  assert.throws(() => readLegacyMigration(dir), { ruleCode: 'INVALID_REVISION_CHAIN' });
});

test('SC3 开拍后升版须重签，手改无法承接', t => {
  const { fx, dir, bump, open, resume, order, egress } = fixture(t);
  open();
  resume();
  check(order());
  check(bump());
  const verify = () => verifyGate(dir, 'g0', { env: fx.env, pubPath: fx.signing.pubPath });
  assert.throws(verify, /FINGERPRINT_MISMATCH/);
  check(order(), 3);
  open();
  assert.equal(verify().version, 2);
  check(order());
  check(egress());
  const path = join(dir, 'shots.json');
  const data = JSON.parse(readFileSync(path));
  (data.shots ?? data).find(s => s.id === 'S35').version++;
  writeFileSync(path, JSON.stringify(data));
  for (const result of [order(), egress()]) {
    check(result, 3);
    assert.match(result.stdout + result.stderr, /FINGERPRINT_MISMATCH|REPLICA_MISMATCH/);
  }
  check(bump(), 2);
});

test('SC3 不存在、视频镜、非迁入片均拒绝且无写入', t => {
  const { dir, bump } = fixture(t);
  const before = snapshot(dir);
  check(bump('missing'), 2);
  check(bump('S01'), 2);
  assert.deepEqual(snapshot(dir), before);
  unlinkSync(join(dir, 'legacy-migration.json'));
  const ordinary = snapshot(dir);
  check(bump(), 2);
  assert.deepEqual(snapshot(dir), ordinary);
});

function oldRenderFiles(dir) {
  const old = join(dir, 'shots', 'S35', 'v1');
  const files = Object.entries(snapshot(old)).map(([path, sha]) => [path, sha, statSync(join(old, path)).mtimeMs]);
  assert.ok(files.length);
  return files;
}

test('SC2 先升版再开拍，旧签批继续有效，v1 文件内容和修改时间不变', t => {
  const { dir, fx, bump, open, resume, order, egress } = fixture(t);
  const before = oldRenderFiles(dir);
  check(bump());
  open();
  resume();
  check(order());
  check(egress());
  assert.deepEqual(oldRenderFiles(dir), before);
  const g1 = verifyGate(dir, 'g1', { env: fx.env, pubPath: fx.signing.pubPath });
  assert.deepEqual(g1.succession.find(item => item.path === 'shots.json').revisions, [1, 2]);
});

const HAS_DEPS =
  existsSync(join(SKILL_ROOT, 'node_modules', 'three', 'package.json')) &&
  existsSync(join(SKILL_ROOT, 'node_modules', 'puppeteer-core', 'package.json'));
const CHROME_PATH = (process.env.VIDEO_STUDIO_CHROME || '').trim() || DEFAULT_CHROME_PATH;
const HAS_CHROME = existsSync(CHROME_PATH);

const BROWSER_SKIP = !HAS_DEPS
  ? '跳过：技能目录缺 node_modules（在 skills/video-studio 运行 npm ci 后再跑）'
  : !HAS_CHROME
    ? `跳过：找不到 Chrome（${CHROME_PATH}，可用 VIDEO_STUDIO_CHROME 指定）`
    : false;

test('SC2 新场景写入 v2，第 14 段使用新版，v1 原封不动', { skip: BROWSER_SKIP }, t => {
  const { dir, fx, run, bump, open, resume, order, egress } = fixture(t);
  // 签批沙盒只复制脚本，渲染仍需使用本技能锁定的本机依赖。
  const modules = join(SKILL_ROOT, 'node_modules');
  symlinkSync(modules, join(fx.signing.sandboxRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  fx.env.VIDEO_STUDIO_CHROME = CHROME_PATH;
  // 渲染器用系统 ps 核对 Chrome 退出，保持夹具隔离的 PATH。
  const ps = ['/bin/ps', '/usr/bin/ps'].find(path => existsSync(path));
  if (ps && !existsSync(join(fx.safeBinDir, 'ps'))) symlinkSync(ps, join(fx.safeBinDir, 'ps'));
  const root = join(dir, 'shots', 'S35');
  const before = oldRenderFiles(dir);
  cpSync(join(FIXTURES_DIR, 'render', 'film', 'shots', 'R01', 'scene'), join(root, 'scene'), { recursive: true });
  check(bump());
  open();
  resume();
  check(order());
  check(egress());
  check(run('render', '--film', dir, '--shot', 'S35'));
  const path = 'shots/S35/v2/S35-render.mov';
  const sha = sha256File(join(dir, path));
  check(run('assemble', '--film', dir, '--board', fx.boardDir, '--segment', '14', '--min-free-bytes', '1'));
  const preview = readOrders(dir).findLast(row => row.type === 'preview' && row.segment === '14');
  assert.equal(preview.renders.length, 1);
  assert.equal(preview.renders[0].version, 2);
  assert.equal(preview.renders[0].path, path);
  assert.equal(preview.renders[0].sha256, sha);
  assert.deepEqual(oldRenderFiles(dir), before);
});

test('SC4 同版冲突指向迁入片升版入口', t => {
  const { dir } = fixture(t);
  const dest = join(dir, 'shots/S35/v1/S35-render.mov');
  const source = join(dir, 'new.mov');
  writeFileSync(source, '新内容');
  assert.throws(() => publishRenderFile(source, dest, { filmDir: dir, shot: 'S35' }),
    { ruleCode: 'RENDER_CONFLICT', message: /adopt shot-version --project \. --shot S35 --reason .*--dry-run/ });
});
