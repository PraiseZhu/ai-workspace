#!/usr/bin/env bash
# sod-todo-freshness.sh — SOD 待办新鲜度验证（脚本化兜底）
#
# 扫描 ~/.claude/history/todos/*.md 中文件日期 ≥ 2 天前的 [ ] 待办，
# 提取 {keywords}，到 Project*/tests/ 找匹配测试文件并跑 pytest。
#
# 输出（stdout）：markdown 片段，由 SOD 流程嵌入简报；零结果静默退 0。
# 行为：只读 + 只跑测试，不改 todo 文件（守 SOD 只读约定）。
#
# 安全约束：
#   - 测试文件 realpath 必须落在 AI-Agent/Claude/projects/Project */tests/ 下
#   - pytest 从对应 git 项目根执行
#   - PYTHONDONTWRITEBYTECODE=1 + -p no:cacheprovider 避免写 pycache/pytest-cache

set -uo pipefail

TODOS_DIR="$HOME/.claude/history/todos"
WORKSPACE="$HOME/AI-Agent/Claude"
PROJECTS_ROOT="$WORKSPACE/projects"
TODAY_TS=$(date +%s)
CUTOFF_DAYS=2
MAX_AGE_DAYS=7
MAX_OUTPUT_LINES=8
CUTOFF_TS=$((TODAY_TS - CUTOFF_DAYS * 86400))
MAX_AGE_TS=$((TODAY_TS - MAX_AGE_DAYS * 86400))

[[ -d "$TODOS_DIR" ]] || exit 0

# --- 收集 ≥2 天前的 todo 文件（按文件名日期判断，不看 mtime）---
OLD_FILES=()
for f in "$TODOS_DIR"/*.md; do
  [[ -f "$f" ]] || continue
  base=$(basename "$f" .md)
  if [[ "$base" =~ ^([0-9]{4})-([0-9]{2})-([0-9]{2})$ ]]; then
    file_ts=$(date -j -f "%Y-%m-%d" "$base" "+%s" 2>/dev/null || date -d "$base" "+%s" 2>/dev/null || echo 0)
    if [[ "$file_ts" -gt 0 && "$file_ts" -le "$CUTOFF_TS" && "$file_ts" -ge "$MAX_AGE_TS" ]]; then
      OLD_FILES+=("$f")
    fi
  fi
done

[[ ${#OLD_FILES[@]} -eq 0 ]] && exit 0

# --- 验证测试文件路径安全 ---
_is_safe_test_path() {
  local f="$1"
  local rp
  rp=$(realpath "$f" 2>/dev/null) || return 1
  # 必须在 AI-Agent/Claude/projects/Project */tests/ 下
  case "$rp" in
    "$PROJECTS_ROOT"/Project\ */tests/*) return 0 ;;
    *) return 1 ;;
  esac
}

# --- 找测试文件对应的 git 项目根 ---
_find_project_root() {
  local f="$1"
  local rp
  rp=$(realpath "$f" 2>/dev/null) || return 1
  local dir="${rp%/tests/*}"
  if [[ -d "$dir/.git" ]]; then
    echo "$dir"
  fi
}

# --- 对每个老文件扫描 [ ] 条目 ---
RESULTS=""
SCANNED=0
HIT=0

for f in "${OLD_FILES[@]}"; do
  base=$(basename "$f" .md)
  while IFS= read -r line; do
    SCANNED=$((SCANNED + 1))
    # 提取 {keywords}（逗号分隔）
    if [[ "$line" =~ \{([^}]+)\} ]]; then
      keywords="${BASH_REMATCH[1]}"
    else
      keywords=""
    fi
    summary=$(echo "$line" | sed -E 's/^- \[ \] //; s/\{[^}]*\}//' | awk '{
      if (length($0) > 50) print substr($0, 1, 50) "…"; else print $0
    }')

    if [[ -z "$keywords" ]]; then
      RESULTS+="- 待人工核对: ${summary} [>${CUTOFF_DAYS}d 无关键词] (来源 ${base}.md)"$'\n'
      continue
    fi

    first_kw=$(echo "$keywords" | cut -d',' -f1 | tr -d ' ')
    test_files=$(find "$PROJECTS_ROOT"/Project*/tests -type f \( -name "test_*${first_kw}*.py" -o -name "*${first_kw}*_test.py" \) 2>/dev/null | head -3)

    if [[ -z "$test_files" ]]; then
      RESULTS+="- 待人工核对: ${summary} [>${CUTOFF_DAYS}d 无测试 — 关键词 ${first_kw}] (来源 ${base}.md)"$'\n'
      continue
    fi

    # 过滤：只保留 realpath 在 Project*/tests/ 下的文件，且同属一个项目根
    safe_arr=()
    proj_root=""
    cross_project_skipped=0
    while IFS= read -r tf; do
      [[ -z "$tf" ]] && continue
      if _is_safe_test_path "$tf"; then
        tf_root=$(_find_project_root "$tf")
        if [[ -z "$proj_root" ]]; then
          proj_root="$tf_root"
          safe_arr+=("$tf")
        elif [[ "$tf_root" = "$proj_root" ]]; then
          safe_arr+=("$tf")
        else
          cross_project_skipped=$((cross_project_skipped + 1))
        fi
      fi
    done <<< "$test_files"

    if [[ $cross_project_skipped -gt 0 ]]; then
      RESULTS+="- 待人工核对: ${summary} [>${CUTOFF_DAYS}d 跨项目测试已跳过 ${cross_project_skipped} 个] (来源 ${base}.md)"$'\n'
    fi

    if [[ ${#safe_arr[@]} -eq 0 ]]; then
      RESULTS+="- 待人工核对: ${summary} [>${CUTOFF_DAYS}d 测试路径不安全] (来源 ${base}.md)"$'\n'
      continue
    fi

    test_count=${#safe_arr[@]}

    # 从对应 git 项目根跑 pytest，避免写 pycache/pytest-cache
    # 无 git 项目根时不执行 pytest，防止从非 git cwd 意外跑测试
    if [[ -z "$proj_root" ]]; then
      RESULTS+="- 待人工核对: ${summary} [>${CUTOFF_DAYS}d 无 git 项目根 — 关键词 ${first_kw}] (来源 ${base}.md)"$'\n'
      continue
    fi
    pytest_out=""
    pytest_out=$(cd "$proj_root" && timeout 30 env PYTHONDONTWRITEBYTECODE=1 \
      pytest "${safe_arr[@]}" -p no:cacheprovider --tb=no -q 2>&1 | tail -3 || echo "TIMEOUT")

    if echo "$pytest_out" | grep -qE "passed" && ! echo "$pytest_out" | grep -qE "failed|error|TIMEOUT"; then
      pass_line=$(echo "$pytest_out" | grep -oE "[0-9]+ passed" | head -1)
      RESULTS+="- 自动验证: ${summary} → ${pass_line} (建议手动改 [x] — 来源 ${base}.md)"$'\n'
      HIT=$((HIT + 1))
    else
      RESULTS+="- 待人工核对: ${summary} [>${CUTOFF_DAYS}d 测试未过 — ${test_count} 个测试文件] (来源 ${base}.md)"$'\n'
    fi
  done < <(grep '^- \[ \] ' "$f")
done

# --- 输出 markdown 片段 ---
if [[ -n "$RESULTS" ]]; then
  TOTAL_LINES=$(echo "$RESULTS" | grep -c '^-')
  echo "**待办新鲜度验证** (扫描 ${SCANNED} 条 [${CUTOFF_DAYS}-${MAX_AGE_DAYS}]d 待办，${HIT} 条建议标 [x]):"
  HITS=$(echo "$RESULTS" | grep '^- 自动验证:')
  MISSES=$(echo "$RESULTS" | grep '^- 待人工核对:')
  REMAINING=$MAX_OUTPUT_LINES
  if [[ -n "$HITS" ]]; then
    echo "$HITS" | head -n "$REMAINING"
    HIT_SHOWN=$(echo "$HITS" | head -n "$REMAINING" | wc -l | tr -d ' ')
    REMAINING=$((REMAINING - HIT_SHOWN))
  fi
  if [[ "$REMAINING" -gt 0 && -n "$MISSES" ]]; then
    echo "$MISSES" | head -n "$REMAINING"
  fi
  if [[ "$TOTAL_LINES" -gt "$MAX_OUTPUT_LINES" ]]; then
    OVERFLOW=$((TOTAL_LINES - MAX_OUTPUT_LINES))
    echo "  ... 还有 ${OVERFLOW} 条未列出（运行 \`bash ~/.claude/scripts/sod-todo-freshness.sh\` 查看完整）"
  fi
fi
