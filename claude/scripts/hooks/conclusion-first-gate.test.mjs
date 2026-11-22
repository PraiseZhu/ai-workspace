// conclusion-first-gate.js 回归测试
//
// 跑法:
//   node ~/.claude/scripts/hooks/conclusion-first-gate.test.mjs
// 退出码 0 = 全过。改 hook 后必须重跑。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HOOK = fileURLToPath(new URL('./conclusion-first-gate.js', import.meta.url));
const { extractFirstParagraph, findJargon } = createRequire(import.meta.url)(HOOK);
// marker 写进临时 HOME，不碰真实 ~/.claude/state
const home = mkdtempSync(join(tmpdir(), 'conclusion-first-gate-'));
const filler = '后面是细节说明，凑够一百个字，让短回复白名单不生效。'.repeat(6);

let failed = 0;
let n = 0;
function expect(desc, response, blocked) {
  n += 1;
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: `t${n}`, assistant_response: response }),
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
  const out = r.stdout.trim();
  const ok = blocked ? out.includes('"block"') : out === '';
  if (!ok) failed += 1;
  console.log(`${ok ? '✔' : '✖'} ${desc}${ok ? '' : `（得到：${out || '放行'}）`}`);
}

// 首段堆内部标识（本会话被追问「说人话」的写法）
expect('哈希 + SC 编号拦', `#1858 已合并（a41165d5c），SC6 通过。\n\n${filler}`, true);
expect('两个反引号路径拦', `改了 \`scripts/product-rules/check.mjs\` 和 \`docs/pr/1858/qa.md\`。\n\n${filler}`, true);
expect('key= 加哈希拦', `key=634b3e00e61a 已转 #1941，head 492e3cd96。\n\n${filler}`, true);
// 放行
expect('只有 PR 号放行', `#1945 验收通过，我已回执行会话「通过」，它会自己转正式。\n\n${filler}`, false);
expect('一个路径放行', `改好了 \`conclusion-first.md\`，下次回复首段会被检查。\n\n${filler}`, false);
expect('标识都在后文放行', `两个都派出去了，已经开工。\n\nSC1 a41165d5c key=abc 在第二段。${filler}`, false);
expect('开头代码块里的哈希不算', `\`\`\`\na41165d5c SC1 SC2\n\`\`\`\n两个子 issue 都派出去了。\n\n${filler}`, false);
expect('过程叙述照旧拦', `让我先看一下。\n\n${filler}`, true);

// 函数级
const para = extractFirstParagraph('\n\n第一段 a41165d5c\n还是第一段 SC3\n\n第二段 SC9');
if (para !== '第一段 a41165d5c\n还是第一段 SC3') { failed += 1; console.log(`✖ 第一段取错：${para}`); } else console.log('✔ 第一段只取到第一个空行');
const words = findJargon('deadbeef 和 1234567 都不是哈希，abc1234 是');
if (words.length !== 1 || words[0].text !== 'abc1234') { failed += 1; console.log(`✖ 哈希识别错：${JSON.stringify(words)}`); } else console.log('✔ 纯字母、纯数字不算哈希');

rmSync(home, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
