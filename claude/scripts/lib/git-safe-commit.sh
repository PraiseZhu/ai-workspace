#!/usr/bin/env bash
# git-safe-commit.sh — 单项目安全提交（三道闸）
# 用法: git-safe-commit.sh <project_dir> <commit_message> [--dry-run]
# 退出码: 0=已提交; 1=错误; 2=跳过(secret); 3=跳过(文件量); 4=无改动; 5=跳过(用户决定)

set -uo pipefail

PROJECT_DIR=""
MESSAGE=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    *)
      if [[ -z "$PROJECT_DIR" ]]; then PROJECT_DIR="$1"
      elif [[ -z "$MESSAGE" ]]; then MESSAGE="$1"
      fi
      shift
      ;;
  esac
done

if [[ -z "$PROJECT_DIR" ]]; then
  echo "❌ 缺少项目路径" >&2
  exit 1
fi

if [[ ! -d "$PROJECT_DIR/.git" ]]; then
  echo "❌ 不是 git 仓库: $PROJECT_DIR" >&2
  exit 1
fi

cd "$PROJECT_DIR" || exit 1

# === 验证 git toplevel 是项目自身（防止沿用上层错误 repo）===
ACTUAL_TOPLEVEL=$(git rev-parse --show-toplevel 2>/dev/null)
EXPECTED_REAL=$(realpath "$PROJECT_DIR" 2>/dev/null)
ACTUAL_REAL=$(realpath "$ACTUAL_TOPLEVEL" 2>/dev/null)
if [[ "$ACTUAL_REAL" != "$EXPECTED_REAL" ]]; then
  echo "❌ git repo 错位: 项目 $PROJECT_DIR 的 git toplevel 是 $ACTUAL_TOPLEVEL" >&2
  echo "   → 项目自身 .git 可能损坏，git 沿目录树找到了上层 repo" >&2
  exit 1
fi

# === 检查 .git/index.lock（iCloud 残留检测）===
if [[ -f ".git/index.lock" ]]; then
  LOCK_AGE=$(( $(date +%s) - $(stat -f %m ".git/index.lock" 2>/dev/null || echo 0) ))
  if [[ $LOCK_AGE -gt 300 ]]; then
    echo "⚠️  检测到陈旧 index.lock (${LOCK_AGE}s)，自动清理..." >&2
    rm -f ".git/index.lock"
  else
    echo "❌ index.lock 存在 (${LOCK_AGE}s 前)，可能另一进程在用，跳过" >&2
    exit 1
  fi
fi

# === 检查是否有改动 ===
if git diff --quiet && git diff --cached --quiet && [[ -z "$(git status --porcelain)" ]]; then
  echo "ℹ️  无改动，跳过"
  exit 4
fi

# === 闸 1：文件名排除 ===
SENSITIVE_PATTERNS=(
  '\.env($|\.)'
  '\.key$'
  '\.pem$'
  'credentials'
  'secrets?\.(json|yaml|yml|toml)'
  '\.token\.json$'
  '\.auth\.json$'
  'id_rsa'
)

# 收集所有变更/新增文件
CHANGED_FILES=$(git status --porcelain | sed -E 's/^.{3}//' | sed 's/^"//;s/"$//')
SKIP_FILES=()
SAFE_FILES=()

while IFS= read -r f; do
  [[ -z "$f" ]] && continue
  matched=0
  for pat in "${SENSITIVE_PATTERNS[@]}"; do
    if echo "$f" | grep -qiE -- "$pat"; then
      SKIP_FILES+=("$f")
      matched=1
      break
    fi
  done
  if [[ $matched -eq 0 ]]; then
    SAFE_FILES+=("$f")
  fi
done <<< "$CHANGED_FILES"

if [[ ${#SKIP_FILES[@]} -gt 0 ]]; then
  echo "⚠️  闸 1 排除敏感文件名 (${#SKIP_FILES[@]} 个)：" >&2
  for f in "${SKIP_FILES[@]}"; do echo "    - $f" >&2; done
fi

if [[ ${#SAFE_FILES[@]} -eq 0 ]]; then
  echo "ℹ️  闸 1 后无可提交文件"
  exit 4
fi

# === 闸 2：内容 secret 扫描（高熵模式）===
# 复用 governance-capture.js 的模式
SECRET_REGEX=(
  '(AKIA|ASIA)[A-Z0-9]{16}'                                         # AWS
  'sk-[A-Za-z0-9_-]{20,}'                                           # OpenAI/Anthropic 风格
  'gh[pousr]_[A-Za-z0-9_]{36,}'                                     # GitHub PAT
  'eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' # JWT
  '[-]----BEGIN (RSA |EC |DSA )?PRIVATE KEY-----'                   # 私钥
  '(secret|password|token|api[_-]?key)[[:space:]]*[:=][[:space:]]*["'\''][^"'\'']{16,}' # 通用
)

SECRET_HITS=()
for f in "${SAFE_FILES[@]}"; do
  # 仅扫描存在的文本文件（删除的、二进制跳过）
  [[ ! -f "$f" ]] && continue
  if file "$f" 2>/dev/null | grep -q "binary"; then continue; fi
  # 只取 staged + unstaged 的 diff，扫描新增内容
  CONTENT=$(cat "$f" 2>/dev/null) || continue
  for re in "${SECRET_REGEX[@]}"; do
    if echo "$CONTENT" | grep -qE -- "$re"; then
      SECRET_HITS+=("$f: $re")
      break
    fi
  done
done

if [[ ${#SECRET_HITS[@]} -gt 0 ]]; then
  echo "🚨 闸 2 检测到 secret，整个项目跳过：" >&2
  for h in "${SECRET_HITS[@]}"; do echo "    - $h" >&2; done
  echo "    → 处理建议：把这些值移到 .env，加入 .gitignore" >&2
  exit 2
fi

# === 闸 3：文件量阈值 ===
FILE_COUNT=${#SAFE_FILES[@]}
if [[ $FILE_COUNT -gt 500 ]]; then
  echo "⚠️  闸 3 文件量 $FILE_COUNT > 500，跳过" >&2
  echo "    → 请检查 .gitignore 是否漏配了大目录（node_modules/ venv/ data/ 等）" >&2
  exit 3
fi

# === Dry-run 模式：仅报告 ===
if [[ $DRY_RUN -eq 1 ]]; then
  TOTAL_SIZE=$(du -sh "$PROJECT_DIR" 2>/dev/null | awk '{print $1}')
  echo "  [dry-run] 将提交 $FILE_COUNT 个文件，仓库大小 $TOTAL_SIZE"
  echo "  [dry-run] message: $MESSAGE"
  exit 0
fi

# === 执行提交 ===
if [[ -z "$MESSAGE" ]]; then
  MESSAGE="chore: 手动提交 $(date +'%Y-%m-%d %H:%M')"
fi

# 仅 add 通过闸 1 的安全文件
for f in "${SAFE_FILES[@]}"; do
  git add -- "$f" 2>/dev/null || true
done

# 检查是否真的有 staged 变更
if git diff --cached --quiet; then
  echo "ℹ️  add 后无 staged 变更，跳过"
  exit 4
fi

GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-PraiseZhu}" \
GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-290989140+PraiseZhu@users.noreply.github.com}" \
GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-PraiseZhu}" \
GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-290989140+PraiseZhu@users.noreply.github.com}" \
git commit -q -m "$MESSAGE" || {
  echo "❌ git commit 失败" >&2
  exit 1
}

HASH=$(git rev-parse --short HEAD)
echo "✅ 已提交 $HASH ($FILE_COUNT 个文件): $MESSAGE"

if [[ "${AUTO_PUSH:-0}" == "1" ]]; then
  REMOTE=$(git remote 2>/dev/null | head -1)
  if [[ -n "$REMOTE" ]]; then
    BRANCH=$(git branch --show-current)
    echo "📤 推送到 $REMOTE/$BRANCH ..."
    if git push "$REMOTE" "$BRANCH" 2>&1; then
      echo "✅ 推送成功"
    else
      echo "⚠️  推送失败，请手动 git push" >&2
    fi
  else
    echo "ℹ️  无 remote，跳过推送"
  fi
fi

exit 0
