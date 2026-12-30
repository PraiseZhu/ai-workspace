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
import { sha256File } from '../scripts/lib/film.mjs';
import { REPLICA_REPORT_SCHEMA, runReplica, verifyReplica } from '../scripts/lib/replica.mjs';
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
    'expect_exit',
    'real_snapshots',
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
