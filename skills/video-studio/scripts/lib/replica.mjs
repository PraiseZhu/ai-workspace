import { spawnSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
} from 'node:crypto';
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
import { fileURLToPath } from 'node:url';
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

function copyFileFast(src, dst) {
  try {
    copyFileSync(src, dst, fsConstants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dst);
  }
}

function copyDirectorySafe(srcDir, dstDir, { skipNames = new Set(), ancestors = new Set() } = {}) {
  const realSrc = canonicalOrResolve(srcDir);
  if (ancestors.has(realSrc)) return;
  ancestors.add(realSrc);
  try {
    mkdirSync(dstDir, { recursive: true });
    const entries = readdirSync(srcDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      if (skipNames.has(name)) continue;
      const src = join(srcDir, name);
      const dst = join(dstDir, name);
      const st = lstatSync(src);
      if (st.isSymbolicLink()) {
        // 复制品里不留回指原目录的符号链接；目标存在则按普通文件/目录复制。
        if (!existsSync(src)) continue;
        const targetSt = statSync(src);
        if (targetSt.isDirectory()) {
          copyDirectorySafe(src, dst, { skipNames, ancestors });
        } else if (targetSt.isFile()) {
          copyFileFast(src, dst);
        }
      } else if (st.isDirectory()) {
        copyDirectorySafe(src, dst, { skipNames, ancestors });
      } else if (st.isFile()) {
        copyFileFast(src, dst);
      }
    }
  } finally {
    ancestors.delete(realSrc);
  }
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
  if (!rootInfo || !rootInfo.realPath || !rootInfo.exists) {
    return {
      path: rootInfo?.realPath || rootInfo?.rawPath || null,
      exists: false,
      snapshot: { files: {}, file_count: 0, manifest_sha256: sha256Json({}) },
    };
  }
  const abs = rootInfo.realPath;
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    return {
      path: abs,
      exists: false,
      snapshot: { files: {}, file_count: 0, manifest_sha256: sha256Json({}) },
    };
  }
  return {
    path: abs,
    exists: true,
    snapshot: snapshotDirectory(abs),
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
  copyLibDir,
  copyStateDir,
  copyApprovalsDir,
  binDir,
  shimLogPath,
  networkCounterPath,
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
  env.NO_PROXY = '*';

  const preload = new URL('./rehearse-offline.mjs?preload', import.meta.url).href;
  const existingNodeOptions = String(env.NODE_OPTIONS || '').trim();
  env.NODE_OPTIONS = existingNodeOptions.includes(preload)
    ? existingNodeOptions
    : `${existingNodeOptions} --import=${preload}`.trim();

  const currentPath = env.PATH || env.Path || '';
  const nextPath = currentPath ? `${binDir}${pathDelimiter}${currentPath}` : binDir;
  env.PATH = nextPath;
  if (process.platform === 'win32' && Object.prototype.hasOwnProperty.call(env, 'Path')) {
    env.Path = nextPath;
  }

  return { env, localValuesPath };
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
  } = {},
) {
  const runnerSessionIds = resolveRunnerSessionIds(sessionId, env);
  const filmRootInfo = resolveRealRootDir(expandHome(filmDir, env), '片子目录', { required: true });
  const realFilmDir = filmRootInfo.realPath;
  const parsedPlan = parsePlan(plan, planPath, env);
  const film = readFilm(realFilmDir);
  const filmJsonSha = sha256File(join(realFilmDir, 'film.json'));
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

  // 跑前先对真实片子、批准库、素材库、状态目录逐文件做快照（先于创建临时目录，避免异常输入提前抛错残留空目录）
  const beforeSnapshots = {
    film: snapshotOptionalDir(filmRootInfo),
    approvals: snapshotOptionalDir(approvalsRootInfo),
    library: snapshotOptionalDir(libRootInfo),
    state: snapshotOptionalDir(stateRootInfo),
  };
  const beforeGitBaseline = collectFilmGitBaselineRefs(realFilmDir);
  const ordersBeforeLines = countOrderLines(realFilmDir);

  const copyRoot = createIsolatedCopyRoot(forbiddenRoots, env);
  const outsideForbiddenRoots = !forbiddenRoots.some((root) => isSameOrInside(copyRoot, root));
  if (!outsideForbiddenRoots) {
    rmSync(copyRoot, { recursive: true, force: true });
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'COPY_ROOT_FORBIDDEN',
      '复制品路径落入禁止根目录内',
      { copy_root: copyRoot, forbidden_roots: forbiddenRoots },
    );
  }

  const copyFilmsRoot = join(copyRoot, 'films');
  const filmDirName = safeSlug(basename(realFilmDir), safeSlug(film.codename, 'film'));
  const copyFilmDir = join(copyFilmsRoot, filmDirName);
  try {
    assertStepArgvSafe(parsedPlan.steps, { copyRoot, copyFilmDir, forbiddenRoots, env });
  } catch (error) {
    rmSync(copyRoot, { recursive: true, force: true });
    throw error;
  }

  const createdAt = new Date().toISOString();
  const networkCounterPath = join(copyRoot, 'blocked-network');
  const shimLogPath = join(copyRoot, 'shim-calls.jsonl');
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

  const restoreNetwork = blockRehearsalNetwork(networkCounterPath);
  try {
    const copyApprovalsDir = join(copyRoot, 'approvals');
    const copyLibDir = join(copyRoot, 'lib');
    const copyStateDir = join(copyRoot, 'state');

    mkdirSync(copyFilmsRoot, { recursive: true });
    mkdirSync(copyApprovalsDir, { recursive: true });
    mkdirSync(copyLibDir, { recursive: true });
    mkdirSync(copyStateDir, { recursive: true });

    copyDirectorySafe(realFilmDir, copyFilmDir);
    if (approvalsRootInfo.exists) {
      copyDirectorySafe(realApprovalsDir, copyApprovalsDir);
    }
    if (libRootInfo.exists) {
      copyDirectorySafe(realLibDir, copyLibDir);
    }
    if (stateRootInfo.exists) {
      copyDirectorySafe(realStateDir, copyStateDir, {
        skipNames: new Set(['.rehearse-scratch', '.replica-scratch']),
      });
    }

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
    const { env: childEnv } = buildReplicaEnv({
      copyRoot,
      copyFilmsRoot,
      copyLibDir,
      copyStateDir,
      copyApprovalsDir,
      binDir,
      shimLogPath,
      networkCounterPath,
      baseEnv: env,
      configPath,
      testKeyPrivPem,
    });

    for (const step of parsedPlan.steps) {
      const netBefore = readNetAttempts();
      const shimBefore = readShimLog(shimLogPath).entries;
      const ghBefore = shimBefore.filter((e) => e.tool === 'gh').length;
      const secretBefore = shimBefore.filter((e) => e.tool === 'agent-secret').length;

      const t0 = Date.now();
      const res = spawnSync(process.execPath, [effectiveVsBin, ...step.argv], {
        cwd: copyFilmDir,
        env: childEnv,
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
      const exitCode = res.status === null ? EXIT_CODES.ERROR : res.status;
      const stepNetCalls = Math.max(0, netAfter - netBefore);
      const stepGhCalls = Math.max(0, ghAfter - ghBefore);
      const stepSecretCalls = Math.max(0, secretAfter - secretBefore);
      const stepPassed =
        !res.error &&
        res.signal === null &&
        exitCode === step.expected_exit_code &&
        stepNetCalls === 0 &&
        stepSecretCalls === 0;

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
  } finally {
    restoreNetwork();
    rmSync(copyRoot, { recursive: true, force: true });
  }

  const copyCleanedUp = !existsSync(copyRoot);
  if (testKeyInfo.enabled) {
    testKeyInfo.cleaned_up = copyCleanedUp && (!testKeyInfo.pub_path || !existsSync(testKeyInfo.pub_path));
  }

  // 在写报告前拍跑后快照，避免把本命令写出的报告文件算进状态目录差异
  const afterSnapshots = {
    film: snapshotOptionalDir(resolveRealRootDir(filmRootInfo.rawPath, '片子目录')),
    approvals: snapshotOptionalDir(resolveRealRootDir(approvalsRootInfo.rawPath, '批准库目录')),
    library: snapshotOptionalDir(resolveRealRootDir(libRootInfo.rawPath, '素材库目录')),
    state: snapshotOptionalDir(resolveRealRootDir(stateRootInfo.rawPath, '状态目录')),
  };
  const ordersAfterLines = countOrderLines(realFilmDir);

  const filmSnapshotDiff = formatDirSnapshotDiff(beforeSnapshots.film, afterSnapshots.film);
  const { hostSavepointDiffs, remainingFilmDiffs } = classifyFilmHostSavepointDiffs({
    filmDir: realFilmDir,
    beforeInfo: beforeSnapshots.film,
    afterInfo: afterSnapshots.film,
    filmDiff: filmSnapshotDiff.diff,
    beforeGitBaseline,
    runnerSessionIds,
  });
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
  const realDirDiffs = [
    ...remainingFilmDiffs,
    ...collectFlatDiffs(realSnapshots, { skipRoots: new Set(['film']) }),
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
  if (totalNetAttempts > 0) {
    failureReasons.push(`步骤尝试联网被拦截（network_calls=${totalNetAttempts}）`);
  }
  if (totalAgentSecretCalls > 0) {
    failureReasons.push(`步骤尝试调用 agent-secret 被拦截（agent_secret_calls=${totalAgentSecretCalls}）`);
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
          `真实目录 film 跑前跑后存在 ${remainingFilmDiffs.length} 处非保存点差异（可能为同时段外部/导演并发写入或越界写入，已在 real_dir_diffs 逐条列出）`,
        );
      }
      continue;
    }
    if (!entry.identical) {
      const count = entry.diff.added.length + entry.diff.removed.length + entry.diff.changed.length;
      failureReasons.push(
        `真实目录 ${rootName} 跑前跑后存在 ${count} 处差异（可能为同时段外部/导演并发写入或越界写入，已在 real_dir_diffs 逐条列出）`,
      );
    }
  }

  const passed = failureReasons.length === 0;
  const completedAt = new Date().toISOString();

  const committedTreeForRun =
    scriptsInfo.repo_root && /^[0-9a-f]{40}$/i.test(String(scriptsInfo.commit || ''))
      ? hashCommittedScriptsTree(scriptsInfo.repo_root, scriptsInfo.commit, scriptsInfo.path)
      : null;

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
    copy: {
      path: copyRoot,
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
  const snapshots = report.real_snapshots;
  if (!snapshots || typeof snapshots !== 'object') {
    issues.push('报告缺少真实目录前后快照比对记录');
  } else {
    issues.push(...validateHostSavepointDiffs(report, snapshots.film));
    for (const rootName of ['approvals', 'library', 'state']) {
      if (snapshots[rootName]?.identical !== true) {
        issues.push(`报告显示真实目录 ${rootName} 在跑前跑后存在差异`);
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
    reason: ok ? '复制品自测报告通过，报告指纹与脚本提交均一致' : reasons.join('；'),
    reasons,
    report_path: targetReportPath,
    report_sha256: reportSha,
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
