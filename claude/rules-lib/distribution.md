# 目录与规则分发

- Claude、Codex、Antigravity 是平级工作入口。业务源码统一在 `~/AI-Agent/Claude/projects/Project <Name>/`；参考项目放 `reference/projects/`，归档放 `archive/projects/`。Claude 工作区文件按 `rules/workspace-structure.md` 放；治理计划、审查、决策和 AI-infra 产物放 `~/AI-Agent/Codex/`；并行编排与多模态工作放 `~/AI-Agent/Antigravity/`。不迁移或复制业务源码，不建 `Codex/projects` 或业务副本，不把运行态或密钥放进治理目录。
- 运行根（`~/.claude`、`~/.codex`、`~/.pi`、`~/.gemini`）的修改需要对应授权；`~/.claude/plugins/` 由 `claude plugin install` 管理。项目规则只在自身范围细化本文件，不突破平台指令、运行根保护或明确批准门。

## 文件类型 → 目标目录速查

> 下表已与白名单对齐（2026-08-01 修正：旧版推荐的 `images/` `docs/` `scripts/` `bin/` `_tmp/` 都**不在**白名单里，照旧版做一定被拦）。

| 类型 | 目标目录 |
|------|---------|
| 图片/视频 (`*.png/jpg/mp4/mov`) | `projects/<project>/assets/` |
| 项目文档 (`*.md`) | `projects/<project>/docs/` |
| 研究/历史/参考资料 | `reference/`（如 `reference/history/`、`reference/memory/`） |
| 配置 (`*.json/yaml/toml`) | `projects/<project>/config/` |
| 脚本 (`*.sh/py/mjs`) | `capabilities/source/scripts/` 或 `projects/<project>/scripts/` |
| Skill / Agent / Hook / Rule 源 | `capabilities/source/<type>/` |
| 数据 (`*.csv/jsonl/sqlite`) | `projects/<project>/data/` |
| 临时调试文件 | `projects/<project>/_tmp/debug/`（**项目内**，不是工作区根级） |
| 项目 git 工作树 | `projects/<project>/.worktrees/`（Cindy 会话树用 `.cindy-worktrees/`；禁止 `projects/*-worktrees/`） |
| 工具仓（workday / worktree-patrol） | `capabilities/source/tools/<name>/`（禁止占 `projects/` 顶层） |
| 个人技能唯一总仓 | `projects/Project Skills/skills/<skill>/`（`capabilities/source/skills/claude-active` 软链指向此处，单源无双份） |
| 已归档 submit-pr / pr-autopilot | `archive/projects/pr-autopilot/`（工程仓）与 `archive/projects/pr-autopilot-live/`（原 live clone）。Mini 盯梢名册仍用 `~/pr-autopilot-runtime/state`（approve-exec 占用，不要当 skill runtime 清掉） |
| 归档 | `archive/projects/` |
| 新项目 | `new-project` skill → `projects/Project <Codename>/`（**不是**根级 `Project <Name>/`） |

## 违规会被 hook 拦截

`workspace-root-guard.js`（PreToolUse，拦 Write/Edit/MultiEdit/NotebookEdit/Bash）。
回归测试：`node ~/AI-Agent/Claude/capabilities/source/hooks/workspace-root-guard.test.mjs`（条数以输出为准）。注意：settings.json 注册的运行时版本在 `~/.claude/scripts/hooks/`，与源码版 `capabilities/source/hooks/` 不一定相同；改 hook 后两边都要核对。

绕过：`WORKSPACE_GUARD_OVERRIDE=1`（另接受 `CLAUDE_SKILL_BYPASS_ROOT` / `CLAUDE_INTERNAL_BYPASS`）。

### 已知局限（如实声明）

Write/Edit 侧判定可靠（结构化 `file_path`）。Bash 侧是字符串扫描，两个方向都不完备：

- **漏**：变量拼路径（`D=~/AI-Agent; mkdir $D/x`）、`$(...)` 拼接、`python -c "open(...,'w')"` 这类解释器内写入，测不到。
- **假阳性**：命令文本里**提及** `~/AI-Agent/<不存在的顶层项>` 且命令带写动词/重定向时会被拦，即使那个路径只是文档里的例子。遇到就加 `WORKSPACE_GUARD_OVERRIDE=1`，或把路径写成描述性形式（`<AI-Agent 根>/xxx`）。

## 五机同步与链接（m1-max / m2-air / m4-pro / m3max / praise-playstation，2026-11-22 更新）

Syncthing 与旧 `com.claude.skill-rule-backup` LaunchAgent 已于 2026-11-22 在全部设备退役卸载，严禁重新创建 `.stfolder`、`.stignore` 或恢复 Syncthing。

跨设备工作习惯与工作区由 `m4-pro` 上的 Cindy 伙伴**「工作台同步管家」**（每日 06:30 / 18:30，三段式「采集 → 对账与备份 → 分发」）统一同步全部 5 台个人设备（Linux 网关只装配服务账号的规则与技能，见下方）：

| 内容类别 | 权威真源 | 本机挂载 / 同步方式 |
|------|------|------|
| 全部共享技能 + Codex 技能备份 | `~/AI-Agent/Claude/projects/Project Skills/`（`PraiseZhu/project-skills`） | `~/.claude/skills` → `claude-active` → `Project Skills/skills`；`~/.agents/skills/*` 逐项软链。`~/.gemini/config/skills.json` 与 `Antigravity/.agents/skills.json` 只挂 `Antigravity/capabilities/source/skills`，共享技能由 Cindy 宿主注入（2026-12-03 用户定，避免重复注入） |
| 全局规则（`CLAUDE.md`、`{claude,codex,pi,antigravity,devin}-AGENTS.md`、`task-issue-detail.md`、`fleet-topology.md`、`testing-standard.md`） | `~/AI-Agent/Claude/projects/Project ClaudeHome/global-rules/`（`PraiseZhu/ai-workspace`） | 同步至 `capabilities/source/global-rules/`，`~/.claude/{CLAUDE,AGENTS}.md`、`~/.codex/AGENTS.md`、`~/.pi/agent/AGENTS.md`、`~/.gemini/config/AGENTS.md`（附 `GEMINI.md` 指针）指向同一真源 |
| Claude 规则、hooks、scripts、agents、commands 与四个 Harness 共享配置 | `~/AI-Agent/Claude/projects/Project ClaudeHome/` | 由 `sync/apply-harness-live.mjs` 幂等装配到 `~/.claude/`、`~/.codex/`、`~/.pi/`、`~/.gemini/`（仅合并共享配置项，本机密钥、`env`、认证与会话记录绝不触碰） |
| 独立 Git 业务工程与工具仓（`projects/Project *`、`capabilities/source/tools/*`） | 各自 Git 远端 | 各机独立 clone；干净 `main` 分支由「工作台同步管家」自动 `git pull --ff-only`（Windows 无 GitHub 登录的私有仓由 `m4-pro` 推送增量 `git bundle`），脏工作树绝不覆盖 |
| 非 Git 治理文档（`Codex/`、`Antigravity/` 轻量配置）与 4 台 Mac 的 `Obsidian` 笔记库 | 五机双向增量（按 SHA-256 指纹去重、180 天删除墓碑与固定顺位 `m1-max > m2-air > m4-pro > m3max > praise-playstation` 仲裁，冲突双版本留档） | 由「工作台同步管家」自动增量分发，不拷 `.git`、依赖、构建产物、工作树与 `_tmp/` |

网关规则与技能装配、执行器分发和补推步骤见 `global-rules/fleet-topology.md`「跨机连接、密码箱与同步约定」。修改共用规则后，交付时注明哪些设备尚未同步。
