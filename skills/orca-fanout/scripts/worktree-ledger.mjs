#!/usr/bin/env node
// worktree-ledger — Orca 派工 worktree 分配台账的机器契约(T8a)。
// 子命令:
//   validate <ledger.json>                     结构+语义校验(exit 0/1)
//   render <ledger.json> <allocation_id>       从台账渲染派工包文本(stdout)
//   check-packet <packet.md> <ledger.json> <allocation_id>   校验派工包与台账身份一致
//   set-state <ledger.json> <allocation_id> <field>=<value>  受控状态跳转(非法跳转拒绝)
//   init <ledger.json> ...                     建空台账 / add 追加分配(供 fixture 与 lead 使用)
//
// 铁律:target 只从台账读,不接受 worker/调用者手传路径、base、HEAD;
//      台账文件放 ~/.claude/.orca/worktree-ledger/(不放仓内,防 gitSnapshotCoordinator 卷走)。

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA_VERSION = 1;
export const LIFECYCLE_STATES = ['allocated', 'dispatched', 'collected', 'archived'];
export const RECLAIM_STATES = ['none', 'pending', 'reclaimable', 'reclaimed', 'refused'];
// 允许的状态跳转(幂等自跳转不允许——重复置位说明流程重放,应显式报)
const LIFECYCLE_NEXT = { allocated: ['dispatched'], dispatched: ['collected'], collected: ['archived'], archived: [] };
const RECLAIM_NEXT = { none: ['pending'], pending: ['reclaimable', 'refused'], reclaimable: ['reclaimed', 'refused'], reclaimed: [], refused: ['reclaimable'] };

const SHA40 = /^[0-9a-f]{40}$/;
const FORBIDDEN_ROOT_PATTERNS = [/^\/tmp\//, /^\/private\/tmp\//, /\/\.claude\/worktrees(\/|$)/];

const TOP_REQUIRED = ['schema_version', 'workflow_id', 'repo_common_dir', 'allowed_root', 'allocations'];
const ALLOC_REQUIRED = [
  'allocation_id', 'wave', 'group', 'worker_id', 'worktree_realpath', 'branch_ref',
  'base_sha', 'initial_head', 'collected_tip', 'lifecycle_state', 'reclaim_state',
  'integrated', 'wave_validate', 'allowed_paths', 'verify_commands', 'tasks_summary',
  'reason', 'timestamps',
];

export function validateLedger(ledger) {
  const errors = [];
  for (const key of TOP_REQUIRED) if (!(key in (ledger ?? {}))) errors.push(`缺顶层字段: ${key}`);
  if (errors.length) return errors;
  if (ledger.schema_version !== SCHEMA_VERSION) errors.push(`schema_version 必须为 ${SCHEMA_VERSION}`);
  if (!ledger.repo_common_dir?.startsWith('/')) errors.push('repo_common_dir 必须是绝对路径');
  const root = ledger.allowed_root ?? '';
  if (!root.startsWith('/')) errors.push('allowed_root 必须是绝对路径');
  if (FORBIDDEN_ROOT_PATTERNS.some((re) => re.test(`${root}/`))) errors.push(`allowed_root 落在禁区(/tmp、.claude/worktrees): ${root}`);
  const mainRepoRoot = dirname(ledger.repo_common_dir ?? '/');
  const expectedRoot = `${mainRepoRoot}/.worktrees`;
  if (root !== expectedRoot) {
    errors.push(`allowed_root 必须是主仓内 .worktrees（期望 ${expectedRoot}）: ${root}`);
  }
  if (!Array.isArray(ledger.allocations)) { errors.push('allocations 必须是数组'); return errors; }

  const seenIds = new Set();
  const seenPaths = new Set();
  for (const a of ledger.allocations) {
    const id = a?.allocation_id ?? '<无id>';
    for (const key of ALLOC_REQUIRED) if (!(key in (a ?? {}))) errors.push(`[${id}] 缺字段: ${key}`);
    if (!a || Object.keys(a).length === 0) continue;
    if (seenIds.has(a.allocation_id)) errors.push(`allocation_id 重复: ${a.allocation_id}`);
    seenIds.add(a.allocation_id);
    if (seenPaths.has(a.worktree_realpath)) errors.push(`worktree_realpath 重复(路径复用): ${a.worktree_realpath}`);
    seenPaths.add(a.worktree_realpath);
    if (!a.worktree_realpath?.startsWith(`${root}/`)) errors.push(`[${id}] worktree_realpath 不在 allowed_root 内: ${a.worktree_realpath}`);
    if (FORBIDDEN_ROOT_PATTERNS.some((re) => re.test(a.worktree_realpath ?? ''))) errors.push(`[${id}] worktree_realpath 落在禁区: ${a.worktree_realpath}`);
    if (!a.branch_ref?.startsWith('refs/heads/')) errors.push(`[${id}] branch_ref 必须是 refs/heads/ 全名`);
    for (const field of ['base_sha', 'initial_head']) {
      if (!SHA40.test(a[field] ?? '')) errors.push(`[${id}] ${field} 必须是 40 位十六进制`);
    }
    if (a.collected_tip !== null && !SHA40.test(a.collected_tip ?? '')) errors.push(`[${id}] collected_tip 必须为 null 或 40 位十六进制`);
    if (!LIFECYCLE_STATES.includes(a.lifecycle_state)) errors.push(`[${id}] lifecycle_state 非法: ${a.lifecycle_state}`);
    if (!RECLAIM_STATES.includes(a.reclaim_state)) errors.push(`[${id}] reclaim_state 非法: ${a.reclaim_state}`);
    if (typeof a.integrated !== 'boolean') errors.push(`[${id}] integrated 必须是 boolean`);
    if (!['none', 'PASS', 'FAIL'].includes(a.wave_validate)) errors.push(`[${id}] wave_validate 非法: ${a.wave_validate}`);
    if (!Array.isArray(a.allowed_paths) || a.allowed_paths.length === 0) errors.push(`[${id}] allowed_paths 必须是非空数组`);
    if (!Array.isArray(a.verify_commands) || a.verify_commands.length === 0) errors.push(`[${id}] verify_commands 必须是非空数组`);
    // 语义不变量:reclaimable 的前置条件必须齐(collected tip 绑定 + 已集成 + 波复验 PASS)
    if (a.reclaim_state === 'reclaimable') {
      if (!SHA40.test(a.collected_tip ?? '')) errors.push(`[${id}] reclaimable 但 collected_tip 未绑定`);
      if (a.integrated !== true) errors.push(`[${id}] reclaimable 但 integrated!=true`);
      if (a.wave_validate !== 'PASS') errors.push(`[${id}] reclaimable 但 wave_validate!=PASS`);
    }
    if (a.reclaim_state === 'refused' && !a.reason) errors.push(`[${id}] refused 必须带 reason`);
    if (!a.timestamps || typeof a.timestamps !== 'object') errors.push(`[${id}] timestamps 必须是对象`);
  }
  return errors;
}

// 派工包渲染:一切身份字段取自台账,模板明示 worker 不得自报。
export function renderPacket(ledger, allocationId) {
  const a = ledger.allocations.find((x) => x.allocation_id === allocationId);
  if (!a) throw new Error(`allocation 不存在: ${allocationId}`);
  return [
    `【Orca 派工包 · ${ledger.workflow_id} · wave${a.wave} · ${a.group}】`,
    '',
    `## 任务`,
    a.tasks_summary,
    '',
    `## 身份与边界(全部由 lead 台账派生,worker 不得自报/不得更改)`,
    `- ALLOCATION_ID: ${a.allocation_id}`,
    `- 工作路径(唯一允许的 cwd): ${a.worktree_realpath}`,
    `- 分支: ${a.branch_ref}`,
    `- base_sha: ${a.base_sha}`,
    `- allowed_paths(越域即拒收):`,
    ...a.allowed_paths.map((p) => `  - ${p}`),
    '',
    `## 验证命令`,
    ...a.verify_commands.map((c) => `- ${c}`),
    '',
    `## 交卷格式`,
    '结构化 JSON: {status, 每条任务的 status + evidence} + 分支 tip SHA(40 位,在自己 worktree 内 commit 后的 tip;不接受 patch)。',
    '',
    `## 禁做清单(逐条展开,不引用规则文件名)`,
    '- 禁止 git push --force、删未合并的远程分支、受保护分支或远程标签、合并 PR、mark ready',
    '- 禁止改动 allowed_paths 之外的任何文件',
    '- 禁止在其他 worktree / 主仓工作;禁止自建 /tmp worktree',
    '- 禁止提交密钥/token;禁止改 CI 配置;禁止对外发消息(Slack/邮件/评论)',
    '- 禁止删除/移动 .worktree-keep;禁止 git worktree remove/prune 任何工作树',
    '',
    `## 回收状态条款`,
    '本 worktree 由 lead 台账管理:worker 归档只使其进入 reclaim_pending;只有 collected tip 绑定+集成+波复验 PASS 后由 lead 的 reclaimer 回收。worker 不得自行清理。',
  ].join('\n');
}

// 派工包↔台账一致性校验:身份字段逐一回读比对,身份不一致/缺关键条款即 fail。
export function checkPacket(packetText, ledger, allocationId) {
  const errors = [];
  const a = ledger.allocations.find((x) => x.allocation_id === allocationId);
  if (!a) return [`allocation 不存在: ${allocationId}`];
  const pick = (label) => packetText.match(new RegExp(`^- ${label}: (.+)$`, 'm'))?.[1]?.trim() ?? null;
  const identity = {
    ALLOCATION_ID: a.allocation_id,
    '工作路径\\(唯一允许的 cwd\\)': a.worktree_realpath,
    分支: a.branch_ref,
    base_sha: a.base_sha,
  };
  for (const [label, expected] of Object.entries(identity)) {
    const got = pick(label);
    if (got === null) errors.push(`派工包缺身份字段: ${label.replace(/\\/g, '')}`);
    else if (got !== expected) errors.push(`身份不一致 ${label.replace(/\\/g, '')}: 包内="${got}" 台账="${expected}"`);
  }
  if (/\/tmp\//.test(pick('工作路径\\(唯一允许的 cwd\\)') ?? '')) errors.push('工作路径落在 /tmp');
  for (const p of a.allowed_paths) {
    if (!packetText.includes(`  - ${p}`)) errors.push(`allowed_paths 未内联: ${p}`);
  }
  for (const marker of ['## 交卷格式', '## 禁做清单', '## 回收状态条款', '## 验证命令']) {
    if (!packetText.includes(marker)) errors.push(`缺必含节: ${marker}`);
  }
  return errors;
}

export function loadLedger(path) {
  const ledger = JSON.parse(readFileSync(path, 'utf8'));
  const errors = validateLedger(ledger);
  if (errors.length) {
    throw new Error(`台账校验失败:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  return ledger;
}

export function saveLedger(path, ledger) {
  const errors = validateLedger(ledger);
  if (errors.length) throw new Error(`拒绝写入非法台账:\n${errors.join('\n')}`);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(tmp, path);
}

export function setState(ledger, allocationId, field, value) {
  const a = ledger.allocations.find((x) => x.allocation_id === allocationId);
  if (!a) throw new Error(`allocation 不存在: ${allocationId}`);
  if (field === 'lifecycle_state') {
    if (!(LIFECYCLE_NEXT[a.lifecycle_state] ?? []).includes(value)) {
      throw new Error(`非法 lifecycle 跳转: ${a.lifecycle_state} → ${value}`);
    }
    a.lifecycle_state = value;
  } else if (field === 'reclaim_state') {
    if (!(RECLAIM_NEXT[a.reclaim_state] ?? []).includes(value)) {
      throw new Error(`非法 reclaim 跳转: ${a.reclaim_state} → ${value}`);
    }
    a.reclaim_state = value;
  } else if (field === 'collected_tip') {
    if (!SHA40.test(value)) throw new Error('collected_tip 必须 40 位十六进制');
    a.collected_tip = value;
  } else if (field === 'integrated') {
    a.integrated = value === 'true';
  } else if (field === 'wave_validate') {
    if (!['PASS', 'FAIL'].includes(value)) throw new Error('wave_validate 只能置 PASS/FAIL');
    a.wave_validate = value;
  } else if (field === 'reason') {
    a.reason = value;
  } else {
    throw new Error(`不允许经 set-state 修改的字段: ${field}`);
  }
  a.timestamps[`${field}_at`] = new Date().toISOString();
  return ledger;
}

// ---------- CLI ----------
function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'validate') {
      loadLedger(rest[0]);
      console.log('✅ 台账合法');
    } else if (cmd === 'render') {
      const ledger = loadLedger(rest[0]);
      process.stdout.write(`${renderPacket(ledger, rest[1])}\n`);
    } else if (cmd === 'check-packet') {
      const packet = readFileSync(rest[0], 'utf8');
      const ledger = loadLedger(rest[1]);
      const errors = checkPacket(packet, ledger, rest[2]);
      if (errors.length) {
        console.error('❌ 派工包校验失败:');
        for (const e of errors) console.error(`  - ${e}`);
        process.exit(1);
      }
      console.log('✅ 派工包与台账身份一致,必含条款齐全');
    } else if (cmd === 'set-state') {
      const ledger = loadLedger(rest[0]);
      const [field, value] = rest[2].split('=');
      saveLedger(rest[0], setState(ledger, rest[1], field, value));
      console.log(`✅ ${rest[1]} ${field} → ${value}`);
    } else {
      console.error('用法: worktree-ledger.mjs validate|render|check-packet|set-state ...');
      process.exit(2);
    }
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
