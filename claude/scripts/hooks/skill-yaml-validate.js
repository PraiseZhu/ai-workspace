#!/usr/bin/env node
// PreToolUse Hook — Skill YAML Frontmatter Auto-Fixer
// When writing to skills/<name>/SKILL.md, auto-fixes missing/invalid frontmatter
// fields instead of blocking. Returns modified content via stdout.
//
// Auto-fix rules:
// - Missing category → default 'workflow'
// - Invalid category → default 'workflow'
// - Missing tools_used → add empty array
// - Missing priority → add 'normal'
// - Missing project → add 'global'
// - Non-standard fields (version, tags) → remove
// - Missing name → derive from directory name
// - Missing description → add placeholder
//
// stdin: JSON { tool_name, tool_input: { file_path, content } }
// exit 0 = allow (stdout = possibly modified JSON)

'use strict';

const ALLOWED_CATEGORIES = [
  'workflow', 'research', 'knowledge', 'integration', 'design',
  'devops', 'personal', 'process', 'prompt-engineering',
];

const REMOVE_FIELDS = ['version', 'tags'];

function parseYamlSimple(yamlStr) {
  const fields = {};
  const lines = yamlStr.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Multi-line value (e.g. description: >-)
    const multiMatch = line.match(/^(\w[\w_]*):\s*(>-?|[|])\s*$/);
    if (multiMatch) {
      const key = multiMatch[1];
      let val = '';
      i++;
      while (i < lines.length && /^\s+/.test(lines[i])) {
        val += (val ? ' ' : '') + lines[i].trim();
        i++;
      }
      fields[key] = val;
      continue;
    }
    // Array field
    const arrKeyMatch = line.match(/^(\w[\w_]*):\s*$/);
    if (arrKeyMatch) {
      const key = arrKeyMatch[1];
      const arr = [];
      i++;
      while (i < lines.length && /^\s+-\s+/.test(lines[i])) {
        arr.push(lines[i].replace(/^\s+-\s+/, '').trim());
        i++;
      }
      fields[key] = arr;
      continue;
    }
    // Inline array
    const inlineArrMatch = line.match(/^(\w[\w_]*):\s*\[(.+)\]\s*$/);
    if (inlineArrMatch) {
      const key = inlineArrMatch[1];
      fields[key] = inlineArrMatch[2].split(',').map(s => s.trim().replace(/['"]/g, ''));
      i++;
      continue;
    }
    // Simple key: value
    const kvMatch = line.match(/^(\w[\w_]*):\s*(.+)$/);
    if (kvMatch) {
      fields[kvMatch[1]] = kvMatch[2].trim();
      i++;
      continue;
    }
    i++;
  }
  return fields;
}

function buildYaml(fields) {
  const lines = [];
  const order = ['name', 'description', 'category', 'priority', 'tools_used', 'project'];
  const written = new Set();

  for (const key of order) {
    if (!(key in fields)) continue;
    written.add(key);
    const val = fields[key];
    if (Array.isArray(val)) {
      lines.push(`${key}:`);
      for (const item of val) {
        lines.push(`  - ${item}`);
      }
    } else if (typeof val === 'string' && val.length > 80) {
      lines.push(`${key}: >-`);
      lines.push(`  ${val}`);
    } else {
      lines.push(`${key}: ${val}`);
    }
  }

  // Write remaining fields not in order (except removed ones)
  for (const key of Object.keys(fields)) {
    if (written.has(key)) continue;
    if (REMOVE_FIELDS.includes(key)) continue;
    const val = fields[key];
    if (Array.isArray(val)) {
      lines.push(`${key}:`);
      for (const item of val) {
        lines.push(`  - ${item}`);
      }
    } else {
      lines.push(`${key}: ${val}`);
    }
  }

  return lines.join('\n');
}

function run(raw) {
  let input;
  try {
    input = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { exitCode: 0 };
  }

  const toolName = String(input?.tool_name || '');
  const filePath = String(input?.tool_input?.file_path || '');

  // Only process skills/*/SKILL.md paths
  if (!/skills\/[^/]+\/SKILL\.md$/.test(filePath)) {
    return { exitCode: 0 };
  }

  // Edit tool — cannot validate partial diff
  if (toolName === 'Edit' || toolName === 'MultiEdit') {
    return { exitCode: 0 };
  }

  const content = String(input?.tool_input?.content || '');

  // No frontmatter at all — can't auto-fix structure, just warn and pass
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    process.stderr.write(`[SKILL-VALIDATE] ⚠️ 缺少 YAML frontmatter，跳过自动修正: ${filePath}\n`);
    return { exitCode: 0 };
  }

  const yamlStr = fmMatch[1];
  const fields = parseYamlSimple(yamlStr);
  const fixes = [];

  // --- Auto-fix fields ---

  // name: derive from directory
  if (!fields.name) {
    const dirMatch = filePath.match(/skills\/([^/]+)\/SKILL\.md$/);
    fields.name = dirMatch ? dirMatch[1] : 'unnamed';
    fixes.push(`name → "${fields.name}"`);
  }

  // description
  if (!fields.description) {
    fields.description = `${fields.name} skill`;
    fixes.push('description → placeholder');
  }

  // category
  if (!fields.category || !ALLOWED_CATEGORIES.includes(fields.category)) {
    const old = fields.category;
    fields.category = 'workflow';
    fixes.push(old ? `category "${old}" → "workflow"` : 'category → "workflow"');
  }

  // priority
  if (!fields.priority || !['high', 'normal', 'low'].includes(fields.priority)) {
    fields.priority = 'normal';
    if (!fixes.some(f => f.startsWith('priority'))) {
      fixes.push('priority → "normal"');
    }
  }

  // tools_used
  if (!fields.tools_used) {
    fields.tools_used = ['Bash', 'Read'];
    fixes.push('tools_used → [Bash, Read]');
  }

  // project
  if (!fields.project) {
    fields.project = 'global';
    fixes.push('project → "global"');
  }

  // Remove non-standard fields
  for (const rm of REMOVE_FIELDS) {
    if (fields[rm]) {
      fixes.push(`removed "${rm}"`);
      delete fields[rm];
    }
  }

  // No fixes needed
  if (fixes.length === 0) {
    return { exitCode: 0 };
  }

  // Rebuild content with fixed frontmatter
  const newYaml = buildYaml(fields);
  const bodyStart = content.indexOf('---', 3);
  const body = bodyStart >= 0 ? content.slice(bodyStart + 3) : '';
  const newContent = `---\n${newYaml}\n---${body}`;

  // Return modified JSON
  const modified = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw));
  modified.tool_input.content = newContent;

  process.stderr.write(`[SKILL-VALIDATE] 🔧 自动修正 ${filePath}: ${fixes.join(', ')}\n`);
  return { exitCode: 0, stdout: JSON.stringify(modified) };
}

module.exports = { run };
