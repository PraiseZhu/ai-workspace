import { spawnSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
} from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  delimiter as pathDelimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { serializeApprovalDoc, signingInput } from './approvals.mjs';
import {
  readFilm,
  readJsonFile,
  sha256Buffer,
  sha256File,
  sha256Json,
} from './film.mjs';
import {
  EXIT_CODES,
  SKILL_ROOT,
  VsError,
  expandHome,
  loadLocalValues,
  parseCliArgs,
  resolveStateDir,
  resolveVideoApprovalsDir,
  resolveVideoLibraryDir,
} from './paths.mjs';
import { blockRehearsalNetwork } from './rehearse-offline.mjs';
import {
  collectForbiddenRoots,
  createIsolatedCopyRoot,
  detectLegacyMigration,
  diffDirectorySnapshots,
  resolveScriptsState,
  snapshotDirectory,
} from './rehearse.mjs';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPTS_DIR = resolve(LIB_DIR, '..');
const DEFAULT_VS_BIN = join(DEFAULT_SCRIPTS_DIR, 'vs.mjs');
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_OID_RE = /^[0-9a-f]{40}$/;
const SAVEPOINT_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SAVEPOINT_REF_PATH_RE = /^\.git\/refs\/cindy\/savepoints\/([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const SAVEPOINT_LOG_PATH_RE = /^\.git\/logs\/refs\/cindy\/savepoints\/([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const LOOSE_OBJECT_PATH_RE = /^\.git\/objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/;
const VALID_GIT_OBJECT_TYPES = new Set(['commit', 'tree', 'blob', 'tag']);
const CURRENT_SESSION_ENV_KEYS = Object.freeze([
  'CINDY_SESSION_ID',
  'XDT_SESSION_ID',
  'VIDEO_STUDIO_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CODEX_THREAD_ID',
  'PI_SESSION_ID',
  'AGY_SESSION_ID',
]);
const GIT_OVERRIDE_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);
const REPLICA_TEST_KEY_ENV = 'VIDEO_STUDIO_REPLICA_TEST_KEY';

export const REPLICA_REPORT_SCHEMA = 'video-studio/replica-report@1';

const SCRUB_ENV_KEYS = Object.freeze([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'MIVO_API_KEY',
  'MIVO_TOKEN',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]);

function safeSlug(raw, fallback = 'film') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

function canonicalOrResolve(targetPath) {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent !== abs) {
      return join(canonicalOrResolve(parent), basename(abs));
    }
    return abs;
  }
}

function isSameOrInside(candidate, root) {
  const c = canonicalOrResolve(candidate);
  const r = canonicalOrResolve(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
}

const FICLONE_FALLBACK_CODES = new Set(['ENOTSUP', 'EXDEV', 'EINVAL', 'ENOSYS', 'EOPNOTSUPP', 'ERR_FS_CP_NON_DIR_TO_DIR']);
const SNAPSHOT_ROOT_NAMES = Object.freeze(['film', 'approvals', 'library', 'state']);
let seatbeltAvailableCache = null;

function copyFileFast(src, dst, stats = null) {
  try {
    copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE);
    if (stats) stats.clonedFiles += 1;
  } catch (error) {
    if (!FICLONE_FALLBACK_CODES.has(error?.code)) {
      throw error;
    }
    copyFileSync(src, dst);
    if (stats) stats.copiedFiles += 1;
  }
}

function copyDirectorySafe(
  srcDir,
  dstDir,
  { skipNames = new Set(), ancestors = new Set(), stats = null, tolerateVanishedEntries = false, rootDir = srcDir } = {},
) {
  const realSrc = canonicalOrResolve(srcDir);
  if (ancestors.has(realSrc)) return;
  ancestors.add(realSrc);
  try {
    let dirMode = 0o700;
    try {
      dirMode = (statSync(srcDir).mode & 0o777) | 0o700;
    } catch {
      dirMode = 0o700;
    }
    mkdirSync(dstDir, { recursive: true, mode: dirMode });
    if (process.platform !== 'win32') {
      try {
        chmodSync(dstDir, dirMode);
      } catch {
        // 忽略平台权限限制
      }
    }
    let entries;
    try {
      entries = readdirSync(srcDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch (error) {
      if (tolerateVanishedEntries && srcDir !== rootDir && error?.code === 'ENOENT') return;
      throw error;
    }
    for (const name of entries) {
      if (skipNames.has(name)) continue;
      const src = join(srcDir, name);
      const dst = join(dstDir, name);
      let st;
      try {
        st = lstatSync(src);
      } catch (error) {
        if (tolerateVanishedEntries && error?.code === 'ENOENT') continue;
        throw error;
      }
      if (st.isSymbolicLink()) {
        // 复制品与快照里不留回指原目录的符号链接；目标存在则按普通文件/目录复制。
        let targetSt;
        try {
          targetSt = statSync(src);
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          throw error;
        }
        if (targetSt.isDirectory()) {
          copyDirectorySafe(src, dst, { skipNames, ancestors, stats, tolerateVanishedEntries, rootDir });
        } else if (targetSt.isFile()) {
          try {
            copyFileFast(src, dst, stats);
          } catch (error) {
            if (tolerateVanishedEntries && error?.code === 'ENOENT') continue;
            throw error;
          }
        }
      } else if (st.isDirectory()) {
        copyDirectorySafe(src, dst, { skipNames, ancestors, stats, tolerateVanishedEntries, rootDir });
      } else if (st.isFile()) {
        try {
          copyFileFast(src, dst, stats);
        } catch (error) {
          if (tolerateVanishedEntries && error?.code === 'ENOENT') continue;
          throw error;
        }
      }
    }
  } finally {
    ancestors.delete(realSrc);
  }
}

function setTreeReadOnly(rootDir) {
  if (process.platform === 'win32' || !existsSync(rootDir)) return;
  const stripWriteBits = (mode, ownerOnly = false) => {
    const mask = ownerOnly ? 0o500 : 0o555;
    return (mode & 0o777) & mask;
  };
  const walk = (dir) => {
    const entries = readdirSync(dir);
    for (const name of entries) {
      const full = join(dir, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
        try {
          chmodSync(full, stripWriteBits(st.mode));
        } catch {
          // 忽略平台权限限制
        }
      } else if (st.isFile()) {
        try {
          chmodSync(full, stripWriteBits(st.mode));
        } catch {
          // 忽略平台权限限制
        }
      }
    }
  };
  walk(rootDir);
  try {
    const rootSt = lstatSync(rootDir, { throwIfNoEntry: false });
    chmodSync(rootDir, rootSt ? stripWriteBits(rootSt.mode, true) : 0o500);
  } catch {
    // 忽略平台权限限制
  }
}

function makeTreeWritable(rootDir) {
  if (process.platform === 'win32' || !existsSync(rootDir)) return;
  const walk = (dir) => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // 忽略权限错误，交由后续 rmSync 暴露
    }
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
}

function removeTreeSafe(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return;
  makeTreeWritable(targetDir);
  rmSync(targetDir, { recursive: true, force: true });
}

function cleanupTargetsSafely(targets, { removeFn = removeTreeSafe } = {}) {
  const errors = [];
  for (const item of targets) {
    if (!item?.dir) continue;
    try {
      removeFn(item.dir);
    } catch (error) {
      errors.push({ label: item.label || 'unknown', dir: item.dir, error });
    }
  }
  return errors;
}

function createIsolatedSnapshotRoot(forbiddenRoots, env = process.env, { snapshotBaseDir } = {}) {
  const candidates = [];
  const errors = [];
  if (snapshotBaseDir !== undefined && snapshotBaseDir !== null && String(snapshotBaseDir).trim()) {
    candidates.push(resolve(expandHome(String(snapshotBaseDir).trim(), env)));
  } else {
    const pushCandidate = (dir) => {
      if (!dir) return;
      const resolved = resolve(dir);
      if (!candidates.includes(resolved)) candidates.push(resolved);
    };
    pushCandidate(tmpdir());
    if (process.platform !== 'win32') pushCandidate('/tmp');
  }

  for (const base of candidates) {
    if (forbiddenRoots.some((root) => isSameOrInside(base, root))) {
      errors.push(`${base} 位于禁止根目录内`);
      continue;
    }
    try {
      mkdirSync(base, { recursive: true });
      const created = mkdtempSync(join(base, 'vs-replica-snapshot-'));
      if (!forbiddenRoots.some((root) => isSameOrInside(created, root))) {
        return canonicalOrResolve(created);
      }
      removeTreeSafe(created);
      errors.push(`${created} 落入禁止根目录内`);
    } catch (error) {
      errors.push(`${base}: ${error.message}`);
    }
  }

  throw new VsError(
    EXIT_CODES.CHECK_FAILED,
    'SNAPSHOT_FAILED',
    `无法创建真实目录快照根目录（${errors.join('；') || '无可用临时目录'}）；已中止自测，不回退为要求停写`,
    { forbidden_roots: forbiddenRoots, errors },
  );
}

function createReplicaSnapshots({
  filmRootInfo,
  approvalsRootInfo,
  libRootInfo,
  stateRootInfo,
  forbiddenRoots,
  env,
  snapshotBaseDir,
}) {
  const snapshotRoot = createIsolatedSnapshotRoot(forbiddenRoots, env, { snapshotBaseDir });
  const outsideForbiddenRoots = !forbiddenRoots.some((root) => isSameOrInside(snapshotRoot, root));
  if (!outsideForbiddenRoots) {
    removeTreeSafe(snapshotRoot);
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SNAPSHOT_FAILED',
      '真实目录快照路径落入禁止根目录内；已中止自测，不回退为要求停写',
      { snapshot_root: snapshotRoot, forbidden_roots: forbiddenRoots },
    );
  }

  const stats = { clonedFiles: 0, copiedFiles: 0 };
  const specs = [
    { name: 'film', info: filmRootInfo, skipNames: new Set(), required: true },
    { name: 'approvals', info: approvalsRootInfo, skipNames: new Set(), required: false },
    { name: 'library', info: libRootInfo, skipNames: new Set(), required: false },
    {
      name: 'state',
      info: stateRootInfo,
      skipNames: new Set(['.rehearse-scratch', '.replica-scratch']),
      required: false,
    },
  ];

  const rootInfos = {};
  try {
    for (const spec of specs) {
      if (!spec.info.exists) {
        if (spec.required) {
          throw new Error(`真实目录 ${spec.name} 不存在`);
        }
        rootInfos[spec.name] = {
          rawPath: spec.info.rawPath,
          realPath: null,
          sourcePath: spec.info.realPath || spec.info.rawPath || null,
          snapshotPath: null,
          exists: false,
        };
        continue;
      }
      const dst = join(snapshotRoot, spec.name);
      copyDirectorySafe(spec.info.realPath, dst, {
        skipNames: spec.skipNames,
        stats,
        tolerateVanishedEntries: true,
        rootDir: spec.info.realPath,
      });
      if (spec.name === 'film' && !existsSync(join(dst, 'film.json'))) {
        throw new Error('片子快照缺少 film.json');
      }
      rootInfos[spec.name] = {
        rawPath: spec.info.rawPath,
        realPath: canonicalOrResolve(dst),
        sourcePath: spec.info.realPath,
        snapshotPath: canonicalOrResolve(dst),
        exists: true,
      };
    }
  } catch (error) {
    try {
      removeTreeSafe(snapshotRoot);
    } catch {
      // 保留原始快照创建失败原因
    }
    if (error instanceof VsError && error.ruleCode === 'SNAPSHOT_FAILED') {
      throw error;
    }
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SNAPSHOT_FAILED',
      `无法创建真实目录快照：${error.message}；已中止自测，不回退为要求停写`,
      {
        cause: error.message,
        snapshot_cleaned_up: !existsSync(snapshotRoot),
      },
    );
  }

  let method = 'empty';
  if (stats.clonedFiles > 0 && stats.copiedFiles === 0) {
    method = 'cow-clone';
  } else if (stats.clonedFiles > 0 && stats.copiedFiles > 0) {
    method = 'cow-clone+copy';
  } else if (stats.copiedFiles > 0) {
    method = 'copy';
  }

  return {
    snapshotRoot,
    outsideForbiddenRoots,
    method,
    clonedFiles: stats.clonedFiles,
    copiedFiles: stats.copiedFiles,
    rootInfos,
  };
}

function computeCombinedSnapshotManifestSha(entriesByRoot) {
  const normalized = {};
  for (const rootName of SNAPSHOT_ROOT_NAMES) {
    const entry = entriesByRoot[rootName];
    normalized[rootName] = {
      exists: Boolean(entry?.exists),
      file_count: Number(entry?.file_count ?? 0),
      manifest_sha256: String(entry?.manifest_sha256 || ''),
    };
  }
  return sha256Json(normalized);
}

function escapeSeatbeltString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const SEATBELT_BIN = '/usr/bin/sandbox-exec';

function probeSeatbeltAvailable() {
  if (process.platform !== 'darwin') return false;
  if (seatbeltAvailableCache !== null) return seatbeltAvailableCache;
  if (!existsSync(SEATBELT_BIN)) {
    seatbeltAvailableCache = false;
    return false;
  }
  const res = spawnSync(SEATBELT_BIN, ['-p', '(version 1)\n(allow default)\n', '/usr/bin/true'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  seatbeltAvailableCache = !res.error && res.status === 0;
  return seatbeltAvailableCache;
}

function buildSeatbeltProfile(protectedRoots, copyRoot, guardArtifacts = null) {
  const paths = new Set();
  for (const entry of protectedRoots) {
    for (const candidate of [entry.canonical, entry.raw]) {
      if (!candidate || typeof candidate !== 'string') continue;
      if (isSameOrInside(copyRoot, candidate)) continue;
      paths.add(candidate);
    }
  }
  if (paths.size === 0) return null;
  const rules = [...paths]
    .sort()
    .map((p) => `  (subpath "${escapeSeatbeltString(p)}")`)
    .join('\n');
  const extraRules = [];
  if (guardArtifacts && typeof guardArtifacts === 'object') {
    const logLiterals = new Set();
    for (const p of [guardArtifacts.logPath, guardArtifacts.logPath ? canonicalOrResolve(guardArtifacts.logPath) : null]) {
      if (p) logLiterals.add(p);
    }
    if (logLiterals.size > 0) {
      const litBlock = [...logLiterals]
        .sort()
        .map((p) => `  (literal "${escapeSeatbeltString(p)}")`)
        .join('\n');
      extraRules.push(`(deny file-write-unlink\n${litBlock}\n)`);
      extraRules.push(`(deny file-write-mode\n${litBlock}\n)`);
    }
    const roGuardRules = [];
    for (const f of [guardArtifacts.configPath, guardArtifacts.guardJsPath]) {
      for (const p of new Set([f, f ? canonicalOrResolve(f) : null].filter(Boolean))) {
        roGuardRules.push(`  (literal "${escapeSeatbeltString(p)}")`);
      }
    }
    if (guardArtifacts.pyGuardDir) {
      for (const p of new Set([guardArtifacts.pyGuardDir, canonicalOrResolve(guardArtifacts.pyGuardDir)].filter(Boolean))) {
        roGuardRules.push(`  (subpath "${escapeSeatbeltString(p)}")`);
      }
    }
    if (roGuardRules.length > 0) {
      extraRules.push(`(deny file-write*\n${roGuardRules.sort().join('\n')}\n)`);
    }
  }
  return `(version 1)\n(allow default)\n(deny file-write*\n${rules}\n)\n${extraRules.join('\n')}${extraRules.length > 0 ? '\n' : ''}`;
}

function createWriteGuardPreload(copyRoot, { writeGuardLogPath, protectedRoots, offlinePreloadUrl, binDir }) {
  const configPath = join(copyRoot, '_write-guard-config.json');
  const guardJsPath = join(copyRoot, '_write-guard.mjs');
  const pyGuardDir = join(copyRoot, '_py-guard');
  const pySiteCustomizePath = join(pyGuardDir, 'sitecustomize.py');
  const preloadUrl = pathToFileURL(guardJsPath).href;

  mkdirSync(pyGuardDir, { recursive: true });
  const sortedRoots = [...protectedRoots].sort(
    (a, b) => Math.max(b.canonical.length, (b.raw || '').length) - Math.max(a.canonical.length, (a.raw || '').length),
  );
  const guardArtifactFiles = [...new Set([
    writeGuardLogPath,
    canonicalOrResolve(writeGuardLogPath),
    configPath,
    canonicalOrResolve(configPath),
    guardJsPath,
    canonicalOrResolve(guardJsPath),
  ].filter(Boolean))];
  const guardArtifactDirs = [...new Set([pyGuardDir, canonicalOrResolve(pyGuardDir)].filter(Boolean))];
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        logPath: writeGuardLogPath,
        protectedRoots: sortedRoots,
        guardArtifactFiles,
        guardArtifactDirs,
        copyRoot: canonicalOrResolve(copyRoot),
        preloadUrl,
        offlinePreloadUrl,
        binDir,
        pyGuardDir,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  // 两种预加载器共用参数表。流选择符如 :a:0 不改变选项占用的参数数目。
  const mediaValueOptions = [
    '-i', '-loglevel', '-v', '-f', '-ss', '-t', '-to', '-map', '-r', '-frames',
    '-c', '-codec', '-af', '-vf', '-filter', '-metadata', '-filter_complex',
    '-b', '-crf', '-pix_fmt', '-ar', '-ac', '-g',
  ];
  const pyGuardSource = [
    'import json, os, sys',
    '',
    '_cfg_path = os.environ.get("VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG")',
    'if _cfg_path and os.path.isfile(_cfg_path):',
    '    try:',
    '        with open(_cfg_path, "r", encoding="utf-8") as _f:',
    '            _cfg = json.load(_f)',
    '    except Exception:',
    '        _cfg = None',
    '    if isinstance(_cfg, dict):',
    '        _log_path = _cfg.get("logPath")',
    '        _roots = _cfg.get("protectedRoots") or []',
    '        _guard_files = set(_cfg.get("guardArtifactFiles") or [])',
    '        _guard_dirs = list(_cfg.get("guardArtifactDirs") or [])',
    '        _sep = os.sep',
    '        _write_flags = 0',
    '        for _attr in ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND"):',
    '            _write_flags |= getattr(os, _attr, 0)',
    '        _ro_cmds = {"cat", "head", "tail", "ls", "stat", "file", "wc", "grep", "egrep", "fgrep", "rg", "readlink", "realpath", "shasum", "sha256sum", "md5", "md5sum"}',
    '        _git_ro_subcmds = {',
    '            "status", "rev-parse", "log", "show", "diff", "ls-files", "ls-tree",',
    '            "cat-file", "for-each-ref", "rev-list", "describe", "symbolic-ref",',
    '            "check-ignore", "merge-base", "diff-index", "diff-files", "diff-tree",',
    '            "show-ref", "name-rev", "version",',
    '        }',
    '        _in_guard = False',
    '',
    '        def _decode(raw):',
    '            if raw is None:',
    '                return ""',
    '            if isinstance(raw, bytes):',
    '                try:',
    '                    return os.fsdecode(raw)',
    '                except Exception:',
    '                    return ""',
    '            if hasattr(raw, "__fspath__"):',
    '                try:',
    '                    raw = os.fspath(raw)',
    '                except Exception:',
    '                    return ""',
    '                if isinstance(raw, bytes):',
    '                    try:',
    '                        return os.fsdecode(raw)',
    '                    except Exception:',
    '                        return ""',
    '            return raw if isinstance(raw, str) else str(raw)',
    '',
    '        def _canonical(raw, base_dir=None):',
    '            if isinstance(raw, bytes):',
    '                try:',
    '                    raw = os.fsdecode(raw)',
    '                except Exception:',
    '                    return None',
    '            elif hasattr(raw, "__fspath__"):',
    '                raw = os.fspath(raw)',
    '                if isinstance(raw, bytes):',
    '                    raw = os.fsdecode(raw)',
    '            if not isinstance(raw, str) or not raw:',
    '                return None',
    '            if base_dir and not os.path.isabs(raw):',
    '                abs_p = os.path.abspath(os.path.join(base_dir, raw))',
    '            else:',
    '                abs_p = os.path.abspath(raw)',
    '            parts = []',
    '            cur = abs_p',
    '            while True:',
    '                if os.path.exists(cur) or os.path.islink(cur):',
    '                    try:',
    '                        base = os.path.realpath(cur)',
    '                    except Exception:',
    '                        base = cur',
    '                    return os.path.join(base, *reversed(parts)) if parts else base',
    '                parent = os.path.dirname(cur)',
    '                if parent == cur:',
    '                    return abs_p',
    '                parts.append(os.path.basename(cur))',
    '                cur = parent',
    '',
    '        def _match(raw, base_dir=None):',
    '            target = _canonical(raw, base_dir)',
    '            if not target:',
    '                return None',
    '            if target in _guard_files:',
    '                return {"root": "guard", "path": os.path.basename(target) or target}',
    '            for gd in _guard_dirs:',
    '                if gd and (target == gd or target.startswith(gd + _sep)):',
    '                    return {"root": "guard", "path": os.path.basename(target) or "."}',
    '            for entry in _roots:',
    '                for prefix in (entry.get("canonical"), entry.get("raw")):',
    '                    if not prefix:',
    '                        continue',
    '                    if target == prefix or target.startswith(prefix + _sep):',
    '                        rel = "." if target == prefix else target[len(prefix) + 1:].replace(_sep, "/")',
    '                        return {"root": entry.get("root", "film"), "path": rel or "."}',
    '            return None',
    '',
    '        def _match_in_text(text):',
    '            if not isinstance(text, str) or not text:',
    '                return None',
    '            direct = _match(text)',
    '            if direct:',
    '                return direct',
    '            for entry in _roots:',
    '                for prefix in (entry.get("canonical"), entry.get("raw")):',
    '                    if not prefix:',
    '                        continue',
    '                    idx = text.find(prefix)',
    '                    if idx >= 0:',
    '                        tail = text[idx + len(prefix):]',
    '                        end = len(tail)',
    '                        for i, ch in enumerate(tail):',
    '                            if ch in " \\t\\r\\n\\"\'`;|&<>()":',
    '                                end = i',
    '                                break',
    '                        hit = _match(prefix + tail[:end])',
    '                        if hit:',
    '                            return hit',
    '            return None',
    '',
    '        def _record_and_deny(hit, op):',
    '            global _in_guard',
    '            if _log_path:',
    '                _in_guard = True',
    '                try:',
    '                    rec = {',
    '                        "root": hit["root"],',
    '                        "kind": "step_write",',
    '                        "path": hit["path"],',
    '                        "op": op,',
    '                        "step_id": os.environ.get("VIDEO_STUDIO_REPLICA_STEP_ID") or None,',
    '                    }',
    '                    with open(_log_path, "a", encoding="utf-8") as _lf:',
    '                        _lf.write(json.dumps(rec, ensure_ascii=False) + "\\n")',
    '                finally:',
    '                    _in_guard = False',
    '            raise PermissionError(13, f"replica write-guard blocked {op} on {hit[\'root\']}/{hit[\'path\']}", hit["path"])',
    '',
    '        def _normalize_env(env_map):',
    '            if env_map is None:',
    '                return None',
    '            if isinstance(env_map, dict):',
    '                return {_decode(k): _decode(v) for k, v in env_map.items()}',
    '            return {}',
    '',
    '        def _env_preserves_guard(env_map, kind):',
    '            norm = _normalize_env(env_map)',
    '            if norm is None:',
    '                return True',
    '            if not norm.get("VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG"):',
    '                return False',
    '            if kind == "node":',
    '                preload = _cfg.get("preloadUrl") or "_write-guard.mjs"',
    '                return preload in (norm.get("NODE_OPTIONS") or "")',
    '            if kind == "python":',
    '                py_dir = _cfg.get("pyGuardDir") or "_py-guard"',
    '                return py_dir in (norm.get("PYTHONPATH") or "")',
    '            return False',
    '',
    '        def _has_py_isolated_flag(args_list):',
    '            for a in args_list:',
    '                if a == "--" or a in ("-c", "-m") or not a.startswith("-") or a == "-":',
    '                    break',
    '                if not a.startswith("--"):',
    '                    body = a[1:]',
    '                    if any(ch in body for ch in "IES"):',
    '                        return True',
    '                    if "c" in body or "m" in body:',
    '                        break',
    '            return False',
    '',
    '        def _check_ffprobe(items, base_cwd, env_map, op_name):',
    '            eff_env = _normalize_env(env_map)',
    '            ffreport = (eff_env if eff_env is not None else os.environ).get("FFREPORT") or ""',
    '            if ffreport:',
    '                has_file_spec = False',
    '                for part in ffreport.split(":"):',
    '                    if part.startswith("file="):',
    '                        has_file_spec = True',
    '                        hit = _match(part[5:], base_cwd)',
    '                        if hit:',
    '                            _record_and_deny(hit, f"{op_name}:env:FFREPORT")',
    '                hit = _match_in_text(ffreport)',
    '                if hit:',
    '                    _record_and_deny(hit, f"{op_name}:env:FFREPORT")',
    '                if not has_file_spec:',
    '                    chit = _match(base_cwd)',
    '                    if chit:',
    '                        _record_and_deny(chit, f"{op_name}:env:FFREPORT")',
    '            args_list = items[1:]',
    '            end_opts = False',
    '            i = 0',
    '            while i < len(args_list):',
    '                a = args_list[i]',
    '                if not end_opts and a == "--":',
    '                    end_opts = True',
    '                    i += 1',
    '                    continue',
    '                if end_opts:',
    '                    i += 1',
    '                    continue',
    '                out_target = None',
    '                if a in ("-o", "-output", "--output"):',
    '                    out_target = args_list[i + 1] if i + 1 < len(args_list) else None',
    '                    i += 1',
    '                elif a.startswith("--output="):',
    '                    out_target = a[9:]',
    '                elif a.startswith("-output="):',
    '                    out_target = a[8:]',
    '                elif a.startswith("-o="):',
    '                    out_target = a[3:]',
    '                elif a.startswith("-o") and len(a) > 2 and not a.startswith("-of"):',
    '                    out_target = a[2:]',
    '                elif a == "-report":',
    '                    chit = _match(base_cwd)',
    '                    if chit:',
    '                        _record_and_deny(chit, f"{op_name}:report")',
    '                if out_target:',
    '                    hit = _match(out_target, base_cwd)',
    '                    if hit:',
    '                        _record_and_deny(hit, op_name)',
    '                i += 1',
    '',
    '        def _check_ffmpeg(items, cwd_str, base_cwd, env_map, op_name):',
    '            eff_env = _normalize_env(env_map)',
    '            ffreport = (eff_env if eff_env is not None else os.environ).get("FFREPORT") or ""',
    '            if ffreport:',
    '                has_file_spec = False',
    '                for part in ffreport.split(":"):',
    '                    if part.startswith("file="):',
    '                        has_file_spec = True',
    '                        hit = _match(part[5:], base_cwd)',
    '                        if hit:',
    '                            _record_and_deny(hit, f"{op_name}:env:FFREPORT")',
    '                hit = _match_in_text(ffreport)',
    '                if hit:',
    '                    _record_and_deny(hit, f"{op_name}:env:FFREPORT")',
    '                if not has_file_spec:',
    '                    chit = _match(base_cwd)',
    '                    if chit:',
    '                        _record_and_deny(chit, f"{op_name}:env:FFREPORT")',
    '            args_list = items[1:]',
    '            i = 0',
    '            while i < len(args_list):',
    '                a = args_list[i]',
    `                if a.split(":", 1)[0] in ${JSON.stringify(mediaValueOptions)}:`,
    '                    i += 2',
    '                    continue',
    '                if a == "-report":',
    '                    chit = _match(base_cwd)',
    '                    if chit:',
    '                        _record_and_deny(chit, f"{op_name}:report")',
    '                    i += 1',
    '                    continue',
    '                if a.startswith("-"):',
    '                    i += 1',
    '                    continue',
    '                hit = _match(a, base_cwd) or _match_in_text(a)',
    '                if hit:',
    '                    _record_and_deny(hit, op_name)',
    '                i += 1',
    '',
    '        def _parse_git_subcmd(args_list):',
    '            takes_val = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"}',
    '            i = 0',
    '            while i < len(args_list):',
    '                a = args_list[i]',
    '                if a in takes_val:',
    '                    i += 2',
    '                    continue',
    '                if a.startswith("-"):',
    '                    i += 1',
    '                    continue',
    '                return a, args_list[i + 1:]',
    '            return "", []',
    '',
    '        def _is_ro_git_config(rest):',
    '            write_flags = {"--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section", "--edit", "-e", "--set", "--set-all", "--comment"}',
    '            write_subcmds = {"set", "unset", "rename-section", "remove-section", "edit"}',
    '            query_flags = {"--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l", "--get-color", "--get-colorbool"}',
    '            value_flags = {"-f", "--file", "--blob", "--type", "--default", "--value", "--expiry-date", "--comment"}',
    '            has_query = False',
    '            end_opts = False',
    '            positionals = []',
    '            i = 0',
    '            while i < len(rest):',
    '                a = rest[i]',
    '                if not end_opts and a == "--":',
    '                    end_opts = True',
    '                    i += 1',
    '                    continue',
    '                if not end_opts and a.startswith("-"):',
    '                    if a in write_flags or a.startswith("--comment=") or (len(a) > 1 and not a.startswith("--") and "e" in a[1:] and a[1:].isalpha()):',
    '                        return False',
    '                    if a in query_flags or (len(a) > 1 and not a.startswith("--") and "l" in a[1:] and a[1:].isalpha()):',
    '                        has_query = True',
    '                        i += 1',
    '                        continue',
    '                    if a in value_flags:',
    '                        i += 2',
    '                        continue',
    '                    i += 1',
    '                    continue',
    '                positionals.append(a)',
    '                i += 1',
    '            if positionals and positionals[0] in write_subcmds and not has_query:',
    '                return False',
    '            if has_query:',
    '                return True',
    '            if positionals and positionals[0] in ("get", "list"):',
    '                return True',
    '            return len(positionals) == 1',
    '',
    '        def _check_git(items, cwd_str, base_cwd, env_map, op_name):',
    '            args_list = items[1:]',
    '            subcmd, rest = _parse_git_subcmd(args_list)',
    '            is_ro = (subcmd in _git_ro_subcmds) or (subcmd == "hash-object" and "-w" not in rest) or (subcmd == "config" and _is_ro_git_config(rest))',
    '            if is_ro:',
    '                eff_env = _normalize_env(env_map)',
    '                src_env = eff_env if eff_env is not None else os.environ',
    '                for tk in ("GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF", "GIT_TRACE_PACKET", "GIT_TRACE_SETUP"):',
    '                    tv = src_env.get(tk) or ""',
    '                    if tv and (os.path.isabs(tv) or tv.startswith("~") or "/" in tv):',
    '                        hit = _match(os.path.expanduser(tv), base_cwd)',
    '                        if hit:',
    '                            _record_and_deny(hit, f"{op_name}:env:{tk}")',
    '                end_opts = False',
    '                i = 0',
    '                while i < len(args_list):',
    '                    a = args_list[i]',
    '                    if not end_opts and a == "--":',
    '                        end_opts = True',
    '                        i += 1',
    '                        continue',
    '                    if end_opts:',
    '                        i += 1',
    '                        continue',
    '                    out_target = None',
    '                    if a in ("--output", "--output-directory", "-o"):',
    '                        out_target = args_list[i + 1] if i + 1 < len(args_list) else None',
    '                        i += 1',
    '                    elif a.startswith("--output="):',
    '                        out_target = a[9:]',
    '                    elif a.startswith("--output-directory="):',
    '                        out_target = a[19:]',
    '                    elif a.startswith("-o") and len(a) > 2:',
    '                        out_target = a[2:]',
    '                    elif a == "-c" and i + 1 < len(args_list):',
    '                        cfg_hit = _match_in_text(args_list[i + 1])',
    '                        i += 1',
    '                        if cfg_hit:',
    '                            _record_and_deny(cfg_hit, op_name)',
    '                    if out_target:',
    '                        hit = _match(out_target, base_cwd)',
    '                        if hit:',
    '                            _record_and_deny(hit, op_name)',
    '                    i += 1',
    '                return',
    '            if cwd_str:',
    '                chit = _match(cwd_str)',
    '                if chit:',
    '                    _record_and_deny(chit, f"{op_name}:cwd")',
    '            for s in items:',
    '                hit = _match(s, base_cwd) or _match_in_text(s)',
    '                if hit:',
    '                    _record_and_deny(hit, op_name)',
    '',
    '        def _read_script_file_safe(raw, base_cwd):',
    '            global _in_guard',
    '            if not raw or raw.startswith("-"):',
    '                return None',
    '            target = _canonical(raw, base_cwd)',
    '            if not target:',
    '                return None',
    '            _in_guard = True',
    '            try:',
    '                if not os.path.isfile(target):',
    '                    return None',
    '                if os.path.getsize(target) > 262144:',
    '                    return None',
    '                with open(target, "rb") as _sf:',
    '                    data = _sf.read(262144)',
    '                if b"\\x00" in data:',
    '                    return None',
    '                return data.decode("utf-8", errors="ignore")',
    '            except Exception:',
    '                return None',
    '            finally:',
    '                _in_guard = False',
    '',
    '        def _check_subproc(exe, raw_argv, cwd, env_map, op_name):',
    '            cwd_str = _decode(cwd)',
    '            base_cwd = cwd_str or os.getcwd()',
    '            items = [_decode(raw_argv)] if isinstance(raw_argv, (str, bytes)) else ([_decode(x) for x in raw_argv] if isinstance(raw_argv, (list, tuple)) else [])',
    '            cmd_raw = _decode(exe) or (items[0] if items else "")',
    '            cmd_name = os.path.basename(cmd_raw).lower()',
    '            if cmd_name.endswith(".exe"):',
    '                cmd_name = cmd_name[:-4]',
    '            if cmd_name == "ffprobe":',
    '                _check_ffprobe(items, base_cwd, env_map, op_name)',
    '                return',
    '            if cmd_name == "ffmpeg":',
    '                _check_ffmpeg(items, cwd_str, base_cwd, env_map, op_name)',
    '                return',
    '            if cmd_name == "git":',
    '                _check_git(items, cwd_str, base_cwd, env_map, op_name)',
    '                return',
    '            is_python = cmd_name in ("python", "python3") or cmd_name.startswith("python3.")',
    '            is_node = cmd_name == "node"',
    '            is_guarded_child = (is_node and _env_preserves_guard(env_map, "node")) or (',
    '                is_python and _env_preserves_guard(env_map, "python") and not _has_py_isolated_flag(items[1:])',
    '            )',
    '            if cwd_str and not is_guarded_child and cmd_name not in _ro_cmds:',
    '                chit = _match(cwd_str)',
    '                if chit:',
    '                    _record_and_deny(chit, f"{op_name}:cwd")',
    '            if cmd_name in _ro_cmds or is_guarded_child:',
    '                return',
    '            for idx, s in enumerate(items):',
    '                hit = _match(s, base_cwd) or _match_in_text(s)',
    '                if hit:',
    '                    _record_and_deny(hit, op_name)',
    '                if idx > 0 or ("/" in s or "\\\\" in s):',
    '                    script_text = _read_script_file_safe(s, base_cwd)',
    '                    if script_text:',
    '                        shit = _match_in_text(script_text)',
    '                        if shit:',
    '                            _record_and_deny(shit, f"{op_name}:script")',
    '',
    '        def _audit_hook(event, args):',
    '            if _in_guard:',
    '                return',
    '            if event == "open" and len(args) >= 3:',
    '                path, mode, flags = args[0], args[1], args[2]',
    '                is_write = (isinstance(mode, str) and any(c in mode for c in "wax+")) or (',
    '                    isinstance(flags, int) and (flags & _write_flags) != 0',
    '                )',
    '                if is_write:',
    '                    hit = _match(path)',
    '                    if hit:',
    '                        _record_and_deny(hit, "python.open")',
    '            elif event in ("os.remove", "os.unlink", "os.mkdir", "os.rmdir", "os.chmod", "os.chown", "os.truncate", "os.utime", "os.chflags") and args:',
    '                hit = _match(args[0])',
    '                if hit:',
    '                    _record_and_deny(hit, f"python.{event}")',
    '            elif event in ("os.rename", "os.replace", "os.link") and len(args) >= 2:',
    '                for p in (args[0], args[1]):',
    '                    hit = _match(p)',
    '                    if hit:',
    '                        _record_and_deny(hit, f"python.{event}")',
    '            elif event == "os.symlink" and len(args) >= 2:',
    '                hit = _match(args[1])',
    '                if hit:',
    '                    _record_and_deny(hit, "python.os.symlink")',
    '            elif event == "shutil.copyfile" and len(args) >= 2:',
    '                hit = _match(args[1])',
    '                if hit:',
    '                    _record_and_deny(hit, "python.shutil.copyfile")',
    '            elif event in ("shutil.rmtree", "shutil.chown") and args:',
    '                hit = _match(args[0])',
    '                if hit:',
    '                    _record_and_deny(hit, f"python.{event}")',
    '            elif event == "os.system" and args:',
    '                cmd = _decode(args[0])',
    '                hit = _match_in_text(cmd)',
    '                if hit:',
    '                    _record_and_deny(hit, "python.os.system")',
    '            elif event == "subprocess.Popen" and len(args) >= 3:',
    '                exe, argv, cwd = args[0], args[1], args[2]',
    '                env_map = args[3] if len(args) >= 4 else None',
    '                _check_subproc(exe, argv, cwd, env_map, "python.subprocess.Popen")',
    '            elif event in ("os.posix_spawn", "os.exec") and len(args) >= 3:',
    '                _check_subproc(args[0], args[1], None, args[2], f"python.{event}")',
    '            elif event == "os.spawn" and len(args) >= 4:',
    '                _check_subproc(args[1], args[2], None, args[3], "python.os.spawn")',
    '',
    '        sys.addaudithook(_audit_hook)',
    '',
  ].join('\n');
  writeFileSync(pySiteCustomizePath, pyGuardSource, 'utf8');

  const guardSource = [
    "import childProcess from 'node:child_process';",
    "import fs from 'node:fs';",
    "import fsp from 'node:fs/promises';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import { basename, delimiter as pathDelimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    '',
    'const configPath = process.env.VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG;',
    'if (configPath) {',
    '  const origAppendFileSync = fs.appendFileSync.bind(fs);',
    '  const origReadFileSync = fs.readFileSync.bind(fs);',
    '  const origRealpathSync = fs.realpathSync.bind(fs);',
    '  const origStatSync = fs.statSync.bind(fs);',
    '  const fsConstants = fs.constants || {};',
    '  const cfg = JSON.parse(origReadFileSync(configPath, "utf8"));',
    '  const protectedRoots = Array.isArray(cfg.protectedRoots) ? cfg.protectedRoots : [];',
    '  const guardArtifactFiles = new Set(Array.isArray(cfg.guardArtifactFiles) ? cfg.guardArtifactFiles : []);',
    '  const guardArtifactDirs = Array.isArray(cfg.guardArtifactDirs) ? cfg.guardArtifactDirs : [];',
    '  const logPath = cfg.logPath;',
    '  const copyRoot = cfg.copyRoot;',
    '  const preloadUrl = cfg.preloadUrl;',
    '  const offlinePreloadUrl = cfg.offlinePreloadUrl;',
    '  const binDir = cfg.binDir;',
    '  const pyGuardDir = cfg.pyGuardDir;',
    '',
    '  const canonicalize = (targetPath) => {',
    '    const abs = resolve(targetPath);',
    '    try {',
    '      return origRealpathSync(abs);',
    '    } catch {',
    '      const parent = dirname(abs);',
    '      if (parent !== abs) {',
    '        return join(canonicalize(parent), basename(abs));',
    '      }',
    '      return abs;',
    '    }',
    '  };',
    '',
    '  const isInsidePath = (candidate, root) => {',
    '    if (!candidate || !root) return false;',
    '    return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);',
    '  };',
    '',
    '  const normalizePathArg = (raw) => {',
    '    if (typeof raw === "string") return raw;',
    '    if (Buffer.isBuffer(raw)) return raw.toString("utf8");',
    '    if (raw instanceof URL && raw.protocol === "file:") return fileURLToPath(raw);',
    '    return null;',
    '  };',
    '',
    '  const expandTilde = (p) => {',
    '    if (typeof p !== "string") return p;',
    '    const home = process.env.HOME || process.env.USERPROFILE || "";',
    '    if (!home) return p;',
    '    if (p === "~") return home;',
    '    if (p.startsWith("~/") || p.startsWith("~\\\\")) return join(home, p.slice(2));',
    '    return p;',
    '  };',
    '',
    '  let inGuardLogWrite = false;',
    '  const matchProtected = (rawPath, baseCwd = process.cwd()) => {',
    '    if (inGuardLogWrite) return null;',
    '    const normalized = normalizePathArg(rawPath);',
    '    if (!normalized || !normalized.trim()) return null;',
    '    const expanded = expandTilde(normalized.trim());',
    '    const resolvedRaw = isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);',
    '    const canonical = canonicalize(resolvedRaw);',
    '    if (guardArtifactFiles.has(canonical) || guardArtifactFiles.has(resolvedRaw)) {',
    '      return { root: "guard", path: basename(canonical) || canonical, absPath: canonical };',
    '    }',
    '    for (const gd of guardArtifactDirs) {',
    '      if (gd && (isInsidePath(canonical, gd) || isInsidePath(resolvedRaw, gd))) {',
    '        return { root: "guard", path: basename(canonical) || ".", absPath: canonical };',
    '      }',
    '    }',
    '    if (copyRoot && isInsidePath(canonical, copyRoot)) return null;',
    '    for (const entry of protectedRoots) {',
    '      if (entry.canonical && isInsidePath(canonical, entry.canonical)) {',
    '        const rel = relative(entry.canonical, canonical).split("\\\\").join("/") || ".";',
    '        return { root: entry.root, path: rel, absPath: canonical };',
    '      }',
    '      if (entry.raw && isInsidePath(resolvedRaw, entry.raw)) {',
    '        const rel = relative(entry.raw, resolvedRaw).split("\\\\").join("/") || ".";',
    '        return { root: entry.root, path: rel, absPath: resolvedRaw };',
    '      }',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const recordViolation = (match, op) => {',
    '    const entry = {',
    '      root: match.root,',
    '      kind: "step_write",',
    '      path: match.path,',
    '      op,',
    '      step_id: process.env.VIDEO_STUDIO_REPLICA_STEP_ID || null,',
    '      pid: process.pid,',
    '      at: new Date().toISOString(),',
    '    };',
    '    inGuardLogWrite = true;',
    '    try {',
    '      origAppendFileSync(logPath, `${JSON.stringify(entry)}\\n`, "utf8");',
    '    } catch {',
    '      // ignore log error',
    '    } finally {',
    '      inGuardLogWrite = false;',
    '    }',
    '    const err = new Error(`[REPLICA_REAL_DIR_WRITE] 禁止复制品步骤写入真实目录 ${match.root}: ${match.path} (${op})`);',
    '    err.code = "EACCES";',
    '    err.replicaRealDirWrite = true;',
    '    return err;',
    '  };',
    '',
    '  const isWriteFlags = (flags) => {',
    '    if (flags === undefined || flags === null) return false;',
    '    if (typeof flags === "number") {',
    '      const mask =',
    '        (fsConstants.O_WRONLY || 0) |',
    '        (fsConstants.O_RDWR || 0) |',
    '        (fsConstants.O_CREAT || 0) |',
    '        (fsConstants.O_TRUNC || 0) |',
    '        (fsConstants.O_APPEND || 0);',
    '      return (flags & mask) !== 0;',
    '    }',
    '    return /[wax+c]/i.test(String(flags));',
    '  };',
    '',
    '  const patchSync = (name, indices, predicate = null) => {',
    '    const orig = fs[name];',
    '    if (typeof orig !== "function") return;',
    '    fs[name] = function guardedFsSync(...args) {',
    '      if (!predicate || predicate(args)) {',
    '        for (const idx of indices) {',
    '          const m = matchProtected(args[idx]);',
    '          if (m) throw recordViolation(m, `fs.${name}`);',
    '        }',
    '      }',
    '      return orig.apply(this, args);',
    '    };',
    '  };',
    '',
    '  const patchAsyncCb = (name, indices, predicate = null) => {',
    '    const orig = fs[name];',
    '    if (typeof orig !== "function") return;',
    '    fs[name] = function guardedFsAsync(...args) {',
    '      if (!predicate || predicate(args)) {',
    '        for (const idx of indices) {',
    '          const m = matchProtected(args[idx]);',
    '          if (m) {',
    '            const err = recordViolation(m, `fs.${name}`);',
    '            const cb = args.length > 0 && typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;',
    '            if (cb) {',
    '              process.nextTick(() => cb(err));',
    '              return;',
    '            }',
    '            throw err;',
    '          }',
    '        }',
    '      }',
    '      return orig.apply(this, args);',
    '    };',
    '  };',
    '',
    '  const patchPromise = (name, indices, predicate = null) => {',
    '    const orig = fsp[name];',
    '    if (typeof orig !== "function") return;',
    '    const wrapped = function guardedFsPromise(...args) {',
    '      if (!predicate || predicate(args)) {',
    '        for (const idx of indices) {',
    '          const m = matchProtected(args[idx]);',
    '          if (m) return Promise.reject(recordViolation(m, `fs.promises.${name}`));',
    '        }',
    '      }',
    '      return orig.apply(this, args);',
    '    };',
    '    fsp[name] = wrapped;',
    '    if (fs.promises && fs.promises !== fsp) fs.promises[name] = wrapped;',
    '  };',
    '',
    '  const singleTargetOps = [',
    '    "writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink",',
    '    "truncate", "chmod", "lchmod", "chown", "lchown", "utimes", "lutimes",',
    '  ];',
    '  for (const op of singleTargetOps) {',
    '    patchSync(`${op}Sync`, [0]);',
    '    patchAsyncCb(op, [0]);',
    '    patchPromise(op, [0]);',
    '  }',
    '  patchSync("createWriteStream", [0]);',
    '  patchSync("openSync", [0], (args) => isWriteFlags(args[1]));',
    '  patchAsyncCb("open", [0], (args) => isWriteFlags(typeof args[1] === "function" ? undefined : args[1]));',
    '  patchPromise("open", [0], (args) => isWriteFlags(args[1]));',
    '  patchSync("renameSync", [0, 1]);',
    '  patchAsyncCb("rename", [0, 1]);',
    '  patchPromise("rename", [0, 1]);',
    '  for (const op of ["copyFile", "cp", "symlink"]) {',
    '    patchSync(`${op}Sync`, [1]);',
    '    patchAsyncCb(op, [1]);',
    '    patchPromise(op, [1]);',
    '  }',
    '  patchSync("linkSync", [0, 1]);',
    '  patchAsyncCb("link", [0, 1]);',
    '  patchPromise("link", [0, 1]);',
    '',
    '  const isNodeCommand = (cmd) => {',
    '    const base = basename(String(cmd || "")).toLowerCase().replace(/\\.exe$/, "");',
    '    return cmd === process.execPath || base === "node";',
    '  };',
    '',
    '  const STRICT_READONLY_CMDS = new Set([',
    '    "cat", "head", "tail", "ls", "stat", "file", "wc",',
    '    "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "sha512sum", "b2sum",',
    '    "cksum", "sum", "readlink", "realpath", "dirname", "basename",',
    '    "diff", "cmp", "comm", "join", "paste", "nl", "cut", "tr", "fold", "fmt",',
    '    "od", "hexdump", "strings", "jq", "column", "rev", "tac", "expand", "unexpand",',
    '    "grep", "egrep", "fgrep", "rg", "zipinfo", "zcat", "gzcat", "bzcat", "xzcat",',
    '    "df", "du", "lsof", "ps", "test", "[", "true", "false",',
    '    "pwd", "which", "uname", "id", "date", "echo", "printf",',
    '  ]);',
    '  const GIT_READONLY_SUBCMDS = new Set([',
    '    "status", "rev-parse", "log", "show", "diff", "ls-files", "ls-tree",',
    '    "cat-file", "for-each-ref", "rev-list", "describe", "symbolic-ref",',
    '    "check-ignore", "merge-base", "diff-index", "diff-files", "diff-tree",',
    '    "show-ref", "name-rev", "version",',
    '  ]);',
    '  const SHELL_CMDS = new Set(["sh", "bash", "zsh", "dash", "ksh", "cmd", "powershell", "pwsh"]);',
    '',
    '  const extractProtectedMatchFromText = (text, baseCwd) => {',
    '    if (typeof text !== "string" || !text.trim()) return null;',
    '    const trimmed = text.trim();',
    '    const direct = matchProtected(trimmed, baseCwd);',
    '    if (direct) return direct;',
    '    const eqIdx = trimmed.indexOf("=");',
    '    if (eqIdx > 0 && eqIdx < trimmed.length - 1) {',
    '      const rhs = trimmed.slice(eqIdx + 1).trim().replace(/^["\']|["\']$/g, "");',
    '      const eqMatch = matchProtected(rhs, baseCwd);',
    '      if (eqMatch) return eqMatch;',
    '    }',
    '    for (const entry of protectedRoots) {',
    '      for (const prefix of [entry.canonical, entry.raw]) {',
    '        if (!prefix) continue;',
    '        let from = 0;',
    '        while (from < text.length) {',
    '          const idx = text.indexOf(prefix, from);',
    '          if (idx === -1) break;',
    '          from = idx + prefix.length;',
    '          const prevCh = idx > 0 ? text[idx - 1] : "";',
    '          const afterPrefix = text.slice(idx + prefix.length);',
    '          let candidate = prefix;',
    '          if (prevCh === "\\"" || prevCh === "\'") {',
    '            const closeIdx = afterPrefix.indexOf(prevCh);',
    '            const tail = closeIdx >= 0 ? afterPrefix.slice(0, closeIdx) : afterPrefix;',
    '            candidate = prefix + tail;',
    '          } else {',
    '            const tailMatch = /^(?:\\\\.|[^\\s"\'`;|&<>()])*/.exec(afterPrefix);',
    '            const tail = tailMatch ? tailMatch[0].replace(/\\\\(.)/g, "$1") : "";',
    '            candidate = prefix + tail;',
    '          }',
    '          const m = matchProtected(candidate, baseCwd);',
    '          if (m) return m;',
    '        }',
    '      }',
    '    }',
    '  const quotedRe = /"([^"]+)"|\'([^\']+)\'/g;',
    '    let qm;',
    '    while ((qm = quotedRe.exec(text)) !== null) {',
    '      const val = qm[1] ?? qm[2] ?? "";',
    '      if (!val || (!isAbsolute(val) && !val.startsWith("~") && !val.includes(".."))) continue;',
    '      const m = matchProtected(val, baseCwd);',
    '      if (m) return m;',
    '    }',
    '    const tokens = text.split(/[\\s"\'`;|&<>(),=]+/);',
    '    for (const tok of tokens) {',
    '      if (!tok || (!isAbsolute(tok) && !tok.startsWith("~") && !tok.includes(".."))) continue;',
    '      const m = matchProtected(tok, baseCwd);',
    '      if (m) return m;',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const expandShellVars = (script, envMap) => {',
    '    if (typeof script !== "string" || !script.includes("$")) return script;',
    '    const map = envMap && typeof envMap === "object" ? envMap : process.env;',
    '    return script.replace(/\\$\\{([A-Za-z_][A-Za-z0-9_]*)\\}|\\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, bare) => {',
    '      const key = braced || bare;',
    '      const val = map[key];',
    '      return typeof val === "string" ? val : full;',
    '    });',
    '  };',
    '',
    '  const hasShellWriteRedirection = (script) => {',
    '    const stripped = String(script || "").replace(/2>&1|1>&2|>&-|<&-|[0-9]*>\\s*\\/dev\\/null\\b/g, "");',
    '    return /(^|[^0-9])([0-9]*>>?\\|?|&>|<>)/.test(stripped);',
    '  };',
    '',
    '  const isStrictlyReadOnlyShellScript = (script) => {',
    '    const text = String(script || "").trim();',
    '    if (!text) return true;',
    '    if (text.includes("$(") || text.includes("`") || text.includes("<(") || text.includes(">(")) return false;',
    '    if (hasShellWriteRedirection(text)) return false;',
    '    const segments = text.split(/(?:&&|\\|\\||;|\\||\\n)+/).map((s) => s.trim()).filter(Boolean);',
    '    if (segments.length === 0) return true;',
    '    for (const seg of segments) {',
    '      const parts = seg.split(/\\s+/).filter(Boolean);',
    '      let idx = 0;',
    '      while (idx < parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[idx])) idx += 1;',
    '      if (idx >= parts.length) continue;',
    '      const cmdWord = basename(parts[idx].replace(/^["\']|["\']$/g, "")).toLowerCase();',
    '      if (!STRICT_READONLY_CMDS.has(cmdWord)) return false;',
    '    }',
    '    return true;',
    '  };',
    '',
    '  const isReadOnlyGitConfig = (rest) => {',
    '    const args = Array.isArray(rest) ? rest.map((a) => String(a ?? "")) : [];',
    '    const writeFlags = new Set([',
    '      "--add", "--replace-all", "--unset", "--unset-all",',
    '      "--rename-section", "--remove-section", "--edit", "-e",',
    '      "--set", "--set-all", "--comment",',
    '    ]);',
    '    const writeSubcmds = new Set(["set", "unset", "rename-section", "remove-section", "edit"]);',
    '    const queryFlags = new Set([',
    '      "--get", "--get-all", "--get-regexp", "--get-urlmatch",',
    '      "--list", "-l", "--get-color", "--get-colorbool",',
    '    ]);',
    '    const valueFlags = new Set([',
    '      "-f", "--file", "--blob", "--type", "--default", "--value", "--expiry-date", "--comment",',
    '    ]);',
    '    let hasQueryFlag = false;',
    '    let endOpts = false;',
    '    const positionals = [];',
    '    for (let i = 0; i < args.length; i += 1) {',
    '      const a = args[i];',
    '      if (!endOpts && a === "--") { endOpts = true; continue; }',
    '      if (!endOpts && a.startsWith("-")) {',
    '        if (writeFlags.has(a) || a.startsWith("--comment=") || /^-[a-zA-Z]*e[a-zA-Z]*$/.test(a)) return false;',
    '        if (queryFlags.has(a) || /^-[a-zA-Z]*l[a-zA-Z]*$/.test(a)) { hasQueryFlag = true; continue; }',
    '        if (valueFlags.has(a)) { i += 1; continue; }',
    '        continue;',
    '      }',
    '      positionals.push(a);',
    '    }',
    '    if (positionals.length > 0 && writeSubcmds.has(positionals[0]) && !hasQueryFlag) return false;',
    '    if (hasQueryFlag) return true;',
    '    if (positionals.length > 0 && (positionals[0] === "get" || positionals[0] === "list")) return true;',
    '    return positionals.length === 1;',
    '  };',
    '',
    '  const parseGitSubcommand = (argsList) => {',
    '    const args = Array.isArray(argsList) ? argsList.map((a) => String(a ?? "")) : [];',
    '    const takesValue = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);',
    '    for (let i = 0; i < args.length; i += 1) {',
    '      const a = args[i];',
    '      if (takesValue.has(a)) { i += 1; continue; }',
    '      if (a.startsWith("-")) continue;',
    '      return { subcmd: a, rest: args.slice(i + 1) };',
    '    }',
    '    return { subcmd: "", rest: [] };',
    '  };',
    '',
    "  // 两次检测共用同一组重定向，跳过外层引号包围的脚本内容。",
    "  const shellOutputTargets = script => {",
    "    const pattern = /\"(?:[^\"\\\\]|\\\\.)*\"|'[^']*'|(?:>>?\\|?|&>|<>)[ \\t]*(?:\"([^\"]+)\"|'([^']+)'|((?:\\\\.|[^\\s\"'`;|&<>()])+))/g;",
    "    const targets = [];",
    "    for (const m of String(script || \"\").matchAll(pattern)) {",
    "      const value = m[1] ?? m[2] ?? m[3]?.replace(/\\\\(.)/g, \"$1\");",
    "      if (value) targets.push(value);",
    "    }",
    "    return targets;",
    "  };",
    "  const extractRedirectTargets = (script, baseCwd) => {",
    "    const matches = [];",
    "    for (const rawTarget of shellOutputTargets(script)) {",
    '      if (!rawTarget || rawTarget === "/dev/null" || rawTarget.startsWith("&") || rawTarget.startsWith("$")) continue;',
    '      const hit = matchProtected(rawTarget, baseCwd);',
    '      if (hit) matches.push(hit);',
    '    }',
    '    return matches;',
    '  };',
    '',
    '  const hardenChildEnv = (rawEnv) => {',
    '    const merged = rawEnv ? { ...rawEnv } : { ...process.env };',
    '    merged.VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG = configPath;',
    '    if (process.env.VIDEO_STUDIO_REPLICA_STEP_ID) merged.VIDEO_STUDIO_REPLICA_STEP_ID = process.env.VIDEO_STUDIO_REPLICA_STEP_ID;',
    '    if (process.env.VIDEO_STUDIO_REPLICA_OS_SANDBOX) merged.VIDEO_STUDIO_REPLICA_OS_SANDBOX = process.env.VIDEO_STUDIO_REPLICA_OS_SANDBOX;',
    '    if (process.env.VIDEO_STUDIO_REHEARSE_OFFLINE) merged.VIDEO_STUDIO_REHEARSE_OFFLINE = process.env.VIDEO_STUDIO_REHEARSE_OFFLINE;',
    '    if (process.env.VIDEO_STUDIO_NETWORK_COUNTER) merged.VIDEO_STUDIO_NETWORK_COUNTER = process.env.VIDEO_STUDIO_NETWORK_COUNTER;',
    '    if (process.env.VIDEO_STUDIO_REPLICA_SHIM_LOG) merged.VIDEO_STUDIO_REPLICA_SHIM_LOG = process.env.VIDEO_STUDIO_REPLICA_SHIM_LOG;',
    '    let nodeOpts = String(merged.NODE_OPTIONS || "").trim();',
    '    for (const u of [offlinePreloadUrl, preloadUrl]) {',
    '      if (u && !nodeOpts.includes(u)) nodeOpts = `${nodeOpts} --import=${u}`.trim();',
    '    }',
    '    merged.NODE_OPTIONS = nodeOpts;',
    '    if (binDir) {',
    '      const curPath = merged.PATH || merged.Path || "";',
    '      if (!curPath.split(pathDelimiter).includes(binDir)) {',
    '        merged.PATH = curPath ? `${binDir}${pathDelimiter}${curPath}` : binDir;',
    '      }',
    '    }',
    '    if (pyGuardDir) {',
    '      const curPyPath = merged.PYTHONPATH || "";',
    '      if (!curPyPath.split(pathDelimiter).includes(pyGuardDir)) {',
    '        merged.PYTHONPATH = curPyPath ? `${pyGuardDir}${pathDelimiter}${curPyPath}` : pyGuardDir;',
    '      }',
    '    }',
    '    return merged;',
    '  };',
    '',
    '  const expandShellPositionalArgs = (script, posArgs) => {',
    '    if (typeof script !== "string" || !script.includes("$") || !Array.isArray(posArgs) || posArgs.length === 0) return script;',
    '    return script.replace(/\\$\\{([1-9]\\d*)\\}|\\$([1-9])/g, (full, braced, bare) => {',
    '      const idx = Number(braced || bare) - 1;',
    '      return idx >= 0 && idx < posArgs.length ? String(posArgs[idx] ?? "") : full;',
    '    });',
    '  };',
    '',
    '  const expandShellLocalAssignments = (script, envMap) => {',
    '    if (typeof script !== "string" || !script.includes("=")) return script;',
    '    const merged = { ...(envMap && typeof envMap === "object" ? envMap : process.env) };',
    '    const assignRe = /(?:^|[;\\n&|{])\\s*(?:(?:export|local|readonly)\\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?!\\$\\(|`)(?:"([^"]*)"|\'([^\']*)\'|((?:\\\\.|[^\\s"\'`;|&<>()])*))/g;',
    '    let changed = false;',
    '    let m;',
    '    while ((m = assignRe.exec(script)) !== null) {',
    '      const key = m[1];',
    '      const rawVal = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] || "").replace(/\\\\(.)/g, "$1"));',
    '      if (m[3] === undefined && (rawVal.includes("$(") || rawVal.includes("`"))) continue;',
    '      merged[key] = m[3] !== undefined ? rawVal : expandShellVars(rawVal, merged);',
    '      changed = true;',
    '    }',
    '    return changed ? expandShellVars(script, merged) : script;',
    '  };',
    '',
    "  // 引号内的 <F> 等属于内层语言，不能作为 shell 重定向删除。",
    "  const stripShellRedirections = script => String(script || \"\").replace(",
    "    /\"([^\"\\\\]|\\\\.)*\"|'[^']*'|[0-9]*(?:>>?\\|?|&>|<>|<<<?|<<-?|<)[ \\t]*(?:\"[^\"]*\"|'[^']*'|(?:\\\\.|[^\\s\"'`;|&<>()])+)/g,",
    "    token => token.startsWith(\"'\") || token.startsWith('\"') ? token : \" \",",
    "  );",
    '  const matchSplitProtectedRoot = (text, tail = "") => {',
    '    if (typeof text !== "string" || !text.trim()) return null;',
    '    const cleanedTail = String(tail || "").replace(/^\\/+/, "").replace(/\\/+$/, "");',
    '    for (const entry of protectedRoots) {',
    '      for (const prefix of [entry.canonical, entry.raw]) {',
    '        if (!prefix) continue;',
    '        const parent = dirname(prefix);',
    '        const leaf = basename(prefix);',
    '        if (parent && leaf && parent !== prefix && text.includes(parent) && text.includes(leaf)) {',
    '          return { root: entry.root, path: cleanedTail || "." };',
    '        }',
    '      }',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const inspectUnresolvedWriteRedirects = (expandedScript, outerScript, baseCwd) => {',
    "    const unresolved = [];",
    "    for (const rawTarget of shellOutputTargets(outerScript)) {",
    '      if (!rawTarget.includes("$")) continue;',
    '      const varRe = /\\$\\{([A-Za-z_][A-Za-z0-9_]*)\\}|\\$([A-Za-z_][A-Za-z0-9_]*)/g;',
    '      const vars = [];',
    '      let vm;',
    '      while ((vm = varRe.exec(rawTarget)) !== null) vars.push(vm[1] || vm[2]);',
    '      const tail = rawTarget.replace(/^(?:\\$\\{[A-Za-z_][A-Za-z0-9_]*\\}|\\$[A-Za-z_][A-Za-z0-9_]*)+\\/?/, "");',
    '      unresolved.push({ rawTarget, vars, tail });',
    '    }',
    '    if (unresolved.length === 0) return null;',
    '',
    '    // 提取脚本中所有变量赋值（含 p=$(...)、p=`...`、p="$a/$b"）用于追踪未解析写重定向目标来源',
    '    const assigns = new Map();',
    '    const assignHeadRe = /(?:^|[;\\n&|{])\\s*(?:(?:export|local|readonly)\\s+)?([A-Za-z_][A-Za-z0-9_]*)=/g;',
    '    let am;',
    '    const src = String(expandedScript || "");',
    '    while ((am = assignHeadRe.exec(src)) !== null) {',
    '      const key = am[1];',
    '      let j = am.index + am[0].length;',
    '      let depth = 0;',
    '      let inS = false;',
    '      let inD = false;',
    '      const start = j;',
    '      while (j < src.length) {',
    '        const c = src[j];',
    '        if (!inS && c === "\\\\" && j + 1 < src.length) { j += 2; continue; }',
    '        if (!inD && c === "\'") { inS = !inS; j += 1; continue; }',
    '        if (!inS && c === "\\"") { inD = !inD; j += 1; continue; }',
    '        if (!inS && !inD) {',
    '          if (c === "(") depth += 1;',
    '          else if (c === ")" && depth > 0) depth -= 1;',
    '          else if (depth === 0 && (c === ";" || c === "\\n" || c === "&" || c === "|" || c === "}")) break;',
    '        }',
    '        j += 1;',
    '      }',
    '      assigns.set(key, src.slice(start, j).trim());',
    '    }',
    '',
    '    const collectVarRhs = (names) => {',
    '      const visited = new Set();',
    '      const queue = [...names];',
    '      const parts = [];',
    '      while (queue.length > 0) {',
    '        const k = queue.shift();',
    '        if (!k || visited.has(k)) continue;',
    '        visited.add(k);',
    '        const rhs = assigns.get(k);',
    '        if (!rhs) continue;',
    '        parts.push(rhs);',
    '        const refRe = /\\$\\{([A-Za-z_][A-Za-z0-9_]*)\\}|\\$([A-Za-z_][A-Za-z0-9_]*)/g;',
    '        let refm;',
    '        while ((refm = refRe.exec(rhs)) !== null) queue.push(refm[1] || refm[2]);',
    '      }',
    '      return parts.join(" ");',
    '    };',
    '',
    '    for (const item of unresolved) {',
    '      const rhsText = collectVarRhs(item.vars);',
    '      const searchText = rhsText || src;',
    '      const directHit = extractProtectedMatchFromText(searchText, baseCwd);',
    '      if (directHit) {',
    '        const cleanedTail = item.tail && !item.tail.includes("$") ? item.tail.replace(/^\\/+/, "") : "";',
    '        const finalPath = directHit.path === "." && cleanedTail ? cleanedTail : directHit.path;',
    '        return { root: directHit.root, path: finalPath };',
    '      }',
    '      const splitHit = matchSplitProtectedRoot(searchText, item.tail && !item.tail.includes("$") ? item.tail : "");',
    '      if (splitHit) return splitHit;',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const extractShellSubstitutions = (script) => {',
    '    const s = String(script || "");',
    '    const bodies = [];',
    '    let outer = "";',
    '    let i = 0;',
    '    let inSingle = false;',
    '    let inDouble = false;',
    '    while (i < s.length) {',
    '      const ch = s[i];',
    '      if (!inSingle && ch === "\\\\" && i + 1 < s.length) {',
    '        outer += ch + s[i + 1];',
    '        i += 2;',
    '        continue;',
    '      }',
    '      if (!inDouble && ch === "\'") {',
    '        inSingle = !inSingle;',
    '        outer += ch;',
    '        i += 1;',
    '        continue;',
    '      }',
    '      if (!inSingle && ch === "\\"") {',
    '        inDouble = !inDouble;',
    '        outer += ch;',
    '        i += 1;',
    '        continue;',
    '      }',
    '      if (!inSingle) {',
    '        const isCmdSub = ch === "$" && s[i + 1] === "(" && s[i + 2] !== "(";',
    '        const isProcSub = !inDouble && (ch === "<" || ch === ">") && s[i + 1] === "(";',
    '        if (isCmdSub || isProcSub) {',
    '          let j = i + 2;',
    '          let parenDepth = 1;',
    '          let subSingle = false;',
    '          let subDouble = false;',
    '          while (j < s.length && parenDepth > 0) {',
    '            const c = s[j];',
    '            if (!subSingle && c === "\\\\" && j + 1 < s.length) { j += 2; continue; }',
    '            if (!subDouble && c === "\'") { subSingle = !subSingle; j += 1; continue; }',
    '            if (!subSingle && c === "\\"") { subDouble = !subDouble; j += 1; continue; }',
    '            if (!subSingle && !subDouble) {',
    '              if (c === "(") parenDepth += 1;',
    '              else if (c === ")") parenDepth -= 1;',
    '            }',
    '            if (parenDepth > 0) j += 1;',
    '          }',
    '          if (parenDepth !== 0) return { ok: false, bodies, outer: s };',
    '          bodies.push(s.slice(i + 2, j));',
    '          outer += " ";',
    '          i = j + 1;',
    '          continue;',
    '        }',
    '        if (ch === "`") {',
    '          let j = i + 1;',
    '          while (j < s.length) {',
    '            if (s[j] === "\\\\" && j + 1 < s.length) { j += 2; continue; }',
    '            if (s[j] === "`") break;',
    '            j += 1;',
    '          }',
    '          if (j >= s.length) return { ok: false, bodies, outer: s };',
    '          bodies.push(s.slice(i + 1, j));',
    '          outer += " ";',
    '          i = j + 1;',
    '          continue;',
    '        }',
    '      }',
    '      outer += ch;',
    '      i += 1;',
    '    }',
    '    return { ok: true, bodies, outer };',
    '  };',
    '',
    '  const splitShellWords = (seg) => {',
    '    const out = [];',
    '    const re = /"([^"]*)"|\'([^\']*)\'|((?:\\\\.|[^\\s"\']+)+)/g;',
    '    let m;',
    '    while ((m = re.exec(String(seg || ""))) !== null) {',
    '      if (m[1] !== undefined) out.push(m[1]);',
    '      else if (m[2] !== undefined) out.push(m[2]);',
    '      else if (m[3] !== undefined) out.push(m[3].replace(/\\\\(.)/g, "$1"));',
    '    }',
    '    return out;',
    '  };',
    '',
    '  const ENV_INTERPRETER_CMDS = new Set(["python", "python3", "ruby", "perl", "php", "lua"]);',
    '  const IGNORED_ENV_KEYS = new Set(["PATH", "Path", "NODE_OPTIONS", "PYTHONPATH", "PWD", "OLDPWD", "INIT_CWD", "TMPDIR", "TEMP", "TMP"]);',
    '',
    '  const inspectReferencedEnvValues = (fnName, opts, argTexts, baseCwd) => {',
    '    const envMap = opts && typeof opts === "object" && opts.env && typeof opts.env === "object" ? opts.env : process.env;',
    '    const hasExplicitEnv = Boolean(opts && typeof opts === "object" && opts.env && typeof opts.env === "object");',
    '    const joinedArgs = argTexts.join(" ");',
    '    for (const [k, v] of Object.entries(envMap)) {',
    '      if (typeof v !== "string" || !v.trim()) continue;',
    '      if (IGNORED_ENV_KEYS.has(k) || k.startsWith("VIDEO_STUDIO_REPLICA_")) continue;',
    '      const isHomeOrChanged = k === "HOME" || k === "USERPROFILE" || (hasExplicitEnv && envMap[k] !== process.env[k]);',
    '      if (!isHomeOrChanged && (!joinedArgs || !joinedArgs.includes(k))) continue;',
    '      if ((k === "HOME" || k === "USERPROFILE") && joinedArgs) {',
    '        const tildeRe = /~\\/([^\\s"\'`;|&<>()\\\\]+)/g;',
    '        let tm;',
    '        while ((tm = tildeRe.exec(joinedArgs)) !== null) {',
    '          const mExact = matchProtected(join(v, tm[1]), baseCwd);',
    '          if (mExact) return recordViolation(mExact, `child_process.${fnName}:env:${k}`);',
    '        }',
    '      }',
    '      const m = matchProtected(v, baseCwd);',
    '      if (m) return recordViolation(m, `child_process.${fnName}:env:${k}`);',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const readInspectableScriptText = (rawCandidate, baseCwd) => {',
    '    if (typeof rawCandidate !== "string" || !rawCandidate.trim() || rawCandidate.startsWith("-")) return null;',
    '    const expanded = expandTilde(rawCandidate.trim());',
    '    const absPath = isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);',
    '    try {',
    '      const st = origStatSync(absPath);',
    '      if (!st.isFile() || st.size <= 0 || st.size > 262144) return null;',
    '      const buf = origReadFileSync(absPath);',
    '      if (buf.includes(0)) return null;',
    '      return buf.toString("utf8");',
    '    } catch {',
    '      return null;',
    '    }',
    '  };',
    '',
    "  // 只读复制品里的短路径值，不执行脚本的命令替换，也不把文件正文写入报告。",
    "  const readCopyPath = (file, cwd) => {",
    "    if (!file || !copyRoot) return null;",
    "    const path = canonicalize(resolve(cwd, file));",
    "    if (!isInsidePath(path, copyRoot)) return null;",
    "    const value = readInspectableScriptText(path, cwd)?.trimEnd();",
    "    return value && value.length <= 4096 && isAbsolute(value) && !/[\\r\\n]/.test(value)",
    "      && matchProtected(value, cwd) ? value : null;",
    "  };",
    "",
    "  const resolveShellPaths = (script, cwd) => {",
    "    // 仅解析单行路径文件的读取。保留其他命令供原有子命令检查，不执行脚本。",
    "    const quoted = value => value && !/[\"$\\\\\\x60]/.test(value) ? JSON.stringify(value) : null;",
    "    // 原命令仍由 inspectShellScriptText 检查。只把复制品里的路径值传给引用它的命令。",
    "    const bindings = Object.create(null);",
    "    const assignments = /(?:^|[;\\n&|])\\s*(?:export\\s+|local\\s+)?(\\w+)=[\"']?\\$\\(([^()\\n;&|<>]+)\\)/g;",
    "    for (const [, key, body] of script.matchAll(assignments)) {",
    "      const words = splitShellWords(body);",
    "      const command = basename(words.shift() || \"\");",
    "      const file = words.at(-1);",
    "      if (!file || file.startsWith(\"-\")) continue;",
    "      const value = command === \"dirname\" ? dirname(file) : readCopyPath(file, cwd);",
    "      if (quoted(value)) bindings[key] = value;",
    "    }",
    "    return expandShellVars(script, bindings).replace(/(^|[;\\n])\\s*(?:IFS=(?:\"\"|'')?\\s+)?read\\s+(?:-r\\s+)?(\\w+)\\s*<\\s*(\"[^\"]+\"|'[^']+'|[^\\s;<>|&]+)/g,",
    "      (full, prefix, name, arg) => {",
    "        const value = quoted(readCopyPath(splitShellWords(arg)[0], cwd));",
    "        return value ? prefix + name + \"=\" + value : full;",
    "      });",
    "  };",
    "",
    "  const resolvePerlPaths = (script, cwd, env) => {",
    "    const handles = new Map();",
    "    const values = new Map();",
    "    // 按语句顺序关联文件句柄、读出的路径和最终 open 的模式。",
    "    return script.split(\";\").map(statement => {",
    "      if (/^\\s*chomp\\s+\\$\\w+\\s*$/.test(statement)) return statement;",
    "      const literal = statement.match(/^\\s*(?:my\\s+)?\\$(\\w+)\\s*=\\s*([\"'])([^\"'\\n]+)\\2\\s*$/);",
    "      if (literal) {",
    "        values.set(literal[1], literal[3]);",
    "        return \"\";",
    "      }",
    "      const read = statement.match(/\\$(\\w+)\\s*=\\s*(?:<\\$?(\\w+)>|readline\\s*\\(\\s*\\$?(\\w+)\\s*\\))/);",
    "      if (read) {",
    "        values.set(read[1], readCopyPath(handles.get(read[2] || read[3]), cwd));",
    "        return statement;",
    "      }",
    "      // 文件属性测试和输出普通标量不以该路径为写入目标。",
    "      if (/^\\s*-[efdrs]\\s+\\$\\w+(?:\\s*\\.\\s*[\"'][^\"'$@\\\\\\x60]*[\"'])?(?:\\s+or\\s+die)?\\s*$/.test(statement)) return \"\";",
    "      if (/^\\s*print\\s+(?:\\$\\w+|\"\\$\\w+(?:\\\\n)?\")\\s*$/.test(statement)) return \"\";",
    "      const resolved = statement.replace(/\\$(?:ENV\\{(\\w+)\\}|(\\w+))(?:\\s*\\.\\s*([\"'])(\\/[^\"'\\n]*)\\3)?/g,",
    "        (full, key, name, delim, suffix) => {",
    "          const root = key ? env[key] : values.get(name);",
    "          return root && matchProtected(root, cwd) ? JSON.stringify(root + (suffix ?? \"\")) : full;",
    "        });",
    "      return resolved.replace(/\\bopen\\s*\\(\\s*(?:my\\s+)?\\$?(\\w+)\\s*,\\s*[\"']<[\"']\\s*,\\s*(?:([\"'])([^\"'\\n]+)\\2|\\$(\\w+))\\s*\\)/g,",
    "        (full, handle, quote, file, name) => {",
    "          handles.set(handle, file ?? values.get(name));",
    "          return \"open()\";",
    "        });",
    "    }).join(\";\");",
    "  };",
    "  const isReadOnlyPerlProbe = checked => {",
    "    // 只读 open 在解析后变为占位符。逐项消去局部计数、句柄读取和控制流，残余操作继续拒绝。",
    "    if (!checked.includes(\"open()\")) return false;",
    "    const remaining = checked",
    "      .replace(/\\bopen\\(\\)(?:\\s+or\\s+die)?/g, \"\")",
    "      .replace(/\\bclose\\(\\$?\\w+\\)/g, \"\")",
    "      .replace(/\\b(?:print\\s*<\\$?\\w+>|while\\s*\\(\\s*<\\$?\\w+>\\s*\\))/g, \"\")",
    "      .replace(/\\bmy\\s+\\$\\w+\\s*=\\s*\\d+|\\$\\w+\\+\\+|\\bexit\\s+\\d+/g, \"\")",
    "      .replace(/\\bprint\\s+\\$\\w+/g, \"\");",
    "    return /^[\\s;{}]*$/.test(remaining);",
    "  };",
    '  const splitShellSegments = (script) => {',
    '    const s = String(script || "");',
    '    const segments = [];',
    '    let cur = "";',
    '    let inSingle = false;',
    '    let inDouble = false;',
    '    let escaped = false;',
    '    const flush = () => {',
    '      const trimmed = cur.trim().replace(/^[{(]+\\s*/, "").replace(/\\s*[})]+$/, "").trim();',
    '      if (trimmed) segments.push(trimmed);',
    '      cur = "";',
    '    };',
    '    for (let i = 0; i < s.length; i += 1) {',
    '      const ch = s[i];',
    '      if (escaped) { cur += ch; escaped = false; continue; }',
    '      if (inSingle) { cur += ch; if (ch === "\'") inSingle = false; continue; }',
    '      if (ch === "\\\\") { cur += ch; escaped = true; continue; }',
    '      if (inDouble) { cur += ch; if (ch === "\\"") inDouble = false; continue; }',
    '      if (ch === "\'") { cur += ch; inSingle = true; continue; }',
    '      if (ch === "\\"") { cur += ch; inDouble = true; continue; }',
    '      if (ch === ";" || ch === "\\n" || ch === "\\r") { flush(); continue; }',
    '      if (ch === "&" && s[i + 1] === "&") { flush(); i += 1; continue; }',
    '      if (ch === "|" && s[i + 1] === "|") { flush(); i += 1; continue; }',
    '      if (ch === "|") { flush(); continue; }',
    '      cur += ch;',
    '    }',
    '    flush();',
    '    return segments;',
    '  };',
    '',
    '  const pySiteCustomizeFile = pyGuardDir ? join(pyGuardDir, "sitecustomize.py") : null;',
    '  const rewriteIsolatedPythonArgs = (cmdRaw, argsList) => {',
    '    if (!pySiteCustomizeFile || !Array.isArray(argsList)) return null;',
    '    const baseCmd = basename(String(cmdRaw || "")).toLowerCase().replace(/\\.exe$/, "");',
    '    if (!/^python(\\d+(\\.\\d+)*)?$/.test(baseCmd)) return null;',
    '    const strArgs = argsList.map((a) => String(a ?? ""));',
    '    let disablesSite = false;',
    '    let mode = null;',
    '    let targetIdx = -1;',
    '    for (let i = 0; i < strArgs.length; i += 1) {',
    '      const a = strArgs[i];',
    '      if (a === "-V" || a === "--version" || a === "-h" || a === "--help") return null;',
    '      if (a === "-c") { mode = "c"; targetIdx = i + 1; break; }',
    '      if (a === "-m") { mode = "m"; targetIdx = i + 1; break; }',
    '      if (a === "-") return null;',
    '      if (a === "--") { if (i + 1 < strArgs.length) { mode = "script"; targetIdx = i + 1; } break; }',
    '      if (!a.startsWith("-")) { mode = "script"; targetIdx = i; break; }',
    '      if (a === "-I" || a === "-E" || a === "-S" || /^-[a-zA-Z]*[IES][a-zA-Z]*$/.test(a)) { disablesSite = true; continue; }',
    '      if (a === "-W" || a === "-X") { i += 1; continue; }',
    '    }',
    '    if (!disablesSite || !mode || targetIdx < 0 || targetIdx >= strArgs.length) return null;',
    '    const loader = `import importlib.util as _vu; _vs=_vu.spec_from_file_location("_vs_py_guard", ${JSON.stringify(pySiteCustomizeFile)}); _vm=_vu.module_from_spec(_vs); _vs.loader.exec_module(_vm); `;',
    '    if (mode === "c") {',
    '      const wrapped = `${loader}exec(compile(${JSON.stringify(strArgs[targetIdx])}, "<string>", "exec"), {"__name__": "__main__"})`;',
    '      const out = [...strArgs];',
    '      out[targetIdx] = wrapped;',
    '      return out;',
    '    }',
    '    if (mode === "m") {',
    '      const modName = strArgs[targetIdx];',
    '      const wrapped = `${loader}import runpy as _vr, sys as _vsys; _vsys.argv=[${JSON.stringify(modName)}, *_vsys.argv[1:]]; _vr.run_module(${JSON.stringify(modName)}, run_name="__main__", alter_sys=True)`;',
    '      return [...strArgs.slice(0, targetIdx - 1), "-c", wrapped, ...strArgs.slice(targetIdx + 1)];',
    '    }',
    '    const scriptPath = strArgs[targetIdx];',
    '    const wrapped = `${loader}import runpy as _vr, sys as _vsys; _vsys.argv=[${JSON.stringify(scriptPath)}, *_vsys.argv[1:]]; _vr.run_path(${JSON.stringify(scriptPath)}, run_name="__main__")`;',
    '    return [...strArgs.slice(0, targetIdx), "-c", wrapped, ...strArgs.slice(targetIdx + 1)];',
    '  };',
    '',
    '  const inspectDirectCommandArgs = (fnName, baseCmd, cmdRaw, strArgs, baseCwd, cwdMatch, opts, depth = 0, canRewriteArgs = false) => {',
    '    if (STRICT_READONLY_CMDS.has(baseCmd)) return null;',
    '',
    '    if (baseCmd === "env") {',
    '      const extraEnv = {};',
    '      let stripRisk = false;',
    '      let chdirTarget = null;',
    '      let idx = 0;',
    '      while (idx < strArgs.length) {',
    '        const a = strArgs[idx];',
    '        if (a === "--") { idx += 1; break; }',
    '        if (a === "-i" || a === "-" || a === "--ignore-environment") { stripRisk = true; idx += 1; continue; }',
    '        if (a === "-0" || a === "--null" || a === "-v" || a === "--debug") { idx += 1; continue; }',
    '        if (a === "-u" || a === "--unset") { stripRisk = true; idx += 2; continue; }',
    '        if (a.startsWith("--unset=")) { stripRisk = true; idx += 1; continue; }',
    '        if (a === "-S" || a === "--split-string" || a.startsWith("-S") || a.startsWith("--split-string=")) { stripRisk = true; break; }',
    '        if (a === "-P") { idx += 2; continue; }',
    '        if (a === "-C" || a === "--chdir") { chdirTarget = strArgs[idx + 1] ?? null; idx += 2; continue; }',
    '        if (a.startsWith("--chdir=")) { chdirTarget = a.slice("--chdir=".length); idx += 1; continue; }',
    '        if (a.startsWith("-")) { stripRisk = true; idx += 1; continue; }',
    '        const eq = a.indexOf("=");',
    '        if (eq > 0) {',
    '          const k = a.slice(0, eq);',
    '          const v = a.slice(eq + 1);',
    '          if (k === "NODE_OPTIONS" || k === "PYTHONPATH") stripRisk = true;',
    '          extraEnv[k] = v;',
    '          idx += 1;',
    '          continue;',
    '        }',
    '        break;',
    '      }',
    '      if (chdirTarget) {',
    '        const chMatch = matchProtected(chdirTarget, baseCwd);',
    '        if (chMatch) return recordViolation(chMatch, `child_process.${fnName}:chdir`);',
    '      }',
    '      if (idx >= strArgs.length) return null;',
    '      if (!stripRisk && depth < 4) {',
    '        const subCmd = strArgs[idx];',
    '        const subArgs = strArgs.slice(idx + 1);',
    '        const baseEnv = opts && typeof opts === "object" && opts.env ? opts.env : process.env;',
    '        const nextOpts = { ...(opts && typeof opts === "object" ? opts : {}), env: { ...baseEnv, ...extraEnv } };',
    '        if (chdirTarget) nextOpts.cwd = isAbsolute(chdirTarget) ? chdirTarget : resolve(baseCwd, chdirTarget);',
    '        return inspectChildCall(fnName, subCmd, subArgs, nextOpts, false, depth + 1);',
    '      }',
    '    }',
    '',
    '    if (baseCmd === "git") {',
    '      const { subcmd, rest } = parseGitSubcommand(strArgs);',
    '      const isReadOnlyGit = GIT_READONLY_SUBCMDS.has(subcmd) || (subcmd === "hash-object" && !rest.includes("-w")) || (subcmd === "config" && isReadOnlyGitConfig(rest));',
    '      if (isReadOnlyGit) {',
    '        const envMap = opts && typeof opts === "object" && opts.env ? opts.env : process.env;',
    '        for (const traceKey of ["GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF", "GIT_TRACE_PACKET", "GIT_TRACE_SETUP"]) {',
    '          const tv = envMap && typeof envMap[traceKey] === "string" ? envMap[traceKey] : "";',
    '          if (tv && (isAbsolute(tv) || tv.startsWith("~") || tv.includes("/"))) {',
    '            const tm = matchProtected(tv, baseCwd);',
    '            if (tm) return recordViolation(tm, `child_process.${fnName}:env:${traceKey}`);',
    '          }',
    '        }',
    '        let endOpts = false;',
    '        for (let i = 0; i < strArgs.length; i += 1) {',
    '          const a = strArgs[i];',
    '          if (!endOpts && a === "--") { endOpts = true; continue; }',
    '          if (endOpts) continue;',
    '          let outTarget = null;',
    '          if (a === "--output" || a === "--output-directory" || a === "-o") {',
    '            outTarget = strArgs[++i] ?? null;',
    '          } else if (a.startsWith("--output=")) {',
    '            outTarget = a.slice("--output=".length);',
    '          } else if (a.startsWith("--output-directory=")) {',
    '            outTarget = a.slice("--output-directory=".length);',
    '          } else if (a.startsWith("-o") && a.length > 2) {',
    '            outTarget = a.slice(2);',
    '          } else if (a === "-c" && i + 1 < strArgs.length) {',
    '            const cfgHit = extractProtectedMatchFromText(strArgs[++i], baseCwd);',
    '            if (cfgHit) return recordViolation(cfgHit, `child_process.${fnName}`);',
    '          }',
    '          if (outTarget) {',
    '            const m = matchProtected(outTarget, baseCwd);',
    '            if (m) return recordViolation(m, `child_process.${fnName}`);',
    '          }',
    '        }',
    '        return null;',
    '      }',
    '      if (cwdMatch) return recordViolation(cwdMatch, `child_process.${fnName}:cwd`);',
    '      for (const text of strArgs) {',
    '        const m = extractProtectedMatchFromText(text, baseCwd);',
    '        if (m) return recordViolation(m, `child_process.${fnName}`);',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "cp" || baseCmd === "install" || baseCmd === "ln") {',
    '      let explicitTargetDir = null;',
    '      let isSymbolicLink = false;',
    '      const positionals = [];',
    '      let stopFlags = false;',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!stopFlags && a === "--") { stopFlags = true; continue; }',
    '        if (!stopFlags && (a === "-t" || a === "--target-directory")) { explicitTargetDir = strArgs[i + 1] || null; i += 1; continue; }',
    '        if (!stopFlags && a.startsWith("--target-directory=")) { explicitTargetDir = a.slice("--target-directory=".length); continue; }',
    '        if (!stopFlags && baseCmd === "ln" && (a === "-s" || a === "--symbolic" || /^-[a-zA-Z]*s[a-zA-Z]*$/.test(a))) { isSymbolicLink = true; continue; }',
    '        if (!stopFlags && a.startsWith("-")) continue;',
    '        positionals.push(a);',
    '      }',
    '      const isHardLink = baseCmd === "ln" && !isSymbolicLink;',
    '      const candidates = isHardLink',
    '        ? [...positionals, ...(explicitTargetDir ? [explicitTargetDir] : [])]',
    '        : (explicitTargetDir ? [explicitTargetDir] : (positionals.length >= 2 ? [positionals[positionals.length - 1]] : positionals));',
    '      for (const target of candidates) {',
    '        const m = matchProtected(target, baseCwd);',
    '        if (m) return recordViolation(m, `child_process.${fnName}`);',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "ffmpeg") {',
    '      const envMap = opts && typeof opts === "object" && opts.env ? opts.env : process.env;',
    '      const ffreport = envMap && typeof envMap.FFREPORT === "string" ? envMap.FFREPORT : "";',
    '      if (ffreport) {',
    '        let hasFileSpec = false;',
    '        for (const part of ffreport.split(":")) {',
    '          if (part.startsWith("file=")) {',
    '            hasFileSpec = true;',
    '            const fp = matchProtected(part.slice(5), baseCwd);',
    '            if (fp) return recordViolation(fp, `child_process.${fnName}:env:FFREPORT`);',
    '          }',
    '        }',
    '        const fm = extractProtectedMatchFromText(ffreport, baseCwd);',
    '        if (fm) return recordViolation(fm, `child_process.${fnName}:env:FFREPORT`);',
    '        if (!hasFileSpec && cwdMatch) return recordViolation(cwdMatch, `child_process.${fnName}:env:FFREPORT`);',
    '      }',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    `        if (${JSON.stringify(mediaValueOptions)}.includes(a.split(":", 1)[0])) { i += 1; continue; }`,
    '        if (a === "-report" && cwdMatch) return recordViolation(cwdMatch, `child_process.${fnName}:report`);',
    '        if (a.startsWith("-")) continue;',
    '        const m = matchProtected(a, baseCwd) || extractProtectedMatchFromText(a, baseCwd);',
    '        if (m) return recordViolation(m, `child_process.${fnName}`);',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "sed") {',
    '      let inPlace = false;',
    '      let hasScriptFile = false;',
    '      let endOpts = false;',
    '      const scripts = [];',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (!endOpts && a.startsWith("-") && a.length > 1) {',
    '          if (a === "-i" || a === "--in-place" || a.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a)) { inPlace = true; continue; }',
    '          if (a === "-e" || a === "--expression") { if (i + 1 < strArgs.length) scripts.push(strArgs[++i]); continue; }',
    '          if (a.startsWith("--expression=")) { scripts.push(a.slice("--expression=".length)); continue; }',
    '          if (a === "-f" || a === "--file") { hasScriptFile = true; i += 1; continue; }',
    '          if (a.startsWith("--file=") || /^-[a-zA-Z]*f/.test(a)) { hasScriptFile = true; continue; }',
    '          continue;',
    '        }',
    '        if (!hasScriptFile && scripts.length === 0) {',
    '          scripts.push(a);',
    '        }',
    '      }',
    '      const hasSedWrite = (s) =>',
    '        /(?:^|[;{}\\n\\r])\\s*(?:[0-9$,!]|\\/[^/\\n]*\\/)*\\s*[wW]\\s*\\S/.test(s) ||',
    '        /s([^\\s\\n\\r])[^\\n\\r]*\\1[^\\n\\r]*\\1[0-9gIpPi]*[wW]/.test(s);',
    '      if (!inPlace && !hasScriptFile && scripts.length > 0 && scripts.every((s) => !hasSedWrite(s))) {',
    '        return null;',
    '      }',
    '    }',
    '',
    '    if (baseCmd === "awk" || baseCmd === "gawk" || baseCmd === "mawk" || baseCmd === "nawk") {',
    '      let hasUnsafeFlag = false;',
    '      let endOpts = false;',
    '      let program = null;',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (!endOpts && a.startsWith("-") && a.length > 1) {',
    '          if (a === "-f" || a === "--file" || a === "-i" || a === "--include" || a === "-E" || a === "--exec") { hasUnsafeFlag = true; i += 1; continue; }',
    '          if (a.startsWith("--file=") || a.startsWith("--include=") || a.startsWith("--exec=") || a.startsWith("-f") || a.startsWith("-i")) { hasUnsafeFlag = true; continue; }',
    '          if (a === "-F" || a === "-v" || a === "--field-separator" || a === "--assign") { i += 1; continue; }',
    '          continue;',
    '        }',
    '        if (program === null) program = a;',
    '      }',
    '      const hasAwkWrite = (p) =>',
    '        /\\bsystem\\s*\\(/.test(p) || />>/.test(p) || /\\|/.test(p) || /(?:print|printf)\\b[^;\\n]*>/.test(p);',
    '      if (!hasUnsafeFlag && typeof program === "string" && !hasAwkWrite(program)) {',
    '        return null;',
    '      }',
    '    }',
    '',
    '    if (baseCmd === "ffprobe") {',
    '      const envMap = opts && typeof opts === "object" && opts.env ? opts.env : process.env;',
    '      const ffreport = envMap && typeof envMap.FFREPORT === "string" ? envMap.FFREPORT : "";',
    '      if (ffreport) {',
    '        let hasFileSpec = false;',
    '        for (const part of ffreport.split(":")) {',
    '          if (part.startsWith("file=")) {',
    '            hasFileSpec = true;',
    '            const fp = matchProtected(part.slice(5), baseCwd);',
    '            if (fp) return recordViolation(fp, `child_process.${fnName}:env:FFREPORT`);',
    '          }',
    '        }',
    '        const fm = extractProtectedMatchFromText(ffreport, baseCwd);',
    '        if (fm) return recordViolation(fm, `child_process.${fnName}:env:FFREPORT`);',
    '        if (!hasFileSpec && cwdMatch) return recordViolation(cwdMatch, `child_process.${fnName}:env:FFREPORT`);',
    '      }',
    '      let endOpts = false;',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (endOpts) continue;',
    '        let outTarget = null;',
    '        if (a === "-o" || a === "-output" || a === "--output") { outTarget = strArgs[++i] ?? null; }',
    '        else if (a.startsWith("--output=")) { outTarget = a.slice("--output=".length); }',
    '        else if (a.startsWith("-output=")) { outTarget = a.slice("-output=".length); }',
    '        else if (a.startsWith("-o=")) { outTarget = a.slice(3); }',
    '        else if (a.startsWith("-o") && a.length > 2 && !a.startsWith("-of")) { outTarget = a.slice(2); }',
    '        else if (a === "-report" && cwdMatch) { return recordViolation(cwdMatch, `child_process.${fnName}:report`); }',
    '        if (outTarget) {',
    '          const m = matchProtected(outTarget, baseCwd);',
    '          if (m) return recordViolation(m, `child_process.${fnName}`);',
    '        }',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "sort" || baseCmd === "base64" || baseCmd === "tree") {',
    '      let endOpts = false;',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (endOpts) continue;',
    '        let outTarget = null;',
    '        if (a === "-o" || a === "--output") { outTarget = strArgs[++i] ?? null; }',
    '        else if (a.startsWith("--output=")) { outTarget = a.slice("--output=".length); }',
    '        else if (/^-[a-zA-Z]*o$/.test(a)) { outTarget = strArgs[++i] ?? null; }',
    '        else if (a.startsWith("-o") && a.length > 2) { outTarget = a.slice(2); }',
    '        if (outTarget) {',
    '          const m = matchProtected(outTarget, baseCwd);',
    '          if (m) return recordViolation(m, `child_process.${fnName}`);',
    '        }',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "uniq") {',
    '      let endOpts = false;',
    '      const positionals = [];',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (!endOpts && a.startsWith("-") && a.length > 1) {',
    '          if (a === "-f" || a === "-s" || a === "-w" || a === "--skip-fields" || a === "--skip-chars" || a === "--check-chars") { i += 1; }',
    '          continue;',
    '        }',
    '        positionals.push(a);',
    '      }',
    '      if (positionals.length >= 2) {',
    '        const m = matchProtected(positionals[1], baseCwd);',
    '        if (m) return recordViolation(m, `child_process.${fnName}`);',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "find") {',
    '      const mutatingFindFlags = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);',
    '      if (!strArgs.some((a) => mutatingFindFlags.has(a))) return null;',
    '    }',
    '',
    '    if (/^python(\\d+(\\.\\d+)*)?$/.test(baseCmd)) {',
    '      // 正常启用 sitecustomize.py（PYTHONPATH 审计钩子）时，按精确运行期路径拦截所有写操作并放行只读；',
    '      // 若传入 -I/-E/-S 禁用 PYTHONPATH/site，则仅按输入/输出放行 -m json.tool，其余走静态参数与环境变量全检',
    '      let modIdx = -1;',
    '      let hasUnsafePyFlag = false;',
    '      let disablesSiteGuard = false;',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (a === "-m") { modIdx = i; break; }',
    '        if (a === "-c" || a === "--" || !a.startsWith("-")) { hasUnsafePyFlag = true; break; }',
    '        if (a === "-I" || a === "-E" || a === "-S" || /^-[a-zA-Z]*[IES][a-zA-Z]*$/.test(a)) {',
    '          disablesSiteGuard = true;',
    '          continue;',
    '        }',
    '        if (a === "-W" || a === "-X") { i += 1; continue; }',
    '      }',
    '      if (pyGuardDir && (!disablesSiteGuard || (canRewriteArgs && rewriteIsolatedPythonArgs(cmdRaw, strArgs)))) {',
    '        return null;',
    '      }',
    '      if (!hasUnsafePyFlag && modIdx >= 0 && strArgs[modIdx + 1] === "json.tool") {',
    '        const modArgs = strArgs.slice(modIdx + 2);',
    '        let endOpts = false;',
    '        const positionals = [];',
    '        for (let i = 0; i < modArgs.length; i += 1) {',
    '          const a = modArgs[i];',
    '          if (!endOpts && a === "--") { endOpts = true; continue; }',
    '          if (!endOpts && a.startsWith("-") && a.length > 1) {',
    '            if (a === "--indent") { i += 1; }',
    '            continue;',
    '          }',
    '          positionals.push(a);',
    '        }',
    '        if (positionals.length >= 2) {',
    '          const m = matchProtected(positionals[1], baseCwd);',
    '          if (m) return recordViolation(m, `child_process.${fnName}`);',
    '        }',
    '        return null;',
    '      }',
    '    }',
    '',
    '    if (baseCmd === "gzip" || baseCmd === "gunzip" || baseCmd === "bzip2" || baseCmd === "bunzip2" || baseCmd === "xz" || baseCmd === "unxz") {',
    '      const isReadOnlyArchiveFlag = (a) =>',
    '        a === "-c" || a === "--stdout" || a === "--to-stdout" || a === "-t" || a === "--test" || a === "-l" || a === "--list" || /^-[a-zA-Z]*[ctl][a-zA-Z]*$/.test(a);',
    '      let roArchive = false;',
    '      for (const a of strArgs) {',
    '        if (a === "--") break;',
    '        if (isReadOnlyArchiveFlag(a)) { roArchive = true; break; }',
    '      }',
    '      if (roArchive) return null;',
    '    }',
    '',
    '    if (baseCmd === "tar") {',
    '      let isList = false;',
    '      let isMutating = false;',
    '      for (const a of strArgs) {',
    '        if (a === "--") break;',
    '        if (a === "--list" || a === "-t") isList = true;',
    '        else if (a === "--create" || a === "--extract" || a === "--get" || a === "--append" || a === "--update" || a === "--delete") isMutating = true;',
    '        else if (a.startsWith("-") && !a.startsWith("--")) {',
    '          if (a.includes("t")) isList = true;',
    '          if (/[cxru]/.test(a)) isMutating = true;',
    '        }',
    '      }',
    '      if (isList && !isMutating) return null;',
    '    }',
    '',
    '    if (baseCmd === "unzip") {',
    '      let roUnzip = false;',
    '      for (const a of strArgs) {',
    '        if (a === "--") break;',
    '        if (a === "-l" || a === "-Z" || a === "-t" || a === "-p" || /^-[a-zA-Z]*[ltpZ][a-zA-Z]*$/.test(a)) { roUnzip = true; break; }',
    '      }',
    '      if (roUnzip) return null;',
    '    }',
    '',
    '    if (baseCmd === "iconv") {',
    '      let endOpts = false;',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (endOpts) continue;',
    '        let outTarget = null;',
    '        if (a === "-o" || a === "--output") { outTarget = strArgs[++i] ?? null; }',
    '        else if (a.startsWith("--output=")) { outTarget = a.slice("--output=".length); }',
    '        else if (a.startsWith("-o") && a.length > 2) { outTarget = a.slice(2); }',
    '        if (outTarget) {',
    '          const m = matchProtected(outTarget, baseCwd);',
    '          if (m) return recordViolation(m, `child_process.${fnName}`);',
    '        }',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "xxd") {',
    '      let endOpts = false;',
    '      const positionals = [];',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        if (!endOpts && a === "--") { endOpts = true; continue; }',
    '        if (!endOpts && a.startsWith("-") && a.length > 1) {',
    '          if (a === "-c" || a === "-g" || a === "-l" || a === "-o" || a === "-s" || a === "-n") { i += 1; }',
    '          continue;',
    '        }',
    '        positionals.push(a);',
    '      }',
    '      if (positionals.length >= 2) {',
    '        const m = matchProtected(positionals[1], baseCwd);',
    '        if (m) return recordViolation(m, `child_process.${fnName}`);',
    '      }',
    '      return null;',
    '    }',
    '',
    '    if (baseCmd === "openssl") {',
    '      const roSub = new Set(["dgst", "sha256", "sha1", "md5", "asn1parse", "x509", "verify", "version"]);',
    '      const sub = strArgs[0] || "";',
    '      if (roSub.has(sub)) {',
    '        for (let i = 1; i < strArgs.length; i += 1) {',
    '          if (strArgs[i] === "-out" && i + 1 < strArgs.length) {',
    '            const m = matchProtected(strArgs[i + 1], baseCwd);',
    '            if (m) return recordViolation(m, `child_process.${fnName}`);',
    '            i += 1;',
    '          }',
    '        }',
    '        return null;',
    '      }',
    '    }',
    '',
    "    if ([\"touch\", \"mkdir\", \"rmdir\", \"rm\", \"unlink\"].includes(baseCmd)) {",
    "      let options = true;",
    "      for (let i = 0; i < strArgs.length; i++) {",
    "        const arg = strArgs[i];",
    "        if (options && arg === \"--\") { options = false; continue; }",
    "        if (options && arg.startsWith(\"-\")) {",
    "          if (baseCmd === \"touch\" && [\"-r\", \"-t\", \"-d\", \"-A\"].includes(arg)) i++;",
    "          if (baseCmd === \"mkdir\" && arg === \"-m\") i++;",
    "          continue;",
    "        }",
    "        const hit = matchProtected(arg, baseCwd);",
    "        if (hit) return recordViolation(hit, \"child_process.\" + fnName);",
    "      }",
    "    }",
    "    if (cwdMatch && baseCmd === \"perl\") {",
    "      const inline = [\"-e\", \"-E\"].includes(strArgs[0]);",
    "      const source = inline ? strArgs[1] : readInspectableScriptText(strArgs[0], baseCwd);",
    "      if (source && strArgs.slice(inline ? 2 : 1).every(arg => !arg.startsWith('-'))) {",
    "        const checked = resolvePerlPaths(source, baseCwd, opts?.env ?? process.env);",
    "        const output = checked.match(/\\bopen\\s*\\(\\s*(?:my\\s+)?\\$?\\w+\\s*,\\s*[\"'][+>]+[\"']\\s*,\\s*[\"']([^\"']+)[\"']/);",
    "        const hit = output && matchProtected(output[1], baseCwd);",
    "        if (hit) return recordViolation(hit, \"child_process.\" + fnName + \":perl\");",
    "        if (isReadOnlyPerlProbe(checked)) return null;",
    "      }",
    "    }",
    '    if (cwdMatch) return recordViolation(cwdMatch, `child_process.${fnName}:cwd`);',
    '    const isInterpreter = ENV_INTERPRETER_CMDS.has(baseCmd) || /^python(\\d+(\\.\\d+)*)?$/.test(baseCmd);',
    "    // 内联 Perl 只转换用于检测的副本，不改实际传给子进程的参数。",
    "    if (baseCmd === \"perl\") {",
    "      strArgs = strArgs.map((arg, i) => [\"-e\", \"-E\"].includes(strArgs[i - 1])",
    "        ? resolvePerlPaths(arg, baseCwd, opts?.env ?? process.env) : arg);",
    "    }",
    '    const allTexts = [String(cmdRaw || ""), ...strArgs];',
    '    for (const text of allTexts) {',
    '      const m = extractProtectedMatchFromText(text, baseCwd);',
    '      if (m) return recordViolation(m, `child_process.${fnName}`);',
    '    }',
    '    const cmdStr = String(cmdRaw || "");',
    '    if ((cmdStr.includes("/") || cmdStr.includes("\\\\")) && !isNodeCommand(cmdStr)) {',
    '      const shebangText = readInspectableScriptText(cmdStr, baseCwd);',
    '      if (shebangText && shebangText.startsWith("#!")) {',
    '        const firstLine = shebangText.split(/\\r?\\n/, 1)[0] || "";',
    '        const effectiveEnv = opts && typeof opts === "object" && opts.env ? opts.env : process.env;',
    '        if (/\\b(?:sh|bash|zsh|dash|ksh)\\b/.test(firstLine)) {',
    '          const expandedShebang = expandShellLocalAssignments(',
    '            expandShellPositionalArgs(expandShellVars(shebangText, effectiveEnv), strArgs),',
    '            effectiveEnv,',
    '          );',
    '          const shHit = inspectShellScriptText(fnName, expandedShebang, baseCwd, cwdMatch, opts, depth + 1);',
    '          if (shHit) return shHit;',
    '        } else {',
    '          const sHit = extractProtectedMatchFromText(shebangText, baseCwd);',
    '          if (sHit) return recordViolation(sHit, `child_process.${fnName}:script`);',
    '          const sEnvHit = inspectReferencedEnvValues(fnName, opts, [shebangText, ...strArgs], baseCwd);',
    '          if (sEnvHit) return sEnvHit;',
    '        }',
    '      }',
    '    }',
    '    if (isInterpreter || baseCmd === "sed" || baseCmd === "awk" || baseCmd === "gawk" || baseCmd === "mawk") {',
    '      for (let i = 0; i < strArgs.length; i += 1) {',
    '        const a = strArgs[i];',
    '        let candidate = null;',
    '        if ((baseCmd === "sed" || baseCmd === "awk" || baseCmd === "gawk" || baseCmd === "mawk") && (a === "-f" || a === "--file")) {',
    '          candidate = strArgs[i + 1] ?? null;',
    '          i += 1;',
    '        } else if (a.startsWith("--file=")) {',
    '          candidate = a.slice("--file=".length);',
    '        } else if (isInterpreter && !a.startsWith("-")) {',
    '          candidate = a;',
    '        }',
    '        if (!candidate) continue;',
    '        const fileText = readInspectableScriptText(candidate, baseCwd);',
    '        if (!fileText) continue;',
    '        const inspected = baseCmd === "perl" ? resolvePerlPaths(fileText, baseCwd, opts?.env ?? process.env) : fileText;',
    '        const fm = extractProtectedMatchFromText(inspected, baseCwd);',
    '        if (fm) return recordViolation(fm, `child_process.${fnName}:script`);',
    '        const fe = inspectReferencedEnvValues(fnName, opts, [inspected, ...strArgs], baseCwd);',
    '        if (fe) return fe;',
    '      }',
    '    }',
    '    if (isInterpreter) {',
    '      const envHit = inspectReferencedEnvValues(fnName, opts, strArgs, baseCwd);',
    '      if (envHit) return envHit;',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const inspectShellScriptText = (fnName, expandedScript, baseCwd, cwdMatch, opts, depth = 0) => {',
    '    if (depth > 4) {',
    '      const fallbackHit = extractProtectedMatchFromText(expandedScript, baseCwd);',
    '      return fallbackHit ? recordViolation(fallbackHit, `child_process.${fnName}`) : null;',
    '    }',
    '    const sub = extractShellSubstitutions(expandedScript);',
    '    if (!sub.ok) {',
    '      const fallbackHit = extractProtectedMatchFromText(expandedScript, baseCwd);',
    '      return fallbackHit ? recordViolation(fallbackHit, `child_process.${fnName}`) : null;',
    '    }',
    '    for (const inner of sub.bodies) {',
    '      const innerHit = inspectShellScriptText(fnName, inner, baseCwd, cwdMatch, opts, depth + 1);',
    '      if (innerHit) return innerHit;',
    '    }',
    "    let redirectCwd = baseCwd;",
    "    for (const segment of splitShellSegments(sub.outer)) {",
    "      const [hit] = extractRedirectTargets(segment, redirectCwd);",
    "      if (hit) return recordViolation(hit, \"child_process.\" + fnName);",
    "      const words = splitShellWords(segment);",
    "      if (words[0] === \"cd\" && words[1]) redirectCwd = resolve(redirectCwd, words.at(-1));",
    '    }',
    '    const unresolvedHit = inspectUnresolvedWriteRedirects(expandedScript, sub.outer, baseCwd);',
    '    if (unresolvedHit) {',
    '      return recordViolation(unresolvedHit, `child_process.${fnName}`);',
    '    }',
    '    const cmdOnlyScript = stripShellRedirections(sub.outer);',
    '    const segments = splitShellSegments(cmdOnlyScript);',
    '    let commandCwd = baseCwd;',
    '    for (const seg of segments) {',
    '      if (/^[A-Za-z_][A-Za-z0-9_]*="[^"]*"$/.test(seg)) continue;',
    '      const words = splitShellWords(seg);',
    '      let wIdx = 0;',
    '      while (wIdx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[wIdx])) wIdx += 1;',
    '      if (wIdx >= words.length) continue;',
    '      const segCmd = words[wIdx];',
    '      const segBase = basename(segCmd).toLowerCase().replace(/\\.exe$/, "");',
    '      const segArgs = words.slice(wIdx + 1);',
    "      if (segCmd === \"cd\" && segArgs.length) {",
    "        commandCwd = resolve(commandCwd, segArgs.at(-1));",
    "        continue;",
    "      }",
    "      if (segCmd === \"exit\") continue;",
    "      const segmentMatch = commandCwd === baseCwd ? cwdMatch : matchProtected(commandCwd, baseCwd);",
    "      const segHit = inspectDirectCommandArgs(fnName, segBase, segCmd, segArgs, commandCwd, segmentMatch, opts, depth);",
    '      if (segHit) return segHit;',
    '    }',
    '    return null;',
    '  };',
    '',
    '  const inspectChildCall = (fnName, cmd, argsList, opts, isExecString, depth = 0) => {',
    '    const cwdVal = opts && typeof opts === "object" && opts.cwd ? normalizePathArg(opts.cwd) : null;',
    '    const baseCwd = cwdVal || process.cwd();',
    '    const cwdMatch = cwdVal ? matchProtected(cwdVal, process.cwd()) : null;',
    '    const strArgs = Array.isArray(argsList) ? argsList.map((a) => String(a ?? "")) : [];',
    '    const effectiveEnv = opts && typeof opts === "object" && opts.env ? opts.env : process.env;',
    '',
    '    if (fnName === "fork" || isNodeCommand(cmd)) {',
    '      return null;',
    '    }',
    '',
    '    const baseCmd = basename(String(cmd || "")).toLowerCase().replace(/\\.exe$/, "");',
    '    const isShellMode = Boolean(isExecString || opts?.shell || SHELL_CMDS.has(baseCmd));',
    '',
    '    if (isShellMode) {',
    '      let shellScript = "";',
    '      let posArgs = [];',
    '      if (isExecString) {',
    '        shellScript = String(cmd || "");',
    '      } else if (opts?.shell) {',
    '        shellScript = [String(cmd || ""), ...strArgs].join(" ");',
    '      } else {',
    '        const cIdx = strArgs.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));',
    '        if (cIdx >= 0 && cIdx + 1 < strArgs.length) {',
    '          shellScript = strArgs[cIdx + 1];',
    '          posArgs = strArgs.slice(cIdx + 3);',
    '        } else {',
    '          let scriptFileIdx = -1;',
    '          for (let i = 0; i < strArgs.length; i += 1) {',
    '            const a = strArgs[i];',
    '            if (a === "--") { if (i + 1 < strArgs.length) scriptFileIdx = i + 1; break; }',
    '            if (a === "-o" || a === "+o") { i += 1; continue; }',
    '            if (a.startsWith("-") || a.startsWith("+")) continue;',
    '            scriptFileIdx = i;',
    '            break;',
    '          }',
    '          const scriptFileText = scriptFileIdx >= 0 ? readInspectableScriptText(strArgs[scriptFileIdx], baseCwd) : null;',
    '          if (scriptFileText !== null) {',
    '            shellScript = scriptFileText;',
    '            posArgs = strArgs.slice(scriptFileIdx + 1);',
    '          } else {',
    '            shellScript = strArgs.join(" ");',
    '          }',
    '        }',
    '      }',
    '      if (isStrictlyReadOnlyShellScript(shellScript)) return null;',
    '      const positional = expandShellPositionalArgs(expandShellVars(shellScript, effectiveEnv), posArgs);',
    '      const locals = expandShellLocalAssignments(positional, effectiveEnv);',
    '      const expandedScript = expandShellLocalAssignments(resolveShellPaths(locals, baseCwd), effectiveEnv);',
    '      return inspectShellScriptText(fnName, expandedScript, baseCwd, cwdMatch, opts, depth);',
    '    }',
    '',
    '    return inspectDirectCommandArgs(fnName, baseCmd, cmd, strArgs, baseCwd, cwdMatch, opts, depth, depth === 0 && !isShellMode);',
    '  };',
    '',
    '  const recordSeatbeltDenialFromStderr = (fnName, stderrVal, baseCwd) => {',
    '    if (process.env.VIDEO_STUDIO_REPLICA_OS_SANDBOX !== "seatbelt") return;',
    '    const text = Buffer.isBuffer(stderrVal) ? stderrVal.toString("utf8") : String(stderrVal || "");',
    '    if (!text || !/Operation not permitted|EPERM/i.test(text)) return;',
    '    const lines = text.split(/\\r?\\n/);',
    '    const seen = new Set();',
    '    for (let i = 0; i < lines.length; i += 1) {',
    '      const line = lines[i];',
    '      if (!/Operation not permitted|EPERM/i.test(line)) continue;',
    '      let hit = extractProtectedMatchFromText(line, baseCwd);',
    '      if (!hit && i > 0) hit = extractProtectedMatchFromText(lines[i - 1], baseCwd);',
    '      if (!hit) continue;',
    '      const cleanedPath = hit.path.replace(/:+$/, "") || ".";',
    '      const dedupeKey = `${hit.root}:${cleanedPath}`;',
    '      if (seen.has(dedupeKey)) continue;',
    '      seen.add(dedupeKey);',
    '      recordViolation({ ...hit, path: cleanedPath }, `seatbelt.${fnName}`);',
    '    }',
    '  };',
    '',
    '  const patchSpawnLike = (fnName, isSync, isExecString) => {',
    '    const orig = childProcess[fnName];',
    '    if (typeof orig !== "function") return;',
    '    childProcess[fnName] = function guardedChild(...callArgs) {',
    '      const cmd = callArgs[0];',
    '      let argsList = [];',
    '      let optsIdx = -1;',
    '      if (isExecString) {',
    '        if (callArgs[1] && typeof callArgs[1] === "object" && !Array.isArray(callArgs[1])) optsIdx = 1;',
    '      } else {',
    '        if (Array.isArray(callArgs[1])) {',
    '          argsList = callArgs[1];',
    '          if (callArgs[2] && typeof callArgs[2] === "object") optsIdx = 2;',
    '        } else if (callArgs[1] && typeof callArgs[1] === "object") {',
    '          optsIdx = 1;',
    '        }',
    '      }',
    '      const opts = optsIdx >= 0 ? callArgs[optsIdx] : {};',
    '      const cwdVal = opts && typeof opts === "object" && opts.cwd ? normalizePathArg(opts.cwd) : null;',
    '      const baseCwd = cwdVal || process.cwd();',
    '      const violation = inspectChildCall(fnName, cmd, argsList, opts, isExecString);',
    '      if (violation) {',
    '        if (fnName === "spawnSync") {',
    '          const enc = opts && opts.encoding && opts.encoding !== "buffer";',
    '          return {',
    '            pid: 0,',
    '            output: [null, enc ? "" : Buffer.alloc(0), enc ? violation.message : Buffer.from(violation.message)],',
    '            stdout: enc ? "" : Buffer.alloc(0),',
    '            stderr: enc ? violation.message : Buffer.from(violation.message),',
    '            status: null,',
    '            signal: null,',
    '            error: violation,',
    '          };',
    '        }',
    '        if (!isSync) {',
    '          const last = callArgs[callArgs.length - 1];',
    '          if (typeof last === "function") {',
    '            process.nextTick(() => last(violation, "", violation.message));',
    '            return;',
    '          }',
    '        }',
    '        throw violation;',
    '      }',
    '      const nextCallArgs = [...callArgs];',
    '      const rewrittenPyArgs = !isExecString && !(opts && opts.shell) ? rewriteIsolatedPythonArgs(cmd, argsList) : null;',
    '      const nextOpts = { ...(opts && typeof opts === "object" ? opts : {}), env: hardenChildEnv(opts?.env) };',
    '      if (rewrittenPyArgs && Array.isArray(nextCallArgs[1])) {',
    '        nextCallArgs[1] = rewrittenPyArgs;',
    '      }',
    '      if (optsIdx >= 0) {',
    '        nextCallArgs[optsIdx] = nextOpts;',
    '      } else if (isExecString) {',
    '        nextCallArgs.splice(1, 0, nextOpts);',
    '      } else if (Array.isArray(callArgs[1])) {',
    '        nextCallArgs.splice(2, 0, nextOpts);',
    '      } else {',
    '        nextCallArgs.splice(1, 0, [], nextOpts);',
    '      }',
    '      const nonNode = fnName !== "fork" && !isNodeCommand(cmd);',
    '      if (fnName === "spawnSync") {',
    '        const res = orig.apply(this, nextCallArgs);',
    '        if (nonNode && res) {',
    '          recordSeatbeltDenialFromStderr(fnName, res.stderr || res.error?.message, baseCwd);',
    '        }',
    '        return res;',
    '      }',
    '      if (isSync) {',
    '        try {',
    '          return orig.apply(this, nextCallArgs);',
    '        } catch (err) {',
    '          if (nonNode) recordSeatbeltDenialFromStderr(fnName, err?.stderr || err?.message, baseCwd);',
    '          throw err;',
    '        }',
    '      }',
    '      if (nonNode && (fnName === "exec" || fnName === "execFile")) {',
    '        const lastIdx = nextCallArgs.length - 1;',
    '        if (typeof nextCallArgs[lastIdx] === "function") {',
    '          const userCb = nextCallArgs[lastIdx];',
    '          nextCallArgs[lastIdx] = function wrappedChildCb(err, stdout, stderr) {',
    '            recordSeatbeltDenialFromStderr(fnName, stderr || err?.message, baseCwd);',
    '            return userCb.apply(this, arguments);',
    '          };',
    '        }',
    '      }',
    '      const child = orig.apply(this, nextCallArgs);',
    '      if (nonNode && fnName === "spawn" && child && child.stderr && typeof child.stderr.push === "function") {',
    '        let stderrCollected = "";',
    '        const origPush = child.stderr.push.bind(child.stderr);',
    '        child.stderr.push = function observedStderrPush(chunk, enc) {',
    '          if (chunk !== null && chunk !== undefined && stderrCollected.length < 65536) {',
    '            stderrCollected += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);',
    '          }',
    '          return origPush(chunk, enc);',
    '        };',
    '        child.once("close", () => {',
    '          if (stderrCollected) recordSeatbeltDenialFromStderr(fnName, stderrCollected, baseCwd);',
    '        });',
    '      }',
    '      return child;',
    '    };',
    '  };',
    '',
    '  patchSpawnLike("spawnSync", true, false);',
    '  patchSpawnLike("execFileSync", true, false);',
    '  patchSpawnLike("execSync", true, true);',
    '  patchSpawnLike("spawn", false, false);',
    '  patchSpawnLike("execFile", false, false);',
    '  patchSpawnLike("exec", false, true);',
    '  patchSpawnLike("fork", false, false);',
    '  syncBuiltinESMExports();',
    '}',
    '',
  ].join('\n');

  writeFileSync(guardJsPath, guardSource, 'utf8');
  return { configPath, guardJsPath, preloadUrl, pyGuardDir };
}

function matchProtectedPathInText(text, protectedRoots) {
  if (typeof text !== 'string' || !text.trim()) return null;
  for (const entry of protectedRoots) {
    for (const prefix of [entry.canonical, entry.raw]) {
      if (!prefix) continue;
      let from = 0;
      while (from < text.length) {
        const idx = text.indexOf(prefix, from);
        if (idx === -1) break;
        from = idx + prefix.length;
        const prevCh = idx > 0 ? text[idx - 1] : '';
        const afterPrefix = text.slice(idx + prefix.length);
        let candidate = prefix;
        if (prevCh === '"' || prevCh === "'") {
          const closeIdx = afterPrefix.indexOf(prevCh);
          candidate = prefix + (closeIdx >= 0 ? afterPrefix.slice(0, closeIdx) : afterPrefix);
        } else {
          const tailMatch = /^(?:\\.|[^\s"'`;|&<>()])*/.exec(afterPrefix);
          candidate = prefix + (tailMatch ? tailMatch[0].replace(/\\(.)/g, '$1') : '');
        }
        const cleaned = candidate.replace(/:+$/, '');
        if (cleaned === prefix || cleaned.startsWith(`${prefix}${sep}`)) {
          const rel = cleaned === prefix ? '.' : cleaned.slice(prefix.length + 1).split(sep).join('/');
          return { root: entry.root, path: rel || '.' };
        }
      }
    }
  }
  return null;
}

function readWriteGuardLog(logPath, expectedNonce = null) {
  if (!existsSync(logPath)) {
    return { entries: [], malformed: 0, tampered: Boolean(expectedNonce) };
  }
  const text = readFileSync(logPath, 'utf8');
  const entries = [];
  let malformed = 0;
  let sawFirstLine = false;
  let tampered = Boolean(expectedNonce);
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (!sawFirstLine && expectedNonce) {
          sawFirstLine = true;
          if (parsed.sentinel === 'vs-replica-write-guard' && parsed.nonce === expectedNonce) {
            tampered = false;
            continue;
          }
        }
        sawFirstLine = true;
        if (parsed.sentinel === 'vs-replica-write-guard') continue;
        entries.push(parsed);
      } else {
        sawFirstLine = true;
        malformed += 1;
      }
    } catch {
      sawFirstLine = true;
      malformed += 1;
    }
  }
  return { entries, malformed, tampered };
}

function resolveValidatedRepoRoot(repoRoot, env = process.env) {
  if (!repoRoot || !String(repoRoot).trim()) return undefined;
  const resolved = resolve(expandHome(String(repoRoot).trim(), env));
  const scriptsSubdir = join(resolved, 'skills', 'video-studio', 'scripts');
  if (!existsSync(scriptsSubdir) || !statSync(scriptsSubdir).isDirectory()) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'INVALID_REPO_ROOT',
      `--repo-root 必须指向包含 skills/video-studio/scripts 的仓库根目录：${repoRoot}`,
      { repo_root: resolved, expected_scripts_dir: scriptsSubdir },
    );
  }
  const topRes = runGit(resolved, ['rev-parse', '--show-toplevel']);
  if (topRes.status === 0 && topRes.stdout.trim()) {
    const gitTop = canonicalOrResolve(topRes.stdout.trim());
    if (gitTop !== canonicalOrResolve(resolved)) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'INVALID_REPO_ROOT',
        `--repo-root 必须是 Git 仓库根目录（当前传入子目录 ${resolved}，仓库根为 ${gitTop}）`,
        { repo_root: resolved, git_toplevel: gitTop },
      );
    }
  }
  return resolved;
}

function resolveRealRootDir(rawDir, label, { required = false } = {}) {
  if (!rawDir) {
    if (required) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILM_DIR_NOT_FOUND', `找不到${label}`);
    }
    return { rawPath: null, realPath: null, exists: false };
  }
  const abs = resolve(rawDir);
  const lst = lstatSync(abs, { throwIfNoEntry: false });
  if (!lst) {
    if (required) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILM_DIR_NOT_FOUND', `找不到${label}：${rawDir}`);
    }
    return { rawPath: abs, realPath: abs, exists: false };
  }
  if (lst.isSymbolicLink() && !existsSync(abs)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'BROKEN_ROOT_SYMLINK', `${label} 是失效符号链接：${abs}`);
  }
  const st = statSync(abs);
  if (!st.isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_ROOT_DIR', `${label} 不是有效目录：${abs}`);
  }
  return { rawPath: abs, realPath: realpathSync(abs), exists: true };
}

function snapshotOptionalDir(rootInfo) {
  const targetDir = rootInfo?.snapshotPath ?? rootInfo?.realPath ?? null;
  const displayPath = rootInfo?.sourcePath ?? rootInfo?.realPath ?? rootInfo?.rawPath ?? null;
  if (!rootInfo || !targetDir || !rootInfo.exists) {
    return {
      path: displayPath,
      snapshot_path: rootInfo?.snapshotPath ?? null,
      exists: false,
      snapshot: { files: {}, file_count: 0, manifest_sha256: sha256Json({}) },
    };
  }
  if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    return {
      path: displayPath,
      snapshot_path: rootInfo?.snapshotPath ?? null,
      exists: false,
      snapshot: { files: {}, file_count: 0, manifest_sha256: sha256Json({}) },
    };
  }
  return {
    path: displayPath,
    snapshot_path: targetDir,
    exists: true,
    snapshot: snapshotDirectory(targetDir),
  };
}

function assertStepArgvSafe(steps, { copyRoot, copyFilmDir, forbiddenRoots, env }) {
  const hasParentTraversal = (val) => /(^|[\\/])\.\.([\\/]|$)/.test(val);
  const checkValue = (step, rawVal) => {
    // 子命令可能将同一参数当作完整路径、逗号列表或键值对。
    const parts = new Set([rawVal, ...rawVal.split(/[,=]/)].map((value) => value.trim()));
    for (const part of parts) {
      if (!part) continue;
      const startsHome = part === '~' || part.startsWith('~/') || part.startsWith('~\\');
      const expanded = startsHome ? expandHome(part, env) : part;
      if (startsHome || isAbsolute(expanded)) {
        const candidate = canonicalOrResolve(expanded);
        if (forbiddenRoots.some((root) => isSameOrInside(candidate, root)) || !isSameOrInside(candidate, copyRoot)) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'STEP_PATH_FORBIDDEN',
            `步骤 ${step.id} 包含指向复制品之外或真实目录的路径参数：${part}（请在步骤中使用相对路径，如 --film .）`,
            { step_id: step.id, arg: part },
          );
        }
        continue;
      }
      if (hasParentTraversal(part)) {
        const resolvedRel = canonicalOrResolve(resolve(copyFilmDir, part));
        if (
          forbiddenRoots.some((root) => isSameOrInside(resolvedRel, root)) ||
          !isSameOrInside(resolvedRel, copyRoot)
        ) {
          throw new VsError(
            EXIT_CODES.RULE_REJECTED,
            'STEP_PATH_FORBIDDEN',
            `步骤 ${step.id} 包含越出复制品边界的相对路径参数：${part}`,
            { step_id: step.id, arg: part },
          );
        }
      }
    }
  };

  for (const step of steps) {
    for (const token of step.argv) checkValue(step, token);
  }
}

function countOrderLines(filmDir) {
  const ordersPath = join(filmDir, 'orders.jsonl');
  if (!existsSync(ordersPath)) return 0;
  const text = readFileSync(ordersPath, 'utf8');
  if (!text) return 0;
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function runGit(repoRoot, args) {
  return spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function hasScriptsCommitsSince(repoRoot, fromCommit, scriptsRelPath = 'skills/video-studio/scripts') {
  if (!repoRoot || !fromCommit || !/^[0-9a-f]{40}$/i.test(fromCommit)) return null;
  const checkCommit = runGit(repoRoot, ['cat-file', '-e', `${fromCommit}^{commit}`]);
  if (checkCommit.status !== 0) return null;
  const res = runGit(repoRoot, ['rev-list', '--count', `${fromCommit}..HEAD`, '--', scriptsRelPath]);
  if (res.status !== 0) return null;
  const count = Number(res.stdout.trim());
  return Number.isInteger(count) ? count > 0 : null;
}

function hashCommittedScriptsTree(repoRoot, commit, scriptsRelPath = 'skills/video-studio/scripts') {
  if (!repoRoot || !commit || !/^[0-9a-f]{40}$/i.test(commit)) {
    return { ok: false, reason: '缺少有效的仓库根目录或 40 位提交哈希' };
  }
  const normalizedPrefix = `${scriptsRelPath.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
  const lsRes = spawnSync(
    'git',
    ['-C', repoRoot, 'ls-tree', '-r', '-z', commit, '--', scriptsRelPath],
    { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (lsRes.status !== 0) {
    return { ok: false, reason: `无法读取提交 ${commit} 的 ${scriptsRelPath} 目录树` };
  }
  const entries = [];
  for (const record of lsRes.stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    const gitPath = record.slice(tabIdx + 1).replace(/\\/g, '/');
    if (type !== 'blob' || mode === '120000') continue;
    if (!gitPath.startsWith(normalizedPrefix)) continue;
    const rel = gitPath.slice(normalizedPrefix.length);
    const segments = rel.split('/');
    if (segments.some((seg) => seg === '__pycache__' || seg === '.DS_Store')) continue;
    entries.push({ rel, oid });
  }
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (entries.length === 0) {
    return { ok: false, reason: `提交 ${commit} 中不包含 ${scriptsRelPath} 下的脚本文件` };
  }
  const batchInput = Buffer.from(`${entries.map((e) => e.oid).join('\n')}\n`, 'utf8');
  const catRes = spawnSync(
    'git',
    ['-C', repoRoot, 'cat-file', '--batch'],
    { input: batchInput, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (catRes.status !== 0 || !Buffer.isBuffer(catRes.stdout)) {
    return { ok: false, reason: `无法读取提交 ${commit} 的脚本内容` };
  }
  const buf = catRes.stdout;
  const files = {};
  let offset = 0;
  for (const entry of entries) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      return { ok: false, reason: `解析提交 ${commit} 的脚本内容失败` };
    }
    const header = buf.subarray(offset, nl).toString('utf8');
    const parts = header.split(' ');
    if (parts.length < 3 || parts[1] !== 'blob') {
      return { ok: false, reason: `提交 ${commit} 中对象 ${entry.oid} 不是有效 blob` };
    }
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0) {
      return { ok: false, reason: `提交 ${commit} 中对象 ${entry.oid} 大小无效` };
    }
    const dataStart = nl + 1;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) {
      return { ok: false, reason: `提交 ${commit} 中对象 ${entry.oid} 内容被截断` };
    }
    files[entry.rel] = sha256Buffer(buf.subarray(dataStart, dataEnd));
    offset = dataEnd + 1;
  }
  return {
    ok: true,
    file_count: entries.length,
    tree_sha256: sha256Json(files),
  };
}

function publicKeyFingerprint(publicKeyObj) {
  const der = publicKeyObj.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

function resolveOptionalApprovalsDir(env, configPath) {
  try {
    return resolveVideoApprovalsDir({ env, configPath });
  } catch {
    return null;
  }
}

export function replicaStatePaths(filmDir, codename, env = process.env) {
  const stateDir = resolveStateDir({ env });
  const base = join(stateDir, 'replica');
  const slug = safeSlug(codename || basename(resolve(filmDir)));
  const filmStateDir = join(base, 'films', slug);
  return {
    base,
    filmStateDir,
    latestReportPath: join(filmStateDir, 'latest.json'),
  };
}

function parsePlan(planInput, planPath, env = process.env) {
  let raw = planInput;
  let resolvedPlanPath = null;
  let planSha256 = null;

  if (!raw) {
    if (!planPath || typeof planPath !== 'string' || !planPath.trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_PLAN', 'replica run 需要提供 --plan <步骤文件>');
    }
    resolvedPlanPath = resolve(expandHome(planPath.trim(), env));
    if (!existsSync(resolvedPlanPath) || !lstatSync(resolvedPlanPath).isFile()) {
      throw new VsError(EXIT_CODES.ERROR, 'PLAN_NOT_FOUND', `找不到步骤文件：${planPath}`);
    }
    planSha256 = sha256File(resolvedPlanPath);
    raw = readJsonFile(resolvedPlanPath, '步骤文件');
  } else {
    planSha256 = sha256Json(raw);
  }

  const rawSteps = Array.isArray(raw) ? raw : raw?.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_PLAN', '步骤文件必须包含非空 steps 数组');
  }

  const steps = rawSteps.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_PLAN_STEP', `第 ${idx + 1} 步必须是对象`);
    }
    if (!Array.isArray(item.argv) || item.argv.length === 0 || item.argv.some((a) => typeof a !== 'string')) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_PLAN_STEP', `第 ${idx + 1} 步缺少有效的字符串数组 argv`);
    }
    const expectRaw = item.expect_exit ?? item.expected_exit_code ?? 0;
    if (!Number.isInteger(expectRaw) || expectRaw < 0 || expectRaw > 255) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_PLAN_STEP', `第 ${idx + 1} 步期望退出码无效：${String(expectRaw)}`);
    }
    const timeoutMs = item.timeout_ms === undefined ? 300_000 : Number(item.timeout_ms);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 1_800_000) {
      throw new VsError(EXIT_CODES.ERROR, 'INVALID_PLAN_STEP', `第 ${idx + 1} 步 timeout_ms 无效：${String(item.timeout_ms)}`);
    }
    return {
      index: idx + 1,
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `step-${idx + 1}`,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.argv.slice(0, 2).join(' '),
      argv: [...item.argv],
      expected_exit_code: expectRaw,
      timeout_ms: timeoutMs,
    };
  });

  return {
    name: !Array.isArray(raw) && typeof raw?.name === 'string' ? raw.name : null,
    path: resolvedPlanPath,
    sha256: planSha256,
    steps,
  };
}

function createShimBinDir(copyRoot, shimLogPath) {
  const binDir = join(copyRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const shimJsPath = join(binDir, '_shim.mjs');
  writeFileSync(
    shimJsPath,
    [
      "import { appendFileSync } from 'node:fs';",
      'const [tool, ...args] = process.argv.slice(2);',
      'const logPath = process.env.VIDEO_STUDIO_REPLICA_SHIM_LOG;',
      'if (logPath) {',
      '  appendFileSync(logPath, JSON.stringify({ tool, argv: args, cwd: process.cwd(), at: new Date().toISOString() }) + "\\n", "utf8");',
      '}',
      'process.stderr.write(`[REPLICA_SHIM_BLOCKED] 隔离复制品禁止调用外部命令 ${tool}\\n`);',
      'process.exit(3);',
      '',
    ].join('\n'),
    'utf8',
  );

  for (const tool of ['gh', 'agent-secret']) {
    const posixPath = join(binDir, tool);
    writeFileSync(
      posixPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shimJsPath)} ${JSON.stringify(tool)} "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    try {
      chmodSync(posixPath, 0o755);
    } catch {
      // Windows 忽略 chmod
    }
    if (process.platform === 'win32') {
      const cmdPath = join(binDir, `${tool}.cmd`);
      writeFileSync(
        cmdPath,
        `@echo off\r\n"${process.execPath}" "${shimJsPath}" ${tool} %*\r\n`,
        'utf8',
      );
    }
  }
  return { binDir, shimLogPath };
}

function readShimLog(shimLogPath) {
  if (!existsSync(shimLogPath)) return { entries: [], malformed: 0 };
  const text = readFileSync(shimLogPath, 'utf8');
  const entries = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      malformed += 1;
      entries.push({ tool: 'unknown', raw: trimmed });
    }
  }
  return { entries, malformed };
}

function stageTestKeySandbox(copyRoot, pubPem, { skillRoot = SKILL_ROOT } = {}) {
  const repoSandbox = join(copyRoot, 'repo-sandbox');
  const skillsSandbox = join(repoSandbox, 'skills');
  const vsSandbox = join(skillsSandbox, 'video-studio');
  mkdirSync(vsSandbox, { recursive: true });

  cpSync(join(skillRoot, 'scripts'), join(vsSandbox, 'scripts'), { recursive: true });
  if (existsSync(join(skillRoot, 'config'))) {
    cpSync(join(skillRoot, 'config'), join(vsSandbox, 'config'), { recursive: true });
  } else {
    mkdirSync(join(vsSandbox, 'config'), { recursive: true });
  }
  if (existsSync(join(skillRoot, 'templates'))) {
    cpSync(join(skillRoot, 'templates'), join(vsSandbox, 'templates'), { recursive: true });
  }

  const pubPath = join(vsSandbox, 'config', 'approval.pub');
  writeFileSync(pubPath, pubPem, { encoding: 'utf8', mode: 0o600 });

  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const nodeModulesSrc = join(skillRoot, 'node_modules');
  const nodeModulesDst = join(vsSandbox, 'node_modules');
  if (existsSync(nodeModulesSrc) && !existsSync(nodeModulesDst)) {
    symlinkSync(nodeModulesSrc, nodeModulesDst, dirLinkType);
  }

  const realSkillsDir = dirname(skillRoot);
  const realRepoRoot = dirname(realSkillsDir);
  for (const sibling of ['film-board', 'film-roll', 'approve-exec', 'build-accept', 'film-cast', 'open-issue', 'pr-merge']) {
    const src = join(realSkillsDir, sibling);
    const dst = join(skillsSandbox, sibling);
    if (existsSync(src) && !existsSync(dst)) {
      symlinkSync(src, dst, dirLinkType);
    }
  }
  for (const topDir of ['scripts', 'sync']) {
    const src = join(realRepoRoot, topDir);
    const dst = join(repoSandbox, topDir);
    if (existsSync(src) && !existsSync(dst)) {
      symlinkSync(src, dst, dirLinkType);
    }
  }

  return {
    vsBin: join(vsSandbox, 'scripts', 'vs.mjs'),
    pubPath,
  };
}

function resignApprovalsInDir(targetDir, privateKey, keyFingerprint, labelPrefix) {
  const resigned = [];
  if (!existsSync(targetDir) || !lstatSync(targetDir).isDirectory()) return resigned;
  const entries = readdirSync(targetDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = join(targetDir, name);
    const st = lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    let doc;
    try {
      doc = JSON.parse(readFileSync(full, 'utf8'));
    } catch {
      continue;
    }
    if (
      !doc ||
      typeof doc !== 'object' ||
      Array.isArray(doc) ||
      !doc.payload ||
      typeof doc.payload !== 'object' ||
      typeof doc.payload_sha256 !== 'string' ||
      !doc.signature ||
      typeof doc.signature !== 'object'
    ) {
      continue;
    }
    const sigBytes = cryptoSign(null, signingInput(doc.payload), privateKey);
    const updated = {
      schema: doc.schema,
      payload: doc.payload,
      payload_sha256: doc.payload_sha256,
      signature: {
        algorithm: 'ed25519',
        key_fingerprint: keyFingerprint,
        value: sigBytes.toString('base64'),
      },
    };
    // 复制时保留了源文件的只读权限，重签仅修改隔离副本。
    if (!(st.mode & 0o200)) chmodSync(full, 0o600);
    writeFileSync(full, serializeApprovalDoc(updated), 'utf8');
    resigned.push(`${labelPrefix}/${name}`);
  }
  return resigned;
}

function summarizeJsonOutput(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { parsed: true, type: typeof parsed, value: parsed };
  }
  if (Array.isArray(parsed)) {
    return { parsed: true, type: 'array', length: parsed.length };
  }
  const summary = { parsed: true, type: 'object', keys: Object.keys(parsed).slice(0, 24) };
  for (const field of [
    'ok',
    'passed',
    'status',
    'code',
    'exitCode',
    'gate',
    'version',
    'decision',
    'approved',
    'reason',
    'message',
    'report_path',
    'report_sha256',
    'approval_file',
    'request_file',
    'dry_run',
    'mode',
  ]) {
    const val = parsed[field];
    if (val === undefined) continue;
    if (typeof val === 'string') {
      summary[field] = val.length > 200 ? `${val.slice(0, 200)}…` : val;
    } else if (typeof val === 'boolean' || typeof val === 'number' || val === null) {
      summary[field] = val;
    }
  }
  return summary;
}

function buildReplicaEnv({
  copyRoot,
  copyFilmsRoot,
  copyFilmDir = null,
  copyLibDir,
  copyStateDir,
  copyApprovalsDir,
  binDir,
  shimLogPath,
  networkCounterPath,
  writeGuardConfigPath = null,
  writeGuardPreloadUrl = null,
  pyGuardDir = null,
  baseEnv = process.env,
  configPath,
  testKeyPrivPem = null,
}) {
  const existingLocal = loadLocalValues({ env: baseEnv, configPath, required: false });
  const env = { ...baseEnv };
  for (const key of SCRUB_ENV_KEYS) {
    delete env[key];
  }
  // 剥离本机可能存在的真实签名密钥环境变量
  const realKeyEnv = existingLocal?.secret_names?.video_studio_approval_key;
  if (typeof realKeyEnv === 'string' && realKeyEnv.trim()) {
    delete env[realKeyEnv.trim()];
  }
  delete env[REPLICA_TEST_KEY_ENV];
  delete env.VIDEO_STUDIO_APPROVAL_PUB;
  delete env.VIDEO_STUDIO_LIBRARY_MIGRATION;
  delete env.VIDEO_STUDIO_REHEARSE_FAIL_STEP;
  delete env.VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG;
  delete env.VIDEO_STUDIO_REPLICA_STEP_ID;

  const copyLocalValues = {
    ...existingLocal,
    paths: {
      ...(existingLocal?.paths && typeof existingLocal.paths === 'object' ? existingLocal.paths : {}),
      video_library: copyLibDir,
      video_approvals: copyApprovalsDir,
      video_films_root: copyFilmsRoot,
      films_root: copyFilmsRoot,
      video_projects: copyFilmsRoot,
    },
    secret_names: {
      ...(existingLocal?.secret_names && typeof existingLocal.secret_names === 'object'
        ? existingLocal.secret_names
        : {}),
    },
  };
  if (testKeyPrivPem) {
    copyLocalValues.secret_names.video_studio_approval_key = REPLICA_TEST_KEY_ENV;
    env[REPLICA_TEST_KEY_ENV] = testKeyPrivPem;
  } else {
    delete copyLocalValues.secret_names.video_studio_approval_key;
  }

  const localValuesPath = join(copyRoot, 'local-values.json');
  writeFileSync(localValuesPath, `${JSON.stringify(copyLocalValues, null, 2)}\n`, 'utf8');

  env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  env.VIDEO_STUDIO_STATE_DIR = copyStateDir;
  env.VIDEO_STUDIO_APPROVALS_DIR = copyApprovalsDir;
  env.VIDEO_STUDIO_LIB_DIR = copyLibDir;
  env.VIDEO_STUDIO_FILMS_ROOT = copyFilmsRoot;
  env.VIDEO_STUDIO_REHEARSE_OFFLINE = '1';
  env.VIDEO_STUDIO_NETWORK_COUNTER = networkCounterPath;
  env.VIDEO_STUDIO_REPLICA_SHIM_LOG = shimLogPath;
  if (copyFilmDir) {
    env.PWD = copyFilmDir;
  }
  delete env.OLDPWD;
  delete env.INIT_CWD;
  if (writeGuardConfigPath) {
    env.VIDEO_STUDIO_REPLICA_WRITE_GUARD_CONFIG = writeGuardConfigPath;
  }
  if (pyGuardDir) {
    const existingPyPath = env.PYTHONPATH || '';
    if (!existingPyPath.split(pathDelimiter).includes(pyGuardDir)) {
      env.PYTHONPATH = existingPyPath ? `${pyGuardDir}${pathDelimiter}${existingPyPath}` : pyGuardDir;
    }
  }
  env.NO_PROXY = '*';

  const preload = new URL('./rehearse-offline.mjs?preload', import.meta.url).href;
  let nextNodeOptions = String(env.NODE_OPTIONS || '').trim();
  for (const preloadUrl of [preload, writeGuardPreloadUrl]) {
    if (preloadUrl && !nextNodeOptions.includes(preloadUrl)) {
      nextNodeOptions = `${nextNodeOptions} --import=${preloadUrl}`.trim();
    }
  }
  env.NODE_OPTIONS = nextNodeOptions;

  const currentPath = env.PATH || env.Path || '';
  const nextPath = currentPath ? `${binDir}${pathDelimiter}${currentPath}` : binDir;
  env.PATH = nextPath;
  if (process.platform === 'win32' && Object.prototype.hasOwnProperty.call(env, 'Path')) {
    env.Path = nextPath;
  }

  return { env, localValuesPath, offlinePreloadUrl: preload };
}

function stripContentSha(report) {
  const copy = { ...report };
  delete copy.content_sha256;
  return copy;
}

export function serializeReplicaReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function formatDirSnapshotDiff(beforeInfo, afterInfo) {
  const diff = diffDirectorySnapshots(beforeInfo.snapshot, afterInfo.snapshot);
  return {
    path: beforeInfo.path,
    snapshot_path: beforeInfo.snapshot_path ?? null,
    compared_target: 'snapshot',
    exists_before: beforeInfo.exists,
    exists_after: afterInfo.exists,
    before_file_count: beforeInfo.snapshot.file_count,
    after_file_count: afterInfo.snapshot.file_count,
    before_manifest_sha256: beforeInfo.snapshot.manifest_sha256,
    after_manifest_sha256: afterInfo.snapshot.manifest_sha256,
    identical: beforeInfo.exists === afterInfo.exists && diff.identical,
    diff,
  };
}

function collectFlatDiffs(realSnapshots, { skipRoots = new Set() } = {}) {
  const flat = [];
  for (const [rootName, entry] of Object.entries(realSnapshots)) {
    if (skipRoots.has(rootName)) continue;
    if (!entry || entry.identical) continue;
    for (const p of entry.diff.added) {
      flat.push({ root: rootName, kind: 'added', path: p });
    }
    for (const p of entry.diff.removed) {
      flat.push({ root: rootName, kind: 'removed', path: p });
    }
    for (const item of entry.diff.changed) {
      flat.push({
        root: rootName,
        kind: 'changed',
        path: item.path,
        before: item.before,
        after: item.after,
      });
    }
  }
  return flat;
}

function resolveRunnerSessionIds(sessionId, env = process.env) {
  const raw = [];
  if (typeof sessionId === 'string' && sessionId.trim()) {
    raw.push(sessionId.trim());
  } else if (Array.isArray(sessionId)) {
    for (const item of sessionId) {
      if (typeof item === 'string' && item.trim()) raw.push(item.trim());
    }
  }
  if (env && typeof env === 'object') {
    for (const key of CURRENT_SESSION_ENV_KEYS) {
      const val = env[key];
      if (typeof val === 'string' && val.trim()) {
        raw.push(val.trim());
      }
    }
  }
  const ids = [...new Set(raw)].sort();
  return {
    ids,
    lowerSet: new Set(ids.map((id) => id.toLowerCase())),
  };
}

function runGitInGitDir(gitDir, args, { input } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of GIT_OVERRIDE_ENV_KEYS) {
    delete cleanEnv[key];
  }
  return spawnSync('git', ['--git-dir', gitDir, ...args], {
    env: cleanEnv,
    input,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function collectFilmGitBaselineRefs(filmDir) {
  const gitDir = join(filmDir, '.git');
  const st = lstatSync(gitDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return { isGitRepo: false, ok: false, gitDir: null, oids: [], refs: [] };
  }
  const check = runGitInGitDir(gitDir, ['rev-parse', '--git-dir']);
  if (check.error || check.status !== 0) {
    return {
      isGitRepo: true,
      ok: false,
      gitDir,
      oids: [],
      refs: [],
      error: check.stderr?.trim() || check.error?.message || 'git rev-parse 失败',
    };
  }
  const forEach = runGitInGitDir(gitDir, [
    'for-each-ref',
    '--format=%(objectname) %(refname)',
    'refs/heads',
    'refs/tags',
    'refs/remotes',
  ]);
  if (forEach.error || forEach.status !== 0) {
    return {
      isGitRepo: true,
      ok: false,
      gitDir,
      oids: [],
      refs: [],
      error: forEach.stderr?.trim() || forEach.error?.message || 'git for-each-ref 失败',
    };
  }

  const oidSet = new Set();
  const refs = [];
  for (const line of String(forEach.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(' ');
    if (spaceIdx <= 0) {
      return { isGitRepo: true, ok: false, gitDir, oids: [], refs: [], error: '无法解析 git for-each-ref 输出' };
    }
    const oid = trimmed.slice(0, spaceIdx).toLowerCase();
    const refname = trimmed.slice(spaceIdx + 1).trim();
    if (!GIT_OID_RE.test(oid) || !refname) {
      return { isGitRepo: true, ok: false, gitDir, oids: [], refs: [], error: `无效的 git 引用目标：${trimmed}` };
    }
    oidSet.add(oid);
    refs.push(refname);
  }

  const headRes = runGitInGitDir(gitDir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headRes.error && headRes.status === 0) {
    const headOid = String(headRes.stdout ?? '').trim().toLowerCase();
    if (!GIT_OID_RE.test(headOid)) {
      return { isGitRepo: true, ok: false, gitDir, oids: [], refs: [], error: `无效的 HEAD 提交：${headOid}` };
    }
    oidSet.add(headOid);
    refs.push('HEAD');
  } else {
    const symHead = runGitInGitDir(gitDir, ['symbolic-ref', '--quiet', 'HEAD']);
    if (symHead.error || symHead.status !== 0) {
      return {
        isGitRepo: true,
        ok: false,
        gitDir,
        oids: [],
        refs: [],
        error: headRes.stderr?.trim() || symHead.stderr?.trim() || 'HEAD 无法解析',
      };
    }
  }

  return {
    isGitRepo: true,
    ok: true,
    gitDir,
    oids: [...oidSet].sort(),
    refs: [...new Set(refs)].sort(),
  };
}

function listReachableObjects(gitDir, positiveOids, negativeOids = []) {
  if (!Array.isArray(positiveOids) || positiveOids.length === 0) {
    return { ok: true, oids: new Set() };
  }
  const lines = [...positiveOids];
  if (Array.isArray(negativeOids) && negativeOids.length > 0) {
    lines.push('--not', ...negativeOids);
  }
  const res = runGitInGitDir(gitDir, ['rev-list', '--objects', '--stdin'], {
    input: `${lines.join('\n')}\n`,
  });
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      oids: new Set(),
      error: res.stderr?.trim() || res.error?.message || 'git rev-list --objects 失败',
    };
  }
  const oids = new Set();
  for (const line of String(res.stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const token = trimmed.split(/\s+/)[0]?.toLowerCase() || '';
    if (!GIT_OID_RE.test(token)) {
      return { ok: false, oids: new Set(), error: `git rev-list 返回无效对象号：${token}` };
    }
    oids.add(token);
  }
  return { ok: true, oids };
}

function inspectLooseGitObject(filmDir, relPath, expectedOid, expectedFileSha256) {
  const fullPath = join(filmDir, relPath);
  const st = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: '松散对象文件不存在或不是普通文件' };
  }
  let raw;
  try {
    raw = readFileSync(fullPath);
  } catch (error) {
    return { ok: false, error: `读取松散对象文件失败：${error.message}` };
  }
  if (sha256Buffer(raw) !== expectedFileSha256) {
    return { ok: false, error: '松散对象文件内容在快照后发生变化' };
  }
  let inflated;
  try {
    const res = inflateSync(raw, { info: true });
    if (!res || !Buffer.isBuffer(res.buffer) || res.engine?.bytesWritten !== raw.length) {
      return { ok: false, error: '松散对象压缩流尾部存在多余字节或未完整消耗' };
    }
    inflated = res.buffer;
  } catch (error) {
    return { ok: false, error: `松散对象解压失败：${error.message}` };
  }
  const actualOid = createHash('sha1').update(inflated).digest('hex');
  if (actualOid !== expectedOid) {
    return { ok: false, error: `松散对象 SHA-1 不符（期望 ${expectedOid}，实际 ${actualOid}）` };
  }
  const nulIdx = inflated.indexOf(0);
  if (nulIdx <= 0) {
    return { ok: false, error: '松散对象缺少有效头部' };
  }
  const header = inflated.subarray(0, nulIdx).toString('utf8');
  const parts = header.split(' ');
  if (parts.length !== 2) {
    return { ok: false, error: `松散对象头部格式无效：${header}` };
  }
  const [type, sizeStr] = parts;
  if (!VALID_GIT_OBJECT_TYPES.has(type) || !/^\d+$/.test(sizeStr)) {
    return { ok: false, error: `松散对象类型或长度无效：${header}` };
  }
  const bodyLen = inflated.length - (nulIdx + 1);
  if (Number(sizeStr) !== bodyLen) {
    return { ok: false, error: `松散对象长度不符（声明 ${sizeStr}，实际 ${bodyLen}）` };
  }
  return { ok: true, type, oid: expectedOid };
}

function toFlatFilmDiffItem(item) {
  if (item.kind === 'changed') {
    return {
      root: 'film',
      kind: 'changed',
      path: item.path,
      before: item.before,
      after: item.after,
    };
  }
  return {
    root: 'film',
    kind: item.kind,
    path: item.path,
  };
}

function classifyFilmHostSavepointDiffs({
  filmDir,
  beforeInfo,
  afterInfo,
  filmDiff,
  beforeGitBaseline,
  runnerSessionIds,
}) {
  const bFiles = beforeInfo?.snapshot?.files || {};
  const aFiles = afterInfo?.snapshot?.files || {};
  const allFilmDiffs = [];
  for (const p of filmDiff.added) {
    allFilmDiffs.push({ kind: 'added', path: p, before: null, after: aFiles[p] ?? null });
  }
  for (const p of filmDiff.removed) {
    allFilmDiffs.push({ kind: 'removed', path: p, before: bFiles[p] ?? null, after: null });
  }
  for (const item of filmDiff.changed) {
    allFilmDiffs.push({ kind: 'changed', path: item.path, before: item.before, after: item.after });
  }
  if (allFilmDiffs.length === 0) {
    return { hostSavepointDiffs: [], remainingFilmDiffs: [] };
  }

  const fallbackAll = () => ({
    hostSavepointDiffs: [],
    remainingFilmDiffs: allFilmDiffs.map(toFlatFilmDiffItem),
  });

  if (!beforeInfo?.exists || !afterInfo?.exists) return fallbackAll();
  if (!runnerSessionIds || !Array.isArray(runnerSessionIds.ids) || runnerSessionIds.ids.length === 0) {
    return fallbackAll();
  }
  if (!beforeGitBaseline?.isGitRepo || !beforeGitBaseline?.ok || !beforeGitBaseline.gitDir) {
    return fallbackAll();
  }
  const afterGitBaseline = collectFilmGitBaselineRefs(filmDir);
  if (!afterGitBaseline.isGitRepo || !afterGitBaseline.ok || !afterGitBaseline.gitDir) {
    return fallbackAll();
  }

  const gitDir = afterGitBaseline.gitDir;
  const excludedRootOids = [...new Set([...beforeGitBaseline.oids, ...afterGitBaseline.oids])].sort();
  const baselineReachable = listReachableObjects(gitDir, excludedRootOids);
  if (!baselineReachable.ok) {
    return fallbackAll();
  }

  const classifiedByKey = new Map();
  const acceptedRefsBySession = new Map();
  const keyOf = (item) => `${item.kind}:${item.path}`;

  // 第 1 类：.git/refs/cindy/savepoints/<会话号> 的新增或更新，且非本次运行会话
  for (const item of allFilmDiffs) {
    if (item.kind !== 'added' && item.kind !== 'changed') continue;
    const match = SAVEPOINT_REF_PATH_RE.exec(item.path);
    if (!match) continue;
    const sessionId = match[1];
    if (!SHA256_RE.test(String(item.after || ''))) continue;
    if (item.kind === 'changed' && !SHA256_RE.test(String(item.before || ''))) continue;
    if (runnerSessionIds.lowerSet.has(sessionId.toLowerCase())) continue;

    const fullRefPath = join(filmDir, item.path);
    const refSt = lstatSync(fullRefPath, { throwIfNoEntry: false });
    if (!refSt || refSt.isSymbolicLink() || !refSt.isFile()) continue;
    let rawRef;
    try {
      rawRef = readFileSync(fullRefPath);
    } catch {
      continue;
    }
    if (sha256Buffer(rawRef) !== item.after) continue;
    const refContentMatch = /^([0-9a-f]{40})\r?\n?$/.exec(rawRef.toString('utf8'));
    if (!refContentMatch) continue;
    const targetOid = refContentMatch[1];

    const refName = `refs/cindy/savepoints/${sessionId}`;
    const refResolveRes = runGitInGitDir(gitDir, ['rev-parse', '--verify', '--quiet', `${refName}^{commit}`]);
    if (refResolveRes.error || refResolveRes.status !== 0) continue;
    if (String(refResolveRes.stdout ?? '').trim().toLowerCase() !== targetOid) continue;

    const typeRes = runGitInGitDir(gitDir, ['cat-file', '-t', targetOid]);
    if (typeRes.error || typeRes.status !== 0 || String(typeRes.stdout ?? '').trim() !== 'commit') continue;
    const bodyRes = runGitInGitDir(gitDir, ['cat-file', '-p', targetOid]);
    if (bodyRes.error || bodyRes.status !== 0) continue;

    const spReachable = listReachableObjects(gitDir, [targetOid], excludedRootOids);
    if (!spReachable.ok) continue;

    acceptedRefsBySession.set(sessionId, {
      sessionId,
      refName,
      targetOid,
      reachableOids: spReachable.oids,
    });
    classifiedByKey.set(keyOf(item), {
      root: 'film',
      category: 'savepoint_ref',
      kind: item.kind,
      path: item.path,
      before: item.before,
      after: item.after,
      session_id: sessionId,
      reason: `Cindy 保存点引用（${item.kind === 'added' ? '新增' : '更新'}），会话 ${sessionId} 非本次运行会话，指向有效提交 ${targetOid}`,
      basis: {
        ref_name: refName,
        target_oid: targetOid,
        object_type: 'commit',
        matches_current_session: false,
      },
    });
  }

  // 第 2 类：对应的 .git/logs/refs/cindy/savepoints/<会话号>
  if (acceptedRefsBySession.size > 0) {
    for (const item of allFilmDiffs) {
      if (item.kind !== 'added' && item.kind !== 'changed') continue;
      const match = SAVEPOINT_LOG_PATH_RE.exec(item.path);
      if (!match) continue;
      const sessionId = match[1];
      const paired = acceptedRefsBySession.get(sessionId);
      if (!paired) continue;
      if (!SHA256_RE.test(String(item.after || ''))) continue;
      if (item.kind === 'changed' && !SHA256_RE.test(String(item.before || ''))) continue;

      classifiedByKey.set(keyOf(item), {
        root: 'film',
        category: 'savepoint_log',
        kind: item.kind,
        path: item.path,
        before: item.before,
        after: item.after,
        session_id: sessionId,
        reason: `Cindy 保存点引用日志（${item.kind === 'added' ? '新增' : '更新'}），对应已确认保存点会话 ${sessionId}`,
        basis: {
          ref_name: paired.refName,
          paired_ref_path: `.git/refs/cindy/savepoints/${sessionId}`,
          matches_current_session: false,
        },
      });
    }
  }

  // 第 3 类：新增的松散对象，可读且能从已确认保存点引用到达、不能从运行前已有 HEAD/分支/标签到达
  if (acceptedRefsBySession.size > 0) {
    const acceptedList = [...acceptedRefsBySession.values()].sort((a, b) =>
      a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0,
    );
    for (const item of allFilmDiffs) {
      if (item.kind !== 'added') continue;
      const match = LOOSE_OBJECT_PATH_RE.exec(item.path);
      if (!match) continue;
      if (!SHA256_RE.test(String(item.after || ''))) continue;
      const oid = `${match[1]}${match[2]}`;

      const looseCheck = inspectLooseGitObject(filmDir, item.path, oid, item.after);
      if (!looseCheck.ok) continue;
      const gitTypeRes = runGitInGitDir(gitDir, ['cat-file', '-t', oid]);
      if (gitTypeRes.error || gitTypeRes.status !== 0 || String(gitTypeRes.stdout ?? '').trim() !== looseCheck.type) {
        continue;
      }
      if (baselineReachable.oids.has(oid)) continue;

      const reaching = acceptedList.filter((sp) => sp.reachableOids.has(oid));
      if (reaching.length === 0) continue;

      const refsText = reaching.map((sp) => sp.refName).join('、');
      classifiedByKey.set(keyOf(item), {
        root: 'film',
        category: 'savepoint_object',
        kind: 'added',
        path: item.path,
        before: null,
        after: item.after,
        session_id: reaching[0].sessionId,
        session_ids: reaching.map((sp) => sp.sessionId),
        reason: `新增松散 ${looseCheck.type} 对象 ${oid}，可从保存点引用 ${refsText} 到达，且不可从运行前已有 HEAD、分支或标签到达`,
        basis: {
          oid,
          object_type: looseCheck.type,
          reachable_from_savepoints: reaching.map((sp) => ({
            session_id: sp.sessionId,
            ref_name: sp.refName,
            target_oid: sp.targetOid,
          })),
          reachable_from_baseline_refs: false,
          baseline_ref_count: excludedRootOids.length,
        },
      });
    }
  }

  const hostSavepointDiffs = [];
  const remainingFilmDiffs = [];
  for (const item of allFilmDiffs) {
    const classified = classifiedByKey.get(keyOf(item));
    if (classified) {
      hostSavepointDiffs.push(classified);
    } else {
      remainingFilmDiffs.push(toFlatFilmDiffItem(item));
    }
  }
  hostSavepointDiffs.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0,
  );
  return { hostSavepointDiffs, remainingFilmDiffs };
}

function snapshotFilmSavepointArea(filmDir) {
  const gitDir = join(filmDir, '.git');
  const gitSt = lstatSync(gitDir, { throwIfNoEntry: false });
  if (!gitSt) {
    return { exists: false, isGitRepo: false, files: {} };
  }
  const files = {};
  if (gitSt.isSymbolicLink()) {
    try {
      files['.git'] = `symlink:${readlinkSync(gitDir)}`;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return { exists: true, isGitRepo: false, files };
  }
  if (gitSt.isFile()) {
    try {
      files['.git'] = sha256File(gitDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return { exists: true, isGitRepo: false, files };
  }
  if (!gitSt.isDirectory()) {
    return { exists: false, isGitRepo: false, files: {} };
  }

  const walkGitTree = (relBase) => {
    const absBase = join(filmDir, relBase);
    const st = lstatSync(absBase, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    let names;
    try {
      names = readdirSync(absBase).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      return;
    }
    for (const name of names) {
      const rel = `${relBase}/${name}`;
      const full = join(filmDir, rel);
      const entrySt = lstatSync(full, { throwIfNoEntry: false });
      if (!entrySt) continue;
      if (entrySt.isSymbolicLink()) {
        try {
          files[rel] = `symlink:${readlinkSync(full)}`;
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      } else if (entrySt.isDirectory()) {
        walkGitTree(rel);
      } else if (entrySt.isFile()) {
        try {
          files[rel] = sha256File(full);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
    }
  };
  walkGitTree('.git');
  return { exists: true, isGitRepo: true, files };
}

function diffFilmSavepointArea(_filmDir, beforeArea, afterArea) {
  const beforeFiles = beforeArea?.files || {};
  const afterFiles = afterArea?.files || {};
  const diff = diffDirectorySnapshots(
    { files: beforeFiles },
    { files: afterFiles },
  );
  return {
    hasChanges: !diff.identical,
    beforeFiles,
    afterFiles,
    diff,
  };
}

function mergeDirDiffs(primaryDiff, extraDiff) {
  if (!extraDiff || extraDiff.identical) return primaryDiff;
  const added = [...new Set([...primaryDiff.added, ...extraDiff.added])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const removed = [...new Set([...primaryDiff.removed, ...extraDiff.removed])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const changedByPath = new Map();
  for (const item of primaryDiff.changed) changedByPath.set(item.path, item);
  for (const item of extraDiff.changed) changedByPath.set(item.path, item);
  const changed = [...changedByPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    identical: added.length === 0 && removed.length === 0 && changed.length === 0,
    added,
    removed,
    changed,
    unchanged_count: primaryDiff.unchanged_count,
  };
}

function checkOutputPathSafe(outPath, protectedRoots, { realStateDir = null, allowedStateSubdir = null } = {}) {
  for (let part = outPath; ; part = dirname(part)) {
    const st = lstatSync(part, { throwIfNoEntry: false });
    if (st) {
      if (!st.isSymbolicLink() || existsSync(part)) break;
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'UNSAFE_REPORT', '报告路径含失效符号链接');
    }
    if (part === dirname(part)) break;
  }
  const parent = dirname(outPath);
  if (
    protectedRoots.some((root) => isSameOrInside(outPath, root) || isSameOrInside(parent, root)) ||
    lstatSync(outPath, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'UNSAFE_REPORT',
      '报告不可写入真实片子目录、批准库、素材库或符号链接',
    );
  }
  if (realStateDir && (isSameOrInside(outPath, realStateDir) || isSameOrInside(parent, realStateDir))) {
    const inAllowed =
      allowedStateSubdir &&
      isSameOrInside(outPath, allowedStateSubdir) &&
      isSameOrInside(parent, allowedStateSubdir) &&
      canonicalOrResolve(outPath) !== canonicalOrResolve(allowedStateSubdir);
    if (!inAllowed) {
      throw new VsError(
        EXIT_CODES.CHECK_FAILED,
        'UNSAFE_REPORT',
        '状态目录内只允许把报告写入 replica/ 专用目录，禁止覆盖其他状态文件',
      );
    }
  }
}

function writeAtomic(targetPath, content) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temp = join(dirname(targetPath), `.replica-${randomBytes(12).toString('hex')}`);
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(temp, targetPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function runReplica(
  filmDir,
  {
    planPath,
    plan,
    testKey = false,
    sessionId,
    env = process.env,
    configPath,
    vsBin,
    scriptsDir = DEFAULT_SCRIPTS_DIR,
    repoRoot,
    scriptsCommit,
    reportPath,
    snapshotBaseDir,
  } = {},
) {
  const runnerSessionIds = resolveRunnerSessionIds(sessionId, env);
  const filmRootInfo = resolveRealRootDir(expandHome(filmDir, env), '片子目录', { required: true });
  const realFilmDir = filmRootInfo.realPath;
  const parsedPlan = parsePlan(plan, planPath, env);
  const film = readFilm(realFilmDir);
  const migration = detectLegacyMigration(realFilmDir, film);
  const validatedRepoRoot = resolveValidatedRepoRoot(repoRoot, env);
  const actualScriptsInfo = resolveScriptsState({ scriptsDir, env });
  const scriptsInfo = resolveScriptsState({ repoRoot: validatedRepoRoot, scriptsDir, env, scriptsCommit });
  if (validatedRepoRoot && !scriptsCommit && scriptsInfo.tree_sha256 !== actualScriptsInfo.tree_sha256) {
    throw new VsError(
      EXIT_CODES.CHECK_FAILED,
      'SCRIPTS_TREE_MISMATCH',
      `实际执行的 skills/video-studio/scripts（${actualScriptsInfo.tree_sha256.slice(0, 12)}）与 --repo-root 指向的脚本树（${scriptsInfo.tree_sha256.slice(0, 12)}）不一致`,
      {
        actual_tree_sha256: actualScriptsInfo.tree_sha256,
        declared_tree_sha256: scriptsInfo.tree_sha256,
      },
    );
  }

  const approvalsRootInfo = resolveRealRootDir(resolveOptionalApprovalsDir(env, configPath), '批准库目录');
  const libRootInfo = resolveRealRootDir(resolveVideoLibraryDir({ env, configPath, optional: true }), '素材库目录');
  const stateRootInfo = resolveRealRootDir(resolveStateDir({ env }), '状态目录');
  const realApprovalsDir = approvalsRootInfo.realPath;
  const realLibDir = libRootInfo.realPath;
  const realStateDir = stateRootInfo.realPath;
  const localPaths = loadLocalValues({ env, configPath, required: false })?.paths || {};

  const protectedDataRoots = [
    filmRootInfo.rawPath,
    realFilmDir,
    approvalsRootInfo.rawPath,
    realApprovalsDir,
    libRootInfo.rawPath,
    realLibDir,
    env.VIDEO_STUDIO_APPROVALS_DIR,
    env.VIDEO_STUDIO_LIB_DIR,
    localPaths.video_approvals,
    localPaths.video_library,
  ]
    .filter(Boolean)
    .map((p) => canonicalOrResolve(expandHome(p, env)));

  const statePaths = replicaStatePaths(realFilmDir, film.codename, env);
  const targetReportPath = reportPath ? resolve(expandHome(reportPath, env)) : statePaths.latestReportPath;
  const runId = randomBytes(8).toString('hex');
  const archivePath = join(statePaths.filmStateDir, `run-${runId}.json`);
  const outputTargets = [targetReportPath, `${targetReportPath}.sha256`];
  if (!reportPath) {
    outputTargets.push(archivePath, `${archivePath}.sha256`);
  }
  const outputGuard = {
    realStateDir,
    allowedStateSubdir: statePaths.base,
  };
  for (const out of outputTargets) {
    checkOutputPathSafe(out, protectedDataRoots, outputGuard);
  }

  const forbiddenRoots = [
    ...new Set([
      ...collectForbiddenRoots(realFilmDir, env, configPath),
      ...protectedDataRoots,
      ...(stateRootInfo.rawPath ? [canonicalOrResolve(stateRootInfo.rawPath)] : []),
      canonicalOrResolve(realStateDir),
    ]),
  ].sort();

  // 提前检查 orders.jsonl 类型，避免异常输入在创建临时快照前才失败
  const realOrdersStat = lstatSync(join(realFilmDir, 'orders.jsonl'), { throwIfNoEntry: false });
  if (realOrdersStat?.isDirectory()) {
    countOrderLines(realFilmDir);
  }

  // 先对四个真实目录创建只读隔离快照，复制品从快照复制，前后清单比对只对快照做
  const snapshotBundle = createReplicaSnapshots({
    filmRootInfo,
    approvalsRootInfo,
    libRootInfo,
    stateRootInfo,
    forbiddenRoots,
    env,
    snapshotBaseDir,
  });
  const snapshotRoot = snapshotBundle.snapshotRoot;
  const snapshotFilmDir = snapshotBundle.rootInfos.film.snapshotPath;
  const forbiddenWithSnapshot = [...new Set([...forbiddenRoots, snapshotRoot])].sort();

  let copyRoot = null;
  let outsideForbiddenRoots = false;
  let beforeSnapshots;
  let beforeGitBaseline;
  let beforeRealGitBaseline;
  let beforeRealSavepointArea;
  let filmJsonSha;
  let ordersBeforeLines;
  let snapshotBeforeManifestSha;
  let copyFilmDir;
  let copyFilmsRoot;
  const filmDirName = safeSlug(basename(realFilmDir), safeSlug(film.codename, 'film'));

  try {
    beforeSnapshots = {
      film: snapshotOptionalDir(snapshotBundle.rootInfos.film),
      approvals: snapshotOptionalDir(snapshotBundle.rootInfos.approvals),
      library: snapshotOptionalDir(snapshotBundle.rootInfos.library),
      state: snapshotOptionalDir(snapshotBundle.rootInfos.state),
    };
    beforeGitBaseline = collectFilmGitBaselineRefs(snapshotFilmDir);
    beforeRealGitBaseline = collectFilmGitBaselineRefs(realFilmDir);
    beforeRealSavepointArea = snapshotFilmSavepointArea(realFilmDir);
    filmJsonSha = sha256File(join(snapshotFilmDir, 'film.json'));
    ordersBeforeLines = countOrderLines(snapshotFilmDir);
    snapshotBeforeManifestSha = computeCombinedSnapshotManifestSha({
      film: {
        exists: beforeSnapshots.film.exists,
        file_count: beforeSnapshots.film.snapshot.file_count,
        manifest_sha256: beforeSnapshots.film.snapshot.manifest_sha256,
      },
      approvals: {
        exists: beforeSnapshots.approvals.exists,
        file_count: beforeSnapshots.approvals.snapshot.file_count,
        manifest_sha256: beforeSnapshots.approvals.snapshot.manifest_sha256,
      },
      library: {
        exists: beforeSnapshots.library.exists,
        file_count: beforeSnapshots.library.snapshot.file_count,
        manifest_sha256: beforeSnapshots.library.snapshot.manifest_sha256,
      },
      state: {
        exists: beforeSnapshots.state.exists,
        file_count: beforeSnapshots.state.snapshot.file_count,
        manifest_sha256: beforeSnapshots.state.snapshot.manifest_sha256,
      },
    });

    copyRoot = createIsolatedCopyRoot(forbiddenWithSnapshot, env);
    outsideForbiddenRoots = !forbiddenWithSnapshot.some((root) => isSameOrInside(copyRoot, root));
    if (!outsideForbiddenRoots) {
      throw new VsError(
        EXIT_CODES.RULE_REJECTED,
        'COPY_ROOT_FORBIDDEN',
        '复制品路径落入禁止根目录内',
        { copy_root: copyRoot, forbidden_roots: forbiddenWithSnapshot },
      );
    }

    copyFilmsRoot = join(copyRoot, 'films');
    copyFilmDir = join(copyFilmsRoot, filmDirName);
    assertStepArgvSafe(parsedPlan.steps, { copyRoot, copyFilmDir, forbiddenRoots: forbiddenWithSnapshot, env });
  } catch (error) {
    const cleanupErrors = cleanupTargetsSafely([
      { label: 'copy', dir: copyRoot },
      { label: 'snapshot', dir: snapshotRoot },
    ]);
    if (cleanupErrors.length > 0 && error && typeof error === 'object') {
      error.cleanupErrors = cleanupErrors.map(
        (item) => `${item.label}(${item.dir}): ${item.error?.message || String(item.error)}`,
      );
    }
    throw error;
  }

  const createdAt = new Date().toISOString();
  const networkCounterPath = join(copyRoot, 'blocked-network');
  const shimLogPath = join(copyRoot, 'shim-calls.jsonl');
  const writeGuardLogPath = join(copyRoot, 'real-writes.jsonl');
  const writeGuardNonce = randomBytes(16).toString('hex');
  let writeGuardTampered = false;
  const readNetAttempts = () => (existsSync(networkCounterPath) ? statSync(networkCounterPath).size : 0);

  const stepResults = [];
  let testKeyInfo = {
    enabled: Boolean(testKey),
    key_fingerprint: null,
    pub_path: null,
    resigned_count: 0,
    resigned_files: [],
    cleaned_up: true,
  };
  let totalNetAttempts = 0;
  let totalGhCalls = 0;
  let totalAgentSecretCalls = 0;
  let shimCalls = [];
  let shimMalformedCount = 0;
  let realWriteEntries = [];
  let writeGuardMalformedCount = 0;
  let osSandboxMode = 'none';
  let afterSnapshots;
  let ordersAfterLines = ordersBeforeLines;
  let filmSnapshotDiff;
  let hostSavepointDiffs = [];
  let remainingFilmDiffs = [];
  let snapshotAfterManifestSha;

  const protectedWriteRoots = [
    {
      root: 'film',
      canonical: realFilmDir,
      raw: filmRootInfo.rawPath ? resolve(filmRootInfo.rawPath) : null,
    },
    ...(approvalsRootInfo.realPath || approvalsRootInfo.rawPath
      ? [
          {
            root: 'approvals',
            canonical: approvalsRootInfo.realPath || canonicalOrResolve(approvalsRootInfo.rawPath),
            raw: approvalsRootInfo.rawPath ? resolve(approvalsRootInfo.rawPath) : null,
          },
        ]
      : []),
    ...(libRootInfo.realPath || libRootInfo.rawPath
      ? [
          {
            root: 'library',
            canonical: libRootInfo.realPath || canonicalOrResolve(libRootInfo.rawPath),
            raw: libRootInfo.rawPath ? resolve(libRootInfo.rawPath) : null,
          },
        ]
      : []),
    ...(stateRootInfo.realPath || stateRootInfo.rawPath
      ? [
          {
            root: 'state',
            canonical: stateRootInfo.realPath || canonicalOrResolve(stateRootInfo.rawPath),
            raw: stateRootInfo.rawPath ? resolve(stateRootInfo.rawPath) : null,
          },
        ]
      : []),
    {
      root: 'snapshot',
      canonical: snapshotRoot,
      raw: snapshotRoot,
    },
  ];

  let cleanupErrors = [];
  const restoreNetwork = blockRehearsalNetwork(networkCounterPath);
  try {
    const copyApprovalsDir = join(copyRoot, 'approvals');
    const copyLibDir = join(copyRoot, 'lib');
    const copyStateDir = join(copyRoot, 'state');

    mkdirSync(copyFilmsRoot, { recursive: true });
    mkdirSync(copyApprovalsDir, { recursive: true });
    mkdirSync(copyLibDir, { recursive: true });
    mkdirSync(copyStateDir, { recursive: true });

    // 复制品一律从快照复制，不再直接读取可能并发写入中的真实目录
    copyDirectorySafe(snapshotFilmDir, copyFilmDir);
    if (snapshotBundle.rootInfos.approvals.exists) {
      copyDirectorySafe(snapshotBundle.rootInfos.approvals.snapshotPath, copyApprovalsDir);
    }
    if (snapshotBundle.rootInfos.library.exists) {
      copyDirectorySafe(snapshotBundle.rootInfos.library.snapshotPath, copyLibDir);
    }
    if (snapshotBundle.rootInfos.state.exists) {
      copyDirectorySafe(snapshotBundle.rootInfos.state.snapshotPath, copyStateDir);
    }

    // 冻结快照目录权限为只读，防止步骤或其子进程误改快照
    setTreeReadOnly(snapshotRoot);

    let effectiveVsBin = vsBin ? resolve(expandHome(vsBin, env)) : DEFAULT_VS_BIN;
    let testKeyPrivPem = null;

    if (testKey) {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      testKeyPrivPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const keyFingerprint = publicKeyFingerprint(publicKey);

      const sandbox = stageTestKeySandbox(copyRoot, pubPem);
      if (!vsBin) {
        effectiveVsBin = sandbox.vsBin;
      }

      const resignedFilm = resignApprovalsInDir(
        join(copyFilmDir, 'approvals'),
        privateKey,
        keyFingerprint,
        'film/approvals',
      );
      const resignedStore = resignApprovalsInDir(
        join(copyApprovalsDir, film.codename),
        privateKey,
        keyFingerprint,
        `approvals/${film.codename}`,
      );
      const resignedFiles = [...resignedFilm, ...resignedStore];

      testKeyInfo = {
        enabled: true,
        key_fingerprint: keyFingerprint,
        pub_path: sandbox.pubPath,
        resigned_count: resignedFiles.length,
        resigned_files: resignedFiles,
        cleaned_up: false,
      };
    }

    const { binDir } = createShimBinDir(copyRoot, shimLogPath);
    const offlinePreloadUrl = new URL('./rehearse-offline.mjs?preload', import.meta.url).href;
    writeFileSync(
      writeGuardLogPath,
      `${JSON.stringify({ sentinel: 'vs-replica-write-guard', nonce: writeGuardNonce })}\n`,
      { mode: 0o600 },
    );
    const writeGuard = createWriteGuardPreload(copyRoot, {
      writeGuardLogPath,
      protectedRoots: protectedWriteRoots,
      offlinePreloadUrl,
      binDir,
    });
    const { env: childEnv } = buildReplicaEnv({
      copyRoot,
      copyFilmsRoot,
      copyFilmDir,
      copyLibDir,
      copyStateDir,
      copyApprovalsDir,
      binDir,
      shimLogPath,
      networkCounterPath,
      writeGuardConfigPath: writeGuard.configPath,
      writeGuardPreloadUrl: writeGuard.preloadUrl,
      pyGuardDir: writeGuard.pyGuardDir,
      baseEnv: env,
      configPath,
      testKeyPrivPem,
    });

    const seatbeltProfile = probeSeatbeltAvailable()
      ? buildSeatbeltProfile(protectedWriteRoots, copyRoot, {
          logPath: writeGuardLogPath,
          configPath: writeGuard.configPath,
          guardJsPath: writeGuard.guardJsPath,
          pyGuardDir: writeGuard.pyGuardDir,
        })
      : null;
    if (seatbeltProfile) {
      osSandboxMode = 'seatbelt';
    }

    for (const step of parsedPlan.steps) {
      const netBefore = readNetAttempts();
      const shimBefore = readShimLog(shimLogPath).entries;
      const ghBefore = shimBefore.filter((e) => e.tool === 'gh').length;
      const secretBefore = shimBefore.filter((e) => e.tool === 'agent-secret').length;
      const writeBeforeCount = readWriteGuardLog(writeGuardLogPath, writeGuardNonce).entries.length;

      const stepEnv = {
        ...childEnv,
        VIDEO_STUDIO_REPLICA_STEP_ID: step.id,
        VIDEO_STUDIO_REPLICA_OS_SANDBOX: osSandboxMode,
      };
      const t0 = Date.now();
      const res = seatbeltProfile
        ? spawnSync(SEATBELT_BIN, ['-p', seatbeltProfile, process.execPath, effectiveVsBin, ...step.argv], {
            cwd: copyFilmDir,
            env: stepEnv,
            encoding: 'utf8',
            timeout: step.timeout_ms,
            maxBuffer: 32 * 1024 * 1024,
          })
        : spawnSync(process.execPath, [effectiveVsBin, ...step.argv], {
            cwd: copyFilmDir,
            env: stepEnv,
            encoding: 'utf8',
            timeout: step.timeout_ms,
            maxBuffer: 32 * 1024 * 1024,
          });
      const durationMs = Date.now() - t0;

      const netAfter = readNetAttempts();
      const shimAfter = readShimLog(shimLogPath).entries;
      const ghAfter = shimAfter.filter((e) => e.tool === 'gh').length;
      const secretAfter = shimAfter.filter((e) => e.tool === 'agent-secret').length;
      const stdout = String(res.stdout ?? '');
      const stderr = String(res.stderr ?? '');
      if (osSandboxMode === 'seatbelt' && /Operation not permitted|EPERM/i.test(stderr)) {
        const preEntries = readWriteGuardLog(writeGuardLogPath, writeGuardNonce).entries.slice(writeBeforeCount);
        const existingKeys = new Set(preEntries.map((e) => `${e.root}:${e.path}`));
        const lines = stderr.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          if (!/Operation not permitted|EPERM/i.test(line)) continue;
          const hit =
            matchProtectedPathInText(line, protectedWriteRoots) ||
            (i > 0 ? matchProtectedPathInText(lines[i - 1], protectedWriteRoots) : null);
          if (!hit) continue;
          const dedupeKey = `${hit.root}:${hit.path}`;
          if (existingKeys.has(dedupeKey)) continue;
          existingKeys.add(dedupeKey);
          appendFileSync(
            writeGuardLogPath,
            `${JSON.stringify({
              root: hit.root,
              kind: 'step_write',
              path: hit.path,
              op: 'seatbelt.step_stderr',
              step_id: step.id,
            })}\n`,
            'utf8',
          );
        }
      }
      const writeAfterLog = readWriteGuardLog(writeGuardLogPath, writeGuardNonce);
      if (writeAfterLog.tampered) {
        writeGuardTampered = true;
      }
      const writeAfterEntries = writeAfterLog.entries;
      const stepRealWrites = writeAfterEntries.slice(writeBeforeCount).map((e) => ({
        root: e.root,
        kind: e.kind || 'step_write',
        path: e.path,
        op: e.op || null,
      }));
      const exitCode = res.status === null ? EXIT_CODES.ERROR : res.status;
      const stepNetCalls = Math.max(0, netAfter - netBefore);
      const stepGhCalls = Math.max(0, ghAfter - ghBefore);
      const stepSecretCalls = Math.max(0, secretAfter - secretBefore);
      const stepPassed =
        !res.error &&
        res.signal === null &&
        exitCode === step.expected_exit_code &&
        stepNetCalls === 0 &&
        stepSecretCalls === 0 &&
        stepRealWrites.length === 0 &&
        !writeAfterLog.tampered;

      stepResults.push({
        index: step.index,
        id: step.id,
        name: step.name,
        argv: step.argv,
        cwd: copyFilmDir,
        expected_exit_code: step.expected_exit_code,
        exit_code: exitCode,
        passed: stepPassed,
        duration_ms: durationMs,
        stdout_bytes: Buffer.byteLength(stdout, 'utf8'),
        stdout_sha256: sha256Buffer(Buffer.from(stdout, 'utf8')),
        stderr_bytes: Buffer.byteLength(stderr, 'utf8'),
        stderr_sha256: sha256Buffer(Buffer.from(stderr, 'utf8')),
        json_summary: summarizeJsonOutput(stdout),
        network_calls: stepNetCalls,
        gh_calls: stepGhCalls,
        agent_secret_calls: stepSecretCalls,
        real_dir_writes: stepRealWrites,
        signal: res.signal ?? null,
        error: res.error ? res.error.message : null,
      });
    }

    totalNetAttempts = readNetAttempts();
    const shimFinal = readShimLog(shimLogPath);
    shimCalls = shimFinal.entries;
    shimMalformedCount = shimFinal.malformed;
    totalGhCalls = shimCalls.filter((e) => e.tool === 'gh').length;
    totalAgentSecretCalls = shimCalls.filter((e) => e.tool === 'agent-secret').length;

    const writeGuardFinal = readWriteGuardLog(writeGuardLogPath, writeGuardNonce);
    realWriteEntries = writeGuardFinal.entries;
    writeGuardMalformedCount = writeGuardFinal.malformed;
    if (writeGuardFinal.tampered) writeGuardTampered = true;

    // 跑后对快照做清单复核，同时独立核查真实片子 .git 保存点区域以保留 Cindy 保存点单列判据
    afterSnapshots = {
      film: snapshotOptionalDir(snapshotBundle.rootInfos.film),
      approvals: snapshotOptionalDir(snapshotBundle.rootInfos.approvals),
      library: snapshotOptionalDir(snapshotBundle.rootInfos.library),
      state: snapshotOptionalDir(snapshotBundle.rootInfos.state),
    };
    ordersAfterLines = countOrderLines(snapshotFilmDir);
    filmSnapshotDiff = formatDirSnapshotDiff(beforeSnapshots.film, afterSnapshots.film);
    const snapshotSavepointClass = classifyFilmHostSavepointDiffs({
      filmDir: snapshotFilmDir,
      beforeInfo: beforeSnapshots.film,
      afterInfo: afterSnapshots.film,
      filmDiff: filmSnapshotDiff.diff,
      beforeGitBaseline,
      runnerSessionIds,
    });
    const afterRealSavepointArea = snapshotFilmSavepointArea(realFilmDir);
    const realSavepointDiff = diffFilmSavepointArea(realFilmDir, beforeRealSavepointArea, afterRealSavepointArea);
    let realHostSavepointDiffs = [];
    let realRemainingSavepointDiffs = [];
    if (realSavepointDiff.hasChanges) {
      const realSavepointClass = classifyFilmHostSavepointDiffs({
        filmDir: realFilmDir,
        beforeInfo: { path: realFilmDir, exists: true, snapshot: { files: realSavepointDiff.beforeFiles } },
        afterInfo: { path: realFilmDir, exists: true, snapshot: { files: realSavepointDiff.afterFiles } },
        filmDiff: realSavepointDiff.diff,
        beforeGitBaseline: beforeRealGitBaseline,
        runnerSessionIds,
      });
      realHostSavepointDiffs = realSavepointClass.hostSavepointDiffs;
      realRemainingSavepointDiffs = realSavepointClass.remainingFilmDiffs;
      const mergedDiff = mergeDirDiffs(filmSnapshotDiff.diff, realSavepointDiff.diff);
      filmSnapshotDiff = {
        ...filmSnapshotDiff,
        identical: beforeSnapshots.film.exists === afterSnapshots.film.exists && mergedDiff.identical,
        diff: mergedDiff,
      };
    }
    hostSavepointDiffs = [...snapshotSavepointClass.hostSavepointDiffs, ...realHostSavepointDiffs].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0,
    );
    remainingFilmDiffs = [...snapshotSavepointClass.remainingFilmDiffs, ...realRemainingSavepointDiffs];
    snapshotAfterManifestSha = computeCombinedSnapshotManifestSha({
      film: {
        exists: afterSnapshots.film.exists,
        file_count: afterSnapshots.film.snapshot.file_count,
        manifest_sha256: afterSnapshots.film.snapshot.manifest_sha256,
      },
      approvals: {
        exists: afterSnapshots.approvals.exists,
        file_count: afterSnapshots.approvals.snapshot.file_count,
        manifest_sha256: afterSnapshots.approvals.snapshot.manifest_sha256,
      },
      library: {
        exists: afterSnapshots.library.exists,
        file_count: afterSnapshots.library.snapshot.file_count,
        manifest_sha256: afterSnapshots.library.snapshot.manifest_sha256,
      },
      state: {
        exists: afterSnapshots.state.exists,
        file_count: afterSnapshots.state.snapshot.file_count,
        manifest_sha256: afterSnapshots.state.snapshot.manifest_sha256,
      },
    });
  } finally {
    try {
      restoreNetwork();
    } catch (error) {
      cleanupErrors.push({ label: 'network', dir: null, error });
    }
    cleanupErrors.push(
      ...cleanupTargetsSafely([
        { label: 'copy', dir: copyRoot },
        { label: 'snapshot', dir: snapshotRoot },
      ]),
    );
  }

  const copyCleanedUp = !existsSync(copyRoot);
  const snapshotCleanedUp = !existsSync(snapshotRoot);
  if (testKeyInfo.enabled) {
    testKeyInfo.cleaned_up = copyCleanedUp && (!testKeyInfo.pub_path || !existsSync(testKeyInfo.pub_path));
  }

  const realSnapshots = {
    film: {
      ...filmSnapshotDiff,
      host_savepoint_diff_count: hostSavepointDiffs.length,
      identical_excluding_host_savepoints:
        beforeSnapshots.film.exists === afterSnapshots.film.exists && remainingFilmDiffs.length === 0,
    },
    approvals: formatDirSnapshotDiff(beforeSnapshots.approvals, afterSnapshots.approvals),
    library: formatDirSnapshotDiff(beforeSnapshots.library, afterSnapshots.library),
    state: formatDirSnapshotDiff(beforeSnapshots.state, afterSnapshots.state),
  };

  const stepWriteDiffs = realWriteEntries.map((entry) => ({
    root: entry.root,
    kind: entry.kind || 'step_write',
    path: entry.path,
    op: entry.op || null,
    step_id: entry.step_id || null,
  }));
  const realDirDiffs = [
    ...remainingFilmDiffs,
    ...collectFlatDiffs(realSnapshots, { skipRoots: new Set(['film']) }),
    ...stepWriteDiffs,
  ];

  const failureReasons = [];
  for (const s of stepResults) {
    if (s.error || s.signal) {
      failureReasons.push(
        `步骤 ${s.id}（${s.name}）子进程异常结束（${s.error || `signal=${s.signal}`}）`,
      );
    } else if (s.exit_code !== s.expected_exit_code) {
      failureReasons.push(
        `步骤 ${s.id}（${s.name}）退出码为 ${s.exit_code}，与期望退出码 ${s.expected_exit_code} 不符`,
      );
    }
  }
  if (shimMalformedCount > 0) {
    failureReasons.push(`外部命令替身日志存在 ${shimMalformedCount} 条无法解析记录`);
  }
  if (writeGuardMalformedCount > 0) {
    failureReasons.push(`真实目录写保护日志存在 ${writeGuardMalformedCount} 条无法解析记录`);
  }
  if (writeGuardTampered) {
    failureReasons.push('真实目录写保护日志 real-writes.jsonl 被删除或篡改');
  }
  if (totalNetAttempts > 0) {
    failureReasons.push(`步骤尝试联网被拦截（network_calls=${totalNetAttempts}）`);
  }
  if (totalAgentSecretCalls > 0) {
    failureReasons.push(`步骤尝试调用 agent-secret 被拦截（agent_secret_calls=${totalAgentSecretCalls}）`);
  }
  if (stepWriteDiffs.length > 0) {
    const grouped = new Map();
    for (const item of stepWriteDiffs) {
      const key = `${item.step_id || 'unknown'}|${item.root}`;
      if (!grouped.has(key)) grouped.set(key, { stepId: item.step_id || 'unknown', root: item.root, paths: new Set() });
      grouped.get(key).paths.add(item.path);
    }
    for (const g of grouped.values()) {
      failureReasons.push(
        `步骤 ${g.stepId} 尝试写入真实目录 ${g.root}，已拦截并列出文件：${[...g.paths].sort().join('、')}`,
      );
    }
  }
  for (const ce of cleanupErrors) {
    failureReasons.push(
      `清理 ${ce.label}${ce.dir ? `（${ce.dir}）` : ''} 失败：${ce.error?.message || String(ce.error)}`,
    );
  }
  if (!snapshotCleanedUp) {
    failureReasons.push(`真实目录快照未能清理：${snapshotRoot}`);
  }
  if (!copyCleanedUp) {
    failureReasons.push(`复制品临时目录未能清理：${copyRoot}`);
  }
  if (testKeyInfo.enabled && !testKeyInfo.cleaned_up) {
    failureReasons.push('一次性测试钥未能清理');
  }
  for (const [rootName, entry] of Object.entries(realSnapshots)) {
    if (rootName === 'film') {
      if (!entry.identical_excluding_host_savepoints) {
        failureReasons.push(
          `快照目录 film 跑前跑后存在 ${remainingFilmDiffs.length} 处非保存点差异（已在 real_dir_diffs 逐条列出）`,
        );
      }
      continue;
    }
    if (!entry.identical) {
      const count = entry.diff.added.length + entry.diff.removed.length + entry.diff.changed.length;
      failureReasons.push(
        `快照目录 ${rootName} 跑前跑后存在 ${count} 处差异（已在 real_dir_diffs 逐条列出）`,
      );
    }
  }

  const passed = failureReasons.length === 0;
  const completedAt = new Date().toISOString();

  const committedTreeForRun =
    scriptsInfo.repo_root && /^[0-9a-f]{40}$/i.test(String(scriptsInfo.commit || ''))
      ? hashCommittedScriptsTree(scriptsInfo.repo_root, scriptsInfo.commit, scriptsInfo.path)
      : null;

  const snapshotRootsReport = {};
  for (const rootName of SNAPSHOT_ROOT_NAMES) {
    const info = snapshotBundle.rootInfos[rootName];
    const snap = beforeSnapshots[rootName];
    snapshotRootsReport[rootName] = {
      source_path: info.sourcePath,
      snapshot_path: info.snapshotPath,
      exists: snap.exists,
      file_count: snap.snapshot.file_count,
      manifest_sha256: snap.snapshot.manifest_sha256,
    };
  }

  const reportBody = {
    schema: REPLICA_REPORT_SCHEMA,
    run_id: runId,
    created_at: createdAt,
    completed_at: completedAt,
    passed,
    failure_reasons: failureReasons,
    runner_session_ids: runnerSessionIds.ids,
    film: {
      codename: film.codename,
      film_dir: realFilmDir,
      film_json_sha256: filmJsonSha,
      legacy_migrated: migration.legacy_migrated,
      orders_before_lines: ordersBeforeLines,
      orders_after_lines: ordersAfterLines,
      orders_added_lines: ordersAfterLines - ordersBeforeLines,
    },
    scripts: {
      path: scriptsInfo.path,
      commit: scriptsInfo.commit,
      tree_sha256: scriptsInfo.tree_sha256,
      committed_tree_sha256: committedTreeForRun?.ok ? committedTreeForRun.tree_sha256 : null,
      matches_commit: committedTreeForRun?.ok ? scriptsInfo.tree_sha256 === committedTreeForRun.tree_sha256 : false,
      file_count: scriptsInfo.file_count,
    },
    plan: {
      name: parsedPlan.name,
      path: parsedPlan.path,
      sha256: parsedPlan.sha256,
      step_count: parsedPlan.steps.length,
    },
    snapshot: {
      path: snapshotRoot,
      method: snapshotBundle.method,
      outside_forbidden_roots: snapshotBundle.outsideForbiddenRoots,
      cleaned_up: snapshotCleanedUp,
      manifest_sha256: snapshotBeforeManifestSha,
      after_manifest_sha256: snapshotAfterManifestSha,
      cloned_files: snapshotBundle.clonedFiles,
      copied_files: snapshotBundle.copiedFiles,
      roots: snapshotRootsReport,
    },
    copy: {
      path: copyRoot,
      source: 'snapshot',
      outside_forbidden_roots: outsideForbiddenRoots,
      forbidden_roots_checked: forbiddenRoots,
      cleaned_up: copyCleanedUp,
    },
    test_key: testKeyInfo,
    isolation: {
      network_calls: totalNetAttempts,
      blocked_network_attempts: totalNetAttempts,
      gh_calls: totalGhCalls,
      gh_invocations: shimCalls.filter((e) => e.tool === 'gh').map((e) => ({ argv: e.argv, at: e.at })),
      agent_secret_calls: totalAgentSecretCalls,
      real_dir_write_attempts: stepWriteDiffs.length,
      write_guard_malformed: writeGuardMalformedCount,
      os_sandbox: osSandboxMode,
    },
    real_snapshots: realSnapshots,
    host_savepoint_diffs: hostSavepointDiffs,
    real_dir_diffs: realDirDiffs,
    steps: stepResults,
  };

  const report = {
    ...reportBody,
    content_sha256: sha256Json(reportBody),
  };

  const serialized = serializeReplicaReport(report);
  const reportSha = sha256Buffer(Buffer.from(serialized, 'utf8'));
  const sidecarLine = `${reportSha}  ${basename(targetReportPath)}\n`;

  writeAtomic(targetReportPath, serialized);
  writeAtomic(`${targetReportPath}.sha256`, sidecarLine);
  if (!reportPath) {
    writeAtomic(archivePath, serialized);
    writeAtomic(`${archivePath}.sha256`, `${reportSha}  ${basename(archivePath)}\n`);
  }

  return {
    ok: passed,
    exitCode: passed ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED,
    report_path: targetReportPath,
    report_sha256: reportSha,
    archive_path: reportPath ? null : archivePath,
    report,
  };
}

function validateHostSavepointDiffs(report, filmSnapshot) {
  const issues = [];
  const hasField = Object.prototype.hasOwnProperty.call(report, 'host_savepoint_diffs');
  const savepointDiffs = report.host_savepoint_diffs;
  const runnerLower = new Set(
    Array.isArray(report.runner_session_ids)
      ? report.runner_session_ids
          .filter((id) => typeof id === 'string' && id.trim())
          .map((id) => id.trim().toLowerCase())
      : [],
  );

  if (filmSnapshot?.identical === true) {
    if (hasField && (!Array.isArray(savepointDiffs) || savepointDiffs.length > 0)) {
      issues.push('报告显示真实目录 film 无差异，但 host_savepoint_diffs 非空或格式无效');
    }
    return issues;
  }

  if (filmSnapshot?.exists_before !== true || filmSnapshot?.exists_after !== true) {
    issues.push('报告显示真实目录 film 在跑前跑后存在差异');
    return issues;
  }
  if (filmSnapshot?.identical_excluding_host_savepoints !== true) {
    issues.push('报告显示真实目录 film 在跑前跑后存在非保存点差异');
    return issues;
  }
  if (!Array.isArray(savepointDiffs) || savepointDiffs.length === 0) {
    issues.push('报告显示真实目录 film 存在差异，但缺少有效的 host_savepoint_diffs 记录');
    return issues;
  }
  if (runnerLower.size === 0) {
    issues.push('报告包含 host_savepoint_diffs 豁免项，但缺少有效的运行会话号（runner_session_ids），无法确认保存点非本会话写入');
    return issues;
  }
  if (filmSnapshot.host_savepoint_diff_count !== savepointDiffs.length) {
    issues.push('报告中 film.host_savepoint_diff_count 与 host_savepoint_diffs 条数不一致');
  }

  const rawDiff = filmSnapshot.diff;
  if (
    !rawDiff ||
    typeof rawDiff !== 'object' ||
    !Array.isArray(rawDiff.added) ||
    !Array.isArray(rawDiff.removed) ||
    !Array.isArray(rawDiff.changed)
  ) {
    issues.push('报告缺少完整的 film.diff 明细');
    return issues;
  }
  if (rawDiff.removed.length > 0) {
    issues.push(`真实目录 film 存在删除文件（${rawDiff.removed.length} 项），不允许归入 host_savepoint_diffs`);
  }

  const expectedRawMap = new Map();
  for (const p of rawDiff.added) {
    if (typeof p !== 'string' || !p) {
      issues.push('报告 film.diff.added 包含无效路径');
      continue;
    }
    expectedRawMap.set(`added:${p}`, { kind: 'added', path: p, before: null, after: null });
  }
  for (const ch of rawDiff.changed) {
    if (!ch || typeof ch !== 'object' || typeof ch.path !== 'string' || !ch.path) {
      issues.push('报告 film.diff.changed 包含无效项');
      continue;
    }
    expectedRawMap.set(`changed:${ch.path}`, {
      kind: 'changed',
      path: ch.path,
      before: ch.before,
      after: ch.after,
    });
  }

  const seenKeys = new Set();
  const refTargetBySession = new Map();
  const deferredLogs = [];
  const deferredObjects = [];

  for (let i = 0; i < savepointDiffs.length; i += 1) {
    const entry = savepointDiffs[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push(`host_savepoint_diffs 第 ${i + 1} 项格式无效`);
      continue;
    }
    if (entry.root !== 'film') {
      issues.push(`host_savepoint_diffs 第 ${i + 1} 项 root 必须为 film`);
    }
    if (typeof entry.path !== 'string' || !entry.path) {
      issues.push(`host_savepoint_diffs 第 ${i + 1} 项缺少 path`);
      continue;
    }
    if (entry.kind !== 'added' && entry.kind !== 'changed') {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 的 kind 无效（仅允许 added/changed）`);
      continue;
    }
    const key = `${entry.kind}:${entry.path}`;
    if (seenKeys.has(key)) {
      issues.push(`host_savepoint_diffs 包含重复条目：${key}`);
      continue;
    }
    seenKeys.add(key);

    const rawEntry = expectedRawMap.get(key);
    if (!rawEntry) {
      issues.push(`host_savepoint_diffs 项 ${key} 在 film.diff 中不存在`);
    } else if (entry.kind === 'changed') {
      if (entry.before !== rawEntry.before || entry.after !== rawEntry.after) {
        issues.push(`host_savepoint_diffs 项 ${entry.path} 的前后摘要与 film.diff 不一致`);
      }
    }

    if (entry.kind === 'added') {
      if (entry.before !== null) {
        issues.push(`host_savepoint_diffs 新增项 ${entry.path} 的 before 必须为 null`);
      }
    } else if (!SHA256_RE.test(String(entry.before || ''))) {
      issues.push(`host_savepoint_diffs 更新项 ${entry.path} 缺少有效的 before SHA-256 摘要`);
    }
    if (!SHA256_RE.test(String(entry.after || ''))) {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 缺少有效的 after SHA-256 摘要`);
    }
    if (typeof entry.session_id !== 'string' || !SAVEPOINT_SESSION_ID_RE.test(entry.session_id)) {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 缺少有效的 session_id`);
    } else if (runnerLower.has(entry.session_id.toLowerCase())) {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 属于运行所在会话 ${entry.session_id}，不得豁免`);
    }
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 缺少判定依据 reason`);
    }
    if (!entry.basis || typeof entry.basis !== 'object' || Array.isArray(entry.basis)) {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 缺少结构化判定依据 basis`);
      continue;
    }

    if (entry.category === 'savepoint_ref') {
      const m = SAVEPOINT_REF_PATH_RE.exec(entry.path);
      if (!m || m[1] !== entry.session_id) {
        issues.push(`host_savepoint_diffs 引用项路径与 session_id 不匹配：${entry.path}`);
        continue;
      }
      const targetOid = String(entry.basis.target_oid || '').toLowerCase();
      if (
        entry.basis.ref_name !== `refs/cindy/savepoints/${entry.session_id}` ||
        !GIT_OID_RE.test(targetOid) ||
        entry.basis.object_type !== 'commit' ||
        entry.basis.matches_current_session !== false
      ) {
        issues.push(`host_savepoint_diffs 引用项 ${entry.path} 判定依据不完整或无效`);
        continue;
      }
      refTargetBySession.set(entry.session_id, targetOid);
    } else if (entry.category === 'savepoint_log') {
      const m = SAVEPOINT_LOG_PATH_RE.exec(entry.path);
      if (!m || m[1] !== entry.session_id) {
        issues.push(`host_savepoint_diffs 日志项路径与 session_id 不匹配：${entry.path}`);
        continue;
      }
      if (
        entry.basis.ref_name !== `refs/cindy/savepoints/${entry.session_id}` ||
        entry.basis.paired_ref_path !== `.git/refs/cindy/savepoints/${entry.session_id}` ||
        entry.basis.matches_current_session !== false
      ) {
        issues.push(`host_savepoint_diffs 日志项 ${entry.path} 判定依据不完整或无效`);
        continue;
      }
      deferredLogs.push(entry);
    } else if (entry.category === 'savepoint_object') {
      const m = LOOSE_OBJECT_PATH_RE.exec(entry.path);
      if (entry.kind !== 'added' || !m) {
        issues.push(`host_savepoint_diffs 对象项 ${entry.path} 必须为新增松散对象`);
        continue;
      }
      const expectedOid = `${m[1]}${m[2]}`;
      if (
        entry.basis.oid !== expectedOid ||
        !VALID_GIT_OBJECT_TYPES.has(entry.basis.object_type) ||
        entry.basis.reachable_from_baseline_refs !== false ||
        !Array.isArray(entry.basis.reachable_from_savepoints) ||
        entry.basis.reachable_from_savepoints.length === 0
      ) {
        issues.push(`host_savepoint_diffs 对象项 ${entry.path} 缺少有效可达性判定依据`);
        continue;
      }
      deferredObjects.push(entry);
    } else {
      issues.push(`host_savepoint_diffs 项 ${entry.path} 的 category 无效：${String(entry.category)}`);
    }
  }

  for (const logEntry of deferredLogs) {
    if (!refTargetBySession.has(logEntry.session_id)) {
      issues.push(`host_savepoint_diffs 日志项 ${logEntry.path} 缺少对应的已确认保存点引用`);
    }
  }

  for (const objEntry of deferredObjects) {
    const sources = objEntry.basis.reachable_from_savepoints;
    let matchedPrimary = false;
    for (const src of sources) {
      if (
        !src ||
        typeof src !== 'object' ||
        typeof src.session_id !== 'string' ||
        refTargetBySession.get(src.session_id) !== String(src.target_oid || '').toLowerCase() ||
        src.ref_name !== `refs/cindy/savepoints/${src.session_id}` ||
        runnerLower.has(src.session_id.toLowerCase())
      ) {
        issues.push(`host_savepoint_diffs 对象项 ${objEntry.path} 引用的保存点来源无效`);
        break;
      }
      if (src.session_id === objEntry.session_id) matchedPrimary = true;
    }
    if (!matchedPrimary) {
      issues.push(`host_savepoint_diffs 对象项 ${objEntry.path} 的 session_id 未出现在可达保存点列表中`);
    }
  }

  for (const key of expectedRawMap.keys()) {
    if (!seenKeys.has(key)) {
      issues.push(`真实目录 film 差异 ${key} 未归入 host_savepoint_diffs`);
    }
  }

  return issues;
}

function validateReplicaReportStructure(report) {
  const issues = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return ['复制品自测报告格式无效'];
  }
  if (report.schema !== REPLICA_REPORT_SCHEMA) {
    issues.push(`报告 schema 不符（期望 ${REPLICA_REPORT_SCHEMA}，实际 ${String(report.schema)}）`);
  }
  if (report.passed !== true) {
    const detail = Array.isArray(report.failure_reasons) && report.failure_reasons.length > 0
      ? `：${report.failure_reasons.join('；')}`
      : '';
    issues.push(`复制品自测报告未通过${detail}`);
  }
  if (!Array.isArray(report.steps) || report.steps.length === 0) {
    issues.push('复制品自测报告缺少步骤记录');
  } else {
    for (let i = 0; i < report.steps.length; i += 1) {
      const step = report.steps[i];
      if (!step || typeof step !== 'object') {
        issues.push(`第 ${i + 1} 步记录格式无效`);
        continue;
      }
      if (!Array.isArray(step.argv) || step.argv.length === 0) {
        issues.push(`步骤 ${step.id || i + 1} 缺少 argv 记录`);
      }
      if (step.passed !== true || step.exit_code !== step.expected_exit_code) {
        issues.push(
          `步骤 ${step.id || i + 1} 未通过（exit_code=${step.exit_code}, expected=${step.expected_exit_code}）`,
        );
      }
      if (!SHA256_RE.test(String(step.stdout_sha256 || '')) || !SHA256_RE.test(String(step.stderr_sha256 || ''))) {
        issues.push(`步骤 ${step.id || i + 1} 缺少有效的 stdout/stderr 指纹`);
      }
      if (Array.isArray(step.real_dir_writes) && step.real_dir_writes.length > 0) {
        issues.push(
          `步骤 ${step.id || i + 1} 存在越界写真实目录记录（${step.real_dir_writes.length} 项）`,
        );
      }
    }
  }
  const snapshotMeta = report.snapshot;
  if (!snapshotMeta || typeof snapshotMeta !== 'object' || Array.isArray(snapshotMeta)) {
    issues.push('报告缺少快照记录（snapshot）');
  } else {
    if (snapshotMeta.outside_forbidden_roots !== true) {
      issues.push('真实目录快照未隔离在禁止根目录之外');
    }
    if (snapshotMeta.cleaned_up !== true) {
      issues.push('报告记录真实目录快照未清理');
    } else if (typeof snapshotMeta.path === 'string' && snapshotMeta.path && existsSync(snapshotMeta.path)) {
      issues.push(`真实目录快照仍残留在磁盘：${snapshotMeta.path}`);
    }
    if (!SHA256_RE.test(String(snapshotMeta.manifest_sha256 || ''))) {
      issues.push('报告缺少有效的快照清单 SHA-256（snapshot.manifest_sha256）');
    }
    if (!SHA256_RE.test(String(snapshotMeta.after_manifest_sha256 || ''))) {
      issues.push('报告缺少有效的跑后快照清单 SHA-256（snapshot.after_manifest_sha256）');
    }
  }
  if (report.copy?.outside_forbidden_roots !== true) {
    issues.push('复制品未隔离在禁止根目录之外');
  }
  if (report.copy?.cleaned_up !== true) {
    issues.push('报告记录复制品未清理');
  } else if (typeof report.copy?.path === 'string' && report.copy.path && existsSync(report.copy.path)) {
    issues.push(`复制品临时目录仍残留在磁盘：${report.copy.path}`);
  }
  if (report.test_key?.enabled) {
    if (report.test_key.cleaned_up !== true) {
      issues.push('报告记录一次性测试钥未清理');
    } else if (typeof report.test_key.pub_path === 'string' && existsSync(report.test_key.pub_path)) {
      issues.push(`一次性测试公钥仍残留在磁盘：${report.test_key.pub_path}`);
    }
  }
  if (report.isolation?.network_calls !== 0 || report.isolation?.blocked_network_attempts !== 0) {
    issues.push(`报告记录了非零网络调用（network_calls=${String(report.isolation?.network_calls)}）`);
  }
  if (report.isolation?.agent_secret_calls !== 0) {
    issues.push(`报告记录了非零 agent-secret 调用（agent_secret_calls=${String(report.isolation?.agent_secret_calls)}）`);
  }
  if (
    Object.prototype.hasOwnProperty.call(report.isolation || {}, 'real_dir_write_attempts') &&
    report.isolation.real_dir_write_attempts !== 0
  ) {
    issues.push(
      `报告记录了步骤越界写真实目录行为（real_dir_write_attempts=${String(report.isolation.real_dir_write_attempts)}）`,
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(report.isolation || {}, 'write_guard_malformed') &&
    report.isolation.write_guard_malformed !== 0
  ) {
    issues.push(
      `报告记录了写保护日志异常（write_guard_malformed=${String(report.isolation.write_guard_malformed)}）`,
    );
  }
  const snapshots = report.real_snapshots;
  if (!snapshots || typeof snapshots !== 'object') {
    issues.push('报告缺少快照前后比对记录');
  } else {
    issues.push(...validateHostSavepointDiffs(report, snapshots.film));
    for (const rootName of ['approvals', 'library', 'state']) {
      if (snapshots[rootName]?.identical !== true) {
        issues.push(`报告显示快照目录 ${rootName} 在跑前跑后存在差异`);
      }
    }
    if (snapshotMeta && typeof snapshotMeta === 'object' && !Array.isArray(snapshotMeta)) {
      const rootsObj = snapshotMeta.roots;
      if (!rootsObj || typeof rootsObj !== 'object' || Array.isArray(rootsObj)) {
        issues.push('报告缺少 snapshot.roots 逐目录快照清单');
      } else {
        const beforeCheck = {};
        const afterCheck = {};
        let rootsValid = true;
        for (const rootName of SNAPSHOT_ROOT_NAMES) {
          const rootMeta = rootsObj[rootName];
          const snapEntry = snapshots[rootName];
          if (!rootMeta || typeof rootMeta !== 'object' || !snapEntry || typeof snapEntry !== 'object') {
            issues.push(`报告缺少快照目录 ${rootName} 的清单记录`);
            rootsValid = false;
            continue;
          }
          if (!SHA256_RE.test(String(rootMeta.manifest_sha256 || ''))) {
            issues.push(`快照目录 ${rootName} 缺少有效的 manifest_sha256`);
            rootsValid = false;
            continue;
          }
          if (
            rootMeta.manifest_sha256 !== snapEntry.before_manifest_sha256 ||
            Boolean(rootMeta.exists) !== Boolean(snapEntry.exists_before) ||
            Number(rootMeta.file_count) !== Number(snapEntry.before_file_count)
          ) {
            issues.push(`快照目录 ${rootName} 清单记录与 real_snapshots.${rootName} 跑前信息不一致`);
            rootsValid = false;
            continue;
          }
          beforeCheck[rootName] = {
            exists: Boolean(snapEntry.exists_before),
            file_count: Number(snapEntry.before_file_count),
            manifest_sha256: String(snapEntry.before_manifest_sha256 || ''),
          };
          afterCheck[rootName] = {
            exists: Boolean(snapEntry.exists_after),
            file_count: Number(snapEntry.after_file_count),
            manifest_sha256: String(snapEntry.after_manifest_sha256 || ''),
          };
        }
        if (rootsValid) {
          const expectedBeforeSha = computeCombinedSnapshotManifestSha(beforeCheck);
          const expectedAfterSha = computeCombinedSnapshotManifestSha(afterCheck);
          if (snapshotMeta.manifest_sha256 !== expectedBeforeSha) {
            issues.push('snapshot.manifest_sha256 与各快照目录跑前清单摘要不一致');
          }
          if (snapshotMeta.after_manifest_sha256 !== expectedAfterSha) {
            issues.push('snapshot.after_manifest_sha256 与各快照目录跑后清单摘要不一致');
          }
          const savepointCount = Array.isArray(report.host_savepoint_diffs) ? report.host_savepoint_diffs.length : 0;
          if (savepointCount === 0 && snapshotMeta.manifest_sha256 !== snapshotMeta.after_manifest_sha256) {
            issues.push('无保存点差异时，跑前与跑后快照清单 SHA-256 必须一致');
          }
        }
      }
    }
  }
  if (!Array.isArray(report.real_dir_diffs) || report.real_dir_diffs.length > 0) {
    issues.push(`报告包含未清零的真实目录差异（${Array.isArray(report.real_dir_diffs) ? report.real_dir_diffs.length : 'invalid'} 项）`);
  }
  return issues;
}

export function verifyReplica({
  filmDir,
  reportPath,
  expectedSha256,
  env = process.env,
  repoRoot,
  scriptsDir = DEFAULT_SCRIPTS_DIR,
  scriptsCommit,
} = {}) {
  let realFilmDir = null;
  let film = null;
  if (filmDir && String(filmDir).trim()) {
    realFilmDir = resolve(expandHome(String(filmDir).trim(), env));
    film = readFilm(realFilmDir);
  }

  let targetReportPath = reportPath ? resolve(expandHome(reportPath, env)) : null;
  if (!targetReportPath && film) {
    targetReportPath = replicaStatePaths(realFilmDir, film.codename, env).latestReportPath;
  }
  if (!targetReportPath) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_TARGET',
      'replica verify 需要提供 --film <片子目录> 或 --report <报告路径>',
    );
  }

  const validatedRepoRoot = resolveValidatedRepoRoot(repoRoot, env);
  const scriptsInfo = resolveScriptsState({ repoRoot: validatedRepoRoot, scriptsDir, env, scriptsCommit });

  const failResult = (status, reasons, reportSha = null, report = null) => ({
    ok: false,
    exitCode: EXIT_CODES.CHECK_FAILED,
    status,
    reason: reasons.join('；'),
    reasons,
    report_path: targetReportPath,
    report_sha256: reportSha,
    film: report?.film || (film ? { codename: film.codename, film_dir: realFilmDir } : null),
    scripts: {
      commit: scriptsInfo.commit,
      tree_sha256: scriptsInfo.tree_sha256,
    },
  });

  const st = lstatSync(targetReportPath, { throwIfNoEntry: false });
  if (!st) {
    return failResult('missing_report', [`找不到复制品自测报告：${targetReportPath}`]);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return failResult('invalid_report', [`复制品自测报告不是普通文件：${targetReportPath}`]);
  }

  const rawBuf = readFileSync(targetReportPath);
  const reportSha = sha256Buffer(rawBuf);

  let report;
  try {
    report = JSON.parse(rawBuf.toString('utf8'));
    if (!report || typeof report !== 'object' || Array.isArray(report)) {
      throw new Error('报告顶层须为 JSON 对象');
    }
  } catch (error) {
    return failResult('invalid_report', [`复制品自测报告无法解析：${error.message}`], reportSha);
  }

  const reasons = [];

  // 1. 报告文件完整性校验（任何 1 字节篡改均检出）
  if (!SHA256_RE.test(String(report.content_sha256 || ''))) {
    reasons.push('报告缺少有效的 content_sha256 内容指纹');
  } else {
    const expectedContentSha = sha256Json(stripContentSha(report));
    if (report.content_sha256 !== expectedContentSha) {
      reasons.push(
        `报告内容指纹不符（记录 ${report.content_sha256}，实际 ${expectedContentSha}），文件可能已被改动`,
      );
    }
  }
  const canonicalBuf = Buffer.from(serializeReplicaReport(report), 'utf8');
  if (!rawBuf.equals(canonicalBuf)) {
    reasons.push('报告原始字节与规范序列化不一致，文件已被改动');
  }

  if (expectedSha256 && String(expectedSha256).trim()) {
    const wantSha = String(expectedSha256).trim().toLowerCase();
    if (!SHA256_RE.test(wantSha) || reportSha !== wantSha) {
      reasons.push(`报告文件 SHA-256（${reportSha}）与期望指纹（${wantSha}）不符`);
    }
  }

  const sidecarPath = `${targetReportPath}.sha256`;
  const sidecarSt = lstatSync(sidecarPath, { throwIfNoEntry: false });
  if (!sidecarSt) {
    reasons.push(`缺少报告校验文件：${sidecarPath}`);
  } else if (sidecarSt.isSymbolicLink() || !sidecarSt.isFile()) {
    reasons.push(`报告校验文件不是普通文件：${sidecarPath}`);
  } else {
    const sidecarToken = readFileSync(sidecarPath, 'utf8').trim().split(/\s+/)[0]?.toLowerCase() || '';
    if (!SHA256_RE.test(sidecarToken) || reportSha !== sidecarToken) {
      reasons.push(`报告文件 SHA-256（${reportSha}）与校验文件（${sidecarPath}）不符`);
    }
  }

  // 2. 报告结构与通过判据
  reasons.push(...validateReplicaReportStructure(report));

  // 3. 若显式传入 --film，核对片子代号一致
  if (film && report.film?.codename !== film.codename) {
    reasons.push(
      `报告片子代号（${report.film?.codename || '无'}）与当前片子（${film.codename}）不符`,
    );
  }

  // 4. 校验 skills/video-studio/scripts 提交与工作树指纹和当前一致，且工作树严格属于所报提交（含未跟踪文件）
  const reportCommit = report.scripts?.commit;
  if (!/^[0-9a-f]{40}$/i.test(String(scriptsInfo.commit || ''))) {
    reasons.push(`无法获取当前仓库 skills/video-studio/scripts 的有效提交哈希（当前：${String(scriptsInfo.commit)}）`);
  } else if (!/^[0-9a-f]{40}$/i.test(String(reportCommit || ''))) {
    reasons.push(`报告缺少有效的 skills/video-studio/scripts 40 位提交哈希（记录：${String(reportCommit)}）`);
  } else {
    const gitAdvanced = hasScriptsCommitsSince(scriptsInfo.repo_root, reportCommit, scriptsInfo.path);
    if (reportCommit !== scriptsInfo.commit || gitAdvanced === true) {
      reasons.push(
        `skills/video-studio/scripts 在报告提交（${reportCommit || '无'}）之后有改动（当前提交：${scriptsInfo.commit}）`,
      );
    } else if (report.scripts?.tree_sha256 !== scriptsInfo.tree_sha256) {
      reasons.push('skills/video-studio/scripts 工作树内容在复制品自测报告之后有改动');
    } else {
      const committedTree = hashCommittedScriptsTree(scriptsInfo.repo_root, reportCommit, scriptsInfo.path);
      if (!committedTree.ok) {
        reasons.push(`无法核对提交 ${reportCommit} 的 skills/video-studio/scripts 脚本树：${committedTree.reason}`);
      } else {
        if (report.scripts?.tree_sha256 !== committedTree.tree_sha256) {
          reasons.push(
            `报告记录的 skills/video-studio/scripts 指纹与提交 ${reportCommit} 不一致（存在未提交或未跟踪改动）`,
          );
        }
        if (scriptsInfo.tree_sha256 !== committedTree.tree_sha256) {
          reasons.push(
            `当前仓库 skills/video-studio/scripts 工作树与提交 ${scriptsInfo.commit} 不一致（存在未提交或未跟踪改动）`,
          );
        }
      }
    }
  }

  const ok = reasons.length === 0;
  return {
    ok,
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED,
    status: ok ? 'verified' : 'failed',
    reason: ok ? '复制品自测报告通过，报告指纹、快照清单与脚本提交均一致' : reasons.join('；'),
    reasons,
    report_path: targetReportPath,
    report_sha256: reportSha,
    snapshot_manifest_sha256: report.snapshot?.manifest_sha256 || null,
    host_savepoint_diff_count: Array.isArray(report.host_savepoint_diffs) ? report.host_savepoint_diffs.length : 0,
    film: report.film || null,
    scripts: {
      commit: scriptsInfo.commit,
      tree_sha256: scriptsInfo.tree_sha256,
    },
  };
}

export const replicaUsage = [
  'vs.mjs replica run --film <片子目录> --plan <步骤文件> [--test-key] [--session-id <会话号>] [--report <报告路径>] [--repo-root <仓库目录>] [--json]',
  'vs.mjs replica verify [--film <片子目录>] [--report <报告路径>] [--sha256 <期望指纹>] [--repo-root <仓库目录>] [--json]',
].join('\n');

export function runReplicaCli(argv, { json = false, env = process.env } = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${replicaUsage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help', 'test-key'] });
  const wantJson = Boolean(flags.json || json);
  if (flags.help) {
    process.stdout.write(`${replicaUsage}\n`);
    return EXIT_CODES.OK;
  }
  if (!['run', 'verify'].includes(sub)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNKNOWN_SUBCOMMAND',
      `replica 不支持子动作：${sub}（仅支持 run|verify）`,
    );
  }

  const repoRoot =
    typeof flags['repo-root'] === 'string' && flags['repo-root'].trim()
      ? flags['repo-root'].trim()
      : undefined;
  const reportPath =
    typeof flags.report === 'string' && flags.report.trim()
      ? flags.report.trim()
      : undefined;
  const sessionId =
    typeof flags['session-id'] === 'string' && flags['session-id'].trim()
      ? flags['session-id'].trim()
      : undefined;

  if (sub === 'run') {
    if (!flags.film || typeof flags.film !== 'string' || !flags.film.trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'replica run 需要提供 --film <片子目录>');
    }
    if (!flags.plan || typeof flags.plan !== 'string' || !flags.plan.trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_PLAN', 'replica run 需要提供 --plan <步骤文件>');
    }
    const res = runReplica(flags.film, {
      planPath: flags.plan,
      testKey: Boolean(flags['test-key']),
      sessionId,
      reportPath,
      repoRoot,
      env,
    });
    if (wantJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.ok) {
      process.stdout.write(
        `REPLICA_OK codename=${res.report.film.codename} steps=${res.report.steps.length} net=${res.report.isolation.network_calls} gh=${res.report.isolation.gh_calls} savepoints=${res.report.host_savepoint_diffs.length} report=${res.report_path} sha256=${res.report_sha256}\n`,
      );
    } else {
      process.stderr.write(
        `REPLICA_FAIL codename=${res.report.film.codename} reasons=${res.report.failure_reasons.join('；')} report=${res.report_path} sha256=${res.report_sha256}\n`,
      );
    }
    return res.exitCode;
  }

  const res = verifyReplica({
    filmDir: typeof flags.film === 'string' && flags.film.trim() ? flags.film.trim() : undefined,
    reportPath,
    expectedSha256: typeof flags.sha256 === 'string' && flags.sha256.trim() ? flags.sha256.trim() : undefined,
    repoRoot,
    env,
  });
  if (wantJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.ok) {
    process.stdout.write(
      `REPLICA_VERIFY_OK status=${res.status} reason=${res.reason} report=${res.report_path} sha256=${res.report_sha256}\n`,
    );
  } else {
    process.stderr.write(
      `REPLICA_VERIFY_FAIL status=${res.status} reason=${res.reason} report=${res.report_path}\n`,
    );
  }
  return res.exitCode;
}
