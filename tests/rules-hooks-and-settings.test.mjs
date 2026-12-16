import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));

test('claude/settings.shared.json uses valid tilde/double-slash deny rules and includes token locks', () => {
  const spec = JSON.parse(readFileSync(join(repo, 'claude/settings.shared.json'), 'utf8'));
  const deny = spec.permissionsDenyShared || [];
  assert.ok(deny.includes('Read(~/.claude/cindy-long-lived-token*)'), 'missing long-lived token deny');
  assert.ok(deny.includes('Read(~/.claude-cindy-*/.credentials.json*)'), 'missing multi-account credentials deny');
  assert.ok(deny.includes('Read(~/.claude-cindy-*/cindy-long-lived-token*)'), 'missing multi-account token deny');
  assert.ok(deny.includes('Read(~/.claude-cindy-*/**)'), 'missing multi-account dir deny');
  assert.ok(deny.includes('Read(~/.config/agent-secret*/**)'), 'missing agent-secret deny');
  for (const rule of deny) {
    assert.doesNotMatch(
      rule,
      /^Read\((?:\/Users\/|\/home\/|\/root\/|\{\{HOME\}\}\/|\/\*\*\/)/,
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

test('mounted hooks in claude/settings.shared.json exist, have second-scale timeouts, and exclude retired hooks', () => {
  const spec = JSON.parse(readFileSync(join(repo, 'claude/settings.shared.json'), 'utf8'));
  const retired = [
    'glm-fable-paradigm.js',
    'opus-paradigm.js',
    'review-stop-clear.js',
    'review-intent-marker.js',
    'review-stop-guard.js',
    'review-stop-marker.js',
    'review-chain-session-init.js',
    'review-chain-touch-marker.js',
    'review-chain-verify-gate.js',
    'review-writer-required-gate.js',
    'post-taskupdate-todo-sync.js',
    'stop-todo-gate.js',
  ];
  for (const [eventName, groups] of Object.entries(spec.hooks || {})) {
    for (const group of groups) {
      for (const h of group.hooks || []) {
        const cmd = String(h.command || '');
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
          const target = join(repo, 'claude', m[1]);
          assert.ok(existsSync(target), `mounted hook missing from repo: claude/${m[1]}`);
          const body = readFileSync(target, 'utf8');
          assert.doesNotMatch(body, /(?<![A-Za-z]:)\/Users\/praise/, `hardcoded macOS home path in claude/${m[1]}`);
        }
      }
    }
  }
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
  const ha = readFileSync(join(repo, 'claude/commands/harness-audit.md'), 'utf8');
  assert.equal(ha.includes('hooks/hooks.json'), false);
  const vh = readFileSync(join(repo, 'claude/scripts/verify-hook-passthrough-fix.sh'), 'utf8');
  assert.equal(vh.includes('hooks/hooks.json'), false);
  assert.equal(vh.includes('JSON_COUNT'), false);
});
