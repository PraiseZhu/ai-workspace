#!/usr/bin/env node
// scripts/test/run.mjs <测试文件...> — 在假家目录里、断网跑 `node --test`。
//
// 起因：2026-12-11 测试脚本误删 M4 PRO 家目录（PraiseZhu/ai-workspace#159）。本仓所有测试经这里跑：
//   1. 在系统临时目录建假家目录（cw-test-*），测试进程的 HOME、USERPROFILE、XDG_CONFIG_HOME、
//      XDG_CACHE_HOME、XDG_DATA_HOME 都指向它；RUN_MJS_FAKE_HOME 给出它的路径。
//   2. NODE_OPTIONS 追加 --import=scripts/test/no-network.mjs，测试进程连外网即抛 ERR_TEST_NETWORK_BLOCKED。
//   3. 运行前后对真家目录第一层条目名做快照，有差异退出码 3 并列出差异。真家目录取启动时的
//      os.homedir()，测试本运行器时可用 RUN_MJS_REAL_HOME 指到别处。
//   4. 结束后删除假家目录。其余情况退出码与 `node --test` 相同。

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const EXIT_REAL_HOME_CHANGED = 3;

const NO_NETWORK = join(dirname(fileURLToPath(import.meta.url)), 'no-network.mjs');

function listNames(dir) {
  return new Set(readdirSync(dir));
}

/** { added, removed } between two snapshots of first-level entry names. */
export function diffNames(before, after) {
  return {
    added: [...after].filter((n) => !before.has(n)).sort(),
    removed: [...before].filter((n) => !after.has(n)).sort(),
  };
}

function sameDir(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

export function buildChildEnv(baseEnv, fakeHome) {
  const env = { ...baseEnv };
  delete env.RUN_MJS_REAL_HOME;
  env.HOME = fakeHome;
  env.USERPROFILE = fakeHome;
  env.XDG_CONFIG_HOME = join(fakeHome, '.config');
  env.XDG_CACHE_HOME = join(fakeHome, '.cache');
  env.XDG_DATA_HOME = join(fakeHome, '.local', 'share');
  env.RUN_MJS_FAKE_HOME = fakeHome;
  env.GIT_CEILING_DIRECTORIES = [baseEnv.GIT_CEILING_DIRECTORIES, realpathSync(tmpdir())]
    .filter(Boolean).join(delimiter);
  // A file URL keeps paths with spaces (e.g. "Project ClaudeHome") intact inside NODE_OPTIONS.
  const importFlag = `--import=${pathToFileURL(NO_NETWORK).href}`;
  env.NODE_OPTIONS = [baseEnv.NODE_OPTIONS, importFlag].filter(Boolean).join(' ');
  return env;
}

const USAGE = `用法：node scripts/test/run.mjs <测试文件...>

在假家目录里、断网跑 node --test：
  - HOME、USERPROFILE、XDG_CONFIG_HOME、XDG_CACHE_HOME、XDG_DATA_HOME 指向系统临时目录下的 cw-test-*
  - GIT_CEILING_DIRECTORIES 保留原值并追加系统临时目录的真实路径，阻止 Git 从其子目录向上找到外层仓库。
  - Node 连 127.0.0.1、::1、localhost、Unix 套接字以外的地址抛 ERR_TEST_NETWORK_BLOCKED
  - 跑前跑后对真家目录第一层条目名做快照，有差异退出码 3（RUN_MJS_REAL_HOME 可指定别的目录代替真家目录）
退出码：与 node --test 相同；3 = 真家目录第一层被改动；2 = 用法错误。`;

export function main(argv = process.argv.slice(2)) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  if (argv.length === 0) {
    console.error(USAGE);
    return 2;
  }

  const realHome = process.env.RUN_MJS_REAL_HOME || homedir();
  const before = listNames(realHome);

  const tmpRoot = resolve(tmpdir());
  const fakeHome = mkdtempSync(join(tmpRoot, 'cw-test-'));
  let status = 1;
  try {
    if (sameDir(fakeHome, realHome)) {
      console.error(`[run.mjs] 假家目录与真家目录相同，拒绝运行：${fakeHome}`);
      return 1;
    }
    for (const sub of ['.config', '.cache', join('.local', 'share')]) {
      mkdirSync(join(fakeHome, sub), { recursive: true });
    }
    const res = spawnSync(process.execPath, ['--test', ...argv], {
      stdio: 'inherit',
      env: buildChildEnv(process.env, fakeHome),
    });
    if (res.error) {
      console.error(`[run.mjs] 无法启动 node --test：${res.error.message}`);
    } else if (res.status === null) {
      console.error(`[run.mjs] node --test 被信号 ${res.signal} 终止`);
    } else {
      status = res.status;
    }
  } finally {
    // Only ever remove the directory this run created under the system temp dir.
    if (basename(fakeHome).startsWith('cw-test-') && resolve(dirname(fakeHome)) === tmpRoot) {
      try {
        rmSync(fakeHome, { recursive: true, force: true });
      } catch (err) {
        console.error(`[run.mjs] 假家目录没删干净（${err.code || err.message}）：${fakeHome}`);
      }
    } else {
      console.error(`[run.mjs] 假家目录不在预期位置，未删除：${fakeHome}`);
    }
  }

  let after;
  try {
    after = listNames(realHome);
  } catch (err) {
    console.error(`[run.mjs] 跑完后读不了真家目录（${err.code || err.message}）：${realHome}`);
    return EXIT_REAL_HOME_CHANGED;
  }
  const { added, removed } = diffNames(before, after);
  if (added.length || removed.length) {
    console.error(`[run.mjs] 测试改动了真家目录第一层（${realHome}）：`);
    for (const n of added) console.error(`  新增：${n}`);
    for (const n of removed) console.error(`  消失：${n}`);
    return EXIT_REAL_HOME_CHANGED;
  }
  return status;
}

// Compare physical paths: import.meta.url is already resolved, argv[1] may go through a symlink (/tmp, /var on macOS).
if (process.argv[1] && sameDir(fileURLToPath(import.meta.url), process.argv[1])) {
  process.exitCode = main();
}
