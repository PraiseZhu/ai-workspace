import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  planArchive,
  restoreFromRecoveryIndex,
  verifyArchiveManifest,
} from '../lib/archive-verify.mjs';
import { readFilm, readJsonFile, readShots } from '../lib/film.mjs';
import { EXIT_CODES, VsError, expandHome, parseCliArgs } from '../lib/paths.mjs';
import {
  GB,
  acquireStorageReservation,
  checkStoragePreflight,
  listStorageReservations,
  probeVolume,
  releaseStorageReservation,
  storageOptionsFromFlags,
} from '../lib/storage-preflight.mjs';
import { executeReclaim, previewReclaim } from '../lib/storage-reclaim.mjs';

export const summary =
  '工作卷空间预检/预留、归档区分与独立恢复验证、验收后工作副本预览与幂等回收';
export const usage = [
  'vs.mjs storage check --film <目录> [--op <动作>] [--est-gb <GB>|--est-bytes <B>] [--min-free-gb <GB>] [--storage-policy <文件>] [--json]',
  'vs.mjs storage reserve --film <目录> --task-key <键> [--op <动作>] [--est-gb <GB>|--est-bytes <B>] [--min-free-gb <GB>] [--storage-policy <文件>] [--allow-volume-switch] [--json]',
  'vs.mjs storage release --task-key <键> [--reason completed|abnormal] [--json]',
  'vs.mjs storage status [--film <目录>] [--json]',
  'vs.mjs storage archive-plan --film <目录> [--kind delivery|project] [--existing-remote <文件>] [--unknown-uploads <文件>] [--json]',
  'vs.mjs storage archive-verify --film <目录> --manifest <清单.json> [--readback-dir <目录>] [--remote-state <文件>] [--offline] [--no-write-index] [--json]',
  'vs.mjs storage restore --index <恢复索引.json> --target <目录> [--readback-dir <目录>] [--remote-state <文件>] [--offline] [--json]',
  'vs.mjs storage reclaim-preview --film <目录> --index <恢复索引.json> [--readback-dir <目录>] [--remote-state <文件>] [--other-films <目录,...>] [--root-kind <类型>] [--json]',
  'vs.mjs storage reclaim-exec --film <目录> --plan <预览.json> --index <恢复索引.json> --approve-reclaim [--readback-dir <目录>] [--remote-state <文件>] [--other-films <目录,...>] [--root-kind <类型>] [--json]',
].join('\n');

function print(asJson, data, line) {
  process.stdout.write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `${line}\n`);
}

function readOptionalJson(rawPath, env) {
  if (!rawPath || typeof rawPath !== 'string') return undefined;
  return JSON.parse(readFileSync(resolve(expandHome(rawPath, env)), 'utf8'));
}

function splitCsv(raw, env) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items
    .flatMap((v) => String(v).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => expandHome(s, env));
}

function deriveFilmEstimateContext(filmDir, flags) {
  const ctx = {};
  if (flags.step) ctx.step = flags.step;
  if (flags.preview) ctx.preview = true;
  if (!filmDir) return ctx;
  const dir = resolve(filmDir);
  let film = null;
  if (existsSync(join(dir, 'film.json'))) {
    try {
      film = readFilm(dir);
    } catch {
      film = null;
    }
  }
  const parseRes = (resStr) => {
    const m = /^(\d+)x(\d+)$/i.exec(String(resStr || '').trim());
    return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
  };
  if (film) {
    const r = parseRes(film.resolution);
    if (r) {
      ctx.width = r.width;
      ctx.height = r.height;
    } else {
      if (Number.isFinite(Number(film.width)) && Number(film.width) > 0) ctx.width = Number(film.width);
      if (Number.isFinite(Number(film.height)) && Number(film.height) > 0) ctx.height = Number(film.height);
    }
    if (Number.isFinite(Number(film.fps)) && Number(film.fps) > 0) ctx.fps = Number(film.fps);
  }
  let shots = [];
  if (existsSync(join(dir, 'shots.json'))) {
    try {
      shots = readShots(dir);
    } catch {
      shots = [];
    }
  }
  if (shots.length > 0) {
    ctx.shotCount = shots.length;
    const op = String(flags.op || '').trim().toLowerCase();
    const targetShot = flags.shot ? shots.find((s) => s.id === flags.shot) : null;
    const shotDuration = (s) => {
      if (Number.isFinite(Number(s?.duration_sec)) && Number(s.duration_sec) > 0) return Number(s.duration_sec);
      if (Number.isFinite(Number(s?.start_sec)) && Number.isFinite(Number(s?.end_sec)) && Number(s.end_sec) > Number(s.start_sec)) {
        return Number(s.end_sec) - Number(s.start_sec);
      }
      return 0;
    };
    if (targetShot) {
      const dur = shotDuration(targetShot);
      if (dur > 0) {
        ctx.durationSec = dur;
        ctx.frameCount = Math.max(1, Math.round(dur * (ctx.fps || 24)));
      }
    } else if (op === 'render') {
      const maxDur = shots.reduce((m, s) => Math.max(m, shotDuration(s)), 0);
      if (maxDur > 0) {
        ctx.durationSec = maxDur;
        ctx.frameCount = Math.max(1, Math.round(maxDur * (ctx.fps || 24)));
      }
    } else if (op === 'assemble' || op === 'preview') {
      const totalDur = shots.reduce((sum, s) => sum + shotDuration(s), 0);
      if (totalDur > 0) {
        ctx.durationSec = totalDur;
        ctx.frameCount = Math.max(1, Math.round(totalDur * (ctx.fps || 24)));
      }
    }
  }
  const edlPath = join(dir, 'edit', 'edl.json');
  if (String(flags.op || '').trim().toLowerCase() === 'assemble' && existsSync(edlPath)) {
    try {
      const edl = readJsonFile(edlPath, '剪辑表 edl.json');
      const r = parseRes(edl.resolution);
      if (r) {
        ctx.width = r.width;
        ctx.height = r.height;
      }
      if (Number.isFinite(Number(edl.fps)) && Number(edl.fps) > 0) ctx.fps = Number(edl.fps);
      if (Array.isArray(edl.clips) && edl.clips.length > 0) {
        let inputBytes = 0;
        for (const c of edl.clips) {
          if (typeof c?.file === 'string') {
            const p = resolve(dir, c.file);
            try {
              const st = lstatSync(p);
              if (st.isFile()) inputBytes += st.size;
            } catch {
              // ignore missing clip
            }
          }
        }
        if (inputBytes > 0) ctx.inputBytes = inputBytes;
      }
    } catch {
      // ignore invalid edl during preflight hint
    }
  }
  return ctx;
}

export async function run(argv, ctx = {}) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }

  const { flags, positionals } = parseCliArgs(rest, {
    booleanFlags: [
      'json',
      'help',
      'allow-volume-switch',
      'offline',
      'no-write-index',
      'approve-reclaim',
    ],
  });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (positionals.length > 0) {
    throw new VsError(
      EXIT_CODES.ERROR,
      'UNEXPECTED_POSITIONAL_ARGS',
      `storage ${sub} 不接受多余位置参数：${positionals.join(' ')}（布尔开关请裸写，不要在后面传值）`,
    );
  }

  const asJson = Boolean(flags.json || ctx.json);
  const env = ctx.env || process.env;
  const filmDir = flags.film ? expandHome(flags.film, env) : null;

  if (sub === 'check') {
    if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'storage check 需要 --film <目录>');
    const res = checkStoragePreflight(filmDir, {
      ...storageOptionsFromFlags(flags, env),
      filmDir,
      operation: flags.op || 'manual',
      estimateContext: deriveFilmEstimateContext(filmDir, flags),
      taskKey: flags['task-key'] || null,
      throwOnReject: true,
    });
    print(
      asJson,
      res,
      `STORAGE_OK vol=${res.volume.volume_id} avail=${(res.effective_available_bytes / GB).toFixed(2)}GB est=${(res.estimate.estimated_bytes / GB).toFixed(2)}GB floor=${(res.policy.min_free_bytes / GB).toFixed(2)}GB`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'reserve') {
    if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'storage reserve 需要 --film <目录>');
    const hasExplicitPid = flags.pid !== undefined;
    let parsedPid = process.pid;
    if (hasExplicitPid) {
      const rawPid = String(flags.pid).trim();
      if (!/^[1-9]\d*$/.test(rawPid) || !Number.isSafeInteger(Number(rawPid))) {
        throw new VsError(EXIT_CODES.ERROR, 'INVALID_PID', `--pid 必须是正整数进程号，收到：${String(flags.pid)}`);
      }
      parsedPid = Number(rawPid);
    }
    const res = acquireStorageReservation(filmDir, {
      ...storageOptionsFromFlags(flags, env),
      filmDir,
      taskKey: flags['task-key'],
      filmCodename: flags.codename || '',
      operation: flags.op || 'manual',
      estimateContext: deriveFilmEstimateContext(filmDir, flags),
      allowVolumeSwitch: Boolean(flags['allow-volume-switch']),
      lifecycle: hasExplicitPid ? 'process' : 'manual_hold',
      pid: parsedPid,
    });
    print(
      asJson,
      res,
      `STORAGE_RESERVED key=${res.reservation.task_key} id=${res.reservation.reservation_id} est=${(res.reservation.estimated_bytes / GB).toFixed(2)}GB reused=${res.reused}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'release') {
    let parsedPid = process.pid;
    if (flags.pid !== undefined) {
      const rawPid = String(flags.pid).trim();
      if (!/^[1-9]\d*$/.test(rawPid) || !Number.isSafeInteger(Number(rawPid))) {
        throw new VsError(EXIT_CODES.ERROR, 'INVALID_PID', `--pid 必须是正整数进程号，收到：${String(flags.pid)}`);
      }
      parsedPid = Number(rawPid);
    }
    const res = releaseStorageReservation(flags['task-key'], {
      env,
      reason: flags.reason || 'completed',
      pid: parsedPid,
      reservationId: flags['reservation-id'] || null,
      ownerToken: flags['owner-token'] || null,
    });
    print(asJson, res, `STORAGE_RELEASED key=${flags['task-key']} released=${res.released}`);
    return EXIT_CODES.OK;
  }

  if (sub === 'status') {
    const volume = filmDir ? probeVolume(filmDir, { env }) : null;
    const list = listStorageReservations({
      env,
      volumeId: volume?.volume_id,
      poolId: volume?.pool_id,
    });
    const out = { ok: true, volume, ...list };
    print(
      asJson,
      out,
      `STORAGE_STATUS reservations=${list.count}${volume ? ` vol=${volume.volume_id} free=${(volume.effective_free_bytes / GB).toFixed(2)}GB` : ''}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'archive-plan') {
    if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'storage archive-plan 需要 --film <目录>');
    const res = planArchive(filmDir, {
      kind: flags.kind || 'delivery',
      env,
      existingRemoteObjects: readOptionalJson(flags['existing-remote'], env),
      unknownUploads: readOptionalJson(flags['unknown-uploads'], env),
    });
    print(
      asJson,
      res,
      `ARCHIVE_PLAN kind=${res.archive_kind} mode=${res.archive_mode} eligible=${res.eligible.length} retained_local=${res.retained_local.length}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'archive-verify') {
    if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'storage archive-verify 需要 --film <目录>');
    const res = verifyArchiveManifest(filmDir, {
      manifestPath: flags.manifest ? expandHome(flags.manifest, env) : undefined,
      readbackDir: flags['readback-dir'] ? expandHome(flags['readback-dir'], env) : undefined,
      remoteStatePath: flags['remote-state'] ? expandHome(flags['remote-state'], env) : undefined,
      networkAvailable: !flags.offline,
      writeIndex: !flags['no-write-index'],
      storage: storageOptionsFromFlags(flags, env),
      env,
    });
    print(
      asJson,
      res,
      `${res.code} verified=${res.verified_count} failures=${res.failure_count}${res.detached_index_path ? ` index=${res.detached_index_path}` : ''}`,
    );
    return res.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
  }

  if (sub === 'restore') {
    if (!flags.index) throw new VsError(EXIT_CODES.ERROR, 'MISSING_INDEX', 'storage restore 需要 --index <恢复索引.json>');
    if (!flags.target) throw new VsError(EXIT_CODES.ERROR, 'MISSING_TARGET', 'storage restore 需要 --target <目录>');
    const res = restoreFromRecoveryIndex({
      indexPath: expandHome(flags.index, env),
      targetDir: expandHome(flags.target, env),
      readbackDir: flags['readback-dir'] ? expandHome(flags['readback-dir'], env) : undefined,
      remoteStatePath: flags['remote-state'] ? expandHome(flags['remote-state'], env) : undefined,
      networkAvailable: !flags.offline,
      storage: storageOptionsFromFlags(flags, env),
      env,
    });
    print(
      asJson,
      res,
      `${res.code} restored=${res.restored_count} logical_bytes=${res.restored_logical_bytes} remote_unchanged=${res.remote_unchanged}`,
    );
    return res.ok ? EXIT_CODES.OK : EXIT_CODES.CHECK_FAILED;
  }

  if (sub === 'reclaim-preview') {
    if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'storage reclaim-preview 需要 --film <目录>');
    const res = previewReclaim(filmDir, {
      indexPath: flags.index ? expandHome(flags.index, env) : undefined,
      readbackDir: flags['readback-dir'] ? expandHome(flags['readback-dir'], env) : undefined,
      remoteStatePath: flags['remote-state'] ? expandHome(flags['remote-state'], env) : undefined,
      networkAvailable: !flags.offline,
      otherFilmDirs: splitCsv(flags['other-films'], env),
      rootKind: flags['root-kind'],
      env,
    });
    print(
      asJson,
      res,
      `RECLAIM_PREVIEW plan=${res.plan_id} candidates=${res.candidate_count} skipped=${res.skipped_count} logical_bytes=${res.total_candidate_logical_bytes}`,
    );
    return EXIT_CODES.OK;
  }

  if (sub === 'reclaim-exec') {
    if (!filmDir) throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'storage reclaim-exec 需要 --film <目录>');
    const approveTokens = rest.filter((tok) => tok === '--approve-reclaim' || tok.startsWith('--approve-reclaim='));
    if (approveTokens.length > 1 || approveTokens.some((tok) => tok !== '--approve-reclaim')) {
      throw new VsError(
        EXIT_CODES.ERROR,
        'INVALID_APPROVE_FLAG',
        '--approve-reclaim 只接受单次裸开关，禁止重复或传 --approve-reclaim=<值>',
      );
    }
    const res = executeReclaim(filmDir, {
      planPath: flags.plan ? expandHome(flags.plan, env) : undefined,
      indexPath: flags.index ? expandHome(flags.index, env) : undefined,
      approveReclaim: flags['approve-reclaim'] === true && approveTokens.length === 1,
      readbackDir: flags['readback-dir'] ? expandHome(flags['readback-dir'], env) : undefined,
      remoteStatePath: flags['remote-state'] ? expandHome(flags['remote-state'], env) : undefined,
      networkAvailable: !flags.offline,
      otherFilmDirs: splitCsv(flags['other-films'], env),
      rootKind: flags['root-kind'],
      env,
    });
    print(
      asJson,
      res,
      `${res.code} reclaimed=${res.reclaimed_count} already=${res.already_reclaimed_count} skipped=${res.skipped_count} logical_bytes=${res.logical_bytes_reclaimed} volume_delta_bytes=${res.volume_free_delta_bytes}`,
    );
    return EXIT_CODES.OK;
  }

  throw new VsError(
    EXIT_CODES.ERROR,
    'UNKNOWN_SUBCOMMAND',
    `storage 不支持子动作：${sub}（支持 check|reserve|release|status|archive-plan|archive-verify|restore|reclaim-preview|reclaim-exec）`,
  );
}
