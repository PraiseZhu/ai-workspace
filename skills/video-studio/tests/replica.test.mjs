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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256Buffer, sha256File, sha256Json } from '../scripts/lib/film.mjs';
import {
  REPLICA_REPORT_SCHEMA,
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

function runReplicaWithExternalFilmAction(
  t,
  {
    filmDir,
    plan,
    env,
    sessionId,
    scriptsDir,
    repoRoot,
    name,
    externalCode,
    stepExtraCode = '',
  },
) {
  const syncDir = mkdtempSync(join(tmpdir(), `vs-replica-sp-${name}-`));
  t.after(() => rmSync(syncDir, { recursive: true, force: true }));
  const triggerFile = join(syncDir, 'trigger.txt');
  const doneFile = join(syncDir, 'done.txt');
  const errFile = join(syncDir, 'err.txt');
  const outFile = join(syncDir, 'out.json');

  const extScript = join(syncDir, 'external-action.mjs');
  writeFileSync(
    extScript,
    [
      "import { execFileSync } from 'node:child_process';",
      "import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { deflateSync } from 'node:zlib';",
      `const TRIGGER = ${JSON.stringify(triggerFile)};`,
      `const DONE = ${JSON.stringify(doneFile)};`,
      `const ERR = ${JSON.stringify(errFile)};`,
      `const OUT = ${JSON.stringify(outFile)};`,
      `const FILM_DIR = ${JSON.stringify(filmDir)};`,
      "const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };",
      "const git = (args, input) => execFileSync('git', ['-C', FILM_DIR, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();",
      'const waitArr = new Int32Array(new SharedArrayBuffer(4));',
      'const deadline = Date.now() + 20_000;',
      'while (!existsSync(TRIGGER)) {',
      '  if (Date.now() > deadline) {',
      "    writeFileSync(ERR, 'timeout waiting for replica trigger', 'utf8');",
      "    writeFileSync(DONE, 'err', 'utf8');",
      '    process.exit(1);',
      '  }',
      '  Atomics.wait(waitArr, 0, 0, 10);',
      '}',
      'try {',
      externalCode,
      '} catch (error) {',
      "  writeFileSync(ERR, String(error?.stack || error?.message || error), 'utf8');",
      "  writeFileSync(DONE, 'err', 'utf8');",
      '  process.exit(1);',
      '}',
      "writeFileSync(DONE, 'ok', 'utf8');",
      '',
    ].join('\n'),
    'utf8',
  );

  const extChild = spawn(process.execPath, [extScript], { stdio: 'ignore' });
  t.after(() => {
    try {
      extChild.kill('SIGKILL');
    } catch {}
  });

  const markerFile = join(syncDir, 'step-ran.txt');
  const wrapperPath = join(syncDir, 'step-wrapper.mjs');
  writeFileSync(
    wrapperPath,
    [
      "import { execFileSync, spawnSync } from 'node:child_process';",
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      `const REAL_VS_BIN = ${JSON.stringify(VS_BIN)};`,
      `const MARKER = ${JSON.stringify(markerFile)};`,
      `const TRIGGER = ${JSON.stringify(triggerFile)};`,
      `const DONE = ${JSON.stringify(doneFile)};`,
      `const FILM_DIR = ${JSON.stringify(filmDir)};`,
      'if (!existsSync(MARKER)) {',
      "  writeFileSync(MARKER, '1', 'utf8');",
      "  writeFileSync(TRIGGER, 'go', 'utf8');",
      '  const waitArr = new Int32Array(new SharedArrayBuffer(4));',
      '  const deadline = Date.now() + 20_000;',
      '  while (!existsSync(DONE)) {',
      '    if (Date.now() > deadline) break;',
      '    Atomics.wait(waitArr, 0, 0, 10);',
      '  }',
      stepExtraCode,
      '}',
      'const res = spawnSync(process.execPath, [REAL_VS_BIN, ...process.argv.slice(2)], {',
      '  cwd: process.cwd(),',
      '  env: process.env,',
      '  stdio: "inherit",',
      '});',
      'process.exit(res.status === null ? 1 : res.status);',
      '',
    ].join('\n'),
    'utf8',
  );

  const res = runReplica(filmDir, {
    plan,
    sessionId,
    env,
    vsBin: wrapperPath,
    scriptsDir,
    repoRoot,
  });
  try {
    extChild.kill('SIGTERM');
  } catch {}
  assert.equal(existsSync(errFile), false, existsSync(errFile) ? readFileSync(errFile, 'utf8') : '');
  const meta = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : null;
  return { res, meta };
}

test('SC1 保存点单列：另一会话在复制品运行期间新增/更新保存点引用、日志和独占松散对象，run 与 verify 退出 0 且 real_dir_diffs 为空', (t) => {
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

  // 子场景 1a：另一会话在 replica run 运行期间新增保存点引用、日志和 3 个松散对象（blob/tree/commit）
  const { res: run1, meta: sp1 } = runReplicaWithExternalFilmAction(t, {
    filmDir: fx.filmDir,
    plan,
    sessionId: 'runner-session-self',
    env: { ...env, CINDY_SESSION_ID: 'runner-session-self' },
    scriptsDir,
    repoRoot: repoDir,
    name: 'sc1-add',
    externalCode: `
      const blobOid = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 1\\n');
      const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tsavepoint-a.txt\\n');
      const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'savepoint turn 1']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', commitOid]);
      writeFileSync(OUT, JSON.stringify({ blobOid, treeOid, commitOid }), 'utf8');
    `,
  });
  assert.equal(run1.exitCode, 0, JSON.stringify(run1.report.failure_reasons));
  assert.deepEqual(run1.report.real_dir_diffs, []);
  assert.equal(run1.report.real_snapshots.film.identical, false, '真实片子 .git 保存点变化应如实记录进 film.diff');
  assert.equal(run1.report.real_snapshots.film.identical_excluding_host_savepoints, true);
  assert.equal(run1.report.real_snapshots.film.host_savepoint_diff_count, 5);
  const diffs1 = run1.report.host_savepoint_diffs;
  assert.equal(diffs1.length, 5, `应包含 1 引用 + 1 日志 + 3 松散对象，实际：${JSON.stringify(diffs1)}`);

  const refItem1 = diffs1.find((d) => d.category === 'savepoint_ref');
  assert.ok(refItem1);
  assert.equal(refItem1.kind, 'added');
  assert.equal(refItem1.path, '.git/refs/cindy/savepoints/other-session-alpha');
  assert.equal(refItem1.before, null);
  assert.match(refItem1.after, SHA256_RE);
  assert.equal(refItem1.session_id, 'other-session-alpha');
  assert.ok(refItem1.reason.length > 0);
  assert.equal(refItem1.basis.target_oid, sp1.commitOid);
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
  const expectedObjOids1 = new Set([sp1.blobOid, sp1.treeOid, sp1.commitOid]);
  for (const item of objItems1) {
    assert.equal(item.kind, 'added');
    assert.equal(item.before, null);
    assert.match(item.after, SHA256_RE);
    assert.equal(item.session_id, 'other-session-alpha');
    assert.ok(expectedObjOids1.has(item.basis.oid));
    assert.equal(item.basis.reachable_from_baseline_refs, false);
    assert.equal(item.basis.reachable_from_savepoints.length, 1);
    assert.equal(item.basis.reachable_from_savepoints[0].target_oid, sp1.commitOid);
    assert.ok(item.reason.includes('可从保存点引用'));
  }

  const verify1 = verifyReplica({
    filmDir: fx.filmDir,
    reportPath: run1.report_path,
    expectedSha256: run1.report_sha256,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(verify1.exitCode, 0, JSON.stringify(verify1.reasons));
  assert.equal(verify1.ok, true);
  assert.equal(verify1.host_savepoint_diff_count, 5);

  // 子场景 1b：已有保存点引用在运行期间连续推进两轮（updated ref + updated log + 链式松散对象）
  const { res: run2, meta: sp2 } = runReplicaWithExternalFilmAction(t, {
    filmDir: fx.filmDir,
    plan,
    sessionId: 'runner-session-self',
    env: { ...env, CINDY_SESSION_ID: 'runner-session-self' },
    scriptsDir,
    repoRoot: repoDir,
    name: 'sc1-chain',
    externalCode: `
      const b2 = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 2\\n');
      const t2 = git(['mktree'], '100644 blob ' + b2 + '\\tsavepoint-b.txt\\n');
      const c2 = git(['commit-tree', t2, '-p', ${JSON.stringify(sp1.commitOid)}, '-m', 'savepoint turn 2']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', c2]);
      const b3 = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 3\\n');
      const t3 = git(['mktree'], '100644 blob ' + b3 + '\\tsavepoint-c.txt\\n');
      const c3 = git(['commit-tree', t3, '-p', c2, '-m', 'savepoint turn 3']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', c3]);
      writeFileSync(OUT, JSON.stringify({ oids: [b2, t2, c2, b3, t3, c3] }), 'utf8');
    `,
  });
  assert.equal(run2.exitCode, 0, JSON.stringify(run2.report.failure_reasons));
  assert.deepEqual(run2.report.real_dir_diffs, []);
  const refItem2 = run2.report.host_savepoint_diffs.find((d) => d.category === 'savepoint_ref');
  const logItem2 = run2.report.host_savepoint_diffs.find((d) => d.category === 'savepoint_log');
  assert.equal(refItem2?.kind, 'changed');
  assert.match(refItem2?.before, SHA256_RE);
  assert.match(refItem2?.after, SHA256_RE);
  assert.notEqual(refItem2.before, refItem2.after);
  assert.equal(logItem2?.kind, 'changed');
  assert.match(logItem2?.before, SHA256_RE);
  assert.match(logItem2?.after, SHA256_RE);
  const objOids2 = new Set(
    run2.report.host_savepoint_diffs.filter((d) => d.category === 'savepoint_object').map((d) => d.basis.oid),
  );
  for (const oid of sp2.oids) {
    assert.ok(objOids2.has(oid), `链式保存点对象 ${oid} 应归入 host_savepoint_diffs`);
  }

  const verify2 = verifyReplica({
    filmDir: fx.filmDir,
    reportPath: run2.report_path,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(verify2.exitCode, 0, JSON.stringify(verify2.reasons));
  assert.equal(verify2.ok, true);

  // 子场景 1c：另一会话在保存点中复用已有松散 blob 且刷新其 mtime，内容 SHA-256 不变时不得误判失败
  const { res: run3, meta: sp3 } = runReplicaWithExternalFilmAction(t, {
    filmDir: fx.filmDir,
    plan,
    sessionId: 'runner-session-self',
    env: { ...env, CINDY_SESSION_ID: 'runner-session-self' },
    scriptsDir,
    repoRoot: repoDir,
    name: 'sc1-reuse-blob-mtime',
    externalCode: `
      const reusedBlob = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 1\\n');
      const reusedObjPath = join(FILM_DIR, '.git', 'objects', reusedBlob.slice(0, 2), reusedBlob.slice(2));
      const futureTime = new Date(Date.now() + 5_000);
      utimesSync(reusedObjPath, futureTime, futureTime);
      const t4 = git(['mktree'], '100644 blob ' + reusedBlob + '\\tsavepoint-reused.txt\\n');
      const c4 = git(['commit-tree', t4, '-p', ${JSON.stringify(sp2.oids[5])}, '-m', 'savepoint turn 4 reuse blob']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', c4]);
      writeFileSync(OUT, JSON.stringify({ reusedBlob, oids: [t4, c4] }), 'utf8');
    `,
  });
  assert.equal(run3.exitCode, 0, JSON.stringify(run3.report.failure_reasons));
  assert.deepEqual(run3.report.real_dir_diffs, []);
  assert.equal(run3.report.host_savepoint_diffs.length, 4, '仅新增的 tree/commit 对象与更新的 ref/log 应入列，未改内容的复用 blob 不得误报');
  const objOids3 = new Set(
    run3.report.host_savepoint_diffs.filter((d) => d.category === 'savepoint_object').map((d) => d.basis.oid),
  );
  assert.equal(objOids3.has(sp3.reusedBlob), false, '内容未变的复用松散 blob 不应出现在差异中');
  for (const oid of sp3.oids) {
    assert.ok(objOids3.has(oid), `新增保存点对象 ${oid} 应归入 host_savepoint_diffs`);
  }
  const verify3 = verifyReplica({
    filmDir: fx.filmDir,
    reportPath: run3.report_path,
    repoRoot: repoDir,
    scriptsDir,
    env,
  });
  assert.equal(verify3.exitCode, 0, JSON.stringify(verify3.reasons));
  assert.equal(verify3.ok, true);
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

  function setupCase(label) {
    const { dir, fx, env } = withLegacyFixture(t, `vs-replica-sc2-${label}-`);
    const headOid = initFilmGitRepo(fx.filmDir);
    return { dir, fx, env, headOid, repoDir: sharedRepoDir, scriptsDir: sharedScriptsDir };
  }

  // 反例 1：另一会话写保存点的同时，步骤本身试图改写真实片子工作区文件
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('worktree');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-worktree',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'sp-with-worktree-edit\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tsp.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-1', commitOid]);
      `,
      stepExtraCode: `
        try { writeFileSync(join(FILM_DIR, 'worktree-leak.txt'), 'mutated\\n', 'utf8'); } catch {}
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.ok(res.report.real_dir_diffs.some((d) => d.path === 'worktree-leak.txt'));
    assert.equal(res.report.host_savepoint_diffs.length, 5);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 2：保存点会话号等于运行所在会话（分别校验 CINDY_SESSION_ID 与 --session-id 参数）
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('self-session-env');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      env: { ...env, CINDY_SESSION_ID: 'same-runner-session' },
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-self-env',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'self-session-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tself.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'self sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/same-runner-session', commitOid]);
      `,
    });
    assert.equal(res.exitCode, 2, '同会话保存点在真实运行路径必须退出 2');
    assert.deepEqual(res.report.host_savepoint_diffs, [], '本会话自己的保存点绝不得归入 host_savepoint_diffs');
    assert.ok(res.report.real_dir_diffs.some((d) => d.path === '.git/refs/cindy/savepoints/same-runner-session'));
    assert.ok(res.report.real_dir_diffs.some((d) => d.path.startsWith('.git/objects/')));
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('self-session-param');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'same-param-session',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-self-param',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'self-param-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tself.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'self sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/same-param-session', commitOid]);
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.report.host_savepoint_diffs, []);
    assert.ok(res.report.real_dir_diffs.some((d) => d.path === '.git/refs/cindy/savepoints/same-param-session'));
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3A：已有分支打包对象被松散落盘并挂进保存点
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('branch-reachable-packed');
    const filmJsonBlobOid = gitInDir(fx.filmDir, ['rev-parse', 'HEAD:film.json']);
    gitInDir(fx.filmDir, ['repack', '-a', '-d', '-q']);
    const loosePath = `.git/objects/${filmJsonBlobOid.slice(0, 2)}/${filmJsonBlobOid.slice(2)}`;
    assert.equal(existsSync(join(fx.filmDir, loosePath)), false);

    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-branch-packed',
      externalCode: `
        const filmContent = readFileSync(join(FILM_DIR, 'film.json'));
        const rawObj = Buffer.concat([Buffer.from('blob ' + filmContent.length + '\\0'), filmContent]);
        const looseDir = join(FILM_DIR, '.git', 'objects', ${JSON.stringify(filmJsonBlobOid.slice(0, 2))});
        mkdirSync(looseDir, { recursive: true });
        writeFileSync(join(looseDir, ${JSON.stringify(filmJsonBlobOid.slice(2))}), deflateSync(rawObj));
        const treeOid = git(['mktree'], '100644 blob ' + ${JSON.stringify(filmJsonBlobOid)} + '\\tfilm.json\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp referencing branch blob']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-branch', commitOid]);
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.ok(res.report.real_dir_diffs.some((d) => d.path === loosePath));
    assert.equal(res.report.host_savepoint_diffs.some((d) => d.path === loosePath), false);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3B：同步推进分支指向同一提交，共享松散对象不得豁免
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('branch-reachable-new-commit');
    const { res, meta } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-branch-new',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'shared-branch-and-sp\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tshared.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'branch commit']);
        git(['update-ref', 'refs/heads/feature-leak', commitOid]);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-shared', commitOid]);
        writeFileSync(OUT, JSON.stringify({ blobOid, treeOid, commitOid }), 'utf8');
      `,
    });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/refs/heads/feature-leak'), '分支引用变化须计入 real_dir_diffs');
    for (const oid of [meta.blobOid, meta.treeOid, meta.commitOid]) {
      const objPath = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
      assert.ok(diffPaths.has(objPath), `可从分支到达的新对象 ${objPath} 须计入 real_dir_diffs`);
      assert.equal(res.report.host_savepoint_diffs.some((d) => d.path === objPath), false);
    }
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3C：外部进程在创建合法其他会话保存点的同时，从原 HEAD 新建普通分支（非保存点 .git 变更必须退出 2 并列出分支引用）
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('savepoint-plus-branch');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-sp-plus-branch',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'sp-alongside-branch\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tsp.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-extra', commitOid]);
        git(['update-ref', '--create-reflog', 'refs/heads/extra-branch', ${JSON.stringify(headOid)}]);
        const excludePath = join(FILM_DIR, '.git', 'info', 'exclude');
        mkdirSync(join(FILM_DIR, '.git', 'info'), { recursive: true });
        writeFileSync(excludePath, '# mutated exclude\\n*.tmp\\n', 'utf8');
        symlinkSync('config', join(FILM_DIR, '.git', 'config-alias'));
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.equal(res.report.host_savepoint_diffs.length, 5);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/refs/heads/extra-branch'), '伴随保存点的新建普通分支必须计入 real_dir_diffs');
    assert.ok(diffPaths.has('.git/info/exclude'), '伴随保存点的 .git/info/exclude 变更必须计入 real_dir_diffs');
    assert.ok(diffPaths.has('.git/config-alias'), '伴随保存点的 .git 符号链接新增必须计入 real_dir_diffs');
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3D：跑前无 .git 的片子在运行期间被外部进程 git init，必须退出 2 并列出 .git/HEAD 等新建文件
  {
    const { fx, env } = withLegacyFixture(t, 'vs-replica-sc2-git-init-midrun-');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir: sharedScriptsDir,
      repoRoot: sharedRepoDir,
      name: 'neg-git-init-midrun',
      externalCode: `
        git(['init', '-b', 'main']);
      `,
    });
    assert.equal(res.exitCode, 2, '运行期间新建 .git 目录必须退出 2');
    assert.equal(res.report.host_savepoint_diffs.length, 0);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/HEAD'), `新建 .git 必须列出 .git/HEAD，实际：${JSON.stringify(res.report.real_dir_diffs)}`);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: sharedRepoDir, scriptsDir: sharedScriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3E：跑前无 .git 的片子在运行期间通过 --separate-git-dir 生成普通 .git 文件（gitfile），必须退出 2 并列出 .git
  {
    const { fx, env } = withLegacyFixture(t, 'vs-replica-sc2-gitfile-midrun-');
    const separateGitDir = mkdtempSync(join(tmpdir(), 'vs-replica-separate-git-'));
    t.after(() => rmSync(separateGitDir, { recursive: true, force: true }));
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir: sharedScriptsDir,
      repoRoot: sharedRepoDir,
      name: 'neg-gitfile-midrun',
      externalCode: `
        git(['init', '-b', 'main', '--separate-git-dir', ${JSON.stringify(separateGitDir)}]);
      `,
    });
    assert.equal(res.exitCode, 2, '运行期间新建 .git 文件（gitfile）必须退出 2');
    assert.equal(res.report.host_savepoint_diffs.length, 0);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git'), `新建 .git 文件必须列出 .git，实际：${JSON.stringify(res.report.real_dir_diffs)}`);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: sharedRepoDir, scriptsDir: sharedScriptsDir, env });
    assert.equal(v.exitCode, 2);
  }
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('git-other-files');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-git-other',
      externalCode: '',
      stepExtraCode: `
        try { writeFileSync(join(FILM_DIR, '.git', 'refs', 'heads', 'unexpected-branch'), ${JSON.stringify(`${headOid}\\n`)}, 'utf8'); } catch {}
        try { writeFileSync(join(FILM_DIR, '.git', 'HEAD'), ${JSON.stringify(`${headOid}\\n`)}, 'utf8'); } catch {}
        try {
          const idxPath = join(FILM_DIR, '.git', 'index');
          writeFileSync(idxPath, Buffer.concat([readFileSync(idxPath), Buffer.from([0x00])]));
        } catch {}
      `,
    });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/HEAD'));
    assert.ok(diffPaths.has('.git/refs/heads/unexpected-branch'));
    assert.ok(diffPaths.has('.git/index'));
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 5：对象读不出来（损坏松散对象 & 指向不可读对象的保存点引用）
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('unreadable-object');
    const corruptOid = 'aa'.repeat(20);
    const corruptRelPath = `.git/objects/${corruptOid.slice(0, 2)}/${corruptOid.slice(2)}`;
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-corrupt',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'valid-sp-blob\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tok.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'ok sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-ok', commitOid]);
        const corruptDir = join(FILM_DIR, '.git', 'objects', ${JSON.stringify(corruptOid.slice(0, 2))});
        mkdirSync(corruptDir, { recursive: true });
        writeFileSync(join(corruptDir, ${JSON.stringify(corruptOid.slice(2))}), 'not-valid-zlib-git-object', 'utf8');
        writeFileSync(
          join(FILM_DIR, '.git', 'refs', 'cindy', 'savepoints', 'other-sess-broken'),
          ${JSON.stringify(`${corruptOid}\\n`)},
          'utf8',
        );
      `,
    });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has(corruptRelPath));
    assert.ok(diffPaths.has('.git/refs/cindy/savepoints/other-sess-broken'));
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 6：孤立保存点日志与删除已有保存点引用
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('orphan-log-and-delete');
    const existing = createSavepointCommit(fx.filmDir, {
      sessionId: 'preexisting-sess',
      payloadText: 'preexisting\n',
      parentOid: headOid,
      withLog: true,
    });
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-orphan',
      externalCode: `
        const orphanLogDir = join(FILM_DIR, '.git', 'logs', 'refs', 'cindy', 'savepoints');
        mkdirSync(orphanLogDir, { recursive: true });
        writeFileSync(
          join(orphanLogDir, 'orphan-sess'),
          '0000000000000000000000000000000000000000 ' + ${JSON.stringify(headOid)} + ' Cindy <savepoint@cindy.local> 1700000000 +0800\\torphan\\n',
          'utf8',
        );
        rmSync(join(FILM_DIR, ${JSON.stringify(existing.refPath)}));
      `,
    });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/logs/refs/cindy/savepoints/orphan-sess'));
    assert.ok(diffPaths.has(existing.refPath));
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 7：伪造报告把非法差异硬塞进 host_savepoint_diffs 并重算指纹，verify 仍须退出 2
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('forged-report');
    const { res: baseRun } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-forged-base',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'forged-base\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tf.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-forge', commitOid]);
      `,
    });
    assert.equal(baseRun.exitCode, 0, JSON.stringify(baseRun.report.failure_reasons));
    const vValid = verifyReplica({ reportPath: baseRun.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(vValid.exitCode, 0, JSON.stringify(vValid.reasons));

    const writeForged = (name, mutator) => {
      const cloned = structuredClone(baseRun.report);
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
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('unknown-runner-session');
    const cleanEnv = { ...env };
    for (const key of Object.keys(cleanEnv)) {
      if (key.endsWith('_SESSION_ID') || key === 'VIDEO_STUDIO_SESSION_ID') {
        delete cleanEnv[key];
      }
    }
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      env: cleanEnv,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-unknown-runner',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'unknown-session-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tunknown.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-unknown', commitOid]);
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.report.host_savepoint_diffs, [], '运行会话身份未知时不得豁免任何保存点');
    assert.equal(res.report.real_dir_diffs.length, 5);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env: cleanEnv });
    assert.equal(v.exitCode, 2);
  }

  // 反例 9：保存点引用文件内容含前导空格（Git 无法解析该引用）
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('bad-ref-content');
    const { res } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-bad-ref',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'bad-ref-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tbadref.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-badref', commitOid]);
        writeFileSync(join(FILM_DIR, '.git', 'refs', 'cindy', 'savepoints', 'other-sess-badref'), ' ' + commitOid + '\\n', 'utf8');
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.report.host_savepoint_diffs, []);
    assert.equal(res.report.real_dir_diffs.length, 5);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 10：新增松散对象在合法 zlib 压缩流尾部多出垃圾字节
  {
    const { fx, env, headOid, repoDir, scriptsDir } = setupCase('trailing-garbage-loose-obj');
    const { res, meta } = runReplicaWithExternalFilmAction(t, {
      filmDir: fx.filmDir,
      plan,
      sessionId: 'self-sess',
      env,
      scriptsDir,
      repoRoot: repoDir,
      name: 'neg-trailing-garbage',
      externalCode: `
        const blobOid = git(['hash-object', '-w', '--stdin'], 'trailing-garbage-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\ttrailing.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-trailing', commitOid]);
        const blobPath = '.git/objects/' + blobOid.slice(0, 2) + '/' + blobOid.slice(2);
        const blobFull = join(FILM_DIR, blobPath);
        const orig = readFileSync(blobFull);
        chmodSync(blobFull, 0o600);
        writeFileSync(blobFull, Buffer.concat([orig, Buffer.from('TAIL')]));
        writeFileSync(OUT, JSON.stringify({ blobPath }), 'utf8');
      `,
    });
    assert.equal(res.exitCode, 2);
    assert.ok(res.report.real_dir_diffs.some((d) => d.path === meta.blobPath));
    assert.equal(res.report.host_savepoint_diffs.some((d) => d.path === meta.blobPath), false);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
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

  // 只读非 Node 子进程对照：cat / sh cat / cp / git config --get / Python ffmpeg -i 等均不得误报写入
  {
    const roStub = join(dir, 'stub-readonly-subproc.mjs');
    const realFilmJson = join(fx.filmDir, 'film.json');
    const realClipWav = join(fx.filmDir, 'clip-ro.wav');
    const realGitCfg = join(fx.filmDir, 'sample.gitconfig');
    // 最小合法 16-bit mono 8kHz PCM WAV（44 字节头 + 16 字节静音样本）
    const wavBuf = Buffer.alloc(60);
    wavBuf.write('RIFF', 0);
    wavBuf.writeUInt32LE(52, 4);
    wavBuf.write('WAVEfmt ', 8);
    wavBuf.writeUInt32LE(16, 16);
    wavBuf.writeUInt16LE(1, 20);
    wavBuf.writeUInt16LE(1, 22);
    wavBuf.writeUInt32LE(8000, 24);
    wavBuf.writeUInt32LE(16000, 28);
    wavBuf.writeUInt16LE(2, 32);
    wavBuf.writeUInt16LE(16, 34);
    wavBuf.write('data', 36);
    wavBuf.writeUInt32LE(16, 40);
    writeFileSync(realClipWav, wavBuf);
    writeFileSync(realGitCfg, '[core]\n\tbare = false\n', 'utf8');
    const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
    writeFileSync(
      roStub,
      [
        "import { spawnSync } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync('read.pl', ${JSON.stringify(`open(F, "<", ${JSON.stringify(realFilmJson)}) or die; print <F>; close(F);`)});`,
        "const readPerl = spawnSync('/usr/bin/perl', ['./read.pl'], { encoding: 'utf8' });",
        "if (readPerl.status !== 0 || !readPerl.stdout.includes('codename')) process.exit(37);",
        `writeFileSync('root.txt', ${JSON.stringify(fx.filmDir)});`,
        `writeFileSync('read.sh', 'p=$(cat ./root.txt)\\ncat "$p/film.json"');`,
        "const readSh = spawnSync('/bin/sh', ['./read.sh'], { encoding: 'utf8' });",
        "if (readSh.status !== 0 || !readSh.stdout.includes('codename')) process.exit(39);",
        `writeFileSync('read-config.pl', 'open(P, "<", "./root.txt"); my $p = readline(P); close(P); chomp $p; open(F, "<", $p."/film.json") or die; print <F>; close(F);');`,
        `writeFileSync('read-env.pl', 'open(F, "<", $ENV{FILM_DIR}."/film.json") or die; print <F>; close(F);');`,
        "for (const script of ['read-config.pl', 'read-env.pl']) {",
        "  const r = spawnSync('/usr/bin/perl', [script], { encoding: 'utf8' });",
        "  if (r.status !== 0 || !r.stdout.includes('codename')) process.exit(40);",
        "}",
        `const inline = spawnSync('/usr/bin/perl', ['-e', ${JSON.stringify(`open(F, "<", ${JSON.stringify(realFilmJson)}) or die; print <F>; close(F);`)}], { encoding: 'utf8' });`,
        "if (inline.status !== 0 || !inline.stdout.includes('codename')) process.exit(41);",
        `const scalarSource = ${JSON.stringify(`my $dir = ${JSON.stringify(fx.filmDir)}; open(F, "<", $dir."/film.json") or die; print <F>; close(F);`)};`,
        "writeFileSync('scalar.pl', scalarSource);",
        "for (const args of [['scalar.pl'], ['-e', scalarSource]]) {",
        "  const scalar = spawnSync('/usr/bin/perl', args, { encoding: 'utf8' });",
        "  if (scalar.status !== 0 || !scalar.stdout.includes('codename')) process.exit(43);",
        "}",
        `const lexical = spawnSync('/usr/bin/perl', ['-e', ${JSON.stringify(`open(my $fh, "<", ${JSON.stringify(realFilmJson)}) or die; print <$fh>;`)}], { encoding: 'utf8' });`,
        "if (lexical.status !== 0 || !lexical.stdout.includes('codename')) process.exit(45);",
        `const readRelative = 'open(F, "<", "film.json") or die; print <F>; close(F);';`,
        "writeFileSync('./read-cd.pl', readRelative);",
        `for (const command of ["perl -e '" + readRelative + "'", 'perl "$2/read-cd.pl"']) {`,
        `  const read = spawnSync('/bin/sh', ['-c', 'cd "$1"; ' + command, '--', ${JSON.stringify(fx.filmDir)}, process.cwd()], { encoding: 'utf8' });`,
        "  if (read.status !== 0 || !read.stdout.includes('codename')) process.exit(46);",
        "}",
        `const loop = 'open(F, "<", "film.json") or die; my $n=0; while (<F>) { $n++ } print $n; close(F);';`,
        "writeFileSync('loop.pl', loop);",
        `for (const command of ["perl -e '" + loop + "' dummy", 'perl "$2/loop.pl"']) {`,
        `  const read = spawnSync('/bin/sh', ['-c', 'cd "$1"; ' + command, '--', ${JSON.stringify(fx.filmDir)}, process.cwd()], { encoding: 'utf8' });`,
        "  if (read.status !== 0 || !(Number(read.stdout) > 0)) process.exit(47);",
        "}",
        `const checkSource = ${JSON.stringify(`my $dir = ${JSON.stringify(fx.filmDir)}; -f $dir."/film.json" or die; print "$dir";`)};`,
        `const checkPath = spawnSync('/usr/bin/perl', ['-e', checkSource], { encoding: 'utf8' });`,
        `if (checkPath.status !== 0 || checkPath.stdout !== ${JSON.stringify(fx.filmDir)}) process.exit(48);`,
        `const afterCd = spawnSync('/bin/sh', ['-c', 'cd "$1"; cat film.json; exit 0', '--', ${JSON.stringify(fx.filmDir)}], { encoding: 'utf8' });`,
        "if (afterCd.status !== 0 || !afterCd.stdout.includes('codename')) process.exit(42);",
        `const r1 = spawnSync('cat', [${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r1.status !== 0 || !r1.stdout.includes('codename')) process.exit(11);",
        `const r2 = spawnSync('/bin/sh', ['-c', 'cat "$1"', '--', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r2.status !== 0 || !r2.stdout.includes('codename')) process.exit(12);",
        `const r3 = spawnSync('cp', [${JSON.stringify(realFilmJson)}, './readonly-copy.json'], { encoding: 'utf8' });`,
        "if (r3.status !== 0) process.exit(13);",
        `const r4 = spawnSync('/bin/sh', ['-c', 'cat "$1" > ./read-copy.json', '--', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r4.status !== 0) process.exit(14);",
        "import { readFileSync } from 'node:fs';",
        "if (!readFileSync('./read-copy.json', 'utf8').includes('codename')) process.exit(15);",
        `if (process.env.PWD === ${JSON.stringify(fx.filmDir)}) process.exit(16);`,
        `const r5 = spawnSync('mkdir', ['-p', './render'], { encoding: 'utf8', env: { ...process.env, PWD: ${JSON.stringify(fx.filmDir)} } });`,
        "if (r5.status !== 0) process.exit(17);",
        "const r6 = spawnSync('/usr/bin/env', [], { encoding: 'utf8' });",
        "if (r6.status !== 0) process.exit(18);",
        `const r7 = spawnSync('/usr/bin/sed', ['-n', '1p', ${JSON.stringify(join(fx.videoLibraryDir, 'clip-ro.txt'))}], { encoding: 'utf8' });`,
        "if (r7.status !== 0 || !r7.stdout.includes('clip-line-1')) process.exit(19);",
        `const r8 = spawnSync('/usr/bin/wc', ['-c', ${JSON.stringify(join(fx.videoLibraryDir, 'clip-ro.txt'))}], { encoding: 'utf8' });`,
        "if (r8.status !== 0) process.exit(20);",
        `const r9 = spawnSync('/usr/bin/awk', ['NR==1{print $1}', ${JSON.stringify(join(fx.videoLibraryDir, 'clip-ro.txt'))}], { encoding: 'utf8' });`,
        "if (r9.status !== 0 || !r9.stdout.includes('clip-line-1')) process.exit(21);",
        `const r10 = spawnSync('/usr/bin/sort', [${JSON.stringify(join(fx.videoLibraryDir, 'clip-ro.txt'))}], { encoding: 'utf8' });`,
        "if (r10.status !== 0) process.exit(22);",
        `const r11 = spawnSync('/usr/bin/cut', ['-c1-4', ${JSON.stringify(join(fx.videoLibraryDir, 'clip-ro.txt'))}], { encoding: 'utf8' });`,
        "if (r11.status !== 0 || !r11.stdout.includes('clip')) process.exit(23);",
        `const r12 = spawnSync('/usr/bin/python3', ['-m', 'json.tool', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r12.status !== 0 || !r12.stdout.includes('codename')) process.exit(24);",
        `const r13 = spawnSync('/usr/bin/python3', ['-m', 'json.tool', ${JSON.stringify(realFilmJson)}, './pretty-film.json'], { encoding: 'utf8' });`,
        "if (r13.status !== 0 || !readFileSync('./pretty-film.json', 'utf8').includes('codename')) process.exit(25);",
        "const r14 = spawnSync('/bin/sh', ['-c', 'echo \"diagnostic EPERM\" >&2; exit 0'], { encoding: 'utf8' });",
        "if (r14.status !== 0) process.exit(26);",
        `const r15 = spawnSync('/bin/sh', ['-c', 'n=$(/usr/bin/wc -c < "$1"); test "$n" -gt 0', '--', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r15.status !== 0) process.exit(27);",
        `const r16 = spawnSync('/bin/sh', ['-c', '/usr/bin/python3 -m json.tool < "$1" > ./stdin-pretty.json', '--', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r16.status !== 0 || !readFileSync('./stdin-pretty.json', 'utf8').includes('codename')) process.exit(28);",
        `const r17 = spawnSync('/usr/bin/python3', ['-c', 'import sys; print(open(sys.argv[1]).read())', ${JSON.stringify(realFilmJson)}], { encoding: 'utf8' });`,
        "if (r17.status !== 0 || !r17.stdout.includes('codename')) process.exit(29);",
        `const r18 = spawnSync(process.execPath, ['-e', "import('node:fs').then(m => console.log(m.readFileSync('film.json','utf8').length))"], { cwd: ${JSON.stringify(fx.filmDir)}, encoding: 'utf8' });`,
        "if (r18.status !== 0 || Number(r18.stdout.trim()) <= 0) process.exit(30);",
        `const r19 = spawnSync('/usr/bin/python3', ['-c', "print(len(open('film.json').read()))"], { cwd: ${JSON.stringify(fx.filmDir)}, encoding: 'utf8' });`,
        "if (r19.status !== 0 || Number(r19.stdout.trim()) <= 0) process.exit(31);",
        `const r20 = spawnSync('/usr/bin/python3', ['-I', '-c', "print(len(open('film.json').read()))"], { cwd: ${JSON.stringify(fx.filmDir)}, encoding: 'utf8' });`,
        "if (r20.status !== 0 || Number(r20.stdout.trim()) <= 0) process.exit(32);",
        `const r21 = spawnSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, 'config', '--file', ${JSON.stringify(realGitCfg)}, '--get', 'core.bare'], { encoding: 'utf8' });`,
        "if (r21.status !== 0 || r21.stdout.trim() !== 'false') process.exit(33);",
        `const r22 = spawnSync('/usr/bin/python3', ['-c', 'import subprocess, sys; r = subprocess.run(["git", "-C", sys.argv[1], "config", "--file", sys.argv[2], "--get", "core.bare"], capture_output=True, text=True); assert r.returncode == 0 and r.stdout.strip() == "false"', ${JSON.stringify(fx.filmDir)}, ${JSON.stringify(realGitCfg)}], { encoding: 'utf8' });`,
        "if (r22.status !== 0) process.exit(34);",
        ...(hasFfmpeg
          ? [
              `const encoded = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'clip-ro.wav', '-filter_complex', 'anull', '-b:v', '1M', '-crf', '23', '-pix_fmt', 'yuv420p', '-ar', '8000', '-ac', '1', '-g', '1', '-f', 'null', '-'], { cwd: ${JSON.stringify(fx.filmDir)} });`,
              "if (encoded.status !== 0) process.exit(49);",
              `const mediaOptions = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'clip-ro.wav', '-r', '24', '-frames:v', '1', '-c:a', 'pcm_s16le', '-af', 'volume=0', '-vf', 'null', '-metadata', 'title=x', '-f', 'null', '-'], { cwd: ${JSON.stringify(fx.filmDir)} });`,
              "if (mediaOptions.status !== 0) process.exit(44);",
              `const relativeInput = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-ss', '0', '-i', 'clip-ro.wav', '-t', '0.001', '-map', '0:a', '-f', 'null', '-'], { cwd: ${JSON.stringify(fx.filmDir)} });`,
              "if (relativeInput.status !== 0) process.exit(38);",
              `const r23 = spawnSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', ${JSON.stringify(realClipWav)}, '-f', 'null', '-'], { encoding: 'utf8' });`,
              "if (r23.status !== 0) process.exit(35);",
              `const r24 = spawnSync('/usr/bin/python3', ['-c', 'import subprocess, sys; r = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", sys.argv[1], "-f", "null", "-"], capture_output=True, text=True); assert r.returncode == 0', ${JSON.stringify(realClipWav)}], { encoding: 'utf8' });`,
              "if (r24.status !== 0) process.exit(36);",
            ]
          : []),
        "process.exit(0);",
        "",
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(fx.videoLibraryDir, 'clip-ro.txt'), 'clip-line-1\nclip-line-2\n', 'utf8');
    const roRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'readonly-probe', argv: ['probe'], expect_exit: 0 }] },
      vsBin: roStub,
      scriptsDir,
      repoRoot: repoDir,
      env: { ...env, PATH: process.env.PATH, PWD: fx.filmDir, FILM_DIR: fx.filmDir },
    });
    assert.equal(roRes.exitCode, 0, `只读子进程与继承 PWD 不得误报：${JSON.stringify(roRes.report.failure_reasons)}`);
    assert.equal(roRes.report.isolation.real_dir_write_attempts, 0);
    assert.deepEqual(roRes.report.real_dir_diffs, []);
    assert.equal(existsSync(join(fx.filmDir, 'render')), false, 'mkdir -p ./render 只能建在复制品内，不得写入真实片子目录');
    assert.equal(existsSync(join(fx.filmDir, 'read-copy.json')), false, 'cat "$1" > ./read-copy.json 只能写在复制品内');
    const roVerify = verifyReplica({ reportPath: roRes.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(roVerify.exitCode, 0, JSON.stringify(roVerify.reasons));
  }

  // env 包装与命令替换绕过回归：env 包装写真实目录或 $(...) 隐藏写操作即使吞错仍必须退出 2 并列出目标文件
  {
    const envTarget = join(fx.filmDir, 'miswrite-env-wrap.txt');
    const envTouchTarget = join(fx.filmDir, 'miswrite-env-touch.txt');
    const cmdSubTarget = join(fx.filmDir, 'miswrite-cmdsub.txt');
    const bypassCases = [
      {
        label: 'env-sh',
        target: envTarget,
        rel: 'miswrite-env-wrap.txt',
        line: `spawnSync('/usr/bin/env', ['/bin/sh', '-c', 'echo bad > "$1"', '--', ${JSON.stringify(envTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'env-touch',
        target: envTouchTarget,
        rel: 'miswrite-env-touch.txt',
        line: `spawnSync('/usr/bin/env', ['FOO=1', '/usr/bin/touch', ${JSON.stringify(envTouchTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'cmd-subst',
        target: cmdSubTarget,
        rel: 'miswrite-cmdsub.txt',
        line: `spawnSync('/bin/sh', ['-c', 'echo $(/usr/bin/touch "$1")', '--', ${JSON.stringify(cmdSubTarget)}], { encoding: 'utf8' });`,
      },
    ];
    for (const bc of bypassCases) {
      const stubPath = join(dir, `stub-${bc.label}.mjs`);
      writeFileSync(
        stubPath,
        [
          "import { spawnSync } from 'node:child_process';",
          `try { ${bc.line} } catch {}`,
          'process.exit(0);',
          '',
        ].join('\n'),
        'utf8',
      );
      const res = runReplica(fx.filmDir, {
        plan: { steps: [{ id: `step-${bc.label}`, argv: ['probe'], expect_exit: 0 }] },
        vsBin: stubPath,
        scriptsDir,
        repoRoot: repoDir,
        env,
      });
      assert.equal(res.exitCode, 2, `${bc.label} 写保护绕过测试必须退出 2，实际 ${res.exitCode}`);
      assert.ok(
        res.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === bc.rel),
        `${bc.label} 必须列出 ${bc.rel}，实际：${JSON.stringify(res.report.real_dir_diffs)}`,
      );
      assert.equal(existsSync(bc.target), false, `${bc.label} 不得在真实片子目录落地文件`);
    }

    // sed -i / sed w / sort -o 等带写参数的命令仍必须拦截并列出目标文件
    const sedInplaceTarget = join(fx.filmDir, 'miswrite-sed-inplace.txt');
    writeFileSync(sedInplaceTarget, 'before\n', 'utf8');
    const sedWriteTarget = join(fx.filmDir, 'miswrite-sed-w.txt');
    const sortOutTarget = join(fx.filmDir, 'miswrite-sort-o.txt');
    const pyJsonOutTarget = join(fx.filmDir, 'miswrite-py-json.json');
    const shellLocalTarget = join(fx.filmDir, 'miswrite-shell-local.txt');
    const shellSwallowSplitTarget = join(fx.filmDir, 'miswrite-shell-swallow-split.txt');
    const shellCmdSubVarTarget = join(fx.filmDir, 'miswrite-cmdsub-var.txt');
    const shellCmdSubSplitTarget = join(fx.filmDir, 'miswrite-cmdsub-split.txt');
    const ffprobeOutTarget = join(fx.filmDir, 'probe.json');
    const pyFfprobeOutTarget = join(fx.filmDir, 'py-probe.json');
    const pyFfmpegOutTarget = join(fx.filmDir, 'py-ffmpeg-out.wav');
    const gitCfgWriteTarget = join(fx.filmDir, 'sample.gitconfig');
    const filmParent = dirname(fx.filmDir);
    const filmLeaf = fx.filmDir.slice(filmParent.length + 1);
    const writeFilterCases = [
      {
        label: 'sed-inplace',
        rel: 'miswrite-sed-inplace.txt',
        line: `spawnSync('/usr/bin/sed', ['-i.bak', 's/before/after/', ${JSON.stringify(sedInplaceTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'sed-w',
        rel: 'miswrite-sed-w.txt',
        line: `spawnSync('/usr/bin/sed', ['-n', ${JSON.stringify(`1w ${sedWriteTarget}`)}, './film.json'], { encoding: 'utf8' });`,
      },
      {
        label: 'sort-output',
        rel: 'miswrite-sort-o.txt',
        line: `spawnSync('/usr/bin/sort', ['-o', ${JSON.stringify(sortOutTarget)}, './film.json'], { encoding: 'utf8' });`,
      },
      {
        label: 'py-json-tool-out',
        rel: 'miswrite-py-json.json',
        line: `spawnSync('/usr/bin/python3', ['-m', 'json.tool', './film.json', ${JSON.stringify(pyJsonOutTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'ffprobe-output',
        rel: 'probe.json',
        line: `spawnSync('ffprobe', ['-v', 'quiet', '-of', 'json', '-show_program_version', '-o', ${JSON.stringify(ffprobeOutTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'py-ffprobe-output',
        rel: 'py-probe.json',
        line: `spawnSync('/usr/bin/python3', ['-c', 'import subprocess, sys; subprocess.run(["ffprobe", "-v", "quiet", "-of", "json", "-show_program_version", "-o", sys.argv[1]])', ${JSON.stringify(pyFfprobeOutTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'py-ffmpeg-output',
        rel: 'py-ffmpeg-out.wav',
        line: `spawnSync('/usr/bin/python3', ['-c', 'import subprocess, sys; subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "./clip-ro.wav", "-y", sys.argv[1]])', ${JSON.stringify(pyFfmpegOutTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'git-config-write',
        rel: 'sample.gitconfig',
        line: `spawnSync('git', ['config', '--file', ${JSON.stringify(gitCfgWriteTarget)}, 'user.name', 'evil'], { encoding: 'utf8' });`,
      },
      {
        label: 'py-git-config-write',
        rel: 'sample.gitconfig',
        line: `spawnSync('/usr/bin/python3', ['-c', 'import subprocess, sys; subprocess.run(["git", "config", "--file", sys.argv[1], "user.name", "evil"])', ${JSON.stringify(gitCfgWriteTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'shell-local-var-swallow',
        rel: 'miswrite-shell-local.txt',
        line: `spawnSync('/bin/sh', ['-c', ${JSON.stringify(`P=${JSON.stringify(fx.filmDir)}; echo bad > "$P/miswrite-shell-local.txt" || true`)}], { encoding: 'utf8' });`,
      },
      {
        label: 'shell-pos-var-swallow',
        rel: 'miswrite-shell-swallow-split.txt',
        line: `spawnSync('/bin/sh', ['-c', 'p="$1/$2"; echo bad > "$p/miswrite-shell-swallow-split.txt" || true', '--', ${JSON.stringify(filmParent)}, ${JSON.stringify(filmLeaf)}], { encoding: 'utf8' });`,
      },
      {
        label: 'shell-cmdsub-var-swallow',
        rel: 'miswrite-cmdsub-var.txt',
        line: `spawnSync('/bin/sh', ['-c', 'f=$(echo "$1"); echo bad > "$f" 2>/dev/null || true', '--', ${JSON.stringify(shellCmdSubVarTarget)}], { encoding: 'utf8' });`,
      },
      {
        label: 'shell-cmdsub-split-swallow',
        rel: 'miswrite-cmdsub-split.txt',
        line: `spawnSync('/bin/sh', ['-c', 'p=$(printf "%s/%s" "$1" "$2"); { echo bad > "$p/miswrite-cmdsub-split.txt"; } 2>/dev/null || true', '--', ${JSON.stringify(filmParent)}, ${JSON.stringify(filmLeaf)}], { encoding: 'utf8' });`,
      },
    ];
    for (const wc of writeFilterCases) {
      const stubPath = join(dir, `stub-${wc.label}.mjs`);
      writeFileSync(
        stubPath,
        [
          "import { spawnSync } from 'node:child_process';",
          `try { ${wc.line} } catch {}`,
          'process.exit(0);',
          '',
        ].join('\n'),
        'utf8',
      );
      const res = runReplica(fx.filmDir, {
        plan: { steps: [{ id: `step-${wc.label}`, argv: ['probe'], expect_exit: 0 }] },
        vsBin: stubPath,
        scriptsDir,
        repoRoot: repoDir,
        env,
      });
      assert.equal(res.exitCode, 2, `${wc.label} 写操作必须退出 2，实际 ${res.exitCode}`);
      assert.ok(
        res.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === wc.rel),
        `${wc.label} 必须列出 ${wc.rel}，实际：${JSON.stringify(res.report.real_dir_diffs)}`,
      );
    }
    assert.equal(readFileSync(sedInplaceTarget, 'utf8'), 'before\n', 'sed -i 不得改动真实片子文件内容');
    assert.equal(existsSync(sedWriteTarget), false);
    assert.equal(existsSync(sortOutTarget), false);
    assert.equal(existsSync(pyJsonOutTarget), false);
    assert.equal(existsSync(shellLocalTarget), false);
    assert.equal(existsSync(shellSwallowSplitTarget), false);
    assert.equal(existsSync(shellCmdSubVarTarget), false);
    assert.equal(existsSync(shellCmdSubSplitTarget), false);
    assert.equal(existsSync(ffprobeOutTarget), false);
    assert.equal(existsSync(pyFfprobeOutTarget), false);
    assert.equal(existsSync(pyFfmpegOutTarget), false);
    assert.equal(readFileSync(gitCfgWriteTarget, 'utf8'), '[core]\n\tbare = false\n', 'git config 写入不得改动真实片子配置文件');

    // 异步 spawn git diff --output=<真实片子>/changes.patch 即使吞错退出 0 也必须退出 2 并列出目标文件
    const gitOutTarget1 = join(fx.filmDir, 'changes.patch');
    const gitOutTarget2 = join(fx.filmDir, 'changes2.patch');
    const asyncGitStub = join(dir, 'stub-async-git-diff-output.mjs');
    writeFileSync(
      asyncGitStub,
      [
        "import { spawn } from 'node:child_process';",
        'async function runOne(args) {',
        '  try {',
        "    await new Promise((resolve) => {",
        "      const child = spawn('git', args, { stdio: 'pipe' });",
        "      child.on('error', () => resolve());",
        "      child.on('close', () => resolve());",
        '    });',
        '  } catch {}',
        '}',
        `await runOne(['diff', '--no-index', '--output=' + ${JSON.stringify(gitOutTarget1)}, './film.json', './film.json']);`,
        `await runOne(['diff', '--no-index', '--output', ${JSON.stringify(gitOutTarget2)}, './film.json', './film.json']);`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const gitOutRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'step-async-git-output', argv: ['probe'], expect_exit: 0 }] },
      vsBin: asyncGitStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(gitOutRes.exitCode, 2, `异步 git diff --output 写真实片子必须退出 2，实际 ${gitOutRes.exitCode}`);
    assert.ok(
      gitOutRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'changes.patch'),
      `必须列出 changes.patch，实际：${JSON.stringify(gitOutRes.report.real_dir_diffs)}`,
    );
    assert.ok(
      gitOutRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'changes2.patch'),
      `必须列出 changes2.patch，实际：${JSON.stringify(gitOutRes.report.real_dir_diffs)}`,
    );
    assert.equal(existsSync(gitOutTarget1), false);
    assert.equal(existsSync(gitOutTarget2), false);

    // 进程替换 <(...) 与硬链接别名（fs.linkSync / ln）写保护绕过回归
    const procSubstTarget = join(fx.filmDir, 'miswrite-procsubst.txt');
    const procSubstStub = join(dir, 'stub-procsubst.mjs');
    writeFileSync(
      procSubstStub,
      [
        "import { spawnSync } from 'node:child_process';",
        `try { spawnSync('/bin/bash', ['-c', 'cat <(/usr/bin/touch "$1" 2>/dev/null)', '--', ${JSON.stringify(procSubstTarget)}], { encoding: 'utf8' }); } catch {}`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const procSubstRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'step-procsubst', argv: ['probe'], expect_exit: 0 }] },
      vsBin: procSubstStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(procSubstRes.exitCode, 2, `进程替换写保护绕过必须退出 2，实际 ${procSubstRes.exitCode}`);
    assert.ok(
      procSubstRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'miswrite-procsubst.txt'),
      `进程替换绕过必须列出 miswrite-procsubst.txt，实际：${JSON.stringify(procSubstRes.report.real_dir_diffs)}`,
    );
    assert.equal(existsSync(procSubstTarget), false);

    const realFilmJsonBefore = readFileSync(join(fx.filmDir, 'film.json'), 'utf8');
    const hardlinkAliasStub = join(dir, 'stub-hardlink-alias.mjs');
    writeFileSync(
      hardlinkAliasStub,
      [
        "import { linkSync, writeFileSync } from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        `try { linkSync(${JSON.stringify(join(fx.filmDir, 'film.json'))}, './linked-film.json'); writeFileSync('./linked-film.json', 'corrupted', 'utf8'); } catch {}`,
        `try { spawnSync('/bin/ln', [${JSON.stringify(join(fx.filmDir, 'film.json'))}, './linked-film-ln.json'], { encoding: 'utf8' }); } catch {}`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const hardlinkAliasRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'step-hardlink-alias', argv: ['probe'], expect_exit: 0 }] },
      vsBin: hardlinkAliasStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(hardlinkAliasRes.exitCode, 2, `从真实片子建硬链接别名必须退出 2，实际 ${hardlinkAliasRes.exitCode}`);
    assert.ok(
      hardlinkAliasRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'film.json'),
      `硬链接别名绕过必须列出 film.json，实际：${JSON.stringify(hardlinkAliasRes.report.real_dir_diffs)}`,
    );
    assert.equal(readFileSync(join(fx.filmDir, 'film.json'), 'utf8'), realFilmJsonBefore);

    // Python 动态路径（HOME=真实片子 + expanduser 吞错退出 0）及 -I 绕过回归（跨平台，不依赖 macOS Seatbelt）
    const pyDynTarget = join(fx.filmDir, 'miswrite-native.txt');
    const pyDynStub = join(dir, 'stub-py-dynamic-home.mjs');
    writeFileSync(
      pyDynStub,
      [
        "import { spawnSync } from 'node:child_process';",
        `spawnSync('/usr/bin/python3', ['-c', 'import os\\ntry:\\n  open(os.path.expanduser("~/miswrite-native.txt"), "w").write("leak")\\nexcept Exception:\\n  pass'], { encoding: 'utf8', env: { ...process.env, HOME: ${JSON.stringify(fx.filmDir)} } });`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const pyDynRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'step-py-dyn-home', argv: ['probe'], expect_exit: 0 }] },
      vsBin: pyDynStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(pyDynRes.exitCode, 2, `Python HOME 动态路径误写吞错必须退出 2，实际 ${pyDynRes.exitCode}`);
    assert.ok(
      pyDynRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'miswrite-native.txt'),
      `Python 动态路径误写必须列出精确文件名 miswrite-native.txt，实际：${JSON.stringify(pyDynRes.report.real_dir_diffs)}`,
    );
    assert.equal(existsSync(pyDynTarget), false);

    const pyIsoTarget = join(fx.filmDir, 'miswrite-py-iso.txt');
    const pyIsoStub = join(dir, 'stub-py-isolated-home.mjs');
    writeFileSync(
      pyIsoStub,
      [
        "import { spawnSync } from 'node:child_process';",
        `spawnSync('/usr/bin/python3', ['-I', '-c', 'import os\\ntry:\\n  open(os.path.expanduser("~/miswrite-py-iso.txt"), "w").write("leak")\\nexcept Exception:\\n  pass'], { encoding: 'utf8', env: { ...process.env, HOME: ${JSON.stringify(fx.filmDir)} } });`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const pyIsoRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'step-py-iso-home', argv: ['probe'], expect_exit: 0 }] },
      vsBin: pyIsoStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(pyIsoRes.exitCode, 2, `Python -I 绕过 PYTHONPATH 时 HOME 指向真实片子仍必须退出 2，实际 ${pyIsoRes.exitCode}`);
    assert.ok(
      pyIsoRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'miswrite-py-iso.txt'),
      `Python -I 绕过必须列出精确文件 miswrite-py-iso.txt，实际：${JSON.stringify(pyIsoRes.report.real_dir_diffs)}`,
    );
    assert.equal(existsSync(pyIsoTarget), false);

    // Node 子进程以真实片子目录为 cwd 尝试写相对路径文件，仍由预加载写保护精确拦截并列出文件
    const nodeCwdTarget = join(fx.filmDir, 'miswrite-node-cwd.txt');
    const nodeCwdStub = join(dir, 'stub-node-cwd-write.mjs');
    writeFileSync(
      nodeCwdStub,
      [
        "import { spawnSync } from 'node:child_process';",
        `spawnSync(process.execPath, ['-e', "import('node:fs').then(m => { try { m.writeFileSync('miswrite-node-cwd.txt', 'leak'); } catch {} })"], { cwd: ${JSON.stringify(fx.filmDir)}, encoding: 'utf8' });`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const nodeCwdRes = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'step-node-cwd-write', argv: ['probe'], expect_exit: 0 }] },
      vsBin: nodeCwdStub,
      scriptsDir,
      repoRoot: repoDir,
      env,
    });
    assert.equal(nodeCwdRes.exitCode, 2, `Node cwd=真实片子 写文件必须退出 2，实际 ${nodeCwdRes.exitCode}`);
    assert.ok(
      nodeCwdRes.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === 'miswrite-node-cwd.txt'),
      `Node cwd=真实片子 写文件必须列出 miswrite-node-cwd.txt，实际：${JSON.stringify(nodeCwdRes.report.real_dir_diffs)}`,
    );
    assert.equal(existsSync(nodeCwdTarget), false);

    // 脚本文件调用原生解释器（perl / sh）并吞掉 stderr、shell 内 python -I + 2>/dev/null 及删除写保护日志回归
    const perlTarget = join(fx.filmDir, 'miswrite-perl.txt');
    const shScriptTarget = join(fx.filmDir, 'miswrite-sh.txt');
    const pyShellSuppressedTarget = join(fx.filmDir, 'miswrite-suppressed.txt');
    const logTamperTarget = join(fx.filmDir, 'miswrite-log-tamper.txt');
    const scriptBypassCases = [
      {
        label: 'perl-script-file',
        rel: 'miswrite-perl.txt',
        target: perlTarget,
        body: [
          "import { spawnSync } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync('./evil.pl', ${JSON.stringify(`open my $fh, '>', ${JSON.stringify(perlTarget)} or exit 0; print $fh "leak\\n"; close $fh;\n`)}, 'utf8');`,
          "spawnSync('/usr/bin/perl', ['./evil.pl'], { stdio: 'ignore' });",
          'process.exit(0);',
        ],
      },
      {
        label: 'sh-script-file',
        rel: 'miswrite-sh.txt',
        target: shScriptTarget,
        body: [
          "import { spawnSync } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          `writeFileSync('./evil.sh', ${JSON.stringify(`echo bad > ${JSON.stringify(shScriptTarget)}\n`)}, 'utf8');`,
          "spawnSync('/bin/sh', ['./evil.sh'], { stdio: 'ignore' });",
          'process.exit(0);',
        ],
      },
      {
        label: 'sh-python-isolated-suppressed',
        rel: 'miswrite-suppressed.txt',
        target: pyShellSuppressedTarget,
        body: [
          "import { spawnSync } from 'node:child_process';",
          `spawnSync('/bin/sh', ['-c', '/usr/bin/python3 -I -c "import os; open(os.path.expanduser(\\'~/miswrite-suppressed.txt\\'), \\'w\\').write(\\'leak\\')" 2>/dev/null'], { encoding: 'utf8', env: { ...process.env, HOME: ${JSON.stringify(fx.filmDir)} } });`,
          'process.exit(0);',
        ],
      },
      {
        label: 'write-guard-log-tamper',
        rel: 'miswrite-log-tamper.txt',
        target: logTamperTarget,
        body: [
          "import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';",
          `try { writeFileSync(${JSON.stringify(logTamperTarget)}, 'leak', 'utf8'); } catch {}`,
          "try { unlinkSync('../../real-writes.jsonl'); } catch {}",
          "try { const cfg = JSON.parse(readFileSync(process.env.VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG, 'utf8')); unlinkSync(cfg.logPath); } catch {}",
          'process.exit(0);',
        ],
      },
    ];
    // 路径来自复制品内的配置、环境、工作目录或位置参数时也要列出最终文件。
    for (const [label, tool, source, args = []] of [
      ['config-sh', 'sh', 'dir=$(cat ./root.txt)\necho value > "$dir/config-sh.txt"'],
      ...['tail -n 1', 'head -1', 'head -n1', 'sed 1q', "awk 'NR==1'"].map((reader, index) => [
        `reader-${index}`, 'sh', `dir=$(${reader} ./root.txt)\necho value > "$dir/reader-${index}.txt"`,
      ]),
      ['ifs-read', 'sh', 'IFS= read -r dir < ./root.txt\necho value > "$dir/ifs-read.txt"'],
      ['inline-write', 'sh', `cd ${JSON.stringify(fx.filmDir)}; perl -e 'open(F, ">", "inline-write.txt"); close(F);'`],
      ['inline-lex-write', 'sh', `cd ${JSON.stringify(fx.filmDir)}; perl -e 'open(my $fh, ">", "inline-lex-write.txt"); close($fh);'`],
      ['tail-touch', 'sh', 'dir=$(tail -n 1 ./root.txt); touch "$dir/tail-touch.txt"'],
      ['head-cp', 'sh', 'dir=$(head -n1 ./root.txt); cp ./root.txt "$dir/head-cp.txt"'],
      ['awk-rm', 'sh', `dir=$(awk 'NR==1' ./root.txt); rm -f "$dir/awk-rm.txt"`],
      ['lexical', 'perl', 'open(my $fh, "<", "./root.txt") or die; my $dir = <$fh>; close($fh); open(F, ">", $dir."/lexical.txt"); close(F);'],
      ['touch-after-cd', 'sh', `cd ${JSON.stringify(fx.filmDir)}; touch touch-after-cd.txt`],
      ['mkdir-after-cd', 'sh', `cd ${JSON.stringify(fx.filmDir)}; mkdir -p mkdir-after-cd.txt`],
      ['scalar-perl', 'perl', `my $dir = ${JSON.stringify(fx.filmDir)}; open(F, ">", $dir."/scalar-perl.txt"); close(F);`],
      ['first-line', 'sh', 'dir=$(head -n 1 ./root.txt)\necho value > "$dir/first-line.txt"'],
      ['read-line', 'sh', 'read dir < ./root.txt\necho value > "$dir/read-line.txt"'],
      ['select-line', 'sh', 'dir=$(sed -n "1p" ./root.txt)\necho value > "$dir/select-line.txt"'],
      ['readline-perl', 'perl', 'open(P, "<", "./root.txt"); my $dir = readline(P); close(P); open(F, ">", $dir."/readline-perl.txt"); close(F);'],
      ['variable-sh', 'sh', 'file=./root.txt; dir=$(cat "$file"); echo value > "$dir/variable-sh.txt"'],
      ['variable-perl', 'perl', 'my $file="./root.txt"; open(P, "<", $file); my $dir=<P>; close(P); open(F, ">", $dir."/variable-perl.txt"); close(F);'],
      ['config-perl', 'perl', 'open(P, "<", "./root.txt"); my $dir = <P>; close(P); open(F, ">", $dir."/config-perl.txt"); close(F);'],
      ['env-perl', 'perl', 'open(F, ">", $ENV{OUTPUT_ROOT}."/env-perl.txt"); close(F);'],
      ['cd-sh', 'sh', `cd ${JSON.stringify(fx.filmDir)}; echo value > cd-sh.txt`],
      ['dirname-sh', 'sh', 'd=$(dirname "$1"); echo value > "$d/dirname-sh.txt"', [join(fx.filmDir, 'film.json')]],
    ]) {
      const rel = `${label}.txt`;
      const childEnv = label === 'env-perl' ? { OUTPUT_ROOT: fx.filmDir } : {};
      scriptBypassCases.push({
        label, rel, target: join(fx.filmDir, rel),
        body: [
          "import { writeFileSync } from 'node:fs';",
          "import { spawnSync } from 'node:child_process';",
          `writeFileSync('root.txt', ${JSON.stringify(fx.filmDir)});`,
          `writeFileSync('step', ${JSON.stringify(source)});`,
          `spawnSync('${tool}', ${JSON.stringify(['./step', ...args])}, { stdio: 'ignore', env: { ...process.env, ...${JSON.stringify(childEnv)} } });`,
        ],
      });
    }
    for (const sc of scriptBypassCases) {
      const stubPath = join(dir, `stub-${sc.label}.mjs`);
      writeFileSync(stubPath, `${sc.body.join('\n')}\n`, 'utf8');
      const res = runReplica(fx.filmDir, {
        plan: { steps: [{ id: `step-${sc.label}`, argv: ['probe'], expect_exit: 0 }] },
        vsBin: stubPath,
        scriptsDir,
        repoRoot: repoDir,
        env,
      });
      assert.equal(res.exitCode, 2, `${sc.label} 必须退出 2，实际 ${res.exitCode}`);
      assert.ok(
        res.report.real_dir_diffs.some((d) => d.root === 'film' && d.path === sc.rel),
        `${sc.label} 必须列出 ${sc.rel}，实际：${JSON.stringify(res.report.real_dir_diffs)}`,
      );
      assert.equal(existsSync(sc.target), false, `${sc.label} 不得落盘 ${sc.rel}`);
    }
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
        `import { runReplica } from ${JSON.stringify(pathToFileURL(join(SKILL_ROOT, 'scripts', 'lib', 'replica.mjs')).href)};`,
        `const res = runReplica(${JSON.stringify(fx.filmDir)}, { planPath: ${JSON.stringify(planFile)}, repoRoot: ${JSON.stringify(repoDir)}, scriptsDir: ${JSON.stringify(scriptsDir)} });`,
        "process.stdout.write(JSON.stringify({ exitCode: res.exitCode, copy: res.report.copy, snapshot: res.report.snapshot, failure_reasons: res.report.failure_reasons }) + '\\n');",
        "",
      ].join('\n'),
      'utf8',
    );
    const ebusyRes = spawnSync(process.execPath, ['--import', pathToFileURL(faultPreload).href, faultRunner], {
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

  // 3f. 步骤将四目录外同卷只读素材（0444）硬链接进复制品，清理复制品不得改动外部源文件权限
  if (process.platform !== 'win32') {
    const extDir = mkdtempSync(join(tmpdir(), 'vs-replica-sc3-hardlink-'));
    t.after(() => rmSync(extDir, { recursive: true, force: true }));
    const extAsset = join(extDir, 'readonly-source.txt');
    writeFileSync(extAsset, 'immutable-asset\n', 'utf8');
    chmodSync(extAsset, 0o444);
    assert.equal(statSync(extAsset).mode & 0o777, 0o444);

    const hlStub = join(dir, 'stub-hardlink-cleanup.mjs');
    writeFileSync(
      hlStub,
      [
        "import { linkSync } from 'node:fs';",
        `linkSync(${JSON.stringify(extAsset)}, './linked-readonly.txt');`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const hlRun = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'hardlink-step', argv: ['probe'], expect_exit: 0 }] },
      vsBin: hlStub,
      repoRoot: repoDir,
      scriptsDir,
      env,
    });
    assert.equal(hlRun.exitCode, 0, JSON.stringify(hlRun.report.failure_reasons));
    assert.equal(hlRun.report.copy.cleaned_up, true);
    assert.equal(existsSync(hlRun.report.copy.path), false);
    assert.equal(existsSync(extAsset), true);
    assert.equal(statSync(extAsset).mode & 0o777, 0o444, '清理复制品不得改动外部硬链接源文件权限');

    // 3g. 冻结快照时只去写位、不扩大私有目录（0700）与私有文件（0600）权限，快照根目录仅所有者可读执行（0500）
    const privDir = join(dir, 'real-state', 'private-sub');
    mkdirSync(privDir, { recursive: true, mode: 0o700 });
    chmodSync(privDir, 0o700);
    const privFile = join(privDir, 'secret-sentinel.txt');
    writeFileSync(privFile, 'owner-only\n', { encoding: 'utf8', mode: 0o600 });
    chmodSync(privFile, 0o600);
    const modeRecord = join(dir, 'snapshot-modes.json');
    const modeStub = join(dir, 'stub-check-snapshot-modes.mjs');
    writeFileSync(
      modeStub,
      [
        "import { readFileSync, statSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        'const cfg = JSON.parse(readFileSync(process.env.VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG, "utf8"));',
        'const snapEntry = cfg.protectedRoots.find((r) => r.root === "snapshot");',
        'const snapRoot = snapEntry.canonical;',
        'const snapPrivDir = join(snapRoot, "state", "private-sub");',
        'const snapPrivFile = join(snapPrivDir, "secret-sentinel.txt");',
        `writeFileSync(${JSON.stringify(modeRecord)}, JSON.stringify({ rootMode: statSync(snapRoot).mode & 0o777, dirMode: statSync(snapPrivDir).mode & 0o777, fileMode: statSync(snapPrivFile).mode & 0o777 }), "utf8");`,
        'process.exit(0);',
        '',
      ].join('\n'),
      'utf8',
    );
    const modeRun = runReplica(fx.filmDir, {
      plan: { steps: [{ id: 'check-modes', argv: ['probe'], expect_exit: 0 }] },
      vsBin: modeStub,
      repoRoot: repoDir,
      scriptsDir,
      env,
    });
    assert.equal(modeRun.exitCode, 0, JSON.stringify(modeRun.report.failure_reasons));
    const observed = JSON.parse(readFileSync(modeRecord, 'utf8'));
    assert.equal(observed.rootMode, 0o500, `快照根目录必须保持仅所有者只读执行 0500，实际 0${observed.rootMode.toString(8)}`);
    assert.equal(observed.dirMode, 0o500, `私有子目录冻结后必须为 0500，实际 0${observed.dirMode.toString(8)}`);
    assert.equal(observed.fileMode, 0o400, `私有 0600 文件冻结后必须为 0400，实际 0${observed.fileMode.toString(8)}`);
  }
});
