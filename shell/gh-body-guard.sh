# shell/gh-body-guard.sh
# Cross-shell (zsh + bash 3.2+ / Git Bash) guard for `gh issue|pr create|edit` bodies.
#
# 拦住会把 issue / PR 正文写空或写坏的调用。和 claude/scripts/hooks/gh-body-guard.js 拦的是同一类事，
# 但装在终端里，经 Cindy 开的会话（不跑 hooks）也生效：
#   - --body / -b 是空串或只有空白（"$(...)" 生成失败时就是这样，2026-11-01 mivo#1326 事故）
#   - --body-file / -F 是 -（从标准输入读）、文件不存在、不是普通文件（管道、进程替换）、空文件
#   - edit 时正文文件里没有二级标题（## ），edit 会整段覆盖原正文
# 终端函数拿到的是展开后的参数，看不到 "$(...)" 这种写法本身；本机会话里仍由 hook 在展开前拦。
# 放行：命令前加 GH_BODY_GUARD_OVERRIDE=1。
# 正文检查通过后，再过下方的 gh 流程检查（开 PR、转正式、合并、点批准，见 _gh_flow_guard_check）。
#
# 注意：本守卫只防手滑，不防故意绕过（`command gh`、gh 的绝对路径仍可直接调用）。

unalias gh 2>/dev/null || true

_gh_body_guard_body() {
  case "$1" in
    *[![:space:]]*) return 0 ;;
  esac
  _GH_BODY_GUARD_WHY='--body 是空串或只有空白，会把正文写成空（"$(...)" 生成失败时就是这样）。'
  return 1
}

_gh_body_guard_file() {
  # $1 = create|edit, $2 = --body-file value
  if [ "$2" = "-" ]; then
    _GH_BODY_GUARD_WHY='--body-file - 从标准输入读正文，运行前看不到内容。'
    return 1
  fi
  if [ ! -e "$2" ]; then
    _GH_BODY_GUARD_WHY="--body-file $2 不存在。"
    return 1
  fi
  if [ ! -f "$2" ]; then
    _GH_BODY_GUARD_WHY="--body-file $2 不是普通文件（管道或进程替换），运行前看不到内容。"
    return 1
  fi
  if ! command grep -q -e '[^[:space:]]' -- "$2" 2>/dev/null; then
    _GH_BODY_GUARD_WHY="--body-file $2 是空文件。"
    return 1
  fi
  if [ "$1" = "edit" ] && ! command grep -q -e '^##[[:space:]]' -- "$2" 2>/dev/null; then
    _GH_BODY_GUARD_WHY="--body-file $2 里没有二级标题（## ），不像完整正文，edit 会整段覆盖原正文。"
    return 1
  fi
  return 0
}

# Returns 0 when the gh call may run; 1 with _GH_BODY_GUARD_WHY set when it must be refused.
_gh_body_guard_check() {
  _GH_BODY_GUARD_WHY=""
  [ "${GH_BODY_GUARD_OVERRIDE:-}" = "1" ] && return 0
  # bash 3.2 with `set -u` treats an empty "$@" as unbound.
  [ "$#" -gt 0 ] || return 0
  local group=""
  local verb=""
  local skip=""
  local expect=""
  local arg=""
  # Find the command words the way gh (cobra) does: flags may come first, e.g. `gh -R o/r issue edit` or
  # `gh issue -R o/r edit`. A flag without "=" or an attached value takes the next word as its value.
  for arg in "$@"; do
    if [ -n "$skip" ]; then
      skip=""
      continue
    fi
    case "$arg" in
      --) break ;;
      --*=*) continue ;;
      --*|-?) skip=1; continue ;;
      -*) continue ;;
    esac
    if [ -z "$group" ]; then
      group="$arg"
    else
      verb="$arg"
      break
    fi
  done
  case "$group" in
    issue|pr) ;;
    *) return 0 ;;
  esac
  case "$verb" in
    create|edit) ;;
    *) return 0 ;;
  esac
  # gh (pflag) drops the "=" in "-b=<value>" / "-F=<value>", so those forms are matched before the attached form.
  for arg in "$@"; do
    case "$expect" in
      body)
        expect=""
        _gh_body_guard_body "$arg" || return 1
        continue
        ;;
      file)
        expect=""
        _gh_body_guard_file "$verb" "$arg" || return 1
        continue
        ;;
    esac
    case "$arg" in
      --) break ;;
      --body|-b) expect="body" ;;
      --body=*) _gh_body_guard_body "${arg#--body=}" || return 1 ;;
      -b=*) _gh_body_guard_body "${arg#-b=}" || return 1 ;;
      -b?*) _gh_body_guard_body "${arg#-b}" || return 1 ;;
      --body-file|-F) expect="file" ;;
      --body-file=*) _gh_body_guard_file "$verb" "${arg#--body-file=}" || return 1 ;;
      -F=*) _gh_body_guard_file "$verb" "${arg#-F=}" || return 1 ;;
      -F?*) _gh_body_guard_file "$verb" "${arg#-F}" || return 1 ;;
    esac
  done
  # A flag left without a value is gh's own usage error; let gh report it.
  return 0
}

# ---------------------------------------------------------------------------------------------------------------
# gh 流程检查（PraiseZhu/ai-workspace#176，2026-12-12）：开 PR、转正式、合并、点批准这 4 个动作，
# 在 owner 为 PraiseZhu、xindong 的仓里先过门禁再放行：
#   - gh pr create：必须 --body-file；正文要有「任务 issue：owner/repo#号」行；依次跑 check-pr-issue.sh、
#     check-pr-body.sh --stage open；Mivo 两个仓必须 --draft；--base 只能是 main 或 integration/issue-<号>。
#   - gh pr ready：跑 check-pr-body.sh --stage ready <owner/repo#PR号> <issue>（--undo 不查）。
#   - gh pr merge：全部检查跑完且是 SUCCESS/NEUTRAL/SKIPPED，mergeStateStatus 是 CLEAN/HAS_HOOKS；
#     --admin 要 GH_MERGE_ADMIN_OK=1（带授权的 admin 合并不再看 mergeStateStatus，检查仍要全绿）。
#   - gh pr review --approve：只能批准当前登录账号自己开的 PR。
# 目标仓取 -R/--repo、PR 链接、GH_REPO，否则取 git remote origin；判断不了就放行并在 stderr 说明。
# 门禁脚本固定在 $HOME/AI-Agent/Claude/capabilities/source/scripts/；缺了就拒。
# 放行：命令前加 GH_BODY_GUARD_OVERRIDE=1（会在 stderr 留一行记录）。

# $1 = 仓库写法（owner/repo、HOST/owner/repo、git 远程地址、PR 链接）；打印 owner/repo，认不出就不打印。
_gh_flow_repo_of() {
  local s="$1"
  local name=""
  local rest=""
  local owner=""
  case "$s" in
    */pull/*) s="${s%%/pull/*}" ;;
  esac
  s="${s%/}"
  s="${s%.git}"
  case "$s" in
    */*|*:*) ;;
    *) return 0 ;;
  esac
  name="${s##*/}"
  rest="${s%/*}"
  [ "$rest" = "$s" ] && rest="${s%:*}"
  owner="${rest##*[/:]}"
  [ -n "$owner" ] && [ -n "$name" ] && [ "$owner" != "$s" ] && printf '%s/%s\n' "$owner" "$name"
  return 0
}

_gh_flow_lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

# 当前动作要带值的 flag（不在表里的 flag 都当作开关，不吃下一个词）。
_gh_flow_value_flag() {
  # $1 = verb, $2 = flag
  case "$2" in
    -R|--repo) return 0 ;;
  esac
  case "$1" in
    create)
      case "$2" in
        -B|--base|-H|--head|-b|--body|-F|--body-file|-t|--title|-T|--template|-l|--label|-a|--assignee|-r|--reviewer|-m|--milestone|-p|--project|--recover) return 0 ;;
      esac
      ;;
    merge)
      case "$2" in
        -A|--author-email|-b|--body|-F|--body-file|--match-head-commit|-t|--subject) return 0 ;;
      esac
      ;;
    review)
      case "$2" in
        -b|--body|-F|--body-file) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# 门禁输出一律走 stderr，免得混进 `url=$(gh pr create …)` 这类调用的 stdout。
_gh_flow_gate() {
  bash "$@" 1>&2
}

_gh_flow_issue_line() {
  command sed -n 's/^任务 issue：[[:space:]]*\([^#[:space:]]*\/[^#[:space:]]*#[0-9][0-9]*\).*/\1/p' "$@" 2>/dev/null | command head -n 1
}

# Returns 0 when the gh call may run; 1 with _GH_BODY_GUARD_WHY set when it must be refused.
_gh_flow_guard_check() {
  _GH_BODY_GUARD_WHY=""
  [ "$#" -gt 0 ] || return 0
  local group=""
  local verb=""
  local skip=""
  local arg=""
  for arg in "$@"; do
    if [ -n "$skip" ]; then
      skip=""
      continue
    fi
    case "$arg" in
      --) break ;;
      --*=*) continue ;;
      --*|-?) skip=1; continue ;;
      -*) continue ;;
    esac
    if [ -z "$group" ]; then
      group="$arg"
    else
      verb="$arg"
      break
    fi
  done
  [ "$group" = "pr" ] || return 0
  case "$verb" in
    create|ready|merge|review) ;;
    *) return 0 ;;
  esac

  # Second pass with the flags this verb really has, so boolean flags (-d, --admin, -a) do not swallow a word.
  local words=0
  local expect=""
  local sel=""
  local repo_flag=""
  local body_file=""
  local base=""
  local draft=""
  local admin=""
  local approve=""
  local undo=""
  local after_dashes=""
  for arg in "$@"; do
    if [ -n "$expect" ]; then
      case "$expect" in
        repo) repo_flag="$arg" ;;
        file) body_file="$arg" ;;
        base) base="$arg" ;;
      esac
      expect=""
      continue
    fi
    if [ -z "$after_dashes" ]; then
      case "$arg" in
        --) after_dashes=1; continue ;;
        -R|--repo) expect="repo"; continue ;;
        --repo=*) repo_flag="${arg#--repo=}"; continue ;;
        -R=*) repo_flag="${arg#-R=}"; continue ;;
        -R?*) repo_flag="${arg#-R}"; continue ;;
        --body-file|-F)
          if [ "$verb" = "create" ]; then expect="file"; else expect="skip"; fi
          continue ;;
        --body-file=*) [ "$verb" = "create" ] && body_file="${arg#--body-file=}"; continue ;;
        -F=*) [ "$verb" = "create" ] && body_file="${arg#-F=}"; continue ;;
        -F?*) [ "$verb" = "create" ] && body_file="${arg#-F}"; continue ;;
        --base|-B)
          if [ "$verb" = "create" ]; then expect="base"; continue; fi ;;
        --base=*) [ "$verb" = "create" ] && base="${arg#--base=}"; continue ;;
        -B=*) [ "$verb" = "create" ] && base="${arg#-B=}"; continue ;;
        -B?*) [ "$verb" = "create" ] && base="${arg#-B}"; continue ;;
        --draft|--draft=true) draft=1; continue ;;
        --admin|--admin=true) admin=1; continue ;;
        --approve|--approve=true) approve=1; continue ;;
        --undo|--undo=true) undo=1; continue ;;
        -d)
          [ "$verb" = "create" ] && draft=1
          continue ;;
        -a)
          if [ "$verb" = "review" ]; then approve=1; continue; fi ;;
        --*=*) continue ;;
      esac
      case "$arg" in
        -*)
          _gh_flow_value_flag "$verb" "$arg" && expect="skip"
          continue
          ;;
      esac
    fi
    words=$((words + 1))
    [ "$words" -eq 3 ] && sel="$arg"
  done

  [ "$verb" = "review" ] && [ -z "$approve" ] && return 0
  [ "$verb" = "ready" ] && [ -n "$undo" ] && return 0

  if [ "${GH_BODY_GUARD_OVERRIDE:-}" = "1" ]; then
    printf '%s\n' "[GhFlowGuard] 已跳过 gh 检查（GH_BODY_GUARD_OVERRIDE）：gh pr $verb" >&2
    return 0
  fi

  local repo=""
  if [ -n "$repo_flag" ]; then
    repo="$(_gh_flow_repo_of "$repo_flag")"
  elif case "$sel" in */pull/*) true ;; *) false ;; esac; then
    repo="$(_gh_flow_repo_of "$sel")"
  elif [ -n "${GH_REPO:-}" ]; then
    repo="$(_gh_flow_repo_of "$GH_REPO")"
  else
    repo="$(_gh_flow_repo_of "$(command git config --get remote.origin.url 2>/dev/null)")"
  fi
  if [ -z "$repo" ]; then
    printf '%s\n' "[GhFlowGuard] gh 流程检查跳过：无法判断目标仓" >&2
    return 0
  fi
  case "$(_gh_flow_lower "${repo%%/*}")" in
    praisezhu|xindong) ;;
    *) return 0 ;;
  esac

  local gates="$HOME/AI-Agent/Claude/capabilities/source/scripts"
  local view_args=""
  local json=""
  local ref=""
  local num=""
  local bad=""
  local state=""
  local author=""
  local me=""
  local issue_no=""
  [ -n "$repo_flag" ] && view_args="-R $repo"
  if [ "$verb" != "create" ] && ! command -v jq >/dev/null 2>&1; then
    _GH_BODY_GUARD_WHY="本机没有 jq，读不了 PR 状态，没法做 gh pr $verb 检查。"
    return 1
  fi
  case "$verb" in
    create)
      if [ -z "$body_file" ]; then
        _GH_BODY_GUARD_WHY="gh pr create 必须用 --body-file <正文文件>（$repo 开 PR 要先过正文检查）。"
        return 1
      fi
      if [ ! -f "$gates/check-pr-issue.sh" ] || [ ! -f "$gates/check-pr-body.sh" ]; then
        _GH_BODY_GUARD_WHY="门禁脚本缺失，先同步规则仓（找不到 $gates/check-pr-issue.sh 或 check-pr-body.sh）。"
        return 1
      fi
      ref="$(_gh_flow_issue_line "$body_file")"
      if [ -z "$ref" ]; then
        _GH_BODY_GUARD_WHY="正文 $body_file 缺「任务 issue：owner/repo#号」一行。"
        return 1
      fi
      if ! _gh_flow_gate "$gates/check-pr-issue.sh" "$ref"; then
        _GH_BODY_GUARD_WHY="关联 issue $ref 没过 check-pr-issue.sh（原因见上）。"
        return 1
      fi
      if ! _gh_flow_gate "$gates/check-pr-body.sh" --stage open "$body_file" "$ref"; then
        _GH_BODY_GUARD_WHY="正文 $body_file 没过 check-pr-body.sh --stage open（原因见上）。"
        return 1
      fi
      case "$(_gh_flow_lower "$repo")" in
        xindong/cindy-mivo-plugin|xindong/mivo-canvas-plugin)
          if [ -z "$draft" ]; then
            _GH_BODY_GUARD_WHY="$repo 的 PR 必须先开 Draft：加 --draft。"
            return 1
          fi
          ;;
      esac
      if [ -n "$base" ] && [ "$base" != "main" ]; then
        case "$base" in
          integration/issue-*) issue_no="${base#integration/issue-}" ;;
        esac
        case "$issue_no" in
          ''|*[!0-9]*)
            _GH_BODY_GUARD_WHY="--base $base 不合规：只能是 main 或 integration/issue-<号>。"
            return 1
            ;;
        esac
      fi
      ;;
    ready)
      if [ ! -f "$gates/check-pr-body.sh" ]; then
        _GH_BODY_GUARD_WHY="门禁脚本缺失，先同步规则仓（找不到 $gates/check-pr-body.sh）。"
        return 1
      fi
      json="$(command gh pr view ${sel:+"$sel"} $view_args --json body,number 2>/dev/null)" || json=""
      if [ -z "$json" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR ${sel:-（当前分支）} 的正文，没法做转正式检查。"
        return 1
      fi
      ref="$(printf '%s\n' "$json" | command jq -r '.body // ""' 2>/dev/null | _gh_flow_issue_line)"
      num="$(printf '%s\n' "$json" | command jq -r '.number // ""' 2>/dev/null)"
      if [ -z "$ref" ] || [ -z "$num" ]; then
        _GH_BODY_GUARD_WHY="PR 正文缺「任务 issue：owner/repo#号」一行，没法做转正式检查。"
        return 1
      fi
      if ! _gh_flow_gate "$gates/check-pr-body.sh" --stage ready "$repo#$num" "$ref"; then
        _GH_BODY_GUARD_WHY="PR $repo#$num 没过 check-pr-body.sh --stage ready（原因见上）。"
        return 1
      fi
      ;;
    merge)
      if [ -n "$admin" ] && [ "${GH_MERGE_ADMIN_OK:-}" != "1" ]; then
        _GH_BODY_GUARD_WHY="gh pr merge --admin 要用户当次授权：确认后在命令前加 GH_MERGE_ADMIN_OK=1。"
        return 1
      fi
      json="$(command gh pr view ${sel:+"$sel"} $view_args --json mergeStateStatus,statusCheckRollup 2>/dev/null)" || json=""
      if [ -z "$json" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR ${sel:-（当前分支）} 的检查状态，没法判断能不能合并。"
        return 1
      fi
      bad="$(printf '%s\n' "$json" | command jq -r '[.statusCheckRollup[]? | select(
          if (has("status") | not) and has("state") then .state != "SUCCESS"
          else (.status != "COMPLETED") or ((.conclusion // "") as $c | ["SUCCESS", "NEUTRAL", "SKIPPED"] | index($c)) == null
          end) | "\(.name // .context // "?")（\(.conclusion // .state // .status // "?")）"] | join("、")' 2>/dev/null)" || bad="（读不懂检查状态）"
      if [ -n "$bad" ]; then
        _GH_BODY_GUARD_WHY="还有检查没跑完或没通过：${bad}。"
        return 1
      fi
      if [ -z "$admin" ]; then
        state="$(printf '%s\n' "$json" | command jq -r '.mergeStateStatus // ""' 2>/dev/null)"
        case "$state" in
          CLEAN|HAS_HOOKS) ;;
          *)
            _GH_BODY_GUARD_WHY="mergeStateStatus 是「${state:-空}」，只有 CLEAN 或 HAS_HOOKS 能合并。"
            return 1
            ;;
        esac
      fi
      ;;
    review)
      author="$(command gh pr view ${sel:+"$sel"} $view_args --json author 2>/dev/null | command jq -r '.author.login // ""' 2>/dev/null)"
      me="$(command gh api user 2>/dev/null | command jq -r '.login // ""' 2>/dev/null)"
      if [ -z "$author" ] || [ -z "$me" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR 作者或当前登录账号，没法判断能不能批准。"
        return 1
      fi
      if [ "$(_gh_flow_lower "$author")" != "$(_gh_flow_lower "$me")" ]; then
        _GH_BODY_GUARD_WHY="PR 作者是 ${author}，当前登录是 ${me}：不批准别人的 PR。"
        return 1
      fi
      ;;
  esac
  return 0
}

gh() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi
  if [ "$#" -eq 0 ]; then
    command gh
    return $?
  fi
  local _GH_BODY_GUARD_WHY=""
  if ! _gh_body_guard_check "$@"; then
    printf '%s\n' \
      "[GhBodyGuard] ${_GH_BODY_GUARD_WHY}" \
      '做法：先单独一步把正文写进文件，确认非空、有二级标题，再用 gh … --body-file <文件>。' \
      '确实要这样写时，在命令前加 GH_BODY_GUARD_OVERRIDE=1。' >&2
    return 1
  fi
  if ! _gh_flow_guard_check "$@"; then
    printf '%s\n' \
      "[GhFlowGuard] ${_GH_BODY_GUARD_WHY}" \
      '确实要跳过时，在命令前加 GH_BODY_GUARD_OVERRIDE=1（会留记录）。' >&2
    return 1
  fi
  command gh "$@"
}
