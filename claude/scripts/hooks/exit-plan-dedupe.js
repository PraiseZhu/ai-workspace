'use strict';

// PreToolUse hook on ExitPlanMode
// If the plan text passed to ExitPlanMode is highly similar to a recently
// written plan file, REPLACE tool_input with a summary version.
// Follows the auto-tmux-dev.js pattern: modify input, write full JSON to stdout.

const fs = require('fs');
const path = require('path');
const os = require('os');

const PLANS_DIR = path.join(os.homedir(), '.claude', 'plans');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try { main(); } catch (err) {
    process.stderr.write(`[ExitPlanDedupe] ${err.message}\n`);
  }
});

function main() {
  let input;
  try { input = JSON.parse(raw); } catch { return; }

  const toolInput = input.tool_input || {};

  // ExitPlanMode uses allowedPrompts but the plan content may be in different fields
  // Check common field names for plan content
  const planText = toolInput.plan || '';
  if (!planText || planText.length < 200) return;

  const planFile = findRecentPlanFile();
  if (!planFile) return;

  let fileContent;
  try { fileContent = fs.readFileSync(planFile, 'utf8'); } catch { return; }

  if (fileContent.length < 200) return;

  const similarity = computeSimilarity(planText, fileContent);

  if (similarity < 0.6) return;

  // High similarity — rewrite tool_input.plan with summary
  const title = extractTitle(fileContent);
  const criteria = extractCriteria(fileContent);

  const summary = [
    `# ${title}`,
    '',
    `> 完整计划已保存于: \`${planFile}\``,
    '> 审批 UI 不重复展示全文。',
    '',
    '## 验收要点',
    ...criteria.map(c => `- ${c}`),
  ].join('\n');

  process.stderr.write(`[ExitPlanDedupe] Plan file ${path.basename(planFile)} matches ExitPlanMode input (${(similarity * 100).toFixed(0)}%) — replacing plan text with summary\n`);

  // Rewrite input following auto-tmux-dev.js pattern
  input.tool_input.plan = summary;
  process.stdout.write(JSON.stringify(input));
}

function findRecentPlanFile() {
  if (!fs.existsSync(PLANS_DIR)) return null;

  const files = fs.readdirSync(PLANS_DIR)
    .filter(f => f.endsWith('.md'))
    .map(f => {
      const full = path.join(PLANS_DIR, f);
      try {
        const stat = fs.statSync(full);
        return { path: full, mtime: stat.mtimeMs };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);

  // Only consider files modified in the last 10 minutes
  const cutoff = Date.now() - 10 * 60 * 1000;
  const recent = files.find(f => f.mtime > cutoff);
  return recent ? recent.path : null;
}

function computeSimilarity(a, b) {
  const normalize = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const na = normalize(a);
  const nb = normalize(b);

  if (na === nb) return 1.0;

  const trigramsA = new Set();
  const trigramsB = new Set();
  for (let i = 0; i <= na.length - 3; i++) trigramsA.add(na.slice(i, i + 3));
  for (let i = 0; i <= nb.length - 3; i++) trigramsB.add(nb.slice(i, i + 3));

  let intersection = 0;
  for (const t of trigramsA) { if (trigramsB.has(t)) intersection++; }

  const union = trigramsA.size + trigramsB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function extractTitle(content) {
  const match = content.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : 'Untitled Plan';
}

function extractCriteria(content) {
  const lines = content.split('\n');
  const criteria = [];

  let inCriteria = false;
  for (const line of lines) {
    if (/验收|成功标准|acceptance|criteria|success/i.test(line) && (/^#{1,3}\s/.test(line) || /^成功标准[：:]/.test(line.trim()))) {
      inCriteria = true;
      continue;
    }
    if (inCriteria && /^#{1,3}\s/.test(line)) break;
    if (inCriteria && /^[-*]\s/.test(line.trim())) {
      criteria.push(line.trim().replace(/^[-*]\s+/, ''));
      if (criteria.length >= 5) break;
    }
  }

  if (criteria.length === 0) {
    for (const line of lines) {
      if (/^[-*]\s/.test(line.trim())) {
        criteria.push(line.trim().replace(/^[-*]\s+/, ''));
        if (criteria.length >= 3) break;
      }
    }
  }

  return criteria.length > 0 ? criteria : ['（未提取到验收要点，请参阅完整计划文件）'];
}
