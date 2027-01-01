import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  statSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { sha256Buffer, sha256File, sha256Json } from '../scripts/lib/film.mjs';
import { diffDirectorySnapshots, snapshotDirectory } from '../scripts/lib/rehearse.mjs';
import {
  REPLICA_REPORT_SCHEMA,
  classifyFilmHostSavepointDiffs,
  collectFilmGitBaselineRefs,
  runReplica,
  serializeReplicaReport,
  verifyReplica,
} from '../scripts/lib/replica.mjs';
import { buildLegacyV8Fixture } from './fixtures/legacy-v8/build.mjs';
import { diffSnapshots, snapshot } from './fixtures/legacy-v8/harness.mjs';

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
  if (!parent) return false;
  const c = existsSync(child) ? realpathSync(child) : resolve(child);
  const p = existsSync(parent) ? realpathSync(parent) : resolve(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : `${p}${sep}`);
}

function withLegacyFixture(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = buildLegacyV8Fixture(dir);
  const stateDir = join(dir, 'real-state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'sentinel.txt'), 'unchanged\n', 'utf8');
  const env = {
    ...fx.env,
    VIDEO_STUDIO_STATE_DIR: stateDir,
    VIDEO_STUDIO_FILMS_ROOT: dirname(fx.filmDir),
  };
  return { dir, fx, stateDir, env };
}

function initTempGitRepo(rootDir, { copyRealScripts = true } = {}) {
  const repoDir = join(rootDir, copyRealScripts ? 'mock-repo' : 'mismatch-repo');
  const scriptsDir = join(repoDir, 'skills', 'video-studio', 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  if (copyRealScripts) {
    cpSync(join(SKILL_ROOT, 'scripts'), scriptsDir, {
      recursive: true,
      filter: (src) => !src.includes('__pycache__') && !src.endsWith('.DS_Store'),
    });
  } else {
    writeFileSync(join(scriptsDir, 'vs.mjs'), '// older version without replica\n', 'utf8');
  }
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
  git('config', 'user.email', 'replica-test@example.invalid');
  git('config', 'user.name', 'Replica Test');
  git('add', '.');
  git('commit', '-m', 'init scripts v1');
  const c1 = git('rev-parse', 'HEAD');
  return { repoDir, scriptsDir, git, c1 };
}

test('SC1 replica 夹具：相对路径、期望退出 2、写批准库三步通过且仅写复制品；真实目录零改动；复制品已删；任一步不符整体不通过', (t) => {
  const { dir, fx, stateDir, env } = withLegacyFixture(t, 'vs-replica-sc1-');

  const beforeFilm = snapshot(fx.filmDir);
  const beforeApprovals = snapshot(fx.approvalsDir);
  const beforeLib = snapshot(fx.videoLibraryDir);
  const beforeState = snapshot(stateDir);

  const planPath = join(dir, 'plan-pass.json');
  writeFileSync(
    planPath,
    JSON.stringify(
      {
        name: 'SC1 三步通过夹具',
        steps: [
          {
            id: 'rel-request',
            name: '带相对路径参数的 gate request',
            argv: ['gate', 'request', '--film', '.', '--gate', 'scope', '--file', 'film.json', '--note', 'replica-sc1', '--json'],
            expect_exit: 0,
          },
          {
            id: 'expect-exit-2',
            name: '期望退出 2 的 gate verify g3',
            argv: ['gate', 'verify', '--film', '.', '--gate', 'g3', '--json'],
            expect_exit: 2,
          },
          {
            id: 'write-approval',
            name: '写入复制品批准库的 gate sign',
            argv: [
              'gate',
              'sign',
              '--request',
              'approvals/requests/scope-v29.json',
              '--decision',
              'pass',
              '--words',
              'SC1 复制品测试签发',
              '--film',
              '.',
              '--json',
            ],
            expect_exit: 0,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  const res = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', planPath, '--test-key', '--json'], env);
  assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`);
  assert.equal(res.json?.ok, true);
  assert.ok(existsSync(res.json.report_path), '报告文件须落盘');
  assert.match(res.json.report_sha256, SHA256_RE);
  assert.equal(sha256File(res.json.report_path), res.json.report_sha256);
  assert.ok(
    isInside(res.json.report_path, join(stateDir, 'replica', 'films')),
    '默认报告须写在状态目录 replica/films/<代号>/ 下',
  );

  const report = res.json.report;
  assert.equal(report.schema, REPLICA_REPORT_SCHEMA);
  assert.equal(report.passed, true);
  assert.deepEqual(report.failure_reasons, []);

  // 复制品根不在片子根、默认根、真实批准库、素材库和状态目录下
  assert.equal(report.copy.outside_forbidden_roots, true);
  assert.equal(isInside(report.copy.path, fx.filmDir), false);
  assert.equal(isInside(report.copy.path, dirname(fx.filmDir)), false);
  assert.equal(isInside(report.copy.path, fx.approvalsDir), false);
  assert.equal(isInside(report.copy.path, fx.videoLibraryDir), false);
  assert.equal(isInside(report.copy.path, stateDir), false);
  assert.equal(report.copy.cleaned_up, true);
  assert.equal(existsSync(report.copy.path), false, '复制品跑完必须已删除');

  // 三步逐步记录 argv、退出码、期望退出码、输出指纹及 JSON 摘要
  assert.equal(report.steps.length, 3);
  assert.deepEqual(report.steps[0].argv, ['gate', 'request', '--film', '.', '--gate', 'scope', '--file', 'film.json', '--note', 'replica-sc1', '--json']);
  assert.equal(report.steps[0].exit_code, 0);
  assert.equal(report.steps[0].expected_exit_code, 0);
  assert.equal(report.steps[0].passed, true);
  assert.equal(report.steps[0].json_summary?.request_file, 'approvals/requests/scope-v29.json');

  assert.equal(report.steps[1].exit_code, 2);
  assert.equal(report.steps[1].expected_exit_code, 2);
  assert.equal(report.steps[1].passed, true);

  assert.equal(report.steps[2].exit_code, 0);
  assert.equal(report.steps[2].expected_exit_code, 0);
  assert.equal(report.steps[2].passed, true);
  assert.equal(report.steps[2].json_summary?.approval_file, 'approvals/scope-v29.json');

  for (const step of report.steps) {
    assert.match(step.stdout_sha256, SHA256_RE);
    assert.match(step.stderr_sha256, SHA256_RE);
    assert.ok(isInside(step.cwd, report.copy.path), '步骤须在复制品片子根下执行');
  }

  // 真实片子、批准库、素材库、状态目录跑前跑后清单相同
  for (const rootName of ['film', 'approvals', 'library', 'state']) {
    assert.equal(report.real_snapshots[rootName].identical, true, `真实目录 ${rootName} 跑前跑后须相同`);
  }
  assert.deepEqual(report.real_dir_diffs, []);
  assert.equal(diffSnapshots(beforeFilm, snapshot(fx.filmDir)).identical, true);
  assert.equal(diffSnapshots(beforeApprovals, snapshot(fx.approvalsDir)).identical, true);
  assert.equal(diffSnapshots(beforeLib, snapshot(fx.videoLibraryDir)).identical, true);
  // 真实状态目录除了 replica/ 报告本身外无其他改动
  const stateDiffIgnoreReplica = diffSnapshots(
    beforeState,
    snapshot(stateDir, { ignore: /^replica(\/|$)/ }),
  );
  assert.equal(stateDiffIgnoreReplica.identical, true);

  // 任一步与期望退出码不符时整体不通过
  const failPlanPath = join(dir, 'plan-fail.json');
  writeFileSync(
    failPlanPath,
    JSON.stringify(
      {
        name: 'SC1 期望不符夹具',
        steps: [
          {
            id: 'rel-request',
            argv: ['gate', 'request', '--film', '.', '--gate', 'scope', '--file', 'film.json', '--json'],
            expect_exit: 0,
          },
          {
            id: 'wrong-expect',
            argv: ['gate', 'verify', '--film', '.', '--gate', 'g3', '--json'],
            expect_exit: 0,
          },
          {
            id: 'write-approval',
            argv: [
              'gate',
              'sign',
              '--request',
              'approvals/requests/scope-v29.json',
              '--decision',
              'pass',
              '--words',
              'SC1 失败用例签发',
              '--film',
              '.',
              '--json',
            ],
            expect_exit: 0,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  const failRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', failPlanPath, '--test-key', '--json'], env);
  assert.equal(failRes.status, 2, `${failRes.stderr}\n${failRes.stdout}`);
  assert.equal(failRes.json?.ok, false);
  assert.equal(failRes.json.report.passed, false);
  assert.equal(failRes.json.report.steps[1].exit_code, 2);
  assert.equal(failRes.json.report.steps[1].expected_exit_code, 0);
  assert.equal(failRes.json.report.steps[1].passed, false);
  assert.equal(existsSync(failRes.json.report.copy.path), false, '失败时复制品也必须已删除');
  assert.equal(diffSnapshots(beforeApprovals, snapshot(fx.approvalsDir)).identical, true);
});

test('SC2 隔离夹具：联网被拦计 1 且整体不通过；gh 走替身并计数；--test-key 重签后 gate verify 退出 0、删钥删副本、真实批准不变、不调 agent-secret', (t) => {
  const { dir, fx, env } = withLegacyFixture(t, 'vs-replica-sc2-');

  // 2a. 步骤尝试联网被拦、网络计数为 1、整体不通过（即使子脚本吞掉异常退出 0）
  const netStubBin = join(dir, 'net-stub-vs.mjs');
  writeFileSync(
    netStubBin,
    [
      'let blocked = false;',
      'try {',
      "  await fetch('https://example.invalid/replica-net-probe');",
      '} catch (err) {',
      "  blocked = err?.code === 'ERR_REHEARSAL_OFFLINE';",
      '}',
      'process.stdout.write(JSON.stringify({ ok: true, blocked }) + "\\n");',
      'process.exit(0);',
      '',
    ].join('\n'),
    'utf8',
  );
  const netRes = runReplica(fx.filmDir, {
    plan: {
      name: 'SC2 联网探测',
      steps: [{ id: 'net-probe', argv: ['probe'], expect_exit: 0 }],
    },
    vsBin: netStubBin,
    env,
  });
  assert.equal(netRes.exitCode, 2);
  assert.equal(netRes.ok, false);
  assert.equal(netRes.report.passed, false);
  assert.equal(netRes.report.isolation.network_calls, 1);
  assert.equal(netRes.report.isolation.blocked_network_attempts, 1);
  assert.equal(netRes.report.steps[0].network_calls, 1);
  assert.equal(existsSync(netRes.report.copy.path), false);

  // 2b. 步骤调用 gh 时走替身、调用次数记进报告（通过真实 vs.mjs pr-check 触发 gh 调用）
  const ghPlanPath = join(dir, 'plan-gh.json');
  writeFileSync(
    ghPlanPath,
    JSON.stringify(
      {
        name: 'SC2 gh 替身校验',
        steps: [
          {
            id: 'call-gh',
            argv: ['pr-check', '--project', '.', '--repo', 'PraiseZhu/mock-video', '--pr', '1', '--json'],
            expect_exit: 1,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const ghRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', ghPlanPath, '--json'], env);
  assert.equal(ghRes.status, 0, `${ghRes.stderr}\n${ghRes.stdout}`);
  assert.equal(ghRes.json.report.isolation.gh_calls, 1);
  assert.equal(ghRes.json.report.steps[0].gh_calls, 1);
  assert.equal(ghRes.json.report.isolation.gh_invocations.length, 1);
  assert.equal(ghRes.json.report.isolation.gh_invocations[0].argv[0], 'api');
  assert.equal(fx.fakeGh.realNetworkCalls(), 0);
  assert.equal(existsSync(ghRes.json.report.copy.path), false);

  // 2c. --test-key：复制品内批准用一次性钥重签后 gate verify 退出 0，跑完测试钥与复制品都不存在，真实批准不变，全程不调用 agent-secret
  const { codename } = JSON.parse(readFileSync(join(fx.filmDir, 'film.json'), 'utf8'));
  const readOnlyApprovals = [join(fx.filmDir, 'approvals'), join(fx.approvalsDir, codename)].map((root) => {
    const name = readdirSync(root).find((entry) => entry.endsWith('.json'));
    assert.ok(name, '夹具必须有批准文件');
    const file = join(root, name);
    chmodSync(file, 0o444);
    return file;
  });
  const beforeApprovals = snapshot(fx.approvalsDir);
  const beforeFilmApprovals = snapshot(join(fx.filmDir, 'approvals'));
  const g1PlanPath = join(dir, 'plan-test-key.json');
  writeFileSync(
    g1PlanPath,
    JSON.stringify(
      {
        name: 'SC2 测试钥重签校验',
        steps: [
          {
            id: 'verify-g1',
            argv: ['gate', 'verify', '--film', '.', '--gate', 'g1', '--json'],
            expect_exit: 0,
          },
          {
            id: 'verify-scope',
            argv: ['gate', 'verify', '--film', '.', '--gate', 'scope', '--json'],
            expect_exit: 0,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const keyRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', g1PlanPath, '--test-key', '--json'], env);
  assert.equal(keyRes.status, 0, `${keyRes.stderr}\n${keyRes.stdout}`);
  assert.equal(keyRes.json.ok, true);
  for (const file of readOnlyApprovals) {
    assert.equal(statSync(file).mode & 0o222, 0, '源批准文件必须保持只读');
  }
  assert.equal(keyRes.json.report.passed, true);
  assert.equal(keyRes.json.report.test_key.enabled, true);
  assert.match(keyRes.json.report.test_key.key_fingerprint, SHA256_RE);
  assert.ok(keyRes.json.report.test_key.resigned_count > 0, '复制品里的现有批准须被重签');
  assert.equal(keyRes.json.report.test_key.cleaned_up, true);
  assert.equal(existsSync(keyRes.json.report.test_key.pub_path), false, '跑完测试钥必须不存在');
  assert.equal(existsSync(keyRes.json.report.copy.path), false, '跑完复制品必须不存在');
  assert.equal(keyRes.json.report.isolation.agent_secret_calls, 0);
  assert.equal(keyRes.json.report.steps[0].exit_code, 0);
  assert.equal(keyRes.json.report.steps[1].exit_code, 0);
  assert.equal(diffSnapshots(beforeApprovals, snapshot(fx.approvalsDir)).identical, true, '真实批准库文件与签名须完全不变');
  assert.equal(diffSnapshots(beforeFilmApprovals, snapshot(join(fx.filmDir, 'approvals'))).identical, true, '真实片子批准文件与签名须完全不变');

  // 2d. 若步骤尝试调用 agent-secret，替身拦截、计数为 1 且整体不通过
  const secretStubBin = join(dir, 'secret-stub-vs.mjs');
  writeFileSync(
    secretStubBin,
    [
      "import { spawnSync } from 'node:child_process';",
      "spawnSync('agent-secret', ['run', '--', 'echo', 'hi'], { encoding: 'utf8' });",
      'process.exit(0);',
      '',
    ].join('\n'),
    'utf8',
  );
  const secretRes = runReplica(fx.filmDir, {
    plan: { steps: [{ id: 'try-secret', argv: ['probe'], expect_exit: 0 }] },
    vsBin: secretStubBin,
    env,
  });
  assert.equal(secretRes.exitCode, 2);
  assert.equal(secretRes.ok, false);
  assert.equal(secretRes.report.isolation.agent_secret_calls, 1);
  assert.equal(existsSync(secretRes.report.copy.path), false);
});

test('SC3 replica verify：通过且指纹与提交一致退出 0；报告未通过、改一字节、脚本有新改动均退出 2 并写明原因', (t) => {
  const { dir, fx, env } = withLegacyFixture(t, 'vs-replica-sc3-');
  const { repoDir, scriptsDir, git } = initTempGitRepo(dir);

  const passPlanPath = join(dir, 'plan-sc3-pass.json');
  writeFileSync(
    passPlanPath,
    JSON.stringify(
      {
        name: 'SC3 verify 夹具',
        steps: [
          {
            id: 'verify-g1',
            argv: ['gate', 'verify', '--film', '.', '--gate', 'g1', '--json'],
            expect_exit: 0,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // 1. 正常通过后 verify 退出 0
  const runRes = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', passPlanPath, '--test-key', '--repo-root', repoDir, '--json'],
    env,
  );
  assert.equal(runRes.status, 0, `${runRes.stderr}\n${runRes.stdout}`);
  const reportPath = runRes.json.report_path;
  const reportSha = runRes.json.report_sha256;

  const verifyOk = runCli(
    ['replica', 'verify', '--film', fx.filmDir, '--report', reportPath, '--sha256', reportSha, '--repo-root', repoDir, '--json'],
    env,
  );
  assert.equal(verifyOk.status, 0, `${verifyOk.stderr}\n${verifyOk.stdout}`);
  assert.equal(verifyOk.json.ok, true);
  assert.equal(verifyOk.json.report_sha256, reportSha);

  // 2. 报告不通过时 verify 退出 2 并写明原因
  const failPlanPath = join(dir, 'plan-sc3-fail.json');
  writeFileSync(
    failPlanPath,
    JSON.stringify(
      {
        steps: [{ id: 'fail-step', argv: ['gate', 'verify', '--film', '.', '--gate', 'g3', '--json'], expect_exit: 0 }],
      },
      null,
      2,
    ),
    'utf8',
  );
  const failedReportPath = join(dir, 'failed-report.json');
  const failRun = runCli(
    [
      'replica',
      'run',
      '--film',
      fx.filmDir,
      '--plan',
      failPlanPath,
      '--test-key',
      '--repo-root',
      repoDir,
      '--report',
      failedReportPath,
      '--json',
    ],
    env,
  );
  assert.equal(failRun.status, 2);
  const verifyFailedReport = runCli(
    ['replica', 'verify', '--report', failedReportPath, '--repo-root', repoDir, '--json'],
    env,
  );
  assert.equal(verifyFailedReport.status, 2);
  assert.equal(verifyFailedReport.json.ok, false);
  assert.match(verifyFailedReport.json.reason, /未通过/);

  // 3. 报告改动一个字节（空白字节和内容字节分别测）退出 2 并写明原因
  const tamperedSpacePath = join(dir, 'tampered-space.json');
  copyFileSync(reportPath, tamperedSpacePath);
  const origBytes = readFileSync(tamperedSpacePath, 'utf8');
  writeFileSync(tamperedSpacePath, `${origBytes} `, 'utf8'); // +1 字节空格
  const verifySpaceTamper = verifyReplica({
    reportPath: tamperedSpacePath,
    repoRoot: repoDir,
    env,
  });
  assert.equal(verifySpaceTamper.exitCode, 2);
  assert.equal(verifySpaceTamper.ok, false);
  assert.match(verifySpaceTamper.reason, /改动|指纹/);

  const tamperedFieldPath = join(dir, 'tampered-field.json');
  const fieldModified = origBytes.replace('"SC3 verify 夹具"', '"SC3 verify 夹X"');
  assert.notEqual(fieldModified, origBytes);
  writeFileSync(tamperedFieldPath, fieldModified, 'utf8');
  const verifyFieldTamper = verifyReplica({
    reportPath: tamperedFieldPath,
    repoRoot: repoDir,
    env,
  });
  assert.equal(verifyFieldTamper.exitCode, 2);
  assert.equal(verifyFieldTamper.ok, false);
  assert.match(verifyFieldTamper.reason, /指纹|改动/);

  // 4. skills/video-studio/scripts 工作树改动或新提交后 verify 退出 2 并写明原因
  writeFileSync(join(scriptsDir, 'vs.mjs'), '// replica verify v2 dirty\n', 'utf8');
  const verifyDirtyScripts = runCli(
    ['replica', 'verify', '--report', reportPath, '--repo-root', repoDir, '--json'],
    env,
  );
  assert.equal(verifyDirtyScripts.status, 2);
  assert.equal(verifyDirtyScripts.json.ok, false);
  assert.match(verifyDirtyScripts.json.reason, /skills\/video-studio\/scripts/);

  git('add', '.');
  git('commit', '-m', 'update scripts v2');
  const verifyNewCommit = runCli(
    ['replica', 'verify', '--report', reportPath, '--repo-root', repoDir, '--json'],
    env,
  );
  assert.equal(verifyNewCommit.status, 2);
  assert.equal(verifyNewCommit.json.ok, false);
  assert.match(verifyNewCommit.json.reason, /skills\/video-studio\/scripts/);
});

test('SC4 文档与规则：docs/replica.md、build-accept SKILL.md 与 fleet-topology.md 包含必需口径', () => {
  const replicaDoc = readFileSync(join(SKILL_ROOT, 'docs', 'replica.md'), 'utf8');
  for (const needle of [
    'replica run',
    'replica verify',
    '--plan',
    '--session-id',
    'expect_exit',
    'real_snapshots',
    'host_savepoint_diffs',
    'content_sha256',
    '相对路径',
    'qc pack',
    'qc-program',
    '首轮证据',
    'rehearse',
  ]) {
    assert.ok(replicaDoc.includes(needle), `docs/replica.md 缺少「${needle}」`);
  }

  const buildAccept = readFileSync(join(REPO_ROOT, 'skills', 'build-accept', 'SKILL.md'), 'utf8');
  const openLeadSec = buildAccept.split('## 开 lead')[1]?.split('\n## ')[0] ?? '';
  const boardSec = buildAccept.split('## 看板派单来的批准执行')[1]?.split('\n## ')[0] ?? '';
  const acceptSec = buildAccept.split('## 验收总 issue')[1]?.split('\n## ')[0] ?? '';
  assert.match(openLeadSec, /片子复制品/);
  assert.match(openLeadSec, /片子所在电脑/);
  assert.match(openLeadSec, /replica run/);
  assert.match(boardSec, /片子复制品/);
  assert.match(boardSec, /片子所在电脑/);
  assert.match(boardSec, /replica/);
  assert.match(acceptSec, /replica verify/);

  const fleet = readFileSync(join(REPO_ROOT, 'global-rules', 'fleet-topology.md'), 'utf8');
  assert.match(fleet, /片子复制品/);
  assert.match(fleet, /片子所在电脑/);
  assert.match(fleet, /2026-12-30/);
});

test('审查回归：拒绝步骤绝对/越界路径写源片、拒绝覆盖状态目录非 replica 文件、拒绝不匹配的 --repo-root、支持符号链接素材库并拒绝失效链接', (t) => {
  const { dir, fx, stateDir, env } = withLegacyFixture(t, 'vs-replica-review-');
  const beforeFilm = snapshot(fx.filmDir);

  // P1-1: 步骤带真实片子绝对路径或越界相对路径必须在启动前被拒绝，源片零改动（不生成 pauses.jsonl）
  const absStepPlan = join(dir, 'plan-abs-film.json');
  writeFileSync(
    absStepPlan,
    JSON.stringify({
      steps: [{ id: 'pause-real', argv: ['pause', '--film', fx.filmDir, '--by', 'tester', '--quote', 'bad'], expect_exit: 0 }],
    }),
    'utf8',
  );
  const beforePauses = existsSync(join(fx.filmDir, 'pauses.jsonl'))
    ? readFileSync(join(fx.filmDir, 'pauses.jsonl'), 'utf8')
    : null;
  const absRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', absStepPlan, '--json'], env);
  assert.equal(absRes.status, 3, `${absRes.stderr}\n${absRes.stdout}`);
  assert.equal(absRes.json?.code, 'STEP_PATH_FORBIDDEN');
  const afterPauses = existsSync(join(fx.filmDir, 'pauses.jsonl'))
    ? readFileSync(join(fx.filmDir, 'pauses.jsonl'), 'utf8')
    : null;
  assert.equal(afterPauses, beforePauses, '源片 pauses.jsonl 绝不能被写入');
  assert.equal(diffSnapshots(beforeFilm, snapshot(fx.filmDir)).identical, true);

  const escapeStepPlan = join(dir, 'plan-escape.json');
  writeFileSync(
    escapeStepPlan,
    JSON.stringify({
      steps: [{ id: 'escape-rel', argv: ['pause', '--film', '../../../outside', '--by', 'tester', '--quote', 'bad'], expect_exit: 0 }],
    }),
    'utf8',
  );
  const escapeRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', escapeStepPlan, '--json'], env);
  assert.equal(escapeRes.status, 3);
  assert.equal(escapeRes.json?.code, 'STEP_PATH_FORBIDDEN');

  // P1-2: --report 指向状态目录内非 replica/ 文件（如 rehearse/last-passed.json）必须拒绝且原文件不变
  const rehearseLastPassed = join(stateDir, 'rehearse', 'last-passed.json');
  mkdirSync(dirname(rehearseLastPassed), { recursive: true });
  const sentinelContent = JSON.stringify({ sentinel: 'keep-me' }) + '\n';
  writeFileSync(rehearseLastPassed, sentinelContent, 'utf8');
  const pathPlan = join(dir, 'plan-path-values.json');
  for (const value of [`  ${rehearseLastPassed}  `, `-1, ${fx.filmDir}`, `name= ${fx.filmDir}`, `--film=name=${fx.filmDir}`]) {
    writeFileSync(pathPlan, JSON.stringify({
      steps: [{ id: 'path-value', argv: ['status', '--film', value], expect_exit: 0 }],
    }));
    const result = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', pathPlan, '--json'], env);
    assert.equal(result.json?.code, 'STEP_PATH_FORBIDDEN', value);
    assert.equal(result.status, 3);
    assert.equal(readFileSync(rehearseLastPassed, 'utf8'), sentinelContent);
  }
  const safePlan = join(dir, 'plan-safe.json');
  writeFileSync(
    safePlan,
    JSON.stringify({
      steps: [{ id: 'verify-g1', argv: ['gate', 'verify', '--film', '.', '--gate', 'g1', '--json'], expect_exit: 0 }],
    }),
    'utf8',
  );
  const overwriteRes = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--report', rehearseLastPassed, '--json'],
    env,
  );
  assert.equal(overwriteRes.status, 2, `${overwriteRes.stderr}\n${overwriteRes.stdout}`);
  assert.equal(overwriteRes.json?.code, 'UNSAFE_REPORT');
  assert.equal(readFileSync(rehearseLastPassed, 'utf8'), sentinelContent, 'rehearse/last-passed.json 不得被覆盖');

  // P2-3: --repo-root 指向脚本树与当前运行不一致的仓库时拒绝
  const { repoDir: mismatchRepo } = initTempGitRepo(dir, { copyRealScripts: false });
  const mismatchRes = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--repo-root', mismatchRepo, '--json'],
    env,
  );
  assert.equal(mismatchRes.status, 2, `${mismatchRes.stderr}\n${mismatchRes.stdout}`);
  assert.equal(mismatchRes.json?.code, 'SCRIPTS_TREE_MISMATCH');

  // P2-4: 素材库本身是符号链接时照常解析真实目录做复制与前后快照；失效链接则明确报错
  const libTarget = join(dir, 'real-lib-target');
  mkdirSync(join(libTarget, 'data'), { recursive: true });
  writeFileSync(join(libTarget, 'data', 'marker.txt'), 'lib-marker\n', 'utf8');
  const libLink = join(dir, 'video-library-symlink');
  symlinkSync(libTarget, libLink, process.platform === 'win32' ? 'junction' : 'dir');
  const symlinkEnv = { ...env, VIDEO_STUDIO_LIB_DIR: libLink };
  const symRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--json'], symlinkEnv);
  assert.equal(symRes.status, 0, `${symRes.stderr}\n${symRes.stdout}`);
  assert.equal(symRes.json.report.real_snapshots.library.exists_before, true);
  assert.equal(symRes.json.report.real_snapshots.library.before_file_count, 1);
  assert.equal(symRes.json.report.real_snapshots.library.identical, true);

  const brokenLibLink = join(dir, 'broken-lib-link');
  symlinkSync(join(dir, 'does-not-exist-lib'), brokenLibLink, process.platform === 'win32' ? 'junction' : 'dir');
  const brokenRes = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--json'],
    { ...env, VIDEO_STUDIO_LIB_DIR: brokenLibLink },
  );
  assert.equal(brokenRes.status, 2, `${brokenRes.stderr}\n${brokenRes.stdout}`);
  assert.equal(brokenRes.json?.code, 'BROKEN_ROOT_SYMLINK');

  // R2-P2-1: --repo-root 误传仓库子目录（不含 skills/video-studio/scripts）时 run 和 verify 均拒绝
  const { repoDir: validRepo } = initTempGitRepo(dir, { copyRealScripts: true });
  const subdirPath = join(validRepo, 'skills', 'video-studio');
  const subdirRunRes = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--repo-root', subdirPath, '--json'],
    env,
  );
  assert.equal(subdirRunRes.status, 2, `${subdirRunRes.stderr}\n${subdirRunRes.stdout}`);
  assert.equal(subdirRunRes.json?.code, 'INVALID_REPO_ROOT');

  const validRunForSubdir = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--repo-root', validRepo, '--json'],
    env,
  );
  assert.equal(validRunForSubdir.status, 0, `${validRunForSubdir.stderr}\n${validRunForSubdir.stdout}`);
  const subdirVerifyRes = runCli(
    ['replica', 'verify', '--report', validRunForSubdir.json.report_path, '--repo-root', subdirPath, '--json'],
    env,
  );
  assert.equal(subdirVerifyRes.status, 2, `${subdirVerifyRes.stderr}\n${subdirVerifyRes.stdout}`);
  assert.equal(subdirVerifyRes.json?.code, 'INVALID_REPO_ROOT');

  // R2-P2-2: 片内存在指向 approvals 的同名目录别名（字典序排在 approvals 之前）时，approvals 仍完整复制且 gate verify 通过
  const aliasPath = join(fx.filmDir, 'alias-approvals');
  symlinkSync(join(fx.filmDir, 'approvals'), aliasPath, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => rmSync(aliasPath, { force: true }));
  const aliasRes = runCli(['replica', 'run', '--film', fx.filmDir, '--plan', safePlan, '--test-key', '--json'], env);
  assert.equal(aliasRes.status, 0, `${aliasRes.stderr}\n${aliasRes.stdout}`);
  assert.equal(aliasRes.json.ok, true);
  assert.equal(aliasRes.json.report.steps[0].exit_code, 0);

  // R3-P2-1: 未提交/未跟踪的脚本文件不得以当前 HEAD 提交号通过 replica verify
  const dirtyRepoParent = join(dir, 'dirty-repo-parent');
  mkdirSync(dirtyRepoParent, { recursive: true });
  const { repoDir: dirtyRepo } = initTempGitRepo(dirtyRepoParent, { copyRealScripts: true });
  cpSync(join(SKILL_ROOT, 'templates'), join(dirtyRepo, 'skills', 'video-studio', 'templates'), { recursive: true });
  cpSync(join(SKILL_ROOT, 'config'), join(dirtyRepo, 'skills', 'video-studio', 'config'), { recursive: true });
  const extraCmdSrc = join(dirtyRepo, 'skills', 'video-studio', 'scripts', 'commands', 'status.mjs');
  const extraCmdDst = join(dirtyRepo, 'skills', 'video-studio', 'scripts', 'commands', 'extra-status.mjs');
  copyFileSync(extraCmdSrc, extraCmdDst);
  const dirtyVsBin = join(dirtyRepo, 'skills', 'video-studio', 'scripts', 'vs.mjs');
  const extraPlan = join(dir, 'extra-cmd-plan.json');
  writeFileSync(
    extraPlan,
    JSON.stringify({ steps: [{ id: 'extra', argv: ['extra-status', '--help'], expect_exit: 0 }] }, null, 2),
    'utf8',
  );
  const dirtyRunRaw = spawnSync(
    process.execPath,
    [dirtyVsBin, 'replica', 'run', '--film', fx.filmDir, '--plan', extraPlan, '--repo-root', dirtyRepo, '--json'],
    { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120_000 },
  );
  assert.equal(dirtyRunRaw.status, 0, `${dirtyRunRaw.stderr}\n${dirtyRunRaw.stdout}`);
  const dirtyRunJson = JSON.parse(dirtyRunRaw.stdout);
  assert.equal(dirtyRunJson.report.scripts.matches_commit, false, '存在未跟踪脚本时应标记 matches_commit=false');
  const dirtyVerifyRaw = spawnSync(
    process.execPath,
    [
      dirtyVsBin,
      'replica',
      'verify',
      '--report',
      dirtyRunJson.report_path,
      '--repo-root',
      dirtyRepo,
      '--json',
    ],
    { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120_000 },
  );
  assert.equal(dirtyVerifyRaw.status, 2, `${dirtyVerifyRaw.stderr}\n${dirtyVerifyRaw.stdout}`);
  const dirtyVerifyJson = JSON.parse(dirtyVerifyRaw.stdout);
  assert.ok(
    dirtyVerifyJson.reasons.some((r) => r.includes('未提交或未跟踪改动')),
    `应说明未提交或未跟踪改动，实际：${JSON.stringify(dirtyVerifyJson.reasons)}`,
  );

  // R3-P2-2: 移交报告缺少 .sha256 校验文件或校验文件是符号链接时，replica verify 必须退出 2
  const detachedReport = join(dir, 'detached-report.json');
  copyFileSync(validRunForSubdir.json.report_path, detachedReport);
  const missingSidecarRes = runCli(
    ['replica', 'verify', '--report', detachedReport, '--repo-root', validRepo, '--json'],
    env,
  );
  assert.equal(missingSidecarRes.status, 2, `${missingSidecarRes.stderr}\n${missingSidecarRes.stdout}`);
  assert.ok(
    missingSidecarRes.json.reasons.some((r) => r.includes('缺少报告校验文件')),
    `缺少校验文件时应报错，实际：${JSON.stringify(missingSidecarRes.json.reasons)}`,
  );

  const symlinkSidecar = `${detachedReport}.sha256`;
  symlinkSync(`${validRunForSubdir.json.report_path}.sha256`, symlinkSidecar);
  const symlinkSidecarRes = runCli(
    ['replica', 'verify', '--report', detachedReport, '--repo-root', validRepo, '--json'],
    env,
  );
  assert.equal(symlinkSidecarRes.status, 2, `${symlinkSidecarRes.stderr}\n${symlinkSidecarRes.stdout}`);
  assert.ok(
    symlinkSidecarRes.json.reasons.some((r) => r.includes('不是普通文件')),
    `校验文件为符号链接时应报错，实际：${JSON.stringify(symlinkSidecarRes.json.reasons)}`,
  );

  // 异常输入（orders.jsonl 为目录）提前失败时，不得在可用 TMPDIR 残留空临时目录
  // isolatedTmp 单独建在 dir（VIDEO_STUDIO_FILMS_ROOT）之外，确保不在任何禁止根目录内，撤回提前快照修复必红
  const badOrdersFilm = join(dir, 'films', 'bad-orders-film');
  mkdirSync(join(badOrdersFilm, 'orders.jsonl'), { recursive: true });
  copyFileSync(join(fx.filmDir, 'film.json'), join(badOrdersFilm, 'film.json'));
  const isolatedTmp = mkdtempSync(join(tmpdir(), 'vs-replica-bad-orders-tmp-'));
  t.after(() => rmSync(isolatedTmp, { recursive: true, force: true }));
  const badOrdersRes = runCli(
    ['replica', 'run', '--film', badOrdersFilm, '--plan', safePlan, '--json'],
    { ...env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
  );
  assert.equal(badOrdersRes.status, 1, `${badOrdersRes.stderr}\n${badOrdersRes.stdout}`);
  assert.match(String(badOrdersRes.json?.message || badOrdersRes.stderr), /EISDIR/i, '应明确报出 orders.jsonl 目录读取错误');
  assert.deepEqual(readdirSync(isolatedTmp), [], '提前抛错不得在可用 TMPDIR 残留空临时目录');
});

function gitInDir(repoDir, args, { input } = {}) {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'commit.gpgsign',
    GIT_CONFIG_VALUE_0: 'false',
  };
  return execFileSync('git', ['-C', repoDir, ...args], {
    env: gitEnv,
    input,
    encoding: 'utf8',
  }).trim();
}

function initFilmGitRepo(filmDir) {
  gitInDir(filmDir, ['init', '-b', 'main']);
  gitInDir(filmDir, ['config', 'user.email', 'film-test@example.invalid']);
  gitInDir(filmDir, ['config', 'user.name', 'Film Test']);
  gitInDir(filmDir, ['config', 'gc.auto', '0']);
  gitInDir(filmDir, ['config', 'maintenance.auto', 'false']);
  gitInDir(filmDir, ['add', '.']);
  gitInDir(filmDir, ['commit', '-m', 'init synthetic film']);
  gitInDir(filmDir, ['tag', 'v0']);
  return gitInDir(filmDir, ['rev-parse', 'HEAD']);
}

function createSavepointCommit(filmDir, { sessionId, payloadText, parentOid, withLog = true }) {
  const blobOid = gitInDir(filmDir, ['hash-object', '-w', '--stdin'], { input: payloadText });
  const treeOid = gitInDir(filmDir, ['mktree'], {
    input: `100644 blob ${blobOid}\tsavepoint-note.txt\n`,
  });
  const commitArgs = ['commit-tree', treeOid, '-m', `savepoint for ${sessionId}`];
  if (parentOid) commitArgs.splice(2, 0, '-p', parentOid);
  const commitOid = gitInDir(filmDir, commitArgs);
  const refName = `refs/cindy/savepoints/${sessionId}`;
  const updateArgs = ['update-ref'];
  if (withLog) updateArgs.push('--create-reflog');
  updateArgs.push(refName, commitOid);
  gitInDir(filmDir, updateArgs);
  return {
    blobOid,
    treeOid,
    commitOid,
    refPath: `.git/${refName}`,
    logPath: `.git/logs/${refName}`,
    objectPaths: [blobOid, treeOid, commitOid].map((oid) => `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`),
  };
}

function buildReportWithFilmSavepointDiff({
  baseReport,
  dir,
  name,
  beforeSnap,
  afterSnap,
  filmDiff,
  hostSavepointDiffs,
  remainingFilmDiffs,
  runnerSessionIds,
}) {
  const cloned = structuredClone(baseReport);
  delete cloned.content_sha256;
  cloned.runner_session_ids = [...runnerSessionIds];
  cloned.real_snapshots.film = {
    ...cloned.real_snapshots.film,
    exists_before: true,
    exists_after: true,
    before_file_count: beforeSnap.file_count,
    after_file_count: afterSnap.file_count,
    before_manifest_sha256: beforeSnap.manifest_sha256,
    after_manifest_sha256: afterSnap.manifest_sha256,
    identical: filmDiff.identical,
    diff: filmDiff,
    host_savepoint_diff_count: hostSavepointDiffs.length,
    identical_excluding_host_savepoints: remainingFilmDiffs.length === 0,
  };
  cloned.snapshot.roots.film = {
    ...cloned.snapshot.roots.film,
    exists: true,
    file_count: beforeSnap.file_count,
    manifest_sha256: beforeSnap.manifest_sha256,
  };
  const beforeCombined = {};
  const afterCombined = {};
  for (const rootName of ['film', 'approvals', 'library', 'state']) {
    const entry = cloned.real_snapshots[rootName];
    beforeCombined[rootName] = {
      exists: Boolean(entry.exists_before),
      file_count: Number(entry.before_file_count),
      manifest_sha256: String(entry.before_manifest_sha256),
    };
    afterCombined[rootName] = {
      exists: Boolean(entry.exists_after),
      file_count: Number(entry.after_file_count),
      manifest_sha256: String(entry.after_manifest_sha256),
    };
  }
  cloned.snapshot.manifest_sha256 = sha256Json(beforeCombined);
  cloned.snapshot.after_manifest_sha256 = sha256Json(afterCombined);
  cloned.host_savepoint_diffs = hostSavepointDiffs;
  cloned.real_dir_diffs = remainingFilmDiffs;
  cloned.passed = remainingFilmDiffs.length === 0;
  cloned.failure_reasons = remainingFilmDiffs.length === 0 ? [] : ['存在非保存点差异'];

  const full = { ...cloned, content_sha256: sha256Json(cloned) };
  const serialized = serializeReplicaReport(full);
  const outPath = join(dir, `${name}.json`);
  const sha = sha256Buffer(Buffer.from(serialized, 'utf8'));
  writeFileSync(outPath, serialized, 'utf8');
  writeFileSync(`${outPath}.sha256`, `${sha}  ${name}.json\n`, 'utf8');
  return { reportPath: outPath, reportSha: sha, report: full };
}

function classifyFilmChange(filmDir, { runnerIds, mutator }) {
  const beforeSnap = snapshotDirectory(filmDir);
  const beforeGitBaseline = collectFilmGitBaselineRefs(filmDir);
  const meta = mutator();
  const afterSnap = snapshotDirectory(filmDir);
  const filmDiff = diffDirectorySnapshots(beforeSnap, afterSnap);
  const { hostSavepointDiffs, remainingFilmDiffs } = classifyFilmHostSavepointDiffs({
    filmDir,
    beforeInfo: { path: filmDir, exists: true, snapshot: beforeSnap },
    afterInfo: { path: filmDir, exists: true, snapshot: afterSnap },
    filmDiff,
    beforeGitBaseline,
    runnerSessionIds: {
      ids: runnerIds,
      lowerSet: new Set(runnerIds.map((id) => id.toLowerCase())),
    },
  });
  return { beforeSnap, afterSnap, filmDiff, hostSavepointDiffs, remainingFilmDiffs, meta };
}

test('SC1 保存点单列：另一会话新增/更新保存点引用、日志和独占松散对象，判据单列进 host_savepoint_diffs 且 verify 退出 0', (t) => {
  const { dir, fx, env } = withLegacyFixture(t, 'vs-replica-savepoint-sc1-');
  const headOid = initFilmGitRepo(fx.filmDir);

  const mockRepoParent = join(dir, 'mock-repo-parent');
  mkdirSync(mockRepoParent, { recursive: true });
  const { repoDir, scriptsDir } = initTempGitRepo(mockRepoParent, { copyRealScripts: true });

  const plan = {
    name: 'SC1 保存点单列自测',
    steps: [
      {
        id: 'film-status',
        name: '读取片子状态',
        argv: ['status', '--film', '.', '--json'],
        expect_exit: 0,
      },
    ],
  };

  const baseRun = runReplica(fx.filmDir, {
    plan,
    sessionId: 'runner-session-self',
    env: { ...env, CINDY_SESSION_ID: 'runner-session-self' },
    scriptsDir,
    repoRoot: repoDir,
  });
  assert.equal(baseRun.exitCode, 0, JSON.stringify(baseRun.report.failure_reasons));

  // 子场景 1a：另一会话新增保存点引用、日志和 3 个松散对象（blob/tree/commit）
  const c1 = classifyFilmChange(fx.filmDir, {
    runnerIds: ['runner-session-self'],
    mutator: () =>
      createSavepointCommit(fx.filmDir, {
        sessionId: 'other-session-alpha',
        payloadText: 'concurrent savepoint payload 1\n',
        parentOid: headOid,
        withLog: true,
      }),
  });
  assert.deepEqual(c1.remainingFilmDiffs, []);
  assert.equal(c1.filmDiff.identical, false, '原始 film 快照应如实记录变化');
  const diffs1 = c1.hostSavepointDiffs;
  assert.equal(diffs1.length, 5, `应包含 1 引用 + 1 日志 + 3 松散对象，实际：${JSON.stringify(diffs1)}`);

  const refItem1 = diffs1.find((d) => d.category === 'savepoint_ref');
  assert.ok(refItem1);
  assert.equal(refItem1.kind, 'added');
  assert.equal(refItem1.path, '.git/refs/cindy/savepoints/other-session-alpha');
  assert.equal(refItem1.before, null);
  assert.match(refItem1.after, SHA256_RE);
  assert.equal(refItem1.session_id, 'other-session-alpha');
  assert.ok(refItem1.reason.length > 0);
  assert.equal(refItem1.basis.target_oid, c1.meta.commitOid);
  assert.equal(refItem1.basis.object_type, 'commit');
  assert.equal(refItem1.basis.matches_current_session, false);

  const logItem1 = diffs1.find((d) => d.category === 'savepoint_log');
  assert.ok(logItem1);
  assert.equal(logItem1.kind, 'added');
  assert.equal(logItem1.path, '.git/logs/refs/cindy/savepoints/other-session-alpha');
  assert.equal(logItem1.before, null);
  assert.match(logItem1.after, SHA256_RE);
  assert.equal(logItem1.session_id, 'other-session-alpha');
  assert.ok(logItem1.reason.length > 0);

  const objItems1 = diffs1.filter((d) => d.category === 'savepoint_object');
  assert.equal(objItems1.length, 3);
  const expectedObjOids1 = new Set([c1.meta.blobOid, c1.meta.treeOid, c1.meta.commitOid]);
  for (const item of objItems1) {
    assert.equal(item.kind, 'added');
    assert.equal(item.before, null);
    assert.match(item.after, SHA256_RE);
    assert.equal(item.session_id, 'other-session-alpha');
    assert.ok(expectedObjOids1.has(item.basis.oid));
    assert.equal(item.basis.reachable_from_baseline_refs, false);
    assert.equal(item.basis.reachable_from_savepoints.length, 1);
    assert.equal(item.basis.reachable_from_savepoints[0].target_oid, c1.meta.commitOid);
    assert.ok(item.reason.includes('可从保存点引用'));
  }

  const r1 = buildReportWithFilmSavepointDiff({
    baseReport: baseRun.report,
    dir,
    name: 'sp-sc1a',
    beforeSnap: c1.beforeSnap,
    afterSnap: c1.afterSnap,
    filmDiff: c1.filmDiff,
    hostSavepointDiffs: c1.hostSavepointDiffs,
    remainingFilmDiffs: c1.remainingFilmDiffs,
    runnerSessionIds: ['runner-session-self'],
  });
  const verify1 = verifyReplica({
    filmDir: fx.filmDir,
    reportPath: r1.reportPath,
    expectedSha256: r1.reportSha,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(verify1.exitCode, 0, JSON.stringify(verify1.reasons));
  assert.equal(verify1.ok, true);
  assert.equal(verify1.host_savepoint_diff_count, 5);

  // 子场景 1b：已有保存点引用连续推进两轮（updated ref + updated log + 链式松散对象）
  const c2 = classifyFilmChange(fx.filmDir, {
    runnerIds: ['runner-session-self'],
    mutator: () => {
      const sp2 = createSavepointCommit(fx.filmDir, {
        sessionId: 'other-session-alpha',
        payloadText: 'concurrent savepoint payload 2\n',
        parentOid: c1.meta.commitOid,
        withLog: true,
      });
      const sp3 = createSavepointCommit(fx.filmDir, {
        sessionId: 'other-session-alpha',
        payloadText: 'concurrent savepoint payload 3\n',
        parentOid: sp2.commitOid,
        withLog: true,
      });
      return {
        oids: [sp2.blobOid, sp2.treeOid, sp2.commitOid, sp3.blobOid, sp3.treeOid, sp3.commitOid],
      };
    },
  });
  assert.deepEqual(c2.remainingFilmDiffs, []);
  const refItem2 = c2.hostSavepointDiffs.find((d) => d.category === 'savepoint_ref');
  const logItem2 = c2.hostSavepointDiffs.find((d) => d.category === 'savepoint_log');
  assert.equal(refItem2?.kind, 'changed');
  assert.match(refItem2?.before, SHA256_RE);
  assert.match(refItem2?.after, SHA256_RE);
  assert.notEqual(refItem2.before, refItem2.after);
  assert.equal(logItem2?.kind, 'changed');
  assert.match(logItem2?.before, SHA256_RE);
  assert.match(logItem2?.after, SHA256_RE);
  const objOids2 = new Set(
    c2.hostSavepointDiffs.filter((d) => d.category === 'savepoint_object').map((d) => d.basis.oid),
  );
  for (const oid of c2.meta.oids) {
    assert.ok(objOids2.has(oid), `链式保存点对象 ${oid} 应归入 host_savepoint_diffs`);
  }

  const r2 = buildReportWithFilmSavepointDiff({
    baseReport: baseRun.report,
    dir,
    name: 'sp-sc1b',
    beforeSnap: c2.beforeSnap,
    afterSnap: c2.afterSnap,
    filmDiff: c2.filmDiff,
    hostSavepointDiffs: c2.hostSavepointDiffs,
    remainingFilmDiffs: c2.remainingFilmDiffs,
    runnerSessionIds: ['runner-session-self'],
  });
  const verify2 = verifyReplica({
    filmDir: fx.filmDir,
    reportPath: r2.reportPath,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(verify2.exitCode, 0, JSON.stringify(verify2.reasons));
  assert.equal(verify2.ok, true);
});

test('SC2 保存点反例：工作区改动、同会话保存点、分支可达对象、非保存点 .git 变化、读不出对象与伪造报告均退出 2', (t) => {
  const plan = {
    name: 'SC2 反例核验',
    steps: [
      {
        id: 'film-status',
        name: '读取片子状态',
        argv: ['status', '--film', '.', '--json'],
        expect_exit: 0,
      },
    ],
  };

  const sharedMockParent = mkdtempSync(join(tmpdir(), 'vs-replica-sc2-mock-'));
  t.after(() => rmSync(sharedMockParent, { recursive: true, force: true }));
  const { repoDir: sharedRepoDir, scriptsDir: sharedScriptsDir } = initTempGitRepo(sharedMockParent, {
    copyRealScripts: true,
  });

  const baseFx = withLegacyFixture(t, 'vs-replica-sc2-base-');
  initFilmGitRepo(baseFx.fx.filmDir);
  const sharedBaseRun = runReplica(baseFx.fx.filmDir, {
    plan,
    sessionId: 'self-sess',
    env: baseFx.env,
    scriptsDir: sharedScriptsDir,
    repoRoot: sharedRepoDir,
  });
  assert.equal(sharedBaseRun.exitCode, 0);

  function setupCase(label) {
    const { dir, fx, env } = withLegacyFixture(t, `vs-replica-sc2-${label}-`);
    const headOid = initFilmGitRepo(fx.filmDir);
    return { dir, fx, env, headOid, repoDir: sharedRepoDir, scriptsDir: sharedScriptsDir };
  }

  // 反例 1：同时改了片子工作区一个文件
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('worktree');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        createSavepointCommit(fx.filmDir, {
          sessionId: 'other-sess-1',
          payloadText: 'sp-with-worktree-edit\n',
          parentOid: headOid,
        });
        writeFileSync(join(fx.filmDir, 'worktree-leak.txt'), 'mutated\n', 'utf8');
      },
    });
    assert.ok(c.remainingFilmDiffs.some((d) => d.path === 'worktree-leak.txt'));
    assert.ok(c.hostSavepointDiffs.length > 0);
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-worktree',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 2：保存点会话号等于运行所在会话
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('self-session');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['same-runner-session'],
      mutator: () =>
        createSavepointCommit(fx.filmDir, {
          sessionId: 'same-runner-session',
          payloadText: 'self-session-payload\n',
          parentOid: headOid,
        }),
    });
    assert.deepEqual(c.hostSavepointDiffs, [], '本会话自己的保存点绝不得归入 host_savepoint_diffs');
    assert.ok(c.remainingFilmDiffs.some((d) => d.path === '.git/refs/cindy/savepoints/same-runner-session'));
    assert.ok(c.remainingFilmDiffs.some((d) => d.path.startsWith('.git/objects/')));
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-self',
      ...c,
      runnerSessionIds: ['same-runner-session'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3A：已有分支打包对象被松散落盘并挂进保存点
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('branch-reachable-packed');
    const filmJsonBlobOid = gitInDir(fx.filmDir, ['rev-parse', 'HEAD:film.json']);
    gitInDir(fx.filmDir, ['repack', '-a', '-d', '-q']);
    const loosePath = `.git/objects/${filmJsonBlobOid.slice(0, 2)}/${filmJsonBlobOid.slice(2)}`;
    assert.equal(existsSync(join(fx.filmDir, loosePath)), false);

    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        const filmContent = readFileSync(join(fx.filmDir, 'film.json'));
        const rawObj = Buffer.concat([Buffer.from(`blob ${filmContent.length}\0`), filmContent]);
        const looseDir = join(fx.filmDir, '.git', 'objects', filmJsonBlobOid.slice(0, 2));
        mkdirSync(looseDir, { recursive: true });
        writeFileSync(join(looseDir, filmJsonBlobOid.slice(2)), deflateSync(rawObj));
        const treeOid = gitInDir(fx.filmDir, ['mktree'], { input: `100644 blob ${filmJsonBlobOid}\tfilm.json\n` });
        const commitOid = gitInDir(fx.filmDir, ['commit-tree', treeOid, '-p', headOid, '-m', 'sp referencing branch blob']);
        gitInDir(fx.filmDir, ['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-branch', commitOid]);
      },
    });
    assert.ok(c.remainingFilmDiffs.some((d) => d.path === loosePath));
    assert.equal(c.hostSavepointDiffs.some((d) => d.path === loosePath), false);
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-branch-packed',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3B：同步推进分支指向同一提交
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('branch-reachable-new-commit');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        const blobOid = gitInDir(fx.filmDir, ['hash-object', '-w', '--stdin'], { input: 'shared-branch-and-sp\n' });
        const treeOid = gitInDir(fx.filmDir, ['mktree'], { input: `100644 blob ${blobOid}\tshared.txt\n` });
        const commitOid = gitInDir(fx.filmDir, ['commit-tree', treeOid, '-p', headOid, '-m', 'branch commit']);
        gitInDir(fx.filmDir, ['update-ref', 'refs/heads/feature-leak', commitOid]);
        gitInDir(fx.filmDir, ['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-shared', commitOid]);
        return { blobOid, treeOid, commitOid };
      },
    });
    const diffPaths = new Set(c.remainingFilmDiffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/refs/heads/feature-leak'));
    for (const oid of [c.meta.blobOid, c.meta.treeOid, c.meta.commitOid]) {
      assert.ok(diffPaths.has(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`));
    }
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-branch-new',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 4：保存点之外的 .git 文件变化（HEAD、分支、索引 index）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('git-other-files');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        gitInDir(fx.filmDir, ['update-ref', 'refs/heads/unexpected-branch', headOid]);
        writeFileSync(join(fx.filmDir, '.git', 'HEAD'), `${headOid}\n`, 'utf8');
        const idxPath = join(fx.filmDir, '.git', 'index');
        writeFileSync(idxPath, Buffer.concat([readFileSync(idxPath), Buffer.from([0x00])]));
      },
    });
    const diffPaths = new Set(c.remainingFilmDiffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/HEAD'));
    assert.ok(diffPaths.has('.git/refs/heads/unexpected-branch'));
    assert.ok(diffPaths.has('.git/index'));
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-git-other',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 5：对象读不出来（损坏松散对象 & 指向不可读对象的保存点引用）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('unreadable-object');
    const corruptOid = 'aa'.repeat(20);
    const corruptRelPath = `.git/objects/${corruptOid.slice(0, 2)}/${corruptOid.slice(2)}`;
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        createSavepointCommit(fx.filmDir, {
          sessionId: 'other-sess-ok',
          payloadText: 'valid-sp-blob\n',
          parentOid: headOid,
        });
        const corruptDir = join(fx.filmDir, '.git', 'objects', corruptOid.slice(0, 2));
        mkdirSync(corruptDir, { recursive: true });
        writeFileSync(join(corruptDir, corruptOid.slice(2)), 'not-valid-zlib-git-object', 'utf8');
        writeFileSync(
          join(fx.filmDir, '.git', 'refs', 'cindy', 'savepoints', 'other-sess-broken'),
          `${corruptOid}\n`,
          'utf8',
        );
      },
    });
    const diffPaths = new Set(c.remainingFilmDiffs.map((d) => d.path));
    assert.ok(diffPaths.has(corruptRelPath));
    assert.ok(diffPaths.has('.git/refs/cindy/savepoints/other-sess-broken'));
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-corrupt',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 6：孤立保存点日志与删除已有保存点引用
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('orphan-log-and-delete');
    const existing = createSavepointCommit(fx.filmDir, {
      sessionId: 'preexisting-sess',
      payloadText: 'preexisting\n',
      parentOid: headOid,
      withLog: true,
    });
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        const orphanLogDir = join(fx.filmDir, '.git', 'logs', 'refs', 'cindy', 'savepoints');
        mkdirSync(orphanLogDir, { recursive: true });
        writeFileSync(
          join(orphanLogDir, 'orphan-sess'),
          `0000000000000000000000000000000000000000 ${headOid} Cindy <savepoint@cindy.local> 1700000000 +0800\torphan\n`,
          'utf8',
        );
        rmSync(join(fx.filmDir, existing.refPath));
      },
    });
    const diffPaths = new Set(c.remainingFilmDiffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/logs/refs/cindy/savepoints/orphan-sess'));
    assert.ok(diffPaths.has(existing.refPath));
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-orphan',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 7：伪造报告把非法差异硬塞进 host_savepoint_diffs 并重算指纹，verify 仍须退出 2
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('forged-report');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () =>
        createSavepointCommit(fx.filmDir, {
          sessionId: 'other-sess-forge',
          payloadText: 'forged-base\n',
          parentOid: headOid,
        }),
    });
    const validReport = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-forge-valid',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const vValid = verifyReplica({ reportPath: validReport.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(vValid.exitCode, 0, JSON.stringify(vValid.reasons));

    const writeForged = (name, mutator) => {
      const cloned = structuredClone(validReport.report);
      delete cloned.content_sha256;
      mutator(cloned);
      const forged = { ...cloned, content_sha256: sha256Json(cloned) };
      const serialized = serializeReplicaReport(forged);
      const outPath = join(dir, `${name}.json`);
      const sha = sha256Buffer(Buffer.from(serialized, 'utf8'));
      writeFileSync(outPath, serialized, 'utf8');
      writeFileSync(`${outPath}.sha256`, `${sha}  ${name}.json\n`, 'utf8');
      return outPath;
    };

    const vSelf = verifyReplica({
      reportPath: writeForged('forged-self-session', (r) => {
        r.runner_session_ids = ['other-sess-forge'];
      }),
      repoRoot: repoDir,
      scriptsDir,
      env,
    });
    assert.equal(vSelf.exitCode, 2);
    assert.ok(vSelf.reasons.some((msg) => msg.includes('运行所在会话')));

    const vBase = verifyReplica({
      reportPath: writeForged('forged-baseline-reachable', (r) => {
        const obj = r.host_savepoint_diffs.find((d) => d.category === 'savepoint_object');
        obj.basis.reachable_from_baseline_refs = true;
      }),
      repoRoot: repoDir,
      scriptsDir,
      env,
    });
    assert.equal(vBase.exitCode, 2);
    assert.ok(vBase.reasons.some((msg) => msg.includes('可达性判定依据')));

    const vEmpty = verifyReplica({
      reportPath: writeForged('forged-empty-runner', (r) => {
        r.runner_session_ids = [];
      }),
      repoRoot: repoDir,
      scriptsDir,
      env,
    });
    assert.equal(vEmpty.exitCode, 2);
    assert.ok(vEmpty.reasons.some((msg) => msg.includes('runner_session_ids')));
  }

  // 反例 8：运行会话身份未知时不得豁免任何保存点
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('unknown-runner-session');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: [],
      mutator: () =>
        createSavepointCommit(fx.filmDir, {
          sessionId: 'other-sess-unknown',
          payloadText: 'unknown-session-payload\n',
          parentOid: headOid,
        }),
    });
    assert.deepEqual(c.hostSavepointDiffs, []);
    assert.equal(c.remainingFilmDiffs.length, 5);
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-unknown',
      ...c,
      runnerSessionIds: [],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 9：保存点引用文件内容含前导空格（Git 无法解析该引用）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('bad-ref-content');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        const sp = createSavepointCommit(fx.filmDir, {
          sessionId: 'other-sess-badref',
          payloadText: 'bad-ref-payload\n',
          parentOid: headOid,
        });
        writeFileSync(join(fx.filmDir, sp.refPath), ` ${sp.commitOid}\n`, 'utf8');
      },
    });
    assert.deepEqual(c.hostSavepointDiffs, []);
    assert.equal(c.remainingFilmDiffs.length, 5);
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-badref',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 10：新增松散对象在合法 zlib 压缩流尾部多出垃圾字节
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('trailing-garbage-loose-obj');
    const c = classifyFilmChange(fx.filmDir, {
      runnerIds: ['self-sess'],
      mutator: () => {
        const sp = createSavepointCommit(fx.filmDir, {
          sessionId: 'other-sess-trailing',
          payloadText: 'trailing-garbage-payload\n',
          parentOid: headOid,
        });
        const blobPath = `.git/objects/${sp.blobOid.slice(0, 2)}/${sp.blobOid.slice(2)}`;
        const blobFull = join(fx.filmDir, blobPath);
        const orig = readFileSync(blobFull);
        chmodSync(blobFull, 0o600);
        writeFileSync(blobFull, Buffer.concat([orig, Buffer.from('TAIL')]));
        return { blobPath };
      },
    });
    assert.ok(c.remainingFilmDiffs.some((d) => d.path === c.meta.blobPath));
    assert.equal(c.hostSavepointDiffs.some((d) => d.path === c.meta.blobPath), false);
    const built = buildReportWithFilmSavepointDiff({
      baseReport: sharedBaseRun.report,
      dir,
      name: 'sp-neg-trailing',
      ...c,
      runnerSessionIds: ['self-sess'],
    });
    const v = verifyReplica({ reportPath: built.reportPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }
});

test('SC1 快照与并发写入（#1109）：运行期间另一进程持续往真实片子目录追加文件，replica run 退出 0、replica verify 退出 0 并记下快照清单 SHA-256', async (t) => {
  const { dir, fx, stateDir, env } = withLegacyFixture(t, 'vs-replica-snapshot-sc1-');
  const mockRepoParent = join(dir, 'mock-repo-parent');
  mkdirSync(mockRepoParent, { recursive: true });
  const { repoDir, scriptsDir } = initTempGitRepo(mockRepoParent, { copyRealScripts: true });

  const beforeFilm = snapshot(fx.filmDir);
  const planPath = join(dir, 'plan-concurrent.json');
  writeFileSync(
    planPath,
    JSON.stringify(
      {
        name: 'SC1 并发写入快照自测',
        steps: [
          {
            id: 'status-1',
            argv: ['status', '--film', '.', '--json'],
            expect_exit: 0,
          },
          {
            id: 'gate-g1',
            argv: ['gate', 'verify', '--film', '.', '--gate', 'g1', '--json'],
            expect_exit: 0,
          },
          {
            id: 'status-2',
            argv: ['status', '--film', '.', '--json'],
            expect_exit: 0,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // 启动独立子进程在 replica run 全程持续向真实片子、素材库、状态目录追加文件
  const writerScript = join(dir, 'concurrent-writer.mjs');
  const counterFile = join(dir, 'writer-count.txt');
  writeFileSync(
    writerScript,
    [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      `const filmDir = ${JSON.stringify(fx.filmDir)};`,
      `const libDir = ${JSON.stringify(fx.videoLibraryDir)};`,
      `const stateDir = ${JSON.stringify(stateDir)};`,
      `const counterFile = ${JSON.stringify(counterFile)};`,
      'mkdirSync(join(filmDir, "live-writes"), { recursive: true });',
      'let n = 0;',
      'const tick = () => {',
      '  n += 1;',
      '  writeFileSync(join(filmDir, "live-writes", `append-${n}.txt`), `tick ${n}\\n`, "utf8");',
      '  appendFileSync(join(filmDir, "live-stream.log"), `line-${n}\\n`, "utf8");',
      '  appendFileSync(join(libDir, "live-lib.log"), `lib-${n}\\n`, "utf8");',
      '  appendFileSync(join(stateDir, "live-state.log"), `state-${n}\\n`, "utf8");',
      '  writeFileSync(counterFile, String(n), "utf8");',
      '  if (n === 1) process.stdout.write("READY\\n");',
      '};',
      'tick();',
      'const timer = setInterval(tick, 15);',
      'process.on("SIGTERM", () => { clearInterval(timer); process.exit(0); });',
      '',
    ].join('\n'),
    'utf8',
  );

  const writer = spawn(process.execPath, [writerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    try {
      writer.kill('SIGTERM');
    } catch {
      // ignore
    }
  });

  await new Promise((resolveReady, rejectReady) => {
    let buf = '';
    const timer = setTimeout(() => rejectReady(new Error('并发写入进程未按时就绪')), 5000);
    writer.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes('READY')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    writer.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`并发写入进程提前退出：${code}`));
    });
  });

  const countBeforeRun = Number(readFileSync(counterFile, 'utf8').trim());
  const runRes = runCli(
    ['replica', 'run', '--film', fx.filmDir, '--plan', planPath, '--test-key', '--repo-root', repoDir, '--json'],
    env,
  );
  const countAfterRun = Number(readFileSync(counterFile, 'utf8').trim());
  writer.kill('SIGTERM');

  assert.ok(
    countAfterRun > countBeforeRun,
    `并发写入进程须在 replica run 期间持续追加文件（跑前 ${countBeforeRun}，跑后 ${countAfterRun}）`,
  );
  assert.equal(diffSnapshots(beforeFilm, snapshot(fx.filmDir)).identical, false, '真实片子目录在运行期间确实发生了并发写入');

  assert.equal(runRes.status, 0, `${runRes.stderr}\n${runRes.stdout}`);
  assert.equal(runRes.json?.ok, true);
  const report = runRes.json.report;
  assert.equal(report.passed, true);
  assert.deepEqual(report.failure_reasons, []);
  assert.deepEqual(report.real_dir_diffs, []);
  assert.equal(report.copy.source, 'snapshot');
  assert.equal(report.snapshot.outside_forbidden_roots, true);
  assert.equal(report.snapshot.cleaned_up, true);
  assert.equal(report.copy.cleaned_up, true);
  assert.equal(existsSync(report.snapshot.path), false, '快照跑完必须已删除');
  assert.equal(existsSync(report.copy.path), false, '复制品跑完必须已删除');
  assert.match(report.snapshot.manifest_sha256, SHA256_RE, '报告必须记下快照清单 SHA-256');
  assert.equal(report.snapshot.after_manifest_sha256, report.snapshot.manifest_sha256);
  for (const rootName of ['film', 'approvals', 'library', 'state']) {
    assert.equal(report.real_snapshots[rootName].compared_target, 'snapshot');
    assert.equal(report.real_snapshots[rootName].identical, true);
    assert.match(report.snapshot.roots[rootName].manifest_sha256, SHA256_RE);
  }

  const verifyRes = runCli(
    [
      'replica',
      'verify',
      '--film',
      fx.filmDir,
      '--report',
      runRes.json.report_path,
      '--sha256',
      runRes.json.report_sha256,
      '--repo-root',
      repoDir,
      '--json',
    ],
    env,
  );
  assert.equal(verifyRes.status, 0, `${verifyRes.stderr}\n${verifyRes.stdout}`);
  assert.equal(verifyRes.json?.ok, true);
  assert.equal(verifyRes.json?.snapshot_manifest_sha256, report.snapshot.manifest_sha256);
});

test('SC2 步骤误写真实目录（#1109）：步骤写入真实片子、批准库、素材库或状态目录仍退出 2 并列出被写文件', (t) => {
  const { dir, fx, stateDir, env } = withLegacyFixture(t, 'vs-replica-snapshot-sc2-');
  const mockRepoParent = join(dir, 'mock-repo-parent');
  mkdirSync(mockRepoParent, { recursive: true });
  const { repoDir, scriptsDir } = initTempGitRepo(mockRepoParent, { copyRealScripts: true });

  const cases = [
    {
      label: 'film-sync-swallow',
      root: 'film',
      relPath: 'miswrite-film.txt',
      targetPath: join(fx.filmDir, 'miswrite-film.txt'),
      code: (target) => [
        "import { writeFileSync } from 'node:fs';",
        `try { writeFileSync(${JSON.stringify(target)}, 'leak\\n', 'utf8'); } catch {}`,
        'process.exit(0);',
      ],
    },
    {
      label: 'approvals-sync',
      root: 'approvals',
      relPath: 'miswrite-approval.json',
      targetPath: join(fx.approvalsDir, 'miswrite-approval.json'),
      code: (target) => [
        "import { writeFileSync } from 'node:fs';",
        `try { writeFileSync(${JSON.stringify(target)}, '{"leak":true}\\n', 'utf8'); } catch {}`,
        'process.exit(0);',
      ],
    },
    {
      label: 'library-append',
      root: 'library',
      relPath: 'miswrite-library.txt',
      targetPath: join(fx.videoLibraryDir, 'miswrite-library.txt'),
      code: (target) => [
        "import { appendFileSync } from 'node:fs';",
        `try { appendFileSync(${JSON.stringify(target)}, 'leak\\n', 'utf8'); } catch {}`,
        'process.exit(0);',
      ],
    },
    {
      label: 'state-async-promise',
      root: 'state',
      relPath: 'miswrite-state.txt',
      targetPath: join(stateDir, 'miswrite-state.txt'),
      code: (target) => [
        "import { writeFile } from 'node:fs/promises';",
        `try { await writeFile(${JSON.stringify(target)}, 'leak\\n', 'utf8'); } catch {}`,
        'process.exit(0);',
      ],
    },
    {
      label: 'film-open-write',
      root: 'film',
      relPath: 'miswrite-open.txt',
      targetPath: join(fx.filmDir, 'miswrite-open.txt'),
      code: (target) => [
        "import { openSync, closeSync } from 'node:fs';",
        `try { const fd = openSync(${JSON.stringify(target)}, 'w'); closeSync(fd); } catch {}`,
        'process.exit(0);',
      ],
    },
    {
      label: 'film-subprocess',
      root: 'film',
      relPath: 'miswrite-subproc.txt',
      targetPath: join(fx.filmDir, 'miswrite-subproc.txt'),
      code: (target) => [
        "import { spawnSync } from 'node:child_process';",
        `spawnSync('/bin/sh', ['-c', 'echo bad > "$1"', '--', ${JSON.stringify(target)}], { encoding: 'utf8' });`,
        'process.exit(0);',
      ],
    },
  ];

  for (const item of cases) {
    const stubBin = join(dir, `stub-${item.label}.mjs`);
    writeFileSync(stubBin, `${item.code(item.targetPath).join('\n')}\n`, 'utf8');
    const res = runReplica(fx.filmDir, {
      plan: {
        name: `SC2 误写测试 ${item.label}`,
        steps: [{ id: `step-${item.label}`, argv: ['probe'], expect_exit: 0 }],
      },
      vsBin: stubBin,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(res.exitCode, 2, `${item.label} 必须退出 2，实际 ${res.exitCode}`);
    assert.equal(res.ok, false);
    assert.equal(res.report.passed, false);
    assert.equal(res.report.steps[0].passed, false);
    assert.ok(res.report.isolation.real_dir_write_attempts >= 1, `${item.label} 应记下越界写次数`);
    assert.ok(
      res.report.real_dir_diffs.some((d) => d.root === item.root && d.path === item.relPath),
      `${item.label} real_dir_diffs 必须列出 ${item.root}:${item.relPath}，实际：${JSON.stringify(res.report.real_dir_diffs)}`,
    );
    assert.ok(
      res.report.failure_reasons.some((r) => r.includes(item.root) && r.includes(item.relPath)),
      `${item.label} failure_reasons 必须列出被写文件 ${item.relPath}，实际：${JSON.stringify(res.report.failure_reasons)}`,
    );
    assert.equal(existsSync(item.targetPath), false, `${item.label} 真实目录不得实际落盘被写文件`);
    assert.equal(existsSync(res.report.snapshot.path), false, `${item.label} 失败后快照必须已清理`);
    assert.equal(existsSync(res.report.copy.path), false, `${item.label} 失败后复制品必须已清理`);

    const v = verifyReplica({
      reportPath: res.report_path,
      repoRoot: repoDir,
      scriptsDir,
      env,
    });
    assert.equal(v.exitCode, 2, `${item.label} 失败报告 verify 必须退出 2`);
  }

  // 含空格路径的隔离夹具：位置参数与引号内路径误写均必须退出 2 并列出被写文件，且绝不越界写到夹具外
  {
    const spaced = withLegacyFixture(t, 'vs-replica-sc2-with space-');
    const spacedTarget1 = join(spaced.fx.filmDir, 'miswrite-space-arg.txt');
    const spacedTarget2 = join(spaced.fx.filmDir, 'miswrite-space-quoted.txt');
    const spacedCases = [
      {
        label: 'space-positional',
        relPath: 'miswrite-space-arg.txt',
        target: spacedTarget1,
        line: `spawnSync('/bin/sh', ['-c', 'echo bad > "$1"', '--', ${JSON.stringify(spacedTarget1)}], { encoding: 'utf8' });`,
      },
      {
        label: 'space-quoted-cmd',
        relPath: 'miswrite-space-quoted.txt',
        target: spacedTarget2,
        line: `spawnSync('/bin/sh', ['-c', 'echo bad > ' + JSON.stringify(${JSON.stringify(spacedTarget2)})], { encoding: 'utf8' });`,
      },
    ];
    for (const sc of spacedCases) {
      const stubBin = join(spaced.dir, `stub-${sc.label}.mjs`);
      writeFileSync(
        stubBin,
        ["import { spawnSync } from 'node:child_process';", sc.line, 'process.exit(0);', ''].join('\n'),
        'utf8',
      );
      const res = runReplica(spaced.fx.filmDir, {
        plan: { steps: [{ id: `step-${sc.label}`, argv: ['probe'], expect_exit: 0 }] },
        vsBin: stubBin,
        scriptsDir,
        repoRoot: repoDir,
        env: spaced.env,
      });
      assert.equal(res.exitCode, 2, `${sc.label} 含空格路径误写必须退出 2，实际 ${res.exitCode}`);
      assert.ok(
        res.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === sc.relPath),
        `${sc.label} 必须列出 ${sc.relPath}，实际：${JSON.stringify(res.report.real_dir_diffs)}`,
      );
      assert.equal(existsSync(sc.target), false);
    }

    // 动态路径非 Node 子进程误写（环境变量拼路径 + macOS Seatbelt 拆分路径拦截后吞错退出 0）仍必须退出 2 并列出被写文件
    const dynEnvTarget = join(spaced.fx.filmDir, 'miswrite-dyn-env.txt');
    const dynEnvStub = join(spaced.dir, 'stub-dyn-env.mjs');
    writeFileSync(
      dynEnvStub,
      [
        "import { spawnSync } from 'node:child_process';",
        `spawnSync('/bin/sh', ['-c', 'echo bad > "$LEAK_ROOT/miswrite-dyn-env.txt"'], { encoding: 'utf8', env: { ...process.env, LEAK_ROOT: ${JSON.stringify(spaced.fx.filmDir)} } });`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const dynEnvRes = runReplica(spaced.fx.filmDir, {
      plan: { steps: [{ id: 'step-dyn-env', argv: ['probe'], expect_exit: 0 }] },
      vsBin: dynEnvStub,
      scriptsDir,
      repoRoot: repoDir,
      env: spaced.env,
    });
    assert.equal(dynEnvRes.exitCode, 2, `动态 env 路径误写必须退出 2，实际 ${dynEnvRes.exitCode}`);
    assert.ok(
      dynEnvRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'miswrite-dyn-env.txt'),
      `动态 env 路径误写必须列出 miswrite-dyn-env.txt，实际：${JSON.stringify(dynEnvRes.report.real_dir_diffs)}`,
    );
    assert.equal(existsSync(dynEnvTarget), false);

    if (process.platform === 'darwin') {
      const splitTarget = join(spaced.fx.filmDir, 'miswrite-seatbelt-split.txt');
      const splitStub = join(spaced.dir, 'stub-seatbelt-split.mjs');
      const parentDir = dirname(spaced.fx.filmDir);
      const filmBase = spaced.fx.filmDir.slice(parentDir.length + 1);
      writeFileSync(
        splitStub,
        [
          "import { spawnSync } from 'node:child_process';",
          `spawnSync('/bin/sh', ['-c', 'p="$1/$2/miswrite-seatbelt-split.txt"; echo bad > "$p"', '--', ${JSON.stringify(parentDir)}, ${JSON.stringify(filmBase)}], { encoding: 'utf8' });`,
          'process.exit(0);',
          '',
        ].join('\n'),
        'utf8',
      );
      const splitRes = runReplica(spaced.fx.filmDir, {
        plan: { steps: [{ id: 'step-seatbelt-split', argv: ['probe'], expect_exit: 0 }] },
        vsBin: splitStub,
        scriptsDir,
        repoRoot: repoDir,
        env: spaced.env,
      });
      assert.equal(splitRes.exitCode, 2, `Seatbelt 动态拼接路径误写吞错仍必须退出 2，实际 ${splitRes.exitCode}`);
      assert.ok(
        splitRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'miswrite-seatbelt-split.txt'),
        `Seatbelt 拦截必须列出 miswrite-seatbelt-split.txt，实际：${JSON.stringify(splitRes.report.real_dir_diffs)}`,
      );
      assert.equal(existsSync(splitTarget), false);
    }
  }

  // 只读非 Node 子进程对照：cat / sh cat / cp 源为真实目录但目标在复制品内，均不得误报写入
  {
    const roStub = join(dir, 'stub-readonly-subproc.mjs');
    const realFilmJson = join(fx.filmDir, 'film.json');
    writeFileSync(
      roStub,
      [
        "import { spawnSync } from 'node:child_process';",
        `const r1 = spawnSync('cat', [${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r1.status !== 0 || !r1.stdout.includes('codename')) process.exit(11);",
        `const r2 = spawnSync('/bin/sh', ['-c', 'cat "$1"', '--', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r2.status !== 0 || !r2.stdout.includes('codename')) process.exit(12);",
        `const r3 = spawnSync('cp', [${JSON.stringify(realFilmJson)}, './readonly-copy.json'], { encoding: 'utf8' });`,
        "if (r3.status !== 0) process.exit(13);",
        "process.exit(0);",
        "",
      ].join('\n'),
      'utf8',
    );
    const roRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'readonly-probe', argv: ['probe'], expect_exit: 0 }] },
      vsBin: roStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(roRes.exitCode, 0, `只读子进程不得误报：${JSON.stringify(roRes.report.failure_reasons)}`);
    assert.equal(roRes.report.isolation.real_dir_write_attempts, 0);
    assert.deepEqual(roRes.report.real_dir_diffs, []);
    const roVerify = verifyReplica({ reportPath: roRes.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(roVerify.exitCode, 0, JSON.stringify(roVerify.reasons));
  }
});

test('SC3 快照清理与失败判据（#1109）：跑完删除快照与复制品并记进报告；做不了快照时退出非 0 并写明原因；verify 复核快照完整性', (t) => {
  const { dir, fx, env } = withLegacyFixture(t, 'vs-replica-snapshot-sc3-');
  const mockRepoParent = join(dir, 'mock-repo-parent');
  mkdirSync(mockRepoParent, { recursive: true });
  const { repoDir, scriptsDir } = initTempGitRepo(mockRepoParent, { copyRealScripts: true });

  const passPlan = {
    name: 'SC3 清理核验',
    steps: [{ id: 'status', argv: ['status', '--film', '.', '--json'], expect_exit: 0 }],
  };

  // 3a. 正常跑完后快照和复制品都已删除并记进报告
  const okRun = runReplica(fx.filmDir, {
    plan: passPlan,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(okRun.exitCode, 0, JSON.stringify(okRun.report.failure_reasons));
  assert.equal(okRun.report.snapshot.cleaned_up, true);
  assert.equal(okRun.report.copy.cleaned_up, true);
  assert.equal(existsSync(okRun.report.snapshot.path), false);
  assert.equal(existsSync(okRun.report.copy.path), false);

  // 3b. 做不了快照（快照根目录无法创建：目标为普通文件）时退出非 0、写明原因且不静默回退为停写
  const outsideDir = mkdtempSync(join(tmpdir(), 'vs-replica-sc3-block-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const blockingFile = join(outsideDir, 'not-a-directory');
  writeFileSync(blockingFile, 'block\n', 'utf8');
  assert.throws(
    () =>
      runReplica(fx.filmDir, {
        plan: passPlan,
        repoRoot: repoDir,
        scriptsDir,
        snapshotBaseDir: blockingFile,
        env,
      }),
    (err) => {
      assert.equal(err?.ruleCode, 'SNAPSHOT_FAILED');
      assert.equal(err?.exitCode, 2);
      assert.match(err?.message || '', /快照/);
      assert.match(err?.message || '', /不回退为要求停写/);
      return true;
    },
  );

  // 3c. 真实目录内文件不可读导致快照失败时 CLI 退出非 0、写明原因且隔离 TMPDIR（位于禁止根目录之外）零残留（非 root 环境）
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'vs-replica-sc3-iso-'));
    t.after(() => rmSync(isolatedTmp, { recursive: true, force: true }));
    assert.equal(isInside(isolatedTmp, dir), false, 'isolatedTmp 必须位于禁止根目录之外才会真正被选作快照根');
    const unreadableFile = join(fx.filmDir, 'unreadable-for-snapshot.txt');
    writeFileSync(unreadableFile, 'secret\n', 'utf8');
    chmodSync(unreadableFile, 0o000);
    t.after(() => {
      try {
        chmodSync(unreadableFile, 0o600);
        rmSync(unreadableFile, { force: true });
      } catch {
        // ignore
      }
    });
    const planFile = join(dir, 'plan-sc3-fail-snap.json');
    writeFileSync(planFile, JSON.stringify(passPlan, null, 2), 'utf8');
    const snapFailRes = runCli(
      ['replica', 'run', '--film', fx.filmDir, '--plan', planFile, '--json'],
      { ...env, TMPDIR: isolatedTmp, TEMP: isolatedTmp, TMP: isolatedTmp },
    );
    assert.equal(snapFailRes.status, 2, `${snapFailRes.stderr}\n${snapFailRes.stdout}`);
    assert.equal(snapFailRes.json?.code, 'SNAPSHOT_FAILED');
    assert.match(String(snapFailRes.json?.message || snapFailRes.stderr), /快照/);
    assert.deepEqual(readdirSync(isolatedTmp), [], '快照创建失败后不得在 TMPDIR 残留半成品快照目录');
    chmodSync(unreadableFile, 0o600);
    rmSync(unreadableFile, { force: true });
  }

  // 3d. verifyReplica 必须拦截缺少快照、篡改快照清单 SHA-256、未清理标记与磁盘残留快照目录
  const writeMutatedReport = (name, mutator) => {
    const cloned = structuredClone(okRun.report);
    delete cloned.content_sha256;
    mutator(cloned);
    const full = { ...cloned, content_sha256: sha256Json(cloned) };
    const serialized = serializeReplicaReport(full);
    const outPath = join(dir, `${name}.json`);
    const sha = sha256Buffer(Buffer.from(serialized, 'utf8'));
    writeFileSync(outPath, serialized, 'utf8');
    writeFileSync(`${outPath}.sha256`, `${sha}  ${name}.json\n`, 'utf8');
    return outPath;
  };

  const missingSnapVerify = verifyReplica({
    reportPath: writeMutatedReport('missing-snapshot', (r) => {
      delete r.snapshot;
    }),
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(missingSnapVerify.exitCode, 2);
  assert.ok(missingSnapVerify.reasons.some((msg) => msg.includes('快照记录')));

  const badManifestVerify = verifyReplica({
    reportPath: writeMutatedReport('bad-snapshot-manifest', (r) => {
      r.snapshot.manifest_sha256 = '0'.repeat(64);
    }),
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(badManifestVerify.exitCode, 2);
  assert.ok(badManifestVerify.reasons.some((msg) => msg.includes('snapshot.manifest_sha256')));

  const uncleanedFlagVerify = verifyReplica({
    reportPath: writeMutatedReport('uncleaned-snapshot-flag', (r) => {
      r.snapshot.cleaned_up = false;
    }),
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(uncleanedFlagVerify.exitCode, 2);
  assert.ok(uncleanedFlagVerify.reasons.some((msg) => msg.includes('快照未清理')));

  // 磁盘残留快照目录时 verify 必须检出
  mkdirSync(okRun.report.snapshot.path, { recursive: true });
  t.after(() => rmSync(okRun.report.snapshot.path, { recursive: true, force: true }));
  const leftoverVerify = verifyReplica({
    reportPath: okRun.report_path,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(leftoverVerify.exitCode, 2);
  assert.ok(leftoverVerify.reasons.some((msg) => msg.includes('快照仍残留')));
  rmSync(okRun.report.snapshot.path, { recursive: true, force: true });

  // 3e. 复制品删除抛 EBUSY 时，快照仍必须独立清理不得残留
  {
    const isolatedCleanupTmp = mkdtempSync(join(tmpdir(), 'vs-replica-sc3-ebusy-'));
    t.after(() => rmSync(isolatedCleanupTmp, { recursive: true, force: true }));
    const faultPreload = join(dir, 'inject-ebusy-preload.mjs');
    writeFileSync(
      faultPreload,
      [
        "import fs from 'node:fs';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "const origRmSync = fs.rmSync.bind(fs);",
        "fs.rmSync = function injectedRmSync(target, opts) {",
        "  if (typeof target === 'string' && target.includes('vs-rehearse-')) {",
        "    throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });",
        "  }",
        "  return origRmSync(target, opts);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join('\n'),
      'utf8',
    );
    const planFile = join(dir, 'plan-sc3-ebusy.json');
    writeFileSync(planFile, JSON.stringify(passPlan, null, 2), 'utf8');
    const faultRunner = join(dir, 'run-with-ebusy.mjs');
    writeFileSync(
      faultRunner,
      [
        `import { runReplica } from ${JSON.stringify(join(SKILL_ROOT, 'scripts', 'lib', 'replica.mjs'))};`,
        `const res = runReplica(${JSON.stringify(fx.filmDir)}, { planPath: ${JSON.stringify(planFile)}, repoRoot: ${JSON.stringify(repoDir)}, scriptsDir: ${JSON.stringify(scriptsDir)} });`,
        "process.stdout.write(JSON.stringify({ exitCode: res.exitCode, copy: res.report.copy, snapshot: res.report.snapshot, failure_reasons: res.report.failure_reasons }) + '\\n');",
        "",
      ].join('\n'),
      'utf8',
    );
    const ebusyRes = spawnSync(process.execPath, ['--import', faultPreload, faultRunner], {
      env: { ...process.env, ...env, TMPDIR: isolatedCleanupTmp, TEMP: isolatedCleanupTmp, TMP: isolatedCleanupTmp },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(ebusyRes.status, 0, `${ebusyRes.stderr}\n${ebusyRes.stdout}`);
    const parsed = JSON.parse(ebusyRes.stdout.trim());
    assert.equal(parsed.exitCode, 2, '复制品清理失败时整体必须退出 2');
    assert.equal(parsed.copy.cleaned_up, false);
    assert.equal(parsed.snapshot.cleaned_up, true, '复制品清理抛 EBUSY 时快照仍必须完成清理');
    assert.equal(existsSync(parsed.snapshot.path), false, '快照目录不得残留于磁盘');
    assert.ok(parsed.failure_reasons.some((r) => r.includes('EBUSY')));
    rmSync(parsed.copy.path, { recursive: true, force: true });
  }
});
