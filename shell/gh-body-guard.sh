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
    new) verb="create" ;; # `gh issue new` / `gh pr new` are gh's own aliases of create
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
# 目标仓：PR 选择器是 http(s) 链接时以链接为准（gh 自己也是，-R 被忽略）；否则依次取 -R/--repo、GH_REPO、
# git remote origin；判断不了就放行并在 stderr 说明。`gh pr new` 是 gh pr create 的别名，按 create 查。
# 门禁脚本固定在 $HOME/AI-Agent/Claude/capabilities/source/scripts/；缺了就拒。
# 放行：命令前加 GH_BODY_GUARD_OVERRIDE=1（会在 stderr 留一行记录）。

# $1 = 仓库写法（owner/repo、HOST/owner/repo、git 远程地址、PR 链接）；打印 owner/repo，认不出就不打印。
_gh_flow_repo_of() {
  local s="$1"
  local name=""
  local rest=""
  local owner=""
  case "$s" in
    http://*/pull/*|https://*/pull/*) s="${s%%/pull/*}" ;;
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
# 短 flag 按字母判断（gh 用 pflag，-dt、-sb 这类合并写法和 -R=x、-Rx 都合法）。
_gh_flow_short_takes_value() {
  # $1 = verb, $2 = one flag letter
  case "$2" in
    R) return 0 ;;
  esac
  case "$1" in
    create)
      case "$2" in
        B|H|b|F|t|T|l|a|r|m|p) return 0 ;;
      esac
      ;;
    merge)
      case "$2" in
        A|b|F|t) return 0 ;;
      esac
      ;;
    review)
      case "$2" in
        b|F) return 0 ;;
      esac
      ;;
  esac
  return 1
}

_gh_flow_long_takes_value() {
  # $1 = verb, $2 = --flag (without "=value")
  case "$2" in
    --repo) return 0 ;;
  esac
  case "$1" in
    create)
      case "$2" in
        --base|--head|--body|--body-file|--title|--template|--label|--assignee|--reviewer|--milestone|--project|--recover) return 0 ;;
      esac
      ;;
    merge)
      case "$2" in
        --author-email|--body|--body-file|--match-head-commit|--subject) return 0 ;;
      esac
      ;;
    review)
      case "$2" in
        --body|--body-file) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# 检查要看的 flag 叫什么；其余 flag 打印空串（只跳过，不记）。
_gh_flow_flag_name() {
  # $1 = verb, $2 = --flag or one short letter
  case "$2" in
    --repo|R) printf 'repo' ;;
    --help|h) printf 'help' ;;
    --body-file|F) [ "$1" = "create" ] && printf 'file' ;;
    --base|B) [ "$1" = "create" ] && printf 'base' ;;
    --draft|d) [ "$1" = "create" ] && printf 'draft' ;;
    --approve|a) [ "$1" = "review" ] && printf 'approve' ;;
    --admin) [ "$1" = "merge" ] && printf 'admin' ;;
    --disable-auto) [ "$1" = "merge" ] && printf 'disable_auto' ;;
    --undo) [ "$1" = "ready" ] && printf 'undo' ;;
  esac
  return 0
}

_gh_flow_true() {
  case "$1" in
    1|t|T|true|TRUE|True) return 0 ;;
  esac
  return 1
}

# 把 flag 值记到 _gh_flow_guard_check 的局部变量里（bash、zsh 的 local 都是动态作用域）。
_gh_flow_assign() {
  # $1 = flag name from _gh_flow_flag_name, $2 = value
  local on=""
  _gh_flow_true "$2" && on=1
  case "$1" in
    repo) repo_flag="$2" ;;
    file) body_file="$2" ;;
    base) base="$2" ;;
    help) help="$on" ;;
    draft) draft="$on" ;;
    approve) approve="$on" ;;
    admin) admin="$on" ;;
    disable_auto) disable_auto="$on" ;;
    undo) undo="$on" ;;
  esac
  return 0
}

# 门禁输出一律走 stderr，免得混进 `url=$(gh pr create …)` 这类调用的 stdout。
_gh_flow_gate() {
  bash "$@" 1>&2
}

# `gh pr view` for the PR the user named. Reads sel / sel_url / repo_flag / repo from _gh_flow_guard_check (bash and
# zsh locals are dynamically scoped). Every argument is passed on its own and quoted, so the caller's IFS or globbing
# cannot split or expand it; -R is left out for a PR link because gh takes the repository from the link.
_gh_flow_pr_view() {
  # $1 = --json fields
  if [ -n "$sel_url" ]; then
    command gh pr view "$sel" --json "$1"
  elif [ -n "$repo_flag" ] && [ -n "$sel" ]; then
    command gh pr view "$sel" -R "$repo" --json "$1"
  elif [ -n "$repo_flag" ]; then
    command gh pr view -R "$repo" --json "$1"
  elif [ -n "$sel" ]; then
    command gh pr view "$sel" --json "$1"
  else
    command gh pr view --json "$1"
  fi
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
    new) verb="create" ;; # gh's own alias of `gh pr create`
    *) return 0 ;;
  esac

  # Second pass with the flags this verb really has, parsed the way pflag does: boolean flags (-d, --admin, -a)
  # do not swallow a word, short flags may be bundled (-dt <title>, -sb <msg>, -ab <msg>), and booleans may be
  # written --draft=1 / -a=true.
  local words=0
  local expect=""
  local sel=""
  local repo_flag=""
  local body_file=""
  local base=""
  local help=""
  local draft=""
  local admin=""
  local approve=""
  local disable_auto=""
  local undo=""
  local after_dashes=""
  local name=""
  local rest=""
  local c=""
  for arg in "$@"; do
    if [ -n "$expect" ]; then
      _gh_flow_assign "$expect" "$arg"
      expect=""
      continue
    fi
    if [ -z "$after_dashes" ]; then
      case "$arg" in
        --)
          after_dashes=1
          continue
          ;;
        --*=*)
          _gh_flow_assign "$(_gh_flow_flag_name "$verb" "${arg%%=*}")" "${arg#*=}"
          continue
          ;;
        --?*)
          name="$(_gh_flow_flag_name "$verb" "$arg")"
          if _gh_flow_long_takes_value "$verb" "$arg"; then
            expect="${name:-skip}"
          else
            _gh_flow_assign "$name" true
          fi
          continue
          ;;
        -?*)
          rest="${arg#-}"
          while [ -n "$rest" ]; do
            c="${rest%"${rest#?}"}"
            rest="${rest#?}"
            name="$(_gh_flow_flag_name "$verb" "$c")"
            if _gh_flow_short_takes_value "$verb" "$c"; then
              if [ -n "$rest" ]; then
                _gh_flow_assign "$name" "${rest#=}"
              else
                expect="${name:-skip}"
              fi
              break
            fi
            case "$rest" in
              =*)
                _gh_flow_assign "$name" "${rest#=}"
                break
                ;;
            esac
            _gh_flow_assign "$name" true
          done
          continue
          ;;
      esac
    fi
    words=$((words + 1))
    [ "$words" -eq 3 ] && sel="$arg"
  done

  # gh 只打印帮助、取消自动合并、撤回 Draft、不批准的审查，都不是要拦的动作。
  [ -n "$help" ] && return 0
  [ "$verb" = "review" ] && [ -z "$approve" ] && return 0
  [ "$verb" = "ready" ] && [ -n "$undo" ] && return 0
  [ "$verb" = "merge" ] && [ -n "$disable_auto" ] && return 0

  if [ "${GH_BODY_GUARD_OVERRIDE:-}" = "1" ]; then
    printf '%s\n' "[GhFlowGuard] 已跳过 gh 检查（GH_BODY_GUARD_OVERRIDE）：gh pr $verb" >&2
    return 0
  fi

  # gh takes the repository from an http(s) PR link and ignores -R then; only a real link counts, not a branch
  # name that happens to contain /pull/.
  local repo=""
  local sel_url=""
  if [ "$verb" != "create" ]; then
    case "$sel" in
      http://*/pull/*|https://*/pull/*) sel_url=1 ;;
    esac
  fi
  if [ -n "$sel_url" ]; then
    repo="$(_gh_flow_repo_of "$sel")"
  elif [ -n "$repo_flag" ]; then
    repo="$(_gh_flow_repo_of "$repo_flag")"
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
  local json=""
  local ref=""
  local num=""
  local bad=""
  local state=""
  local author=""
  local me=""
  local issue_no=""
  # create 的门禁脚本（check-pr-issue.sh）也要 jq，四个动作统一先查。
  if ! command -v jq >/dev/null 2>&1; then
    _GH_BODY_GUARD_WHY="本机没有 jq，读不了 issue 和 PR 状态，没法做 gh pr $verb 检查。"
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
      json="$(_gh_flow_pr_view body,number 2>/dev/null)" || json=""
      if [ -z "$json" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR ${sel:-（当前分支）} 的正文，没法做转正式检查。"
        return 1
      fi
      if ! num="$(printf '%s\n' "$json" | command jq -er '.number' 2>/dev/null)" \
        || ! ref="$(printf '%s\n' "$json" | command jq -r '.body // ""' 2>/dev/null)"; then
        _GH_BODY_GUARD_WHY="读不懂 gh pr view 的输出（jq 解析失败），没法做转正式检查。"
        return 1
      fi
      ref="$(printf '%s\n' "$ref" | _gh_flow_issue_line)"
      if [ -z "$ref" ]; then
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
      json="$(_gh_flow_pr_view mergeStateStatus,statusCheckRollup 2>/dev/null)" || json=""
      if [ -z "$json" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR ${sel:-（当前分支）} 的检查状态，没法判断能不能合并。"
        return 1
      fi
      bad="$(printf '%s\n' "$json" | command jq -r '[.statusCheckRollup[]? | select(
          if (has("status") | not) and has("state") then .state != "SUCCESS"
          else (.status != "COMPLETED") or ((.conclusion // "") as $c | ["SUCCESS", "NEUTRAL", "SKIPPED"] | index($c)) == null
          end) | "\(.name // .context // "?")（\([.conclusion, .state, .status] | map(select(. != null and . != "")) | first // "?")）"] | join("、")' 2>/dev/null)" || bad="（读不懂检查状态）"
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
      author="$(_gh_flow_pr_view author 2>/dev/null | command jq -r '.author.login // ""' 2>/dev/null)"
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
