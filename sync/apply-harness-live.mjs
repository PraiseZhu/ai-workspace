#!/usr/bin/env node
/**
 * apply-harness-live.mjs — Cross-platform (macOS + Windows) idempotent harness installer.
 *
 * Applies the canonical Golden Standard from `Project ClaudeHome` into:
 *   1) <AI_AGENT_ROOT> skeleton & global-rules
 *   2) ~/.claude (symlinks, rules, rules-lib, hooks, scripts, agents, commands, templates, non-destructive settings.json merge)
 *   3) ~/.codex (AGENTS.md symlink, codex-skills sync, non-destructive config.toml shared preferences merge)
 *   4) ~/.pi/agent (AGENTS.md symlink, non-destructive settings.json merge)
 *   5) ~/.gemini/config (config.json plugins merge, OS-adapted skills.json)
 *   6) ~/.agents/skills (per-skill symlinks to Claude shared skills, zero broken links)
 *   7) Cindy smart routes `praise-*` in this device's model-groups.json (apply-model-groups.mjs)
 *
 * Strictly NEVER reads, prints, deletes, or overwrites credentials, tokens, env vars, auth.json, or session logs.
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { applyModelGroups } from './apply-model-groups.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(HERE, '..');

export const CAPABILITIES_SOURCE = 'Claude/capabilities/source';
export const GATEWAY_SKIPPED_CLAUDE_ENTRIES = ['CLAUDE.md', 'rules'];
export const GATEWAY_RULE_BACKUP_SUFFIX = 'bak-20261203';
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

function writeAtomic(targetPath, content, dryRun = false) {
  if (existsSync(targetPath)) {
    try {
      const st = lstatSync(targetPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        const cur = readFileSync(targetPath);
        const nextBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        if (cur.equals(nextBuf)) return false;
      }
    } catch {
      // fall through
    }
  }
  if (dryRun) return true;
  mkdirSync(dirname(targetPath), { recursive: true });
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || st.isDirectory()) {
      rmSync(targetPath, { recursive: true, force: true });
    }
  } catch {
    // target does not exist
  }
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content);
  renameSync(tmp, targetPath);
  return true;
}

function nextNonCollidingBackupPath(basePath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${basePath}.bak-pre-symlink-${stamp}`;
  let idx = 1;
  while (lstatSync(candidate, { throwIfNoEntry: false })) {
    candidate = `${basePath}.bak-pre-symlink-${stamp}-${idx++}`;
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

// Files this repo used to install into ~/.claude but has since deleted. The shared dirs other than rules/
// rules-lib are not exact mirrors (they keep machine-local files), so retired files are removed by name.
export const RETIRED_CLAUDE_FILES = [
  'commands/model-route.md', // routing.json era, replaced by smart routes (PraiseZhu/ai-workspace#56)
  'scripts/hooks/pre-agent-model-route.js', // renamed to pre-agent-model-tier.js (#56)
  // PraiseZhu/ai-workspace#65
  'agents/keel-node.md',
  'scripts/hooks/jev-trigger.js',
  'scripts/hooks/jev-subagent-context.js',
];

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

  // Merge permissions.deny without touching allow / env / credentials
  out.permissions = out.permissions && typeof out.permissions === 'object' ? { ...out.permissions } : {};
  const existingDeny = Array.isArray(out.permissions.deny) ? [...out.permissions.deny] : [];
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

export function mergeCodexConfigToml(existingToml, sharedSpec) {
  const topLevel = sharedSpec.topLevel || {};
  const features = sharedSpec.features || {};
  const formatVal = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

  const lines = existingToml ? existingToml.split(/\r?\n/) : [];
  const seenTop = new Set();
  const seenFeatures = new Set();

  let currentSection = '';
  let firstSectionIdx = -1;
  let featuresSectionEndIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const secMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (secMatch) {
      if (firstSectionIdx === -1) firstSectionIdx = i;
      currentSection = secMatch[1].trim();
      if (currentSection === 'features') featuresSectionEndIdx = i + 1;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) {
      if (currentSection === 'features') featuresSectionEndIdx = i + 1;
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_-]+)\s*=/.exec(trimmed);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    if (currentSection === '' && Object.prototype.hasOwnProperty.call(topLevel, key)) {
      lines[i] = `${key} = ${formatVal(topLevel[key])}`;
      seenTop.add(key);
    } else if (currentSection === 'features' && Object.prototype.hasOwnProperty.call(features, key)) {
      lines[i] = `${key} = ${formatVal(features[key])}`;
      seenFeatures.add(key);
      featuresSectionEndIdx = i + 1;
    } else if (currentSection === 'features') {
      featuresSectionEndIdx = i + 1;
    }
  }

  const missingTopLines = Object.entries(topLevel)
    .filter(([k]) => !seenTop.has(k))
    .map(([k, v]) => `${k} = ${formatVal(v)}`);

  if (missingTopLines.length > 0) {
    const insertAt = firstSectionIdx === -1 ? lines.length : firstSectionIdx;
    lines.splice(insertAt, 0, ...missingTopLines, '');
    if (featuresSectionEndIdx !== -1 && insertAt <= featuresSectionEndIdx) {
      featuresSectionEndIdx += missingTopLines.length + 1;
    }
  }

  const missingFeatureLines = Object.entries(features)
    .filter(([k]) => !seenFeatures.has(k))
    .map(([k, v]) => `${k} = ${formatVal(v)}`);

  if (missingFeatureLines.length > 0) {
    if (featuresSectionEndIdx !== -1) {
      lines.splice(featuresSectionEndIdx, 0, ...missingFeatureLines);
    } else {
      if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
      lines.push('[features]', ...missingFeatureLines, '');
    }
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

function moveAsideEntry(entryPath, suffix, { dryRun = false } = {}) {
  const st = lstatSync(entryPath, { throwIfNoEntry: false });
  if (!st) return { action: 'absent', path: entryPath };
  let backupPath = `${entryPath}.${suffix}`;
  if (lstatSync(backupPath, { throwIfNoEntry: false })) {
    backupPath = `${entryPath}.${suffix}-${Date.now()}-${process.pid}`;
  }
  if (dryRun) return { action: 'would-backup', path: entryPath, backupPath };
  renameSync(entryPath, backupPath);
  return { action: 'backed-up', path: entryPath, backupPath };
}

export function applyHarnessLive(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const skipClaudeRules = Boolean(opts.skipClaudeRules);
  const paths = detectPaths(opts);
  const { platform, homeDir, aiAgentDir, repoRoot, claudeDir, codexDir, piAgentDir, geminiConfigDir, agentsSkillsDir } =
    paths;

  const summary = {
    platform,
    aiAgentDir,
    repoRoot,
    dryRun,
    skipClaudeRules,
    skeletonUpdated: 0,
    globalRulesUpdated: 0,
    links: [],
    claudeRuleBackups: [],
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

  const ruleLinks = [
    ...(skipClaudeRules ? [] : [[join(globalRulesDst, 'CLAUDE.md'), join(claudeDir, 'CLAUDE.md')]]),
    [join(globalRulesDst, 'claude-AGENTS.md'), join(claudeDir, 'AGENTS.md')],
    [join(globalRulesDst, 'codex-AGENTS.md'), join(codexDir, 'AGENTS.md')],
    [join(globalRulesDst, 'pi-AGENTS.md'), join(piAgentDir, 'AGENTS.md')],
    [antigravityTarget, geminiAgentsPath],
  ];
  for (const [target, link] of ruleLinks) {
    summary.links.push(ensureSymlinkOrCopy(target, link, { platform, isDir: false, dryRun }));
  }
  writeAtomic(geminiPointerPath, geminiPointerMd, dryRun);

  // 3. Skills symlinks (Project Skills -> claude-active -> ~/.claude/skills -> ~/.agents/skills/*)
  const projectSkillsDir = join(aiAgentDir, 'Claude', 'projects', 'Project Skills', 'skills');
  const claudeActiveLink = join(aiAgentDir, 'Claude', 'capabilities', 'source', 'skills', 'claude-active');
  const claudeSkillsLink = join(claudeDir, 'skills');
  if (existsSync(projectSkillsDir)) {
    summary.links.push(
      ensureSymlinkOrCopy(projectSkillsDir, claudeActiveLink, { platform, isDir: true, dryRun, backupRealDir: true }),
    );
    summary.links.push(
      ensureSymlinkOrCopy(claudeActiveLink, claudeSkillsLink, { platform, isDir: true, dryRun, backupRealDir: true }),
    );

    if (!dryRun) mkdirSync(agentsSkillsDir, { recursive: true });
    const skillDirs = readdirSync(projectSkillsDir, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && !d.name.startsWith('.'),
    );
    const validSkillNames = new Set(skillDirs.map((d) => d.name));

    if (existsSync(agentsSkillsDir)) {
      for (const entry of readdirSync(agentsSkillsDir, { withFileTypes: true })) {
        const entryPath = join(agentsSkillsDir, entry.name);
        try {
          const st = lstatSync(entryPath);
          if (st.isSymbolicLink() && !existsSync(entryPath)) {
            if (!dryRun) unlinkSync(entryPath);
          }
        } catch {
          // ignore
        }
      }
    }
    for (const name of validSkillNames) {
      ensureSymlinkOrCopy(join(claudeSkillsLink, name), join(agentsSkillsDir, name), {
        platform,
        isDir: true,
        dryRun,
      });
      summary.agentsSkillLinks += 1;
    }
  }

  // Sync codex-skills from Project Skills
  const codexSkillsSrc = join(aiAgentDir, 'Claude', 'projects', 'Project Skills', 'codex-skills');
  if (existsSync(codexSkillsSrc)) {
    syncDirFiles(codexSkillsSrc, join(codexDir, 'skills'), { dryRun, mirrorDeleteExact: false });
  }

  // 4. ~/.claude shared directories + mirror rules/rules-lib/hooks to capabilities/source
  for (const sub of ['rules', 'rules-lib', 'hooks', 'scripts', 'agents', 'commands', 'templates', 'statusline-bridge']) {
    const src = join(repoRoot, 'claude', sub);
    if (!existsSync(src)) continue;
    const exactMirror = sub === 'rules' || sub === 'rules-lib';
    if (!(skipClaudeRules && sub === 'rules')) {
      const res = syncDirFiles(src, join(claudeDir, sub), { dryRun, mirrorDeleteExact: exactMirror });
      summary.claudeFilesUpdated += res.updated;
    }
    if (sub === 'rules' || sub === 'rules-lib') {
      syncDirFiles(src, join(aiAgentDir, 'Claude', 'capabilities', 'source', sub), {
        dryRun,
        mirrorDeleteExact: true,
      });
    }
  }
  if (skipClaudeRules) {
    for (const entry of GATEWAY_SKIPPED_CLAUDE_ENTRIES) {
      summary.claudeRuleBackups.push(
        moveAsideEntry(join(claudeDir, entry), GATEWAY_RULE_BACKUP_SUFFIX, { dryRun }),
      );
    }
  }
  summary.retiredClaudeFilesRemoved = [];
  for (const rel of RETIRED_CLAUDE_FILES) {
    const target = join(claudeDir, ...rel.split('/'));
    if (!existsSync(target)) continue;
    if (!dryRun) rmSync(target, { force: true });
    summary.retiredClaudeFilesRemoved.push(rel);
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
  );

  // 6. Non-destructive ~/.codex/config.toml merge
  const sharedCodexSpec = JSON.parse(readFileSync(join(repoRoot, 'codex', 'config.shared.json'), 'utf8'));
  const codexConfigPath = join(codexDir, 'config.toml');
  const existingToml = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : '';
  const nextToml = mergeCodexConfigToml(existingToml, sharedCodexSpec);
  summary.codexConfigChanged = writeAtomic(codexConfigPath, nextToml, dryRun);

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

  // 9. Cindy smart routes (praise-*): a failure is reported in the summary, it does not undo the steps above.
  try {
    summary.modelGroups = applyModelGroups({ repoRoot, device: opts.device, platform, homeDir, dryRun });
  } catch (err) {
    summary.modelGroups = { error: String(err.message || err).slice(0, 200) };
  }

  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const asJson = args.includes('--json');
  const skipClaudeRules = args.includes('--skip-claude-rules');
  const deviceIdx = args.indexOf('--device');
  const device = deviceIdx >= 0 ? args[deviceIdx + 1] : undefined;
  const res = applyHarnessLive({ dryRun, device, skipClaudeRules });
  if (asJson) {
    console.log(JSON.stringify(res));
  } else {
    console.log(
      `[apply-harness-live] platform=${res.platform} dryRun=${res.dryRun} skeletonUpdated=${res.skeletonUpdated} claudeFilesUpdated=${res.claudeFilesUpdated} claudeSettingsChanged=${res.claudeSettingsChanged} codexConfigChanged=${res.codexConfigChanged} piSettingsChanged=${res.piSettingsChanged} geminiSkillsChanged=${res.geminiSkillsChanged} agentsSkillLinks=${res.agentsSkillLinks} modelGroups=${JSON.stringify(res.modelGroups)}`,
    );
  }
}
