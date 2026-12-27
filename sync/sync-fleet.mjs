#!/usr/bin/env node
// @ts-check
/**
 * sync-fleet.mjs — Zero-hang, deterministic 5-device workspace & harness synchronization engine.
 *
 * Designed to run on `m4-pro` under Cindy Partner「工作台同步管家」.
 * Manages 5 personal workstations (full sync) + Linux gateways `praise-cloud`, `bwh-la` and `praise-cloud-sg` (harness-only):
 *   1. m1-max            (MacBook Pro, priority 1)
 *   2. m2-air            (MacBook Air, priority 2)
 *   3. m4-pro            (Mac mini M4 Pro, local host, priority 3)
 *   4. m3max             (MacBook Pro M3 Max, priority 4)
 *   5. praise-playstation (Windows PC, priority 5)
 * Plus harness-only rule sync to remote model gateways `praise-cloud`, `bwh-la` and `praise-cloud-sg` (GATEWAY_DEVICES): the two
 * rule repos arrive by `git bundle` and `apply-harness-live` runs as the gateway service user (`cindy`).
 * Gateways never join workspace/Obsidian scopes; no gateway installs a PR test runner.
 * Every apply-harness-live run gets `--device <id>`, so it writes that device's Cindy smart routes (`praise-*`).
 * SG-Cindy (`sg-cindy`, MODEL_GROUPS_ONLY_DEVICES) gets only its domestic-only smart
 * routes plus lightweight credential deny-locks, read and written over SSH without Node there.
 *
 * Anti-hang & safety guarantees:
 *   - Single-instance lock verifies process identity and reclaims dead, reused or invalid locks
 *   - 5s SSH ConnectTimeout + 8s probe timeout + 60s–90s bounded step timeout (PC on the slow DERP link: 30s / 33s,
 *     every step +25s; see SLOW_LINK_CONNECT_TIMEOUT_S) (`stdio: ['ignore', 'pipe', 'pipe']`)
 *   - Windows PC uses standalone tar + script via `scp` (`praise-playstation`) + `ssh praise-win-bash` (zero binary stdin piping)
 *   - Clean `main`/`master` Git repos fast-forwarded (`git pull --ff-only`); dirty/branch repos untouched & preserved
 *   - GitHub repos (`Project ClaudeHome`, `Review-pr`, ...) pushed to Windows via incremental `git bundle`;
 *     a public repo missing on Windows is cloned straight from GitHub instead of shipping a whole-repo bundle
 *   - This machine's local values (`~/.config/ai-workspace/local-values.json`, real ids that never enter a repo)
 *     merged into every personal device's copy: keys are only added, existing non-empty values are never replaced
 *   - Non-Git workspace docs + 4-Mac `Obsidian` synced via 3-phase `Collect -> Reconcile -> Distribute`
 *     with SHA-256 deduplication, 180-day tombstones, lossless conflict archiving, and mass-delete safety gate.
 */

import { isMain } from '../skills/approve-exec/scripts/lib/common.mjs';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { homedir, hostname, tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleepAsync } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadRoutesSpec,
  renderModelGroupsText,
  selectRoutesForDevice,
  validateRoutesSpec,
} from './apply-model-groups.mjs';
import { assertRouteSource, fingerprint, readRouteState, receiptFor, STATE_SUFFIX } from './route-guard.mjs';
import { CAPABILITIES_SOURCE, TASK_WORKFLOW_LINKS } from './apply-harness-live.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '..');

export const FLEET_DEVICES = [
  {
    id: 'm1-max',
    priority: 1,
    os: 'darwin',
    sshHost: 'm1-max',
    aiAgentDir: '/Users/praise/AI-Agent',
    obsidianDir: '/Users/praise/Obsidian',
  },
  {
    id: 'm2-air',
    priority: 2,
    os: 'darwin',
    sshHost: 'm2-air',
    aiAgentDir: '/Users/praise/AI-Agent',
    obsidianDir: '/Users/praise/Obsidian',
  },
  {
    id: 'm4-pro',
    priority: 3,
    os: 'darwin',
    sshHost: 'm4-pro',
    aiAgentDir: '/Users/praise/AI-Agent',
    obsidianDir: '/Volumes/AKB2/Obsidian',
  },
  {
    id: 'm3max',
    priority: 4,
    os: 'darwin',
    sshHost: 'm3max',
    aiAgentDir: '/Users/praise/AI-Agent',
    obsidianDir: '/Users/praise/Obsidian',
  },
  {
    id: 'praise-playstation',
    priority: 5,
    os: 'win32',
    sshHost: 'praise-win-bash',
    scpHost: 'praise-playstation',
    aiAgentDir: 'D:/Users/praise/AI-Agent',
    bashAiAgentDir: '/d/Users/praise/AI-Agent',
    winTmpScpDir: 'D:/Users/praise/_tmp/fleet-sync',
    winTmpBashDir: '/d/Users/praise/_tmp/fleet-sync',
    obsidianDir: null,
    // Post-sync selfcheck: tools this device does not use per global-rules/fleet-topology.md (recorded as skip).
    selfcheckSkip: {
      codex: 'PC 不用 Codex：本机没有 Codex 登录（global-rules/fleet-topology.md）',
    },
  },
];

// Remote model gateways: harness-only targets. Sessions whose model runs on a gateway load the gateway service
// user's ~/.claude rules, so the two rule repos are bundled there (no GitHub credentials needed) and
// apply-harness-live runs as that user. Gateways get `--skip-claude-md`: Cindy already copies the requesting
// device's ~/.claude/CLAUDE.md into each remote task directory, and a second copy is loaded twice.
export const GATEWAY_DEVICES = [
  {
    id: 'praise-cloud',
    os: 'linux',
    sshHost: 'praise-cloud',
    serviceUser: 'cindy',
    aiAgentDir: '/home/cindy/AI-Agent',
    stageDir: '/tmp/fleet-gateway-sync',
    testRunner: null,
  },
  {
    id: 'bwh-la',
    os: 'linux',
    sshHost: 'bwh-la',
    serviceUser: 'cindy',
    aiAgentDir: '/home/cindy/AI-Agent',
    stageDir: '/tmp/fleet-gateway-sync',
    testRunner: null,
  },
  {
    id: 'praise-cloud-sg',
    os: 'linux',
    sshHost: 'praise-cloud-sg',
    serviceUser: 'cindy',
    aiAgentDir: '/home/cindy/AI-Agent',
    stageDir: '/tmp/fleet-gateway-sync',
    testRunner: null,
  },
];

// Devices that only receive Cindy smart routes (plus lightweight credential deny-locks): no repos, no harness.
// SG-Cindy (`sg-cindy`) is domestic-only (may not run Claude, Google, or other
// overseas models), so its route list in model-groups.routes.json is restricted; the file is read and written over
// SSH (no Node needed).
export const MODEL_GROUPS_ONLY_DEVICES = [
  {
    id: 'sg-cindy',
    sshHost: 'cindy-sg-cindy',
    configDirs: ['/home/ubuntu/.config/Cindy', '/home/ubuntu/.config/CindyGlobal'],
  },
];

// Temporarily unreachable model-groups-only devices. When an id is listed here, connection failures are reported as
// notices instead of alerts so an expected outage does not paint the whole round as needs-attention.
export const DEFERRED_MODEL_GROUPS_DEVICES = new Set();

// Skills live in this repo except review-pr, which is installed from the Review-PR clone.
// `optional` repos never block the gateway harness apply: when one cannot be synced the gateway keeps what it has.
export const GATEWAY_REPOS = [
  { slug: 'ai-workspace', relPath: 'Claude/projects/Project ClaudeHome' },
  { slug: 'Review-PR', relPath: 'Claude/capabilities/source/Review-pr', optional: true },
];

export const IRIS_REPO_REL = 'Claude/projects/Project Iris';
export const WORKSPACE_REPO_REL = 'Claude/projects/Project ClaudeHome';
export const IRIS_EXPECTED_ORIGIN_RE = /(?:github\.com[:/])PraiseZhu\/project-iris(?:\.git)?$/i;

export const WINDOWS_BUNDLE_REPOS = [
  {
    key: 'ai-workspace',
    relPath: 'Claude/projects/Project ClaudeHome',
    repoSlug: 'ai-workspace',
  },
  {
    // The Mivo plugin belongs to the xindong organization.
    key: 'cindy-mivo-plugin',
    relPath: 'Claude/projects/Project Cindy-Mivo-Plugin',
    repoSlug: 'cindy-mivo-plugin',
    owner: 'xindong',
  },
  {
    // review-pr skill source. Public, so a missing clone comes straight from GitHub.
    key: 'review-pr',
    relPath: 'Claude/capabilities/source/Review-pr',
    repoSlug: 'Review-PR',
    publicClone: true,
  },
  {
    // Project Iris visual knowledge base. Public, so a missing clone comes straight from GitHub.
    key: 'project-iris',
    relPath: IRIS_REPO_REL,
    repoSlug: 'project-iris',
    publicClone: true,
  },
];

/** GitHub origin written into a fresh Windows clone; `owner` defaults to PraiseZhu. */
export function windowsBundleOriginUrl(repo) {
  return `https://github.com/${repo.owner || 'PraiseZhu'}/${repo.repoSlug}.git`;
}

/**
 * Refs for `git bundle create`. When Windows already has a commit that main descends from, ship only the
 * commits after it (`main ^<winHead>`); a whole-repo bundle of a large repo does not fit the upload timeout.
 * Otherwise (fresh clone, unknown head, or Windows already at main's tip, where `main ^<tip>` would be an
 * empty range that `git bundle create` refuses) fall back to the full `HEAD main` bundle.
 */
export function windowsBundleRefs(winHead, winHeadIsAncestor, mainHead) {
  return /^[0-9a-f]{40}$/.test(winHead) && winHeadIsAncestor && winHead !== mainHead
    ? ['main', `^${winHead}`]
    : ['HEAD', 'main'];
}

// Non-Git subdirectories inside AI-Agent that carry personal governance/workflow habits
export const WORKSPACE_DOC_SUBDIRS = [
  'Codex/plans',
  'Codex/reviews',
  'Codex/references',
  'Codex/history',
  'Codex/templates',
  'Codex/archive',
  'Antigravity/workflows',
  'Antigravity/tasks',
  'Antigravity/capabilities/source',
  'Antigravity/reference/history',
  'Claude/reference/code-style',
  'Claude/reference/devices',
  posix.join(CAPABILITIES_SOURCE, 'scripts'),
  posix.join(CAPABILITIES_SOURCE, 'templates'),
  'Claude/capabilities/source/bin',
];

const TASK_WORKFLOW_PATHS = Object.keys(TASK_WORKFLOW_LINKS)
  .map((runtimePath) => posix.join(CAPABILITIES_SOURCE, runtimePath));

function isTaskWorkflowPath(norm) {
  return TASK_WORKFLOW_PATHS.some((runtimePath) =>
    norm === runtimePath || norm.startsWith(runtimePath + '/'));
}

const FORBIDDEN_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  'target',
  '__pycache__',
  '.pytest_cache',
  '.cache',
  '_tmp',
  '.worktrees',
  '.cindy-worktrees',
  '.stfolder',
  '.trash',
  'codex-sessions',
]);

const HEAVY_ARTIFACT_DIR_RE = /-(evidence|protected-files|cleanup-files)$/i;
const HEAVY_ARCHIVE_EXT_RE = /\.(jsonl|zip|tar|tgz|gz|bz2|xz|7z|dmg|iso|mp4|mov|webm|avi|mkv)$/i;

const SENSITIVE_NAME_RE =
  /(^|\/)(auth\.json|credentials?[^/]*\.(json|ya?ml)|id_(rsa|ed25519)[^/]*|\.env(\.[^/]*)?)$|\.(pem|key|p12|pfx|sqlite(-wal|-shm)?|db|log|token\.json)$/i;

export const MAX_WORKSPACE_FILE_BYTES = 2 * 1024 * 1024; // 2 MB cap for habit/rule/doc files
export const MAX_SYNC_FILE_BYTES = 25 * 1024 * 1024; // 25 MB cap for Obsidian attachments
export const OFFLINE_ALERT_MS = 72 * 3600 * 1000; // 72 hours
const LOCK_ALERT_MS = 2 * 3600 * 1000;
export const TOMBSTONE_TTL_MS = 180 * 86400 * 1000; // 180 days
// 单机 Git 扫描要串行 fetch 全部仓（本机实测 apply 模式 ~70s，四台并行时更慢），
// 90s 会在 m1-max 上踩线超时，超时时 stderr 为空，报告里只剩一个空 error。
export const MAC_GIT_SCAN_TIMEOUT_MS = 240 * 1000;
export const WINDOWS_SCP_TIMEOUT_MS = 60 * 1000; // Windows 那台 SSH 往返 ~5s，20s 偶发踩线
// 文档扫描要把每个文件读出来算 SHA-256：m2-air 上工作区 17s、Obsidian〔1.4 万份〕34s，
// 它同时跑 Cindy / ego / WindowServer 时 load 可到 3.6–7.6，60s 上限会把整轮同步打成 ATTENTION。
export const MANIFEST_SCAN_TIMEOUT_MS = 180 * 1000;

// 扫描/传输失败时给出可判断的原因：优先保留 stderr，没有 stderr 就写清是超时还是退出码，
// 不让空字符串在报告里冒充成功。
export function describeScanFailure(result = {}) {
  if (result.failure) return result.failure;
  const stderr = String(result.stderr || '').trim();
  if (stderr) return stderr.slice(0, 200);
  if (result.timedOut) return 'timeout';
  return `exit-${result.status ?? 'unknown'}`;
}

// macOS 还会扫描日常开发仓，只有工作台仓跳过更新需要提醒。Windows 只提醒分发清单中的仓。
export function collectGitScanAlerts(gitSummary = {}) {
  const alerts = [];
  for (const [devId, result] of Object.entries(gitSummary)) {
    if (!result || typeof result !== 'object') continue;
    if (typeof result.error === 'string' && result.error !== '') {
      alerts.push(`设备 ${devId} 的 Git 扫描失败：${result.error}`);
      continue;
    }
    const workspace = 'Project ClaudeHome';
    const errors = Array.isArray(result.errors) ? result.errors : [];
    for (const error of errors) {
      if (error?.reason === 'retirement-read-failed') {
        alerts.push(`设备 ${devId} 的退役登记读取失败，本轮未扫描 Git 仓库`);
      } else if (error?.name === workspace && ['branch-read-failed', 'status-failed'].includes(error.reason)) {
        alerts.push(`设备 ${devId} 的 ${workspace} 读取失败（${error.reason}），本轮没有更新`);
      }
    }
    const skipped = Array.isArray(result.branchSkipped)
      ? result.branchSkipped.find((entry) => entry?.name === workspace)
      : undefined;
    if (skipped) {
      alerts.push(`设备 ${devId} 的 ${workspace} 当前分支为 ${skipped.branch}，本轮没有更新`);
    } else if (Array.isArray(result.dirtySkipped) && result.dirtySkipped.includes(workspace)) {
      alerts.push(`设备 ${devId} 的 ${workspace} 有未提交改动，本轮没有更新`);
    }
    for (const [repoKey, repoResult] of Object.entries(result)) {
      if (!repoResult || typeof repoResult !== 'object') continue;
      const action = String(repoResult.action || '');
      if (action === 'dirty-skipped' && WINDOWS_BUNDLE_REPOS.some((repo) => repo.key === repoKey)) {
        alerts.push(`设备 ${devId} 的 ${repoKey} 有未提交改动，本轮没有更新`);
        continue;
      }
      if (action === 'branch-skipped' && WINDOWS_BUNDLE_REPOS.some((repo) => repo.key === repoKey)) {
        const branch = String(repoResult.branch || 'non-main').trim();
        alerts.push(`设备 ${devId} 的 ${repoKey} 当前分支为 ${branch}，本轮没有更新`);
        continue;
      }
      if (action !== 'failed' && !action.endsWith('-failed')) continue;
      const reason = String(repoResult.error || repoResult.reason || action).trim().slice(0, 200);
      alerts.push(`设备 ${devId} 的 ${repoKey} Git 同步失败：${reason}`);
    }
  }
  return alerts;
}

// 报告里每台设备的装配摘要。ghBodyGuard 原样带上，验收方据此看终端 gh 检查有没有装上、哪个启动文件出错。
/** @returns {{error?:string, skills?:ReturnType<typeof skillsReportEntry>, [key:string]:unknown}} */
export function harnessReportEntry(summary = {}) {
  if (summary.error) return { error: summary.error };
  return {
    claudeFilesUpdated: summary.claudeFilesUpdated,
    claudeSettingsChanged: summary.claudeSettingsChanged,
    agentsSkillLinks: summary.agentsSkillLinks,
    modelGroups: summary.modelGroups,
    ghBodyGuard: summary.ghBodyGuard,
    ...(summary.skills ? { skills: skillsReportEntry(summary.skills) } : {}),
  };
}

// 技能装在哪：只留判断切换是否成功要看的字段。
export function skillsReportEntry(skills = {}) {
  return {
    mode: skills.mode,
    activeTarget: skills.activeTarget,
    reviewPr: skills.reviewPr ? { action: skills.reviewPr.action, target: skills.reviewPr.target } : null,
    carried: skills.carried || [],
    migrated: skills.migrated
      ? { copied: (skills.migrated.copied || []).length, kept: (skills.migrated.kept || []).length }
      : null,
    errors: skills.errors || [],
    needsRestore: (skills.needsRestore || []).map(({ linkPath, backupPath, error }) => ({ linkPath, backupPath, error })),
  };
}

/**
 * Alerts for a device's skills install. A link left missing (moving the old one back failed) gets its own alert that
 * leads with what to do and keeps both paths whole; every other error means nothing was switched ("kept as is").
 */
export function skillsAlerts(devId, skills) {
  if (!skills) return [];
  const alerts = [];
  const restore = skills.needsRestore || [];
  for (const r of restore) {
    alerts.push(`${devId} 技能链接缺失，需要手动恢复：把备份 ${r.backupPath} 改名回 ${r.linkPath}`);
  }
  const restoreErrors = new Set(restore.map((r) => r.error));
  const kept = (skills.errors || []).filter((e) => !restoreErrors.has(e));
  if (kept.length) alerts.push(`${devId} 技能安装保留了原样：${kept.join('；').slice(0, 200)}`);
  if (skills.reviewPr?.action === 'kept-existing') {
    alerts.push(`${devId} 读不到 Review-PR 克隆，review-pr 保留该机现有安装`);
  } else if (skills.reviewPr?.action === 'missing') {
    alerts.push(`${devId} 读不到 Review-PR 克隆，该机也没有现成的 review-pr`);
  }
  return alerts;
}

/**
 * Alerts for a device's smart routes (`modelGroups`) sync: write error, plus any drifted or blocked route ids
 * aggregated across all target files on that device.
 * @param {string} devId
 * @param {{error?: string, results?: {drift?: string[], blocked?: string[]}[]} | null | undefined} modelGroups
 * @param {{includeError?: boolean}} [options]
 */
export function modelGroupsAlerts(devId, modelGroups, { includeError = true } = {}) {
  if (!modelGroups) return [];
  const alerts = [];
  if (includeError && modelGroups.error) {
    alerts.push(`${devId} 智能路由写入失败：${modelGroups.error}`);
  }
  const results = Array.isArray(modelGroups.results) ? modelGroups.results : [];
  const driftIds = [...new Set(results.flatMap((r) => (Array.isArray(r?.drift) ? r.drift : [])))];
  const blockedIds = [...new Set(results.flatMap((r) => (Array.isArray(r?.blocked) ? r.blocked : [])))];
  if (driftIds.length > 0) {
    alerts.push(`${devId} 智能路由存在漂移（已保留未覆盖）：${driftIds.join(', ')}`);
  }
  if (blockedIds.length > 0) {
    alerts.push(`${devId} 智能路由被拦截：${blockedIds.join(', ')}`);
  }
  return alerts;
}

const WORKSPACE_ROOT_CHECK = 'sync/check-workspace-roots.mjs';
const PROJECT_COMPLIANCE_CHECK = 'claude/scripts/check-projects-compliance.sh';
const INSTALL_PRE_COMMIT_HOOKS = 'claude/scripts/install-pre-commit-hooks.sh';

function healthCheckEntry(result) {
  return {
    status: result.ok ? 'pass' : 'fail',
    exitCode: result.status ?? null,
    output: String(result.stdout || result.stderr || '').trim().slice(0, 1000),
  };
}

async function runDeviceHealthChecksAsync(dev, selfId) {
  const root = dev.id === selfId ? dev.aiAgentDir : dev.os === 'win32' ? dev.bashAiAgentDir : dev.aiAgentDir;
  const workspaceScript = `${root}/Claude/projects/Project ClaudeHome/${WORKSPACE_ROOT_CHECK}`;
  const complianceScript = `${root}/Claude/projects/Project ClaudeHome/${PROJECT_COMPLIANCE_CHECK}`;
  const installHooksScript = `${root}/Claude/projects/Project ClaudeHome/${INSTALL_PRE_COMMIT_HOOKS}`;
  const invoke = async (executable, script, args, timeout) => {
    if (dev.id === selfId) return runLocalAsync(executable, [script, ...args], { timeout });
    if (dev.os === 'win32') return dev.ssh(`${executable} ${shQuote(script)} ${args.map(shQuote).join(' ')}`, { timeout });
    return dev.ssh(`${executable} ${shQuote(script)} ${args.map(shQuote).join(' ')}`, { timeout });
  };
  const [workspace, compliance, hooksInstall] = await Promise.all([
    invoke('node', workspaceScript, ['--root', dev.aiAgentDir], 30_000),
    invoke('bash', complianceScript, ['--root', dev.aiAgentDir], 30_000),
    invoke('bash', installHooksScript, ['--root', dev.aiAgentDir], 30_000),
  ]);
  return {
    workspaceRoots: healthCheckEntry(workspace),
    projectsCompliance: healthCheckEntry(compliance),
    hooksInstall: healthCheckEntry(hooksInstall),
  };
}

async function runFleetHealthChecksAsync(onlineDevs, selfId, alerts) {
  /** @type {FleetReport['healthChecks']} */
  const checks = {};
  await Promise.all(onlineDevs.map(async (dev) => {
    try {
      checks[dev.id] = await runDeviceHealthChecksAsync(dev, selfId);
      for (const [name, result] of Object.entries(checks[dev.id])) {
        if (result.status === 'fail') alerts.push(`${dev.id} ${name} 报告有问题（退出码 ${result.exitCode ?? 'unknown'}）`);
      }
    } catch (error) {
      checks[dev.id] = {
        workspaceRoots: { status: 'error', output: String(error.message || error).slice(0, 200) },
        projectsCompliance: { status: 'error', output: String(error.message || error).slice(0, 200) },
      };
      alerts.push(`${dev.id} 顶层白名单或项目体检执行失败：${String(error.message || error).slice(0, 160)}`);
    }
  }));
  return checks;
}

// Paths with exactly one writer. Their content is taken from the writer only: other devices' copies are never
// treated as edits, so a stale copy left behind by an earlier round cannot raise a conflict or overwrite the writer.
// The dashboard state cache is written by the board sync run that is only allowed on m4-pro; everything else is a
// broadcast copy of what that run produced.
export const SINGLE_WRITER_PREFIXES = Object.freeze([
  { prefix: 'Claude/capabilities/source/scripts/task-dashboard-state/', writerId: 'm4-pro' },
]);

export function singleWriterFor(relPath) {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  return SINGLE_WRITER_PREFIXES.find((entry) => norm === entry.prefix.replace(/\/$/, '') || norm.startsWith(entry.prefix)) || null;
}

function reconcileSingleWriterPath({
  relPath,
  writerId,
  massDeleteBlocked,
  orderedOnline,
  manifests,
  baselines,
  nextTombstones,
  canonical,
  actions,
  nowMs,
}) {
  if (!orderedOnline.includes(writerId)) return;
  const entry = manifests[writerId]?.[relPath];
  const base = baselines[writerId]?.[relPath];
  if (!entry) {
    // A missing file alone (e.g. after a blocked scan) is not evidence of a deletion.
    if (massDeleteBlocked.has(writerId)) return;
    if (!base && nextTombstones[relPath]?.deletedBy !== writerId) return;
    if (base) {
      nextTombstones[relPath] = {
        deletedAtMs: nowMs,
        deletedBy: writerId,
        prevSha256: base.sha256 || '',
      };
    }
    for (const devId of orderedOnline) {
      if (devId !== writerId && !massDeleteBlocked.has(devId) && manifests[devId]?.[relPath]) {
        actions[devId].toDelete.push(relPath);
      }
    }
    return;
  }
  delete nextTombstones[relPath];
  canonical[relPath] = {
    sha256: entry.sha256,
    mtimeMs: entry.mtimeMs || 0,
    size: entry.size || 0,
    sourceDevice: writerId,
  };
  for (const devId of orderedOnline) {
    if (manifests[devId]?.[relPath]?.sha256 !== entry.sha256) {
      actions[devId].toReceive.push({ relPath, fromDevice: writerId, sha256: entry.sha256 });
    }
  }
}

export function isIgnoredRelPath(relPath) {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || isTaskWorkflowPath(norm)) return true;
  const parts = norm.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return true;
    if (FORBIDDEN_SEGMENTS.has(part)) return true;
    if (HEAVY_ARTIFACT_DIR_RE.test(part)) return true;
    if (part === '.DS_Store' || part === 'Thumbs.db' || part.startsWith('._')) return true;
    if (part.startsWith('.stignore') || part.includes('.sync-conflict-')) return true;
    if (part.endsWith('.bak') || /\.bak[-.]/.test(part)) return true;
  }
  if (HEAVY_ARCHIVE_EXT_RE.test(norm)) return true;
  if (norm.startsWith('.obsidian/workspace') && norm.endsWith('.json')) return true;
  if (SENSITIVE_NAME_RE.test(norm)) return true;
  return false;
}

function inspectProcess(pid) {
  /** @type {import('node:child_process').SpawnSyncOptionsWithStringEncoding} */
  const options = { encoding: 'utf8', timeout: 5000, windowsHide: true };
  if (process.platform === 'win32') {
    const result = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `$proc = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if ($proc) { $proc.CreationDate.ToUniversalTime().ToString('o'); $proc.CommandLine }`,
    ], options);
    const [start, command] = (result.stdout || '').trim().split(/\r?\n/, 2);
    return result.status === 0 && start && command ? { start, command } : null;
  }
  const result = spawnSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'stat=', '-o', 'command='], {
    ...options,
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  const match = (result.stdout || '').match(/^\s*(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(.+)/);
  return result.status === 0 && match ? { start: match[1], zombie: match[2].startsWith('Z'), command: match[3] } : null;
}

function staleLockReason(holder) {
  if (!Number.isInteger(holder?.pid) || holder.pid <= 0 || holder.pid > 0x7fffffff ||
    !Number.isFinite(holder.startedAtMs) || holder.startedAtMs <= 0 ||
    (holder.processStart !== undefined && typeof holder.processStart !== 'string')) return 'invalid-lock';
  try {
    process.kill(holder.pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return 'dead-process';
    if (error.code !== 'EPERM') return null;
  }
  const identity = inspectProcess(holder.pid);
  if (!identity) return null;
  if (identity.zombie) return 'dead-process';
  const sameProcess = holder.processStart
    ? holder.processStart === identity.start
    : holder.pid === process.pid || /(?:^|[\s/\\])sync-fleet\.mjs(?=["'\s]|$)/.test(identity.command);
  return sameProcess ? null : 'reused-pid';
}

function lockFileIdentity(path) {
  try {
    const info = lstatSync(path, { bigint: true });
    return info.dev + '-' + info.ino;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** @returns {{acquired:boolean, holderPid?:number, ageMs?:number, reclaimed?:string, release?:()=>void}} */
export function acquireSingleInstanceLock(lockPath, nowMs = Date.now()) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const payload = { pid: process.pid, startedAtMs: nowMs, host: hostname(), processStart: inspectProcess(process.pid)?.start };
  const candidatePath = lockPath + '.tmp-' + randomUUID();
  writeFileSync(candidatePath, JSON.stringify(payload), { flag: 'wx' });
  const ownIdentity = lockFileIdentity(candidatePath);
  const publish = (reclaimed = null) => {
    try {
      linkSync(candidatePath, lockPath);
    } catch (error) {
      if (error.code === 'EEXIST') return null;
      throw error;
    }
    return {
      acquired: true,
      reclaimed,
      release() {
        if (lockFileIdentity(lockPath) === ownIdentity) unlinkSync(lockPath);
      },
    };
  };
  try {
    const published = publish();
    if (published) return published;
    const identity = lockFileIdentity(lockPath);
    let holder;
    try {
      holder = JSON.parse(readFileSync(lockPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return publish() ?? { acquired: false };
      if (!(error instanceof SyntaxError)) throw error;
    }
    const reason = staleLockReason(holder);
    const blocked = { acquired: false, holderPid: holder?.pid, ageMs: nowMs - holder?.startedAtMs };
    if (!reason) return blocked;
    const reaper = acquireSingleInstanceLock(join(dirname(lockPath), '.reap-sync-lock-' + identity), nowMs);
    if (!reaper.acquired) return blocked;
    try {
      if (!identity || lockFileIdentity(lockPath) !== identity) return blocked;
      unlinkSync(lockPath);
      return publish(reason) ?? blocked;
    } finally {
      reaper.release();
    }
  } finally {
    unlinkSync(candidatePath);
  }
}

function describeLockContention(lock) {
  const alerts = lock.ageMs > LOCK_ALERT_MS
    ? [`同步锁被 PID ${lock.holderPid} 占用 ${(lock.ageMs / 3600_000).toFixed(1)} 小时，可能卡死`]
    : [];
  return { status: alerts.length ? 'ATTENTION' : 'SKIPPED_LOCKED', holderPid: lock.holderPid, alerts };
}

/**
 * Pure deterministic 3-way/N-way reconciliation engine across online devices.
 */
export function reconcileScope({
  devices = FLEET_DEVICES,
  onlineIds = [],
  preferSourceId = null,
  manifests = {},
  baselines = {},
  tombstones = {},
  nowMs = Date.now(),
  massDeleteRatio = 0.15,
  massDeleteMinCount = 10,
  tombstoneTtlMs = TOMBSTONE_TTL_MS,
  allowMassDelete = false,
}) {
  const priorityMap = new Map(devices.map((d, idx) => [d.id, d.priority ?? idx + 1]));
  const orderedOnline = [...onlineIds].sort(
    (a, b) => (priorityMap.get(a) ?? 99) - (priorityMap.get(b) ?? 99),
  );

  // Prune expired tombstones
  const nextTombstones = {};
  for (const [rel, t] of Object.entries(tombstones || {})) {
    if (!isIgnoredRelPath(rel) && t && nowMs - (t.deletedAtMs || 0) <= tombstoneTtlMs) {
      nextTombstones[rel] = { ...t };
    }
  }

  // Mass-delete safety gate per online device
  const massDeleteBlocked = new Set();
  const alerts = [];
  for (const devId of orderedOnline) {
    const base = baselines[devId] || {};
    const cur = manifests[devId] || {};
    const baseKeys = Object.keys(base).filter((k) => !isIgnoredRelPath(k));
    if (baseKeys.length >= massDeleteMinCount) {
      let missingCount = 0;
      for (const k of baseKeys) {
        if (!cur[k]) missingCount += 1;
      }
      if (
        !allowMassDelete &&
        missingCount > massDeleteMinCount &&
        missingCount / baseKeys.length > massDeleteRatio
      ) {
        massDeleteBlocked.add(devId);
        alerts.push(
          `防误删安全闸拦截：${devId} 单轮减少 ${missingCount}/${baseKeys.length} 个文件，已暂停采信该设备的删除操作`,
        );
      }
    }
  }

  const allPaths = new Set();
  for (const devId of orderedOnline) {
    for (const k of Object.keys(manifests[devId] || {})) {
      if (!isIgnoredRelPath(k)) allPaths.add(k);
    }
    for (const k of Object.keys(baselines[devId] || {})) {
      if (!isIgnoredRelPath(k)) allPaths.add(k);
    }
  }

  const canonical = {}; // relPath -> { sha256, mtimeMs, size, sourceDevice }
  const conflicts = [];
  const bootstrapDivergences = [];
  const actions = Object.fromEntries(
    orderedOnline.map((id) => [id, { toUploadFrom: [], toReceive: [], toDelete: [] }]),
  );

  for (const relPath of [...allPaths].sort()) {
    const singleWriter = singleWriterFor(relPath);
    if (singleWriter) {
      reconcileSingleWriterPath({
        relPath,
        writerId: singleWriter.writerId,
        massDeleteBlocked,
        orderedOnline,
        manifests,
        baselines,
        nextTombstones,
        canonical,
        actions,
        nowMs,
      });
      continue;
    }

    const presentDevs = orderedOnline.filter((id) => Boolean(manifests[id]?.[relPath]));
    const deletedByDevs = orderedOnline.filter(
      (id) =>
        Boolean(baselines[id]?.[relPath]) &&
        !manifests[id]?.[relPath] &&
        !massDeleteBlocked.has(id),
    );
    const existingTomb = nextTombstones[relPath];

    const survivors = [];
    for (const devId of presentDevs) {
      const entry = manifests[devId][relPath];
      const baseEntry = baselines[devId]?.[relPath];
      const hadBase = Boolean(baseEntry);
      const changedSinceBase = !hadBase || baseEntry.sha256 !== entry.sha256;

      // Check if an offline device came back with a stale tombstoned file
      if (existingTomb && !hadBase) {
        if (
          entry.sha256 === existingTomb.prevSha256 ||
          (entry.mtimeMs || 0) <= (existingTomb.deletedAtMs || 0)
        ) {
          continue;
        }
      }
      if (existingTomb && hadBase && !changedSinceBase) {
        continue;
      }
      // If another device deleted this file and this device did NOT modify it since baseline, deletion wins
      if (deletedByDevs.length > 0 && hadBase && !changedSinceBase) {
        continue;
      }
      survivors.push({
        devId,
        sha256: entry.sha256,
        mtimeMs: entry.mtimeMs || 0,
        size: entry.size || 0,
        hadBase,
        changedSinceBase,
        isBootstrap: Object.keys(baselines[devId] || {}).length === 0,
      });
    }

    if (survivors.length === 0) {
      if (deletedByDevs.length > 0 || existingTomb) {
        const delDev = deletedByDevs[0];
        nextTombstones[relPath] = existingTomb || {
          deletedAtMs: nowMs,
          deletedBy: delDev,
          prevSha256: baselines[delDev]?.[relPath]?.sha256 || '',
        };
        for (const devId of presentDevs) {
          if (!massDeleteBlocked.has(devId)) {
            actions[devId].toDelete.push(relPath);
          }
        }
      }
      continue;
    }

    // Survivors exist -> clear any tombstone
    delete nextTombstones[relPath];

    // Group survivors by SHA-256 (content deduplication)
    const bySha = new Map();
    for (const s of survivors) {
      if (!bySha.has(s.sha256)) {
        bySha.set(s.sha256, {
          sha256: s.sha256,
          maxMtimeMs: s.mtimeMs,
          size: s.size,
          bestDev: s.devId,
          bestPriority: priorityMap.get(s.devId) ?? 99,
          anyChangedNonBootstrap: s.changedSinceBase && !s.isBootstrap,
          anyBootstrap: s.isBootstrap,
          devs: [s.devId],
        });
      } else {
        const g = bySha.get(s.sha256);
        g.devs.push(s.devId);
        if (s.mtimeMs > g.maxMtimeMs) g.maxMtimeMs = s.mtimeMs;
        const prio = priorityMap.get(s.devId) ?? 99;
        if (prio < g.bestPriority) {
          g.bestPriority = prio;
          g.bestDev = s.devId;
        }
        if (s.changedSinceBase && !s.isBootstrap) g.anyChangedNonBootstrap = true;
        if (s.isBootstrap) g.anyBootstrap = true;
      }
    }

    const groups = [...bySha.values()];
    let candidateGroups = groups;
    const genuinelyEditedGroups = groups.filter((g) => g.anyChangedNonBootstrap);
    if (genuinelyEditedGroups.length > 0) {
      candidateGroups = genuinelyEditedGroups;
    }

    candidateGroups.sort((a, b) => {
      if (b.maxMtimeMs !== a.maxMtimeMs) return b.maxMtimeMs - a.maxMtimeMs;
      return a.bestPriority - b.bestPriority;
    });

    const winner = candidateGroups[0];
    const stageSource =
      preferSourceId && winner.devs.includes(preferSourceId) ? preferSourceId : winner.bestDev;
    canonical[relPath] = {
      sha256: winner.sha256,
      mtimeMs: winner.maxMtimeMs,
      size: winner.size,
      sourceDevice: stageSource,
    };

    if (groups.length > 1) {
      const losingGroups = groups.filter((g) => g.sha256 !== winner.sha256);
      // Real multi-device conflict if >= 2 genuinely edited groups diverged
      if (genuinelyEditedGroups.length >= 2) {
        conflicts.push({
          relPath,
          winnerDevice: winner.bestDev,
          winnerSha256: winner.sha256,
          losers: losingGroups.map((g) => ({ device: g.bestDev, sha256: g.sha256, mtimeMs: g.maxMtimeMs })),
        });
      } else if (losingGroups.some((g) => g.anyBootstrap)) {
        bootstrapDivergences.push({
          relPath,
          winnerDevice: winner.bestDev,
          winnerSha256: winner.sha256,
          losers: losingGroups.map((g) => ({ device: g.bestDev, sha256: g.sha256, mtimeMs: g.maxMtimeMs })),
        });
      }
    }

    for (const devId of orderedOnline) {
      const curSha = manifests[devId]?.[relPath]?.sha256;
      if (curSha !== winner.sha256) {
        actions[devId].toReceive.push({
          relPath,
          fromDevice: stageSource,
          sha256: winner.sha256,
        });
      }
    }
  }

  return {
    canonical,
    nextTombstones,
    conflicts,
    bootstrapDivergences,
    massDeleteBlocked: [...massDeleteBlocked],
    alerts,
    actions,
  };
}

// ── Local & SSH Transport Helpers ────────────────────────────────────────────

export const SSH_CONNECT_TIMEOUT_S = 5;
export const PROBE_TIMEOUT_MS = 8_000;

/**
 * Per-device SSH connect timeout (seconds) for links that are reachable but slow to set up. Other devices keep
 * SSH_CONNECT_TIMEOUT_S. Every step timeout of such a device (probe, scp, scripts) grows by the same extra
 * seconds, so a slow handshake does not eat the step's own budget.
 *
 * A relayed SSH connection to the PC can take over 18 s to establish. A shorter probe can skip a reachable PC.
 * Allow 30 s for connection (33 s probe). Post-sync selfcheck: 30 s connect + remote watchdog worst case
 * 126 s = 156 s, inside its SELFCHECK_SSH_TIMEOUT_MS + 25 s = 175 s.
 */
export const SLOW_LINK_CONNECT_TIMEOUT_S = {
  'praise-playstation': 30,
};

export function sshConnectTimeoutFor(devId) {
  return SLOW_LINK_CONNECT_TIMEOUT_S[devId] ?? SSH_CONNECT_TIMEOUT_S;
}

/** Extra milliseconds added to every step timeout of a device whose connect timeout was raised. */
export function slowLinkExtraMs(devId) {
  return (sshConnectTimeoutFor(devId) - SSH_CONNECT_TIMEOUT_S) * 1000;
}

export function probeTimeoutMsFor(devId) {
  return PROBE_TIMEOUT_MS + slowLinkExtraMs(devId);
}

export function sshCommonArgs(connectTimeoutS = SSH_CONNECT_TIMEOUT_S) {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeoutS}`,
    '-o',
    'ServerAliveInterval=5',
    '-o',
    'ServerAliveCountMax=2',
    '-o',
    'StrictHostKeyChecking=accept-new',
  ];
}

const SSH_COMMON_ARGS = sshCommonArgs();

function detectSelfDeviceId() {
  if (process.env.FLEET_SELF_ID) return process.env.FLEET_SELF_ID;
  if (existsSync('/Volumes/AKB2/Obsidian')) return 'm4-pro';
  const h = hostname().toLowerCase();
  if (h.includes('mini') || h.includes('m4')) return 'm4-pro';
  if (h.includes('air') || h.includes('m2')) return 'm2-air';
  if (h.includes('m3')) return 'm3max';
  if (process.platform === 'win32') return 'praise-playstation';
  return 'm1-max';
}

const DEFAULT_ENV_PATH = `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`;

/** @typedef {{timeout?: number, cwd?: string, env?: NodeJS.ProcessEnv, input?: string}} CommandOptions */
/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {CommandOptions} [options]
 */
function runAsync(cmd, args, { timeout = 60_000, cwd, env, input } = {}) {
  return new Promise((resolvePromise) => {
    const usePipeIn = input !== undefined;
    const child = spawn(cmd, args, {
      cwd,
      env: {
        ...process.env,
        PATH: DEFAULT_ENV_PATH,
        DEVELOPER_DIR: '/Library/Developer/CommandLineTools',
        ...env,
      },
      stdio: [usePipeIn ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const maxBytes = 64 * 1024 * 1024;
    let outChunks = [];
    let outLen = 0;
    let errChunks = [];
    let errLen = 0;
    let timedOut = false;
    let settled = false;

    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({
        ok: !timedOut && status === 0,
        status,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
      });
    };

    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 2000);
    }, timeout);

    child.stdout.on('data', (chunk) => {
      if (outLen < maxBytes) {
        outChunks.push(chunk);
        outLen += chunk.length;
      }
    });
    child.stderr.on('data', (chunk) => {
      if (errLen < maxBytes) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });
    child.on('error', (err) => {
      errChunks.push(Buffer.from(String(err.message || err), 'utf8'));
      finish(1);
    });
    child.on('close', (code) => finish(code));

    if (usePipeIn) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {CommandOptions} [options]
 */
function runLocal(cmd, args, { timeout = 60_000, cwd, env } = {}) {
  const proc = spawnSync(cmd, args, {
    cwd,
    env: {
      ...process.env,
      PATH: DEFAULT_ENV_PATH,
      DEVELOPER_DIR: '/Library/Developer/CommandLineTools',
      ...env,
    },
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: proc.status === 0,
    status: proc.status,
    stdout: proc.stdout || '',
    stderr: proc.stderr || '',
    timedOut: /** @type {NodeJS.ErrnoException} */ (proc.error)?.code === 'ETIMEDOUT',
  };
}

function runLocalAsync(cmd, args, opts = {}) {
  return runAsync(cmd, args, opts);
}

function runMacSshAsync(sshHost, script, { timeout = 60_000, execFile = runAsync, sshArgs = SSH_COMMON_ARGS } = {}) {
  const wrapped = `export PATH="$HOME/.local/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; export DEVELOPER_DIR="/Library/Developer/CommandLineTools"; ${script}`;
  return execFile('ssh', [...sshArgs, sshHost, wrapped], { timeout });
}

const WINDOWS_COMMAND_STARTED = '__FLEET_WINDOWS_COMMAND_STARTED__';

function runWinBashAsync(dev, bashCmd, { timeout = 60_000, execFile = runAsync, sshArgs = SSH_COMMON_ARGS } = {}) {
  return execFile('ssh', [...sshArgs, dev.sshHost], {
    input: `printf '%s\\n' '${WINDOWS_COMMAND_STARTED}'\n${bashCmd}\n`,
    timeout,
  });
}

function scpToRemoteAsync(localPath, remoteHost, remotePath, { timeout = 90_000, execFile = runAsync, sshArgs = SSH_COMMON_ARGS } = {}) {
  return execFile('scp', [...sshArgs, localPath, `${remoteHost}:${remotePath}`], { timeout });
}

function scpFromRemoteAsync(remoteHost, remotePath, localPath, { timeout = 90_000, execFile = runAsync, sshArgs = SSH_COMMON_ARGS } = {}) {
  mkdirSync(dirname(localPath), { recursive: true });
  return execFile('scp', [...sshArgs, `${remoteHost}:${remotePath}`, localPath], { timeout });
}

function windowsConnectionFailure(command, result, started) {
  if (result.ok) return false;
  if (result.timedOut) return !started;
  if (command === 'ssh' && result.status !== 255) return false;
  return String(result.stderr || '').split(/\r?\n/).some((line) => {
    const diagnostic = line.trim()
      .replace(/^(?:.*[\\/])?(?:ssh|scp)(?:\.exe)?:\s*/i, '')
      .replace(/^kex_exchange_identification:\s*(?:read:\s*)?/i, '');
    return /^connect to host \S+ port \d+: (?:.*timed out|Connection refused)$/i.test(diagnostic) ||
      /^Connection to \S+ (?:port \d+ timed out|closed by remote host\.?)$/i.test(diagnostic) ||
      /^Connection (?:closed|reset)(?: (?:by|with) .+)?$/i.test(diagnostic) ||
      /^Connection (?:refused|timed out(?: during banner exchange)?)$/i.test(diagnostic) ||
      /^lost connection$/i.test(diagnostic);
  });
}

function bindFleetTransport(dev, execFile, sleep, notices) {
  const host = dev.scpHost ?? dev.sshHost;
  const runWindows = async (command, args, options) => {
    let result = await execFile(command, args, options);
    const marker = new RegExp('^' + WINDOWS_COMMAND_STARTED + '\\r?\\n', 'm');
    const started = (attempt) => command === 'ssh' && marker.test(attempt.stdout || '');
    const connectionFailed = (attempt) => windowsConnectionFailure(command, attempt, started(attempt));
    if (connectionFailed(result) && !started(result)) {
      await sleep(10_000);
      result = await execFile(command, args, options);
      if (result.ok) notices.push(`${dev.id} ${command} 重试 1 次后成功`);
    }
    const stdout = String(result.stdout || '').replace(marker, '');
    if (result.ok) return { ...result, stdout };
    const firstLine = describeScanFailure(result).split(/\r?\n/, 1)[0];
    const failure = connectionFailed(result)
      ? `连不上 ${dev.id}：${firstLine}`
      : `脚本出错：${firstLine}`;
    return { ...result, stdout, failure };
  };
  const execute = dev.os === 'win32' ? runWindows : execFile;
  // Slow links get a longer ConnectTimeout and the same extra seconds on every step timeout.
  const sshArgs = sshCommonArgs(sshConnectTimeoutFor(dev.id));
  const extraMs = slowLinkExtraMs(dev.id);
  const opts = (options, defaultTimeout) => ({
    ...options,
    timeout: (options?.timeout ?? defaultTimeout) + extraMs,
    execFile: execute,
    sshArgs,
  });
  return {
    ...dev,
    ssh: dev.os === 'win32'
      ? (script, options) => runWinBashAsync(dev, script, opts(options, 60_000))
      : (script, options) => runMacSshAsync(dev.sshHost, script, opts(options, 60_000)),
    upload: (local, remote, options) => scpToRemoteAsync(local, host, remote, opts(options, 90_000)),
    download: (remote, local, options) => scpFromRemoteAsync(host, remote, local, opts(options, 90_000)),
  };
}

async function probeDeviceAsync(dev, selfId) {
  if (dev.id === selfId) return { online: true, latencyMs: 0 };
  const t0 = Date.now();
  // dev.ssh adds the slow-link extra on top, so the PC probe waits probeTimeoutMsFor(dev.id) in total.
  const res = await dev.ssh('echo READY', { timeout: PROBE_TIMEOUT_MS });
  return {
    online: res.ok && res.stdout.includes('READY'),
    latencyMs: Date.now() - t0,
    error: res.ok ? '' : describeScanFailure(res),
  };
}

// ── Post-sync selfcheck (B1) ───────────────────────────────────────────
// After the harness is wired, every personal device runs `claude doctor` and `codex doctor --json` in its login
// shell; the verdicts reuse the graybox G2/G3 judges so the CI graybox and the fleet selfcheck agree.

export const SELFCHECK_TOOLS = ['claude', 'codex'];
export const SELFCHECK_CLAUDE_TIMEOUT_S = 45;
export const SELFCHECK_CODEX_TIMEOUT_S = 60;
export const SELFCHECK_VERSION_TIMEOUT_S = 15;
export const SELFCHECK_SSH_TIMEOUT_MS = 150 * 1000;
const SELFCHECK_MARK = '__FLEET_SELFCHECK__';
const SELFCHECK_ISSUE_MAX = 600;

let selfcheckJudges = null;
export async function loadSelfcheckJudges() {
  selfcheckJudges ??= await import('../scripts/e2e/workbench-graybox.mjs');
  return selfcheckJudges;
}

/**
 * Shell body (POSIX sh: runs under `zsh -lic` on Macs and `bash -lc` in Git Bash on Windows). Each doctor runs
 * under an in-shell watchdog: macOS has no `timeout`, and an SSH timeout alone leaves a hung doctor behind.
 */
export function buildSelfcheckScript({
  os = 'darwin',
  tools = SELFCHECK_TOOLS,
  claudeTimeoutS = SELFCHECK_CLAUDE_TIMEOUT_S,
  codexTimeoutS = SELFCHECK_CODEX_TIMEOUT_S,
} = {}) {
  const lines = [
    'set +m 2>/dev/null',
    'cd "${TMPDIR:-/tmp}" 2>/dev/null || cd "$HOME"',
    'fleet_sc_which() { if [ -n "$ZSH_VERSION" ]; then whence -p "$1" 2>/dev/null; else type -P "$1" 2>/dev/null; fi; }',
    'fleet_sc_run() {',
    '  _secs=$1; shift',
    '  "$@" </dev/null &',
    '  _pid=$!',
    '  ( sleep "$_secs"; kill -TERM "$_pid" 2>/dev/null; sleep 2; kill -KILL "$_pid" 2>/dev/null ) </dev/null >/dev/null 2>&1 &',
    '  _wd=$!',
    // Reap both jobs with the shell's own stderr dropped: otherwise bash prints "Terminated" job notices into the
    // caller's 2>&1 output. The doctor's own stderr was bound when it started, so it is unaffected.
    '  { wait "$_pid"; } 2>/dev/null; _rc=$?',
    '  { kill "$_wd"; wait "$_wd"; } 2>/dev/null',
    '  return $_rc',
    '}',
  ];
  if (tools.includes('claude')) {
    lines.push('_claude=$(fleet_sc_which claude)');
    if (os === 'win32') {
      // Cindy ships its own claude.exe on Windows and runs it against the same ~/.claude; fall back to the newest one.
      lines.push(
        'if [ -z "$_claude" ]; then _appdata=$(cygpath -u "$APPDATA" 2>/dev/null || printf %s "$APPDATA"); ' +
          '_claude=$(ls -d "$_appdata"/CindyGlobal/claude-code/*/claude.exe 2>/dev/null | sort -V | tail -n 1); fi',
      );
    }
    lines.push(
      `printf '%s\\n' "${SELFCHECK_MARK} begin claudeversion"`,
      `if [ -n "$_claude" ]; then fleet_sc_run ${SELFCHECK_VERSION_TIMEOUT_S} "$_claude" --version 2>&1; _rc=$?; else _rc=missing; fi`,
      `printf '\\n%s\\n' "${SELFCHECK_MARK} end claudeversion $_rc"`,
      `printf '%s\\n' "${SELFCHECK_MARK} begin claude $_claude"`,
      `if [ -n "$_claude" ]; then fleet_sc_run ${claudeTimeoutS} "$_claude" doctor 2>&1; _rc=$?; else _rc=missing; fi`,
      `printf '\\n%s\\n' "${SELFCHECK_MARK} end claude $_rc"`,
    );
  }
  if (tools.includes('codex')) {
    lines.push(
      '_codex=$(fleet_sc_which codex)',
      `printf '%s\\n' "${SELFCHECK_MARK} begin codex $_codex"`,
      `if [ -n "$_codex" ]; then fleet_sc_run ${codexTimeoutS} "$_codex" doctor --json 2>/dev/null; _rc=$?; else _rc=missing; fi`,
      `printf '\\n%s\\n' "${SELFCHECK_MARK} end codex $_rc"`,
      `printf '%s\\n' "${SELFCHECK_MARK} begin codexconfig"`,
      'cat "${CODEX_HOME:-$HOME/.codex}/config.toml" 2>/dev/null; _rc=$?',
      `printf '\\n%s\\n' "${SELFCHECK_MARK} end codexconfig $_rc"`,
    );
  }
  return lines.join('\n');
}

/** Seconds the Mac wrapper waits for the desktop job; stays under SELFCHECK_SSH_TIMEOUT_MS. */
export const SELFCHECK_GUI_WAIT_S = 135;
/** Claude section rc when the Mac has no desktop session to run `claude doctor` in. */
export const SELFCHECK_NOGUI_RC = 'nogui';

/**
 * macOS wrapper around buildSelfcheckScript. `claude doctor` always test-writes the login keychain with
 * `security -i`; in an SSH session that keychain is locked with user interaction disallowed, and macOS answers the
 * failed write with a desktop dialog ("找不到用于储存 … 的钥匙串"). So the body runs as a one-shot LaunchAgent in the
 * user's desktop (gui) domain, where the login keychain is unlocked; the wrapper waits for it, prints its output and
 * removes the job. With no desktop session (bootstrap fails), `claude doctor` is not run at all: the claude section
 * reports SELFCHECK_NOGUI_RC and `fallbackBody` (the other tools) runs directly.
 */
export function buildMacGuiSelfcheckScript(body, fallbackBody, { waitS = SELFCHECK_GUI_WAIT_S, shell = '/bin/zsh' } = {}) {
  const run = `${shell} "$_g_dir/run.sh" >"$_g_dir/out" 2>&amp;1; : >"$_g_dir/done"`;
  return [
    '_g_dir=$(mktemp -d "${TMPDIR:-/tmp}/fleet-selfcheck.XXXXXX") || exit 1',
    '_g_uid=$(id -u)',
    '_g_label="com.praise.fleet-selfcheck.${_g_dir##*.}"',
    // Cleanup also runs when the SSH link drops (HUP), on Ctrl-C (INT) or kill (TERM): otherwise the job stays
    // loaded in the gui domain and the temp dir (with the doctor output) stays on disk.
    '_g_booted=0',
    'fleet_sc_gui_cleanup() {',
    '  if [ "$_g_booted" = 1 ]; then launchctl bootout "gui/$_g_uid/$_g_label" >/dev/null 2>&1; _g_booted=0; fi',
    '  rm -rf "$_g_dir"',
    '}',
    'trap fleet_sc_gui_cleanup EXIT',
    "trap 'fleet_sc_gui_cleanup; trap - EXIT; exit 129' HUP",
    "trap 'fleet_sc_gui_cleanup; trap - EXIT; exit 130' INT",
    "trap 'fleet_sc_gui_cleanup; trap - EXIT; exit 143' TERM",
    "cat > \"$_g_dir/run.sh\" <<'__FLEET_SC_BODY__'",
    body,
    '__FLEET_SC_BODY__',
    'cat > "$_g_dir/job.plist" <<__FLEET_SC_PLIST__',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>$_g_label</string>',
    `<key>ProgramArguments</key><array><string>${shell}</string><string>-lic</string><string>${run}</string></array>`,
    '<key>RunAtLoad</key><true/>',
    '</dict></plist>',
    '__FLEET_SC_PLIST__',
    'if launchctl bootstrap "gui/$_g_uid" "$_g_dir/job.plist" >/dev/null 2>&1; then',
    '  _g_booted=1',
    `  _g_i=0; while [ ! -e "$_g_dir/done" ] && [ "$_g_i" -lt ${waitS} ]; do sleep 1; _g_i=$((_g_i + 1)); done`,
    '  launchctl bootout "gui/$_g_uid/$_g_label" >/dev/null 2>&1; _g_booted=0',
    '  cat "$_g_dir/out" 2>/dev/null',
    'else',
    `  printf '%s\\n\\n%s\\n' "${SELFCHECK_MARK} begin claude" "${SELFCHECK_MARK} end claude ${SELFCHECK_NOGUI_RC}"`,
    fallbackBody,
    'fi',
    'fleet_sc_gui_cleanup',
  ].join('\n');
}

/** Splits the marker-delimited selfcheck stdout into { claude, codex, codexconfig } sections. */
export function parseSelfcheckOutput(stdout) {
  const sections = {};
  const text = String(stdout || '').replace(/\r\n/g, '\n');
  const re = new RegExp(`^${SELFCHECK_MARK} begin (\\S+) ?(.*)$\\n([\\s\\S]*?)\\n?^${SELFCHECK_MARK} end \\1 (\\S+)$`, 'gm');
  for (const m of text.matchAll(re)) {
    sections[m[1]] = { bin: m[2].trim(), output: m[3], rc: m[4] };
  }
  return sections;
}

function isTimeoutRc(rc) {
  return rc === '143' || rc === '137';
}

function capIssue(text) {
  const s = String(text);
  return s.length > SELFCHECK_ISSUE_MAX ? `${s.slice(0, SELFCHECK_ISSUE_MAX)}…` : s;
}

/** @returns {{status: string, version?: string, notes?: string[], issues?: string[], reason?: string, [key:string]: unknown}} */
function evaluateClaudeSection(section, versionSection, judges) {
  if (!section) return { status: 'fail', issues: ['自检没有返回 claude 结果'] };
  if (section.rc === 'missing') return { status: 'fail', issues: ['找不到 claude 命令（应安装）'] };
  if (section.rc === SELFCHECK_NOGUI_RC) {
    return { status: 'skip', reason: '这台 Mac 没有登录桌面，没跑 claude doctor（远程会话里跑会弹钥匙串窗口）' };
  }
  const version = versionSection && versionSection.rc === '0' ? versionSection.output.trim().split(/\r?\n/, 1)[0] : '';
  const used = { bin: section.bin, version: version || '未知' };
  if (isTimeoutRc(section.rc)) {
    return {
      status: 'fail',
      ...used,
      issues: [`claude doctor 超时无输出（超过 ${SELFCHECK_CLAUDE_TIMEOUT_S} 秒，claude --version：${used.version}）`],
    };
  }
  if (section.rc !== '0') {
    // `claude doctor` exits 0 even when it reports bad rules, so any other code means it did not run properly.
    const firstLine = section.output.trim().split(/\r?\n/, 1)[0] || '无输出';
    return { status: 'fail', ...used, issues: [capIssue(`claude doctor 退出码 ${section.rc}：${firstLine}`)] };
  }
  const verdict = judges.evaluateClaudeDoctorOutput(section.output);
  return { status: verdict.status, ...used, issues: verdict.issues.map(capIssue) };
}

// These two warnings concern local runtime state, not the synced configuration.
// Keep them as notes; every other non-ok check still fails.
//   1. state.rollout_db_parity at warning (session history files vs. state DB).
//   2. mcp.config at warning whose every issue is an unset variable that only the Codex desktop app sets:
//      the browser integration variables and the desktop CLI path.
const CODEX_DESKTOP_ONLY_ENV_RE = /^env var (?:BROWSER_USE_\S+|CODEX_APP_RUNTIME_CLI_PATH) is not set$/;
function isCodexRuntimeOnlyWarning(item) {
  if (!item || item.status !== 'warning') return false;
  if (item.id === 'state.rollout_db_parity') return true;
  if (item.id === 'mcp.config') {
    // codex doctor writes one issue as a string and two or more as an array, next to count keys whose values are
    // plain digit strings ("configured servers": "8"). Count keys are skipped; anything else unexpected fails closed.
    const issues = [];
    for (const value of Object.values(item.details || {})) {
      if (typeof value === 'string' && /^\d+$/.test(value.trim())) continue;
      if (typeof value === 'string') issues.push(value);
      else if (Array.isArray(value) && value.length > 0 && value.every((e) => typeof e === 'string')) issues.push(...value);
      else return false;
    }
    return issues.length > 0 && issues.every((e) => CODEX_DESKTOP_ONLY_ENV_RE.test(e));
  }
  return false;
}

/** @returns {{status: string, notes?: string[], issues?: string[], reason?: string, [key:string]: unknown}} */
function evaluateCodexSection(section, configSection, expectedModel, judges) {
  if (!section) return { status: 'fail', issues: ['自检没有返回 codex 结果'] };
  if (section.rc === 'missing') return { status: 'fail', issues: ['找不到 codex 命令（应安装）'] };
  if (isTimeoutRc(section.rc)) {
    return { status: 'fail', bin: section.bin, issues: [`codex doctor --json 超过 ${SELFCHECK_CODEX_TIMEOUT_S} 秒没结束`] };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(section.output.trim());
  } catch {
    parsed = null;
  }
  const checks = parsed && parsed.checks && typeof parsed.checks === 'object'
    ? (Array.isArray(parsed.checks) ? parsed.checks : Object.values(parsed.checks))
    : [];
  if (parsed && checks.length === 0) {
    return { status: 'fail', bin: section.bin, issues: ['codex doctor --json 没有任何检查项'] };
  }
  const configTomlText = configSection && configSection.rc === '0' ? configSection.output : undefined;
  const verdict = judges.evaluateCodexDoctorOutput(parsed ?? section.output, {
    configTomlText: configTomlText ?? '',
    expectedModel,
  });
  const byId = new Map(checks.map((c) => [String(c?.id), c]));
  const notes = [];
  // G3 already passes this local macOS runtime warning; keep a trace of it on the device.
  for (const r of verdict.ignoredRuntimeChecks ?? []) notes.push(`${r.id}: ${r.status} (${r.summary})`);
  const runtimeOnly = new Set();
  for (const failure of verdict.nonNetworkFailures) {
    const item = byId.get(failure.id);
    if (isCodexRuntimeOnlyWarning(item)) {
      runtimeOnly.add(failure.id);
      notes.push(`${failure.id}: ${failure.status}${failure.summary ? ` (${failure.summary})` : ''}`);
    }
  }
  const issues = verdict.issues
    .filter((issue) => ![...runtimeOnly].some((id) => issue.startsWith(`${id}: `)))
    .map((issue) => {
      const id = issue.split(':', 1)[0];
      const startup = byId.get(id)?.details?.['startup warning'];
      return capIssue(typeof startup === 'string' && startup ? `${issue}：${startup.replace(/\s*\n\s*/g, ' ')}` : issue);
    });
  if (configTomlText === undefined) issues.push('读不到 ~/.codex/config.toml');
  return {
    status: issues.length === 0 ? 'pass' : 'fail',
    bin: section.bin,
    issues,
    ...(notes.length ? { notes } : {}),
    ...(verdict.ignoredNetworkChecks.length ? { ignoredNetworkChecks: verdict.ignoredNetworkChecks } : {}),
  };
}

/**
 * Judges one device from its parsed selfcheck output; tools the device does not use become skip with a reason.
 * `judges` is the graybox module from loadSelfcheckJudges() (G2/G3 judges).
 */
export function evaluateDeviceSelfcheck(dev, sections, { expectedModel = null, judges }) {
  const tools = {};
  for (const tool of SELFCHECK_TOOLS) {
    const skipReason = dev.selfcheckSkip?.[tool];
    if (skipReason) tools[tool] = { status: 'skip', reason: skipReason };
    else if (tool === 'claude') tools.claude = evaluateClaudeSection(sections.claude, sections.claudeversion, judges);
    else tools.codex = evaluateCodexSection(sections.codex, sections.codexconfig, expectedModel, judges);
  }
  return { tools };
}

/**
 * Selfcheck rollup (SC1 test point): per-device pass / fail / skip plus one alert per failing tool that carries the
 * device id and the doctor's original wording.
 */
export function summarizeFleetSelfcheck(results) {
  /** @type {FleetReport['selfcheck']} */
  const selfcheck = {};
  const alerts = [];
  for (const [devId, result] of Object.entries(results)) {
    if (result.skip) {
      selfcheck[devId] = { status: 'skip', reason: result.skip, tools: {} };
      continue;
    }
    if (result.error) {
      selfcheck[devId] = { status: 'fail', issues: [result.error], tools: {} };
      alerts.push(`自检 ${devId} 失败：${result.error}`);
      continue;
    }
    const tools = result.tools || {};
    const statuses = Object.values(tools).map((t) => t.status);
    const status = statuses.includes('fail') ? 'fail' : statuses.includes('pass') ? 'pass' : 'skip';
    const issues = [];
    for (const [tool, t] of Object.entries(tools)) {
      if (t.status !== 'fail') continue;
      issues.push(...t.issues.map((i) => `${tool}: ${i}`));
      alerts.push(`自检 ${devId} ${tool} 有问题：${t.issues.join('；')}`);
    }
    selfcheck[devId] = {
      status,
      ...(status === 'skip' ? { reason: Object.values(tools).map((t) => t.reason).filter(Boolean).join('；') } : {}),
      ...(issues.length ? { issues } : {}),
      tools,
    };
  }
  return { selfcheck, alerts };
}

function readExpectedCodexModel() {
  try {
    const spec = JSON.parse(readFileSync(join(DEFAULT_REPO_ROOT, 'codex', 'config.shared.json'), 'utf8'));
    const model = spec?.topLevel?.model;
    return typeof model === 'string' && model ? model : null;
  } catch {
    return null;
  }
}

async function runSelfcheckOnDeviceAsync(dev, selfId, execFile, { expectedModel, judges }) {
  const tools = SELFCHECK_TOOLS.filter((t) => !dev.selfcheckSkip?.[t]);
  if (tools.length === 0) return evaluateDeviceSelfcheck(dev, {}, { expectedModel, judges });
  let body = buildSelfcheckScript({ os: dev.os, tools });
  if (dev.os === 'darwin' && tools.includes('claude')) {
    const rest = tools.filter((t) => t !== 'claude');
    body = buildMacGuiSelfcheckScript(body, buildSelfcheckScript({ os: dev.os, tools: rest }));
  }
  const options = { timeout: SELFCHECK_SSH_TIMEOUT_MS };
  let res;
  if (dev.id === selfId) res = await execFile('zsh', ['-lic', body], options);
  else if (dev.os === 'win32') res = await dev.ssh(`bash -lc ${shQuote(body)}`, options);
  else res = await dev.ssh(`zsh -lic ${shQuote(body)}`, options);
  const sections = parseSelfcheckOutput(res.stdout);
  if (Object.keys(sections).length === 0) {
    const why = res.failure || (res.timedOut ? `自检命令超过 ${SELFCHECK_SSH_TIMEOUT_MS / 1000} 秒没返回` : describeScanFailure(res));
    return { error: `没拿到自检输出：${String(why).split(/\r?\n/, 1)[0]}` };
  }
  return evaluateDeviceSelfcheck(dev, sections, { expectedModel, judges });
}

/** Runs the selfcheck on every online device in parallel; offline devices are recorded as skip. */
async function runFleetSelfcheckAsync(onlineDevs, offlineEntries, selfId, execFile) {
  const expectedModel = readExpectedCodexModel();
  const judges = await loadSelfcheckJudges();
  const results = {};
  await Promise.all(onlineDevs.map(async (dev) => {
    try {
      results[dev.id] = await runSelfcheckOnDeviceAsync(dev, selfId, execFile, { expectedModel, judges });
    } catch (err) {
      results[dev.id] = { error: String(err?.message || err).slice(0, 200) };
    }
  }));
  for (const { id, error } of offlineEntries) {
    results[id] = { skip: `离线，没跑自检${error ? `（${String(error).split(/\r?\n/, 1)[0]}）` : ''}` };
  }
  return summarizeFleetSelfcheck(results);
}

/** Read-only CLI entry `selfcheck`: probe + selfcheck only; no assembly, no report file. */
/** @param {{devices?: typeof FLEET_DEVICES, selfId?: string, execFile?: typeof runAsync, sleep?: (ms:number) => Promise<unknown>}} [options] */
export async function runSelfcheckOnly({
  devices = FLEET_DEVICES,
  selfId = detectSelfDeviceId(),
  execFile = runAsync,
  sleep = sleepAsync,
} = {}) {
  const nowMs = Date.now();
  const notices = [];
  const bound = devices.map((dev) => bindFleetTransport(dev, execFile, sleep, notices));
  const probes = await Promise.all(bound.map(async (dev) => ({ dev, probe: await probeDeviceAsync(dev, selfId) })));
  const online = probes.filter((p) => p.probe.online).map((p) => p.dev);
  const offline = probes.filter((p) => !p.probe.online).map((p) => ({ id: p.dev.id, error: p.probe.error }));
  const { selfcheck, alerts } = await runFleetSelfcheckAsync(online, offline, selfId, execFile);
  for (const { id, error } of offline) alerts.push(`${id} 连不上，没跑自检${error ? `：${String(error).split(/\r?\n/, 1)[0]}` : ''}`);
  return {
    status: alerts.length > 0 ? 'ATTENTION' : 'OK',
    timestamp: new Date(nowMs).toISOString(),
    durationMs: Date.now() - nowMs,
    selfDevice: selfId,
    onlineDevices: online.map((d) => d.id),
    offlineDevices: offline.map((o) => o.id),
    selfcheck,
    alerts,
    notices,
  };
}

// ── Remote / Local Manifest Scanner Script ──────────────────────────────────

export function buildNodeScanSource(rootDir, subdirs, maxBytes = MAX_SYNC_FILE_BYTES) {
  return `
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const rootDir = ${JSON.stringify(rootDir)};
const subdirs = ${JSON.stringify(subdirs)};
const FORBIDDEN = new Set(${JSON.stringify([...FORBIDDEN_SEGMENTS])});
const TASK_WORKFLOW_PATHS = ${JSON.stringify(TASK_WORKFLOW_PATHS)};
${isTaskWorkflowPath.toString()}
const MAX_BYTES = ${maxBytes};
const HEAVY_DIR = /-(evidence|protected-files|cleanup-files)$/i;
const HEAVY_EXT = /\\.(jsonl|zip|tar|tgz|gz|bz2|xz|7z|dmg|iso|mp4|mov|webm|avi|mkv)$/i;
const SENSITIVE = /(^|\\/)((auth\\.json|credentials?[^/]*\\.(json|ya?ml)|id_(rsa|ed25519)[^/]*|\\.env(\\.[^/]*)?))$|\\.(pem|key|p12|pfx|sqlite(-wal|-shm)?|db|log|token\\.json)$/i;

function ignored(rel) {
  const norm = rel.replace(/\\\\/g, '/').replace(/^\\/+/, '');
  if (!norm || isTaskWorkflowPath(norm)) return true;
  for (const p of norm.split('/')) {
    if (!p || FORBIDDEN.has(p) || HEAVY_DIR.test(p) || p === '.DS_Store' || p === 'Thumbs.db' || p.startsWith('._') || p.startsWith('.stignore') || p.includes('.sync-conflict-') || p.endsWith('.bak') || /\\.bak[-.]/.test(p)) return true;
  }
  if (HEAVY_EXT.test(norm)) return true;
  if (norm.startsWith('.obsidian/workspace') && norm.endsWith('.json')) return true;
  if (SENSITIVE.test(norm)) return true;
  return false;
}

const out = {};
function walk(absBase, relPrefix) {
  let entries;
  try { entries = fs.readdirSync(absBase, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const rel = relPrefix ? relPrefix + '/' + e.name : e.name;
    if (ignored(rel)) continue;
    const abs = path.join(absBase, e.name);
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walk(abs, rel);
    } else if (st.isFile() && st.size <= MAX_BYTES) {
      try {
        const buf = fs.readFileSync(abs);
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        out[rel] = { sha256, mtimeMs: Math.floor(st.mtimeMs), size: st.size };
      } catch {}
    }
  }
}

if (fs.existsSync(rootDir)) {
  if (!subdirs || subdirs.length === 0) {
    walk(rootDir, '');
  } else {
    for (const sub of subdirs) {
      const target = path.join(rootDir, sub);
      if (!isTaskWorkflowPath(sub) && fs.existsSync(target)) walk(target, sub);
    }
  }
}
process.stdout.write(JSON.stringify(out));
`.trim();
}

async function collectManifestOnDeviceAsync(
  dev,
  selfId,
  scopeName,
  rootDir,
  subdirs,
  scratchDir,
  maxBytes = MAX_SYNC_FILE_BYTES,
) {
  const code = buildNodeScanSource(rootDir, subdirs, maxBytes);
  if (dev.id === selfId) {
    const scriptFile = join(scratchDir, `scan-${scopeName}-${dev.id}.cjs`);
    writeFileSync(scriptFile, code);
    const r = await runLocalAsync(process.execPath, [scriptFile], { timeout: MANIFEST_SCAN_TIMEOUT_MS });
    if (!r.ok) throw new Error(`local scan failed: ${describeScanFailure(r)}`);
    return JSON.parse(r.stdout);
  }
  if (dev.os === 'win32') {
    const tag = `${scopeName}-${process.pid}`;
    const localScript = join(scratchDir, `win-scan-${tag}.cjs`);
    writeFileSync(localScript, code);
    const setup = await dev.ssh(`mkdir -p ${dev.winTmpBashDir}`, { timeout: 10_000 });
    if (!setup.ok) throw new Error(`win scan setup failed: ${describeScanFailure(setup)}`);
    const cp = await dev.upload(localScript, `${dev.winTmpScpDir}/win-scan-${tag}.cjs`, {
      timeout: WINDOWS_SCP_TIMEOUT_MS,
    });
    if (!cp.ok) throw new Error(`win scp scan script failed: ${describeScanFailure(cp)}`);
    const r = await dev.ssh(
      `node "${dev.winTmpBashDir}/win-scan-${tag}.cjs" && rm -f "${dev.winTmpBashDir}/win-scan-${tag}.cjs"`,
      { timeout: MANIFEST_SCAN_TIMEOUT_MS },
    );
    if (!r.ok) throw new Error(`win scan failed: ${describeScanFailure(r)}`);
    return JSON.parse(r.stdout);
  }
  const b64 = Buffer.from(code, 'utf8').toString('base64');
  const r = await dev.ssh(`echo '${b64}' | base64 -d | node`, { timeout: MANIFEST_SCAN_TIMEOUT_MS });
  if (!r.ok) throw new Error(`${dev.id} scan failed: ${describeScanFailure(r)}`);
  return JSON.parse(r.stdout);
}

async function fetchFilesFromDeviceAsync(dev, selfId, scopeName, rootDir, relPaths, stageRoot, scratchDir) {
  if (relPaths.length === 0) return;
  mkdirSync(stageRoot, { recursive: true });
  if (dev.id === selfId) {
    for (const rel of relPaths) {
      const src = join(rootDir, rel);
      const dst = join(stageRoot, rel);
      if (existsSync(src)) {
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(src, dst);
      }
    }
    return;
  }
  const tag = `${scopeName}-${dev.id}-${process.pid}-${Date.now()}`;
  const tarLocal = join(scratchDir, `pull-${tag}.tar`);
  const listLocal = join(scratchDir, `pull-${tag}.list`);
  writeFileSync(listLocal, `${relPaths.join('\n')}\n`);

  if (dev.os === 'win32') {
    const up = await dev.upload(listLocal, `${dev.winTmpScpDir}/pull-${tag}.list`, {
      timeout: WINDOWS_SCP_TIMEOUT_MS,
    });
    if (!up.ok) throw new Error(`win scp list failed: ${describeScanFailure(up)}`);
    const r = await dev.ssh(
      `cd "${dev.bashAiAgentDir}" && /usr/bin/tar --force-local -czf "${dev.winTmpBashDir}/pull-${tag}.tgz" -T "${dev.winTmpBashDir}/pull-${tag}.list" && rm -f "${dev.winTmpBashDir}/pull-${tag}.list"`,
      { timeout: 90_000 },
    );
    if (!r.ok) throw new Error(`win tar create failed: ${describeScanFailure(r)}`);
    const dl = await dev.download(`${dev.winTmpScpDir}/pull-${tag}.tgz`, tarLocal, {
      timeout: 120_000,
    });
    await dev.ssh(`rm -f "${dev.winTmpBashDir}/pull-${tag}.tgz"`, { timeout: 10_000 });
    if (!dl.ok) throw new Error(`win scp pull failed: ${describeScanFailure(dl)}`);
    const exWin = await runLocalAsync('tar', ['-xzf', tarLocal, '-C', stageRoot], { timeout: 90_000 });
    if (!exWin.ok) throw new Error(`local tar extract failed: ${exWin.stderr}`);
    return;
  } else {
    const rList = `/tmp/fleet-pull-${tag}.list`;
    const rTar = `/tmp/fleet-pull-${tag}.tar`;
    const up = await dev.upload(listLocal, rList, { timeout: 20_000 });
    if (!up.ok) throw new Error(`${dev.id} scp list failed: ${up.stderr}`);
    const mk = await dev.ssh(
      `COPYFILE_DISABLE=1 tar -C "${rootDir}" -cf "${rTar}" -T "${rList}" && rm -f "${rList}"`,
      { timeout: 60_000 },
    );
    if (!mk.ok) throw new Error(`${dev.id} tar create failed: ${mk.stderr}`);
    const dl = await dev.download(rTar, tarLocal, { timeout: 90_000 });
    await dev.ssh(`rm -f "${rTar}"`, { timeout: 10_000 });
    if (!dl.ok) throw new Error(`${dev.id} scp tar failed: ${dl.stderr}`);
  }
  const ex = await runLocalAsync('tar', ['-xf', tarLocal, '-C', stageRoot], { timeout: 60_000 });
  if (!ex.ok) throw new Error(`local tar extract failed: ${ex.stderr}`);
}

function isNtfsCompatibleRelPath(relPath) {
  for (const part of String(relPath).split('/')) {
    if (/[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part)) return false;
  }
  return true;
}

export function applySyncDelta(rootDir, stageRoot, receiveRels, deleteRels) {
  const result = { received: [], deleted: [], skipped: [] };
  const resolveDestination = (rel) => {
    let destination = rootDir;
    for (const part of rel.split('/')) {
      destination = join(destination, part);
      if (lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
        result.skipped.push(rel);
        return null;
      }
    }
    return destination;
  };

  for (const rel of receiveRels) {
    const source = join(stageRoot, rel);
    if (!existsSync(source)) continue;
    const destination = resolveDestination(rel);
    if (!destination) continue;
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(source, destination);
    result.received.push(rel);
  }
  for (const rel of deleteRels) {
    const destination = resolveDestination(rel);
    if (!destination) continue;
    rmSync(destination, { force: true });
    result.deleted.push(rel);
  }
  return result;
}

export function buildNodeApplyDeltaSource(rootDir, receiveRels, deleteRels) {
  return [
    "const { copyFileSync, existsSync, lstatSync, mkdirSync, rmSync } = require('node:fs');",
    "const { dirname, join } = require('node:path');",
    applySyncDelta.toString(),
    'const result = applySyncDelta(' + JSON.stringify(rootDir) + ', process.argv[2], ' +
      JSON.stringify(receiveRels) + ', ' + JSON.stringify(deleteRels) + ');',
    'process.stdout.write(JSON.stringify(result));',
  ].join('\n');
}

export function buildRemoteApplyDeltaCommand(script, archive, windows) {
  const commands = [
    'set -e',
    'stage=$(mktemp -d ' + shQuote(script + '.stage.XXXXXX') + ')',
    'trap ' + shQuote('rm -rf "$stage"; rm -f ' + [script, archive].filter(Boolean).map(shQuote).join(' ')) + ' EXIT',
  ];
  if (archive) {
    commands.push('tar ' + (windows ? '--force-local ' : '') + '-xzf ' + shQuote(archive) + ' -C "$stage"');
  }
  commands.push('node ' + shQuote(script) + ' "$stage"');
  return '( ' + commands.join('; ') + ' )';
}

async function pushDeltaToDeviceAsync(
  dev,
  selfId,
  scopeName,
  rootDir,
  stageRoot,
  toReceiveRels,
  toDeleteRels,
  scratchDir,
) {
  const effectiveReceive =
    dev.os === 'win32' ? toReceiveRels.filter(isNtfsCompatibleRelPath) : toReceiveRels;
  const effectiveDelete =
    dev.os === 'win32' ? toDeleteRels.filter(isNtfsCompatibleRelPath) : toDeleteRels;
  if (effectiveReceive.length === 0 && effectiveDelete.length === 0) {
    return { received: [], deleted: [], skipped: [] };
  }

  if (dev.id === selfId) {
    return applySyncDelta(rootDir, stageRoot, effectiveReceive, effectiveDelete);
  }

  const tag = `${scopeName}-${dev.id}-${process.pid}-${Date.now()}`;
  let tarLocal = null;
  if (effectiveReceive.length > 0) {
    tarLocal = join(scratchDir, `push-${tag}.tgz`);
    const listLocal = `${tarLocal}.list`;
    writeFileSync(listLocal, `${effectiveReceive.join('\n')}\n`);
    const mk = await runLocalAsync('tar', ['-C', stageRoot, '-czf', tarLocal, '-T', listLocal], {
      timeout: 90_000,
      env: { COPYFILE_DISABLE: '1' },
    });
    if (!mk.ok) throw new Error(`local push tar failed: ${mk.stderr}`);
  }

  const windows = dev.os === 'win32';
  const scpDir = windows ? dev.winTmpScpDir : '/tmp';
  const shellDir = windows ? dev.winTmpBashDir : '/tmp';
  const execute = dev.ssh;
  if (windows) {
    const setup = await execute('mkdir -p ' + shQuote(shellDir), { timeout: 15_000 });
    if (!setup.ok) throw new Error('win push setup failed: ' + describeScanFailure(setup));
  }

  const scriptName = 'apply-' + tag + '.cjs';
  const scriptLocal = join(scratchDir, scriptName);
  writeFileSync(scriptLocal, buildNodeApplyDeltaSource(rootDir, effectiveReceive, effectiveDelete));
  const scriptRemote = shellDir + '/' + scriptName;
  const archiveName = 'push-' + tag + '.tgz';
  const archiveRemote = tarLocal ? shellDir + '/' + archiveName : null;
  const scriptUpload = await dev.upload(scriptLocal, scpDir + '/' + scriptName, {
    timeout: WINDOWS_SCP_TIMEOUT_MS,
  });
  if (!scriptUpload.ok) throw new Error('push script scp failed: ' + describeScanFailure(scriptUpload));
  if (tarLocal) {
    const archiveUpload = await dev.upload(tarLocal, scpDir + '/' + archiveName, { timeout: 240_000 });
    if (!archiveUpload.ok) {
      await execute('rm -f ' + [scriptRemote, archiveRemote].map(shQuote).join(' '), { timeout: 15_000 });
      throw new Error('push archive scp failed: ' + describeScanFailure(archiveUpload));
    }
  }
  const applied = await execute(buildRemoteApplyDeltaCommand(scriptRemote, archiveRemote, windows), {
    timeout: 120_000,
  });
  if (!applied.ok) throw new Error('push apply failed: ' + describeScanFailure(applied));
  return JSON.parse(applied.stdout);
}

// ── Git Repositories Alignment & Harness Wiring ─────────────────────────────

export const MAC_GIT_SCAN_SCRIPT = `
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const home = require('os').homedir();
const ai = path.join(home, 'AI-Agent');
const roots = [
  path.join(ai, 'Claude/projects'),
  path.join(ai, 'Antigravity/projects'),
  path.join(ai, 'Claude/capabilities/source/tools'),
];
const direct = [path.join(ai, 'Claude/capabilities/source/Review-pr')];
// review-pr is installed from this clone: a Mac without it gets a fresh public clone.
const ensureClones = [{ dir: direct[0], url: 'https://github.com/PraiseZhu/Review-PR.git' }];
const apply = process.env.FLEET_GIT_APPLY === '1';
const out = { ffUpdated: [], cleanUpToDate: 0, dirtySkipped: [], branchSkipped: [], retiredSkipped: [], missingOrigin: [], errors: [], cloned: [] };
// Per-machine opt-in: AI-Agent-relative path -> exact origin URL. Never infer retirement from a failed fetch.
let retired = {};
try {
  retired = JSON.parse(fs.readFileSync(path.join(home, '.config/ai-workspace/fleet-retired.json'), 'utf8'));
  if (!retired || typeof retired !== 'object' || Array.isArray(retired) ||
      Object.values(retired).some(url => typeof url !== 'string' || !url.trim())) throw Error('invalid retirement map');
} catch (err) {
  if (err.code !== 'ENOENT') {
    out.errors.push({ name: 'fleet-retired.json', reason: 'retirement-read-failed' });
    retired = null;
  }
}
const isRetired = (dir, url) => retired[path.relative(ai, dir).split(path.sep).join('/')] === url;
for (const c of retired ? ensureClones : []) {
  if (fs.existsSync(c.dir)) continue;
  if (isRetired(c.dir, c.url)) {
    out.retiredSkipped.push(path.basename(c.dir));
    continue;
  }
  if (!apply) {
    out.cloned.push({ name: path.basename(c.dir), action: 'would-clone' });
    continue;
  }
  fs.mkdirSync(path.dirname(c.dir), { recursive: true });
  const cl = spawnSync('git', ['clone', '-q', '-b', 'main', c.url, c.dir], { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (cl.status === 0) out.cloned.push({ name: path.basename(c.dir), action: 'cloned' });
  else {
    fs.rmSync(c.dir, { recursive: true, force: true });
    out.errors.push({ name: path.basename(c.dir), reason: 'clone-failed' });
  }
}
const repos = [];
for (const r of roots) {
  if (!fs.existsSync(r)) continue;
  for (const e of fs.readdirSync(r, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_')) {
      const p = path.join(r, e.name);
      if (fs.existsSync(path.join(p, '.git'))) repos.push(p);
    }
  }
}
for (const d of direct) if (fs.existsSync(path.join(d, '.git'))) repos.push(d);

for (const repo of retired ? repos : []) {
  const name = path.basename(repo);
  // A damaged .git must never redirect fetch or merge to an enclosing checkout.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(repo) };
  const git = (args, timeout = 30000) => spawnSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  const br = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = (br.stdout || '').trim();
  if (br.status !== 1 && (br.status !== 0 || !branch)) {
    out.errors.push({ name, reason: 'branch-read-failed' });
    continue;
  }
  if (!['main', 'master'].includes(branch)) {
    out.branchSkipped.push({ name, branch: branch || 'detached' });
    continue;
  }
  const st = git(['status', '--porcelain']);
  if (st.status !== 0) {
    out.errors.push({ name, reason: 'status-failed' });
    continue;
  }
  if (st.stdout.trim() !== '') {
    out.dirtySkipped.push(name);
    continue;
  }
  const rem = git(['remote', 'get-url', 'origin']);
  const origin = (rem.stdout || '').trim();
  if (rem.status === 2) {
    out.missingOrigin.push(name);
    continue;
  }
  if (rem.status !== 0 || !origin) {
    out.errors.push({ name, reason: 'origin-read-failed' });
    continue;
  }
  if (isRetired(repo, origin)) {
    out.retiredSkipped.push(name);
    continue;
  }
  if (!origin.includes('github.com')) continue;
  if (!apply) {
    out.cleanUpToDate += 1;
    continue;
  }
  const f = git(['fetch', '--quiet', 'origin', branch], 40000);
  if (f.status !== 0) {
    out.errors.push({ name, reason: 'fetch-failed' });
    continue;
  }
  const before = git(['rev-parse', 'HEAD']);
  const target = git(['rev-parse', 'origin/' + branch]);
  if ([before, target].some(ref => ref.status !== 0 || !ref.stdout.trim())) {
    out.errors.push({ name, reason: 'rev-parse-failed' });
    continue;
  }
  if (before.stdout.trim() === target.stdout.trim()) {
    out.cleanUpToDate += 1;
    continue;
  }
  const mg = git(['merge', '--ff-only', 'origin/' + branch], 20000);
  if (mg.status === 0) out.ffUpdated.push(name);
  else out.errors.push({ name, reason: 'ff-failed' });
}
process.stdout.write(JSON.stringify(out));
`.trim();

export const WINDOWS_CLONE_TARGET_EXISTS = '__FLEET_CLONE_TARGET_EXISTS__';
export const WINDOWS_BRANCH_SKIPPED = '__FLEET_BRANCH_SKIPPED__';

/**
 * Fresh clone of a public repo on Windows (Git Bash), printing the new HEAD. Never deletes anything it did not make:
 * an existing target (e.g. a non-git copy) is reported and left alone, and the clone goes to a sibling temp dir that
 * is moved into place only once it is complete; a failed clone removes only that temp dir.
 */
export function buildWindowsPublicCloneCommand(winBashRepoDir, repo) {
  const dir = shQuote(winBashRepoDir);
  return [
    `if [ -e ${dir} ] || [ -L ${dir} ]; then echo ${WINDOWS_CLONE_TARGET_EXISTS}; exit 3; fi`,
    `mkdir -p "$(dirname ${dir})" || exit 1`,
    `tmp=${dir}.clone-$$`,
    `git clone -q -b main ${shQuote(windowsBundleOriginUrl(repo))} "$tmp" || { rm -rf "$tmp"; exit 1; }`,
    `mv "$tmp" ${dir} || { rm -rf "$tmp"; exit 1; }`,
    `git -C ${dir} rev-parse HEAD`,
  ].join('\n');
}

/**
 * Apply a transferred git bundle on Windows without touching manual non-git directories, dirty checkouts,
 * or non-main branches.
 */
export function buildWindowsBundleApplyCommand(winBashRepoDir, bundleRemotePath, repo, winHead) {
  const dir = shQuote(winBashRepoDir);
  const bundle = shQuote(bundleRemotePath);
  if (winHead === 'MISSING') {
    return [
      `if [ -e ${dir} ] || [ -L ${dir} ]; then echo ${WINDOWS_CLONE_TARGET_EXISTS}; rm -f ${bundle}; exit 3; fi`,
      `mkdir -p "$(dirname ${dir})" && git clone -b main ${bundle} ${dir} && git -C ${dir} remote set-url origin ${shQuote(windowsBundleOriginUrl(repo))} && rm -f ${bundle}`,
    ].join('\n');
  }
  return [
    `_b=$(git -C ${dir} symbolic-ref --quiet --short HEAD || true)`,
    `if [ "$_b" != "main" ]; then echo "${WINDOWS_BRANCH_SKIPPED}:\${_b:-detached}"; rm -f ${bundle}; exit 0; fi`,
    `if [ -z "$(git -C ${dir} status --porcelain)" ]; then git -C ${dir} fetch ${bundle} main:refs/remotes/bundle/main && git -C ${dir} merge --ff-only refs/remotes/bundle/main; else echo DIRTY; fi && rm -f ${bundle}`,
  ].join('\n');
}

async function syncWindowsRepoViaBundleAsync(winDev, localRepoDir, winBashRepoDir, repo, scratchDir, dryRun) {
  const { repoSlug } = repo;
  if (!existsSync(join(localRepoDir, '.git'))) return { action: 'missing-local' };
  const localHead = (await runLocalAsync('git', ['-C', localRepoDir, 'rev-parse', 'HEAD'])).stdout.trim();
  const winProbe = await winDev.ssh(
    `if [ -d "${winBashRepoDir}/.git" ]; then git -C "${winBashRepoDir}" rev-parse HEAD; else echo MISSING; fi`,
    { timeout: 15_000 },
  );
  if (!winProbe.ok) return { action: 'probe-failed', error: describeScanFailure(winProbe) };
  const winHead = winProbe.stdout.trim();
  if (winHead === localHead) return { action: 'uptodate', head: localHead };
  if (dryRun) return { action: 'would-bundle-sync', from: winHead, to: localHead };
  if (winHead === 'MISSING' && repo.publicClone) {
    const cloned = await winDev.ssh(buildWindowsPublicCloneCommand(winBashRepoDir, repo), { timeout: 180_000 });
    if (cloned.ok) return { action: 'cloned-from-github', head: cloned.stdout.trim().split(/\r?\n/).pop() };
    if (cloned.stdout?.includes(WINDOWS_CLONE_TARGET_EXISTS)) {
      return { action: 'clone-failed', error: `${winBashRepoDir} 已存在但不是 git 仓，没有克隆也没有删除，请人工处理` };
    }
    // Fall through to the bundle path; the clone command only ever removes its own temp dir.
  }

  const bundleLocal = join(scratchDir, `${repoSlug}.bundle`);
  const winHeadIsAncestor =
    /^[0-9a-f]{40}$/.test(winHead) &&
    (await runLocalAsync('git', ['-C', localRepoDir, 'merge-base', '--is-ancestor', winHead, 'main'])).ok;
  const mainHead = (await runLocalAsync('git', ['-C', localRepoDir, 'rev-parse', 'main'])).stdout.trim();
  const bRes = await runLocalAsync(
    'git',
    ['-C', localRepoDir, 'bundle', 'create', bundleLocal, ...windowsBundleRefs(winHead, winHeadIsAncestor, mainHead)],
    { timeout: 45_000 },
  );
  if (!bRes.ok) return { action: 'bundle-create-failed', error: bRes.stderr.trim() };

  const setup = await winDev.ssh(`mkdir -p "${winDev.winTmpBashDir}"`, { timeout: 10_000 });
  if (!setup.ok) return { action: 'bundle-setup-failed', error: describeScanFailure(setup) };
  const up = await winDev.upload(bundleLocal, `${winDev.winTmpScpDir}/${repoSlug}.bundle`, {
    timeout: 90_000,
  });
  if (!up.ok) return { action: 'bundle-scp-failed', error: describeScanFailure(up) };

  const applyCommand = buildWindowsBundleApplyCommand(
    winBashRepoDir,
    `${winDev.winTmpBashDir}/${repoSlug}.bundle`,
    repo,
    winHead,
  );

  const applyRes = await winDev.ssh(applyCommand, { timeout: 60_000 });
  if (applyRes.stdout?.includes(WINDOWS_CLONE_TARGET_EXISTS)) {
    return { action: 'clone-failed', error: `${winBashRepoDir} 已存在但不是 git 仓，没有克隆也没有删除，请人工处理` };
  }
  if (!applyRes.ok) return { action: 'bundle-apply-failed', error: describeScanFailure(applyRes) };
  const branchMatch = applyRes.stdout.match(new RegExp(`^${WINDOWS_BRANCH_SKIPPED}:(.*)$`, 'm'));
  if (branchMatch) return { action: 'branch-skipped', branch: branchMatch[1].trim() || 'detached' };
  if (applyRes.stdout.includes('DIRTY')) return { action: 'dirty-skipped' };
  return { action: 'bundle-synced', head: localHead };
}

function readGitCheckoutReadOnly(dir) {
  const exists = existsSync(dir);
  if (!exists) return { exists: false, isSymlink: false, isGit: false, head: null, branch: null, dirty: null, origin: null };
  let isSymlink = false;
  try { isSymlink = lstatSync(dir).isSymbolicLink(); } catch { isSymlink = false; }
  if (!existsSync(join(dir, '.git'))) {
    return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null };
  }
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) };
  const git = (args) => spawnSync('git', ['--no-optional-locks', '-C', dir, ...args], {
    env, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const top = git(['rev-parse', '--show-toplevel']);
  const head = git(['rev-parse', 'HEAD']);
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const status = git(['status', '--porcelain']);
  const remote = git(['remote', 'get-url', 'origin']);
  if (top.status !== 0 || head.status !== 0 || status.status !== 0) {
    return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null };
  }
  try {
    if (realpathSync(top.stdout.trim()) !== realpathSync(dir)) {
      return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null };
    }
  } catch {
    return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null };
  }
  return {
    exists: true,
    isSymlink,
    isGit: true,
    head: head.stdout.trim(),
    branch: branch.status === 0 ? branch.stdout.trim() : 'detached',
    dirty: status.stdout.trim() !== '',
    origin: remote.status === 0 ? remote.stdout.trim() : null,
  };
}

/**
 * Strictly read-only inspection of Project ClaudeHome + Project Iris presence, release manifest,
 * version compatibility and legacy fallback under an AI-Agent root (real or fake).
 * Never mutates checkouts, never builds caches, never touches manual clones or unrelated repos.
 */
export function inspectIrisDistribution(aiAgentDir, { releasePath = null } = {}) {
  const wsDir = join(aiAgentDir, WORKSPACE_REPO_REL);
  const irisDir = join(aiAgentDir, IRIS_REPO_REL);
  const wsGit = readGitCheckoutReadOnly(wsDir);
  const irisGit = readGitCheckoutReadOnly(irisDir);

  const hasVisualContext = existsSync(join(wsDir, 'scripts/visual-context.mjs'));
  const hasKnowledgeCore = existsSync(join(wsDir, 'skills/approve-exec/scripts/lib/knowledge-core.mjs'));
  const relFile = releasePath || join(wsDir, 'scripts/lib/visual-context/release.json');
  let release = {
    present: false, valid: false, schema: null, release_version: null,
    supported_schemas: [], iris_supported_schemas: [], public_mode: 'off',
    pilot_verified: false, private_mode: 'off', disabled: false, reason: 'missing_release',
  };
  if (existsSync(relFile)) {
    release.present = true;
    try {
      const raw = JSON.parse(readFileSync(relFile, 'utf8'));
      const valid = isPlainObject(raw) && raw.schema === 1 &&
        Array.isArray(raw.supported_schemas) && raw.supported_schemas.every((n) => Number.isSafeInteger(n) && n > 0) &&
        ['off', 'shadow', 'pilot', 'suggest'].includes(raw.public_mode) &&
        typeof raw.pilot_verified === 'boolean' &&
        isPlainObject(raw.iris) && Array.isArray(raw.iris.supported_schemas);
      if (valid) {
        release = {
          present: true,
          valid: true,
          schema: raw.schema,
          release_version: typeof raw.release_version === 'string' ? raw.release_version : null,
          supported_schemas: [...raw.supported_schemas],
          iris_supported_schemas: [...raw.iris.supported_schemas],
          public_mode: raw.public_mode,
          pilot_verified: raw.pilot_verified,
          private_mode: raw.private_mode === 'project' ? 'project' : 'off',
          disabled: raw.disabled === true,
          reason: null,
        };
      } else {
        release.reason = 'invalid_release';
      }
    } catch {
      release.reason = 'invalid_release';
    }
  }

  const hasKnowledgeEntry = existsSync(join(irisDir, 'scripts/knowledge.mjs'));
  const hasLegacyEntry = existsSync(join(irisDir, 'scripts/query.mjs'));
  const hasMethodsV1 = existsSync(join(irisDir, 'data/methods/v1/visual.jsonl'));
  let irisSchema = null;
  if (hasKnowledgeEntry && hasMethodsV1) irisSchema = 1;
  else if (hasLegacyEntry) irisSchema = 0;
  const originValid = typeof irisGit.origin === 'string' && IRIS_EXPECTED_ORIGIN_RE.test(irisGit.origin);

  let status = 'ok';
  let compatible = false;
  let effective_mode = 'off';
  let reason = null;

  if (!irisGit.exists || !irisGit.isGit) {
    status = 'missing';
    reason = irisGit.exists ? 'iris_not_git' : 'iris_missing';
  } else if (irisGit.isSymlink) {
    status = 'origin_mismatch';
    reason = 'iris_symlink_rejected';
  } else if (!originValid) {
    status = 'origin_mismatch';
    reason = 'iris_origin_mismatch';
  } else if (irisGit.dirty) {
    status = 'dirty';
    reason = 'iris_dirty';
  } else if (irisGit.branch !== 'main') {
    status = 'branch_mismatch';
    reason = `iris_branch_${irisGit.branch}`;
  } else if (!hasVisualContext || !release.present || !release.valid) {
    status = 'legacy_fallback';
    reason = !hasVisualContext ? 'old_client_missing_visual_context' : release.reason;
  } else if (!hasKnowledgeCore) {
    status = 'missing_knowledge_core';
    reason = 'knowledge_core_missing';
  } else if (!hasKnowledgeEntry || irisSchema === null || !release.iris_supported_schemas.includes(irisSchema)) {
    status = 'version_mismatch';
    reason = 'iris_schema_incompatible';
  } else {
    compatible = true;
    if (release.disabled) {
      effective_mode = 'off';
      reason = 'disabled';
    } else if (release.public_mode === 'suggest' && !release.pilot_verified) {
      effective_mode = 'off';
      reason = 'pilot_unverified';
    } else {
      effective_mode = release.public_mode;
    }
  }

  return {
    status,
    compatible,
    effective_mode,
    fallback: 'legacy',
    reason,
    workspace: { ...wsGit, hasVisualContext, hasKnowledgeCore, release },
    iris: {
      ...irisGit,
      originValid,
      hasKnowledgeEntry,
      hasLegacyEntry,
      hasMethodsV1,
      schema: irisSchema,
    },
  };
}

/**
 * Remote read-only probe script for Iris presence and version across Macs and Windows.
 */
export function buildIrisInspectionScript(aiAgentDir) {
  return `
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const ai = ${JSON.stringify(aiAgentDir)};
const wsDir = path.join(ai, ${JSON.stringify(WORKSPACE_REPO_REL)});
const irisDir = path.join(ai, ${JSON.stringify(IRIS_REPO_REL)});
const originRe = ${IRIS_EXPECTED_ORIGIN_RE.toString()};
function readGit(dir) {
  if (!fs.existsSync(dir)) return { exists: false, isSymlink: false, isGit: false, head: null, branch: null, dirty: null, origin: null };
  let isSymlink = false;
  try { isSymlink = fs.lstatSync(dir).isSymbolicLink(); } catch {}
  if (!fs.existsSync(path.join(dir, '.git'))) return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null };
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) };
  const git = (args) => spawnSync('git', ['--no-optional-locks', '-C', dir, ...args], { env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  const top = git(['rev-parse', '--show-toplevel']);
  const head = git(['rev-parse', 'HEAD']);
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const status = git(['status', '--porcelain']);
  const remote = git(['remote', 'get-url', 'origin']);
  if (top.status !== 0 || head.status !== 0 || status.status !== 0) return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null };
  try { if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(dir)) return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null }; } catch { return { exists: true, isSymlink, isGit: false, head: null, branch: null, dirty: null, origin: null }; }
  return {
    exists: true, isSymlink, isGit: true,
    head: head.stdout.trim(),
    branch: branch.status === 0 ? branch.stdout.trim() : 'detached',
    dirty: status.stdout.trim() !== '',
    origin: remote.status === 0 ? remote.stdout.trim() : null,
  };
}
const wsGit = readGit(wsDir);
const irisGit = readGit(irisDir);
const hasVisualContext = fs.existsSync(path.join(wsDir, 'scripts/visual-context.mjs'));
const hasKnowledgeCore = fs.existsSync(path.join(wsDir, 'skills/approve-exec/scripts/lib/knowledge-core.mjs'));
const relFile = path.join(wsDir, 'scripts/lib/visual-context/release.json');
let release = { present: false, valid: false, public_mode: 'off', pilot_verified: false, iris_supported_schemas: [], disabled: false, reason: 'missing_release' };
if (fs.existsSync(relFile)) {
  release.present = true;
  try {
    const raw = JSON.parse(fs.readFileSync(relFile, 'utf8'));
    if (raw && typeof raw === 'object' && raw.schema === 1 && ['off', 'shadow', 'pilot', 'suggest'].includes(raw.public_mode) && typeof raw.pilot_verified === 'boolean' && raw.iris && Array.isArray(raw.iris.supported_schemas)) {
      release = { present: true, valid: true, public_mode: raw.public_mode, pilot_verified: raw.pilot_verified, iris_supported_schemas: raw.iris.supported_schemas, disabled: raw.disabled === true, reason: null };
    } else release.reason = 'invalid_release';
  } catch { release.reason = 'invalid_release'; }
}
const hasKnowledgeEntry = fs.existsSync(path.join(irisDir, 'scripts/knowledge.mjs'));
const hasLegacyEntry = fs.existsSync(path.join(irisDir, 'scripts/query.mjs'));
const hasMethodsV1 = fs.existsSync(path.join(irisDir, 'data/methods/v1/visual.jsonl'));
const irisSchema = hasKnowledgeEntry && hasMethodsV1 ? 1 : (hasLegacyEntry ? 0 : null);
const originValid = typeof irisGit.origin === 'string' && originRe.test(irisGit.origin);
let status = 'ok', compatible = false, effective_mode = 'off', reason = null;
if (!irisGit.exists || !irisGit.isGit) { status = 'missing'; reason = irisGit.exists ? 'iris_not_git' : 'iris_missing'; }
else if (irisGit.isSymlink) { status = 'origin_mismatch'; reason = 'iris_symlink_rejected'; }
else if (!originValid) { status = 'origin_mismatch'; reason = 'iris_origin_mismatch'; }
else if (irisGit.dirty) { status = 'dirty'; reason = 'iris_dirty'; }
else if (irisGit.branch !== 'main') { status = 'branch_mismatch'; reason = 'iris_branch_' + irisGit.branch; }
else if (!hasVisualContext || !release.present || !release.valid) { status = 'legacy_fallback'; reason = !hasVisualContext ? 'old_client_missing_visual_context' : release.reason; }
else if (!hasKnowledgeCore) { status = 'missing_knowledge_core'; reason = 'knowledge_core_missing'; }
else if (!hasKnowledgeEntry || irisSchema === null || !release.iris_supported_schemas.includes(irisSchema)) { status = 'version_mismatch'; reason = 'iris_schema_incompatible'; }
else {
  compatible = true;
  effective_mode = release.disabled || (release.public_mode === 'suggest' && !release.pilot_verified) ? 'off' : release.public_mode;
}
process.stdout.write(JSON.stringify({ status, compatible, effective_mode, fallback: 'legacy', reason, workspace: { ...wsGit, hasVisualContext, hasKnowledgeCore, release }, iris: { ...irisGit, originValid, hasKnowledgeEntry, hasLegacyEntry, hasMethodsV1, schema: irisSchema } }));
`.trim();
}

/**
 * Evaluate Iris distribution across all devices individually. Never treats one device's success
 * as proof for any other device.
 */
export function evaluateFleetIrisVersions(deviceResults = {}, { expectedIrisHead = null, expectedWorkspaceHead = null } = {}) {
  const alerts = [];
  const devices = {};
  const entries = Object.entries(deviceResults);
  const refIrisHead = expectedIrisHead ||
    deviceResults['m4-pro']?.iris?.head ||
    entries.find(([, r]) => r?.status === 'ok' && typeof r?.iris?.head === 'string')?.[1]?.iris?.head ||
    null;
  const refWsHead = expectedWorkspaceHead ||
    deviceResults['m4-pro']?.workspace?.head ||
    entries.find(([, r]) => typeof r?.workspace?.head === 'string')?.[1]?.workspace?.head ||
    null;

  for (const [devId, raw] of entries) {
    if (!raw || typeof raw !== 'object' || typeof raw.status !== 'string') continue;
    const item = { ...raw, skew: false };
    if (item.status === 'ok' && refIrisHead && item.iris?.head && item.iris.head !== refIrisHead) {
      item.status = 'version_skew';
      item.compatible = false;
      item.effective_mode = 'off';
      item.skew = true;
      item.reason = `iris_head_mismatch:${item.iris.head.slice(0, 8)}!=${refIrisHead.slice(0, 8)}`;
    }
    if (item.status !== 'ok') {
      alerts.push(`设备 ${devId} 的 Project Iris 校验未就绪（${item.status}${item.reason ? `：${item.reason}` : ''}），保留旧入口回退`);
    }
    devices[devId] = item;
  }

  const evaluated = Object.values(devices);
  const aligned = evaluated.length > 0 && evaluated.every((d) => d.status === 'ok' && d.compatible === true);
  return { aligned, expectedIrisHead: refIrisHead, expectedWorkspaceHead: refWsHead, devices, alerts };
}

async function runFleetIrisVersionCheckAsync(onlineDevs, selfId, alerts) {
  const rawResults = {};
  await Promise.all(
    onlineDevs.map(async (dev) => {
      try {
        if (dev.id === selfId) {
          rawResults[dev.id] = inspectIrisDistribution(dev.aiAgentDir);
          return;
        }
        const b64 = Buffer.from(buildIrisInspectionScript(dev.aiAgentDir), 'utf8').toString('base64');
        const r = await dev.ssh(`export FLEET_IRIS_CHECK=1; echo '${b64}' | base64 -d | node`, { timeout: 25_000 });
        if (!r.ok) {
          rawResults[dev.id] = { status: 'probe_failed', compatible: false, effective_mode: 'off', fallback: 'legacy', reason: describeScanFailure(r) };
          return;
        }
        const parsed = JSON.parse(r.stdout);
        if (parsed && typeof parsed.status === 'string') {
          rawResults[dev.id] = parsed;
        }
      } catch (err) {
        rawResults[dev.id] = { status: 'probe_failed', compatible: false, effective_mode: 'off', fallback: 'legacy', reason: String(err.message || err).slice(0, 160) };
      }
    }),
  );
  if (Object.keys(rawResults).length === 0) return null;
  const evaluated = evaluateFleetIrisVersions(rawResults);
  alerts.push(...evaluated.alerts);
  return evaluated;
}

export const SKILLS_SOURCES = ['repo', 'legacy'];

// ── Local values ────────────────────────────────
// Real ids that public code reads at run time (device ids, hosts, accounts) never enter a repo. The master copy lives
// on LOCAL_VALUES_MASTER_DEVICE; every round merges it into each personal device's own copy. Keys are only added:
// an existing non-empty value is never replaced and keys the master lacks are never removed. A missing master writes
// nothing. Reports carry key names only, never values.

export const LOCAL_VALUES_MASTER_DEVICE = 'm4-pro';
export const LOCAL_VALUES_REL = ['.config', 'ai-workspace', 'local-values.json'];

export function localValuesMasterPath(env = process.env, home = homedir()) {
  return env.AI_WORKSPACE_LOCAL_VALUES || join(home, ...LOCAL_VALUES_REL);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Placeholders as written in public files, e.g. <device-id:m3max>; they must never reach a device's real config.
const LOCAL_VALUE_PLACEHOLDER_RE = /^<[a-z][a-z0-9-]*:[^<>]*>$/i;

export function isUsableLocalValue(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '' && !LOCAL_VALUE_PLACEHOLDER_RE.test(v.trim());
  if (Array.isArray(v)) return v.length > 0 && v.every(isUsableLocalValue);
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  return true;
}

/** Drop empty or placeholder leaves from the master; returns the cleaned copy and the dropped key paths. */
export function sanitizeLocalValues(values, prefix = '') {
  const clean = {};
  const dropped = [];
  for (const [k, v] of Object.entries(values || {})) {
    const keyPath = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) {
      const sub = sanitizeLocalValues(v, keyPath);
      dropped.push(...sub.dropped);
      if (Object.keys(sub.clean).length > 0) clean[k] = sub.clean;
      else if (!sub.dropped.length) dropped.push(keyPath);
    } else if (isUsableLocalValue(v)) clean[k] = v;
    else dropped.push(keyPath);
  }
  return { clean, dropped };
}

/**
 * Merge `master` into `existing` without losing anything: missing or empty leaves are filled, everything else stays.
 * Returns key paths only: `added` (filled from the master), `kept` (existing value differs, left as is) and `extra`
 * (present on the device, absent from the master, so the master is not yet a superset).
 * Self-contained: its source is shipped to the devices (buildLocalValuesApplySource).
 */
export function mergeLocalValues(existing, master, prefix = '') {
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isEmpty = (v) =>
    v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0);
  const merged = isObj(existing) ? { ...existing } : {};
  const out = { merged, added: [], kept: [], extra: [] };
  for (const [k, mv] of Object.entries(master || {})) {
    const keyPath = prefix ? `${prefix}.${k}` : k;
    const ev = merged[k];
    if (isObj(mv) && isObj(ev)) {
      const sub = mergeLocalValues(ev, mv, keyPath);
      merged[k] = sub.merged;
      out.added.push(...sub.added);
      out.kept.push(...sub.kept);
      out.extra.push(...sub.extra);
    } else if (isEmpty(ev)) {
      merged[k] = mv;
      out.added.push(keyPath);
    } else if (JSON.stringify(ev) !== JSON.stringify(mv)) {
      out.kept.push(keyPath);
    }
  }
  for (const k of Object.keys(merged)) {
    if (!(k in (master || {}))) out.extra.push(prefix ? `${prefix}.${k}` : k);
  }
  return out;
}

/** Read the master; never throws, never returns values in `error`. */
export function readLocalValuesMaster(filePath) {
  if (!existsSync(filePath)) return { ok: false, error: 'missing' };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return { ok: false, error: 'unreadable' };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: 'not-an-object' };
  const { clean, dropped } = sanitizeLocalValues(parsed);
  if (Object.keys(clean).length === 0) return { ok: false, error: 'empty', dropped };
  return { ok: true, values: clean, dropped };
}

/**
 * Node source run on a device as `node <script.cjs> <incoming.json> <apply|dry>`: merges the uploaded master into
 * ~/.config/ai-workspace/local-values.json (or $AI_WORKSPACE_LOCAL_VALUES), writes 0600 via temp file + rename
 * (a failed write or rename removes the temp file and exits 1), always deletes the upload, and prints one JSON line
 * with key names only.
 */
export function buildLocalValuesApplySource() {
  return `
const fs = require('fs');
const path = require('path');
const os = require('os');
${mergeLocalValues.toString()}
const args = process.argv.slice(2).filter((a) => a !== '-');
const [incoming, mode] = args;
const target = process.env.AI_WORKSPACE_LOCAL_VALUES || path.join(os.homedir(), '.config', 'ai-workspace', 'local-values.json');
const say = (o) => process.stdout.write(JSON.stringify(o));
let master;
try {
  master = JSON.parse(fs.readFileSync(incoming, 'utf8'));
} catch (e) {
  say({ action: 'error', error: 'upload unreadable' });
  process.exit(0);
} finally {
  try { fs.rmSync(incoming, { force: true }); } catch {}
}
let existing = {};
let existed = false;
if (fs.existsSync(target)) {
  existed = true;
  try {
    existing = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('shape');
  } catch {
    say({ action: 'error', error: 'existing file unreadable; left untouched' });
    process.exit(0);
  }
}
const r = mergeLocalValues(existing, master);
let modeFixed = false;
if (r.added.length === 0) {
  if (existed && mode === 'apply' && process.platform !== 'win32' && (fs.statSync(target).mode & 0o777) !== 0o600) {
    fs.chmodSync(target, 0o600);
    modeFixed = true;
  }
  say({ action: 'unchanged', added: [], kept: r.kept, extra: r.extra, modeFixed });
  process.exit(0);
}
if (mode !== 'apply') {
  say({ action: 'would-write', added: r.added, kept: r.kept, extra: r.extra });
  process.exit(0);
}
const tmp = target + '.tmp-' + process.pid;
try {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tmp, JSON.stringify(r.merged, null, 2) + '\\n', { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
} catch (e) {
  // The temp file holds every real value: never leave it behind.
  try { fs.rmSync(tmp, { force: true }); } catch {}
  process.stderr.write('local values not written: ' + (e && e.code ? e.code : 'error') + '\\n');
  process.exit(1);
}
if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
say({ action: 'written', added: r.added, kept: r.kept, extra: r.extra });
`.trim();
}

/**
 * Run the merge on one device. Both the master copy and the apply script are uploaded as files (the same way the
 * Windows manifest scan ships its script), and the remote command removes both on exit whatever happens; when ssh
 * itself fails, one more best-effort ssh removes them. Exit codes and stderr reach the report instead of being lost.
 */
export async function distributeLocalValuesToDeviceAsync(dev, masterFile, dryRun) {
  const tag = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const name = `local-values-incoming-${tag}.json`;
  const scriptName = `local-values-apply-${tag}.cjs`;
  const [scpDir, shellDir] = dev.os === 'win32' ? [dev.winTmpScpDir, dev.winTmpBashDir] : ['/tmp', '/tmp'];
  const remoteJson = `${shellDir}/${name}`;
  const remoteScript = `${shellDir}/${scriptName}`;
  const cleanup = `rm -f ${shQuote(remoteJson)} ${shQuote(remoteScript)}`;
  const localScript = join(dirname(masterFile), scriptName);
  writeFileSync(localScript, buildLocalValuesApplySource());
  try {
    if (dev.os === 'win32') {
      const mk = await dev.ssh(`mkdir -p "${dev.winTmpBashDir}"`, { timeout: 15_000 });
      if (!mk.ok) return { action: 'error', error: describeScanFailure(mk) };
    }
    const up = await dev.upload(masterFile, `${scpDir}/${name}`, { timeout: 60_000 });
    const upScript = up.ok ? await dev.upload(localScript, `${scpDir}/${scriptName}`, { timeout: 60_000 }) : up;
    if (!up.ok || !upScript.ok) {
      await dev.ssh(cleanup, { timeout: 15_000 }).catch(() => {});
      return { action: 'error', error: `upload failed: ${describeScanFailure(up.ok ? upScript : up)}` };
    }
    const r = await dev.ssh(
      [
        'set -eo pipefail',
        `trap ${shQuote(cleanup)} EXIT`,
        `node ${shQuote(remoteScript)} ${shQuote(remoteJson)} ${dryRun ? 'dry' : 'apply'}`,
      ].join('\n'),
      { timeout: 30_000 },
    );
    if (!r.ok) {
      await dev.ssh(cleanup, { timeout: 15_000 }).catch(() => {});
      return { action: 'error', error: describeScanFailure(r) };
    }
    try {
      return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
    } catch {
      return { action: 'error', error: 'output is not JSON' };
    }
  } finally {
    rmSync(localScript, { force: true });
  }
}

/**
 * Distribute the master to every online personal device other than the master's own. Only runs on the master
 * device; a missing or unusable master writes nothing and raises one alert.
 */
export async function distributeLocalValuesAsync({
  onlineDevs,
  selfId,
  masterPath,
  scratchDir,
  dryRun = false,
  distribute = distributeLocalValuesToDeviceAsync,
}) {
  const alerts = [];
  const notices = [];
  // Only the master device distributes (a run elsewhere would spread a partial copy), and only when there is a target.
  if (selfId !== LOCAL_VALUES_MASTER_DEVICE) return { summary: { skipped: 'not-master-device' }, alerts, notices };
  if (!onlineDevs.some((d) => d.id !== selfId)) return { summary: { skipped: 'no-target-device' }, alerts, notices };
  const master = readLocalValuesMaster(masterPath);
  if (!master.ok) {
    alerts.push(`本机配置主份不可用（${master.error}），本轮没有分发，各机配置保持原样`);
    return { summary: { master: { ok: false, error: master.error } }, alerts, notices };
  }
  if (master.dropped.length) {
    alerts.push(`本机配置主份里有空值或占位值，没有分发：${master.dropped.join('、')}`);
  }
  const masterFile = join(scratchDir, 'local-values-master.json');
  writeFileSync(masterFile, JSON.stringify(master.values), { mode: 0o600 });
  const devices = {};
  try {
    for (const dev of onlineDevs) {
      if (dev.id === selfId) {
        devices[dev.id] = { action: 'master' };
        continue;
      }
      let res;
      try {
        res = await distribute(dev, masterFile, dryRun);
      } catch (err) {
        res = { action: 'error', error: String(err.message || err).slice(0, 200) };
      }
      devices[dev.id] = res;
      if (res.action === 'error') alerts.push(`${dev.id} 本机配置分发失败：${String(res.error || '').slice(0, 160)}`);
      if (res.extra?.length) notices.push(`${dev.id} 本机配置有主份没有的键（主份请补齐）：${res.extra.join('、')}`);
    }
  } finally {
    rmSync(masterFile, { force: true });
  }
  return {
    summary: { master: { ok: true, keys: Object.keys(master.values), dropped: master.dropped }, devices },
    alerts,
    notices,
  };
}

export async function runHarnessApplyOnDeviceAsync(dev, selfId, dryRun, skillsSource = null, { execFile = runLocalAsync } = {}) {
  const sourceArgs = skillsSource ? ['--skills-source', skillsSource] : [];
  const flag = `${dryRun ? ' --dry-run' : ''} --device ${dev.id}${sourceArgs.length ? ` ${sourceArgs.join(' ')}` : ''}`;
  if (dev.id === selfId) {
    const script = join(dev.aiAgentDir, 'Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs');
    const r = await execFile(process.execPath, ['--import', pathToFileURL(join(dirname(script), 'route-guard.mjs')).href, script, '--json', ...(dryRun ? ['--dry-run'] : []), '--device', dev.id, ...sourceArgs], {
      timeout: 60_000,
    });
    return r.ok ? JSON.parse(r.stdout) : { error: r.stderr.trim().slice(0, 200) };
  }
  if (dev.os === 'win32') {
    const r = await dev.ssh(
      `test -f "${dev.bashAiAgentDir}/Claude/projects/Project ClaudeHome/sync/route-guard.mjs" && node "${dev.bashAiAgentDir}/Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs" --json${flag}`,
      { timeout: 60_000 },
    );
    return r.ok ? JSON.parse(r.stdout) : { error: describeScanFailure(r) };
  }
  const r = await dev.ssh(
    `node --import "${dev.aiAgentDir}/Claude/projects/Project ClaudeHome/sync/route-guard.mjs" "${dev.aiAgentDir}/Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs" --json${flag}`,
    { timeout: 60_000 },
  );
  return r.ok ? JSON.parse(r.stdout) : { error: r.stderr.trim().slice(0, 200) };
}

// ── Remote Model Gateway Sync (harness-only) ────────────────────────────────

export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Remote script (run by the SSH login user, root or ubuntu) that makes `repoDir` a clean `main` checkout of the
 * bundle, owned by the gateway service user. A pre-existing non-Git snapshot is moved aside once, never deleted;
 * a dirty checkout is left untouched. Prints exactly one `GATEWAY_REPO=<CLONED|SYNCED|DIRTY>` line.
 */
export function buildGatewayRepoSyncScript({ serviceUser, repoDir, bundlePath, slug, stamp }) {
  const as = `sudo -n -u ${shQuote(serviceUser)} -H`;
  const repo = shQuote(repoDir);
  const bundle = shQuote(bundlePath);
  return [
    'set -e',
    `if ${as} test -d ${shQuote(`${repoDir}/.git`)}; then`,
    `  if [ -n "$(${as} git -C ${repo} status --porcelain)" ]; then echo GATEWAY_REPO=DIRTY; exit 0; fi`,
    `  ${as} git -C ${repo} fetch -q ${bundle} +main:refs/remotes/bundle/main`,
    `  ${as} git -C ${repo} checkout -q main`,
    `  ${as} git -C ${repo} merge -q --ff-only refs/remotes/bundle/main`,
    '  action=SYNCED',
    'else',
    `  if ${as} test -e ${repo}; then ${as} mv ${repo} ${shQuote(`${repoDir}.pre-git-${stamp}`)}; fi`,
    `  ${as} mkdir -p ${shQuote(posix.dirname(repoDir))}`,
    `  ${as} git clone -q -b main ${bundle} ${repo}`,
    `  ${as} git -C ${repo} remote set-url origin ${shQuote(`https://github.com/PraiseZhu/${slug}.git`)}`,
    '  action=CLONED',
    'fi',
    `head=$(${as} git -C ${repo} rev-parse HEAD)`,
    'echo GATEWAY_HEAD="$head"',
    'echo GATEWAY_REPO="$action"',
  ].join('\n');
}

/** Remote probe script: prints `HEAD=<sha|MISSING>` and `DIRTY=<0|1>` for the gateway checkout. */
export function buildGatewayRepoProbeScript({ serviceUser, repoDir }) {
  const as = `sudo -n -u ${shQuote(serviceUser)} -H`;
  const repo = shQuote(repoDir);
  return [
    `if ${as} test -d ${shQuote(`${repoDir}/.git`)}; then`,
    `  echo "HEAD=$(${as} git -C ${repo} rev-parse HEAD 2>/dev/null || echo MISSING)"`,
    `  if [ -n "$(${as} git -C ${repo} status --porcelain 2>/dev/null)" ]; then echo DIRTY=1; else echo DIRTY=0; fi`,
    'else',
    '  echo HEAD=MISSING',
    '  echo DIRTY=0',
    'fi',
  ].join('\n');
}

/**
 * Same commit is not enough: uncommitted edits on the gateway checkout would still be applied by apply-harness-live,
 * so a dirty checkout is never synced or applied, whatever its HEAD.
 * Ancestry decides the rest: gateway HEAD inside local main -> fast-forward (`sync`); local main inside the gateway
 * HEAD -> the gateway is newer (`local-behind`, kept as is, and no older runner is reinstalled); neither, or a gateway
 * commit this machine does not have -> `diverged`, which blocks the round instead of being reported as "newer".
 * A preview (dry run) does not fetch, so an unknown gateway commit is `would-fetch` there; `dirty` still comes first.
 */
/** @param {{localHead: string, probeOutput: string, remoteIsAncestorOfLocal?: boolean, localIsAncestorOfRemote?: boolean, remoteKnown?: boolean, preview?: boolean}} options */
export function decideGatewayRepoAction({
  localHead,
  probeOutput,
  remoteIsAncestorOfLocal,
  localIsAncestorOfRemote,
  remoteKnown,
  preview = false,
}) {
  const remoteHead = (String(probeOutput).match(/^HEAD=(\S+)/m) || [])[1] || 'MISSING';
  if (/^DIRTY=1$/m.test(String(probeOutput))) return { action: 'dirty', remoteHead };
  if (remoteHead === localHead) return { action: 'uptodate', remoteHead };
  if (remoteHead === 'MISSING' || remoteIsAncestorOfLocal === true) return { action: 'sync', remoteHead };
  if (localIsAncestorOfRemote === true) return { action: 'local-behind', remoteHead };
  if (remoteIsAncestorOfLocal === false) {
    return { action: preview && remoteKnown === false ? 'would-fetch' : 'diverged', remoteHead };
  }
  return { action: 'sync', remoteHead };
}

/**
 * Both ancestry directions between local main and the gateway HEAD. Another machine may already have pushed a newer
 * main to the gateway, so a commit this repo has not seen is first fetched by id from origin (FETCH_HEAD only, no branch
 * moves); a commit that origin does not have either stays unknown and counts as "not an ancestor".
 * A dry run passes `fetchMissing: false`: it never writes objects or FETCH_HEAD, and reports `remoteKnown: false`.
 */
export async function readGatewayAncestry(localRepo, remoteHead, { fetchMissing = true } = {}) {
  const isKnown = async () =>
    (await runLocalAsync('git', ['-C', localRepo, 'cat-file', '-e', `${remoteHead}^{commit}`])).status === 0;
  let remoteKnown = await isKnown();
  if (!remoteKnown && fetchMissing) {
    await runLocalAsync('git', ['-C', localRepo, 'fetch', '-q', '--no-tags', 'origin', remoteHead], { timeout: 60_000 });
    remoteKnown = await isKnown();
  }
  if (!remoteKnown) return { remoteKnown, remoteIsAncestorOfLocal: false, localIsAncestorOfRemote: false };
  const isAncestor = async (a, b) =>
    (await runLocalAsync('git', ['-C', localRepo, 'merge-base', '--is-ancestor', a, b])).status === 0;
  return {
    remoteKnown,
    remoteIsAncestorOfLocal: await isAncestor(remoteHead, 'refs/heads/main'),
    localIsAncestorOfRemote: await isAncestor('refs/heads/main', remoteHead),
  };
}

/**
 * scp gives the new remote file the local file's mode, and the service user reads the bundle from a stage dir owned by
 * the SSH login user, so the bundle is made world-readable whatever the sync machine's umask (077 would give 0600).
 */
export async function createGatewayBundle(localRepo, bundlePath, exclude = '') {
  const refs = exclude ? ['refs/heads/main', exclude] : ['refs/heads/main'];
  const b = await runLocalAsync('git', ['-C', localRepo, 'bundle', 'create', bundlePath, ...refs], {
    timeout: 45_000,
  });
  if (b.ok) chmodSync(bundlePath, 0o644);
  return b;
}

// Reuse the range decision, but never include the sync machine's working branch in a gateway bundle.
export async function transferGatewayBundle({ localRepo, bundleLocal, head, remoteHead, isAncestor, upload, apply }) {
  const exclude = windowsBundleRefs(remoteHead, isAncestor, head).find((ref) => ref.startsWith('^'));
  const attempts = [];
  for (const base of exclude ? [exclude, ''] : ['']) {
    const bundleMode = base ? 'incremental' : 'full';
    const created = await createGatewayBundle(localRepo, bundleLocal, base);
    if (!created.ok) {
      if (base) {
        attempts.push({ bundleMode, error: describeScanFailure(created) });
        continue;
      }
      return { action: 'bundle-create-failed', bundleMode, error: describeScanFailure(created), attempts };
    }
    const bundleBytes = statSync(bundleLocal).size;
    const start = Date.now();
    const up = await upload();
    const uploadMs = Date.now() - start;
    const stats = { bundleMode, bundleBytes, uploadMs };
    if (!up.ok) {
      const reason = up.timedOut ? 'timeout' : describeScanFailure(up);
      const error = `scp ${bundleMode} ${bundleBytes} bytes in ${uploadMs} ms: ${reason}`;
      return { action: 'bundle-scp-failed', error, ...stats, attempts };
    }
    const result = await apply();
    const action = result.stdout.match(/^GATEWAY_REPO=(CLONED|SYNCED|DIRTY)$/m)?.[1].toLowerCase();
    const actual = result.stdout.match(/^GATEWAY_HEAD=([0-9a-f]{40})$/m)?.[1];
    if (result.ok && action === 'dirty') return { action, ...stats, attempts };
    if (result.ok && action && actual === head) return { action, head: actual, ...stats, attempts };
    const error = result.ok
      ? `gateway verification failed: expected ${head}, got ${actual || 'unknown'} (${action || 'unknown'})`
      : describeScanFailure(result);
    if (!base) return { action: 'apply-failed', error, ...stats, attempts };
    attempts.push({ ...stats, error });
  }
}

/** The runner counts as installed only once the finalize step (harness apply + root install) has succeeded. */
export function toRunnerReport(runner, finalizeOk) {
  if (runner?.action !== 'uploaded') return runner;
  return finalizeOk
    ? { action: 'installed', from: runner.from }
    : { action: 'failed', from: runner.from, reason: '装配或安装失败，执行器没有更新（见 error）' };
}

/**
 * Decide the finalize step from per-repo actions. A repo that is newer on the gateway (`local-behind`) keeps its
 * gateway version and does not block the harness; any other state (dirty, diverged, failures) blocks it. The root-run test runner comes from the
 * sync machine's ai-workspace main, so it is installed only when that repo is not newer on the gateway.
 */
export function planGatewayFinalize(repos, { optional = [] } = {}) {
  const applicable = new Set(['uptodate', 'synced', 'cloned', 'would-bundle-sync', 'would-fetch', 'local-behind']);
  const optionalSet = new Set(optional);
  const entries = Object.entries(repos);
  const notes = [
    ...entries
      .filter(([k, v]) => optionalSet.has(k) && !applicable.has(v.action))
      .map(([k, v]) => `${k} 本轮没同步（${v.action}），网关保留现有版本，不挡装配`),
    ...entries
      .filter(([, v]) => v.action === 'local-behind')
      .map(([k]) => `${k} 网关上的版本比本机 main 新，本轮保留网关版本`),
    ...entries
      .filter(([, v]) => v.action === 'would-fetch')
      .map(([k]) => `${k} 本机没有网关上那一版，预演不拉取；正式同步会先从 origin 取再判断`),
  ];
  const blocked = entries.filter(([k, v]) => !applicable.has(v.action) && !optionalSet.has(k));
  if (blocked.length > 0) {
    return {
      apply: false,
      installRunner: false,
      notes,
      error: `规则仓未同步（${blocked.map(([k, v]) => `${k}=${v.action}`).join('，')}），本轮跳过装配`,
    };
  }
  const workspace = repos['ai-workspace']?.action;
  return { apply: true, installRunner: ['uptodate', 'synced', 'cloned'].includes(workspace), notes, error: '' };
}

/**
 * Remote script: apply-harness-live as the service user (prints its JSON), then install the PR test runner.
 * The runner is installed from `runnerStagePath`, a copy uploaded by the sync machine into a stage directory the
 * service user cannot write, never from the service user's own checkout: the runner is later started as root.
 */
const GATEWAY_LEGACY_LINK_WARNING = 'fleet-gateway: 旧路径兼容入口没建成（不影响正式入口）';
export const GATEWAY_LOCAL_VALUES_SECTIONS = ['owner_ids', 'device_ids'];

/** Minimal subset of master local-values needed by Linux gateways (model-groups only; never ship secrets/people/sessions). */
export function selectGatewayLocalValues(masterValues) {
  const out = {};
  if (!isPlainObject(masterValues)) return out;
  for (const section of GATEWAY_LOCAL_VALUES_SECTIONS) {
    if (isPlainObject(masterValues[section]) && Object.keys(masterValues[section]).length > 0) {
      out[section] = masterValues[section];
    }
  }
  return out;
}

/**
 * Self-contained Node script run as the gateway service user with minimal local-values JSON on stdin:
 * merges into ~/.config/ai-workspace/local-values.json (mode 0600, atomic rename, zero temp files outside target dir)
 * and prints one JSON line with key names only.
 */
export function buildGatewayLocalValuesApplySource() {
  return `
const fs = require('fs');
const path = require('path');
const os = require('os');
${mergeLocalValues.toString()}
const target = process.env.AI_WORKSPACE_LOCAL_VALUES || path.join(os.homedir(), '.config', 'ai-workspace', 'local-values.json');
const say = (o) => process.stdout.write(JSON.stringify(o));
let incoming;
try {
  incoming = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) throw new Error('shape');
} catch {
  say({ action: 'error', error: 'stdin unreadable' });
  process.exit(1);
}
let existing = {};
let existed = false;
if (fs.existsSync(target)) {
  existed = true;
  try {
    existing = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('shape');
  } catch {
    say({ action: 'error', error: 'existing file unreadable; left untouched' });
    process.exit(1);
  }
}
const r = mergeLocalValues(existing, incoming);
let modeFixed = false;
if (r.added.length === 0) {
  if (existed && process.platform !== 'win32' && (fs.statSync(target).mode & 0o777) !== 0o600) {
    fs.chmodSync(target, 0o600);
    modeFixed = true;
  }
  say({ action: 'unchanged', added: [], kept: r.kept, extra: r.extra, modeFixed });
  process.exit(0);
}
const dir = path.dirname(target);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const tmp = path.join(dir, '.local-values.json.tmp-' + process.pid + '-' + Date.now());
try {
  fs.writeFileSync(tmp, JSON.stringify(r.merged, null, 2) + '\\n', { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, target);
  if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
} catch {
  try { fs.rmSync(tmp, { force: true }); } catch {}
  say({ action: 'error', error: 'write failed' });
  process.exit(1);
}
say({ action: existed ? 'updated' : 'created', added: r.added, kept: r.kept, extra: r.extra, modeFixed });
`.trim();
}

export function buildGatewayFinalizeScript(
  { id, serviceUser, aiAgentDir, testRunner },
  { runnerStagePath = '', skillsSource = null } = {},
) {
  const repoRoot = `${aiAgentDir}/Claude/projects/Project ClaudeHome`;
  const sourceFlag = skillsSource ? ` --skills-source ${shQuote(skillsSource)}` : '';
  const lines = [
    'set -e',
    `sudo -n -u ${shQuote(serviceUser)} -H node --import ${shQuote(`${repoRoot}/sync/route-guard.mjs`)} ${shQuote(`${repoRoot}/sync/apply-harness-live.mjs`)} --json --device ${shQuote(id)} --skip-claude-md${sourceFlag}`,
  ];
  if (testRunner && runnerStagePath) {
    const src = shQuote(runnerStagePath);
    const userBin = `/home/${testRunner.user}/bin`;
    lines.push(
      `sudo -n install -o root -g root -m 755 ${src} ${shQuote(testRunner.dst)}`,
      // Legacy ~/bin entry for old callers only: if it cannot be made, warn instead of failing an installed runner.
      `{ sudo -n -u ${shQuote(testRunner.user)} mkdir -p ${shQuote(userBin)} && ` +
        `sudo -n ln -sfn ${shQuote(testRunner.dst)} ${shQuote(`${userBin}/run-pr-test.sh`)}; } || ` +
        `echo ${shQuote(GATEWAY_LEGACY_LINK_WARNING)} >&2`,
    );
  }
  return lines.join('\n');
}

/**
 * @param {object} gw
 * @param {string} script
 * @param {{timeout?: number, input?: string, execFile?: typeof runAsync}} [options]
 */
export function runGatewaySshAsync(gw, script, { timeout = 60_000, input, execFile = runAsync } = {}) {
  return execFile('ssh', [...SSH_COMMON_ARGS, gw.sshHost, script], {
    timeout,
    ...(input !== undefined ? { input } : {}),
  });
}

async function syncGatewayAsync(gw, selfDev, scratchDir, { dryRun = false, nowMs = Date.now(), skillsSource = null } = {}) {
  const t0 = Date.now();
  const probe = await runGatewaySshAsync(gw, 'echo READY', { timeout: 10_000 });
  if (!probe.ok || !probe.stdout.includes('READY')) {
    return {
      online: false,
      error: `不可达：${(probe.stderr || (probe.timedOut ? 'timeout' : 'unreachable')).trim().slice(0, 160)}`,
    };
  }
  const out = { online: true, repos: {} };
  // Stage dir belongs to the SSH login user (root or ubuntu), mode 755: the service user can read, never write.
  const stage = `${gw.stageDir}-${process.pid}-${nowMs}`;
  let staged = false;
  try {
    if (!dryRun) {
      const mk = await runGatewaySshAsync(gw, `mkdir -m 755 ${shQuote(stage)}`, { timeout: 15_000 });
      if (!mk.ok) {
        out.error = `建临时目录失败：${mk.stderr.trim().slice(0, 160)}`;
        return out;
      }
      staged = true;
    }
    for (const { slug, relPath } of GATEWAY_REPOS) {
      const localRepo = join(selfDev.aiAgentDir, relPath);
      const remoteRepo = `${gw.aiAgentDir}/${relPath}`;
      if (!existsSync(join(localRepo, '.git'))) {
        out.repos[slug] = { action: 'missing-local' };
        continue;
      }
      // `main` is what gets bundled and merged on the gateway, so it is also what we compare and report.
      const head = (await runLocalAsync('git', ['-C', localRepo, 'rev-parse', 'refs/heads/main'])).stdout.trim();
      const probe = await runGatewaySshAsync(
        gw,
        buildGatewayRepoProbeScript({ serviceUser: gw.serviceUser, repoDir: remoteRepo }),
        { timeout: 15_000 },
      );
      if (!probe.ok) {
        out.repos[slug] = { action: 'probe-failed', error: probe.stderr.trim().slice(0, 160) };
        continue;
      }
      const probedHead = (probe.stdout.match(/^HEAD=([0-9a-f]{40})$/m) || [])[1];
      const ancestry =
        probedHead && probedHead !== head ? await readGatewayAncestry(localRepo, probedHead, { fetchMissing: !dryRun }) : {};
      const decision = decideGatewayRepoAction({ localHead: head, probeOutput: probe.stdout, ...ancestry, preview: dryRun });
      if (decision.action !== 'sync') {
        out.repos[slug] =
          decision.action === 'diverged' || decision.action === 'would-fetch'
            ? { action: decision.action, head, gatewayHead: decision.remoteHead }
            : { action: decision.action, head };
        continue;
      }
      if (dryRun) {
        out.repos[slug] = { action: 'would-bundle-sync', from: decision.remoteHead, to: head };
        continue;
      }
      const bundleLocal = join(scratchDir, `gateway-${gw.id}-${slug}.bundle`);
      const remoteBundle = `${stage}/${slug}.bundle`;
      const script = buildGatewayRepoSyncScript({
        serviceUser: gw.serviceUser,
        repoDir: remoteRepo,
        bundlePath: remoteBundle,
        slug,
        stamp: nowMs,
      });
      out.repos[slug] = await transferGatewayBundle({
        localRepo, bundleLocal, head, remoteHead: decision.remoteHead,
        isAncestor: ancestry.remoteIsAncestorOfLocal,
        upload: () => scpToRemoteAsync(bundleLocal, gw.sshHost, remoteBundle, { timeout: 120_000 }),
        apply: () => runGatewaySshAsync(gw, script, { timeout: 90_000 }),
      });
    }

    const plan = planGatewayFinalize(out.repos, {
      optional: GATEWAY_REPOS.filter((r) => r.optional).map((r) => r.slug),
    });
    if (plan.notes.length > 0) out.notes = plan.notes;
    if (!plan.apply) {
      out.error = plan.error;
      return out;
    }
    if (dryRun) return out;

    // The test runner is started as root on the gateway: install main's copy from the sync machine.
    let runnerStagePath = '';
    if (gw.testRunner && !plan.installRunner) {
      out.runner = { action: 'skipped', reason: 'ai-workspace 网关上的版本比本机 main 新，保留网关上的执行器' };
    } else if (gw.testRunner) {
      const localWorkspace = join(selfDev.aiAgentDir, 'Claude/projects/Project ClaudeHome');
      const show = await runLocalAsync('git', ['-C', localWorkspace, 'show', `refs/heads/main:${gw.testRunner.src}`], {
        timeout: 15_000,
      });
      if (show.ok && show.stdout.length > 0) {
        const runnerLocal = join(scratchDir, `gateway-${gw.id}-runner.sh`);
        writeFileSync(runnerLocal, show.stdout);
        const upRunner = await scpToRemoteAsync(runnerLocal, gw.sshHost, `${stage}/runner.sh`, { timeout: 60_000 });
        if (!upRunner.ok) {
          out.error = `上传测试执行器失败：${upRunner.stderr.trim().slice(0, 160)}`;
          return out;
        }
        runnerStagePath = `${stage}/runner.sh`;
        out.runner = { action: 'uploaded', from: out.repos['ai-workspace']?.head || '' };
      } else {
        // Not an error for old mains without the runner; reported so a silent skip is visible in the sync report.
        out.runner = {
          action: 'skipped',
          reason: show.ok ? 'main 上的执行器为空' : `main 上读不到执行器：${show.stderr.trim().slice(0, 120)}`,
        };
      }
    }

    // Sync minimal local-values (owner_ids + device_ids only) to the gateway service user before apply-harness-live
    // so apply-model-groups can resolve placeholders without copying secrets/people/sessions to cloud gateways.
    const masterLv = readLocalValuesMaster(localValuesMasterPath());
    if (masterLv.ok) {
      const gwValues = selectGatewayLocalValues(masterLv.values);
      if (Object.keys(gwValues).length > 0) {
        const lvCmd = `sudo -n -u ${shQuote(gw.serviceUser)} -H node -e ${shQuote(buildGatewayLocalValuesApplySource())}`;
        const lvRes = await runGatewaySshAsync(gw, lvCmd, { timeout: 30_000, input: JSON.stringify(gwValues) });
        const lvLine = lvRes.stdout.trim().split('\n').filter(Boolean).pop() || '';
        if (!lvRes.ok) {
          out.error = `本机配置分发失败：${(lvRes.stderr || lvLine || 'ssh-error').trim().slice(0, 160)}`;
          return out;
        }
        try {
          const parsedLv = JSON.parse(lvLine);
          if (parsedLv.action === 'error') {
            out.error = `本机配置分发失败：${parsedLv.error || 'unknown'}`;
            return out;
          }
          out.localValues = parsedLv;
        } catch {
          out.error = `本机配置分发输出不是 JSON`;
          return out;
        }
      }
    } else {
      out.localValues = { action: 'skipped', reason: masterLv.error };
    }

    const fin = await runGatewaySshAsync(gw, buildGatewayFinalizeScript(gw, { runnerStagePath, skillsSource }), {
      timeout: 120_000,
    });
    const lastLine = fin.stdout.trim().split('\n').filter(Boolean).pop() || '';
    if (out.runner) out.runner = toRunnerReport(out.runner, fin.ok);
    if (!fin.ok) {
      out.error = `装配失败：${(fin.stderr || fin.stdout).trim().slice(0, 200)}`;
      return out;
    }
    if (fin.stderr.includes(GATEWAY_LEGACY_LINK_WARNING)) {
      out.notes = [...(out.notes || []), '网关上旧路径兼容入口没建成（不影响正式入口）'];
    }
    try {
      const h = JSON.parse(lastLine);
      out.harness = {
        claudeFilesUpdated: h.claudeFilesUpdated,
        claudeSettingsChanged: h.claudeSettingsChanged,
        agentsSkillLinks: h.agentsSkillLinks,
        modelGroups: h.modelGroups,
        ...(h.skills ? { skills: skillsReportEntry(h.skills) } : {}),
      };
      const hErrors = [...skillsAlerts('网关', h.skills)];
      if (h.modelGroups?.error) hErrors.push(`智能路由写入失败：${h.modelGroups.error}`);
      if (h.antigravitySettingsError) hErrors.push(`Antigravity 配置读取失败（已保留原文件）：${h.antigravitySettingsError}`);
      if (h.codexConfigError) hErrors.push(`Codex config.toml 校验失败（已保留原文件）：${h.codexConfigError}`);
      if (hErrors.length) out.error = hErrors.join('; ');
    } catch {
      out.error = `装配输出不是 JSON：${lastLine.slice(0, 120)}`;
    }
    return out;
  } finally {
    if (staged) await runGatewaySshAsync(gw, `rm -rf ${shQuote(stage)}`, { timeout: 15_000 });
    out.durationMs = Date.now() - t0;
  }
}

async function syncAllGatewaysAsync(selfDev, scratchDir, { dryRun = false, nowMs = Date.now(), skillsSource = null } = {}) {
  const summary = {};
  const alerts = [];
  for (const gw of GATEWAY_DEVICES) {
    try {
      summary[gw.id] = await syncGatewayAsync(gw, selfDev, scratchDir, { dryRun, nowMs, skillsSource });
    } catch (err) {
      summary[gw.id] = { online: false, error: String(err.message || err).slice(0, 200) };
    }
    if (summary[gw.id].error) alerts.push(`网关 ${gw.id} 规则同步未完成：${summary[gw.id].error}`);
    alerts.push(...modelGroupsAlerts(`网关 ${gw.id}`, summary[gw.id]?.harness?.modelGroups, { includeError: false }));
  }
  return { summary, alerts };
}

// ── Smart-route-only devices (SG-Cindy) ─────────────────────────────────────

/**
 * Remote probe: one block per existing owner dir, `@@FILE <path> <EXISTS|MISSING>`; an existing file is followed by its
 * content and `@@END <path>`. A failed `cat` exits non-zero, so a file that could not be read never looks empty.
 */
export function buildModelGroupsReadScript(dev, ownerId) {
  const lines = [];
  for (const dir of dev.configDirs) {
    const ownerDir = `${dir}/owners/${ownerId}`;
    const file = `${ownerDir}/model-groups.json`;
    const state = file + STATE_SUFFIX;
    lines.push(
      `if [ -d ${shQuote(ownerDir)} ]; then if [ -f ${shQuote(file)} ]; then echo ${shQuote(`@@FILE ${file} EXISTS`)}; ` +
        `cat ${shQuote(file)} || exit 3; echo; echo ${shQuote(`@@END ${file}`)}; ` +
        `else echo ${shQuote(`@@FILE ${file} MISSING`)}; fi; ` +
        `if [ -f ${shQuote(state)} ]; then echo ${shQuote(`@@FILE ${state} EXISTS`)}; ` +
        `cat ${shQuote(state)} || exit 3; echo; echo ${shQuote(`@@END ${state}`)}; fi; fi`,
    );
  }
  return lines.join('\n');
}

/** Throws when an existing file has no end marker (read cut short): such a file must never be treated as empty. */
export function parseModelGroupsReadOutput(stdout) {
  const files = [];
  let current = null;
  for (const line of stdout.split('\n')) {
    const m = /^@@FILE (.+) (EXISTS|MISSING)$/.exec(line);
    if (m) {
      current = { path: m[1], exists: m[2] === 'EXISTS', lines: [], complete: m[2] === 'MISSING' };
      files.push(current);
    } else if (current && current.exists && !current.complete) {
      if (line === `@@END ${current.path}`) current.complete = true;
      else current.lines.push(line);
    }
  }
  const cut = files.find((f) => !f.complete);
  if (cut) throw new Error(`读取不完整，不写入：${cut.path}`);
  /** @type {{path:string,text:string|null,stateText?:string}[]} */
  const targets = [];
  for (const f of files) {
    const text = f.exists ? f.lines.join('\n') : null;
    if (f.path.endsWith(STATE_SUFFIX)) {
      const target = targets.at(-1);
      if (!target || f.path !== target.path + STATE_SUFFIX || target.stateText !== undefined || !text) {
        throw new Error('远端快照与目标不匹配');
      }
      target.stateText = text;
    } else targets.push({ path: f.path, text });
  }
  return targets;
}

/** Remote write: back up an existing file, then replace it atomically with stdin. */
export function buildModelGroupsWriteScript(filePath, backupPath, before, after, journal = null) {
  const state = shQuote(filePath + STATE_SUFFIX);
  const lock = shQuote(filePath + '.workspace-lock');
  const file = shQuote(filePath);
  const digest = (path) => `actual=$(hash_file < ${path} || exit 1)`;
  return [
    'set -eu',
    'umask 077',
    'hash_file() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi; }',
    `mkdir ${lock} || exit 5`,
    `lock=${lock}`,
    `trap 'rmdir "$lock"' EXIT`,
    `tmp=$(mktemp ${shQuote(filePath + '.tmp-fleet.XXXXXX')})`,
    `trap 'rm -f "$tmp" "$tmp.state"; rmdir "$lock"' EXIT`,
    'cat > "$tmp"',
    digest('"$tmp"'),
    `[ "\${actual%% *}" = ${fingerprint(after)} ] || exit 4`,
    `[ ! -L ${file} ] && [ ! -L ${state} ] || exit 5`,
    ...(journal ? [
      ...(journal.previous === null ? [`[ ! -e ${state} ] || exit 5`] :
        [digest(state), `[ "\${actual%% *}" = ${fingerprint(journal.previous)} ] || exit 5`]),
      `printf %s ${shQuote(journal.next)} > "$tmp.state"`,
      digest('"$tmp.state"'),
      `[ "\${actual%% *}" = ${fingerprint(journal.next)} ] || exit 4`,
      `(set -C; printf %s ${shQuote(journal.body)} > ${shQuote(journal.receipt)})`,
    ] : []),
    ...(backupPath ? [
      digest(file),
      `[ "\${actual%% *}" = ${fingerprint(before)} ] || exit 5`,
      `(set -C; cat ${file} > ${shQuote(backupPath)})`,
      `cmp -s ${file} ${shQuote(backupPath)} || exit 5`,
      digest(file),
      `[ "\${actual%% *}" = ${fingerprint(before)} ] || exit 5`,
      `mv "$tmp" ${file}`,
    ] : [`ln "$tmp" ${file}`]),
    digest(file),
    `[ "\${actual%% *}" = ${fingerprint(after)} ] || exit 6`,
    ...(journal ? [
      `mv "$tmp.state" ${state}`, digest(state),
      `[ "\${actual%% *}" = ${fingerprint(journal.next)} ] || exit 6`,
    ] : []),
    'echo verified',
  ].join('\n');
}

/** Remote baseline-only write: updates `.workspace-routes` atomically without touching `model-groups.json`. */
export function buildModelGroupsStateWriteScript(filePath, before, previousState, nextState) {
  const state = shQuote(filePath + STATE_SUFFIX);
  const lock = shQuote(filePath + '.workspace-lock');
  const file = shQuote(filePath);
  const digest = (path) => `actual=$(hash_file < ${path} || exit 1)`;
  return [
    'set -eu',
    'umask 077',
    'hash_file() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi; }',
    `mkdir ${lock} || exit 5`,
    `lock=${lock}`,
    `trap 'rmdir "$lock"' EXIT`,
    `tmp=$(mktemp ${shQuote(filePath + '.tmp-state.XXXXXX')})`,
    `trap 'rm -f "$tmp"; rmdir "$lock"' EXIT`,
    `[ ! -L ${file} ] && [ ! -L ${state} ] || exit 5`,
    ...(before === null ? [`[ ! -e ${file} ] || exit 5`] : [digest(file), `[ "\${actual%% *}" = ${fingerprint(before)} ] || exit 5`]),
    ...(previousState === null ? [`[ ! -e ${state} ] || exit 5`] : [digest(state), `[ "\${actual%% *}" = ${fingerprint(previousState)} ] || exit 5`]),
    `printf %s ${shQuote(nextState)} > "$tmp"`,
    digest('"$tmp"'),
    `[ "\${actual%% *}" = ${fingerprint(nextState)} ] || exit 4`,
    `mv "$tmp" ${state}`,
    digest(state),
    `[ "\${actual%% *}" = ${fingerprint(nextState)} ] || exit 6`,
    'echo verified',
  ].join('\n');
}

/**
 * `runRemote(script, { timeout, input })` runs a shell script on the device and resolves `{ ok, stdout, stderr }`;
 * it defaults to SSH and is injectable for tests. Any read failure returns an error and writes nothing.
 */
async function runCindyCloudDenySyncAsync(ssh, { dryRun = false, denyHome = null } = {}) {
  const denySpecPath = join(DEFAULT_REPO_ROOT, 'gemini', 'antigravity-settings.shared.json');
  if (!existsSync(denySpecPath)) return { denyResults: [], denyError: null };
  const denySpec = JSON.parse(readFileSync(denySpecPath, 'utf8'));
  const extraCindyCloudDeny = ['Read(~/.config/Cindy*/**)', 'Read(~/.ssh/**)'];
  const wantDeny = [...new Set([...(denySpec.permissionsDenyShared || []), ...extraCindyCloudDeny])];
  const pyScript = buildCindyCloudDenySyncScript(wantDeny, { dryRun, homeDir: denyHome });
  const dRes = await ssh('python3 -', { timeout: 20_000, input: pyScript });
  const denyResults = [];
  if (dRes.ok) {
    try {
      const parsed = JSON.parse(dRes.stdout.trim() || '[]');
      if (Array.isArray(parsed)) denyResults.push(...parsed);
      else denyResults.push({ action: 'parsed-error', error: 'unexpected non-array output' });
    } catch {
      denyResults.push({ action: 'parsed-error', error: dRes.stdout.trim().slice(0, 120) || 'invalid json' });
    }
  } else {
    denyResults.push({ action: 'failed', error: (dRes.stderr || 'ssh-error').trim().slice(0, 160) });
  }
  const bad = denyResults.filter((r) => r.action === 'failed' || r.action === 'error' || r.action === 'parsed-error');
  const denyError = bad.length > 0
    ? `禁读锁同步失败：${bad.map((r) => `${r.path ? `${r.path}: ` : ''}${r.error || r.action}`).join('; ').slice(0, 200)}`
    : null;
  return { denyResults, denyError };
}

export async function syncModelGroupsOnlyDeviceAsync(
  dev,
  {
    dryRun = false,
    nowMs = Date.now(),
    syncDeny = false,
    denyHome = null,
    runRemote = (script, opts) => runAsync('ssh', [...SSH_COMMON_ARGS, dev.sshHost, script], opts),
  } = {},
) {
  const spec = loadRoutesSpec(DEFAULT_REPO_ROOT);
  validateRoutesSpec(spec);
  const routes = selectRoutesForDevice(spec, dev.id);

  // Both the read and the independent deny sync must fail to connect.
  let connectionFailureOnly = true;
  const ssh = async (script, opts) => {
    let result;
    try {
      result = await runRemote(script, opts);
    } catch {
      result = { ok: false, status: -1, stderr: '远端连接中断', stdout: '' };
    }
    connectionFailureOnly &&= !result.ok && result.status === 255 &&
      /^ssh: connect to host \S+ port \d+: (?:Operation timed out|Connection timed out|Connection refused|No route to host|Network is unreachable)$/i.test(result.stderr.trim());
    return result;
  };
  const read = await ssh(buildModelGroupsReadScript(dev, spec.ownerId), { timeout: 20_000 });

  /** @type {{online: boolean, error?: string, routes?: string[], results?: object[], action?: string, denyResults?: {action:string, error?:string}[], connectionFailureOnly?: boolean}} */
  let mgResult = null;
  if (!read.ok) {
    mgResult = {
      online: false,
      error: `读取失败，不写入：${(read.stderr || (read.timedOut ? 'timeout' : 'unreachable')).trim().slice(0, 160)}`,
    };
  }

  let files = null;
  if (!mgResult) {
    try {
      files = parseModelGroupsReadOutput(read.stdout);
      const allowed = new Set(dev.configDirs.map(dir => dir + '/owners/' + spec.ownerId + '/model-groups.json'));
      if (files.some(f => !allowed.delete(f.path))) throw new Error('远端路由路径重复或不属于当前设备');
    } catch (err) {
      mgResult = { online: true, error: String(err.message || err).slice(0, 200) };
    }
  }

  if (!mgResult) {
    if (files.length === 0) {
      mgResult = { online: true, action: 'skipped-no-cindy-data' };
    } else {
      const results = [];
      let writeErr = null;
      for (const f of files) {
        let rendered;
        try {
          assertRouteSource(DEFAULT_REPO_ROOT);
          rendered = renderModelGroupsText(f.text, routes, spec.routeIdPrefix, null, f.stateText ?? null);
        } catch (err) {
          const safeErr = err instanceof SyntaxError ? 'invalid-json' : String(err.message || 'render-error').slice(0, 120);
          writeErr = `解析失败，不写入：${safeErr}`;
          continue;
        }
        const { changed, stateChanged, text, drift, blocked, added, removed } = rendered;
        const info = { path: f.path, drift, blocked, added, updated: Object.keys(rendered.updates), removed };
        if (!changed) {
          if (stateChanged && !dryRun) {
            const prevState = readRouteState(f.stateText ?? null);
            const nextState = JSON.stringify({ ...prevState, version: 1, managed: rendered.managed });
            const w = await ssh(buildModelGroupsStateWriteScript(f.path, f.text, f.stateText ?? null, nextState), {
              timeout: 20_000,
            });
            if (!w.ok || w.stdout?.trim() !== 'verified') {
              writeErr = `写入快照失败：${(w.stderr || '未收到回读确认').trim().slice(0, 160)}`;
              results.push({ ...info, action: 'error' });
              continue;
            }
          }
          results.push({ ...info, action: 'unchanged' });
          continue;
        }
        if (dryRun) {
          results.push({ ...info, action: f.text == null ? 'would-create' : 'would-update' });
          continue;
        }
        const backup = f.text == null ? null : `${f.path}.bak-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}`;
        const run = randomUUID();
        const beforeRoutes = f.text == null ? [] : JSON.parse(f.text).routes ?? [];
        const removedRoutes = Object.fromEntries(removed.map((id) => [id, beforeRoutes.find((r) => r?.id === id)]));
        const body = JSON.stringify({
          run, target: fingerprint(f.path), updates: rendered.updates,
          ...(removed.length ? { removed: removedRoutes } : {}),
          receipt: receiptFor(JSON.parse(text), added),
          backup, original: fingerprint(f.text),
        });
        const journal = {
          body, receipt: f.path + '.receipt-' + run + '.json', previous: f.stateText ?? null,
          next: JSON.stringify({ version: 1, managed: rendered.managed, run, proof: fingerprint(body) }),
        };
        const w = await ssh(buildModelGroupsWriteScript(f.path, backup, f.text, text, journal), { timeout: 20_000, input: text });
        if (!w.ok || w.stdout?.trim() !== 'verified') {
          writeErr = `写入失败：${(w.stderr || '未收到回读确认').trim().slice(0, 160)}`;
          results.push({ ...info, action: 'error' });
          continue;
        }
        results.push({ ...info, action: f.text == null ? 'created' : 'updated', backup, receipt: journal.receipt });
      }
      mgResult = writeErr
        ? { online: true, results, error: writeErr }
        : { online: true, routes: routes.map((r) => r.id), results };
    }
  }

  // Lightweight credential deny-lock sync for SG-Cindy (`sg-cindy`, runs independently of model-groups
  // read/parse/write outcome; no repos, no proxy, no hooks; Claude + Antigravity deny only).
  if (syncDeny && dev.id === 'sg-cindy') {
    const { denyResults, denyError } = await runCindyCloudDenySyncAsync(ssh, { dryRun, denyHome });
    if (denyResults.length) {
      mgResult.denyResults = denyResults;
      if (denyResults.some((r) => ['updated', 'unchanged', 'chmod-0600', 'would-update', 'would-chmod'].includes(r.action))) {
        mgResult.online = true;
      }
    }
    if (denyError) {
      mgResult.error = mgResult.error ? `${mgResult.error}; ${denyError}` : denyError;
    }
  }

  if (connectionFailureOnly) mgResult.connectionFailureOnly = true;
  return mgResult;
}

export function buildCindyCloudDenySyncScript(wantDeny, { dryRun = false, homeDir = null } = {}) {
  return [
    'import json, os, pathlib, re',
    `WANT = ${JSON.stringify(wantDeny)}`,
    `DRY = ${dryRun ? 'True' : 'False'}`,
    `HOME_DIR = pathlib.Path(${JSON.stringify(homeDir)}) if ${homeDir ? 'True' : 'False'} else pathlib.Path.home()`,
    'BROKEN_RE = re.compile(r"^Read\\((?:/Users/|/home/|/root/|[A-Za-z]:/Users/)")',
    'targets = [',
    '    HOME_DIR / ".claude" / "settings.json",',
    '    HOME_DIR / ".gemini" / "antigravity-cli" / "settings.json",',
    ']',
    'out = []',
    'for p in targets:',
    '    cur = {}',
    '    if p.exists() or p.is_symlink():',
    '        try:',
    '            loaded = json.loads(p.read_text(encoding="utf-8"))',
    '            if not isinstance(loaded, dict):',
    '                raise ValueError("not-object")',
    '            cur = loaded',
    '        except json.JSONDecodeError as e:',
    '            out.append({"path": str(p), "action": "error", "error": f"invalid-json (line {e.lineno} col {e.colno})"})',
    '            continue',
    '        except ValueError:',
    '            out.append({"path": str(p), "action": "error", "error": "invalid-json (not-object)"})',
    '            continue',
    '        except Exception as e:',
    '            out.append({"path": str(p), "action": "error", "error": f"read-error ({type(e).__name__})"})',
    '            continue',
    '    perms = cur.get("permissions") if isinstance(cur.get("permissions"), dict) else {}',
    '    prev = perms.get("deny") if isinstance(perms.get("deny"), list) else []',
    '    cleaned = [r for r in prev if isinstance(r, str) and not BROKEN_RE.match(r)]',
    '    merged = list(dict.fromkeys(cleaned + WANT))',
    '    if merged == prev and p.exists():',
    '        cur_mode = p.stat().st_mode & 0o777',
    '        if cur_mode != 0o600:',
    '            if DRY:',
    '                out.append({"path": str(p), "action": "would-chmod", "count": len(merged)})',
    '            else:',
    '                os.chmod(p, 0o600)',
    '                out.append({"path": str(p), "action": "chmod-0600", "count": len(merged)})',
    '            continue',
    '        out.append({"path": str(p), "action": "unchanged", "count": len(merged)})',
    '        continue',
    '    if DRY:',
    '        out.append({"path": str(p), "action": "would-update", "count": len(merged)})',
    '        continue',
    '    p.parent.mkdir(parents=True, exist_ok=True)',
    '    perms["deny"] = merged',
    '    cur["permissions"] = perms',
    '    tmp = p.with_suffix(".json.tmp")',
    '    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
    '    with os.fdopen(fd, "w", encoding="utf-8") as fh:',
    '        fh.write(json.dumps(cur, indent=2, ensure_ascii=False) + "\\n")',
    '    os.chmod(tmp, 0o600)',
    '    tmp.replace(p)',
    '    out.append({"path": str(p), "action": "updated", "count": len(merged)})',
    'print(json.dumps(out))',
  ].join('\n') + '\n';
}

// An expected outage of a deferred device is a notice (visible in the report, no attention needed); any other device
// or any real failure keeps the alert. Extracted so the classification is testable without SSH.
/**
 * @param {string} devId
 * @param {{error?: string, connectionFailureOnly?: boolean, online?: boolean}} result
 */
export function classifyModelGroupsOnlyFailure(
  devId,
  { error, connectionFailureOnly },
  { deferredDevices = DEFERRED_MODEL_GROUPS_DEVICES } = {},
) {
  if (!error) return {};
  if (deferredDevices.has(devId) && connectionFailureOnly) {
    return { notice: `${devId} 暂不可达（已按预期搁置，到不了就跳过，不写入）：${error}` };
  }
  return { alert: `${devId} 同步未完成：${error}` };
}

export async function syncAllModelGroupsOnlyAsync({
  dryRun = false,
  nowMs = Date.now(),
  syncDevice = syncModelGroupsOnlyDeviceAsync,
} = {}) {
  const summary = {};
  const alerts = [];
  const notices = [];
  for (const dev of MODEL_GROUPS_ONLY_DEVICES) {
    try {
      summary[dev.id] = await syncDevice(dev, { dryRun, nowMs, syncDeny: dev.id === 'sg-cindy' });
    } catch (err) {
      summary[dev.id] = { error: String(err.message || err).slice(0, 200) };
    }
    const bucket = classifyModelGroupsOnlyFailure(dev.id, summary[dev.id]);
    if (bucket.alert) alerts.push(bucket.alert);
    if (bucket.notice) notices.push(bucket.notice);
    alerts.push(...modelGroupsAlerts(dev.id, summary[dev.id], { includeError: false }));
  }
  return { summary, alerts, notices };
}

// ── Full Fleet Sync Orchestrator (Parallel) ─────────────────────────────────

function readJsonOr(filePath, fallback) {
  try {
    return existsSync(filePath) ? JSON.parse(readFileSync(filePath, 'utf8')) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, filePath);
}

/** One briefing line: how many devices passed the selfcheck, and which device failed on what. */
export function formatSelfcheckLine(selfcheck) {
  const entries = Object.entries(selfcheck || {});
  const count = (s) => entries.filter(([, v]) => v.status === s).length;
  const failed = entries
    .filter(([, v]) => v.status === 'fail')
    .map(([id, v]) => `${id}（${String((v.issues || [])[0] || '').slice(0, 120)}）`);
  return `selfcheck: pass=${count('pass')} fail=${count('fail')} skip=${count('skip')}/${entries.length}${failed.length ? ` | 有问题：${failed.join('；')}` : ''}`;
}

export function formatBriefingSummary(report) {
  const onlineCnt = (report.onlineDevices || []).length;
  const totalCnt = onlineCnt + (report.offlineDevices || []).length;
  const sec = typeof report.durationMs === 'number' ? `${(report.durationMs / 1000).toFixed(1)}s` : 'n/a';
  const ffUpdated = [];
  let cleanTotal = 0;
  let dirtyTotal = 0;
  for (const [devId, g] of Object.entries(report.git || {})) {
    if (Array.isArray(g?.ffUpdated)) {
      for (const name of g.ffUpdated) ffUpdated.push(`${devId}:${name}`);
    }
    if (typeof g?.cleanUpToDate === 'number') cleanTotal += g.cleanUpToDate;
    if (Array.isArray(g?.dirtySkipped)) dirtyTotal += g.dirtySkipped.length;
  }
  const wsDist = report.workspaceDocs?.distributedCount ?? 0;
  const obDist = report.obsidian?.distributedCount ?? 0;
  const lines = [
    `status=${report.status} | online=${onlineCnt}/${totalCnt} | duration=${sec}`,
    `git: ffUpdated=${ffUpdated.length}${ffUpdated.length ? ` (${ffUpdated.slice(0, 6).join(', ')})` : ''}, cleanUpToDate=${cleanTotal}, dirtySkipped=${dirtyTotal}`,
    `docs: workspace=${report.workspaceDocs?.canonicalFiles ?? 0} (+${wsDist}), obsidian=${report.obsidian?.canonicalFiles ?? 0} (+${obDist}) | conflicts=${report.conflicts_count ?? 0} | alerts=${(report.alerts || []).length}`,
  ];
  if (report.selfcheck) {
    lines.push(formatSelfcheckLine(report.selfcheck));
  }
  if ((report.offlineDevices || []).length > 0) {
    lines.push(`offline=${report.offlineDevices.join(', ')}`);
  }
  if ((report.alerts || []).length > 0) {
    lines.push(`alerts_detail=${report.alerts.join('；')}`);
  }
  if (report.notices?.length) lines.push(`notices=${report.notices.join('；')}`);
  return lines.join('\n');
}

/** @typedef {{stateDir?: string, dryRun?: boolean, allowMassDelete?: boolean, skipObsidian?: boolean, skipGateways?: boolean, selfcheck?: boolean, devices?: object[], selfId?: string, execFile?: typeof runAsync, sleep?: (ms:number) => Promise<unknown>, skillsSource?: string, localValuesPath?: string}} FleetOptions */
/** @typedef {{status:string, alerts:string[], notices?:string[], workspaceDocs?:{deletedCount:number, [key:string]:unknown}, healthChecks?:Record<string,Record<string,{status:string,exitCode?:number,output?:string}>>, selfcheck?:Record<string,{status:string,reason?:string,issues?:string[],tools:Record<string,{status:string,reason?:string,issues?:string[],notes?:string[],version?:string,bin?:string}>}>, [key:string]:unknown}} FleetReport */
/** @param {FleetOptions} [options]
 * @returns {Promise<FleetReport>} */
export async function runFleetSync({
  stateDir = join(DEFAULT_REPO_ROOT, '_tmp', 'fleet-state'),
  dryRun = false,
  allowMassDelete = false,
  skipObsidian = false,
  skipGateways = false,
  selfcheck = true,
  devices = FLEET_DEVICES,
  selfId = detectSelfDeviceId(),
  execFile = runAsync,
  sleep = sleepAsync,
  skillsSource = null,
  localValuesPath = localValuesMasterPath(),
} = {}) {
  const tStart = Date.now();
  const nowMs = tStart;
  const dateStr = new Date(nowMs).toISOString().slice(0, 10);
  const lock = acquireSingleInstanceLock(join(stateDir, 'sync.lock'), nowMs);
  if (!lock.acquired) {
    return {
      ...describeLockContention(lock),
      timestamp: new Date(nowMs).toISOString(),
      durationMs: Date.now() - tStart,
      conflicts_count: 0,
    };
  }

  const scratchDir = join(tmpdir(), `fleet-sync-${process.pid}-${nowMs}`);
  mkdirSync(scratchDir, { recursive: true });
  const timingsMs = {};
  const notices = lock.reclaimed ? [`回收了旧锁（${lock.reclaimed}）`] : [];

  try {
    const devicesStatusPath = join(stateDir, 'devices_status.json');
    const prevDevicesStatus = readJsonOr(devicesStatusPath, {});
    const nextDevicesStatus = { ...prevDevicesStatus };

    const onlineDevs = [];
    const offlineDevs = [];
    const alerts = [];

    // 1. Bounded Parallel Connectivity Probe (<= 8s wall time across all 5 hosts)
    const tProbe = Date.now();
    const probeResults = await Promise.all(
      devices.map((dev) => bindFleetTransport(dev, execFile, sleep, notices))
        .map(async (dev) => ({ dev, probe: await probeDeviceAsync(dev, selfId) })),
    );
    timingsMs.probe = Date.now() - tProbe;

    for (const { dev, probe: p } of probeResults) {
      if (p.online) {
        onlineDevs.push(dev);
        nextDevicesStatus[dev.id] = {
          online: true,
          lastSeenAtMs: nowMs,
          lastSyncedAtMs: prevDevicesStatus[dev.id]?.lastSyncedAtMs || nowMs,
          latencyMs: p.latencyMs,
        };
      } else {
        offlineDevs.push(dev.id);
        if (dev.os === 'win32' && p.error) alerts.push(p.error);
        const lastSeen = prevDevicesStatus[dev.id]?.lastSeenAtMs || nowMs;
        nextDevicesStatus[dev.id] = {
          online: false,
          lastSeenAtMs: lastSeen,
          lastSyncedAtMs: prevDevicesStatus[dev.id]?.lastSyncedAtMs || null,
          lastError: p.error,
        };
        if (nowMs - lastSeen > OFFLINE_ALERT_MS) {
          alerts.push(`设备 ${dev.id} 已连续超过 72 小时离线未同步`);
        }
      }
    }

    // 2. Git Repositories Parallel Sync across Macs, followed by Windows bundle sync
    const tGit = Date.now();
    const gitSummary = {};
    const orderedMacs = [
      ...onlineDevs.filter((d) => d.id === selfId && d.os === 'darwin'),
      ...onlineDevs.filter((d) => d.id !== selfId && d.os === 'darwin'),
    ];
    const macGitB64 = Buffer.from(MAC_GIT_SCAN_SCRIPT, 'utf8').toString('base64');
    await Promise.all(
      orderedMacs.map(async (mac) => {
        try {
          if (mac.id === selfId) {
            const scriptFile = join(scratchDir, 'mac-git.cjs');
            writeFileSync(scriptFile, MAC_GIT_SCAN_SCRIPT);
            const r = await runLocalAsync(process.execPath, [scriptFile], {
              timeout: MAC_GIT_SCAN_TIMEOUT_MS,
              env: { FLEET_GIT_APPLY: dryRun ? '0' : '1' },
            });
            gitSummary[mac.id] = r.ok ? JSON.parse(r.stdout) : { error: describeScanFailure(r) };
          } else {
            const r = await mac.ssh(
              `export FLEET_GIT_APPLY=${dryRun ? '0' : '1'}; echo '${macGitB64}' | base64 -d | node`,
              { timeout: MAC_GIT_SCAN_TIMEOUT_MS },
            );
            gitSummary[mac.id] = r.ok ? JSON.parse(r.stdout) : { error: describeScanFailure(r) };
          }
        } catch (err) {
          gitSummary[mac.id] = { error: String(err.message || err).slice(0, 200) };
        }
      }),
    );

    const winDev = onlineDevs.find((d) => d.os === 'win32');
    const selfDev = devices.find((d) => d.id === selfId);
    if (winDev && selfDev) {
      const winResults = {};
      for (const repo of WINDOWS_BUNDLE_REPOS) {
        winResults[repo.key] = await syncWindowsRepoViaBundleAsync(
          winDev,
          join(selfDev.aiAgentDir, repo.relPath),
          `${winDev.bashAiAgentDir}/${repo.relPath}`,
          repo,
          scratchDir,
          dryRun,
        );
      }
      gitSummary[winDev.id] = winResults;
    }
    // 整台机器的 Git 扫描失败（超时/退出码异常）原先只写进报告的 error 字段，
    // status 仍是 OK，主人看不到。这里升级成 alert，按设备报一次，不按单个仓报。
    alerts.push(...collectGitScanAlerts(gitSummary));
    timingsMs.git = Date.now() - tGit;

    // 2a. Read-only Iris presence and version check across all online personal devices (runs in dry-run too).
    const tIris = Date.now();
    const irisVersions = await runFleetIrisVersionCheckAsync(onlineDevs, selfId, alerts);
    timingsMs.irisVersions = Date.now() - tIris;

    // 2b. Local values: merge the master into every personal device's copy before skills read them.
    const tLocalValues = Date.now();
    const localValues = await distributeLocalValuesAsync({
      onlineDevs,
      selfId,
      masterPath: localValuesPath,
      scratchDir,
      dryRun,
    });
    alerts.push(...localValues.alerts);
    notices.push(...localValues.notices);
    timingsMs.localValues = Date.now() - tLocalValues;

    // 3. Harness Live Wiring in parallel across all reachable devices
    const tHarness = Date.now();
    const harnessSummary = {};
    await Promise.all(
      onlineDevs.map(async (dev) => {
        try {
          harnessSummary[dev.id] = await runHarnessApplyOnDeviceAsync(dev, selfId, dryRun, skillsSource);
          if (harnessSummary[dev.id]?.error) {
            alerts.push(`${dev.id} 装配隐藏目录配置报错：${harnessSummary[dev.id].error}`);
          }
          alerts.push(...modelGroupsAlerts(dev.id, harnessSummary[dev.id]?.modelGroups));
          if (harnessSummary[dev.id]?.antigravitySettingsError) {
            alerts.push(`${dev.id} Antigravity 配置读取失败（已保留原文件）：${harnessSummary[dev.id].antigravitySettingsError}`);
          }
          if (harnessSummary[dev.id]?.codexConfigError) {
            alerts.push(`${dev.id} Codex config.toml 校验失败（已保留原文件）：${harnessSummary[dev.id].codexConfigError}`);
          }
          alerts.push(...skillsAlerts(dev.id, harnessSummary[dev.id]?.skills));
        } catch (err) {
          const msg = String(err.message || err).slice(0, 200);
          harnessSummary[dev.id] = { error: msg };
          alerts.push(`${dev.id} 装配隐藏目录配置失败：${msg}`);
        }
      }),
    );
    timingsMs.harness = Date.now() - tHarness;

    // 3a. Read-only workspace allowlist and project compliance checks. These checks are advisory
    // and never stop the original sync phases when a device reports a violation or fails to run them.
    /** @type {FleetReport['healthChecks']} */
    let healthChecks = {};
    if (!dryRun) {
      const tHealth = Date.now();
      healthChecks = await runFleetHealthChecksAsync(onlineDevs, selfId, alerts);
      timingsMs.healthChecks = Date.now() - tHealth;
    }

    // 3b. Remote model gateways: rule repos + harness for the gateway service user (never workspace/Obsidian scopes)
    const tGateways = Date.now();
    let gatewaySummary = {};
    if (!skipGateways && selfDev) {
      const gw = await syncAllGatewaysAsync(selfDev, scratchDir, { dryRun, nowMs, skillsSource });
      gatewaySummary = gw.summary;
      alerts.push(...gw.alerts);
    }
    timingsMs.gateways = Date.now() - tGateways;

    // 3c. Smart-route-only devices (SG-Cindy)
    let modelGroupsOnlySummary = {};
    if (!skipGateways) {
      const mg = await syncAllModelGroupsOnlyAsync({ dryRun, nowMs });
      modelGroupsOnlySummary = mg.summary;
      alerts.push(...mg.alerts);
      notices.push(...mg.notices);
    }

    // 3d. Post-assembly selfcheck on the 5 personal devices (gateways never run it). A dry run assembles nothing,
    //     so it has nothing new to check; the read-only `selfcheck` CLI entry covers that case.
    let selfcheckSummary = null;
    if (selfcheck && !dryRun) {
      const tSelfcheck = Date.now();
      const offlineEntries = probeResults.filter(({ probe }) => !probe.online).map(({ dev, probe }) => ({ id: dev.id, error: probe.error }));
      const sc = await runFleetSelfcheckAsync(onlineDevs, offlineEntries, selfId, execFile);
      selfcheckSummary = sc.selfcheck;
      alerts.push(...sc.alerts);
      timingsMs.selfcheck = Date.now() - tSelfcheck;
    }

    // Helper to execute parallel 3-phase file sync for a scope ('workspace' or 'obsidian')
    const executeScopeSyncAsync = async (
      scopeName,
      targetDevs,
      getRootDir,
      subdirs,
      maxBytes = MAX_SYNC_FILE_BYTES,
    ) => {
      const baselinesDir = join(stateDir, 'baselines', scopeName);
      const tombstonesPath = join(stateDir, `tombstones-${scopeName}.json`);
      const baselines = {};
      const manifests = {};
      const activeIds = [];

      // Collect manifests in parallel across all target devices
      await Promise.all(
        targetDevs.map(async (dev) => {
          const rootDir = getRootDir(dev);
          if (!rootDir) return;
          try {
            manifests[dev.id] = await collectManifestOnDeviceAsync(
              dev,
              selfId,
              scopeName,
              rootDir,
              subdirs,
              scratchDir,
              maxBytes,
            );
            baselines[dev.id] = readJsonOr(join(baselinesDir, `${dev.id}.json`), {});
            activeIds.push(dev.id);
          } catch (err) {
            alerts.push(`${dev.id} 扫描 ${scopeName} 失败：${String(err.message || err).slice(0, 160)}`);
          }
        }),
      );

      const rec = reconcileScope({
        devices,
        onlineIds: activeIds,
        preferSourceId: selfId,
        manifests,
        baselines,
        tombstones: readJsonOr(tombstonesPath, {}),
        nowMs,
        allowMassDelete,
      });

      alerts.push(...rec.alerts);
      let distributedCount = 0;
      let deletedCount = 0;

      // Archive conflicts & Stage files needed for distribution
      const neededBySource = new Map();
      for (const devId of activeIds) {
        for (const item of rec.actions[devId].toReceive) {
          if (!neededBySource.has(item.fromDevice)) neededBySource.set(item.fromDevice, new Set());
          neededBySource.get(item.fromDevice).add(item.relPath);
        }
      }

      const stageCanonical = join(scratchDir, `stage-${scopeName}`);
      const conflictArchiveDir = join(stateDir, '..', 'logs', `conflicts-${dateStr}`, scopeName);
      const stagingErrors = [];
      const fetchForScope = async (dev, label, relPaths, destination) => {
        try {
          await fetchFilesFromDeviceAsync(dev, selfId, label, getRootDir(dev), relPaths, destination, scratchDir);
        } catch (error) {
          stagingErrors.push(`${dev.id} 暂存 ${scopeName} 失败：${error.message}`);
        }
      };

      if (!dryRun) {
        // Pull losing conflict copies first before overwriting
        for (const c of rec.conflicts) {
          for (const loser of c.losers) {
            const loserDev = targetDevs.find((d) => d.id === loser.device);
            if (!loserDev) continue;
            const loserStage = join(scratchDir, `conflict-${scopeName}-${loser.device}`);
            await fetchForScope(loserDev, `${scopeName}-conflict`, [c.relPath], loserStage);
            const srcCopy = join(loserStage, c.relPath);
            if (existsSync(srcCopy)) {
              const archiveTarget = join(conflictArchiveDir, loser.device, c.relPath);
              mkdirSync(dirname(archiveTarget), { recursive: true });
              copyFileSync(srcCopy, archiveTarget);
            }
          }
        }

        // Pull winning delta files into stageCanonical in parallel per source device
        await Promise.all(
          [...neededBySource.entries()].map(async ([sourceDevId, relSet]) => {
            const srcDev = targetDevs.find((d) => d.id === sourceDevId);
            if (!srcDev) return;
            const winnerRels = [...relSet].filter((r) => rec.canonical[r]?.sourceDevice === sourceDevId);
            if (winnerRels.length > 0) {
              await fetchForScope(srcDev, scopeName, winnerRels, stageCanonical);
            }
          }),
        );
        if (stagingErrors.length) {
          alerts.push(...stagingErrors);
          return { canonicalFiles: Object.keys(rec.canonical).length, distributedCount: 0, deletedCount: 0, conflicts: rec.conflicts };
        }

        // Distribute delta to each active device in parallel & update baselines (per-device error isolation)
        await Promise.all(
          targetDevs.map(async (dev) => {
            if (!activeIds.includes(dev.id)) return;
            const toRecv = rec.actions[dev.id].toReceive.map((x) => x.relPath);
            const toDel = rec.actions[dev.id].toDelete;
            try {
              const applied = await pushDeltaToDeviceAsync(
                dev,
                selfId,
                scopeName,
                getRootDir(dev),
                stageCanonical,
                toRecv,
                toDel,
                scratchDir,
              );
              distributedCount += applied.received.length;
              deletedCount += applied.deleted.length;
              for (const relPath of new Set(applied.skipped)) {
                const warning = `${dev.id} 分发 ${scopeName} 跳过软链接：${JSON.stringify(relPath)}`;
                console.warn(warning);
                alerts.push(warning);
              }

              // Compute updated baseline for this device only after successful push
              const nextBase = { ...manifests[dev.id] };
              for (const r of applied.received) {
                if (rec.canonical[r]) {
                  nextBase[r] = {
                    sha256: rec.canonical[r].sha256,
                    mtimeMs: rec.canonical[r].mtimeMs,
                    size: rec.canonical[r].size,
                  };
                }
              }
              for (const r of applied.deleted) delete nextBase[r];
              writeJsonAtomic(join(baselinesDir, `${dev.id}.json`), nextBase);
            } catch (err) {
              alerts.push(`${dev.id} 分发 ${scopeName} 增量失败：${String(err.message || err).slice(0, 160)}`);
            }
          }),
        );

        writeJsonAtomic(tombstonesPath, rec.nextTombstones);
      }

      return {
        canonicalFiles: Object.keys(rec.canonical).length,
        conflicts: rec.conflicts,
        bootstrapDivergencesCount: rec.bootstrapDivergences.length,
        distributedCount: dryRun ? activeIds.reduce((acc, id) => acc + rec.actions[id].toReceive.length, 0) : distributedCount,
        deletedCount: dryRun ? activeIds.reduce((acc, id) => acc + rec.actions[id].toDelete.length, 0) : deletedCount,
      };
    };

    // 4 & 5. Sync Workspace Non-Git Docs (5 devices) + Obsidian Vault (4 Macs) concurrently
    const tScopes = Date.now();
    /** @type {[Awaited<ReturnType<typeof executeScopeSyncAsync>>, {skipped?: boolean, conflicts: object[], canonicalFiles?: number, distributedCount?: number, deletedCount?: number}]} */
    const [workspaceSync, obsidianSync] = await Promise.all([
      executeScopeSyncAsync(
        'workspace',
        onlineDevs,
        (d) => d.aiAgentDir,
        WORKSPACE_DOC_SUBDIRS,
        MAX_WORKSPACE_FILE_BYTES,
      ),
      skipObsidian
        ? Promise.resolve({ skipped: true, conflicts: [] })
        : executeScopeSyncAsync(
            'obsidian',
            onlineDevs.filter((d) => Boolean(d.obsidianDir)),
            (d) => d.obsidianDir,
            [],
          ),
    ]);
    timingsMs.scopes = Date.now() - tScopes;

    if (!dryRun) {
      for (const dev of onlineDevs) {
        if (nextDevicesStatus[dev.id]) nextDevicesStatus[dev.id].lastSyncedAtMs = nowMs;
      }
      writeJsonAtomic(devicesStatusPath, nextDevicesStatus);
    }

    const allConflicts = [
      ...workspaceSync.conflicts.map((c) => ({ scope: 'workspace', ...c })),
      ...(obsidianSync.conflicts || []).map((c) => ({ scope: 'obsidian', ...c })),
    ];

    const status = allConflicts.length > 0 || alerts.length > 0 ? 'ATTENTION' : 'OK';
    const report = {
      status,
      timestamp: new Date(nowMs).toISOString(),
      durationMs: Date.now() - tStart,
      timingsMs,
      selfDevice: selfId,
      dryRun,
      onlineDevices: onlineDevs.map((d) => d.id),
      offlineDevices: offlineDevs,
      conflicts_count: allConflicts.length,
      conflicts: allConflicts,
      alerts,
      notices,
      git: gitSummary,
      ...(irisVersions ? { irisVersions } : {}),
      localValues: localValues.summary,
      harness: Object.fromEntries(Object.entries(harnessSummary).map(([k, v]) => [k, harnessReportEntry(v)])),
      healthChecks,
      gateways: gatewaySummary,
      modelGroupsOnly: modelGroupsOnlySummary,
      ...(selfcheckSummary ? { selfcheck: selfcheckSummary } : {}),
      workspaceDocs: {
        canonicalFiles: workspaceSync.canonicalFiles,
        distributedCount: workspaceSync.distributedCount,
        deletedCount: workspaceSync.deletedCount,
      },
      obsidian: obsidianSync.skipped
        ? { skipped: true }
        : {
            canonicalFiles: obsidianSync.canonicalFiles,
            distributedCount: obsidianSync.distributedCount,
            deletedCount: obsidianSync.deletedCount,
          },
    };

    if (!dryRun) {
      writeJsonAtomic(join(stateDir, 'last_sync_report.json'), report);
    }
    return report;
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
    lock.release();
  }
}

/** Gateway-only pass (CLI `gateway`); takes the same lock as the full sync so the two never overlap. */
export async function runGatewaySync({
  stateDir = join(DEFAULT_REPO_ROOT, '_tmp', 'fleet-state'),
  dryRun = false,
  skillsSource = null,
} = {}) {
  const nowMs = Date.now();
  const lock = acquireSingleInstanceLock(join(stateDir, 'sync.lock'), nowMs);
  if (!lock.acquired) {
    return { ...describeLockContention(lock), gateways: {} };
  }
  const scratchDir = join(tmpdir(), `fleet-gateway-${process.pid}-${nowMs}`);
  mkdirSync(scratchDir, { recursive: true });
  try {
    const selfId = detectSelfDeviceId();
    const selfDev = FLEET_DEVICES.find((d) => d.id === selfId);
    if (!selfDev) return { status: 'ATTENTION', gateways: {}, alerts: [`无法识别本机设备：${selfId}`] };
    const { summary, alerts } = await syncAllGatewaysAsync(selfDev, scratchDir, { dryRun, nowMs, skillsSource });
    const mg = await syncAllModelGroupsOnlyAsync({ dryRun, nowMs });
    alerts.push(...mg.alerts);
    const mgNotices = mg.notices || [];
    return {
      status: alerts.length > 0 ? 'ATTENTION' : 'OK',
      timestamp: new Date(nowMs).toISOString(),
      selfDevice: selfId,
      dryRun,
      gateways: summary,
      modelGroupsOnly: mg.summary,
      alerts,
      notices: [...(lock.reclaimed ? [`回收了旧锁（${lock.reclaimed}）`] : []), ...mgNotices],
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
    lock.release();
  }
}

export function parseCliArgs(argv) {
  let mode = 'sync';
  let stateDir = process.env.FLEET_STATE_DIR || join(DEFAULT_REPO_ROOT, '_tmp', 'fleet-state');
  let dryRun = false;
  let allowMassDelete = false;
  let skipObsidian = false;
  let skipGateways = false;
  let briefing = false;
  let json = false;
  let skillsSource = null;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === 'sync' || a === 'status' || a === 'check' || a === 'gateway' || a === 'selfcheck') mode = a;
    else if (a === '--help' || a === '-h') mode = 'help';
    else if (a === '--json') json = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--allow-mass-delete') allowMassDelete = true;
    else if (a === '--skip-obsidian') skipObsidian = true;
    else if (a === '--skip-gateways') skipGateways = true;
    else if (a === '--briefing') briefing = true;
    else if (a === '--state-dir' && argv[i + 1]) {
      stateDir = resolve(argv[i + 1]);
      i += 1;
    } else if (a === '--skills-source' && argv[i + 1]) {
      if (!SKILLS_SOURCES.includes(argv[i + 1])) throw new Error(`--skills-source must be one of ${SKILLS_SOURCES.join(', ')}`);
      skillsSource = argv[i + 1];
      i += 1;
    }
  }
  return { mode, stateDir, dryRun, allowMassDelete, skipObsidian, skipGateways, briefing, json, skillsSource };
}

export const CLI_HELP = `Usage: node sync/sync-fleet.mjs [mode] [options]

Modes:
  sync (default)   Full 5-device sync, harness assembly, post-sync selfcheck; writes last_sync_report.json
  check            Same as sync, for the Cindy pre-run hook (prints CINDY_PRECHECK_OK)
  gateway          Rule repos + harness for the Linux model gateways only
  status           Print the last report and device status
  selfcheck        Read-only: run claude doctor / codex doctor on the 5 devices; no assembly, no report file

Options:
  --json               Machine-readable output (selfcheck always prints JSON)
  --dry-run            Plan the sync without writing (skips the post-sync selfcheck)
  --briefing           With check: print a short summary to stderr
  --skip-obsidian      Skip the Obsidian vault scope
  --skip-gateways      Skip gateways and SG-Cindy routes
  --allow-mass-delete  Lift the mass-delete safety gate
  --state-dir <dir>    State directory (default _tmp/fleet-state or $FLEET_STATE_DIR)
  --skills-source <s>  repo (default): skills from this repo + review-pr from Review-PR;
                       legacy: roll every device back to the old Project Skills checkout
  --help, -h           Print this message and exit 0`;

if (isMain(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.mode === 'help') {
    console.log(CLI_HELP);
    process.exit(0);
  }
  if (opts.mode === 'selfcheck') {
    const report = await runSelfcheckOnly();
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.status === 'OK' ? 0 : 1);
  }
  if (opts.mode === 'gateway') {
    const report = await runGatewaySync(opts);
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.status === 'OK' ? 0 : 1);
  }
  if (opts.mode === 'status') {
    const report = readJsonOr(join(opts.stateDir, 'last_sync_report.json'), { status: 'NEVER_RUN' });
    const devices = readJsonOr(join(opts.stateDir, 'devices_status.json'), {});
    console.log(JSON.stringify({ report, devices }, null, 2));
    process.exit(0);
  }
  if (opts.mode === 'check') {
    const report = await runFleetSync(opts);
    if (report.status === 'SKIPPED_LOCKED') {
      console.log('CINDY_PRECHECK_OK');
      process.exit(2);
    }
    if (opts.briefing) {
      console.error(formatBriefingSummary(report));
      console.log('CINDY_PRECHECK_OK');
      process.exit(0);
    }
    if (report.status === 'OK') {
      console.log('CINDY_PRECHECK_OK');
      process.exit(2);
    }
    console.error(
      `需要同步管家处理：status=${report.status}，冲突=${report.conflicts_count}，告警=${(report.alerts || []).join('；')}`,
    );
    console.log('CINDY_PRECHECK_OK');
    process.exit(0);
  }
  const report = await runFleetSync(opts);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.status === 'OK' || report.status === 'ATTENTION' ? 0 : 1);
}
