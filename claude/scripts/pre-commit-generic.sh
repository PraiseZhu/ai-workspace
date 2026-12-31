#!/usr/bin/env bash
# pre-commit-generic.sh — 通用 pre-commit 防护
# 装入所有 Project*/.git/hooks/pre-commit
# 拦截：>1MB 新文件、.icloud 占位、敏感文件名、内容 secret 模式、错误作者邮箱、暂存脚本语法错
# 自动：PraiseZhu 仓 shebang 补执行位、共用规则变动自动重新生成并暂存 global-rules/codex-AGENTS.md

set -uo pipefail

RED='\033[0;31m'; YEL='\033[0;33m'; GRN='\033[0;32m'; NC='\033[0m'

STAGED=$(git diff --cached --name-only --diff-filter=ACM)
FAIL=0
ROOT=$(git rev-parse --show-toplevel)
SYNTAX_TMP=""

cleanup_syntax_tmp() {
  if [[ -n "$SYNTAX_TMP" && -d "$SYNTAX_TMP" ]]; then
    rm -rf -- "$SYNTAX_TMP"
  fi
}
trap cleanup_syntax_tmp EXIT

ensure_syntax_tmp() {
  if [[ -z "$SYNTAX_TMP" || ! -d "$SYNTAX_TMP" ]]; then
    SYNTAX_TMP=$(mktemp -d "${TMPDIR:-/tmp}/pre-commit-syntax.XXXXXX" 2>/dev/null) || {
      SYNTAX_TMP=""
      return 1
    }
  fi
}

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

# === 合并提交豁免上下文（仅当 MERGE_HEAD 为单父提交且已被至少一个远端跟踪分支包含） ===
MERGE_PUBLISHED=0
MERGE_HEAD_OID=""
MERGE_HEAD_PATH=$(git rev-parse --git-path MERGE_HEAD 2>/dev/null || true)
if [[ -n "$MERGE_HEAD_PATH" && -f "$MERGE_HEAD_PATH" ]]; then
  MERGE_HEAD_LINES=$(awk 'NF { count++ } END { print count + 0 }' "$MERGE_HEAD_PATH" 2>/dev/null || echo 0)
  if [[ "$MERGE_HEAD_LINES" -eq 1 ]]; then
    MERGE_HEAD_OID=$(git rev-parse --verify -q 'MERGE_HEAD^{commit}' 2>/dev/null || true)
    if [[ -n "$MERGE_HEAD_OID" ]]; then
      PUBLISHED_REFS=""
      if PUBLISHED_REFS=$(git for-each-ref --contains "$MERGE_HEAD_OID" --format='%(symref)|%(refname)' refs/remotes/ 2>/dev/null); then
        if awk -F'|' '$1 == "" && $2 ~ /^refs\/remotes\// { found=1; exit } END { exit(found ? 0 : 1) }' <<< "$PUBLISHED_REFS"; then
          MERGE_PUBLISHED=1
        fi
      fi
    fi
  fi
fi

is_merge_head_verbatim() {
  local rel="$1" idx_mode="$2" idx_blob="$3"
  [[ $MERGE_PUBLISHED -eq 1 ]] || return 1
  [[ "$idx_mode" == "100644" || "$idx_mode" == "100755" ]] || return 1
  [[ "$idx_blob" =~ ^[0-9a-f]{40,64}$ && ! "$idx_blob" =~ ^0+$ ]] || return 1
  local entry="" mh_mode="" mh_type="" mh_blob=""
  entry=$(git --literal-pathspecs ls-tree --full-tree "$MERGE_HEAD_OID" -- "$rel" 2>/dev/null) || return 1
  [[ -n "$entry" ]] || return 1
  if [[ "$entry" == *$'\n'* ]]; then
    return 1
  fi
  IFS=$' \t' read -r mh_mode mh_type mh_blob _ <<< "$entry"
  [[ "$mh_type" == "blob" && ( "$mh_mode" == "100644" || "$mh_mode" == "100755" ) && "$mh_blob" == "$idx_blob" ]]
}

# === 1. 大文件检查（>1MB，仅拦新带进来的大文件） ===
LARGE_LIMIT=1048576
HAS_HEAD=0
if git rev-parse --verify -q HEAD >/dev/null 2>&1; then
  HAS_HEAD=1
fi

read_blob_size() {
  local oid="$1"
  local info="" obj_type="" obj_size=""
  [[ "$oid" =~ ^[0-9a-f]{40,64}$ && ! "$oid" =~ ^0+$ ]] || return 1
  info=$(git cat-file --batch-check='%(objecttype) %(objectsize)' <<< "$oid" 2>/dev/null) || return 1
  IFS=' ' read -r obj_type obj_size _ <<< "$info"
  obj_size="${obj_size%$'\r'}"
  [[ "$obj_type" == "blob" && "$obj_size" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$obj_size"
}

LARGE_RELS=()
LARGE_STATUSES=()
LARGE_OLD_MODES=()
LARGE_NEW_MODES=()
LARGE_OLD_BLOBS=()
LARGE_NEW_BLOBS=()
while IFS= read -r -d '' RAW_META && IFS= read -r -d '' f; do
  OLD_MODE_RAW="" INDEX_MODE="" OLD_BLOB="" INDEX_BLOB="" STATUS=""
  IFS=' ' read -r OLD_MODE_RAW INDEX_MODE OLD_BLOB INDEX_BLOB STATUS <<< "$RAW_META"
  case "$STATUS" in
    R*|C*)
      IFS= read -r -d '' f || break
      ;;
  esac
  [[ -n "$f" ]] || continue
  [[ "$INDEX_MODE" == "100644" || "$INDEX_MODE" == "100755" ]] || continue
  LARGE_RELS+=("$f")
  LARGE_STATUSES+=("$STATUS")
  LARGE_OLD_MODES+=("${OLD_MODE_RAW#:}")
  LARGE_NEW_MODES+=("$INDEX_MODE")
  LARGE_OLD_BLOBS+=("$OLD_BLOB")
  LARGE_NEW_BLOBS+=("$INDEX_BLOB")
done < <(git -c diff.renames=true diff --cached --raw -M --no-abbrev -z --diff-filter=ACMTR 2>/dev/null || true)

if [[ ${#LARGE_RELS[@]} -gt 0 ]]; then
  NEW_BLOB_INFO=()
  while IFS= read -r info_line; do
    NEW_BLOB_INFO+=("$info_line")
  done < <(printf '%s\n' "${LARGE_NEW_BLOBS[@]}" | git cat-file --batch-check='%(objecttype) %(objectsize)' 2>/dev/null || true)

  i=0
  while [[ $i -lt ${#LARGE_RELS[@]} ]]; do
    f="${LARGE_RELS[$i]}"
    STATUS="${LARGE_STATUSES[$i]}"
    OLD_MODE="${LARGE_OLD_MODES[$i]}"
    INDEX_MODE="${LARGE_NEW_MODES[$i]}"
    OLD_BLOB="${LARGE_OLD_BLOBS[$i]}"
    INDEX_BLOB="${LARGE_NEW_BLOBS[$i]}"
    SZ=""
    if [[ ${#NEW_BLOB_INFO[@]} -eq ${#LARGE_RELS[@]} ]]; then
      OBJ_TYPE="" OBJ_SIZE=""
      IFS=' ' read -r OBJ_TYPE OBJ_SIZE _ <<< "${NEW_BLOB_INFO[$i]}"
      OBJ_SIZE="${OBJ_SIZE%$'\r'}"
      if [[ "$OBJ_TYPE" == "blob" && "$OBJ_SIZE" =~ ^[0-9]+$ ]]; then
        SZ="$OBJ_SIZE"
      fi
    fi
    if [[ ! "$SZ" =~ ^[0-9]+$ ]]; then
      SZ=$(read_blob_size "$INDEX_BLOB" || true)
    fi
    if [[ ! "$SZ" =~ ^[0-9]+$ && ! -L "$ROOT/$f" && -f "$ROOT/$f" ]]; then
      SZ=$(stat -f '%z' "$ROOT/$f" 2>/dev/null || stat -c '%s' "$ROOT/$f" 2>/dev/null || true)
    fi
    if [[ "$SZ" =~ ^[0-9]+$ && $SZ -gt $LARGE_LIMIT ]]; then
      ALLOW_EXISTING_LARGE=0
      if [[ $HAS_HEAD -eq 1 && ( "$STATUS" == "M" || "$STATUS" == R* ) && ( "$OLD_MODE" == "100644" || "$OLD_MODE" == "100755" ) ]]; then
        PREV_SZ=$(read_blob_size "$OLD_BLOB" || true)
        if [[ "$PREV_SZ" =~ ^[0-9]+$ && $PREV_SZ -gt $LARGE_LIMIT ]]; then
          ALLOW_EXISTING_LARGE=1
        fi
      fi
      if [[ $ALLOW_EXISTING_LARGE -eq 0 && $MERGE_PUBLISHED -eq 1 ]]; then
        if is_merge_head_verbatim "$f" "$INDEX_MODE" "$INDEX_BLOB"; then
          ALLOW_EXISTING_LARGE=1
        fi
      fi
      if [[ $ALLOW_EXISTING_LARGE -eq 0 ]]; then
        HUMAN=$(awk "BEGIN{printf \"%.1fM\", $SZ/1048576}")
        printf '%b %s\n' "${RED}[拦截]${NC}" "大文件 ($HUMAN): $f"
        echo -e "       → 应加入 .gitignore，或用 git lfs"
        FAIL=1
      fi
    fi
    i=$((i + 1))
  done
fi

if [[ -n "$STAGED" ]]; then
  STAGED_RELS=()
  STAGED_ABS=()
  SECRET_SCAN_ABS=()
  SECRET_NAME_CANDIDATES=()
  JS_FILES=()
  SH_FILES=()
  PY_FILES=()
  while IFS= read -r -d '' RAW_META && IFS= read -r -d '' f; do
    [[ -n "$f" ]] || continue
    INDEX_MODE=""
    IFS=' ' read -r _ INDEX_MODE _ _ _ <<< "$RAW_META"
    STAGED_RELS+=("$f")
    if [[ -f "$ROOT/$f" ]]; then
      STAGED_ABS+=("$ROOT/$f")
    fi
    if [[ "$INDEX_MODE" == "100644" || "$INDEX_MODE" == "100755" ]]; then
      case "$f" in
        *.mjs|*.js) JS_FILES+=("$f") ;;
        *.sh) SH_FILES+=("$f") ;;
        *.py) PY_FILES+=("$f") ;;
      esac
    fi
  done < <(git diff --cached --raw --no-renames --no-abbrev -z --diff-filter=ACM 2>/dev/null || true)

  MERGE_MASK_OK=0
  if [[ $MERGE_PUBLISHED -eq 1 && ${#STAGED_RELS[@]} -gt 0 ]] && ensure_syntax_tmp && [[ -n "$SYNTAX_TMP" && -d "$SYNTAX_TMP" ]]; then
    MH_DIFF_TMP="$SYNTAX_TMP/mh-diff.txt"
    HEAD_DIFF_TMP="$SYNTAX_TMP/head-diff.txt"
    EXEMPT_CONTENT_LIST=()
    EXEMPT_NAME_LIST=()
    if git -c core.quotePath=true -c diff.renames=false diff-index --cached --raw --no-abbrev --diff-filter=ACMTUXB "$MERGE_HEAD_OID" > "$MH_DIFF_TMP" 2>/dev/null \
      && git -c core.quotePath=true -c diff.renames=false diff --cached --no-ext-diff --no-textconv --raw --no-renames --no-abbrev --diff-filter=ACM > "$HEAD_DIFF_TMP" 2>/dev/null; then
      while IFS=' ' read -r ex_content ex_name; do
        EXEMPT_CONTENT_LIST+=("$ex_content")
        EXEMPT_NAME_LIST+=("$ex_name")
      done < <(awk '
        pass == 1 {
          tab = index($0, "\t")
          if (tab <= 1) next
          meta = substr($0, 1, tab - 1)
          path = substr($0, tab + 1)
          n = split(meta, m, " ")
          if (n < 5) { diff_any[path] = 1; next }
          old_mode = m[1]; sub(/^:/, "", old_mode)
          new_mode = m[2]
          old_oid  = m[3]
          new_oid  = m[4]
          status   = m[5]
          is_reg_same_blob = (status != "U" && old_oid == new_oid && old_oid ~ /^[0-9a-f]+$/ && old_oid !~ /^0+$/ && (old_mode == "100644" || old_mode == "100755") && (new_mode == "100644" || new_mode == "100755"))
          if (!is_reg_same_blob) {
            diff_any[path] = 1
          }
          next
        }
        pass == 2 {
          tab = index($0, "\t")
          if (tab <= 1) { print "0 0"; next }
          meta = substr($0, 1, tab - 1)
          path = substr($0, tab + 1)
          n = split(meta, m, " ")
          if (n < 5) { print "0 0"; next }
          new_mode = m[2]
          new_oid  = m[4]
          status   = m[5]
          valid_oid = (new_oid ~ /^[0-9a-f]+$/ && new_oid !~ /^0+$/)
          is_reg = (new_mode == "100644" || new_mode == "100755")
          is_link = (new_mode == "120000")
          ex_c = (valid_oid && status != "U" && is_reg && !(path in diff_any)) ? 1 : 0
          ex_n = (valid_oid && status != "U" && (is_reg || is_link) && !(path in diff_any)) ? 1 : 0
          print ex_c " " ex_n
        }
      ' pass=1 "$MH_DIFF_TMP" pass=2 "$HEAD_DIFF_TMP" 2>/dev/null || true)
      if [[ ${#EXEMPT_CONTENT_LIST[@]} -eq ${#STAGED_RELS[@]} ]]; then
        MERGE_MASK_OK=1
        i=0
        while [[ $i -lt ${#STAGED_RELS[@]} ]]; do
          f="${STAGED_RELS[$i]}"
          if [[ "${EXEMPT_NAME_LIST[$i]}" != "1" ]]; then
            SECRET_NAME_CANDIDATES+=("$f")
          fi
          if [[ "${EXEMPT_CONTENT_LIST[$i]}" != "1" && -f "$ROOT/$f" ]]; then
            SECRET_SCAN_ABS+=("$ROOT/$f")
          fi
          i=$((i + 1))
        done
      fi
    fi
  fi
  if [[ $MERGE_MASK_OK -eq 0 && ${#STAGED_ABS[@]} -gt 0 ]]; then
    SECRET_SCAN_ABS=("${STAGED_ABS[@]}")
  fi

  # === 2. iCloud 占位文件检查 ===
  ICLOUD=$(echo "$STAGED" | grep -E '\.icloud$' || true)
  if [[ -n "$ICLOUD" ]]; then
    echo -e "${RED}[拦截]${NC} .icloud 占位文件（未下载）："
    echo "$ICLOUD" | sed 's/^/       /'
    echo "       → 在 Finder 打开父目录触发下载，或加入 .gitignore"
    FAIL=1
  fi

  # === 3. 文件名级 secret 排除 ===
  if [[ $MERGE_MASK_OK -eq 1 ]]; then
    if [[ ${#SECRET_NAME_CANDIDATES[@]} -gt 0 ]]; then
      SECRET_FILES=$(printf '%s\n' "${SECRET_NAME_CANDIDATES[@]}" | grep -E '(^|/)(\.env$|\.env\.[a-z]+$|.*\.key$|.*\.pem$|credentials.*|.*-cookies\.txt$|.*\.token\.json$|\.auth\.json$)' | grep -vE '\.env\.example$' || true)
    else
      SECRET_FILES=""
    fi
  else
    SECRET_FILES=$(echo "$STAGED" | grep -E '(^|/)(\.env$|\.env\.[a-z]+$|.*\.key$|.*\.pem$|credentials.*|.*-cookies\.txt$|.*\.token\.json$|\.auth\.json$)' | grep -vE '\.env\.example$' || true)
  fi
  if [[ -n "$SECRET_FILES" ]]; then
    echo -e "${RED}[拦截]${NC} 敏感文件名："
    echo "$SECRET_FILES" | sed 's/^/       /'
    echo "       → 应加入 .gitignore"
    FAIL=1
  fi

  # === 4. 内容 secret 模式扫描 ===
  # sk- 收紧:要求 sk- 后存在 ≥20 位连续字母数字(真 key 的密钥段;排除 sk-foo-bar 式连字符 CSS 类名误报)
  PATTERNS='(sk-[a-zA-Z0-9_-]*[A-Za-z0-9]{20,}|ghp_[a-zA-Z0-9]{30,}|gho_[a-zA-Z0-9]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.)'
  if [[ ${#SECRET_SCAN_ABS[@]} -gt 0 ]]; then
    SECRET_HITS=$(grep -I -l -E "$PATTERNS" -- "${SECRET_SCAN_ABS[@]}" 2>/dev/null || true)
    if [[ -n "$SECRET_HITS" ]]; then
      while IFS= read -r hit_path; do
        [[ -n "$hit_path" ]] || continue
        rel="${hit_path#"$ROOT/"}"
        echo -e "${RED}[拦截]${NC} 疑似 secret 在: $rel"
        echo "       → 请检查并清理后再 commit"
        FAIL=1
      done <<< "$SECRET_HITS"
    fi
  fi

  # === 4.5 增量语法检查（本次暂存的 .mjs/.js/.sh/.py） ===
  WORKTREE_CLEAN=0
  if git diff --quiet 2>/dev/null; then
    WORKTREE_CLEAN=1
  fi

  is_esm_js_file() {
    local rel="$1"
    local rel_dir pkg_rel
    rel_dir=$(dirname -- "$rel")
    while :; do
      pkg_rel="package.json"
      [[ "$rel_dir" != "." ]] && pkg_rel="$rel_dir/package.json"
      if [[ -f "$ROOT/$pkg_rel" ]]; then
        node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(d && d.type === "module" ? 0 : 1);' "$ROOT/$pkg_rel" 2>/dev/null
        return $?
      elif git --literal-pathspecs cat-file -e ":$pkg_rel" 2>/dev/null; then
        git --literal-pathspecs show ":$pkg_rel" 2>/dev/null | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(d && d.type === "module" ? 0 : 1);' 2>/dev/null
        return $?
      fi
      [[ "$rel_dir" == "." || "$rel_dir" == "/" ]] && return 1
      rel_dir=$(dirname -- "$rel_dir")
    done
  }

  STAGED_TMP_SEQ=0
  CHECK_TARGET=""
  stage_check_target() {
    local rel="$1"
    local ext="$2"
    CHECK_TARGET=""
    if [[ ! -L "$ROOT/$rel" && -f "$ROOT/$rel" ]] && { [[ $WORKTREE_CLEAN -eq 1 ]] || git --literal-pathspecs diff --quiet -- "$rel" 2>/dev/null; }; then
      CHECK_TARGET="$ROOT/$rel"
      return 0
    fi
    if [[ "$ext" == "js" ]] && is_esm_js_file "$rel"; then
      ext="mjs"
    fi
    ensure_syntax_tmp
    STAGED_TMP_SEQ=$((STAGED_TMP_SEQ + 1))
    local tmp_file="$SYNTAX_TMP/staged_${STAGED_TMP_SEQ}.${ext}"
    if ! git --literal-pathspecs show ":$rel" > "$tmp_file" 2>/dev/null; then
      return 1
    fi
    CHECK_TARGET="$tmp_file"
  }

  JS_PIDS=()
  JS_RELS=()
  JS_TARGETS=()
  JS_ERRS=()
  if [[ ${#JS_FILES[@]} -gt 0 ]]; then
    if ! command -v node >/dev/null 2>&1; then
      echo -e "${RED}[拦截]${NC} 缺少 node，无法检查暂存的 JS/MJS 文件语法"
      echo "       → 下一步：安装 Node.js 或确认 PATH 包含 node 后重新提交"
      FAIL=1
    else
      ensure_syntax_tmp
      j=0
      for f in "${JS_FILES[@]}"; do
        ext="${f##*.}"
        if ! stage_check_target "$f" "$ext"; then
          echo -e "${RED}[拦截]${NC} 无法读取暂存内容: $f"
          echo "       → 下一步：运行 git status 检查索引状态后重新提交"
          FAIL=1
          continue
        fi
        err_file="$SYNTAX_TMP/js_${j}.err"
        node --check "$CHECK_TARGET" >"$err_file" 2>&1 &
        JS_PIDS+=($!)
        JS_RELS+=("$f")
        JS_TARGETS+=("$CHECK_TARGET")
        JS_ERRS+=("$err_file")
        j=$((j + 1))
      done
    fi
  fi

  PY_BATCH_PID=""
  PY_TARGETS=()
  PY_RELS=()
  if [[ ${#PY_FILES[@]} -gt 0 ]]; then
    if ! command -v python3 >/dev/null 2>&1; then
      echo -e "${RED}[拦截]${NC} 缺少 python3，无法检查暂存的 Python 文件语法"
      echo "       → 下一步：安装 Python 3 或确认 PATH 包含 python3 后重新提交"
      FAIL=1
    else
      ensure_syntax_tmp
      for f in "${PY_FILES[@]}"; do
        if ! stage_check_target "$f" "py"; then
          echo -e "${RED}[拦截]${NC} 无法读取暂存内容: $f"
          echo "       → 下一步：运行 git status 检查索引状态后重新提交"
          FAIL=1
          continue
        fi
        PY_TARGETS+=("$CHECK_TARGET")
        PY_RELS+=("$f")
      done
      if [[ ${#PY_TARGETS[@]} -gt 0 ]]; then
        PYTHONPYCACHEPREFIX="$SYNTAX_TMP/pycache" python3 -m py_compile "${PY_TARGETS[@]}" >/dev/null 2>&1 &
        PY_BATCH_PID=$!
      fi
    fi
  fi

  if [[ ${#SH_FILES[@]} -gt 0 ]]; then
    for f in "${SH_FILES[@]}"; do
      if ! stage_check_target "$f" "sh"; then
        echo -e "${RED}[拦截]${NC} 无法读取暂存内容: $f"
        echo "       → 下一步：运行 git status 检查索引状态后重新提交"
        FAIL=1
        continue
      fi
      target="$CHECK_TARGET"
      OUT=$(bash -n "$target" 2>&1)
      RC=$?
      if [[ $RC -ne 0 ]]; then
        CLEAN_OUT="${OUT//"$target"/"$f"}"
        LINE=$(printf '%s\n' "$CLEAN_OUT" | sed -nE 's/.*: line ([0-9]+):.*/\1/p' | head -n 1)
        LOC="$f"
        [[ -n "$LINE" ]] && LOC="$f:$LINE"
        echo -e "${RED}[拦截]${NC} 语法错误（bash -n）: $LOC"
        printf '%s\n' "$CLEAN_OUT" | head -n 6 | sed 's/^/       /'
        echo "       → 下一步：修复 ${LOC} 语法错误，运行 bash -n '${f}' 通过后重新 git add '${f}' 并提交"
        FAIL=1
      fi
    done
  fi

  if [[ ${#JS_PIDS[@]} -gt 0 ]]; then
    i=0
    while [[ $i -lt ${#JS_PIDS[@]} ]]; do
      wait "${JS_PIDS[$i]}"
      RC=$?
      if [[ $RC -ne 0 ]]; then
        f="${JS_RELS[$i]}"
        target="${JS_TARGETS[$i]}"
        OUT=$(cat "${JS_ERRS[$i]}" 2>/dev/null || true)
        CLEAN_OUT="${OUT//"$target"/"$f"}"
        LINE=$(printf '%s\n' "$CLEAN_OUT" | head -n 1 | sed -nE 's/.*:([0-9]+)$/\1/p')
        LOC="$f"
        [[ -n "$LINE" ]] && LOC="$f:$LINE"
        echo -e "${RED}[拦截]${NC} 语法错误（node --check）: $LOC"
        printf '%s\n' "$CLEAN_OUT" | head -n 6 | sed 's/^/       /'
        echo "       → 下一步：修复 ${LOC} 语法错误，运行 node --check '${f}' 通过后重新 git add '${f}' 并提交"
        FAIL=1
      fi
      i=$((i + 1))
    done
  fi

  if [[ -n "$PY_BATCH_PID" ]]; then
    if ! wait "$PY_BATCH_PID"; then
      i=0
      while [[ $i -lt ${#PY_TARGETS[@]} ]]; do
        target="${PY_TARGETS[$i]}"
        f="${PY_RELS[$i]}"
        OUT=$(PYTHONPYCACHEPREFIX="$SYNTAX_TMP/pycache" python3 -m py_compile "$target" 2>&1)
        RC=$?
        if [[ $RC -ne 0 ]]; then
          CLEAN_OUT="${OUT//"$target"/"$f"}"
          LINE=$(printf '%s\n' "$CLEAN_OUT" | sed -nE 's/.*line ([0-9]+).*/\1/p' | head -n 1)
          LOC="$f"
          [[ -n "$LINE" ]] && LOC="$f:$LINE"
          echo -e "${RED}[拦截]${NC} 语法错误（python3 -m py_compile）: $LOC"
          printf '%s\n' "$CLEAN_OUT" | head -n 6 | sed 's/^/       /'
          echo "       → 下一步：修复 ${LOC} 语法错误，运行 python3 -m py_compile '${f}' 通过后重新 git add '${f}' 并提交"
          FAIL=1
        fi
        i=$((i + 1))
      done
    fi
  fi
fi

if [[ $FAIL -eq 1 ]]; then
  echo ""
  echo -e "${RED}=== Pre-commit 拦截 ===${NC}"
  echo "如确认要绕过此检查（不推荐）：git commit --no-verify"
  exit 1
fi

# === 5. PraiseZhu 仓 shebang 脚本自动补执行位（不拦提交、不改文件内容） ===
if [[ -n "$STAGED" ]]; then
  ORIGIN_URL=$(git remote get-url origin 2>/dev/null || true)
  if printf '%s\n' "$ORIGIN_URL" | grep -qiE '^(https?://([^/@]+@)?github\.com/|ssh://([^/@]+@)?(ssh\.)?github\.com(:[0-9]+)?/|git@(ssh\.)?github\.com:)praisezhu/[^/]+(\.git)?/?$'; then
    FIXED_EXEC=()
    while IFS= read -r -d '' RAW_META && IFS= read -r -d '' f; do
      [[ -n "$f" ]] || continue
      INDEX_MODE=""
      INDEX_BLOB=""
      IFS=' ' read -r _ INDEX_MODE _ INDEX_BLOB _ <<< "$RAW_META"
      [[ "$INDEX_MODE" == "100644" && -n "$INDEX_BLOB" ]] || continue
      [[ ! -L "$ROOT/$f" && -f "$ROOT/$f" ]] || continue
      HEAD2=""
      if [[ $WORKTREE_CLEAN -eq 1 ]]; then
        IFS= read -r -n 2 HEAD2 < "$ROOT/$f" 2>/dev/null || true
      else
        HEAD2=$(git cat-file blob "$INDEX_BLOB" 2>/dev/null | LC_ALL=C head -c 2 || true)
      fi
      if [[ "$HEAD2" == "#!" ]]; then
        if git update-index --cacheinfo 100755 "$INDEX_BLOB" "$f" 2>/dev/null; then
          chmod +x -- "$ROOT/$f" 2>/dev/null || true
          FIXED_EXEC+=("$f")
        fi
      fi
    done < <(git diff --cached --raw --no-renames --no-abbrev -z --diff-filter=ACM 2>/dev/null || true)
    if [[ ${#FIXED_EXEC[@]} -gt 0 ]]; then
      echo -e "${YEL}[自动]${NC} 已补执行位: ${FIXED_EXEC[*]}"
    fi
  fi
fi

# === 6. 共用规则源变动时自动重新生成并暂存 global-rules/codex-AGENTS.md ===
if [[ -f "$ROOT/sync/build-codex-agents.mjs" ]]; then
  RULE_SOURCE_CHANGED=0
  while IFS= read -r -d '' f; do
    [[ -n "$f" ]] || continue
    case "$f" in
      global-rules/CLAUDE.md|codex/codex-only.md)
        RULE_SOURCE_CHANGED=1
        break
        ;;
      claude/rules/*.md)
        REST="${f#claude/rules/}"
        if [[ "$REST" != */* ]]; then
          RULE_SOURCE_CHANGED=1
          break
        fi
        ;;
    esac
  done < <(git diff --cached --no-renames --name-only -z --diff-filter=ACMD 2>/dev/null || true)

  if [[ $RULE_SOURCE_CHANGED -eq 1 ]]; then
    INDEX_BASE=""
    [[ -n "${GIT_INDEX_FILE:-}" ]] && INDEX_BASE=$(basename -- "$GIT_INDEX_FILE")
    if [[ "$INDEX_BASE" == next-index-* ]]; then
      echo -e "${RED}[拦截]${NC} 检测到路径限定提交（git commit <路径>，临时索引 ${INDEX_BASE}），自动暂存 global-rules/codex-AGENTS.md 不会写回真实索引"
      echo "       → 下一步：先 git add 共用规则源文件后直接运行 git commit，或改用 git commit --include <路径>"
      exit 1
    fi
    if ! git --literal-pathspecs diff --quiet -- global-rules/CLAUDE.md codex/codex-only.md claude/rules 2>/dev/null; then
      echo -e "${RED}[拦截]${NC} 共用规则源文件存在未暂存改动，自动生成 global-rules/codex-AGENTS.md 会混入未暂存内容"
      echo "       → 下一步：先 git add 相关规则源文件（或 git stash push --keep-index）后再重新 git commit"
      exit 1
    fi
    UNTRACKED_RULES=$(git ls-files --others --exclude-standard -- 'claude/rules/*.md' 2>/dev/null || true)
    if [[ -n "$UNTRACKED_RULES" ]]; then
      echo -e "${RED}[拦截]${NC} claude/rules/ 下存在未跟踪的规则文件，自动生成 global-rules/codex-AGENTS.md 会将其一并编入："
      printf '%s\n' "$UNTRACKED_RULES" | sed 's/^/       /'
      echo "       → 下一步：先 git add 或移走上述文件后再重新 git commit"
      exit 1
    fi
    if ! command -v node >/dev/null 2>&1; then
      echo -e "${RED}[拦截]${NC} 缺少 node，无法自动重新生成 global-rules/codex-AGENTS.md"
      echo "       → 下一步：安装 Node.js 后运行 node sync/build-codex-agents.mjs --write && git add global-rules/codex-AGENTS.md"
      exit 1
    fi
    BEFORE_BLOB=$(git rev-parse --verify -q :global-rules/codex-AGENTS.md 2>/dev/null || true)
    REGEN_OUT=$(node "$ROOT/sync/build-codex-agents.mjs" --write 2>&1)
    REGEN_RC=$?
    if [[ $REGEN_RC -ne 0 ]]; then
      echo -e "${RED}[拦截]${NC} 自动重新生成 global-rules/codex-AGENTS.md 失败"
      printf '%s\n' "$REGEN_OUT" | head -n 6 | sed 's/^/       /'
      echo "       → 下一步：运行 node sync/build-codex-agents.mjs --write 修复报错后重新提交"
      exit 1
    fi
    if ! git add -- "$ROOT/global-rules/codex-AGENTS.md" 2>/dev/null; then
      echo -e "${RED}[拦截]${NC} 无法暂存重新生成的 global-rules/codex-AGENTS.md"
      echo "       → 下一步：运行 git add global-rules/codex-AGENTS.md 后重新提交"
      exit 1
    fi
    AFTER_BLOB=$(git rev-parse --verify -q :global-rules/codex-AGENTS.md 2>/dev/null || true)
    if [[ "$AFTER_BLOB" != "$BEFORE_BLOB" ]]; then
      echo -e "${YEL}[自动]${NC} 已重新生成 global-rules/codex-AGENTS.md 并暂存"
    fi
  fi
fi

[[ -z "$STAGED" ]] && exit 0

echo -e "${GRN}✓${NC} pre-commit 检查通过"
exit 0
