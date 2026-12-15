#!/usr/bin/env bash
# check-projects-compliance.sh — 项目合规体检（手动跑，脱离 agent）
# 用法:
#   bash ~/.claude/scripts/check-projects-compliance.sh        # 只检查
#   bash ~/.claude/scripts/check-projects-compliance.sh --fix  # 检查 + 自动补 pre-commit hook
#
# 退出码:
#   0  全部合规
#   1  有项目不合规
#   2  脚本自身错误（workspace 不存在等）

set -uo pipefail

FIX=0
ROOT="${AI_AGENT_ROOT:-$HOME/AI-Agent}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --fix) FIX=1; shift ;;
    --root)
      [[ -n "${2:-}" ]] || { echo "--root 缺少路径" >&2; exit 2; }
      ROOT="$2"; shift 2 ;;
    --root=*) ROOT="${1#--root=}"; shift ;;
    *) echo "用法：check-projects-compliance.sh [--fix] [--root <AI-Agent 根>]" >&2; exit 2 ;;
  esac
done

WS="$ROOT/Claude"
PROJECTS_ROOT="$WS/projects"
HOOK_SRC="${CLAUDE_HOME:-$HOME/.claude}/scripts/pre-commit-generic.sh"
EXCEPTIONS="$WS/reference/project-compliance-exceptions.tsv"

if [[ ! -d "$WS" ]]; then
  echo "ERROR: workspace 不存在: $WS" >&2
  exit 2
fi
if [[ ! -d "$PROJECTS_ROOT" ]]; then
  echo "ERROR: projects 目录不存在: $PROJECTS_ROOT" >&2
  exit 2
fi

PASS_COUNT=0
FAIL_COUNT=0
FIXED_COUNT=0
declare -a FAIL_DETAIL

PERSONAL_GITHUB_OWNER="${COMPLIANCE_PERSONAL_OWNER:-PraiseZhu}"

exception_reason() {
  local project_name="$1"
  [[ -f "$EXCEPTIONS" ]] || return 0
  awk -F '\t' -v name="$project_name" '$1 == name && $2 == "exempt" { print $3; exit }' "$EXCEPTIONS"
}

# realpath 在 Git Bash（Windows）上不会把 `D:/x` 归一成 `/d/x`，
# 而 `pwd -P` 在 Git Bash 上不解开 Windows `<SYMLINKD>`（如 `~/AI-Agent -> D:\...`），
# 在 macOS Bash 3.2 内建 `pwd -P` 则会保留 APFS 入参大小写。
# 因此先用物理 `cd -P --` 配合外部 `env pwd -P`（失败退回内建 `pwd -P`）归一盘符与物理路径，
# 再对结果尝试 `realpath --` 解开 Windows 目录符号链接；若 `realpath` 不可用则保留前者。
resolve_real_dir() {
  local path="$1" resolved="" canonical=""
  if [[ -n "$path" && -d "$path" ]]; then
    resolved=$(unset CDPATH; cd -P -- "$path" >/dev/null 2>&1 && { env pwd -P 2>/dev/null || pwd -P 2>/dev/null; } || true)
  fi
  if [[ -n "$resolved" ]]; then
    canonical=$(realpath -- "$resolved" 2>/dev/null || true)
    if [[ -n "$canonical" ]]; then
      resolved="$canonical"
    fi
  else
    resolved=$(realpath -- "$path" 2>/dev/null || echo "")
  fi
  printf '%s' "$resolved"
}

non_personal_origin_reason() {
  local proj="$1"
  [[ -d "$proj/.git" ]] || return 0
  # 仅在项目自身就是独立 git 顶层时读 origin，避免继承上层仓库的远端
  local actual actual_real expected_real origin
  actual=$(cd "$proj" && git rev-parse --show-toplevel 2>/dev/null || true)
  [[ -n "$actual" ]] || return 0
  actual_real=$(resolve_real_dir "$actual")
  expected_real=$(resolve_real_dir "$proj")
  [[ -n "$actual_real" && "$actual_real" == "$expected_real" ]] || return 0

  origin=$(git -C "$proj" remote get-url origin 2>/dev/null || true)
  [[ -n "$origin" ]] || return 0

  # 本地路径和 file:// 远端不按外部托管仓豁免
  case "$origin" in
    /*|./*|../*|file://*) return 0 ;;
  esac
  local drive_re='^[A-Za-z]:[/\\]'
  if [[ "$origin" =~ $drive_re ]]; then
    return 0
  fi

  local host="" path="" owner="" repo_rest=""
  local url_re='^[a-zA-Z][a-zA-Z0-9+.-]*://([^/]+)/(.+)$'
  local scp_re='^([^/:]+):(.+)$'
  if [[ "$origin" == *"://"* ]]; then
    if [[ "$origin" =~ $url_re ]]; then
      host="${BASH_REMATCH[1]}"
      path="${BASH_REMATCH[2]}"
    else
      return 0
    fi
  elif [[ "$origin" =~ $scp_re ]]; then
    host="${BASH_REMATCH[1]}"
    path="${BASH_REMATCH[2]}"
  else
    return 0
  fi

  # 去掉可选的 user@ 和 :port
  host="${host##*@}"
  host="${host%%:*}"
  while [[ "$path" == /* ]]; do path="${path#/}"; done
  while [[ "$path" == */ ]]; do path="${path%/}"; done
  [[ "$path" == */* ]] || return 0
  owner="${path%%/*}"
  repo_rest="${path#*/}"
  while [[ "$repo_rest" == /* ]]; do repo_rest="${repo_rest#/}"; done
  [[ -n "$host" && -n "$owner" && -n "$repo_rest" ]] || return 0

  local host_lc owner_lc personal_lc
  host_lc=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  owner_lc=$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')
  personal_lc=$(printf '%s' "$PERSONAL_GITHUB_OWNER" | tr '[:upper:]' '[:lower:]')

  if [[ ("$host_lc" == "github.com" || "$host_lc" == "ssh.github.com") && "$owner_lc" == "$personal_lc" ]]; then
    return 0
  fi

  echo "外部仓（origin 非个人账号 ${PERSONAL_GITHUB_OWNER}，不写入住户约定文件）"
}

echo "=== 项目合规体检 ($(date +%Y-%m-%d)) ==="
echo ""

shopt -s nullglob
for proj in "$PROJECTS_ROOT"/Project*/; do
  proj="${proj%/}"
  [[ -d "$proj" ]] || continue
  name=$(basename "$proj")
  exempt="$(exception_reason "$name")"
  if [[ -z "$exempt" ]]; then
    exempt="$(non_personal_origin_reason "$proj")"
  fi
  if [[ -n "$exempt" ]]; then
    printf "%-22s %s\n" "$name" "[EXEMPT: $exempt]"
    PASS_COUNT=$((PASS_COUNT+1))
    continue
  fi
  failed=()

  # D1: git toplevel 必须是项目自身（防 fallback 到上层 repo）
  if [[ -d "$proj/.git" ]]; then
    actual=$(cd "$proj" && git rev-parse --show-toplevel 2>/dev/null || true)
    if [[ -n "$actual" ]]; then
      actual_real=$(resolve_real_dir "$actual")
      expected_real=$(resolve_real_dir "$proj")
      if [[ -n "$actual_real" && "$actual_real" == "$expected_real" ]]; then
        d1="✓"
      else
        d1="✗"; failed+=("git toplevel 错位")
      fi
    else
      d1="✗"; failed+=("git 无效")
    fi
  else
    d1="✗"; failed+=("无 .git")
  fi

  # D2: .gitignore，且保留基础敏感文件排除
  if [[ -s "$proj/.gitignore" ]] &&
    grep -Eq '^[[:space:]]*(\*\*/)?(\.env|\.env\*|\*\.env)([[:space:]]|$)' "$proj/.gitignore" &&
    grep -Eq '^[[:space:]]*(\*\*/)?\*\.pem([[:space:]]|$)' "$proj/.gitignore" &&
    grep -Eq '^[[:space:]]*(\*\*/)?\*\.key([[:space:]]|$)' "$proj/.gitignore" &&
    grep -Eq '^[[:space:]]*\.DS_Store([[:space:]]|$)' "$proj/.gitignore"; then
    d2="✓"
  else
    d2="✗"; failed+=(".gitignore 缺少 .env、*.pem、*.key 或 .DS_Store")
  fi

  # D3: CLAUDE.md
  if [[ -f "$proj/CLAUDE.md" ]]; then d3="✓"; else d3="✗"; failed+=("缺 CLAUDE.md"); fi

  # D4: VERSIONING.md
  if [[ -f "$proj/VERSIONING.md" ]]; then d4="✓"; else d4="✗"; failed+=("缺 VERSIONING.md"); fi

  # D4b: README.md
  if [[ -f "$proj/README.md" ]]; then d4b="✓"; else d4b="✗"; failed+=("缺 README.md"); fi

  # D5: pre-commit hook 存在 + 可执行 + 是通用版
  hook="$proj/.git/hooks/pre-commit"
  if [[ -x "$hook" ]] && grep -q "pre-commit-generic.sh" "$hook" 2>/dev/null; then
    if cmp -s "$HOOK_SRC" "$hook"; then
      d5="✓"
    else
      d5="⚠(本地已改，跳过)"
    fi
  elif [[ $FIX -eq 1 && -d "$proj/.git" && -f "$HOOK_SRC" ]]; then
    mkdir -p "$proj/.git/hooks"
    if cp "$HOOK_SRC" "$hook" && chmod +x "$hook"; then
      d5="✓(修)"
      FIXED_COUNT=$((FIXED_COUNT+1))
    else
      d5="✗"; failed+=("hook 修复失败")
    fi
  else
    d5="✗"; failed+=("hook 缺/旧")
  fi

  # 输出行
  printf "%-22s %s git %s ignore %s CLAUDE %s VER %s README %s hook" \
    "$name" "$d1" "$d2" "$d3" "$d4" "$d4b" "$d5"

  if [[ ${#failed[@]} -eq 0 ]]; then
    echo "    [PASS]"
    PASS_COUNT=$((PASS_COUNT+1))
  else
    msg=$(IFS=,; echo "${failed[*]}")
    echo "    [FAIL: $msg]"
    FAIL_COUNT=$((FAIL_COUNT+1))
    FAIL_DETAIL+=("$name: $msg")
  fi
done
shopt -u nullglob

# 汇总
TOTAL=$((PASS_COUNT + FAIL_COUNT))
echo ""
echo "=== 汇总 ==="

if [[ $TOTAL -eq 0 ]]; then
  echo "未发现 projects/Project*/ 目录"
  exit 2
fi

echo "合规: $PASS_COUNT/$TOTAL | 不合规: $FAIL_COUNT/$TOTAL"
[[ $FIXED_COUNT -gt 0 ]] && echo "本次自动修复: $FIXED_COUNT 个 hook"

if [[ $FAIL_COUNT -gt 0 ]]; then
  echo ""
  echo "不合规明细:"
  for d in "${FAIL_DETAIL[@]}"; do echo "  - $d"; done
  echo ""
  echo "提示:"
  echo "  - hook 缺/旧: 加 --fix 自动覆盖"
  echo "  - VERSIONING.md / CLAUDE.md / .gitignore: 需手动从模板复制"
  echo "    模板路径: ~/.claude/skills/new-project/templates/"
  echo "  - git toplevel 错位 / 无 .git: 人工排查（勿盲目 git init）"
  exit 1
fi

echo ""
echo "✅ 全部合规"
exit 0
