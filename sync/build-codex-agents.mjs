// 生成 Codex 的全局规则 global-rules/codex-AGENTS.md（装到 ~/.codex/AGENTS.md）。
// 内容 = Codex 专属部分 + Claude 的共用总规则 + Claude 每次自动加载的规则文件，
// 让 Codex 和 Claude 读同一份共用规则文字，只维护一处。
//
// 用法：
//   node sync/build-codex-agents.mjs --write   重新生成并写入
//   node sync/build-codex-agents.mjs --check   只检查仓里的文件是否最新（默认）
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODEX_ONLY_SOURCE = 'codex/codex-only.md';
export const SHARED_RULES_SOURCE = 'global-rules/CLAUDE.md';
export const CLAUDE_RULES_DIR = 'claude/rules';
export const OUTPUT = 'global-rules/codex-AGENTS.md';
export const WRITE_COMMAND = 'node sync/build-codex-agents.mjs --write';

// 只给 Claude 用、不拼进 Codex 的规则文件，以及 Codex 里对应的规定在哪。
export const CLAUDE_ONLY_RULES = new Map([
  ['agent-dispatch.md', 'Claude 原生子代理按 haiku/sonnet/opus 定档；Codex 子代理按 codex/codex-only.md「默认 Subagent 策略」'],
]);

function readSource(repoRoot, rel) {
  return readFileSync(join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n').trim();
}

export function listSharedRuleFiles(repoRoot) {
  return readdirSync(join(repoRoot, CLAUDE_RULES_DIR), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !CLAUDE_ONLY_RULES.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function buildCodexAgents(repoRoot) {
  const ruleFiles = listSharedRuleFiles(repoRoot);
  const excluded = [...CLAUDE_ONLY_RULES.keys()].map((name) => `\`${name}\``).join('、');
  const parts = [
    `<!-- 本文件由 sync/build-codex-agents.mjs 生成，不要手改。改规则请改源文件，再运行 ${WRITE_COMMAND} -->`,
    '# Codex 全局规则',
    [
      '本文件由三部分拼成，第二、三部分和 Claude 读的是同一份文字：',
      '',
      `1. Codex 专属：源 \`${CODEX_ONLY_SOURCE}\`，只写 Codex 与 Claude 不同的地方，冲突时以它为准。`,
      `2. 共用总规则：源 \`${SHARED_RULES_SOURCE}\`，即 Claude 的 \`~/.claude/CLAUDE.md\`。`,
      `3. 共用规则文件：源 \`${CLAUDE_RULES_DIR}/*.md\`，即 Claude 每次自动加载的 \`~/.claude/rules/*.md\`（不含 Claude 专用的 ${excluded}）。`,
    ].join('\n'),
    `<!-- ===== 第一部分：Codex 专属（${CODEX_ONLY_SOURCE}） ===== -->`,
    readSource(repoRoot, CODEX_ONLY_SOURCE),
    `<!-- ===== 第二部分：共用总规则（${SHARED_RULES_SOURCE}） ===== -->`,
    readSource(repoRoot, SHARED_RULES_SOURCE),
    `<!-- ===== 第三部分：共用规则文件（${CLAUDE_RULES_DIR}/，${ruleFiles.length} 个） ===== -->`,
  ];
  for (const name of ruleFiles) {
    parts.push(`<!-- 源：${CLAUDE_RULES_DIR}/${name} -->`, readSource(repoRoot, `${CLAUDE_RULES_DIR}/${name}`));
  }
  parts.push(`<!-- 生成结束：${CODEX_ONLY_SOURCE} + ${SHARED_RULES_SOURCE} + ${CLAUDE_RULES_DIR}/ 下 ${ruleFiles.length} 个文件 -->`);
  return `${parts.join('\n\n')}\n`;
}

export function checkCodexAgents(repoRoot) {
  const expected = buildCodexAgents(repoRoot);
  let actual = '';
  try {
    actual = readFileSync(join(repoRoot, OUTPUT), 'utf8').replace(/\r\n/g, '\n');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { upToDate: actual === expected, expected };
}

// 按真实路径比较：macOS 的临时目录和带软链的仓库路径不能让 CLI 静默跳过、假装通过。
const isCli = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isCli) {
  const repoRoot = resolve(fileURLToPath(import.meta.url), '..', '..');
  const args = process.argv.slice(2);
  try {
    if (args.includes('--write')) {
      const text = buildCodexAgents(repoRoot);
      writeFileSync(join(repoRoot, OUTPUT), text);
      console.log(`已生成 ${OUTPUT}（${Buffer.byteLength(text)} 字节）`);
    } else {
      const { upToDate } = checkCodexAgents(repoRoot);
      if (upToDate) {
        console.log(`${OUTPUT} 是最新的`);
      } else {
        console.error(`${OUTPUT} 已过期：共用规则或 Codex 专属规则改过，但没有重新生成。请运行 ${WRITE_COMMAND} 后一起提交。`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(`生成失败：${error.message}`);
    process.exitCode = 2;
  }
}
