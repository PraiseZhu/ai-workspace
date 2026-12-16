// 跨平台安全命令解析与调用（Windows 按 PATH + PATHEXT 定位 .exe/.cmd/.bat，禁止 shell: true 参数拼接，防 CWD 劫持）。
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, join, win32 as win32Path } from 'node:path';

function readEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (key in env && env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

// 严格绝对路径判定：拒绝空串、`.`、`..`、相对路径、`C:rel` 与无盘符根路径 `\foo`；
// 在非 Windows 宿主上通过 platform:'win32' 跑单测时允许 POSIX `/...` 临时目录。
const WIN_ABS_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+[\\/][^\\]+)/;
function isAbsoluteSearchPath(value) {
  if (typeof value !== 'string' || !value) return false;
  if (WIN_ABS_RE.test(value)) return true;
  if (process.platform !== 'win32' && value.startsWith('/')) return true;
  return false;
}

function makeEnoentResult(bin, message = `spawnSync ${bin} ENOENT`) {
  const error = Object.assign(new Error(message), {
    code: 'ENOENT',
    errno: -2,
    syscall: `spawnSync ${bin}`,
    path: bin,
  });
  return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: null, signal: null, error };
}

/**
 * Windows 上按 PATH（仅绝对路径目录项）与 PATHEXT 定位实际可执行文件（支持 .exe / .com / .cmd / .bat）。
 * 裸命令找不到时返回 null（绝不原样回落裸名，避免 Windows 在 cwd 中劫持执行仓库内同名文件）。
 * 非 Windows 原样返回 bin。
 */
export function resolveCommand(bin, env = process.env, platform = process.platform) {
  if (platform !== 'win32') return bin;
  if (typeof bin !== 'string' || !bin) return null;
  const rawPathext = String(readEnvCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD');
  const exts = [...new Set(rawPathext.split(';').map((e) => e.trim().toLowerCase()).filter((e) => e.startsWith('.')))];
  if (exts.length === 0) exts.push('.com', '.exe', '.bat', '.cmd');
  const lower = bin.toLowerCase();
  const hasKnownExt = exts.some((ext) => lower.endsWith(ext));

  if (bin.includes('/') || bin.includes('\\') || bin.includes(':')) {
    if (hasKnownExt && isRegularFile(bin)) return bin;
    if (!hasKnownExt) {
      for (const ext of exts) {
        const candidate = `${bin}${ext}`;
        if (isRegularFile(candidate)) return candidate;
      }
      if (isRegularFile(bin)) return bin;
    }
    return bin;
  }

  const rawPath = String(readEnvCaseInsensitive(env, 'PATH') || '');
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const joinFn = process.platform === 'win32' ? win32Path.join : join;
  for (const rawDir of rawPath.split(pathSep)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!isAbsoluteSearchPath(dir)) continue;
    const candidates = hasKnownExt ? [bin] : exts.map((ext) => `${bin}${ext}`);
    for (const name of candidates) {
      const candidate = joinFn(dir, name);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 解析 Windows cmd.exe 的绝对路径：
 * 优先取绝对路径 ComSpec；ComSpec 缺失时回退 `${SystemRoot}\\System32\\cmd.exe`；
 * 任一非绝对路径或文件不存在均返回 null（fail-closed，绝不回落裸 `cmd.exe`）。
 */
export function resolveWindowsComSpec(env = process.env, { checkFile = process.platform === 'win32', existsFn = isRegularFile } = {}) {
  const rawComspec = String(readEnvCaseInsensitive(env, 'ComSpec') ?? '').trim().replace(/^"+|"+$/g, '');
  if (rawComspec) {
    if (!isAbsoluteSearchPath(rawComspec)) return null;
    if (checkFile && !existsFn(rawComspec)) return null;
    return rawComspec;
  }
  const rawSysRoot = String(readEnvCaseInsensitive(env, 'SystemRoot') ?? '').trim().replace(/^"+|"+$/g, '');
  if (!rawSysRoot || !isAbsoluteSearchPath(rawSysRoot)) return null;
  const fallback = win32Path.join(rawSysRoot, 'System32', 'cmd.exe');
  if (checkFile && !existsFn(fallback)) return null;
  return fallback;
}

function quoteSegment(segment) {
  // MSVC CommandLineToArgvW 规则：闭合引号前的连续反斜杠需成对转义。
  return `"${segment.replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * 将单个参数转义为 cmd.exe /d /v:off /s /c 安全字面量（不依赖 shell: true）：
 * - 拒绝 \0 / \r / \n / "，彻底阻断换行分段与引号逃逸；
 * - 其余字符（含 & | < > ( ) ^ ! 空格）全部放入引号内保持字面（配合 /v:off 关闭延迟展开）；
 * - % 在引号外用 ^% 转义，阻断 %VAR% 环境变量展开，同时经 CommandLineToArgvW 还原为原字符。
 */
export function quoteWindowsCmdArg(value) {
  const text = String(value);
  if (/[\0\r\n"]/.test(text)) {
    const err = new Error('unsafe-windows-cmd-arg');
    err.code = 'UNSAFE_CMD_ARG';
    throw err;
  }
  if (!text.includes('%')) return quoteSegment(text);
  const parts = text.split('%');
  return parts.map((part) => (part.length > 0 ? quoteSegment(part) : '')).join('^%');
}

/**
 * 跨平台安全 spawnSync：
 * - POSIX 或 Windows 已解析 .exe/.com：直接 spawnSync(..., { shell: false })；
 * - Windows 裸命令未在绝对 PATH 中找到：直接返回 ENOENT，不触发 cwd 搜索；
 * - Windows .cmd/.bat：先校验参数无注入字符并解析绝对路径 ComSpec，再用 cmd.exe /d /v:off /s /c + windowsVerbatimArguments 安全调用。
 */
export function spawnCommandSync(bin, args = [], options = {}, { platform = process.platform, spawnFn = spawnSync, existsFn } = {}) {
  const env = options.env ?? process.env;
  const resolved = resolveCommand(bin, env, platform);
  if (platform === 'win32' && !resolved) {
    return makeEnoentResult(bin);
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(resolved)) {
    let cmdLine;
    try {
      const tokens = [quoteWindowsCmdArg(resolved), ...args.map((a) => quoteWindowsCmdArg(a))];
      cmdLine = `"${tokens.join(' ')}"`;
    } catch (error) {
      return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: null, signal: null, error };
    }
    const comspec = resolveWindowsComSpec(env, {
      checkFile: process.platform === 'win32' || typeof existsFn === 'function',
      existsFn: existsFn ?? isRegularFile,
    });
    if (!comspec) {
      return makeEnoentResult('cmd.exe', 'comspec-unavailable');
    }
    return spawnFn(comspec, ['/d', '/v:off', '/s', '/c', cmdLine], {
      ...options,
      env,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  return spawnFn(resolved, args, { ...options, env, shell: false });
}
