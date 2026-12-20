#!/usr/bin/env bash
# pre-commit-generic.sh — 通用 pre-commit 防护
# 装入所有 Project*/.git/hooks/pre-commit
# 拦截：>1MB 新文件、.icloud 占位、敏感文件名、内容 secret 模式和错误作者邮箱

set -uo pipefail

RED='\033[0;31m'; YEL='\033[0;33m'; GRN='\033[0;32m'; NC='\033[0m'

STAGED=$(git diff --cached --name-only --diff-filter=ACM)
FAIL=0
ROOT=$(git rev-parse --show-toplevel)

# === 0. 作者邮箱检查 ===
EXPECTED_AUTHOR_EMAIL='290989140+PraiseZhu@users.noreply.github.com'
AUTHOR_IDENT=$(git var GIT_AUTHOR_IDENT 2>&1 || true)
AUTHOR_EMAIL=$(printf '%s\n' "$AUTHOR_IDENT" | sed -nE 's/.*<([^>]+)>.*/\1/p')
[[ -n "$AUTHOR_EMAIL" ]] || AUTHOR_EMAIL='无法读取'
if [[ "$AUTHOR_EMAIL" != "$EXPECTED_AUTHOR_EMAIL" ]]; then
  echo -e "${RED}[拦截]${NC} 作者邮箱必须是 ${EXPECTED_AUTHOR_EMAIL}，当前为 ${AUTHOR_EMAIL}"
  echo "       → git config user.email ${EXPECTED_AUTHOR_EMAIL}"
  FAIL=1
fi

[[ -z "$STAGED" ]] && exit "$FAIL"

# === 1. 大文件检查（>1MB） ===
while IFS= read -r f; do
  [[ -f "$ROOT/$f" ]] || continue
  SZ=$(stat -f %z "$ROOT/$f" 2>/dev/null || true)
  [[ "$SZ" =~ ^[0-9]+$ ]] || SZ=$(stat -c %s "$ROOT/$f" 2>/dev/null || echo 0)
  if [[ $SZ -gt 1048576 ]]; then
    HUMAN=$(awk "BEGIN{printf \"%.1fM\", $SZ/1048576}")
    echo -e "${RED}[拦截]${NC} 大文件 ($HUMAN): $f"
    echo -e "       → 应加入 .gitignore，或用 git lfs"
    FAIL=1
  fi
done <<< "$STAGED"

# === 2. iCloud 占位文件检查 ===
ICLOUD=$(echo "$STAGED" | grep -E '\.icloud$' || true)
if [[ -n "$ICLOUD" ]]; then
  echo -e "${RED}[拦截]${NC} .icloud 占位文件（未下载）："
  echo "$ICLOUD" | sed 's/^/       /'
  echo "       → 在 Finder 打开父目录触发下载，或加入 .gitignore"
  FAIL=1
fi

# === 3. 文件名级 secret 排除 ===
SECRET_FILES=$(echo "$STAGED" | grep -E '(^|/)(\.env$|\.env\.[a-z]+$|.*\.key$|.*\.pem$|credentials.*|.*-cookies\.txt$|.*\.token\.json$|\.auth\.json$)' | grep -vE '\.env\.example$' || true)
if [[ -n "$SECRET_FILES" ]]; then
  echo -e "${RED}[拦截]${NC} 敏感文件名："
  echo "$SECRET_FILES" | sed 's/^/       /'
  echo "       → 应加入 .gitignore"
  FAIL=1
fi

# === 4. 内容 secret 模式扫描 ===
# sk- 收紧:要求 sk- 后存在 ≥20 位连续字母数字(真 key 的密钥段;排除 sk-foo-bar 式连字符 CSS 类名误报)
PATTERNS='(sk-[a-zA-Z0-9_-]*[A-Za-z0-9]{20,}|ghp_[a-zA-Z0-9]{30,}|gho_[a-zA-Z0-9]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.)'
while IFS= read -r f; do
  [[ -f "$ROOT/$f" ]] || continue
  if file "$ROOT/$f" 2>/dev/null | grep -q "binary"; then continue; fi
  HIT=$(grep -E "$PATTERNS" "$ROOT/$f" 2>/dev/null | head -1 || true)
  if [[ -n "$HIT" ]]; then
    echo -e "${RED}[拦截]${NC} 疑似 secret 在: $f"
    echo "       → 请检查并清理后再 commit"
    FAIL=1
  fi
done <<< "$STAGED"

if [[ $FAIL -eq 1 ]]; then
  echo ""
  echo -e "${RED}=== Pre-commit 拦截 ===${NC}"
  echo "如确认要绕过此检查（不推荐）：git commit --no-verify"
  exit 1
fi

# === 5. PraiseZhu 仓 shebang 脚本自动补执行位（不拦提交、不改文件内容） ===
ORIGIN_URL=$(git remote get-url origin 2>/dev/null || true)
if printf '%s\n' "$ORIGIN_URL" | grep -qiE '^(https?://([^/@]+@)?github\.com/|ssh://([^/@]+@)?(ssh\.)?github\.com(:[0-9]+)?/|git@(ssh\.)?github\.com:)praisezhu/[^/]+(\.git)?/?$'; then
  FIXED_EXEC=()
  while IFS= read -r -d '' f; do
    [[ -n "$f" ]] || continue
    ENTRY=""
    IFS= read -r -d '' ENTRY < <(git --literal-pathspecs ls-files -s -z -- "$f" 2>/dev/null || true)
    [[ -n "$ENTRY" ]] || continue
    META="${ENTRY%%$'\t'*}"
    ENTRY_PATH="${ENTRY#*$'\t'}"
    [[ "$ENTRY_PATH" == "$f" ]] || continue
    INDEX_MODE=""
    INDEX_BLOB=""
    INDEX_STAGE=""
    IFS=' ' read -r INDEX_MODE INDEX_BLOB INDEX_STAGE <<< "$META"
    [[ "$INDEX_MODE" == "100644" && "$INDEX_STAGE" == "0" && -n "$INDEX_BLOB" ]] || continue
    [[ ! -L "$ROOT/$f" && -f "$ROOT/$f" ]] || continue
    HEAD2=$(git cat-file blob "$INDEX_BLOB" 2>/dev/null | LC_ALL=C head -c 2 || true)
    if [[ "$HEAD2" == "#!" ]]; then
      if git update-index --cacheinfo 100755 "$INDEX_BLOB" "$f" 2>/dev/null; then
        chmod +x -- "$ROOT/$f" 2>/dev/null || true
        FIXED_EXEC+=("$f")
      fi
    fi
  done < <(git diff --cached --name-only -z --diff-filter=ACM 2>/dev/null || true)
  if [[ ${#FIXED_EXEC[@]} -gt 0 ]]; then
    echo -e "${YEL}[自动]${NC} 已补执行位: ${FIXED_EXEC[*]}"
  fi
fi

echo -e "${GRN}✓${NC} pre-commit 检查通过"
exit 0
