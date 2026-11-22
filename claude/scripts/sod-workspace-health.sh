#!/bin/bash
# SOD-6: 工作区健康检查
WS="${1:-$HOME/AI-Agent/Claude}"

# Git
cd "$WS" 2>/dev/null
if git rev-parse --is-inside-work-tree 2>/dev/null; then
  echo "分支: $(git branch --show-current)"
  echo "未提交: $(git status --short | wc -l | tr -d ' ') 个文件"
  echo "未推送: $(git log @{u}..HEAD --oneline 2>/dev/null | wc -l | tr -d ' ') 个 commit"
else
  echo "未初始化 Git"
fi

# iCloud conflict copies only. Do not treat normal timestamped files as conflicts.
CONFLICT=$(find "$WS" \( -iname "*conflicted copy*" -o -iname "*iCloud conflict*" -o -iname "*冲突*" \) -not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/venv/*" 2>/dev/null | wc -l | tr -d ' ')
ICLOUD=$(find "$HOME/.claude/history" -name ".*.icloud" 2>/dev/null | wc -l | tr -d ' ')
echo "冲突副本: $CONFLICT | 未下载: $ICLOUD"

# 磁盘
df -h "$WS" | tail -1 | awk '{print "磁盘: "$4" 可用 ("$5" 已用)"}'
