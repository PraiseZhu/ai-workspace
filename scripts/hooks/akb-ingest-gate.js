#!/usr/bin/env node
/**
 * AKB 统一入库门控 — PreToolUse hook
 *
 * 触发: Write (matcher: "Write")
 * 条件: file_path 包含 "Praise Space/AKB/"
 * 检查: G1 Frontmatter 合规 + G2 命名规范
 * 豁免: _index.md / _weekly.md / 00 Index.md
 *
 * exit 0 = 放行（stdout 透传原始 JSON）
 * exit 2 = BLOCK（stderr 输出具体原因）
 */

'use strict';

const AKB_PATH_MARKER = 'Praise Space/AKB/';

// --- Frontmatter 必需字段定义 ---

const REQUIRED_FIELDS = {
  // AKB note 目录
  blog:       ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  arxiv:      ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  site:       ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  github:     ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  reddit:     ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  newsletter: ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  course:     ['title', 'source', 'date', 'url', 'tags', 'updated', 'category'],
  // 特殊目录
  research:     ['tags', 'date', 'type', 'source'],
  Wiki:         ['concept', 'type', 'compiled_at', 'source_count', 'confidence', 'sources', 'tags'],
  'AI TRENDS':  ['tags', 'date', 'type', 'source'],
};

// --- 命名规范定义 ---

// 文件名禁止字符（半角冒号、斜杠、问号、星号、双引号、尖括号、竖线）
const FORBIDDEN_CHARS = /[:\/?*"<>|]/;

const NAMING_PATTERNS = {
  research:     /^.+ - (研究报告|视频研究) \d{4}-\d{2}-\d{2}\.md$/,
  Wiki:         /^[^.]+\.md$/,
  'AI TRENDS':  /^\d{4}-\d{2}-\d{2} Daily Briefing\.md$/,
};
// 其他 AKB note 目录: <中文标题>-YYYY-MM-DD.note.md
const DEFAULT_NOTE_PATTERN = /^.+-\d{4}-\d{2}-\d{2}\.note\.md$/;

// --- 豁免文件模式 ---

const EXEMPT_FILENAMES = ['_index.md', '_weekly.md', '00 Index.md'];

// --- 日期格式 ---

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// =====================================================
// Main
// =====================================================

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(raw);
      const result = processInput(input);
      if (result.block) {
        process.stderr.write(`[AKB 入库门控] BLOCKED: ${result.reason}\n`);
        process.exit(2);
      }
      process.exit(0);
    } catch (err) {
      // 解析失败 → 放行（不阻塞正常工作流）
      process.exit(0);
    }
  });
}

function processInput(input) {
  const toolName = input.tool_name || '';
  const toolInput = input.tool_input || {};
  const filePath = toolInput.file_path || toolInput.filePath || '';
  const content = toolInput.content || '';

  // 只处理 Write 工具
  if (toolName !== 'Write') {
    return { block: false };
  }

  // 只处理 AKB 路径
  if (!filePath.includes(AKB_PATH_MARKER)) {
    return { block: false };
  }

  // 提取文件名
  const fileName = filePath.split('/').pop();

  // 豁免：索引文件
  if (EXEMPT_FILENAMES.includes(fileName)) {
    return { block: false };
  }

  // 提取 AKB 子目录名
  const afterAKB = filePath.split(AKB_PATH_MARKER)[1] || '';
  const subDir = afterAKB.split('/')[0]; // blog / arxiv / Wiki / research / AI TRENDS 等

  if (!subDir) {
    return { block: false }; // 直接在 AKB/ 根下的文件，放行
  }

  const errors = [];

  // === G1: Frontmatter 合规 ===
  const frontmatter = parseFrontmatter(content);
  const requiredFields = REQUIRED_FIELDS[subDir];

  if (requiredFields) {
    // 检查必需字段
    for (const field of requiredFields) {
      if (!(field in frontmatter)) {
        errors.push(`G1: 缺少必需字段 "${field}"（${subDir}/ 类型需要: ${requiredFields.join(', ')}）`);
      }
    }

    // 检查 tags 非空
    if ('tags' in frontmatter) {
      const tagsVal = frontmatter.tags;
      if (tagsVal === '[]' || tagsVal === '' || tagsVal === 'null') {
        errors.push('G1: tags 不可为空数组或空值');
      }
    }

    // 检查日期格式
    for (const dateField of ['date', 'updated', 'compiled_at']) {
      if (dateField in frontmatter) {
        const val = String(frontmatter[dateField]).trim();
        if (val && !DATE_RE.test(val)) {
          errors.push(`G1: "${dateField}" 格式错误（应为 YYYY-MM-DD，实际: "${val}"）`);
        }
      }
    }
  }
  // 未知子目录 → 不检查 G1（可能是新目录，由 skill 层决定）

  // === G2: 命名规范 ===
  // 检查禁止字符（全角冒号允许）
  if (FORBIDDEN_CHARS.test(fileName)) {
    errors.push(`G2: 文件名含禁止字符（不可含 : / ? * " < > |）: "${fileName}"`);
  }

  // 检查命名模式
  const pattern = NAMING_PATTERNS[subDir];
  if (pattern) {
    if (!pattern.test(fileName)) {
      errors.push(`G2: 文件名不符合 ${subDir}/ 命名规范: "${fileName}"`);
    }
  } else if (requiredFields && subDir !== 'AI TRENDS') {
    // 已知 AKB note 目录，检查默认 .note.md 模式
    if (!DEFAULT_NOTE_PATTERN.test(fileName)) {
      errors.push(`G2: 文件名不符合 AKB note 命名规范（应为 <标题>-YYYY-MM-DD.note.md）: "${fileName}"`);
    }
  }

  if (errors.length > 0) {
    return { block: true, reason: errors.join('\n       ') };
  }

  return { block: false };
}

/**
 * 从 content 前 2000 字符中解析 YAML frontmatter
 * 返回 { field: rawValue } 的扁平对象
 *
 * 支持两种 YAML 值格式：
 * - 单行: key: value
 * - 列表: key:\n  - item1\n  - item2  → 值为 "item1, item2"
 */
function parseFrontmatter(content) {
  const fm = {};
  if (!content) return fm;

  // 截取前 2000 字符（性能优化）
  const head = content.substring(0, 2000);

  // 匹配 --- 块
  const match = head.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return fm;

  const block = match[1];
  const lines = block.split('\n');

  let lastKey = null;
  let listItems = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 检查是否是 YAML 列表项（  - value）
    const listMatch = line.match(/^\s+-\s+(.*)/);
    if (listMatch && lastKey !== null) {
      listItems.push(listMatch[1].trim());
      continue;
    }

    // 如果上一个 key 有列表项，保存列表值
    if (lastKey !== null && listItems.length > 0) {
      fm[lastKey] = listItems.join(', ');
      listItems = [];
    }

    // 简单 key: value 解析
    const kv = line.match(/^(\w[\w_-]*)\s*:\s*(.*)/);
    if (kv) {
      const key = kv[1].trim();
      let val = kv[2].trim();
      // 去除引号
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      fm[key] = val;
      lastKey = val === '' ? key : null; // 空值可能后跟列表
    } else {
      lastKey = null;
    }
  }

  // 处理 frontmatter 末尾的列表
  if (lastKey !== null && listItems.length > 0) {
    fm[lastKey] = listItems.join(', ');
  }

  return fm;
}

main();
