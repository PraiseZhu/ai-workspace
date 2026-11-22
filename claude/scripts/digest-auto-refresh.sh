#!/bin/bash
# digest-auto-refresh.sh
# LaunchAgent every 3h: mechanically refresh context-digest.md
# Updates: date, index counts, known todos

export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
echo "[digest-refresh] start: $(date)" >&2
echo "[digest-refresh] PATH=$PATH" >&2
set -euo pipefail

WS="$HOME/AI-Agent/Claude"
HISTORY_DIR="$HOME/.claude/history"
DIGEST="$HISTORY_DIR/context-digest.md"
TRACKER="$HISTORY_DIR/harvest-tracker.json"
MEMORY_DIR="$HOME/.claude/projects/-Users-praise-AI-Agent-Claude/memory"
TODAY=$(date "+%Y-%m-%d")

echo "[debug] checking DIGEST=$DIGEST" >&2
[ -f "$DIGEST" ] || { echo "[digest-refresh] digest missing, skip"; exit 0; }
echo "[debug] digest exists" >&2

# --- 1. Update date + 2. Update index counts ---
echo "[debug] running find..." >&2
CP_COUNT=$(find "$HISTORY_DIR/checkpoints" -name "*.md" -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')
echo "[debug] CP_COUNT=$CP_COUNT" >&2
LESSON_COUNT=$(grep -c "^## " "$HISTORY_DIR/lessons.md" 2>/dev/null) || LESSON_COUNT=0
MEM_COUNT=$(find "$MEMORY_DIR/priority" "$MEMORY_DIR/workspace" "$MEMORY_DIR/manual" -name "*.md" 2>/dev/null | wc -l | tr -d ' ')

HT_TOTAL=0; HT_CREATED=0; HT_ARCHIVED=0
if [ -f "$TRACKER" ]; then
  HT_TOTAL=$(jq '.entries | length' "$TRACKER" 2>/dev/null) || HT_TOTAL=0
  HT_CREATED=$(jq '[.entries[] | select(.status == "created")] | length' "$TRACKER" 2>/dev/null) || HT_CREATED=0
  HT_ARCHIVED=$(jq '[.entries[] | select(.status == "archived")] | length' "$TRACKER" 2>/dev/null) || HT_ARCHIVED=0
fi

python3 -c "
import re, sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    content = f.read()

today = sys.argv[2]
cp, les, mem = sys.argv[3], sys.argv[4], sys.argv[5]
ht_total, ht_created, ht_archived = sys.argv[6], sys.argv[7], sys.argv[8]

content = re.sub(r'^> 上次更新：.*', f'> 上次更新：{today}', content, flags=re.MULTILINE)
content = re.sub(r'\| checkpoints \| \d+ \|', f'| checkpoints | {cp} |', content)
content = re.sub(r'\| lessons \| \d+ \|', f'| lessons | {les} |', content)
content = re.sub(r'\| memory files \| \d+\+ \|', f'| memory files | {mem}+ |', content)
content = re.sub(r'\| harvest-tracker entries \|.*', f'| harvest-tracker entries | {ht_total} | \`history/harvest-tracker.json\`（{ht_created} created, {ht_archived} archived）|', content)

with open(sys.argv[1], 'w', encoding='utf-8') as f:
    f.write(content)
" "$DIGEST" "$TODAY" "$CP_COUNT" "$LESSON_COUNT" "$MEM_COUNT" "$HT_TOTAL" "$HT_CREATED" "$HT_ARCHIVED"

# --- 3. Todos: known pattern checks ---
REF_COUNT=$(find "$MEMORY_DIR/priority" "$MEMORY_DIR/workspace" "$MEMORY_DIR/manual" -name "ref_*.md" 2>/dev/null | wc -l | tr -d ' ')
if [ "$REF_COUNT" -ge 4 ]; then
  python3 -c "
import sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    content = f.read()
content = content.replace('- [ ] Memory 系统补齐', '- [x] Memory 系统补齐')
with open(sys.argv[1], 'w', encoding='utf-8') as f:
    f.write(content)
" "$DIGEST"
fi

if [ -f "$HOME/.zshrc" ]; then
  STRAY=$(python3 -c "
lines = open('$HOME/.zshrc').readlines()[15:18]
print(sum(1 for l in lines if 'echo' in l))
" 2>/dev/null) || STRAY=0
  if [ "$STRAY" -eq 0 ] 2>/dev/null; then
    python3 -c "
import sys
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    content = f.read()
content = content.replace('- [ ] .zshrc 清理', '- [x] .zshrc 清理')
with open(sys.argv[1], 'w', encoding='utf-8') as f:
    f.write(content)
" "$DIGEST"
  fi
fi

echo "[digest-refresh] $TODAY done | cp=$CP_COUNT lessons=$LESSON_COUNT mem=$MEM_COUNT ht=$HT_TOTAL"
