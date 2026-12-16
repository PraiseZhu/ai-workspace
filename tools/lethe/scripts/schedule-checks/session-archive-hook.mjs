import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { listLocalArchives, recordLocalArchiveCandidates } from '../archive-gate.mjs';
import { loadFleetConfig } from '../fleet-sweeper.mjs';
import { listArchivedSessionCleanups, toSweeperPath } from '../merged-cleanup.mjs';

const ARCHIVE_RETRY_MS = 30 * 60_000;
const isArchiveLine = (line) => line.startsWith('ARCHIVE_SESSION|');

export function runSessionArchiveHook({ legacyHook, list = listLocalArchives, listArchivedCleanups = () => [], run = spawnSync, stateDir, nowMs = Date.now() } = {}) {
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
  let candidates = [...legacyCandidates, ...local];
  if (candidates.length) {
    try { candidates = recordLocalArchiveCandidates(stateDir, candidates, nowMs, { retryMs: ARCHIVE_RETRY_MS }); }
    catch (error) {
      errors.push(`会话候选登记失败：${error.message}`);
      candidates = [];
    }
  }
  const output = [...otherLines, ...candidates, ...archivedCleanups];
  return {
    status: legacyWork || candidates.length || archivedCleanups.length ? 0 : errors.length > legacyErrorCount ? 1 : 2,
    stdout: output.length ? `${output.join('\n')}\n` : '',
    stderr: errors.length ? `${errors.join('\n')}\n` : '',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.env.PATH = toSweeperPath({ path: process.env.PATH });
    const { stateDir } = loadFleetConfig();
    const result = runSessionArchiveHook({ legacyHook: process.argv[2], stateDir, listArchivedCleanups: () => listArchivedSessionCleanups() });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.status;
  } catch (error) {
    process.stderr.write(`会话归档前置检查失败：${error.message}\n`);
    process.exitCode = 1;
  }
}
