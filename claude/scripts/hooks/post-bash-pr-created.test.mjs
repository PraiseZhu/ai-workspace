#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HOOK = fileURLToPath(new URL('./post-bash-pr-created.js', import.meta.url));
const { looksLikeCreate, extractPrUrl } = createRequire(import.meta.url)(HOOK);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(
  looksLikeCreate({ tool_name: 'Bash', tool_input: { command: 'gh pr create --title x --body y' } }),
  'gh pr create should match',
);
assert(
  !looksLikeCreate({ tool_name: 'Bash', tool_input: { command: 'gh pr view 1' } }),
  'gh pr view should not match',
);
assert(
  looksLikeCreate({
    tool_name: 'mcp__cindy__ghost_call',
    tool_input: { ghost_id: 'cindy-github', tool: 'call_tool', args: { name: 'create_pull_request' } },
  }),
  'github plugin create_pull_request should match',
);

const url = extractPrUrl({
  tool_name: 'Bash',
  tool_input: { command: 'gh pr create' },
  tool_response: { output: 'https://github.com/makecindy/cindy/pull/3906\n' },
});
assert(url === 'https://github.com/makecindy/cindy/pull/3906', `extract got ${url}`);

const ignore = spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hi' } }),
  encoding: 'utf8',
});
assert(ignore.status === 0, 'non-create must exit 0');
assert(!String(ignore.stderr || '').includes('PR watch'), 'non-create must stay quiet');

console.log('ok');
