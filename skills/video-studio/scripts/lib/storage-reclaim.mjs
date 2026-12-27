// 验收后工作副本预览清单与安全幂等回收（PraiseZhu/ai-workspace#752，SC4 & SC5）。
//
// 核心约束：
// 1. 仅在终验通过（acceptance/accept-<N>.json 与 build-accept 共用同一份结果）、获准回收、恢复已证实后，
//    处理预览清单内由工坊管理的独立临时副本。
// 2. 跳过 Git 受跟踪文件、软硬链接、路径替换、挂载变化、占位文件、同步/镜像/未知根、仍在制作或跨项目引用的素材及未知文件。
// 3. 独占锁覆盖逐项复查与删除；保留逐项进度日志，中断后重跑重查，第二次回收为零。
// 4. 不删云端，不靠重建 assets.json 掩盖缺失；分开报告文件逻辑长度与同卷可用量实测差值。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { verifyApprovalFile, verifyGate } from './approvals.mjs';
import {
  checkRemoteTimestampFresh,
  createReadbackChannel,
  isCloudPlaceholder,
  readDetachedRecoveryIndex,
  recoveryIndexDir,
  readLatestAcceptResult,
  validateSafeRelPath,
} from './archive-verify.mjs';
import { readOrders } from './audit.mjs';
import { computeScope, readFilm, readJsonFile, sha256File, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError, resolveStateDir } from './paths.mjs';
import {
  withStorageLock,
  withReservationLock,
  defaultIsWriterAlive,
  listStorageReservations,
  listStorageReservationsUnlocked,
  listStorageReservationsWithoutCallbacks,
  probeVolume,
} from './storage-preflight.mjs';

export const RECLAIM_PLAN_SCHEMA = 1;

const FORBIDDEN_ROOT_PATTERNS = [
  /(?:^|\/)Google\s*Drive(?:\b|[\s\-_(]|\/|$)/i,
  /(?:^|\/)CloudStorage(?:\/|$)/i,
  /(?:^|\/)Mobile Documents(?:\/|$)/i,
  /(?:^|\/)iCloud(?:\s+Drive)?(?:\b|[\s\-_(]|\/|$)/i,
  /(?:^|\/)Dropbox(?:\b|[\s\-_(]|\/|$)/i,
  /(?:^|\/)OneDrive(?:\b|[\s\-_(]|\/|$)/i,
  /(?:^|\/)Box(?:\s+Sync|\s+Drive)?(?:\/|$)/i,
  /(?:^|\/)(?:Nextcloud|ownCloud|Nutstore|Syncthing|pCloud\s*Drive|MEGA)(?:\b|[\s\-_(]|\/|$)/i,
  /(?:^|\/)\.claude(?:\/|$)/i,
  /(?:^|\/)\.local\/state(?:\/|$)/i,
  /(?:^|\/)Backups\.backupdb(?:\/|$)/i,
  /(?:^|\/)TimeMachine(?:\/|$)/i,
];

const RECLAIMABLE_PREFIXES = ['shots/', 'renders/', 'tmp/', 'edit/delivery', 'delivery/', 'edit/master', 'characters/', 'audio/'];
const PROTECTED_EXACT = new Set([
  'film.json',
  'shots.json',
  'bible.json',
  'orders.jsonl',
  'workers.jsonl',
  'pauses.jsonl',
  'assets.json',
  'storage-policy.json',
  'legacy-migration.json',
  '.gitignore',
]);
const PROTECTED_PREFIXES = ['approvals/', 'acceptance/', 'intent/', 'qc/', 'review/', 'prompts/', '.git/'];
const CHROME_PROFILE_RE = /^chrome-profile-(\d+)-[0-9a-f]+$/;
const SIDECAR_LOCK_SUFFIXES = ['.lock', '.editing', '.in-use', '.lck'];
const EDIT_LOCK_RE = /\.(lock|editing|in-use|lck)$/i;

function hasActiveSidecarLock(absPath) {
  return SIDECAR_LOCK_SUFFIXES.some((suffix) => lstatOrNull(`${absPath}${suffix}`) !== null);
}

function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function isProtectedPath(relPath) {
  if (PROTECTED_EXACT.has(relPath)) return true;
  if (PROTECTED_PREFIXES.some((p) => relPath.startsWith(p))) return true;
  if (/^refs\/photos\//i.test(relPath)) return true;
  if (relPath.endsWith('/.gitignore') || relPath === '.gitignore') return true;
  return false;
}

function isReclaimableScope(relPath) {
  if (isProtectedPath(relPath)) return false;
  return RECLAIMABLE_PREFIXES.some((p) => relPath.startsWith(p));
}

const SYNC_MARKER_FILES = ['.dropbox', '.dropbox.attr', '.onedrive', '.stfolder', '.owncloudsync.log'];
const LOCAL_FS_TYPES = new Set([
  'apfs', 'hfs', 'hfs+', 'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs',
  'tmpfs', 'overlay', 'overlayfs', 'ufs', 'exfat', 'msdos', 'vfat', 'ntfs', 'fat32',
]);

function hasSyncMarkerInAncestors(realDir) {
  let cur = resolve(realDir);
  while (true) {
    for (const marker of SYNC_MARKER_FILES) {
      if (lstatOrNull(join(cur, marker))) return { found: true, marker, dir: cur };
    }
    const parent = dirname(cur);
    if (parent === cur) return { found: false };
    cur = parent;
  }
}

function detectLocalFsType(realDir) {
  const args = process.platform === 'darwin' ? ['-Y', realDir] : ['-T', realDir];
  const res = spawnSync('df', args, { encoding: 'utf8', timeout: 5000 });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout.trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const parts = lines[lines.length - 1].trim().split(/\s+/);
  return parts[1] ? parts[1].toLowerCase() : null;
}

export function assertSafeFilmRoot(filmDir, { rootKind } = {}) {
  const abs = resolve(filmDir);
  if (rootKind !== undefined && rootKind !== null && String(rootKind).trim() !== '' && String(rootKind).trim().toLowerCase() !== 'local') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'UNSAFE_RECLAIM_ROOT',
      `拒绝在同步/镜像/串流/占位或未知根目录下回收：root_kind=${rootKind}`,
      { film_dir: abs, root_kind: rootKind },
    );
  }
  const st = lstatOrNull(abs);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'UNSAFE_RECLAIM_ROOT',
      `片子根目录不存在、为软链或不是目录：${abs}`,
      { film_dir: abs },
    );
  }
  const real = realpathSync(abs);
  const posixReal = real.replace(/\\/g, '/');
  for (const re of FORBIDDEN_ROOT_PATTERNS) {
    if (re.test(posixReal) || re.test(abs.replace(/\\/g, '/'))) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'UNSAFE_RECLAIM_ROOT',
        `片子根目录位于同步盘、备份或受保护运行态路径内，拒绝回收：${abs}`,
        { film_dir: abs, realpath: real },
      );
    }
  }
  const markerHit = hasSyncMarkerInAncestors(real);
  if (markerHit.found) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'UNSAFE_RECLAIM_ROOT',
      `片子目录或上层目录存在同步客户端标记（${markerHit.marker}），拒绝回收：${abs}`,
      { film_dir: abs, marker: markerHit.marker, marker_dir: markerHit.dir },
    );
  }
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const fsType = detectLocalFsType(real);
    if (!fsType || !LOCAL_FS_TYPES.has(fsType)) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'UNSAFE_RECLAIM_ROOT',
        `无法确认片子目录位于独立本地文件系统（fs_type=${fsType || 'unknown'}），拒绝回收：${abs}`,
        { film_dir: abs, fs_type: fsType || 'unknown' },
      );
    }
  }
  const filmJsonSt = lstatOrNull(join(abs, 'film.json'));
  if (!filmJsonSt || filmJsonSt.isSymbolicLink() || !filmJsonSt.isFile()) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'UNSAFE_RECLAIM_ROOT',
      `目录缺少工坊管理的 film.json，不是受管片子根：${abs}`,
      { film_dir: abs },
    );
  }
  return { abs, real, dev: st.dev };
}

// 检查片子根到目标文件的每一段：无软链、设备号不变。
function verifyPathChainNoSymlink(filmRoot, relPath, expectedDev) {
  const clean = validateSafeRelPath(relPath, '回收路径');
  const parts = clean.split('/');
  let cur = filmRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    const st = lstatOrNull(cur);
    if (!st) return { ok: false, code: 'FILE_MISSING', reason: `文件不存在：${clean}`, abs: cur };
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: i < parts.length - 1 ? 'PATH_REPLACED' : 'SYMLINK_FORBIDDEN',
        reason: i < parts.length - 1 ? `父目录被替换为软链：${parts.slice(0, i + 1).join('/')}` : `目标是软链：${clean}`,
        abs: cur,
      };
    }
    if (expectedDev !== undefined && expectedDev !== null && st.dev !== expectedDev) {
      return { ok: false, code: 'MOUNT_CHANGED', reason: `路径跨挂载点或挂载已变化：${clean}`, abs: cur };
    }
    if (i < parts.length - 1) {
      if (!st.isDirectory()) {
        return { ok: false, code: 'PATH_REPLACED', reason: `父路径不是目录：${clean}`, abs: cur };
      }
      for (const marker of SYNC_MARKER_FILES) {
        if (lstatOrNull(join(cur, marker))) {
          return {
            ok: false,
            code: 'UNSAFE_RECLAIM_ROOT',
            reason: `候选路径子目录存在同步客户端标记（${marker}），禁止回收：${parts.slice(0, i + 1).join('/')}`,
            abs: cur,
          };
        }
      }
    }
    if (i === parts.length - 1) {
      if (!st.isFile()) return { ok: false, code: 'NOT_REGULAR_FILE', reason: `不是普通文件：${clean}`, abs: cur };
      if (st.nlink > 1) {
        return { ok: false, code: 'HARDLINK_FORBIDDEN', reason: `硬链接文件（nlink=${st.nlink}），跳过回收：${clean}`, abs: cur };
      }
      return { ok: true, abs: cur, stat: st };
    }
  }
  return { ok: false, code: 'FILE_MISSING', reason: `路径无效：${clean}`, abs: join(filmRoot, clean) };
}

// 收集 Git 仓库中的受跟踪文件集合（若在 Git 仓内但 git 失败，fail-closed）
function listGitTrackedRelPaths(filmDir) {
  const probe = spawnSync('git', ['-C', filmDir, 'rev-parse', '--show-toplevel'], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000 });
  if (probe.error || probe.status !== 0) {
    if (!probe.error && probe.status === 128 && /not a git repository/i.test(probe.stderr)) {
      for (let dir = resolve(filmDir); ; dir = dirname(dir)) {
        if (lstatOrNull(join(dir, '.git'))) break;
        if (dir === dirname(dir)) return new Set();
      }
    }
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'GIT_CHECK_FAILED', '无法确认工作目录的 Git 状态');
  }
  const top = realpathSync(probe.stdout.trim());
  const filmReal = realpathSync(filmDir);
  const res = spawnSync('git', ['-C', top, 'ls-files', '-z'], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'GIT_CHECK_FAILED', 'git ls-files 执行失败，无法排除受跟踪文件');
  }
  const tracked = new Set();
  for (const item of res.stdout.split('\0')) {
    if (!item) continue;
    const abs = resolve(top, item);
    if (abs === filmReal || abs.startsWith(`${filmReal}/`) || abs.startsWith(`${filmReal}\\`)) {
      tracked.add(toPosixRel(filmReal, abs));
    }
  }
  return tracked;
}

function preloadRenderProfileStatuses(filmDir, isWriterAliveFn = defaultIsWriterAlive) {
  const map = new Map();
  const renderTmp = join(filmDir, 'tmp', 'render');
  if (!existsSync(renderTmp)) return map;
  const st = lstatOrNull(renderTmp);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return map;
  for (const shotEntry of readdirSync(renderTmp, { withFileTypes: true })) {
    if (!shotEntry.isDirectory()) continue;
    const shotDir = join(renderTmp, shotEntry.name);
    for (const entry of readdirSync(shotDir, { withFileTypes: true })) {
      const m = CHROME_PROFILE_RE.exec(entry.name);
      if (m && entry.isDirectory()) {
        map.set(`${shotEntry.name}/${entry.name}`, isWriterAliveFn({ pid: Number(m[1]) }));
      }
    }
  }
  return map;
}

function addNormalizedActivePath(rawPath, filmDir, filmReal, activePaths, activeAbsPaths) {
  const s = String(rawPath ?? '').trim();
  if (!s) return;
  const normRel = normalize(s).replace(/\\/g, '/').replace(/^\.\//, '');
  if (normRel && !isAbsolute(s) && !normRel.startsWith('../')) {
    activePaths.add(normRel);
  }
  const absCand = isAbsolute(s) ? resolve(s) : resolve(filmDir, s);
  activeAbsPaths.add(absCand);
  const relFromFilm = relative(resolve(filmDir), absCand).replace(/\\/g, '/');
  if (relFromFilm && !relFromFilm.startsWith('../') && relFromFilm !== '..' && !isAbsolute(relFromFilm)) {
    activePaths.add(relFromFilm);
  }
  try {
    if (existsSync(absCand)) {
      const realCand = realpathSync(absCand);
      activeAbsPaths.add(realCand);
      const relFromReal = relative(filmReal, realCand).replace(/\\/g, '/');
      if (relFromReal && !relFromReal.startsWith('../') && relFromReal !== '..' && !isAbsolute(relFromReal)) {
        activePaths.add(relFromReal);
      }
    }
  } catch {
    // ignore broken targets
  }
}

// 收集活跃制作占用：未收取订单、在跑渲染、编辑锁、活跃预留、排队任务
function collectActiveOccupation(
  filmDir,
  film,
  {
    env = process.env,
    queuedTasks = [],
    openWriters = [],
    isWriterAliveFn = defaultIsWriterAlive,
    preloadedReservations = null,
    preloadedRenderStatuses = null,
    noExternalCallbacks = false,
  } = {},
) {
  const activeShots = new Set();
  const activePaths = new Set();
  const activeAbsPaths = new Set();
  const activeShas = new Set();
  const blockers = [];
  const filmReal = realpathSync(filmDir);

  // 1. orders.jsonl 中未收取且未失败的在途单
  const orders = readOrders(filmDir);
  const settled = new Set(
    orders
      .filter((o) => o.type === 'collect' || o.source === 'collect' || o.type === 'fail')
      .map((o) => o.order_id),
  );
  for (const o of orders) {
    if (o.type === 'order' && !settled.has(o.order_id)) {
      if (o.shot) activeShots.add(String(o.shot));
      if (o.input_sha) activeShas.add(String(o.input_sha).toLowerCase());
      for (const rs of Array.isArray(o.ref_shas) ? o.ref_shas : []) activeShas.add(String(rs).toLowerCase());
      blockers.push(`未收取订单 ${o.order_id}（镜头 ${o.shot || '未知'}）`);
    }
  }

  // 2. 在跑的代码渲染
  const renderTmp = join(filmDir, 'tmp', 'render');
  if (existsSync(renderTmp)) {
    const st = lstatOrNull(renderTmp);
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      for (const shotEntry of readdirSync(renderTmp, { withFileTypes: true })) {
        if (!shotEntry.isDirectory()) continue;
        const shotDir = join(renderTmp, shotEntry.name);
        for (const entry of readdirSync(shotDir, { withFileTypes: true })) {
          const m = CHROME_PROFILE_RE.exec(entry.name);
          if (m && entry.isDirectory()) {
            const key = `${shotEntry.name}/${entry.name}`;
            const status = preloadedRenderStatuses?.has(key)
              ? preloadedRenderStatuses.get(key)
              : noExternalCallbacks
                ? 'unknown'
                : isWriterAliveFn({ pid: Number(m[1]) });
            if (status !== 'dead') {
              activeShots.add(shotEntry.name);
              blockers.push(`镜头 ${shotEntry.name} 渲染写入者状态为 ${status}（pid=${m[1]}）`);
            }
          }
        }
      }
    }
  }

  // 3. 活跃空间预留（同一片子目录）
  const { reservations } = preloadedReservations
    ? { reservations: preloadedReservations }
    : listStorageReservations({ env, isWriterAliveFn });
  for (const r of reservations) {
    if (r.writer_status === 'dead') continue;
    let rReal = r.film_dir;
    try {
      if (r.film_dir && existsSync(r.film_dir)) rReal = realpathSync(r.film_dir);
    } catch {
      // keep raw
    }
    if (r.film_codename === film.codename || rReal === filmReal) {
      blockers.push(`活跃空间预留 ${r.task_key}（writer=${r.writer_status}）`);
    }
  }

  // 4. 外部传入的排队任务 / 重试 / 打开的编辑写入者（统一规范化相对路径、绝对路径与含 .. 路径）
  for (const q of queuedTasks || []) {
    if (!q) continue;
    if (typeof q === 'string') addNormalizedActivePath(q, filmDir, filmReal, activePaths, activeAbsPaths);
    else {
      if (q.path) addNormalizedActivePath(q.path, filmDir, filmReal, activePaths, activeAbsPaths);
      if (q.shot) activeShots.add(String(q.shot));
      if (q.sha256) activeShas.add(String(q.sha256).toLowerCase());
      if (q.status === 'unknown') blockers.push(`排队任务状态不明：${q.id || q.path || 'unknown'}`);
    }
  }
  for (const w of openWriters || []) {
    if (!w) continue;
    if (typeof w === 'string') addNormalizedActivePath(w, filmDir, filmReal, activePaths, activeAbsPaths);
    else {
      if (w.path) addNormalizedActivePath(w.path, filmDir, filmReal, activePaths, activeAbsPaths);
      if (w.sha256) activeShas.add(String(w.sha256).toLowerCase());
      if (w.unknown === true) blockers.push(`写入占用状态不明：${w.path || 'unknown'}`);
    }
  }

  return { activeShots, activePaths, activeAbsPaths, activeShas, blockers };
}

function lstatCheckedCrossRef(p) {
  try {
    return lstatSync(p);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'CROSS_REF_SCAN_FAILED',
      `无法读取跨项目引用路径（${err?.code || err?.message || 'stat error'}）：${p}`,
      { path: p, error_code: err?.code || null },
    );
  }
}

// 扫描其他项目目录，提取被跨项目引用的路径与 sha256
function collectCrossProjectReferences(selfFilmDir, otherFilmDirs = []) {
  const selfReal = realpathSync(selfFilmDir);
  const refShas = new Set();
  const refAbsPaths = new Set();
  const refRelHints = new Set();

  function scanValue(val, baseDir) {
    if (!val) return;
    if (typeof val === 'string') {
      const s = val.trim();
      if (/^[0-9a-f]{64}$/i.test(s)) {
        refShas.add(s.toLowerCase());
        return;
      }
      if (s.includes('/') && !s.startsWith('http://') && !s.startsWith('https://')) {
        const candidateAbs = resolve(baseDir, s);
        refAbsPaths.add(candidateAbs);
        try {
          if (existsSync(candidateAbs)) refAbsPaths.add(realpathSync(candidateAbs));
        } catch {
          // ignore
        }
        refRelHints.add(s.replace(/^\.\//, ''));
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const x of val) scanValue(x, baseDir);
      return;
    }
    if (typeof val === 'object') {
      for (const v of Object.values(val)) scanValue(v, baseDir);
    }
  }

  const scannedDirs = new Set();
  const explicitList = Array.isArray(otherFilmDirs) ? otherFilmDirs.filter(Boolean) : [];
  for (const rawOther of explicitList) {
    const absOther = resolve(rawOther);
    const st = lstatOrNull(absOther);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CROSS_REF_SCAN_FAILED',
        `跨项目引用核对失败：指定项目目录不存在、为软链或不可读（${absOther}）`,
        { other_film_dir: absOther },
      );
    }
    const otherReal = realpathSync(absOther);
    if (otherReal !== selfReal) scannedDirs.add(otherReal);
  }

  // 默认自动扫描同级父目录下的其他片子目录（含 film.json），避免遗漏未显式传 --other-films 的兄弟项目；
  // 遇到无法列举（如父目录 EACCES）、无法探测兄弟目录（如 0600 导致 EACCES）或软链/非普通 film.json，一律 fail-closed 拒收，不得静默跳过。
  const parentDir = dirname(selfReal);
  const parentSt = lstatCheckedCrossRef(parentDir);
  if (parentSt && parentSt.isDirectory() && !parentSt.isSymbolicLink()) {
    let entries;
    try {
      entries = readdirSync(parentDir, { withFileTypes: true });
    } catch (err) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'CROSS_REF_SCAN_FAILED',
        `无法列举同级父目录以核对跨项目引用（${err?.code || err?.message || 'readdir error'}）：${parentDir}`,
        { parent_dir: parentDir, error_code: err?.code || null },
      );
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const cand = join(parentDir, entry.name);
      const fjPath = join(cand, 'film.json');
      const fj = lstatCheckedCrossRef(fjPath);
      if (!fj) continue;
      if (fj.isSymbolicLink() || !fj.isFile()) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CROSS_REF_SCAN_FAILED',
          `同级项目目录包含软链或非普通 film.json，无法安全核对跨项目引用：${fjPath}`,
          { other_film_dir: cand },
        );
      }
      const candReal = realpathSync(cand);
      if (candReal !== selfReal) scannedDirs.add(candReal);
    }
  }

  for (const otherReal of scannedDirs) {
    const editSubSt = lstatCheckedCrossRef(join(otherReal, 'edit'));
    if (editSubSt && (editSubSt.isSymbolicLink() || !editSubSt.isDirectory())) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'CROSS_REF_SCAN_FAILED', `其他项目 edit 目录为软链或异常路径，无法安全核对跨项目引用：${join(otherReal, 'edit')}`);
    }
    for (const rel of ['film.json', 'shots.json', 'bible.json', 'edit/edl.json']) {
      const p = join(otherReal, rel);
      const st = lstatCheckedCrossRef(p);
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'CROSS_REF_SCAN_FAILED', `其他项目引用文件为软链或非普通文件，拒绝跳过核对：${p}`);
      }
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        scanValue(parsed, otherReal);
        if (dirname(p) !== otherReal) scanValue(parsed, dirname(p));
      } catch {
        // 无法读取其他项目引用时保守记录，不静默忽略
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'CROSS_REF_SCAN_FAILED', `无法核对跨项目引用文件：${p}`);
      }
    }
    const ordersPath = join(otherReal, 'orders.jsonl');
    const ost = lstatCheckedCrossRef(ordersPath);
    if (ost) {
      if (ost.isSymbolicLink() || !ost.isFile()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'CROSS_REF_SCAN_FAILED', `其他项目订单文件为软链或非普通文件，拒绝跳过核对：${ordersPath}`);
      }
      for (const line of readFileSync(ordersPath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          scanValue(JSON.parse(line), otherReal);
        } catch {
          throw new VsError(EXIT_CODES.CHECK_FAILED, 'CROSS_REF_SCAN_FAILED', `无法解析其他项目订单引用：${ordersPath}`);
        }
      }
    }
  }
  return { refShas, refAbsPaths, refRelHints, scannedDirs: [...scannedDirs].sort() };
}

function walkFilmWorkspace(filmDir) {
  const entries = [];
  function walk(absDir) {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const abs = join(absDir, entry.name);
      const rel = toPosixRel(filmDir, abs);
      if (entry.isSymbolicLink()) {
        entries.push({ abs, rel, isSymlink: true, isDir: false });
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      entries.push({ abs, rel, isSymlink: false, isDir: false });
    }
  }
  walk(filmDir);
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return entries;
}

function checkOpenFileHandles(absPath) {
  const real = existsSync(absPath) ? realpathSync(absPath) : resolve(absPath);
  const res = spawnSync('lsof', ['-F', 'pfn', '--', real], { encoding: 'utf8', timeout: 3000 });
  if (!res.error) {
    if (res.status === 0 && res.stdout.trim()) {
      return { busy: true, reason: `文件正被进程占用（lsof 检测到打开句柄）：${real}` };
    }
    if (res.status === 1 && !res.stderr.trim()) {
      return { busy: false };
    }
    return { busy: true, reason: `lsof 探测异常（status=${res.status}），无法确认文件未被打开：${real}` };
  }
  if (res.error.code === 'ENOENT' && process.platform === 'linux' && existsSync('/proc')) {
    try {
      for (const proc of readdirSync('/proc')) {
        if (!/^\d+$/.test(proc)) continue;
        const fdDir = `/proc/${proc}/fd`;
        let fds;
        try { fds = readdirSync(fdDir); } catch { continue; }
        for (const fd of fds) {
          try {
            if (realpathSync(join(fdDir, fd)) === real) {
              return { busy: true, reason: `文件正被进程 pid=${proc} 打开：${real}` };
            }
          } catch {
            // ignore closed fd
          }
        }
      }
      return { busy: false };
    } catch {
      return { busy: true, reason: `无法检查 /proc 打开句柄，保留本地副本：${real}` };
    }
  }
  return { busy: true, reason: `无法确认文件是否正被进程打开（${res.error.message}），保留本地副本` };
}

function verifyCurrentMeta(objectId, expected, meta) {
  const expFolder = (expected.remote || expected).target_folder;
  const expVer = String((expected.remote || expected).version ?? '').trim();
  const actVer = String(meta?.version ?? '').trim();
  if (!meta || meta.exists !== true) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_MISSING', `远端对象不存在：${objectId}`);
  }
  if (meta.placeholder || meta.stub || meta.cloud_only) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'PLACEHOLDER_REMOTE', '远端对象是占位文件');
  }
  if (meta.trashed === true) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_TRASHED', `远端对象已进回收站：${objectId}`);
  }
  if (meta.trashed !== false) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_STATE_UNKNOWN', `远端非回收站状态未证实：${objectId}`);
  }
  if (meta.readable !== true || meta.permissions_ok !== true) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_UNREADABLE', `远端对象不可读或权限不足：${objectId}`);
  }
  if (meta.target_folder !== expFolder || meta.service !== 'google-drive') {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_TARGET_MISMATCH', '远端服务、位置或实体状态发生变化');
  }
  if (!expVer || !actVer) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_REMOTE_VERSION', `远端版本缺失（${objectId}）`);
  }
  if (actVer !== expVer) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_VERSION_MISMATCH', `远端版本已变更（预期 ${expVer}，实际 ${actVer}）`);
  }
  if (meta.size === null || meta.size === undefined || Number(meta.size) !== Number(expected.size)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_META_MISMATCH', `远端元数据大小与恢复索引不符（${meta.size}/${expected.size}）`);
  }
  if (expected.md5 && (!meta.md5 || String(meta.md5).toLowerCase() !== String(expected.md5).toLowerCase())) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_META_MISMATCH', `远端元数据 md5 与恢复索引不符（${meta.md5}/${expected.md5}）`);
  }
  const fresh = checkRemoteTimestampFresh(meta.checked_at ?? meta.fetched_at, `远端对象(${objectId})`);
  if (!fresh.ok) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, fresh.code, fresh.reason);
  }
}

function verifyCurrentBytes(channel, objectId, expected, meta) {
  verifyCurrentMeta(objectId, expected, meta);
  const bytes = channel.readRemoteBytes(objectId);
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  const actualMd5 = createHash('md5').update(bytes).digest('hex');
  if (
    bytes.length !== expected.size ||
    actualSha !== expected.sha256 ||
    (expected.md5 && actualMd5 !== String(expected.md5).toLowerCase()) ||
    (meta.md5 && actualMd5 !== String(meta.md5).toLowerCase())
  ) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REMOTE_CONTENT_CHANGED', '回读内容与恢复索引或远端元数据不一致');
  }
}

function checkRemoteEntryAlive(channel, indexEntry, volumeById, { readBytes = true } = {}) {
  if (!channel) {
    return { ok: false, code: 'REMOTE_CHANNEL_MISSING', reason: '缺少远端复核通道，无法确认远端状态' };
  }
  try {
    if (indexEntry.packaging === 'volume_member') {
      const parts = volumeById.get(indexEntry.remote?.volume_id) || [];
      if (!parts.length) {
        return { ok: false, code: 'VOLUME_INCOMPLETE', reason: `恢复索引缺少分卷记录：${indexEntry.remote?.volume_id}` };
      }
      for (const p of parts) {
        const meta = channel.statRemote(p.object_id);
        if (readBytes) {
          verifyCurrentBytes(channel, p.object_id, p, meta);
        } else {
          verifyCurrentMeta(p.object_id, p, meta);
        }
      }
      return { ok: true };
    }
    const oid = indexEntry.remote?.object_id;
    const meta = channel.statRemote(oid);
    if (readBytes) {
      verifyCurrentBytes(channel, oid, indexEntry, meta);
    } else {
      verifyCurrentMeta(oid, indexEntry, meta);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, code: err?.ruleCode || 'REMOTE_CHECK_FAILED', reason: err?.message || '远端复核失败' };
  }
}

function assertReclaimPreconditions(
  filmDir,
  { index, indexPath, env = process.env, configPath, rootKind, allowReclaimedCoveredFiles = false } = {},
) {
  const rootInfo = assertSafeFilmRoot(filmDir, { rootKind });
  const film = readFilm(rootInfo.abs);

  // 1. 终验必须通过（与 build-accept 复用同一份 acceptance/accept-<N>.json）
  const acceptRes = readLatestAcceptResult(rootInfo.abs);
  if (!acceptRes || acceptRes.verdict !== 'pass') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'ACCEPT_NOT_PASSED',
      acceptRes
        ? `终验未通过（${acceptRes.file}，verdict=${acceptRes.verdict}），禁止回收本地工作副本`
        : '尚未完成并通过交片终验（acceptance/accept-<N>.json），禁止回收本地工作副本',
    );
  }
  if (acceptRes.codename !== film.codename) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'ACCEPT_CODENAME_MISMATCH', '终验记录与片子代号不符');
  }

  // 2. 核对关卡 3 签名仍有效且不是只留本机（执行/重试阶段允许已被本次回收移走的交付文件缺席，仍验签名、副本、防回滚与范围指纹）
  let g3;
  if (allowReclaimedCoveredFiles && acceptRes.g3?.approval_file) {
    g3 = verifyApprovalFile(rootInfo.abs, join(rootInfo.abs, acceptRes.g3.approval_file), {
      gate: 'g3',
      env,
      configPath,
      checkCoveredFiles: false,
      checkScope: false,
    });
    const currentScope = computeScope(rootInfo.abs).scope_sha256;
    if (g3.payload?.scope_sha256 && g3.payload.scope_sha256 !== currentScope) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'SCOPE_MISMATCH',
        `片子范围指纹已变化（g3=${g3.payload.scope_sha256}，当前=${currentScope}），中止回收`,
      );
    }
  } else {
    g3 = verifyGate(rootInfo.abs, 'g3', { env, configPath, checkScope: true });
  }
  if (g3.payload?.archive === 'local') {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'LOCAL_ONLY_ARCHIVE',
      '关卡 3 已签只留本机（archive=local），本地副本是唯一副本，禁止回收',
    );
  }
  if (acceptRes.g3?.version && acceptRes.g3.version !== g3.version) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'ACCEPT_STALE',
      `终验绑定关卡 3 v${acceptRes.g3.version}，当前已变为 v${g3.version}，须重跑终验后才可回收`,
    );
  }

  // 3. 核对脱离工作目录的恢复索引且已通过恢复核验
  if (index || !indexPath) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RECOVERY_INDEX_UNBOUND', '回收必须使用独立核验登记的索引文件');
  }
  const { data: loadedIndex, abs } = readDetachedRecoveryIndex(indexPath);
  const idxDir = recoveryIndexDir(film.codename, { env });
  const name = `${loadedIndex.manifest_id}.json`;
  const digest = createHash('sha256').update(JSON.stringify(loadedIndex)).digest('hex');
  const receipt = join(idxDir, 'verified', name);
  if (basename(name) !== name || abs !== resolve(idxDir, name) || !lstatOrNull(receipt)?.isFile()) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RECOVERY_INDEX_UNBOUND', '索引未登记或路径不符');
  }
  const verified = readJsonFile(receipt, '独立核验记录');
  if (verified.root !== rootInfo.real || verified.digest !== digest ||
      loadedIndex.accept_record?.file !== acceptRes.file || loadedIndex.g3_version !== g3.version) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RECOVERY_INDEX_UNBOUND', '恢复索引与当前项目、验收记录或核验摘要不符');
  }
  if (loadedIndex.restore_verified !== true) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RESTORE_NOT_VERIFIED', '归档尚未完成独立回读与隔离恢复验证，禁止回收');
  }
  if (loadedIndex.codename !== film.codename) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RECOVERY_INDEX_MISMATCH', '恢复索引代号与片子不符');
  }
  if (loadedIndex.g3_version && loadedIndex.g3_version !== g3.version) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'RECOVERY_INDEX_STALE', '恢复索引绑定的关卡 3 版本已过期');
  }

  return { rootInfo, film, acceptRes, g3, recoveryIndex: loadedIndex };
}

function buildVolumeMap(recoveryIndex) {
  const map = new Map();
  for (const v of recoveryIndex.volumes || []) {
    if (!map.has(v.volume_id)) map.set(v.volume_id, []);
    map.get(v.volume_id).push(v);
  }
  return map;
}

function evaluateOneFile({
  rel,
  rootInfo,
  trackedSet,
  indexByPath,
  volumeById,
  occupation,
  crossRefs,
  channel,
}) {
  if (isProtectedPath(rel)) {
    return { eligible: false, code: 'PROTECTED_METADATA', reason: '受保护的工坊控制或元数据文件' };
  }
  if (isCloudPlaceholder(rel)) {
    return { eligible: false, code: 'PLACEHOLDER_FILE', reason: '云端占位文件，跳过回收' };
  }
  if (EDIT_LOCK_RE.test(rel)) {
    return { eligible: false, code: 'IN_USE_OR_RACE', reason: '编辑锁或占用标记文件，跳过回收' };
  }

  const chain = verifyPathChainNoSymlink(rootInfo.abs, rel, rootInfo.dev);
  if (!chain.ok) {
    return { eligible: false, code: chain.code, reason: chain.reason };
  }

  // 外层仓库的 ls-files 不包含嵌套仓库及子模块内的文件。
  for (let dir = dirname(chain.abs); dir !== rootInfo.abs && dir !== dirname(dir); dir = dirname(dir)) {
    if (lstatOrNull(join(dir, '.git'))) {
      return { eligible: false, code: 'GIT_TRACKED', reason: '嵌套 Git 工作区，保留全部文件' };
    }
  }
  if (trackedSet.has(rel)) {
    return { eligible: false, code: 'GIT_TRACKED', reason: 'Git 受跟踪文件，禁止回收' };
  }

  if (!isReclaimableScope(rel)) {
    return { eligible: false, code: 'UNKNOWN_FILE', reason: '不在工坊可回收工作副本范围内（未知文件），跳过回收' };
  }

  const idxEntry = indexByPath.get(rel);
  if (!idxEntry) {
    return { eligible: false, code: 'NOT_IN_VERIFIED_ARCHIVE', reason: '不在已证实可恢复的归档清单内，保留本地副本' };
  }

  // 检查是否在制作中或存在编辑锁
  if (occupation.blockers.length > 0) {
    return { eligible: false, code: 'IN_USE_OR_RACE', reason: `项目存在活跃占用：${occupation.blockers[0]}` };
  }
  const shotMatch = rel.match(/^shots\/([^/]+)\//);
  if (shotMatch && occupation.activeShots.has(shotMatch[1])) {
    return { eligible: false, code: 'IN_USE_OR_RACE', reason: `镜头 ${shotMatch[1]} 仍在制作中` };
  }
  const realTarget = realpathSync(chain.abs);
  if (
    occupation.activePaths.has(rel) ||
    occupation.activeAbsPaths?.has(chain.abs) ||
    occupation.activeAbsPaths?.has(realTarget) ||
    hasActiveSidecarLock(chain.abs)
  ) {
    return { eligible: false, code: 'IN_USE_OR_RACE', reason: `文件正在使用或处于编辑锁定：${rel}` };
  }

  // 计算实际内容摘要并比对恢复索引
  const actualSha = sha256File(chain.abs);
  if (chain.stat.size !== idxEntry.size || actualSha !== idxEntry.sha256) {
    return {
      eligible: false,
      code: 'CONTENT_CHANGED',
      reason: `本地文件与已验证归档清单内容不一致（size=${chain.stat.size}/${idxEntry.size}），保留本地副本`,
    };
  }

  if (occupation.activeShas.has(actualSha)) {
    return { eligible: false, code: 'IN_USE_OR_RACE', reason: '文件内容被在途任务引用，跳过回收' };
  }

  // 检查跨项目引用
  const realFile = realpathSync(chain.abs);
  if (crossRefs.refShas.has(actualSha) || crossRefs.refAbsPaths.has(chain.abs) || crossRefs.refAbsPaths.has(realFile)) {
    return { eligible: false, code: 'CROSS_PROJECT_REFERENCED', reason: '被其他项目引用，保留本地副本' };
  }

  // 复核远端版本、可访问性与非回收站状态
  const remoteCheck = checkRemoteEntryAlive(channel, idxEntry, volumeById);
  if (!remoteCheck.ok) {
    return { eligible: false, code: remoteCheck.code, reason: remoteCheck.reason };
  }

  return {
    eligible: true,
    candidate: {
      path: rel,
      size: chain.stat.size,
      sha256: actualSha,
      ino: chain.stat.ino,
      dev: chain.stat.dev,
      mtime_ms: Math.floor(chain.stat.mtimeMs),
      category: idxEntry.category,
      remote_object_id: idxEntry.remote?.object_id || null,
      remote_volume_id: idxEntry.remote?.volume_id || null,
      remote_version: idxEntry.remote?.version || null,
    },
  };
}

// ---------- 1. 只读预览回收清单 ----------

function reclaimPlanId(index, candidates) {
  const hash = createHash('sha256').update(JSON.stringify({ index, candidates })).digest('hex');
  return 'reclaim-' + hash.slice(0, 24);
}

export function previewReclaim(
  filmDir,
  {
    index,
    indexPath,
    channel,
    readbackDir,
    remoteState,
    remoteStatePath,
    networkAvailable = true,
    otherFilmDirs = [],
    queuedTasks = [],
    openWriters = [],
    rootKind,
    env = process.env,
    configPath,
    isWriterAliveFn = defaultIsWriterAlive,
  } = {},
) {
  const { rootInfo, film, acceptRes, g3, recoveryIndex } = assertReclaimPreconditions(filmDir, {
    index,
    indexPath,
    env,
    configPath,
    rootKind,
  });

  const activeChannel =
    channel || createReadbackChannel({ filmDir: rootInfo.abs, readbackDir, remoteState, remoteStatePath, networkAvailable });

  const trackedSet = listGitTrackedRelPaths(rootInfo.abs);
  const occupation = collectActiveOccupation(rootInfo.abs, film, { env, queuedTasks, openWriters, isWriterAliveFn });
  const crossRefs = collectCrossProjectReferences(rootInfo.abs, otherFilmDirs);
  const indexByPath = new Map(recoveryIndex.entries.map((e) => [e.path, e]));
  const volumeById = buildVolumeMap(recoveryIndex);

  const candidates = [];
  const skipped = [];

  for (const item of walkFilmWorkspace(rootInfo.abs)) {
    const res = evaluateOneFile({
      rel: item.rel,
      rootInfo,
      trackedSet,
      indexByPath,
      volumeById,
      occupation,
      crossRefs,
      channel: activeChannel,
    });
    if (res.eligible) {
      candidates.push(res.candidate);
    } else if (res.code !== 'PROTECTED_METADATA') {
      skipped.push({ path: item.rel, code: res.code, reason: res.reason });
    }
  }

  return {
    ok: true,
    schema: RECLAIM_PLAN_SCHEMA,
    plan_id: reclaimPlanId(recoveryIndex, candidates),
    codename: film.codename,
    film_dir: rootInfo.abs,
    root_realpath: rootInfo.real,
    root_dev: rootInfo.dev,
    g3_version: g3.version,
    accept_record: { file: acceptRes.file, round: acceptRes.round, verdict: acceptRes.verdict },
    recovery_index_id: recoveryIndex.manifest_id,
    scanned_other_films: crossRefs.scannedDirs,
    created_at: new Date().toISOString(),
    candidates,
    skipped,
    candidate_count: candidates.length,
    skipped_count: skipped.length,
    total_candidate_logical_bytes: candidates.reduce((acc, c) => acc + c.size, 0),
  };
}

// ---------- 2. 独占锁与逐项进度日志 ----------

function withReclaimLock(filmDir, env, fn) {
  const lockBase = join(resolveStateDir({ env }), 'reclaim-locks');
  mkdirSync(lockBase, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(realpathSync(filmDir)).digest('hex').slice(0, 24);
  const lockDir = join(lockBase, `lock-${hash}`);
  return withStorageLock(lockDir, fn, { waitMs: 0, busyCode: 'IN_USE_OR_RACE' });
}

function progressJournalPath(planId, env) {
  const dir = join(resolveStateDir({ env }), 'reclaim-progress');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safeId = String(planId).replace(/[^A-Za-z0-9._-]/g, '_');
  return join(dir, `${safeId}.jsonl`);
}

function readProgressJournal(journalPath) {
  const map = new Map();
  const st = lstatOrNull(journalPath);
  if (!st) return map;
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'SYMLINK_FORBIDDEN', `进度日志不是普通文件：${journalPath}`);
  }
  for (const line of readFileSync(journalPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row && typeof row.path === 'string' && row.status === 'reclaimed') {
      map.set(row.path, row);
    }
  }
  return map;
}

function appendProgressRow(journalPath, row) {
  const fd = openSync(
    journalPath,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW || 0),
    0o600,
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'HARDLINK_FORBIDDEN', `进度日志异常：${journalPath}`);
    }
    writeSync(fd, `${JSON.stringify(row)}\n`);
  } finally {
    closeSync(fd);
  }
}

// ---------- 3. 幂等执行回收（逐项复查 + 分开报告逻辑长度与同卷实测差值） ----------

export function executeReclaim(
  filmDir,
  {
    plan,
    planPath,
    index,
    indexPath,
    approveReclaim = false,
    channel,
    readbackDir,
    remoteState,
    remoteStatePath,
    networkAvailable = true,
    otherFilmDirs = [],
    queuedTasks = [],
    openWriters = [],
    rootKind,
    probeFn,
    stopAfterCount = null,
    env = process.env,
    configPath,
    isWriterAliveFn = defaultIsWriterAlive,
  } = {},
) {
  if (approveReclaim !== true) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'RECLAIM_NOT_APPROVED',
      '回收工作副本必须显式获得批准（--approve-reclaim），未经批准不删除任何文件',
    );
  }
  const loadedPlan = plan || (planPath ? readJsonFile(resolve(planPath), '回收预览清单') : null);
  if (!loadedPlan || loadedPlan.schema !== RECLAIM_PLAN_SCHEMA || !Array.isArray(loadedPlan.candidates)) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_RECLAIM_PLAN', '缺少合法的回收预览清单（先运行 reclaim-preview）');
  }

  const { rootInfo, film, acceptRes, g3, recoveryIndex } = assertReclaimPreconditions(filmDir, {
    index,
    indexPath,
    env,
    configPath,
    rootKind,
    allowReclaimedCoveredFiles: true,
  });

  if (loadedPlan.codename !== film.codename) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PLAN_MISMATCH', '回收预览清单与当前片子代号不符');
  }
  if (loadedPlan.recovery_index_id !== recoveryIndex.manifest_id ||
      loadedPlan.plan_id !== reclaimPlanId(recoveryIndex, loadedPlan.candidates)) {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'PLAN_MISMATCH', '回收预览清单与恢复索引版本不符');
  }
  if (loadedPlan.root_dev !== rootInfo.dev || loadedPlan.root_realpath !== rootInfo.real) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'MOUNT_CHANGED',
      '回收前检测到工作目录挂载或真实路径已变化，中止回收',
      { expected_dev: loadedPlan.root_dev, actual_dev: rootInfo.dev },
    );
  }

  const activeChannel =
    channel || createReadbackChannel({ filmDir: rootInfo.abs, readbackDir, remoteState, remoteStatePath, networkAvailable });
  const effectiveOtherFilmDirs = [
    ...new Set([
      ...(Array.isArray(loadedPlan.scanned_other_films) ? loadedPlan.scanned_other_films : []),
      ...(Array.isArray(otherFilmDirs) ? otherFilmDirs : []),
    ].filter(Boolean)),
  ];

  return withReclaimLock(rootInfo.abs, env, () => {
    const beforeProbe = probeVolume(rootInfo.abs, { env, probeFn });
    const journalFile = progressJournalPath(loadedPlan.plan_id, env);
    const doneMap = readProgressJournal(journalFile);
    const indexByPath = new Map(recoveryIndex.entries.map((e) => [e.path, e]));
    const volumeById = buildVolumeMap(recoveryIndex);

    const reclaimed = [];
    const alreadyReclaimed = [];
    const skipped = [];
    let interrupted = false;

    for (const cand of loadedPlan.candidates) {
      let rel;
      try {
        rel = validateSafeRelPath(cand.path, '候选回收路径');
      } catch (err) {
        skipped.push({ path: String(cand.path || ''), code: err.ruleCode, reason: err.message });
        continue;
      }

      const absTarget = join(rootInfo.abs, rel);
      const existsNow = lstatOrNull(absTarget) !== null;
      if (doneMap.has(rel) && !existsNow) {
        alreadyReclaimed.push({ path: rel, previous_reclaimed_at: doneMap.get(rel).reclaimed_at });
        continue;
      }

      if (stopAfterCount !== null && reclaimed.length >= stopAfterCount) {
        interrupted = true;
        break;
      }

      // 逐项删前复查：根路径/挂载、软硬链接、inode/长度/sha256、Git、占用、跨项目引用与远端状态
      const curRootSt = lstatOrNull(rootInfo.abs);
      if (!curRootSt || curRootSt.isSymbolicLink() || curRootSt.dev !== loadedPlan.root_dev || realpathSync(rootInfo.abs) !== loadedPlan.root_realpath) {
        throw new VsError(EXIT_CODES.RULE_REJECTED, 'MOUNT_CHANGED', '执行期间工作目录挂载或真实路径发生变化，立即中止');
      }

      const trackedSet = listGitTrackedRelPaths(rootInfo.abs);
      const occupation = collectActiveOccupation(rootInfo.abs, film, { env, queuedTasks, openWriters, isWriterAliveFn });
      const crossRefs = collectCrossProjectReferences(rootInfo.abs, effectiveOtherFilmDirs);
      const check = evaluateOneFile({
        rel,
        rootInfo,
        trackedSet,
        indexByPath,
        volumeById,
        occupation,
        crossRefs,
        channel: activeChannel,
      });
      if (!check.eligible) {
        skipped.push({ path: rel, code: check.code, reason: check.reason });
        continue;
      }
      // 核对 inode 与预览清单一致（防删前被同名替换为另一文件）
      if (check.candidate.ino !== cand.ino) {
        skipped.push({ path: rel, code: 'PATH_REPLACED', reason: `文件 inode 已变化（${cand.ino} → ${check.candidate.ino}），跳过回收` });
        continue;
      }
      if (check.candidate.sha256 !== cand.sha256 || check.candidate.size !== cand.size) {
        skipped.push({ path: rel, code: 'CONTENT_CHANGED', reason: '文件内容相对预览清单已变化，跳过回收' });
        continue;
      }

      // 与写入预留共用原子锁：
      // 第 1a 阶段先跑完所有写入者存活探针（isWriterAliveFn 预留及 tmp/render）；
      // 第 1b 阶段再执行完整远端回读与末次元数据复核（确保探针期间任何远端变更都能检出）；
      // 第 2 阶段在零外部回调下紧邻 unlinkSync 重读预留目录（新增/变更预留保守判 unknown）并全量复核前置治理/Git/嵌套仓/同步标记/占位/占用/跨项目引用/lsof 句柄与路径/inode/sha256/旁车锁。
      const idxEntry = indexByPath.get(rel);
      const deleteOutcome = withReservationLock(env, (resRoot) => {
        // 1a. 先完成所有写入者存活回调
        const phase1Reservations = listStorageReservationsUnlocked(resRoot, { isWriterAliveFn }).reservations;
        const priorByTaskKey = new Map(phase1Reservations.map((r) => [r.task_key, r]));
        const preloadedRenderStatuses = preloadRenderProfileStatuses(rootInfo.abs, isWriterAliveFn);

        // 1b. 所有写入者回调结束后再完成远端完整回读与末次元数据复核
        const remoteFresh = checkRemoteEntryAlive(activeChannel, idxEntry, volumeById, { readBytes: true });
        if (!remoteFresh.ok) {
          return { skipped: true, code: remoteFresh.code, reason: remoteFresh.reason };
        }
        const metaStillOk = checkRemoteEntryAlive(activeChannel, idxEntry, volumeById, { readBytes: false });
        if (!metaStillOk.ok) {
          return { skipped: true, code: metaStillOk.code, reason: metaStillOk.reason };
        }

        // 2. 此后不再调用任何外部回调（noExternalCallbacks=true）：重读预留目录并全量复核前置治理、Git/嵌套仓、同步标记、占位、占用、跨项目引用、打开句柄、路径链、inode、sha256 与旁车锁
        const preloadedReservations = listStorageReservationsWithoutCallbacks(resRoot, priorByTaskKey);
        const lockedRootSt = lstatOrNull(rootInfo.abs);
        if (!lockedRootSt || lockedRootSt.isSymbolicLink() || lockedRootSt.dev !== loadedPlan.root_dev || realpathSync(rootInfo.abs) !== loadedPlan.root_realpath) {
          return { skipped: true, code: 'MOUNT_CHANGED', reason: '删前复核发现工作目录挂载或真实路径已变化，保留本地副本' };
        }
        try {
          assertReclaimPreconditions(filmDir, {
            index,
            indexPath,
            env,
            configPath,
            rootKind,
            allowReclaimedCoveredFiles: true,
          });
        } catch (err) {
          return {
            skipped: true,
            code: err?.ruleCode || 'ACCEPT_NOT_PASSED',
            reason: err?.message || '删前复核终验、关卡 3 或恢复索引前提不再满足，保留本地副本',
          };
        }
        if (isCloudPlaceholder(rel)) {
          return { skipped: true, code: 'PLACEHOLDER_FILE', reason: '删前复核命中占位文件，保留本地副本' };
        }
        let lockedTracked;
        try {
          lockedTracked = listGitTrackedRelPaths(rootInfo.abs);
        } catch (err) {
          return { skipped: true, code: err?.ruleCode || 'GIT_CHECK_FAILED', reason: err?.message || '删前复核 Git 状态失败，保留本地副本' };
        }
        if (lockedTracked.has(rel)) {
          return { skipped: true, code: 'GIT_TRACKED', reason: '删前复核发现文件已受 Git 跟踪，禁止回收' };
        }

        const lockedOcc = collectActiveOccupation(rootInfo.abs, film, {
          env,
          queuedTasks,
          openWriters,
          preloadedReservations,
          preloadedRenderStatuses,
          noExternalCallbacks: true,
        });
        if (lockedOcc.blockers.length > 0) {
          return { skipped: true, code: 'IN_USE_OR_RACE', reason: `删前复核发现活跃写入或占用：${lockedOcc.blockers[0]}` };
        }
        const lockedCross = collectCrossProjectReferences(rootInfo.abs, effectiveOtherFilmDirs);
        const handleCheck = checkOpenFileHandles(absTarget);
        if (handleCheck.busy) {
          return { skipped: true, code: 'IN_USE_OR_RACE', reason: handleCheck.reason };
        }
        const latest = verifyPathChainNoSymlink(rootInfo.abs, rel, rootInfo.dev);
        if (!latest.ok) {
          return { skipped: true, code: latest.code, reason: latest.reason };
        }
        const realLatest = realpathSync(latest.abs);
        const shotMatch = rel.match(/^shots\/([^/]+)\//);
        if (
          (shotMatch && lockedOcc.activeShots.has(shotMatch[1])) ||
          lockedOcc.activePaths.has(rel) ||
          lockedOcc.activeAbsPaths.has(latest.abs) ||
          lockedOcc.activeAbsPaths.has(realLatest) ||
          lockedOcc.activeShas.has(cand.sha256)
        ) {
          return { skipped: true, code: 'IN_USE_OR_RACE', reason: `删前复核发现文件正在使用：${rel}` };
        }
        for (let anc = dirname(latest.abs); anc !== rootInfo.abs && anc !== dirname(anc); anc = dirname(anc)) {
          if (lstatOrNull(join(anc, '.git'))) {
            return { skipped: true, code: 'GIT_TRACKED', reason: '删前复核发现嵌套 Git 工作区，保留本地副本' };
          }
        }
        if (latest.stat.ino !== cand.ino || latest.stat.size !== cand.size || sha256File(latest.abs) !== cand.sha256 ||
            hasActiveSidecarLock(latest.abs)) {
          return { skipped: true, code: 'PATH_REPLACED', reason: '回读期间文件或占用状态改变，保留本地副本' };
        }
        if (lockedCross.refShas.has(cand.sha256) || lockedCross.refAbsPaths.has(latest.abs) || lockedCross.refAbsPaths.has(realLatest)) {
          return { skipped: true, code: 'CROSS_PROJECT_REFERENCED', reason: '删前复核发现被其他项目引用，保留本地副本' };
        }
        unlinkSync(latest.abs);
        return { skipped: false };
      });
      if (deleteOutcome.skipped) {
        skipped.push({ path: rel, code: deleteOutcome.code, reason: deleteOutcome.reason });
        continue;
      }
      const row = {
        schema: 1,
        plan_id: loadedPlan.plan_id,
        path: rel,
        status: 'reclaimed',
        logical_bytes: check.candidate.size,
        sha256: check.candidate.sha256,
        remote_object_id: check.candidate.remote_object_id,
        remote_volume_id: check.candidate.remote_volume_id,
        reclaimed_at: new Date().toISOString(),
      };
      appendProgressRow(journalFile, row);
      doneMap.set(rel, row);
      reclaimed.push(row);
    }

    const afterProbe = probeVolume(rootInfo.abs, { env, probeFn });
    const logicalBytesReclaimed = reclaimed.reduce((acc, r) => acc + r.logical_bytes, 0);
    const volumeFreeDeltaBytes = afterProbe.volume_free_bytes - beforeProbe.volume_free_bytes;

    return {
      ok: !interrupted,
      code: interrupted ? 'RECLAIM_INTERRUPTED' : 'RECLAIM_DONE',
      plan_id: loadedPlan.plan_id,
      codename: film.codename,
      g3_version: g3.version,
      accept_record: { file: acceptRes.file, round: acceptRes.round, verdict: acceptRes.verdict },
      recovery_index_id: recoveryIndex.manifest_id,
      interrupted,
      reclaimed_count: reclaimed.length,
      already_reclaimed_count: alreadyReclaimed.length,
      skipped_count: skipped.length,
      reclaimed,
      already_reclaimed: alreadyReclaimed,
      skipped,
      // 分开报告文件逻辑长度与同卷实测可用量差值（共享块、快照与并发写入可能使实测差值为零或为负）
      logical_bytes_reclaimed: logicalBytesReclaimed,
      volume_free_before_bytes: beforeProbe.volume_free_bytes,
      volume_free_after_bytes: afterProbe.volume_free_bytes,
      volume_free_delta_bytes: volumeFreeDeltaBytes,
      volume_id: beforeProbe.volume_id,
      pool_id: beforeProbe.pool_id,
      delta_note: '文件逻辑长度与同卷可用量实测差值分开报告；共享块（APFS 克隆）、快照或并发写入可能使实测差值为零或为负。',
      progress_journal: journalFile,
    };
  });
}
