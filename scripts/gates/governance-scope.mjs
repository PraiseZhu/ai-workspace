// 由受信检出中的 check-pr 调用。只读 Git 对象，不加载候选提交的代码或配置。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const checker = 'skills/approve-exec/scripts/check-pr.mjs';
const policy = 'scripts/gates/governance-scope.mjs';
const installed = new Map([
  [checker, readFileSync(new URL('../../' + checker, import.meta.url))],
  [policy, readFileSync(new URL(import.meta.url))],
]);

export function protectedPath(repo, file, card) {
  // 仓库卡允许顺带更新产品文档，但规则目录内的判据也会约束本次任务。
  const rules = card?.product_rules;
  if (rules && (file === rules.check || file.startsWith(rules.dir + '/'))) return true;
  if (card?.review_rules?.includes(file)) return true;
  if (repo.toLowerCase() === 'praisezhu/review-pr'
    && /^(?:review-pr(?:-auto)?|mivo|tools)\//i.test(file)) return true;
  if (/(^|\/)(AGENTS\.md|CLAUDE\.md|GEMINI\.md|SKILL\.md|CODEOWNERS)$/i.test(file)
    || /^(?:\.github\/(?:workflows|ci)|\.(?:claude|agents|codex)|scripts\/gates|skills|codex-skills|global-rules)\//i.test(file)) return true;
  // 工作台本身的生成源、执行器和验收判据。其他仓同名的业务目录不继承此语义。
  if (repo.toLowerCase() !== 'praisezhu/ai-workspace') return false;
  // CI 由各工具的包清单、测试配置及用例共同决定，不能只保护执行脚本。
  return /^(?:claude|codex|gemini|pi|sync|shell|schemas|scripts|tests|templates|tools\/(?:praise-merge|outcomes|lethe))\//i.test(file)
    || /^workspace-skeleton\/(?:[^/]+\/)*\.workspace-allowlist$/i.test(file)
    || /^(?:package(?:-lock)?\.json|jsconfig\.json|\.gitleaks\.toml)$/i.test(file);
}

function inspectBase({ repo, repoDir, base, head }, paths) {
  if (!repoDir || ![base, head].every(s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s))) return null;
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: repoDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
  try {
    const ancestor = git('merge-base', '--all', base, head).toString().trim();
    if (!/^[a-f0-9]{40}$/.test(ancestor)) return null;
    // 不依赖 GitHub 的改名相似度、分页或同步复核的增量过滤。
    const names = git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ancestor, head, '--');
    for (const name of names.toString().split('\0')) if (name) paths.add(name);
    // 首次引入门禁或检查器与基线不符时，不能用新逻辑给自身出具放行结论。
    if (repo.toLowerCase() !== 'praisezhu/ai-workspace') return ancestor;
    for (const [path, bytes] of installed) {
      if (!git('cat-file', 'blob', ancestor + ':' + path).equals(bytes)) return null;
    }
    return ancestor;
  } catch {
    return null;
  }
}

// approval 只能由受信调用方传入当次仍有效的独立治理决定。没有 CLI、正文或章程回退。
// 它仅证明本次改动范围，不授予任何操作权限，也不能替代原有门禁。
export function governanceScope({ repo, ref, pr, base, head, repoDir, entries, scope, card, approval }) {
  const paths = new Set(entries.flatMap(f => [f.filename, f.previous_filename].filter(Boolean)));
  const ancestor = inspectBase({ repo, repoDir, base, head }, paths);
  const files = [...paths].filter(file => protectedPath(repo, file, card));
  const judgement = [];
  const denied = [];
  for (const file of files) {
    // 任务单只能缩小边界，宽泛路径和附带说明都不能代替明确的治理范围。
    if (!scope.includes(file) || /[*?\[\]]/.test(file)) {
      denied.push(file);
      continue;
    }
    const reasons = [];
    if (!ancestor) reasons.push('无法核实变更前的 Git 基线或检查器版本');
    if (!approval) reasons.push('缺独立核准来源');
    else if (approval.ref !== ref || approval.pr !== pr || approval.head !== head
      || approval.base !== base || (ancestor && approval.ancestor !== ancestor)
      || !Array.isArray(approval.files) || !approval.files.includes(file)) {
      denied.push(file);
      continue;
    }
    if (reasons.length) judgement.push({ kind: 'governance_scope', file, note: '待核：交 lead 逐项判断', reasons });
  }
  return { files, denied, judgement };
}
