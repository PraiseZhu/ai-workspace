// zsh-pitfall-guard.js 回归测试
//
// 跑法：node ~/AI-Agent/Claude/capabilities/source/hooks/zsh-pitfall-guard.test.mjs
// 退出码 0 = 全过。改 hook 后必须重跑（运行时副本在 ~/.claude/scripts/hooks/，两边都要同步）。
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HOOK = fileURLToPath(new URL('./zsh-pitfall-guard.js', import.meta.url));
const { check } = createRequire(import.meta.url)(HOOK);

let failed = 0;
function expect(desc, command, blocked) {
  const got = check(command) !== null;
  if (got !== blocked) { failed += 1; console.log(`FAIL ${desc}: 期望${blocked ? '拦' : '放'}，实际${got ? '拦' : '放'} | ${command}`); }
  else console.log(`ok   ${desc}`);
}

// 该拦：两次真实事故
expect('$H:src 路径修饰符（2026-11-17 事故）', 'git show $H:src/canvas/a.ts', true);
expect('echo ======（2026-11-18 事故）', 'grep x f; echo ======; sed -n 1p f', true);
expect('双引号里的 $X:t 也会展开', 'echo "$FILE:t"', true);
expect('=命令 参数', 'ls =node', true);

// 该放
expect('${H}:src 写法', 'git show ${H}:src/canvas/a.ts', false);
expect('单引号里原样', "echo '$H:src' '======'", false);
expect('[[ == ]] 比较', '[[ "$a" == "b" ]] && echo yes', false);
expect('赋值 a=b', 'A=1 node x.js --opt=value', false);
expect('端口 $HOST:8080', 'curl http://$HOST:8080/x', false);
expect('带引号定界符的 heredoc 正文不查', "cat > f <<'EOF'\necho $H:src ======\nEOF\necho done", false);
expect('注释里不查', 'ls # see $H:src', false);
expect('放行开关', 'ZSH_GUARD_OVERRIDE=1 git show $H:src/a.ts', false);
expect('${!x} 之类不误伤', 'echo ${#arr[@]}:x', false);

// 端到端：从 stdin 读 hook 输入，拦截时输出 deny
const out = execFileSync('node', [HOOK], { input: JSON.stringify({ tool_name: 'mcp__cindy_exec__Bash', tool_input: { command: 'git show $H:src/a.ts' } }), encoding: 'utf8' });
const decision = JSON.parse(out).hookSpecificOutput?.permissionDecision;
if (decision !== 'deny') { failed += 1; console.log(`FAIL 端到端：期望 deny，实际 ${decision}`); } else console.log('ok   端到端 deny');
const quiet = execFileSync('node', [HOOK], { input: JSON.stringify({ tool_input: { command: 'git status' } }), encoding: 'utf8' });
if (quiet.trim() !== '') { failed += 1; console.log('FAIL 端到端：正常命令不该有输出'); } else console.log('ok   端到端放行无输出');

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
