#!/usr/bin/env bash
# 把本仓代码拷到 Mini 的运行目录。默认只演练（列出会改什么），加 --apply 才真的拷。
# 永远不碰运行目录里的 config/、state/ 和停止开关 DISABLED。
# 也不碰宿主管理的调度前置检查脚本 scripts/schedule-checks/（Cindy 脚本调度的前置检查放在这里，部署不能删掉）。
# 源码可以在仓库最外层，也可以在仓库的子目录（本仓 tools/praise-merge/）；受管路径都按本目录算。
# 一次性接管（PraiseZhu/ai-workspace#260）：运行目录 VERSION 是旧仓 PraiseZhu/praise-merge 的提交时，
# 按 scripts/deploy-takeover.txt 记的快照对齐后照常部署，之后 VERSION 记本仓提交。
# 用法：scripts/deploy.sh [--target <dir>] [--apply] [--old-repo <旧仓目录>]   默认 target：~/praise-merge-runtime
#   --old-repo：只在接管且运行目录 VERSION 不等于快照提交时需要，用来找出旧版本到快照之间删掉的文件。
set -euo pipefail

src="$(cd "$(dirname "$0")/.." && pwd)"
target="${HOME}/praise-merge-runtime"
apply=0
old_repo=''
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target="$2"; shift 2 ;;
    --apply) apply=1; shift ;;
    --old-repo) old_repo="$2"; shift 2 ;;
    *) echo "deploy: 未知参数 $1" >&2; exit 2 ;;
  esac
done

case "$target" in
  "$HOME/AI-Agent"|"$HOME/AI-Agent/"*) echo "deploy: 运行目录不能放在同步目录 ~/AI-Agent 下：$target" >&2; exit 2 ;;
esac

# 所有 git 命令都用 -C "$src"，下面的路径相对本目录算（不用 top），源码放在仓库子目录时排除规则同样生效。
managed_paths=(. ':(exclude)config' ':(exclude)state' ':(exclude)DISABLED' \
  ':(exclude)VERSION' ':(exclude)scripts/schedule-checks' ':(exclude)scripts/deploy-takeover.txt' \
  ':(exclude,glob)**/node_modules/**' ':(exclude,glob)**/*.bak' ':(exclude,glob)**/*.bak-*')

fail() {
  printf 'deploy: %s\n' "$*" >&2
  exit 2
}

head=$(git -C "$src" rev-parse --verify HEAD)
git -C "$src" diff --cached --quiet "$head" -- "${managed_paths[@]}" || fail '请先提交受管文件的暂存改动，确保部署清单与 VERSION 一致'

is_commit() {
  [ "$(git -C "$1" cat-file -t "$2" 2>/dev/null)" = commit ]
}

# 接管记录：第一行（不算 # 开头的说明行）是 `commit <旧仓快照提交>`，其后每行一个快照里的受管文件
takeover_record="$src/scripts/deploy-takeover.txt"
takeover_commit=''
read_takeover_commit() {
  [ -f "$takeover_record" ] || return 0
  takeover_commit=$(sed -n 's/^commit \([0-9a-f]\{40\}\)$/\1/p' "$takeover_record" | head -n 1)
}

previous=''
takeover=0
if [ -L "$target/VERSION" ]; then
  fail '运行目录的 VERSION 不能是符号链接'
elif [ -e "$target/VERSION" ]; then
  [ -f "$target/VERSION" ] || fail '运行目录的 VERSION 必须是普通文件'
  previous=$(cat "$target/VERSION")
  [[ "$previous" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
    fail '无法从 VERSION 找到上一版部署提交；请取回确切的源提交后重试，不会猜测要删除哪些文件'
  if ! is_commit "$src" "$previous"; then
    read_takeover_commit
    if [ -n "$takeover_commit" ] && [ "$previous" = "$takeover_commit" ]; then
      takeover=1
    elif [ -n "$takeover_commit" ] && [ -n "$old_repo" ] &&
      is_commit "$old_repo" "$previous" && is_commit "$old_repo" "$takeover_commit"; then
      takeover=1
    elif [ -n "$takeover_commit" ]; then
      fail "无法从 VERSION 找到上一版部署提交；VERSION 不等于接管快照 ${takeover_commit}，如果它是旧仓提交，加 --old-repo <旧仓目录> 重试，不会猜测要删除哪些文件"
    else
      fail '无法从 VERSION 找到上一版部署提交；请取回确切的源提交后重试，不会猜测要删除哪些文件'
    fi
    printf 'deploy: 接管：运行目录 VERSION %s 是旧仓提交，按快照 %s 对齐后部署本仓 %s\n' "$previous" "$takeover_commit" "$head" >&2
  fi
elif [ -e "$target/bin/praise-merge" ] || [ -L "$target/bin/praise-merge" ] ||
  [ -e "$target/src/lanes/index.mjs" ] || [ -e "$target/src/gates/index.mjs" ]; then
  fail '运行目录已有部署代码但缺少 VERSION；请核实并恢复上一版部署提交后重试'
elif [ -d "$target" ]; then
  printf 'deploy: 目标没有 VERSION 或已部署入口，按首次部署处理，不清理任何文件\n' >&2
fi

managed_files() {
  git -C "$src" ls-files "$@" -- "${managed_paths[@]}"
}

sync_managed() {
  managed_files -z | rsync -a --from0 --files-from=- "$@" "$src/" "$target/"
}

# 上一版受管、当前提交没有的文件（相对本目录，NUL 分隔）
retired_candidates() {
  if [ "$takeover" -eq 1 ]; then
    # 接管：快照里的受管文件，加上旧版本到快照之间删掉的受管文件（只在 VERSION 不等于快照时有）
    sed -e '/^#/d' -e '/^commit /d' -e '/^$/d' "$takeover_record" | tr '\n' '\0'
    if [ "$previous" != "$takeover_commit" ]; then
      git -C "$old_repo" diff --name-only --no-renames --diff-filter=D -z "$previous" "$takeover_commit" -- "${managed_paths[@]}"
    fi
  elif [ -n "$previous" ]; then
    git -C "$src" diff --name-only --relative --no-renames --diff-filter=D -z "$previous" "$head" -- "${managed_paths[@]}"
  fi
}

retired_files() {
  [ -n "$previous" ] || return 0
  retired_candidates |
    while IFS= read -r -d '' path; do
      if [ "$takeover" -eq 1 ] && [ -n "$(git -C "$src" ls-files -- ":(literal)$path")" ]; then
        continue
      fi
      parent="$path"
      while [[ "$parent" == */* ]]; do
        parent=${parent%/*}
        [ ! -L "$target/$parent" ] || fail "旧受管文件的上级目录是符号链接：$parent"
      done
      if [ -f "$target/$path" ] || [ -L "$target/$path" ]; then
        if [ "$1" = --remove ]; then
          rm -- "$target/$path"
        else
          printf 'deleting %s\n' "$path"
        fi
      fi
    done
}

if [ "$apply" -ne 1 ]; then
  echo "演练：以下是 --apply 会做的改动（目标 ${target}）"
  if [ -d "$target" ]; then
    retired_files --list
    sync_managed --dry-run --itemize-changes
  else
    count=$(managed_files | wc -l | tr -d ' ')
    echo "  新建 $target 并拷入 $count 个受版本管理的文件"
  fi
  exit 0
fi

retired_files --list >/dev/null
mkdir -p "$target"
sync_managed
retired_files --remove
printf '%s\n' "$head" > "$target/VERSION"
echo "已部署到 ${target}（${head}）"
