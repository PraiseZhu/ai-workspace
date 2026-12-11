# shell/rm-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) safeguard for `rm`.
# Blocks deleting `$HOME`, any direct first-level entry under `$HOME`, or `/`.
#
# 注意：本守卫只防手滑误删，不防故意绕过（`command rm`、`/bin/rm` 等绝对路径仍可直接调用）。

unalias rm 2>/dev/null || true

_rm_guard_norm_win_path() {
  local p="$1"
  case "$p" in
    [A-Za-z]:\\*|[A-Za-z]:/*|[A-Za-z]:)
      if [ -n "${MSYSTEM:-}" ] || [ "${OSTYPE:-}" = "msys" ] || [ "${OSTYPE:-}" = "cygwin" ]; then
        local drv="${p%%:*}"
        local tail="${p#?:}"
        while :; do
          case "$tail" in
            *\\*) tail="${tail%%\\*}/${tail#*\\}" ;;
            *) break ;;
          esac
        done
        case "$drv" in
          A) drv=a;; B) drv=b;; C) drv=c;; D) drv=d;; E) drv=e;; F) drv=f;;
          G) drv=g;; H) drv=h;; I) drv=i;; J) drv=j;; K) drv=k;; L) drv=l;;
          M) drv=m;; N) drv=n;; O) drv=o;; P) drv=p;; Q) drv=q;; R) drv=r;;
          S) drv=s;; T) drv=t;; U) drv=u;; V) drv=v;; W) drv=w;; X) drv=x;;
          Y) drv=y;; Z) drv=z;;
        esac
        p="/$drv$tail"
      fi
      ;;
  esac
  if [ -n "${MSYSTEM:-}" ] || [ "${OSTYPE:-}" = "msys" ] || [ "${OSTYPE:-}" = "cygwin" ]; then
    while :; do
      case "$p" in
        *\\*) p="${p%%\\*}/${p#*\\}" ;;
        *) break ;;
      esac
    done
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
    if [ -d "$cur" ] && resolved_dir="$(CDPATH= cd -P -- "$cur" 2>/dev/null && command pwd -P 2>/dev/null)" && [ -n "$resolved_dir" ]; then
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
      resolved_dir="$(CDPATH= cd -P -- "$parent" 2>/dev/null && command pwd -P 2>/dev/null)" || resolved_dir="$parent"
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
  local raw="" raw_abs="" lex="" phys=""

  if [ -n "${HOME:-}" ]; then
    _rm_guard_norm_lexical "$HOME"
    home_logical="$_RM_GUARD_RESULT"
    if [ -n "$home_logical" ]; then
      _rm_guard_resolve_physical "$home_logical"
      home_physical="$_RM_GUARD_RESULT"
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

    if _rm_guard_match_protected "$lex" "$home_logical" \
      || _rm_guard_match_protected "$lex" "$home_physical" \
      || _rm_guard_match_protected "$phys" "$home_logical" \
      || _rm_guard_match_protected "$phys" "$home_physical"; then
      printf '[rm-guard] 拒绝删除受保护路径（%s）：%s\n' "$_RM_GUARD_REASON" "$raw" >&2
      return 1
    fi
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
