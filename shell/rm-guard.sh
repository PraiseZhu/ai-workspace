# shellcheck shell=bash
# shell/rm-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) safeguard for `rm`, `mv` and `cp`.
# Blocks deleting `$HOME`, any direct first-level entry under `$HOME`, or `/`.
# `mv` is refused when any source resolves to one of those paths (moving it away), and `mv` / `cp` are
# refused when the path they would replace already exists and resolves to one of those paths
# (e.g. `cp x ~/.zshrc`; `mv x ~` when `~/x` already exists). Creating new entries and second-level
# paths (`mv x ~/Downloads/`) stay allowed. Same path rules as `rm` (symlinks, case, firmlinks).
#
# 注意：本守卫只防手滑误删，不防故意绕过（`command rm`、`command mv`、`command cp`、`/bin/rm` 等
# 绝对路径仍可直接调用）；也拦不到 shell 重定向 `>` 覆盖写入。mv、cp 不设逃生口，与 rm 一致。

unalias rm 2>/dev/null || true
unalias mv 2>/dev/null || true
unalias cp 2>/dev/null || true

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

# Shell-specific fast primitives (defined via eval so bash 3.2 never parses zsh/bash4 syntax).
_rm_guard_strip_leading_slashes() {
  while :; do
    case "$_RM_GUARD_CD_OUT" in
      //*) _RM_GUARD_CD_OUT="${_RM_GUARD_CD_OUT#/}" ;;
      *) break ;;
    esac
  done
  [ -n "$_RM_GUARD_CD_OUT" ] || _RM_GUARD_CD_OUT="/"
}

if [ -n "${ZSH_VERSION:-}" ]; then
  eval '_rm_guard_lowercase_ascii() { _RM_GUARD_RESULT="${(L)1}"; }'
  eval '_rm_guard_cd_pwd_p() {
    local _in="$1"
    while :; do
      case "$_in" in
        //*) _in="${_in#/}" ;;
        *) break ;;
      esac
    done
    [ -n "$_in" ] || _in="/"
    case "$_in" in
      ..|*/..|../*|*/../*)
        _RM_GUARD_CD_OUT="$(CDPATH= builtin cd -q -P -- "$_in" >/dev/null 2>&1 && builtin pwd -P 2>/dev/null)" || return 1
        ;;
      *)
        _RM_GUARD_CD_OUT="${_in:A}"
        ;;
    esac
    [ -n "$_RM_GUARD_CD_OUT" ] || return 1
    _rm_guard_strip_leading_slashes
  }'
else
  if [ -n "${BASH_VERSION:-}" ] && [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
    eval '_rm_guard_lowercase_ascii() { _RM_GUARD_RESULT="${1,,}"; }'
  else
    _rm_guard_lowercase_ascii() {
      local s="$1"
      _RM_GUARD_RESULT="$(printf '%sX' "$s" | LC_ALL=C command tr 'A-Z' 'a-z')"
      _RM_GUARD_RESULT="${_RM_GUARD_RESULT%x}"
    }
  fi
  _rm_guard_cd_pwd_p() {
    local CDPATH=""
    local _in="$1"
    while :; do
      case "$_in" in
        //*) _in="${_in#/}" ;;
        *) break ;;
      esac
    done
    [ -n "$_in" ] || _in="/"
    local _old_pwd="${PWD:-}"
    local _had_oldpwd=0 _old_oldpwd=""
    if [ "${OLDPWD+set}" = "set" ]; then
      _had_oldpwd=1
      _old_oldpwd="$OLDPWD"
    fi
    case "$_old_pwd" in
      /*)
        if [ -d "$_old_pwd" ] && [ -x "$_old_pwd" ] && [ "$_old_pwd" -ef . ]; then
          if builtin cd -P -- "$_in" >/dev/null 2>&1; then
            _RM_GUARD_CD_OUT="$PWD"
            if ! builtin cd -L -- "$_old_pwd" >/dev/null 2>&1 \
              && ! builtin cd -P -- "$_old_pwd" >/dev/null 2>&1; then
              _rmg_fatal=1
              _RM_GUARD_CD_OUT=""
              printf '[rm-guard] 拒绝执行：无法切回原工作目录 %s，已中止以防误删\n' "$_old_pwd" >&2
              return 2
            fi
            if [ "$_had_oldpwd" -eq 1 ]; then
              OLDPWD="$_old_oldpwd"
            else
              unset OLDPWD
            fi
            [ -n "$_RM_GUARD_CD_OUT" ] || return 1
            _rm_guard_strip_leading_slashes
            return 0
          fi
          return 1
        fi
        ;;
    esac
    _RM_GUARD_CD_OUT="$(CDPATH='' builtin cd -P -- "$_in" >/dev/null 2>&1 && builtin pwd -P 2>/dev/null)" || return 1
    [ -n "$_RM_GUARD_CD_OUT" ] || return 1
    _rm_guard_strip_leading_slashes
  }
fi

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
      \~/*) p="${HOME%/}${raw#?}" ;;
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

  # Fast path for already-normalized absolute paths without `.` / `..` / `//` / trailing `/`.
  case "$raw" in
    /*)
      case "$raw" in
        *//*|*/./*|*/../*|*/.|*/..|*/) ;;
        *)
          if ! _rm_guard_is_win_bash; then
            _RM_GUARD_RESULT="$raw"
            return 0
          fi
          case "$raw" in
            *\\*|/[A-Z]|/[A-Z]/*) ;;
            *)
              _RM_GUARD_RESULT="$raw"
              return 0
              ;;
          esac
          ;;
      esac
      ;;
  esac

  _rm_guard_to_abs_raw "$raw"
  p="$_RM_GUARD_RESULT"
  [ -n "$p" ] || { _RM_GUARD_RESULT=""; return 0; }

  case "$p" in
    *//*|*/./*|*/../*|*/.|*/..|*/) ;;
    *)
      _RM_GUARD_RESULT="$p"
      return 0
      ;;
  esac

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

    # Existing directory (including symlink to directory): resolves symlinks and `..` in kernel order.
    if [ -d "$cur" ]; then
      if _rm_guard_cd_pwd_p "$cur"; then
        resolved_dir="$_RM_GUARD_CD_OUT"
        if [ -n "$suffix" ]; then
          _rm_guard_norm_lexical "${resolved_dir%/}/$suffix"
        else
          _rm_guard_norm_lexical "$resolved_dir"
        fi
        return 0
      fi
      [ "${_rmg_fatal:-0}" -ne 0 ] && return 1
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
      if _rm_guard_cd_pwd_p "$parent"; then
        resolved_dir="$_RM_GUARD_CD_OUT"
      else
        [ "${_rmg_fatal:-0}" -ne 0 ] && return 1
        resolved_dir="$parent"
      fi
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

  if _rm_guard_is_win_bash; then
    case "$candidate" in
      /[A-Za-z])
        _RM_GUARD_REASON="磁盘根目录 $candidate"
        return 0
        ;;
    esac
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

_rm_guard_init_ctx() {
  local hp=""
  _rmg_case_insensitive=0
  _rmg_home_logical=""
  _rmg_home_physical=""
  _rmg_home_logical_lc=""
  _rmg_home_physical_lc=""
  _rmg_home_lc_ready=0
  _rmg_home_len_l=0
  _rmg_home_len_p=0
  _rmg_home_parent_l=""
  _rmg_home_parent_p=""
  _rmg_home_parent_l_lc=""
  _rmg_home_parent_p_lc=""
  _rmg_home_parent_len_l=0
  _rmg_home_parent_len_p=0
  _rmg_cache_p_in=""
  _rmg_cache_p_out=""
  _rmg_cache_lc_in=""
  _rmg_cache_lc_out=""

  if _rm_guard_is_case_insensitive_os; then
    _rmg_case_insensitive=1
  fi

  if [ -n "${HOME:-}" ]; then
    _rm_guard_norm_lexical "$HOME"
    _rmg_home_logical="$_RM_GUARD_RESULT"
    if [ -n "$_rmg_home_logical" ]; then
      _rm_guard_resolve_physical "$_rmg_home_logical" || return 1
      if [ "${_rmg_fatal:-0}" -ne 0 ]; then return 1; fi
      _rmg_home_physical="$_RM_GUARD_RESULT"
    fi
    if [ -n "$_rmg_home_logical" ] && [ "$_rmg_home_logical" != "/" ]; then
      hp="${_rmg_home_logical%/*}"
      [ -n "$hp" ] || hp="/"
      _rmg_home_parent_l="$hp"
    fi
    if [ -n "$_rmg_home_physical" ] && [ "$_rmg_home_physical" != "/" ]; then
      hp="${_rmg_home_physical%/*}"
      [ -n "$hp" ] || hp="/"
      _rmg_home_parent_p="$hp"
    fi
    if [ "$_rmg_case_insensitive" -eq 1 ]; then
      if [ -n "$_rmg_home_logical" ] && [ "$_rmg_home_logical" != "/" ]; then
        _rmg_home_len_l="${#_rmg_home_logical}"
        _rmg_home_parent_len_l="${#_rmg_home_parent_l}"
      fi
      if [ -n "$_rmg_home_physical" ] && [ "$_rmg_home_physical" != "/" ]; then
        _rmg_home_len_p="${#_rmg_home_physical}"
        _rmg_home_parent_len_p="${#_rmg_home_parent_p}"
      fi
    fi
  fi
}

_rm_guard_ensure_home_lc() {
  [ "$_rmg_home_lc_ready" -eq 1 ] && return 0
  _rmg_home_lc_ready=1
  if [ -n "$_rmg_home_logical" ] && [ "$_rmg_home_logical" != "/" ]; then
    _rm_guard_lowercase_ascii "$_rmg_home_logical"
    _rmg_home_logical_lc="$_RM_GUARD_RESULT"
    _rmg_home_parent_l_lc="${_rmg_home_logical_lc%/*}"
    [ -n "$_rmg_home_parent_l_lc" ] || _rmg_home_parent_l_lc="/"
  fi
  if [ -n "$_rmg_home_physical" ] && [ "$_rmg_home_physical" != "/" ]; then
    if [ "$_rmg_home_physical" = "$_rmg_home_logical" ]; then
      _rmg_home_physical_lc="$_rmg_home_logical_lc"
      _rmg_home_parent_p_lc="$_rmg_home_parent_l_lc"
    else
      _rm_guard_lowercase_ascii "$_rmg_home_physical"
      _rmg_home_physical_lc="$_RM_GUARD_RESULT"
      _rmg_home_parent_p_lc="${_rmg_home_physical_lc%/*}"
      [ -n "$_rmg_home_parent_p_lc" ] || _rmg_home_parent_p_lc="/"
    fi
  fi
}

_rm_guard_check_cand() {
  local cand="$1" raw="$2" parent="" parent_lc="" base="" base_lc="" cand_lc="" cand_len=0 parent_len=0
  [ -n "$cand" ] || return 0

  if _rm_guard_match_protected "$cand" "$_rmg_home_logical"; then
    printf '[rm-guard] 拒绝%s受保护路径（%s）：%s\n' "${_rmg_verb:-删除}" "$_RM_GUARD_REASON" "$raw" >&2
    return 1
  fi
  if [ "$_rmg_home_physical" != "$_rmg_home_logical" ] \
    && _rm_guard_match_protected "$cand" "$_rmg_home_physical"; then
    printf '[rm-guard] 拒绝%s受保护路径（%s）：%s\n' "${_rmg_verb:-删除}" "$_RM_GUARD_REASON" "$raw" >&2
    return 1
  fi

  if [ "$_rmg_case_insensitive" -eq 1 ] && { [ "$_rmg_home_len_l" -gt 0 ] || [ "$_rmg_home_len_p" -gt 0 ]; }; then
    parent="${cand%/*}"
    [ -n "$parent" ] || parent="/"
    cand_len="${#cand}"
    parent_len="${#parent}"
    # ASCII lowercase preserves length; only lowercase parent (cached) when its length can match
    # HOME or dirname(HOME), and only lowercase basename if parent matches dirname(HOME).
    if [ "$parent_len" -eq "$_rmg_home_len_l" ] || [ "$parent_len" -eq "$_rmg_home_len_p" ] \
      || { [ "$cand_len" -eq "$_rmg_home_len_l" ] && [ "$parent_len" -eq "$_rmg_home_parent_len_l" ]; } \
      || { [ "$cand_len" -eq "$_rmg_home_len_p" ] && [ "$parent_len" -eq "$_rmg_home_parent_len_p" ]; }; then
      _rm_guard_ensure_home_lc
      if [ "$parent" = "$_rmg_cache_lc_in" ] && [ -n "$_rmg_cache_lc_out" ]; then
        parent_lc="$_rmg_cache_lc_out"
      else
        _rm_guard_lowercase_ascii "$parent"
        parent_lc="$_RM_GUARD_RESULT"
        _rmg_cache_lc_in="$parent"
        _rmg_cache_lc_out="$parent_lc"
      fi

      if [ "$parent_lc" = "$_rmg_home_logical_lc" ] || [ "$parent_lc" = "$_rmg_home_physical_lc" ]; then
        _RM_GUARD_REASON="家目录第一层 $cand"
        printf '[rm-guard] 拒绝%s受保护路径（%s）：%s\n' "${_rmg_verb:-删除}" "$_RM_GUARD_REASON" "$raw" >&2
        return 1
      fi

      if [ "$parent_lc" = "$_rmg_home_parent_l_lc" ] || [ "$parent_lc" = "$_rmg_home_parent_p_lc" ]; then
        base="${cand##*/}"
        _rm_guard_lowercase_ascii "$base"
        base_lc="$_RM_GUARD_RESULT"
        cand_lc="${parent_lc%/}/$base_lc"
        if _rm_guard_match_protected "$cand_lc" "$_rmg_home_logical_lc" \
          || { [ "$_rmg_home_physical_lc" != "$_rmg_home_logical_lc" ] && _rm_guard_match_protected "$cand_lc" "$_rmg_home_physical_lc"; }; then
          printf '[rm-guard] 拒绝%s受保护路径（%s）：%s\n' "${_rmg_verb:-删除}" "$_RM_GUARD_REASON" "$raw" >&2
          return 1
        fi
      fi
    fi
  fi

  return 0
}

_rm_guard_check_ef() {
  local p="$1" raw="$2" par=""
  [ -n "$p" ] || return 0

  if [ "$p" -ef "/" ]; then
    printf '[rm-guard] 拒绝%s受保护路径（根目录 /）：%s\n' "${_rmg_verb:-删除}" "$raw" >&2
    return 1
  fi

  if [ -n "$_rmg_home_physical" ] && [ "$_rmg_home_physical" != "/" ]; then
    if [ "$p" -ef "$_rmg_home_physical" ]; then
      printf '[rm-guard] 拒绝%s受保护路径（家目录 %s）：%s\n' "${_rmg_verb:-删除}" "$_rmg_home_physical" "$raw" >&2
      return 1
    fi
    if [ "$p" != "/" ]; then
      par="${p%/*}"
      [ -n "$par" ] || par="/"
      if [ "$par" -ef "$_rmg_home_physical" ]; then
        printf '[rm-guard] 拒绝%s受保护路径（家目录第一层 %s）：%s\n' "${_rmg_verb:-删除}" "$p" "$raw" >&2
        return 1
      fi
    fi
  fi

  return 0
}

_rm_guard_check_one() {
  local raw="$1" raw_abs="" lex="" phys="" parent_phys_child=""
  local raw_parent="" raw_base="" resolved_parent=""
  [ -n "$raw" ] || return 0

  _rm_guard_to_abs_raw "$raw"
  raw_abs="$_RM_GUARD_RESULT"
  [ -n "$raw_abs" ] || return 0

  _rm_guard_norm_lexical "$raw_abs"
  lex="$_RM_GUARD_RESULT"
  _rm_guard_check_cand "$lex" "$raw" || return 1

  if [ "$raw_abs" != "/" ]; then
    raw_base="${raw_abs##*/}"
    if [ -n "$raw_base" ] && [ "$raw_base" != "." ] && [ "$raw_base" != ".." ]; then
      raw_parent="${raw_abs%/*}"
      [ -n "$raw_parent" ] || raw_parent="/"
      if [ "$raw_parent" = "$_rmg_cache_p_in" ] && [ -n "$_rmg_cache_p_out" ]; then
        resolved_parent="$_rmg_cache_p_out"
      else
        if [ -n "$_rmg_home_physical" ] && [ "$_rmg_home_physical" != "/" ] \
          && [ "$raw_parent" -ef "$_rmg_home_physical" ]; then
          printf '[rm-guard] 拒绝%s受保护路径（家目录第一层 %s）：%s\n' "${_rmg_verb:-删除}" "$raw_abs" "$raw" >&2
          return 1
        fi
        _rm_guard_resolve_physical "$raw_parent" || return 1
        if [ "${_rmg_fatal:-0}" -ne 0 ]; then return 1; fi
        resolved_parent="$_RM_GUARD_RESULT"
        _rmg_cache_p_in="$raw_parent"
        _rmg_cache_p_out="$resolved_parent"
      fi

      if [ -n "$_rmg_home_physical" ] && [ "$_rmg_home_physical" != "/" ] \
        && [ "$raw_abs" -ef "$_rmg_home_physical" ]; then
        printf '[rm-guard] 拒绝%s受保护路径（家目录 %s）：%s\n' "${_rmg_verb:-删除}" "$_rmg_home_physical" "$raw" >&2
        return 1
      fi

      if [ -n "$resolved_parent" ]; then
        parent_phys_child="${resolved_parent%/}/$raw_base"
        if [ "$parent_phys_child" != "$lex" ]; then
          _rm_guard_check_cand "$parent_phys_child" "$raw" || return 1
        fi
        # When target is not a symlink, realpath(target) normally equals realpath(dirname)/basename.
        # Keep full physical resolution only for directories directly under dirname(HOME) so macOS
        # APFS/HFS+ NFC/NFD or non-ASCII case variants of HOME itself still canonicalize via kernel.
        if [ ! -L "$raw_abs" ]; then
          if [ ! -d "$raw_abs" ]; then
            return 0
          fi
          if [ "$resolved_parent" != "$_rmg_home_parent_l" ] && [ "$resolved_parent" != "$_rmg_home_parent_p" ]; then
            if [ "$_rmg_case_insensitive" -eq 0 ]; then
              return 0
            fi
            if [ "${#resolved_parent}" -ne "$_rmg_home_parent_len_l" ] && [ "${#resolved_parent}" -ne "$_rmg_home_parent_len_p" ]; then
              return 0
            fi
          fi
        fi
      fi
    fi
  fi

  _rm_guard_resolve_physical "$raw_abs" || return 1
  if [ "${_rmg_fatal:-0}" -ne 0 ]; then return 1; fi
  phys="$_RM_GUARD_RESULT"
  if [ "$phys" != "$lex" ] && [ "$phys" != "$parent_phys_child" ]; then
    _rm_guard_check_cand "$phys" "$raw" || return 1
  fi
  _rm_guard_check_ef "$phys" "$raw" || return 1

  return 0
}

# rm_guard_check <path> [path ...]
# Pure check function (never invokes rm). Returns 0 if all paths are allowed, 1 if any is rejected.
rm_guard_check() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi

  local _RM_GUARD_RESULT=""
  local _RM_GUARD_REASON=""
  local _RM_GUARD_CD_OUT=""
  local _rmg_fatal=0
  local _rmg_home_logical="" _rmg_home_physical=""
  local _rmg_home_logical_lc="" _rmg_home_physical_lc=""
  local _rmg_home_lc_ready=0
  local _rmg_home_len_l=0 _rmg_home_len_p=0
  local _rmg_home_parent_l="" _rmg_home_parent_p=""
  local _rmg_home_parent_l_lc="" _rmg_home_parent_p_lc=""
  local _rmg_home_parent_len_l=0 _rmg_home_parent_len_p=0
  local _rmg_case_insensitive=0
  local _rmg_cache_p_in="" _rmg_cache_p_out=""
  local _rmg_cache_lc_in="" _rmg_cache_lc_out=""
  local raw=""

  _rm_guard_init_ctx || return 1
  if [ "$_rmg_fatal" -ne 0 ]; then return 1; fi

  for raw in "$@"; do
    _rm_guard_check_one "$raw" || return 1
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

  local _RM_GUARD_RESULT=""
  local _RM_GUARD_REASON=""
  local _RM_GUARD_CD_OUT=""
  local _rmg_fatal=0
  local _rmg_home_logical="" _rmg_home_physical=""
  local _rmg_home_logical_lc="" _rmg_home_physical_lc=""
  local _rmg_home_lc_ready=0
  local _rmg_home_len_l=0 _rmg_home_len_p=0
  local _rmg_home_parent_l="" _rmg_home_parent_p=""
  local _rmg_home_parent_l_lc="" _rmg_home_parent_p_lc=""
  local _rmg_home_parent_len_l=0 _rmg_home_parent_len_p=0
  local _rmg_case_insensitive=0
  local _rmg_cache_p_in="" _rmg_cache_p_out=""
  local _rmg_cache_lc_in="" _rmg_cache_lc_out=""
  local ctx_ready=0
  local end_opts=0
  local bsd_opts=0
  local arg=""

  case "${OSTYPE:-}" in
    darwin*) bsd_opts=1 ;;
  esac
  if [ -n "${POSIXLY_CORRECT:-}" ]; then
    bsd_opts=1
  fi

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
      if [ "$bsd_opts" -eq 1 ]; then
        end_opts=1
      fi
    fi
    if [ "$ctx_ready" -eq 0 ]; then
      _rm_guard_init_ctx || return 1
  if [ "$_rmg_fatal" -ne 0 ]; then return 1; fi
      ctx_ready=1
    fi
    _rm_guard_check_one "$arg" || return 1
  done

  command rm "$@"
}

# _rm_guard_long_is <arg> <full option> <min length>: 0 when arg is the option or an accepted abbreviation.
_rm_guard_long_is() {
  case "$2" in
    "$1"*) [ "${#1}" -ge "$3" ] && return 0 ;;
  esac
  return 1
}

# _rm_guard_mv_cp_check_eff <path>: refuse when <path> already exists and is protected (it would be replaced).
_rm_guard_mv_cp_check_eff() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    _rmg_verb="覆盖"
    _rm_guard_check_one "$1" || return 1
  fi
  return 0
}

# _rm_guard_mv_cp_into <mv|cp> <dir as absolute raw path> <source operand>
# Refuse when an entry the command would write into <dir> already exists and is protected.
# Usually that entry is `<dir>/<basename of source>`. `cp -R src/. dir`, `cp -R . dir` and (BSD cp) `cp -R src/ dir`
# copy the *contents* of src instead, so every first-level entry of src is checked against <dir>.
_rm_guard_mv_cp_into() {
  local op="$1" dir="$2" raw="" src="" base="" contents=0 entry=""
  _rm_guard_norm_win_path "$3"
  raw="$_RM_GUARD_RESULT"
  src="$raw"
  while :; do
    case "$src" in
      /) break ;;
      */) src="${src%/}" ;;
      *) break ;;
    esac
  done
  base="${src##*/}"
  if [ "$op" = "cp" ]; then
    case "$base" in
      .|..) contents=1 ;;
    esac
    if [ "$_rmg_bsd_tools" -eq 1 ] && [ "$raw" != "$src" ] && [ -d "$src" ]; then
      contents=1
    fi
  fi
  if [ "$contents" -eq 1 ]; then
    [ -d "$src" ] || return 0
    for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
      # Unmatched patterns stay literal; skip them.
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      _rm_guard_mv_cp_check_eff "${dir%/}/${entry##*/}" || return 1
    done
    return 0
  fi
  case "$base" in
    ""|.|..) return 0 ;;
  esac
  _rm_guard_mv_cp_check_eff "${dir%/}/$base"
}

# _rm_guard_mv_cp mv|cp [args...]
# mv: refuse when a source is protected (it would be moved away). mv and cp: refuse when the path that
# would be replaced already exists and is protected. Otherwise run the real command unchanged.
_rm_guard_mv_cp() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi

  local _rmg_op="$1"
  shift
  if [ "$#" -eq 0 ]; then
    command "$_rmg_op"
    return $?
  fi

  local _RM_GUARD_RESULT=""
  local _RM_GUARD_REASON=""
  local _RM_GUARD_CD_OUT=""
  local _rmg_fatal=0
  local _rmg_home_logical="" _rmg_home_physical=""
  local _rmg_home_logical_lc="" _rmg_home_physical_lc=""
  local _rmg_home_lc_ready=0
  local _rmg_home_len_l=0 _rmg_home_len_p=0
  local _rmg_home_parent_l="" _rmg_home_parent_p=""
  local _rmg_home_parent_l_lc="" _rmg_home_parent_p_lc=""
  local _rmg_home_parent_len_l=0 _rmg_home_parent_len_p=0
  local _rmg_case_insensitive=0
  local _rmg_cache_p_in="" _rmg_cache_p_out=""
  local _rmg_cache_lc_in="" _rmg_cache_lc_out=""
  local _rmg_verb=""
  local phase="" arg="" rest="" ch="" want="" end_opts=0 bsd_opts=0
  local target_dir="" have_target=0 no_target=0 no_follow=0 nops=0 idx=0 dest="" dest_abs="" into_dir=0
  # BSD cp/mv (macOS): `cp -S` is a plain flag, `mv -h` replaces a symlink-to-directory target instead of entering it,
  # and `cp -R src/ dir` copies the contents of src.
  local _rmg_bsd_tools=0

  case "${OSTYPE:-}" in
    darwin*)
      bsd_opts=1
      _rmg_bsd_tools=1
      ;;
  esac
  if [ -n "${POSIXLY_CORRECT:-}" ]; then
    bsd_opts=1
  fi

  # Pass 1 (scan) finds the operands and the destination; pass 2 (check) checks them.
  for phase in scan check; do
    end_opts=0
    want=""
    idx=0
    if [ "$phase" = "check" ]; then
      _rm_guard_init_ctx || return 1
      if [ "$_rmg_fatal" -ne 0 ]; then return 1; fi
      if [ "$have_target" -eq 1 ]; then
        _rm_guard_to_abs_raw "$target_dir"
        dest_abs="$_RM_GUARD_RESULT"
        into_dir=1
      elif [ "$nops" -ge 2 ]; then
        _rm_guard_to_abs_raw "$dest"
        dest_abs="$_RM_GUARD_RESULT"
        if [ "$no_target" -eq 0 ] && [ -d "$dest_abs" ] \
          && { [ "$no_follow" -eq 0 ] || [ ! -L "$dest_abs" ]; }; then
          into_dir=1
        elif [ -e "$dest_abs" ] || [ -L "$dest_abs" ]; then
          _rmg_verb="覆盖"
          _rm_guard_check_one "$dest" || return 1
        fi
      fi
    fi

    for arg in "$@"; do
      if [ -n "$want" ]; then
        if [ "$want" = "t" ] && [ "$phase" = "scan" ]; then
          target_dir="$arg"
          have_target=1
        fi
        want=""
        continue
      fi
      if [ "$end_opts" -eq 0 ]; then
        case "$arg" in
          --)
            end_opts=1
            continue
            ;;
          --*=*)
            if [ "$phase" = "scan" ] && _rm_guard_long_is "${arg%%=*}" --target-directory 3; then
              target_dir="${arg#*=}"
              have_target=1
            fi
            continue
            ;;
          --*)
            if _rm_guard_long_is "$arg" --target-directory 3; then
              want="t"
            elif _rm_guard_long_is "$arg" --suffix 4; then
              want="S"
            elif _rm_guard_long_is "$arg" --no-target-directory 5; then
              no_target=1
            fi
            continue
            ;;
          -?*)
            rest="${arg#-}"
            while [ -n "$rest" ]; do
              ch="${rest%"${rest#?}"}"
              rest="${rest#?}"
              case "$ch" in
                T) no_target=1 ;;
                h)
                  if [ "$_rmg_op" = "mv" ] && [ "$_rmg_bsd_tools" -eq 1 ]; then
                    no_follow=1
                  fi
                  ;;
                t)
                  if [ -n "$rest" ]; then
                    if [ "$phase" = "scan" ]; then
                      target_dir="$rest"
                      have_target=1
                    fi
                  else
                    want="t"
                  fi
                  break
                  ;;
                S)
                  # GNU: -S SUFFIX takes a value. BSD cp: -S is a plain flag.
                  if [ "$_rmg_bsd_tools" -eq 0 ]; then
                    [ -n "$rest" ] || want="S"
                    break
                  fi
                  ;;
              esac
            done
            continue
            ;;
        esac
        if [ "$bsd_opts" -eq 1 ]; then
          end_opts=1
        fi
      fi

      idx=$((idx + 1))
      if [ "$phase" = "scan" ]; then
        nops="$idx"
        dest="$arg"
        continue
      fi
      # The last operand is the destination unless -t gave one; it was checked above.
      if [ "$have_target" -eq 0 ] && [ "$nops" -ge 2 ] && [ "$idx" -eq "$nops" ]; then
        continue
      fi
      if [ "$_rmg_op" = "mv" ]; then
        _rmg_verb="移走"
        _rm_guard_check_one "$arg" || return 1
      fi
      if [ "$into_dir" -eq 1 ]; then
        _rm_guard_mv_cp_into "$_rmg_op" "$dest_abs" "$arg" || return 1
      fi
    done
  done

  command "$_rmg_op" "$@"
}

mv() {
  _rm_guard_mv_cp mv "$@"
}

cp() {
  _rm_guard_mv_cp cp "$@"
}
