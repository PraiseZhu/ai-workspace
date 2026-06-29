'use strict';

/**
 * Shared keyword extraction for todo matching.
 * Used by:
 *   - hooks/post-taskupdate-todo-sync.js (Gate 1: TaskUpdate → mark [x])
 *   - hooks/stop-todo-gate.js (Gate 2: session work → suggest [x])
 */

const STOP_WORDS = new Set([
  // English
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'shall', 'can', 'to', 'of', 'in', 'for',
  'on', 'with', 'at', 'by', 'from', 'as', 'into', 'through', 'during',
  'before', 'after', 'above', 'below', 'between', 'and', 'but', 'or',
  'not', 'no', 'nor', 'so', 'yet', 'both', 'each', 'all', 'any', 'few',
  'more', 'most', 'other', 'some', 'such', 'than', 'too', 'very', 'just',
  'about', 'up', 'out', 'if', 'then', 'that', 'this', 'it', 'its',
  // Chinese particles/pronouns
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一',
  '个', '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没有',
  '看', '好', '自己', '这', '他', '她', '们', '把', '那', '里', '让',
  // Chinese action verbs (too common to be distinguishing)
  '完成', '处理', '安装', '配置', '验证', '执行', '检查', '更新', '创建',
  '运行', '启动', '停止', '删除', '添加', '修改', '设置', '使用', '开始',
  '结束', '进行', '需要', '可以', '应该', '通过', '已经', '正在', '修复',
  '解决', '实现', '测试', '部署', '发布', '提交', '合并', '清理', '优化',
  // Chinese connectors
  '目前', '当前', '之后', '之前', '然后', '因为', '所以', '如果', '已经',
  // Task-specific noise
  'task', 'update', 'completed', 'create', 'fix', 'add', 'remove', 'done',
]);

function extractKeywords(text) {
  if (!text) return new Set();
  const result = new Set();
  // Extract English/alphanumeric words
  const enWords = text.match(/[a-zA-Z0-9_-]{2,}/g) || [];
  for (const w of enWords) {
    const lw = w.toLowerCase();
    if (!STOP_WORDS.has(lw)) result.add(lw);
  }
  // Extract Chinese: split into 2-char bigrams for matching
  const cnChars = text.match(/[一-鿿]+/g) || [];
  for (const chunk of cnChars) {
    if (chunk.length === 1) continue;
    if (chunk.length <= 4) {
      if (!STOP_WORDS.has(chunk)) result.add(chunk);
    }
    if (chunk.length > 2) {
      for (let i = 0; i <= chunk.length - 2; i++) {
        const bigram = chunk.substring(i, i + 2);
        if (!STOP_WORDS.has(bigram)) result.add(bigram);
      }
    }
  }
  return result;
}

function extractTodoKeywords(line) {
  const textKw = extractKeywords(
    line.replace(/^- \[.\] /, '').replace(/\{[^}]*\}/, '')
  );
  const braceMatch = line.match(/\{([^}]+)\}/);
  if (braceMatch) {
    const braceKw = braceMatch[1].split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
    for (const k of braceKw) textKw.add(k);
  }
  return textKw.size > 0 ? textKw : null;
}

function getBraceKeywords(line) {
  const m = line.match(/\{([^}]+)\}/);
  if (!m) return null;
  return m[1].split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
}

module.exports = {
  STOP_WORDS,
  extractKeywords,
  extractTodoKeywords,
  getBraceKeywords,
};
