// thread-to-pr 跟进任务的前置检查（Cindy schedule preRunHook）。
// 不花 token：只用 gh 读 PR 状态，和上次快照比。
//   exit 0 = 放行本轮（PR 有变化，或有未结束的检查/审查且又过了 30 分钟）
//   检查只算「出结论」的变化：排队、运行中之间来回不叫醒（2026-11-08，曾 13 分钟空醒 7 次）
//   exit 2 = 跳过本轮（没变化）
//   其他   = 检查失败（gh 出错等），宿主按 fail-closed 记一次失败
// 使用前把下面三个占位换成真实值；环境变量只给测试用。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveApproveExecLib(name) {
  const selfDir = dirname(realpathSync(fileURLToPath(import.meta.url)));
  const local = join(selfDir, '../../approve-exec/scripts/lib', name);
  if (existsSync(local)) return pathToFileURL(local).href;
  return pathToFileURL(join(homedir(), '.claude/skills/approve-exec/scripts/lib', name)).href;
}

const { getInstallationToken, INSTALLATION_OWNERS } = await import(resolveApproveExecLib('app-token.mjs'));
const { ghEnvFor } = await import(resolveApproveExecLib('github.mjs'));

export const GH_APP = 'PraiseDEVIN';
const REPO = process.env.PRWATCH_REPO ?? '__REPO__';
const PR = process.env.PRWATCH_PR ?? '__PR__';
const STATE = process.env.PRWATCH_STATE ?? '__STATE__';
const PENDING_BUCKET_MS = 30 * 60 * 1000;

const hasInstalledOwner = (owner) => INSTALLATION_OWNERS.some((item) => item.toLowerCase() === String(owner ?? '').toLowerCase());

function resolveAppToken(owner, options) {
  if (!hasInstalledOwner(owner)) {
    const error = new Error(`${options.app} App 没有 owner ${owner} 的安装`);
    error.code = 'MISSING_INSTALLATION';
    throw error;
  }
  return getInstallationToken(owner, options);
}

// helpers

export function readPr({ repo = REPO, pr = PR, exec = execFileSync, env = process.env, getToken } = {}) {
  // 仅用于每分钟变化对比快照（非合并门禁裁决），按 #192 范围/SC1 统一走 PraiseDEVIN 避免每分钟消耗个人额度
  const fields = 'state,mergeStateStatus,headRefOid,reviewDecision,statusCheckRollup,reviews,comments';
  const owner = String(repo ?? '').split('/')[0];
  const childEnv = ghEnvFor(owner, {
    app: GH_APP,
    repository: repo,
    env,
    getToken: getToken ?? resolveAppToken,
  });
  const out = exec('gh', ['pr', 'view', String(pr), '-R', repo, '--json', fields], {
    encoding: 'utf8',
    timeout: 60_000,
    env: childEnv,
  });
  return JSON.parse(out);
}

const DONE = ['COMPLETED', 'SUCCESS', 'FAILURE', 'ERROR'];

function toStatus(c) {
  return String(c.status ?? c.state ?? '').toUpperCase();
}

function toCheck(c) {
  const name = c.name ?? c.context ?? '?';
  return `${name}|${c.conclusion || c.state || c.status || ''}`;
}

export function toSnapshot(pr, now = Date.now()) {
  const rollup = pr.statusCheckRollup ?? [];
  // 只记已出结论的检查；未结束的由 pendingTick 每 30 分钟兜底放行
  const checks = rollup.filter((c) => DONE.includes(toStatus(c))).map(toCheck).sort();
  const pending = rollup.some((c) => {
    const status = toStatus(c);
    return status && !DONE.includes(status);
  });
  const open = pr.state === 'OPEN';
  return {
    state: pr.state,
    head: pr.headRefOid,
    merge: pr.mergeStateStatus,
    decision: pr.reviewDecision ?? '',
    checks,
    reviews: (pr.reviews ?? []).length,
    comments: (pr.comments ?? []).length,
    lastComment: (pr.comments ?? []).map((c) => c.updatedAt ?? c.createdAt ?? '').sort().at(-1) ?? '',
    // 有未结束的检查时每 30 分钟放行一次，让跟进轮处理卡住的检查或审查
    pendingTick: open && pending ? Math.floor(now / PENDING_BUCKET_MS) : null,
  };
}

function readState() {
  if (!existsSync(STATE)) return null;
  return readFileSync(STATE, 'utf8');
}

function writeState(text) {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, text);
}

// main

// 测试 import 本文件时设 PRWATCH_IMPORT=1，跳过主流程
if (process.env.PRWATCH_IMPORT !== '1') {
  if ([REPO, PR, STATE].some((v) => v.startsWith('__'))) {
    console.error(`pr-watch-check: 占位没替换（REPO=${REPO} PR=${PR} STATE=${STATE}）`);
    process.exit(1);
  }
  let pr;
  try {
    pr = readPr();
  } catch (err) {
    console.error(`pr-watch-check: gh pr view ${REPO}#${PR} 失败：${err.message.split('\n')[0]}`);
    process.exit(1);
  }
  const next = JSON.stringify(toSnapshot(pr));
  const prev = readState();
  console.log('CINDY_PRECHECK_OK');
  if (prev === next) process.exit(2);
  writeState(next);
  process.exit(0);
}
