#!/usr/bin/env node
// test-pack.mjs — 把已构建的 Cindy 插件目录复制成「测试身份」，并打成可安装的 .cindy 包。
//
// 用法：node test-pack.mjs <插件目录> --pr <PR号> --sha <提交> [--out <输出父目录>]
//
// 输出（写到新目录，输入目录只读）：
//   <out>/<编号>-test-<新版本>/          ghost.json 改成测试身份，其余文件原样复制
//   <out>/<编号>-test-<新版本>.cindy     同一份内容打成的 zip 包
// 测试身份：编号加 -test，显示名加「（测试 #<PR号>）」，版本加 -pr<PR号>.<7 位提交>，
// 有 command 的加 -test（Cindy 对 command 查重，同名会拒装），去掉 githubRelease
// （测试包不该去正式版仓库找更新）。显式写了 title 的 panel / mainView / taskView 标题也加后缀，
// 否则「添加面板」和页签里仍与正式版同名。locale 文件里的 name 和这些标题同样加后缀。
// 改了 ghost.json 原签名必然对不上，测试包不带 cindy-signatures.json。
// 打包跳过的文件与 Cindy 打包一致：.git、node_modules、隐藏文件、*.cindy。
// 输入目录只读：输出位置按真实路径（解开软链）核对，落进输入目录就拒绝；版本须是 SemVer。
//
// 退出码：0 成功；2 参数或输入不合格（不写任何文件）；1 其他错误。
// stdout 打印一行 JSON：{ok, id, name, version, command, dir, package, sha256, files, skipped, ...}

import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { sha256Buffer } from './lib/fs-utils.mjs';

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED_ID = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const NAME_MAX = 64;
const VERSION_MAX = 32;
const COMMAND_PATTERN = /^[^\s/]{1,32}$/;
const TEST_SUFFIX = '-test';
const SIGNATURE_FILE = 'cindy-signatures.json';
// 显式声明后会作为面板/页签/导航标题显示的字段；不加后缀时「添加面板」里仍和正式版同名
const TITLED_VIEWS = ['panel', 'mainView', 'taskView'];
const IDENT = '(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)';
export const SEMVER = new RegExp(
  `^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-${IDENT}(?:\\.${IDENT})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`,
);

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.code = 2;
  }
}

export function parseArgs(argv) {
  const opts = { input: null, pr: null, sha: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--pr' || arg === '--sha' || arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} 缺值`);
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      throw new UsageError(`不认识的参数：${arg}`);
    } else if (opts.input === null) {
      opts.input = arg;
    } else {
      throw new UsageError(`多余的参数：${arg}`);
    }
  }
  return opts;
}

function shortSha(sha) {
  const short = sha.slice(0, 7).toLowerCase();
  // SemVer 预发布段的纯数字标识不能以 0 开头；7 位全是数字且以 0 开头时补 g（同 git describe）
  return /^0\d*$/.test(short) ? `g${short}` : short;
}

export function testVersion(version, pr, sha) {
  const tag = `pr${pr}.${shortSha(sha)}`;
  const plus = version.indexOf('+');
  const core = plus === -1 ? version : version.slice(0, plus);
  const build = plus === -1 ? '' : version.slice(plus);
  return `${core}${core.includes('-') ? '.' : '-'}${tag}${build}`;
}

export function testName(name, pr, locale = 'zh-CN') {
  return /^zh\b/i.test(locale) ? `${name}（测试 #${pr}）` : `${name} (Test #${pr})`;
}

function addSuffix(value) {
  return value.endsWith(TEST_SUFFIX) ? value : `${value}${TEST_SUFFIX}`;
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`${label} 不是合法 JSON：${err.message}`);
  }
}

/** panel / mainView / taskView 里显式写了 title 的，标题加测试后缀；没有可改的就原样返回同一个对象。 */
function withTestTitles(obj, pr, locale, label) {
  let next = obj;
  for (const key of TITLED_VIEWS) {
    const view = obj[key];
    if (!view || typeof view !== 'object' || Array.isArray(view) || typeof view.title !== 'string' || !view.title) continue;
    const title = testName(view.title, pr, locale);
    if (title.length > NAME_MAX) throw new UsageError(`${label} 的 ${key}.title 加后缀后超过 ${NAME_MAX} 字：${title}`);
    if (next === obj) next = { ...obj };
    next[key] = { ...view, title };
  }
  return next;
}

function realpath(p) {
  return realpathSync.native(p);
}

/** 真实路径：从 p 往上找到第一个已存在的目录取真实路径，再接回还没建出来的那几段。 */
export function realpathNearest(p) {
  let cur = resolve(p);
  const rest = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  return join(existsSync(cur) ? realpath(cur) : cur, ...rest);
}

export function isInside(child, parent) {
  const rel = relative(parent, child);
  // 只有 `..` 本身或 `../…` 才是跑出父目录；`..out`、`...` 是父目录里的普通子目录名
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

/** Cindy 打包跳过的条目：.git、node_modules、隐藏文件、*.cindy。 */
function skippedByPack(name) {
  return name === 'node_modules' || name.startsWith('.') || name.endsWith('.cindy');
}

/** 递归列出要复制的文件（posix 相对路径，排序）；遇到软链直接拒收。 */
export function listPluginFiles(root) {
  const files = [];
  const skipped = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (skippedByPack(name)) {
        skipped.push(rel);
        continue;
      }
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new UsageError(`插件目录里有软链，拒收：${rel}（复制成真实文件后再跑）`);
      if (st.isDirectory()) walk(abs, rel);
      else if (st.isFile()) files.push({ rel, abs, mode: st.mode & 0o777 });
      else throw new UsageError(`插件目录里有不是普通文件的条目，拒收：${rel}`);
    }
  };
  walk(root, '');
  return { files, skipped };
}

/** 读入并校验，算出测试身份；任何不合格都抛 UsageError，此时还没写任何文件。 */
export function planTestPack({ input, pr, sha, out }) {
  if (!input) throw new UsageError('缺插件目录参数');
  if (pr === null || pr === undefined || pr === '') throw new UsageError('缺 --pr');
  if (!/^[1-9]\d{0,8}$/.test(String(pr))) throw new UsageError(`--pr 要是正整数：${pr}`);
  if (sha === null || sha === undefined || sha === '') throw new UsageError('缺 --sha');
  if (!/^[0-9a-f]{7,40}$/i.test(String(sha))) throw new UsageError(`--sha 要是 7–40 位十六进制提交号：${sha}`);
  pr = Number(pr);
  sha = String(sha);

  const inputDir = resolve(input);
  if (!existsSync(inputDir) || !lstatSync(inputDir).isDirectory()) throw new UsageError(`插件目录不存在：${inputDir}`);
  const manifestFile = join(inputDir, 'ghost.json');
  if (!existsSync(manifestFile)) throw new UsageError(`插件目录里没有 ghost.json：${inputDir}`);
  const manifest = readJson(manifestFile, 'ghost.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new UsageError('ghost.json 顶层要是对象');

  const { id, name, version, command } = manifest;
  if (typeof id !== 'string' || !id) throw new UsageError('ghost.json 缺编号（id）');
  const newId = addSuffix(id);
  if (newId === id) throw new UsageError(`输出编号和输入相同（输入已带 ${TEST_SUFFIX}）：${id}。装上会盖掉同编号的插件，拒绝`);
  if (!ID_PATTERN.test(newId) || RESERVED_ID.test(newId)) throw new UsageError(`测试编号不合 Cindy 规则（小写字母/数字/连字符，最长 32 位）：${newId}`);
  if (typeof name !== 'string' || !name.trim()) throw new UsageError('ghost.json 缺显示名（name）');
  const newName = testName(name, pr);
  if (newName.length > NAME_MAX) throw new UsageError(`测试显示名超过 ${NAME_MAX} 字：${newName}`);
  if (typeof version !== 'string' || !version.trim()) throw new UsageError('ghost.json 缺版本（version）');
  // 版本要拼进输出路径：先按 SemVer 校验，挡住 / 和 .. 这类能让产物跑出 --out 的写法
  if (!SEMVER.test(version)) throw new UsageError(`ghost.json 的版本不是 SemVer：${version}`);
  const newVersion = testVersion(version, pr, sha);
  if (newVersion.length > VERSION_MAX) throw new UsageError(`测试版本超过 ${VERSION_MAX} 字：${newVersion}`);
  if (!SEMVER.test(newVersion)) throw new UsageError(`测试版本不是 SemVer：${newVersion}`);
  let newCommand;
  if (command !== undefined) {
    if (typeof command !== 'string') throw new UsageError('ghost.json 的 command 要是字符串');
    newCommand = addSuffix(command);
    if (newCommand === command) throw new UsageError(`测试 command 和输入相同（输入已带 ${TEST_SUFFIX}）：${command}`);
    if (!COMMAND_PATTERN.test(newCommand)) throw new UsageError(`测试 command 不合 Cindy 规则（无空白和 /，最长 32 位）：${newCommand}`);
  }

  const newManifest = withTestTitles({ ...manifest, id: newId, name: newName, version: newVersion }, pr, 'zh-CN', 'ghost.json');
  if (newCommand !== undefined) newManifest.command = newCommand;
  const removed = [];
  if ('githubRelease' in newManifest) {
    delete newManifest.githubRelease;
    removed.push('githubRelease');
  }

  // locale 里覆盖的 name 和面板标题也要加后缀；其他字段不动
  const realInput = realpath(inputDir);
  const realManifest = realpath(manifestFile);
  const rewrites = new Map([['ghost.json', `${JSON.stringify(newManifest, null, 2)}\n`]]);
  const locales = manifest.locales && typeof manifest.locales === 'object' && !Array.isArray(manifest.locales) ? manifest.locales : {};
  for (const [locale, relPath] of Object.entries(locales)) {
    if (typeof relPath !== 'string') continue;
    const abs = resolve(inputDir, relPath);
    if (!existsSync(abs)) continue;
    const realAbs = realpath(abs);
    if (!isInside(realAbs, realInput)) continue;
    // locale 指回 ghost.json 时按 locale 改写会把测试编号盖回原编号，直接拒收
    if (realAbs === realManifest) throw new UsageError(`locales.${locale} 指向 ghost.json，拒收：${relPath}`);
    const data = readJson(abs, `locale 文件 ${relPath}`);
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    let next = withTestTitles(data, pr, locale, relPath);
    if (typeof data.name === 'string') {
      const localName = testName(data.name, pr, locale);
      if (localName.length > NAME_MAX) throw new UsageError(`${relPath} 的测试显示名超过 ${NAME_MAX} 字：${localName}`);
      next = { ...next, name: localName };
    }
    if (next !== data) rewrites.set(relative(realInput, realAbs).split(sep).join('/'), `${JSON.stringify(next, null, 2)}\n`);
  }

  const outRoot = resolve(out ?? join(dirname(inputDir), `test-pack-pr${pr}`));
  const outDir = join(outRoot, `${newId}-${newVersion}`);
  const packageFile = join(outRoot, `${newId}-${newVersion}.cindy`);
  if (dirname(outDir) !== outRoot || dirname(packageFile) !== outRoot) throw new UsageError(`输出路径跑出了输出目录：${outDir}`);
  // 按真实路径比：输出目录或它尚未建出的上级经软链（或 macOS 的 /tmp → /private/tmp）落进输入目录，也要拦
  const realOutRoot = realpathNearest(outRoot);
  const realOutDir = realpathNearest(outDir);
  if (isInside(realOutRoot, realInput) || isInside(realOutDir, realInput)) throw new UsageError(`输出目录不能放在输入目录里面：${outDir}`);
  if (isInside(realInput, realOutDir)) throw new UsageError(`输入目录不能在输出目录里面：${inputDir}`);
  if (existsSync(outDir)) throw new UsageError(`输出目录已存在，不覆盖：${outDir}`);
  if (existsSync(packageFile)) throw new UsageError(`包文件已存在，不覆盖：${packageFile}`);

  const listed = listPluginFiles(inputDir);
  const skipped = listed.skipped;
  // 改了 ghost.json，原签名必然对不上；测试包不带签名文件
  const files = listed.files.filter((f) => f.rel !== SIGNATURE_FILE);
  if (files.length !== listed.files.length) removed.push(SIGNATURE_FILE);
  return {
    inputDir,
    outRoot,
    outDir,
    packageFile,
    original: { id, name, version, command },
    identity: { id: newId, name: newName, version: newVersion, command: newCommand },
    removed,
    rewrites,
    files,
    skipped,
  };
}

// ── zip（.cindy 包）──────────────────────────────────────────────────────────
// 只写文件条目、按路径排序、固定时间戳 1980-01-01，同样输入得到同样字节（sha256 可复算）。

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const DOS_TIME = 0;

export function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, mode } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);
    if (offset > 0xffffffff || data.length > 0xffffffff) throw new Error('包超过 4 GB，不支持');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // 文件名 UTF-8
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix，保留权限位
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((((0o100000 | (mode & 0o777)) << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  if (entries.length > 0xffff) throw new Error('包内文件超过 65535 个，不支持');
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** 执行：先在临时目录写完，再改名到位；失败不留半成品。 */
export function runTestPack(opts) {
  const plan = planTestPack(opts);
  mkdirSync(plan.outRoot, { recursive: true });
  const stage = join(plan.outRoot, `.${basename(plan.outDir)}.tmp-${process.pid}`);
  const stagePkg = `${stage}.cindy`;
  try {
    mkdirSync(stage);
    const entries = [];
    for (const file of plan.files) {
      const dest = join(stage, ...file.rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      const rewritten = plan.rewrites.get(file.rel);
      if (rewritten !== undefined) writeFileSync(dest, rewritten);
      else copyFileSync(file.abs, dest);
      chmodSync(dest, file.mode);
      entries.push({ name: file.rel, data: readFileSync(dest), mode: file.mode });
    }
    const zip = buildZip(entries);
    writeFileSync(stagePkg, zip);
    renameSync(stage, plan.outDir);
    renameSync(stagePkg, plan.packageFile);
    return {
      ok: true,
      id: plan.identity.id,
      name: plan.identity.name,
      version: plan.identity.version,
      ...(plan.identity.command !== undefined ? { command: plan.identity.command } : {}),
      original: plan.original,
      dir: plan.outDir,
      package: plan.packageFile,
      sha256: sha256Buffer(zip),
      files: entries.length,
      rewritten: [...plan.rewrites.keys()],
      removed: plan.removed,
      skipped: plan.skipped,
    };
  } catch (err) {
    rmSync(stage, { recursive: true, force: true });
    rmSync(stagePkg, { force: true });
    throw err;
  }
}

function main(argv) {
  try {
    const result = runTestPack(parseArgs(argv));
    console.log(JSON.stringify(result));
    return 0;
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: err.message }));
    return err instanceof UsageError ? 2 : 1;
  }
}

/** 直接运行判定按真实路径比：import.meta.url 已解开软链，argv[1] 可能经软链（各机 ~/.claude/skills 是软链装的）。 */
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpath(fileURLToPath(import.meta.url)) === realpath(resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  process.exitCode = main(process.argv.slice(2));
}
