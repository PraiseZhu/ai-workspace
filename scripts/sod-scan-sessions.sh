#!/bin/bash
# SOD-4: 扫描今日活跃会话
TODAY=$(date "+%Y-%m-%d")
for f in $(find "$HOME/.claude/projects" -maxdepth 2 -name "*.jsonl" 2>/dev/null); do
  MOD=$(stat -f "%Sm" -t "%Y-%m-%d" "$f")
  if [ "$MOD" = "$TODAY" ]; then
    PROJ=$(basename "$(dirname "$f")")
    UUID=$(basename "$f" .jsonl)
    SIZE=$(wc -c < "$f" | tr -d ' ')
    echo "$PROJ | $UUID | ${SIZE}B"
  fi
done
