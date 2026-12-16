// 防回归测试：确保 scripts/**/*.mjs 除 scripts/lib/sqlite-readonly.mjs 外，
// 非注释代码中不直接引用 node:sqlite（含动态 import / createRequire）、不引用或调用 DatabaseSync，
// 也不手拼 mode=ro / immutable=1 SQLite URI 参数。
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST = new Set(['scripts/lib/sqlite-readonly.mjs']);

const FORBIDDEN_PATTERNS = [
  { id: 'node-sqlite-specifier', label: 'node:sqlite', regex: /\bnode:sqlite\b/g },
  { id: 'database-sync-ref', label: 'DatabaseSync', regex: /\bDatabaseSync\b/g },
  { id: 'raw-mode-ro', label: 'mode=ro', regex: /\bmode=ro\b/g },
  { id: 'raw-immutable-uri', label: 'immutable=1', regex: /\bimmutable=1\b/g },
];

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'await', 'yield', 'new', 'else', 'do', 'instanceof',
]);

/**
 * 剔除 JS 单行注释（//）与块注释（/* ... *\/），保留换行符以维持精确行号，
 * 同时正确跳过单/双引号字符串、模板字符串（含嵌套 ${...}）与正则字面量，避免误切 file:// 等字面量。
 */
function stripJsCommentsPreservingLines(source) {
  const out = [];
  const len = source.length;
  let i = 0;
  let canStartRegex = true;
  // 记录嵌套模板字符串里 ${ ... } 的花括号深度
  const templateBraceDepths = [];

  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);

  const readTemplateChunk = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        out.push(ch, source[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (ch === '`') {
        out.push(ch);
        i += 1;
        canStartRegex = false;
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out.push('${');
        i += 2;
        templateBraceDepths.push(0);
        canStartRegex = true;
        return;
      }
      out.push(ch);
      i += 1;
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1] ?? '';

    // 单行注释 //
    if (ch === '/' && next === '/') {
      out.push('  ');
      i += 2;
      while (i < len && source[i] !== '\n') {
        out.push(source[i] === '\r' ? '\r' : ' ');
        i += 1;
      }
      continue;
    }

    // 块注释 /* ... */
    if (ch === '/' && next === '*') {
      out.push('  ');
      i += 2;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out.push('  ');
          i += 2;
          break;
        }
        out.push(source[i] === '\n' || source[i] === '\r' ? source[i] : ' ');
        i += 1;
      }
      continue;
    }

    // 单引号 / 双引号字符串
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          out.push(c, source[i + 1] ?? '');
          i += 2;
          continue;
        }
        out.push(c);
        i += 1;
        if (c === quote) break;
      }
      canStartRegex = false;
      continue;
    }

    // 模板字符串 `...`
    if (ch === '`') {
      out.push(ch);
      i += 1;
      readTemplateChunk();
      continue;
    }

    // 模板插值结束 `}`
    if (ch === '}' && templateBraceDepths.length > 0) {
      const top = templateBraceDepths[templateBraceDepths.length - 1];
      if (top === 0) {
        templateBraceDepths.pop();
        out.push('}');
        i += 1;
        readTemplateChunk();
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      out.push('}');
      i += 1;
      canStartRegex = true;
      continue;
    }

    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
      out.push('{');
      i += 1;
      canStartRegex = true;
      continue;
    }

    // 正则字面量 /.../flags
    if (ch === '/' && canStartRegex) {
      out.push(ch);
      i += 1;
      let inCharClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          out.push(c, source[i + 1] ?? '');
          i += 2;
          continue;
        }
        if (c === '[') inCharClass = true;
        else if (c === ']') inCharClass = false;
        out.push(c);
        i += 1;
        if (c === '/' && !inCharClass) break;
        if (c === '\n') break;
      }
      while (i < len && /[a-z]/i.test(source[i])) {
        out.push(source[i]);
        i += 1;
      }
      canStartRegex = false;
      continue;
    }

    // 标识符 / 关键字
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);
      out.push(word);
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }

    // 数字字面量
    if (/[0-9]/.test(ch)) {
      out.push(ch);
      i += 1;
      while (i < len && /[0-9a-zA-Z._]/.test(source[i])) {
        out.push(source[i]);
        i += 1;
      }
      canStartRegex = false;
      continue;
    }

    // 空白不改变 canStartRegex
    if (/\s/.test(ch)) {
      out.push(ch);
      i += 1;
      continue;
    }

    // 标点
    out.push(ch);
    i += 1;
    canStartRegex = !(ch === ')' || ch === ']' || ch === '}');
  }

  return out.join('');
}

function collectMjsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMjsFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(fullPath);
    }
  }
  return out;
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function scanScriptsForDirectSqlite(rootDir) {
  const scriptsDir = join(rootDir, 'scripts');
  const files = collectMjsFiles(scriptsDir).sort();
  const relFiles = files.map((file) => relative(rootDir, file).replace(/\\/g, '/'));
  const violations = [];

  for (let i = 0; i < files.length; i += 1) {
    const relPath = relFiles[i];
    if (ALLOWLIST.has(relPath)) continue;
    const rawSource = readFileSync(files[i], 'utf8');
    const code = stripJsCommentsPreservingLines(rawSource);
    const rawLines = rawSource.split(/\r?\n/);
    for (const rule of FORBIDDEN_PATTERNS) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(code)) !== null) {
        const line = lineNumberAt(code, match.index);
        const snippet = (rawLines[line - 1] ?? '').trim();
        violations.push({
          file: relPath,
          line,
          rule: rule.id,
          label: rule.label,
          snippet,
        });
      }
    }
  }

  return { scannedFiles: relFiles, violations };
}

function runFixtureScan(filesByRelPath) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'lethe-sqlite-guard-'));
  try {
    mkdirSync(join(fixtureRoot, 'scripts', 'lib'), { recursive: true });
    for (const [relPath, content] of Object.entries(filesByRelPath)) {
      const full = join(fixtureRoot, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return scanScriptsForDirectSqlite(fixtureRoot).violations;
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

describe('sqlite-readonly guard (scripts/**/*.mjs)', () => {
  it('forbids direct node:sqlite / DatabaseSync / mode=ro / immutable=1 in non-comment code outside scripts/lib/sqlite-readonly.mjs', () => {
    const { scannedFiles, violations } = scanScriptsForDirectSqlite(REPO_ROOT);
    expect(scannedFiles).toContain('scripts/lib/sqlite-readonly.mjs');
    expect(scannedFiles.length).toBeGreaterThan(10);
    expect(
      violations,
      violations.map((v) => `${v.file}:${v.line} [${v.label}] ${v.snippet}`).join('\n'),
    ).toEqual([]);
  });

  it('allows scripts/lib/sqlite-readonly.mjs and ignores comments mentioning node:sqlite or SQLite URI flags', () => {
    const violations = runFixtureScan({
      'scripts/lib/sqlite-readonly.mjs': [
        "import { DatabaseSync } from 'node:sqlite';",
        'export function open(file) {',
        '  const uri = `${file}?mode=ro&immutable=1`;',
        '  return new DatabaseSync(uri, { readOnly: true });',
        '}',
      ].join('\n'),
      'scripts/comment-only.mjs': [
        '// 跨平台 node:sqlite 只读查询（说明注释不应误报）',
        '/*',
        ' * 禁止直接 new DatabaseSync( 或拼 mode=ro / immutable=1',
        ' */',
        "export const safeUrl = 'file://plain.db';",
        'export const safeRegex = /https?:\\/\\/example\\.com/;',
      ].join('\n'),
    });
    expect(violations).toEqual([]);
  });

  it('blocks bypass #1: namespace import + member constructor new sqlite.DatabaseSync(...)', () => {
    const violations = runFixtureScan({
      'scripts/bypass-namespace.mjs': "import * as sqlite from 'node:sqlite';\nconst db = new sqlite.DatabaseSync(file, { readOnly: true });\n",
    });
    expect(violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'scripts/bypass-namespace.mjs', line: 1, rule: 'node-sqlite-specifier' }),
      expect.objectContaining({ file: 'scripts/bypass-namespace.mjs', line: 2, rule: 'database-sync-ref' }),
    ]));
  });

  it('blocks bypass #2: dynamic await import("node:sqlite")', () => {
    const violations = runFixtureScan({
      'scripts/bypass-dynamic-import.mjs': "export async function load() {\n  const mod = await import('node:sqlite');\n  return mod;\n}\n",
    });
    expect(violations).toEqual([
      expect.objectContaining({ file: 'scripts/bypass-dynamic-import.mjs', line: 2, rule: 'node-sqlite-specifier' }),
    ]);
  });

  it('blocks bypass #3: aliased import { DatabaseSync as X }', () => {
    const violations = runFixtureScan({
      'scripts/bypass-alias.mjs': "import { DatabaseSync as X } from 'node:sqlite';\nconst db = new X(file);\n",
    });
    expect(violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'scripts/bypass-alias.mjs', line: 1, rule: 'node-sqlite-specifier' }),
      expect.objectContaining({ file: 'scripts/bypass-alias.mjs', line: 1, rule: 'database-sync-ref' }),
    ]));
  });

  it('blocks bypass #4: createRequire(import.meta.url)("node:sqlite")', () => {
    const violations = runFixtureScan({
      'scripts/bypass-create-require.mjs': "import { createRequire } from 'node:module';\nconst mod = createRequire(import.meta.url)('node:sqlite');\n",
    });
    expect(violations).toEqual([
      expect.objectContaining({ file: 'scripts/bypass-create-require.mjs', line: 2, rule: 'node-sqlite-specifier' }),
    ]);
  });

  it('blocks bypass #5: splitting mode=ro into a variable and interpolating into a template', () => {
    const violations = runFixtureScan({
      'scripts/nested/bypass-mode-var.mjs': "const ro = 'mode=ro';\nconst imm = 'immutable=1';\nconst uri = `file:${db}?${ro}&${imm}`;\n",
    });
    expect(violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'scripts/nested/bypass-mode-var.mjs', line: 1, rule: 'raw-mode-ro' }),
      expect.objectContaining({ file: 'scripts/nested/bypass-mode-var.mjs', line: 2, rule: 'raw-immutable-uri' }),
    ]));
  });

  it('blocks bypass #6: member or identifier DatabaseSync invocation without literal node:sqlite', () => {
    const violations = runFixtureScan({
      'scripts/bypass-member-only.mjs': 'export function openFrom(mod, file) {\n  return new mod.DatabaseSync(file, { readOnly: true });\n}\n',
    });
    expect(violations).toEqual([
      expect.objectContaining({ file: 'scripts/bypass-member-only.mjs', line: 2, rule: 'database-sync-ref' }),
    ]);
  });
});
