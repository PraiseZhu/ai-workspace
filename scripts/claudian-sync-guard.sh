#!/usr/bin/env bash
# claudian-sync-guard.sh — 每分钟 cron 检查
# 当 iCloud 同步覆盖导致 claudian 丢失时自动恢复
# 正常情况静默退出，仅恢复/出错时写日志

set -euo pipefail

VAULT_DIR="$HOME/Library/Mobile Documents/iCloud~md~obsidian/Documents"
PLUGINS_JSON="$VAULT_DIR/.obsidian/community-plugins.json"
PLUGIN_DIR="$VAULT_DIR/.obsidian/plugins/claudian"
BACKUP_DIR="$HOME/.claude/data/claudian-backup"
LOG="$HOME/Library/Logs/claudian-sync-guard.log"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG"; }

# 前置检查
[[ ! -f "$PLUGINS_JSON" ]] && exit 0
[[ ! -d "$BACKUP_DIR" ]] || [[ ! -f "$BACKUP_DIR/main.js" ]] && exit 0

# 判断是否正常：列表中有 claudian AND 插件目录完整
json_ok=false
dir_ok=false
grep -Fq '"claudian"' "$PLUGINS_JSON" && json_ok=true
[[ -d "$PLUGIN_DIR" ]] && [[ -f "$PLUGIN_DIR/main.js" ]] && dir_ok=true

$json_ok && $dir_ok && exit 0

# ---- 需要恢复 ----
log "!! claudian 丢失 (json=$json_ok, dir=$dir_ok)，开始恢复..."

# 恢复插件目录
if ! $dir_ok; then
  mkdir -p "$PLUGIN_DIR"
  cp "$BACKUP_DIR/main.js" "$PLUGIN_DIR/main.js"
  cp "$BACKUP_DIR/main.js.bak" "$PLUGIN_DIR/main.js.bak" 2>/dev/null || true
  cp "$BACKUP_DIR/manifest.json" "$PLUGIN_DIR/manifest.json"
  cp "$BACKUP_DIR/styles.css" "$PLUGIN_DIR/styles.css"
  [[ ! -f "$PLUGIN_DIR/data.json" ]] && cp "$BACKUP_DIR/data.json" "$PLUGIN_DIR/data.json" 2>/dev/null || true
  log "插件目录已恢复"
fi

# 恢复 community-plugins.json
if ! $json_ok; then
  python3 -c "
import json
with open('$PLUGINS_JSON', 'r') as f:
    plugins = json.load(f)
if 'claudian' not in plugins:
    plugins.append('claudian')
    with open('$PLUGINS_JSON', 'w') as f:
        json.dump(plugins, f)
"
  log "community-plugins.json 已修复"
fi

log "claudian 恢复完成"
