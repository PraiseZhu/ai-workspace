#!/usr/bin/env node
import { isMain } from './lib/common.mjs';
import { readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIN_NODE_TESTS = 29;
const pythonTest = 'test_tick_continuation.py';

function discoverTests(dir) {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const tests = files.filter((name) => name.endsWith('.test.mjs'));
  if (tests.length < MIN_NODE_TESTS) {
    throw new Error(`至少需要 ${MIN_NODE_TESTS} 个 *.test.mjs，实际发现 ${tests.length} 个`);
  }
  if (!files.includes(pythonTest)) throw new Error(`缺少 ${pythonTest}`);
  return [...tests, ...files.filter((name) => /^test_.+\.py$/.test(name))].sort();
}

// 测试隔离：子进程树内禁止 git 签名（fixture 仓首提交）。
// 本机全局 commit.gpgsign=true，多个 fixture git 仓同时 commit 时继承签名，高负载下
// gpg-agent 瞬时内存分配失败（"gpg failed to sign the data ... Cannot allocate memory"）
// → fixture 首提交失败 → 测试假红，且失败集在多轮间漂移（不同 gap 变体轮流红），
// 曾把 flake 误判成真实缺陷。经 GIT_CONFIG_* 环境变量（git 官方进程级配置注入）仅关闭
// 测试子进程树内的签名：不改任何 git 配置文件、不影响真实仓库的签名策略。
// 调用方若已注入 GIT_CONFIG_*（含 COUNT），原样保留、我们的条目追加在既有索引之后
// （git 按序应用，靠后者覆盖前者，保证签名必然关闭）。
export function buildChildEnv(env) {
  const childEnv = { ...env };
  // 已有 COUNT 时必须追加而非覆盖，否则调用方的 git 配置注入会丢；
  // 非数字 COUNT 在 git 侧本就是硬错误（invalid count），归 0 只保证我们的注入仍可用
  const existing = /^\d+$/.test(env.GIT_CONFIG_COUNT ?? '') ? Number(env.GIT_CONFIG_COUNT) : 0;
  childEnv.GIT_CONFIG_COUNT = String(existing + 1);
  childEnv[`GIT_CONFIG_KEY_${existing}`] = 'commit.gpgsign';
  childEnv[`GIT_CONFIG_VALUE_${existing}`] = 'false';
  return childEnv;
}

// GitHub Actions 没有本机技能的 live 路径。
// 显式指定的夹具目录不受宿主限制。
const CI_HOST_BOUND_FILES = new Map([
  ['selfcheck.test.mjs', 'selfcheck CLI 始终检查 goalSkillRoot 本机 live 路径；--live 还依赖宿主 symlink'],
]);

function hostBoundSkipReason(name) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUN_TESTS_DIR) return null;
  return CI_HOST_BOUND_FILES.get(name) ?? null;
}

function main() {
  const testsDir = process.env.RUN_TESTS_DIR ? resolve(process.env.RUN_TESTS_DIR) : join(root, 'tests');

  let testFiles;
  try {
    testFiles = discoverTests(testsDir);
  } catch (error) {
    console.error(`run-tests: ${error.message}`);
    process.exit(2);
  }
  console.log(`run-tests: 自动发现 ${testFiles.length} 个测试文件\n`);
  let skipped = 0;
  for (const name of testFiles) {
    const file = join(testsDir, name);
    const skipReason = hostBoundSkipReason(name);
    if (skipReason) {
      skipped += 1;
      console.log(`run-tests: skip ${name} in CI: ${skipReason}\n`);
      continue;
    }
    const python = name.endsWith('.py');
    const [command, ...args] = python
      ? ['python3', '-B', '-m', 'unittest', '-v', name]
      : [process.execPath, '--test', '--test-force-exit', file];
    const result = spawnSync(command, args, { cwd: python ? testsDir : undefined, stdio: 'inherit', env: buildChildEnv(process.env) });
    if (result.status === null) {
      // 子进程被信号杀死（异常），与"测试失败"区分：非 0 收束，不静默
      process.exitCode = 1;
      console.error(`\nrun-tests: ${file} 无法完成 (${result.error?.message ?? result.signal})`);
    } else if (result.status !== 0) {
      process.exitCode = 1;
    }
    console.log('');
  }

  const failed = process.exitCode === 1;
  if (skipped === 0) {
    console.log(`run-tests: ${testFiles.length} file(s) run, ${failed ? 'FAIL (exit 1)' : 'all pass (exit 0)'}`);
  } else {
    console.log(`run-tests: ${testFiles.length - skipped} file(s) run, ${skipped} skipped (host-bound), ${failed ? 'FAIL (exit 1)' : 'all pass (exit 0)'}`);
  }
}

if (isMain(import.meta.url, {
  onError(error) {
    console.error(`run-tests: 无法解析脚本真实路径 ${process.argv[1]}（${error.message}）`);
    process.exit(2);
  },
})) {
  main();
}
