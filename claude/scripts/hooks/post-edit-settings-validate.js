#!/usr/bin/env node
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(0, 'utf8'));
const fp = data.tool_input && (data.tool_input.file_path || data.tool_input.filePath);
if (!fp || !fp.endsWith('settings.json')) process.exit(0);
try {
  JSON.parse(fs.readFileSync(fp, 'utf8'));
} catch (e) {
  process.stdout.write('WARNING: Invalid JSON in ' + fp + ': ' + e.message + '\n');
  process.exit(1);
}
