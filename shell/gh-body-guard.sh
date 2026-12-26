# shellcheck shell=bash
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
# 放行前在 PraiseZhu、xindong 仓里按 gh-route.mjs 分类给这一次调用带上对应 App 令牌（见 _gh_route_exec）；
# 身份动作与分流失败时照旧走个人，调用方已设 GH_TOKEN 时不改。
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
#     check-pr-body.sh --stage open；Mivo 两个仓必须 --draft；--base 支持 main、integration/issue-<号> 和任务首行指定的发布分支。
#   - gh pr ready：跑 check-pr-body.sh --stage ready <owner/repo#PR号> <issue>（--undo 不查）。
#   - gh pr merge：全部检查跑完且是 SUCCESS/NEUTRAL/SKIPPED，mergeStateStatus 是 CLEAN/HAS_HOOKS；
#     --admin 在没有独立原件读取能力的 Shell 内待核，环境变量不能授权。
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
# Routes through _gh_route_exec so read-only queries use App tokens while mergeStateStatus stays personal.
_gh_flow_pr_view() {
  # $1 = --json fields
  if [ -n "$sel_url" ]; then
    _gh_route_exec pr view "$sel" --json "$1"
  elif [ -n "$repo_flag" ] && [ -n "$sel" ]; then
    _gh_route_exec pr view "$sel" -R "$repo" --json "$1"
  elif [ -n "$repo_flag" ]; then
    _gh_route_exec pr view -R "$repo" --json "$1"
  elif [ -n "$sel" ]; then
    _gh_route_exec pr view "$sel" --json "$1"
  else
    _gh_route_exec pr view --json "$1"
  fi
}

_gh_flow_issue_line() {
  command sed -n 's/^任务 issue：[[:space:]]*\([^#[:space:]]*\/[^#[:space:]]*#[0-9][0-9]*\).*/\1/p' "$@" 2>/dev/null | command head -n 1
}

# 只认关联 issue 的首行。先检查读取退出码，避免把失败时残留的输出当成授权。
_gh_flow_release_base() {
  local issue_ref="$1" target="$2" issue_json=""
  _GH_RELEASE_UNDECLARED=no
  _GH_FLOW_NEXT="gh issue view ${issue_ref##*#} -R ${issue_ref%#*} --json body"
  if ! command git check-ref-format "refs/heads/$target" >/dev/null 2>&1; then
    _GH_BODY_GUARD_WHY="--base $target 不是有效的发布分支名。"
    return 1
  fi
  if ! issue_json="$(_gh_route_exec issue view "${issue_ref##*#}" -R "${issue_ref%#*}" --json body 2>/dev/null)"; then
    _GH_BODY_GUARD_WHY="读不到关联 issue $issue_ref，无法核对 --base $target。"
    return 1
  fi
  if ! printf '%s\n' "$issue_json" | command jq -es --arg base "$target" '
    length == 1 and (.[0].body | split("\n")[0] |
      ([scan("PR[[:blank:]]*指向")] | length == 1) and
      ([capture("(?:^|[（(·，,：:>[:space:]])PR[[:blank:]]*指向[[:blank:]]*(?<target>[^　[:space:]），,；;。)]+)(?=$|[[:space:]），,；;。)])").target]
        | . == [$base] or . == [("`" + $base + "`")]))
  ' >/dev/null 2>&1; then
    if printf '%s\n' "$issue_json" | command jq -es 'length == 1 and (.[0].body | type == "string" and length > 0 and (split("\n")[0] | test("PR[[:blank:]]*指向") | not))' >/dev/null 2>&1; then
      _GH_RELEASE_UNDECLARED=yes
    fi
    _GH_BODY_GUARD_WHY="关联 issue $issue_ref 首行须明确且唯一写明「PR 指向 $target」，未声明、无法解析或与 --base 不符。"
    return 1
  fi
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
  [ "$verb" = "merge" ] && [ -n "$disable_auto" ] && [ -z "$admin" ] && return 0

  if [ "$verb" != "merge" ] && [ "${GH_BODY_GUARD_OVERRIDE:-}" = "1" ]; then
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
  if [ -z "$repo" ] && [ -n "$admin" ]; then
    _GH_BODY_GUARD_WHY="无法核实管理员合并目标和当次授权。"
    _GH_FLOW_NEXT='gh pr view'
    return 1
  fi
  if [ -z "$repo" ]; then
    printf '%s\n' "[GhFlowGuard] gh 流程检查跳过：无法判断目标仓" >&2
    return 0
  fi
  case "$(_gh_flow_lower "${repo%%/*}")" in
    praisezhu|xindong) ;;
    *) return 0 ;;
  esac

  # Diagnostic commands must not interpolate arbitrary shell syntax.
  local repo_arg="" pr_arg="" selector="$sel"
  case "$repo" in
    *[!a-zA-Z0-9_./-]*) ;;
    *) repo_arg=" --repo $repo" ;;
  esac
  if [ -n "$sel_url" ]; then
    selector="${sel#*/pull/}"
    selector="${selector%%[/?#]*}"
  fi
  case "$selector" in
    ''|-*|*[[:cntrl:]]*) ;;
    *[!a-zA-Z0-9_./:-]*) pr_arg=" '$(printf '%s' "$selector" | command sed "s/'/'\\\\''/g")'" ;;
    *) pr_arg=" $selector" ;;
  esac
  # gh pr view/checks require a selector when --repo is present.
  local pr_target="${pr_arg:+${pr_arg}${repo_arg}}"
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
    _GH_FLOW_NEXT='command -v jq'
    return 1
  fi
  case "$verb" in
    create)
      if [ -z "$body_file" ]; then
        _GH_BODY_GUARD_WHY="gh pr create 必须用 --body-file <正文文件>（$repo 开 PR 要先过正文检查）。"
        _GH_FLOW_NEXT='gh pr create --help'
        return 1
      fi
      if [ ! -f "$gates/check-pr-issue.sh" ] || [ ! -f "$gates/check-pr-body.sh" ]; then
        _GH_BODY_GUARD_WHY="门禁脚本缺失，先同步规则仓（找不到 $gates/check-pr-issue.sh 或 check-pr-body.sh）。"
        _GH_FLOW_NEXT='ls "$HOME/AI-Agent/Claude/capabilities/source/scripts"'
        return 1
      fi
      ref="$(_gh_flow_issue_line "$body_file")"
      if [ -z "$ref" ]; then
        _GH_BODY_GUARD_WHY="正文 $body_file 缺「任务 issue：owner/repo#号」一行。"
        _GH_FLOW_NEXT="gh issue list${repo_arg}"
        return 1
      fi
      if ! _gh_flow_gate "$gates/check-pr-issue.sh" "$ref" --build-owner "$repo"; then
        _GH_BODY_GUARD_WHY="关联 issue $ref 没过 check-pr-issue.sh（原因见上）。"
        _GH_FLOW_NEXT="gh issue list${repo_arg}"
        return 1
      fi
      if ! _gh_flow_gate "$gates/check-pr-body.sh" --stage open "$body_file" "$ref"; then
        _GH_BODY_GUARD_WHY="正文 $body_file 没过 check-pr-body.sh --stage open（原因见上）。"
        _GH_FLOW_NEXT='gh pr create --help'
        return 1
      fi
      case "$(_gh_flow_lower "$repo")" in
        xindong/cindy-mivo-plugin|xindong/mivo-canvas-plugin)
          if [ -z "$draft" ]; then
            _GH_BODY_GUARD_WHY="$repo 的 PR 必须先开 Draft：加 --draft。"
            _GH_FLOW_NEXT='gh pr create --help'
            return 1
          fi
          ;;
      esac
      case "$base" in
        ''|main) ;;
        release/?*)
          if ! _gh_flow_release_base "$ref" "$base"; then
            # 只处理首行缺声明的误拦，不能覆盖读取失败、已有分支冲突或前面的两道检查。
            local basis=""
            [ -n "${GH_RELEASE_EVIDENCE:-}" ] || return 1
            [ "$(_gh_flow_lower "$repo")" = "$(_gh_flow_lower "${ref%#*}")" ] || return 1
            command grep -Fxq "授权单放行 $base" "$body_file" || return 1
            [ "$_GH_RELEASE_UNDECLARED" = yes ] || return 1
            basis="$(command node "$HOME/.claude/skills/approve-exec/scripts/charter.mjs" release --root "$ref" --target "$base" --evidence "$GH_RELEASE_EVIDENCE")" || return 1
            case "$basis" in
              照单做*) printf '%s\n' "$basis" >&2; _GH_BODY_GUARD_WHY="" ;;
              *) return 1 ;;
            esac
          fi
          ;;
        *)
          case "$base" in
            integration/issue-*) issue_no="${base#integration/issue-}" ;;
          esac
          case "$issue_no" in
            ''|*[!0-9]*)
              _GH_BODY_GUARD_WHY="--base $base 不合规：只能是 main、integration/issue-<号> 或关联 issue 首行指定的 release/<线>。"
              _GH_FLOW_NEXT="gh repo view${repo_arg# --repo} --json defaultBranchRef"
              return 1
              ;;
          esac
          ;;
      esac
      ;;
    ready)
      if [ ! -f "$gates/check-pr-body.sh" ]; then
        _GH_BODY_GUARD_WHY="门禁脚本缺失，先同步规则仓（找不到 $gates/check-pr-body.sh）。"
        _GH_FLOW_NEXT='ls "$HOME/AI-Agent/Claude/capabilities/source/scripts"'
        return 1
      fi
      json="$(_gh_flow_pr_view body,number 2>/dev/null)" || json=""
      if [ -z "$json" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR ${sel:-（当前分支）} 的正文，没法做转正式检查。"
        _GH_FLOW_NEXT="gh pr list${repo_arg}"
        return 1
      fi
      if ! num="$(printf '%s\n' "$json" | command jq -er '.number' 2>/dev/null)" \
        || ! ref="$(printf '%s\n' "$json" | command jq -r '.body // ""' 2>/dev/null)"; then
        _GH_BODY_GUARD_WHY="读不懂 gh pr view 的输出（jq 解析失败），没法做转正式检查。"
        _GH_FLOW_NEXT="gh pr view${pr_target} --json number,body"
        return 1
      fi
      ref="$(printf '%s\n' "$ref" | _gh_flow_issue_line)"
      if [ -z "$ref" ]; then
        _GH_BODY_GUARD_WHY="PR 正文缺「任务 issue：owner/repo#号」一行，没法做转正式检查。"
        _GH_FLOW_NEXT="gh pr view${pr_target} --json body"
        return 1
      fi
      if ! _gh_flow_gate "$gates/check-pr-body.sh" --stage ready "$repo#$num" "$ref"; then
        _GH_BODY_GUARD_WHY="PR $repo#$num 没过 check-pr-body.sh --stage ready（原因见上）。"
        _GH_FLOW_NEXT="gh pr view${pr_target} --json body"
        return 1
      fi
      ;;
    merge)
      if [ -n "$admin" ]; then
        _GH_BODY_GUARD_WHY="gh pr merge --admin 缺少受信宿主回读的当次授权，暂停执行。"
        _GH_FLOW_NEXT='gh pr merge --help'
        return 1
      fi
      json="$(_gh_flow_pr_view mergeStateStatus,statusCheckRollup 2>/dev/null)" || json=""
      if [ -z "$json" ]; then
        _GH_BODY_GUARD_WHY="读不到 PR ${sel:-（当前分支）} 的检查状态，没法判断能不能合并。"
        _GH_FLOW_NEXT="gh pr list${repo_arg}"
        return 1
      fi
      bad="$(printf '%s\n' "$json" | command jq -r '[.statusCheckRollup[]? | select(
          if (has("status") | not) and has("state") then .state != "SUCCESS"
          else (.status != "COMPLETED") or ((.conclusion // "") as $c | ["SUCCESS", "NEUTRAL", "SKIPPED"] | index($c)) == null
          end) | "\(.name // .context // "?")（\([.conclusion, .state, .status] | map(select(. != null and . != "")) | first // "?")）"] | join("、")' 2>/dev/null)" || bad="（读不懂检查状态）"
      if [ -n "$bad" ]; then
        _GH_BODY_GUARD_WHY="还有检查没跑完或没通过：${bad}。"
        _GH_FLOW_NEXT="gh pr checks${pr_target}"
        return 1
      fi
      if [ -z "$admin" ]; then
        state="$(printf '%s\n' "$json" | command jq -r '.mergeStateStatus // ""' 2>/dev/null)"
        case "$state" in
          CLEAN|HAS_HOOKS) ;;
          *)
            _GH_BODY_GUARD_WHY="mergeStateStatus 是「${state:-空}」，只有 CLEAN 或 HAS_HOOKS 能合并。"
            _GH_FLOW_NEXT="gh pr view${pr_target} --json mergeStateStatus,reviewDecision"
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
        _GH_FLOW_NEXT='gh api user --jq .login'
        return 1
      fi
      if [ "$(_gh_flow_lower "$author")" != "$(_gh_flow_lower "$me")" ]; then
        _GH_BODY_GUARD_WHY="PR 作者是 ${author}，当前登录是 ${me}：不批准别人的 PR。"
        _GH_FLOW_NEXT="gh pr view${pr_target} --json author"
        return 1
      fi
      ;;
  esac
  return 0
}

# ---------------------------------------------------------------------------------------------------------------
# gh 身份分流（PraiseZhu/ai-workspace#210，2026-12-13）：
#   - 调用方已设 GH_TOKEN 时原样放行，不调 gh-route.mjs。
#   - 先解析目标仓与 owner（PR/issue URL > -R/--repo > api repos/... > GitHub URL > GH_REPO > git remote origin）；
#     owner 不是 PraiseZhu / xindong（或无法判断）时直接放行个人，不调 gh-route.mjs。
#   - 调 $HOME/.claude/skills/approve-exec/scripts/gh-route.mjs classify（总超时 5 秒）：
#     判为 personal 放行个人；判为某个 App 再调 gh-route.mjs token（写类加 --write，已知仓加 --repo），
#     只给这一次 command gh 带上 GH_TOKEN，绝不把令牌写进输出或日志。
#   - gh-route.mjs 不存在、报错或超时时原样放行个人，并在分流日志记 1 行 route_error。

_gh_route_repo_of() {
  local _s="$1"
  local _rest=""
  local _host=""
  local _owner=""
  local _name=""
  case "$_s" in
    http://*|https://*)
      _rest="${_s#*://}"
      case "$_rest" in
        */*/*)
          _host="${_rest%%/*}"
          case "$(_gh_flow_lower "$_host")" in
            github.com|api.github.com) ;;
            *) return 0 ;;
          esac
          _rest="${_rest#*/}"
          case "$_rest" in
            repos/*/*) _rest="${_rest#repos/}" ;;
          esac
          _owner="${_rest%%/*}"
          _rest="${_rest#*/}"
          _name="${_rest%%[/?#]*}"
          _name="${_name%.git}"
          [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
          ;;
      esac
      return 0
      ;;
    ssh://*)
      _rest="${_s#*://}"
      case "$_rest" in
        */*/*)
          _host="${_rest%%/*}"
          _host="${_host##*@}"
          _host="${_host%%:*}"
          case "$(_gh_flow_lower "$_host")" in
            github.com) ;;
            *) return 0 ;;
          esac
          _rest="${_rest#*/}"
          _owner="${_rest%%/*}"
          _rest="${_rest#*/}"
          _name="${_rest%%[/?#]*}"
          _name="${_name%.git}"
          [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
          ;;
      esac
      return 0
      ;;
    /repos/*/*)
      _rest="${_s#/repos/}"
      _owner="${_rest%%/*}"
      _rest="${_rest#*/}"
      _name="${_rest%%[/?#]*}"
      _name="${_name%.git}"
      [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
      return 0
      ;;
    repos/*/*)
      _rest="${_s#repos/}"
      _owner="${_rest%%/*}"
      _rest="${_rest#*/}"
      _name="${_rest%%[/?#]*}"
      _name="${_name%.git}"
      [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
      return 0
      ;;
    *:*/*)
      _host="${_s%%:*}"
      _host="${_host##*@}"
      case "$(_gh_flow_lower "$_host")" in
        github.com) ;;
        *) return 0 ;;
      esac
      _rest="${_s#*:}"
      _owner="${_rest%%/*}"
      _rest="${_rest#*/}"
      _name="${_rest%%[/?#]*}"
      _name="${_name%.git}"
      [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
      return 0
      ;;
    */*/*)
      _host="${_s%%/*}"
      case "$(_gh_flow_lower "$_host")" in
        github.com) ;;
        *) return 0 ;;
      esac
      _rest="${_s#*/}"
      _owner="${_rest%%/*}"
      _rest="${_rest#*/}"
      _name="${_rest%%[/?#]*}"
      _name="${_name%.git}"
      [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
      return 0
      ;;
    */*)
      _owner="${_s%%/*}"
      _rest="${_s#*/}"
      _name="${_rest%%[/?#]*}"
      _name="${_name%.git}"
      [ -n "$_owner" ] && [ -n "$_name" ] && printf '%s/%s\n' "$_owner" "$_name"
      return 0
      ;;
  esac
  return 0
}

_gh_route_resolve_repo() {
  local _expect=""
  local _after_dashes=""
  local _first_cmd=""
  local _repo_flag=""
  local _pr_url=""
  local _api_repo=""
  local _gh_url=""
  local _arg=""
  local _origin=""
  local _resolved=""
  for _arg in "$@"; do
    if [ -n "$_expect" ]; then
      if [ "$_expect" = "repo" ]; then
        _repo_flag="$_arg"
      fi
      _expect=""
      continue
    fi
    if [ -z "$_after_dashes" ]; then
      case "$_arg" in
        --)
          _after_dashes=1
          continue
          ;;
        --repo|-R)
          _expect="repo"
          continue
          ;;
        --repo=*)
          _repo_flag="${_arg#--repo=}"
          continue
          ;;
        -R=*)
          _repo_flag="${_arg#-R=}"
          continue
          ;;
        -R?*)
          _repo_flag="${_arg#-R}"
          continue
          ;;
        --body|-b|--title|-t|--body-file|-F|--jq|-q|--template|--field|--raw-field|--header|-H|--subject|--search|-S|--input|--json|--author-email|--match-head-commit|--base|-B|--head|--hostname|--method|-X|--cache|--preview)
          _expect="skip"
          continue
          ;;
        -*)
          continue
          ;;
      esac
    fi
    if [ -z "$_first_cmd" ]; then
      _first_cmd="$_arg"
      continue
    fi
    case "$_arg" in
      http://*|https://*)
        case "$(_gh_flow_lower "$_arg")" in
          http://github.com/*/pull/*|https://github.com/*/pull/*|http://github.com/*/issues/*|https://github.com/*/issues/*)
            [ -z "$_pr_url" ] && _pr_url="$_arg"
            ;;
          http://api.github.com/repos/*/*|https://api.github.com/repos/*/*)
            [ "$_first_cmd" = "api" ] && [ -z "$_api_repo" ] && _api_repo="$_arg"
            ;;
          http://github.com/*/*|https://github.com/*/*)
            [ -z "$_gh_url" ] && _gh_url="$_arg"
            ;;
        esac
        ;;
      repos/*/*|/repos/*/*)
        [ "$_first_cmd" = "api" ] && [ -z "$_api_repo" ] && _api_repo="$_arg"
        ;;
    esac
  done
  if [ -n "$_pr_url" ]; then
    _resolved="$(_gh_route_repo_of "$_pr_url")"
  elif [ -n "$_repo_flag" ]; then
    _resolved="$(_gh_route_repo_of "$_repo_flag")"
  elif [ -n "$_api_repo" ]; then
    _resolved="$(_gh_route_repo_of "$_api_repo")"
  elif [ -n "$_gh_url" ]; then
    _resolved="$(_gh_route_repo_of "$_gh_url")"
  elif [ -n "${GH_REPO:-}" ]; then
    _resolved="$(_gh_route_repo_of "$GH_REPO")"
  else
    _origin="$(command git config --get remote.origin.url 2>/dev/null || true)"
    _resolved="$(_gh_route_repo_of "$_origin")"
  fi
  [ -n "$_resolved" ] && printf '%s\n' "$_resolved"
  return 0
}

_gh_route_json_escape() {
  printf '%s' "$1" | command tr '\r\n' '  ' | command sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

_gh_route_log_error_sh() {
  # $1 = detail, $2 = owner, $3 = repo
  local _dir="${GH_ROUTE_STATE_DIR:-}"
  local _day=""
  local _now=""
  local _host=""
  local _reason=""
  local _owner_e=""
  local _repo_e=""
  local _host_e=""
  local _file=""
  if [ -z "$_dir" ]; then
    [ -n "${HOME:-}" ] || return 0
    _dir="$HOME/.claude/state/gh-route"
  fi
  _day="$(command date -u +%Y-%m-%d 2>/dev/null)" || return 0
  _now="$(command date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" || return 0
  _host="${HOSTNAME:-${COMPUTERNAME:-}}"
  if [ -z "$_host" ]; then
    _host="$(command hostname 2>/dev/null)" || _host="unknown"
  fi
  _reason="$(_gh_route_json_escape "route_error:$1")"
  _owner_e="$(_gh_route_json_escape "$2")"
  _repo_e="$(_gh_route_json_escape "$3")"
  _host_e="$(_gh_route_json_escape "$_host")"
  _file="$_dir/route-${_day}.jsonl"
  (
    umask 077
    command mkdir -p "$_dir" 2>/dev/null || exit 0
    command chmod 700 "$_dir" 2>/dev/null || true
    printf '{"time":"%s","app":"personal","category":"route_error","reason":"%s","owner":"%s","repo":"%s","host":"%s"}\n' \
      "$_now" "$_reason" "$_owner_e" "$_repo_e" "$_host_e" >> "$_file" 2>/dev/null
    command chmod 600 "$_file" 2>/dev/null || true
  ) || true
}

# Runs gh-route.mjs classify (+ token when routed to an App) under a single wall-clock deadline (15s on win32, 5s on POSIX).
# Exit codes: 0 = App token on stdout (logged); 10 = personal (logged); 11 = route_error (logged); other = node failed.
_gh_route_resolve() {
  MSYS_NO_PATHCONV=1 command node -e '
const { spawnSync } = require("node:child_process");
const { appendFileSync, chmodSync, mkdirSync } = require("node:fs");
const { homedir, hostname } = require("node:os");
const { join } = require("node:path");

const owner = process.argv[1];
const repo = process.argv[2];
const ghArgs = process.argv.slice(3);
const normPath = (p) => {
  if (!p) return "";
  if (process.platform === "win32") {
    const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
    if (m) return `${m[1]}:/${m[2]}`;
  }
  return p;
};
const home = normPath(process.env.HOME) || homedir();
const script = join(home, ".claude", "skills", "approve-exec", "scripts", "gh-route.mjs");
const stateDir = normPath(process.env.GH_ROUTE_STATE_DIR) || join(home, ".claude", "state", "gh-route");
const host = process.env.HOSTNAME || process.env.COMPUTERNAME || hostname();
const timeoutMs = process.platform === "win32" ? 15000 : 5000;
const deadline = Date.now() + timeoutMs;
const APP_READ_CATS = new Set(["read", "pr_read", "issue", "checks", "actions"]);
const APP_WRITE_CATS = new Set(["pr_write", "issue_write"]);
const PERSONAL_CATS = new Set(["identity", "write", "unknown", ...APP_READ_CATS, ...APP_WRITE_CATS]);

function log(app, category, reason) {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try { chmodSync(stateDir, 0o700); } catch {}
    }
    const now = new Date().toISOString();
    const logFile = join(stateDir, `route-${now.slice(0, 10)}.jsonl`);
    const entry = { time: now, app, category, reason, owner, repo, host };
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    if (process.platform !== "win32") {
      try { chmodSync(logFile, 0o600); } catch {}
    }
  } catch {}
}

function fail(detail) {
  log("personal", "route_error", `route_error:${detail}`);
  process.exit(11);
}

function runSub(args) {
  const rem = deadline - Date.now();
  if (rem <= 0) return { timedOut: true };
  const res = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: rem,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.error) return { timedOut: res.error.code === "ETIMEDOUT" };
  if (res.status !== 0) return {};
  return { ok: true, stdout: res.stdout || "" };
}

const cls = runSub(["classify", "--", ...ghArgs]);
if (!cls.ok) fail(cls.timedOut ? "classify_timeout" : "classify_failed");

const line = cls.stdout.replace(/\r?\n$/, "");
const lastSp = line.lastIndexOf(" ");
const prevSp = lastSp > 0 ? line.lastIndexOf(" ", lastSp - 1) : -1;
if (!line || /[\r\n]/.test(line) || lastSp <= 0 || prevSp <= 0) fail("invalid_classify");

const app = line.slice(0, prevSp).trim();
const category = line.slice(prevSp + 1, lastSp).trim();
const reason = line.slice(lastSp + 1).trim();
if (!app || !category || !reason || !/^[A-Za-z0-9_:-]+$/.test(reason)) fail("invalid_classify");

if (app === "personal") {
  if (!PERSONAL_CATS.has(category)) fail("invalid_classify");
  log("personal", category, reason);
  process.exit(10);
}

const isWrite = APP_WRITE_CATS.has(category);
if (!/^[A-Za-z][A-Za-z0-9 _-]*$/.test(app) || (!isWrite && !APP_READ_CATS.has(category))) {
  fail("invalid_classify");
}

const tokArgs = ["token", "--app", app, "--owner", owner];
if (isWrite) tokArgs.push("--write");
if (repo) tokArgs.push("--repo", repo);

const tokRes = runSub(tokArgs);
if (!tokRes.ok) fail(tokRes.timedOut ? "token_timeout" : "token_failed");

const tok = tokRes.stdout.replace(/\r?\n$/, "");
if (!tok || /[\r\n\s]/.test(tok)) fail("invalid_token");

log(app, category, reason);
process.stdout.write(tok);
' -- "$@" 2>/dev/null
}

_gh_route_exec() {
  if [ -n "${GH_TOKEN:-}" ]; then
    command gh "$@"
    return $?
  fi
  local _gh_r_repo=""
  local _gh_r_owner=""
  local _gh_r_home="${HOME:-}"
  local _gh_r_script=""
  local _gh_r_tok=""
  local _gh_r_rc=0
  _gh_r_repo="$(_gh_route_resolve_repo "$@" || true)"
  [ -n "$_gh_r_repo" ] || { command gh "$@"; return $?; }
  case "$(_gh_flow_lower "${_gh_r_repo%%/*}")" in
    praisezhu) _gh_r_owner="PraiseZhu" ;;
    xindong) _gh_r_owner="xindong" ;;
    *)
      command gh "$@"
      return $?
      ;;
  esac
  if [ -z "$_gh_r_home" ]; then
    _gh_route_log_error_sh "missing_home" "$_gh_r_owner" "$_gh_r_repo"
    command gh "$@"
    return $?
  fi
  _gh_r_script="$_gh_r_home/.claude/skills/approve-exec/scripts/gh-route.mjs"
  if [ ! -f "$_gh_r_script" ]; then
    _gh_route_log_error_sh "missing_script" "$_gh_r_owner" "$_gh_r_repo"
    command gh "$@"
    return $?
  fi
  if ! command -v node >/dev/null 2>&1; then
    _gh_route_log_error_sh "node_missing" "$_gh_r_owner" "$_gh_r_repo"
    command gh "$@"
    return $?
  fi
  _gh_r_tok="$(_gh_route_resolve "$_gh_r_owner" "$_gh_r_repo" "$@")" || _gh_r_rc=$?
  if [ "$_gh_r_rc" -eq 0 ] && [ -n "$_gh_r_tok" ]; then
    GH_TOKEN="$_gh_r_tok" command gh "$@" || _gh_r_rc=$?
    _gh_r_tok=""
    return "$_gh_r_rc"
  fi
  _gh_r_tok=""
  if [ "$_gh_r_rc" -ne 10 ] && [ "$_gh_r_rc" -ne 11 ]; then
    _gh_route_log_error_sh "node_failed" "$_gh_r_owner" "$_gh_r_repo"
  fi
  command gh "$@"
}

_gh_guard_reason() {
  local why="$1"
  why="${why//$'\n'/ }"
  why="${why//$'\r'/ }"
  printf '%s' "$why"
}

gh() {
  if [ -n "${ZSH_VERSION:-}" ]; then
    emulate -L sh
  fi
  if [ "$#" -eq 0 ]; then
    command gh
    return $?
  fi
  local _GH_BODY_GUARD_WHY="" _GH_FLOW_NEXT=""
  if ! _gh_body_guard_check "$@"; then
    printf '%s\n' \
      "[GhBodyGuard] $(_gh_guard_reason "$_GH_BODY_GUARD_WHY")" \
      '做法：先单独一步把正文写进文件，确认非空、有二级标题，再用 gh … --body-file <文件>。' \
      '下一步：mktemp ./gh-body.XXXXXX' >&2
    return 1
  fi
  if ! _gh_flow_guard_check "$@"; then
    printf '%s\n' \
      "[GhFlowGuard] $(_gh_guard_reason "$_GH_BODY_GUARD_WHY")" \
      "下一步：${_GH_FLOW_NEXT}" >&2
    return 1
  fi
  _gh_route_exec "$@"
}
