#!/usr/bin/env node
// gh-body-guard.js 回归测试
//
// 跑法:
//   node ~/.claude/scripts/hooks/gh-body-guard.test.mjs
// 退出码 0 = 全过。改 hook 后必须重跑。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HOOK = fileURLToPath(new URL('./gh-body-guard.js', import.meta.url));
const { check } = createRequire(import.meta.url)(HOOK);
const dir = mkdtempSync(join(tmpdir(), 'gh-body-guard-'));
const full = join(dir, 'full.md');
const flat = join(dir, 'flat.md');
const empty = join(dir, 'empty.md');
writeFileSync(full, '## 目标\n\n做事\n');
writeFileSync(flat, '只有一句话\n');
writeFileSync(empty, '  \n');

let failed = 0;
function expect(desc, command, blocked) {
  const why = check(command, dir);
  const ok = blocked ? why !== null : why === null;
  if (!ok) failed += 1;
  console.log(`${ok ? '✔' : '✖'} ${desc}${ok ? '' : `（得到：${why}）`}`);
}

expect('空 --body 拦', 'gh issue edit 1326 -R o/r --body ""', true);
expect('命令替换 --body 拦（#1326 事故形态）', 'gh issue edit 1326 --body "$(python3 gen.py)"', true);
expect('变量 --body 拦', 'gh pr edit 5 -b "$BODY"', true);
expect('单引号里的 $ 不展开，放行', "gh issue create --title t --body 'cost $5'", false);
expect('普通 --body 放行', 'gh issue create --title t --body "短说明"', false);
expect('--body-file - 拦', 'gh issue edit 1 --body-file -', true);
expect('文件还不存在拦', `python3 gen.py > ${join(dir, 'new.md')} && gh issue edit 1 --body-file ${join(dir, 'new.md')}`, true);
expect('空文件拦', `gh issue edit 1 --body-file ${empty}`, true);
expect('edit 时没有二级标题拦', `gh issue edit 1 --body-file ${flat}`, true);
expect('create 时没有二级标题放行', `gh issue create --title t --body-file ${flat}`, false);
expect('完整正文放行', `gh issue edit 1 -F ${full}`, false);
expect('相对路径按 cwd 解析', 'gh pr edit 2 --body-file full.md', false);
expect('只改标题放行', 'gh issue edit 1 --title 新标题', false);
expect('不是 gh issue/pr 放行', 'echo --body ""', false);
expect('开关不能跳过正文门禁', 'GH_BODY_GUARD_OVERRIDE=1 gh issue edit 1 --body ""', true);

expect('正文开关不授予管理员合并', 'GH_BODY_GUARD_OVERRIDE=1 gh pr merge 1 --admin', true);
expect('显式启用管理员合并', 'gh pr merge 1 --admin=true', true);
expect('普通合并', 'gh pr merge 1 --admin=false', false);

for (const command of [
  'gh -R example/app pr merge 1 --admin',
  'gh --repo example/app pr merge 1 --admin',
  'gh pr -R example/app merge 1 --admin',
  'true && env A=1 gh pr --repo=example/app merge 1 "--admin=true"',
  'command gh -Rexample/app pr merge 1 --subject "text ; more" --admin',
  'echo ok | gh pr merge --admin 1',
  '(cd project && gh pr merge 1 --squash --admin)',
  '$(gh pr merge 1 --admin)',
  'gh pr merge 1 \\\n --squash \\\n --admin',
  'gh pr merge 1 -t "fix: a & b" --admin',
  'gh pr merge 1 --admin>result',
  'gh pr merge 1 --admin=1>>result',
  'gh pr merge 1 2>&1 --admin',
  'gh >/dev/null pr merge 1 --admin',
  'gh pr 2>/dev/null merge 1 --admin',
  'env -i gh pr merge 1 --admin',
  'command -p gh pr merge 1 --admin',
  'time gh pr merge 1 --admin',
  ...['bash', 'sh', 'zsh'].map(shell => shell + " -c - 'gh pr merge 1 --admin'"),
  ...['bash -oe pipefail', 'sh -oe errexit'].map(shell => shell + " <<'DOC'\ngh pr merge 1 --admin\nDOC"),
  ...['bash', 'sh'].map(shell => shell + " -oc errexit 'gh pr merge 1 --admin'"),
  '((echo ok); gh pr merge 1 --admin>/dev/null)',
  '((gh pr merge 1 --admin>/dev/null); echo ok)',
  "((echo ok) && bash <<< 'gh pr merge 1 --admin')",
  '(( x = 1 << 2\n )); gh pr merge 1 --admin',
  ...['bash -euo pipefail', 'sh -o errexit', 'bash --norc', 'bash --noprofile --norc',
    'bash --rcfile /dev/null', 'bash --restricted', 'bash -s arg1', 'sh -s -- 1', 'bash +e',
    'timeout -s TERM 5 bash -euo pipefail'].map(cmd => cmd + " <<'SCRIPT'\ngh pr merge 1 --admin\nSCRIPT"),
  "bash <<< 'gh pr merge 1 --admin'",
  "zsh <<< 'gh pr merge 1 --admin'",
  "bash +e -c 'gh pr merge 1 --admin'",
  "sh -o errexit -c 'gh pr merge 1 --admin'",
  'echo $((1 << 2))\ngh pr merge 1 --admin',
  '(( a = 1 << 2 ))\ngh pr merge 1 --admin',
  'if (( 1 << 3 )); then\ngh pr merge 1 --admin\nfi',
  '(( x = 1, x <<= 1 ))\ngh pr merge 1 --admin',
  'if false; then :; else gh pr merge 1 --admin; fi',
  'if false; then :; elif gh pr merge 1 --admin; then :; fi',
  'while gh pr merge 1 --admin; do break; done',
  'until gh pr merge 1 --admin; do break; done',
  'echo 1 | xargs gh pr merge --admin',
  'xargs -n 1 -P 2 gh pr merge 1 --admin',
  'xargs -I {} gh pr merge {} --admin',
  'zsh -o errexit -c "gh pr merge 1 --admin"',
  'bash -O extglob -ec "gh pr merge 1 --admin"',
  '{ gh pr merge 1 --admin; }',
  'timeout 5 gh pr merge 1 --admin',
  'timeout -k 2s --signal TERM 5s gh pr merge 1 --admin',
  'env A=1 /usr/bin/nohup nice -n 5 gh pr merge 1 --admin',
  'nice gh pr merge 1 --admin',
  'nohup gh pr merge 1 --admin',
  'cat <<DOC\n$(gh pr merge 1 --admin)\nDOC',
  "cat <<'DOC'\ngh pr merge 1 --admin\nDOC\ngh pr merge 2 --admin",
  "sh <<'SCRIPT'\ngh pr merge 1 --admin\nSCRIPT",
  "<<'DOC' bash -s\ngh pr merge 1 --admin\nDOC",
  'gh pr merge 1 --admin <<DOC\ntext\nDOC',
  'sudo -u example gh pr merge 1 --admin',
  'sh -c "gh pr merge 1 --admin"',
  'echo "$(gh pr merge 1 --admin)"',
  'echo "`gh pr merge 1 --admin`"',
  'gh 2>"file with spaces" pr merge 1 --admin',
]) expect('识别实际管理员命令 ' + command, command, true);
for (const command of [
  'git commit -m "docs: gh pr merge 1 --admin blocked"',
  'grep -rn "gh pr merge 1 --admin" docs',
  'echo gh pr merge 1 --admin',
  'gh pr merge 1 > --admin',
  'command -v gh',
  "bash - /dev/null <<'DOC'\ngh pr merge 1 --admin\nDOC",
  "((echo ok); cat <<'DOC'\ngh pr merge 1 --admin\nDOC\n)",
  "((cat <<'DOC'\ngh pr merge 1 --admin\nDOC\n); echo ok)",
  "bash -c cat <<< 'gh pr merge 1 --admin'",
  "cat <<< 'gh pr merge 1 --admin'",
  "bash file.sh <<'DOC'\ngh pr merge 1 --admin\nDOC",
  "bash -s -- arg <<'DOC'\necho 'gh pr merge 1 --admin'\nDOC",
  'xargs -I {} echo gh pr merge 1 --admin',
  'zsh -o errexit -c "echo gh pr merge 1 --admin"',
  '{ echo gh pr merge 1 --admin; }',
  'echo "{ gh pr merge 1 --admin; }"',
  "sh -c cat <<'DOC'\ngh pr merge 1 --admin\nDOC",
  'timeout 5 echo gh pr merge 1 --admin',
  "cat > doc.md <<'DOC'\ngh pr merge 1 --admin\nDOC",
  'cat <<DOC\ngh pr merge 1 --admin\nDOC',
  "cat <<-'DOC'\n\t$(gh pr merge 1 --admin)\n\tDOC",
  'cat <<"A" <<B\ngh pr merge 1 --admin\nA\ngh pr merge 1 --admin\nB',
  'sh -c "echo gh pr merge 1 --admin"',
  "echo '$(gh pr merge 1 --admin)'",
  'echo "sudo gh pr merge 1 --admin"',
  'echo "a ; gh pr merge 1 --admin ; b"',
  'gh pr merge 1 --subject "use --admin with care"',
  'gh pr merge 1 --body "--admin"',
  'gh -R example/app pr merge 1 --admin=false',
]) expect('普通文本或非管理员命令 ' + command, command, false);

// 端到端：走 stdin 协议，拦截时输出 deny
const out = execFileSync('node', [HOOK], { input: JSON.stringify({ tool_input: { command: 'gh issue edit 1 --body ""' }, cwd: dir }), encoding: 'utf8' });
const denied = JSON.parse(out).hookSpecificOutput?.permissionDecision === 'deny';
if (!denied) failed += 1;
console.log(`${denied ? '✔' : '✖'} stdin 协议输出 deny`);
const pass = execFileSync('node', [HOOK], { input: JSON.stringify({ tool_input: { command: 'ls' } }), encoding: 'utf8' });
if (pass !== '') failed += 1;
console.log(`${pass === '' ? '✔' : '✖'} 无关命令无输出`);

rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} 条失败`); process.exit(1); }
console.log('\n全过');
