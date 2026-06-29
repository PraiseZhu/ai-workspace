#!/bin/bash
# Gate 2: Stop hook — 待办提醒（非阻塞）
#
# 每次 Agent 响应后触发。仅在检测到结束意图且有 [>] 条目时通过 stderr 提醒。
# 所有输出走 stderr → Agent 可见但不被强制回应（不打断多步任务）。
#
# 边界处理：
#   E1: 结束意图检测 + debounce（同会话最多提醒 2 次）
#   E6: 非工作时间不门控

# --- 读取 stdin（Agent 响应文本）---
RESPONSE=$(cat)

# --- E6: 非工作时间检查 ---
WORKDAY_STATUS="$HOME/.claude/state/workday-status.json"
if [ -f "$WORKDAY_STATUS" ] && grep -q '"status":"off"' "$WORKDAY_STATUS" 2>/dev/null; then
    exit 0
fi

# --- 找最新待办文件 ---
TODOS_DIR="$HOME/.claude/history/todos"
# Sort by filename (date-based names), not mtime
LATEST=$(ls "$TODOS_DIR"/*.md 2>/dev/null | sort -r | head -1)

if [ -z "$LATEST" ]; then
    exit 0
fi

# --- 统计 [>] 条目 ---
IN_PROGRESS=$(grep -c '^\- \[>\]' "$LATEST" 2>/dev/null || true)
IN_PROGRESS=${IN_PROGRESS:-0}

if [ "$IN_PROGRESS" -eq 0 ]; then
    exit 0
fi

# --- E1: 结束意图检测 ---
# 检测 Agent 响应中的结束信号
HAS_END_INTENT=false

# 中文结束词
if echo "$RESPONSE" | grep -qE '(完成|搞定|已完成|已经.*完成|以上是|就这些|做完了|处理完|结束|收工)'; then
    HAS_END_INTENT=true
fi

# 英文结束词
if echo "$RESPONSE" | grep -qiE '(done|finished|completed|all set|that.s it|wrapped up)'; then
    HAS_END_INTENT=true
fi

# 以问号结尾（问用户下一步）
if echo "$RESPONSE" | tail -5 | grep -qE '[？?]\s*$'; then
    HAS_END_INTENT=true
fi

# 短响应（< 200 字符，通常是收尾）
RESP_LEN=${#RESPONSE}
if [ "$RESP_LEN" -lt 200 ] && [ "$RESP_LEN" -gt 0 ]; then
    HAS_END_INTENT=true
fi

if [ "$HAS_END_INTENT" = false ]; then
    exit 0
fi

# --- E1: Debounce — 同会话最多提醒 2 次 ---
SESSION_ID="${CLAUDE_SESSION_ID:-default}"
# 清理 session ID 中的非法字符
SAFE_SESSION_ID=$(echo "$SESSION_ID" | tr -cd 'a-zA-Z0-9_-' | head -c 64)
FLAG_FILE="${TMPDIR:-/tmp}/todo-gate-${SAFE_SESSION_ID}.flag"

BLOCK_COUNT=0
if [ -f "$FLAG_FILE" ]; then
    BLOCK_COUNT=$(cat "$FLAG_FILE" 2>/dev/null || echo 0)
fi

if [ "$BLOCK_COUNT" -ge 2 ]; then
    # 已提醒 2 次，不再提醒
    exit 0
fi

# 递增计数
BLOCK_COUNT=$((BLOCK_COUNT + 1))
echo "$BLOCK_COUNT" > "$FLAG_FILE"

# --- 输出提醒消息（stderr，不打断 Agent）---
ITEMS=$(grep '^\- \[>\]' "$LATEST" | sed 's/^- \[>\] /  - /' | head -5)

echo "[TODO-GATE] 检测到结束意图，但有 ${IN_PROGRESS} 条待办仍标记 [>]：" >&2
echo "$ITEMS" >&2
echo "" >&2
echo "操作：已完成的改为 [x]（附 evidence），未完成的改回 [ ]。" >&2
echo "文件: $LATEST" >&2
echo "(本会话已提醒 ${BLOCK_COUNT}/2 次)" >&2
