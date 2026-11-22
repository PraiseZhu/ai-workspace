#!/usr/bin/env bash
# audit-skill-descriptions.sh
# 扫描所有 ~/.claude/skills/<name>/SKILL.md 的 frontmatter description 字段
# 输出 token 估算 + 文件路径，按 token 倒序排
# 估算法：粗略字符权重（英文字母 0.25 t/B，中文字符 1.0 t/B，符号 0.3 t/B）
# 与 tiktoken 真实 token 数有 ±20% 偏差，但足以筛选 ">40 token" 的目标
#
# Usage:
#   bash ~/.claude/scripts/maintenance/audit-skill-descriptions.sh           # 全量
#   bash ~/.claude/scripts/maintenance/audit-skill-descriptions.sh --top 30  # 只看 top 30

set -euo pipefail

SKILLS_DIR="$HOME/.claude/skills"
TOP_N=0
[ "${1:-}" = "--top" ] && TOP_N="${2:-30}"

estimate_tokens() {
  local text="$1"
  python3 -c "
import sys
text = sys.stdin.read()
# 粗估：中文 1 char ≈ 1 token，英文/数字/符号 1 char ≈ 0.3 token
chinese = sum(1 for c in text if '一' <= c <= '鿿')
other = len(text) - chinese
print(int(chinese * 1.0 + other * 0.3))
" <<< "$text"
}

results=()
for skill_md in "$SKILLS_DIR"/*/SKILL.md; do
  [ -f "$skill_md" ] || continue
  # Extract description field from YAML frontmatter
  desc=$(awk '/^---$/{c++;next} c==1 && /^description:/{flag=1; sub(/^description:[[:space:]]*/, ""); print; flag=0; next} c==1 && flag && /^[[:space:]]/{print} c==2{exit}' "$skill_md" | tr '\n' ' ')
  [ -z "$desc" ] && continue
  tokens=$(estimate_tokens "$desc")
  results+=("$tokens|$skill_md|$desc")
done

# Sort desc by tokens
printf '%s\n' "${results[@]}" | sort -rn -t '|' -k1 | {
  if [ "$TOP_N" -gt 0 ]; then
    head -n "$TOP_N"
  else
    cat
  fi
} | awk -F '|' '{
  tokens=$1; path=$2; desc=substr($0, length($1)+length($2)+3)
  printf "%4d  %s\n      %.150s\n\n", tokens, path, desc
}'
