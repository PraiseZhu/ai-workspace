---
name: create-pr
description: 新功能开始前预创建 GitHub feature 分支与 PR（仅 Mivo 默认开 Draft PR，其他仓按目标仓规则开正式 PR），并在该仓主目录内 `.worktrees/<name>/` 持久 git worktree 里开工（不用 /tmp、不占 projects/ 顶层）——多窗口/多 agent 并行不抢同一工作树，重启不丢现场。触发词：创建 PR。 开了 issue 交 BUILD 派发，普通会话停止，不自派。
category: workflow
priority: high
tools_used:
  - Bash
  - AskUserQuestion
  - EnterWorktree
project: global
---

# create-pr 新功能预创建流程（持久 worktree 版）

Claude Code、Codex、Pi、Antigravity 和伙伴都可以讨论、调研、写方案、查重开单并回传链接。请求执行或直接开 PR 时先查根任务的 BUILD 章程和派发记录。普通会话建单后只入板，由看板派单统一发给 BUILD。普通会话到此停止，开单不授予开工权限。继续前用 `check-pr-issue.sh <任务引用> --build-owner <目标仓>` 核对归属。普通新任务只由 BUILD 已派的执行链继续。生效前已开的 PR 和配置列出的例外仍按原合并授权与专仓渠道处理。

先读 `~/.claude/rules-lib/pr-discipline.md` 的开 PR 和界面证据规则。

> 配套 skill：`commit-github`（开发中批量 commit）、`cleanup-branch`（merge 后收尾，guard 裁决 + 回收 worktree）
> 工作流：`创建 PR`（本 skill，建持久 worktree + 分支 + PR；仅 Mivo 默认开 Draft，其他仓默认开正式 PR）→ `提交代码 github`（多次）→ `提交 PR`（按目标仓规则验证）→ 按 `pr-merge` 流程合并 → `清理分支`（guard 裁决后回收）
> 目标仓是 `makecindy/cindy`（Project CINDY）时不用本 skill：该仓 origin 没有推送权限、不嵌套建工作树、不开草稿，改走「开 pr」（`thread-to-pr` 的 `repos/cindy.md`）。

## 为什么用 worktree,为什么不放 /tmp

- **worktree 隔离**：每个窗口/agent 一个独立工作树，`git checkout -b` 不会抢走别的窗口正在用的分支。
- **持久根**：worktree 统一落在 **该仓主目录内** `<MAIN_REPO>/.worktrees/<name>/`。仓外 `projects/<仓名>-worktrees/`、`projects/mivo-worktrees/` 已废弃——会把 `projects/` 顶层弄成工作树堆，违反「顶层只留工程」。`/tmp` 禁止（重启丢目录）。`.cindy-worktrees/` 是 Cindy 会话树，本 skill 不往那里建。
- **不放默认哨兵**：`.worktree-keep` 是**人工 opt-in** 保留标记，本 skill 不自动创建（自动放哨兵会让 cleanup 永远清不掉任何 worktree）。

## 触发条件

用户喊：`创建 PR`

## PR 标题/描述硬规则（MANDATORY）

**创建 draft PR 时，Phase 1 的 `<desc>` 及 PR 标题/描述必须满足：**

1. **中文** —— 描述正文用中文（分支名、type 前缀、命令、字段 key 保持英文）。
2. **言简意赅** —— 一句话说清。
3. **写用户视角的功能** —— 说"这个新功能让用户能做什么 / 解决什么问题"，**不是**"要改哪些函数/文件"。
   - ✅ `<desc>` = `新增一个命令直接审代码+结果，自动识别不用手选`
   - ❌ `<desc>` = `重构 router 子命令分支`（实现视角，用户看不懂）
4. **纯内部改动如实标注** —— 确属对用户无感的内部工程（重构/依赖/CI）→ 一句话说清是内部改动，不硬编不存在的"功能价值"。

> draft PR 创建在动手前，`<desc>` 是"打算做什么"的用户视角一句话；开发完成 `提交 PR` 时据实际 commit 再按本规则定稿标题/描述。

## 执行流程

### Phase 1 参数收集 + 校验

向用户询问（一次问完）：

1. **`<name>`**：feature 分支名（不带 `feature/` 前缀）
2. **`<desc>`**：一句话描述，进 PR title + description（须符合上方硬规则）。PR 标题写成 `<type>(<scope>): <desc>`（type 取 feat / fix / docs / refactor / chore 等，scope 按目标仓惯例；草稿状态由 `--draft` 表示，标题不加 `Draft:`，Mivo 的标题格式检查只认这种写法）
3. **`<issue>`**（必填，2026-10-26 起）：本 PR 对应的子 issue 或独立 issue，格式 `owner/repo#号`。有 PR 就必须先有 issue（「任务总 issue 范式」第 1、3 条）：还没有 issue 就先停下，按 `~/AI-Agent/Claude/capabilities/source/templates/task-issue-child.md` 建好再来，不能留空跳过；同时定 `CLOSES`：目标仓允许 issue 随 PR 合并自动关闭的填 `1`（Mivo 也填 `1`，没有程序会替它关 issue），不允许的填 `0`。

**name 校验**（正则 `^[a-z0-9][a-z0-9-]{1,40}$`）：

```bash
NAME="${NAME#feature/}"; NAME="${NAME#feature-}"
if ! [[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{1,40}$ ]]; then
  echo "❌ 分支名需小写字母/数字/连字符，长度 2-41 字符，首字符非连字符（当前：'$NAME'）" >&2; exit 1
fi
```

含下划线、大写字母、空格、特殊字符 → **直接拒绝**，不自动转换。

**issue 校验**（必填；格式、存在且开着、按子 issue 模板写）：校验逻辑在共享脚本里。

```bash
bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-issue.sh "${ISSUE:-}" || exit 1
```

### Phase 2 预检

```bash
# 1. 用 git 语义定位主 checkout(不猜目录名;在别的 worktree 里触发也能找对主仓)
git rev-parse --git-dir >/dev/null 2>&1 || { echo "❌ cwd 不在 git 仓内：$(pwd)" >&2; exit 1; }
COMMON_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
MAIN_REPO="$(dirname "$COMMON_DIR")"
cd "$MAIN_REPO"

# 2. remote origin 是 GitHub;持久根固定在主仓内 .worktrees/
REMOTE_URL="$(git remote get-url origin 2>/dev/null)"
echo "$REMOTE_URL" | grep -qE 'github\.com[:/]' || { echo "❌ remote origin 非 github.com/*（当前：$REMOTE_URL）" >&2; exit 1; }
WT_ROOT="$MAIN_REPO/.worktrees"
WT_PATH="$WT_ROOT/$NAME"
[[ -e "$WT_PATH" ]] && { echo "❌ 目标 worktree 路径已存在：$WT_PATH" >&2; exit 1; }
git -C "$MAIN_REPO" check-ignore -q .worktrees/ || { echo "❌ 主仓 .gitignore 未忽略 .worktrees/（会把整棵树当未跟踪文件扫进主仓）。先补忽略再跑。" >&2; exit 1; }

# 3. 拉取最新 origin/main
git fetch origin main 2>&1 | tail -1

# 4. feature/<name> 不存在（本地 + 远程双检）
git rev-parse --verify "feature/$NAME" >/dev/null 2>&1 && { echo "❌ 本地已存在 feature/$NAME" >&2; exit 1; }
git ls-remote --heads origin "feature/$NAME" 2>/dev/null | grep -q . && { echo "❌ 远程已存在 feature/$NAME" >&2; exit 1; }
```

> 不检查"当前分支是否 main / 工作区是否干净"——新 worktree 从 `origin/main` fresh 拉取，与当前工作树状态完全隔离。

### Phase 3 建持久 worktree + 分支 + draft PR + 会话接管

```bash
# 1. 建 worktree(持久根,分支自 origin/main)
mkdir -p "$WT_ROOT"
git worktree add --no-track "$WT_PATH" -b "feature/$NAME" origin/main || { echo "❌ git worktree add 失败" >&2; exit 1; }

# 2. seed commit:零差异分支无法开 PR(GitHub 拒绝 no commits between...),
#    用一个空提交做开工点;最终 squash merge 会把它折叠掉,不污染主干历史。
git -C "$WT_PATH" commit --allow-empty -m "chore: 开工占位——$DESC"

# 3. push + 建 draft PR(各含 1 次重试)
#    seed push 场景:此刻树与 origin/main 逐字节一致,pre-push 的 preflight 没有可验
#    对象,且新 worktree 尚无 node_modules 必然假失败(tsc not found)。处理规则:
#    - 仓库 pre-push 门禁自带官方逃生口(mivo 的 PREFLIGHT_SKIP=1,hook 注释明确
#      "仅在确认非代码问题时使用")→ seed push 用它;禁止 --no-verify(本机 hookify
#      守卫会拦,且那是绕 hook 而非走 hook 自己的开关)。
#    - 无逃生口的仓库 → 先在 worktree 内完成依赖安装(npm ci)让门禁可跑。
#    仅 seed 这一步适用;后续所有开发 push 一律走完整 pre-push 门禁。
push_with_retry() {
  (cd "$WT_PATH" && PREFLIGHT_SKIP=1 git push -u origin "feature/$NAME") 2>&1 && return 0
  echo "⚠️  push 失败，5 秒后重试..." >&2; sleep 5
  (cd "$WT_PATH" && PREFLIGHT_SKIP=1 git push -u origin "feature/$NAME")
}
push_with_retry || { echo "❌ push 失败;已建 worktree 与分支保留在 $WT_PATH,可修复网络后重跑 push,或用 cleanup-branch --force 废弃" >&2; exit 1; }

# PR 正文（「任务总 issue 范式」第 3 条，task-pr/v1，2026-10-26）：从 issue 生成骨架，
# 「任务 issue：」「Closes」两行、各段和 SC 验收对照表都由脚本按 issue 填；SC 状态先是「待验证」。
# 目标仓有自己的 PR 模板（.github/pull_request_template.md）时以它为底，只插 issue 两行和「### 验收对照」。
[ -n "${ISSUE:-}" ] || { echo "❌ 缺少关联 issue（Phase 1 应已拦下）" >&2; exit 1; }
SCRIPTS=~/AI-Agent/Claude/capabilities/source/scripts
MAKE_ARGS=("$ISSUE"); [ "${CLOSES:-0}" = 1 ] || MAKE_ARGS+=(--no-closes)
REPO_TPL="$WT_PATH/.github/pull_request_template.md"; [ -f "$REPO_TPL" ] && MAKE_ARGS+=(--repo-template "$REPO_TPL")
BODY_TEXT="$(bash "$SCRIPTS/make-pr-body.sh" "${MAKE_ARGS[@]}")" || { echo "❌ 生成 PR 正文失败" >&2; exit 1; }

DESC_FULL="${BODY_TEXT}"
BODY_FILE="$(git -C "$WT_PATH" rev-parse --path-format=absolute --git-path pr-body.md)"
printf '%s\n' "$DESC_FULL" > "$BODY_FILE"
bash "$SCRIPTS/check-pr-body.sh" --stage open "$BODY_FILE" "$ISSUE" || exit 1
echo "BODY_FILE=$BODY_FILE"
```

非 Mivo 执行会话在本地测试全绿后，首次提审就把 PR 正文补成完整的 `ready` 模板。验收对照中的每条 SC 都填写实际状态、命令和退出码，未执行项明确写出原因和验收人，再用 `check-pr-body.sh --stage ready` 校验后提交 PR。不要先提交只有 `open` 占位内容的正文再等待审查指出缺项，这会重复触发整轮审查。

建 PR 要**单独一次** Bash 调用，参数全部写成字面值：标题按 Phase 1 的规则，`--body-file` 填上一步打印的 `BODY_FILE` 绝对路径。按 `rules-lib/pr-discipline.md`：**仅 Mivo 仓（或目标仓显式要求 Draft 时）加 `--draft`**，其他仓直接开正式 PR（省略 `--draft`）。`gh-body-guard` hook 会拦 `--body "$变量"`、带变量的路径和同一条命令里才生成的文件。失败等 5 秒重试一次；仍失败就报告「PR 创建失败;分支已 push,worktree 在 <WT_PATH>——可手动 gh pr create 补建,不要重跑整个流程」。

```bash
# Mivo 仓（或目标仓显式要求 Draft 时）：带 --draft
gh pr create --draft --title "<type>(<scope>): <desc>" --base main --head "feature/<name>" --body-file "<BODY_FILE 的绝对路径>"

# 其他仓（按 rules-lib/pr-discipline.md 默认开正式 PR）：不带 --draft
gh pr create --title "<type>(<scope>): <desc>" --base main --head "feature/<name>" --body-file "<BODY_FILE 的绝对路径>"
```

4. **会话接管**：调用 **EnterWorktree 工具**，参数 `path: "<WT_PATH>"`（进入已存在 worktree，**不用** `name:`——那会建到 `.claude/worktrees/` 旧位置）。

**两阶段失败契约**（`git worktree add` 成功但 EnterWorktree 接管失败时）：
- worktree/分支/PR 都是有效产物，**不回滚**；向用户报告：`工作树已建好但本窗口无法自动切入：<WT_PATH>——请开新窗口选择该目录继续,或手动 cd`。
- 仅当 push 之前就失败且要放弃时，才回收本轮新建（`git worktree remove "$WT_PATH" && git branch -D "feature/$NAME"`，二者都是本轮刚建的零内容对象）。

### Phase 4 报告

```
✅ Feature 分支 + 持久 worktree + PR 已创建

分支：feature/<name>（seed 空提交开工点,squash 合并时折叠）
工作树：<WT_PATH>（持久根,重启不丢;当前窗口<已切入/未能切入,请手动进入>）
PR：<从 PR_OUTPUT 提取的 URL>（Mivo 仓为 draft；其他仓按目标仓规则为正式 PR）

下一步：
- 在该 worktree 内开发；期间「提交代码 github」批量 commit
- 开发中把 PR 正文各段和「验收对照」补成实际内容（`gh pr edit <PR> --body-file`）
- 转 Ready 前必须过：`bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-body.sh --stage ready <owner/repo#PR号> <issue>`（每条 SC 有状态和证据，不留「待验证」）
- merge 后喊「清理分支」——guard 裁决通过后回收 worktree + 分支
```

## 不要做的事

- ❌ 不要把 worktree 建到 `/tmp`、`/private/tmp`、`projects/<仓>-worktrees/`、仓外任何平级目录，或 `.claude/worktrees/`（EnterWorktree `name:` 会落到那里，只用 `path:`）
- ❌ 不要建到 `.cindy-worktrees/`（Cindy 会话生命周期会归档时移走目录）
- ❌ 不要自动创建 `.worktree-keep` —— 哨兵是人工 opt-in
- ❌ 不要在主工作树里 `git checkout -b`
- ❌ 不要因"当前不在 main / 工作区脏"而拒绝
- ❌ 不要覆盖已存在的同名分支/路径（Phase 2 拦截）
- ❌ 不要手写 PR 正文代替 `make-pr-body.sh` 的骨架，也不要删掉「验收对照」里的 SC 行；SC 变了先改 issue 再重新生成
- ❌ Mivo 仓（或要求 Draft 的仓）不要省略 `--draft`，其他仓按 `pr-discipline.md` 默认开正式 PR；不要未经用户当次匹配授权就擅自把 Draft PR 转 Ready（有当次匹配授权且满足目标仓门禁后才转 Ready——Mivo 仓 CI 全绿即可转 Ready，不再等审查机进场条件；转 Ready 后由本会话继续跟进到合并或关闭）
- ❌ 不要裸跑 `git worktree remove` 清理 —— 交给 cleanup-branch（guard 裁决 + TOCTOU 重验）
- ❌ EnterWorktree 不可用时不要静默换位置 —— 报告 WT_PATH 让用户手动进入（fail-explicit）

## 与其他 skill 关系

| Skill | 用途 | 时机 |
|-------|------|------|
| `create-pr`（本 skill） | 建持久 worktree + 分支 + PR（Mivo 为 Draft） | 新功能开始前 |
| `commit-github` | commit + push | 开发中，多次 |
| `cleanup-branch` | guard 裁决 → 回收 worktree/分支 | merge 之后收尾 |
| `repo:worktrees`（mivo 仓内工具） | 只读巡检全部 worktree 台账 | 随时 |
