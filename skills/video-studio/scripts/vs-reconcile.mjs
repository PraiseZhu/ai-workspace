#!/usr/bin/env node
// 视频对账：读片子目录（film.json、shots.json、orders.jsonl、workers.jsonl、next.jsonl、qc/、approvals/、edit/、acceptance/），
// 按期限表算出到期动作，输出 JSON。只读，不写任何文件，不下单，不叫醒任何会话。
//
// 用法：
//   node scripts/vs-reconcile.mjs --films-root <目录> [--films-root <目录>] [--film <片子目录>]
//        [--at <ISO>] [--director-device <设备号>] [--build-session <会话>] [--queue-timeout-min 30]
//   node scripts/vs-reconcile.mjs --replay <快照.json> --at <ISO> ...   回放快照（测试与复盘）
//   node scripts/vs-reconcile.mjs --films-root <目录> --dump-snapshot   只输出快照
//
// 环境变量：VIDEO_STUDIO_FILMS_ROOT（逗号分隔，未传 --films-root/--film 时用）、
// VIDEO_STUDIO_DIRECTOR_DEVICE（未传 --director-device 时用；再缺省读本机配置 device_ids["m4-pro"]）、
// VIDEO_STUDIO_BUILD_SESSION（未传 --build-session 时用）。
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, statfsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expandHome, parseCliArgs, resolveDirectorDeviceId } from './lib/paths.mjs';
import { canonicalJson, checkFilmCopies, readPauses, requireMapping } from './lib/film.mjs';
import { parseNextStepText } from './lib/next-step.mjs';
import { filmWatch, computeDue, MINUTE } from './lib/reconcile-rules.mjs';

class ReconcileError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function readJson(path, label) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ReconcileError('READ_FAILED', `读取${label}失败（${path}）：${error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ReconcileError('BAD_JSON', `${label}不是合法 JSON（${path}）：${error.message}`);
  }
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ReconcileError('READ_FAILED', `读取 orders.jsonl 失败（${path}）：${error.message}`);
  }
  const out = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    try {
      out.push(JSON.parse(line));
    } catch (error) {
      throw new ReconcileError('BAD_JSON', `orders.jsonl 第 ${idx + 1} 行不是合法 JSON（${path}）：${error.message}`);
    }
  });
  return out;
}

function listDir(path) {
  if (!existsSync(path)) return [];
  try {
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (error) {
    throw new ReconcileError('READ_FAILED', `读取目录失败（${path}）：${error.message}`);
  }
}

function mtimeIso(path) {
  try {
    return statSync(path).mtime.toISOString();
  } catch (error) {
    throw new ReconcileError('READ_FAILED', `读取文件时间失败（${path}）：${error.message}`);
  }
}

function firstString(...values) {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

function defaultDiskFreeGb(dir) {
  const st = statfsSync(dir);
  return (Number(st.bavail) * Number(st.bsize)) / 1e9;
}

function collectQc(dir) {
  const out = [];
  for (const shotEntry of listDir(join(dir, 'qc'))) {
    if (!shotEntry.isDirectory()) continue;
    for (const attemptEntry of listDir(join(dir, 'qc', shotEntry.name))) {
      if (!attemptEntry.isDirectory() || !/^v\d+$/.test(attemptEntry.name)) continue;
      const reportPath = join(dir, 'qc', shotEntry.name, attemptEntry.name, 'report.json');
      if (!existsSync(reportPath)) continue;
      const r = readJson(reportPath, '验片报告');
      out.push({
        shot: shotEntry.name,
        attempt: Number(attemptEntry.name.slice(1)),
        ...(Array.isArray(r.awaiting_routes) ? { awaiting_routes: r.awaiting_routes } : {}),
        kind: typeof r.kind === 'string' ? r.kind : null,
        result: typeof r.result === 'string' ? r.result : null,
        valid: r.valid === false ? false : true,
        ...(r.final_review_required === true ? { final_review_required: true } : {}),
        invalid_reason: firstString(r.invalid_reason, r.reason_code),
        at: firstString(r.recorded_at, r.created_at, r.at) ?? mtimeIso(reportPath),
      });
    }
  }
  return out;
}

const GATE_FILE_RE = /^([a-z0-9]+)-v(\d+)\.json$/;

function collectApprovals(dir) {
  const requests = [];
  for (const entry of listDir(join(dir, 'approvals', 'requests'))) {
    const m = entry.isFile() ? GATE_FILE_RE.exec(entry.name) : null;
    if (!m) continue;
    const req = readJson(join(dir, 'approvals', 'requests', entry.name), '关卡请求');
    requests.push({ gate: m[1], version: Number(m[2]), created_at: firstString(req.created_at) });
  }
  const decisions = [];
  for (const entry of listDir(join(dir, 'approvals'))) {
    const m = entry.isFile() ? GATE_FILE_RE.exec(entry.name) : null;
    if (!m) continue;
    const doc = readJson(join(dir, 'approvals', entry.name), '关卡批准');
    const payload = doc && typeof doc.payload === 'object' && doc.payload ? doc.payload : doc;
    decisions.push({
      gate: m[1],
      version: Number(m[2]),
      decision: typeof payload.decision === 'string' ? payload.decision : null,
      budget: payload.budget && typeof payload.budget === 'object' ? payload.budget : null,
    });
  }
  return { requests, decisions };
}

function collectAcceptance(dir) {
  const requests = [];
  for (const entry of listDir(join(dir, 'acceptance', 'requests'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const doc = readJson(join(dir, 'acceptance', 'requests', entry.name), '交片验收请求');
    requests.push({ name: entry.name.replace(/\.json$/, ''), created_at: firstString(doc.created_at) });
  }
  const results = [];
  for (const entry of listDir(join(dir, 'acceptance'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const doc = readJson(join(dir, 'acceptance', entry.name), '交片验收结果');
    results.push({ name: entry.name.replace(/\.json$/, ''), at: firstString(doc.decided_at, doc.accepted_at, doc.created_at, doc.at) });
  }
  return { requests, results };
}

// workers.jsonl：派工登记（vs.mjs dispatch record 写），对账只取认人的字段。
function collectWorkers(dir) {
  const path = join(dir, 'workers.jsonl');
  if (!existsSync(path)) return [];
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ReconcileError('READ_FAILED', `读取 workers.jsonl 失败（${path}）：${error.message}`);
  }
  const out = [];
  text.split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch (error) {
      throw new ReconcileError('BAD_JSON', `workers.jsonl 第 ${idx + 1} 行不是合法 JSON（${path}）：${error.message}`);
    }
    out.push({
      ...(rec.status ? { status: rec.status } : {}),
      ...(rec.archived ? { archived: true } : {}),
      ...(rec.device ? { device: rec.device } : {}),
      role: firstString(rec.role),
      model_group: firstString(rec.model_group),
      managed_by: firstString(rec.managed_by),
      session_id: firstString(rec.session_id),
      worker_id: firstString(rec.worker_id),
    });
  });
  return out;
}

function collectNextSteps(dir) {
  const nextPath = join(dir, 'next.jsonl');
  const stat = lstatSync(nextPath, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new ReconcileError('INVALID_ASSET', `读取 next.jsonl 失败（${nextPath}）：文件为链接或类型错误`);
  }
  let text;
  try {
    text = readFileSync(nextPath, 'utf8');
  } catch (error) {
    throw new ReconcileError('READ_FAILED', `读取 next.jsonl 失败（${nextPath}）：${error.message}`);
  }
  try {
    return parseNextStepText(text);
  } catch (error) {
    const code = error?.ruleCode === 'INVALID_JSON' ? 'BAD_JSON' : error?.ruleCode || 'READ_FAILED';
    throw new ReconcileError(code, `读取 next.jsonl 失败（${nextPath}）：${error.message}`);
  }
}

function mergeCopyNextSteps(copies) {
  const lists = copies.map((copy) => (Array.isArray(copy.next_steps) ? copy.next_steps : []));
  const longest = lists.reduce((a, b) => (b.length > a.length ? b : a), []);
  for (const list of lists) {
    requireMapping(list.every((row, i) => canonicalJson(row) === canonicalJson(longest[i])));
  }
  return longest;
}

function collectMaster(dir) {
  const editDir = join(dir, 'edit');
  let latest = null;
  for (const entry of listDir(editDir)) {
    if (!entry.isFile() || !/^master.*\.(mov|mp4|mkv)$/.test(entry.name)) continue;
    const mtime = mtimeIso(join(editDir, entry.name));
    if (!latest || mtime > latest.mtime) latest = { name: entry.name, mtime };
  }
  return latest;
}

export function collectFilmSnapshot(filmDir, { diskFreeGb = defaultDiskFreeGb } = {}) {
  const dir = resolve(filmDir);
  const film = readJson(join(dir, 'film.json'), 'film.json');
  const shotsDoc = existsSync(join(dir, 'shots.json')) ? readJson(join(dir, 'shots.json'), 'shots.json') : { shots: [] };
  const shots = (Array.isArray(shotsDoc.shots) ? shotsDoc.shots : [])
    .filter((s) => s && typeof s.id === 'string')
    .map((s) => ({ id: s.id, owner: typeof s.owner === 'string' ? s.owner : '' }));
  let disk = null;
  if (diskFreeGb) {
    try {
      disk = diskFreeGb(dir);
    } catch (error) {
      throw new ReconcileError('READ_FAILED', `读取磁盘余量失败（${dir}）：${error.message}`);
    }
  }
  const { current, intervals, preproduction_resumed } = readPauses(dir);
  return {
    paused: Boolean(current),
    preproduction_resumed,
    intervals,
    directory: resolve(dir),
    codename: firstString(film.codename) ?? basename(dir),
    status: typeof film.status === 'string' ? film.status : null,
    director_session: typeof film.director_session === 'string' ? film.director_session : '',
    shots,
    orders: readJsonl(join(dir, 'orders.jsonl')),
    workers: collectWorkers(dir),
    next_steps: collectNextSteps(dir),
    qc: collectQc(dir),
    approvals: collectApprovals(dir),
    master: collectMaster(dir),
    acceptance: collectAcceptance(dir),
    disk_free_gb: typeof disk === 'number' && Number.isFinite(disk) ? Math.round(disk * 10) / 10 : null,
  };
}

export function discoverFilms(roots) {
  const dirs = [];
  for (const raw of roots) {
    const root = resolve(raw);
    if (!existsSync(root)) throw new ReconcileError('FILMS_ROOT_MISSING', `片子根目录不存在：${root}`);
    for (const entry of listDir(root)) {
      if (entry.isDirectory() && existsSync(join(root, entry.name, 'film.json'))) dirs.push(join(root, entry.name));
    }
  }
  return dirs;
}

export function collectSnapshot({ roots = [], films = [], diskFreeGb } = {}) {
  const dirs = [...discoverFilms(roots), ...films.map((f) => resolve(f))];
  const groups = new Map();
  for (const dir of new Set(dirs)) {
    const film = collectFilmSnapshot(dir, { diskFreeGb });
    if (!groups.has(film.codename)) groups.set(film.codename, []);
    groups.get(film.codename).push(film);
  }
  const out = [], warnings = [];
  for (const [film,copies] of groups) {
    if (copies.length === 1) {
      out.push(copies[0]);
      continue;
    }
    try {
      const latest = checkFilmCopies(copies);
      const nextSteps = mergeCopyNextSteps(copies);
      const pausedCopies = copies.filter(copy => copy.paused);
      out.push({
        ...latest,
        next_steps: nextSteps,
        paused: pausedCopies.length > 0,
        preproduction_resumed: pausedCopies.length > 0 && pausedCopies.every(copy => copy.preproduction_resumed),
      });
    } catch (error) {
      if (error.ruleCode !== 'FILM_MAPPING_CONFLICT') throw error;
      warnings.push({film, code:error.ruleCode, message:error.message,
        directories:copies.map(copy => copy.directory)});
    }
  }
  out.sort((a, b) => (a.codename < b.codename ? -1 : a.codename > b.codename ? 1 : 0));
  return { schema: 1, films: out, ...(warnings.length ? { warnings } : {}) };
}

function asList(value) {
  if (value === undefined || value === null || value === '') return [];
  return (Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string' && v.trim());
}

function resolveDirectorDevice(flag, env) {
  if (typeof flag === 'string' && flag.trim()) return { device: flag.trim(), warning: null };
  if (env.VIDEO_STUDIO_DIRECTOR_DEVICE && env.VIDEO_STUDIO_DIRECTOR_DEVICE.trim()) {
    return { device: env.VIDEO_STUDIO_DIRECTOR_DEVICE.trim(), warning: null };
  }
  try {
    return { device: resolveDirectorDeviceId({ env }), warning: null };
  } catch (error) {
    return { device: null, warning: { code: 'NO_DIRECTOR_DEVICE', message: error.message } };
  }
}

export function runReconcile(argv, env = process.env) {
  const { flags } = parseCliArgs(argv, {
    booleanFlags: ['dump-snapshot', 'help'],
    arrayFlags: ['films-root', 'film'],
  });
  if (flags.help) {
    return { exitCode: 0, stdout: `${USAGE}\n` };
  }
  let roots = asList(flags['films-root']).map((p) => expandHome(p, env));
  const films = asList(flags.film).map((p) => expandHome(p, env));
  let snapshot;
  if (typeof flags.replay === 'string' && flags.replay) {
    snapshot = readJson(resolve(flags.replay), '回放快照');
  } else {
    if (roots.length === 0 && films.length === 0) {
      roots = String(env.VIDEO_STUDIO_FILMS_ROOT || '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => expandHome(p, env));
    }
    if (roots.length === 0 && films.length === 0) {
      throw new ReconcileError('NO_FILMS_ROOT', '需要 --films-root、--film、--replay 或环境变量 VIDEO_STUDIO_FILMS_ROOT');
    }
    snapshot = collectSnapshot({ roots, films });
  }
  if (flags['dump-snapshot']) {
    return { exitCode: 0, stdout: `${JSON.stringify(snapshot, null, 2)}\n` };
  }
  const at = typeof flags.at === 'string' && flags.at ? flags.at : new Date().toISOString();
  if (!Number.isFinite(Date.parse(at))) throw new ReconcileError('BAD_AT', `--at 不是合法 ISO 时间：${at}`);
  const { device, warning } = resolveDirectorDevice(flags['director-device'], env);
  const buildSession = firstString(flags['build-session'], env.VIDEO_STUDIO_BUILD_SESSION);
  let queueTimeoutSec;
  if (flags['queue-timeout-min'] !== undefined) {
    const min = Number(flags['queue-timeout-min']);
    if (!Number.isFinite(min) || min <= 0) throw new ReconcileError('BAD_ARG', '--queue-timeout-min 必须是正数');
    queueTimeoutSec = min * MINUTE;
  }
  const result = computeDue(
    { ...snapshot, warnings: [...(snapshot.warnings || []), ...(warning ? [warning] : [])] },
    { at, directorDevice: device, buildSession, queueTimeoutSec },
  );
  if (env.VIDEO_STUDIO_TICK_MODE === 'ring') {
    result.paused = snapshot.films.filter(f => f.paused).map(f => f.codename);
    result.watch = snapshot.films.flatMap(f => filmWatch(f, device, buildSession));
  }
  return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n` };
}

const USAGE = [
  '用法: node scripts/vs-reconcile.mjs (--films-root <目录>... | --film <片子目录>... | --replay <快照.json>)',
  '       [--at <ISO>] [--director-device <设备号>] [--build-session <会话>] [--queue-timeout-min 30] [--dump-snapshot]',
  '只读：输出到期动作 JSON，不写文件、不下单、不叫醒会话。',
].join('\n');

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  try {
    const { exitCode, stdout } = runReconcile(process.argv.slice(2));
    process.stdout.write(stdout);
    process.exitCode = exitCode;
  } catch (error) {
    const code = error instanceof ReconcileError ? error.code : 'INTERNAL';
    process.stderr.write(`${JSON.stringify({ ok: false, code, message: error.message })}\n`);
    process.exitCode = 1;
  }
}
