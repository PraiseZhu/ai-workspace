#!/usr/bin/env bash
# safe-pull-dotclaude.sh — 白名单定向同步 ~/.claude 系统仓
#
# 用法: bash ~/.claude/scripts/safe-pull-dotclaude.sh [--dry-run]
#
# 只 fetch + 白名单 restore，绝不碰登录态/运行态文件。
# 设计目标：Mac Mini 拉取时保护 Claude 登录态不被踢。

set -euo pipefail

DOTCLAUDE="$HOME/.claude"
REMOTE="claude-home-backup"
BRANCH="main"
DRY_RUN=false
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=true

cd "$DOTCLAUDE" || { echo "ERROR: 无法进入 $DOTCLAUDE"; exit 1; }

# ── 黑名单（绝不碰） ──

BLACKLIST_FILES=(
  "settings.json"
  "settings.local.json"
  ".credentials.json"
  "ecc/state.db"
  ".last-cleanup"
  "daemon.lock"
  "daemon.status.json"
  "daemon.log"
  "workday-status.json"
  "scripts/claude-ai-gateway-key.sh"
  "memory"
)

BLACKLIST_DIRS=(
  "sessions/"
  "session-env/"
  "state/"
  "daemon/"
  "cache/"
  "telemetry/"
  "jobs/"
)

is_blacklisted() {
  local file="$1"
  for bf in "${BLACKLIST_FILES[@]}"; do
    [[ "$file" == "$bf" ]] && return 0
  done
  for bd in "${BLACKLIST_DIRS[@]}"; do
    [[ "$file" == "$bd"* ]] && return 0
  done
  return 1
}

# ── 白名单（允许同步的目录和根文件） ──

WHITELIST_DIRS=(
  ".agents/"
  "commands/"
  "rules/"
  "rules-lib/"
  "scripts/"
  "skills/"
  "templates/"
  "projects/"
  "review-baselines/"
  "history/"
  "mcp-configs/"
)

WHITELIST_ROOT_FILES=(
  ".gitignore"
  "CLAUDE.md"
  "environment-reference.md"
)

is_whitelisted() {
  local file="$1"
  for wf in "${WHITELIST_ROOT_FILES[@]}"; do
    [[ "$file" == "$wf" ]] && return 0
  done
  for wd in "${WHITELIST_DIRS[@]}"; do
    [[ "$file" == "$wd"* ]] && return 0
  done
  return 1
}

# ── 1. Fetch ──

if ! git fetch "$REMOTE" "$BRANCH" --quiet 2>/dev/null; then
  echo "ERROR: fetch $REMOTE/$BRANCH 失败"
  exit 1
fi

LOCAL_HEAD=$(git rev-parse HEAD)
REMOTE_HEAD=$(git rev-parse "$REMOTE/$BRANCH")

if [[ "$LOCAL_HEAD" == "$REMOTE_HEAD" ]]; then
  echo "UPTODATE"
  exit 0
fi

LOCAL_SHORT=$(git rev-parse --short HEAD)
REMOTE_SHORT=$(git rev-parse --short "$REMOTE/$BRANCH")

# ── 2. Diff ──

DIFF_OUTPUT=$(git diff --name-status HEAD "$REMOTE/$BRANCH")

if [[ -z "$DIFF_OUTPUT" ]]; then
  echo "UPTODATE"
  exit 0
fi

# ── 3. Classify and sync ──

SYNCED_COUNT=0
DELETED_COUNT=0
SKIPPED_BLACK_COUNT=0
SKIPPED_UNKNOWN_COUNT=0
ERROR_COUNT=0

while IFS=$'\t' read -r status file rename_target; do
  # 处理 rename：R100\told\tnew
  if [[ "$status" == R* ]]; then
    if is_whitelisted "$file" && ! is_blacklisted "$file"; then
      if [[ "$DRY_RUN" == false ]]; then
        rm -f "$file" 2>/dev/null
      fi
      DELETED_COUNT=$((DELETED_COUNT + 1))
    fi
    file="$rename_target"
    status="A"
  fi

  if is_blacklisted "$file"; then
    SKIPPED_BLACK_COUNT=$((SKIPPED_BLACK_COUNT + 1))
    continue
  fi

  if ! is_whitelisted "$file"; then
    SKIPPED_UNKNOWN_COUNT=$((SKIPPED_UNKNOWN_COUNT + 1))
    continue
  fi

  case "$status" in
    A|M)
      if [[ "$DRY_RUN" == true ]]; then
        echo "  [dry-run] restore: $file"
        SYNCED_COUNT=$((SYNCED_COUNT + 1))
      else
        if git restore --source="$REMOTE/$BRANCH" -- "$file" 2>/dev/null; then
          SYNCED_COUNT=$((SYNCED_COUNT + 1))
        else
          echo "  ERROR: restore 失败: $file"
          ERROR_COUNT=$((ERROR_COUNT + 1))
        fi
      fi
      ;;
    D)
      if [[ "$DRY_RUN" == true ]]; then
        echo "  [dry-run] delete: $file"
      else
        rm -f "$file" 2>/dev/null
      fi
      DELETED_COUNT=$((DELETED_COUNT + 1))
      ;;
  esac
done <<< "$DIFF_OUTPUT"

# ── 4. 验证登录态 ──

VERIFY="SKIP"
if [[ "$DRY_RUN" == false ]]; then
  VERIFY=$(node -e '
    const fs = require("fs");
    try {
      const s = JSON.parse(fs.readFileSync("'"$DOTCLAUDE"'/settings.json","utf8"));
      const ok = Boolean(s.apiKeyHelper)
        && Boolean(s.env && s.env.ANTHROPIC_BASE_URL)
        && Boolean(s.env && s.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY);
      console.log(ok ? "PASS" : "FAIL");
    } catch(e) { console.log("FAIL"); }
  ' 2>/dev/null || echo "FAIL")
fi

# ── 5. 输出 ──

echo "DOTCLAUDE_SYNC: $LOCAL_SHORT → $REMOTE_SHORT"
echo "  同步: ${SYNCED_COUNT} 个文件"
echo "  删除: ${DELETED_COUNT} 个文件"
echo "  跳过(黑名单): ${SKIPPED_BLACK_COUNT} 个"
echo "  跳过(未知): ${SKIPPED_UNKNOWN_COUNT} 个"
echo "  错误: ${ERROR_COUNT} 个"
echo "  登录态: ${VERIFY}"

[[ "$VERIFY" == "FAIL" ]] && exit 2
[[ "$ERROR_COUNT" -gt 0 ]] && exit 1
exit 0
