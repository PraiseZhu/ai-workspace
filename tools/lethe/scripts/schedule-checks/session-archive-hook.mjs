import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { listLocalArchives, recordLocalArchiveCandidates } from '../archive-gate.mjs';
import { loadFleetConfig } from '../fleet-sweeper.mjs';
import { listArchivedSessionCleanups, toSweeperPath } from '../merged-cleanup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEDULE_PRUNE_SCRIPT = join(HERE, '..', 'schedule-prune.mjs');
const ARCHIVE_RETRY_MS = 30 * 60_000;
const isArchiveLine = (line) => line.startsWith('ARCHIVE_SESSION|');

function runDailySchedulePruneSubprocess({ stateDir, run = spawnSync } = {}) {
  const args = [SCHEDULE_PRUNE_SCRIPT, '--daily'];
  if (stateDir) args.push('--state-dir', stateDir);
  const res = run(process.execPath, args, { encoding: 'utf8', timeout: 240_000, maxBuffer: 8 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error((res.stderr || `退出码 ${res.status}`).trim() || 'schedule-prune 执行失败');
  }
  return JSON.parse(res.stdout || '{}');
}

export function runSessionArchiveHook({
  legacyHook,
  list = listLocalArchives,
  listArchivedCleanups = () => [],
  schedulePrune = null,
  run = spawnSync,
  stateDir,
  nowMs = Date.now(),
} = {}) {
  const result = legacyHook
    ? run(process.execPath, [legacyHook], { encoding: 'utf8', timeout: 180_000, maxBuffer: 8 * 1024 * 1024 })
    : { status: 2 };
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 2) return { ...result, status: result.status ?? 1 };
  const legacyLines = (result.stdout ?? '').split(/\r?\n/).filter(Boolean);
  const legacyCandidates = legacyLines.filter(isArchiveLine);
  const otherLines = legacyLines.filter((line) => !isArchiveLine(line));
  const legacyWork = result.status === 0 &&
    (!legacyCandidates.length || otherLines.some((line) => line !== 'CINDY_PRECHECK_OK'));
  const errors = result.stderr ? [result.stderr.trimEnd()] : [];
  const legacyErrorCount = errors.length;
  let local = [];
  try { local = list({ nowMs }); }
  catch (error) { errors.push(`会话归档前置检查失败：${error.message}`); }
  let archivedCleanups = [];
  try { archivedCleanups = listArchivedCleanups(); }
  catch (error) { errors.push(`已归档会话分支前置检查失败：${error.message}`); }
  let pruneLines = [];
  let pruneWake = false;
  if (typeof schedulePrune === 'function') {
    try {
      const pruneRes = schedulePrune({ stateDir, nowMs, daily: true });
      if (pruneRes?.shouldWake || pruneRes?.batches?.length || pruneRes?.newPaused?.length) {
        pruneWake = true;
        const delCount = pruneRes.totalToDelete ?? (pruneRes.batches || []).reduce((s, b) => s + (b.count ?? b.schedule_ids?.length ?? 0), 0);
        const pausedCount = pruneRes.newPaused?.length ?? 0;
        pruneLines = [`SCHEDULE_PRUNE|delete=${delCount}|paused=${pausedCount}`];
      }
      for (const devErr of pruneRes?.deviceErrors || []) {
        errors.push(`定时清理读库失败（${devErr.device}）：${devErr.error}`);
      }
    } catch (error) {
      errors.push(`定时清理前置检查失败：${error.message}`);
    }
  }
  let candidates = [...legacyCandidates, ...local];
  if (candidates.length) {
    try { candidates = recordLocalArchiveCandidates(stateDir, candidates, nowMs, { retryMs: ARCHIVE_RETRY_MS }); }
    catch (error) {
      errors.push(`会话候选登记失败：${error.message}`);
      candidates = [];
    }
  }
  const output = [...otherLines, ...candidates, ...archivedCleanups, ...pruneLines];
  return {
    status: legacyWork || candidates.length || archivedCleanups.length || pruneWake ? 0 : errors.length > legacyErrorCount ? 1 : 2,
    stdout: output.length ? `${output.join('\n')}\n` : '',
    stderr: errors.length ? `${errors.join('\n')}\n` : '',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.env.PATH = toSweeperPath({ path: process.env.PATH });
    const argv = process.argv.slice(2);
    const withSchedulePrune = argv.includes('--with-schedule-prune');
    const legacyHook = argv.find((arg) => !arg.startsWith('--'));
    const { stateDir } = loadFleetConfig();
    const result = runSessionArchiveHook({
      legacyHook,
      stateDir,
      listArchivedCleanups: () => listArchivedSessionCleanups(),
      schedulePrune: withSchedulePrune
        ? ({ stateDir: dir }) => runDailySchedulePruneSubprocess({ stateDir: dir })
        : null,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.status;
  } catch (error) {
    process.stderr.write(`会话归档前置检查失败：${error.message}\n`);
    process.exitCode = 1;
  }
}
