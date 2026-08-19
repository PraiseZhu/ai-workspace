#!/usr/bin/env node
// repeat-command-breaker.js 回归测试
//
// 跑法:
//   node capabilities/source/hooks/repeat-command-breaker.test.mjs
//   node ~/.claude/scripts/hooks/repeat-command-breaker.test.mjs
// 退出码 0 = 全过。改 hook 后必须重跑。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('./repeat-command-breaker.js', import.meta.url));
const STATE_DIR = mkdtempSync(join(tmpdir(), 'repeat-breaker-'));

function run(payload, extraEnv = {}) {
  try {
    return execFileSync('node', [HOOK], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        REPEAT_COMMAND_BREAKER_STATE_DIR: STATE_DIR,
        REPEAT_COMMAND_BREAKER_LIMIT: extraEnv.REPEAT_COMMAND_BREAKER_LIMIT || '3',
        ...extraEnv,
      },
    });
  } catch (e) {
    return String(e.stdout ?? '');
  }
}

const bash = (cmd, session = 's1') => ({
  tool_name: 'Bash',
  tool_input: { command: cmd },
  session_id: session,
});

let bad = 0;
function check(desc, got, expect) {
  if (got !== expect) {
    bad++;
    console.log(` MISS [期望 ${expect} / 实际 ${got}] ${desc}`);
  } else {
    console.log(`  ok  [${expect}] ${desc}`);
  }
}

try {
  let emptyOut = '';
  try {
    emptyOut = execFileSync('node', [HOOK], {
      input: 'not-json',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, REPEAT_COMMAND_BREAKER_STATE_DIR: STATE_DIR, REPEAT_COMMAND_BREAKER_LIMIT: '3' },
    });
  } catch (e) { emptyOut = String(e.stdout ?? ''); }
  check('非法 JSON fail-open', emptyOut.includes('"deny"') ? 'DENY' : 'ALLOW', 'ALLOW');

  check('第 1 次相同 Bash 放行', run(bash('node refresh-lock.mjs --token t')).includes('"deny"') ? 'DENY' : 'ALLOW', 'ALLOW');
  check('第 2 次相同 Bash 放行', run(bash('node refresh-lock.mjs --token t')).includes('"deny"') ? 'DENY' : 'ALLOW', 'ALLOW');
  check('第 3 次相同 Bash 熔断', run(bash('node refresh-lock.mjs --token t')).includes('"deny"') ? 'DENY' : 'ALLOW', 'DENY');
  check('熔断后继续 deny', run(bash('node refresh-lock.mjs --token t')).includes('"deny"') ? 'DENY' : 'ALLOW', 'DENY');

  check(
    '空白差异视为同一命令',
    run(bash('node   refresh-lock.mjs --token t')).includes('"deny"') ? 'DENY' : 'ALLOW',
    'DENY',
  );

  check(
    '不同命令不共享计数',
    run(bash('git status --short')).includes('"deny"') ? 'DENY' : 'ALLOW',
    'ALLOW',
  );
  check(
    '不同会话不共享计数',
    run(bash('node refresh-lock.mjs --token t', 's2')).includes('"deny"') ? 'DENY' : 'ALLOW',
    'ALLOW',
  );

  const writePayload = {
    tool_name: 'Write',
    tool_input: { file_path: '/tmp/a.md', content: 'x' },
    session_id: 's-write',
  };
  check('Write 第 1 次放行', run(writePayload).includes('"deny"') ? 'DENY' : 'ALLOW', 'ALLOW');
  check('Write 第 2 次放行', run(writePayload).includes('"deny"') ? 'DENY' : 'ALLOW', 'ALLOW');
  check('Write 第 3 次熔断', run(writePayload).includes('"deny"') ? 'DENY' : 'ALLOW', 'DENY');
  check(
    '同文件不同内容不共享计数',
    run({
      tool_name: 'Write',
      tool_input: { file_path: '/tmp/a.md', content: 'y' },
      session_id: 's-write',
    }).includes('"deny"') ? 'DENY' : 'ALLOW',
    'ALLOW',
  );

  check(
    'BYPASS 放行已熔断指纹',
    run(bash('node refresh-lock.mjs --token t'), { REPEAT_COMMAND_BREAKER_BYPASS: '1' }).includes('"deny"') ? 'DENY' : 'ALLOW',
    'ALLOW',
  );

  const blockLog = join(STATE_DIR, 'blocks.jsonl');
  check('熔断写入 blocks.jsonl', existsSync(blockLog) ? 'YES' : 'NO', 'YES');
  if (existsSync(blockLog)) {
    const line = readFileSync(blockLog, 'utf8').trim().split('\n')[0];
    const rec = JSON.parse(line);
    check('block log 含 session', rec.session === 's1' ? 'YES' : 'NO', 'YES');
    check('block log 含 count', rec.count >= 3 ? 'YES' : 'NO', 'YES');
  }

  console.log(`\n========== breaker fixtures: ${bad === 0 ? 'all' : 'some'} passed, ${bad} failed ==========`);
} finally {
  rmSync(STATE_DIR, { recursive: true, force: true });
}

process.exit(bad ? 1 : 0);
