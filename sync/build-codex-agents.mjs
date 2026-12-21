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

// 从共用规则拼入 Codex 时剔除的二级标题段。
export const CLAUDE_ONLY_HEADINGS = ['## Claude 专属'];

function readSource(repoRoot, rel) {
  return readFileSync(join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n').trim();
}

export function stripClaudeOnlySections(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let skipping = false;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      if (!skipping) out.push(line);
      continue;
    }

    if (!inFence) {
      if (CLAUDE_ONLY_HEADINGS.includes(line.trimEnd())) {
        skipping = true;
        continue;
      }
      if (skipping && /^#{1,2}\s+\S/.test(line)) {
        skipping = false;
      }
    }

    if (!skipping) out.push(line);
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function listSharedRuleFiles(repoRoot) {
  return readdirSync(join(repoRoot, CLAUDE_RULES_DIR), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && !CLAUDE_ONLY_RULES.has(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function buildCodexAgents(repoRoot) {
  const ruleFiles = listSharedRuleFiles(repoRoot);
  const parts = [
    `<!-- 自动生成，勿手改；由提交钩子或 ${WRITE_COMMAND} 生成 -->`,
    readSource(repoRoot, CODEX_ONLY_SOURCE),
    stripClaudeOnlySections(readSource(repoRoot, SHARED_RULES_SOURCE)),
    ...ruleFiles.map((name) => readSource(repoRoot, `${CLAUDE_RULES_DIR}/${name}`)),
  ];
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
