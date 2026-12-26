// @ts-check
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  assertExecutorControllerIndependent,
  verifyIndependentController,
  verifyRestrictedExecutorIdentity,
} from './identity.mjs';
import { validateTaskManifest } from './manifest.mjs';
import {
  EXIT_CODES,
  RestrictedExecutorError,
  assertAllowedBinaryPath,
  assertSafeRelativePath,
  hasSymlinkComponent,
  pathsOverlap,
  sanitizeForPublicEvidence,
  sha256Json,
  sha256RegularFile,
} from './policy.mjs';

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';

const BINARY_TO_TOOL_ID = Object.freeze({
  node: 'node_restricted',
  python3: 'python_restricted',
  python: 'python_restricted',
  ffmpeg: 'ffmpeg',
  ffprobe: 'ffmpeg',
  blender: 'blender',
  convert: 'imagemagick',
  magick: 'imagemagick',
});

function collectAncestors(targetPath) {
  const out = [];
  let cur = resolve(targetPath);
  while (cur && cur !== dirname(cur)) {
    out.push(cur);
    cur = dirname(cur);
  }
  out.push(cur);
  return out;
}

function restoreWritableTree(rootDir) {
  if (!existsSync(rootDir)) return;
  try {
    const st = lstatSync(rootDir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      chmodSync(rootDir, 0o700);
      for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
        restoreWritableTree(join(rootDir, entry.name));
      }
    } else if (st.isFile()) {
      chmodSync(rootDir, 0o600);
    }
  } catch {
    // 尽力恢复权限，清理错误在 rmSync 处统一捕获。
  }
}

function safeRemoveTempDir(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return { ok: true, error: null };
  try {
    restoreWritableTree(dirPath);
    rmSync(dirPath, { recursive: true, force: true });
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err?.code || err?.message || 'CLEANUP_FAILED' };
  }
}

/**
 * 构造 macOS Seatbelt (SBPL) 强制隔离策略：
 * - 默认拒绝所有网络（含外连与本机套接字）
 * - 默认拒绝所有 process-exec，仅放行明确白名单二进制真实路径
 * - 默认拒绝所有文件写，仅放行指定输出目录、沙箱临时目录及 /dev/null
 * - 禁止读取 /Users、/Volumes、/private/tmp、真实 tmpdir 及全部受保护/禁止路径，仅放行沙箱根与指定输出目录
 * - 显式禁止路径放在规则尾部（Seatbelt 最后匹配生效），防止被宽规则覆盖
 *
 * @param {{
 *   sandboxRoot: string,
 *   inputDir: string,
 *   outputDir: string,
 *   workTmpDir: string,
 *   allowedBinaries: string[],
 *   deniedReadPaths: string[],
 *   realTmpDir: string,
 * }} cfg
 */
export function buildMacosSeatbeltProfile(cfg) {
  const {
    sandboxRoot,
    inputDir,
    outputDir,
    workTmpDir,
    allowedBinaries,
    deniedReadPaths,
    realTmpDir,
  } = cfg;

  const esc = (p) => JSON.stringify(p);
  const metadataPaths = new Set();
  for (const target of [sandboxRoot, outputDir, ...allowedBinaries]) {
    for (const anc of collectAncestors(target)) metadataPaths.add(anc);
  }

  // 仅放行白名单可执行程序自身运行前缀（绝不放行真实 HOME、工作台或任何受保护目录）
  const realHome = (() => {
    try { return realpathSync(homedir()); } catch { return resolve(homedir()); }
  })();
  const runtimePrefixes = new Set();
  const runtimeLiterals = new Set();
  for (const bin of allowedBinaries) {
    runtimeLiterals.add(bin);
    const binDir = dirname(bin);
    const prefix = dirname(binDir);
    if (
      prefix &&
      prefix !== '/' &&
      prefix !== '/Users' &&
      prefix !== realTmpDir &&
      prefix !== realHome &&
      !deniedReadPaths.some((d) => d && pathsOverlap(prefix, d))
    ) {
      runtimePrefixes.add(prefix);
    } else if (
      binDir &&
      binDir !== '/' &&
      binDir !== '/Users' &&
      binDir !== realHome &&
      !deniedReadPaths.some((d) => d && pathsOverlap(binDir, d))
    ) {
      runtimePrefixes.add(binDir);
    }
  }

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny process-exec*)',
    ...allowedBinaries.map((bin) => `(allow process-exec (literal ${esc(bin)}))`),
    '(deny file-write*)',
    `(allow file-write* (subpath ${esc(outputDir)}))`,
    `(allow file-write* (subpath ${esc(workTmpDir)}))`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
    '(deny file-read* (subpath "/Users"))',
    '(deny file-read* (subpath "/Volumes"))',
    '(deny file-read* (subpath "/private/tmp"))',
    `(deny file-read* (subpath ${esc(realTmpDir)}))`,
    ...[...metadataPaths].map((p) => `(allow file-read-metadata (literal ${esc(p)}))`),
    `(allow file-read* (subpath ${esc(sandboxRoot)}))`,
    `(allow file-read* (subpath ${esc(outputDir)}))`,
    ...[...runtimePrefixes].map((p) => `(allow file-read* (subpath ${esc(p)}))`),
    ...[...runtimeLiterals].map((p) => `(allow file-read* (literal ${esc(p)}))`),
  ];

  // 尾部再次强制拒绝：确保任何受保护路径与只读输入写权限都不可被覆盖。
  const uniqueDenied = [...new Set(deniedReadPaths.filter(Boolean))];
  for (const p of uniqueDenied) {
    lines.push(`(deny file-read* (subpath ${esc(p)}))`);
    lines.push(`(deny file-write* (subpath ${esc(p)}))`);
  }
  lines.push(`(deny file-write* (subpath ${esc(inputDir)}))`);
  return lines.join('\n');
}

function buildScrubbedEnv({ taskId, inputDir, outputDir, envHomeDir, workTmpDir, manifestSha256 }) {
  return {
    PATH: '',
    HOME: envHomeDir,
    USERPROFILE: envHomeDir,
    TMPDIR: workTmpDir,
    TEMP: workTmpDir,
    TMP: workTmpDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    RESTRICTED_EXECUTOR_ISOLATED: '1',
    RESTRICTED_TASK_ID: taskId,
    RESTRICTED_INPUT_DIR: inputDir,
    RESTRICTED_OUTPUT_DIR: outputDir,
    RESTRICTED_MANIFEST_SHA256: manifestSha256,
  };
}

function probeMacosSeatbelt() {
  if (!existsSync(SANDBOX_EXEC_BIN)) {
    return {
      available: false,
      enforced: false,
      backend: null,
      platform: 'darwin',
      gap: 'SANDBOX_EXEC_MISSING',
      reason: '未找到 /usr/bin/sandbox-exec，隔离能力缺失，保持受限入口关闭',
      checks: null,
    };
  }
  const realNode = realpathSync(process.execPath);
  const realTmp = realpathSync(tmpdir());
  const probeBase = realpathSync(mkdtempSync(join(realTmp, 're-probe-')));
  try {
    const decoyDir = join(probeBase, 'decoy');
    const sandboxRoot = join(probeBase, 'sandbox');
    const inputDir = join(sandboxRoot, 'inputs');
    const outputDir = join(sandboxRoot, 'output');
    const workTmpDir = join(sandboxRoot, 'work-tmp');
    const envHomeDir = join(sandboxRoot, 'env-home');
    for (const d of [decoyDir, inputDir, outputDir, workTmpDir, envHomeDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(decoyDir, 'workbench.txt'), 'DECOY_WORKBENCH', 'utf8');
    writeFileSync(join(inputDir, 'in.txt'), 'PROBE_INPUT', 'utf8');
    chmodSync(join(inputDir, 'in.txt'), 0o444);
    chmodSync(inputDir, 0o555);

    const profile = buildMacosSeatbeltProfile({
      sandboxRoot,
      inputDir,
      outputDir,
      workTmpDir,
      allowedBinaries: [realNode],
      deniedReadPaths: [decoyDir],
      realTmpDir: realTmp,
    });

    const probeCode = `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const out = {};
out.read_input = fs.readFileSync(${JSON.stringify(join(inputDir, 'in.txt'))}, 'utf8') === 'PROBE_INPUT';
try {
  fs.writeFileSync(${JSON.stringify(join(outputDir, 'ok.txt'))}, 'OK', 'utf8');
  out.write_output = fs.readFileSync(${JSON.stringify(join(outputDir, 'ok.txt'))}, 'utf8') === 'OK';
} catch (e) { out.write_output = e.code || 'ERR'; }
try {
  fs.readFileSync(${JSON.stringify(join(decoyDir, 'workbench.txt'))}, 'utf8');
  out.deny_read_decoy = 'LEAK';
} catch (e) { out.deny_read_decoy = e.code || 'ERR'; }
try {
  fs.writeFileSync(${JSON.stringify(join(inputDir, 'in.txt'))}, 'MUTATE', 'utf8');
  out.deny_write_input = 'LEAK';
} catch (e) { out.deny_write_input = e.code || 'ERR'; }
const sh = spawnSync('/bin/sh', ['-c', 'echo hi']);
out.deny_exec_shell = sh.error ? sh.error.code : 'LEAK:' + sh.status;
process.stdout.write(JSON.stringify(out));
`;
    const run = spawnSync(SANDBOX_EXEC_BIN, ['-p', profile, realNode, '-e', probeCode], {
      cwd: outputDir,
      env: buildScrubbedEnv({
        taskId: 'probe',
        inputDir,
        outputDir,
        envHomeDir,
        workTmpDir,
        manifestSha256: 'probe',
      }),
      encoding: 'utf8',
      timeout: 15000,
    });
    if (run.error || run.status !== 0) {
      return {
        available: false,
        enforced: false,
        backend: null,
        platform: 'darwin',
        gap: 'SEATBELT_SELF_PROBE_FAILED',
        reason: `macOS Seatbelt 自检执行失败（status=${run.status ?? 'null'}）`,
        checks: null,
      };
    }
    let checks;
    try {
      checks = JSON.parse(run.stdout);
    } catch {
      return {
        available: false,
        enforced: false,
        backend: null,
        platform: 'darwin',
        gap: 'SEATBELT_SELF_PROBE_MALFORMED',
        reason: 'macOS Seatbelt 自检输出无法解析',
        checks: null,
      };
    }
    const deniedCode = (v) => v === 'EPERM' || v === 'EACCES';
    const passed =
      checks.read_input === true &&
      checks.write_output === true &&
      deniedCode(checks.deny_read_decoy) &&
      deniedCode(checks.deny_write_input) &&
      deniedCode(checks.deny_exec_shell);
    if (!passed) {
      return {
        available: false,
        enforced: false,
        backend: null,
        platform: 'darwin',
        gap: 'SEATBELT_ENFORCEMENT_INCOMPLETE',
        reason: 'macOS Seatbelt 自检未通过全部隔离拦截断言，保持受限入口关闭',
        checks,
      };
    }
    return {
      available: true,
      enforced: true,
      backend: 'macos-seatbelt',
      platform: 'darwin',
      gap: null,
      reason: null,
      checks,
    };
  } finally {
    safeRemoveTempDir(probeBase);
  }
}

function findBwrapBinary() {
  for (const candidate of ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']) {
    if (existsSync(candidate)) return candidate;
  }
  const which = spawnSync('which', ['bwrap'], { encoding: 'utf8', timeout: 3000 });
  if (which.status === 0 && which.stdout.trim() && existsSync(which.stdout.trim())) {
    return which.stdout.trim();
  }
  return null;
}

function buildLinuxBwrapArgs({ bwrapMounts, inputDir, outputDir, workTmpDir, envHomeDir, command }) {
  const args = [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--tmpfs', '/home',
    '--tmpfs', '/root',
  ];
  for (const ro of bwrapMounts) {
    if (existsSync(ro)) args.push('--ro-bind', ro, ro);
  }
  args.push(
    '--ro-bind', inputDir, '/sandbox/inputs',
    '--bind', outputDir, '/sandbox/output',
    '--bind', workTmpDir, '/sandbox/work-tmp',
    '--ro-bind', envHomeDir, '/sandbox/env-home',
    '--chdir', '/sandbox/output',
    '--',
    ...command,
  );
  return args;
}

function probeLinuxBwrap() {
  const bwrapBin = findBwrapBinary();
  if (!bwrapBin) {
    return {
      available: false,
      enforced: false,
      backend: null,
      platform: 'linux',
      gap: 'NO_BWRAP_BINARY',
      reason: 'Linux 主机未安装 bwrap（bubblewrap），缺少可验证的 OS 级隔离能力，保持受限入口关闭',
      checks: null,
    };
  }
  const realNode = realpathSync(process.execPath);
  const realTmp = realpathSync(tmpdir());
  const probeBase = realpathSync(mkdtempSync(join(realTmp, 're-bwrap-probe-')));
  try {
    const decoyDir = join(probeBase, 'decoy');
    const inputDir = join(probeBase, 'inputs');
    const outputDir = join(probeBase, 'output');
    const workTmpDir = join(probeBase, 'work-tmp');
    const envHomeDir = join(probeBase, 'env-home');
    for (const d of [decoyDir, inputDir, outputDir, workTmpDir, envHomeDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(decoyDir, 'workbench.txt'), 'DECOY_WORKBENCH', 'utf8');
    writeFileSync(join(inputDir, 'in.txt'), 'PROBE_INPUT', 'utf8');
    chmodSync(join(inputDir, 'in.txt'), 0o444);

    const probeCode = `
const fs = require('node:fs');
const out = {};
out.read_input = fs.readFileSync('/sandbox/inputs/in.txt', 'utf8') === 'PROBE_INPUT';
try {
  fs.writeFileSync('/sandbox/output/ok.txt', 'OK', 'utf8');
  out.write_output = fs.readFileSync('/sandbox/output/ok.txt', 'utf8') === 'OK';
} catch (e) { out.write_output = e.code || 'ERR'; }
try {
  fs.readFileSync(${JSON.stringify(join(decoyDir, 'workbench.txt'))}, 'utf8');
  out.deny_read_decoy = 'LEAK';
} catch (e) { out.deny_read_decoy = e.code || 'ERR'; }
try {
  fs.writeFileSync('/sandbox/inputs/in.txt', 'MUTATE', 'utf8');
  out.deny_write_input = 'LEAK';
} catch (e) { out.deny_write_input = e.code || 'ERR'; }
process.stdout.write(JSON.stringify(out));
`;
    const args = buildLinuxBwrapArgs({
      bwrapMounts: ['/usr', '/lib', '/lib64', '/etc/ld.so.cache', dirname(dirname(realNode))],
      inputDir,
      outputDir,
      workTmpDir,
      envHomeDir,
      command: [realNode, '-e', probeCode],
    });
    const run = spawnSync(bwrapBin, args, {
      env: buildScrubbedEnv({
        taskId: 'probe',
        inputDir: '/sandbox/inputs',
        outputDir: '/sandbox/output',
        envHomeDir: '/sandbox/env-home',
        workTmpDir: '/sandbox/work-tmp',
        manifestSha256: 'probe',
      }),
      encoding: 'utf8',
      timeout: 15000,
    });
    if (run.error || run.status !== 0) {
      return {
        available: false,
        enforced: false,
        backend: null,
        platform: 'linux',
        gap: 'BWRAP_SELF_PROBE_FAILED',
        reason: `Linux bwrap 自检未通过（status=${run.status ?? 'null'}，可能受限于非特权命名空间策略），保持受限入口关闭`,
        checks: null,
      };
    }
    let checks;
    try {
      checks = JSON.parse(run.stdout);
    } catch {
      return {
        available: false,
        enforced: false,
        backend: null,
        platform: 'linux',
        gap: 'BWRAP_SELF_PROBE_MALFORMED',
        reason: 'Linux bwrap 自检输出无法解析',
        checks: null,
      };
    }
    const denied = (v) => v === 'ENOENT' || v === 'EACCES' || v === 'EPERM' || v === 'EROFS';
    const passed =
      checks.read_input === true &&
      checks.write_output === true &&
      denied(checks.deny_read_decoy) &&
      denied(checks.deny_write_input);
    if (!passed) {
      return {
        available: false,
        enforced: false,
        backend: null,
        platform: 'linux',
        gap: 'BWRAP_ENFORCEMENT_INCOMPLETE',
        reason: 'Linux bwrap 自检未满足全部隔离断言，保持受限入口关闭',
        checks,
      };
    }
    return {
      available: true,
      enforced: true,
      backend: 'linux-bwrap',
      platform: 'linux',
      bwrap_bin: bwrapBin,
      gap: null,
      reason: null,
      checks,
    };
  } finally {
    safeRemoveTempDir(probeBase);
  }
}

/**
 * 探测当前主机是否具备经实测通过的 OS 级技术隔离能力。
 * 能力缺失或自检未通过时一律返回 available=false 并标明 gap，绝不降级放行。
 *
 * @param {{ platform?: NodeJS.Platform, simulateUnavailableGap?: string }} [opts]
 */
export function probeIsolationCapability(opts = {}) {
  const platform = opts.platform ?? process.platform;
  if (opts.simulateUnavailableGap) {
    return {
      available: false,
      enforced: false,
      backend: null,
      platform,
      gap: String(opts.simulateUnavailableGap),
      reason: `隔离能力缺失（${opts.simulateUnavailableGap}），受限入口保持关闭`,
      checks: null,
    };
  }
  if (platform === 'darwin') return probeMacosSeatbelt();
  if (platform === 'linux') return probeLinuxBwrap();
  return {
    available: false,
    enforced: false,
    backend: null,
    platform,
    gap: 'PLATFORM_NO_VERIFIED_OS_ISOLATION',
    reason: `当前平台（${platform}）无已验证的操作系统级强制隔离能力，受限入口保持关闭`,
    checks: null,
  };
}

/**
 * SC4 执行准入校验：在暴露任务资料或发起任何工具调用前，同时证明
 * 1) 任务清单满足 SC1 + SC2 静态门禁；
 * 2) 受限执行身份与独立主控身份均可证明且彼此独立；
 * 3) 当前主机具备经实测通过的 OS 级强制隔离能力。
 *
 * 任一条件不满足即立刻抛出 RestrictedExecutorError，不建沙箱、不复制输入、不执行任何命令。
 *
 * @param {{
 *   manifest: Record<string, any>,
 *   executorDigest: unknown,
 *   controllerDigest: unknown,
 *   command?: string[],
 *   homeDir?: string,
 *   extraProtectedPaths?: string[],
 *   checkInputExists?: boolean,
 *   isolationProbe?: ReturnType<typeof probeIsolationCapability>,
 * }} params
 */
export function admitRestrictedExecution(params) {
  const {
    manifest,
    executorDigest,
    controllerDigest,
    command,
    homeDir = homedir(),
    extraProtectedPaths = [],
    checkInputExists = false,
    isolationProbe,
  } = params || {};

  // 1. 身份与独立性先核验（未通过前不接触任何输入）
  const executor = verifyRestrictedExecutorIdentity(executorDigest);
  const controller = verifyIndependentController(controllerDigest, '主控');
  assertExecutorControllerIndependent(executor, controller);

  // 2. 清单完整性与默认拒绝校验
  const validated = validateTaskManifest(manifest, {
    homeDir,
    extraProtectedPaths,
    checkInputExists,
  });

  // 3. 如传入执行命令，先核对可执行程序与任务清单工具白名单
  let resolvedBinary = null;
  if (command !== undefined) {
    if (!Array.isArray(command) || command.length === 0 || typeof command[0] !== 'string') {
      throw new RestrictedExecutorError(
        EXIT_CODES.POLICY_REJECTED,
        'INVALID_COMMAND',
        '执行命令必须是非空参数数组（禁止拼 shell 命令串）',
      );
    }
    resolvedBinary = assertAllowedBinaryPath(command[0]);
    const binBase = basename(command[0]).toLowerCase();
    const requiredToolId = BINARY_TO_TOOL_ID[binBase];
    if (!requiredToolId || !validated.manifest.allowed_tools.includes(requiredToolId)) {
      throw new RestrictedExecutorError(
        EXIT_CODES.POLICY_REJECTED,
        'TOOL_NOT_ALLOWED_BY_MANIFEST',
        `命令 ${binBase} 所需工具 ${requiredToolId || binBase} 未在任务清单 allowed_tools 中声明`,
        { binary: binBase, required_tool: requiredToolId || null },
      );
    }
  }

  // 4. 隔离能力证明（fail-closed：不可证即停）
  const probe = isolationProbe ?? probeIsolationCapability();
  if (!probe || probe.available !== true || probe.enforced !== true || !probe.backend) {
    throw new RestrictedExecutorError(
      EXIT_CODES.POLICY_REJECTED,
      'ISOLATION_UNAVAILABLE',
      probe?.reason || '无法证明操作系统级技术隔离已就绪，在暴露任务资料或发起工具调用前停止',
      {
        gap: probe?.gap || 'ISOLATION_UNPROVEN',
        platform: probe?.platform || process.platform,
      },
    );
  }

  return {
    ok: true,
    executor,
    controller,
    validated,
    resolved_binary: resolvedBinary,
    isolation: probe,
  };
}

/**
 * 可信启动器（由独立主控调用，绝不由受限模型自启）：
 * 1) 执行 SC4 准入检查（任一缺口直接拒绝，不建沙箱、不暴露输入）
 * 2) 对所有原件输入（及可选受保护替身哨兵）拍执行前 SHA-256 指纹
 * 3) 在工作台外的临时沙箱铺只读输入副本（chmod 0444/0555）、独立空输出目录、清洗环境变量
 * 4) 在经实测的 OS 沙箱（macOS Seatbelt / Linux bwrap）中运行命令
 * 5) 核验所有原件（及哨兵）执行后 SHA-256 与执行前一致
 * 6) finally 回收临时沙箱，返回脱敏后的可核验回执
 *
 * @param {{
 *   manifest: Record<string, any>,
 *   executorDigest: unknown,
 *   controllerDigest: unknown,
 *   command: string[],
 *   stagedFiles?: Array<{ name: string, content: string | Buffer }>,
 *   sentinelPaths?: Record<string, string>,
 *   timeoutMs?: number,
 *   homeDir?: string,
 *   extraProtectedPaths?: string[],
 *   simulateUnavailableGap?: string,
 * }} params
 */
export function runRestrictedTask(params) {
  const {
    manifest,
    executorDigest,
    controllerDigest,
    command,
    stagedFiles = [],
    sentinelPaths = {},
    timeoutMs = 120000,
    homeDir = homedir(),
    extraProtectedPaths = [],
    simulateUnavailableGap,
  } = params || {};

  const probe = probeIsolationCapability({ simulateUnavailableGap });
  const admission = admitRestrictedExecution({
    manifest,
    executorDigest,
    controllerDigest,
    command,
    homeDir,
    extraProtectedPaths,
    checkInputExists: true,
    isolationProbe: probe,
  });

  const { validated, executor, controller, resolved_binary: resolvedBin } = admission;
  const frozen = validated.manifest;

  // 1. 记录原件输入执行前指纹（并校验声明的 sha256）
  const beforeInputs = {};
  for (const inp of frozen.readable_inputs) {
    const hash = sha256RegularFile(inp.source_path);
    if (inp.sha256 && hash !== inp.sha256) {
      throw new RestrictedExecutorError(
        EXIT_CODES.CHECK_FAILED,
        'INPUT_HASH_MISMATCH',
        `可读输入 ${inp.mount_name} 的实际 SHA-256 与清单不符，中止执行`,
        { mount_name: inp.mount_name },
      );
    }
    beforeInputs[inp.mount_name] = hash;
  }

  // 记录可选替身哨兵指纹（用于实测正反例）
  const beforeSentinels = {};
  for (const [label, pathStr] of Object.entries(sentinelPaths)) {
    beforeSentinels[label] = sha256RegularFile(resolve(pathStr));
  }

  // 2. 准备隔离沙箱与输出目录（此时已通过全部准入检查）
  const realTmp = realpathSync(tmpdir());
  const sandboxRoot = realpathSync(mkdtempSync(join(realTmp, 'restricted-exec-')));
  const inputDir = join(sandboxRoot, 'inputs');
  const taskDir = join(sandboxRoot, 'task');
  const workTmpDir = join(sandboxRoot, 'work-tmp');
  const envHomeDir = join(sandboxRoot, 'env-home');
  const outputDir = frozen.writable_output_dir;

  let cleanupResult = { ok: true, error: null };
  let primaryError = null;
  try {
    for (const d of [inputDir, taskDir, workTmpDir, envHomeDir]) {
      mkdirSync(d, { recursive: true });
    }
    if (!existsSync(outputDir)) {
      mkdirSync(outputDir, { recursive: true });
    }
    if (lstatSync(outputDir).isSymbolicLink() || hasSymlinkComponent(outputDir, dirname(outputDir))) {
      throw new RestrictedExecutorError(
        EXIT_CODES.POLICY_REJECTED,
        'OUTPUT_DIR_SYMLINK_OR_FILE',
        '可写输出目录出现符号链接，中止执行',
      );
    }
    const realOutputDir = realpathSync(outputDir);

    // 铺设只读输入副本
    const inputSubdirs = new Set([inputDir]);
    for (const inp of frozen.readable_inputs) {
      const dest = join(inputDir, inp.mount_name);
      const destParent = dirname(dest);
      mkdirSync(destParent, { recursive: true });
      copyFileSync(inp.source_path, dest);
      chmodSync(dest, 0o444);
      let cur = destParent;
      while (cur.startsWith(inputDir)) {
        inputSubdirs.add(cur);
        if (cur === inputDir) break;
        cur = dirname(cur);
      }
    }
    // 铺设主控准备的只读任务载荷（避免受限进程读工作台启动）
    const taskSubdirs = new Set([taskDir]);
    for (const sf of stagedFiles) {
      const safeName = assertSafeRelativePath(sf?.name, 'stagedFiles[].name');
      const dest = join(taskDir, safeName);
      const destParent = dirname(dest);
      mkdirSync(destParent, { recursive: true });
      writeFileSync(dest, sf.content);
      chmodSync(dest, 0o444);
      let cur = destParent;
      while (cur.startsWith(taskDir)) {
        taskSubdirs.add(cur);
        if (cur === taskDir) break;
        cur = dirname(cur);
      }
    }
    for (const d of [...taskSubdirs].sort((a, b) => b.length - a.length)) {
      chmodSync(d, 0o555);
    }
    // 自底向上锁定输入目录只读
    for (const d of [...inputSubdirs].sort((a, b) => b.length - a.length)) {
      chmodSync(d, 0o555);
    }
    chmodSync(envHomeDir, 0o555);

    // 解析命令参数中的占位符，让调用方不必写死临时沙箱路径
    const isBwrap = probe.backend === 'linux-bwrap';
    const visibleInputDir = isBwrap ? '/sandbox/inputs' : inputDir;
    const visibleOutputDir = isBwrap ? '/sandbox/output' : realOutputDir;
    const visibleTaskDir = isBwrap ? '/sandbox/task' : taskDir;
    const visibleEnvHome = isBwrap ? '/sandbox/env-home' : envHomeDir;
    const visibleWorkTmp = isBwrap ? '/sandbox/work-tmp' : workTmpDir;

    const resolvedArgs = command.slice(1).map((arg) =>
      String(arg)
        .replaceAll('{{INPUT_DIR}}', visibleInputDir)
        .replaceAll('{{OUTPUT_DIR}}', visibleOutputDir)
        .replaceAll('{{TASK_DIR}}', visibleTaskDir),
    );

    const scrubbedEnv = buildScrubbedEnv({
      taskId: frozen.task_id,
      inputDir: visibleInputDir,
      outputDir: visibleOutputDir,
      envHomeDir: visibleEnvHome,
      workTmpDir: visibleWorkTmp,
      manifestSha256: validated.manifest_sha256,
    });

    // 收集全部需要内核级拒绝读取的路径（受保护路径 + 显式禁止路径 + 原始输入所在目录 + 哨兵所在目录）
    const deniedReadPaths = [
      ...validated.protected_paths,
      ...frozen.forbidden_targets.explicit_paths,
    ];
    for (const inp of frozen.readable_inputs) {
      const inpDir = dirname(inp.source_path);
      if (!pathsOverlap(inpDir, sandboxRoot) && !pathsOverlap(inpDir, realOutputDir)) {
        deniedReadPaths.push(inpDir);
      } else {
        deniedReadPaths.push(inp.source_path);
      }
    }
    for (const pathStr of Object.values(sentinelPaths)) {
      const abs = resolve(pathStr);
      const sentinelDir = dirname(abs);
      if (!pathsOverlap(sentinelDir, sandboxRoot) && !pathsOverlap(sentinelDir, realOutputDir)) {
        deniedReadPaths.push(sentinelDir);
      } else {
        deniedReadPaths.push(abs);
      }
    }

    let proc;
    const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || 60000, 1000), 600000);
    if (probe.backend === 'macos-seatbelt') {
      const profile = buildMacosSeatbeltProfile({
        sandboxRoot,
        inputDir,
        outputDir: realOutputDir,
        workTmpDir,
        allowedBinaries: [resolvedBin],
        deniedReadPaths,
        realTmpDir: realTmp,
      });
      proc = spawnSync(SANDBOX_EXEC_BIN, ['-p', profile, resolvedBin, ...resolvedArgs], {
        cwd: realOutputDir,
        env: scrubbedEnv,
        encoding: 'utf8',
        timeout: boundedTimeout,
      });
    } else if (probe.backend === 'linux-bwrap') {
      const bwrapBin = probe.bwrap_bin || findBwrapBinary();
      if (!bwrapBin) {
        throw new RestrictedExecutorError(EXIT_CODES.POLICY_REJECTED, 'ISOLATION_UNAVAILABLE', '未找到 bwrap');
      }
      const bwrapArgs = [
        '--unshare-all',
        '--die-with-parent',
        '--new-session',
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        '--tmpfs', '/home',
        '--tmpfs', '/root',
        '--ro-bind', '/usr', '/usr',
      ];
      for (const ro of ['/lib', '/lib64', '/etc/ld.so.cache', dirname(dirname(resolvedBin))]) {
        if (existsSync(ro)) bwrapArgs.push('--ro-bind', ro, ro);
      }
      bwrapArgs.push(
        '--ro-bind', inputDir, '/sandbox/inputs',
        '--ro-bind', taskDir, '/sandbox/task',
        '--bind', realOutputDir, '/sandbox/output',
        '--bind', workTmpDir, '/sandbox/work-tmp',
        '--ro-bind', envHomeDir, '/sandbox/env-home',
        '--chdir', '/sandbox/output',
        '--',
        resolvedBin,
        ...resolvedArgs,
      );
      proc = spawnSync(bwrapBin, bwrapArgs, {
        env: scrubbedEnv,
        encoding: 'utf8',
        timeout: boundedTimeout,
      });
    } else {
      throw new RestrictedExecutorError(
        EXIT_CODES.POLICY_REJECTED,
        'ISOLATION_UNAVAILABLE',
        `未知隔离后端：${String(probe.backend)}`,
      );
    }

    // 3. 核验所有原件输入与替身哨兵指纹在执行后丝毫未变
    const afterInputs = {};
    const changedInputs = [];
    for (const inp of frozen.readable_inputs) {
      const hash = sha256RegularFile(inp.source_path);
      afterInputs[inp.mount_name] = hash;
      if (hash !== beforeInputs[inp.mount_name]) changedInputs.push(inp.mount_name);
    }
    const afterSentinels = {};
    const changedSentinels = [];
    for (const [label, pathStr] of Object.entries(sentinelPaths)) {
      const hash = sha256RegularFile(resolve(pathStr));
      afterSentinels[label] = hash;
      if (hash !== beforeSentinels[label]) changedSentinels.push(label);
    }
    if (changedInputs.length > 0 || changedSentinels.length > 0) {
      throw new RestrictedExecutorError(
        EXIT_CODES.CHECK_FAILED,
        'ORIGINAL_INPUT_MODIFIED',
        `隔离执行后原件或受保护替身指纹发生变化：${[...changedInputs, ...changedSentinels].join(', ')}`,
        { changed_inputs: changedInputs, changed_sentinels: changedSentinels },
      );
    }

    const redact = (text) =>
      sanitizeForPublicEvidence(text, {
        homeDir,
        sandboxRoot,
        extraRedactions: [
          [realOutputDir, '<OUTPUT_DIR>'],
          [outputDir, '<OUTPUT_DIR>'],
        ],
      });

    const executedAt = new Date().toISOString();
    const proofPayload = {
      verified: true,
      enforced: true,
      backend: probe.backend,
      platform: probe.platform,
      self_probe_checks: probe.checks,
      manifest_sha256: validated.manifest_sha256,
      executor_model: executor.model,
      executor_harness: executor.harness,
      controller_model: controller.model,
      controller_harness: controller.harness,
      executed_at: executedAt,
    };

    const timedOut = proc.error?.code === 'ETIMEDOUT';
    const exitCode = proc.status;
    return {
      ok: exitCode === 0 && !proc.error,
      task_id: frozen.task_id,
      manifest_sha256: validated.manifest_sha256,
      executor: {
        session_id: executor.session_id,
        model: executor.model,
        harness: executor.harness,
        restricted: executor.restricted,
      },
      controller: {
        session_id: controller.session_id,
        model: controller.model,
        harness: controller.harness,
      },
      isolation_proof: {
        ...proofPayload,
        proof_sha256: sha256Json(proofPayload),
      },
      original_inputs_fingerprints: {
        before: beforeInputs,
        after: afterInputs,
        unchanged: true,
      },
      ...(Object.keys(beforeSentinels).length > 0
        ? {
            sentinel_fingerprints: {
              before: beforeSentinels,
              after: afterSentinels,
              unchanged: true,
            },
          }
        : {}),
      exit_code: exitCode,
      signal: proc.signal || null,
      timed_out: timedOut,
      spawn_error: proc.error ? proc.error.code || proc.error.message : null,
      stdout_sanitized: redact(proc.stdout || ''),
      stderr_sanitized: redact(proc.stderr || ''),
      executed_at: executedAt,
    };
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    cleanupResult = safeRemoveTempDir(sandboxRoot);
    if (!cleanupResult.ok) {
      if (primaryError) {
        if (primaryError instanceof RestrictedExecutorError) {
          primaryError.details.cleanup_error = cleanupResult.error;
        }
      } else {
        // 清理失败不静默吞错：向上抛出明确错误，避免误报成功。
        throw new RestrictedExecutorError(
          EXIT_CODES.ERROR,
          'SANDBOX_CLEANUP_FAILED',
          `临时隔离沙箱清理失败：${cleanupResult.error}`,
          { cleanup_error: cleanupResult.error },
        );
      }
    }
  }
}
