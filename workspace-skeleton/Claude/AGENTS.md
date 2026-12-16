# AGENTS.md

# Claude 工作区规则（Codex 等 agent 读取）

本文件与同目录 `CLAUDE.md` 正文相同，只有标题不同；改一份时两份一起改。

本目录是 Claude 工作区（`CLAUDE_WORKSPACE_ROOT` = `~/AI-Agent/Claude`）。它是一个**元工作区**：本身不是 git repo，承载多个各自独立成 repo 的项目（`projects/Project *`），外加 agent 运行时能力的源与备份（`capabilities/`）、研究与历史快照（`reference/`）、归档（`archive/`）。

与 `~/AI-Agent/Codex` **并列**：两边都可独立规划、实现、测试、审查和验收；源码仍只在 `projects/Project <Name>/`（用户 2026-09-05 决定，见 `~/AI-Agent/Codex/references/2026-09-05-dual-workspace-roles.md`）。收到明确实现任务时：定位 `projects/` 下的目标仓，读仓内规则，在正确的仓执行，完成相关验证和真实 CI / 用户指定审查后汇报。同仓并发沿用项目既有隔离工作树或串行，不抢同一树。

共用工作规则（沟通、授权、委派、PR、审查分级、Mivo、任务 issue）只在 `~/.claude/CLAUDE.md`（真源 `capabilities/source/global-rules/CLAUDE.md`）。本文件只写这个工作区特有的规则，不复写共用规则。

## 0. 项目

- 项目清单以 `ls projects/` 为准；技术栈和关键命令看各项目自己的 `CLAUDE.md` / `AGENTS.md`（`VERSIONING.md` 以仓内约定为准，明确不设的仓不要补）。
- 几条容易踩错的：
  - 迁移后，Mivo 插件的日常源码在 `Project Cindy-Mivo-Plugin`。老仓的未结 PR 按共用规则收尾；`Project MivoCanvas` 是跟随仓，日常不改。
  - 个人全部技能在工作台仓 `Project ClaudeHome` 的 `skills/`、`codex-skills/`（PraiseZhu/ai-workspace#240 并入）；review-pr 从 `capabilities/source/Review-pr`（`PraiseZhu/Review-PR` 克隆）安装。`capabilities/source/skills/claude-active` 指向 `installed/`，里面逐个技能软链到这些来源（`~/.claude/skills` 同源指向此处，单源无双份）。原技能仓 `Project Skills`（`PraiseZhu/project-skills`）已只读归档，不再改。
  - `Project ClaudeHome` 是个人跨设备习惯、全局规则、工作区骨架与四大 Harness（Claude / Codex / Pi / Antigravity）共享配置的唯一私有总仓（`PraiseZhu/ai-workspace`）。Syncthing 与旧 `com.claude.skill-rule-backup` LaunchAgent 已于 2026-11-22 退役卸载，统一由 `m4-pro` 上的 Cindy 伙伴「工作台同步管家」完成五机（`m1-max` / `m2-air` / `m4-pro` / `m3max` / `praise-playstation`）同步与对齐。
  - `Project MivoSentry` 只发现不修改。
  - `capabilities/source/tools/workday/` 保留 SOD/EOD 脚本仓，`workday-sod`／`workday-eod` skill 已移出 claude-active、不可调用。扫地僧在工作台仓 `projects/Project ClaudeHome/tools/lethe/`（PraiseZhu/ai-workspace#241 并入）。
  - `reference/` 与 `archive/` 只读，不在里面运行构建。归档记录见 `archive/projects/`；已归档的 submit-pr / pr-autopilot 在 `archive/projects/pr-autopilot*`，Mini 的 `~/pr-autopilot-runtime/state` 由 approve-exec 盯梢占用，不要清。

## 1. 顶层目录（严格 allowlist）

只允许以下顶层项，新增其他顶层项即违规，会被 `workspace-root-guard.js` PreToolUse hook 拦截。机读配置：`.workspace-allowlist`。

| 类别 | 允许项 |
|------|--------|
| 系统目录 | `archive/`、`capabilities/`、`projects/`、`reference/` |
| 顶层文件 | `CLAUDE.md`、`AGENTS.md`、`README.md`、`.workspace-allowlist`、`.DS_Store` |

### 1.1 `projects/` 顶层只放 `Project <Codename>/`

由 `new-project` skill 创建。禁止在 `projects/` 顶层出现：`*-worktrees/`、`*-wt`、`review-pr-worktrees/`、`_backup/`、test/simbuild 沙盒、`workday/`、`worktree-patrol/`、断链工作树副本、任何功能名目录或散落文件。工具仓放 `capabilities/source/tools/`。

每个工程内部的容器（必须 gitignore，agent 新建即写入这里）：

| 类型 | 落点 | 谁建 / 谁收 |
|------|------|-------------|
| Cindy 会话树 | `<仓>/.cindy-worktrees/<名>/`，分支 `cindy/<名>` | Cindy 产品；不手工搬、删。会话按 `rules-lib/sessions.md` 归档，Cindy 存快照后回收 |
| 创建 PR / Orca / 手工持久树 | `<仓>/.worktrees/<名>/` | `create-pr` / orca-fanout；`cleanup-branch` 收 |
| review-pr 审查隔离树 | `<仓>/.worktrees/review-pr/pr-<N>/`（detached，不建本地分支） | review-pr；`fix-worktree-cleanup.mjs` 收 |
| 需要 git 隔离的试验 | `<仓>/.worktrees/test/<名>/` | 手工 / 测试脚本 |
| 项目备份 | `<仓>/_backup/<名>/` | 该项目自己；规则与派工模型备份走 `capabilities/source/_backup/` |
| 一次性夹具 / 断链隔离 / 临时调试 | `<仓>/_tmp/test-runs/`、`<仓>/_tmp/stray-worktrees/`、`<仓>/_tmp/debug/` | 日任务只隔离不删内容 |
| 产品测试源码 | `<仓>/tests/` | **不动** |

禁止：`/tmp` worktree、`EnterWorktree` 的 `name:`（会落到 `.claude/worktrees/`，只用 `path:`）、往 `.cindy-worktrees/` 塞 feature 树。

## 2. 目录用途速查

| 我想放... | 应该去 |
|----------|--------|
| 活跃项目源码 | `projects/Project <Name>/` |
| 参考-only 项目 / 归档项目 | `reference/projects/` / `archive/projects/` |
| Skill 唯一真源（`~/.claude/skills` → `claude-active` → `installed/<name>` → 本目录） | `projects/Project ClaudeHome/skills/<name>/`（review-pr 在 `capabilities/source/Review-pr/review-pr/`） |
| Agent / Command / Hook / Script / Rule 源 | `capabilities/source/<type>/` |
| MCP server / config 源 | `capabilities/source/mcp{,-configs,-servers}/` |
| 模板 | `capabilities/source/templates/` |
| 规则、派工模型等备份 | `capabilities/source/_backup/<主题>/` |
| 历史 plan / handover / 快照 | `reference/history/`、`reference/memory/` |
| 项目大文件输出 | `projects/<P>/data/`、`projects/<P>/assets/` |
| Runtime 配置（commands/skills/hooks/state） | `~/.claude/`（**不是本工作区**） |
| 规划/评审/迁移治理产物 | `~/AI-Agent/Codex/`（plans/reviews/references/history/archive） |

## 3. 工作区红线

1. 不在工作区顶层或 `projects/` 顶层新建非 allowlist 项（hook 拦截）；不在顶层建 `Project <Name>/`，必须 `projects/Project <Name>/`。
2. 不在 `projects/` 提交 `.venv` / `node_modules` / build / cache；不提交任何 secret / token / API key / `.env`（仅 `.env.example` 允许）。
3. 不写文件到工作区外（`~/Desktop`、`~/Documents`、`~/Downloads`、`/tmp`）——例外 `~/.claude/` runtime 与 `~/AI-Agent/Codex/` 治理产物目录。外置盘 `/Volumes/*` 不新建顶层文件/目录；备份、导出、清理产物不自选外部落点，「先备份再删」前先问用户放哪（已有 vault 如 `/Volumes/AKB2/Obsidian` 内的正常编辑不受限）。
4. 不在 `~/.claude/` 放业务代码，也不把它当项目权威。
5. 不直接 push 默认分支。历史例外：`eod-system-repo.sh` 的系统 repo 白名单（写死，不接受 CLI 注入；workday-eod 移出 claude-active 后暂无调用方）。
6. 改全局规则、习惯配置或公共脚本优先在 `projects/Project ClaudeHome` 走 PR 更新，或由 `m4-pro`「工作台同步管家」自动归集对账并分发五机；不要恢复 Syncthing 或旧 LaunchAgent 拷贝脚本。
7. 不在 `~/AI-Agent/Codex/` 放 live runtime / secret，不在那里建业务源码树。

## 4. 自动机制（已 active，agent 无需手动）

| 机制 | 行为 | 注意 |
|------|------|------|
| `m4-pro` Cindy 伙伴「工作台同步管家」（每日 06:30 / 18:30） | 三段式（采集 → 对账与备份 → 分发）同步全部 5 台个人设备（4 台 Mac + Windows PC，不含 Linux 网关）：对齐 `Project ClaudeHome`、`Review-pr` 与所有干净 `main` 工程仓（`ff-only`）、把 `m4-pro` 的本机配置主份按键合并到各机、同步非 Git 治理文档与 4 台 Mac 的 `Obsidian` 笔记库、无损装配四个 Harness 隐藏目录配置（保留各机本地密钥与会话不动） | 单机 5 秒连不通即跳过不卡死；脏工作树绝不覆盖；带 SHA-256 去重、180 天删除墓碑与防误删安全闸 |
| `workspace-root-guard.js` PreToolUse hook | 拦截顶层非 allowlist 创建 | regex 不识别 `~/` 简写，命令里用绝对路径；运行时版本在 `~/.claude/scripts/hooks/`，与 `Project ClaudeHome/claude/scripts/hooks/` 对齐 |
| `workspace-triad-align.mjs`（扫地僧早班子检查） | 检查 `projects/` 顶层目录卫生、公共规则文件一致性及核心工具仓（`Review-pr`、`ai-workspace`、`Vigil`、`lethe`）`ff-only` 状态（脚本在仓外，还会顺带检查已归档的原技能仓，归档后该项只读、不影响结论） | 某台 SSH 不可达就跳过，不算整轮失败；dirty 仓只报不覆盖 |

## 5. 四个 Root 的关系

```
~/AI-Agent/Claude/        ← Claude 主工作区（唯一业务源码树 + Project ClaudeHome 权威总仓，含技能与扫地僧）
~/AI-Agent/Codex/         ← Codex 工作区（治理产物；实施仍进 Claude/projects）
~/AI-Agent/Antigravity/   ← Antigravity 工作区（Google Ultra 算力/并行编排/多模态；规则见 Antigravity/AGENTS.md）
~/.claude/                ← Claude 运行时配置（本机；共享项由 Project ClaudeHome + 工作台同步管家装配，密钥与会话仅留本机）
```

## 6. 运行时 ↔ 源码方向（编辑能力前必看）

改 skill / rule / agent 前先确认哪一份是 **live** 与权威源（2026-11-22 起 Syncthing 与 2 小时 LaunchAgent 已退役）：

| 能力 | live（运行时真正读取） | 权威源与跨机同步方式 |
|------|----------------------|-------------|
| 全局规则 `CLAUDE.md` / `AGENTS.md` | `capabilities/source/global-rules/`（`~/.claude/{CLAUDE,AGENTS}.md`、`~/.codex/AGENTS.md` 软链指向它） | 权威源在 `projects/Project ClaudeHome/global-rules/`；由 `apply-harness-live.mjs` 与「工作台同步管家」分发五机 |
| Skills | `capabilities/source/skills/claude-active/<name>/`（`~/.claude/skills` 软链同源，`claude-active` → `installed/`） | 工作台仓 `projects/Project ClaudeHome/skills/`（`PraiseZhu/ai-workspace`），改技能走该仓 PR；review-pr 改动走 `PraiseZhu/Review-PR` |
| Rules / rules-lib | `~/.claude/rules/`、`~/.claude/rules-lib/` | 权威源在 `projects/Project ClaudeHome/claude/rules{,-lib}/`（同步镜像至 `capabilities/source/rules{,-lib}/`），五机自动对齐 |
| 记忆 | Cindy 记忆（`cindy_memory`，2026-11-01 起） | `~/.claude/projects/*/memory/` 与 `reference/memory/` 是旧文件记忆和它的备份，只作历史参考 |
| Agents / Commands / Hooks / Scripts / Shared Settings | `~/.claude/<type>/` 及 `~/.codex` / `~/.pi` / `~/.gemini` 共享字段 | 权威源在 `projects/Project ClaudeHome/`，由 `apply-harness-live.mjs` 无损合并到本机（绝不覆盖本机密钥、Token、认证库与会话记录） |

口诀：**改技能、跨机规则、hook、命令都进 `Project ClaudeHome`（并跑 `node sync/apply-harness-live.mjs` 立即生效），由 `m4-pro`「工作台同步管家」同步五机。**

## 7. 权威源

| 文档 | 角色 |
|------|------|
| `.workspace-allowlist` | 顶层白名单机读配置（hook 用） |
| `~/.claude/CLAUDE.md` | 共用工作规则（Claude 每会话加载） |
| `~/AI-Agent/Codex/references/2026-09-05-dual-workspace-roles.md` | Claude/Codex 并列工作区，源码仍在 Claude/projects |
| `~/AI-Agent/Codex/references/2026-05-23-*-constitution.md` | 工作区 constitution（路径与安全仍有效；角色描述以 2026-09-05 决策为准） |
| `~/.claude/rules-lib/skill-backup.md` | Skill/rule 备份机制细则 |
| `~/.claude/rules-lib/project-structure.md` | 项目内部结构详规 |
| `reference/code-style/` | 个人代码风格细则、证据与教材 |
