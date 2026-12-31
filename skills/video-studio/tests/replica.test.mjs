import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
import { sha256Buffer, sha256File, sha256Json } from '../scripts/lib/film.mjs';
import { REPLICA_REPORT_SCHEMA, runReplica, serializeReplicaReport, verifyReplica } from '../scripts/lib/replica.mjs';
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

function createHookedVsWrapper(dir, name, onRunCode) {
  const markerPath = join(dir, `${name}.ran`);
  const wrapperPath = join(dir, `${name}.mjs`);
  writeFileSync(
    wrapperPath,
    [
      "import { execFileSync, spawnSync } from 'node:child_process';",
      "import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { deflateSync } from 'node:zlib';",
      `const REAL_VS_BIN = ${JSON.stringify(VS_BIN)};`,
      `const MARKER = ${JSON.stringify(markerPath)};`,
      'if (!existsSync(MARKER)) {',
      "  writeFileSync(MARKER, '1', 'utf8');",
      onRunCode,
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
  return wrapperPath;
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

  // 子场景 1a：另一会话新增保存点引用、日志和 3 个松散对象（blob/tree/commit）
  const resultFile1 = join(dir, 'sp1-result.json');
  const wrapper1 = createHookedVsWrapper(
    dir,
    'hook-sc1-add',
    `
      const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
      const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
      const blobOid = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 1\\n');
      const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tsavepoint-a.txt\\n');
      const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'savepoint turn 1']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', commitOid]);
      writeFileSync(${JSON.stringify(resultFile1)}, JSON.stringify({ blobOid, treeOid, commitOid }), 'utf8');
    `,
  );

  const run1 = runReplica(fx.filmDir, {
    plan,
    sessionId: 'runner-session-self',
    env: { ...env, CINDY_SESSION_ID: 'runner-session-self' },
    vsBin: wrapper1,
    scriptsDir,
    repoRoot: repoDir,
  });
  assert.equal(run1.exitCode, 0, JSON.stringify(run1.report.failure_reasons));
  assert.equal(run1.ok, true);
  assert.equal(run1.report.passed, true);
  assert.deepEqual(run1.report.real_dir_diffs, []);
  assert.equal(run1.report.real_snapshots.film.identical, false, '原始 film 快照应如实记录变化');
  assert.equal(run1.report.real_snapshots.film.identical_excluding_host_savepoints, true);

  const sp1 = JSON.parse(readFileSync(resultFile1, 'utf8'));
  const diffs1 = run1.report.host_savepoint_diffs;
  assert.equal(diffs1.length, 5, `应包含 1 引用 + 1 日志 + 3 松散对象，实际：${JSON.stringify(diffs1)}`);
  assert.equal(run1.report.real_snapshots.film.host_savepoint_diff_count, 5);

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

  // 子场景 1b：已有保存点引用在窗口内连续推进两轮（updated ref + updated log + 链式松散对象）
  const resultFile2 = join(dir, 'sp2-result.json');
  const wrapper2 = createHookedVsWrapper(
    dir,
    'hook-sc1-update',
    `
      const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
      const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
      const blob2 = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 2\\n');
      const tree2 = git(['mktree'], '100644 blob ' + blob2 + '\\tsavepoint-b.txt\\n');
      const commit2 = git(['commit-tree', tree2, '-p', ${JSON.stringify(sp1.commitOid)}, '-m', 'savepoint turn 2']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', commit2]);
      const blob3 = git(['hash-object', '-w', '--stdin'], 'concurrent savepoint payload 3\\n');
      const tree3 = git(['mktree'], '100644 blob ' + blob3 + '\\tsavepoint-c.txt\\n');
      const commit3 = git(['commit-tree', tree3, '-p', commit2, '-m', 'savepoint turn 3']);
      git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-session-alpha', commit3]);
      writeFileSync(${JSON.stringify(resultFile2)}, JSON.stringify({ oids: [blob2, tree2, commit2, blob3, tree3, commit3], commit3 }), 'utf8');
    `,
  );

  const run2 = runReplica(fx.filmDir, {
    plan,
    sessionId: 'runner-session-self',
    env,
    vsBin: wrapper2,
    scriptsDir,
    repoRoot: repoDir,
  });
  assert.equal(run2.exitCode, 0, JSON.stringify(run2.report.failure_reasons));
  assert.deepEqual(run2.report.real_dir_diffs, []);
  const sp2 = JSON.parse(readFileSync(resultFile2, 'utf8'));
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

  // 反例 1：同时改了片子工作区一个文件
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('worktree');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-worktree',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'sp-with-worktree-edit\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tsp.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-1', commitOid]);
        writeFileSync(join(${JSON.stringify(fx.filmDir)}, 'worktree-leak.txt'), 'mutated\\n', 'utf8');
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    assert.ok(res.report.real_dir_diffs.some((d) => d.path === 'worktree-leak.txt'));
    assert.ok(res.report.host_savepoint_diffs.length > 0);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 2：保存点会话号等于运行所在会话（分别校验 --session-id 参数与环境变量 CINDY_SESSION_ID）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('self-session');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-self-session',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'self-session-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tself.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'self sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/same-runner-session', commitOid]);
      `,
    );
    const res = runReplica(fx.filmDir, {
      plan,
      env: { ...env, CINDY_SESSION_ID: 'same-runner-session' },
      vsBin: wrapper,
      scriptsDir,
      repoRoot: repoDir,
    });
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.report.host_savepoint_diffs, [], '本会话自己的保存点绝不得归入 host_savepoint_diffs');
    assert.ok(
      res.report.real_dir_diffs.some((d) => d.path === '.git/refs/cindy/savepoints/same-runner-session'),
      '本会话保存点引用应留在 real_dir_diffs',
    );
    assert.ok(
      res.report.real_dir_diffs.some((d) => d.path.startsWith('.git/objects/')),
      '本会话保存点对象应留在 real_dir_diffs',
    );
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 3：新对象能从分支到达（场景 A：已有分支打包对象被松散落盘并挂进保存点；场景 B：同步推进分支指向同一提交）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('branch-reachable-packed');
    const filmJsonBlobOid = gitInDir(fx.filmDir, ['rev-parse', 'HEAD:film.json']);
    // 打包并移除松散对象，确保运行前该分支可达对象不在 .git/objects/xx/yyyy 路径下
    gitInDir(fx.filmDir, ['repack', '-a', '-d', '-q']);
    const loosePath = `.git/objects/${filmJsonBlobOid.slice(0, 2)}/${filmJsonBlobOid.slice(2)}`;
    assert.equal(existsSync(join(fx.filmDir, loosePath)), false, '打包后应不存在该松散对象');

    const wrapper = createHookedVsWrapper(
      dir,
      'hook-branch-reachable',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const filmContent = readFileSync(join(${JSON.stringify(fx.filmDir)}, 'film.json'));
        // 直接将已属于 main 分支的 film.json 对象以合法松散对象格式落盘，并由另一会话保存点引用
        const rawObj = Buffer.concat([Buffer.from('blob ' + filmContent.length + '\\0'), filmContent]);
        const looseDir = join(${JSON.stringify(fx.filmDir)}, '.git', 'objects', ${JSON.stringify(filmJsonBlobOid.slice(0, 2))});
        mkdirSync(looseDir, { recursive: true });
        writeFileSync(join(looseDir, ${JSON.stringify(filmJsonBlobOid.slice(2))}), deflateSync(rawObj));
        const treeOid = git(['mktree'], '100644 blob ' + ${JSON.stringify(filmJsonBlobOid)} + '\\tfilm.json\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp referencing branch blob']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-branch', commitOid]);
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    assert.ok(
      res.report.real_dir_diffs.some((d) => d.path === loosePath),
      `可从已有分支到达的新松散对象 ${loosePath} 必须计入 real_dir_diffs，实际：${JSON.stringify(res.report.real_dir_diffs)}`,
    );
    assert.equal(
      res.report.host_savepoint_diffs.some((d) => d.path === loosePath),
      false,
      '分支可达对象不得归入 host_savepoint_diffs',
    );
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('branch-reachable-new-commit');
    const outFile = join(dir, 'branch-new.json');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-branch-new-commit',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'shared-branch-and-sp\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tshared.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'branch commit']);
        git(['update-ref', 'refs/heads/feature-leak', commitOid]);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-shared', commitOid]);
        writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ blobOid, treeOid, commitOid }), 'utf8');
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    const { blobOid, treeOid, commitOid } = JSON.parse(readFileSync(outFile, 'utf8'));
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/refs/heads/feature-leak'), '分支引用变化须计入 real_dir_diffs');
    for (const oid of [blobOid, treeOid, commitOid]) {
      const p = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
      assert.ok(diffPaths.has(p), `可从分支到达的新对象 ${p} 须计入 real_dir_diffs`);
    }
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 4：保存点之外的 .git 文件变化（HEAD、分支、索引 index）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('git-other-files');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-git-other',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        git(['update-ref', 'refs/heads/unexpected-branch', ${JSON.stringify(headOid)}]);
        writeFileSync(join(${JSON.stringify(fx.filmDir)}, '.git', 'HEAD'), ${JSON.stringify(`${headOid}\n`)}, 'utf8');
        const idxPath = join(${JSON.stringify(fx.filmDir)}, '.git', 'index');
        const idxBuf = readFileSync(idxPath);
        writeFileSync(idxPath, Buffer.concat([idxBuf, Buffer.from([0x00])]));
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/HEAD'), 'HEAD 变化须计入 real_dir_diffs');
    assert.ok(diffPaths.has('.git/refs/heads/unexpected-branch'), '分支变化须计入 real_dir_diffs');
    assert.ok(diffPaths.has('.git/index'), '索引变化须计入 real_dir_diffs');
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 5：对象读不出来（损坏松散对象 & 指向不可读对象的保存点引用）
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('unreadable-object');
    const corruptOid = 'aa'.repeat(20);
    const corruptRelPath = `.git/objects/${corruptOid.slice(0, 2)}/${corruptOid.slice(2)}`;
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-corrupt-object',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'valid-sp-blob\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tok.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'ok sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-ok', commitOid]);
        // 写入损坏的松散对象文件 + 指向不可读对象的保存点引用
        const corruptDir = join(${JSON.stringify(fx.filmDir)}, '.git', 'objects', ${JSON.stringify(corruptOid.slice(0, 2))});
        mkdirSync(corruptDir, { recursive: true });
        writeFileSync(join(corruptDir, ${JSON.stringify(corruptOid.slice(2))}), 'not-valid-zlib-git-object', 'utf8');
        const badRefPath = join(${JSON.stringify(fx.filmDir)}, '.git', 'refs', 'cindy', 'savepoints', 'other-sess-broken');
        writeFileSync(badRefPath, ${JSON.stringify(`${corruptOid}\n`)}, 'utf8');
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has(corruptRelPath), '损坏松散对象必须留在 real_dir_diffs');
    assert.ok(diffPaths.has('.git/refs/cindy/savepoints/other-sess-broken'), '指向不可读对象的保存点引用必须留在 real_dir_diffs');
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 6：孤立保存点日志（无对应引用）与删除已有保存点引用均计入 real_dir_diffs
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('orphan-log-and-delete');
    const existing = createSavepointCommit(fx.filmDir, {
      sessionId: 'preexisting-sess',
      payloadText: 'preexisting\n',
      parentOid: headOid,
      withLog: true,
    });
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-orphan-and-del',
      `
        const orphanLogDir = join(${JSON.stringify(fx.filmDir)}, '.git', 'logs', 'refs', 'cindy', 'savepoints');
        mkdirSync(orphanLogDir, { recursive: true });
        writeFileSync(join(orphanLogDir, 'orphan-sess'), '0000000000000000000000000000000000000000 ${headOid} Cindy <savepoint@cindy.local> 1700000000 +0800\\torphan\\n', 'utf8');
        rmSync(join(${JSON.stringify(fx.filmDir)}, ${JSON.stringify(existing.refPath)}));
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    const diffPaths = new Set(res.report.real_dir_diffs.map((d) => d.path));
    assert.ok(diffPaths.has('.git/logs/refs/cindy/savepoints/orphan-sess'), '无对应引用的孤立保存点日志必须计入 real_dir_diffs');
    assert.ok(diffPaths.has(existing.refPath), '删除保存点引用必须计入 real_dir_diffs');
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 7：伪造报告把非法差异（同会话保存点或可达基线的对象）硬塞进 host_savepoint_diffs 并重算指纹，verify 仍须退出 2
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('forged-report');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-forged-base',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'forged-base\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tf.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-forge', commitOid]);
      `,
    );
    const baseRun = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(baseRun.exitCode, 0);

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

    // 7a：把 runner_session_ids 改成与保存点同会话
    const forgedSelfPath = writeForged('forged-self-session', (r) => {
      r.runner_session_ids = ['other-sess-forge'];
    });
    const vSelf = verifyReplica({ reportPath: forgedSelfPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(vSelf.exitCode, 2);
    assert.ok(vSelf.reasons.some((msg) => msg.includes('运行所在会话')));

    // 7b：把对象可达基线标记改成 true
    const forgedBaselinePath = writeForged('forged-baseline-reachable', (r) => {
      const obj = r.host_savepoint_diffs.find((d) => d.category === 'savepoint_object');
      obj.basis.reachable_from_baseline_refs = true;
    });
    const vBase = verifyReplica({ reportPath: forgedBaselinePath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(vBase.exitCode, 2);
    assert.ok(vBase.reasons.some((msg) => msg.includes('可达性判定依据')));

    // 7c：把 runner_session_ids 清空（无法证明非本会话）
    const forgedEmptyRunnerPath = writeForged('forged-empty-runner', (r) => {
      r.runner_session_ids = [];
    });
    const vEmpty = verifyReplica({ reportPath: forgedEmptyRunnerPath, repoRoot: repoDir, scriptsDir, env });
    assert.equal(vEmpty.exitCode, 2);
    assert.ok(vEmpty.reasons.some((msg) => msg.includes('runner_session_ids')));
  }

  // 反例 8：未传 --session-id 且环境中无会话号时，不得豁免任何保存点，全部计入 real_dir_diffs
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('unknown-runner-session');
    const cleanEnv = { ...env };
    for (const k of [
      'CINDY_SESSION_ID',
      'XDT_SESSION_ID',
      'VIDEO_STUDIO_SESSION_ID',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_SESSION_ID',
      'CODEX_THREAD_ID',
      'PI_SESSION_ID',
      'AGY_SESSION_ID',
    ]) {
      delete cleanEnv[k];
    }
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-unknown-session',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'unknown-session-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tunknown.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-unknown', commitOid]);
      `,
    );
    const res = runReplica(fx.filmDir, { plan, env: cleanEnv, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.report.host_savepoint_diffs, [], '运行会话身份未知时不得豁免任何保存点');
    assert.equal(res.report.real_dir_diffs.length, 5);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env: cleanEnv });
    assert.equal(v.exitCode, 2);
  }

  // 反例 9：保存点引用文件内容含前导空格（Git 无法解析该引用），引用、日志与对象均不得豁免
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('bad-ref-content');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-bad-ref-content',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'bad-ref-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\tbadref.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-badref', commitOid]);
        const refFile = join(${JSON.stringify(fx.filmDir)}, '.git', 'refs', 'cindy', 'savepoints', 'other-sess-badref');
        writeFileSync(refFile, ' ' + commitOid + '\\n', 'utf8');
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    assert.deepEqual(res.report.host_savepoint_diffs, [], 'Git 无法解析的保存点引用及其对象不得豁免');
    assert.equal(res.report.real_dir_diffs.length, 5);
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }

  // 反例 10：新增松散对象在合法 zlib 压缩流尾部多出垃圾字节，不得归入 host_savepoint_diffs
  {
    const { dir, fx, env, headOid, repoDir, scriptsDir } = setupCase('trailing-garbage-loose-obj');
    const outFile = join(dir, 'trailing-obj.json');
    const wrapper = createHookedVsWrapper(
      dir,
      'hook-trailing-garbage',
      `
        const gitEnv = { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false' };
        const git = (args, input) => execFileSync('git', ['-C', ${JSON.stringify(fx.filmDir)}, ...args], { env: gitEnv, input, encoding: 'utf8' }).trim();
        const blobOid = git(['hash-object', '-w', '--stdin'], 'trailing-garbage-payload\\n');
        const treeOid = git(['mktree'], '100644 blob ' + blobOid + '\\ttrailing.txt\\n');
        const commitOid = git(['commit-tree', treeOid, '-p', ${JSON.stringify(headOid)}, '-m', 'sp']);
        git(['update-ref', '--create-reflog', 'refs/cindy/savepoints/other-sess-trailing', commitOid]);
        const blobFull = join(${JSON.stringify(fx.filmDir)}, '.git', 'objects', blobOid.slice(0, 2), blobOid.slice(2));
        const orig = readFileSync(blobFull);
        chmodSync(blobFull, 0o600);
        writeFileSync(blobFull, Buffer.concat([orig, Buffer.from('TAIL')]));
        writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ blobPath: '.git/objects/' + blobOid.slice(0, 2) + '/' + blobOid.slice(2) }), 'utf8');
      `,
    );
    const res = runReplica(fx.filmDir, { plan, sessionId: 'self-sess', env, vsBin: wrapper, scriptsDir, repoRoot: repoDir });
    assert.equal(res.exitCode, 2);
    const { blobPath } = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.ok(
      res.report.real_dir_diffs.some((d) => d.path === blobPath),
      `尾部含多余字节的松散对象 ${blobPath} 必须留在 real_dir_diffs`,
    );
    assert.equal(
      res.report.host_savepoint_diffs.some((d) => d.path === blobPath),
      false,
      '尾部含多余字节的松散对象不得归入 host_savepoint_diffs',
    );
    const v = verifyReplica({ reportPath: res.report_path, repoRoot: repoDir, scriptsDir, env });
    assert.equal(v.exitCode, 2);
  }
});
