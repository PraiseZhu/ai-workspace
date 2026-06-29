#!/usr/bin/env node
/**
 * Agent Model Route Hook (PreToolUse)
 *
 * Enforces model routing for Agent tool calls based on subagent_type.
 * When an Agent call is missing the correct model parameter, this hook
 * blocks with exit 2 and instructs Claude to retry with the correct model.
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (with stderr message)
 */

'use strict';

const MAX_STDIN = 1024 * 1024;
let raw = '';

/**
 * Model routing table.
 * Maps subagent_type (lowercase) → required model.
 * null = no intervention (inherit main session model).
 * Absent keys also mean no intervention.
 */
const ROUTE_TABLE = {
  // Exploration → haiku
  'explore': 'haiku',
  'code-explorer': 'haiku',

  // Planning/Architecture → opus
  'plan': 'opus',
  'planner': 'opus',
  'architect': 'opus',

  // Build resolvers → sonnet
  'build-error-resolver': 'sonnet',
  'java-build-resolver': 'sonnet',
  'rust-build-resolver': 'sonnet',
  'go-build-resolver': 'sonnet',
  'dart-build-resolver': 'sonnet',
  'cpp-build-resolver': 'sonnet',
  'kotlin-build-resolver': 'sonnet',
  'pytorch-build-resolver': 'sonnet',

  // Security → sonnet
  'security-reviewer': 'sonnet',

  // Code reviewers → sonnet
  'code-reviewer': 'sonnet',
  'typescript-reviewer': 'sonnet',
  'python-reviewer': 'sonnet',
  'rust-reviewer': 'sonnet',
  'go-reviewer': 'sonnet',
  'java-reviewer': 'sonnet',
  'flutter-reviewer': 'sonnet',
  'kotlin-reviewer': 'sonnet',
  'csharp-reviewer': 'sonnet',
  'cpp-reviewer': 'sonnet',
  'healthcare-reviewer': 'sonnet',
  'database-reviewer': 'sonnet',

  // General-purpose → no intervention unless it is a file/code search task.
  'general-purpose': null,
};

const FILE_SEARCH_RE = /\b(search|find|locate|grep|glob|rg|scan|inspect|explore|read)\b.*\b(file|files|path|paths|code|repo|repository|symbol|symbols)\b|\b(file|files|path|paths|code|repo|repository|symbol|symbols)\b.*\b(search|find|locate|grep|glob|rg|scan|inspect|explore|read)\b/i;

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

function run(inputOrRaw, options = {}) {
  if (options.truncated) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Hook input exceeded ${options.maxStdin || MAX_STDIN} bytes. ` +
        'Refusing to bypass model-route on a truncated payload.',
    };
  }

  const input = parseInput(inputOrRaw);
  const toolName = input?.tool_name;

  // Only intercept Agent calls
  if (toolName !== 'Agent') {
    return { exitCode: 0 };
  }

  const toolInput = input?.tool_input || {};
  const subagentType = (toolInput.subagent_type || 'general-purpose').toLowerCase();
  const currentModel = toolInput.model;

  // Look up routing table (lowercase normalized)
  let expectedModel = ROUTE_TABLE[subagentType];

  if (expectedModel === null && subagentType === 'general-purpose') {
    const taskText = `${toolInput.description || ''}\n${toolInput.prompt || ''}`;
    if (FILE_SEARCH_RE.test(taskText)) {
      expectedModel = 'haiku';
    }
  }

  // null or not in table → no intervention
  if (expectedModel === null || expectedModel === undefined) {
    return { exitCode: 0 };
  }

  // Already correct → allow
  if (currentModel === expectedModel) {
    return { exitCode: 0 };
  }

  // BLOCK with corrective message
  const msg = currentModel
    ? `BLOCKED [model-route]: ${subagentType} requires model="${expectedModel}" but got "${currentModel}". Re-invoke Agent with model: "${expectedModel}".`
    : `BLOCKED [model-route]: ${subagentType} requires model="${expectedModel}". Re-invoke Agent with model: "${expectedModel}".`;

  return {
    exitCode: 2,
    stderr: msg,
  };
}

module.exports = { run };

// Stdin handling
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

  if (result.exitCode !== 0) {
    process.exit(result.exitCode);
  }
});
