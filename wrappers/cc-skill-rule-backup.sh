#!/bin/bash
# Claude Code Skill & Rule Backup
# Syncs ~/.claude/skills/ and ~/.claude/rules/ → iCloud backup
# Triggered by LaunchAgent com.claude.skill-rule-backup every 2 hours

ICLOUD_ROOT="$HOME/AI-Agent/Claude"
SKILL_SRC="$HOME/.claude/skills"
SKILL_DST="$ICLOUD_ROOT/capabilities/source/skills/claude-active"
RULE_SRC="$HOME/.claude/rules"
RULE_DST="$ICLOUD_ROOT/capabilities/source/rules"
LOG="$HOME/.local/share/launchagents/com.claude.skill-rule-backup/backup.log"
mkdir -p "$(dirname "$LOG")"

mkdir -p "$SKILL_DST" "$RULE_DST"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Backup started" >> "$LOG"

# 1. Sync skills (update only, preserve directory structure)
SKILL_COUNT=0
for SKILL_DIR in "$SKILL_SRC"/*/; do
  [ -d "$SKILL_DIR" ] || continue
  NAME=$(basename "$SKILL_DIR")
  SRC_REAL=$(realpath "$SKILL_DIR" 2>/dev/null || echo "$SKILL_DIR")
  DST_REAL=$(realpath "$SKILL_DST/$NAME" 2>/dev/null || echo "$SKILL_DST/$NAME")
  [ "$SRC_REAL" = "$DST_REAL" ] && continue
  mkdir -p "$SKILL_DST/$NAME"
  rsync -a --update "$SKILL_DIR" "$SKILL_DST/$NAME/" 2>/dev/null
  SKILL_COUNT=$((SKILL_COUNT + 1))
done
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Skills: $SKILL_COUNT dirs synced" >> "$LOG"

# 2. Sync rules (update only, preserve directory structure)
RULE_COUNT=0
if [ -d "$RULE_SRC" ]; then
  rsync -a --update "$RULE_SRC/" "$RULE_DST/" 2>/dev/null
  RULE_COUNT=$(find "$RULE_SRC" -type f -name "*.md" | wc -l | tr -d ' ')
fi
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Rules: $RULE_COUNT files synced" >> "$LOG"

# 2b. Sync rules-lib (lazy rules; same convention as rules/)
RULES_LIB_SRC="$HOME/.claude/rules-lib"
RULES_LIB_DST="$ICLOUD_ROOT/capabilities/source/rules-lib"
RULES_LIB_COUNT=0
if [ -d "$RULES_LIB_SRC" ]; then
  mkdir -p "$RULES_LIB_DST"
  rsync -a --update "$RULES_LIB_SRC/" "$RULES_LIB_DST/" 2>/dev/null
  RULES_LIB_COUNT=$(find "$RULES_LIB_SRC" -type f -name "*.md" | wc -l | tr -d ' ')
fi
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Rules-lib: $RULES_LIB_COUNT files synced" >> "$LOG"

# 3. Sync memory files
MEMORY_SRC="$HOME/.claude/projects/-Users-praise-AI-Agent-Claude/memory"
MEMORY_DST="$ICLOUD_ROOT/reference/memory"
MEMORY_COUNT=0
if [ -d "$MEMORY_SRC" ]; then
  mkdir -p "$MEMORY_DST"
  rsync -a --update "$MEMORY_SRC/" "$MEMORY_DST/" 2>/dev/null
  MEMORY_COUNT=$(find "$MEMORY_SRC" -type f | wc -l | tr -d ' ')
fi
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Memory: $MEMORY_COUNT files synced" >> "$LOG"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] Backup completed" >> "$LOG"
echo "---" >> "$LOG"
