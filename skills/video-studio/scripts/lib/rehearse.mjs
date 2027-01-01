import { blockRehearsalNetwork } from './rehearse-offline.mjs';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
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
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listGateFilesInDir } from './approvals.mjs';
import { likenessSuiteForFilm, libPaths, readManifest, suiteConfig } from './exam.mjs';
import {
  LEGACY_MIGRATION_MARKER,
  findShot,
  readFilm,
  readJsonFile,
  readLegacyMigration,
  readShots,
  sha256Buffer,
  sha256File,
  sha256Json,
  writeJsonFile,
} from './film.mjs';
import { countPassthroughFrames, runFfmpegCommand } from './frames.mjs';
import { appendOrderRecord, readOrders } from './orders.mjs';
import {
  EXIT_CODES,
  SKILL_ROOT,
  VsError,
  expandHome,
  loadLocalValues,
  parseCliArgs,
  resolveHome,
  resolveStateDir,
  resolveVideoLibraryDir,
} from './paths.mjs';
import { createImage, filmKey, safeSegment, shotSuite, qcKeysDir, writePng } from './qc-vision.mjs';
import { appendRenderRecord, sceneSourceSha256 } from './render-record.mjs';

const LIB_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPTS_DIR = resolve(LIB_DIR, '..');
const DEFAULT_VS_BIN = join(DEFAULT_SCRIPTS_DIR, 'vs.mjs');
const SHA256_RE = /^[0-9a-f]{64}$/;

export const REHEARSE_STEPS = Object.freeze([
  { id: 'fake_generate', name: '假生成服务出图' },
  { id: 'import', name: '导入' },
  { id: 'endpoint_qc', name: '首尾帧验片' },
  { id: 'repair', name: '返修' },
  { id: 'likeness_exam', name: '像本人考试' },
  { id: 'segment_preview', name: '分段预览' },
  { id: 'assemble', name: '合成' },
]);

const REHEARSE_STEP_IDS = new Set(REHEARSE_STEPS.map((s) => s.id));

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

export function snapshotDirectory(dir) {
  const root = resolve(dir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILM_DIR_NOT_FOUND', `找不到片子目录：${dir}`);
  }
  const files = {};
  const walk = (cur) => {
    const entries = readdirSync(cur).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      const full = join(cur, name);
      const rel = relative(root, full).split('\\').join('/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        files[rel] = `symlink:${readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        files[rel] = sha256File(full);
      }
    }
  };
  walk(root);
  const keys = Object.keys(files);
  return {
    files,
    file_count: keys.length,
    manifest_sha256: sha256Json(files),
  };
}

export function diffDirectorySnapshots(before, after) {
  const bFiles = before?.files || {};
  const aFiles = after?.files || {};
  const changed = [];
  const added = [];
  const removed = [];
  let unchangedCount = 0;

  const keys = new Set([...Object.keys(bFiles), ...Object.keys(aFiles)]);
  for (const key of [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const hasBefore = Object.prototype.hasOwnProperty.call(bFiles, key);
    const hasAfter = Object.prototype.hasOwnProperty.call(aFiles, key);
    if (!hasBefore && hasAfter) {
      added.push(key);
    } else if (hasBefore && !hasAfter) {
      removed.push(key);
    } else if (bFiles[key] !== aFiles[key]) {
      changed.push({ path: key, before: bFiles[key], after: aFiles[key] });
    } else {
      unchangedCount += 1;
    }
  }
  return {
    identical: changed.length === 0 && added.length === 0 && removed.length === 0,
    changed,
    added,
    removed,
    unchanged_count: unchangedCount,
  };
}

function copyDirectorySafe(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  const entries = readdirSync(srcDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of entries) {
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      // 复制品里不留回指原片目录的符号链接；目标存在则按普通文件/目录复制。
      if (!existsSync(src)) continue;
      const targetSt = statSync(src);
      if (targetSt.isDirectory()) {
        copyDirectorySafe(src, dst);
      } else if (targetSt.isFile()) {
        copyFileSync(src, dst);
      }
    } else if (st.isDirectory()) {
      copyDirectorySafe(src, dst);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
    }
  }
}

export function detectLegacyMigration(filmDir, film = null) {
  const dir = resolve(filmDir);
  const loadedFilm = film || readFilm(dir);
  const markerPath = join(dir, LEGACY_MIGRATION_MARKER);
  if (existsSync(markerPath)) {
    try {
      const marker = readLegacyMigration(dir, { film: loadedFilm, required: false });
      if (marker) {
        return {
          legacy_migrated: true,
          migration_source: LEGACY_MIGRATION_MARKER,
          marker_sha256: marker.sha256,
        };
      }
    } catch {
      // 即使 film.json 事后被改动导致迁入标记摘要失配，仍按迁入旧片判定，交由 verify 报出 film.json 指纹不符。
      return {
        legacy_migrated: true,
        migration_source: LEGACY_MIGRATION_MARKER,
        marker_sha256: null,
      };
    }
  }
  if (
    loadedFilm?.legacy_migrate === true ||
    Boolean(loadedFilm?.legacy_migration) ||
    Boolean(loadedFilm?.migrated_from) ||
    Boolean(loadedFilm?.migration?.mode === 'legacy-migrate')
  ) {
    return {
      legacy_migrated: true,
      migration_source: 'film.json',
      marker_sha256: null,
    };
  }
  return {
    legacy_migrated: false,
    migration_source: null,
    marker_sha256: null,
  };
}

function hashScriptsTree(scriptsDir) {
  const root = resolve(scriptsDir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    throw new VsError(EXIT_CODES.ERROR, 'SCRIPTS_DIR_NOT_FOUND', `找不到脚本目录：${scriptsDir}`);
  }
  const files = {};
  const walk = (cur) => {
    const entries = readdirSync(cur).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      if (name === '__pycache__' || name === '.DS_Store') continue;
      const full = join(cur, name);
      const rel = relative(root, full).split('\\').join('/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files[rel] = sha256File(full);
    }
  };
  walk(root);
  return {
    file_count: Object.keys(files).length,
    tree_sha256: sha256Json(files),
  };
}

function runGit(repoRoot, args) {
  return spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function findGitRepoRoot(startDir) {
  const res = runGit(startDir, ['rev-parse', '--show-toplevel']);
  if (res.status === 0 && res.stdout.trim()) {
    return resolve(res.stdout.trim());
  }
  return null;
}

export function resolveScriptsState({
  repoRoot,
  scriptsDir = DEFAULT_SCRIPTS_DIR,
  env = process.env,
  scriptsCommit,
} = {}) {
  const explicitRepoScripts =
    repoRoot && existsSync(join(resolve(repoRoot), 'skills', 'video-studio', 'scripts'))
      ? join(resolve(repoRoot), 'skills', 'video-studio', 'scripts')
      : null;
  const resolvedScripts = canonicalOrResolve(explicitRepoScripts || scriptsDir);
  const { tree_sha256: treeSha, file_count: fileCount } = hashScriptsTree(resolvedScripts);

  let detectedRepo = repoRoot ? resolve(repoRoot) : findGitRepoRoot(resolvedScripts);
  if (!detectedRepo) {
    // 兼容通过复制沙盒启动的测试（scripts 被复制到非 git 临时目录，相邻技能软链指向原仓）
    const siblingLink = join(dirname(resolvedScripts), '..', 'film-roll');
    if (existsSync(siblingLink)) {
      detectedRepo = findGitRepoRoot(canonicalOrResolve(siblingLink));
    }
  }
  if (!detectedRepo) {
    detectedRepo = findGitRepoRoot(process.cwd());
  }

  let commit =
    (typeof scriptsCommit === 'string' && scriptsCommit.trim()) ||
    (typeof env?.VIDEO_STUDIO_REHEARSE_SCRIPTS_COMMIT === 'string' &&
      env.VIDEO_STUDIO_REHEARSE_SCRIPTS_COMMIT.trim()) ||
    null;

  const relScriptsPath = 'skills/video-studio/scripts';
  if (!commit && detectedRepo) {
    const logRes = runGit(detectedRepo, ['log', '-n', '1', '--format=%H', '--', relScriptsPath]);
    if (logRes.status === 0 && /^[0-9a-f]{40}$/i.test(logRes.stdout.trim())) {
      commit = logRes.stdout.trim().toLowerCase();
    } else {
      const headRes = runGit(detectedRepo, ['rev-parse', 'HEAD']);
      if (headRes.status === 0 && /^[0-9a-f]{40}$/i.test(headRes.stdout.trim())) {
        commit = headRes.stdout.trim().toLowerCase();
      }
    }
  }

  return {
    path: relScriptsPath,
    commit: commit || 'unknown',
    tree_sha256: treeSha,
    file_count: fileCount,
    repo_root: detectedRepo || null,
  };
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

export function collectForbiddenRoots(realFilmDir, env = process.env, configPath) {
  const roots = new Set();
  const add = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    roots.add(canonicalOrResolve(expandHome(raw.trim(), env)));
  };

  add(realFilmDir);
  const parent = dirname(resolve(realFilmDir));
  const sysTmp = canonicalOrResolve(tmpdir());
  if (canonicalOrResolve(parent) !== sysTmp) {
    add(parent);
  }

  const envRoots = String(env?.VIDEO_STUDIO_FILMS_ROOT || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const r of envRoots) add(r);

  const home = resolveHome(env);
  add(join(home, 'Movies'));
  add(join(home, 'Videos'));

  try {
    const localValues = loadLocalValues({ env, configPath, required: false });
    add(localValues?.paths?.video_films_root);
    add(localValues?.paths?.films_root);
    add(localValues?.paths?.video_projects);
  } catch {
    // 无本机配置时忽略
  }

  return [...roots].sort();
}

export function createIsolatedCopyRoot(forbiddenRoots, env = process.env) {
  const candidates = [];
  const pushCandidate = (dir) => {
    if (!dir) return;
    const resolved = resolve(dir);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  pushCandidate(tmpdir());
  if (process.platform !== 'win32') pushCandidate('/tmp');
  pushCandidate(join(resolveStateDir({ env }), '.rehearse-scratch'));

  for (const base of candidates) {
    if (forbiddenRoots.some((root) => isSameOrInside(base, root))) continue;
    mkdirSync(base, { recursive: true });
    const created = mkdtempSync(join(base, 'vs-rehearse-'));
    if (!forbiddenRoots.some((root) => isSameOrInside(created, root))) {
      return canonicalOrResolve(created);
    }
    rmSync(created, { recursive: true, force: true });
  }

  throw new VsError(
    EXIT_CODES.RULE_REJECTED,
    'COPY_ROOT_FORBIDDEN',
    '无法在片子根目录与默认根目录之外创建演练临时目录',
    { forbidden_roots: forbiddenRoots },
  );
}

export function rehearseStatePaths(filmDir, codename, env = process.env) {
  const stateDir = resolveStateDir({ env });
  const base = join(stateDir, 'rehearse');
  const slug = safeSlug(codename || basename(resolve(filmDir)));
  const filmStateDir = join(base, 'films', slug);
  return {
    base,
    filmStateDir,
    latestReportPath: join(filmStateDir, 'latest.json'),
    lastPassedPath: join(base, 'last-passed.json'),
  };
}

function buildOfflineEnv(copyRoot, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of SCRUB_ENV_KEYS) {
    delete env[key];
  }
  const libDir = join(copyRoot, 'lib');
  const stateDir = join(copyRoot, 'state');
  const approvalsDir = join(copyRoot, 'approvals');
  mkdirSync(libDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(approvalsDir, { recursive: true });

  const localValuesPath = join(copyRoot, 'local-values.json');
  writeJsonFile(localValuesPath, {
    paths: {
      video_library: libDir,
      video_approvals: approvalsDir,
    },
  });

  env.VIDEO_STUDIO_LIB_DIR = libDir;
  env.VIDEO_STUDIO_STATE_DIR = stateDir;
  env.VIDEO_STUDIO_APPROVALS_DIR = approvalsDir;
  env.VIDEO_STUDIO_REHEARSE_OFFLINE = '1';
  env.VIDEO_STUDIO_NETWORK_COUNTER = join(copyRoot, 'blocked-network');
  const preload = new URL('./rehearse-offline.mjs?preload', import.meta.url).href;
  env.NODE_OPTIONS = ((env.NODE_OPTIONS || '') + ' --import=' + preload).trim();
  env.AI_WORKSPACE_LOCAL_VALUES = localValuesPath;
  env.NO_PROXY = '*';
  delete env.VIDEO_STUDIO_FILMS_ROOT;
  delete env.VIDEO_STUDIO_LIBRARY_MIGRATION;
  delete env.VIDEO_STUDIO_REHEARSE_FAIL_STEP;

  return { env, libDir, stateDir, approvalsDir, localValuesPath };
}

function runVsSubprocess(vsBin, args, env, cwd) {
  const res = spawnSync(process.execPath, [vsBin, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  let parsed = null;
  const trimmed = String(res.stdout ?? '').trim();
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }
  return {
    status: res.status ?? EXIT_CODES.ERROR,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    json: parsed,
    command: `node skills/video-studio/scripts/vs.mjs ${args.join(' ')}`,
    error: res.error ? res.error.message : null,
  };
}

function fillRect(img, x, y, w, h, [r, g, b]) {
  for (let yy = Math.max(0, y); yy < Math.min(img.height, y + h); yy += 1) {
    for (let xx = Math.max(0, x); xx < Math.min(img.width, x + w); xx += 1) {
      const o = (yy * img.width + xx) * 3;
      img.data[o] = r;
      img.data[o + 1] = g;
      img.data[o + 2] = b;
    }
  }
}

function drawSyntheticScene(seed, width, height, variant = 0) {
  const img = createImage(width, height, 0);
  // 明显高对比结构图案，确保灰度 SSIM 对首尾帧区分度高且不会退化。
  const bg = variant === 0 ? [38, 62, 108] : [118, 72, 46];
  fillRect(img, 0, 0, width, height, bg);
  const blockW = Math.max(16, Math.floor(width / 8));
  const blockH = Math.max(16, Math.floor(height / 6));
  for (let row = 0; row < 6; row += 1) {
    for (let col = 0; col < 8; col += 1) {
      if ((row + col + variant) % 2 === 0) {
        const r = (50 + col * 24 + seed * 17 + variant * 60) % 220 + 20;
        const g = (60 + row * 28 + seed * 11) % 200 + 30;
        const b = (80 + (row + col) * 19 + variant * 40) % 200 + 30;
        fillRect(img, col * blockW + 4, row * blockH + 4, blockW - 8, blockH - 8, [r, g, b]);
      }
    }
  }
  const cx = variant === 0 ? Math.floor(width * 0.25) : Math.floor(width * 0.6);
  const cy = Math.floor(height * 0.3);
  fillRect(img, cx, cy, Math.floor(width * 0.22), Math.floor(height * 0.38), variant === 0 ? [235, 200, 145] : [155, 225, 195]);
  return img;
}

function drawSyntheticHand(fingers, { width = 240, height = 180, bg = [70, 110, 150] } = {}) {
  const img = createImage(width, height, 0);
  fillRect(img, 0, 0, width, height, bg);
  const palmX = Math.round(width * 0.3);
  const palmY = Math.round(height * 0.5);
  fillRect(img, palmX, palmY, Math.round(width * 0.4), Math.round(height * 0.3), [236, 196, 160]);
  const gap = Math.round((width * 0.4) / Math.max(fingers, 1));
  for (let i = 0; i < fingers; i += 1) {
    fillRect(
      img,
      palmX + i * gap + 2,
      palmY - Math.round(height * 0.25),
      Math.max(4, gap - 6),
      Math.round(height * 0.25),
      [228, 186, 150],
    );
  }
  return img;
}

function computeRehearseSize(film) {
  const resText = String(film?.resolution || '1920x1080');
  const m = resText.match(/^(\d+)\s*[xX]\s*(\d+)$/);
  let w = m ? Number(m[1]) : 1920;
  let h = m ? Number(m[2]) : 1080;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    w = 1920;
    h = 1080;
  }
  const scale = 320 / Math.max(w, h);
  const outW = Math.max(64, Math.round((w * scale) / 2) * 2);
  const outH = Math.max(64, Math.round((h * scale) / 2) * 2);
  return { width: outW, height: outH };
}

function generateEndpointVideo({ firstPng, lastPng, outPath, frameCount, fps, width, height, codec = 'libx264' }) {
  const count = Math.max(4, Math.round(frameCount));
  const dur = ((count + 1) / fps).toFixed(6);
  const denom = Math.max(1, count - 1);
  // 逐帧平滑从首帧过渡到尾帧：第 0 帧与首帧一致、末帧与尾帧一致，且无硬切或静帧。
  const args = [
    '-v', 'error',
    '-y',
    '-loop', '1', '-t', dur, '-framerate', String(fps), '-i', firstPng,
    '-loop', '1', '-t', dur, '-framerate', String(fps), '-i', lastPng,
    '-filter_complex',
    `[0:v]scale=${width}:${height},setsar=1,fps=${fps},format=rgb24[v0];` +
      `[1:v]scale=${width}:${height},setsar=1,fps=${fps},format=rgb24[v1];` +
      `[v0][v1]blend=all_expr='A*(1-min(1,N/${denom}))+B*min(1,N/${denom})',format=yuv420p[out]`,
    '-map', '[out]',
    '-frames:v', String(count),
    '-r', String(fps),
    '-c:v', codec,
    ...(codec === 'libx264' ? ['-preset', 'ultrafast', '-crf', '10', '-g', '1', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'] : ['-pix_fmt', 'yuv420p']),
    outPath,
  ];
  runFfmpegCommand('ffmpeg', args);
}

function generateAudioWav(outPath, durationSec) {
  const dur = Math.max(0.5, Number(durationSec) || 1).toFixed(6);
  runFfmpegCommand('ffmpeg', [
    '-v', 'error',
    '-y',
    '-f', 'lavfi',
    '-i', `sine=frequency=440:sample_rate=48000:duration=${dur}`,
    '-ac', '2',
    '-c:a', 'pcm_s16le',
    outPath,
  ]);
}

function createDefaultFakeGenerator({ failStep = null } = {}) {
  const state = { networkCalls: 0, invocations: [] };
  return {
    name: 'fake-local-generator',
    getNetworkCalls: () => state.networkCalls,
    generateShotAssets({ shotId, frameCount, fps, width, height, outDir, seed = 1, mismatchEndpoint = false }) {
      state.invocations.push({ action: 'generateShotAssets', shotId, frameCount, fps });
      if (failStep === 'fake_generate') {
        return {
          ok: false,
          exitCode: EXIT_CODES.CHECK_FAILED,
          error: '假生成服务模拟失败（fake_generate）',
          artifacts: [],
        };
      }
      mkdirSync(outDir, { recursive: true });
      const firstPath = join(outDir, `${shotId}-first.png`);
      const lastPath = join(outDir, `${shotId}-last.png`);
      const clipPath = join(outDir, `${shotId}-clip.mp4`);

      writePng(firstPath, drawSyntheticScene(seed, width, height, 0));
      writePng(lastPath, drawSyntheticScene(seed + 5, width, height, 1));

      let clipFirst = firstPath;
      let clipLast = lastPath;
      if (mismatchEndpoint) {
        // 故意用反差完全不同的底图出片，触发真实首尾帧 SSIM 验片不通过。
        const wrongPath = join(outDir, `${shotId}-wrong.png`);
        const wrongImg = createImage(width, height, 245);
        writePng(wrongPath, wrongImg);
        clipFirst = wrongPath;
        clipLast = wrongPath;
      }

      generateEndpointVideo({
        firstPng: clipFirst,
        lastPng: clipLast,
        outPath: clipPath,
        frameCount,
        fps,
        width,
        height,
      });

      const receiptPath = join(outDir, `${shotId}-receipt.json`);
      const artifacts = [
        { role: 'first_frame', path: basename(firstPath), absPath: firstPath, sha256: sha256File(firstPath) },
        { role: 'last_frame', path: basename(lastPath), absPath: lastPath, sha256: sha256File(lastPath) },
        { role: 'video_clip', path: basename(clipPath), absPath: clipPath, sha256: sha256File(clipPath) },
      ];
      writeJsonFile(receiptPath, {
        service: 'fake-local-generator',
        offline: true,
        network_calls: state.networkCalls,
        shot: shotId,
        frame_count: frameCount,
        fps,
        files: artifacts.map(({ role, path, sha256 }) => ({ role, path, sha256 })),
      });
      artifacts.push({ role: 'receipt', path: basename(receiptPath), absPath: receiptPath, sha256: sha256File(receiptPath) });
      return { ok: true, exitCode: 0, firstPath, lastPath, clipPath, receiptPath, artifacts };
    },
    generatePatchedKeyframe({ shotId, width, height, outPath, seed = 9 }) {
      state.invocations.push({ action: 'generatePatchedKeyframe', shotId });
      mkdirSync(dirname(outPath), { recursive: true });
      const img = drawSyntheticScene(seed, width, height, 0);
      fillRect(img, 12, 12, 36, 36, [240, 230, 120]);
      writePng(outPath, img);
      return { ok: true, path: outPath, sha256: sha256File(outPath) };
    },
  };
}

function findLatestBoardDir(filmDir) {
  const boardRoot = join(filmDir, 'board');
  if (!existsSync(boardRoot) || !lstatSync(boardRoot).isDirectory()) return null;
  const entries = readdirSync(boardRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const valid = entries
    .map((name) => {
      const dir = join(boardRoot, name);
      const ok =
        existsSync(join(dir, 'approved.json')) &&
        existsSync(join(dir, 'pick.json')) &&
        existsSync(join(dir, 'board', 'board.json'));
      const m = name.match(/^v(\d+)$/i);
      return ok ? { name, dir, version: m ? Number(m[1]) : 0 } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.version - a.version || (b.name < a.name ? -1 : b.name > a.name ? 1 : 0));

  return valid[0] || null;
}

// 没有分镜版本的新片也必须通过 film-board 自己的完整性检查。
// 仅在第六步生成临时分镜，模拟记录随复制品销毁，不作为正式分镜批准。
function buildSyntheticBoardInCopy(copyRoot, film, selectedShots, segment) {
  const { run } = createRequire(import.meta.url)('../../../film-board/scripts/lib/flow.mjs');
  const dir = join(copyRoot, 'v1');
  const record = '离线演练模拟记录，无正式审批效力';
  run('start', dir, ['演练分镜', '备选一', '备选二']);
  run('pick', dir, { choice: 1, record });
  const { width, height } = computeRehearseSize(film);
  // assemble 按分段表下标取段。前面的段仅用于定位，不生成订单或派生记录。
  // 每段都会占用 ffmpeg 的多个输入，避免异常段号导致无界展开。
  const position = Number(segment);
  if (!Number.isSafeInteger(position) || position < 1 || position > 256) {
    throw new VsError(2, 'INVALID_SEGMENT', '临时分镜支持第 1 至 256 段');
  }
  const prefix = [];
  const ids = new Set(selectedShots.map(shot => shot.id));
  for (let n = 1; n < position; n++) {
    let id = 'RehearsalPad' + n;
    while (ids.has(id)) id += 'X';
    const audio = join(copyRoot, 'pad.wav');
    if (n === 1) generateAudioWav(audio, 0.5);
    const images = [0, 1].map(variant => {
      const file = join(copyRoot, 'pad-' + n + '-' + variant + '.png');
      const img = createImage(64, 64, 0);
      fillRect(img, 0, 0, 64, 64, [n, variant * 160, 60]);
      writePng(file, img);
      return { file };
    });
    prefix.push({ id, scene: 'pad-' + n, action: '演练段号定位', lines: [],
      shortSceneReason: '仅用于保留原片段号', seconds: 0.5, images, audio });
  }
  const shots = selectedShots.map((shot, index) => {
    const seconds = Number(shot.duration_sec) || 2;
    const audio = join(dir, shot.id + '.wav');
    generateAudioWav(audio, seconds);
    const images = [0, 1].map(variant => {
      const file = join(dir, `${shot.id}-${variant}.png`);
      writePng(file, drawSyntheticScene(index + 1, width, height, variant));
      return { file };
    });
    return { id: shot.id, scene: `rehearsal-${segment}`, action: '合成首尾帧过渡', lines: [],
      shortSceneReason: '仅演练选定镜头', seconds, images, audio };
  });
  const preview = run('preview', dir, { shots: [...prefix, ...shots] });
  if (preview.segments.length !== position) throw new VsError(2, 'INVALID_SEGMENT', '合成分镜超出单段长度');
  run('approve', dir, { approved: true, version: 1, record });
  return dir;
}

function selectRehearsalSegment(copyFilmDir, copyRoot, film, shots, { segment: requestedSegment, board: requestedBoard } = {}) {
  const shotMap = new Map(shots.map((s) => [s.id, s]));
  let boardInfo = null;

  if (requestedBoard) {
    const resolvedBoard = resolve(requestedBoard);
    const version = basename(resolvedBoard);
    if (!/^v[1-9]\d*$/.test(version)) {
      throw new VsError(2, 'INVALID_BOARD', '分镜目录须为 v1、v2 等版本目录');
    }
    const copyBoardDir = join(copyRoot, 'external-board', version);
    copyDirectorySafe(resolvedBoard, copyBoardDir);
    boardInfo = {
      dir: copyBoardDir,
      source: version,
      approved: readJsonFile(join(copyBoardDir, 'approved.json'), '分镜 approved.json'),
      synthetic: false,
    };
  } else {
    const found = findLatestBoardDir(copyFilmDir);
    if (found) {
      boardInfo = {
        dir: found.dir,
        source: `board/${found.name}`,
        approved: readJsonFile(join(found.dir, 'approved.json'), '分镜 approved.json'),
        synthetic: false,
      };
    }
  }

  let selectedSegment = requestedSegment ? String(requestedSegment).trim() : null;
  let segmentShotIds = [];

  if (boardInfo && Array.isArray(boardInfo.approved?.segments?.data) && boardInfo.approved.segments.data.length > 0) {
    const groups = boardInfo.approved.segments.data;
    if (selectedSegment) {
      if (!/^[1-9]\d*$/.test(selectedSegment) || Number(selectedSegment) > groups.length) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'INVALID_SEGMENT',
          `段号无效：${selectedSegment}（有效范围 1..${groups.length}）`,
        );
      }
      segmentShotIds = groups[Number(selectedSegment) - 1].ids || [];
    } else {
      const idx = groups.findIndex(
        (g) => Array.isArray(g.ids) && g.ids.length > 0 && g.ids.every((id) => shotMap.has(id)),
      );
      if (idx === -1) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'NO_VALID_SEGMENT', '分镜分段表中找不到与 shots.json 匹配的段落');
      }
      selectedSegment = String(idx + 1);
      segmentShotIds = groups[idx].ids;
    }
  } else {
    // 没有分镜目录时，按 shots.json 的 segment 字段或前 2 个镜头分组。
    const bySeg = new Map();
    for (const s of shots) {
      const key = s.segment ? String(s.segment) : '1';
      if (!bySeg.has(key)) bySeg.set(key, []);
      bySeg.get(key).push(s.id);
    }
    if (selectedSegment) {
      if (!/^[1-9]\d*$/.test(selectedSegment)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SEGMENT', `段号无效：${selectedSegment}`);
      }
      segmentShotIds = bySeg.get(selectedSegment) || [];
      if (segmentShotIds.length === 0) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_SEGMENT', `找不到第 ${selectedSegment} 段的镜头`);
      }
    } else {
      const firstKey = [...bySeg.keys()][0] || '1';
      selectedSegment = firstKey;
      segmentShotIds = (bySeg.get(firstKey) || shots.map((s) => s.id)).slice(0, 2);
    }
    boardInfo = { source: 'synthetic-rehearse-board', synthetic: true };
  }

  const segmentShots = segmentShotIds.map((id) => findShot(shots, id));
  if (segmentShots.length === 0) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'EMPTY_SEGMENT', `第 ${selectedSegment} 段没有可用镜头`);
  }

  const videoShots = segmentShots.filter(s => String(s.mode || '').toUpperCase() !== 'C');
  const primaryShot = videoShots.find(s => !s.lines?.length) ?? videoShots[0] ??
    segmentShots.find(s => !s.lines?.length) ?? segmentShots[0];

  return {
    segment: selectedSegment,
    shots: segmentShots,
    shotIds: segmentShots.map((s) => s.id),
    primaryShot,
    hasModeC: segmentShots.some((s) => String(s.mode || '').toUpperCase() === 'C'),
    board: boardInfo,
  };
}

function seedHandsCanaryInSandboxLib(sandboxLibDir) {
  const manifest = readManifest(sandboxLibDir);
  if (manifest.suites?.hands?.items?.length > 0) return;

  const handsDir = join(sandboxLibDir, 'assets', 'exam', 'hands');
  mkdirSync(handsDir, { recursive: true });
  const items = [
    { id: 'rehearse-hands-01', name: 'four.png', img: drawSyntheticHand(4, { bg: [90, 60, 140] }), has_defect: true },
    { id: 'rehearse-hands-02', name: 'six.png', img: drawSyntheticHand(6, { bg: [40, 120, 80] }), has_defect: true },
    { id: 'rehearse-hands-03', name: 'five.png', img: drawSyntheticHand(5, { bg: [150, 90, 40] }), has_defect: false },
  ];
  manifest.suites.hands = {
    kind: 'vision',
    defect: 'hands_count',
    required_routes: ['video-qc', 'video-qc-b'],
    items: items.map((it) => {
      const abs = join(handsDir, it.name);
      writePng(abs, it.img);
      return {
        id: it.id,
        file: `assets/exam/hands/${it.name}`,
        sha256: sha256File(abs),
        answer: { has_defect: it.has_defect },
        source: { type: 'synthetic-rehearse' },
      };
    }),
  };
  writeJsonFile(libPaths(sandboxLibDir).manifest, manifest);
}

// 只给离线合成图提供出包所需的模拟资格。真实题库和第五步考试不继承这些成绩。
function seedQcPrerequisites(lib, shot, film) {
  const manifest = readManifest(lib);
  const suites = { motion: { kind: 'program', status: 'trusted' } };
  const names = new Set();
  if (film.canary_version === 1) names.add(shotSuite(shot, film, false));
  if (shot.hands_visible) names.add('hands');
  if (shot.face_closeup) names.add(likenessSuiteForFilm(film));
  for (const name of names) {
    if (!manifest.suites[name]) {
      const count = name.startsWith('likeness-') ? 10 : 1;
      const items = Array.from({ length: count }, (_, idx) => {
        const suffix = count === 1 ? '' : `-${idx + 1}`;
        const file = `assets/exam/rehearse/${name}${suffix}.png`;
        const image = join(lib, file);
        mkdirSync(dirname(image), { recursive: true });
        writePng(image, drawSyntheticScene(73 + idx * 5, 240, 180, 1));
        return { id: `rehearse-${name}${suffix}`, file, sha256: sha256File(image), answer: { has_defect: true } };
      });
      manifest.suites[name] = { ...suiteConfig(name), items };
    }
    const covered = manifest.suites[name].items.map(item => item.id);
    const grade = model => ({
      status: 'trusted', model_readback: model, recall: 1, false_positive: 0, covered_items: covered,
    });
    suites[name] = {
      kind: 'vision', status: 'trusted',
      by_route: { 'video-qc': grade('gemini-helium'), 'video-qc-b': grade('muse-ember-1.1') },
    };
  }
  writeJsonFile(libPaths(lib).manifest, manifest);
  writeJsonFile(libPaths(lib).trust, { schema: 1, suites });
  return Object.keys(suites);
}

function prepareSandboxBible(dir, film, library, sandbox) {
  const local = join(dir, 'bible.json');
  if (existsSync(local)) return 'film';
  const series = film.series?.trim();
  if (series) {
    if (/[\\/]/.test(series) || series === '.' || series === '..') {
      throw new VsError(2, 'INVALID_SERIES', '系列设定卡路径必须位于系列目录内');
    }
    if (!library) return 'missing';
    const rel = join('data', 'series', series, 'bible.json');
    const src = join(library, rel);
    if (!existsSync(src)) return 'missing';
    if (!isSameOrInside(src, library)) throw new VsError(2, 'INVALID_SERIES', '系列设定卡越出资料库');
    const dst = join(sandbox, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    return 'series';
  }
  // init 空模板没有独立设定卡，演练以片内角色设定建临时卡。
  writeJsonFile(local, { schema: 1, characters: film.characters ?? [] });
  return 'sandbox_seeded';
}

export function endpointRecordPassed(record) {
  return record.status === 0 && record.json?.ok === true && record.json.result === 'pass';
}

function registerSandboxCharacter(copyFilmDir, width, height) {
  const character = 'rehearsal-' + randomBytes(8).toString('hex');
  const file = `refs/${character}.png`;
  const refPath = join(copyFilmDir, file);
  mkdirSync(dirname(refPath), { recursive: true });
  writePng(refPath, drawSyntheticScene(19, width, height, 0));
  const film = readFilm(copyFilmDir);
  const actor = { id: character, name: '演练合成角色', refs: [{ file, sha256: sha256File(refPath) }] };
  film.characters = Array.isArray(film.characters)
    ? [...film.characters, actor]
    : { ...film.characters, [character]: actor };
  writeJsonFile(join(copyFilmDir, 'film.json'), film);
  return character;
}

export function prepareLikenessSuiteInSandbox({ sandboxLibDir, realLibDir, copyFilmDir, suite, width, height, simulatedCharacter }) {
  const sandboxManifest = readManifest(sandboxLibDir);

  if (realLibDir) {
    const manifest = readManifest(realLibDir);
    if (Array.isArray(manifest.suites)) throw new VsError(2, 'BAD_MANIFEST', '考卷清单格式错误');
    if (Object.hasOwn(manifest.suites, suite)) {
      const existing = manifest.suites[suite];
      if (!Array.isArray(existing?.items) || !existing.items.length) {
        throw new VsError(2, 'BAD_MANIFEST', '同系列考卷缺题');
      }
      for (const item of existing.items) {
        const file = item?.file;
        if (typeof file !== 'string' || !file || isAbsolute(file) ||
            !isSameOrInside(resolve(realLibDir, file), realLibDir) ||
            !isSameOrInside(resolve(sandboxLibDir, file), sandboxLibDir)) {
          throw new VsError(2, 'BAD_MANIFEST', '题目路径无效');
        }
        const dst = resolve(sandboxLibDir, file);
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(resolve(realLibDir, file), dst);
        if (sha256File(dst) !== String(item.sha256).toLowerCase()) {
          throw new VsError(2, 'EXAM_FILE_CHANGED', '题目文件与清单指纹不一致');
        }
      }
      sandboxManifest.suites[suite] = existing;
      writeJsonFile(libPaths(sandboxLibDir).manifest, sandboxManifest);
      return { source: 'library', itemCount: existing.items.length, suiteConfig: existing };
    }
  }

  const suiteDir = join(sandboxLibDir, 'assets', 'exam', suite);
  mkdirSync(suiteDir, { recursive: true });

  // 题图不可复用对照图或真实人物素材。
  const character = simulatedCharacter ?? registerSandboxCharacter(copyFilmDir, width, height);

  const defs = [
    ...Array.from({ length: 10 }, (_, idx) => ({
      id: `${suite}-${String(idx + 1).padStart(2, '0')}`,
      name: `drift-${idx + 1}.png`,
      has_defect: true,
      seed: 31 + idx * 7,
      variant: 1,
    })),
    { id: `${suite}-11`, name: 'match-1.png', has_defect: false, seed: 11, variant: 0 },
  ];

  const items = defs.map((d) => {
    const abs = join(suiteDir, d.name);
    writePng(abs, drawSyntheticScene(d.seed, width, height, d.variant));
    return {
      id: d.id,
      file: `assets/exam/${suite}/${d.name}`,
      sha256: sha256File(abs),
      answer: { has_defect: d.has_defect },
      source: { type: 'synthetic-rehearse', character },
    };
  });

  const suiteDef = {
    kind: 'vision',
    defect: 'character_drift',
    required_routes: ['video-qc', 'video-qc-b'],
    items,
  };
  sandboxManifest.suites[suite] = suiteDef;
  writeJsonFile(libPaths(sandboxLibDir).manifest, sandboxManifest);
  return { source: 'sandbox_seeded', itemCount: items.length, suiteConfig: suiteDef };
}

function buildVisionAnswerFromKey(key, { defectForReal = () => [] } = {}) {
  return {
    schema: 1,
    pack_id: key.pack_id,
    items: key.items.map((k) => {
      const defects =
        k.source === 'canary'
          ? [{ type: k.canary.defect, where: '放大图 1', note: '演练对照图识别' }]
          : defectForReal(k);
      return {
        id: k.id,
        code: k.code,
        hands: [],
        defects,
        pass: defects.length === 0,
      };
    }),
    answers: (key.question_ids || []).map((id) => ({
      id,
      pass: true,
      note: '演练核对通过',
    })),
  };
}

function buildExamAnswerSheet(key, defectType, { failMode = false } = {}) {
  return {
    schema: 1,
    pack_id: key.pack_id,
    items: key.items.map((k, idx) => {
      // failMode 故意漏报第一个正样本，触发真实 exam grade 判 untrusted（recall < 1）。
      const said = failMode && k.has_defect === true && idx === key.items.findIndex((x) => x.has_defect === true)
        ? false
        : Boolean(k.has_defect);
      return {
        id: k.id,
        code: k.code,
        hands: [],
        defects: said ? [{ type: defectType, note: '演练识别走样' }] : [],
        pass: !said,
      };
    }),
  };
}

function ensureSegmentPreviewInputsInCopy({
  copyFilmDir,
  copyRoot,
  film,
  selection,
  fakeGen,
  primaryClipRel,
  size,
}) {
  const fps = Number(film.fps) || 24;
  const rows = readOrders(copyFilmDir);
  const clipByShot = new Map();

  for (let i = 0; i < selection.shots.length; i += 1) {
    const shot = selection.shots[i];
    const isModeC = String(shot.mode || '').toUpperCase() === 'C';
    const expectedFrames = Math.max(4, Math.round((Number(shot.duration_sec) || 2) * fps));

    if (isModeC) {
      const version = shot.version === undefined || shot.version === null ? 1 : Number(shot.version);
      const sceneDir = join(copyFilmDir, 'shots', shot.id, 'scene');
      if (!existsSync(sceneDir)) {
        mkdirSync(sceneDir, { recursive: true });
        writeFileSync(join(sceneDir, 'scene.js'), `// rehearse synthetic scene for ${shot.id}\n`, 'utf8');
      }
      const renderRel = `shots/${shot.id}/v${version}/${shot.id}-rehearse-render.mov`;
      const renderAbs = join(copyFilmDir, renderRel);
      mkdirSync(dirname(renderAbs), { recursive: true });
      const firstPng = join(copyRoot, 'fake-gen', `${shot.id}-modec-first.png`);
      const lastPng = join(copyRoot, 'fake-gen', `${shot.id}-modec-last.png`);
      writePng(firstPng, drawSyntheticScene(100 + i, size.width, size.height, 0));
      writePng(lastPng, drawSyntheticScene(120 + i, size.width, size.height, 1));
      generateEndpointVideo({
        firstPng,
        lastPng,
        outPath: renderAbs,
        frameCount: expectedFrames,
        fps,
        width: size.width,
        height: size.height,
      });
      const actualFrames = countPassthroughFrames(renderAbs).frameCount;
      appendRenderRecord(copyFilmDir, {
        shot: shot.id,
        version,
        files: [renderRel],
        frameCount: actualFrames,
        sceneSha256: sceneSourceSha256(sceneDir).sha256,
        chromeVersion: '1',
        threeVersion: '1',
      });
      clipByShot.set(shot.id, { rel: renderRel, abs: renderAbs, frames: actualFrames });
      continue;
    }

    let clipRel = shot.id === selection.primaryShot.id ? primaryClipRel : null;
    if (!clipRel) {
      const extraDir = join(copyRoot, 'fake-gen', 'extra');
      const gen = fakeGen.generateShotAssets({
        shotId: shot.id,
        frameCount: expectedFrames,
        fps,
        width: size.width,
        height: size.height,
        outDir: extraDir,
        seed: 20 + i,
      });
      if (!gen.ok) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'FAKE_GEN_FAILED', gen.error || `假生成服务出片失败：${shot.id}`);
      }
      clipRel = `shots/${shot.id}/rehearse/clip.mp4`;
      const dstAbs = join(copyFilmDir, clipRel);
      mkdirSync(dirname(dstAbs), { recursive: true });
      copyFileSync(gen.clipPath, dstAbs);
    }

    const clipAbs = join(copyFilmDir, clipRel);
    const clipSha = sha256File(clipAbs);
    const actualFrames = countPassthroughFrames(clipAbs).frameCount;

    // 只在复制品中补齐本段草稿单与收片记录，不改动真实片子目录。
    const hasDraft = rows.some(
      (r) => r.type === 'order' && r.phase === 'draft' && r.shot === shot.id && r.segment === selection.segment,
    );
    if (!hasDraft) {
      const orderId = `REHEARSE-DRAFT-${selection.segment}-${shot.id}`;
      appendOrderRecord(copyFilmDir, {
        type: 'order',
        order_id: orderId,
        shot: shot.id,
        version: Number(shot.version) || 1,
        phase: 'draft',
        segment: selection.segment,
        step: 'video',
        service: 'fake-rehearse',
        credits: 0,
        maker_model: 'fake-rehearse-maker',
        created_at: new Date().toISOString(),
      });
      appendOrderRecord(copyFilmDir, {
        type: 'collect',
        source: 'collect',
        order_id: orderId,
        shot: shot.id,
        version: Number(shot.version) || 1,
        step: 'video',
        credits: 0,
        files: [{ path: clipRel, sha256: clipSha }],
        collected_at: new Date().toISOString(),
      });
    }
    clipByShot.set(shot.id, { rel: clipRel, abs: clipAbs, frames: actualFrames });
  }

  return clipByShot;
}

export function runRehearsal(
  filmDir,
  {
    segment,
    board,
    env = process.env,
    configPath,
    vsBin = DEFAULT_VS_BIN,
    scriptsDir = DEFAULT_SCRIPTS_DIR,
    repoRoot,
    scriptsCommit,
    reportPath,
    fakeGenerator,
    failStep,
  } = {},
) {
  const realFilmDir = resolve(expandHome(filmDir, env));
  const beforeSnapshot = snapshotDirectory(realFilmDir);
  const film = readFilm(realFilmDir);
  const filmJsonPath = join(realFilmDir, 'film.json');
  const filmJsonSha = sha256File(filmJsonPath);
  const migration = detectLegacyMigration(realFilmDir, film);
  const scriptsInfo = resolveScriptsState({ repoRoot, scriptsDir, env, scriptsCommit });

  const requestedFailStep =
    failStep ||
    (typeof env?.VIDEO_STUDIO_REHEARSE_FAIL_STEP === 'string' && env.VIDEO_STUDIO_REHEARSE_FAIL_STEP.trim()) ||
    null;
  if (requestedFailStep && !REHEARSE_STEP_IDS.has(requestedFailStep)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'INVALID_FAIL_STEP',
      `未知演练故障步：${requestedFailStep}（可用：${[...REHEARSE_STEP_IDS].join(', ')}）`,
    );
  }

  const statePaths = rehearseStatePaths(realFilmDir, film.codename, env);
  const targetReportPath = reportPath ? resolve(expandHome(reportPath, env)) : statePaths.latestReportPath;
  const realLibDir = resolveVideoLibraryDir({ env, configPath, optional: true });
  const paths = loadLocalValues({ env, configPath })?.paths;
  const protectedRoots = [realFilmDir, realLibDir, env.VIDEO_STUDIO_LIB_DIR, paths?.video_library,
    paths?.video_approvals, env.VIDEO_STUDIO_APPROVALS_DIR].filter(Boolean).map(p => expandHome(p, env));
  const runId = randomBytes(8).toString('hex');
  const archivePath = join(statePaths.filmStateDir, `run-${runId}.json`);
  const outputs = [targetReportPath, statePaths.lastPassedPath];
  if (!reportPath) outputs.push(archivePath);
  function checkOutput(path) {
    // 逐级检查，不能让尚未创建目标的软链穿过边界。
    for (let part = path; ; part = dirname(part)) {
      const st = lstatSync(part, { throwIfNoEntry: false });
      if (st) {
        if (!st.isSymbolicLink() || existsSync(part)) break;
        throw new VsError(2, 'UNSAFE_REPORT', '报告路径含失效链接');
      }
      if (part === dirname(part)) break;
    }
    const parent = dirname(path);
    if (protectedRoots.some(root => isSameOrInside(path, root) ||
        isSameOrInside(parent, root)) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new VsError(2, 'UNSAFE_REPORT', '报告不可写入原片、资料库、批准目录或链接');
    }
  }
  outputs.forEach(checkOutput);
  if (canonicalOrResolve(targetReportPath) === canonicalOrResolve(statePaths.lastPassedPath)) {
    throw new VsError(2, 'UNSAFE_REPORT', '报告与索引不能共用路径');
  }
  function saveReport(path, data) {
    checkOutput(path);
    mkdirSync(dirname(path), { recursive: true });
    const temp = join(dirname(path), '.report-' + randomBytes(12).toString('hex'));
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  const forbiddenRoots = [...collectForbiddenRoots(realFilmDir, env, configPath), ...protectedRoots];
  const copyRoot = createIsolatedCopyRoot(forbiddenRoots, env);
  const outsideFilmsRoot = !forbiddenRoots.some((root) => isSameOrInside(copyRoot, root));
  if (!outsideFilmsRoot) {
    rmSync(copyRoot, { recursive: true, force: true });
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'COPY_ROOT_FORBIDDEN', '演练复制品路径落入禁止根目录内');
  }

  const createdAt = new Date().toISOString();
  const steps = [];
  let failedStep = null;
  let failureReason = null;
  let selectionSummary = null;
  const counter = join(copyRoot, 'blocked-network');
  const attempts = () => existsSync(counter) ? statSync(counter).size : 0;
  let blocked = 0;
  const restoreNetwork = blockRehearsalNetwork(counter);
  const fakeGen = fakeGenerator || createDefaultFakeGenerator({ failStep: requestedFailStep });
  try {
    const copyFilmDir = join(copyRoot, 'film');
    copyDirectorySafe(realFilmDir, copyFilmDir);
    // 复制品离线演练不持有签名私钥且会改动复制品 shots.json 绑定假首尾帧，移除复制品里的旧片策略豁免文件以走完整默认验片门禁。
    rmSync(join(copyFilmDir, 'qc', 'policy.json'), { force: true });
    // 模拟签开拍前状态，旧签名只属于原片，不能授权修改后的复制品。
    const openings = listGateFilesInDir(join(copyFilmDir, 'approvals'), 'g0', { includeLoose: true });
    for (const file of openings) rmSync(file.path);

    const { env: offlineEnv, libDir: sandboxLibDir } = buildOfflineEnv(copyRoot, env);
    seedHandsCanaryInSandboxLib(sandboxLibDir);

    const copyFilm = readFilm(copyFilmDir);
    const bibleSource = prepareSandboxBible(copyFilmDir, copyFilm, realLibDir, sandboxLibDir);
    const copyShots = readShots(copyFilmDir);
    for (const shot of copyShots) {
      if (safeSegment(shot?.id, '镜头号') !== shot.id) throw new VsError(2, 'INVALID_ID', '镜头号格式错误');
    }
    const selection = selectRehearsalSegment(copyFilmDir, copyRoot, copyFilm, copyShots, {
      segment,
      board,
    });
    selectionSummary = {
      segment: selection.segment,
      shots: selection.shotIds,
      primary_shot: selection.primaryShot.id,
      excluded_g0_count: openings.length,
      board_source: selection.board.source,
      has_mode_c: selection.hasModeC,
    };

    const fps = Number(copyFilm.fps) || 24;
    const size = computeRehearseSize(copyFilm);
    const primaryShot = selection.primaryShot;
    const primaryFrames = Math.max(4, Math.round((Number(primaryShot.duration_sec) || 2) * fps));

    let simulatedCharacter;
    let genResult = null;
    let firstRel = null;
    let lastRel = null;
    let clipRel = null;
    let clipByShot = null;

    const executeStep = (stepIndex, def, fn) => {
      if (failedStep) return false;
      const started = Date.now();
      try {
        const res = fn();
        const durationMs = Date.now() - started;
        if (attempts() || fakeGen.getNetworkCalls?.() > 0) {
          steps.push({
            index: stepIndex,
            id: def.id,
            name: def.name,
            status: 'fail',
            command: res.command || def.id,
            exit_code: EXIT_CODES.RULE_REJECTED,
            duration_ms: durationMs,
            artifacts: res.artifacts || [],
            error: `演练检测到联网尝试（count=${attempts() + (fakeGen.getNetworkCalls?.() ?? 0)}）`,
            details: res.details || {},
          });
          failedStep = def.id;
          failureReason = `步骤 ${def.id} 发现联网尝试`;
          return false;
        }
        const ok = Boolean(res.ok) && res.exitCode === 0;
        steps.push({
          index: stepIndex,
          id: def.id,
          name: def.name,
          status: ok ? 'pass' : 'fail',
          command: res.command,
          exit_code: res.exitCode,
          duration_ms: durationMs,
          artifacts: res.artifacts || [],
          ...(ok ? {} : { error: res.error || `步骤 ${def.name} 失败（退出码 ${res.exitCode}）` }),
          details: res.details || {},
        });
        if (!ok) {
          failedStep = def.id;
          failureReason = res.error || `步骤 ${def.name} 失败（退出码 ${res.exitCode}）`;
        }
        return ok;
      } catch (error) {
        const durationMs = Date.now() - started;
        const exitCode = error instanceof VsError ? error.exitCode : EXIT_CODES.ERROR;
        const message = error instanceof Error ? error.message : String(error);
        steps.push({
          index: stepIndex,
          id: def.id,
          name: def.name,
          status: 'fail',
          command: def.id,
          exit_code: exitCode,
          duration_ms: durationMs,
          artifacts: [],
          error: message,
          details: {},
        });
        failedStep = def.id;
        failureReason = message;
        return false;
      }
    };

    // 第 1 步：假生成服务出图
    executeStep(1, REHEARSE_STEPS[0], () => {
      const fakeGenDir = join(copyRoot, 'fake-gen');
      const res = fakeGen.generateShotAssets({
        shotId: primaryShot.id,
        frameCount: primaryFrames,
        fps,
        width: size.width,
        height: size.height,
        outDir: fakeGenDir,
        seed: 1,
        mismatchEndpoint: requestedFailStep === 'endpoint_qc',
      });
      genResult = res;
      const command = `${fakeGen.name || 'fake-local-generator'} --shot ${primaryShot.id} --frames ${primaryFrames} --fps ${fps} --offline`;
      if (!res || !res.ok || res.exitCode !== 0) {
        return {
          ok: false,
          exitCode: res?.exitCode || EXIT_CODES.CHECK_FAILED,
          command,
          artifacts: [],
          error: res?.error || '假生成服务返回失败',
        };
      }
      return {
        ok: true,
        exitCode: 0,
        command,
        artifacts: (res.artifacts || []).map(({ role, path, sha256 }) => ({ role, path, sha256 })),
        details: {
          service: fakeGen.name || 'fake-local-generator',
          shot: primaryShot.id,
          frame_count: primaryFrames,
          fps,
        },
      };
    });

    // 第 2 步：导入
    executeStep(2, REHEARSE_STEPS[1], () => {
      const shotRehearseDir = join(copyFilmDir, 'shots', primaryShot.id, 'rehearse');
      mkdirSync(shotRehearseDir, { recursive: true });
      firstRel = `shots/${primaryShot.id}/rehearse/first.png`;
      lastRel = `shots/${primaryShot.id}/rehearse/last.png`;
      clipRel = `shots/${primaryShot.id}/rehearse/clip.mp4`;
      copyFileSync(genResult.firstPath, join(copyFilmDir, firstRel));
      copyFileSync(genResult.lastPath, join(copyFilmDir, lastRel));
      copyFileSync(genResult.clipPath, join(copyFilmDir, clipRel));

      const importTargets = [
        { role: 'import_first', rel: requestedFailStep === 'import' ? `shots/${primaryShot.id}/rehearse/missing-first.png` : firstRel, step: 'gen', note: 'rehearse-first' },
        { role: 'import_last', rel: lastRel, step: 'gen', note: 'rehearse-last' },
        { role: 'import_video', rel: clipRel, step: 'video', note: 'rehearse-video' },
      ];

      const commands = [];
      const artifacts = [];
      for (const item of importTargets) {
        const res = runVsSubprocess(
          vsBin,
          [
            'import',
            '--film', copyFilmDir,
            '--shot', primaryShot.id,
            '--file', item.rel,
            '--source', 'flow',
            '--step', item.step,
            '--note', item.note,
            '--json',
          ],
          offlineEnv,
          copyRoot,
        );
        commands.push(res.command);
        if (res.status !== 0 || !res.json?.ok) {
          return {
            ok: false,
            exitCode: res.status || EXIT_CODES.CHECK_FAILED,
            command: commands.join(' && '),
            artifacts,
            error: res.json?.message || res.stderr.trim() || `导入失败：${item.rel}`,
          };
        }
        artifacts.push({
          role: item.role,
          path: item.rel,
          sha256: res.json.record.files[0].sha256,
        });
      }
      const ordersPath = join(copyFilmDir, 'orders.jsonl');
      artifacts.push({ role: 'copy_orders_jsonl', path: 'orders.jsonl', sha256: sha256File(ordersPath) });
      return {
        ok: true,
        exitCode: 0,
        command: commands.join(' && '),
        artifacts,
        details: { shot: primaryShot.id, imported_count: importTargets.length },
      };
    });

    // 第 3 步：首尾帧验片
    executeStep(3, REHEARSE_STEPS[2], () => {
      // 在复制品的 shots.json 里绑定首尾帧参考，核验首尾两端的程序 SSIM 与验片包对照图。
      const shotsPath = join(copyFilmDir, 'shots.json');
      const shotsDoc = readJsonFile(shotsPath, '复制品 shots.json');
      const target = (Array.isArray(shotsDoc) ? shotsDoc : shotsDoc.shots).find((s) => s.id === primaryShot.id);
      // 合成视频不含对白。只对复制品执行画面验片，不替代成片视听复核。
      const dialogueExcluded = Boolean(target.lines?.length);
      if (dialogueExcluded) target.lines = [];
      // 无角色的合成特写也走对照图检查。已有目标时保留原绑定，缺图仍按正式规则失败。
      if (target.face_closeup && (target.characters == null || (Array.isArray(target.characters) && !target.characters.length))) {
        simulatedCharacter = registerSandboxCharacter(copyFilmDir, size.width, size.height);
        target.characters = [simulatedCharacter];
      }
      target.frames = 'first_last';
      target.targets = {
        ...(target.targets || {}),
        hero_image: firstRel,
        last_image: lastRel,
      };
      writeJsonFile(shotsPath, shotsDoc);

      // 离线夹具只模拟运动校准前提，沿用默认数值，不修改程序或验片结论。
      const sandboxPaths = libPaths(sandboxLibDir);
      const thresholds = readJsonFile(join(SKILL_ROOT, 'config', 'thresholds.default.json'), '默认阈值');
      for (const key of ['flash', 'spike', 'jump', 'cut', 'hold', 'event', 'av', 'endpoints', 'spec', 'ref_stats']) {
        if (thresholds[key]) thresholds[key].calibrated = true;
      }
      writeJsonFile(sandboxPaths.thresholds, thresholds);
      const prerequisites = seedQcPrerequisites(sandboxLibDir, target, copyFilm);
      const attempt = 901;
      const clipAbs = join(copyFilmDir, clipRel);
      const progRes = runVsSubprocess(
        vsBin,
        [
          'qc-program',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--video', clipAbs,
          '--attempt', String(attempt),
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      const commands = [progRes.command];
      if (progRes.status !== 0 || !progRes.json?.endpoints) {
        return {
          ok: false,
          exitCode: progRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: progRes.json?.message || progRes.stderr.trim() || '首尾帧程序检查失败',
        };
      }
      const { first, last } = progRes.json.endpoints;
      if (first?.status !== 'measured' || first?.within !== true || last?.status !== 'measured' || last?.within !== true) {
        return {
          ok: false,
          exitCode: EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: progRes.json.output_path && existsSync(progRes.json.output_path)
            ? [{ role: 'program_json', path: `qc/${primaryShot.id}/v${attempt}/program.json`, sha256: sha256File(progRes.json.output_path) }]
            : [],
          error: `首尾帧验片未通过（first=${first?.status}/within=${first?.within}/ssim=${first?.ssim}, last=${last?.status}/within=${last?.within}/ssim=${last?.ssim}）`,
          details: { first, last },
        };
      }

      const packRes = runVsSubprocess(
        vsBin,
        [
          'qc', 'pack',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--attempt', String(attempt),
          '--kind', 'video',
          '--video', clipAbs,
          '--stage', 'candidate',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      commands.push(packRes.command);
      if (packRes.status !== 0 || !packRes.json?.pack_dir) {
        return {
          ok: false,
          exitCode: packRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: packRes.json?.message || packRes.stderr.trim() || '首尾帧验片出包失败',
        };
      }

      const epFirstImg = join(packRes.json.pack_dir, 'reference-endpoint-first.png');
      const epLastImg = join(packRes.json.pack_dir, 'reference-endpoint-last.png');
      if (!existsSync(epFirstImg) || !existsSync(epLastImg)) {
        return {
          ok: false,
          exitCode: EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: '首尾帧验片包缺少 reference-endpoint-first.png 或 reference-endpoint-last.png',
        };
      }

      const fKey = filmKey(copyFilmDir);
      const keyFile = join(qcKeysDir(sandboxLibDir), fKey, primaryShot.id, `v${attempt}`, 'key.json');
      const keyDoc = readJsonFile(keyFile, '验片包答案');
      const visionPath = join(copyRoot, 'qc-endpoint-vision.json');
      writeJsonFile(visionPath, buildVisionAnswerFromKey(keyDoc));

      const recRes = runVsSubprocess(
        vsBin,
        [
          'qc', 'record',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--attempt', String(attempt),
          '--vision', visionPath,
          '--verifier-model', 'gemini-helium',
          '--route', 'video-qc',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      commands.push(recRes.command);
      if (!endpointRecordPassed(recRes)) {
        return {
          ok: false,
          exitCode: recRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          details: { qc_result: recRes.json?.result, pending: recRes.json?.report?.needs_human, uncalibrated: progRes.json?.uncalibrated_items },
          error: recRes.json?.message || recRes.json?.reason || recRes.stderr.trim() || '首尾帧验片未通过',
        };
      }

      const reportFile = recRes.json.report_path;
      return {
        ok: true,
        exitCode: 0,
        command: commands.join(' && '),
        artifacts: [
          { role: 'program_json', path: `qc/${primaryShot.id}/v${attempt}/program.json`, sha256: sha256File(progRes.json.output_path) },
          { role: 'endpoint_first_triptych', path: 'reference-endpoint-first.png', sha256: sha256File(epFirstImg) },
          { role: 'endpoint_last_triptych', path: 'reference-endpoint-last.png', sha256: sha256File(epLastImg) },
          { role: 'qc_report', path: `qc/${primaryShot.id}/v${attempt}/report.json`, sha256: sha256File(reportFile) },
        ],
        details: {
          shot: primaryShot.id,
          simulated_prerequisites: prerequisites,
          simulated_character: simulatedCharacter ?? null,
          dialogue_excluded: dialogueExcluded,
          first_ssim: first.ssim,
          last_ssim: last.ssim,
          qc_result: recRes.json.result,
        },
      };
    });

    // 第 4 步：返修
    executeStep(4, REHEARSE_STEPS[3], () => {
      const attempt = 902;
      const firstAbs = join(copyFilmDir, firstRel);
      const progRes = runVsSubprocess(
        vsBin,
        [
          'qc-program',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--endpoint', 'first',
          '--image', firstAbs,
          '--attempt', String(attempt),
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      const commands = [progRes.command];
      if (progRes.status !== 0) {
        return {
          ok: false,
          exitCode: progRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: progRes.json?.message || progRes.stderr.trim() || '返修前关键帧程序检查失败',
        };
      }

      const packRes = runVsSubprocess(
        vsBin,
        [
          'qc', 'pack',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--attempt', String(attempt),
          '--kind', 'keyframe',
          '--endpoint', 'first',
          '--image', firstAbs,
          '--stage', 'candidate',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      commands.push(packRes.command);
      if (packRes.status !== 0) {
        return {
          ok: false,
          exitCode: packRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: packRes.json?.message || packRes.stderr.trim() || '返修关键帧验片出包失败',
        };
      }

      const fKey = filmKey(copyFilmDir);
      const keyFile = join(qcKeysDir(sandboxLibDir), fKey, primaryShot.id, `v${attempt}`, 'key.json');
      const keyDoc = readJsonFile(keyFile, '关键帧验片包答案');
      const defectType = requestedFailStep === 'repair' ? '演练未知缺陷类型' : 'hands_count';
      const visionPath = join(copyRoot, 'qc-repair-vision.json');
      writeJsonFile(
        visionPath,
        buildVisionAnswerFromKey(keyDoc, {
          defectForReal: () => [{ type: defectType, where: '画面局部', note: '演练触发返修计划' }],
        }),
      );

      const recRes = runVsSubprocess(
        vsBin,
        [
          'qc', 'record',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--attempt', String(attempt),
          '--vision', visionPath,
          '--verifier-model', 'gemini-helium',
          '--route', 'video-qc',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      commands.push(recRes.command);
      if (recRes.status !== 0 || !recRes.json?.report_path) {
        return {
          ok: false,
          exitCode: recRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: recRes.json?.message || recRes.stderr.trim() || '返修关键帧缺陷报告记录失败',
        };
      }

      const repairRes = runVsSubprocess(
        vsBin,
        [
          'repair', 'plan',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--report', recRes.json.report_path,
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      commands.push(repairRes.command);
      if (repairRes.status !== 0 || !repairRes.json?.ok || !Array.isArray(repairRes.json.actions) || repairRes.json.actions.length === 0) {
        return {
          ok: false,
          exitCode: repairRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [{ role: 'fail_qc_report', path: `qc/${primaryShot.id}/v${attempt}/report.json`, sha256: sha256File(recRes.json.report_path) }],
          error: repairRes.json?.message || repairRes.stderr.trim() || '返修方案生成失败',
        };
      }

      const planOutPath = join(copyRoot, 'repair-plan.json');
      writeJsonFile(planOutPath, repairRes.json);

      const patchedRel = `shots/${primaryShot.id}/rehearse/first-repaired.png`;
      const patchedAbs = join(copyFilmDir, patchedRel);
      const patched = fakeGen.generatePatchedKeyframe({
        shotId: primaryShot.id,
        width: size.width,
        height: size.height,
        outPath: patchedAbs,
      });

      const importPatchedRes = runVsSubprocess(
        vsBin,
        [
          'import',
          '--film', copyFilmDir,
          '--shot', primaryShot.id,
          '--file', patchedRel,
          '--source', 'flow',
          '--step', 'polish',
          '--note', 'rehearse-repair',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      commands.push(importPatchedRes.command);
      if (importPatchedRes.status !== 0 || !importPatchedRes.json?.ok) {
        return {
          ok: false,
          exitCode: importPatchedRes.status || EXIT_CODES.CHECK_FAILED,
          command: commands.join(' && '),
          artifacts: [],
          error: importPatchedRes.json?.message || importPatchedRes.stderr.trim() || '返修产物导入失败',
        };
      }

      return {
        ok: true,
        exitCode: 0,
        command: commands.join(' && '),
        artifacts: [
          { role: 'fail_qc_report', path: `qc/${primaryShot.id}/v${attempt}/report.json`, sha256: sha256File(recRes.json.report_path) },
          { role: 'repair_plan', path: 'repair-plan.json', sha256: sha256File(planOutPath) },
          { role: 'repaired_keyframe', path: patchedRel, sha256: patched.sha256 },
        ],
        details: {
          defect_id: repairRes.json.primary_action?.defect_id,
          occurrence: repairRes.json.primary_action?.occurrence,
          fix: repairRes.json.primary_action?.fix,
        },
      };
    });

    // 第 5 步：像本人考试
    executeStep(5, REHEARSE_STEPS[4], () => {
      rmSync(libPaths(sandboxLibDir).trust);
      const suite = likenessSuiteForFilm(copyFilm);
      const prepared = prepareLikenessSuiteInSandbox({
        simulatedCharacter,
        sandboxLibDir,
        realLibDir,
        copyFilmDir,
        suite,
        width: size.width,
        height: size.height,
      });

      const isPaired = Boolean(prepared.suiteConfig?.pair_version);
      const splitsToRun = isPaired ? ['calibration', 'holdout'] : [null];
      const routesToGrade = [
        { route: 'video-qc', model: 'gemini-helium' },
        { route: 'video-qc-b', model: 'muse-ember-1.1' },
      ];
      const defectType = prepared.suiteConfig?.defect || 'character_drift';
      const commands = [];
      const artifacts = [];

      for (const { route, model } of routesToGrade) {
        for (const split of splitsToRun) {
          const packArgs = [
            'exam', 'pack',
            '--role', 'qc',
            '--suite', suite,
            '--film', copyFilmDir,
            ...(split ? ['--split', split] : []),
            '--json',
          ];
          const packRes = runVsSubprocess(vsBin, packArgs, offlineEnv, copyRoot);
          commands.push(packRes.command);
          if (packRes.status !== 0 || !packRes.json?.pack_id) {
            return {
              ok: false,
              exitCode: packRes.status || EXIT_CODES.CHECK_FAILED,
              command: commands.join(' && '),
              artifacts,
              error: packRes.json?.message || packRes.stderr.trim() || `像本人考卷出包失败（${suite}）`,
            };
          }
          const qPath = join(packRes.json.pack_dir, 'questions.json');
          if (existsSync(qPath) && artifacts.length === 0) {
            artifacts.push({ role: 'exam_questions', path: `${suite}/questions.json`, sha256: sha256File(qPath) });
          }

          const examKeyPath = join(libPaths(sandboxLibDir).examKeys, suite, `${packRes.json.pack_id}.json`);
          const examKey = readJsonFile(examKeyPath, '像本人考卷答案');
          const sheetPath = join(copyRoot, `exam-sheet-${route}${split ? `-${split}` : ''}.json`);
          writeJsonFile(
            sheetPath,
            buildExamAnswerSheet(examKey, defectType, { failMode: requestedFailStep === 'likeness_exam' }),
          );

          const gradeRes = runVsSubprocess(
            vsBin,
            [
              'exam', 'grade',
              '--suite', suite,
              '--vision', sheetPath,
              '--verifier-model', model,
              '--route', route,
              '--json',
            ],
            offlineEnv,
            copyRoot,
          );
          commands.push(gradeRes.command);
          if (gradeRes.status !== 0 || !gradeRes.json?.valid) {
            return {
              ok: false,
              exitCode: gradeRes.status || EXIT_CODES.CHECK_FAILED,
              command: commands.join(' && '),
              artifacts,
              error: gradeRes.json?.message || gradeRes.stderr.trim() || `像本人考试判卷失败（${route}）`,
            };
          }
        }
      }

      const statusRes = runVsSubprocess(
        vsBin,
        ['exam', 'status', '--suite', suite, '--json'],
        offlineEnv,
        copyRoot,
      );
      commands.push(statusRes.command);
      if (statusRes.status !== 0 || statusRes.json?.status !== 'trusted') {
        return {
          ok: false,
          exitCode: statusRes.status === 0 ? EXIT_CODES.CHECK_FAILED : statusRes.status,
          command: commands.join(' && '),
          artifacts,
          error: `像本人考试未达标（suite=${suite}, status=${statusRes.json?.status}, recall=${statusRes.json?.recall}, fp=${statusRes.json?.false_positive}）`,
          details: statusRes.json || {},
        };
      }

      const trustPath = libPaths(sandboxLibDir).trust;
      if (existsSync(trustPath)) {
        artifacts.push({ role: 'exam_trust', path: 'data/trust.json', sha256: sha256File(trustPath) });
      }
      return {
        ok: true,
        exitCode: 0,
        command: commands.join(' && '),
        artifacts,
        details: {
          suite,
          exam_source: prepared.source,
          bible_source: bibleSource,
          simulated_answers: true,
          status: statusRes.json.status,
          recall: statusRes.json.recall,
          false_positive: statusRes.json.false_positive,
        },
      };
    });

    // 第 6 步：分段预览
    executeStep(6, REHEARSE_STEPS[5], () => {
      const boardDir = selection.board.synthetic
        ? buildSyntheticBoardInCopy(copyRoot, copyFilm, selection.shots, selection.segment)
        : selection.board.dir;
      clipByShot = ensureSegmentPreviewInputsInCopy({
        copyFilmDir,
        copyRoot,
        film: copyFilm,
        selection,
        fakeGen,
        primaryClipRel: clipRel,
        size,
      });

      const segArg = requestedFailStep === 'segment_preview' ? '0' : selection.segment;
      const previewRes = runVsSubprocess(
        vsBin,
        [
          'assemble',
          '--film', copyFilmDir,
          '--board', boardDir,
          '--segment', segArg,
          '--min-free-bytes', '1',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      if (previewRes.status !== 0 || !previewRes.json?.video || !previewRes.json?.sha256 ||
          previewRes.json.segment !== selection.segment) {
        return {
          ok: false,
          exitCode: previewRes.status || EXIT_CODES.CHECK_FAILED,
          command: previewRes.command,
          artifacts: [],
          error: previewRes.json?.message || previewRes.stderr.trim() ||
            `分段预览回执无效（应为第 ${selection.segment} 段，收到 ${previewRes.json?.segment ?? '无段号'}）`,
        };
      }
      const previewAbs = join(copyFilmDir, previewRes.json.video);
      if (!existsSync(previewAbs) || sha256File(previewAbs) !== previewRes.json.sha256) {
        return {
          ok: false,
          exitCode: EXIT_CODES.CHECK_FAILED,
          command: previewRes.command,
          artifacts: [],
          error: '分段预览视频缺失或指纹不符',
        };
      }
      return {
        ok: true,
        exitCode: 0,
        command: previewRes.command,
        artifacts: [{ role: 'segment_preview', path: previewRes.json.video, sha256: previewRes.json.sha256 }],
        details: {
          segment: previewRes.json.segment,
          derives: (previewRes.json.derives ?? []).map(({ shot, source_order_id, output_sha256 }) =>
            ({ shot, source_order_id, output_sha256 })),
          card: previewRes.json.card,
          drafts: previewRes.json.drafts || [],
          renders: (previewRes.json.renders || []).map((r) => r.shot),
        },
      };
    });

    // 第 7 步：合成
    executeStep(7, REHEARSE_STEPS[6], () => {
      const outDir = join(copyRoot, 'out');
      mkdirSync(outDir, { recursive: true });
      const totalFrames = [...clipByShot.values()].reduce((acc, item) => acc + item.frames, 0);
      const audioPath = join(outDir, 'rehearse-audio.wav');
      generateAudioWav(audioPath, Math.max(1, totalFrames / fps));

      const edlPath = join(outDir, 'edl.json');
      const clips = selection.shots.map((s, idx) => {
        const info = clipByShot.get(s.id);
        const expectedFrames =
          requestedFailStep === 'assemble' && idx === 0
            ? info.frames + 24
            : info.frames;
        return {
          shot: s.id,
          file: info.abs,
          expected_frames: expectedFrames,
        };
      });

      writeJsonFile(edlPath, {
        schema: 1,
        fps,
        resolution: `${size.width}x${size.height}`,
        audio_track: audioPath,
        clips,
      });

      const masterOut = join(outDir, 'master.mov');
      const deliveryOut = join(outDir, 'delivery.mp4');
      const assembleRes = runVsSubprocess(
        vsBin,
        [
          'assemble',
          '--film', copyFilmDir,
          '--edl', edlPath,
          '--master', masterOut,
          '--delivery', deliveryOut,
          '--min-free-bytes', '1',
          '--json',
        ],
        offlineEnv,
        copyRoot,
      );
      if (assembleRes.status !== 0 || !existsSync(masterOut) || !existsSync(deliveryOut)) {
        return {
          ok: false,
          exitCode: assembleRes.status || EXIT_CODES.CHECK_FAILED,
          command: assembleRes.command,
          artifacts: [{ role: 'edl', path: 'edl.json', sha256: sha256File(edlPath) }],
          error: assembleRes.json?.message || assembleRes.stderr.trim() || '合成失败',
        };
      }
      const checkJsonPath = join(outDir, 'assemble-check.json');
      const artifacts = [
        { role: 'edl', path: 'edl.json', sha256: sha256File(edlPath) },
        { role: 'master', path: 'master.mov', sha256: sha256File(masterOut) },
        { role: 'delivery', path: 'delivery.mp4', sha256: sha256File(deliveryOut) },
      ];
      if (existsSync(checkJsonPath)) {
        artifacts.push({ role: 'assemble_check', path: 'assemble-check.json', sha256: sha256File(checkJsonPath) });
      }
      return {
        ok: true,
        exitCode: 0,
        command: assembleRes.command,
        artifacts,
        details: {
          clips: clips.length,
          total_frames: totalFrames,
          master_audio_tracks: assembleRes.json?.master?.audio_tracks ?? null,
          delivery_audio_tracks: assembleRes.json?.delivery?.audio_tracks ?? null,
        },
      };
    });
  } finally {
    restoreNetwork();
    blocked = attempts();
    rmSync(copyRoot, { recursive: true, force: true });
  }

  const cleanedUp = !existsSync(copyRoot);
  const afterSnapshot = snapshotDirectory(realFilmDir);
  const realDiff = diffDirectorySnapshots(beforeSnapshot, afterSnapshot);
  const networkCalls = blocked + (fakeGen.getNetworkCalls?.() ?? 0);

  let passed =
    !failedStep &&
    steps.length === REHEARSE_STEPS.length &&
    steps.every((s) => s.status === 'pass' && s.exit_code === 0) &&
    realDiff.identical &&
    outsideFilmsRoot &&
    cleanedUp &&
    networkCalls === 0;

  if (!realDiff.identical) {
    passed = false;
    failureReason = failureReason || '真实片子目录在演练前后发生变化';
  }
  if (!cleanedUp) {
    passed = false;
    failureReason = failureReason || `演练复制品目录未清理干净：${copyRoot}`;
  }
  if (networkCalls > 0) {
    passed = false;
    failureReason = failureReason || `演练发现联网尝试：${networkCalls}`;
  }

  const report = {
    schema: 1,
    run_id: runId,
    created_at: createdAt,
    completed_at: new Date().toISOString(),
    passed,
    failed_step: failedStep,
    failure_reason: failureReason,
    film: {
      codename: film.codename,
      series: film.series || null,
      film_dir: realFilmDir,
      film_json_sha256: filmJsonSha,
      legacy_migrated: migration.legacy_migrated,
      migration_source: migration.migration_source,
    },
    scripts: {
      path: scriptsInfo.path,
      commit: scriptsInfo.commit,
      tree_sha256: scriptsInfo.tree_sha256,
      file_count: scriptsInfo.file_count,
    },
    selection: selectionSummary,
    copy: {
      path: copyRoot,
      outside_films_root: outsideFilmsRoot,
      forbidden_roots_checked: forbiddenRoots,
      cleaned_up: cleanedUp,
    },
    network_calls: networkCalls,
    blocked_network_attempts: blocked,
    real_film_snapshot: {
      before_file_count: beforeSnapshot.file_count,
      after_file_count: afterSnapshot.file_count,
      before_manifest_sha256: beforeSnapshot.manifest_sha256,
      after_manifest_sha256: afterSnapshot.manifest_sha256,
      identical: realDiff.identical,
      diff: {
        changed: realDiff.changed,
        added: realDiff.added,
        removed: realDiff.removed,
      },
      files_before: beforeSnapshot.files,
      files_after: afterSnapshot.files,
    },
    steps,
  };

  saveReport(targetReportPath, report);
  const reportSha = sha256File(targetReportPath);
  if (!reportPath) saveReport(archivePath, report);

  if (passed) {
    saveReport(statePaths.lastPassedPath, {
      schema: 1,
      updated_at: report.completed_at,
      codename: film.codename,
      film_json_sha256: filmJsonSha,
      scripts_commit: scriptsInfo.commit,
      scripts_tree_sha256: scriptsInfo.tree_sha256,
      report_path: targetReportPath,
      report_sha256: reportSha,
    });
  }

  return {
    ok: passed,
    exitCode: passed ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED,
    report_path: targetReportPath,
    report_sha256: reportSha,
    report,
  };
}

function validatePassedReportStructure(report) {
  const issues = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return ['演练报告格式无效'];
  }
  if (report.passed !== true) {
    issues.push(
      `演练报告未通过${report.failed_step ? `（失败步骤：${report.failed_step}）` : ''}${report.failure_reason ? `：${report.failure_reason}` : ''}`,
    );
  }
  if (!Array.isArray(report.steps) || report.steps.length !== REHEARSE_STEPS.length) {
    issues.push(`演练报告步骤不完整（应有 ${REHEARSE_STEPS.length} 步，实际 ${Array.isArray(report.steps) ? report.steps.length : 0} 步）`);
  } else {
    for (let i = 0; i < REHEARSE_STEPS.length; i += 1) {
      const expected = REHEARSE_STEPS[i];
      const actual = report.steps[i];
      if (!actual || actual.id !== expected.id) {
        issues.push(`第 ${i + 1} 步缺失或顺序不符（应为 ${expected.id}）`);
        continue;
      }
      if (expected.id === 'endpoint_qc' && actual.details?.qc_result !== 'pass') issues.push('首尾帧验片未通过');
      if (actual.status !== 'pass' || actual.exit_code !== 0) {
        issues.push(`步骤 ${expected.id}（${expected.name}）未通过（status=${actual.status}, exit_code=${actual.exit_code}）`);
      }
      if (typeof actual.command !== 'string' || !actual.command.trim()) {
        issues.push(`步骤 ${expected.id} 缺少执行命令记录`);
      }
      if (!Array.isArray(actual.artifacts) || actual.artifacts.length === 0) {
        issues.push(`步骤 ${expected.id} 缺少产物指纹记录`);
      } else if (actual.artifacts.some((a) => !SHA256_RE.test(String(a?.sha256 || '')))) {
        issues.push(`步骤 ${expected.id} 存在无效 SHA-256 产物指纹`);
      }
    }
  }
  if (report.real_film_snapshot?.identical !== true) {
    issues.push('演练报告显示真实片子目录在演练前后不一致');
  }
  if (report.copy?.outside_films_root !== true) {
    issues.push('演练复制品不在允许的隔离目录外');
  }
  if (report.copy?.cleaned_up !== true) {
    issues.push('演练复制品未清理');
  }
  if (report.blocked_network_attempts !== 0) issues.push('缺少离线核验记录或发现联网尝试');
  if (report.network_calls !== 0) {
    issues.push(`演练报告记录了非零网络调用（${report.network_calls}）`);
  }
  return issues;
}

export function verifyRehearsal(
  filmDir,
  {
    env = process.env,
    reportPath,
    repoRoot,
    scriptsDir = DEFAULT_SCRIPTS_DIR,
    scriptsCommit,
  } = {},
) {
  const realFilmDir = resolve(expandHome(filmDir, env));
  const film = readFilm(realFilmDir);
  const filmJsonSha = sha256File(join(realFilmDir, 'film.json'));
  const migration = detectLegacyMigration(realFilmDir, film);
  const scriptsInfo = resolveScriptsState({ repoRoot, scriptsDir, env, scriptsCommit });
  const statePaths = rehearseStatePaths(realFilmDir, film.codename, env);
  const targetReportPath = reportPath ? resolve(expandHome(reportPath, env)) : statePaths.latestReportPath;

  let lastPassed = null;
  if (existsSync(statePaths.lastPassedPath)) {
    try {
      lastPassed = readJsonFile(statePaths.lastPassedPath, '最近通过演练索引');
    } catch {
      lastPassed = null;
    }
  }

  let scriptsChangedSinceLastPassed = true;
  if (lastPassed) {
    const commitSame = lastPassed.scripts_commit === scriptsInfo.commit;
    const treeSame = lastPassed.scripts_tree_sha256 === scriptsInfo.tree_sha256;
    const gitAdvanced = hasScriptsCommitsSince(scriptsInfo.repo_root, lastPassed.scripts_commit, scriptsInfo.path);
    scriptsChangedSinceLastPassed = !(commitSame && treeSame && gitAdvanced !== true);
  }

  const required = migration.legacy_migrated || scriptsChangedSinceLastPassed;
  const reportExists = existsSync(targetReportPath);

  // 既非迁入旧片，且 skills/video-studio/scripts 自最近一次通过的演练报告以来无改动：
  // 若没有显式指定报告，直接退出 0 并说明不需要演练。
  if (!required && !reportPath) {
    return {
      ok: true,
      exitCode: EXIT_CODES.OK,
      required: false,
      status: 'not_required',
      reason: '既非迁入旧片，且 skills/video-studio/scripts 自最近一次通过的演练报告以来无改动，不需要演练',
      reasons: [],
      report_path: null,
      report_sha256: null,
      film: {
        codename: film.codename,
        film_dir: realFilmDir,
        film_json_sha256: filmJsonSha,
        legacy_migrated: false,
      },
      scripts: {
        commit: scriptsInfo.commit,
        tree_sha256: scriptsInfo.tree_sha256,
      },
    };
  }

  if (!reportExists) {
    const whyRequired = migration.legacy_migrated
      ? '旧片迁入新流程需要演练'
      : lastPassed
        ? 'skills/video-studio/scripts 自最近通过的演练报告以来有改动，需要演练'
        : '新流程上线尚未有通过的演练报告，需要演练';
    const reason = `${whyRequired}，但找不到演练报告：${targetReportPath}`;
    return {
      ok: false,
      exitCode: EXIT_CODES.CHECK_FAILED,
      required: true,
      status: 'missing_report',
      reason,
      reasons: [reason],
      report_path: targetReportPath,
      report_sha256: null,
      film: {
        codename: film.codename,
        film_dir: realFilmDir,
        film_json_sha256: filmJsonSha,
        legacy_migrated: migration.legacy_migrated,
      },
      scripts: {
        commit: scriptsInfo.commit,
        tree_sha256: scriptsInfo.tree_sha256,
      },
    };
  }

  let report;
  try {
    report = readJsonFile(targetReportPath, '演练报告');
    if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('报告须为对象');
  } catch (error) {
    const reason = `演练报告无法解析：${error.message}`;
    return {
      ok: false,
      exitCode: EXIT_CODES.CHECK_FAILED,
      required,
      status: 'invalid_report',
      reason,
      reasons: [reason],
      report_path: targetReportPath,
      report_sha256: null,
      film: {
        codename: film.codename,
        film_dir: realFilmDir,
        film_json_sha256: filmJsonSha,
        legacy_migrated: migration.legacy_migrated,
      },
      scripts: {
        commit: scriptsInfo.commit,
        tree_sha256: scriptsInfo.tree_sha256,
      },
    };
  }

  const reportSha = sha256File(targetReportPath);
  const reasons = validatePassedReportStructure(report);

  if (report.film?.film_json_sha256 !== filmJsonSha) {
    reasons.push(
      `报告中的 film.json 指纹（${report.film?.film_json_sha256 || '无'}）与当前片子（${filmJsonSha}）不符`,
    );
  }

  const reportCommit = report.scripts?.commit;
  const gitAdvancedAfterReport = hasScriptsCommitsSince(scriptsInfo.repo_root, reportCommit, scriptsInfo.path);
  if (reportCommit !== scriptsInfo.commit || gitAdvancedAfterReport === true) {
    reasons.push(
      `skills/video-studio/scripts 在报告提交（${reportCommit || '无'}）之后有改动（当前提交：${scriptsInfo.commit}）`,
    );
  } else if (report.scripts?.tree_sha256 !== scriptsInfo.tree_sha256) {
    reasons.push('skills/video-studio/scripts 工作树内容在演练报告之后有改动');
  }

  const ok = reasons.length === 0;
  return {
    ok,
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED,
    required,
    status: ok ? 'verified' : 'failed',
    reason: ok ? '演练报告通过，片子 film.json 指纹与脚本提交均一致' : reasons.join('；'),
    reasons,
    report_path: targetReportPath,
    report_sha256: reportSha,
    film: {
      codename: film.codename,
      film_dir: realFilmDir,
      film_json_sha256: filmJsonSha,
      legacy_migrated: migration.legacy_migrated,
    },
    scripts: {
      commit: scriptsInfo.commit,
      tree_sha256: scriptsInfo.tree_sha256,
    },
  };
}

export const rehearseUsage = [
  'vs.mjs rehearse run --film <片子目录> [--segment <段号>] [--board <分镜目录>] [--report <报告路径>] [--json]',
  'vs.mjs rehearse verify --film <片子目录> [--report <报告路径>] [--json]',
].join('\n');

export function runRehearseCli(argv, { json = false, env = process.env } = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${rehearseUsage}\n`);
    return EXIT_CODES.OK;
  }
  const { flags } = parseCliArgs(rest, { booleanFlags: ['json', 'help'] });
  const wantJson = Boolean(flags.json || json);
  if (flags.help) {
    process.stdout.write(`${rehearseUsage}\n`);
    return EXIT_CODES.OK;
  }
  if (!['run', 'verify'].includes(sub)) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNKNOWN_SUBCOMMAND',
      `rehearse 不支持子动作：${sub}（仅支持 run|verify）`,
    );
  }
  if (!flags.film || typeof flags.film !== 'string' || !flags.film.trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', `rehearse ${sub} 需要提供 --film <片子目录>`);
  }

  if (sub === 'run') {
    const res = runRehearsal(flags.film, {
      segment: typeof flags.segment === 'string' && flags.segment.trim() ? flags.segment.trim() : undefined,
      board: typeof flags.board === 'string' && flags.board.trim() ? flags.board.trim() : undefined,
      reportPath: typeof flags.report === 'string' && flags.report.trim() ? flags.report.trim() : undefined,
      repoRoot: typeof flags['repo-root'] === 'string' && flags['repo-root'].trim() ? flags['repo-root'].trim() : undefined,
      env,
    });
    if (wantJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.ok) {
      process.stdout.write(
        `REHEARSE_OK codename=${res.report.film.codename} segment=${res.report.selection.segment} steps=${res.report.steps.length}/${REHEARSE_STEPS.length} report=${res.report_path} sha256=${res.report_sha256}\n`,
      );
    } else {
      process.stderr.write(
        `REHEARSE_FAIL codename=${res.report.film.codename} failed_step=${res.report.failed_step || 'none'} reason=${res.report.failure_reason || '演练未通过'} report=${res.report_path}\n`,
      );
    }
    return res.exitCode;
  }

  const res = verifyRehearsal(flags.film, {
    reportPath: typeof flags.report === 'string' && flags.report.trim() ? flags.report.trim() : undefined,
    repoRoot: typeof flags['repo-root'] === 'string' && flags['repo-root'].trim() ? flags['repo-root'].trim() : undefined,
    env,
  });
  if (wantJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.ok) {
    process.stdout.write(
      `REHEARSE_VERIFY_OK status=${res.status} required=${res.required} reason=${res.reason}${res.report_sha256 ? ` sha256=${res.report_sha256}` : ''}\n`,
    );
  } else {
    process.stderr.write(
      `REHEARSE_VERIFY_FAIL status=${res.status} reason=${res.reason}\n`,
    );
  }
  return res.exitCode;
}
