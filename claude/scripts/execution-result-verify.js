'use strict';

/**
 * execution-result-verify.js — Validate an Execution Complete template.
 *
 * Modes:
 *   --text <file>       Validate a Markdown file directly
 *   --json              Output JSON result
 *
 * Exit codes: 0=PASS, 1=FAIL
 *
 * Usage:
 *   node execution-result-verify.js --text path/to/result.md --json
 */

const fs = require('fs');
const path = require('path');
const { validateText } = require('./lib/execution-result-validate');

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { textFile: null, json: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--text' && args[i + 1]) { opts.textFile = args[++i]; }
    if (args[i] === '--json') { opts.json = true; }
  }
  return opts;
}

function main() {
  const opts = parseArgs();

  if (!opts.textFile) {
    const result = { status: 'FAIL', missing: ['--text argument required'], warnings: [] };
    if (opts.json) process.stdout.write(JSON.stringify(result) + '\n');
    else process.stderr.write('Usage: --text <file> [--json]\n');
    process.exit(1);
  }

  let text;
  try {
    text = fs.readFileSync(opts.textFile, 'utf8');
  } catch (err) {
    const result = { status: 'FAIL', missing: [`Cannot read file: ${err.message}`], warnings: [] };
    if (opts.json) process.stdout.write(JSON.stringify(result) + '\n');
    else process.stderr.write(`[ExecVerify] ${err.message}\n`);
    process.exit(1);
  }

  const result = validateText(text);

  if (opts.json) {
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    process.stderr.write(`[ExecVerify] ${result.status}`);
    if (result.missing.length > 0) process.stderr.write(` — missing: ${result.missing.join(', ')}`);
    if (result.warnings.length > 0) process.stderr.write(`\n[ExecVerify] warnings: ${result.warnings.join('; ')}`);
    process.stderr.write('\n');
  }

  process.exit(result.status === 'PASS' ? 0 : 1);
}

main();
