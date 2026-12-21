import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderClaudeSettings } from '../sync/apply-harness-live.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));

test('claude/settings.shared.json uses valid tilde/double-slash deny rules, includes Edit credential locks without Write, and sets CLAUDE_CODE_THRIFTY_SONIC', () => {
  const spec = JSON.parse(readFileSync(join(repo, 'claude/settings.shared.json'), 'utf8'));
  const deny = spec.permissionsDenyShared || [];
  assert.equal(spec.envDefaults?.CLAUDE_CODE_THRIFTY_SONIC, '0', 'missing envDefaults.CLAUDE_CODE_THRIFTY_SONIC="0"');

  const expectedCredentialPaths = [
    '**/.env',
    '**/.env.*',
    '**/*.key',
    '**/*.pem',
    '~/.ssh/id_*',
    '~/.ssh/*_key*',
    '~/.ssh/cindy*',
    '~/.gnupg/**',
    '~/.aws/**',
    '~/.codex/auth.json*',
    '~/.claude/.credentials.json*',
    '~/.claude/cindy-long-lived-token*',
    '~/.claude-cindy-*/.credentials.json*',
    '~/.claude-cindy-*/cindy-long-lived-token*',
    '~/.claude-cindy-*/**',
    '~/.config/agent-secret*/**',
    '~/.config/sops/**',
    '~/.local/share/devin/credentials.toml',
    '//root/.ssh/**',
  ];
  for (const credPath of expectedCredentialPaths) {
    assert.ok(deny.includes(`Read(${credPath})`), `missing credential Read deny: ${credPath}`);
    assert.ok(deny.includes(`Edit(${credPath})`), `missing credential Edit deny: ${credPath}`);
  }
  for (const rule of deny) {
    assert.equal(rule.startsWith('Write('), false, `claude doctor rejects Write(...) rules: ${rule}`);
    assert.doesNotMatch(
      rule,
      /^(?:Read|Edit|Write)\((?:\/Users\/|\/home\/|\/root\/|\{\{HOME\}\}\/|\/\*\*\/|\/\.claude\/)/,
      `broken single-slash deny rule: ${rule}`,
    );
  }
});

test('gemini/antigravity-settings.shared.json exists and locks Claude/agent-secret credentials', () => {
  const spec = JSON.parse(readFileSync(join(repo, 'gemini/antigravity-settings.shared.json'), 'utf8'));
  const deny = spec.permissionsDenyShared || [];
  assert.ok(deny.includes('Read(~/.claude/cindy-long-lived-token*)'));
  assert.ok(deny.includes('Read(~/.claude-cindy-*/.credentials.json*)'));
  assert.ok(deny.includes('Read(~/.claude-cindy-*/cindy-long-lived-token*)'));
  assert.ok(deny.includes('Read(~/.claude-cindy-*/**)'));
  assert.ok(deny.includes('Read(~/.config/agent-secret*/**)'));
});

test('mounted hooks in claude/settings.shared.json converge to <= 18 hard guardrails, drop retired/wrapper hooks, and keep token-optimizer auto-toggle', () => {
  const spec = JSON.parse(readFileSync(join(repo, 'claude/settings.shared.json'), 'utf8'));
  const retired = [
    // #415 deleted retired hook scripts; keep the two test-referenced legacy shims unmounted
    'run-with-flags.js',
    'suggest-compact.js',
  ];
  const mountedScriptHooks = new Set();
  let nonTokenOptimizerCount = 0;
  let tokenOptimizerCount = 0;
  for (const [eventName, groups] of Object.entries(spec.hooks || {})) {
    for (const group of groups) {
      const isTokenOptimizer = Boolean(group.requiresTokenOptimizer);
      for (const h of group.hooks || []) {
        const cmd = String(h.command || '');
        if (isTokenOptimizer) {
          tokenOptimizerCount += 1;
        } else {
          nonTokenOptimizerCount += 1;
          const maxSeconds = h.async === true ? 25 : 10;
          assert.ok(
            typeof h.timeout === 'number' && h.timeout >= 1 && h.timeout <= maxSeconds,
            `hard-guardrail hook must have a bounded second-scale timeout 1..${maxSeconds}s (${eventName}: ${cmd} -> ${h.timeout})`,
          );
          if (cmd.includes('post-bash-pr-created.js')) {
            assert.equal(h.async, true, 'post-bash-pr-created.js must run async to avoid blocking the tool loop');
            assert.ok(
              h.timeout >= 20,
              `post-bash-pr-created.js timeout (${h.timeout}s) must cover its 5s SQLite + 15s watch.py add budget`,
            );
          }
        }
        for (const r of retired) {
          assert.equal(cmd.includes(r), false, `retired hook still mounted in ${eventName}: ${r}`);
        }
        if (h.timeout !== undefined) {
          assert.ok(
            typeof h.timeout === 'number' && h.timeout >= 1 && h.timeout <= 300,
            `hook timeout must be in 1..300 seconds (${eventName}: ${cmd} -> ${h.timeout})`,
          );
        }
        const m = cmd.match(/\{\{CLAUDE_DIR\}\}\/((?:scripts\/hooks|hooks)\/[A-Za-z0-9._-]+)/);
        if (m) {
          if (m[1].startsWith('scripts/hooks/')) {
            mountedScriptHooks.add(m[1].slice('scripts/hooks/'.length));
          }
          const target = join(repo, 'claude', m[1]);
          assert.ok(existsSync(target), `mounted hook missing from repo: claude/${m[1]}`);
          const body = readFileSync(target, 'utf8');
          assert.doesNotMatch(body, /(?<![A-Za-z]:)\/Users\/praise/, `hardcoded macOS home path in claude/${m[1]}`);
        }
      }
    }
  }
  const allowedUnmountedHooks = new Set(retired);
  const walkHooks = (dir, prefix = '') => {
    const found = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        found.push(...walkHooks(join(dir, entry.name), rel));
      } else {
        found.push(rel);
      }
    }
    return found;
  };
  for (const rel of walkHooks(join(repo, 'claude/scripts/hooks'))) {
    if (rel.endsWith('.test.mjs') || rel.endsWith('.test.js')) continue;
    assert.ok(
      mountedScriptHooks.has(rel) || allowedUnmountedHooks.has(rel),
      `unmounted dead hook found in claude/scripts/hooks: ${rel}`,
    );
  }
  assert.ok(nonTokenOptimizerCount <= 18, `expected <= 18 non-token-optimizer hooks, got ${nonTokenOptimizerCount}`);
  assert.ok(nonTokenOptimizerCount >= 10, `expected core hard guardrails preserved, got ${nonTokenOptimizerCount}`);
  assert.ok(tokenOptimizerCount > 0, 'token-optimizer hooks must remain defined with requiresTokenOptimizer');

  // Verify token-optimizer auto-toggle via renderClaudeSettings
  const baseOpts = { platform: 'darwin', homeDir: '/tmp/home', claudeDir: '/tmp/home/.claude', aiAgentDir: '/tmp/home/AI-Agent' };
  const withoutTo = renderClaudeSettings({}, spec, { ...baseOpts, hasTokenOptimizer: false });
  const withTo = renderClaudeSettings({}, spec, { ...baseOpts, hasTokenOptimizer: true });
  const countCmds = (s) => Object.values(s.hooks || {}).flat().flatMap((g) => g.hooks || []).map((h) => h.command);
  assert.equal(countCmds(withoutTo).some((c) => c.includes('token-optimizer')), false);
  assert.equal(countCmds(withTo).some((c) => c.includes('token-optimizer')), true);
});

test('block-no-verify-scoped.mjs is self-contained and passes self-test', () => {
  const hookPath = join(repo, 'claude/hooks/block-no-verify-scoped.mjs');
  const body = readFileSync(hookPath, 'utf8');
  assert.equal(body.includes('/Users/praise'), false);
  const out = execFileSync(process.execPath, [hookPath, '--self-test'], { encoding: 'utf8' });
  assert.match(out, /ALL \d+ PASSED/);
});

test('git-safe-commit.sh defaults to PraiseZhu noreply identity and forbids company email', () => {
  const body = readFileSync(join(repo, 'claude/scripts/lib/git-safe-commit.sh'), 'utf8');
  const emails = body.match(/(?<![A-Za-z0-9._%+])[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  assert.equal(emails.every((e) => e === '290989140+PraiseZhu@users.noreply.github.com'), true);
  assert.equal(/GIT_(?:AUTHOR|COMMITTER)_NAME="\$\{GIT_(?:AUTHOR|COMMITTER)_NAME:-PraiseZhu\}"/.test(body), true);
  assert.ok(body.includes('290989140+PraiseZhu@users.noreply.github.com'));
});

test('retired hooks/hooks.json has no remaining command/script references', () => {
  assert.equal(existsSync(join(repo, 'claude/hooks/hooks.json')), false);
  assert.equal(existsSync(join(repo, 'claude/commands/harness-audit.md')), false);
  for (const entry of readdirSync(join(repo, 'claude/commands'), { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const body = readFileSync(join(repo, 'claude/commands', entry.name), 'utf8');
    assert.equal(body.includes('hooks/hooks.json'), false, `claude/commands/${entry.name} still references hooks/hooks.json`);
  }
  const vh = readFileSync(join(repo, 'claude/scripts/verify-hook-passthrough-fix.sh'), 'utf8');
  assert.equal(vh.includes('hooks/hooks.json'), false);
  assert.equal(vh.includes('JSON_COUNT'), false);
});
