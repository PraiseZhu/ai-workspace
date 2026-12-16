---
name: sync-github
description: 同步所有 GitHub remote 的 Project*/ 本地 main 与 GitHub 远端 main（ff-only pull，只处理 origin 含 github.com 的项目，失败不阻断，全中文汇总）。触发词：同步项目 github。
category: workflow
priority: high
tools_used:
  - Bash
project: global
---

# sync-github GitHub 项目同步流程

一键同步本机所有 `~/AI-Agent/Claude/projects/Project*/` 中 **origin 是 github.com** 的项目本地 `main` 追上远端（日常自动同步已由 `m4-pro` 上的 Cindy 伙伴「工作台同步管家」每日 06:30 / 18:30 自动完成；本 skill 供本机手动即刻拉齐使用）。

> 说明：习惯配置总仓 `Project ClaudeHome`（`PraiseZhu/ai-workspace`）与技能总仓 `Project Skills`（`PraiseZhu/project-skills`）均为标准 GitHub 仓，随本流程一并快进拉齐。

## 触发条件

用户喊：`同步项目 github`

固定行为：**只扫描 origin 含 `github.com` 的 Project*/，串行 ff-only pull**。不碰非 GitHub 仓、不覆盖有未提交改动的工作树。

## 输出语言

**所有面向用户的输出必须使用中文**。

| git 原始概念 | 必须转写为 |
|--------------|----------|
| Fast-forward | 快进合并 |
| Already up to date | 已是最新 |
| Updating xxx..yyy | 更新 xxx..yyy |
| diverged | 已分叉 |
| ahead/behind | 领先/落后 |
| upstream | 上游分支 |
| detached HEAD | 游离 HEAD |

例外（保持英文）：commit hash、分支名、文件路径、远端 URL。

## 执行流程

### Phase 0（跳过）

习惯配置仓（`Project ClaudeHome` → `PraiseZhu/ai-workspace`）已迁入标准 `projects/Project*/` GitHub 仓，随下方 Phase 1 一并扫描，无需单独处理 `~/.claude` 运行目录。直接进 Phase 1。

### Phase 1 扫描

```bash
PROJECTS_ROOT="$HOME/AI-Agent/Claude/projects"
START_TIME=$(date +%s)
declare -a UPDATED SKIPPED UPTODATE

for d in "$PROJECTS_ROOT"/Project\ */; do
  [[ -d "${d}.git" ]] || { SKIPPED+=("$(basename "$d"): 非 git 项目"); continue; }
  # 检查 origin 是否 github
  REMOTE_URL="$(cd "$d" && git remote get-url origin 2>/dev/null)"
  [[ -z "$REMOTE_URL" ]] && { SKIPPED+=("$(basename "$d"): 未配置 origin"); continue; }
  # 非 github 项目静默跳过（由 sync-project 管）
  echo "$REMOTE_URL" | grep -qE 'github\.com' || continue
  # ... Phase 2 处理
done
```

### Phase 2 逐项拉取

对每个 github git 项目串行执行：

```bash
cd "$d" || { SKIPPED+=("$NAME: 无法 cd"); continue; }
NAME=$(basename "$d")
CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)

# fetch 远端 main 信息（必要，否则不知道 ff 与否）
fetch_with_retry() {
  git fetch --quiet origin main 2>/dev/null && return 0
  sleep 5
  git fetch --quiet origin main 2>/dev/null
}
fetch_with_retry || {
  SKIPPED+=("$NAME: 网络失败（重试 1 次后仍失败）")
  cd - >/dev/null; continue
}

LOCAL_MAIN=$(git rev-parse main 2>/dev/null)
REMOTE_MAIN=$(git rev-parse origin/main 2>/dev/null)
if [[ "$LOCAL_MAIN" == "$REMOTE_MAIN" ]]; then
  UPTODATE+=("$NAME")
  cd - >/dev/null; continue
fi

if ! git merge-base --is-ancestor main origin/main 2>/dev/null; then
  SKIPPED+=("$NAME: main 已分叉，需手动 rebase/merge")
  cd - >/dev/null; continue
fi

BEHIND=$(git rev-list --count main..origin/main 2>/dev/null || echo 0)
LOCAL_SHORT=$(git rev-parse --short main)
REMOTE_SHORT=$(git rev-parse --short origin/main)

# 当前在 main:工作区必须干净才 pull
if [[ "$CURRENT_BRANCH" == "main" ]]; then
  if ! git diff --quiet || ! git diff --cached --quiet || [[ -n "$(git status --porcelain)" ]]; then
    SKIPPED+=("$NAME: main 上有未提交改动（落后 $BEHIND 个 commit）")
    cd - >/dev/null; continue
  fi
  if git pull --ff-only --quiet origin main 2>/dev/null; then
    UPDATED+=("$NAME: +$BEHIND 个 commit（$LOCAL_SHORT → $REMOTE_SHORT）")
  else
    SKIPPED+=("$NAME: pull --ff-only 失败")
  fi
else
  # 当前在 feature 分支:用 fetch origin main:main 更新 ref,不切分支
  if git fetch origin main:main 2>/dev/null; then
    UPDATED+=("$NAME: +$BEHIND 个 commit（main ref 更新，当前仍在 $CURRENT_BRANCH）")
  else
    SKIPPED+=("$NAME: main ref 更新失败")
  fi
fi

cd - >/dev/null
```

### Phase 3 汇总报告

```bash
ELAPSED=$(( $(date +%s) - START_TIME ))
TOTAL=$(( ${#UPDATED[@]} + ${#UPTODATE[@]} + ${#SKIPPED[@]} ))

echo "## GitHub 项目同步汇总（共 $TOTAL 个，耗时 $ELAPSED 秒）"
echo ""

if [[ ${#UPDATED[@]} -gt 0 ]]; then
  echo "✅ 已更新（${#UPDATED[@]} 个）"
  for line in "${UPDATED[@]}"; do echo "  - $line"; done
  echo ""
fi

if [[ ${#UPTODATE[@]} -gt 0 ]]; then
  echo "ℹ️ 无需更新（${#UPTODATE[@]} 个）"
  for name in "${UPTODATE[@]}"; do echo "  - $name"; done
  echo ""
fi

if [[ ${#SKIPPED[@]} -gt 0 ]]; then
  echo "⊘ 跳过（${#SKIPPED[@]} 个）"
  for line in "${SKIPPED[@]}"; do echo "  - $line"; done
  echo ""
fi

echo "继续工作吧。"
```

## 边界与失败模式

| 场景 | 归类 | 显示原因 |
|------|------|---------|
| github 项目 + main 干净 + ff-only 成功 | ✅ 已更新 | `+N 个 commit（短 hash 区间）` |
| github 项目 + 已是最新 | ℹ️ 无需更新 | — |
| github 项目 + feature 分支 + main 可 ff | ✅ 已更新 | `main ref 更新，当前仍在 <branch>` |
| github 项目 + main 脏 | ⊘ 跳过 | `main 上有未提交改动（落后 N 个 commit）` |
| github 项目 + main 已分叉 | ⊘ 跳过 | `main 已分叉，需手动 rebase/merge` |
| 非 github remote 的项目 | （静默不处理） | 由 sync-project 管 |
| 未配置 origin | ⊘ 跳过 | `未配置 origin` |
| 无 `.git/` | ⊘ 跳过 | `非 git 项目` |
| 网络失败 | ⊘ 跳过 | `网络失败（重试 1 次后仍失败）` |

## 不要做的事

- ❌ 不处理非 github remote 的项目（那是 sync-project 的职责）
- ❌ 不同步非 Git 仓库目录（工作台非 Git 文档与 `~/.claude` 装配统一由 `Project ClaudeHome/sync/sync-fleet.mjs` 负责）
- ❌ 不切换分支（feature 分支上用 fetch refspec）
- ❌ 不自动 merge / rebase 分叉的项目

## 与其他 skill 的关系

| Skill | 用途 | 时机 |
|-------|------|------|
| `sync-fleet`（`m4-pro` 同步管家） | 每日定时全设备快进拉齐并装配四端配置 | 自动后台 |
| `sync-github`（本 skill） | 批量 ff-only pull 所有 github remote 的 Project*/ 的 main | 开工后 / 任何时候想同步 github 项目 |
| `commit-github` | 提交并推送当前 github 项目 | 改完代码 |
| `create-pr` | feature 分支 + draft PR | 新功能 |
