'use strict';

/**
 * PreToolUse hook: zsh-pitfall-guard.js
 *
 * Mac 上 cindy_exec 的命令由 zsh 执行。拦住两种在 zsh 里会被悄悄改写的写法（全局规则「已知环境坑」）：
 *   1. `$变量:字母`：zsh 把 `:a` `:h` `:t` `:r` `:s` 等当成路径修饰符。例：`git show $H:src/a.ts` 变成对 $H 做 :s 替换，报错。
 *      改成 `${H}:src/a.ts`。
 *   2. 以 `=` 开头的参数：zsh 把 `=word` 展开成命令路径。例：`echo ======` 报 `= not found`。改成加引号 `'======'`。
 * 单引号里的内容、带引号定界符的 heredoc 正文是原样文本，不检查。`[[ a == b ]]` 里的 `==` 不拦。
 *
 * 来源：2026-11-17、11-18 两次踩坑（`git show $H:src/...`、`echo ======`），规则写了也没防住。
 * 放行：命令里写 ZSH_GUARD_OVERRIDE=1。
 * 注册：matcher 要包含 mcp__cindy_exec__Bash（Cindy 里执行命令的工具）和 Bash。
 */

const MAX_STDIN = 512 * 1024;

// helpers

/** 去掉不会被 shell 展开的文本：带引号定界符的 heredoc 正文、单引号字符串、注释。 */
function toExpandable(command) {
  let text = String(command);
  // <<'EOF' / <<"EOF" / <<\EOF 的正文原样，不展开
  text = text.replace(/<<-?\s*(['"]|\\)(\w+)\1?[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, '<<HEREDOC\n');
  // 单引号字符串（zsh 里单引号内不展开；$'...' 也按原样跳过）
  text = text.replace(/\$?'[^']*'/g, "''");
  // 行尾注释
  text = text.replace(/(^|\s)#[^\n]*/g, '$1');
  return text;
}

/** 返回第一个问题的说明；没有问题返回 null。 */
function check(command) {
  if (/\bZSH_GUARD_OVERRIDE=1\b/.test(command)) return null;
  const text = toExpandable(command);
  const mod = text.match(/(?<![\\$])\$([A-Za-z_][A-Za-z0-9_]*):([A-Za-z])/);
  if (mod) {
    return `\`$${mod[1]}:${mod[2]}…\` 在 zsh 里会被当成路径修饰符 :${mod[2]}，结果不是你要的字符串。改成 \`\${${mod[1]}}:${mod[2]}…\`。`;
  }
  // 以 = 开头的独立参数（=word 或 === 等），但不拦 [[ ... == ... ]] 里的 ==
  const eq = text.match(/(?:^|[\s;|&(])(=(?:[A-Za-z_./]|={2,})[^\s;|&)]*)/);
  if (eq) {
    return `参数 \`${eq[1]}\` 以 = 开头，zsh 会把它当成 =命令 展开（报 not found）。给它加引号，例如 '${eq[1]}'。`;
  }
  return null;
}

module.exports = { check, toExpandable };

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { if (raw.length < MAX_STDIN) raw += c; });
  process.stdin.on('end', () => {
    let input = {};
    try { input = JSON.parse(raw); } catch { return; }
    const command = input?.tool_input?.command || '';
    if (!command) return;
    const why = check(command);
    if (!why) return;
    const reason = `[ZshPitfallGuard] ${why}\n确实要这样写时，在命令里加 ZSH_GUARD_OVERRIDE=1。`;
    process.stderr.write(reason + '\n');
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }));
  });
}
