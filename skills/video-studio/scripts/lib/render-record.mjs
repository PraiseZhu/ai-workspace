// 做法 C 渲染记录：每次渲染往片子的 orders.jsonl 追加一行来源 render、积分 0 的来路。
// 只用 orders.mjs 导出的追加接口，不改它。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { sha256File, toPosixRel } from './film.mjs';
import { buildShotContract } from './contract.mjs';
import { appendOrderRecord } from './orders.mjs';
import { EXIT_CODES, VsError } from './paths.mjs';

function listFilesSorted(rootDir) {
  const out = [];
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'SCENE_SYMLINK', `场景目录里不许有符号链接：${full}`);
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  walk(rootDir);
  return out;
}

// 场景源码指纹：按相对路径排序，逐行「路径 NUL 文件sha256」拼起来再取 sha256。
// 改任一文件内容、增删文件、改文件名都会变。
export function sceneSourceSha256(sceneDir) {
  const dir = resolve(sceneDir);
  if (!existsSync(dir)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'MISSING_SCENE', `找不到场景目录：${dir}`);
  }
  const hash = createHash('sha256');
  const files = listFilesSorted(dir);
  for (const file of files) {
    const rel = relative(dir, file).split(sep).join('/');
    hash.update(`${rel}\0${sha256File(file)}\n`);
  }
  return { sha256: hash.digest('hex'), files: files.length };
}

export function readThreeVersion(threePackageJson) {
  try {
    const pkg = JSON.parse(readFileSync(threePackageJson, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch (error) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'MISSING_DEPS',
      `读不到 three 的版本（${threePackageJson}）：${error.message}；请先在技能目录运行 npm ci`,
    );
  }
  throw new VsError(EXIT_CODES.ERROR, 'MISSING_DEPS', `three 的 package.json 没有 version：${threePackageJson}`);
}

// 把浏览器报的「HeadlessChrome/159.0.8154.59」这类字符串取出版本号。
export function normalizeChromeVersion(raw) {
  const text = String(raw ?? '').trim();
  const match = text.match(/(\d+(?:\.\d+){1,3})/);
  return match ? match[1] : text;
}

export function buildRenderRecord(filmDir, {
  shot,
  version = 1,
  files,
  sceneSha256,
  contractSha256,
  chromeVersion,
  threeVersion,
  frameCount,
  frames = null,
  preview = false,
  width,
  height,
  fps,
}) {
  const dir = resolve(filmDir);
  if (!shot || !String(shot).trim()) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', '渲染记录缺少镜头号');
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILES', '渲染记录至少要有一个产物文件');
  }
  for (const [label, value] of [
    ['场景源码 sha256', sceneSha256],
    ['Chrome 版本', chromeVersion],
    ['three 版本', threeVersion],
  ]) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new VsError(EXIT_CODES.ERROR, 'INCOMPLETE_RENDER_RECORD', `渲染记录缺少${label}`);
    }
  }
  const fileEntries = files.map((item) => {
    const abs = resolve(dir, typeof item === 'string' ? item : item.path);
    if (!existsSync(abs)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'FILE_NOT_FOUND', `找不到渲染产物：${abs}`);
    }
    return { path: toPosixRel(dir, abs), sha256: sha256File(abs) };
  });
  return {
    type: 'render',
    source: 'render',
    shot: String(shot).trim(),
    version: Number(version) || 1,
    // 预览只出了几张图，还没有中间片，单独记成 render_preview，status 不会把它当成已出片
    step: preview ? 'render_preview' : 'render',
    credits: 0,
    preview: Boolean(preview),
    files: fileEntries,
    scene_sha256: sceneSha256,
    scene_present: existsSync(join(dir, 'shots', shot, 'scene')),
    contract_sha256: contractSha256 ?? buildShotContract(dir, shot).contract_sha256,
    chrome_version: chromeVersion,
    three_version: threeVersion,
    frame_count: frameCount ?? null,
    frames: frames ?? null,
    width: width ?? null,
    height: height ?? null,
    fps: fps ?? null,
    rendered_at: new Date().toISOString(),
  };
}

export function appendRenderRecord(filmDir, params) {
  const record = buildRenderRecord(filmDir, params);
  appendOrderRecord(resolve(filmDir), record);
  return record;
}
