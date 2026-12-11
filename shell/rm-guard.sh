# shell/rm-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) safeguard for `rm`.
# Blocks deleting `$HOME`, any direct first-level entry under `$HOME`, or `/`.
#
# 注意：本守卫只防手滑误删，不防故意绕过（`command rm`、`/bin/rm` 等绝对路径仍可直接调用）。

unalias rm 2>/dev/null || true

_rm_guard_is_win_bash() {
  [ -n "${MSYSTEM:-}" ] && return 0
  case "${OSTYPE:-}" in
    msys*|cygwin*) return 0 ;;
  esac
  return 1
}

_rm_guard_is_case_insensitive_os() {
  _rm_guard_is_win_bash && return 0
  case "${OSTYPE:-}" in
    darwin*) return 0 ;;
  esac
  return 1
}

_rm_guard_lowercase_ascii() {
  local s="$1"
  _RM_GUARD_RESULT="$(printf '%sX' "$s" | LC_ALL=C command tr 'A-Z' 'a-z')"
  _RM_GUARD_RESULT="${_RM_GUARD_RESULT%x}"
}

_rm_guard_cd_pwd_p() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    (CDPATH= builtin cd -q -P -- "$1" >/dev/null 2>&1 && builtin pwd -P 2>/dev/null)
  else
    (CDPATH= builtin cd -P -- "$1" >/dev/null 2>&1 && builtin pwd -P 2>/dev/null)
  fi
}

_rm_guard_lower_drive_letter() {
  case "$1" in
    A) _RM_GUARD_RESULT=a;; B) _RM_GUARD_RESULT=b;; C) _RM_GUARD_RESULT=c;; D) _RM_GUARD_RESULT=d;;
    E) _RM_GUARD_RESULT=e;; F) _RM_GUARD_RESULT=f;; G) _RM_GUARD_RESULT=g;; H) _RM_GUARD_RESULT=h;;
    I) _RM_GUARD_RESULT=i;; J) _RM_GUARD_RESULT=j;; K) _RM_GUARD_RESULT=k;; L) _RM_GUARD_RESULT=l;;
    M) _RM_GUARD_RESULT=m;; N) _RM_GUARD_RESULT=n;; O) _RM_GUARD_RESULT=o;; P) _RM_GUARD_RESULT=p;;
    Q) _RM_GUARD_RESULT=q;; R) _RM_GUARD_RESULT=r;; S) _RM_GUARD_RESULT=s;; T) _RM_GUARD_RESULT=t;;
    U) _RM_GUARD_RESULT=u;; V) _RM_GUARD_RESULT=v;; W) _RM_GUARD_RESULT=w;; X) _RM_GUARD_RESULT=x;;
    Y) _RM_GUARD_RESULT=y;; Z) _RM_GUARD_RESULT=z;; *) _RM_GUARD_RESULT="$1";;
  esac
}

_rm_guard_norm_win_path() {
  local p="$1"
  if _rm_guard_is_win_bash; then
    while :; do
      case "$p" in
        *\\*) p="${p%%\\*}/${p#*\\}" ;;
        *) break ;;
      esac
    done
    case "$p" in
      [A-Za-z]:/*|[A-Za-z]:)
        local drv="${p%%:*}"
        local tail="${p#?:}"
        _rm_guard_lower_drive_letter "$drv"
        p="/$_RM_GUARD_RESULT$tail"
        ;;
      /[A-Z]|/[A-Z]/*)
        local rest="${p#/}"
        local drv="${rest%%/*}"
        local tail="${p#/?}"
        _rm_guard_lower_drive_letter "$drv"
        p="/$_RM_GUARD_RESULT$tail"
        ;;
    esac
  fi
  _RM_GUARD_RESULT="$p"
}

_rm_guard_to_abs_raw() {
  local raw="$1" p=""
  [ -n "$raw" ] || { _RM_GUARD_RESULT=""; return 0; }

  if [ -n "${HOME:-}" ]; then
    case "$raw" in
      "~") p="$HOME" ;;
      "~/"*) p="${HOME%/}${raw#?}" ;;
      *) p="$raw" ;;
    esac
  else
    p="$raw"
  fi

  _rm_guard_norm_win_path "$p"
  p="$_RM_GUARD_RESULT"

  case "$p" in
    /*) ;;
    *) p="${PWD%/}/$p" ;;
  esac

  while [ "$p" != "/" ]; do
    case "$p" in
      */) p="${p%/}" ;;
      *) break ;;
    esac
    [ -n "$p" ] || { p="/"; break; }
  done

  _RM_GUARD_RESULT="$p"
}

_rm_guard_norm_lexical() {
  local raw="$1" p="" rest="" seg="" out=""
  [ -n "$raw" ] || { _RM_GUARD_RESULT=""; return 0; }

  _rm_guard_to_abs_raw "$raw"
  p="$_RM_GUARD_RESULT"
  [ -n "$p" ] || { _RM_GUARD_RESULT=""; return 0; }

  rest="$p/"
  while [ -n "$rest" ]; do
    seg="${rest%%/*}"
    rest="${rest#*/}"
    case "$seg" in
      ""|".") continue ;;
      "..")
        if [ -n "$out" ]; then
          out="${out%/*}"
        fi
        ;;
      *)
        out="$out/$seg"
        ;;
    esac
  done
  [ -n "$out" ] || out="/"
  _RM_GUARD_RESULT="$out"
}

_rm_guard_resolve_physical() {
  local target="$1"
  [ -n "$target" ] || { _RM_GUARD_RESULT=""; return 0; }
  if [ "$target" = "/" ]; then
    _RM_GUARD_RESULT="/"
    return 0
  fi

  local cur="$target"
  local suffix=""
  local depth=0
  local resolved_dir=""
  local link_target=""
  local parent=""
  local base=""

  while [ "$depth" -lt 40 ]; do
    while [ "$cur" != "/" ]; do
      case "$cur" in
        */) cur="${cur%/}" ;;
        *) break ;;
      esac
      [ -n "$cur" ] || { cur="/"; break; }
    done

    # Existing directory (including symlink to directory): cd -P resolves all symlinks and `..` in kernel order.
    if [ -d "$cur" ] && resolved_dir="$(_rm_guard_cd_pwd_p "$cur")" && [ -n "$resolved_dir" ]; then
      if [ -n "$suffix" ]; then
        _rm_guard_norm_lexical "${resolved_dir%/}/$suffix"
      else
        _RM_GUARD_RESULT="$resolved_dir"
      fi
      return 0
    fi

    # Symlink to non-directory or dangling symlink: follow readlink target.
    if [ -L "$cur" ]; then
      link_target="$(command readlink "$cur" 2>/dev/null || true)"
      if [ -z "$link_target" ]; then
        break
      fi
      _rm_guard_norm_win_path "$link_target"
      link_target="$_RM_GUARD_RESULT"
      case "$link_target" in
        /*) cur="$link_target" ;;
        *)
          parent="${cur%/*}"
          [ -n "$parent" ] || parent="/"
          cur="${parent%/}/$link_target"
          ;;
      esac
      if [ -n "$suffix" ]; then
        cur="${cur%/}/$suffix"
        suffix=""
      fi
      depth=$((depth + 1))
      continue
    fi

    # Existing regular file / non-directory: resolve parent directory physically.
    if [ -e "$cur" ]; then
      parent="${cur%/*}"
      base="${cur##*/}"
      [ -n "$parent" ] || parent="/"
      resolved_dir="$(_rm_guard_cd_pwd_p "$parent")" || resolved_dir="$parent"
      [ -n "$resolved_dir" ] || resolved_dir="$parent"
      if [ -n "$suffix" ]; then
        _rm_guard_norm_lexical "${resolved_dir%/}/$base/$suffix"
      else
        _rm_guard_norm_lexical "${resolved_dir%/}/$base"
      fi
      return 0
    fi

    if [ "$cur" = "/" ]; then
      if [ -n "$suffix" ]; then
        _rm_guard_norm_lexical "/$suffix"
      else
        _RM_GUARD_RESULT="/"
      fi
      return 0
    fi

    base="${cur##*/}"
    parent="${cur%/*}"
    [ -n "$parent" ] || parent="/"

    # If the missing tail is `.` or `..`, collapse lexically once so non-existent `~/foo/..` resolves to `~`.
    if [ "$base" = "." ] || [ "$base" = ".." ]; then
      _rm_guard_norm_lexical "$cur"
      if [ "$_RM_GUARD_RESULT" = "$cur" ]; then
        break
      fi
      cur="$_RM_GUARD_RESULT"
      continue
    fi

    if [ -n "$suffix" ]; then
      suffix="$base/$suffix"
    else
      suffix="$base"
    fi
    cur="$parent"
  done

  _rm_guard_norm_lexical "${cur%/}${suffix:+/$suffix}"
}

_rm_guard_match_protected() {
  local candidate="$1" home_path="$2" parent=""
  [ -n "$candidate" ] || return 1

  if [ "$candidate" = "/" ]; then
    _RM_GUARD_REASON="根目录 /"
    return 0
  fi

  if [ -n "$home_path" ] && [ "$home_path" != "/" ]; then
    if [ "$candidate" = "$home_path" ]; then
      _RM_GUARD_REASON="家目录 $home_path"
      return 0
    fi
    parent="${candidate%/*}"
    [ -n "$parent" ] || parent="/"
    if [ "$parent" = "$home_path" ]; then
      _RM_GUARD_REASON="家目录第一层 $candidate"
      return 0
    fi
  fi

  return 1
}

# rm_guard_check <path> [path ...]
# Pure check function (never invokes rm). Returns 0 if all paths are allowed, 1 if any is rejected.
rm_guard_check() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi

  local _RM_GUARD_RESULT=""
  local _RM_GUARD_REASON=""
  local home_logical=""
  local home_physical=""
  local home_logical_lc=""
  local home_physical_lc=""
  local case_insensitive=0
  local raw="" raw_abs="" lex="" phys="" parent_phys_child=""
  local raw_parent="" raw_base="" resolved_parent=""
  local cand="" cand_lc=""

  if _rm_guard_is_case_insensitive_os; then
    case_insensitive=1
  fi

  if [ -n "${HOME:-}" ]; then
    _rm_guard_norm_lexical "$HOME"
    home_logical="$_RM_GUARD_RESULT"
    if [ -n "$home_logical" ]; then
      _rm_guard_resolve_physical "$home_logical"
      home_physical="$_RM_GUARD_RESULT"
    fi
    if [ "$case_insensitive" -eq 1 ]; then
      if [ -n "$home_logical" ]; then
        _rm_guard_lowercase_ascii "$home_logical"
        home_logical_lc="$_RM_GUARD_RESULT"
      fi
      if [ -n "$home_physical" ]; then
        _rm_guard_lowercase_ascii "$home_physical"
        home_physical_lc="$_RM_GUARD_RESULT"
      fi
    fi
  fi

  for raw in "$@"; do
    [ -n "$raw" ] || continue

    _rm_guard_to_abs_raw "$raw"
    raw_abs="$_RM_GUARD_RESULT"
    [ -n "$raw_abs" ] || continue

    _rm_guard_norm_lexical "$raw_abs"
    lex="$_RM_GUARD_RESULT"

    _rm_guard_resolve_physical "$raw_abs"
    phys="$_RM_GUARD_RESULT"

    # Also evaluate realpath(dirname(raw_abs))/basename(raw_abs) without dereferencing the leaf
    # symlink, because POSIX rm unlinks the entry inside its resolved parent directory.
    parent_phys_child=""
    if [ "$raw_abs" != "/" ]; then
      raw_base="${raw_abs##*/}"
      if [ -n "$raw_base" ] && [ "$raw_base" != "." ] && [ "$raw_base" != ".." ]; then
        raw_parent="${raw_abs%/*}"
        [ -n "$raw_parent" ] || raw_parent="/"
        _rm_guard_resolve_physical "$raw_parent"
        resolved_parent="$_RM_GUARD_RESULT"
        if [ -n "$resolved_parent" ]; then
          _rm_guard_norm_lexical "${resolved_parent%/}/$raw_base"
          parent_phys_child="$_RM_GUARD_RESULT"
        fi
      fi
    fi

    for cand in "$lex" "$phys" "$parent_phys_child"; do
      [ -n "$cand" ] || continue
      if _rm_guard_match_protected "$cand" "$home_logical" \
        || _rm_guard_match_protected "$cand" "$home_physical"; then
        printf '[rm-guard] 拒绝删除受保护路径（%s）：%s\n' "$_RM_GUARD_REASON" "$raw" >&2
        return 1
      fi
      if [ "$case_insensitive" -eq 1 ]; then
        _rm_guard_lowercase_ascii "$cand"
        cand_lc="$_RM_GUARD_RESULT"
        if _rm_guard_match_protected "$cand_lc" "$home_logical_lc" \
          || _rm_guard_match_protected "$cand_lc" "$home_physical_lc"; then
          printf '[rm-guard] 拒绝删除受保护路径（%s）：%s\n' "$_RM_GUARD_REASON" "$raw" >&2
          return 1
        fi
      fi
    done
  done

  return 0
}

rm() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi

  if [ "$#" -eq 0 ]; then
    command rm
    return $?
  fi

  local end_opts=0
  local arg=""
  for arg in "$@"; do
    if [ "$end_opts" -eq 0 ]; then
      case "$arg" in
        --)
          end_opts=1
          continue
          ;;
        -?*)
          continue
          ;;
      esac
    fi
    rm_guard_check "$arg" || return 1
  done

  command rm "$@"
}
