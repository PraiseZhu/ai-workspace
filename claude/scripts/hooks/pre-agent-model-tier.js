#!/usr/bin/env node
/**
 * Agent Model Tier Hook (PreToolUse)
 *
 * Enforces model routing for Agent tool calls based on subagent_type.
 * Accepts exact short aliases ('haiku'/'sonnet'/'opus'), matching full
 * model IDs (e.g. 'claude-sonnet-5-5', 'anthropic/claude-opus-5-5'),
 * and allows 'opus' fallback when 'sonnet' is requested on gateways
 * (such as Cindy AI 'xd') where bare 'sonnet' returns HTTP 400.
 *
 * Exit codes:
 *   0 = allow
 *   2 = block (with stderr message)
 */

'use strict';

const MAX_STDIN = 1024 * 1024;
let raw = '';

const ROUTE_TABLE = {
  // Exploration → haiku
  'explore': 'haiku',
  'code-explorer': 'haiku',

  // Planning/Architecture → opus
  'plan': 'opus',
  'planner': 'opus',
  'architect': 'opus',

  // Build resolvers → sonnet (or gateway opus fallback)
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

const CLAUDE_TIER_RE = {
  haiku: /^(?:[a-z0-9_-]+\/)?(?:claude-)?haiku-[a-z0-9.-]+$/i,
  sonnet: /^(?:[a-z0-9_-]+\/)?(?:claude-)?sonnet-[a-z0-9.-]+$/i,
  opus: /^(?:[a-z0-9_-]+\/)?(?:claude-)?opus-[a-z0-9.-]+$/i,
};

function matchesExpectedTier(currentModel, expectedTier) {
  if (typeof currentModel !== 'string' || !currentModel.trim()) return false;
  const norm = currentModel.trim().toLowerCase();
  if (norm === expectedTier) return true;
  if (CLAUDE_TIER_RE[expectedTier]?.test(norm)) return true;
  if (expectedTier === 'sonnet') {
    // Allow opus / claude-opus-* fallback for gateways (e.g. xd) where bare 'sonnet' 400s
    return norm === 'opus' || CLAUDE_TIER_RE.opus.test(norm);
  }
  return false;
}

function run(inputOrRaw, options = {}) {
  if (options.truncated) {
    return {
      exitCode: 2,
      stderr:
        `BLOCKED: Hook input exceeded ${options.maxStdin || MAX_STDIN} bytes. ` +
        'Refusing to bypass the model-tier gate on a truncated payload.',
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

  // Exact alias, matching full gateway model ID, or sanctioned opus fallback for sonnet → allow
  if (matchesExpectedTier(currentModel, expectedModel)) {
    return { exitCode: 0 };
  }

  const fallbackHint =
    expectedModel === 'sonnet'
      ? ' (full claude-sonnet-* IDs or "opus" on gateways that reject bare "sonnet" are also accepted)'
      : '';
  const msg = currentModel
    ? `BLOCKED [model-tier]: ${subagentType} requires model="${expectedModel}"${fallbackHint} but got "${currentModel}". Re-invoke Agent with model: "${expectedModel}".`
    : `BLOCKED [model-tier]: ${subagentType} requires model="${expectedModel}"${fallbackHint}. Re-invoke Agent with model: "${expectedModel}".`;

  return {
    exitCode: 2,
    stderr: msg,
  };
}

module.exports = { run, matchesExpectedTier };

if (require.main === module) {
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
}
