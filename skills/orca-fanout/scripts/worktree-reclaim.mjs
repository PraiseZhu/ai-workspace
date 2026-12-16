#!/usr/bin/env node
// worktree-reclaim — Orca 派工 worktree 的确定性回收器(T8b)。
// 只做一件事:对台账里 reclaim_state=reclaimable 的分配,身份全绑定校验 + TOCTOU
// 末刻重验后,执行【无 --force 的 git worktree remove <台账字面路径>】。
//
// 动作白名单之外一律不做:永不 git branch -d/-D、永不动远端、永不 git worktree
// prune、永不 unlock、永不删 .worktree-keep、永不 stash/reset/clean。
// remove 失败不升级 force,登记 refused 继续下一项。
//
// 用法:
//   worktree-reclaim.mjs --ledger <path> [--allocation <id> | --all] [--json]
//   worktree-reclaim.mjs --ledger <path> report        # 轮末分区对账
//
// 退出码: 0=全部目标 reclaimed/already_reclaimed  1=存在 refused  2=用法/台账错误

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadLedger, saveLedger, setState } from './worktree-ledger.mjs';

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
const KEEP_SENTINEL = '.worktree-keep';

function git(args, options = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8', env: GIT_ENV,
    stdio: ['ignore', 'pipe', options.allowFailure ? 'ignore' : 'pipe'],
  }).trimEnd();
}
function tryGit(args) {
  try { return git(args, { allowFailure: true }); } catch { return null; }
}

// 对单个分配做全量身份探针;任何一项取不到或不一致 → reasons 非空。
function probe(alloc, ledger) {
  const reasons = [];
  const path = alloc.worktree_realpath;

  if (!existsSync(path)) return { missing: true, reasons: [`路径不存在: ${path}`] };
  let real;
  try { real = realpathSync(path); } catch { return { missing: true, reasons: ['realpath 解析失败'] }; }
  if (real !== path) reasons.push(`realpath 漂移: ${real} != 台账 ${path}`);
  if (!path.startsWith(`${ledger.allowed_root}/`)) reasons.push('路径不在 allowed_root 内');

  const mainRepoRoot = dirname(ledger.repo_common_dir);
  if (path === mainRepoRoot) reasons.push('目标是主 checkout,拒绝');

  // porcelain 整行精确匹配找到自己的注册块(防前缀碰撞)
  const porcelain = tryGit(['-C', mainRepoRoot, 'worktree', 'list', '--porcelain']);
  if (porcelain === null) return { reasons: ['git worktree list 失败'] };
  let block = null;
  for (const b of porcelain.split(/\n\n+/)) {
    if (b.split('\n').some((line) => line === `worktree ${path}`)) block = b;
  }
  if (!block) return { reasons: ['porcelain 中无该注册项(可能已回收或从未注册)'], unregistered: true };
  if (/^locked/m.test(block)) reasons.push('locked,拒绝');
  if (/^prunable/m.test(block)) reasons.push('prunable(目录态异常),拒绝');

  const commonDir = tryGit(['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDir !== ledger.repo_common_dir) reasons.push(`commonDir 不一致: ${commonDir}`);
  const branch = tryGit(['-C', path, 'symbolic-ref', '-q', 'HEAD']);
  if (branch !== alloc.branch_ref) reasons.push(`branch 漂移: ${branch} != ${alloc.branch_ref}`);
  const head = tryGit(['-C', path, 'rev-parse', 'HEAD']);
  if (head !== alloc.collected_tip) reasons.push(`HEAD(${head?.slice(0, 8)}) != collected_tip(${alloc.collected_tip?.slice(0, 8)})——未按台账收卷或收卷后有新提交`);
  const status = tryGit(['-C', path, 'status', '--porcelain=v1']);
  if (status === null) reasons.push('git status 失败');
  else {
    const lines = status.split('\n').filter(Boolean);
    const untracked = lines.filter((l) => l.startsWith('??')).length;
    if (lines.length - untracked > 0) reasons.push(`工作区有 ${lines.length - untracked} 项已跟踪改动`);
    if (untracked > 0) reasons.push(`有 ${untracked} 个未跟踪文件`);
  }
  if (existsSync(join(path, KEEP_SENTINEL))) reasons.push(`${KEEP_SENTINEL} 哨兵存在`);
  return { reasons, head, branch };
}

function reclaimOne(ledgerPath, ledger, alloc, results) {
  const refuse = (reason) => {
    try {
      if (alloc.reclaim_state === 'reclaimable') {
        setState(ledger, alloc.allocation_id, 'reason', reason);
        setState(ledger, alloc.allocation_id, 'reclaim_state', 'refused');
        saveLedger(ledgerPath, ledger);
      }
    } catch { /* 台账状态无法推进也不能删树,refuse 结果照记 */ }
    results.push({ allocation_id: alloc.allocation_id, outcome: 'refused', reason });
  };

  // 幂等:已 reclaimed 的分配只验证路径确实不在;路径若被复用则拒绝,不当 already-done。
  if (alloc.reclaim_state === 'reclaimed') {
    const p = probe(alloc, ledger);
    if (p.missing || p.unregistered) {
      results.push({ allocation_id: alloc.allocation_id, outcome: 'already_reclaimed' });
    } else {
      results.push({ allocation_id: alloc.allocation_id, outcome: 'refused', reason: '状态已 reclaimed 但路径仍注册——疑似路径复用,人工核' });
    }
    return;
  }
  if (alloc.reclaim_state !== 'reclaimable') {
    results.push({ allocation_id: alloc.allocation_id, outcome: 'skipped', reason: `reclaim_state=${alloc.reclaim_state},不在可回收态` });
    return;
  }
  // 台账语义门(validator 也查,这里执行侧再确认一遍)
  if (alloc.integrated !== true || alloc.wave_validate !== 'PASS' || !alloc.collected_tip) {
    return refuse('reclaimable 前置不齐(integrated/wave_validate/collected_tip)');
  }

  const first = probe(alloc, ledger);
  if (first.missing || first.unregistered || first.reasons.length) {
    return refuse(`探针未过: ${first.reasons.join('; ')}`);
  }
  // TOCTOU 末刻重验
  const second = probe(alloc, ledger);
  if (second.missing || second.unregistered || second.reasons.length || second.head !== first.head) {
    return refuse(`TOCTOU 重验未过: ${[...(second.reasons ?? []), second.head !== first.head ? 'HEAD 漂移' : null].filter(Boolean).join('; ')}`);
  }

  const mainRepoRoot = dirname(ledger.repo_common_dir);
  const remove = spawnSync('git', ['-C', mainRepoRoot, 'worktree', 'remove', alloc.worktree_realpath], { env: GIT_ENV, encoding: 'utf8' });
  if (remove.status !== 0) {
    return refuse(`git worktree remove 被拒(不自动升级 --force): ${remove.stderr?.trim().slice(0, 200)}`);
  }
  setState(ledger, alloc.allocation_id, 'reclaim_state', 'reclaimed');
  setState(ledger, alloc.allocation_id, 'reason', `removed@${first.head.slice(0, 12)}`);
  saveLedger(ledgerPath, ledger);
  results.push({ allocation_id: alloc.allocation_id, outcome: 'reclaimed', head: first.head });
}

function report(ledger) {
  const partition = { active: [], reclaim_pending: [], reclaimable: [], reclaimed: [], refused: [] };
  for (const a of ledger.allocations) {
    if (a.reclaim_state === 'none') partition.active.push(a.allocation_id);
    else if (a.reclaim_state === 'pending') partition.reclaim_pending.push(a.allocation_id);
    else partition[a.reclaim_state].push(a.allocation_id);
  }
  const total = Object.values(partition).reduce((n, arr) => n + arr.length, 0);
  const complete = total === ledger.allocations.length;
  return { partition, total, allocations: ledger.allocations.length, fully_partitioned: complete };
}

function main() {
  const argv = process.argv.slice(2);
  const get = (flag) => { const i = argv.indexOf(flag); return i === -1 ? null : argv[i + 1]; };
  const ledgerPath = get('--ledger');
  if (!ledgerPath) { console.error('用法: --ledger <path> [--allocation <id>|--all|report] [--json]'); process.exit(2); }
  let ledger;
  try { ledger = loadLedger(ledgerPath); } catch (error) { console.error(`❌ ${error.message}`); process.exit(2); }

  if (argv.includes('report')) {
    const r = report(ledger);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.fully_partitioned ? 0 : 1);
  }

  const id = get('--allocation');
  const targets = argv.includes('--all')
    ? ledger.allocations.filter((a) => ['reclaimable', 'reclaimed'].includes(a.reclaim_state))
    : ledger.allocations.filter((a) => a.allocation_id === id);
  if (targets.length === 0) { console.error('❌ 无目标分配(--allocation 不存在或 --all 下无可回收项)'); process.exit(2); }

  const results = [];
  for (const alloc of targets) reclaimOne(ledgerPath, ledger, alloc, results);

  const output = { results };
  if (argv.includes('--json')) console.log(JSON.stringify(output, null, 2));
  else for (const r of results) console.log(`${r.outcome === 'reclaimed' || r.outcome === 'already_reclaimed' ? '✅' : '⛔'} ${r.allocation_id}: ${r.outcome}${r.reason ? ` — ${r.reason}` : ''}`);
  process.exit(results.every((r) => ['reclaimed', 'already_reclaimed', 'skipped'].includes(r.outcome)) ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
