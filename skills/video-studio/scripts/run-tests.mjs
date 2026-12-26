#!/usr/bin/env node
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function discoverTests(skillRoot = SKILL_ROOT) {
  const testsDir = join(skillRoot, 'tests');
  const nodeTests = [];
  if (existsSync(testsDir)) {
    for (const entry of readdirSync(testsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
        nodeTests.push(join('tests', entry.name));
      }
    }
  }
  nodeTests.sort();

  const pyTests = [];
  const pyDir = join(testsDir, 'py');
  if (existsSync(pyDir)) {
    for (const entry of readdirSync(pyDir, { withFileTypes: true })) {
      if (entry.isFile() && /^test_.*\.py$/.test(entry.name)) {
        pyTests.push(join('tests', 'py', entry.name));
      }
    }
  }
  pyTests.sort();

  return { nodeTests, pyTests };
}

export function buildTestEnv(baseEnv, stateDir) {
  const childEnv = { ...baseEnv };
  childEnv.VIDEO_STUDIO_STATE_DIR = stateDir;
  const existing = /^\d+$/.test(baseEnv.GIT_CONFIG_COUNT ?? '') ? Number(baseEnv.GIT_CONFIG_COUNT) : 0;
  childEnv.GIT_CONFIG_COUNT = String(existing + 1);
  childEnv[`GIT_CONFIG_KEY_${existing}`] = 'commit.gpgsign';
  childEnv[`GIT_CONFIG_VALUE_${existing}`] = 'false';
  return childEnv;
}

// 第二个报告器只记录失败事件，保留默认报告器的实时输出。
export default async function* failures(source) {
  for await (const { type, data } of source) {
    if (type === 'test:fail' && !data.todo && data.details?.error?.failureType !== 'subtestsFailed') {
      yield `${data.file ? relative(process.cwd(), data.file) : 'node'}  ${data.name}\n`;
    }
  }
}

export function runAllTests(skillRoot = SKILL_ROOT) {
  const { nodeTests, pyTests } = discoverTests(skillRoot);
  if (nodeTests.length === 0 && pyTests.length === 0) {
    process.stderr.write('[RUN_TESTS] 未在 tests/ 下发现任何测试文件\n');
    return 2;
  }

  const stateDir = mkdtempSync(join(tmpdir(), 'video-studio-state-'));
  const childEnv = buildTestEnv(process.env, stateDir);
  delete childEnv.NODE_TEST_CONTEXT;
  const details = [];
  let failed = 0;

  try {
    if (nodeTests.length > 0) {
      const report = join(stateDir, 'failures.txt');
      const res = spawnSync(process.execPath, ['--test',
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        '--test-reporter=' + import.meta.url, '--test-reporter-destination=' + report,
        ...nodeTests], {
        cwd: skillRoot,
        env: childEnv,
        stdio: 'inherit',
      });
      if (res.error || res.status !== 0) {
        failed += 1;
        const names = existsSync(report) && readFileSync(report, 'utf8').trim();
        details.push(names || res.error?.message || 'Node 测试进程异常退出');
      }
    }

    // Windows 安装包提供 python.exe，python3 可能只是商店占位程序。
    const python = process.platform === 'win32' ? 'python' : 'python3';
    for (const pyFile of pyTests) {
      const res = spawnSync(python, ['-B', '-m', 'unittest', pyFile], {
        cwd: skillRoot,
        env: childEnv,
        stdio: ['inherit', 'inherit', 'pipe'],
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.error || res.status !== 0) {
        failed += 1;
        const names = [...(res.stderr || '').matchAll(/^(?:FAIL|ERROR): (.+)$/gm)];
        if (!names.length) details.push(pyFile + '  ' + (res.error?.message || '进程异常退出'));
        for (const [, name] of names) details.push(pyFile + '  ' + name);
      }
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }

  if (failed > 0) {
    process.stderr.write(`FAIL (${failed} suite(s) failed)\n`);
    process.stderr.write(details.join('\n') + '\n');
    return 1;
  }
  process.stdout.write('ALL PASS\n');
  return 0;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write('用法: node scripts/run-tests.mjs\n自动发现并运行 tests/*.test.mjs（以及 tests/py/test_*.py），全部通过输出 ALL PASS。\n');
    process.exit(0);
  }
  process.exitCode = runAllTests();
}
