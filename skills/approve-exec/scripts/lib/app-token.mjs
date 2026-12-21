// @ts-check
import { randomBytes, sign as cryptoSign } from 'node:crypto';
import {
  accessSync, chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
function loadLocalValues() {
  const p = process.env.AI_WORKSPACE_LOCAL_VALUES || join(homedir(), ".config", "ai-workspace", "local-values.json");
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return {};
}
function isPlaceholderPrefix(prefix) {
  const s = String(prefix ?? '').trim();
  return !s || /<[^>]+>/.test(s) || s.startsWith('EXAMPLE_APP_');
}
function loadAppConfig() {
  try { return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../config/github-apps.json'), 'utf8')); } catch {
    return { defaultApp: 'PraiseBuild', fallbackApps: ['PraiseDEVIN', 'PraiseBuild', 'PraiseTriage'], apps: {} };
  }
}
const appConfig = loadAppConfig();

export const REFRESH_MARGIN_MS = 10 * 60 * 1000;
export const DEFAULT_OWNER = 'PraiseZhu';
export const INSTALLATION_OWNERS = Object.freeze(['PraiseZhu', 'xindong']);
export const APP_CONFIG = Object.freeze(appConfig.apps);
export const DEFAULT_APP = appConfig.defaultApp;
export const FALLBACK_APPS = Object.freeze(appConfig.fallbackApps);
export const MISSING_INSTALLATION = 'MISSING_INSTALLATION';
export const MISSING_PERMISSION = 'MISSING_PERMISSION';
export const TEST_LIVE_MINT_FORBIDDEN = 'TEST_LIVE_MINT_FORBIDDEN';

export function appSupportsRepository(app, owner, repository = '') {
  const resolved = Object.keys(APP_CONFIG).find((name) => name.toLowerCase() === String(app).toLowerCase());
  const configured = resolved ? APP_CONFIG[resolved]?.repositories : null;
  if (!configured) return true;
  const ownerKey = Object.keys(configured).find((key) => key.toLowerCase() === String(owner).toLowerCase());
  if (!ownerKey) return false;
  if (!repository || configured[ownerKey] === '*') return true;
  return configured[ownerKey].some((item) => item.toLowerCase() === String(repository).toLowerCase());
}
export const DEFAULT_PERMISSIONS = Object.freeze({
  actions: 'read',
  checks: 'read',
  contents: 'read',
  issues: 'read',
  metadata: 'read',
  pull_requests: 'read',
  statuses: 'read',
});
export const WRITE_PERMISSIONS = Object.freeze({
  ...DEFAULT_PERMISSIONS,
  issues: 'write',
  pull_requests: 'write',
});

const POSIX_CURL = '/usr/bin/curl';
const isWindows = (platform = process.platform) => platform === 'win32';
const CURL = isWindows() ? 'curl' : POSIX_CURL;
const curlCommand = (platform = process.platform) => (platform === process.platform ? CURL : (isWindows(platform) ? 'curl' : POSIX_CURL));
const WINDOWS_RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST']);
const META = '\n__APPROVE_EXEC_GITHUB_HTTP__';
const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = 60_000;
const INSTALLATIONS_URL = 'https://api.github.com/app/installations?per_page=100';
const MINT_FAILED = 10;

export class AppTokenError extends Error {
  constructor(message, { owner = null, cause = null, code = null, app = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AppTokenError';
    this.owner = owner;
    this.code = code;
    this.app = app;
  }
}

const b64url = (value) => Buffer.from(value).toString('base64url');
const isPositiveSafeInt = (value) => Number.isSafeInteger(value) && value > 0;
const permissionsKey = (permissions) => JSON.stringify(Object.fromEntries(Object.entries(permissions).sort()));
const PERM_RANK = Object.freeze({ read: 1, write: 2, admin: 3 });

const resolveApp = (app = DEFAULT_APP) => {
  const found = Object.keys(APP_CONFIG).find((name) => name.toLowerCase() === String(app).toLowerCase());
  if (!found) throw new AppTokenError(`不支持的 GitHub App：${app}`);
  return found;
};
export function appDefinition(app = DEFAULT_APP) {
  const name = resolveApp(app);
  const baseDef = APP_CONFIG[name];
  if (!baseDef) return baseDef;
  const secretNames = loadLocalValues().secret_names;
  const localKey = `github_app_prefix_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
  const ov = secretNames && typeof secretNames === 'object' ? secretNames[localKey] : null;
  const envPrefix = typeof ov === 'string' && ov.trim() ? ov.trim() : baseDef.envPrefix;
  return envPrefix === baseDef.envPrefix ? baseDef : { ...baseDef, envPrefix };
}

function permissionCovers(granted, required) {
  if (!granted || typeof granted !== 'object' || !required || typeof required !== 'object') return false;
  for (const [key, reqLevel] of Object.entries(required)) {
    const haveLevel = granted[key];
    if (!haveLevel) return false;
    const reqRank = PERM_RANK[reqLevel];
    const haveRank = PERM_RANK[haveLevel];
    if (reqRank && haveRank) {
      if (haveRank < reqRank) return false;
    } else if (haveLevel !== reqLevel) {
      return false;
    }
  }
  return true;
}

function hasWritePermission(permissions) {
  return Object.values(permissions ?? {}).some((level) => level !== 'read');
}

function intersectPermissions(requested, owned) {
  const out = {};
  for (const [key, reqLevel] of Object.entries(requested)) {
    const haveLevel = owned[key];
    if (!haveLevel) continue;
    const reqRank = PERM_RANK[reqLevel];
    const haveRank = PERM_RANK[haveLevel];
    if (reqRank && haveRank) {
      out[key] = haveRank >= reqRank ? reqLevel : haveLevel;
    } else if (haveLevel === reqLevel) {
      out[key] = reqLevel;
    }
  }
  return out;
}

export function appOwnedPermissions(app = DEFAULT_APP) {
  const resolved = resolveApp(app);
  const configured = APP_CONFIG[resolved]?.permissions;
  return configured ? { ...configured } : { ...WRITE_PERMISSIONS };
}

export function appReadPermissions(app = DEFAULT_APP) {
  return intersectPermissions(DEFAULT_PERMISSIONS, appOwnedPermissions(app));
}

export function appWritePermissions(app = DEFAULT_APP) {
  const owned = appOwnedPermissions(app);
  if (!permissionCovers(owned, { issues: 'write', pull_requests: 'write' })) return null;
  return intersectPermissions(WRITE_PERMISSIONS, owned);
}

export function resolveRequestedPermissions(app, { write = false, permissions = null } = {}) {
  const resolved = resolveApp(app);
  const owned = appOwnedPermissions(resolved);
  if (permissions !== null && permissions !== undefined) {
    if (typeof permissions !== 'object' || Array.isArray(permissions) || Object.keys(permissions).length === 0) {
      throw new AppTokenError(`${resolved} App 请求的权限无效`, { app: resolved, code: MISSING_PERMISSION });
    }
    const missing = Object.entries(permissions)
      .filter(([key, reqLevel]) => !permissionCovers(owned, { [key]: reqLevel }))
      .map(([key, reqLevel]) => `${key}:${reqLevel}`);
    if (missing.length > 0) {
      throw new AppTokenError(`${resolved} App 缺少权限：${missing.join(', ')}`, { app: resolved, code: MISSING_PERMISSION });
    }
    return intersectPermissions(permissions, owned);
  }
  if (write) {
    const writePerms = appWritePermissions(resolved);
    if (!writePerms) {
      throw new AppTokenError(`${resolved} App 缺少写权限（issues/pull_requests）`, { app: resolved, code: MISSING_PERMISSION });
    }
    return writePerms;
  }
  const readPerms = appReadPermissions(resolved);
  if (Object.keys(readPerms).length === 0) {
    throw new AppTokenError(`${resolved} App 缺少可用读权限`, { app: resolved, code: MISSING_PERMISSION });
  }
  return readPerms;
}

function isDirectTestProcess() {
  return Boolean(
    process.execArgv.includes('--test')
    || process.argv.some((arg) => arg === '--test')
    || /\.(?:test|spec)\.[cm]?[jt]s$/i.test(process.argv[1] ?? ''),
  );
}

export function isTestProcess(env = process.env) {
  return Boolean(
    isDirectTestProcess()
    || env?.NODE_TEST_CONTEXT
    || process.env.NODE_TEST_CONTEXT
    || env?.VITEST
    || env?.JEST_WORKER_ID,
  );
}

function resolveExecutableInPath(command, envPath = '') {
  for (const dir of String(envPath).split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      const stat = statSync(candidate);
      if (stat.isFile()) return realpathSync(candidate);
    } catch { }
  }
  return null;
}

function isTempFixtureExecutable(command, env = process.env) {
  const resolved = resolveExecutableInPath(command, env?.PATH ?? process.env.PATH ?? '');
  if (!resolved) return false;
  const tempRoots = [tmpdir(), '/tmp', '/private/tmp']
    .map((dir) => { try { return realpathSync(dir); } catch { return dir; } });
  return tempRoots.some((root) => resolved.startsWith(root.endsWith(sep) ? root : `${root}${sep}`));
}

function assertMintAllowed({ app = null, owner = null, env = process.env, spawnImpl = spawnSync, command = null } = {}) {
  if (spawnImpl !== spawnSync) return;
  if (isDirectTestProcess()) {
    throw new AppTokenError('测试进程禁止真实签发 GitHub App 令牌（请注入假签发函数）', {
      owner,
      code: TEST_LIVE_MINT_FORBIDDEN,
      app,
    });
  }
  if (isTestProcess(env)) {
    if (command && isTempFixtureExecutable(command, env)) return;
    throw new AppTokenError('测试进程禁止真实签发 GitHub App 令牌（请注入假签发函数）', {
      owner,
      code: TEST_LIVE_MINT_FORBIDDEN,
      app,
    });
  }
}

const appSlug = (app) => resolveApp(app).toLowerCase().replaceAll(/[^a-z0-9]+/gi, '-');
const bundleCacheName = (app, owner) => `token-${appSlug(app)}-${owner.toLowerCase()}.json`;
const bundleLockName = (app, owner) => `${bundleCacheName(app, owner)}.lock`;
const legacyCacheName = (app, owner, permissions) => `${resolveApp(app) === 'PraiseBuild' ? 'token' : `token-${appSlug(app)}`}-${owner.toLowerCase()}-${Buffer.from(permissionsKey(permissions)).toString('base64url')}.json`;

export function signAppJwt({ appId, privateKeyPem, nowMs = Date.now() }) {
  if (!isPositiveSafeInt(Number(appId)) || typeof privateKeyPem !== 'string' || privateKeyPem.length === 0) {
    throw new AppTokenError('App id 或私钥配置无效');
  }
  const now = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const signature = cryptoSign('sha256', Buffer.from(`${header}.${payload}`), privateKeyPem);
  return `${header}.${payload}.${b64url(signature)}`;
}

function curlQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}

function curlJson({ url, jwt, method = 'GET', body = null, env = process.env, spawnImpl = spawnSync, platform = process.platform }) {
  assertMintAllowed({ env, spawnImpl });
  const config = [
    `url = ${curlQuote(url)}`,
    `request = ${curlQuote(method)}`,
    `header = ${curlQuote('Accept: application/vnd.github+json')}`,
    `header = ${curlQuote(`Authorization: Bearer ${jwt}`)}`,
    `header = ${curlQuote('X-GitHub-Api-Version: 2022-11-28')}`,
    ...(body === null ? [] : [
      `header = ${curlQuote('Content-Type: application/json')}`,
      `data-binary = ${curlQuote(JSON.stringify(body))}`,
    ]),
  ].join('\n');
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (/_APP_(?:ID|KEY)$/.test(key)) delete childEnv[key];
  }
  for (const name of Object.keys(APP_CONFIG)) {
    const definition = appDefinition(name);
    if (!definition?.envPrefix) continue;
    delete childEnv[`${definition.envPrefix}_APP_ID`];
    delete childEnv[`${definition.envPrefix}_APP_KEY`];
  }
  const result = spawnImpl(curlCommand(platform), ['-q', '-sS', '--max-time', '15', '--proto', '=https', '-K', '-', '-w', `${META}%{http_code}`], {
    env: childEnv,
    input: config,
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1 << 20,
  });
  if (result?.error || result?.status !== 0) throw new AppTokenError('curl 请求失败');
  const output = String(result.stdout ?? '');
  const marker = output.lastIndexOf(META);
  if (marker < 0) throw new AppTokenError('curl 响应缺少 HTTP 状态');
  const status = output.slice(marker + META.length).trim();
  if (!/^\d{3}$/.test(status)) throw new AppTokenError('curl HTTP 状态无效');
  let data;
  try { data = JSON.parse(output.slice(0, marker)); } catch { throw new AppTokenError(`GitHub 返回 HTTP ${status} 且不是 JSON`); }
  if (status < '200' || status >= '300') throw new AppTokenError(`GitHub 返回 HTTP ${status}`);
  return data;
}

export function findInstallationId({ appId, privateKeyPem, owner, app = DEFAULT_APP, env = process.env, nowMs = Date.now(), spawnImpl = spawnSync, platform = process.platform }) {
  const jwt = signAppJwt({ appId, privateKeyPem, nowMs });
  const installations = curlJson({ url: INSTALLATIONS_URL, jwt, env, spawnImpl, platform });
  const installation = (Array.isArray(installations) ? installations : []).find(
    (item) => String(item?.account?.login ?? '').toLowerCase() === String(owner).toLowerCase(),
  );
  if (!installation || !isPositiveSafeInt(Number(installation.id))) {
    throw new AppTokenError(`${app} App 没有 owner ${owner} 的安装`, { owner, code: MISSING_INSTALLATION, app });
  }
  return Number(installation.id);
}

export function mintInstallationToken({ appId, installationId, privateKeyPem, permissions, env = process.env, nowMs = Date.now(), spawnImpl = spawnSync, platform = process.platform }) {
  if (!isPositiveSafeInt(Number(installationId))) throw new AppTokenError('安装 id 无效');
  const jwt = signAppJwt({ appId, privateKeyPem, nowMs });
  const data = curlJson({
    url: `https://api.github.com/app/installations/${installationId}/access_tokens`,
    jwt,
    method: 'POST',
    body: { permissions },
    env,
    spawnImpl,
    platform,
  });
  const expiresAt = Date.parse(data?.expires_at);
  if (typeof data?.token !== 'string' || data.token === '' || !Number.isFinite(expiresAt)) {
    throw new AppTokenError('GitHub 返回的安装令牌无效');
  }
  return { token: data.token, expiresAt };
}

function defaultStateDir(env) {
  return env.APPROVE_EXEC_STATE_DIR || join(env.HOME || homedir(), '.claude', 'state', 'approve-exec');
}

function credentials(app, env) {
  const definition = appDefinition(app);
  const appId = env[`${definition.envPrefix}_APP_ID`];
  const privateKeyPem = env[`${definition.envPrefix}_APP_KEY`];
  if (!appId && !privateKeyPem) return null;
  if (!appId || !privateKeyPem) throw new AppTokenError(`${definition.envPrefix}_APP_ID 和 ${definition.envPrefix}_APP_KEY 必须同时存在`);
  if (!isPositiveSafeInt(Number(appId))) throw new AppTokenError(`${definition.envPrefix}_APP_ID 无效`);
  return { appId: Number(appId), privateKeyPem };
}

function runtimeOptions(options = {}) {
  const platform = options.platform ?? process.platform;
  const getuid = Object.hasOwn(options, 'getuid') ? options.getuid : process.getuid;
  const renameImpl = options.renameImpl ?? renameSync;
  return { platform, getuid, renameImpl };
}

function isSafeCacheFileStat(stat, runtime = {}) {
  const { platform, getuid } = runtimeOptions(runtime);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  if (isWindows(platform)) return true;
  const uid = typeof getuid === 'function' ? getuid() : undefined;
  return stat.uid === uid && (stat.mode & 0o777) === 0o600;
}

function assertSafeCachePath(path, label) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new AppTokenError(`${label}不安全：${path}`);
    }
  } catch (error) {
    if (error instanceof AppTokenError) throw error;
    if (error?.code !== 'ENOENT') throw error;
  }
}

function privateState(dir, runtime = {}) {
  const { platform, getuid } = runtimeOptions(runtime);
  try {
    const existing = lstatSync(dir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new AppTokenError(`令牌缓存目录不安全：${dir}`);
    }
  } catch (error) {
    if (error instanceof AppTokenError) throw error;
    if (error?.code !== 'ENOENT') throw error;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new AppTokenError(`令牌缓存目录不安全：${dir}`);
  }
  if (!isWindows(platform)) {
    const uid = typeof getuid === 'function' ? getuid() : undefined;
    if (stat.uid !== uid || (stat.mode & 0o022) !== 0) {
      throw new AppTokenError(`令牌缓存目录不安全：${dir}`);
    }
  }
}

const fresh = (cache, nowMs) => cache && cache.expiresAt - nowMs >= REFRESH_MARGIN_MS;

function isValidEntry(entry) {
  return Boolean(
    entry
    && typeof entry === 'object'
    && entry.permissions
    && typeof entry.permissions === 'object'
    && !Array.isArray(entry.permissions)
    && typeof entry.token === 'string'
    && entry.token.length > 0
    && Number.isFinite(entry.expiresAt),
  );
}

function selectMatchingEntry(entries, requestedPermissions, nowMs) {
  if (!Array.isArray(entries)) return null;
  const reqWrite = hasWritePermission(requestedPermissions);
  const reqKey = permissionsKey(requestedPermissions);
  const matching = entries.filter((entry) => (
    isValidEntry(entry)
    && fresh(entry, nowMs)
    && permissionCovers(entry.permissions, requestedPermissions)
    && (reqWrite || !hasWritePermission(entry.permissions))
  ));
  if (matching.length === 0) return null;
  const exact = matching.find((entry) => permissionsKey(entry.permissions) === reqKey);
  if (exact) return exact;
  matching.sort((a, b) => Object.keys(a.permissions).length - Object.keys(b.permissions).length);
  return matching[0];
}

function readBundleCache(path, app, owner, runtime = {}) {
  try {
    const stat = lstatSync(path);
    if (!isSafeCacheFileStat(stat, runtime)) return null;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (
      data?.schemaVersion !== 2
      || data?.app !== resolveApp(app)
      || data?.owner?.toLowerCase() !== owner.toLowerCase()
      || !Array.isArray(data?.entries)
    ) return null;
    return data.entries.filter(isValidEntry);
  } catch { return null; }
}

function readLegacyCache(path, owner, permissions, runtime = {}) {
  try {
    const stat = lstatSync(path);
    if (!isSafeCacheFileStat(stat, runtime)) return null;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data?.owner?.toLowerCase() !== owner.toLowerCase() || data?.permissionsKey !== permissionsKey(permissions)
      || typeof data.token !== 'string' || !data.token || !Number.isFinite(data.expiresAt)) return null;
    return data;
  } catch { return null; }
}

function readCachedToken(stateDir, app, owner, permissions, nowMs, runtime = {}) {
  const bundleEntries = readBundleCache(join(stateDir, bundleCacheName(app, owner)), app, owner, runtime);
  const matched = selectMatchingEntry(bundleEntries, permissions, nowMs);
  if (matched) return matched.token;
  const legacy = readLegacyCache(join(stateDir, legacyCacheName(app, owner, permissions)), owner, permissions, runtime);
  if (fresh(legacy, nowMs)) return legacy.token;
  return null;
}

function replaceFileSync(tempPath, targetPath, runtime = {}) {
  const { platform, renameImpl } = runtimeOptions(runtime);
  const maxAttempts = isWindows(platform) ? 5 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameImpl(tempPath, targetPath);
      return;
    } catch (error) {
      if (!isWindows(platform) || !WINDOWS_RENAME_RETRY_CODES.has(error?.code)) {
        throw error;
      }
      assertSafeCachePath(targetPath, '令牌缓存文件');
      if (existsSync(targetPath)) {
        try {
          unlinkSync(targetPath);
        } catch (unlinkError) {
          if (unlinkError?.code === 'EPERM' || unlinkError?.code === 'EACCES') {
            assertSafeCachePath(targetPath, '令牌缓存文件');
            try { chmodSync(targetPath, 0o600); } catch { }
            try { unlinkSync(targetPath); } catch { }
          }
        }
        try {
          renameImpl(tempPath, targetPath);
          return;
        } catch (retryError) {
          if (attempt >= maxAttempts || !WINDOWS_RENAME_RETRY_CODES.has(retryError?.code)) {
            throw retryError;
          }
        }
      } else if (attempt >= maxAttempts) {
        throw error;
      }
      sleepSync(25 * attempt);
    }
  }
}

function writeBundleCache(path, app, owner, newEntries, nowMs, runtime = {}) {
  assertSafeCachePath(path, '令牌缓存文件');
  const existing = readBundleCache(path, app, owner, runtime) ?? [];
  const merged = new Map();
  for (const entry of existing) {
    if (fresh(entry, nowMs)) merged.set(permissionsKey(entry.permissions), entry);
  }
  for (const entry of newEntries) {
    if (isValidEntry(entry)) merged.set(permissionsKey(entry.permissions), entry);
  }
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify({
    schemaVersion: 2,
    app: resolveApp(app),
    owner,
    entries: [...merged.values()],
  }), { mode: 0o600, flag: 'wx' });
  try {
    replaceFileSync(temp, path, runtime);
  } catch (error) {
    try { unlinkSync(temp); } catch { }
    throw error;
  }
}

function tryLock(path) {
  try {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    const owner = { pid: process.pid, at: Date.now(), nonce: randomBytes(8).toString('hex') };
    const data = Buffer.from(JSON.stringify(owner));
    try {
      writeSync(fd, data, 0, data.length);
    } finally {
      closeSync(fd);
    }
    return owner;
  } catch (error) {
    if (error?.code === 'EEXIST') return null;
    throw error;
  }
}

function releaseLock(path, owner) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    if (JSON.parse(readFileSync(path, 'utf8')).nonce === owner.nonce) unlinkSync(path);
  } catch { }
}

function staleLock(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const at = Number(data.at);
    if (!Number.isFinite(at)) return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
    if (Date.now() - at > LOCK_STALE_MS) return true;
    const pid = Number(data.pid);
    if (!isPositiveSafeInt(pid)) return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error?.code === 'ESRCH' || error?.code === 'ENOENT') return true;
    if (!(error instanceof SyntaxError)) return false;
    try { return Date.now() - lstatSync(path).mtimeMs > LOCK_STALE_MS; } catch { return false; }
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function mintLocal(app, owner, permissions, env, nowMs, spawnImpl, runtime = {}) {
  const { platform } = runtimeOptions(runtime);
  const local = credentials(app, env);
  if (!local) throw new AppTokenError(`缺少 ${app} App 凭证`);
  const installationId = findInstallationId({ ...local, owner, app, env, nowMs, spawnImpl, platform });
  return mintInstallationToken({ ...local, installationId, permissions, env, nowMs, spawnImpl, platform });
}

export function mintBundleLocal(app, owner, requestedPermissions, env, nowMs, spawnImpl, runtime = {}) {
  const { platform } = runtimeOptions(runtime);
  const resolved = resolveApp(app);
  const local = credentials(resolved, env);
  if (!local) throw new AppTokenError(`缺少 ${resolved} App 凭证`);
  const installationId = findInstallationId({ ...local, owner, app: resolved, env, nowMs, spawnImpl, platform });
  const readPerms = appReadPermissions(resolved);
  const writePerms = appWritePermissions(resolved);
  const needsWrite = hasWritePermission(requestedPermissions);
  const entries = [];
  if (Object.keys(readPerms).length > 0) {
    if (needsWrite) {
      try {
        const readToken = mintInstallationToken({ ...local, installationId, permissions: readPerms, env, nowMs, spawnImpl, platform });
        entries.push({ permissions: readPerms, token: readToken.token, expiresAt: readToken.expiresAt });
      } catch { }
    } else {
      const readToken = mintInstallationToken({ ...local, installationId, permissions: readPerms, env, nowMs, spawnImpl, platform });
      entries.push({ permissions: readPerms, token: readToken.token, expiresAt: readToken.expiresAt });
    }
  }
  if (writePerms) {
    if (needsWrite) {
      const writeToken = mintInstallationToken({ ...local, installationId, permissions: writePerms, env, nowMs, spawnImpl, platform });
      entries.push({ permissions: writePerms, token: writeToken.token, expiresAt: writeToken.expiresAt });
    } else {
      try {
        const writeToken = mintInstallationToken({ ...local, installationId, permissions: writePerms, env, nowMs, spawnImpl, platform });
        entries.push({ permissions: writePerms, token: writeToken.token, expiresAt: writeToken.expiresAt });
      } catch { }
    }
  }
  let matched = selectMatchingEntry(entries, requestedPermissions, nowMs);
  if (!matched) {
    const exactToken = mintInstallationToken({ ...local, installationId, permissions: requestedPermissions, env, nowMs, spawnImpl, platform });
    matched = { permissions: requestedPermissions, token: exactToken.token, expiresAt: exactToken.expiresAt };
    entries.push(matched);
  }
  return { token: matched.token, expiresAt: matched.expiresAt, entries };
}

function mintForOwner(app, owner, permissions, env, nowMs, spawnImpl, runtime = {}) {
  const definition = appDefinition(app);
  if (credentials(app, env)) {
    const single = mintLocal(app, owner, permissions, env, nowMs, spawnImpl, runtime);
    return {
      token: single.token,
      expiresAt: single.expiresAt,
      entries: [{ permissions, token: single.token, expiresAt: single.expiresAt }],
    };
  }
  const resolvedApp = resolveApp(app);
  if (isPlaceholderPrefix(definition.envPrefix)) {
    const localKey = `github_app_prefix_${resolvedApp.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
    throw new AppTokenError(
      `未配置 ${resolvedApp} 凭证键名前缀（请在本机 ~/.config/ai-workspace/local-values.json 的 secret_names.${localKey} 中设置）`,
      { owner, app: resolvedApp },
    );
  }
  assertMintAllowed({ app, owner, env, spawnImpl, command: 'agent-secret' });
  const resolvedConfig = {
    ...appConfig,
    apps: { ...appConfig.apps, [resolvedApp]: { ...appConfig.apps[resolvedApp], envPrefix: definition.envPrefix } },
  };
  const sourceText = readFileSync(new URL(import.meta.url), 'utf8').replace(
    /const appConfig = loadAppConfig\(\);/,
    `const appConfig = ${JSON.stringify(resolvedConfig)};`,
  );
  const input = sourceText + `
try {
  process.stdout.write(JSON.stringify(mintBundleLocal(${JSON.stringify(app)}, ${JSON.stringify(owner)}, ${JSON.stringify(permissions)}, process.env, Date.now(), spawnSync)));
} catch (error) {
  if (error instanceof AppTokenError) process.stderr.write('APP_MINT: ' + error.message);
  process.exitCode = MINT_FAILED;
}
`;
  const args = ['run', `${definition.envPrefix}_APP_ID`, `${definition.envPrefix}_APP_KEY`, '--', 'node', '--input-type=module', '-'];
  const options = { input, env, encoding: 'utf8', timeout: 45_000, maxBuffer: 1 << 20 };
  let source = '本机 agent-secret';
  let result = spawnImpl('agent-secret', args, options);
  if (result.error?.code === 'ENOENT' || [1, 2, 3].includes(result.status)) {
    assertMintAllowed({ app, owner, env, spawnImpl, command: 'ssh' });
    source = 'ssh m4-pro';
    result = spawnImpl('ssh', ['-o', 'BatchMode=yes', 'm4-pro', `zsh -lc 'agent-secret ${args.join(' ')}'`], options);
  }
  if (result.error || result.status !== 0) {
    const reason = result.status === MINT_FAILED ? /^APP_MINT: ([^\r\n]+)$/m.exec(result.stderr ?? '')?.[1] : null;
    const code = reason && /没有 owner .* 的安装/.test(reason)
      ? MISSING_INSTALLATION
      : (reason && /缺少.*权限/.test(reason) ? MISSING_PERMISSION : null);
    throw new AppTokenError(`${source} 签发失败（owner ${owner}）${reason ? `：${reason}` : ''}`, {
      owner,
      code,
      app,
    });
  }
  let data;
  try { data = JSON.parse(result.stdout); } catch { }
  if (typeof data?.token !== 'string' || !data.token || !Number.isFinite(data.expiresAt)) {
    throw new AppTokenError(`${source} 返回无效令牌（owner ${owner}）`);
  }
  const entries = Array.isArray(data.entries) && data.entries.some(isValidEntry)
    ? data.entries.filter(isValidEntry)
    : [{ permissions, token: data.token, expiresAt: data.expiresAt }];
  return { token: data.token, expiresAt: data.expiresAt, entries };
}

export function getInstallationToken(owner, options = {}) {
  const {
    app: rawApp = DEFAULT_APP,
    repository = '',
    write = false,
    permissions = null,
    env = process.env,
    nowMs = Date.now(),
    spawnImpl = spawnSync,
    stateDir = defaultStateDir(env),
  } = options;
  const runtime = runtimeOptions(options);
  const app = resolveApp(rawApp);
  if (typeof owner !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(owner)) throw new AppTokenError(`owner 无效：${owner}`);
  if (!appSupportsRepository(app, owner, repository)) {
    const target = repository ? `owner ${owner} 仓库 ${repository}` : `owner ${owner}`;
    throw new AppTokenError(`${app} App 没有 ${target} 的安装`, { owner, code: MISSING_INSTALLATION, app });
  }
  const requestedPermissions = resolveRequestedPermissions(app, { write, permissions });
  privateState(stateDir, runtime);
  const cachePath = join(stateDir, bundleCacheName(app, owner));
  const legacyPath = join(stateDir, legacyCacheName(app, owner, requestedPermissions));
  const lockPath = join(stateDir, bundleLockName(app, owner));
  assertSafeCachePath(cachePath, '令牌缓存文件');
  assertSafeCachePath(legacyPath, '令牌缓存文件');
  assertSafeCachePath(lockPath, '令牌缓存锁文件');
  const cached = readCachedToken(stateDir, app, owner, requestedPermissions, nowMs, runtime);
  if (cached) return cached;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let lock;
    try { lock = tryLock(lockPath); } catch (error) { throw new AppTokenError(`令牌缓存加锁失败（owner ${owner}）`, { owner, cause: error }); }
    if (lock) {
      try {
        const again = readCachedToken(stateDir, app, owner, requestedPermissions, nowMs, runtime);
        if (again) return again;
        const minted = mintForOwner(app, owner, requestedPermissions, env, nowMs, spawnImpl, runtime);
        writeBundleCache(cachePath, app, owner, minted.entries, nowMs, runtime);
        return minted.token;
      } catch (error) {
        const detail = error instanceof AppTokenError ? `：${error.message}` : '';
        throw new AppTokenError(`令牌签发失败（owner ${owner}）${detail}`, {
          owner,
          code: error instanceof AppTokenError ? error.code : null,
          app,
        });
      } finally { releaseLock(lockPath, lock); }
    }
    assertSafeCachePath(lockPath, '令牌缓存锁文件');
    if (existsSync(lockPath) && staleLock(lockPath)) {
      try { unlinkSync(lockPath); } catch { }
      continue;
    }
    const waited = readCachedToken(stateDir, app, owner, requestedPermissions, nowMs, runtime);
    if (waited) return waited;
    if (Date.now() >= deadline) throw new AppTokenError(`等待令牌缓存锁超时（owner ${owner}）`, { owner });
    sleepSync(100);
  }
}

export const getToken = getInstallationToken;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--write') args.write = true;
    else if (value.startsWith('--') && i + 1 < argv.length) args[value.slice(2)] = argv[++i];
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const owner = args.owner || process.env.APPROVE_EXEC_OWNER || DEFAULT_OWNER;
  try {
    process.stdout.write(`${getInstallationToken(owner, { app: args.app || DEFAULT_APP, write: args.write === true })}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`[APP_TOKEN] ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url.startsWith('file:') && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main());
