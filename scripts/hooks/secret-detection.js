#!/usr/bin/env node
'use strict';

const path = require('path');

const MAX_STDIN = 1024 * 1024;
let raw = '';

const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/g,
  /sk-proj-[a-zA-Z0-9\-_]{20,}/g,
  /sk-ant-[a-zA-Z0-9\-_]{20,}/g,
  /gh[pous]_[a-zA-Z0-9]{36,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z\-_]{35}/g,
  /Bearer\s+[a-zA-Z0-9\-_.~+\/]{20,}/g,
  /(?:api[_-]?key|secret|password|token|credential)\s*[:=]\s*["'][^"']{8,}["']/gi,
];

const WHITELIST_PATHS = ['.env.example', '.env.template', '.env.sample'];
const WHITELIST_PATH_PATTERNS = [
  /test[_\-.]/,
  /[_\-.]test\./,
  /\.test\./,
  /\/tests?\//,
  /secret-detection\.js$/,
];

function parseInput(inputOrRaw) {
  if (typeof inputOrRaw === 'string') {
    try {
      return inputOrRaw.trim() ? JSON.parse(inputOrRaw) : {};
    } catch {
      return {};
    }
  }

  return inputOrRaw && typeof inputOrRaw === 'object' ? inputOrRaw : {};
}

function isWhitelisted(filePath) {
  const basename = path.basename(filePath);
  if (WHITELIST_PATHS.includes(basename)) {
    return true;
  }

  return WHITELIST_PATH_PATTERNS.some(pattern => pattern.test(filePath));
}

function extractContent(toolInput) {
  if (typeof toolInput.content === 'string') {
    return toolInput.content;
  }

  if (typeof toolInput.new_string === 'string') {
    return toolInput.new_string;
  }

  if (Array.isArray(toolInput.edits)) {
    return toolInput.edits
      .map(edit => (edit && typeof edit.new_string === 'string' ? edit.new_string : ''))
      .join('\n');
  }

  return '';
}

function scanForSecrets(text) {
  const matches = [];

  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      matches.push(match[0].slice(0, 20) + '...');
      if (match[0].length === 0) {
        pattern.lastIndex += 1;
      }
    }
  }

  return {
    found: matches.length > 0,
    matches,
  };
}

function run(inputOrRaw, options = {}) {
  if (options.truncated) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Hook input exceeded ${options.maxStdin || MAX_STDIN} bytes. ` +
        'Refusing to bypass secret-detection on a truncated payload.',
    };
  }

  const input = parseInput(inputOrRaw);
  const filePath = input.tool_input?.file_path || input.tool_input?.file || '';

  if (filePath && isWhitelisted(filePath)) {
    return { exitCode: 0 };
  }

  const content = extractContent(input.tool_input || {});
  if (!content) {
    return { exitCode: 0 };
  }

  const result = scanForSecrets(content);
  if (result.found) {
    return {
      exitCode: 2,
      stderr:
        'BLOCKED: 检测到疑似密钥/token: ' +
        result.matches.join(', ') +
        '. 使用环境变量替代硬编码密钥。',
    };
  }

  return { exitCode: 0 };
}

module.exports = { run };

let truncated = /^(1|true|yes)$/i.test(String(process.env.ECC_HOOK_INPUT_TRUNCATED || ''));
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (raw.length < MAX_STDIN) {
    const remaining = MAX_STDIN - raw.length;
    raw += chunk.substring(0, remaining);
    if (chunk.length > remaining) truncated = true;
  } else {
    truncated = true;
  }
});

process.stdin.on('end', () => {
  const result = run(raw, {
    truncated,
    maxStdin: Number(process.env.ECC_HOOK_INPUT_MAX_BYTES) || MAX_STDIN,
  });

  if (result.stderr) {
    process.stderr.write(result.stderr + '\n');
  }

  if (result.exitCode === 2) {
    process.exit(2);
  }
});
