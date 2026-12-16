#!/usr/bin/env node
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

export function runAllTests(skillRoot = SKILL_ROOT) {
  const { nodeTests, pyTests } = discoverTests(skillRoot);
  if (nodeTests.length === 0 && pyTests.length === 0) {
    process.stderr.write('[RUN_TESTS] 未在 tests/ 下发现任何测试文件\n');
    return 2;
  }

  const stateDir = mkdtempSync(join(tmpdir(), 'video-studio-state-'));
  const childEnv = buildTestEnv(process.env, stateDir);
  let failed = 0;

  try {
    if (nodeTests.length > 0) {
      const res = spawnSync(process.execPath, ['--test', ...nodeTests], {
        cwd: skillRoot,
        env: childEnv,
        stdio: 'inherit',
      });
      if (res.error || res.status !== 0) {
        failed += 1;
      }
    }

    for (const pyFile of pyTests) {
      const res = spawnSync('python3', ['-B', '-m', 'unittest', pyFile], {
        cwd: skillRoot,
        env: childEnv,
        stdio: 'inherit',
      });
      if (res.error || res.status !== 0) {
        failed += 1;
      }
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }

  if (failed > 0) {
    process.stderr.write(`FAIL (${failed} suite(s) failed)\n`);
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
  process.exit(runAllTests());
}
