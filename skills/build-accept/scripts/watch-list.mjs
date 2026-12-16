#!/usr/bin/env node
// 从 approve-exec 的现读结果生成会话看护名单。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain, parseArgs } from '../../approve-exec/scripts/lib/common.mjs';

const RECONCILE = fileURLToPath(new URL('../../approve-exec/scripts/reconcile.mjs', import.meta.url));
const INACTIVE_STAGES = new Set(['merged', 'closed', 'not_started']);
// reconcile 对没有章程的 root 记这一条原因，属于正常跳过；其余 skipped 都是读取失败，不能当作「没有会话」。
const NO_CHARTER = '评论中未读到有效运行章程';

const LEAD_ROUTE = 'praise-decide';

const sessionId = (address) => String(address ?? '').split('::').at(-1);
const deviceOf = (address) => (String(address ?? '').includes('::') ? String(address).split('::')[0] : null);
// 执行会话的派发记录只存会话 id；与 reconcile-tick.py 一致，缺设备时视为和 lead 在同一台电脑。
const ownerAddress = (session, leadSession) => {
  const raw = String(session);
  if (raw.includes('::')) return raw;
  const device = deviceOf(leadSession);
  return device ? `${device}::${raw}` : raw;
};

function reject(message) {
  throw new Error(message);
}

function isDirectRun(run) {
  const [child] = Array.isArray(run?.children) ? run.children : [];
  return Boolean(
    run?.root
    && Array.isArray(run.children)
    && run.children.length === 1
    && child?.ref?.toLowerCase() === String(run.root).toLowerCase()
    && child.session
    && sessionId(run.lead_session) === String(child.session),
  );
}

// lead 的进展指纹：任一子 issue 的阶段或起点变化，lead 条目的幂等键就跟着变。
function runProgress(run) {
  const children = (run.children ?? []).map((c) => `${c?.ref ?? ''}:${c?.stage ?? ''}:${c?.since ?? ''}`).sort();
  return children.join(',');
}

export function buildWatchList(reconcileResult) {
  if (!reconcileResult || !Array.isArray(reconcileResult.runs)) reject('reconcile 输出缺少 runs 数组');
  const skipped = reconcileResult.skipped ?? [];
  if (!Array.isArray(skipped)) reject('reconcile 输出的 skipped 不是数组');
  const failed = skipped.filter((s) => s?.reason !== NO_CHARTER);
  if (failed.length) {
    reject(`reconcile 有 ${failed.length} 个 root 读取失败，名单不完整：${failed.map((s) => `${s?.root ?? s?.owner ?? '未知'}：${s?.reason ?? '无原因'}`).join('；')}`);
  }

  const sessions = [];
  const seen = new Set();
  // device：get_task_digest、control_session 等跨电脑调用的目标设备；route：恢复时设回的派工路由（null 表示以 get_task_digest 的 last_route_change 旧路线为准）；
  // key：幂等键。执行会话按自己的阶段和起点，lead 按整个 run 各子 issue 的阶段和起点；这些变化后才会再次处理。
  const add = ({ progress, ...entry }) => {
    if (!entry.address || seen.has(entry.address)) return;
    seen.add(entry.address);
    sessions.push({
      ...entry,
      device: deviceOf(entry.address),
      key: `${entry.address}|${entry.ref}|${entry.stage}|${progress ?? entry.since ?? ''}`,
    });
  };

  for (const run of reconcileResult.runs) {
    if (!run?.root || !run.lead_session) continue;
    const direct = isDirectRun(run);
    if (direct) {
      const child = run.children[0];
      if (INACTIVE_STAGES.has(child.stage)) continue;
      add({
        address: run.lead_session,
        role: 'owner',
        lead: null,
        root: run.root,
        ref: child.ref,
        stage: child.stage,
        since: child.since ?? null,
        route: null,
      });
      continue;
    }

    add({
      address: run.lead_session,
      role: 'lead',
      lead: null,
      root: run.root,
      ref: run.root,
      stage: 'lead',
      since: null,
      route: LEAD_ROUTE,
      progress: runProgress(run),
    });

    for (const child of run.children ?? []) {
      if (INACTIVE_STAGES.has(child?.stage) || !child?.session) continue;
      add({
        address: ownerAddress(child.session, run.lead_session),
        role: 'owner',
        lead: run.lead_session,
        root: run.root,
        ref: child.ref,
        stage: child.stage,
        since: child.since ?? null,
        route: null,
      });
    }
  }
  return { sessions };
}

export function readReconcile({ reconcilePath = RECONCILE, args = [], spawn = spawnSync } = {}) {
  const result = spawn(process.execPath, [reconcilePath, '--roots-from-search', ...args], {
    encoding: 'utf8',
  });
  if (result.error) reject(`启动 reconcile 失败：${result.error.message}`);
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || `exit ${result.status}`;
    reject(`reconcile 失败：${detail}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout ?? '').trim());
  } catch (error) {
    reject(`reconcile 输出不是 JSON：${error.message}`);
  }
  return parsed;
}

export function main(argv = process.argv.slice(2), { read = readReconcile } = {}) {
  const args = parseArgs(argv);
  try {
    const reconcileArgs = [];
    for (const name of ['owner', 'now', 'gh-fixture']) {
      if (typeof args[name] === 'string') reconcileArgs.push(`--${name}`, args[name]);
    }
    process.stdout.write(`${JSON.stringify(buildWatchList(read({ args: reconcileArgs })))}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`[REJECT] ${error.message}\n`);
    return 2;
  }
}

if (isMain(import.meta.url)) process.exit(main());
