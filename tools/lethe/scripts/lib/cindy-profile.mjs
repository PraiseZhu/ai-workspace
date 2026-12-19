// 本机 Cindy 会话库在哪：国内版写 Cindy，国际版写 CindyGlobal；一台电脑上两个目录可能同时存在。
// 2026-11-24 扩展：跨平台数据目录解析（darwin/win32/linux）、路径归一、Windows 禁区黑名单与统一回收根。
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix as posixPath, resolve, win32 as win32Path } from 'node:path';

export const CINDY_PROFILE_NAMES = ['Cindy', 'CindyGlobal'];
const DATABASE = /^cindy.*\.db$/;

// 硬红线黑名单：任何平台下都绝不扫描、不修改、不触碰的系统与定位锁路径。
export const FORBIDDEN_PATH_PATTERNS = [
  /(?:^|[\\/])programdata[\\/]locationlock(?:$|[\\/])/i,
  /(?:^|[\\/])praise[\\/]locationlock(?:$|[\\/])/i,
  /(?:^|[\\/])\.gemini(?:$|[\\/])/i,
];

// 仓库扫描排除黑名单：缓存、模型记忆、配置、薄代理部署目录、系统目录与工作树容器目录一律不作为业务仓扫描。
// 注：macOS /var/folders 与 /private/var/folders 为系统临时目录（测试夹具常用），单独豁免以免误伤；其余 /var/* 全部排除。
export const EXCLUDED_REPO_SCAN_PATTERNS = [
  /(?:^|[\\/])\.cache(?:$|[\\/])/i,
  /(?:^|[\\/])\.codex[\\/]memories_v2(?:$|[\\/])/i,
  /(?:^|[\\/])\.config(?:$|[\\/])/i,
  /(?:^|[\\/])\.local[\\/]share[\\/]lethe(?:$|[\\/])/i,
  /^(?:[a-zA-Z]:)?[\\/]usr(?:$|[\\/])/i,
  /^(?:[a-zA-Z]:)?(?:[\\/]private)?[\\/]var(?:$|[\\/](?!folders(?:$|[\\/])))/i,
  /(?:^|[\\/])\.worktrees(?:$|[\\/])/i,
  /(?:^|[\\/])\.cindy-worktrees(?:$|[\\/])/i,
  /(?:^|[\\/])\.xdt-worktrees(?:$|[\\/])/i,
];

export function isForbiddenPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const normalized = targetPath.replace(/\\/g, '/');
  return FORBIDDEN_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function isExcludedRepoScanPath(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  if (isForbiddenPath(targetPath)) return true;
  const normalized = targetPath.replace(/\\/g, '/');
  return EXCLUDED_REPO_SCAN_PATTERNS.some((re) => re.test(normalized));
}

export function defaultCindyAppData(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'win32') return env.APPDATA || win32Path.join(home, 'AppData', 'Roaming');
  if (platform === 'linux') return env.XDG_CONFIG_HOME || posixPath.join(home, '.config');
  return posixPath.join(home, 'Library', 'Application Support');
}

export function normalizePathForCompare(value, platform = process.platform) {
  if (!value || typeof value !== 'string') return '';
  if (platform === 'win32') {
    const withDrive = value.trim().replace(/^\/([a-zA-Z])(\/|$)/, '$1:$2');
    let resolved = withDrive;
    if (process.platform === 'win32') {
      try {
        resolved = existsSync(withDrive)
          ? (typeof realpathSync.native === 'function' ? realpathSync.native(withDrive) : realpathSync(withDrive))
          : win32Path.resolve(withDrive);
      } catch {
        resolved = win32Path.resolve(withDrive);
      }
    } else {
      const normalized = win32Path.normalize(withDrive.replace(/\//g, '\\'));
      resolved = win32Path.isAbsolute(normalized) ? normalized : win32Path.resolve(normalized);
    }
    return resolved.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  let resolved = value;
  try {
    resolved = existsSync(value)
      ? (typeof realpathSync.native === 'function' ? realpathSync.native(value) : realpathSync(value))
      : resolve(value);
  } catch {
    resolved = resolve(value);
  }
  const slash = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return slash || (resolved.startsWith('/') ? '/' : '');
}

// helpers

function modifiedMs(file) {
  try { return statSync(file).mtimeMs; } catch { return 0; }
}

function isFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

/**
 * 两个数据目录里的 cindy*.db，按最近写入从新到旧排。
 * Cindy 平时只写 -wal，主库文件要到检查点才变，所以取两者中较新的时间。
 */
export function selectCindyDatabases(appData = defaultCindyAppData()) {
  const found = [];
  for (const name of CINDY_PROFILE_NAMES) {
    const dir = join(appData, name);
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const file of names.filter((n) => DATABASE.test(n))) {
      const db = join(dir, file);
      if (!isFile(db)) continue;
      found.push({ db, profile: dir, writtenMs: Math.max(modifiedMs(db), modifiedMs(`${db}-wal`)) });
    }
  }
  return found.sort((a, b) => b.writtenMs - a.writtenMs);
}

/** 每个数据目录各取最近写入的那个库（主库），按最近写入从新到旧排；同目录里旧的空库、本地库不算。 */
export function selectProfileMainDatabases(appData = defaultCindyAppData()) {
  const seen = new Set();
  return selectCindyDatabases(appData).filter(({ profile }) => !seen.has(profile) && seen.add(profile));
}

/**
 * 确定性的本机回收根目录（不依赖 SSH 与桌面 GUI 可能漂移的 TMPDIR）。
 * 优先落到最近活跃的 CindyGlobal / Cindy 数据目录下的 worktree-recycle。
 */
export function resolveRecycleRoot({ platform = process.platform, env = process.env, home = homedir(), appData } = {}) {
  const base = appData ?? defaultCindyAppData(platform, env, home);
  const dbs = selectProfileMainDatabases(base);
  if (dbs.length > 0) return join(dbs[0].profile, 'worktree-recycle');
  for (const name of ['CindyGlobal', 'Cindy']) {
    const candidate = join(base, name);
    if (existsSync(candidate)) return join(candidate, 'worktree-recycle');
  }
  return join(base, 'CindyGlobal', 'worktree-recycle');
}

/**
 * 本机所有 Cindy 数据目录下的恢复包目录（`<目录>/worktree-recycle/patrol-recovery`），正在写的排第一。
 * 换版后旧目录不再接收新包，但旧包仍要按保留期清掉，所以统计体积和清过期包都要覆盖全部目录。
 */
export function listRecoveryRoots({ platform = process.platform, env = process.env, home = homedir(), appData } = {}) {
  const base = appData ?? defaultCindyAppData(platform, env, home);
  const current = join(resolveRecycleRoot({ platform, env, home, appData: base }), 'patrol-recovery');
  const roots = [current];
  for (const name of ['CindyGlobal', 'Cindy']) {
    const candidate = join(base, name, 'worktree-recycle', 'patrol-recovery');
    if (!roots.includes(candidate) && existsSync(candidate)) roots.push(candidate);
  }
  return roots;
}
