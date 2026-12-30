import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256File } from '../scripts/lib/film.mjs';
import { REHEARSE_STEPS } from '../scripts/lib/rehearse.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { diffSnapshots, snapshot } from './fixtures/legacy-v8/harness.mjs';
import { FIXTURES_DIR } from './fixtures/helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(SKILL_ROOT, '..', '..');
const VS_BIN = join(SKILL_ROOT, 'scripts', 'vs.mjs');
const SHA256_RE = /^[0-9a-f]{64}$/;

function runCli(args, env = process.env) {
  const res = spawnSync(process.execPath, [VS_BIN, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  let json = null;
  const trimmed = String(res.stdout ?? '').trim();
  if (trimmed) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = null;
    }
  }
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', json };
}

function isInside(child, parent) {
  const c = existsSync(child) ? realpathSync(child) : resolve(child);
  const p = existsSync(parent) ? realpathSync(parent) : resolve(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
}

function withLegacyFixture(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = buildLegacyV8Fixture(dir);
  return { dir, fx };
}

function initTempGitRepo(rootDir) {
  const repoDir = join(rootDir, 'mock-repo');
  const scriptsDir = join(repoDir, 'skills', 'video-studio', 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(scriptsDir, 'vs.mjs'), '// v1\n', 'utf8');
  writeFileSync(join(repoDir, 'README.md'), '# mock\n', 'utf8');
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
  };
  const git = (...args) =>
    execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'rehearse-test@example.invalid');
  git('config', 'user.name', 'Rehearse Test');
  git('add', '.');
  git('commit', '-m', 'init scripts v1');
  const c1 = git('rev-parse', 'HEAD');
  return { repoDir, scriptsDir, git, c1 };
}

test('SC1 legacy-v8 夹具片跑 rehearse run：七步全过、报告指纹齐全、原片零改动、复制品隔离并已删、零网络调用，随后 verify 退出 0', (t) => {
  const { fx } = withLegacyFixture(t, 'vs-rehearse-sc1-');
  const beforeReal = snapshot(fx.filmDir);

  const runRes = runCli(['rehearse', 'run', '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(runRes.status, 0, `${runRes.stderr}\n${runRes.stdout}`);
  assert.equal(runRes.json?.ok, true);
  assert.ok(existsSync(runRes.json.report_path), '演练报告文件必须落盘');
  assert.match(runRes.json.report_sha256, SHA256_RE);
  assert.equal(sha256File(runRes.json.report_path), runRes.json.report_sha256);

  const report = runRes.json.report;
  assert.equal(report.passed, true);
  assert.equal(report.failed_step, null);
  assert.equal(report.network_calls, 0);
  assert.equal(fx.fakeGh.realNetworkCalls(), 0);

  // 七步依次通过，每步带命令、退出码 0、有效 SHA-256 产物指纹
  assert.equal(report.steps.length, REHEARSE_STEPS.length);
  for (let i = 0; i < REHEARSE_STEPS.length; i += 1) {
    const step = report.steps[i];
    assert.equal(step.index, i + 1);
    assert.equal(step.id, REHEARSE_STEPS[i].id);
    assert.equal(step.name, REHEARSE_STEPS[i].name);
    assert.equal(step.status, 'pass', `${step.id} 必须通过`);
    assert.equal(step.exit_code, 0, `${step.id} 退出码必须为 0`);
    assert.ok(typeof step.command === 'string' && step.command.length > 0, `${step.id} 必须记录命令`);
    assert.ok(Array.isArray(step.artifacts) && step.artifacts.length > 0, `${step.id} 必须记录产物指纹`);
    for (const art of step.artifacts) {
      assert.match(art.sha256, SHA256_RE, `${step.id} 产物 ${art.path} 须为 64 位 SHA-256`);
    }
  }

  // 报告记录片子 film.json 指纹和 skills/video-studio/scripts 所在提交
  assert.equal(report.film.film_json_sha256, sha256File(join(fx.filmDir, 'film.json')));
  assert.equal(report.film.legacy_migrated, true);
  assert.match(report.scripts.commit, /^[0-9a-f]{40}$/);
  assert.match(report.scripts.tree_sha256, SHA256_RE);

  // 真实（夹具）片子目录前后逐文件 SHA-256 完全一致
  const afterReal = snapshot(fx.filmDir);
  const diff = diffSnapshots(beforeReal, afterReal);
  assert.equal(diff.identical, true, JSON.stringify(diff));
  assert.equal(report.real_film_snapshot.identical, true);
  assert.equal(report.real_film_snapshot.before_manifest_sha256, report.real_film_snapshot.after_manifest_sha256);
  assert.deepEqual(report.real_film_snapshot.files_before, beforeReal);
  assert.deepEqual(report.real_film_snapshot.files_after, afterReal);

  // 复制品不在 VIDEO_STUDIO_FILMS_ROOT 或默认根目录下，且跑完已删除
  assert.equal(report.copy.outside_films_root, true);
  assert.equal(isInside(report.copy.path, fx.root), false, '复制品不得位于 VIDEO_STUDIO_FILMS_ROOT 内');
  assert.equal(isInside(report.copy.path, fx.filmDir), false, '复制品不得位于原片目录内');
  assert.equal(isInside(report.copy.path, join(fx.fakeHome, 'Movies')), false);
  assert.equal(report.copy.cleaned_up, true);
  assert.equal(existsSync(report.copy.path), false, '演练结束后复制品临时目录必须已删除');

  // 紧接着 verify 退出 0
  const verifyRes = runCli(['rehearse', 'verify', '--film', fx.filmDir, '--json'], fx.env);
  assert.equal(verifyRes.status, 0, `${verifyRes.stderr}\n${verifyRes.stdout}`);
  assert.equal(verifyRes.json?.ok, true);
  assert.equal(verifyRes.json?.status, 'verified');
});

test('SC1 含本机渲染镜（Mode C，第 14 段 S35）的段也能完整跑通七步且原片零改动', (t) => {
  const { fx } = withLegacyFixture(t, 'vs-rehearse-modec-');
  const beforeReal = snapshot(fx.filmDir);

  const runRes = runCli(['rehearse', 'run', '--film', fx.filmDir, '--segment', '14', '--json'], fx.env);
  assert.equal(runRes.status, 0, `${runRes.stderr}\n${runRes.stdout}`);
  assert.equal(runRes.json?.report?.passed, true);
  assert.equal(runRes.json?.report?.selection?.segment, '14');
  assert.equal(runRes.json?.report?.selection?.has_mode_c, true);
  assert.equal(runRes.json?.report?.steps?.length, 7);
  assert.equal(diffSnapshots(beforeReal, snapshot(fx.filmDir)).identical, true);
  assert.equal(existsSync(runRes.json.report.copy.path), false);
});

test('SC2 七步里任一步失败时：该步记失败、整体不通过、后续步骤不跑、复制品已清理、verify 退出 2', { concurrency: 4 }, async (t) => {
  const { dir, fx } = withLegacyFixture(t, 'vs-rehearse-fail-shared-');
  const beforeReal = snapshot(fx.filmDir);

  await Promise.all(
    REHEARSE_STEPS.map((stepDef, i) =>
      t.test(`第 ${i + 1} 步 ${stepDef.id}（${stepDef.name}）失败即停`, () => {
        const subStateDir = join(dir, `state-${stepDef.id}`);
        mkdirSync(subStateDir, { recursive: true });
        const subEnv = { ...fx.env, VIDEO_STUDIO_STATE_DIR: subStateDir };
        const failEnv = { ...subEnv, VIDEO_STUDIO_REHEARSE_FAIL_STEP: stepDef.id };

        const runRes = runCli(['rehearse', 'run', '--film', fx.filmDir, '--json'], failEnv);
        assert.equal(runRes.status, 2, `${stepDef.id} 失败应退出 2，实际 ${runRes.status}\n${runRes.stdout}\n${runRes.stderr}`);
        assert.equal(runRes.json?.ok, false);

        const report = runRes.json.report;
        assert.equal(report.passed, false);
        assert.equal(report.failed_step, stepDef.id);
        assert.equal(report.steps.length, i + 1, `${stepDef.id} 之后的步骤不得执行`);
        for (let prev = 0; prev < i; prev += 1) {
          assert.equal(report.steps[prev].status, 'pass');
          assert.equal(report.steps[prev].exit_code, 0);
        }
        const failed = report.steps[i];
        assert.equal(failed.id, stepDef.id);
        assert.equal(failed.status, 'fail');
        assert.notEqual(failed.exit_code, 0);

        // 失败后同样保证复制品已删且真实片子目录不变
        assert.equal(existsSync(report.copy.path), false);
        assert.equal(diffSnapshots(beforeReal, snapshot(fx.filmDir)).identical, true);

        // verify 必须退出 2 并写明原因
        const verifyRes = runCli(['rehearse', 'verify', '--film', fx.filmDir, '--json'], subEnv);
        assert.equal(verifyRes.status, 2, verifyRes.stdout);
        assert.equal(verifyRes.json?.ok, false);
        assert.match(verifyRes.json?.reason || '', /未通过|失败/);
      }),
    ),
  );
});

test('SC2 rehearse verify 各类正反判定：缺报告/film.json 变更/脚本提交前进/非迁入新片免重演', (t) => {
  const { dir, fx } = withLegacyFixture(t, 'vs-rehearse-verify-');
  const mock = initTempGitRepo(dir);

  // 1) 需要演练（迁入旧片）却没有报告 → exit 2
  const missingRes = runCli(
    ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(missingRes.status, 2, missingRes.stdout);
  assert.equal(missingRes.json?.status, 'missing_report');
  assert.match(missingRes.json?.reason || '', /找不到演练报告/);

  // 2) 跑通演练（记下 mock 仓提交 c1），立即 verify → exit 0
  const runRes = runCli(
    ['rehearse', 'run', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(runRes.status, 0, `${runRes.stderr}\n${runRes.stdout}`);
  assert.equal(runRes.json.report.scripts.commit, mock.c1);

  const okRes = runCli(
    ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(okRes.status, 0, okRes.stdout);
  assert.equal(okRes.json?.status, 'verified');

  // 3) 仓库里改无关文件（不碰 skills/video-studio/scripts）→ verify 仍退出 0
  writeFileSync(join(mock.repoDir, 'README.md'), '# unrelated change\n', 'utf8');
  mock.git('add', 'README.md');
  mock.git('commit', '-m', 'docs: unrelated');
  const unrelatedRes = runCli(
    ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(unrelatedRes.status, 0, unrelatedRes.stdout);
  assert.equal(unrelatedRes.json?.status, 'verified');

  // 4) 新建一部非迁入新片（无 legacy-migration.json 且无 film.json 迁入标记），脚本未改动 → exit 0 且写明不需要演练
  const freshFilmDir = join(dir, 'fresh-new-film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), freshFilmDir, { recursive: true });
  const freshOkRes = runCli(
    ['rehearse', 'verify', '--film', freshFilmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(freshOkRes.status, 0, freshOkRes.stdout);
  assert.equal(freshOkRes.json?.ok, true);
  assert.equal(freshOkRes.json?.required, false);
  assert.equal(freshOkRes.json?.status, 'not_required');
  assert.match(freshOkRes.json?.reason || '', /不需要演练/);

  // 5) 改动旧片 film.json（指纹变化）→ verify 退出 2 并写明 film.json 指纹不符
  const filmJsonPath = join(fx.filmDir, 'film.json');
  const originalFilmJson = readFileSync(filmJsonPath, 'utf8');
  const modifiedFilm = JSON.parse(originalFilmJson);
  modifiedFilm.title = '合成迁入旧片（改过配置）';
  writeFileSync(filmJsonPath, `${JSON.stringify(modifiedFilm, null, 2)}\n`, 'utf8');

  const filmMismatchRes = runCli(
    ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(filmMismatchRes.status, 2, filmMismatchRes.stdout);
  assert.match(filmMismatchRes.json?.reason || '', /film\.json 指纹/);

  // 还原 film.json 确认恢复通过
  writeFileSync(filmJsonPath, originalFilmJson, 'utf8');
  const restoredRes = runCli(
    ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(restoredRes.status, 0, restoredRes.stdout);

  // 6) skills/video-studio/scripts 在报告提交之后有新提交 → 旧片与新片 verify 都退出 2
  writeFileSync(join(mock.scriptsDir, 'vs.mjs'), '// v2 change\n', 'utf8');
  mock.git('add', 'skills/video-studio/scripts/vs.mjs');
  mock.git('commit', '-m', 'feat: update scripts');

  const staleScriptsLegacy = runCli(
    ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(staleScriptsLegacy.status, 2, staleScriptsLegacy.stdout);
  assert.match(staleScriptsLegacy.json?.reason || '', /skills\/video-studio\/scripts.*改动/);

  const staleScriptsFresh = runCli(
    ['rehearse', 'verify', '--film', freshFilmDir, '--repo-root', mock.repoDir, '--json'],
    fx.env,
  );
  assert.equal(staleScriptsFresh.status, 2, staleScriptsFresh.stdout);
  assert.equal(staleScriptsFresh.json?.required, true);
  assert.equal(staleScriptsFresh.json?.status, 'missing_report');

  // 7) 篡改报告（少一步 / 非零网络调用 / 原片快照不一致）→ verify 一律退出 2
  const tamperedReportPath = join(dir, 'tampered-report.json');
  const baseReport = JSON.parse(readFileSync(runRes.json.report_path, 'utf8'));
  const latestCommit = mock.git('rev-parse', 'HEAD');
  baseReport.scripts.commit = latestCommit;
  delete baseReport.scripts.tree_sha256;
  for (const mutate of [
    (r) => { r.steps = r.steps.slice(0, 6); },
    (r) => { r.network_calls = 1; },
    (r) => { r.real_film_snapshot.identical = false; },
    (r) => { r.copy.cleaned_up = false; },
  ]) {
    const copy = structuredClone(baseReport);
    mutate(copy);
    writeFileSync(tamperedReportPath, `${JSON.stringify(copy, null, 2)}\n`, 'utf8');
    const badRes = runCli(
      ['rehearse', 'verify', '--film', fx.filmDir, '--repo-root', mock.repoDir, '--report', tamperedReportPath, '--json'],
      fx.env,
    );
    assert.equal(badRes.status, 2, badRes.stdout);
    assert.equal(badRes.json?.ok, false);
  }
});

test('SC3 build-accept/SKILL.md、film-roll/SKILL.md 与 docs/rehearse.md 覆盖开拍前演练与核验口径', () => {
  const buildAccept = readFileSync(join(REPO_ROOT, 'skills', 'build-accept', 'SKILL.md'), 'utf8');
  const g0Line = buildAccept.split('\n').find((line) => line.includes('**开拍（g0）**')) || '';
  assert.ok(g0Line.length > 0, 'build-accept/SKILL.md 缺少开拍（g0）一步');
  assert.ok(g0Line.includes('vs.mjs intent check --film <目录> --gate g0'));
  assert.ok(g0Line.includes('vs.mjs rehearse verify --film <目录>'));
  assert.ok(g0Line.indexOf('rehearse verify') > g0Line.indexOf('intent check'), 'rehearse verify 应在 intent check 之后');
  assert.match(g0Line, /退出码 0 才签/);
  assert.match(g0Line, /退出码 2 退回主控/);

  const filmRoll = readFileSync(join(REPO_ROOT, 'skills', 'film-roll', 'SKILL.md'), 'utf8');
  assert.ok(filmRoll.includes('vs.mjs rehearse run --film <目录>'));
  assert.match(filmRoll, /\[视频\] 开拍交定稿/);
  assert.match(filmRoll, /演练报告路径.*SHA-256/);

  const doc = readFileSync(join(REPO_ROOT, 'skills', 'video-studio', 'docs', 'rehearse.md'), 'utf8');
  for (const must of [
    '旧片迁入新流程',
    'skills/video-studio/scripts',
    'rehearse run',
    'rehearse verify',
    'fake_generate',
    'import',
    'endpoint_qc',
    'repair',
    'likeness_exam',
    'segment_preview',
    'assemble',
    'VIDEO_STUDIO_FILMS_ROOT',
    'film_json_sha256',
    'real_film_snapshot',
    'network_calls',
  ]) {
    assert.ok(doc.includes(must), `docs/rehearse.md 缺少「${must}」`);
  }
});
