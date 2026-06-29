#!/usr/bin/env node
'use strict';

/**
 * UserPromptSubmit hook — Global Workflow Priority
 *
 * Patched per H5 v4 Hook Patch Contract:
 *   - no-op branches write nothing to stdout (no empty hookSpecificOutput envelope)
 *   - catch handler writes stderr and returns; no stdout
 *   - only the commit-stop additionalContext branch emits stdout
 *   - any emitted hookSpecificOutput includes hookEventName: 'UserPromptSubmit'
 *
 * Behavior preserved from pre-patch version:
 *
 * 1. If the prompt is 开工/收工 (SOD/EOD):
 *    - Writes a workday priority marker (TTL 90 min) so execution-result-guard
 *      will not block mutation tools during the workflow.
 *    - No additionalContext needed — the guard reads the marker directly.
 *
 * 2. If the prompt is 提交代码/commit AND an active stop marker exists:
 *    - Injects additionalContext telling Claude to first output the
 *      Execution Complete template (no tool calls) so the gate clears the
 *      stop marker, then proceed with the commit workflow.
 *
 * 3. For any other prompt (not a workday/commit trigger):
 *    - Purges any expired workday markers silently.
 *
 * Must be registered BEFORE user-prompt-plan-trigger.js in settings.json.
 */

const readline = require('readline');
const {
  detectWorkflow,
  writeWorkdayMarker,
  hasActiveExecutionStop,
  buildNoToolUnlockInstruction,
  purgeExpiredWorkdayMarkers,
  listActiveExecutionStops,
} = require('../lib/global-workflow-priority.js');

const LOG_FILE = require('path').join(
  require('os').homedir(),
  '.claude', 'state', 'workflow-priority.jsonl'
);

function appendLog(entry) {
  try {
    require('fs').appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n', 'utf8');
  } catch (_) {}
}

function emitUserPromptOutput(extra) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      ...extra,
      hookEventName: 'UserPromptSubmit',
    },
  }) + '\n');
}

async function main() {
  let raw = '';
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) raw += line + '\n';

  let input;
  try {
    input = JSON.parse(raw.trim());
  } catch (_) {
    // Patched: malformed stdin = no-op; do not emit empty hookSpecificOutput envelope.
    return;
  }

  const sessionId = input.session_id || '';
  const prompt = (input.prompt || '').trim();

  purgeExpiredWorkdayMarkers();

  const workflow = detectWorkflow(prompt);

  if (workflow === 'workday-sod' || workflow === 'workday-eod') {
    writeWorkdayMarker(sessionId, workflow, prompt);
    appendLog({
      ts: new Date().toISOString(),
      session_id: sessionId,
      event: 'workday_marker_written',
      workflow,
      prompt_head: prompt.slice(0, 100),
    });
    // Patched: no additionalContext needed; do not emit empty envelope.
    return;
  }

  if (workflow === 'commit') {
    const stopIds = listActiveExecutionStops();
    const hasStop = stopIds.includes(sessionId) || (sessionId === '' && stopIds.length > 0);

    if (hasStop) {
      let missingFields = [];
      try {
        const fs = require('fs');
        const path = require('path');
        const stopPath = path.join(
          require('os').homedir(),
          '.claude', 'state', 'execution-result-gate',
          `stop-${sessionId}.json`
        );
        const stopData = JSON.parse(fs.readFileSync(stopPath, 'utf8'));
        missingFields = stopData.missing || [];
      } catch (_) {}

      const instruction = buildNoToolUnlockInstruction(missingFields);
      appendLog({
        ts: new Date().toISOString(),
        session_id: sessionId,
        event: 'commit_no_tool_unlock_injected',
        stop_ids: stopIds,
        missing_fields: missingFields,
      });
      emitUserPromptOutput({ additionalContext: instruction });
      return;
    }

    appendLog({
      ts: new Date().toISOString(),
      session_id: sessionId,
      event: 'commit_no_stop_marker',
    });
  }

  // Patched: other prompts = no-op; do not emit empty envelope.
}

main().catch(err => {
  // Patched: catch handler = stderr write + return; no stdout.
  process.stderr.write('[WorkflowPriority] Error: ' + err.message + '\n');
});
