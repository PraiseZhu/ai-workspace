#!/usr/bin/env node
// @ts-check
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function parseAllowlist(content) {
  const result = { system_dirs: [], root_files: [], patterns: [] };
  let section = null;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trimEnd();
    const key = line.match(/^(\w+):\s*(?:\[\s*\])?$/);
    if (key) {
      section = Object.hasOwn(result, key[1]) ? key[1] : null;
      continue;
    }
    const item = line.match(/^\s*-\s+(.+?)\s*$/);
    if (item && section) result[section].push(item[1].replace(/^['"]|['"]$/g, ''));
  }
  return result;
}

function readAllowlist(root) {
  const file = join(root, '.workspace-allowlist');
  if (!existsSync(file)) throw new Error(`缺少白名单文件：${file}`);
  return parseAllowlist(readFileSync(file, 'utf8'));
}

function checkRoot(root, label) {
  const allow = readAllowlist(root);
  const allowed = new Set([...allow.system_dirs, ...allow.root_files]);
  const patterns = allow.patterns.flatMap((source) => {
    try { return [new RegExp(source)]; } catch { return []; }
  });
  const entries = readdirSync(root, { withFileTypes: true }).map((entry) => entry.name).sort();
  const violations = entries.filter((name) => !allowed.has(name) && !patterns.some((pattern) => pattern.test(name)));
  return { root: label, violations, entries };
}

export function checkWorkspaceRoots(root) {
  const workspace = resolve(root);
  const roots = [
    [workspace, 'workspace'],
    [join(workspace, 'Claude'), 'Claude'],
  ];
  const results = roots.map(([dir, label]) => {
    if (!existsSync(dir)) throw new Error(`工作区目录不存在：${label}`);
    return checkRoot(dir, label);
  });
  return { root: workspace, results, violations: results.flatMap((result) => result.violations.map((name) => `${result.root}/${name}`)) };
}

function parseArgs(argv) {
  const rootIndex = argv.indexOf('--root');
  if (rootIndex < 0 || !argv[rootIndex + 1]) throw new Error('用法：check-workspace-roots.mjs --root <AI-Agent 根>');
  return argv[rootIndex + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = checkWorkspaceRoots(parseArgs(process.argv.slice(2)));
    for (const violation of report.violations) console.log(`不在白名单：${violation}`);
    process.exitCode = report.violations.length ? 1 : 0;
  } catch (error) {
    console.error(`检查失败：${error.message}`);
    process.exitCode = 2;
  }
}
