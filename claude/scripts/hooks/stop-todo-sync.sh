#!/bin/bash
# stop-todo-sync.sh
# Stop hook: block Agent from stopping if there are [>] (in-progress) todos
# that should be marked [x] (done) or reverted to [ ] (pending).
#
# Reads stdin (assistant response), checks todo files, outputs reminder if needed.
# Non-empty stdout → Agent continues; empty stdout → Agent stops normally.

cat > /dev/null  # consume stdin

TODOS_DIR="$HOME/.claude/history/todos"
LATEST=$(ls -t "$TODOS_DIR"/*.md 2>/dev/null | head -1)

if [ -z "$LATEST" ]; then
    exit 0
fi

# Extract in-progress items
IN_PROGRESS=$(grep -c '^\- \[>\]' "$LATEST" 2>/dev/null || true)
IN_PROGRESS=${IN_PROGRESS:-0}

if [ "$IN_PROGRESS" -gt 0 ]; then
    ITEMS=$(grep '^\- \[>\]' "$LATEST" | sed 's/^- \[>\] /  - /' | head -5)
    echo "[TODO SYNC] 有 ${IN_PROGRESS} 条待办标记为 [>] 进行中："
    echo "$ITEMS"
    echo "请将已完成的标记为 [x]（附 evidence），未完成的改回 [ ]。"
    echo "待办文件: $LATEST"
fi
