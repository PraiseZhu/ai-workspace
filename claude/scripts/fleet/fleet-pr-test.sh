#!/usr/bin/env bash
# fleet-pr-test.sh — 作者 Mac（m3max / m4-pro，m2-air 亦可）上的 Windows 跨机 PR 测试统一入口。
#
# 用法：
#   bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win [--repo-dir <仓目录>] [--ref <分支或SHA>]
#        [--repo <owner/repo>] [--cmd "<测试命令>"] [--timeout <秒>] [--lane light|heavy]
#   bash ~/.claude/scripts/fleet/fleet-pr-test.sh selfcheck win
#   bash ~/.claude/scripts/fleet/fleet-pr-test.sh install win
#
#   --repo-dir 默认当前目录所在仓；--ref 默认 HEAD；--timeout 默认 900 秒，新仓 xindong/cindy-mivo-plugin 默认 2400 秒（整套约 20–25 分钟）。
#   --cmd 默认 npm run test:unit；选中 xindong/cindy-mivo-plugin 时默认 mise run test:canvas。
#   --lane 默认 heavy（重测试，PC 上最多 N 个同时跑，满了排队）；light 是轻量空跑（如灰盒 G6），不排队、随到随跑。
#        也可用环境变量 FLEET_PR_TEST_LANE 指定（灰盒 G6 用它，旧版本脚本会忽略它，不会报未知参数）。
#        N 在 PC 的 ~/.config/fleet-pr-test/heavy-slots 里改，见执行器 win-pr-test.sh --help（PraiseZhu/ai-workspace#259）。
#   环境变量 FLEET_PR_TEST_WIN_RUNNER：只在合并前实测 PR 版执行器时用，填 PC 上另放的执行器路径（Git Bash 路径），
#        不覆盖 PC 上正在用的 ~/.claude/scripts/fleet/runners/win-pr-test.sh。
#   注：2026-12-09 起 US-Google（praise-cloud）专职 Claude 网关不再跑 PR 测试；Linux 自动化回归走作者 Mac + GitHub Actions CI，
#       Linux 国模桌面手测走 SG-Cindy（cindy-sg-cindy）/ SG-Google（praise-cloud-sg），请用 handtest-cindy-cloud.sh。
#
# 做法：本机把 <ref> 的文件树做成单提交快照（git bundle，带 .git，测试机不需要登录 GitHub）；测试机有底仓时
#       只打增量包（排除底仓已有的文件）→ scp 到 Windows 临时目录 →
#       Windows 执行器按通道认领（轻量不排队；重测试认领 N 个位置之一，满了排队）→ 在独立目录检出、装依赖、跑命令 →
#       删除临时目录和快照包。
#       完整日志存在 <仓>/_tmp/fleet-pr-test/。
# 真源：PraiseZhu/ai-workspace 的 claude/scripts/fleet/；工作台同步管家装到各机 ~/.claude/scripts/fleet/。
# 退出码：0 全部通过；1 有测试失败；2 参数错误；3 测试没跑成（打包、传输或连接失败，测试机排队超时或磁盘不足）。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WIN_BASH_HOST="${FLEET_WIN_BASH_HOST:-praise-win-bash}"
WIN_TMP_BASH="/d/Users/praise/_tmp/fleet-pr-test"
WIN_TMP_SCP="D:/Users/praise/_tmp/fleet-pr-test"
# shellcheck disable=SC2016 # $HOME 在 PC 上展开
WIN_RUNNER_INSTALLED='$HOME/.claude/scripts/fleet/runners/win-pr-test.sh'
WIN_RUNNER="${FLEET_PR_TEST_WIN_RUNNER:-$WIN_RUNNER_INSTALLED}"
# 测试机只有 PC。从 m3max / m4-pro 到 PC 的 Tailscale 建不成直连、走洛杉矶中继，SSH 建连实测 5.3–18.3 秒
# （PraiseZhu/ai-workspace#145），ConnectTimeout 由 10 放宽到 30，与 sync/sync-fleet.mjs 的 PC 时限一致。
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)
# 传文件也走 praise-win-bash（每台 Mac 都有这个别名；m1-max 没有 praise-playstation 别名），关掉它的 RemoteCommand
WIN_SCP_OPTS=(-o RemoteCommand=none -o RequestTTY=no)

usage() {
  sed -n '4,18p' "$0" | sed -E 's/^# ?//' >&2
  exit 2
}
# --help 按工作台新脚本约定输出用法、退出 0（灰盒 G5 会冒烟它）；不带子命令仍按参数错误退出 2
show_help() {
  sed -n '4,18p' "$0" | sed -E 's/^# ?//'
  FINISHED=1
  exit 0
}
die() {
  local code="$1"
  shift
  echo "fleet-pr-test: $*" >&2
  exit "$code"
}

# praise-win-bash 配了 RemoteCommand（进入 Git Bash），命令只能经标准输入送过去
# 它在 PC 上先进 PowerShell 再起 Git Bash，PowerShell 把 bash 的非 0 退出码一律报成 1：要真实退出码的调用
# 让远端最后打印 RC_MARK 加退出码，从输出里取（见 run_win，PraiseZhu/ai-workspace#279）
RC_MARK='__FLEET_PR_TEST_RC__='
win_bash() { printf '%s\n' "$1" | ssh "${SSH_OPTS[@]}" "$WIN_BASH_HOST"; }

targets_of() {
  case "${1:-}" in
    win) echo win ;;
    cloud | both)
      die 2 "praise-cloud 已不再跑 PR 测试（US-Google 改为纯 Claude 网关）；Linux 自动化单测走作者 Mac + GitHub Actions CI，Linux 国模桌面手测走 SG-Cindy（cindy-sg-cindy）/ SG-Google（praise-cloud-sg）请用 handtest-cindy-cloud.sh，Windows 跨机测试请传 win"
      ;;
    *) die 2 "目标只能是 win（收到：${1:-空}）" ;;
  esac
}

WORK=""
TMP_BRANCH=""
REPO_DIR=""
FINISHED=0
cleanup() {
  local rc=$?
  if [ -n "$TMP_BRANCH" ] && [ -n "$REPO_DIR" ]; then
    git -C "$REPO_DIR" branch -D "$TMP_BRANCH" >/dev/null 2>&1 || true
  fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
  # macOS 自带的 bash 3.2 因展开错误（如 set -u 遇到未定义变量）中止时，EXIT 钩子里拿到的 $? 是 0。
  # 没走到脚本末尾就退出的一律按失败处理，绝不把中途中止报成通过（2026-11-23 e2e 实测）。
  if [ "$rc" -eq 0 ] && [ "$FINISHED" != 1 ]; then
    echo "fleet-pr-test: 脚本中途异常退出（见上方报错），按失败处理" >&2
    rc=1
  fi
  exit "$rc"
}
trap cleanup EXIT

# 测试机底仓 HEAD（执行器 --base-head）；连不上或没有底仓时为空
remote_base_head() {
  local repo_opt="$2"
  case "$1" in
    win) win_bash "bash \"$WIN_RUNNER\"$repo_opt --base-head" 2>/dev/null ;;
  esac | tr -d '\r' | tail -n 1
}

# 为一台测试机做快照提交并打包：文件树取自 <ref>，测试机克隆时不缺历史，也不需要 GitHub 凭据。
# - 本机有（或能从 origin 取到）该机底仓那一版：快照以底仓为父提交，只打改动过的文件（增量包，通常很小）
# - 否则无父提交，打完整文件树（完整包，不依赖测试机底仓）
make_snapshot_for() {
  local t="$1" sha="$2" base="$3" out="$WORK/snap-$1.bundle" tree snap kind="完整" parent=() args=()
  tree=$(git -C "$REPO_DIR" rev-parse "${sha}^{tree}")
  if [[ "$base" =~ ^[0-9a-f]{40}$ ]]; then
    if ! git -C "$REPO_DIR" cat-file -e "${base}^{commit}" 2>/dev/null; then
      # 本机还没拉到底仓那一版：从 origin 只取这一个提交（只写 FETCH_HEAD，不动任何分支），取不到就打完整包
      git -C "$REPO_DIR" fetch -q --no-tags origin "$base" >/dev/null 2>&1 || true
    fi
    if git -C "$REPO_DIR" cat-file -e "${base}^{commit}" 2>/dev/null; then
      parent=(-p "$base")
      kind="增量"
    fi
  fi
  snap=$(GIT_AUTHOR_NAME=fleet-pr-test GIT_AUTHOR_EMAIL=fleet-pr-test@localhost \
    GIT_COMMITTER_NAME=fleet-pr-test GIT_COMMITTER_EMAIL=fleet-pr-test@localhost \
    git -C "$REPO_DIR" commit-tree "$tree" ${parent[@]+"${parent[@]}"} -m "fleet-pr-test snapshot of $sha") ||
    die 3 "生成快照提交失败"
  TMP_BRANCH="fleet-pr-test/$$-$t"
  git -C "$REPO_DIR" branch -f "$TMP_BRANCH" "$snap" >/dev/null
  args=("refs/heads/$TMP_BRANCH")
  if [ "$kind" = "增量" ]; then args+=("^$base"); fi
  if ! git -C "$REPO_DIR" bundle create "$out" "${args[@]}" >/dev/null 2>"$WORK/bundle.err"; then
    cat "$WORK/bundle.err" >&2
    die 3 "打包失败"
  fi
  git -C "$REPO_DIR" branch -D "$TMP_BRANCH" >/dev/null 2>&1 || true
  TMP_BRANCH=""
  echo "$snap" >"$WORK/$t.sha"
  echo "$kind" >"$WORK/$t.kind"
}

run_win() {
  local sha="$1" cmd_opt="$2" timeout="$3" id="$4" bundle="$5" repo_opt="$6" lane="$7"
  local rc="" line
  win_bash "mkdir -p '$WIN_TMP_BASH'" >/dev/null || { echo "连不上 $WIN_BASH_HOST"; return 3; }
  scp -q "${SSH_OPTS[@]}" "${WIN_SCP_OPTS[@]}" "$bundle" "$WIN_BASH_HOST:$WIN_TMP_SCP/$id.bundle" || { echo "上传快照包到 $WIN_BASH_HOST 失败"; return 3; }
  # ssh 的退出码不可信（见 win_bash 上方注释），执行器的真实退出码从远端最后一行标记取回，标记行不进日志；
  # 取不到标记（断线、远端中途被杀）按「测试没跑成」记 3。
  # 通道经环境变量传：旧执行器不认识它，会照常排队，不会因未知参数报错
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "${line%$'\r'}" =~ ^${RC_MARK}([0-9]+)$ ]]; then
      rc="${BASH_REMATCH[1]}"
    else
      printf '%s\n' "$line"
    fi
  done < <(win_bash "FLEET_PR_TEST_LANE=$lane bash \"$WIN_RUNNER\"$repo_opt --bundle '$WIN_TMP_BASH/$id.bundle' --sha $sha --timeout $timeout$cmd_opt; rc=\$?; rm -f '$WIN_TMP_BASH/$id.bundle'; printf '\\n${RC_MARK}%s\\n' \"\$rc\"; exit \$rc" 2>&1)
  if [ -z "$rc" ]; then
    echo "fleet-pr-test: 没收到 Windows 端的退出码标记（连接中断或远端中途退出），按测试没跑成记 3"
    return 3
  fi
  return "$((10#$rc))"
}

cmd_run() {
  local target="${1:-}"
  [ $# -gt 0 ] && shift
  local ref="HEAD" cmd="npm run test:unit" cmd_given=0 timeout=900 timeout_given=0 repo_arg="" repo="" lane="${FLEET_PR_TEST_LANE:-heavy}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --repo-dir | --repo | --ref | --cmd | --timeout | --lane)
        [ $# -ge 2 ] || die 2 "${1} 缺少取值"
        case "$1" in
          --repo-dir) repo_arg="$2" ;;
          --repo)
            case "$2" in
              xindong/mivo-canvas-plugin | xindong/cindy-mivo-plugin) repo="$2" ;;
              *) die 2 "不支持的 --repo：$2" ;;
            esac
            ;;
          --ref) ref="$2" ;;
          --cmd) cmd="$2"; cmd_given=1 ;;
          --timeout) timeout="$2"; timeout_given=1 ;;
          --lane) lane="$2" ;;
        esac
        shift 2
        ;;
      *) die 2 "未知参数：$1" ;;
    esac
  done
  local targets t kind
  targets=$(targets_of "$target")
  case "$lane" in
    light | heavy) ;;
    *) die 2 "--lane 只能是 light 或 heavy（收到：${lane}）" ;;
  esac
  [[ "$timeout" =~ ^[0-9]+$ ]] || die 2 "--timeout 必须是秒数（收到：${timeout}）"
  REPO_DIR=$(git -C "${repo_arg:-$PWD}" rev-parse --show-toplevel 2>/dev/null) || die 2 "不是 git 仓：${repo_arg:-$PWD}"
  local sha
  sha=$(git -C "$REPO_DIR" rev-parse --verify --quiet "${ref}^{commit}") || die 2 "找不到提交：$ref"

  local origin repo_opt="" cmd_opt
  if [ -z "$repo" ]; then
    origin=$(git -C "$REPO_DIR" config --get remote.origin.url 2>/dev/null || true)
    case "${origin%.git}" in
      https://github.com/xindong/cindy-mivo-plugin | ssh://git@github.com/xindong/cindy-mivo-plugin | git@github.com:xindong/cindy-mivo-plugin)
        repo="xindong/cindy-mivo-plugin"
        ;;
    esac
  fi
  if [ "$repo" = xindong/cindy-mivo-plugin ]; then
    repo_opt=" --repo xindong/cindy-mivo-plugin"
    # 新仓 modules/canvas 约 1200 个测试文件，Windows 上整套约 20–25 分钟，900 秒必然超时（#216）
    if [ "$timeout_given" -eq 0 ]; then timeout=2400; fi
  fi
  if [ -n "$repo_opt" ] && [ "$cmd_given" -eq 0 ]; then
    cmd="mise run test:canvas"
    cmd_opt=""
  else
    cmd_opt=" --cmd $(printf '%q' "$cmd")"
  fi

  WORK=$(mktemp -d "${TMPDIR:-/tmp}/fleet-pr-test.XXXXXX")
  local id
  id="$(date +%Y%m%d-%H%M%S)-${sha:0:9}-$$"
  local logdir="$REPO_DIR/_tmp/fleet-pr-test"
  mkdir -p "$logdir"

  # 变量紧跟中文时一律加花括号：bash 3.2 在 UTF-8 环境下会把中文当成变量名的一部分
  echo "fleet-pr-test: 提交 ${sha:0:9}，目标 ${targets}，通道 ${lane}，命令：${cmd}"
  for t in $targets; do
    make_snapshot_for "$t" "$sha" "$(remote_base_head "$t" "$repo_opt")"
    kind=$(cat "$WORK/$t.kind")
    echo "fleet-pr-test: ${t} 快照包 $(du -h "$WORK/snap-$t.bundle" | cut -f1 | tr -d ' ')（${kind}）"
  done

  local pids=() names=()
  for t in $targets; do
    (
      trap - EXIT
      rc=0
      "run_$t" "$(cat "$WORK/$t.sha")" "$cmd_opt" "$timeout" "$id" "$WORK/snap-$t.bundle" "$repo_opt" "$lane" >"$logdir/$id-$t.log" 2>&1 || rc=$?
      echo "$rc" >"$WORK/$t.rc"
    ) &
    pids+=("$!")
    names+=("$t")
  done

  local waited=0 alive i
  while :; do
    alive=0
    for i in "${!pids[@]}"; do
      if kill -0 "${pids[$i]}" 2>/dev/null; then alive=1; fi
    done
    [ "$alive" -eq 0 ] && break
    sleep 10
    waited=$((waited + 10))
    if [ $((waited % 30)) -eq 0 ]; then
      for i in "${!names[@]}"; do
        echo "fleet-pr-test: ${names[$i]} 已跑 ${waited}s｜$(tail -n 1 "$logdir/$id-${names[$i]}.log" 2>/dev/null | cut -c1-140)"
      done
    fi
  done
  for i in "${!pids[@]}"; do wait "${pids[$i]}" || true; done

  local overall=0 rc summary=""
  for t in $targets; do
    rc=$(cat "$WORK/$t.rc" 2>/dev/null || echo 3)
    echo "===== ${t}（完整日志：${logdir}/${id}-${t}.log）====="
    tail -n 40 "$logdir/$id-$t.log"
    if [ "$rc" -eq 0 ]; then
      summary="$summary $t=PASS"
    else
      summary="$summary $t=FAIL($rc)"
      # 测试没跑成记 3：打包、传输或连接失败（3），执行器排队超时或磁盘不足（4），SSH 断线（255）。
      # 测试命令自己返回 3 或 4 时也会记成 3，以日志里的真实输出为准。测试失败（1）优先于 3。
      case "$rc" in
        3 | 4 | 255)
          if [ "$overall" -eq 0 ]; then overall=3; fi
          ;;
        *) overall=1 ;;
      esac
    fi
  done
  echo "fleet-pr-test 结论：${summary# } 提交=${sha:0:9}"
  return "$overall"
}

cmd_selfcheck() {
  local t rc=0 targets
  targets=$(targets_of "${1:-}")
  for t in $targets; do
    echo "===== $t 体检 ====="
    case "$t" in
      win) win_bash "bash \"$WIN_RUNNER\" --selfcheck" || rc=1 ;;
    esac
  done
  return "$rc"
}

cmd_install() {
  local t targets
  targets=$(targets_of "${1:-}")
  for t in $targets; do
    case "$t" in
      win)
        local home
        home=$(win_bash 'mkdir -p "$HOME/.claude/scripts/fleet/runners" && cygpath -m "$HOME"' | tr -d '\r' | tail -n 1)
        [ -n "$home" ] || die 3 "连不上 $WIN_BASH_HOST"
        scp -q "${SSH_OPTS[@]}" "${WIN_SCP_OPTS[@]}" "$HERE/runners/win-pr-test.sh" "$WIN_BASH_HOST:$home/.claude/scripts/fleet/runners/win-pr-test.sh" || die 3 "上传 Windows 执行器失败"
        echo "fleet-pr-test: Windows 执行器已装到 $home/.claude/scripts/fleet/runners/win-pr-test.sh"
        ;;
    esac
  done
}

sub="${1:-}"
[ $# -gt 0 ] && shift
case "$sub" in
  run) cmd_run "$@" ;;
  selfcheck) cmd_selfcheck "$@" ;;
  install) cmd_install "$@" ;;
  -h | --help | help) show_help ;;
  "") usage ;;
  *) die 2 "未知子命令：${sub}（可用：run / selfcheck / install）" ;;
esac
FINISHED=1
