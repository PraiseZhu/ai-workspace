'use strict';

// Inject the same Jev contract into native Claude subagents. This only adds
// instructions; it cannot expand an agent's explicit tools allowlist.
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    JSON.parse(raw);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SubagentStart',
        additionalContext: [
          '【JEV 子代理契约】',
          '遇到方案选择、风险取舍、优先级或继续/停止判断时，先调用 jev-decision；',
          '如果工具面有 mcp__cindy__ghost_call，调用 ghost_id=keel、tool=jev（旧 typesafe-jev 已停用）。',
          '如果工具面没有 Jev，返回 JEV_DECISION_REQUEST 给父 session，不要自行拍板，也不要假装调用过。',
        ].join('\n'),
      },
    }));
  } catch {
    // Invalid hook input must not block the subagent.
  }
});

