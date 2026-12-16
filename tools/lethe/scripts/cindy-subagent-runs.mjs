// Cindy 更新重启前，会在 4 秒内逐条读 pi-agent-home/runtime/pi-subagent-runs 下的子代理记录，
// 确认没有子代理还在跑。记录一多（2026-10-14 有 253 条）Cindy 一忙就读不完，更新被取消
// （subagent_reclaim_unconfirmed）；卡住的记录（2026-10-12）则让检查永远不过。
// 这里把该目录保持在很少几条：只移到同级 pi-subagent-runs-archive，不删记录，也不改 Cindy。
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';

export const CINDY_USER_DATA = join(homedir(), 'Library', 'Application Support', 'Cindy');
export const KEEP_RECENT = 20;
const DAY_MS = 86_400_000, STUCK_MS = 3_600_000, RELOCATED_WINDOW_MS = 7 * DAY_MS;
const TERMINAL = new Set(['completed', 'failed', 'stopped']);
const ACTIVE = new Set(['queued', 'running']);
const runsRootOf = base => join(base, 'pi-agent-home', 'runtime', 'pi-subagent-runs');
const subdirs = (parent, { dot = false } = {}) => readdirSync(parent, { withFileTypes: true })
  .filter(e => e.isDirectory() && (dot || !e.name.startsWith('.'))).map(e => e.name).sort();
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function selectStatus(runDir) {
  try {
    const status = JSON.parse(readFileSync(join(runDir, 'status.json'), 'utf8'));
    return (TERMINAL.has(status.state) || ACTIVE.has(status.state)) && Number.isFinite(status.updatedAt) ? status : null;
  } catch { return null; }
}

// Cindy 换了存放位置时，旧位置会一直是空的，整理就悄悄失效；只认最近 7 天有新记录的其它位置。
function selectRelocatedRoots(userData, now) {
  const found = [];
  const readable = parent => { try { return subdirs(parent, { dot: true }); } catch { return []; } };
  for (const first of readable(userData)) {
    for (const base of [join(userData, first), ...readable(join(userData, first)).map(d => join(userData, first, d))]) {
      const root = runsRootOf(base);
      if (!existsSync(root)) continue;
      const recent = subdirs(root).flatMap(s => subdirs(join(root, s)).map(r => selectStatus(join(root, s, r))))
        .filter(s => s && now - s.updatedAt < RELOCATED_WINDOW_MS).length;
      if (recent) found.push({ label: relative(userData, base).replace(/\\/g, '/'), recent });
    }
  }
  return found;
}

/**
 * Plan only, never writes. `daily` also moves finished runs older than a day and
 * empty session folders; otherwise only an overfull folder and stuck runs are handled.
 * Never throws: an unexpected layout becomes a problem line instead of blocking the
 * worktree cleanup that shares this schedule.
 */
export function planSubagentMaintenance({ userData = CINDY_USER_DATA, now = Date.now(), daily = true } = {}) {
  const source = runsRootOf(userData);
  const plan = { source, archiveRoot: `${source}-archive`, moves: [], emptyRoots: [], remaining: 0, problems: [] };
  try {
    if (!existsSync(join(userData, 'pi-agent-home', 'runtime'))) {
      plan.problems.push('找不到 Cindy 的子代理目录，可能是 Cindy 改了存放位置；本轮没有整理子代理记录。');
      return plan;
    }
    for (const r of selectRelocatedRoots(userData, now)) plan.problems.push(`Cindy 在新位置 ${r.label} 也写了子代理记录（最近 7 天 ${r.recent} 条），自动整理没有覆盖那里，需要更新整理规则。`);
    if (!existsSync(source)) return plan;
    const finished = [], sessions = [];
    let unreadable = 0, stuckAlive = 0;
    for (const session of subdirs(source)) {
      const runs = subdirs(join(source, session));
      sessions.push({ session, runs });
      for (const run of runs) {
        const path = join(source, session, run), status = selectStatus(path);
        if (!status) {
          // A launch writes status.json right after creating the folder; only an old one is a format problem.
          if (now - lstatSync(path).birthtimeMs >= STUCK_MS) unreadable++;
          continue;
        }
        const age = now - status.updatedAt;
        if (TERMINAL.has(status.state)) {
          if (daily && age >= DAY_MS) plan.moves.push({ session, run, reason: 'old', updatedAt: status.updatedAt });
          else finished.push({ session, run, reason: 'crowded', updatedAt: status.updatedAt });
        } else if (age >= STUCK_MS) {
          // A live runner refreshes updatedAt every few seconds; an hour of silence with no process is a dead launch.
          if (Number.isSafeInteger(status.runnerPid) && pidAlive(status.runnerPid)) stuckAlive++;
          else plan.moves.push({ session, run, reason: 'stuck', updatedAt: status.updatedAt });
        }
      }
    }
    plan.moves.push(...finished.sort((a, b) => b.updatedAt - a.updatedAt).slice(KEEP_RECENT));
    const moving = new Set(plan.moves.map(m => `${m.session}/${m.run}`));
    for (const { session, runs } of sessions) {
      const root = join(source, session);
      if (daily && now - lstatSync(root).birthtimeMs >= DAY_MS && readdirSync(root).length === runs.length && runs.every(r => moving.has(`${session}/${r}`))) plan.emptyRoots.push(session);
    }
    plan.remaining = sessions.reduce((n, s) => n + s.runs.length, 0) - plan.moves.length;
    if (unreadable) plan.problems.push(`有 ${unreadable} 条子代理记录读不懂，可能是 Cindy 改了记录格式；没有移动它们，需要更新整理规则。`);
    if (stuckAlive) plan.problems.push(`有 ${stuckAlive} 条子代理记录超过 1 小时没更新、进程却还在，可能卡住了；它会挡住 Cindy 更新，需要你看一下。`);
    if (plan.remaining > KEEP_RECENT * 2) plan.problems.push(`整理后仍有 ${plan.remaining} 条子代理记录留在 Cindy 的检查目录里，更新可能再次超时。`);
  } catch (error) {
    plan.problems.push(`子代理记录检查出错：${error.message}`);
  }
  return plan;
}

export const problemSignature = plan => plan.problems.length ? createHash('sha256').update(plan.problems.join('\n')).digest('hex') : null;

/** Worth waking the schedule for: something to move, or a problem the user has not been told about yet. */
export const subagentNeedsRun = (plan, notifiedSignature) =>
  plan.moves.length > 0 || plan.emptyRoots.length > 0 || (plan.problems.length > 0 && problemSignature(plan) !== notifiedSignature);

export function applySubagentMaintenance(plan) {
  const done = { old: 0, crowded: 0, stuck: 0, roots: 0, failed: [] };
  for (const m of plan.moves) {
    const from = join(plan.source, m.session, m.run), to = join(plan.archiveRoot, m.session, m.run);
    try {
      // Re-read right before the move: a run that changed since planning stays where Cindy can see it.
      const status = selectStatus(from), expectFinished = m.reason !== 'stuck';
      if (!status || status.updatedAt !== m.updatedAt || TERMINAL.has(status.state) !== expectFinished) throw new Error('记录刚有变化，留到下次');
      if (existsSync(to)) throw new Error('归档里已有同名记录');
      mkdirSync(join(plan.archiveRoot, m.session), { recursive: true, mode: 0o700 });
      renameSync(from, to);
      done[m.reason]++;
    } catch (error) {
      done.failed.push(`${m.run.slice(0, 8)}（${error.message}）`);
    }
  }
  for (const session of plan.emptyRoots) {
    const root = join(plan.source, session);
    try {
      mkdirSync(join(plan.archiveRoot, session), { recursive: true, mode: 0o700 });
      rmdirSync(root); // fails rather than losing anything if Cindy wrote into it meanwhile
      done.roots++;
    } catch (error) {
      if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) done.failed.push(`${session.slice(0, 8)}（${error.message}）`);
    }
  }
  return done;
}

export function renderSubagentMaintenance(plan, done = null) {
  const lines = [];
  const count = reason => done ? done[reason] : plan.moves.filter(m => m.reason === reason).length;
  const moved = count('old') + count('crowded') + count('stuck');
  if (moved) {
    const parts = [['old', '结束超过 1 天'], ['crowded', '当天太多'], ['stuck', '卡住']].filter(([r]) => count(r)).map(([r, text]) => `${text} ${count(r)} 条`);
    lines.push(`${done ? '已把' : '预计把'} ${moved} 条 Cindy 子代理记录移到归档（${parts.join('、')}），避免 Cindy 更新前的检查超时。`);
  }
  if (count('stuck')) lines.push(`卡住的 ${count('stuck')} 条记录进程早已不在，不移走会让 Cindy 更新一直失败。`);
  if (done?.failed.length) lines.push(`有 ${done.failed.length} 项子代理记录没整理成：${done.failed.slice(0, 3).join('；')}`);
  return [...lines, ...plan.problems];
}
