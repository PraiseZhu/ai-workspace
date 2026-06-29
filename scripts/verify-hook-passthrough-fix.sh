#!/bin/bash
# 验证 hook stdout passthrough 修复效果
# 用法：在新 Claude Code 会话中执行几次 Edit/Bash 后运行此脚本

set -euo pipefail

echo "=== Hook Passthrough 修复验证 ==="
echo ""

# 1. 找最新会话 JSONL
LATEST=$(ls -t ~/.claude/projects/-Users-praise/*.jsonl 2>/dev/null | head -1)
if [[ -z "$LATEST" ]]; then
  echo "❌ 未找到会话 JSONL 文件"
  exit 1
fi
echo "会话文件: $(basename "$LATEST")"

# 2. 统计 hook_success 附件数
COUNT=$(grep -c 'hook_success' "$LATEST" 2>/dev/null || echo "0")
echo "hook_success 附件数: $COUNT"
if [[ "$COUNT" -lt 50 ]]; then
  echo "✅ 附件数 <50，修复生效"
else
  echo "❌ 附件数仍然 ≥50，修复可能未生效"
fi
echo ""

# 3. 残留检查
echo "=== 代码残留检查 ==="
RWF_COUNT=$(grep -c 'process.stdout.write(raw)' ~/.claude/scripts/hooks/run-with-flags.js 2>/dev/null || echo "0")
echo "run-with-flags.js passthrough: $RWF_COUNT (期望 0)"

HOOK_COUNT=$(grep -rn 'process.stdout.write(raw)' ~/.claude/scripts/hooks/*.js 2>/dev/null | grep -v auto-tmux | grep -v session-start | wc -l | tr -d ' ')
echo "其他 hook passthrough (排除 modifier): $HOOK_COUNT (期望 0)"

JSON_COUNT=$(grep -c 'process.stdout.write(raw)' ~/.claude/hooks/hooks.json 2>/dev/null || echo "0")
echo "hooks.json passthrough: $JSON_COUNT (期望 0)"

SETTINGS_COUNT=$(grep -c 'process.stdout.write(raw)' ~/.claude/settings.json 2>/dev/null || echo "0")
echo "settings.json passthrough: $SETTINGS_COUNT (期望 0)"

STDIN_CRASH=$(grep -rn 'process.stdout.write(run(' ~/.claude/scripts/hooks/*.js 2>/dev/null | wc -l | tr -d ' ')
echo "stdin handler crash 风险: $STDIN_CRASH (期望 0)"
echo ""

# 4. 修改器完整性
echo "=== 修改器 hook 完整性 ==="
for f in auto-tmux-dev.js session-start.js; do
  if [[ -f ~/.claude/scripts/hooks/$f ]]; then
    C=$(grep -c 'process.stdout.write\|hookSpecificOutput' ~/.claude/scripts/hooks/$f 2>/dev/null || echo "0")
    echo "$f: $C stdout writes (期望 ≥1)"
  fi
done
echo ""

# 汇总
TOTAL_ISSUES=$((RWF_COUNT + HOOK_COUNT + JSON_COUNT + SETTINGS_COUNT + STDIN_CRASH))
if [[ "$TOTAL_ISSUES" -eq 0 ]]; then
  echo "✅ 全部检查通过"
else
  echo "❌ 发现 $TOTAL_ISSUES 处残留问题"
fi
