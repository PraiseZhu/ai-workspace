---
name: new-project
description: 创建新项目（带 git/CLAUDE.md/.gitignore/VERSIONING.md 完整版本管理规范）。触发词：新建项目、开个新项目、建个项目、建个 Project、new project、create project、init project。
category: workflow
priority: high
tools_used:
  - Read
  - Write
  - Bash
project: global
---

# new-project 新建项目流程

> **前置必读**（按顺序 Read 两条 lazy rules）：
> 1. `Read $HOME/.claude/rules-lib/project-structure.md` — 项目目录约定
> 2. `Read $HOME/.claude/rules-lib/project-versioning.md` — git + .gitignore + VERSIONING.md 规范
> 所有新项目必经此 skill。

## 触发条件

用户喊：`新建项目`、`开个新项目`、`建个项目`、`建个 Project XXX`、`new project`、`create project`、`init project`

## 执行流程

### 步骤 1：交互获取参数

向用户询问以下三项（一次性问完，可同步多个问题）：

1. **Codename**（项目代号）：单字或两字，Title Case，避免暴露内容
   - 好例子：`Sentinel`、`Aurora`、`Kai`
   - 坏例子：`Chat Bot`、`My Dashboard`
2. **Tech**（技术栈）：选项 `python` / `node` / `go` / `rust` / `generic`
3. **Desc**（一句话描述）：项目目标，进 CLAUDE.md

### 步骤 2：调用 init 脚本

```bash
~/.claude/scripts/new-project-init.sh \
  --codename "<Codename>" \
  --tech "<python|node|go|rust|generic>" \
  --desc "<一句话描述>"
```

脚本是**原子操作**：除步骤 8（GitHub 建仓）软失败外，任意步骤失败 → 自动 `rm -rf` 项目 + jq 还原 registry。步骤 8 失败只跳过远端建仓，不回滚本地项目。

### 步骤 3：输出验证报告

脚本完成后，向用户输出：

```
✅ Project <Codename> 已创建

路径：~/AI-Agent/Claude/projects/Project <Codename>/

已生成：
- ✓ git 仓库（初始 commit）
- ✓ .gitignore（<tech> 模板）
- ✓ CLAUDE.md
- ✓ VERSIONING.md
- ✓ history/checkpoints/, history/daily/
- GitHub 仓库 / remote / push：按脚本实际输出报告（✅ 已创建并推送；⚠️ 远端失败但本地项目已就绪；ℹ️ gh 未装跳过远端）
- 注：默认建到 PraiseZhu 个人 GitHub 仓（私有），可用 `NEW_PROJECT_GITHUB_OWNER=<owner>` 环境变量覆盖
- ✓ 注册到 registry.json

下一步：
- 用 cd 进入项目目录开始开发
- 改完代码喊"提交代码"触发当前项目 commit + push
```

如果脚本输出错误，**不要重试** — 报告错误给用户，等指示。

## 不要做的事

- ❌ 不要手工 `mkdir` + `git init` + `cat > CLAUDE.md`（会漏 VERSIONING.md / registry 注册）
- ❌ 不要在 vault 内或其他非 iCloud 工作区创建项目
- ❌ 不要跳过 codename 询问（脚本要求必填）
- ❌ 不要在脚本失败后手工补救 — 让脚本回滚

## 与现有命令的关系

- `/projects` 命令：列项目（只读）— 不冲突
- `/prp-commit` 命令：单项目 smart commit — 不冲突
- `~/.claude/scripts/commit-all-projects.sh`（触发词「提交所有项目」，先 dry-run）：批量 commit 所有 Project*/ — 配套使用；单个项目说「提交代码」走当前仓本地提交流程（不 push）

## 与跨机同步的关系

每日自动跨机同步（`m4-pro` 同步管家）**不会自动 commit 新项目**（dirty 仓自动跳过保留本地改动）。详见 `~/.claude/rules-lib/project-versioning.md`。
