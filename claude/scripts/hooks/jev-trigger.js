'use strict';

// Explicit JEV trigger: injects a deterministic instruction, but does not call MCP.
// Hooks cannot invoke ghost_call themselves; the agent must call the skill/tool.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(raw);
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (!/^(?:JEV|jev)(?:$|[\s:：,，])/u.test(prompt)) return;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: [
          '【JEV 显式触发】',
          '立即调用 Skill jev-decision；Skill 完成前不要直接回答或执行后续决策。',
          '如果当前执行体没有 Jev 工具，明确返回 JEV_UNAVAILABLE，并把问题交给父 session。',
        ].join('\n'),
      },
    }));
  } catch {
    // Invalid hook input must not block the session.
  }
});

