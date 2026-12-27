import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { existsSync, lstatSync, readFileSync, readdirSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  CHECK_FAILED: 2,
  RULE_REJECTED: 3,
});

export const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export class VsError extends Error {
  constructor(exitCode, ruleCode, message, details = {}) {
    super(message);
    this.name = 'VsError';
    this.exitCode = exitCode;
    this.ruleCode = ruleCode;
    this.details = details;
  }
}

export function resolveHome(env = process.env) {
  return env.HOME || env.USERPROFILE || homedir();
}

export function expandHome(rawPath, env = process.env) {
  const value = String(rawPath ?? '').trim();
  if (!value) return value;
  const home = resolveHome(env);
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(home, value.slice(2));
  }
  return value;
}

export function localValuesPath(env = process.env) {
  if (env.AI_WORKSPACE_LOCAL_VALUES && env.AI_WORKSPACE_LOCAL_VALUES.trim()) {
    return resolve(expandHome(env.AI_WORKSPACE_LOCAL_VALUES.trim(), env));
  }
  return join(resolveHome(env), '.config', 'ai-workspace', 'local-values.json');
}

export function loadLocalValues({ env = process.env, configPath, required = false } = {}) {
  const target = configPath ? resolve(expandHome(configPath, env)) : localValuesPath(env);
  if (!existsSync(target)) {
    if (required) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'MISSING_LOCAL_CONFIG',
        `本机配置文件不存在：${target}（可用环境变量 AI_WORKSPACE_LOCAL_VALUES 指定）`,
        { configPath: target },
      );
    }
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(target, 'utf8'));
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_LOCAL_CONFIG',
      `本机配置文件解析失败（${target}）：${error.message}`,
      { configPath: target },
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_LOCAL_CONFIG',
      `本机配置文件顶层必须是 JSON 对象：${target}`,
      { configPath: target },
    );
  }
  return parsed;
}

function formatKeyPath(keyPath) {
  if (typeof keyPath === 'string') return keyPath;
  return keyPath
    .map((part, idx) => {
      if (idx === 0) return part;
      return /^[A-Za-z0-9_]+$/.test(part) ? `.${part}` : `["${part}"]`;
    })
    .join('');
}

export function getRequiredLocalValue(keyPath, { env = process.env, configPath } = {}) {
  const parts = Array.isArray(keyPath) ? keyPath : String(keyPath).split('.');
  const label = formatKeyPath(parts);
  const target = configPath ? resolve(expandHome(configPath, env)) : localValuesPath(env);
  let values;
  try {
    values = loadLocalValues({ env, configPath: target, required: true });
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_LOCAL_KEY',
      `读取本机配置键 ${label} 失败：${error.message}`,
      { key: label, configPath: target },
    );
  }
  let current = values;
  for (const part of parts) {
    if (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part];
    } else {
      current = undefined;
      break;
    }
  }
  if (typeof current !== 'string' || !current.trim()) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_LOCAL_KEY',
      `本机配置缺少必填键 ${label}（配置文件：${target}）`,
      { key: label, configPath: target },
    );
  }
  return current.trim();
}

function invalid(message) {
  return new VsError(2, 'INVALID_ASSET', message);
}

// 逐层检查，避免中间目录或悬空链接把读写引向目录外。
export function checkedDirectory(dir, create = false) {
  if (typeof dir !== 'string' || !dir.trim()) throw invalid('需要真实目录');
  const path = resolve(dir);
  // 仅接受 macOS 指向固定系统位置的目录别名，子目录仍逐层检查。
  if (process.platform === 'darwin' && ['/var', '/tmp'].includes(path) &&
      realpathSync(path) === '/private' + path) return checkedDirectory('/private' + path);
  const parent = dirname(path);
  if (parent !== path) checkedDirectory(parent, create);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) mkdirSync(path, { mode: 0o700 });
  else if (!stat?.isDirectory()) throw invalid('目录不存在或为链接');
  return path;
}

export function checkedFile(root, name, { optional = false } = {}) {
  if (typeof name !== 'string' || !name.trim() || isAbsolute(name) ||
      name.includes('\\') || name.includes(':') || name.split('/').includes('..'))
    throw invalid('需要目录内的相对路径');
  const path = join(checkedDirectory(root), name);
  checkedDirectory(dirname(path));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return path;
  if (!stat?.isFile() || stat.nlink !== 1) throw invalid('文件不存在、为链接或类型错误');
  return path;
}

function migrationError(reason) {
  throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_LIBRARY_MIGRATION', reason);
}

function libraryFiles(root, dir = '', files = new Set()) {
  for (const name of readdirSync(join(root, dir))) {
    if (name === '.git') continue;
    const path = dir ? dir + '/' + name : name;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) libraryFiles(root, path, files);
    else if (stat.isFile() && stat.nlink === 1) files.add(path);
    else migrationError('资料库含链接或特殊文件：' + path);
  }
  return files;
}

// 大素材分块读取，校验期间不将两个完整副本同时放入内存。
function fileDigest(path) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, 'r');
  try {
    let length;
    while ((length = readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function checkLibrary(root) {
  const read = name => JSON.parse(readFileSync(checkedFile(root, name), 'utf8'));
  const thresholds = read('data/thresholds.json');
  const suites = read('data/exam-manifest.json')?.suites;
  for (const obj of [thresholds, suites]) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) migrationError('阈值或考卷格式错误');
  }
  for (const suite of Object.values(suites)) {
    for (const item of suite.items ?? []) checkedFile(root, item.file);
  }
  for (const name of ['recipes', 'metrics', 'escapes']) {
    const file = checkedFile(root, 'data/' + name + '.jsonl', { optional: name !== 'recipes' });
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim()) JSON.parse(line);
    }
  }
  const index = read('assets.json');
  if (!Array.isArray(index)) migrationError('素材索引格式错误');
  for (const row of index) checkedFile(root, row.path);
}

// 仅在停写窗口核对完整副本。调用方将结果保存到库外，显式指定后才启用。
export function verifyLibraryMigration(source, target) {
  source = checkedDirectory(source);
  target = checkedDirectory(target);
  if (source === target || source.startsWith(target + sep) || target.startsWith(source + sep)) {
    migrationError('新旧资料库不能重叠');
  }
  checkLibrary(source);
  checkLibrary(target);
  const index = JSON.parse(readFileSync(join(target, 'assets.json'), 'utf8'));
  for (const row of index) {
    if (fileDigest(checkedFile(target, row.path)) !== row.sha256) migrationError('素材与索引不符');
  }
  const files = libraryFiles(target);
  for (const name of libraryFiles(source)) {
    if (!files.has(name) || fileDigest(join(source, name)) !== fileDigest(join(target, name))) {
      migrationError('资料缺失或同名冲突：' + name);
    }
  }
  const logs = [];
  for (const name of files) {
    if (!/^data\/(recipes|metrics|escapes)\.jsonl$/.test(name)) continue;
    const bytes = readFileSync(join(target, name));
    logs.push({ name, size: bytes.length, sha256: digest(bytes) });
  }
  const { dev, ino } = lstatSync(target, { bigint: true });
  return { schema: 1, source, target, directory: String(dev) + '/' + ino, files: [...files], logs };
}

function verifiedTarget(receipt, source, libDir) {
  const { schema, source: original, target, files, logs } = receipt;
  if (schema !== 1 || source !== original || !target || target === source ||
      (libDir && libDir !== target) || !Array.isArray(files) || !Array.isArray(logs) ||
      !logs.some(log => log.name === 'data/recipes.jsonl')) migrationError('资料库校验记录与当前目录不符');
  checkedDirectory(target);
  const { dev, ino } = lstatSync(target, { bigint: true });
  if (receipt.directory !== String(dev) + '/' + ino) migrationError('迁移目标已替换，请重新校验');
  checkLibrary(target);
  const current = libraryFiles(target);
  for (const name of files) if (!current.has(name)) migrationError('迁移后资料缺失：' + name);
  for (const { name, size, sha256 } of logs) {
    const bytes = readFileSync(checkedFile(target, name));
    if (digest(bytes.subarray(0, size)) !== sha256) migrationError('原始记录已被覆盖：' + name);
  }
  return target;
}

export function resolveVideoLibraryDir({ env = process.env, configPath, libDir, optional = false } = {}) {
  const absolute = raw => typeof raw === 'string' && raw.trim() ? resolve(expandHome(raw, env)) : null;
  const explicit = absolute(libDir);
  const receipt = absolute(env.VIDEO_STUDIO_LIBRARY_MIGRATION);
  if (explicit && !receipt) return explicit;
  const source = absolute(env.VIDEO_STUDIO_LIB_DIR) || (optional && !receipt
    ? absolute(loadLocalValues({ env, configPath })?.paths?.video_library)
    : absolute(getRequiredLocalValue(['paths', 'video_library'], { env, configPath })));
  if (!receipt) return source;
  return verifiedTarget(JSON.parse(readFileSync(receipt, 'utf8')), source, explicit);
}

export function resolveVideoApprovalsDir({ env = process.env, configPath } = {}) {
  if (env.VIDEO_STUDIO_APPROVALS_DIR && env.VIDEO_STUDIO_APPROVALS_DIR.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_APPROVALS_DIR.trim(), env));
  }
  const raw = getRequiredLocalValue(['paths', 'video_approvals'], { env, configPath });
  return resolve(expandHome(raw, env));
}

export function resolveDirectorDeviceId({ env = process.env, configPath } = {}) {
  return getRequiredLocalValue(['device_ids', 'm4-pro'], { env, configPath });
}

export function resolveStateDir({ env = process.env } = {}) {
  if (env.VIDEO_STUDIO_STATE_DIR && env.VIDEO_STUDIO_STATE_DIR.trim()) {
    return resolve(expandHome(env.VIDEO_STUDIO_STATE_DIR.trim(), env));
  }
  return join(resolveHome(env), '.local', 'state', 'video-studio');
}

export function resolveSeriesBiblePath(series, { env = process.env, configPath } = {}) {
  if (!series || typeof series !== 'string' || !series.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_SERIES', '系列名不能为空');
  }
  const libDir = resolveVideoLibraryDir({ env, configPath });
  return join(libDir, 'data', 'series', series.trim(), 'bible.json');
}

export function parseCliArgs(argv, { booleanFlags = [], arrayFlags = [] } = {}) {
  const boolSet = new Set(booleanFlags);
  const arrSet = new Set(arrayFlags);
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      let key;
      let val;
      if (eqIdx !== -1) {
        key = token.slice(2, eqIdx);
        val = token.slice(eqIdx + 1);
      } else {
        key = token.slice(2);
        if (boolSet.has(key)) {
          val = true;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          val = argv[++i];
        } else {
          val = '';
        }
      }
      if (arrSet.has(key)) {
        if (!Array.isArray(flags[key])) flags[key] = [];
        flags[key].push(val);
      } else if (Object.prototype.hasOwnProperty.call(flags, key)) {
        if (Array.isArray(flags[key])) {
          flags[key].push(val);
        } else {
          flags[key] = [flags[key], val];
        }
      } else {
        flags[key] = val;
      }
    } else if (token === '-h') {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

// 有 films 目录的仓库使用多片结构。旧版单片项目保持原路径。
export function newFilmPath(root, codename) {
  const films = join(root, 'films');
  if (!existsSync(films)) return root;
  if (!lstatSync(films).isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(codename || '')) {
    throw new VsError(EXIT_CODES.ERROR, 'BAD_FILM_PATH', '需要真实的 films 目录和安全的 --codename');
  }
  return join(films, codename);
}
