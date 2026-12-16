---
name: cleanup-branch
description: 远端 merge 完成后回来收尾清理——guard 裁决通过才删当前本地分支与工作树，让你安全关窗。核心安全门：guard 普通路径要求 干净+已合并（含 squash：本地 HEAD 被已合并 PR 覆盖）+无在途 PR+无哨兵+未锁定，缺一拒删；本地分支与工作树满足即自动删，删除远程分支仅在用户显式触发本 skill 清理且未带 --keep-remote 时执行（自动化会话未获用户点名删除远程分支时必须加 --keep-remote）。触发词：清理分支、清理工作树、cleanup branch、收尾合并分支。
category: workflow
priority: high
tools_used:
  - Bash
  - ExitWorktree
project: global
---

# cleanup-branch 已合并分支收尾清理

> 配套 skill：`create-pr`（建分支+draft）→ `commit-github`（开发中 commit）→ 按目标仓 PR 流程 → GitHub merge → `cleanup-branch`（本 skill，收尾清理）。**仅支持 GitHub 远端**，其他远端一律 fail-closed 拒删。
>
> 判定核心是 skill 自带的 脚本 `scripts/cleanup-guard.mjs`（GitHub，只读探针+裁决，不依赖任何项目仓内工具）。**删除动作只消费 guard 的 allow 裁决，且删除紧前必须重跑 guard 做 TOCTOU 末刻重验。**

## 触发条件

用户喊：`清理分支`、`清理工作树`、`cleanup branch`、`收尾合并分支`

可选参数：
- `--force`：显式授权**丢弃本地** dirty / 未合并 commit（仅废弃分支用）。**不豁免**：`.worktree-keep` 哨兵、`git worktree lock`、在途 open PR、远端 SHA 绑定门。
- `--keep-remote`：只删本地，保留远程分支
- `--dry-run`：只跑 guard 出裁决报告，零改动退出

## 执行流程

### Phase 1 定位（git 语义，不猜目录名）

```bash
# 定位一律用 git 自己的答案;不做 Project* 目录名向上搜索(在 worktree 里会跳错仓)。
GUARD="$HOME/.claude/skills/cleanup-branch/scripts/cleanup-guard.mjs"
TOPLEVEL="$(git rev-parse --show-toplevel)" || { echo "❌ cwd 不在 git 仓内" >&2; exit 1; }
COMMON_DIR="$(git rev-parse --path-format=absolute --git-common-dir)"
MAIN_REPO="$(dirname "$COMMON_DIR")"          # 主 checkout 根(worktree 场景 ≠ TOPLEVEL)
cd "$TOPLEVEL"
git fetch origin main 2>&1 | tail -1
git fetch origin "$(git rev-parse --abbrev-ref HEAD)" 2>/dev/null || true
```

### Phase 2 guard 裁决（核心安全门）

```bash
node "$GUARD" --json ${FORCE:+--force} > "$COMMON_DIR"/cleanup-verdict.json
GUARD_EXIT=$?
cat "$COMMON_DIR"/cleanup-verdict.json
```

- 退出码 `3`（REFUSE）→ **把 reasons 原样转告用户后停止**，不做任何删除。常见拒因：工作区脏、未并入基线、有 open PR、`.worktree-keep` 哨兵、locked、PR 查询通道不可用（普通路径 fail-closed）。
- 退出码 `2` → 环境硬错误（基线解析不了等），修复后重来。
- 退出码 `0`（ALLOW）→ 记录裁决快照：`V_BRANCH`/`V_HEAD`（后续 TOCTOU 比对用）与 `MERGED_VIA="$(jq -r .checks.mergedVia "$COMMON_DIR"/cleanup-verdict.json)"`、`MERGED_PR_HEAD="$(jq -r '.checks.mergedPr.headRefOid // empty' "$COMMON_DIR"/cleanup-verdict.json)"`、`MERGED_PR_BRANCH="$(jq -r '.checks.mergedPr.headRefName // empty' "$COMMON_DIR"/cleanup-verdict.json)"`，继续。
- `--dry-run` 模式：到此为止，输出裁决报告即收工，**零改动**。

> guard 普通路径的完整安全链 = 全部探针成功 + 干净 + 已合并 + 无 open PR + 无哨兵 + 未 locked。「已合并」两种来源（`checks.mergedVia`）：
> - `ancestor`：`merge-base --is-ancestor HEAD origin/main`（普通 merge）。
> - `pr`：存在 base=main 的已合并 PR，且其 `headRefOid == HEAD` 或 HEAD 是它的祖先——覆盖 squash 合并；同时按本地分支名、远端跟踪分支名及当前提交 SHA 关联查找（兼容 `git push origin HEAD:<PR 分支名>` 改名推送），并同步检查该提交关联的在途 open PR。绑定的是 commit，仅凭 PR 页面显示 merged 不构成删除依据。
>
> 普通路径 ALLOW 后**直接执行删除，不再向用户确认**。只有 guard REFUSE 时才停下转告拒因；`--force` 仍须用户当次显式授权。

### Phase 3 部署提醒（项目可部署时）

```bash
[[ -f "$MAIN_REPO/.deploy-manifest.jsonl" ]] && echo "ℹ️ 本项目可 deploy-live;若本次合并需上线,关窗前先「deploy live」(从 main 部署,与删分支无关)。"
```

仅提醒，不阻断、不自动部署。

### Phase 4 TOCTOU 重验 + 清理执行

**删除紧前必须重跑 guard 并比对身份**——从裁决到执行之间任何漂移都拒绝：

```bash
node "$GUARD" --json ${FORCE:+--force} > "$COMMON_DIR"/cleanup-verdict2.json || { echo "❌ 末刻重验未通过,状态已漂移,中止" >&2; exit 1; }
B2="$(jq -r .branch "$COMMON_DIR"/cleanup-verdict2.json)"; H2="$(jq -r .head "$COMMON_DIR"/cleanup-verdict2.json)"
[[ "$B2" == "$V_BRANCH" && "$H2" == "$V_HEAD" ]] || { echo "❌ branch/HEAD 在裁决后发生变化($V_BRANCH@$V_HEAD → $B2@$H2),中止" >&2; exit 1; }
DELETED_BRANCH="$V_BRANCH"
MERGED_VIA="$(jq -r .checks.mergedVia "$COMMON_DIR"/cleanup-verdict2.json)"          # 以末刻重验为准
MERGED_PR_HEAD="$(jq -r '.checks.mergedPr.headRefOid // empty' "$COMMON_DIR"/cleanup-verdict2.json)"
MERGED_PR_BRANCH="$(jq -r '.checks.mergedPr.headRefName // empty' "$COMMON_DIR"/cleanup-verdict2.json)"
BASE_BRANCH="$(jq -r '.base' "$COMMON_DIR"/cleanup-verdict2.json | sed 's|^origin/||')"
# squash 合并时 git 认为分支"未合并",-d 会拒;guard 已按 commit 证明内容进入 main,用 -D。
if [[ "$FORCE" == "true" || "$MERGED_VIA" == "pr" ]]; then BRANCH_DEL_FLAG="-D"; else BRANCH_DEL_FLAG="-d"; fi
```

**情形 A — cwd 在 git worktree 里**（`TOPLEVEL != MAIN_REPO`）：
1. 记录 `WT_PATH="$TOPLEVEL"`。
2. 本会话经 EnterWorktree(`name:`) 创建的 → 调用 **ExitWorktree 工具** `action: "remove"`；`MERGED_VIA=pr` 时 ExitWorktree 会把 squash 前的 commit 当成"未合并"拒绝，此时带 `discard_changes: true`（guard 已证明内容在 main，且工作区干净）。其他情况被拒 → 直接停（guard 已过说明状态刚漂移，回 Phase 2）。
   经 EnterWorktree(`path:`) 进入的持久 worktree（create-pr 新流程建的）→ ExitWorktree **删不了它**：先 `action: "keep"` 退回原目录，再走步骤 3 的 git 回收。
3. **git 回收**（跨会话 worktree、或步骤 2 keep 退出后）：
   ```bash
   cd "$MAIN_REPO"
   git worktree remove "$WT_PATH" || { echo "❌ worktree remove 被拒(可能 locked/新脏文件),不自动升级 --force,中止" >&2; exit 1; }
   git worktree prune 2>&1 | tail -1
   git branch "$BRANCH_DEL_FLAG" "$DELETED_BRANCH"
   ```
   > **禁止** `remove 失败就 --force` 的自动升级——那会绕过 git 自身的 locked/脏树保护。
4. 远程分支按下方「远程删除」处理（在 `MAIN_REPO` 内执行）。

**情形 B — 普通 checkout**：

```bash
git checkout main && git pull --ff-only origin main 2>&1 | tail -1
git branch "$BRANCH_DEL_FLAG" "$DELETED_BRANCH"
```

**远程删除**（仅当用户显式触发本 skill 且确认删除远程分支、`DELETE_REMOTE=true` 且未设 `--keep-remote` 时执行；自动化会话默认 `KEEP_REMOTE=true` 跳过远程删除）——**SHA 绑定门 + provider 完整性门，`--force` 也不豁免**：

```bash
# 安全默认：仅当显式授权 DELETE_REMOTE=true 且未设 KEEP_REMOTE=true 时才允许删远端分支（对齐 CLAUDE.md「删远端分支需用户授权」）
if [[ "${DELETE_REMOTE:-false}" != "true" || "${KEEP_REMOTE:-false}" == "true" ]]; then
  KEEP_REMOTE="true"
else
  KEEP_REMOTE="false"
fi
if [[ "$KEEP_REMOTE" != "true" ]]; then
  # provider 门:PR 查询通道不完整时(gh 不可用/非 GitHub 远端),无法排除远端分支还有在途 PR,
  # 远端一律保留——--force 只授权丢弃本地,本地授权不延伸到远端。
  PROVIDER_OK="$(jq -r .checks.providerOk "$COMMON_DIR"/cleanup-verdict2.json)"
  if [[ "$PROVIDER_OK" != "true" ]]; then
    echo "⚠️ PR 查询通道不完整,保留远程分支 $DELETED_BRANCH(--force 不延伸到远端)"
    KEEP_REMOTE="true"
  fi
fi
if [[ "$KEEP_REMOTE" != "true" ]]; then
  REMOTE_CANDIDATES=("$DELETED_BRANCH")
  # 仅当已合并 PR 的 head 与本地 V_HEAD 完全一致(本分支改名推送,非共享长期分支的祖先提交)
  # 且不属于受保护/长期分支名时,才把改名远端分支加入清理候选;随后仍须过下方 SHA 绑定门。
  if [[ -n "$MERGED_PR_BRANCH" && "$MERGED_PR_BRANCH" != "$DELETED_BRANCH" && -n "$MERGED_PR_HEAD" && "$MERGED_PR_HEAD" == "$V_HEAD" ]]; then
    case "$MERGED_PR_BRANCH" in
      main|master|"$BASE_BRANCH"|develop|dev|release/*|integration/*|hotfix/*) ;;
      *) REMOTE_CANDIDATES+=("$MERGED_PR_BRANCH") ;;
    esac
  fi
  REMOTE_FOUND="false"
  for R_BRANCH in "${REMOTE_CANDIDATES[@]}"; do
    REMOTE_SHA="$(git ls-remote --heads origin "$R_BRANCH" | cut -f1)"   # 取第一列;不要写 awk 的位置参数,skill 加载时会被调用参数替换
    if [[ -z "$REMOTE_SHA" ]]; then
      continue
    fi
    REMOTE_FOUND="true"
    if git merge-base --is-ancestor "$REMOTE_SHA" origin/main; then
      git push origin --delete "$R_BRANCH" 2>&1 | tail -1   # 远端 tip 已在 main,删除零丢失
    elif [[ -n "$MERGED_PR_HEAD" && "$REMOTE_SHA" == "$MERGED_PR_HEAD" ]]; then
      git push origin --delete "$R_BRANCH" 2>&1 | tail -1   # 远端 tip 就是已合并 PR 的 head(squash),删除零丢失
    else
      echo "⚠️ 远端 $R_BRANCH 的 tip($REMOTE_SHA)未在 origin/main 内、也不是已合并 PR 的 head(可能被推进过),保留远程分支——本地授权不推导远端可删"
    fi
  done
  if [[ "$REMOTE_FOUND" != "true" ]]; then
    echo "  远程分支已不存在(merge 时平台自动删除)"
  fi
fi
```

### Phase 5 分对象报告

三个对象**各自如实报告**，部分成功不得写「清理完成」：

```
分支清理结果
- worktree:      <已移除 <路径> / 本来就是普通 checkout / 保留(原因)>
- 本地分支:      <已删 <branch>@<sha8> / 保留(原因)>
- 远程分支:      <已删 / 平台已删 / 保留(SHA 绑定门拒绝|--keep-remote)>
当前分支: main(已 ff 到 origin/main)
部署: <可 deploy-live 提醒 / N/A>
```

全部三项都完成才可说「✅ 清理完成,可以安全关窗」。

## 不要做的事

- ❌ 绕过 guard 裁决删分支——一切删除只消费 guard 的 ALLOW
- ❌ `.worktree-keep` / locked 状态下删——**--force 也不可穿透**，先由用户手动移哨兵/unlock（第二道显式动作）
- ❌ 删有 open PR 的分支——先关闭或合并
- ❌ `worktree remove` 失败自动升级 `--force`
- ❌ 仅凭 PR=merged 就删——以 guard 的 commit 绑定判定（ancestor 或 PR head 覆盖 HEAD）为准
- ❌ guard 已 ALLOW 还停下来问用户要不要删——普通路径 ALLOW 即执行
- ❌ 本地授权推导远端可删——远端删除单独走 SHA 绑定门
- ❌ 本会话 EnterWorktree 建的 worktree 裸跑 `git worktree remove`——必须走 ExitWorktree(remove)
- ❌ 自动 `deploy live`

## 安全说明

- 普通路径删的永远是「内容已完整进入 origin/main（直接祖先，或随已合并 PR squash 进入）、且无任何在途/保护标记」的分支，删除零风险，不需要用户授权。
- `--force` 是唯一可能丢内容的路径：丢的是**本地** dirty/未合并 commit，需用户当次显式授权；它不放开哨兵、锁、在途 PR、远端删除四道门。
- PR 查询通道不可用（gh 未装、未登录、非 GitHub 远端）时普通路径 fail-closed——宁可让用户多确认一次，不做"查不到就当没有"。
- 存量批量清理（如 T7 台账的分批处置）也走本 skill 逐个执行，不要手工裸删。

## 与其他 skill 关系

| Skill | 用途 | 时机 |
|-------|------|------|
| `create-pr` | 拉分支 + draft | 新功能开始前 |
| `commit-github` | commit + push | 开发中，多次 |
| **`cleanup-branch`（本 skill）** | guard 裁决 → 删分支 + 回 main + 清工作树 | **远端 merge 之后**，收尾关窗 |
| `repo:worktrees`（mivo 仓内工具） | 只读巡检台账（人读/T7 依据） | 随时；其 removable 字段**不是**本 skill 的授权来源，guard 独立重验 |
