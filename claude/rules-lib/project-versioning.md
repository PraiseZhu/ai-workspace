# Project Versioning（全局版本管理规范）

> 适用范围：`/Users/praise/AI-Agent/Claude/projects/Project */` 下所有独立项目
> 项目级实例：仓内已有的 `VERSIONING.md` 是本规范的实例化。项目明确不设 VERSIONING.md 时，以该仓约定为准，不批量补文件。
> 关联入口：`new-project`（创建）、仓内本地提交流程、`commit-all-projects.sh`（明确的批量提交）、`commit-github`（明确要求 GitHub 提交推送）。不调用不存在的 `commit-projects` Skill。

## 1. 核心原则

| 原则 | 说明 |
|------|------|
| **手动触发** | 所有 commit 由用户主动触发，无 hook 自动 commit |
| **本地优先** | 默认只 commit 不 push。明确的 GitHub 提交推送请求按 `commit-github` 当次授权执行 |
| **三道闸** | 文件名排除 + 内容 secret 扫描 + 文件量阈值 |
| **同步目录单设备** | 任一时刻只能在一台设备做 git 操作 |

## 2. 项目必备文件

每个 `Project*/` 默认包含：

- `.git/`（git 已初始化）
- `.gitignore`（含敏感数据 + ECC + macOS + IDE 排除）
- `CLAUDE.md`（项目指引）
- `VERSIONING.md`（本规范的实例化；**仓内明确不设者除外**，例如 Mivo Canvas-Plugin 版本随 Cindy 插件包走）
- `README.md`（用户向项目说明）

新项目通过 `new-project` skill 自动配齐。现有项目不要为满足本总则批量补 VERSIONING.md；仓内另有版本/发布约定时服从仓内约定。

## 3. 提交流程

触发与授权边界见 `rules/skill-trigger-scan.md`、`rules-lib/skill-trigger-detail.md` 与 `commit-github` 技能；批量提交使用 `~/.claude/scripts/commit-all-projects.sh --dry-run` 预览确认，提交三道闸由 `git-safe-commit.sh` 与 pre-commit 钩子执行。

## 4. .gitignore 必含项

| 类别 | 模式 |
|------|------|
| 敏感数据 | `.env*`、`*.key`、`*.pem`、`credentials/`、`*.token.json`、`.auth.json` |
| ECC 会话 | `history/checkpoints/`、`history/daily/`、`.claude/` |
| macOS / iCloud | `.DS_Store`、`*.icloud`、`*.swp` |
| IDE | `.idea/`、`.vscode/` |
| 语言特定 | python: `venv/` `__pycache__/`；node: `node_modules/`；go: `vendor/`；rust: `target/` |

## 5. 提交格式、分支与 Push 策略

提交格式见 `rules-lib/common/git-workflow.md`；push 授权见 `rules/autonomous-execution.md` 与 `rules/pr-submit-gate.md`。
