'use strict';

/**
 * Shared validation logic for Execution Complete templates.
 * Used by execution-result-verify.js (CLI) and execution-result-gate.js (Stop hook).
 * Single source of truth — no drift between gate and verifier.
 */

const REQUIRED_SECTIONS = [
  '成功标准验收',
  '变更摘要',
  '执行命令',
  '运行时/持久状态',
  '未执行/延期',
  '代码审查移交',
  '残余风险',
];

const VALID_CR_STATUSES = new Set(['APPROVED', 'REQUIRES_CHANGES', 'DEGRADED', 'not_run']);
const VALID_CRITERIA_STATUSES = new Set(['pass', 'fail', 'not_run', 'n_a']);

/**
 * Extract data rows from a named markdown table within a block.
 * Skips the header row and the separator row (--- lines).
 * Returns array of string[] (cells per row).
 */
function extractTableDataRows(block, sectionHeading) {
  const headingIdx = block.indexOf(sectionHeading);
  if (headingIdx === -1) return [];

  // Find the next section heading (## or ###) after this section
  const afterHeading = block.slice(headingIdx + sectionHeading.length);
  const nextSection = afterHeading.search(/\n(?:#{1,3})\s/);
  const sectionText = nextSection === -1 ? afterHeading : afterHeading.slice(0, nextSection);

  const lines = sectionText.split('\n');
  let seenSeparator = false;
  const dataRows = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;

    // Separator row: cells are all dashes/colons
    const cells = trimmed.split('|').map(c => c.trim()).filter(Boolean);
    const isSeparator = cells.every(c => /^[-:]+$/.test(c));

    if (isSeparator) {
      seenSeparator = true;
      continue;
    }

    // Skip header row (before separator)
    if (!seenSeparator) continue;

    // Data row
    dataRows.push(cells);
  }

  return dataRows;
}

/**
 * Validate an Execution Complete block.
 * @param {string} text - Full markdown text (response or file).
 * @returns {{ status: 'PASS'|'FAIL', missing: string[], warnings: string[] }}
 */
function validateText(text) {
  const missing = [];
  const warnings = [];

  if (!text.includes('## 执行完成')) {
    return { status: 'FAIL', missing: ['## 执行完成 章节'], warnings };
  }

  const execIdx = text.indexOf('## 执行完成');
  const execBlock = text.slice(execIdx);

  // Required section presence
  for (const section of REQUIRED_SECTIONS) {
    if (!execBlock.includes(section)) {
      missing.push(section);
    }
  }

  // 代码审查移交: invalid status value → FAIL
  if (execBlock.includes('代码审查移交')) {
    const m = execBlock.match(/Review command\/status:\s*(\S+)/);
    if (!m) {
      missing.push('代码审查移交: Review command/status line missing');
    } else {
      const val = m[1].replace(/[<>]/g, '');
      if (!VALID_CR_STATUSES.has(val)) {
        missing.push(`代码审查移交: invalid status "${val}" — must be APPROVED|REQUIRES_CHANGES|DEGRADED|not_run`);
      }
    }
  }

  // 成功标准验收: invalid cell values → FAIL
  if (execBlock.includes('成功标准验收')) {
    const dataRows = extractTableDataRows(execBlock, '成功标准验收');
    for (const cells of dataRows) {
      if (cells.length >= 2) {
        const statusVal = cells[1];
        if (statusVal && !VALID_CRITERIA_STATUSES.has(statusVal) && !statusVal.startsWith('<')) {
          missing.push(`成功标准验收: invalid status "${statusVal}" — must be pass|fail|not_run|n_a`);
        }
      }
    }
  }

  // 运行时/持久状态: empty table → FAIL
  if (execBlock.includes('运行时/持久状态')) {
    const dataRows = extractTableDataRows(execBlock, '运行时/持久状态');
    if (dataRows.length === 0) {
      missing.push('运行时/持久状态 table is empty — write "N/A | n_a | 无运行时状态变更" if not applicable');
    }
  }

  const status = missing.length > 0 ? 'FAIL' : 'PASS';
  return { status, missing, warnings };
}

module.exports = { validateText, extractTableDataRows, REQUIRED_SECTIONS, VALID_CR_STATUSES, VALID_CRITERIA_STATUSES };
