#!/usr/bin/env bash
# sod-github-status.sh — SOD 跨项目只读 GitHub 漂移检查（read-only）
#
# 扫所有 Project*/ 中 origin 含 github.com 的项目，比对本地 main 与远端 main 是否一致。
# 只比对 main：与授权后执行 pull 的 sync-github 保持一致（sync-github 是 main-only）。
# 非 main 默认分支的 github 项目超出 sync-github 覆盖范围，这里标注并跳过比对。
#
# 只用 git ls-remote / rev-parse / config / remote get-url；
# 绝不做 fetch / pull / push 等写操作（守住 SOD 全程只读契约）。
#
# 有界失败：对不可达 origin 不无限挂起——优先用 timeout/gtimeout 包一层硬上限，
# 并设 ssh ConnectTimeout 与 http low-speed 边界；失败一律按「未知」入列，不阻塞 SOD。
#
# 输出：有不一致/未知时打印 markdown 片段供 SOD 简报；全一致静默 exit 0。
# 配套：检测到不一致后，pull 由用户授权后经 sync-github（「同步项目 github」）执行，
#       不属于本脚本职责，本脚本不做任何写操作。
set -uo pipefail

PROJECTS_ROOT="${SOD_PROJECTS_ROOT:-/Users/praise/AI-Agent/Claude/projects}"
TIMEOUT_BIN="$(command -v timeout || command -v gtimeout || true)"

# 有界读取远端 main 的 head；不让不可达 origin 卡死开工扫描。
remote_main_head() {
  local repo="$1"
  if [ -n "$TIMEOUT_BIN" ]; then
    "$TIMEOUT_BIN" 12 env GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=5" \
      git -C "$repo" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=10 ls-remote --heads origin main 2>/dev/null \
      | awk 'NR == 1 { print $1 }'
  else
    GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=5" \
      git -C "$repo" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=10 ls-remote --heads origin main 2>/dev/null \
      | awk 'NR == 1 { print $1 }'
  fi
}

declare -a DRIFT

for d in "$PROJECTS_ROOT"/Project\ */; do
  [ -d "$d" ] || continue
  [ -d "${d}.git" ] || continue
  name="$(basename "$d")"

  # 用原始配置 URL 过滤（git config --get，不展开 url.*.insteadOf 重写，避免误判；P3-A）
  url="$(git -C "$d" config --get remote.origin.url 2>/dev/null || true)"
  [ -n "$url" ] || continue
  # 非 github 项目交给 sync-project，本脚本只管 github
  printf '%s' "$url" | grep -qE 'github\.com' || continue

  local_head="$(git -C "$d" rev-parse --verify --quiet refs/heads/main 2>/dev/null || true)"
  if [ -z "$local_head" ]; then
    DRIFT+=("$name: 无本地 main 分支（默认分支非 main？sync-github 暂不覆盖）")
    continue
  fi

  remote_head="$(remote_main_head "$d")"
  if [ -z "$remote_head" ]; then
    DRIFT+=("$name: 远端 main 读不到（未知，可能网络/权限/超时）")
    continue
  fi

  if [ "$local_head" != "$remote_head" ]; then
    DRIFT+=("$name: 本地 ${local_head:0:9} / 远端 ${remote_head:0:9}（main 不一致）")
  fi
done

[ "${#DRIFT[@]}" -eq 0 ] && exit 0

echo "**GitHub 项目同步** (${#DRIFT[@]} 个不一致/未知):"
for line in "${DRIFT[@]}"; do
  echo "  - $line"
done
echo "  → 授权同步: 喊「同步项目 github」(ff-only pull main)"
