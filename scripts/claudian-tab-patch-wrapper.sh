#!/usr/bin/env bash
# claudian-patch-wrapper.sh — LaunchAgent / cron 调用的统一补丁入口
# 检测 Claudian main.js 是否缺少补丁，自动应用全部 5 项补丁。
# 3 秒延迟等待 Obsidian 写完文件。

set -euo pipefail

VAULT_DIR="$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents"
MAIN_JS="$VAULT_DIR/.obsidian/plugins/claudian/main.js"
PATCH_SCRIPT="$HOME/AI-Agent/Claude/capabilities/source/scripts/patch-claudian-all.sh"
LOG="$HOME/Library/Logs/claudian-patch-all.log"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG"; }

# main.js 不存在则静默退出
[[ ! -f "$MAIN_JS" ]] && exit 0

# 检查所有 5 个 marker — 全部在位则无需打补丁
markers=(
  "Gateway: claude-opus-4-6"
  "[PATCH] 切 conversation"
  "Claudian Image Persist Patch"
  "VideoFrameExtractor"
  "[PATCH] Claudian Tab Switcher"
)
all_present=true
for m in "${markers[@]}"; do
  if ! grep -Fq "$m" "$MAIN_JS"; then
    all_present=false
    break
  fi
done
$all_present && exit 0

# 等待 Obsidian 写完文件
sleep 3

# 需要打补丁
log "检测到 main.js 缺少补丁，执行统一补丁..."
if output=$(bash "$PATCH_SCRIPT" 2>&1); then
  log "成功: $output"
else
  log "失败: $output"
fi
