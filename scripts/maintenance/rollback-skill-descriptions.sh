#!/usr/bin/env bash
# rollback-skill-descriptions.sh
# 恢复 Phase D（skill description 精简）的备份
#
# Usage:
#   bash ~/.claude/scripts/maintenance/rollback-skill-descriptions.sh <backup-dir>
#
# 备份目录结构：
#   <backup-dir>/skills/<skill-name>/SKILL.md.before

set -euo pipefail

BACKUP_DIR="${1:-}"
[ -z "$BACKUP_DIR" ] && { echo "Usage: $0 <backup-dir>"; exit 1; }
[ -d "$BACKUP_DIR" ] || { echo "Not a directory: $BACKUP_DIR"; exit 1; }

count=0
fail=0
for backup_file in "$BACKUP_DIR"/skills/*/SKILL.md.before; do
  [ -f "$backup_file" ] || continue
  skill_name=$(basename "$(dirname "$backup_file")")
  target="$HOME/.claude/skills/$skill_name/SKILL.md"
  if [ -f "$target" ]; then
    cp "$backup_file" "$target" && {
      echo "✓ restored $skill_name"
      count=$((count + 1))
    } || {
      echo "✗ failed $skill_name"
      fail=$((fail + 1))
    }
  else
    echo "skip $skill_name (target not found)"
  fi
done

echo ""
echo "Restored: $count"
echo "Failed: $fail"
[ "$fail" -gt 0 ] && exit 1 || exit 0
