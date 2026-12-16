---
name: commit-github
description: 提交当前项目改动并推送到 GitHub（手动触发 + 三道闸 + 当次授权执行，已覆盖授权不重复确认）。触发词：提交代码 github、commit github、提交 github。
category: workflow
priority: high
tools_used:
  - Bash
  - Read
project: global
---

# commit-github 提交流程

> **前置必读**：执行前先 `Read $HOME/.claude/rules-lib/project-versioning.md`（lazy rule，不自动注入）
> 配套 skill：`new-project`（创建项目时配齐 git/.gitignore/VERSIONING.md）

## 触发条件

用户喊：`提交代码 github`、`commit github`、`提交 github`

## 行为

- **提交范围**：仅提交当前 cwd 所在的项目（向上查找最近的 `Project */` 目录），不扫描所有项目
- **自动推送**：commit 成功后自动 `git push` 到已配置的 remote（GitHub）
- 如需批量提交所有项目，用户需显式说"提交所有项目"，走脚本 `commit-all-projects.sh`

## 提交信息硬规则（MANDATORY）

**每条 commit message 必须满足，违反不得提交：**

1. **中文** —— 面向人读的正文用中文（type 前缀如 `feat`/`fix`、路径、命令、字段 key 保持英文）。
2. **言简意赅** —— 一两句话说清，不堆术语、不写流水账。
3. **写用户视角的功能** —— 说"用户能多做什么 / 哪里变好 / 修了什么影响使用的问题"，**不是**"改了哪个函数/文件/变量"。
   - ✅ `feat: 新增 /gd-review 一个命令直接审代码+结果，自动识别不用手选`
   - ❌ `refactor: 调整 run_review_subcommand 分支与 router 映射`（实现视角，用户看不懂）
4. **纯内部改动如实标注** —— 确实对用户无感（重构/依赖/测试）→ 用 `chore:`/`refactor:`/`test:` 前缀 + 一句话说清是内部改动，不硬编不存在的"功能价值"。

## 执行流程

### 步骤 1：确定当前项目

根据 cwd 向上查找 `Project */` 目录。不在任何项目目录内则报错退出。

再看当前分支：在 `main` / `master` 上、而且这个仓规定改动走 PR（如 Mivo 仓、skill 仓），就停下，先开分支再提交，不往默认分支推。

### 步骤 2：dry-run 预览

```bash
~/.claude/scripts/commit-project.sh --dry-run
```

输出：项目名 | 改动数 | 仓库大小

### 步骤 3：确认门（已覆盖授权不重复问）

先展示 dry-run。当前任务已用触发词明确要求「提交代码 github / commit github / 提交 github」，且 dry-run 范围仍是当前项目、三道闸未跳过时：**不要再问「确认提交吗」**，按「提交信息硬规则」拟 message（用户已给自定义 message 则用之）并进入步骤 4。同一任务内该授权可沿用，不按每条消息重置。

仍须停下问的情况（只问缺的那一项）：

- 当前任务没有提交/推送授权（例如只说了修复、没说提交）
- dry-run 暴露范围扩大到其他仓、意外文件或闸门跳过项
- 用户给的 message 违反硬规则，需要重写

EOD/SOD 或其他流程不得借本 skill 自动提交。未授权的发布、force push、改 CI 仍按 `autonomous-execution` 硬停。

### 步骤 4：提交 + 推送

`commit-project.sh` 会在提交成功后立刻自动推送；**在调用脚本之前**必须先显式设置并核对作者与提交者身份（个人 GitHub 仓固定使用 `PraiseZhu <290989140+PraiseZhu@users.noreply.github.com>`，严禁写入公司邮箱）：

```bash
export GIT_AUTHOR_NAME="PraiseZhu"
export GIT_AUTHOR_EMAIL="290989140+PraiseZhu@users.noreply.github.com"
export GIT_COMMITTER_NAME="PraiseZhu"
export GIT_COMMITTER_EMAIL="290989140+PraiseZhu@users.noreply.github.com"
printf "%s <%s> | %s <%s>\n" "$GIT_AUTHOR_NAME" "$GIT_AUTHOR_EMAIL" "$GIT_COMMITTER_NAME" "$GIT_COMMITTER_EMAIL"
~/.claude/scripts/commit-project.sh --message "<message>"
```

脚本内部调 `git-safe-commit.sh` 执行三道闸，通过后 commit + 自动 push 到 remote。

三道闸：

1. **闸 1 文件名排除**：跳过 `.env*` / `*.key` / `*.pem` / `credentials*` / `*secret*.{json,yaml,yml,toml}` / `*.token.json` / `*.auth.json` / `id_rsa*`
2. **闸 2 内容 secret 扫描**：grep AWS / OpenAI sk- / GitHub PAT / JWT / RSA 私钥 / 通用 api_key 模式 — 命中即整个项目跳过
3. **闸 3 文件量阈值**：>500 文件 → 跳过 + 警告"请人工审 .gitignore"

### 步骤 5：报告

展示 commit hash + push 结果。如有跳过项，附带原因。

## ⚠️ git 作者归属提醒

`git-safe-commit.sh` 通过 `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_NAME` / `GIT_COMMITTER_EMAIL` 环境变量设置提交身份（优先于仓库级 `git config`）；部分未同步到最新版的本机脚本或旧配置仍可能默认写入公司邮箱。因为 `commit-project.sh` 会在提交成功后立刻推送，**必须**在调用提交脚本前就显式设置并核对这四个环境变量为个人身份（`PraiseZhu <290989140+PraiseZhu@users.noreply.github.com>`，或目标仓明确指定的身份），不得把核对推迟到脚本执行之后；若手动分步执行 `git commit` 与 `git push`，同样须在 `git push` 前用 `git log -1 --format="%an <%ae> | %cn <%ce>"` 复核。

## 批量提交所有项目

仅当用户显式说"提交所有项目"时：

```bash
~/.claude/scripts/commit-all-projects.sh --dry-run
~/.claude/scripts/commit-all-projects.sh --message "<message>"
```

批量模式不自动 push，需用户逐个确认或手动 push。

## 退出码语义

| rc | 含义 |
|----|------|
| 0  | 已提交（+已推送） |
| 1  | 错误（git 命令失败、index.lock 锁住等）|
| 2  | 跳过（闸 2：secret 命中） |
| 3  | 跳过（闸 3：文件量 >500） |
| 4  | 无改动 |
| 5  | 跳过（用户决定） |

## 不要做的事

- 不要跳过 dry-run 直接 commit
- 不要在跳过项目时自动尝试"修复" — 如 secret 命中，不要自己改 .gitignore，让用户决定
- 不要在 EOD/SOD 自动调用本 skill（详见 `rules-lib/project-versioning.md` 第 10 节）

## 与现有命令的关系

- `commit-all-projects.sh`：批量提交所有项目（保留，需显式调用）
- `/projects`：只读列项目，不冲突
- `/prp-commit`：单项目 smart commit，不冲突
- `pre-bash-commit-quality.js` hook：会在 git commit 命令本身上做二次检查（双重保护）
- `new-project` skill：配套 — 新建项目自动配齐 git/VERSIONING.md
