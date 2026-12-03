import assert from 'node:assert/strict';
import test from 'node:test';
import { renderClaudeSettings } from './apply-harness-live.mjs';

const paths = {
  homeDir: '/fixture/home',
  claudeDir: '/fixture/home/.claude',
  aiAgentDir: '/fixture/home/AI-Agent',
};

const retiredHook = {
  type: 'command',
  command: 'node /fixture/home/.claude/hooks/ke' + 'el-stop-gate.js',
};
const codeIslandHook = {
  type: 'command',
  command: 'bash /fixture/home/.claude/hooks/codeisland-hook.sh',
};

test('keeps only CodeIsland when both machine-local hooks are configured', () => {
  const existing = {
    hooks: { Stop: [{ hooks: [retiredHook] }, { hooks: [codeIslandHook] }] },
  };

  const rendered = renderClaudeSettings(existing, { hooks: {} }, paths);

  assert.deepEqual(rendered.hooks, {
    Stop: [{ hooks: [codeIslandHook] }],
  });
  assert.deepEqual(existing.hooks.Stop, [{ hooks: [retiredHook] }, { hooks: [codeIslandHook] }]);
});

test('removes retired hooks from a group that also contains CodeIsland', () => {
  const existing = {
    hooks: {
      Stop: [{ matcher: 'local', hooks: [retiredHook, codeIslandHook] }],
      Notification: [{ hooks: [retiredHook] }],
    },
  };
  const shared = {
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node {{CLAUDE_DIR}}/hooks/shared.js' }] }] },
  };

  const rendered = renderClaudeSettings(existing, shared, paths);

  assert.deepEqual(rendered.hooks, {
    Stop: [
      { hooks: [{ type: 'command', command: 'node /fixture/home/.claude/hooks/shared.js' }] },
      { matcher: 'local', hooks: [codeIslandHook] },
    ],
  });
});
