#!/usr/bin/env node
// worktree-patrol — 每日巡检+自动清理的调度侧编排(P1-D 共识版)。
// 链路: hook(只读判定) → report(bootstrap→preserve→reclaim→复采→写 pending+通知文本)
//       → [scheduler agent 发通知] → ack(校验绑定后晋升基线)。
//
// 与旧版(只报告)的关键差异:
//   - report 现在是完整清理链;pending.snapshot 是 **post-reclaim** 复采结果——
//     pre-reclaim 快照只是 intention,绝不晋升基线(D SC1)。
//   - 通知四分区互斥并集 == 冻结 cohort,计数由台账逐项重算,不信调用方传数(D SC2)。
//   - 任何 failed/stale/conflict → pending.ok=false → ack 拒绝 → 次轮 hook 必 exit 0
//     重试(即使 registry 字节不变,D SC3)。
//   - hook 触发面: pending 未确认 / 首轮 / source|config 指纹变化 / registry hash 变化 /
//     policy deadline(activityAt+T)到期。全程零写(D SC4/SC5)。

import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalize, sha256 } from './ledger-core.mjs';
import {
  STATE_DIR, bootstrap, combinedPorcelainHash, computeSourceHash,
  discoverTargetRepos, loadConfig, readLedger,
} from './ledger-bootstrap.mjs';
import { preserveAll } from './preserve.mjs';
import { reclaimAll } from './reclaim.mjs';
import { renderSixSection } from './lib/six-section-report.mjs';

export const IDLE_LINE = 'Worktree 跟上轮一致，没清。';

const REASON_LABELS = [
  ['stale-registry', '目录已经不在，先没动'],
  ['unsupported-loss-shape: 含', '里面还有别的仓库，先没动'],
  ['unsupported-loss-shape: submodule', '子模块有改动，先没动'],
  ['unsupported-loss-shape: stash', '工作区还脏，没法安全存证，先没动'],
  ['open-pr', '有在途的 PR，先留着'],
  ['primary-checkout', '这是主仓库现场，不能清'],
  ['sentinel', '目录里放了保留标记，先留着'],
  ['locked', '被锁住了，先留着'],
  ['recent-loss', '刚有改动，先留着'],
  ['observed-live', '还有进程在用，先留着'],
  ['live-probe-unknown', '说不清有没有人在用，先留着'],
  ['out-of-scope', '不在清理范围内'],
  ['schema:', '记账信息不完整，先没动'],
  ['probe:', '探查失败，先没动'],
  ['lstat 类型异常', '这个路径不是普通目录，先没动'],
  ['pr-unverified', '查不到 PR 状态，先留着'],
];

export function humanizeReason(reason) {
  const text = String(reason ?? '').trim();
  if (!text) return '原因不明，先没动';
  for (const [prefix, label] of REASON_LABELS) {
    if (text.startsWith(prefix)) return label;
  }
  return text;
}

const TOOL_ROOT = join(import.meta.dirname, '..');
const CONFIG_PATH = process.env.WORKTREE_PATROL_CONFIG || join(TOOL_ROOT, 'config', 'patrol.config.json');
const STATE_SCHEMA_VERSION = 2;

const statePath = () => join(STATE_DIR(), 'state.json');
const nowMs = () => Number(process.env.PATROL_NOW_MS || Date.now());

function readState() {
  if (!existsSync(statePath())) return { schemaVersion: STATE_SCHEMA_VERSION, lastGood: null, pending: null };
  const state = JSON.parse(readFileSync(statePath(), 'utf8'));
  if (state.schemaVersion !== STATE_SCHEMA_VERSION) {
    // v1(只报告时代)基线与 v2 语义不兼容:按无基线处理,首轮全量重建(不静默丢 pending 之外的信息)
    return { schemaVersion: STATE_SCHEMA_VERSION, lastGood: null, pending: null, migratedFrom: state.schemaVersion };
  }
  return state;
}

function writeStateAtomic(state) {
  mkdirSync(STATE_DIR(), { recursive: true });
  const tmp = `${statePath()}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(canonicalize(state), null, 2)}\n`);
  renameSync(tmp, statePath());
}

function porcelainHashOf(repos) {
  return combinedPorcelainHash(repos);
}

function sameRepoSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const rightSet = new Set(right);
  return rightSet.size === right.length && left.every((repo) => rightSet.has(repo));
}

function ledgerHashOf() {
  const path = join(STATE_DIR(), 'ledger.json');
  return existsSync(path) ? sha256(readFileSync(path, 'utf8')) : 'absent';
}

// 台账 → 四分区(互斥;并集必须 == 本轮 cohort,D SC2)
const PARTITION_OF = (entry) => {
  if (entry.disposition === 'keep') return 'keep';
  if (entry.disposition === 'unledgerable') return 'unledgerable';
  // disposition === 'reclaim'
  if (entry.lifecycle === 'reclaimed') return 'reclaimed';
  return 'failed'; // preserve-failed / reclaim-failed / stale / conflict / 半途 lifecycle
};

function partition(cohortEntryIds, ledger) {
  const parts = { reclaimed: [], keep: [], unledgerable: [], failed: [] };
  const missing = [];
  for (const entryId of cohortEntryIds) {
    const entry = ledger.entries[entryId];
    if (!entry) { missing.push(entryId); continue; }
    parts[PARTITION_OF(entry)].push({
      entryId,
      path: entry.evidence.literalPath,
      repoRoot: entry.evidence.repoRoot ?? null,
      lifecycle: entry.lifecycle,
      reasons: entry.reasons,
      lastError: entry.lastError ?? null,
      receiptPath: entry.receiptPath ?? null,
      deadlineMs: entry.deadlineMs ?? null,
      runId: entry.runId,
    });
  }
  return { parts, missing };
}

function renderNotify({ parts, cohortSize, deferredNextRun, alerts, ok }) {
  const counts = `清了 ${parts.reclaimed.length} 个，留了 ${parts.keep.length} 个，有 ${parts.unledgerable.length} 个先没动，失败 ${parts.failed.length} 个。`;
  const details = [];
  if (parts.reclaimed.length > 0) {
    details.push('已经清掉：');
    for (const item of parts.reclaimed.slice(0, 10)) details.push(`· ${short(item.path)}`);
    if (parts.reclaimed.length > 10) details.push(`· …另 ${parts.reclaimed.length - 10} 项`);
    details.push(`恢复台账：${join(STATE_DIR(), 'receipts')}/`);
  }
  if (parts.keep.length > 0) {
    details.push('先留着：');
    for (const item of parts.keep.slice(0, 12)) details.push(`· ${short(item.path)}：${humanizeReason(item.reasons[0])}`);
    if (parts.keep.length > 12) details.push(`· …另 ${parts.keep.length - 12} 项`);
  }
  if (parts.unledgerable.length > 0) {
    details.push('说不清就没动：');
    for (const item of parts.unledgerable.slice(0, 8)) details.push(`· ${short(item.path)}：${humanizeReason(item.reasons[0])}`);
    if (parts.unledgerable.length > 8) details.push(`· …另 ${parts.unledgerable.length - 8} 项`);
  }
  if (parts.failed.length > 0) {
    details.push('失败，需要人看：');
    for (const item of parts.failed) details.push(`· ${short(item.path)}：${humanizeReason(item.lastError ?? item.reasons[0])}`);
  }
  if (deferredNextRun.length > 0) details.push(`跑的时候新冒出来 ${deferredNextRun.length} 项，下轮再看`);
  for (const alert of alerts) details.push(`‼️ ${alert}`);
  const needDecision = parts.failed.length > 0 || alerts.length > 0;
  return renderSixSection({
    banner: ok ? 'Worktree 巡检' : 'Worktree 巡检（有失败）',
    task: '每天巡检本机 git worktree：能证明删了没损失的就清掉，说不清的不动。',
    scope: `本轮看了 ${cohortSize} 项。只动 worktree 目录，不删分支、不碰远端。`,
    how: '脚本自己建账、存证、复验、删除。调度员只跑命令和转达，不手改 git。',
    result: [counts, ...details].join('\n'),
    decision: needDecision ? '看上面的失败项，决定要不要人工处理。' : '无',
    next: ok ? '通知成功后会记下本轮结果，下次对着它比。' : '本轮先不记账，下一轮会再报。',
  }).trimEnd();
}

const short = (path) => path.split('/').slice(-2).join('/');

function main() {
  const cmd = process.argv[2];

  if (cmd === 'hook') {
    // 纯只读判定,任何路径零写(D SC4)
    let state;
    try { state = readState(); } catch (error) { console.error(`[patrol] state 损坏: ${error.message}`); process.exit(1); }
    if (state.pending) { console.error('[patrol] 存在未确认 pending,继续报'); process.exit(0); }
    if (!state.lastGood) { console.error('[patrol] 无基线,首轮'); process.exit(0); }
    let config;
    try { config = loadConfig(CONFIG_PATH); } catch (error) { console.error(`[patrol] config 异常: ${error.message}`); process.exit(1); }
    if (config.configHash !== state.lastGood.configHash) { console.error('[patrol] config 指纹变化,重新裁决'); process.exit(0); }
    if (computeSourceHash() !== state.lastGood.sourceHash) { console.error('[patrol] 判定源码指纹变化,重新裁决'); process.exit(0); }
    const discovered = discoverTargetRepos(config);
    if (discovered.errors.length > 0) {
      console.error(`[patrol] 采集失败: ${discovered.errors.join('; ')}`);
      process.exit(1);
    }
    if (discovered.repos.length === 0) {
      console.error('[patrol] 未发现目标仓');
      process.exit(1);
    }
    const lastRepos = state.lastGood.targetRepos;
    if (!sameRepoSet(lastRepos, discovered.repos)) {
      console.error('[patrol] 目标仓集合有变化');
      process.exit(0);
    }
    let registryHash;
    try { registryHash = porcelainHashOf(discovered.repos); } catch (error) { console.error(`[patrol] 采集失败: ${error.message}`); process.exit(1); }
    if (registryHash !== state.lastGood.postHash) { console.error('[patrol] registry 有变化'); process.exit(0); }
    const deadline = state.lastGood.minDeadlineMs;
    if (typeof deadline === 'number' && nowMs() >= deadline) { console.error('[patrol] recent-loss 保护窗到期,重新裁决'); process.exit(0); }
    process.stdout.write(`${IDLE_LINE}\n`);
    process.exit(2);
  }

  if (cmd === 'report') {
    const alerts = [];
    let ok = true;
    const config = loadConfig(CONFIG_PATH);
    const discovered = discoverTargetRepos(config);
    if (discovered.errors.length > 0) {
      ok = false;
      alerts.push(`采集失败 ${discovered.failedRepos.length || discovered.errors.length} 个仓,本轮先没动`);
    }
    const targetRepos = discovered.repos;
    if (targetRepos.length === 0) {
      ok = false;
      alerts.push('未发现目标仓,本轮先没动');
    }
    const stateBefore = readState();
    const lastRepos = stateBefore.lastGood?.targetRepos ?? [];
    const nowSet = new Set(targetRepos);
    const missingRepos = lastRepos.filter((repo) => !nowSet.has(repo));
    if (missingRepos.length > 0) {
      ok = false;
      alerts.push(`目标仓消失 ${missingRepos.length} 个——非本巡检授权,请核`);
    }
    let cohortHash = 'unavailable';
    if (ok) {
      try {
        cohortHash = targetRepos.length > 0 ? porcelainHashOf(targetRepos) : 'absent';
      } catch (error) {
        ok = false;
        alerts.push(`建账前 registry 采集失败,本轮先没动: ${String(error?.message ?? error).slice(0, 160)}`);
      }
    }
    const runId = `r-${nowMs().toString(36)}-${sha256(`${cohortHash}\0${targetRepos.join('\0')}`).slice(0, 8)}`;
    const cohortEntryIds = [];
    const deferredNextRun = [];
    let sourceHash = computeSourceHash();
    let configHash = config.configHash;
    const boots = [];
    // ① 先把所有仓建账。任何一个仓在建账阶段失败，都不进入存证/删除，
    // 避免多仓巡检只处理前半批而把后半批的发现失败吞掉。
    if (ok) {
      for (const repoDir of targetRepos) {
        try {
          const boot = bootstrap({ repoDir, configPath: CONFIG_PATH, runId });
          boots.push(boot);
          sourceHash = boot.sourceHash;
          configHash = boot.config.configHash;
          cohortEntryIds.push(...Object.keys(boot.entries));
          deferredNextRun.push(...boot.deferredNextRun);
        } catch (error) {
          ok = false;
          alerts.push(`仓 ${short(repoDir)} 建账失败,本轮先没动: ${String(error?.message ?? error).slice(0, 160)}`);
          break;
        }
      }
    }
    // 建账只读完成后再确认一次仓集合和 registry;期间有新增/消失也不进入破坏性阶段。
    if (ok) {
      const beforeDestructive = discoverTargetRepos(config);
      if (beforeDestructive.errors.length > 0 || !sameRepoSet(targetRepos, beforeDestructive.repos)) {
        ok = false;
        alerts.push('进入存证前目标仓或 registry 已变化,本轮先没动');
      } else {
        try {
          if (porcelainHashOf(targetRepos) !== cohortHash) {
            ok = false;
            alerts.push('进入存证前 registry 已变化,本轮先没动');
          }
        } catch (error) {
          ok = false;
          alerts.push(`进入存证前 registry 采集失败,本轮先没动: ${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
    }
    // ② 存证 ③ 回收:按仓循环,仓 A 的 git 不得处理仓 B 的台账项
    if (ok) {
      for (const boot of boots) {
        try {
          const preserved = preserveAll({ repoDir: boot.repoRoot, configPath: CONFIG_PATH, opId: runId });
          if (!preserved.ok) ok = false;
        } catch (error) {
          ok = false;
          alerts.push(`仓 ${short(boot.repoRoot)} 存证失败: ${String(error?.message ?? error).slice(0, 160)}`);
        }
        try {
          const reclaimed = reclaimAll({ repoDir: boot.repoRoot, configPath: CONFIG_PATH });
          if (!reclaimed.ok) ok = false;
        } catch (error) {
          ok = false;
          alerts.push(`仓 ${short(boot.repoRoot)} 回收失败: ${String(error?.message ?? error).slice(0, 160)}`);
        }
      }
    }
    // ④ post-reclaim 复采(pending.snapshot 的唯一合法来源,D SC1)
    let postHash = 'unavailable';
    if (targetRepos.length > 0 && discovered.errors.length === 0 && missingRepos.length === 0) {
      try { postHash = porcelainHashOf(targetRepos); } catch (error) {
        ok = false;
        alerts.push(`复采 registry 失败: ${String(error?.message ?? error).slice(0, 160)}`);
      }
    } else if (targetRepos.length === 0) {
      postHash = 'absent';
    }
    const ledger = readLedger();
    const { parts, missing } = partition(cohortEntryIds, ledger);
    if (missing.length > 0) { ok = false; alerts.push(`台账缺 ${missing.length} 个 cohort 项(分区并集破缺)`); }
    const unionSize = parts.reclaimed.length + parts.keep.length + parts.unledgerable.length + parts.failed.length;
    if (unionSize + missing.length !== cohortEntryIds.length) { ok = false; alerts.push('四分区并集 != cohort(互斥性破缺)'); }
    // ⑤ 受保护项消失检测:上一基线的 keep/unledgerable 路径,若本轮 cohort 缺失且
    //    不是本工具台账登记的 reclaimed(按 run 历史豁免)→ 报警(D SC5)
    const state = readState();
    if (state.lastGood) {
      const cohortPaths = new Set();
      for (const entryId of cohortEntryIds) {
        const entry = ledger.entries[entryId];
        if (entry?.evidence?.literalPath) cohortPaths.add(entry.evidence.literalPath);
      }
      const reclaimedPaths = new Set(Object.values(ledger.entries).filter((entry) => entry.lifecycle === 'reclaimed').map((entry) => entry.evidence.literalPath));
      const missingRepoSet = new Set(missingRepos);
      for (const item of [...(state.lastGood.parts?.keep ?? []), ...(state.lastGood.parts?.unledgerable ?? [])]) {
        if (item.repoRoot && missingRepoSet.has(item.repoRoot)) continue;
        if (!cohortPaths.has(item.path) && !reclaimedPaths.has(item.path)) {
          alerts.push(`受保护项消失: ${short(item.path)}(原 ${item.reasons?.[0] ?? '?'})——非本巡检授权的删除,请核`);
        }
      }
    }
    const minDeadlineMs = Math.min(...parts.keep.map((item) => item.deadlineMs ?? Infinity));
    const pending = {
      id: `p-${runId}`,
      runId,
      cohortHash,
      postHash,
      ledgerHash: ledgerHashOf(),
      sourceHash,
      configHash,
      minDeadlineMs: Number.isFinite(minDeadlineMs) ? minDeadlineMs : null,
      targetRepos,
      parts, ok,
      deferredNextRun,
      alerts,
      createdAt: new Date(nowMs()).toISOString(),
    };
    writeStateAtomic({ ...readState(), schemaVersion: STATE_SCHEMA_VERSION, pending });
    console.log(`PENDING_ID=${pending.id}`);
    console.log(renderNotify({ parts, cohortSize: cohortEntryIds.length, deferredNextRun, alerts, ok }));
    process.exit(ok ? 0 : 1);
  }

  if (cmd === 'ack') {
    const pendingId = process.argv[process.argv.indexOf('--pending') + 1];
    const state = readState();
    if (!state.pending) { console.error('无 pending 可确认'); process.exit(1); }
    if (state.pending.id !== pendingId) { console.error(`pending id 不符: 现存 ${state.pending.id}`); process.exit(1); }
    if (!state.pending.ok) { console.error('本轮含 failed/stale/conflict,拒绝晋升基线(次轮重试)'); process.exit(1); }
    // 绑定校验:ack 时刻的 registry 与台账必须仍是 run 结束时的形态(D SC1)
    const config = loadConfig(CONFIG_PATH);
    const discovered = discoverTargetRepos(config);
    if (discovered.errors.length > 0 || discovered.repos.length === 0) {
      console.error('registry 已漂移,pending 过期,拒绝 ack');
      process.exit(1);
    }
    const pendingRepos = state.pending.targetRepos;
    if (!sameRepoSet(pendingRepos, discovered.repos)) {
      console.error('目标仓集合已漂移,pending 过期,拒绝 ack');
      process.exit(1);
    }
    let registryHash;
    try { registryHash = porcelainHashOf(pendingRepos); } catch {
      console.error('registry 已漂移,pending 过期,拒绝 ack');
      process.exit(1);
    }
    if (registryHash !== state.pending.postHash) { console.error('registry 已漂移,pending 过期,拒绝 ack'); process.exit(1); }
    if (ledgerHashOf() !== state.pending.ledgerHash) { console.error('台账已漂移,pending 过期,拒绝 ack'); process.exit(1); }
    writeStateAtomic({
      schemaVersion: STATE_SCHEMA_VERSION,
      lastGood: {
        runId: state.pending.runId,
        postHash: state.pending.postHash,
        ledgerHash: state.pending.ledgerHash,
        sourceHash: state.pending.sourceHash,
        configHash: state.pending.configHash,
        minDeadlineMs: state.pending.minDeadlineMs,
        targetRepos: pendingRepos,
        parts: state.pending.parts,
        ackedAt: new Date(nowMs()).toISOString(),
      },
      pending: null,
    });
    console.log(`已确认基线 run=${state.pending.runId}`);
    process.exit(0);
  }

  console.error('用法: worktree-patrol.mjs hook | report | ack --pending <id>');
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
