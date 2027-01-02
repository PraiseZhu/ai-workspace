#!/usr/bin/env node
// verify-pr.mjs — 按仓库卡执行 PR 完成证明与自动反证（原技能仓 #114）。
//   - verify 条目带 ci_check：只读 PR 当前版本对应 CI 检查的结论，不重跑命令。
//   - verify 条目不带 ci_check：在 PR 当前版本的临时 worktree 中先跑 setup，再逐条跑命令并记录退出码和耗时，跑完删掉临时目录。
//   - 反证：PR 同时改了测试文件与非测试代码文件时，将非测试代码撤回到分叉点（新加代码删除），跑 targeted_test，
//     再恢复 PR 版本重跑，输出 red_then_green / not_red / not_applicable / error。
//
// CLI:
//   node scripts/verify-pr.mjs --repo <owner/repo> --pr <PR 号> [--head <40 位 sha>] [--base <base sha 或分支>]
//     [--repo-dir <本机仓库目录>] [--cards-dir <目录>] [--gh-fixture <夹具>] [--timeout-sec <秒，默认 300>] [--regression] [--target <验收对照 JSON>]
// 输出：一行 JSON；verify 硬检查全通过 exit 0，否则 exit 2。
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { realpathSync, statSync, rmdirSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, basename, extname, join } from 'node:path';
import { isMain, parseArgs } from './lib/common.mjs';
import { ghRunner } from './lib/github.mjs';
import { DOC_GLOBS, TEST_GLOBS, ghChecksRunner, matchGlob } from './lib/pr-checks.mjs';
import { readRepoCard } from './lib/repo-card.mjs';

const DEFAULT_TIMEOUT_MS = 300_000;

// 沿用 exec-kind.mjs 的代码文件扩展名与文件名集合，用于区分非测试代码文件与文档/二进制资源。
const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.css', '.scss', '.html',
  '.json', '.jsonc', '.json5',
  '.yaml', '.yml', '.toml', '.xml', '.ini', '.cfg', '.conf', '.lock',
  '.plist', '.service', '.timer', '.in', '.pins', '.tla',
  '.py', '.pyi', '.rb', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp',
  '.cs', '.java', '.kt', '.kts', '.swift', '.m', '.mm', '.php', '.pl', '.pm',
  '.lua', '.r', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.sql', '.graphql', '.gql', '.proto', '.dart', '.ex', '.exs', '.erl', '.hrl',
  '.hs', '.clj', '.cljs', '.scala', '.sc', '.groovy', '.gradle', '.cmake', '.tf', '.hcl',
]);
const CODE_NAMES = new Set([
  'Makefile', 'Dockerfile', 'Containerfile', 'Procfile', 'Gemfile', 'Rakefile', 'Jenkinsfile', 'CMakeLists.txt',
  'CODEOWNERS', '.env.example', '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.yarnrc',
]);

const isTestPath = (file) => TEST_GLOBS.some((g) => matchGlob(file, g)) || /(^|\/)test_[^/]+\.py$/.test(file);
const isRunnableTest = (file) => /\.test\.[^/]+$/.test(file) || /\.spec\.[^/]+$/.test(file) || /(^|\/)test_[^/]+\.py$/.test(file);
const isDocPath = (file) => /\.md$/i.test(file)
  ? file.startsWith('docs/') || /^(README|CHANGELOG|LICENSE).*\.md$/i.test(basename(file))
  : DOC_GLOBS.some((g) => matchGlob(file, g));
const isCodePath = (file) => CODE_EXTENSIONS.has(extname(file).toLowerCase()) || CODE_NAMES.has(basename(file));

export function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

/** 规范化单条 CI 检查的状态，仅 pass/success 记为 success。 */
function normalizeCiState(entry) {
  const bucket = String(entry?.bucket ?? '').toLowerCase();
  const conclusion = String(entry?.conclusion ?? '').toLowerCase();
  const status = String(entry?.status ?? '').toLowerCase();
  if (bucket) {
    if (bucket === 'pass') return 'success';
    if (bucket === 'pending') return 'pending';
    if (bucket === 'skipping') return 'skipped';
    return 'failure';
  }
  if (status && status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'success';
  if (conclusion === 'skipped' || conclusion === 'neutral') return 'skipped';
  return 'failure';
}

export function readPrCiList(checks, repo, pr) {
  try {
    const res = checks(['pr', 'checks', String(pr), '--repo', repo, '--json', 'name,bucket']);
    const text = String((Array.isArray(res) ? JSON.stringify(res) : res?.stdout) ?? '').trim();
    if (!text.startsWith('[')) return null;
    const list = JSON.parse(text);
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

export function evaluateCiItem(entry, ciList) {
  const name = entry.ci_check;
  if (!Array.isArray(ciList)) {
    return {
      name: entry.name,
      command: entry.command,
      mode: 'ci',
      ci_check: name,
      ok: false,
      status: 'missing',
      detail: `读不到 CI 检查列表，无法确认「${name}」`,
    };
  }
  const matches = ciList.filter((c) => c?.name === name);
  if (matches.length === 0) {
    return {
      name: entry.name,
      command: entry.command,
      mode: 'ci',
      ci_check: name,
      ok: false,
      status: 'missing',
      detail: `CI 检查「${name}」不存在`,
    };
  }
  const states = matches.map(normalizeCiState);
  if (states.includes('failure')) {
    return {
      name: entry.name,
      command: entry.command,
      mode: 'ci',
      ci_check: name,
      ok: false,
      status: 'failure',
      detail: `CI 检查「${name}」失败`,
    };
  }
  if (states.includes('pending')) {
    return {
      name: entry.name,
      command: entry.command,
      mode: 'ci',
      ci_check: name,
      ok: false,
      status: 'pending',
      detail: `CI 检查「${name}」还在跑`,
    };
  }
  if (states.every((s) => s === 'success')) {
    return {
      name: entry.name,
      command: entry.command,
      mode: 'ci',
      ci_check: name,
      ok: true,
      status: 'success',
      detail: `CI 检查「${name}」通过（success）`,
    };
  }
  return {
    name: entry.name,
    command: entry.command,
    mode: 'ci',
    ci_check: name,
    ok: false,
    status: 'failure',
    detail: `CI 检查「${name}」未通过（${states.join('/')}，非 success）`,
  };
}

function runGit(repoDir, args, { allowFail = false } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', ['-C', repoDir, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
      }),
    };
  } catch (err) {
    if (!allowFail) throw err;
    return {
      ok: false,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? ''),
      status: err.status ?? 1,
    };
  }
}

function hasOriginRemote(repoDir) {
  return runGit(repoDir, ['remote', 'get-url', 'origin'], { allowFail: true }).ok;
}

function resolveCommit(repoDir, ref, { pr = null } = {}) {
  if (!ref) return null;
  const check = (candidate) => {
    const r = runGit(repoDir, ['rev-parse', '--verify', `${candidate}^{commit}`], { allowFail: true });
    return r.ok ? r.stdout.trim() : null;
  };
  let sha = check(ref) ?? check(`origin/${ref}`);
  if (sha) return sha;
  if (!hasOriginRemote(repoDir)) return null;
  runGit(repoDir, ['fetch', '--no-tags', 'origin', ref], { allowFail: true });
  sha = check(ref) ?? check(`origin/${ref}`) ?? check('FETCH_HEAD');
  if (sha && (!/^[0-9a-f]{40}$/i.test(ref) || sha.toLowerCase() === ref.toLowerCase())) return sha;
  if (pr) {
    runGit(repoDir, ['fetch', '--no-tags', 'origin', `pull/${pr}/head`], { allowFail: true });
    sha = check(ref) ?? check('FETCH_HEAD');
    if (sha && (!/^[0-9a-f]{40}$/i.test(ref) || sha.toLowerCase() === ref.toLowerCase())) return sha;
  }
  return check(ref);
}

/** 解析 `git diff --name-status -z --no-renames <base> <head>` 输出。 */
export function parseNameStatusZ(raw) {
  const parts = String(raw ?? '').split('\0');
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i].trim();
    const file = parts[i + 1];
    if (!status || !file) continue;
    entries.push({ status: status[0], file });
  }
  return entries;
}

/** 拆出 PR 改动中的可运行测试文件与非测试代码文件。 */
export function classifyDiffForCounterexample(diffEntries) {
  let testFiles = diffEntries
    .filter((e) => e.status !== 'D' && isTestPath(e.file) && isRunnableTest(e.file))
    .map((e) => e.file);
  if (testFiles.length === 0) {
    testFiles = diffEntries
      .filter((e) => e.status !== 'D' && isTestPath(e.file) && !matchGlob(e.file, '**/fixtures/**') && isCodePath(e.file))
      .map((e) => e.file);
  }
  const codeFiles = diffEntries.filter((e) => !isTestPath(e.file) && !isDocPath(e.file) && (isCodePath(e.file) || /\.md$/i.test(e.file)));
  return { testFiles, codeFiles };
}

// 独立进程组执行器：在 detached（新会话/新进程组）下跑 `sh -c -- <cmd>`，超时时按 -pgid 杀掉整组子孙进程，
// 避免 spawnSync 超时只杀 sh 导致 sleep/vitest/npm 孤儿进程滞留。
// 结果写入专用临时文件（不走 stdout，避免 NODE_OPTIONS 预加载输出污染 JSON）；包装进程退出码与被测命令保持一致，
// 外层 fail-closed：读不到合法结果文件、字段不全或包装进程异常时一律判非零退出，绝不误判 pass。
const RUNNER_ENVELOPE = 'verify-pr-runner@1';
const GROUP_RUNNER_SOURCE = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const cmd = process.argv[1];
const timeoutMs = Math.max(1, Number(process.argv[2]) || 300000);
const resultFile = process.argv[3];
const start = Date.now();
let timedOut = false;
let done = false;
let buf = '';
let truncated = false;
// 逐块识别，不能只看末尾八行（测试摘要会挤掉第一处报错）。
let compileError = false;
let assertionFailure = false;
const append = (chunk) => {
  const sample = buf.slice(-128) + String(chunk);
  compileError ||= /SyntaxError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|does not provide an export named|Cannot find module|ModuleNotFoundError|ImportError/.test(sample);
  assertionFailure ||= /AssertionError|ERR_ASSERTION|assertion failed|Expected values to be|AssertionFailedError/i.test(sample);
  buf += String(chunk);
  if (buf.length > 16384) { truncated = true; buf = buf.slice(-16384); }
};
const killGroup = (pid) => {
  if (!pid) return;
  try { process.kill(-pid, 'SIGKILL'); } catch {}
  try { process.kill(pid, 'SIGKILL'); } catch {}
};
const child = spawn('sh', ['-c', '--', cmd], {
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  killGroup(child.pid);
  process.exit(signal === 'SIGINT' ? 130 : 143);
});
child.stdout.on('data', append);
child.stderr.on('data', append);
const finish = (code) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  if (timedOut) killGroup(child.pid);
  const duration_ms = Date.now() - start;
  const exit_code = timedOut ? 124 : (Number.isInteger(code) ? code : 1);
  const combined = buf.trim();
  const tail = combined ? combined.split('\\n').slice(-8).join('\\n').slice(-800) : '';
  try {
    writeFileSync(resultFile, JSON.stringify({
      report: truncated ? null : buf,
      compile_only_red: compileError && !assertionFailure,
      envelope: '${RUNNER_ENVELOPE}',
      exit_code,
      timed_out: timedOut,
      duration_ms,
      tail,
    }));
  } catch {
    process.exit(1);
  }
  process.exit(exit_code === 0 ? 0 : (timedOut ? 124 : 1));
};
const timer = setTimeout(() => {
  timedOut = true;
  killGroup(child.pid);
  setTimeout(() => {
    killGroup(child.pid);
    finish(124);
  }, 200).unref();
}, timeoutMs);
child.on('error', (err) => {
  append(err.message);
  finish(1);
});
child.on('close', (code) => finish(code));
`;

// 只消费本轮 Node spec/TAP 的完整摘要。旧输出、截断和多份拼接报告都留给原审测方。
function testSummary(output, marker) {
  const counts = {};
  for (const [, key, value] of output.matchAll(/^(?:ℹ|#) (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    if (key in counts) return null;
    counts[key] = Number(value);
  }
  const { tests, pass, fail, cancelled, skipped, todo } = counts;
  if (!Object.values(counts).every(Number.isSafeInteger) || tests !== pass + fail + cancelled + skipped + todo) return null;
  const diagnostics = output.split('\n').filter(line => line === 'ℹ ' + marker || line === '# ' + marker);
  return { executed: pass + fail, skipped, fail, cancelled, todo, hits: marker ? diagnostics.length : 0 };
}

function targetEvidence(before, after, target, head, base) {
  const valid = typeof target?.sc === 'string' && /^SC[1-9]\d*$/.test(target.sc)
    && [target.assertion, target.input].every(v => typeof v === 'string' && /^[\w-]{1,80}$/.test(v))
    && Number.isFinite(target.expected);
  const red = before.report ?? '';
  const green = after?.report ?? '';
  const assertion = red.match(/^  AssertionError \[ERR_ASSERTION\]: (.+)$|^  error: \|-\n    (.+)$/m);
  const label = assertion?.[1] ?? assertion?.[2];
  const observed = /^SC[1-9]\d*\.[\w-]{1,80}:[\w-]{1,80}$/.test(label) ? label : null;
  const marker = valid ? target.sc + '.' + target.assertion + ':' + target.input : observed;
  const a = testSummary(red, marker);
  const b = testSummary(green, marker);
  const evidence = { status: 'pending', head, base, executor: 'local:verify-pr', source: 'targeted_test',
    target: valid ? { sc: target.sc, assertion: target.assertion, input: target.input, expected: target.expected } : null,
    before: a, after: b };
  if (before.timed_out) return { ...evidence, phase: 'timeout' };
  if (!after || after.exit_code !== 0 || after.timed_out) return { ...evidence, phase: 'restore' };
  if (before.exit_code === 0) return { ...evidence, phase: 'not_red' };
  if (a?.fail > 1 || b?.fail || a?.cancelled || b?.cancelled) return { ...evidence, phase: 'mixed' };
  if (before.compile_only_red) return { ...evidence, phase: 'load' };
  if (!a || !b) return { ...evidence, phase: 'unknown' };
  if (!/^ +code: 'ERR_ASSERTION',?$/m.test(red)) return { ...evidence, phase: 'test_error' };
  evidence.phase = 'assertion';
  evidence.failed_assertion = observed;
  const failed = red.match(/^not ok \d+ - (.+)$|^✖ (.+) \([\d.]+ms\)$/m);
  const name = failed?.[1] ?? failed?.[2];
  if (name) evidence.case = name.slice(0, 120);
  // 名字仅用于核对同一用例。目标来自 SC 的预选断言，恢复后须有该断言之后的诊断。
  if (!valid || !name || observed !== marker
      || a.fail !== 1 || a.hits || b.hits !== 1 || !b.executed || a.executed !== b.executed
      || a.skipped !== b.skipped || a.todo || b.todo || before.exit_code !== 1) return evidence;
  const expected = red.match(/^ +expected: (-?[\d.e+-]+),?$/m);
  if (!expected || Number(expected[1]) !== target.expected || !/^ +operator: 'strictEqual',?$/m.test(red)) return evidence;
  const passed = [...green.matchAll(/^ok \d+ - (.+)$|^✔ (.+) \([\d.]+ms\)$/gm)];
  const matching = passed.filter(m => (m[1] ?? m[2]) === name);
  if (matching.length !== 1) return evidence;
  const start = matching[0].index;
  const block = green.slice(start).split(/\n(?=✔|✖|﹣|# Subtest:|(?:not )?ok \d+ - )/, 1)[0];
  if (!block.split('\n').some(line => line === '# ' + marker || line === 'ℹ ' + marker)) return evidence;
  return { ...evidence, status: 'proven' };
}

function* runShellCommand(command, cwd, timeoutMs) {
  const start = Date.now();
  const env = { ...process.env };
  // 防止在 node --test 子进程中嵌套执行 `node --test` 时触发递归跳过而假绿。
  delete env.NODE_TEST_CONTEXT;
  const resultDir = mkdtempSync(join(tmpdir(), 'approve-exec-run-'));
  const resultFile = join(resultDir, 'result.json');
  try {
    // `--` 阻断 node 自身的参数解析，确保以 `-` 开头的命令原样传给 sh。
    const res = yield [process.execPath, ['-e', GROUP_RUNNER_SOURCE, '--', command, String(timeoutMs), resultFile], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    }];
    const fallbackDuration = Date.now() - start;
    const outerTimedOut = res.error?.code === 'ETIMEDOUT' || (res.status === null && res.signal === 'SIGKILL');

    if (existsSync(resultFile)) {
      try {
        const parsed = JSON.parse(readFileSync(resultFile, 'utf8'));
        const valid = (
          parsed
          && parsed.envelope === RUNNER_ENVELOPE
          && Number.isInteger(parsed.exit_code)
          && typeof parsed.timed_out === 'boolean'
          && typeof parsed.duration_ms === 'number'
        );
        if (valid) {
          // 被测命令宣称 exit 0 且未超时时，外层包装进程也必须正常退出（exit 0、无 error），否则 fail-closed。
          if (parsed.exit_code === 0 && !parsed.timed_out && (res.error || res.status !== 0)) {
            return {
              exit_code: 1,
              timed_out: outerTimedOut,
              duration_ms: parsed.duration_ms,
              tail: `包装进程异常退出（status=${res.status}）${parsed.tail ? `：${parsed.tail}` : ''}`,
            };
          }
          return {
            report: typeof parsed.report === 'string' && !res.error && res.status === (parsed.exit_code ? 1 : 0) ? parsed.report : null,
            compile_only_red: parsed.compile_only_red === true,
            exit_code: parsed.exit_code,
            timed_out: parsed.timed_out,
            duration_ms: parsed.duration_ms,
            tail: typeof parsed.tail === 'string' ? parsed.tail : '',
          };
        }
      } catch {
        // 读不到合法 JSON 时走下方 fail-closed 分支
      }
    }
    // fail-closed：拿不到被测命令的真实结果时绝不退回 res.status（可能为 0），一律判失败。
    const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim();
    const tail = combined ? combined.split('\n').slice(-8).join('\n').slice(-800) : '执行器未产出有效结果';
    return {
      exit_code: outerTimedOut ? 124 : 1,
      timed_out: outerTimedOut,
      duration_ms: fallbackDuration,
      tail,
    };
  } finally {
    rmSync(resultDir, { recursive: true, force: true });
  }
}

function revertCodeFiles(worktreeDir, mergeBase, codeFiles) {
  const toCheckout = [];
  for (const { status, file } of codeFiles) {
    if (status === 'A') {
      rmSync(join(worktreeDir, file), { force: true });
    } else {
      toCheckout.push(file);
    }
  }
  if (toCheckout.length) {
    runGit(worktreeDir, ['checkout', mergeBase, '--', ...toCheckout]);
  }
}

function restoreCodeFiles(worktreeDir, headSha, codeFiles) {
  const toCheckout = [];
  for (const { status, file } of codeFiles) {
    if (status === 'D') {
      rmSync(join(worktreeDir, file), { force: true });
    } else {
      toCheckout.push(file);
    }
  }
  if (toCheckout.length) {
    runGit(worktreeDir, ['checkout', headSha, '--', ...toCheckout]);
  }
}

/**
 * 执行 PR 完成证明与反证。
 * - `card` 可由调用方直接传入（或按 `repo` + `cardsDir` 读取）。
 * - `checks` 用于读 CI 检查结果（`ghChecksRunner`）。
 */
// 只接管本仓登记、位于指定临时根下一层的专用 detached 检出。
export function temporaryKind(path, root = tmpdir()) {
  try {
    const parent = dirname(path);
    if (dirname(parent) !== realpathSync(root) || realpathSync(path) !== path) return null;
    if (basename(parent).startsWith('approve-exec-verify-') && basename(path) === 'wt') return 'verify';
    if (basename(parent).startsWith('local-review-') && basename(path) === 'head') return 'review';
  } catch { /* 目录已消失或无法确认归属 */ }
  return null;
}

export function idleCheckout(path) {
  const probe = spawnSync('lsof', ['-Fp', '+D', path], { encoding: 'utf8', timeout: 10000 });
  return probe.status === 1 && !probe.stderr && !probe.stdout && !probe.error;
}

export function sweepTemporary(repoDir, kind, root = tmpdir(), env = process.env) {
  if (!repoDir) return;
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], {
    env, encoding: 'utf8', stdio: 'pipe', timeout: 15000,
  });
  let list;
  try { list = git('worktree', 'list', '--porcelain', '-z'); } catch { return; }
  for (const record of list.split('\0\0').slice(1)) {
    const [entry, oid, ...flags] = record.split('\0');
    const path = entry.slice('worktree '.length);
    if (!flags.includes('detached') || flags.some(f => f.startsWith('locked'))) continue;
    if (temporaryKind(path, root) !== kind) continue;
    try {
      if (Date.now() - statSync(path).mtimeMs <= 7200000 || !idleCheckout(path)) continue;
      if (git('-C', path, 'status', '--porcelain') ||
          git('-C', path, 'rev-parse', 'HEAD').trim() !== oid.slice(5) ||
          git('-C', path, 'rev-parse', '--abbrev-ref', 'HEAD').trim() !== 'HEAD') continue;
      git('worktree', 'remove', '--', path);
      rmdirSync(dirname(path)); // 只移除空父目录
    } catch { /* 锁、并发使用、读状态失败均保留 */ }
  }
}

// 命令行等待子进程时保持事件循环可用，收到信号后先停止子进程，再退出检出。
export function interruptibleExec(file, args, options) {
  return new Promise(resolve => {
    let interrupted = null;
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop);
      // 与 spawnSync 一致，正常退出的非零状态属于命令结果，不是启动错误。
      const exited = Number.isInteger(error?.code) && !error.killed && !error.signal;
      resolve({ stdout, stderr, error: exited ? null : error, status: error ? error.code : 0,
        signal: error?.signal, interrupted });
    });
    function stop(signal) {
      interrupted ??= signal === 'SIGINT' ? 130 : 143;
      child.kill(signal);
    }
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
  });
}

// check-pr 仍使用同步接口，两种入口共用同一套判定与 finally。
export function verifyPr(options) {
  const steps = verificationSteps(options);
  try {
    let step = steps.next();
    while (!step.done) step = steps.next(spawnSync(...step.value));
    return step.value;
  } finally { steps.return(); }
}

export async function verifyPrAsync(options) {
  const steps = verificationSteps(options);
  try {
    let step = steps.next();
    while (!step.done) {
      const result = await interruptibleExec(...step.value);
      if (result.interrupted) return { ok: false, interrupted: result.interrupted };
      step = steps.next(result);
    }
    return step.value;
  } finally { steps.return(); }
}

function* verificationSteps({
  repo,
  pr = null,
  head = null,
  base = null,
  repoDir = null,
  card = undefined,
  cardsDir,
  checks = null,
  gh = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  tmpBaseDir,
  target = null,
  regression = false,
}) {
  if (typeof repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`--repo 要是 owner/repo（当前：${repo}）`);
  }
  // 工作台的 Seatbelt 自检要求对照文件位于系统临时目录之外。
  const useRepoScratch = tmpBaseDir === undefined && repoDir && repo.toLowerCase() === 'praisezhu/ai-workspace';
  if (useRepoScratch) tmpBaseDir = resolve(repoDir, '_tmp');
  sweepTemporary(repoDir, 'verify', tmpBaseDir);
  const resolvedCard = card === undefined ? readRepoCard(repo, cardsDir) : card;
  if (!resolvedCard) {
    return {
      ok: true,
      repo,
      pr,
      head,
      base,
      has_card: false,
      items: [],
      counterexample: null,
      judgement: [],
      detail: '无仓库卡，未检查',
    };
  }

  let actualHead = head;
  let actualBase = base;
  if ((!actualHead || !actualBase) && gh && Number.isInteger(pr) && pr >= 1) {
    const p = gh(['api', `repos/${repo}/pulls/${pr}`]);
    if (!actualHead) actualHead = p?.head?.sha ?? null;
    if (!actualBase) actualBase = p?.base?.sha ?? p?.base?.ref ?? null;
  }

  const verifyEntries = resolvedCard.verify ?? [];
  const ciEntries = verifyEntries.filter((v) => typeof v.ci_check === 'string' && v.ci_check.length > 0);
  const localEntries = verifyEntries.filter((v) => !v.ci_check);

  // 1) CI 条目：只读 CI 检查结果，不重跑命令。
  const ciList = ciEntries.length > 0 && checks && Number.isInteger(pr) && pr >= 1
    ? readPrCiList(checks, repo, pr)
    : null;
  const ciResults = ciEntries.map((entry) => evaluateCiItem(entry, ciList));

  const localResults = [];
  const judgement = [];
  let counterexample = null;

  // 2) 没有本机仓库目录：本机条目和反证记 error 交 lead，CI 条目照查（SC8）。
  if (!repoDir || !existsSync(repoDir)) {
    const reason = !repoDir ? '未传本机仓库目录' : `本机仓库目录不存在：${repoDir}`;
    for (const entry of localEntries) {
      const item = {
        name: entry.name,
        command: entry.command,
        mode: 'local',
        ok: false,
        status: 'error',
        needs_judgement: true,
        exit_code: null,
        duration_ms: 0,
        detail: `${reason}，无法本机执行`,
      };
      localResults.push(item);
      judgement.push({ kind: 'verify_local', name: entry.name, command: entry.command, status: 'error', detail: item.detail });
    }
    counterexample = {
      status: 'error',
      detail: `${reason}，无法做反证`,
      test_files: [],
      reverted_files: [],
      removed_files: [],
      duration_ms: 0,
    };
    judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
  } else {
    // 3) 有本机仓库目录：先定位提交与分叉点，判断反证是否适用，需要时建临时 worktree 跑 setup/本机命令/反证。
    const headSha = resolveCommit(repoDir, actualHead, { pr });
    const baseSha = actualBase ? resolveCommit(repoDir, actualBase) : null;
    if (headSha) actualHead = headSha;

    let mergeBase = null;
    let diffInfo = null;
    let diffError = null;
    if (!headSha) {
      diffError = `本机仓库找不到 PR 版本 ${actualHead ?? '未知'}`;
    } else if (!baseSha) {
      diffError = `本机仓库找不到目标分支基线 ${actualBase ?? '未知'}`;
    } else {
      const mb = runGit(repoDir, ['merge-base', baseSha, headSha], { allowFail: true });
      if (!mb.ok) {
        diffError = `无法计算 ${baseSha.slice(0, 7)} 与 ${headSha.slice(0, 7)} 的分叉点`;
      } else {
        mergeBase = mb.stdout.trim();
        const diffRes = runGit(repoDir, ['diff', '--name-status', '-z', '--no-renames', mergeBase, headSha], { allowFail: true });
        if (!diffRes.ok) {
          diffError = `无法读取分叉点差异（${diffRes.stderr.trim().slice(0, 120)}）`;
        } else {
          diffInfo = classifyDiffForCounterexample(parseNameStatusZ(diffRes.stdout));
        }
      }
    }

    const canRunCounterexample = Boolean(
      !diffError
      && diffInfo
      && diffInfo.testFiles.length > 0
      && diffInfo.codeFiles.length > 0
      && resolvedCard.targeted_test,
    );

    if (diffError) {
      counterexample = { status: 'error', detail: diffError, test_files: [], reverted_files: [], removed_files: [], duration_ms: 0 };
      judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
    } else if (diffInfo.testFiles.length === 0 || diffInfo.codeFiles.length === 0) {
      counterexample = {
        status: 'not_applicable',
        detail: diffInfo.testFiles.length === 0 && diffInfo.codeFiles.length === 0
          ? 'PR 未改动测试文件也未改动非测试代码文件，不适用反证'
          : (diffInfo.testFiles.length === 0 ? 'PR 未改动测试文件，不适用反证' : 'PR 未改动非测试代码文件，不适用反证'),
        test_files: diffInfo.testFiles,
        reverted_files: [],
        removed_files: [],
        duration_ms: 0,
      };
    } else if (!resolvedCard.targeted_test) {
      counterexample = {
        status: 'error',
        detail: '仓库卡未配置 targeted_test，无法做反证',
        test_files: diffInfo.testFiles,
        reverted_files: [],
        removed_files: [],
        duration_ms: 0,
      };
      judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
    }

    const needWorktree = (localEntries.length > 0 && Boolean(headSha)) || canRunCounterexample;

    if (localEntries.length > 0 && !headSha) {
      for (const entry of localEntries) {
        localResults.push({
          name: entry.name,
          command: entry.command,
          mode: 'local',
          ok: false,
          status: 'fail',
          exit_code: 1,
          duration_ms: 0,
          detail: `本机仓库找不到 PR 版本 ${actualHead ?? '未知'}`,
        });
      }
    }

    if (needWorktree) {
      if (useRepoScratch) mkdirSync(tmpBaseDir, { recursive: true });
      const tmpParent = mkdtempSync(join(tmpBaseDir ?? tmpdir(), 'approve-exec-verify-'));
      const worktreeDir = join(tmpParent, 'wt');
      const cleanup = () => {
        runGit(repoDir, ['worktree', 'remove', '--force', worktreeDir], { allowFail: true });
        try { rmdirSync(tmpParent); } catch { /* 非空时保留 */ }
      };
      try {
        const wtRes = runGit(repoDir, ['worktree', 'add', '--detach', worktreeDir, headSha], { allowFail: true });
        if (!wtRes.ok) {
          const msg = `创建临时工作目录失败：${wtRes.stderr.trim().slice(0, 160)}`;
          for (const entry of localEntries) {
            localResults.push({
              name: entry.name, command: entry.command, mode: 'local', ok: false, status: 'fail', exit_code: 1, duration_ms: 0, detail: msg,
            });
          }
          if (canRunCounterexample) {
            counterexample = { status: 'error', detail: msg, test_files: diffInfo.testFiles, reverted_files: [], removed_files: [], duration_ms: 0 };
            judgement.push({ kind: 'counterexample', status: 'error', detail: msg });
          }
        } else {
          let setupFailed = null;
          let setupDurationMs = 0;
          if (resolvedCard.setup) {
            const s = yield* runShellCommand(resolvedCard.setup, worktreeDir, timeoutMs);
            setupDurationMs = s.duration_ms;
            if (s.timed_out || s.exit_code !== 0) {
              setupFailed = s.timed_out
                ? `setup 超时（${s.duration_ms}ms）：${resolvedCard.setup}`
                : `setup 失败（exit ${s.exit_code}, ${s.duration_ms}ms）：${resolvedCard.setup}`;
            }
          }

          if (setupFailed) {
            for (const entry of localEntries) {
              localResults.push({
                name: entry.name,
                command: entry.command,
                mode: 'local',
                ok: false,
                status: 'setup_failed',
                exit_code: 1,
                duration_ms: 0,
                detail: setupFailed,
              });
            }
            if (canRunCounterexample) {
              counterexample = {
                status: 'error',
                detail: `装依赖失败，无法做反证（${setupFailed}）`,
                test_files: diffInfo.testFiles,
                reverted_files: [],
                removed_files: [],
                duration_ms: setupDurationMs,
              };
              judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
            }
          } else {
            for (const entry of localEntries) {
              const r = yield* runShellCommand(entry.command, worktreeDir, timeoutMs);
              const ok = !r.timed_out && r.exit_code === 0;
              localResults.push({
                name: entry.name,
                command: entry.command,
                mode: 'local',
                ok,
                status: r.timed_out ? 'timeout' : (ok ? 'pass' : 'fail'),
                exit_code: r.exit_code,
                duration_ms: r.duration_ms,
                detail: r.timed_out
                  ? `超时（${r.duration_ms}ms）`
                  : `exit ${r.exit_code}（${r.duration_ms}ms）${!ok && r.tail ? `：${r.tail.split('\n').slice(-1)[0]}` : ''}`,
              });
            }

            if (canRunCounterexample) {
              const filesArg = diffInfo.testFiles.map(shellQuote).join(' ');
              const cmd = resolvedCard.targeted_test.replaceAll('{files}', filesArg);
              const revertedFiles = diffInfo.codeFiles.filter((f) => f.status !== 'A').map((f) => f.file);
              const removedFiles = diffInfo.codeFiles.filter((f) => f.status === 'A').map((f) => f.file);
              try {
                revertCodeFiles(worktreeDir, mergeBase, diffInfo.codeFiles);
                const before = yield* runShellCommand(cmd, worktreeDir, timeoutMs);
                restoreCodeFiles(worktreeDir, headSha, diffInfo.codeFiles);

                let after;
                if (before.timed_out) {
                  counterexample = {
                    status: 'error',
                    detail: `撤掉非测试代码改动后定向测试超时（${before.duration_ms}ms），未再跑恢复后一轮`,
                    test_files: diffInfo.testFiles,
                    reverted_files: revertedFiles,
                    removed_files: removedFiles,
                    command: cmd,
                    before_exit_code: before.exit_code,
                    before_duration_ms: before.duration_ms,
                    after_exit_code: null,
                    after_duration_ms: 0,
                    duration_ms: setupDurationMs + before.duration_ms,
                  };
                  judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
                } else {
                  after = yield* runShellCommand(cmd, worktreeDir, timeoutMs);
                  const totalMs = setupDurationMs + before.duration_ms + after.duration_ms;

                  if (after.timed_out || after.exit_code !== 0) {
                    counterexample = {
                      status: 'error',
                      detail: after.timed_out
                        ? `恢复 PR 版本后定向测试超时（${after.duration_ms}ms）`
                        : `恢复 PR 版本后定向测试仍失败（exit ${after.exit_code}, ${after.duration_ms}ms）`,
                      test_files: diffInfo.testFiles,
                      reverted_files: revertedFiles,
                      removed_files: removedFiles,
                      command: cmd,
                      before_exit_code: before.exit_code,
                      before_duration_ms: before.duration_ms,
                      after_exit_code: after.exit_code,
                      after_duration_ms: after.duration_ms,
                      duration_ms: totalMs,
                    };
                    judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
                  } else if (before.exit_code !== 0) {
                    counterexample = {
                      status: 'red_then_green',
                      compile_only_red: before.compile_only_red === true,
                      detail: `撤掉非测试代码改动后定向测试失败（exit ${before.exit_code}, ${before.duration_ms}ms），恢复后通过（exit 0, ${after.duration_ms}ms）`
                        + (before.compile_only_red ? '；compile_only_red：仅编译或模块加载失败，请独立审查重点核查写死逻辑' : ''),
                      test_files: diffInfo.testFiles,
                      reverted_files: revertedFiles,
                      removed_files: removedFiles,
                      command: cmd,
                      before_exit_code: before.exit_code,
                      before_duration_ms: before.duration_ms,
                      after_exit_code: after.exit_code,
                      after_duration_ms: after.duration_ms,
                      duration_ms: totalMs,
                    };
                  } else {
                    const nextStep = regression === true
                      ? ''
                      : '。下一步：把测试改成撤掉本次修改就会失败的断言；若本单是重构或给旧功能补测试，发『卡住』请上游给验收项补（回归）标记；不要删测试、改验证方式，也不要写只匹配文件文字的测试。';
                    counterexample = {
                      status: 'not_red',
                      detail: `撤掉非测试代码改动后定向测试仍通过（exit 0, ${before.duration_ms}ms），未能反证修复必要性${nextStep}`,
                      test_files: diffInfo.testFiles,
                      reverted_files: revertedFiles,
                      removed_files: removedFiles,
                      command: cmd,
                      before_exit_code: before.exit_code,
                      before_duration_ms: before.duration_ms,
                      after_exit_code: after.exit_code,
                      after_duration_ms: after.duration_ms,
                      duration_ms: totalMs,
                    };
                    judgement.push({ kind: 'counterexample', status: 'not_red', detail: counterexample.detail });
                  }
                }
                counterexample.evidence = targetEvidence(before, after, target, headSha, mergeBase);
              } catch (err) {
                counterexample = {
                  status: 'error',
                  detail: `反证过程出错：${String(err.message ?? err).slice(0, 160)}`,
                  test_files: diffInfo.testFiles,
                  reverted_files: revertedFiles,
                  removed_files: removedFiles,
                  command: cmd,
                  duration_ms: setupDurationMs,
                };
                judgement.push({ kind: 'counterexample', status: 'error', detail: counterexample.detail });
              }
            }
          }
        }
      } finally {
        cleanup();
      }
    }
  }

  const items = [...ciResults, ...localResults];
  const weakTest = counterexample?.status === 'not_red';
  const hardOk = (!weakTest || regression === true) && items.every((i) => i.ok || i.needs_judgement === true);
  const parts = [];
  if (ciResults.length) {
    const ciPass = ciResults.filter((i) => i.ok).length;
    const ciFail = ciResults.filter((i) => !i.ok).map((i) => `${i.name}(${i.status})`);
    parts.push(ciFail.length ? `CI ${ciPass}/${ciResults.length} 通过，未过：${ciFail.join('、')}` : `CI ${ciPass}/${ciResults.length} 通过`);
  }
  if (localResults.length) {
    const localRun = localResults.filter((i) => !i.needs_judgement);
    const localJudge = localResults.filter((i) => i.needs_judgement);
    if (localRun.length) {
      const localPass = localRun.filter((i) => i.ok).length;
      const localFail = localRun.filter((i) => !i.ok).map((i) => `${i.name}(exit ${i.exit_code})`);
      parts.push(localFail.length ? `本机 ${localPass}/${localRun.length} 通过，失败：${localFail.join('、')}` : `本机 ${localPass}/${localRun.length} 通过`);
    }
    if (localJudge.length) {
      parts.push(`本机 ${localJudge.length} 项记 error 交 lead 判断`);
    }
  }
  if (counterexample) {
    let note = `反证 ${counterexample.status}`;
    if (weakTest) {
      note += regression === true
        ? '（回归豁免）'
        : '（撤回后仍通过，拒绝放行）。下一步：把测试改成撤掉本次修改就会失败的断言；若本单是重构或给旧功能补测试，发『卡住』请上游给验收项补（回归）标记；不要删测试、改验证方式，也不要写只匹配文件文字的测试。';
    }
    if (counterexample.status === 'error') note += '（交 lead 判断）';
    if (counterexample.compile_only_red) note += `：${counterexample.detail}`;
    if (counterexample.status === 'red_then_green') note += counterexample.evidence.status === 'proven' ? '（目标断言命中）' : '（目标待判）';
    parts.push(note);
  }

  return {
    ok: hardOk,
    repo,
    pr,
    head: actualHead,
    base: actualBase,
    has_card: true,
    items,
    counterexample,
    judgement,
    detail: parts.join('；') || '仓库卡无验证项',
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const fixture = typeof args['gh-fixture'] === 'string' ? args['gh-fixture'] : null;
  const pr = args.pr !== undefined ? Number(args.pr) : null;
  if (pr !== null && (!Number.isInteger(pr) || pr < 1)) {
    process.stderr.write(`[REJECT] --pr 要填正整数 PR 号（当前：${args.pr}）\n`);
    return 2;
  }
  const timeoutSec = args['timeout-sec'] !== undefined ? Number(args['timeout-sec']) : 300;
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    process.stderr.write(`[REJECT] --timeout-sec 要填正数秒数（当前：${args['timeout-sec']}）\n`);
    return 2;
  }
  try {
    const res = await verifyPrAsync({
      repo: args.repo,
      target: typeof args.target === 'string' ? JSON.parse(args.target) : null,
      regression: args.regression === true,
      pr,
      head: typeof args.head === 'string' ? args.head : null,
      base: typeof args.base === 'string' ? args.base : null,
      repoDir: typeof args['repo-dir'] === 'string' ? args['repo-dir'] : null,
      cardsDir: typeof args['cards-dir'] === 'string' ? args['cards-dir'] : undefined,
      checks: pr ? ghChecksRunner(fixture) : null,
      gh: pr ? ghRunner(fixture, { owner: typeof args.owner === 'string' ? args.owner : undefined }) : null,
      timeoutMs: Math.round(timeoutSec * 1000),
    });
    process.stdout.write(`${JSON.stringify(res)}\n`);
    return res.interrupted ?? (res.ok ? 0 : 2);
  } catch (err) {
    process.stderr.write(`[REJECT] ${err.message}\n`);
    return 2;
  }
}

// 工作台同步加载依赖图，模块顶层不能使用 await。
if (isMain(import.meta.url)) main().then(code => { process.exitCode = code; });
