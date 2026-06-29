#!/usr/bin/env bash
# EOD session scan for today's Claude transcripts.
set -uo pipefail

TODAY="$(date '+%Y-%m-%d')"
SLUG="${1:--Users-praise}"
CC_DIR="$HOME/.claude/projects/$SLUG"
TOPIC_HELPER="$HOME/.claude/scripts/bin/eod-jsonl-topic.sh"

if [ ! -d "$CC_DIR" ]; then
  echo "会话扫描：跳过 | 找不到目录：$CC_DIR"
  exit 0
fi

found=0
while IFS= read -r f; do
  mod="$(stat -f '%Sm' -t '%Y-%m-%d' "$f" 2>/dev/null || true)"
  [ "$mod" = "$TODAY" ] || continue
  found=$((found + 1))
  uuid="$(basename "$f" .jsonl)"
  size="$(wc -c < "$f" | tr -d ' ')"
  if [ -x "$TOPIC_HELPER" ]; then
    topic="$("$TOPIC_HELPER" "$f")"
  else
    topic="(未提取主题)"
  fi
  echo "$uuid | ${size}B | $topic"
done < <(find "$CC_DIR" -maxdepth 1 -name '*.jsonl' -type f 2>/dev/null | sort)

if [ "$found" -eq 0 ]; then
  echo "会话扫描：无 | 今日没有匹配会话"
fi

