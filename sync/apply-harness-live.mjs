#!/usr/bin/env node
// @ts-check
/**
 * apply-harness-live.mjs — Cross-platform (macOS + Windows) idempotent harness installer.
 *
 * Applies the canonical Golden Standard from `Project ClaudeHome` into:
 *   1) <AI_AGENT_ROOT> skeleton & global-rules
 *   2) ~/.claude (symlinks, rules, rules-lib, hooks, scripts, agents, commands, templates, non-destructive settings.json merge)
 *   3) ~/.codex (AGENTS.md symlink, codex-skills sync, non-destructive config.toml shared preferences merge)
 *   4) ~/.pi/agent (AGENTS.md symlink, non-destructive settings.json merge)
 *   5) ~/.gemini/config (config.json plugins merge, OS-adapted skills.json)
 *   6) Skills: <AI-Agent>/Claude/capabilities/source/skills/installed holds one link per skill (this repo's
 *      skills/, review-pr from the Review-PR clone, skills the machine installed itself); claude-active ->
 *      installed, ~/.claude/skills -> claude-active, ~/.agents/skills/* per-skill links (zero broken links).
 *      `--skills-source legacy` (or AI_WORKSPACE_SKILLS_SOURCE=legacy) points claude-active back at the old
 *      Project Skills checkout.
 *   7) Cindy smart routes `praise-*` in this device's model-groups.json (apply-model-groups.mjs)
 *   8) Shell rm-guard (~/.claude/shell/rm-guard.sh + managed source block in ~/.zshenv or Git Bash startup files)
 *   9) Shell gh-body-guard (~/.claude/shell/gh-body-guard.sh + its own managed source block, same startup files)
 *  10) Shell git-guard (~/.claude/shell/git-guard.sh + its own managed source block, same startup files)
 *
 * `--skip-claude-md` (remote model gateways): do not install ~/.claude/CLAUDE.md, and remove a managed one.
 * Cindy copies the requesting device's ~/.claude/CLAUDE.md into every remote task directory, so a gateway copy
 * would make each remote session load the same rules twice.
 *
 * Strictly NEVER reads, prints, deletes, or overwrites credentials, tokens, env vars, auth.json, or session logs.
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { applyModelGroups } from './apply-model-groups.mjs';
import { parseTomlStrict } from './toml-validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '..');

export const CAPABILITIES_SOURCE = 'Claude/capabilities/source';
export const TASK_WORKFLOW_LINKS = {
  'templates/pr-body.md': 'templates/task/pr-body.md',
  'templates/task-issue-parent.md': 'templates/task/task-issue-parent.md',
  'templates/task-issue-child.md': 'templates/task/task-issue-child.md',
  'templates/examples': 'templates/task/examples',
  'scripts/check-pr-issue.sh': 'scripts/gates/check-pr-issue.sh',
  'scripts/check-pr-body.sh': 'scripts/gates/check-pr-body.sh',
  'scripts/make-pr-body.sh': 'scripts/gates/make-pr-body.sh',
  'scripts/pr-body.py': 'scripts/gates/pr-body.py',
  'scripts/wait-ci.mjs': 'scripts/gates/wait-ci.mjs',
};

function toPosixPath(p) {
  return p.replace(/\\/g, '/');
}

/** @param {{platform?: NodeJS.Platform, homeDir?: string, aiAgentDir?: string, repoRoot?: string}} [options] */
export function detectPaths({
  platform = process.platform,
  homeDir = homedir(),
  aiAgentDir,
  repoRoot = DEFAULT_REPO_ROOT,
} = {}) {
  const resolvedAiAgent =
    aiAgentDir ||
    (platform === 'win32' && existsSync('D:/Users/praise/AI-Agent')
      ? 'D:/Users/praise/AI-Agent'
      : join(homeDir, 'AI-Agent'));
  return {
    platform,
    homeDir,
    aiAgentDir: resolvedAiAgent,
    repoRoot,
    claudeDir: join(homeDir, '.claude'),
    codexDir: join(homeDir, '.codex'),
    piAgentDir: join(homeDir, '.pi', 'agent'),
    geminiConfigDir: join(homeDir, '.gemini', 'config'),
    agentsSkillsDir: join(homeDir, '.agents', 'skills'),
  };
}

function sha256Buf(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function writeAtomic(targetPath, content, dryRun = false, { mode = null } = {}) {
  let existingMode = null;
  const existingStat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existingStat && existingStat.isFile() && !existingStat.isSymbolicLink()) {
    existingMode = existingStat.mode & 0o777;
    try {
      const cur = readFileSync(targetPath);
      const nextBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      if (cur.equals(nextBuf)) {
        if (process.platform !== 'win32' && mode != null && existingMode !== mode) {
          if (!dryRun) chmodSync(targetPath, mode);
          return true;
        }
        return false;
      }
    } catch {
      // fall through
    }
  }
  if (dryRun) return true;
  mkdirSync(dirname(targetPath), { recursive: true });
  const finalMode = mode ?? existingMode;
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  let movedDirBackup = null;
  try {
    if (process.platform !== 'win32' && finalMode != null) {
      // Create temp file with 0600 first so sensitive settings are never briefly world-readable.
      writeFileSync(tmp, content, { mode: 0o600 });
      chmodSync(tmp, finalMode);
    } else {
      writeFileSync(tmp, content);
    }
    if (existingStat && existingStat.isDirectory() && !existingStat.isSymbolicLink()) {
      // Preserve an existing directory losslessly via backup rename instead of recursive deletion.
      movedDirBackup = nextNonCollidingBackupPath(targetPath, 'bak-dir');
      renameSync(targetPath, movedDirBackup);
    } else if (process.platform === 'win32' && existingStat && existingStat.isSymbolicLink()) {
      // On Windows, renameSync onto a symlink can fail; remove only after tmp is fully written.
      rmSync(targetPath, { force: true });
    }
    renameSync(tmp, targetPath);
    return true;
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    if (movedDirBackup && !lstatSync(targetPath, { throwIfNoEntry: false })) {
      try { renameSync(movedDirBackup, targetPath); } catch { /* best-effort restore */ }
    }
    throw err;
  }
}

function nextNonCollidingBackupPath(basePath, tag = 'bak-pre-symlink') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${basePath}.${tag}-${stamp}`;
  let idx = 1;
  while (lstatSync(candidate, { throwIfNoEntry: false })) {
    candidate = `${basePath}.${tag}-${stamp}-${idx++}`;
  }
  return candidate;
}

function installTaskWorkflowLink(targetPath, linkPath, { platform, dryRun }) {
  const target = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!target) return { action: 'skipped-missing-target', linkPath, targetPath };
  const current = lstatSync(linkPath, { throwIfNoEntry: false });
  if (current?.isSymbolicLink() &&
      resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath)) {
    return { action: 'unchanged', linkPath, targetPath };
  }
  if (dryRun) return { action: 'would-link', linkPath, targetPath };

  mkdirSync(dirname(linkPath), { recursive: true });
  const backupPath = current ? nextNonCollidingBackupPath(linkPath) : null;
  if (backupPath) renameSync(linkPath, backupPath);
  try {
    const type = platform === 'win32' ? (target.isDirectory() ? 'junction' : 'file') : undefined;
    symlinkSync(targetPath, linkPath, type);
  } catch (error) {
    if (backupPath && !lstatSync(linkPath, { throwIfNoEntry: false })) {
      renameSync(backupPath, linkPath);
    }
    throw error;
  }
  return { action: 'linked', linkPath, targetPath, ...(backupPath && { backupPath }) };
}

function ensureSymlinkOrCopy(
  targetPath,
  linkPath,
  { platform = process.platform, isDir = false, dryRun = false, backupRealDir = false } = {},
) {
  if (!existsSync(targetPath)) return { action: 'skipped-missing-target', linkPath, targetPath };
  try {
    const st = lstatSync(linkPath);
    if (st.isSymbolicLink()) {
      const curTarget = readlinkSync(linkPath);
      if (resolve(dirname(linkPath), curTarget) === resolve(targetPath)) {
        return { action: 'unchanged', linkPath, targetPath };
      }
    }
  } catch {
    // does not exist
  }
  if (dryRun) return { action: 'would-link', linkPath, targetPath };
  mkdirSync(dirname(linkPath), { recursive: true });
  let backupPath = null;
  try {
    const st = lstatSync(linkPath);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      if (backupRealDir) {
        backupPath = nextNonCollidingBackupPath(linkPath);
        renameSync(linkPath, backupPath);
      } else {
        rmSync(linkPath, { recursive: true, force: true });
      }
    } else {
      unlinkSync(linkPath);
    }
  } catch {
    // absent
  }
  try {
    const type = platform === 'win32' ? (isDir ? 'junction' : 'file') : undefined;
    symlinkSync(targetPath, linkPath, type);
    return backupPath
      ? { action: 'linked', linkPath, targetPath, backupPath }
      : { action: 'linked', linkPath, targetPath };
  } catch {
    if (!isDir) {
      copyFileSync(targetPath, linkPath);
      return { action: 'copied-fallback', linkPath, targetPath };
    }
    throw new Error(`Failed to create directory link ${linkPath} -> ${targetPath}`);
  }
}

/**
 * Undo what ensureSymlinkOrCopy installed for a single file: remove `linkPath` only when it is a symlink to
 * `targetPath` or a plain file with the same bytes (the copied-fallback). Anything else is left in place.
 */
export function removeManagedFileLink(targetPath, linkPath, { dryRun = false } = {}) {
  const st = lstatSync(linkPath, { throwIfNoEntry: false });
  if (!st) return { action: 'absent', linkPath, targetPath };
  let managed = false;
  if (st.isSymbolicLink()) {
    managed = resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath);
    if (!managed) {
      try {
        managed = realpathSync(linkPath) === realpathSync(targetPath);
      } catch {
        managed = false;
      }
    }
  } else if (st.isFile() && existsSync(targetPath)) {
    managed = readFileSync(linkPath).equals(readFileSync(targetPath));
  }
  if (!managed) return { action: 'kept-unmanaged', linkPath, targetPath };
  if (dryRun) return { action: 'would-remove', linkPath, targetPath };
  unlinkSync(linkPath);
  return { action: 'removed', linkPath, targetPath };
}

// Files this repo used to install into ~/.claude but has since deleted. The shared dirs other than rules/
// rules-lib are not exact mirrors (they keep machine-local files), so retired files are removed by name.
export const RETIRED_CLAUDE_FILES = [
  'commands/model-route.md', // routing.json era, replaced by smart routes (PraiseZhu/ai-workspace#56)
  // 2026-12-11: no repo uses C++, Dart/Flutter, Kotlin or Gradle; these only crowded every session's command list
  'commands/cpp-build.md',
  'commands/cpp-review.md',
  'commands/cpp-test.md',
  'commands/flutter-build.md',
  'commands/flutter-review.md',
  'commands/flutter-test.md',
  'commands/gradle-build.md',
  'commands/kotlin-build.md',
  'commands/kotlin-review.md',
  'commands/kotlin-test.md',
  'scripts/hooks/pre-agent-model-route.js', // renamed to pre-agent-model-tier.js (#56)
  // PraiseZhu/ai-workspace#65
  'agents/keel-node.md',
  'scripts/hooks/jev-trigger.js',
  'scripts/hooks/jev-subagent-context.js',
  // 2026-12-09: praise-cloud retired as Linux PR test runner (pure Claude gateway)
  'scripts/fleet/runners/linux-pr-test.sh',
  // 2026-12-08: retired Syncthing ignore, old paradigm prompts & hooks, retired /review hooks, old GD templates & workday scripts
  '.stignore',
  'prompts/opus-paradigm.md',
  'prompts/glm-fable-paradigm.md',
  'prompts/gd-review-standard.md',
  'prompts/rev-review-standard.md',
  'hooks/hooks.json',
  'hooks/plan-mode-antifill-stop-hook.js',
  'scripts/hooks/glm-fable-paradigm.js',
  'scripts/hooks/opus-paradigm.js',
  'scripts/hooks/review-stop-clear.js',
  'scripts/hooks/review-intent-marker.js',
  'scripts/hooks/review-stop-guard.js',
  'scripts/hooks/review-stop-marker.js',
  'scripts/hooks/review-chain-session-init.js',
  'scripts/hooks/review-chain-touch-marker.js',
  'scripts/hooks/review-chain-verify-gate.js',
  'scripts/hooks/review-writer-required-gate.js',
  'templates/gd-child-execute-prompt-template.md',
  'templates/gd-child-plan-prompt-template.md',
  'templates/gd-code-diff-review-template.md',
  'templates/gd-combined-review-template.md',
  'templates/gd-dispatch-map-template.md',
  'templates/gd-execution-batch-template.md',
  'templates/gd-execution-closure-report-template.md',
  'templates/gd-execution-outcome-review-template.md',
  'templates/gd-execution-result-template.md',
  'templates/gd-execution-review-template.md',
  'templates/gd-master-plan-template.md',
  'templates/gd-plan-review-loop-report-template.md',
  'templates/gd-plan-review-template.md',
  'templates/gd-plan-review-v2-template.md',
  'templates/gd-step-plan-template.md',
  'templates/gd-task-packet-template.md',
  'scripts/eod-git-status.sh',
  'scripts/eod-scan-sessions.sh',
  'scripts/eod-set-off.sh',
  'scripts/eod-system-repo.sh',
  'scripts/eod-workspace-health.sh',
  'scripts/sod-check-harvest-pending.sh',
  'scripts/sod-drift-check.sh',
  'scripts/sod-github-status.sh',
  'scripts/sod-projects-git-health.sh',
  'scripts/sod-scan-sessions.sh',
  'scripts/sod-set-working.sh',
  'scripts/sod-todo-freshness.sh',
  'scripts/sod-workspace-health.sh',
  // 2026-12-21 (PraiseZhu/ai-workspace#415): retired unmounted hooks, dead installer/libs, and archived agents
  'scripts/hooks/akb-knowledge-gate.js',
  'scripts/hooks/archived/check-hook-enabled.js',
  'scripts/hooks/archived/post-edit-format.js',
  'scripts/hooks/archived/post-edit-typecheck.js',
  'scripts/hooks/archived/pre-bash-dev-server-block.js',
  'scripts/hooks/archived/pre-write-doc-warn.js',
  'scripts/hooks/auto-tmux-dev.js',
  'scripts/hooks/check-console-log.js',
  'scripts/hooks/cost-tracker.js',
  'scripts/hooks/design-quality-check.js',
  'scripts/hooks/desktop-notify.js',
  'scripts/hooks/doc-file-warning.js',
  'scripts/hooks/evaluate-session.js',
  'scripts/hooks/execution-result-gate.js',
  'scripts/hooks/execution-result-guard.js',
  'scripts/hooks/exit-plan-dedupe.js',
  'scripts/hooks/governance-capture.js',
  'scripts/hooks/harvest-pending-writer.js',
  'scripts/hooks/mcp-health-check.js',
  'scripts/hooks/post-bash-build-complete.js',
  'scripts/hooks/post-bash-command-log.js',
  'scripts/hooks/post-edit-accumulator.js',
  'scripts/hooks/post-edit-console-warn.js',
  'scripts/hooks/post-skill-track.js',
  'scripts/hooks/post-taskupdate-todo-sync.js',
  'scripts/hooks/pre-bash-commit-quality.js',
  'scripts/hooks/pre-bash-git-push-reminder.js',
  'scripts/hooks/pre-bash-tmux-reminder.js',
  'scripts/hooks/pre-compact.js',
  'scripts/hooks/pre-enter-plan-template.js',
  'scripts/hooks/quality-gate.js',
  'scripts/hooks/run-with-flags-shell.sh',
  'scripts/hooks/session-end-marker.js',
  'scripts/hooks/session-end.js',
  'scripts/hooks/session-start-bootstrap.js',
  'scripts/hooks/session-start.js',
  'scripts/hooks/skill-yaml-validate.js',
  'scripts/hooks/stop-format-typecheck.js',
  'scripts/hooks/stop-insights-translate.js',
  'scripts/hooks/stop-skill-outcome-backfill.js',
  'scripts/hooks/stop-todo-gate.js',
  'scripts/hooks/stop-todo-gate.sh',
  'scripts/hooks/stop-todo-sync.sh',
  'scripts/hooks/user-prompt-case-ledger.js',
  'scripts/hooks/user-prompt-plan-trigger.js',
  'scripts/hooks/user-prompt-workflow-priority.js',
  'scripts/lib/agent-compress.js',
  'scripts/lib/inspection.js',
  'scripts/lib/install-executor.js',
  'scripts/lib/install-lifecycle.js',
  'scripts/lib/install-manifests.js',
  'scripts/lib/install-state.js',
  'scripts/lib/install-targets/antigravity-project.js',
  'scripts/lib/install-targets/claude-home.js',
  'scripts/lib/install-targets/codebuddy-project.js',
  'scripts/lib/install-targets/cursor-project.js',
  'scripts/lib/install-targets/gemini-project.js',
  'scripts/lib/install-targets/helpers.js',
  'scripts/lib/install-targets/opencode-home.js',
  'scripts/lib/install-targets/registry.js',
  'scripts/lib/install/apply.js',
  'scripts/lib/install/config.js',
  'scripts/lib/install/request.js',
  'scripts/lib/install/runtime.js',
  'scripts/lib/mcp-config.js',
  'scripts/lib/observer-sessions.js',
  'scripts/lib/project-detect.js',
  'scripts/lib/resolve-ecc-root.js',
  'scripts/lib/resolve-formatter.js',
  'scripts/lib/shell-split.js',
  'scripts/lib/skill-evolution/dashboard.js',
  'scripts/lib/skill-evolution/index.js',
  'scripts/lib/skill-improvement/amendify.js',
  'scripts/lib/skill-improvement/evaluate.js',
  'scripts/lib/skill-improvement/health.js',
  'scripts/lib/skill-improvement/observations.js',
  'scripts/lib/state-store/skill-indexer.js',
  'scripts/lib/todo-keywords.js',
  'agents/archived/cpp-build-resolver.md',
  'agents/archived/cpp-reviewer.md',
  'agents/archived/csharp-reviewer.md',
  'agents/archived/dart-build-resolver.md',
  'agents/archived/flutter-reviewer.md',
  'agents/archived/gan-evaluator.md',
  'agents/archived/gan-generator.md',
  'agents/archived/gan-planner.md',
  'agents/archived/go-build-resolver.md',
  'agents/archived/go-reviewer.md',
  'agents/archived/healthcare-reviewer.md',
  'agents/archived/java-build-resolver.md',
  'agents/archived/java-reviewer.md',
  'agents/archived/kotlin-build-resolver.md',
  'agents/archived/kotlin-reviewer.md',
  'agents/archived/opensource-forker.md',
  'agents/archived/opensource-packager.md',
  'agents/archived/opensource-sanitizer.md',
  'agents/archived/pytorch-build-resolver.md',
  'agents/archived/rust-build-resolver.md',
  'agents/archived/rust-reviewer.md',
  'agents/archived/seo-specialist.md',
  // 2026-12-21 (PraiseZhu/ai-workspace#416): retired 68 unselected slash commands (keep 8 user-selected commands)
  'commands/_backups/legacy-shims/agent-sort.md',
  'commands/_backups/legacy-shims/claw.md',
  'commands/_backups/legacy-shims/context-budget.md',
  'commands/_backups/legacy-shims/devfleet.md',
  'commands/_backups/legacy-shims/docs.md',
  'commands/_backups/legacy-shims/e2e.md',
  'commands/_backups/legacy-shims/eval.md',
  'commands/_backups/legacy-shims/orchestrate.md',
  'commands/_backups/legacy-shims/prompt-optimize.md',
  'commands/_backups/legacy-shims/rules-distill.md',
  'commands/_backups/legacy-shims/tdd.md',
  'commands/_backups/legacy-shims/verify.md',
  'commands/aside.md',
  'commands/build-fix.md',
  'commands/checkpoint.md',
  'commands/code-review.md',
  'commands/evolve.md',
  'commands/feature-dev.md',
  'commands/gan-build.md',
  'commands/gan-design.md',
  'commands/go-build.md',
  'commands/go-review.md',
  'commands/go-test.md',
  'commands/harness-audit.md',
  'commands/hookify-configure.md',
  'commands/hookify-help.md',
  'commands/hookify-list.md',
  'commands/hookify.md',
  'commands/instinct-export.md',
  'commands/instinct-import.md',
  'commands/instinct-status.md',
  'commands/jira.md',
  'commands/learn-eval.md',
  'commands/learn.md',
  'commands/loop-start.md',
  'commands/loop-status.md',
  'commands/multi-backend.md',
  'commands/multi-execute.md',
  'commands/multi-frontend.md',
  'commands/multi-plan.md',
  'commands/multi-workflow.md',
  'commands/plan.md',
  'commands/pm2.md',
  'commands/projects.md',
  'commands/promote.md',
  'commands/prp-commit.md',
  'commands/prp-implement.md',
  'commands/prp-plan.md',
  'commands/prp-pr.md',
  'commands/prp-prd.md',
  'commands/prune.md',
  'commands/python-review.md',
  'commands/quality-gate.md',
  'commands/refactor-clean.md',
  'commands/resume-session.md',
  'commands/review-pr.md',
  'commands/rust-build.md',
  'commands/rust-review.md',
  'commands/rust-test.md',
  'commands/santa-loop.md',
  'commands/save-session.md',
  'commands/sessions.md',
  'commands/setup-pm.md',
  'commands/skill-create.md',
  'commands/skill-health.md',
  'commands/test-coverage.md',
  'commands/update-codemaps.md',
  'commands/update-docs.md',
];

// Subdirectories retired after removing all repo-owned files inside them (order children before parents).
// Only deleted when empty (or containing solely OS junk files), so machine-local files always survive.
export const RETIRED_CLAUDE_DIRS = [
  'scripts/hooks/archived',
  'scripts/lib/install',
  'scripts/lib/install-targets',
  'scripts/lib/skill-improvement',
  'agents/archived',
  'commands/_backups/legacy-shims',
  'commands/_backups',
];

export const RETIRED_CODEX_SKILLS = [
  'jev-codex',
  'cc-exa-search',
  'cc-search-first',
  // 2026-12-21 (PraiseZhu/ai-workspace#415): Chinese aliases merged into qa and plan-design-review
  '系统化QA',
  '设计方案评审',
];

const LEGACY_BASH_DRIFT_DENY = new Set([
  'Bash(find * -exec*)',
  'Bash(find * -execdir*)',
  'Bash(find * -ok*)',
  'Bash(find * -delete*)',
  'Bash(find * -fprintf*)',
  'Bash(find * -fls*)',
  'Bash(find * -fprint*)',
  'Bash(rtk find * -exec*)',
  'Bash(rtk find * -delete*)',
  'Bash(sort * -o*)',
  'Bash(sort * --output*)',
]);

// Broken single-slash Read/Edit/Write(/...) rules that Claude Code parses relative to ~/.claude/ instead of filesystem root
const BROKEN_SINGLE_SLASH_FILE_RULE_RE =
  /^(?:Read|Edit|Write)\((?:\/Users\/|\/home\/|\/root\/|[A-Za-z]:[\\/][Uu]sers[\\/]|\/\*\*\/|\/\.claude\/)/;

export function sanitizeLegacyDenyRules(denyList) {
  const cleaned = [];
  for (const raw of Array.isArray(denyList) ? denyList : []) {
    if (typeof raw !== 'string') continue;
    if (LEGACY_BASH_DRIFT_DENY.has(raw)) continue;
    if (BROKEN_SINGLE_SLASH_FILE_RULE_RE.test(raw)) continue;
    if (!cleaned.includes(raw)) cleaned.push(raw);
  }
  return cleaned;
}

export function sanitizeLegacyAllowRules(allowList) {
  const cleaned = [];
  for (const raw of Array.isArray(allowList) ? allowList : []) {
    if (typeof raw !== 'string') continue;
    if (BROKEN_SINGLE_SLASH_FILE_RULE_RE.test(raw)) continue;
    if (!cleaned.includes(raw)) cleaned.push(raw);
  }
  return cleaned;
}

export function renderAntigravitySettings(existingSettings, sharedSpec, {
  homeDir = '',
  claudeDir = '',
  aiAgentDir = '',
} = {}) {
  const homePosix = toPosixPath(homeDir);
  const claudePosix = toPosixPath(claudeDir);
  const aiAgentPosix = toPosixPath(aiAgentDir);
  const subVars = (str) =>
    String(str)
      .replaceAll('{{HOME}}', homePosix)
      .replaceAll('{{CLAUDE_DIR}}', claudePosix)
      .replaceAll('{{AI_AGENT_DIR}}', aiAgentPosix);
  const out = structuredClone(existingSettings && typeof existingSettings === 'object' ? existingSettings : {});
  out.permissions = out.permissions && typeof out.permissions === 'object' ? { ...out.permissions } : {};
  if (Array.isArray(out.permissions.allow)) {
    out.permissions.allow = sanitizeLegacyAllowRules(out.permissions.allow);
  }
  const existingDeny = sanitizeLegacyDenyRules(out.permissions.deny);
  for (const rawRule of sharedSpec?.permissionsDenyShared || []) {
    const rule = subVars(rawRule);
    if (!existingDeny.includes(rule)) existingDeny.push(rule);
  }
  out.permissions.deny = existingDeny;
  return out;
}

function isJunkName(name) {
  return (
    name === '.DS_Store' ||
    name.startsWith('._') ||
    name.includes('.sync-conflict-') ||
    name === '.stfolder' ||
    name.startsWith('.stignore')
  );
}

function syncDirFiles(srcDir, dstDir, { dryRun = false, mirrorDeleteExact = false } = {}) {
  let updated = 0;
  let removed = 0;
  if (!existsSync(srcDir)) return { updated, removed };
  if (!dryRun) mkdirSync(dstDir, { recursive: true });

  const srcEntries = readdirSync(srcDir, { withFileTypes: true }).filter((e) => !isJunkName(e.name));
  const srcNames = new Set(srcEntries.map((e) => e.name));

  for (const entry of srcEntries) {
    const sPath = join(srcDir, entry.name);
    const dPath = join(dstDir, entry.name);
    if (entry.isDirectory()) {
      const sub = syncDirFiles(sPath, dPath, { dryRun, mirrorDeleteExact });
      updated += sub.updated;
      removed += sub.removed;
    } else if (entry.isFile()) {
      const buf = readFileSync(sPath);
      if (writeAtomic(dPath, buf, dryRun)) updated += 1;
    }
  }

  if (existsSync(dstDir)) {
    for (const dEntry of readdirSync(dstDir, { withFileTypes: true })) {
      const dPath = join(dstDir, dEntry.name);
      if (isJunkName(dEntry.name)) {
        if (!dryRun) rmSync(dPath, { recursive: true, force: true });
        removed += 1;
      } else if (mirrorDeleteExact && !srcNames.has(dEntry.name) && !dEntry.name.startsWith('.')) {
        if (!dryRun) rmSync(dPath, { recursive: true, force: true });
        removed += 1;
      }
    }
  }
  return { updated, removed };
}

export function renderClaudeSettings(existingSettings, sharedSpec, {
  platform = process.platform,
  homeDir,
  claudeDir,
  aiAgentDir,
  hasTokenOptimizer = false,
}) {
  const homePosix = toPosixPath(homeDir);
  const claudePosix = toPosixPath(claudeDir);
  const aiAgentPosix = toPosixPath(aiAgentDir);

  const subVars = (str) =>
    String(str)
      .replaceAll('{{HOME}}', homePosix)
      .replaceAll('{{CLAUDE_DIR}}', claudePosix)
      .replaceAll('{{AI_AGENT_DIR}}', aiAgentPosix);

  const out = structuredClone(existingSettings && typeof existingSettings === 'object' ? existingSettings : {});
  if (!out.effortLevel && sharedSpec.effortLevel) {
    out.effortLevel = sharedSpec.effortLevel;
  }

  // Merge envDefaults only when missing or empty (never overwrite existing non-empty host env vars)
  const envDefaults =
    sharedSpec.envDefaults && typeof sharedSpec.envDefaults === 'object' && !Array.isArray(sharedSpec.envDefaults)
      ? sharedSpec.envDefaults
      : null;
  if (envDefaults && Object.keys(envDefaults).length > 0) {
    const nextEnv = out.env && typeof out.env === 'object' && !Array.isArray(out.env) ? { ...out.env } : {};
    for (const [key, rawVal] of Object.entries(envDefaults)) {
      const current = nextEnv[key];
      const missingOrEmpty =
        current === undefined ||
        current === null ||
        (typeof current === 'string' && current.trim() === '');
      if (missingOrEmpty) {
        nextEnv[key] = typeof rawVal === 'string' ? subVars(rawVal) : String(rawVal);
      }
    }
    out.env = nextEnv;
  }

  // Merge permissions.deny and clean broken single-slash & duplicate rules in allow/deny without touching valid allow rules
  out.permissions = out.permissions && typeof out.permissions === 'object' ? { ...out.permissions } : {};
  if (Array.isArray(out.permissions.allow)) {
    out.permissions.allow = sanitizeLegacyAllowRules(out.permissions.allow);
  }
  const existingDeny = sanitizeLegacyDenyRules(out.permissions.deny);
  for (const rawRule of sharedSpec.permissionsDenyShared || []) {
    const rule = subVars(rawRule);
    if (!existingDeny.includes(rule)) existingDeny.push(rule);
  }
  out.permissions.deny = existingDeny;

  const prevHooks = out.hooks && typeof out.hooks === 'object' ? out.hooks : {};
  const nextHooks = {};
  const localHooksFor = (eventName) => {
    const groups = Array.isArray(prevHooks[eventName]) ? prevHooks[eventName] : [];
    return groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks)) return [];
      const hooks = group.hooks.filter(
        (hook) => typeof hook?.command === 'string' && hook.command.includes('codeisland-hook.sh'),
      );
      return hooks.length ? [{ ...group, hooks }] : [];
    });
  };

  for (const [eventName, rawGroups] of Object.entries(sharedSpec.hooks || {})) {
    const renderedGroups = [];
    for (const group of rawGroups) {
      if (Array.isArray(group.platforms) && !group.platforms.includes(platform)) continue;
      if (group.requiresTokenOptimizer && !hasTokenOptimizer) continue;
      const item = {};
      if (Object.prototype.hasOwnProperty.call(group, 'matcher')) {
        item.matcher = group.matcher;
      }
      item.hooks = (group.hooks || []).map((h) => ({
        ...h,
        command: subVars(h.command),
      }));
      renderedGroups.push(item);
    }
    const combined = [...renderedGroups, ...localHooksFor(eventName)];
    if (combined.length > 0) nextHooks[eventName] = combined;
  }

  // Preserve events only present locally (e.g. Notification / PermissionRequest for CodeIsland)
  for (const eventName of Object.keys(prevHooks)) {
    if (nextHooks[eventName]) continue;
    const localOnly = localHooksFor(eventName);
    if (localOnly.length > 0) nextHooks[eventName] = localOnly;
  }

  out.hooks = nextHooks;
  return out;
}

const TOML_DQ3 = '"'.repeat(3);
const TOML_SQ3 = "'".repeat(3);

function scanTomlLineState(line, state) {
  let { quote, brackets } = state;
  let i = 0;
  while (i < line.length) {
    if (quote === TOML_DQ3) {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(TOML_DQ3, i)) {
        let q = 0;
        while (i + q < line.length && line[i + q] === '"') q += 1;
        i += q;
        quote = null;
        continue;
      }
      i += 1;
      continue;
    }
    if (quote === TOML_SQ3) {
      if (line.startsWith(TOML_SQ3, i)) {
        let q = 0;
        while (i + q < line.length && line[i + q] === "'") q += 1;
        i += q;
        quote = null;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith(TOML_DQ3, i)) {
      quote = TOML_DQ3;
      i += 3;
      continue;
    }
    if (line.startsWith(TOML_SQ3, i)) {
      quote = TOML_SQ3;
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < line.length) {
        if (line[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '[') brackets += 1;
    else if (ch === ']' && brackets > 0) brackets -= 1;
    i += 1;
  }
  return { quote, brackets };
}

function extractTomlKey(trimmedLine) {
  const m = /^((?:(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*\.\s*)*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))\s*=/.exec(trimmedLine);
  if (!m) return null;
  const raw = m[1].trim();
  if ((raw.startsWith('"') && raw.endsWith('"') && raw.indexOf('"', 1) === raw.length - 1) ||
      (raw.startsWith("'") && raw.endsWith("'") && raw.indexOf("'", 1) === raw.length - 1)) {
    return raw.slice(1, -1);
  }
  return raw;
}

function insertBeforeTrailingBlanks(items, item) {
  let idx = items.length;
  while (idx > 0 && items[idx - 1].key === null && items[idx - 1].lines.every((l) => !l.trim())) {
    idx -= 1;
  }
  items.splice(idx, 0, item);
}

function formatSafeJsonError(err) {
  if (err instanceof SyntaxError) {
    const loc = /line\s+\d+(?:\s+column\s+\d+)?|position\s+\d+/i.exec(String(err.message || ''));
    return loc ? `invalid-json (${loc[0].toLowerCase()})` : 'invalid-json';
  }
  if (err && typeof err === 'object' && err.code) return `read-error (${String(err.code)})`;
  if (String(err?.message || '').includes('top-level JSON is not an object')) return 'invalid-json (not-object)';
  return 'read-error';
}

function stripTomlComments(lines) {
  let state = { quote: null, brackets: 0 };
  const out = [];
  for (const line of lines) {
    let { quote, brackets } = state;
    let res = '';
    let i = 0;
    while (i < line.length) {
      if (quote === TOML_DQ3) {
        if (line[i] === '\\' && i + 1 < line.length) {
          res += line.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (line.startsWith(TOML_DQ3, i)) {
          let q = 0;
          while (i + q < line.length && line[i + q] === '"') q += 1;
          res += line.slice(i, i + q);
          i += q;
          quote = null;
          continue;
        }
        res += line[i++];
        continue;
      }
      if (quote === TOML_SQ3) {
        if (line.startsWith(TOML_SQ3, i)) {
          let q = 0;
          while (i + q < line.length && line[i + q] === "'") q += 1;
          res += line.slice(i, i + q);
          i += q;
          quote = null;
          continue;
        }
        res += line[i++];
        continue;
      }
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith(TOML_DQ3, i)) {
        quote = TOML_DQ3;
        res += TOML_DQ3;
        i += 3;
        continue;
      }
      if (line.startsWith(TOML_SQ3, i)) {
        quote = TOML_SQ3;
        res += TOML_SQ3;
        i += 3;
        continue;
      }
      if (ch === '"') {
        res += ch;
        i += 1;
        while (i < line.length) {
          if (line[i] === '\\' && i + 1 < line.length) {
            res += line.slice(i, i + 2);
            i += 2;
            continue;
          }
          res += line[i];
          if (line[i] === '"') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "'") {
        res += ch;
        i += 1;
        while (i < line.length) {
          res += line[i];
          if (line[i] === "'") {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '[') brackets += 1;
      else if (ch === ']' && brackets > 0) brackets -= 1;
      res += ch;
      i += 1;
    }
    state = { quote, brackets };
    out.push(res);
  }
  return out.join('\n');
}

export function validateTomlSyntax(tomlText) {
  // 1) If Python 3.11+ tomllib is available, run it as authoritative RFC TOML 1.0 check.
  // Hash a fresh per-call cryptographic nonce inside Python so neither arg-echoing nor stdin-echoing
  // wrappers (e.g. `cat` echoing a TOML value containing literal sentinels) can forge OK/ERR markers.
  const nonce = randomBytes(16).toString('hex');
  const okTag = `PYTOMLLIB_OK:${createHash('sha256').update(`${nonce}:ok`).digest('hex')}`;
  const errPrefix = `PYTOMLLIB_ERR:${createHash('sha256').update(`${nonce}:err`).digest('hex')}:`;
  const errRe = new RegExp(`^${errPrefix}(?:duplicate-toml-key|invalid-toml)(?: \\(line \\d+, column \\d+\\))?$`);
  const pyCheck = [
    'import hashlib, re, sys',
    'try:',
    '    import tomllib',
    'except ImportError:',
    '    sys.exit(42)',
    'nonce = sys.argv[1]',
    'try:',
    '    tomllib.loads(sys.stdin.read())',
    'except tomllib.TOMLDecodeError as e:',
    '    msg = str(e)',
    '    m = re.search(r"\\(at (line \\d+, column \\d+)\\)\\s*$", msg)',
    '    loc = m.group(1) if m else ""',
    '    kind = "duplicate-toml-key" if "cannot overwrite" in msg.lower() else "invalid-toml"',
    '    tag = hashlib.sha256((nonce + ":err").encode()).hexdigest()',
    '    sys.stderr.write(f"PYTOMLLIB_ERR:{tag}:{kind}" + (f" ({loc})" if loc else "") + "\\n")',
    '    sys.exit(1)',
    'tag = hashlib.sha256((nonce + ":ok").encode()).hexdigest()',
    'sys.stdout.write(f"PYTOMLLIB_OK:{tag}\\n")',
  ].join('\n');
  let ranTomllib = false;
  for (const bin of ['python3', 'python3.15', 'python3.14', 'python3.13', 'python3.12', 'python3.11', 'python']) {
    const r = spawnSync(bin, ['-c', pyCheck, nonce], { input: tomlText, encoding: 'utf8', timeout: 5000 });
    if (r.error) continue;
    if (r.status === 0 && String(r.stdout || '').split(/\r?\n/).some((l) => l.trim() === okTag)) {
      return { ok: true };
    }
    if (r.status === 1) {
      const errLine = String(r.stderr || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => errRe.test(l));
      if (errLine) {
        ranTomllib = true;
        return { ok: false, error: errLine.slice(errPrefix.length) };
      }
    }
    // Exit 42 (no tomllib), exit 9009 (Windows Store python3.exe stub), or non-Python wrapper: try next candidate.
  }

  // 2) Pure-JS TOML 1.0 parser fallback (works identically when Python/tomllib is absent or isolated).
  if (!ranTomllib) {
    try {
      parseTomlStrict(tomlText);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err.message || 'invalid-toml').slice(0, 120) };
    }
  }
  return { ok: true };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readOptionalStaleProxyHosts({ env = process.env, homeDir = homedir() } = {}) {
  const filePath = env?.AI_WORKSPACE_LOCAL_VALUES || join(homeDir, '.config', 'ai-workspace', 'local-values.json');
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const ih = parsed && typeof parsed === 'object' ? parsed.internal_hosts : null;
    if (!ih || typeof ih !== 'object') return [];
    const hosts = [];
    for (const candidate of [ih.llm_proxy_host, ...(Array.isArray(ih.stale_shell_env_hosts) ? ih.stale_shell_env_hosts : [])]) {
      if (typeof candidate === 'string' && candidate.trim() && !/^<[^<>]+>$/.test(candidate.trim())) {
        hosts.push(candidate.trim());
      }
    }
    return hosts;
  } catch {
    return [];
  }
}

export function mergeCodexConfigToml(existingToml, sharedSpec, { staleHosts = null, env = process.env, homeDir = homedir() } = {}) {
  const topLevel = sharedSpec.topLevel || {};
  const features = sharedSpec.features || {};
  const formatVal = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

  const extraHosts = Array.isArray(staleHosts) ? staleHosts : readOptionalStaleProxyHosts({ env, homeDir });
  const staleParts = ['claude-opus-4', 'claude-fable', ...extraHosts.filter(Boolean).map(escapeRegExp)];
  const STALE_SHELL_ENV_RE = new RegExp(`(?:${staleParts.join('|')})`, 'i');
  const STALE_MIVO_PR_INST_RE = /满足服务器审查机进场条件|再交\s*mini\s*盯梢/;

  const rawLines = existingToml ? existingToml.split(/\r?\n/) : [];

  // Parse into structured TOML blocks while respecting multiline strings and multiline arrays.
  const blocks = [{ headerType: 'top', sectionName: '', headerLine: null, items: [] }];
  let state = { quote: null, brackets: 0 };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const curBlock = blocks[blocks.length - 1];
    if (state.quote !== null || state.brackets > 0) {
      if (curBlock.items.length > 0) {
        curBlock.items[curBlock.items.length - 1].lines.push(line);
      } else {
        curBlock.items.push({ key: null, lines: [line] });
      }
      state = scanTomlLineState(line, state);
      continue;
    }

    const trimmed = line.trim();
    const arrMatch = /^\[\[([^\]]+)\]\](?:\s*#.*)?$/.exec(trimmed);
    const tblMatch = !arrMatch ? /^\[([^\]]+)\](?:\s*#.*)?$/.exec(trimmed) : null;
    if (arrMatch || tblMatch) {
      blocks.push({
        headerType: arrMatch ? 'array' : 'table',
        sectionName: (arrMatch ? arrMatch[1] : tblMatch[1]).trim(),
        headerLine: line,
        items: [],
      });
      continue;
    }

    if (!trimmed || trimmed.startsWith('#')) {
      curBlock.items.push({ key: null, lines: [line] });
      continue;
    }

    const key = extractTomlKey(trimmed);
    curBlock.items.push({ key, lines: [line] });
    state = scanTomlLineState(line, state);
  }

  // Pass 1: sanitize stale shell env, replace single- or multi-line stale Mivo PR instructions,
  // and merge duplicate [desktop] blocks back into the first [desktop] block without leaking into later sections.
  let firstDesktop = null;
  const mergedBlocks = [];
  for (const block of blocks) {
    if (block.sectionName === 'shell_environment_policy.set') {
      block.items = block.items.filter((item) => {
        if (item.key === null) return true;
        return !STALE_SHELL_ENV_RE.test(stripTomlComments(item.lines));
      });
    }

    if (block.headerType === 'table' && block.sectionName === 'desktop') {
      for (const item of block.items) {
        if (item.key === 'git-pr-instructions' && STALE_MIVO_PR_INST_RE.test(item.lines.join('\n'))) {
          item.lines = ['git-pr-instructions = "Follow ~/.codex/AGENTS.md, rules-lib/pr-discipline.md, and rules-lib/mivo.md."'];
        }
      }
      if (!firstDesktop) {
        firstDesktop = block;
        mergedBlocks.push(block);
      } else {
        for (const item of block.items) {
          if (item.key === null && item.lines.every((l) => !l.trim())) continue;
          if (item.key !== null) {
            const existingIdx = firstDesktop.items.findIndex((x) => x.key === item.key);
            if (existingIdx >= 0) {
              firstDesktop.items[existingIdx] = item;
            } else {
              insertBeforeTrailingBlanks(firstDesktop.items, item);
            }
          } else {
            insertBeforeTrailingBlanks(firstDesktop.items, item);
          }
        }
      }
      continue;
    }

    mergedBlocks.push(block);
  }

  // Pass 2: merge shared topLevel and [features] keys idempotently.
  const topBlock = mergedBlocks[0];
  const seenTop = new Set();
  for (const item of topBlock.items) {
    if (item.key !== null && Object.prototype.hasOwnProperty.call(topLevel, item.key)) {
      item.lines = [`${item.key} = ${formatVal(topLevel[item.key])}`];
      seenTop.add(item.key);
    }
  }
  for (const [k, v] of Object.entries(topLevel)) {
    if (!seenTop.has(k)) {
      insertBeforeTrailingBlanks(topBlock.items, { key: k, lines: [`${k} = ${formatVal(v)}`] });
    }
  }
  if (mergedBlocks.length > 1 && topBlock.items.length > 0) {
    const last = topBlock.items[topBlock.items.length - 1];
    if (!(last.key === null && last.lines.every((l) => !l.trim()))) {
      topBlock.items.push({ key: null, lines: [''] });
    }
  }

  let featuresBlock = mergedBlocks.find((b) => b.headerType === 'table' && b.sectionName === 'features');
  const seenFeatures = new Set();
  if (featuresBlock) {
    for (const item of featuresBlock.items) {
      if (item.key !== null && Object.prototype.hasOwnProperty.call(features, item.key)) {
        item.lines = [`${item.key} = ${formatVal(features[item.key])}`];
        seenFeatures.add(item.key);
      }
    }
  }
  const missingFeatures = Object.entries(features).filter(([k]) => !seenFeatures.has(k));
  if (missingFeatures.length > 0) {
    if (!featuresBlock) {
      featuresBlock = { headerType: 'table', sectionName: 'features', headerLine: '[features]', items: [] };
      const prevBlock = mergedBlocks[mergedBlocks.length - 1];
      if (prevBlock && prevBlock.items.length > 0) {
        const last = prevBlock.items[prevBlock.items.length - 1];
        if (!(last.key === null && last.lines.every((l) => !l.trim()))) {
          prevBlock.items.push({ key: null, lines: [''] });
        }
      }
      mergedBlocks.push(featuresBlock);
    }
    for (const [k, v] of missingFeatures) {
      insertBeforeTrailingBlanks(featuresBlock.items, { key: k, lines: [`${k} = ${formatVal(v)}`] });
    }
  }

  const outLines = [];
  for (const block of mergedBlocks) {
    if (block.headerLine !== null) outLines.push(block.headerLine);
    for (const item of block.items) {
      outLines.push(...item.lines);
    }
  }

  return `${outLines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export const RM_GUARD_MARKER_START = '# >>> ai-workspace rm-guard >>>';
export const RM_GUARD_MARKER_END = '# <<< ai-workspace rm-guard <<<';
export const GH_BODY_GUARD_MARKER_START = '# >>> ai-workspace gh-body-guard >>>';
export const GH_BODY_GUARD_MARKER_END = '# <<< ai-workspace gh-body-guard <<<';
export const GIT_GUARD_MARKER_START = '# >>> ai-workspace git-guard >>>';
export const GIT_GUARD_MARKER_END = '# <<< ai-workspace git-guard <<<';
export const BASH_ENV_MARKER_START = '# >>> ai-workspace bash-env >>>';
export const BASH_ENV_MARKER_END = '# <<< ai-workspace bash-env <<<';

const RM_GUARD = {
  id: 'rm-guard',
  fileName: 'rm-guard.sh',
  startMarker: RM_GUARD_MARKER_START,
  endMarker: RM_GUARD_MARKER_END,
  malformedError: 'malformed-rm-guard-markers',
};
const GH_BODY_GUARD = {
  id: 'gh-body-guard',
  fileName: 'gh-body-guard.sh',
  startMarker: GH_BODY_GUARD_MARKER_START,
  endMarker: GH_BODY_GUARD_MARKER_END,
  malformedError: 'malformed-gh-body-guard-markers',
};
const GIT_GUARD = {
  id: 'git-guard',
  fileName: 'git-guard.sh',
  startMarker: GIT_GUARD_MARKER_START,
  endMarker: GIT_GUARD_MARKER_END,
  malformedError: 'malformed-git-guard-markers',
};
const BASH_ENV_BLOCK = {
  id: 'bash-env',
  startMarker: BASH_ENV_MARKER_START,
  endMarker: BASH_ENV_MARKER_END,
  malformedError: 'malformed-bash-env-markers',
};
const SHELL_GUARDS = [RM_GUARD, GH_BODY_GUARD, GIT_GUARD];
const SHELL_MANAGED_BLOCKS = [...SHELL_GUARDS, BASH_ENV_BLOCK];

const LINUX_GUARD_DEVICE_ALIASES = Object.freeze({
  'praise-cloud-sg': 'praise-cloud-sg',
  'sg-google': 'praise-cloud-sg',
  'sg-cindy': 'sg-cindy',
  'cindy-sg-cindy': 'sg-cindy',
});

export function normalizeGuardDevice(device) {
  if (device == null) return null;
  const key = String(device).trim().toLowerCase();
  if (!key) return null;
  return LINUX_GUARD_DEVICE_ALIASES[key] || key;
}

/**
 * Resolve which shell guards and startup files apply to the target platform/device.
 * - darwin: all 3 guards in ~/.zshenv and ~/.bashenv, plus BASH_ENV export in ~/.zshenv
 * - win32: all 3 guards in ~/.bashenv, ~/.bashrc, ~/.bash_profile (BASH_ENV via User env var)
 * - linux: rm-guard + git-guard ONLY on SG-Google (praise-cloud-sg) and SG-Cindy (sg-cindy);
 *   US-Google (praise-cloud), US-Linux (bwh-la), and unspecified Linux hosts stay empty.
 */
/** @typedef {{platform?: NodeJS.Platform, device?: string, homeDir?: string, env?: NodeJS.ProcessEnv, dryRun?: boolean, repoRoot?: string, claudeDir?: string}} GuardOptions */
/** @param {GuardOptions} [options] */
export function planShellGuards({
  platform = process.platform,
  device,
  homeDir = homedir(),
  env = process.env,
} = {}) {
  const bashenvPath = join(homeDir, '.bashenv');
  if (platform === 'darwin') {
    const zshenvPath = join(homeDir, '.zshenv');
    const bashrcPath = join(homeDir, '.bashrc');
    return {
      guards: ['rm-guard', 'gh-body-guard', 'git-guard'],
      rcTargets: [zshenvPath, bashenvPath, bashrcPath],
      bashEnvTargets: [zshenvPath, bashrcPath],
      bashenvPath,
      prependRcPaths: [bashrcPath],
    };
  }
  if (platform === 'win32') {
    return {
      guards: ['rm-guard', 'gh-body-guard', 'git-guard'],
      rcTargets: [bashenvPath, join(homeDir, '.bashrc'), join(homeDir, '.bash_profile')],
      bashEnvTargets: [],
      bashenvPath,
      prependRcPaths: [],
    };
  }
  if (platform === 'linux') {
    const effectiveDevice = device !== undefined ? device : platform === process.platform ? env?.FLEET_SELF_ID : undefined;
    const normalized = normalizeGuardDevice(effectiveDevice);
    if (normalized === 'praise-cloud-sg' || normalized === 'sg-cindy') {
      const bashrcPath = join(homeDir, '.bashrc');
      const profilePath = join(homeDir, '.profile');
      const bashProfilePath = join(homeDir, '.bash_profile');
      // Never create ~/.bash_profile on Ubuntu if absent (creating it makes login bash skip ~/.profile).
      const hasBashProfile = Boolean(lstatSync(bashProfilePath, { throwIfNoEntry: false }));
      return {
        guards: ['rm-guard', 'git-guard'],
        rcTargets: [bashenvPath, bashrcPath, ...(hasBashProfile ? [bashProfilePath] : [])],
        bashEnvTargets: [bashrcPath, profilePath, ...(hasBashProfile ? [bashProfilePath] : [])],
        bashenvPath,
        prependRcPaths: [bashrcPath],
      };
    }
  }
  return {
    guards: [],
    rcTargets: [],
    bashEnvTargets: [],
    bashenvPath: null,
    prependRcPaths: [],
  };
}

/** First managed block whose markers are broken in `text` (not exactly one start before one end), as its error code. */
function findMalformedGuardMarkers(text) {
  const lines = String(text ?? '').split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  for (const g of SHELL_MANAGED_BLOCKS) {
    const starts = [];
    const ends = [];
    lines.forEach((l, i) => {
      if (l === g.startMarker) starts.push(i);
      if (l === g.endMarker) ends.push(i);
    });
    if (starts.length === 0 && ends.length === 0) continue;
    if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) return g.malformedError;
  }
  return null;
}

export function toShellPosixPath(filePath, platform = process.platform) {
  const posix = toPosixPath(filePath);
  if (platform === 'win32') {
    const m = /^([A-Za-z]):\/(.*)$/.exec(posix);
    if (m) return `/${m[1].toLowerCase()}/${m[2]}`;
  }
  return posix;
}

function shellSingleQuote(str) {
  return `'${String(str).replaceAll("'", "'\\''")}'`;
}

function renderGuardBlock(guard, deployedGuardPath, guardBuf, platform) {
  const hash = sha256Buf(Buffer.isBuffer(guardBuf) ? guardBuf : Buffer.from(String(guardBuf), 'utf8'));
  const shellPath = toShellPosixPath(deployedGuardPath, platform);
  const quoted = shellSingleQuote(shellPath);
  return [
    guard.startMarker,
    `# sha256: ${hash}`,
    `[ -r ${quoted} ] && . ${quoted}`,
    guard.endMarker,
  ].join('\n');
}

export function renderRmGuardBlock(deployedGuardPath, guardBuf, { platform = process.platform } = {}) {
  return renderGuardBlock(RM_GUARD, deployedGuardPath, guardBuf, platform);
}

export function renderGhBodyGuardBlock(deployedGuardPath, guardBuf, { platform = process.platform } = {}) {
  return renderGuardBlock(GH_BODY_GUARD, deployedGuardPath, guardBuf, platform);
}

export function renderGitGuardBlock(deployedGuardPath, guardBuf, { platform = process.platform } = {}) {
  return renderGuardBlock(GIT_GUARD, deployedGuardPath, guardBuf, platform);
}

export function renderBashEnvBlock(bashenvPath, { platform = process.platform } = {}) {
  const shellPath = toShellPosixPath(bashenvPath, platform);
  const quoted = shellSingleQuote(shellPath);
  return [
    BASH_ENV_MARKER_START,
    `if [ -r ${quoted} ]; then export BASH_ENV=${quoted}; fi`,
    BASH_ENV_MARKER_END,
  ].join('\n');
}

export function upsertManagedBlock(
  existingText,
  block,
  startMarker = RM_GUARD_MARKER_START,
  endMarker = RM_GUARD_MARKER_END,
  malformedError = 'malformed-rm-guard-markers',
  { insertAtTop = false } = {},
) {
  const text = String(existingText ?? '');
  const spans = [];
  let offset = 0;
  while (offset < text.length) {
    const nl = text.indexOf('\n', offset);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(offset, lineEnd);
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    spans.push({ start: offset, contentEnd: lineEnd, rawLine, lineNoCr });
    offset = nl === -1 ? text.length : nl + 1;
  }

  const startMatches = spans.filter((s) => s.lineNoCr === startMarker);
  const endMatches = spans.filter((s) => s.lineNoCr === endMarker);

  if (startMatches.length === 0 && endMatches.length === 0) {
    if (text === '') return { ok: true, content: `${block}\n`, changed: true };
    if (insertAtTop) {
      if (spans.length > 0 && spans[0].lineNoCr.startsWith('#!')) {
        const afterShebang = spans[0].contentEnd;
        const head = text.slice(0, afterShebang);
        const rest = text.slice(afterShebang);
        const restBody = rest.startsWith('\n') ? rest.slice(1) : rest;
        const content = `${head}\n${block}\n${restBody}`;
        return { ok: true, content, changed: content !== text };
      }
      const content = `${block}\n${text}`;
      return { ok: true, content, changed: content !== text };
    }
    const sep = text.endsWith('\n') ? '' : '\n';
    const content = `${text}${sep}${block}\n`;
    return { ok: true, content, changed: content !== text };
  }

  if (startMatches.length !== 1 || endMatches.length !== 1 || endMatches[0].start <= startMatches[0].start) {
    return { ok: false, error: malformedError };
  }

  const blockStart = startMatches[0].start;
  const blockEnd = endMatches[0].contentEnd;
  const before = text.slice(0, blockStart);
  const after = text.slice(blockEnd);
  const suffix = after === '' ? '\n' : after;
  const content = `${before}${block}${suffix}`;
  return { ok: true, content, changed: content !== text };
}

function ensureWindowsBashEnv(bashenvPath, { platform, homeDir, dryRun }) {
  const targetVal = toPosixPath(bashenvPath);
  if (platform !== 'win32') return undefined;
  if (process.platform !== 'win32' || resolve(homeDir) !== resolve(homedir())) {
    return { action: dryRun ? 'would-set' : 'skipped-non-live-win32', value: targetVal };
  }
  const readRes = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('BASH_ENV', 'User')"],
    { encoding: 'utf8', timeout: 10000 },
  );
  if (readRes.error || readRes.status !== 0) {
    return { action: 'error', value: targetVal, error: `read-failed (${/** @type {NodeJS.ErrnoException} */ (readRes.error)?.code || readRes.status})` };
  }
  const current = String(readRes.stdout || '').trim();
  const norm = (p) => toPosixPath(p).toLowerCase();
  if (current && norm(current) === norm(targetVal)) {
    return { action: 'unchanged', value: targetVal };
  }
  if (current && !norm(current).endsWith('/.bashenv')) {
    return { action: 'skipped-custom', value: targetVal, existing: current };
  }
  if (dryRun) {
    return { action: 'would-set', value: targetVal };
  }
  const setRes = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-Command', "[Environment]::SetEnvironmentVariable('BASH_ENV', $env:AI_WORKSPACE_BASH_ENV, 'User')"],
    {
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, AI_WORKSPACE_BASH_ENV: targetVal },
    },
  );
  if (setRes.error || setRes.status !== 0) {
    return { action: 'error', value: targetVal, error: `set-failed (${/** @type {NodeJS.ErrnoException} */ (setRes.error)?.code || setRes.status})` };
  }
  return { action: 'updated', value: targetVal };
}

function upsertBlockIntoRcFiles(rcTargets, block, { startMarker, endMarker, malformedError }, { dryRun, prependRcPaths = [] }) {
  const prependSet = new Set(prependRcPaths);
  const rcFiles = [];
  for (const rcPath of rcTargets) {
    let writePath = rcPath;
    const st = lstatSync(rcPath, { throwIfNoEntry: false });
    if (st) {
      if (st.isDirectory()) {
        rcFiles.push({ path: rcPath, action: 'error', error: 'target-is-directory' });
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          writePath = realpathSync(rcPath);
        } catch {
          rcFiles.push({ path: rcPath, action: 'error', error: 'dangling-symlink' });
          continue;
        }
      }
    }
    const existingText = existsSync(writePath) ? readFileSync(writePath, 'utf8') : '';
    // A file with any broken guard block is left untouched by every guard, so nothing lands inside a half block.
    const brokenBy = findMalformedGuardMarkers(existingText);
    if (brokenBy) {
      rcFiles.push({ path: rcPath, action: 'error', error: brokenBy });
      continue;
    }
    const merged = upsertManagedBlock(existingText, block, startMarker, endMarker, malformedError, {
      insertAtTop: prependSet.has(rcPath),
    });
    if (!merged.ok) {
      rcFiles.push({ path: rcPath, action: 'error', error: merged.error });
      continue;
    }
    if (!merged.changed) {
      rcFiles.push({ path: rcPath, action: 'unchanged' });
      continue;
    }
    const wrote = writeAtomic(writePath, merged.content, dryRun);
    rcFiles.push({ path: rcPath, action: dryRun ? 'would-update' : wrote ? 'updated' : 'unchanged' });
  }
  return rcFiles;
}

/**
 * Deploy one shell guard (`shell/<fileName>` -> ~/.claude/shell/<fileName>) and keep its own managed source block in
 * the startup files returned by `planShellGuards`: ~/.zshenv + ~/.bashenv on macOS, Git Bash startup files on Windows,
 * ~/.bashenv + ~/.bashrc (+ existing ~/.bash_profile) on SG-Google / SG-Cindy Linux, none on US Linux or other hosts.
 */
function applyShellGuard(guard, { repoRoot, homeDir, claudeDir, platform, device, env = process.env, dryRun }) {
  const plan = planShellGuards({ platform, device, homeDir, env });
  if (!plan.guards.includes(guard.id)) {
    return { skipped: 'device-not-enabled', deployedPath: null, scriptUpdated: false, rcFiles: [] };
  }
  const srcPath = join(repoRoot, 'shell', guard.fileName);
  if (!existsSync(srcPath)) {
    return { skipped: 'missing-source', deployedPath: null, scriptUpdated: false, rcFiles: [] };
  }
  // Always normalize the deployed guard to LF so Windows core.autocrlf=true checkouts
  // never break Git Bash startup with `$'\r'` syntax errors; hash the normalized LF bytes.
  const normalizedGuardText = readFileSync(srcPath, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const guardBuf = Buffer.from(normalizedGuardText, 'utf8');
  const deployedPath = join(claudeDir, 'shell', guard.fileName);
  const scriptUpdated = writeAtomic(deployedPath, guardBuf, dryRun, { mode: 0o644 });
  const block = renderGuardBlock(guard, deployedPath, guardBuf, platform);

  const rcFiles = upsertBlockIntoRcFiles(plan.rcTargets, block, guard, {
    dryRun,
    prependRcPaths: plan.prependRcPaths,
  });

  return {
    deployedPath,
    scriptUpdated,
    sha256: sha256Buf(guardBuf),
    rcFiles,
  };
}

/** @param {GuardOptions} [options] */
export function applyBashEnv({
  homeDir = homedir(),
  platform = process.platform,
  device,
  env = process.env,
  dryRun = false,
} = {}) {
  const plan = planShellGuards({ platform, device, homeDir, env });
  if (!plan.bashenvPath || plan.bashEnvTargets.length === 0) {
    return { skipped: plan.guards.length === 0 ? 'device-not-enabled' : 'not-needed', bashenvPath: plan.bashenvPath, rcFiles: [] };
  }
  const block = renderBashEnvBlock(plan.bashenvPath, { platform });
  const rcFiles = upsertBlockIntoRcFiles(plan.bashEnvTargets, block, BASH_ENV_BLOCK, {
    dryRun,
    prependRcPaths: plan.prependRcPaths,
  });
  return {
    bashenvPath: plan.bashenvPath,
    rcFiles,
  };
}

/** @param {GuardOptions} [options] */
export function applyRmGuard({
  repoRoot = DEFAULT_REPO_ROOT,
  homeDir = homedir(),
  claudeDir = join(homeDir, '.claude'),
  platform = process.platform,
  device,
  env = process.env,
  dryRun = false,
} = {}) {
  const res = applyShellGuard(RM_GUARD, { repoRoot, homeDir, claudeDir, platform, device, env, dryRun });
  if (res.skipped) return res;
  // BASH_ENV makes non-interactive Git Bash load ~/.bashenv, which carries every guard block.
  if (platform === 'win32') {
    res.windowsBashEnv = ensureWindowsBashEnv(join(homeDir, '.bashenv'), { platform, homeDir, dryRun });
  }
  return res;
}

/** @param {GuardOptions} [options] */
export function applyGhBodyGuard({
  repoRoot = DEFAULT_REPO_ROOT,
  homeDir = homedir(),
  claudeDir = join(homeDir, '.claude'),
  platform = process.platform,
  device,
  env = process.env,
  dryRun = false,
} = {}) {
  return applyShellGuard(GH_BODY_GUARD, { repoRoot, homeDir, claudeDir, platform, device, env, dryRun });
}

/** @param {GuardOptions} [options] */
export function applyGitGuard({
  repoRoot = DEFAULT_REPO_ROOT,
  homeDir = homedir(),
  claudeDir = join(homeDir, '.claude'),
  platform = process.platform,
  device,
  env = process.env,
  dryRun = false,
} = {}) {
  return applyShellGuard(GIT_GUARD, { repoRoot, homeDir, claudeDir, platform, device, env, dryRun });
}

// Repo-owned files that must stay byte-identical on every device (copied by applyHarnessLive).
// Source path is relative to the repo root; destination is relative to <AI-Agent>.
/** @type {readonly [string, string[]][]} */
export const REFERENCE_FILES = Object.freeze([
  ['claude/reference/project-compliance-exceptions.tsv', ['Claude', 'reference', 'project-compliance-exceptions.tsv']],
]);

function syncReferenceFiles({ repoRoot, aiAgentDir, dryRun }) {
  let updated = 0;
  for (const [srcRel, destParts] of REFERENCE_FILES) {
    const src = join(repoRoot, srcRel);
    if (!existsSync(src)) continue;
    const dest = join(aiAgentDir, ...destParts);
    const body = readFileSync(src);
    if (writeAtomic(dest, body, dryRun)) updated += 1;
  }
  return updated;
}

// ── Skills installation (PraiseZhu/ai-workspace#242) ────────────────────────
// Skills come from the live checkout of this repo, never from the worktree a script happens to run in: a worktree
// is removed after its PR and would leave every skill link dangling. review-pr comes from the Review-PR clone.
export const SKILLS_REPO_REL = ['Claude', 'projects', 'Project ClaudeHome'];
export const LEGACY_SKILLS_REPO_REL = ['Claude', 'projects', 'Project Skills'];
export const REVIEW_PR_REPO_REL = ['Claude', 'capabilities', 'source', 'Review-pr'];
export const REVIEW_PR_SKILL = 'review-pr';
const SKILLS_DIR_REL = ['Claude', 'capabilities', 'source', 'skills'];
// Regenerated on demand; copying them only slows the switch down.
const RUNTIME_STATE_SKIP = new Set(['__pycache__', '.DS_Store']);

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function isInsideDir(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function linkPointsTo(linkPath, targetPath) {
  const st = lstatSync(linkPath, { throwIfNoEntry: false });
  if (!st?.isSymbolicLink()) return false;
  if (resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath)) return true;
  const a = safeRealpath(linkPath);
  return Boolean(a) && a === safeRealpath(targetPath);
}

/**
 * Point the directory link `linkPath` at `targetPath` without ever leaving `linkPath` missing or dangling.
 * On POSIX an existing symlink is replaced with rename(2) from a temp link, so readers never see a gap; if that
 * fails the temp link is removed. Windows cannot rename a junction over another one, so there (and when `linkPath`
 * is absent or a real dir) the old entry is moved aside first, as installTaskWorkflowLink does, and moved back when
 * the new link cannot be made. A failure returns `kept` with `error` and `linkPath` resolves to what it did before;
 * only when moving the old entry back also fails is the result `error`, naming `backupPath` for a manual restore.
 * Nothing here throws. A real dir that was replaced stays as `backupPath`. `symlink` and `rename` are injectable.
 */
export function retargetDirLink(
  targetPath,
  linkPath,
  { platform = process.platform, dryRun = false, symlink = symlinkSync, rename = renameSync } = {},
) {
  if (!existsSync(targetPath)) return { action: 'skipped-missing-target', linkPath, targetPath };
  if (linkPointsTo(linkPath, targetPath)) return { action: 'unchanged', linkPath, targetPath };
  if (dryRun) return { action: 'would-link', linkPath, targetPath };
  const kept = (err) => ({ action: 'kept', linkPath, targetPath, error: `could not link ${linkPath} -> ${targetPath} (${err?.code || err?.message})` });
  const st = lstatSync(linkPath, { throwIfNoEntry: false });
  if (platform !== 'win32' && st?.isSymbolicLink()) {
    const tmp = `${linkPath}.next-${process.pid}-${randomBytes(3).toString('hex')}`;
    try {
      symlink(targetPath, tmp);
      rename(tmp, linkPath);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* never made */ }
      return kept(err);
    }
    return { action: 'linked', linkPath, targetPath, atomic: true };
  }
  const realDir = Boolean(st?.isDirectory() && !st.isSymbolicLink());
  const aside = !st ? null : realDir ? nextNonCollidingBackupPath(linkPath) : `${linkPath}.prev-${process.pid}-${randomBytes(3).toString('hex')}`;
  try {
    mkdirSync(dirname(linkPath), { recursive: true });
    if (aside) rename(linkPath, aside);
  } catch (err) {
    // Nothing was moved: the old link is exactly where it was.
    return kept(err);
  }
  try {
    symlink(targetPath, linkPath, platform === 'win32' ? 'junction' : undefined);
  } catch (err) {
    if (aside && !lstatSync(linkPath, { throwIfNoEntry: false })) {
      try {
        rename(aside, linkPath);
      } catch (restoreErr) {
        return {
          action: 'error', linkPath, targetPath, backupPath: aside,
          error: `could not link ${linkPath} -> ${targetPath} (${err?.code || err?.message}) and could not move the old link back `
            + `(${restoreErr?.code || restoreErr?.message}); ${linkPath} is missing, restore it by hand from ${aside}`,
        };
      }
    }
    return kept(err);
  }
  if (realDir) return { action: 'linked', linkPath, targetPath, backupPath: aside };
  if (aside) {
    try {
      unlinkSync(aside);
    } catch {
      return { action: 'linked', linkPath, targetPath, leftover: aside };
    }
  }
  return { action: 'linked', linkPath, targetPath };
}

function gitLines(repoDir, args) {
  const r = spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean);
}

/** Skill names that have at least one tracked file under `<repoDir>/skills`; null when git cannot tell. */
function trackedSkillNames(repoDir) {
  const files = gitLines(repoDir, ['ls-files', '-z', '--', 'skills']);
  if (!files) return null;
  return new Set(files.map((p) => p.split('/')[1]).filter(Boolean));
}

/** Paths (relative to repoDir) that this repo's ignore rules do NOT cover; null when git cannot tell. */
function notIgnoredPaths(repoDir, rels) {
  if (rels.length === 0) return [];
  const r = spawnSync('git', ['-C', repoDir, 'check-ignore', '--no-index', '-z', '--stdin'], {
    encoding: 'utf8',
    input: rels.join('\0') + '\0',
    timeout: 20_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (r.status !== 0 && r.status !== 1) return null;
  const ignored = new Set(r.stdout.split('\0').filter(Boolean));
  return rels.filter((rel) => !ignored.has(rel));
}

/**
 * Copy machine-local runtime files (untracked or git-ignored, e.g. pr-merge/partner.json, wewrite/config.yaml) from
 * the old skills checkout into the same place in the new one. Copies only what is missing, never overwrites, and
 * leaves the old checkout untouched so a switch back finds everything where it was.
 * Copies nothing unless every path is covered by the new repo's ignore rules: an unignored copy would leave the live
 * checkout dirty, and the fleet sync skips dirty checkouts from then on.
 */
export function migrateSkillRuntimeState({ legacyRepoDir, newSkillsDir, managedNames, dryRun = false }) {
  const out = { copied: [], kept: [], skipped: [], error: '' };
  const entries = gitLines(legacyRepoDir, ['ls-files', '-z', '--others', '--directory', '--', 'skills']);
  if (!entries) {
    out.error = 'git ls-files failed in the old skills checkout';
    return out;
  }
  const toCopy = [];
  for (const raw of entries) {
    const rel = raw.replace(/\/$/, '');
    const parts = rel.split('/');
    // parts[0] === 'skills'; whole untracked skill dirs are local installs, carried over as links instead.
    if (parts.length < 3 || !managedNames.has(parts[1])) continue;
    if (parts.some((seg) => RUNTIME_STATE_SKIP.has(seg))) {
      out.skipped.push(rel);
      continue;
    }
    const dst = join(newSkillsDir, ...parts.slice(1));
    if (lstatSync(dst, { throwIfNoEntry: false })) {
      out.kept.push(rel);
      continue;
    }
    // Directory-only ignore rules (`runs/`) need the trailing slash; the path does not exist in the new checkout yet.
    const isDir = lstatSync(join(legacyRepoDir, ...parts), { throwIfNoEntry: false })?.isDirectory() === true;
    toCopy.push({ rel, parts, dst, probe: isDir ? `${rel}/` : rel });
  }
  const unignored = notIgnoredPaths(dirname(newSkillsDir), toCopy.map((item) => item.probe));
  if (unignored === null) {
    out.error = 'git check-ignore failed in the new checkout';
    return out;
  }
  if (unignored.length) {
    out.error = `not covered by the new repo's ignore rules: ${unignored.join(', ')}`;
    return out;
  }
  // An unreadable file, a socket or a full disk must not crash the whole apply: undo what this call made and report,
  // so installSkills takes its "kept the current install" path.
  const made = [];
  for (const { rel, parts, dst } of toCopy) {
    if (!dryRun) {
      try {
        const firstDir = mkdirSync(dirname(dst), { recursive: true });
        if (firstDir) made.push(firstDir);
        made.push(dst);
        const src = join(legacyRepoDir, ...parts);
        if (lstatSync(src).isSymbolicLink()) {
          // Move the link itself, dangling or not (wewrite's links into a notes vault this machine may not have);
          // cpSync stats a top-level link's target and fails with ENOENT when it is missing.
          const linkTarget = readlinkSync(src);
          const type = process.platform === 'win32' ? (existsSync(src) && statSync(src).isDirectory() ? 'junction' : 'file') : undefined;
          symlinkSync(linkTarget, dst, type);
        } else {
          cpSync(src, dst, { recursive: true, verbatimSymlinks: true, errorOnExist: false, force: false });
        }
      } catch (err) {
        for (const p of made.reverse()) {
          // rmSync with force stats a link's target and quietly skips a dangling link, so links are unlinked directly.
          if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(p);
          else rmSync(p, { recursive: true, force: true });
        }
        out.copied = [];
        out.error = `copy failed at ${rel} (${err?.code || err?.message}); partial copies removed`;
        return out;
      }
    }
    out.copied.push(rel);
  }
  return out;
}

/**
 * Assemble `capabilities/source/skills/installed` (one link per skill) and point claude-active at it:
 *   - every skill dir in this repo's skills/
 *   - review-pr from the Review-PR clone; when that clone is unreadable the machine keeps its current review-pr
 *   - skills this machine installed by itself (links or untracked dirs in the old skills dir) are carried over
 * `skillsSource: 'legacy'` points claude-active back at the old Project Skills checkout (rollback).
 * Nothing is switched unless every link resolves, so the skills dir is never empty or dangling.
 */
/** @param {{aiAgentDir: string, claudeDir: string, agentsSkillsDir: string, platform?: NodeJS.Platform, dryRun?: boolean, skillsSource?: string, skillsRepoRoot?: string, reviewPrRepoDir?: string, symlink?: typeof symlinkSync, rename?: typeof renameSync}} options */
export function installSkills({
  aiAgentDir,
  claudeDir,
  agentsSkillsDir,
  platform = process.platform,
  dryRun = false,
  skillsSource = 'repo',
  skillsRepoRoot,
  reviewPrRepoDir,
  symlink, // test hooks: how links under installed/ and claude-active are made and moved (see retargetDirLink)
  rename,
}) {
  const links = [];
  const skillsRoot = join(aiAgentDir, ...SKILLS_DIR_REL);
  const claudeActiveLink = join(skillsRoot, 'claude-active');
  const installedDir = join(skillsRoot, 'installed');
  const claudeSkillsLink = join(claudeDir, 'skills');
  const legacyRepoDir = join(aiAgentDir, ...LEGACY_SKILLS_REPO_REL);
  const legacySkillsDir = join(legacyRepoDir, 'skills');
  const repoRoot = skillsRepoRoot || join(aiAgentDir, ...SKILLS_REPO_REL);
  const repoSkillsDir = join(repoRoot, 'skills');
  const reviewPrSrc = join(reviewPrRepoDir || join(aiAgentDir, ...REVIEW_PR_REPO_REL), REVIEW_PR_SKILL);
  // needsRestore: links that are now missing because moving the old one back failed; each names the backup to restore.
  const report = { mode: skillsSource, activeTarget: null, reviewPr: null, carried: [], migrated: null, errors: [], needsRestore: [] };
  const result = { report, links, agentsSkillLinks: 0, codexSkillsSrc: null };
  const noteRestore = (r, message) => {
    report.errors.push(message);
    report.needsRestore.push({ linkPath: r.linkPath, backupPath: r.backupPath, error: message });
  };

  const linkAgentsSkills = (names) => {
    if (!dryRun) mkdirSync(agentsSkillsDir, { recursive: true });
    if (existsSync(agentsSkillsDir)) {
      for (const entry of readdirSync(agentsSkillsDir)) {
        const entryPath = join(agentsSkillsDir, entry);
        const st = lstatSync(entryPath, { throwIfNoEntry: false });
        if (st?.isSymbolicLink() && !existsSync(entryPath) && !dryRun) unlinkSync(entryPath);
      }
    }
    for (const name of names) {
      // A real dir already there is a tool's own install (hf-*), which the skills dir links to; never replace it.
      const st = lstatSync(join(agentsSkillsDir, name), { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink()) continue;
      ensureSymlinkOrCopy(join(claudeSkillsLink, name), join(agentsSkillsDir, name), { platform, isDir: true, dryRun });
      result.agentsSkillLinks += 1;
    }
  };

  if (skillsSource === 'legacy') {
    if (!existsSync(legacySkillsDir)) {
      report.errors.push('legacy skills dir missing; kept the current install');
      return result;
    }
    const active = retargetDirLink(legacySkillsDir, claudeActiveLink, { platform, dryRun, symlink, rename });
    links.push(active);
    if (active.action === 'kept' || active.action === 'error') {
      if (active.action === 'kept') report.errors.push(`${active.error}; kept the current install`);
      else noteRestore(active, active.error);
      return result;
    }
    links.push(ensureSymlinkOrCopy(claudeActiveLink, claudeSkillsLink, { platform, isDir: true, dryRun, backupRealDir: true }));
    report.activeTarget = legacySkillsDir;
    linkAgentsSkills(
      readdirSync(legacySkillsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name),
    );
    result.codexSkillsSrc = join(legacyRepoDir, 'codex-skills');
    return result;
  }
  if (skillsSource !== 'repo') {
    report.errors.push(`unknown skills source "${skillsSource}"; kept the current install`);
    return result;
  }
  if (!existsSync(repoSkillsDir)) {
    report.errors.push('skills/ missing in the workbench checkout; kept the current install');
    return result;
  }

  const currentActive = safeRealpath(claudeActiveLink);
  const switching = !currentActive || currentActive !== safeRealpath(installedDir);
  const repoNames = readdirSync(repoSkillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name);
  const desired = new Map(repoNames.map((name) => [name, join(repoSkillsDir, name)]));

  // review-pr: the Review-PR clone, or whatever this machine has now when the clone is unreadable.
  if (existsSync(join(reviewPrSrc, 'SKILL.md'))) {
    desired.set(REVIEW_PR_SKILL, reviewPrSrc);
    report.reviewPr = { action: 'from-review-pr', target: reviewPrSrc };
  } else {
    const existing = currentActive ? safeRealpath(join(currentActive, REVIEW_PR_SKILL)) : null;
    if (existing && existsSync(join(existing, 'SKILL.md'))) {
      desired.set(REVIEW_PR_SKILL, existing);
      report.reviewPr = { action: 'kept-existing', target: existing, reason: 'Review-PR clone unreadable' };
    } else {
      report.reviewPr = { action: 'missing', reason: 'Review-PR clone unreadable and no existing review-pr' };
    }
  }

  // Skills this machine installed by itself in the old skills dir (links, or dirs git does not track).
  const carriedDirs = [];
  if (switching && currentActive && existsSync(currentActive)) {
    const tracked = currentActive === safeRealpath(legacySkillsDir) ? trackedSkillNames(legacyRepoDir) : null;
    for (const entry of readdirSync(currentActive, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || desired.has(entry.name)) continue;
      const entryPath = join(currentActive, entry.name);
      let target = null;
      if (entry.isSymbolicLink()) target = safeRealpath(entryPath);
      else if (entry.isDirectory() && !(tracked && tracked.has(entry.name))) {
        target = entryPath;
        carriedDirs.push(entry.name);
      }
      if (!target || !existsSync(target)) continue;
      desired.set(entry.name, target);
      report.carried.push(entry.name);
    }
  }

  // Runtime files the old checkout kept inside tracked skills (partner.json, wewrite data, ...).
  if (switching && currentActive && currentActive === safeRealpath(legacySkillsDir)) {
    report.migrated = migrateSkillRuntimeState({
      legacyRepoDir,
      newSkillsDir: repoSkillsDir,
      managedNames: new Set(repoNames),
      dryRun,
    });
    if (report.migrated.error) {
      report.errors.push(`runtime state not migrated (${report.migrated.error}); kept the current install`);
      return result;
    }
  }

  if (!dryRun) mkdirSync(installedDir, { recursive: true });
  const managed = new Set(repoNames);
  if (report.reviewPr.action !== 'missing') managed.add(REVIEW_PR_SKILL);
  for (const [name, target] of desired) {
    const linkPath = join(installedDir, name);
    const st = lstatSync(linkPath, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink()) {
      // A real dir here was written by a tool through ~/.claude/skills; keep it and leave the name to it.
      report.errors.push(`installed/${name} is a real directory; left in place`);
      continue;
    }
    const linked = retargetDirLink(target, linkPath, { platform, dryRun, symlink, rename });
    links.push(linked);
    if (linked.action === 'kept') report.errors.push(`installed/${name} not switched (${linked.error}); kept its current link`);
    if (linked.action === 'error') noteRestore(linked, `installed/${name}: ${linked.error}`);
  }
  // Prune links to repo skills that no longer exist; local installs (other targets) are left alone.
  if (existsSync(installedDir)) {
    for (const entry of readdirSync(installedDir)) {
      const linkPath = join(installedDir, entry);
      const st = lstatSync(linkPath, { throwIfNoEntry: false });
      if (!st?.isSymbolicLink() || desired.has(entry) || existsSync(linkPath)) continue;
      if (isInsideDir(resolve(dirname(linkPath), readlinkSync(linkPath)), repoSkillsDir) && !dryRun) unlinkSync(linkPath);
    }
  }

  if (!dryRun) {
    const broken = [...desired.keys()].filter((name) => !existsSync(join(installedDir, name, 'SKILL.md')) && managed.has(name));
    if (broken.length) {
      report.errors.push(`skills not readable after linking: ${broken.join(', ')}; kept the current install`);
      return result;
    }
  }
  const active = dryRun && !existsSync(installedDir)
    ? { action: 'would-link', linkPath: claudeActiveLink, targetPath: installedDir }
    : retargetDirLink(installedDir, claudeActiveLink, { platform, dryRun, symlink, rename });
  links.push(active);
  if (active.action === 'kept' || active.action === 'error') {
    if (active.action === 'kept') report.errors.push(`${active.error}; kept the current install`);
    else noteRestore(active, active.error);
    return result;
  }
  links.push(ensureSymlinkOrCopy(claudeActiveLink, claudeSkillsLink, { platform, isDir: true, dryRun, backupRealDir: true }));
  report.activeTarget = installedDir;
  linkAgentsSkills([...managed, ...carriedDirs]);
  result.codexSkillsSrc = join(repoRoot, 'codex-skills');
  return result;
}

export function applyHarnessLive(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const paths = detectPaths(opts);
  const { platform, homeDir, aiAgentDir, repoRoot, claudeDir, codexDir, piAgentDir, geminiConfigDir, agentsSkillsDir } =
    paths;

  const summary = {
    platform,
    aiAgentDir,
    repoRoot,
    dryRun,
    skeletonUpdated: 0,
    referenceFilesUpdated: 0,
    globalRulesUpdated: 0,
    links: [],
    claudeFilesUpdated: 0,
    claudeSettingsChanged: false,
    codexConfigChanged: false,
    piSettingsChanged: false,
    geminiConfigChanged: false,
    geminiSkillsChanged: false,
    agentsSkillLinks: 0,
  };

  // 1. Workspace skeleton
  const skelSub = syncDirFiles(join(repoRoot, 'workspace-skeleton'), aiAgentDir, {
    dryRun,
    mirrorDeleteExact: false,
  });
  summary.skeletonUpdated = skelSub.updated;

  // 1b. Repo-owned reference files that every device must share verbatim.
  // Project compliance exceptions decide which repos are exempt from the house project layout;
  // keeping them in the repo stops the five machines from drifting apart.
  summary.referenceFilesUpdated = syncReferenceFiles({ repoRoot, aiAgentDir, dryRun });

  // 2. Global rules -> capabilities/source/global-rules + symlinks
  const globalRulesDst = join(aiAgentDir, 'Claude', 'capabilities', 'source', 'global-rules');
  const grSub = syncDirFiles(join(repoRoot, 'global-rules'), globalRulesDst, {
    dryRun,
    mirrorDeleteExact: false,
  });
  summary.globalRulesUpdated = grSub.updated;

  for (const [runtimePath, repoPath] of Object.entries(TASK_WORKFLOW_LINKS)) {
    summary.links.push(installTaskWorkflowLink(
      join(repoRoot, repoPath),
      join(aiAgentDir, CAPABILITIES_SOURCE, runtimePath),
      { platform, dryRun },
    ));
  }

  const geminiPointerMd =
    '# Antigravity 全局规则指针\n\n唯一完整入口见同目录 [AGENTS.md](./AGENTS.md)。本文件不重复维护正文。\n';
  const geminiAgentsPath = join(geminiConfigDir, 'AGENTS.md');
  const geminiPointerPath = join(geminiConfigDir, 'GEMINI.md');
  const antigravityTarget = join(globalRulesDst, 'antigravity-AGENTS.md');

  // Preserve unmanaged pre-existing custom Antigravity global rule files via lossless .bak before linking/writing.
  // Only ENOENT (file absent) is ignored; any read/write backup failure throws before touching the original file.
  const backupUnmanagedIfDifferent = (filePath, expectedBuf) => {
    let st;
    try {
      st = lstatSync(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) return;
    const cur = readFileSync(filePath);
    if (cur.equals(expectedBuf)) return;
    let bakPath = `${filePath}.bak-unmanaged`;
    if (existsSync(bakPath)) {
      bakPath = `${filePath}.bak-unmanaged-${Date.now()}-${process.pid}`;
    }
    writeFileSync(bakPath, cur, { flag: 'wx' });
  };

  if (!dryRun) {
    const canonicalAgentsBuf = existsSync(antigravityTarget) ? readFileSync(antigravityTarget) : Buffer.alloc(0);
    backupUnmanagedIfDifferent(geminiAgentsPath, canonicalAgentsBuf);
    backupUnmanagedIfDifferent(geminiPointerPath, Buffer.from(geminiPointerMd, 'utf8'));
  }

  const claudeMdLink = join(claudeDir, 'CLAUDE.md');
  const ruleLinks = [
    [join(globalRulesDst, 'CLAUDE.md'), claudeMdLink],
    [join(globalRulesDst, 'claude-AGENTS.md'), join(claudeDir, 'AGENTS.md')],
    [join(globalRulesDst, 'codex-AGENTS.md'), join(codexDir, 'AGENTS.md')],
    [join(globalRulesDst, 'pi-AGENTS.md'), join(piAgentDir, 'AGENTS.md')],
    [antigravityTarget, geminiAgentsPath],
  ];
  for (const [target, link] of ruleLinks) {
    if (opts.skipClaudeMd && link === claudeMdLink) {
      summary.links.push(removeManagedFileLink(target, link, { dryRun }));
      continue;
    }
    summary.links.push(ensureSymlinkOrCopy(target, link, { platform, isDir: false, dryRun }));
  }
  writeAtomic(geminiPointerPath, geminiPointerMd, dryRun);

  // 3. Skills: this repo's skills/ + review-pr from the Review-PR clone, assembled per skill in
  //    capabilities/source/skills/installed -> claude-active -> ~/.claude/skills -> ~/.agents/skills/*
  const skillsSource = opts.skillsSource || process.env.AI_WORKSPACE_SKILLS_SOURCE || 'repo';
  const skillsRes = installSkills({
    aiAgentDir,
    claudeDir,
    agentsSkillsDir,
    platform,
    dryRun,
    skillsSource,
    skillsRepoRoot: opts.skillsRepoRoot,
    reviewPrRepoDir: opts.reviewPrRepoDir,
  });
  summary.skills = skillsRes.report;
  summary.links.push(...skillsRes.links);
  summary.agentsSkillLinks = skillsRes.agentsSkillLinks;

  // Sync codex-skills from the same source & prune retired codex skills
  if (skillsRes.codexSkillsSrc && existsSync(skillsRes.codexSkillsSrc)) {
    syncDirFiles(skillsRes.codexSkillsSrc, join(codexDir, 'skills'), { dryRun, mirrorDeleteExact: false });
  }
  summary.retiredCodexSkillsRemoved = [];
  for (const name of RETIRED_CODEX_SKILLS) {
    const target = join(codexDir, 'skills', name);
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (!st) continue;
    if (!dryRun) {
      if (st.isSymbolicLink()) unlinkSync(target);
      else rmSync(target, { recursive: true, force: true });
    }
    summary.retiredCodexSkillsRemoved.push(name);
  }

  // 4. ~/.claude shared directories + mirror rules/rules-lib/hooks to capabilities/source
  for (const sub of ['rules', 'rules-lib', 'hooks', 'scripts', 'agents', 'commands', 'templates', 'statusline-bridge']) {
    const src = join(repoRoot, 'claude', sub);
    if (!existsSync(src)) continue;
    const exactMirror = sub === 'rules' || sub === 'rules-lib';
    const res = syncDirFiles(src, join(claudeDir, sub), { dryRun, mirrorDeleteExact: exactMirror });
    summary.claudeFilesUpdated += res.updated;
    if (sub === 'rules' || sub === 'rules-lib') {
      syncDirFiles(src, join(aiAgentDir, 'Claude', 'capabilities', 'source', sub), {
        dryRun,
        mirrorDeleteExact: true,
      });
    }
  }
  // Walk each segment against actual directory entries and reject symlink/junction parents.
  // Keeps dry-run and real execution identical on case-insensitive volumes without folding case on POSIX.
  const resolveExactRetiredTarget = (baseDir, segments) => {
    let cur = baseDir;
    for (let i = 0; i < segments.length; i += 1) {
      let names;
      try {
        names = readdirSync(cur);
      } catch {
        return null;
      }
      const seg = segments[i];
      if (!names.includes(seg)) return null;
      cur = join(cur, seg);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) return null;
      if (i < segments.length - 1) {
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } else {
        return { target: cur, stat: st };
      }
    }
    return null;
  };
  const retiredTargetsRemoved = new Set();
  summary.retiredClaudeFilesRemoved = [];
  for (const rel of RETIRED_CLAUDE_FILES) {
    const resolved = resolveExactRetiredTarget(claudeDir, rel.split('/'));
    if (!resolved || resolved.stat.isDirectory()) continue;
    const { target, stat: st } = resolved;
    if (!dryRun) {
      if (st.isSymbolicLink()) unlinkSync(target);
      else rmSync(target, { force: true });
    }
    retiredTargetsRemoved.add(target);
    summary.retiredClaudeFilesRemoved.push(rel);
  }
  summary.retiredClaudeDirsRemoved = [];
  for (const rel of RETIRED_CLAUDE_DIRS) {
    const resolved = resolveExactRetiredTarget(claudeDir, rel.split('/'));
    if (!resolved || resolved.stat.isSymbolicLink() || !resolved.stat.isDirectory()) continue;
    const { target } = resolved;
    const entries = readdirSync(target);
    const allRemovable = entries.every((name) => {
      const child = join(target, name);
      if (dryRun && retiredTargetsRemoved.has(child)) return true;
      if (isJunkName(name)) {
        const cst = lstatSync(child, { throwIfNoEntry: false });
        return Boolean(cst && !cst.isDirectory() && !cst.isSymbolicLink());
      }
      return false;
    });
    if (!allRemovable) continue;
    if (!dryRun) {
      for (const name of entries) {
        const child = join(target, name);
        if (isJunkName(name)) rmSync(child, { force: true });
      }
      rmdirSync(target);
    }
    retiredTargetsRemoved.add(target);
    summary.retiredClaudeDirsRemoved.push(rel);
  }

  // 5. Non-destructive ~/.claude/settings.json merge
  const sharedClaudeSpec = JSON.parse(readFileSync(join(repoRoot, 'claude', 'settings.shared.json'), 'utf8'));
  const claudeSettingsPath = join(claudeDir, 'settings.json');
  let existingClaudeSettings = {};
  if (existsSync(claudeSettingsPath)) {
    existingClaudeSettings = JSON.parse(readFileSync(claudeSettingsPath, 'utf8'));
  }
  const hasTokenOptimizer = existsSync(join(claudeDir, 'token-optimizer'));
  const nextClaudeSettings = renderClaudeSettings(existingClaudeSettings, sharedClaudeSpec, {
    platform,
    homeDir,
    claudeDir,
    aiAgentDir,
    hasTokenOptimizer,
  });
  summary.claudeSettingsChanged = writeAtomic(
    claudeSettingsPath,
    `${JSON.stringify(nextClaudeSettings, null, 2)}\n`,
    dryRun,
    { mode: 0o600 },
  );

  // 6. Non-destructive ~/.codex/config.toml merge
  const sharedCodexSpec = JSON.parse(readFileSync(join(repoRoot, 'codex', 'config.shared.json'), 'utf8'));
  const codexConfigPath = join(codexDir, 'config.toml');
  const existingToml = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : '';
  const nextToml = mergeCodexConfigToml(existingToml, sharedCodexSpec, { homeDir });
  const tomlCheck = validateTomlSyntax(nextToml);
  if (!tomlCheck.ok) {
    summary.codexConfigChanged = false;
    summary.codexConfigError = tomlCheck.error;
  } else {
    summary.codexConfigChanged = writeAtomic(codexConfigPath, nextToml, dryRun);
  }

  // 7. Non-destructive ~/.pi/agent/settings.json merge
  const sharedPiSpec = JSON.parse(readFileSync(join(repoRoot, 'pi', 'settings.shared.json'), 'utf8'));
  const piSettingsPath = join(piAgentDir, 'settings.json');
  let existingPi = {};
  if (existsSync(piSettingsPath)) {
    existingPi = JSON.parse(readFileSync(piSettingsPath, 'utf8'));
  }
  const existingPiSkills = Array.isArray(existingPi.skills) ? existingPi.skills : [];
  const mergedPiSkills = [...new Set([...existingPiSkills, ...(sharedPiSpec.skills || [])])];
  const nextPi = { ...existingPi, skills: mergedPiSkills };
  summary.piSettingsChanged = writeAtomic(piSettingsPath, `${JSON.stringify(nextPi, null, 2)}\n`, dryRun);

  // 8. Non-destructive ~/.gemini/config/{config,skills}.json + Antigravity/.agents/skills.json
  const sharedGeminiConfig = JSON.parse(readFileSync(join(repoRoot, 'gemini', 'config.shared.json'), 'utf8'));
  const geminiConfigPath = join(geminiConfigDir, 'config.json');
  let existingGemini = {};
  if (existsSync(geminiConfigPath)) {
    existingGemini = JSON.parse(readFileSync(geminiConfigPath, 'utf8'));
  }
  const nextGemini = {
    ...existingGemini,
    plugins: {
      ...(existingGemini.plugins || {}),
      ...(sharedGeminiConfig.plugins || {}),
    },
  };
  summary.geminiConfigChanged = writeAtomic(geminiConfigPath, `${JSON.stringify(nextGemini, null, 2)}\n`, dryRun);

  const skillsTemplateRaw = readFileSync(join(repoRoot, 'gemini', 'skills.template.json'), 'utf8');
  const renderedGeminiSkills = skillsTemplateRaw.replaceAll('{{AI_AGENT_DIR}}', toPosixPath(aiAgentDir));
  summary.geminiSkillsChanged = writeAtomic(join(geminiConfigDir, 'skills.json'), renderedGeminiSkills, dryRun);
  writeAtomic(join(aiAgentDir, 'Antigravity', '.agents', 'skills.json'), renderedGeminiSkills, dryRun);

  const agySharedPath = join(repoRoot, 'gemini', 'antigravity-settings.shared.json');
  summary.antigravitySettingsChanged = false;
  if (existsSync(agySharedPath)) {
    const agySharedSpec = JSON.parse(readFileSync(agySharedPath, 'utf8'));
    const agySettingsPath = join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    let existingAgy = {};
    let agyReadError = null;
    if (lstatSync(agySettingsPath, { throwIfNoEntry: false })) {
      try {
        const parsed = JSON.parse(readFileSync(agySettingsPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('top-level JSON is not an object');
        }
        existingAgy = parsed;
      } catch (err) {
        agyReadError = formatSafeJsonError(err);
      }
    }
    if (agyReadError) {
      summary.antigravitySettingsError = agyReadError;
    } else {
      const nextAgy = renderAntigravitySettings(existingAgy, agySharedSpec, { homeDir, claudeDir, aiAgentDir });
      summary.antigravitySettingsChanged = writeAtomic(
        agySettingsPath,
        `${JSON.stringify(nextAgy, null, 2)}\n`,
        dryRun,
        { mode: 0o600 },
      );
    }
  }

  // 9. Cindy smart routes (praise-*): a failure is reported in the summary, it does not undo the steps above.
  try {
    summary.modelGroups = applyModelGroups({ repoRoot, device: opts.device, platform, homeDir, dryRun });
  } catch (err) {
    summary.modelGroups = { error: String(err.message || err).slice(0, 200) };
  }

  // 10. Shell rm-guard deployment & startup file managed source block.
  summary.rmGuard = applyRmGuard({ repoRoot, homeDir, claudeDir, platform, device: opts.device, dryRun });

  // 11. Shell gh-body-guard: same deployment, its own managed block after the rm-guard one.
  summary.ghBodyGuard = applyGhBodyGuard({ repoRoot, homeDir, claudeDir, platform, device: opts.device, dryRun });

  // 12. Shell git-guard (git commit/push --no-verify, PREFLIGHT_SKIP): its own managed block after the gh one.
  summary.gitGuard = applyGitGuard({ repoRoot, homeDir, claudeDir, platform, device: opts.device, dryRun });

  // 13. Export BASH_ENV -> ~/.bashenv so non-interactive `bash -c` loads guards on macOS and SG Linux hosts.
  summary.bashEnv = applyBashEnv({ homeDir, platform, device: opts.device, dryRun });

  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const asJson = args.includes('--json');
  const deviceIdx = args.indexOf('--device');
  const device = deviceIdx >= 0 ? args[deviceIdx + 1] : undefined;
  const skipClaudeMd = args.includes('--skip-claude-md');
  const sourceIdx = args.indexOf('--skills-source');
  const skillsSource = sourceIdx >= 0 ? args[sourceIdx + 1] : undefined;
  const res = applyHarnessLive({ dryRun, device, skipClaudeMd, skillsSource });
  if (asJson) {
    console.log(JSON.stringify(res));
  } else {
    console.log(
      `[apply-harness-live] platform=${res.platform} dryRun=${res.dryRun} skeletonUpdated=${res.skeletonUpdated} claudeFilesUpdated=${res.claudeFilesUpdated} claudeSettingsChanged=${res.claudeSettingsChanged} codexConfigChanged=${res.codexConfigChanged} piSettingsChanged=${res.piSettingsChanged} geminiSkillsChanged=${res.geminiSkillsChanged} agentsSkillLinks=${res.agentsSkillLinks} modelGroups=${JSON.stringify(res.modelGroups)}`,
    );
  }
}
