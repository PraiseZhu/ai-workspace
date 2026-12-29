import { crossReview, reviewFile } from './qc-vision.mjs';
import { spawnSync } from 'node:child_process';
import { probeMedia, runFfmpegCommand } from './frames.mjs';
import { checkIntents } from './intent.mjs';
// BUILD 交片终验（vs.mjs accept）：11 项全部从片子目录、批准副本目录和云端记录现算，不信任任何缓存状态。
// 结论：任一项不过 → fail（exit 2）；否则有未就绪 → not_ready（exit 3）；全部通过 → pass（exit 0）。
// 细则见 docs/accept.md。
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { listAllApprovalFilesInDir, listGateFilesInDir, verifyGate } from './approvals.mjs';
import { readOrders } from './audit.mjs';
import { computeBudgetBalance } from './budget.mjs';
import { ensureRealDir, latestCloudRecordByFile, listDeliveryPackage, md5File, readCloudRecords, readLocalRecord } from './cloud.mjs';
import { readFilm, readShots, sha256File, sha256Json, toPosixRel } from './film.mjs';
import { EXIT_CODES, VsError, resolveVideoApprovalsDir } from './paths.mjs';
import { recoveryIndexDir } from './archive-verify.mjs';

export const MASTER_REL = 'edit/master.mov';
export const EDL_REL = 'edit/edl.json';
export const WAIVER_FILE = 'waiver.json';
// 每镜终验看视频验片（做法 A 的关键帧 pass 不能代替成片验片；做法 C 的渲染片也按视频出包）。
const SHOT_FINAL_KIND = 'video';
const ACCEPT_RECORD_RE = /^accept-([1-9]\d*)\.json$/;
const CHROME_PROFILE_RE = /^chrome-profile-(\d+)-[0-9a-f]+$/;

export const ACCEPT_ITEMS = Object.freeze([
  { id: 1, key: 'g3_signature', title: '关卡 3 签名批准验签通过，且覆盖母版、交付版、剪辑表、全部 report.json 与免检记录' },
  { id: 2, key: 'master_qc', title: '母版交接处验片通过（交接窗口报告绑定当前母版）' },
  { id: 3, key: 'shot_qc', title: '每镜最新验片报告 pass；needs_human 有签名免检记录' },
  { id: 4, key: 'budget', title: '已签批预算没有超用，批准副本对账无误' },
  { id: 5, key: 'pending_orders', title: '没有未收取的下单' },
  { id: 6, key: 'running_renders', title: '没有在跑的代码渲染' },
  { id: 7, key: 'sessions_closed', title: '执行会话都已写【已收尾】并归档（BUILD 核对）' },
  { id: 8, key: 'deliverables', title: '母版、交付版、剪辑表都在，指纹写入终验记录' },
  { id: 9, key: 'replica', title: '片子里的每份批准文件和批准副本逐字节相同' },
  { id: 10, key: 'cloud', title: '交付包每个文件都有云端记录，读回 md5 等于本机' },
  { id: 11, key: 'intent', title: '用户意图逐条有答复和证据' },
]);

function rel(dir, abs) {
  return toPosixRel(dir, abs);
}

function isPlainFile(abs) {
  if (!existsSync(abs)) return false;
  const st = lstatSync(abs);
  return st.isFile() && !st.isSymbolicLink();
}

// 片子 qc/<镜头>/v<N>/report.json（不含 superseded/ 下作废的旧报告）
export function listQcReports(filmDir) {
  const dir = resolve(filmDir);
  const qcDir = join(dir, 'qc');
  const out = [];
  if (!existsSync(qcDir)) return out;
  for (const shotEntry of readdirSync(qcDir, { withFileTypes: true })) {
    if (!shotEntry.isDirectory()) continue;
    const shotDir = join(qcDir, shotEntry.name);
    for (const attEntry of readdirSync(shotDir, { withFileTypes: true })) {
      if (!attEntry.isDirectory() || !/^v[1-9]\d*$/.test(attEntry.name)) continue;
      const attDir = join(shotDir, attEntry.name);
      const reportAbs = join(attDir, 'report.json');
      if (!existsSync(reportAbs)) continue;
      const item = {
        shot: shotEntry.name,
        attempt: Number(attEntry.name.slice(1)),
        abs: reportAbs,
        path: rel(dir, reportAbs),
        data: null,
        error: null,
        waiver: null,
      };
      if (!isPlainFile(reportAbs)) {
        item.error = 'report.json 不是普通文件';
      } else {
        try {
          item.data = JSON.parse(readFileSync(reportAbs, 'utf8'));
        } catch {
          item.error = 'report.json 不是合法 JSON';
        }
      }
      const waiverAbs = join(attDir, WAIVER_FILE);
      if (existsSync(waiverAbs)) item.waiver = { abs: waiverAbs, path: rel(dir, waiverAbs) };
      out.push(item);
    }
  }
  out.sort((a, b) => (a.shot < b.shot ? -1 : a.shot > b.shot ? 1 : a.attempt - b.attempt));
  return out;
}

// 关卡 3 请求必须覆盖的文件：母版、剪辑表、交付包、全部 report.json、全部免检记录。
export function listG3CoverageFiles(filmDir) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const files = [MASTER_REL, EDL_REL];
  for (const f of listDeliveryPackage(dir, { film }).files) files.push(f.path);
  for (const r of listQcReports(dir)) {
    files.push(r.path);
    if (r.waiver) files.push(r.waiver.path);
  }
  return [...new Set(files)];
}

function verifyG3(dir, { env, configPath }) {
  try {
    // checkScope：签后改 shots.json、外传白名单、预算等批准范围，都按没批处理（SCOPE_MISMATCH）。
    const res = verifyGate(dir, 'g3', { env, configPath, checkScope: true });
    const covered = new Map((res.payload?.files || []).map((f) => [f.path, String(f.sha256).toLowerCase()]));
    return { ok: true, version: res.version, approval_file: res.approval_file, archive: res.payload.archive, covered };
  } catch (err) {
    if (err instanceof VsError) {
      return { ok: false, reason: err.details?.reason || err.ruleCode, message: err.message, archive: err.details?.archive, version: err.details?.version, covered: new Map() };
    }
    throw err;
  }
}

// 免检记录有效：文件在、格式对、绑定当前 report.json 指纹、覆盖全部 needs_human 项、且被验签通过的关卡 3 批准覆盖。
function checkWaiver(report, g3) {
  if (!report.waiver) return { ok: false, detail: '没有免检记录 waiver.json' };
  if (!isPlainFile(report.waiver.abs)) return { ok: false, detail: '免检记录不是普通文件' };
  let doc;
  try {
    doc = JSON.parse(readFileSync(report.waiver.abs, 'utf8'));
  } catch {
    return { ok: false, detail: '免检记录不是合法 JSON' };
  }
  if (doc?.schema !== 1 || !Array.isArray(doc.items) || typeof doc.words !== 'string' || !doc.words.trim()) {
    return { ok: false, detail: '免检记录格式不对（schema、items、words）' };
  }
  if (String(doc.report_sha256 || '').toLowerCase() !== sha256File(report.abs)) {
    return { ok: false, detail: '免检记录绑定的 report.json 指纹和当前不一致（报告重算过，要重新免检）' };
  }
  const needs = Array.isArray(report.data?.needs_human) ? report.data.needs_human : [];
  const missing = needs.filter((n) => !doc.items.includes(n));
  if (missing.length > 0) return { ok: false, detail: `免检记录没覆盖：${missing.join('、')}` };
  if (!g3.ok) return { ok: false, detail: `免检记录没有有效签名（关卡 3 验签不通过：${g3.reason}）` };
  const coveredSha = g3.covered.get(report.waiver.path);
  if (!coveredSha || coveredSha !== sha256File(report.waiver.abs)) {
    return { ok: false, detail: '免检记录没被关卡 3 签名覆盖' };
  }
  return { ok: true, items: doc.items };
}

function judgeReport(report, g3) {
  if (report.error) return { ok: false, detail: report.error };
  const result = report.data?.result;
  // 脸部特写候选版单路验片不可借 needs_human 免检绕过定稿双人复核，必须在免检之前拦截。
  if (report.data?.final_review_required === true) {
    return { ok: false, result: result ?? null, detail: '脸部特写只有候选版验片（只过 video-qc）：定稿版要按 --stage final 重出包，video-qc 与 video-qc-b 都验' };
  }
  // needs_human 先走免检：qc-vision 连续 2 份无效会升级成 needs_human + valid:false（needs_human: vision_report），
  // 用户看过放大图后可签名免检放行；没有有效免检时照样不通过。
  if (result === 'needs_human') {
    const w = checkWaiver(report, g3);
    return w.ok ? { ok: true, result, waived: w.items } : { ok: false, result, detail: `needs_human（${(report.data.needs_human || []).join('、')}）：${w.detail}` };
  }
  if (report.data?.valid === false) return { ok: false, result: result ?? null, detail: `验片报告无效（${report.data?.invalid_reason || 'valid: false'}）` };
  if (result === 'pass') return { ok: true, result };
  return { ok: false, result: result ?? null, detail: `验片结论是 ${result ?? '缺失'}` };
}

function itemIntent(dir) {
  const result = checkIntents(dir, 'g3');
  if (result.ok) return { status: 'pass' };
  return { status: result.missing ? 'not_ready' : 'fail', detail: result.issues.join('、') };
}

function itemG3(dir, g3, coverage) {
  if (!g3.ok) return { status: 'fail', detail: `关卡 3 验签不通过（${g3.reason}）：${g3.message}`, reason: g3.reason };
  const uncovered = coverage.filter((p) => !g3.covered.has(p));
  if (uncovered.length > 0) {
    return { status: 'fail', detail: `关卡 3 签名没覆盖：${uncovered.join('、')}`, uncovered, version: g3.version };
  }
  return { status: 'pass', version: g3.version, approval_file: g3.approval_file, covered: coverage.length };
}

function itemMasterQc(dir, reports, g3) {
  const masterAbs = join(dir, MASTER_REL);
  if (!isPlainFile(masterAbs)) return { status: 'fail', detail: `母版不存在：${MASTER_REL}` };
  const masterSha = sha256File(masterAbs);
  const transitions = reports.filter((r) => r.data?.kind === 'transition');
  const current = transitions.filter((r) => (r.data.inputs || []).some((i) => String(i?.sha256 || '').toLowerCase() === masterSha));
  if (current.length === 0) {
    return {
      status: 'fail',
      detail: transitions.length > 0 ? '交接处验片报告绑定的不是当前母版（母版换过，要重验交接处）' : '母版交接处还没有验片结论（qc pack --kind transition）',
    };
  }
  const bad = [];
  for (const r of current) {
    const v = judgeReport(r, g3);
    if (!v.ok) bad.push(`${r.path}：${v.detail}`);
  }
  if (bad.length > 0) return { status: 'fail', detail: bad.join('；') };
  return { status: 'pass', reports: current.map((r) => r.path) };
}

function itemShotQc(dir, reports, g3) {
  let shots;
  try {
    shots = readShots(dir);
  } catch (err) {
    return { status: 'fail', detail: err.message };
  }
  const bad = [];
  const ok = [];
  if (shots.length === 0) return { status: 'fail', detail: 'shots.json 里没有镜头' };
  for (const shot of shots) {
    const latest = reports
      .filter((r) => r.shot === shot.id && (r.error || r.data?.kind === SHOT_FINAL_KIND))
      .sort((a, b) => b.attempt - a.attempt)[0];
    if (!latest) {
      bad.push(`${shot.id}：没有视频验片报告`);
      continue;
    }
    const v = judgeReport(latest, g3);
    if (v.ok) ok.push({ shot: shot.id, report: latest.path, result: v.result, ...(v.waived ? { waived: v.waived } : {}) });
    else bad.push(`${shot.id}（${latest.path}）：${v.detail}`);
  }
  if (bad.length > 0) return { status: 'fail', detail: bad.join('；'), shots: ok };
  return { status: 'pass', shots: ok };
}

function itemBudget(dir, { env, configPath }) {
  const balance = computeBudgetBalance(dir, { env, configPath });
  const base = { approved: balance.approved, used: balance.used, remaining: balance.remaining };
  if (balance.reconciliation_errors.length > 0) {
    const first = balance.reconciliation_errors[0];
    return { status: 'fail', detail: `批准副本对账失败（${first.file || 'approvals'}：${first.reason}）`, ...base };
  }
  const over = Object.entries(balance.remaining).filter(([, v]) => v < -1e-9).map(([k]) => k);
  if (over.length > 0) return { status: 'fail', detail: `已签批预算超用：${over.join('、')}`, ...base };
  return { status: 'pass', ...base };
}

function itemPendingOrders(dir) {
  const orders = readOrders(dir);
  const closed = new Set(orders.filter((o) => o.type === 'collect' || o.type === 'fail').map((o) => o.order_id));
  const pending = orders.filter((o) => o.type === 'order' && !closed.has(o.order_id)).map((o) => o.order_id);
  if (pending.length > 0) return { status: 'not_ready', detail: `还有 ${pending.length} 单没收取：${pending.join('、')}`, pending_orders: pending };
  return { status: 'pass', pending_orders: [] };
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// render 运行时在片子 tmp/render/<镜头>/chrome-profile-<pid>-<随机>/ 放 Chrome 用户目录，跑完删掉；
// 目录在、且 pid 还活着 → 在跑。pid 已退出的残留目录不算在跑。
function itemRunningRenders(dir) {
  const root = join(dir, 'tmp', 'render');
  const running = [];
  if (existsSync(root)) {
    for (const shotEntry of readdirSync(root, { withFileTypes: true })) {
      if (!shotEntry.isDirectory()) continue;
      for (const entry of readdirSync(join(root, shotEntry.name), { withFileTypes: true })) {
        const m = CHROME_PROFILE_RE.exec(entry.name);
        if (m && entry.isDirectory() && pidAlive(Number(m[1]))) running.push(`${shotEntry.name}（pid ${m[1]}）`);
      }
    }
  }
  if (running.length > 0) return { status: 'not_ready', detail: `还有代码渲染在跑：${running.join('、')}`, running };
  return { status: 'pass', running: [] };
}

function itemSessions(sessionsClosed) {
  if (sessionsClosed) return { status: 'pass', attested_by: 'BUILD' };
  return {
    status: 'not_ready',
    detail: 'BUILD 用 get_task_digest 核对导演派出的执行会话都已写【已收尾】并归档后，加 --sessions-closed 重跑',
  };
}

// V 排除封面和缩略图。文档可能没有可识别的媒体格式，只有明确的
// AVERROR_INVALIDDATA 可按非媒体处理，不能吞掉读文件、启动或解析错误。
function hasVideoStream(file) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
    '-select_streams', 'V', '-read_intervals', '%+#2', '-count_packets',
    '-show_entries', 'stream=index,nb_frames,nb_read_packets:format=format_name:format_tags=major_brand',
    '-show_error', '-of', 'json', file], { encoding: 'utf8' });
  if (probe.error) throw probe.error;
  if (probe.signal) throw new Error('交付件探测中断');
  const result = JSON.parse(probe.stdout);
  if (probe.status !== 0 && result.error?.code === -1094995529) return false;
  if (probe.status !== 0 || result.error || !Array.isArray(result.streams))
    throw new Error('无法探测交付件的视频流');
  // 图片容器也能装动画。只对已确认单帧的图片免检，不按帧数豁免短视频。
  // AVIF、HEIF 与 MP4 共用解封装器，从容器标识区分图片和单帧视频。
  const image = /^(image2|image2pipe|[a-z0-9]+_pipe|gif|apng|ico)$/.test(result.format?.format_name) ||
    /^(avif|avis|mif1|msf1|heic|heix|heim|heis|hevc|hevx|hevm|hevs)$/.test(result.format?.tags?.major_brand);
  return result.streams.some(stream => !image || Number(stream.nb_read_packets) !== 1 ||
    Number(stream.nb_frames) > 1);
}

function itemDeliverables(dir, film, g3, review) {
  const missing = [];
  const fp = { master: null, edl: null, delivery: [] };
  for (const [key, relPath] of [['master', MASTER_REL], ['edl', EDL_REL]]) {
    const abs = join(dir, relPath);
    if (isPlainFile(abs)) fp[key] = { path: relPath, sha256: sha256File(abs) };
    else missing.push(relPath);
  }
  try {
    // 缺件或列交付包失败也属于本次演练，必须先识别标记。只读已核实的普通文件。
    const { studio, ...edit } = fp.edl ? JSON.parse(readFileSync(join(dir, EDL_REL), 'utf8')) : {};
    review.simulated ||= edit.cross?.simulated === true ||
      Object.values(studio ?? {}).some(receipt => receipt?.simulated === true);
    const pkg = listDeliveryPackage(dir, { film });
    fp.delivery = pkg.files.map((f) => ({ path: f.path, sha256: sha256File(f.abs), md5: md5File(f.abs) }));
    if (!pkg.files.some((f) => f.path.startsWith('edit/delivery'))) missing.push('edit/delivery*（交付版）');
    if (missing.length > 0) return { status: 'fail', detail: `缺：${missing.join('、')}`, fingerprints: fp };
    // 旧剪辑表也有可执行的 clips，不能根据镜头形状要求已签批旧片补证。
    const legacy = edit.cross === undefined && studio === undefined && (edit.schema === 1 || edit.schema === undefined);
    if (!legacy) {
      if (!g3.ok || g3.covered.get(EDL_REL) !== fp.edl.sha256) throw new Error('剪辑表缺当前 g3 批准');
      const videos = fp.delivery.filter(f => Object.hasOwn(studio ?? {}, f.path) ||
        hasVideoStream(join(dir, f.path)));
      if (!videos.some(f => f.path.startsWith('edit/delivery')))
        throw new Error('缺可读的交付视频');
      const cross = edit.schema === 3 || edit.cross !== undefined ? readVersions(dir,edit) : null;
      for (const file of [fp.master, ...videos]) {
        const verdict = studio?.[file.path];
        if (g3.covered.get(file.path) !== file.sha256) throw new Error(file.path + ' 不是批准版');
        const abs = join(dir, file.path);
        const mix = decodeMix(abs);
        checkStudioContent(verdict, { version: g3.version, sha256: file.sha256, edit: sha256Json(edit),
          mix, after: 1, now: Date.now(),
          versions:cross && readFinal(dir,edit,file,cross) });
        if (cross) file.versions = verdict.versions;
        file.mix = mix;
      }
      if ([fp.edl, fp.master, ...fp.delivery].some(f => sha256File(join(dir, f.path)) !== f.sha256))
        throw new Error('回读期间剪辑表或成片发生变化');
    }
  } catch (error) {
    return { status: 'fail', detail: error.message, fingerprints: fp,
      ...(error.confirmation ? { confirmation:error.confirmation } : {}) };
  }
  return { status: 'pass', fingerprints: fp };
}

function itemReplica(dir, film, { env, configPath }) {
  let root;
  try {
    root = resolveVideoApprovalsDir({ env, configPath });
  } catch (err) {
    return { status: 'fail', detail: `读不到批准副本目录：${err.message}` };
  }
  const codename = String(film.codename ?? '').trim();
  const replicaDir = join(root, codename);
  const filmSide = listAllApprovalFilesInDir(join(dir, 'approvals'), { includeLoose: true });
  const replicaSide = listAllApprovalFilesInDir(replicaDir, { includeLoose: true });
  const problems = [];
  const replicaByName = new Map(replicaSide.map((f) => [f.name, f]));
  for (const f of filmSide) {
    const r = replicaByName.get(f.name);
    if (f.isSymlink || (r && r.isSymlink)) {
      problems.push(`${f.name} 是软链`);
      continue;
    }
    if (!r) {
      problems.push(`副本缺 ${codename}/${f.name}`);
      continue;
    }
    if (!readFileSync(f.path).equals(readFileSync(r.path))) problems.push(`${f.name} 和副本不一致`);
  }
  const filmNames = new Set(filmSide.map((f) => f.name));
  for (const r of replicaSide) {
    if (!filmNames.has(r.name)) problems.push(`片子缺 approvals/${r.name}（副本里有）`);
  }
  if (filmSide.length === 0) problems.push('片子 approvals/ 下没有任何批准文件');
  if (problems.length > 0) return { status: 'fail', detail: problems.join('；') };
  return { status: 'pass', files: filmSide.map((f) => f.name) };
}

function itemLocal(dir, film, g3) {
  try {
    const { files } = listDeliveryPackage(dir, { film });
    const record = readLocalRecord(dir);
    if (!record || record.version !== g3.version) {
      if (!files.length) return { status: 'fail', detail: '交付包为空' };
      return { status: 'not_ready', detail: '当前关卡 3 还没有本机归档记录，请运行 cloud local' };
    }
    const missing = [];
    const mismatch = [];
    for (const { path, abs } of files) {
      const md5 = record.files.get(path);
      if (lstatSync(abs).nlink > 1) mismatch.push(`${path}（硬链接）`);
      else if (!md5) missing.push(path);
      else if (md5 !== md5File(abs)) mismatch.push(`${path}（md5 不一致）`);
      record.files.delete(path);
    }
    for (const path of record.files.keys()) mismatch.push(`${path}（文件缺失）`);
    if (mismatch.length) {
      const detail = [`本机归档核对失败：${mismatch.join('、')}`];
      if (missing.length) detail.push(`缺少记录：${missing.join('、')}`);
      return { status: 'fail', code: 'LOCAL_MISMATCH', detail: detail.join('。') };
    }
    if (missing.length) return { status: 'not_ready', detail: `缺少本机归档记录：${missing.join('、')}`, missing };
    return { status: 'pass', files: files.map((f) => f.path) };
  } catch (err) {
    return { status: 'fail', detail: err.message };
  }
}

function itemCloud(dir, film) {
  let pkg;
  let records;
  try {
    pkg = listDeliveryPackage(dir, { film });
    records = latestCloudRecordByFile(readCloudRecords(dir));
  } catch (err) {
    return { status: 'fail', detail: err.message };
  }
  if (pkg.files.length === 0) return { status: 'fail', detail: '交付包为空' };
  const missing = [];
  const mismatch = [];
  for (const f of pkg.files) {
    const rec = records.get(f.path);
    if (!rec) {
      missing.push(f.path);
      continue;
    }
    const local = md5File(f.abs);
    if (String(rec.md5_readback || '').toLowerCase() !== local || !rec.drive_id) {
      mismatch.push(`${f.path}（云端读回 ${rec.md5_readback || '空'}，本机 ${local}）`);
    }
  }
  if (mismatch.length > 0) return { status: 'fail', code: 'CLOUD_MISMATCH', detail: `云端 md5 和本机不一致：${mismatch.join('、')}` };
  if (missing.length > 0) {
    return { status: 'not_ready', detail: `还没归档到云端：${missing.join('、')}（cloud plan → drive upload → drive get → cloud record）`, missing };
  }
  return { status: 'pass', files: pkg.files.map((f) => f.path) };
}

function nextAcceptNumber(accDir) {
  let max = 0;
  if (existsSync(accDir)) {
    for (const name of readdirSync(accDir)) {
      const m = ACCEPT_RECORD_RE.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return max + 1;
}

function writeExclusive(filePath, text) {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o644);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

export function runAccept(filmDir, { env = process.env, configPath, sessionsClosed = false, write = true } = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const reports = listQcReports(dir);
  const g3 = verifyG3(dir, { env, configPath });
  let coverage;
  let coverageError = null;
  try {
    coverage = listG3CoverageFiles(dir);
  } catch (err) {
    if (!(err instanceof VsError)) throw err;
    coverage = null;
    coverageError = err.message;
  }

  const review = { simulated:film.simulated === true };
  const results = {
    intent: itemIntent(dir),
    g3_signature: coverageError ? { status: 'fail', detail: `列不出关卡 3 要覆盖的文件：${coverageError}` } : itemG3(dir, g3, coverage),
    master_qc: itemMasterQc(dir, reports, g3),
    shot_qc: itemShotQc(dir, reports, g3),
    budget: itemBudget(dir, { env, configPath }),
    pending_orders: itemPendingOrders(dir),
    running_renders: itemRunningRenders(dir),
    sessions_closed: itemSessions(sessionsClosed),
    deliverables: itemDeliverables(dir, film, g3, review),
    replica: itemReplica(dir, film, { env, configPath }),
    cloud: g3.archive === 'local'
      ? { title: '交付包与本机归档记录一致', ...itemLocal(dir, film, g3) }
      : itemCloud(dir, film),
  };
  const items = ACCEPT_ITEMS.map((def) => ({ id: def.id, key: def.key, title: def.title, ...results[def.key] }));
  const failed = items.filter((i) => i.status === 'fail');
  const notReady = items.filter((i) => i.status === 'not_ready');
  const verdict = failed.length > 0 ? 'fail' : notReady.length > 0 ? 'not_ready' : 'pass';
  const code = verdict === 'pass' ? 'ACCEPT_PASS' : verdict === 'fail' ? 'ACCEPT_FAIL' : 'ACCEPT_NOT_READY';
  const exitCode = verdict === 'pass' ? EXIT_CODES.OK : verdict === 'fail' ? EXIT_CODES.CHECK_FAILED : EXIT_CODES.RULE_REJECTED;

  const archiveVerification = {
    archive_mode: g3.ok && g3.archive === 'local' ? 'local' : 'cloud',
    delivery_verified: results.cloud.status === 'pass',
    g3_version: g3.ok ? g3.version : null,
    reclaim_eligible_after_restore_verify: verdict === 'pass' && !(g3.ok && g3.archive === 'local'),
    recovery_index_dir: g3.ok && g3.archive !== 'local' ? recoveryIndexDir(film.codename, { env }) : null,
  };

  const out = {
    ok: verdict === 'pass',
    code,
    verdict,
    exit_code: exitCode,
    codename: film.codename,
    failed: failed.map((i) => i.id),
    not_ready: notReady.map((i) => i.id),
    items,
    archive_verification: archiveVerification,
    record_file: null,
  };

  if (review.simulated) {
    return { ...out, simulated:true, production:false,
      code:code.replace('ACCEPT_', 'REHEARSAL_'), verdict:'rehearsal_'+verdict,
      archive_verification:{ ...archiveVerification, delivery_verified:false,
        reclaim_eligible_after_restore_verify:false, recovery_index_dir:null } };
  }

  // 通过或不通过都是一次结论，写 acceptance/accept-<N>.json（视频对账按 decided_at 认「已有结果」）；未就绪不写。
  if (write && verdict !== 'not_ready') {
    const accDir = join(dir, 'acceptance');
    ensureRealDir(dir, 'acceptance');
    const n = nextAcceptNumber(accDir);
    const recordAbs = join(accDir, `accept-${n}.json`);
    const record = {
      schema: 1,
      codename: film.codename,
      round: n,
      verdict,
      decided_at: new Date().toISOString(),
      g3: g3.ok ? { version: g3.version, approval_file: g3.approval_file, archive: g3.archive || 'cloud' } : null,
      archive_verification: archiveVerification,
      fingerprints: results.deliverables.fingerprints,
      failed: out.failed,
      items: items.map((i) => ({ id: i.id, key: i.key, status: i.status, ...(i.detail ? { detail: i.detail } : {}) })),
    };
    writeExclusive(recordAbs, `${JSON.stringify(record, null, 2)}\n`);
    out.record_file = rel(dir, recordAbs);
  }
  return out;
}

// BUILD 在用户看过「待你看」放大图、回复可以收之后，用这一条写免检记录；记录要随关卡 3 一起签名才生效。
export function writeWaiver(filmDir, { shot, attempt, words } = {}) {
  const dir = resolve(filmDir);
  const cleanShot = String(shot ?? '').trim();
  if (!cleanShot || !/^[A-Za-z0-9._-]+$/.test(cleanShot) || cleanShot === '.' || cleanShot === '..') {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'accept waive 需要 --shot <镜头号>');
  }
  const att = Number(attempt);
  if (!Number.isSafeInteger(att) || att < 1) {
    throw new VsError(EXIT_CODES.ERROR, 'INVALID_ATTEMPT', '--attempt 必须是正整数');
  }
  const cleanWords = String(words ?? '').trim();
  if (!cleanWords || cleanWords === 'true') {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_WORDS', 'accept waive 需要 --words "<用户原话>"');
  }
  // qc/<镜头>/v<N> 每一段都必须是真实目录，免检记录不会被软链带到片子目录外。
  const attDir = ensureRealDir(dir, `qc/${cleanShot}/v${att}`, { create: false }) || join(dir, 'qc', cleanShot, `v${att}`);
  const reportAbs = join(attDir, 'report.json');
  if (!isPlainFile(reportAbs)) {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REPORT_NOT_FOUND', `找不到验片报告：qc/${cleanShot}/v${att}/report.json`);
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportAbs, 'utf8'));
  } catch {
    throw new VsError(EXIT_CODES.CHECK_FAILED, 'REPORT_INVALID', 'report.json 不是合法 JSON');
  }
  if (report?.result !== 'needs_human') {
    throw new VsError(EXIT_CODES.RULE_REJECTED, 'NOT_NEEDS_HUMAN', `这份报告的结论是 ${report?.result ?? '缺失'}，只有 needs_human 才能免检`);
  }
  const items = Array.isArray(report.needs_human) ? report.needs_human : [];
  const waiver = {
    schema: 1,
    shot: cleanShot,
    attempt: att,
    report_sha256: sha256File(reportAbs),
    items,
    words: cleanWords,
    by: 'BUILD',
    created_at: new Date().toISOString(),
  };
  const waiverAbs = join(attDir, WAIVER_FILE);
  // 报告重算过（指纹变了）时旧免检记录作废：改名留底，再按当前报告重写；绑定当前报告的记录不覆盖。
  if (existsSync(waiverAbs) && isPlainFile(waiverAbs)) {
    let old = null;
    try {
      old = JSON.parse(readFileSync(waiverAbs, 'utf8'));
    } catch {
      old = null;
    }
    if (old && String(old.report_sha256 || '').toLowerCase() !== waiver.report_sha256) {
      let n = 1;
      while (existsSync(join(attDir, `waiver-stale-${n}.json`))) n += 1;
      renameSync(waiverAbs, join(attDir, `waiver-stale-${n}.json`));
    }
  }
  try {
    writeExclusive(waiverAbs, `${JSON.stringify(waiver, null, 2)}\n`);
  } catch (err) {
    if (err?.code === 'EEXIST' || err?.code === 'ELOOP') {
      throw new VsError(EXIT_CODES.RULE_REJECTED, 'WAIVER_EXISTS', `免检记录已存在：${rel(dir, waiverAbs)}`);
    }
    throw err;
  }
  return { ok: true, waiver_file: rel(dir, waiverAbs), waiver };
}

// 内容终检不依赖将来才产生的送达、正式批准或归档记录。
export function checkStudioContent(verdict, { version, sha256, edit, after, now, mix, versions }) {
  if ((verdict?.pending !== undefined && (!Array.isArray(verdict.pending) || verdict.pending.length)) ||
      verdict?.fullReplay === false) throw new Error('未决项或完整重播未完成');
  if (versions || verdict?.versions !== undefined) {
    if (!versions || sha256Json(verdict?.versions ?? null) !== sha256Json(versions) ||
        versions.delivery.picture !== sha256 || versions.delivery.mix !== mix ||
        versions.delivery.version !== version || versions.delivery.usage !== 'delivery' ||
        !Array.isArray(verdict.pending) || verdict.pending.length || verdict.fullReplay !== true)
      throw new Error('三版、未决项或完整重播与当前交片不符');
  }
  if (mix !== undefined && verdict?.mix !== mix) throw new Error('实际混音与同版终检不符');
  if (verdict?.role !== 'BUILD' || verdict.result !== 'pass' || verdict.usage !== 'delivery' ||
      verdict.version !== version || verdict.sha256 !== sha256 || verdict.edit !== edit ||
      !Number.isSafeInteger(verdict.at) || verdict.at < after || verdict.at > now) {
    throw new Error('等待当前剪辑的 BUILD 内容终检');
  }
}

// 与 gate request 的分配规则一致。这里只预读，不占用版本，也不改变已签批文件。
export function nextStudioVersion(dir) {
  let version = 0;
  for (const folder of ['approvals', 'approvals/requests']) {
    for (const entry of listGateFilesInDir(join(dir, folder), 'g3', { includeLoose: true }))
      version = Math.max(version, entry.version);
  }
  return version + 1;
}

// 对每份编码后的成片单独取 PCM 摘要，避免把有损压缩与母版按字节比较。
export function decodeMix(file) {
  const media = probeMedia(file);
  if (!media.video || media.audio_tracks !== 1) throw new Error('成片需要画面和一条混音轨');
  const { stdout } = runFfmpegCommand('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-abort_on', 'empty_output_stream', '-i', file,
    '-map', '0:v:0', '-f', 'null', '-', '-map', '0:a:0', '-c:a', 'pcm_s16le',
    '-f', 'hash', '-hash', 'sha256', '-']);
  const mix = /^SHA256=([a-f0-9]{64})$/.exec(stdout.trim())?.[1];
  if (!mix)
    throw new Error('未解出混音');
  return mix;
}

// 先重放分镜定稿与粗剪，再逐份重放交付件。只有引用写进签批剪辑表，观察原件仍留在片内。
function readReview(dir,ref) {
  const plan = JSON.parse(readFileSync(reviewFile(dir,ref.plan)));
  const report = crossReview('report',dir,ref.plan,ref.comparison);
  if (!report.ok || ref.digest !== sha256Json(report))
    throw new Error('缺当前用途完整复看或仍有未决项');
  return { plan,original:report.original };
}

// 迁入版沿用原预演的分段和影片指纹，制作段可比原预演分得更细。
function migratedLength(dir, board, review, fps) {
  const { script, segments } = board.data;
  if (board.source !== 'legacy-migrate' || board.mapped !== true || script.selection?.source !== board.source ||
      board.version !== review.version || board.movie !== review.movie || readFilm(dir).fps !== fps ||
      !Array.isArray(review.segments) || !review.segments.length || !Array.isArray(segments))
    throw new Error('迁入预演版本、指纹或帧率不符');
  let index = 0;
  let cursor = 0;
  const ids = [];
  for (const part of review.segments) {
    const group = [];
    if (part.start_sec !== cursor) throw new Error('迁入预演切点不连续');
    while (index < segments.length && segments[index].preview_segment === part.id) {
      const segment = segments[index++];
      if (segment.start_sec !== cursor || !(segment.end_sec > cursor) || !Array.isArray(segment.ids))
        throw new Error('迁入制作段切点不连续');
      group.push(...segment.ids);
      cursor = segment.end_sec;
    }
    if (!group.length || cursor !== part.end_sec || sha256Json(group) !== sha256Json(part.ids))
      throw new Error('迁入预演与制作段不符');
    ids.push(...group);
  }
  if (index !== segments.length || sha256Json(ids) !== sha256Json(script.shots.map(s => s.id)))
    throw new Error('迁入预演与定稿镜号不符');
  return Math.round(cursor * fps);
}

export function readApprovedPreview(dir, edit) {
  const { preview } = edit.cross;
  const approved = reviewFile(dir,join(preview.folder,'approved.json'));
  const bundle = JSON.parse(readFileSync(approved));
  const script = bundle.script.data;
  const board = JSON.parse(readFileSync(reviewFile(dir,join(preview.folder,'board','board.json'))));
  const migrated = board.source === 'legacy-migrate' && script.migration_preview !== undefined;
  const review = migrated ? script.migration_preview : script.preview;
  const locks = script.selection?.locks;
  if (!review || preview.approved !== sha256File(approved) || (!migrated && (!locks || review.fps !== edit.fps)))
    throw new Error('预演或定稿不符');
  for (const part of ['script','dialogue','frames','segments']) {
    const item = bundle[part];
    if (item.version !== review.version || item.approval?.approved !== true ||
        item.approval.version !== review.version ||
        ((!migrated || item.approval.movie !== undefined) && item.approval.movie !== review.movie) ||
        sha256Json(item.data) !== sha256Json(board.data[part])) throw new Error('预演四份定稿不一致');
  }
  const length = migrated ? migratedLength(dir, board, review, edit.fps) : review.timeline.at(-1).end;
  const revision = edit.cross.revision;
  if (revision !== undefined && sha256Json(revision?.locks ?? null) !== sha256Json(locks ?? null))
    throw Object.assign(new Error('修订超出锁定事实或对白，回原分镜确认'), { confirmation:'film-board' });
  return { bundle, review, locks, length };
}

function readVersions(dir,edit) {
  const { preview,candidate } = edit.cross;
  const { bundle, review, locks, length } = readApprovedPreview(dir, edit);
  const rough = readReview(dir,candidate);
  if (rough.original.usage !== 'candidate') throw new Error('复看用途不是动态粗剪');
  const current = reviewFile(dir,candidate.current);
  const result = JSON.parse(readFileSync(current));
  const source = result.review;
  const ledger = reviewFile(dir,join(dirname(current),result.edl));
  if (!result.complete || source.usage !== 'candidate' || source.version !== rough.original.version ||
      source.sha256 !== rough.original.picture || source.mix !== rough.original.mix ||
      source.fps !== edit.fps || source.edit !== sha256File(ledger) ||
      reviewFile(dir,rough.plan.movie) !== reviewFile(dir,join(dirname(current),result.key,'candidate.mp4')))
    throw new Error('动态粗剪与当前入剪版本不符');
  const checkPlan = (plan,comparison,clips) => {
    if (!Array.isArray(clips) || clips.length !== plan.rows.length || clips.some((clip,i) => {
      const row = plan.rows[i];
      return row.id !== clip.shot || row.start !== clip.start || row.end !== clip.end ||
        row.sha256 !== clip.sha256 || clip.fps !== plan.fps ||
        (row.sourceShot ?? row.id) !== clip.sourceShot;
    })) throw new Error('复核与实际剪辑表的镜号、帧或来源不符');
    const observed = comparison.facts;
    if (locks && (!Array.isArray(observed) || locks.facts.some(f => {
      const event = bundle.script.data.storyChoice.events.find(e => e.id === f.id);
      const where = plan.rows.filter(r => r.id === event?.shot || r.sourceShot === event?.shot);
      const entries = observed.filter(o => o.id === f.id);
      const entry = entries[0];
      return entries.length !== 1 || entry.matches !== true || !entry.evidence?.trim() ||
        !Number.isSafeInteger(entry.frame) || !where.some(r => entry.frame >= r.start && entry.frame < r.end);
    }))) throw new Error('锁定事实缺对照或仍有偏差');
    // 没有选稿锁的迁入版直接对照定稿整句，重复台词也要逐次核对。
    const dialogueMatches = locks
      ? locks.lines.every(l => plan.lines.some(c => c.id === l.id && c.speaker === l.speaker && c.text === l.text))
      : bundle.dialogue.data.length === plan.lines.length && bundle.dialogue.data.every((line, i) =>
          line.speaker === plan.lines[i].speaker && line.text === plan.lines[i].text);
    if (plan.approved !== preview.approved || plan.fps !== edit.fps || plan.rows.at(-1).end !== length ||
        !dialogueMatches)
      throw new Error('复核漏掉定稿或锁定台词');
  };
  checkPlan(rough.plan,candidate.comparison,JSON.parse(readFileSync(ledger)));
  const movie = reviewFile(dir,join(preview.folder,'board','preview.mp4'));
  if (review.movie !== sha256File(movie) || review.movie === rough.original.picture)
    throw new Error('预演不能顶替粗剪');
  return { preview:{ version:review.version,picture:review.movie,mix:decodeMix(movie),approved:preview.approved },
    candidate:{ ...rough.original,edl:source.edit },checkPlan };
}

function readFinal(dir,edit,file,{ preview,candidate,checkPlan }) {
  const ref = edit.cross.finals[file.path];
  const { plan,original } = readReview(dir,ref);
  if (original.usage !== 'delivery') throw new Error('精修不能使用候选用途的复看');
  checkPlan(plan,ref.comparison,edit.clips);
  if (plan.movie !== file.path || original.picture === preview.picture || original.picture === candidate.picture ||
      plan.cut !== sha256Json(edit.clips)) throw new Error('精修须独立核对实际入剪表和交付件');
  return { preview,candidate,delivery:original };
}
