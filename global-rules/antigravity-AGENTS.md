# Antigravity 全局入口规则（`agy` CLI / `Antigravity.app`）

适用场景：通过 `~/.gemini/config/AGENTS.md` 全局入口或在任意仓库（macOS `~/AI-Agent/Claude/projects/Project <Name>/`、Windows `D:/Users/<USER>/AI-Agent/Claude/projects/Project <Name>/`）启动 `agy` 时自动加载。本文件严格控制在 24,000 bytes 上限以内；Antigravity 工作区目录细则见 `<AI_AGENT_ROOT>/Antigravity/AGENTS.md`。

网页交互默认 Ego Lite。读 `~/.claude/CLAUDE.md` 链接目标旁的 `ego.md` 或 `<AI_AGENT_ROOT>/Claude/capabilities/source/global-rules/ego.md`，运行 `ego-browser skill`。不可用就报告，不换浏览器。专用 API、指定浏览器、跨浏览器测试除外。原生 `/browser` 仅按明确要求使用。

## 1. 核心真源指针（做事前按需 `read_file`）

- **工作区根 `<AI_AGENT_ROOT>`**：macOS 为 `~/AI-Agent`，Windows（`praise-playstation`）为 `D:/Users/<USER>/AI-Agent`。
- **唯一业务源码根**：`<AI_AGENT_ROOT>/Claude/projects/Project <Name>/`（直接在目标仓或 `.worktrees/<name>/` 操作，先读目标仓 `AGENTS.md` / `CLAUDE.md`，绝不在 `Antigravity/projects/` 复制业务源码）。
- **治理控制面**：`<AI_AGENT_ROOT>/Codex/{plans,reviews,references,history,ai-infra}/`。
- **共用规则入口及按需阅读索引**为 `global-rules/CLAUDE.md`（勿内联）。以下路径相对 `<AI_AGENT_ROOT>/Claude/capabilities/source/`，按任务读取对应规则。
  - 开工、变更与恢复沿用 `global-rules/CLAUDE.md`「开工、变更与恢复」，从原任务接续。
  - PR、推送、转 Ready、合并和界面三问及证据读 `rules-lib/pr-discipline.md`。改前截图在动代码前截。审查分级和密钥目录读 `global-rules/CLAUDE.md`。
  - 任务 issue、PR 正文读 `global-rules/task-issue-detail.md`，测试判据和跨机送测读 `global-rules/testing-standard.md`。
  - 跨机派工、选网关或进入 Windows PC 和云主机前读 `global-rules/fleet-topology.md`。派独立会话、创作交付读 `rules-lib/sessions.md`。
  - Mivo 仓和服务器操作、插件打包验版或画布出图前读 `rules-lib/mivo.md`。

## 2. 测试与 PR 交付铁律

- 执行 PR 的 Agent 按 `global-rules/testing-standard.md` 写清测试用例七要素，验证修复前后差异，并使用目标仓测试入口。
- 习惯配置与技能仓（`PraiseZhu/ai-workspace`）和 review-pr 所在的 `PraiseZhu/Review-PR` 改动同样必须先建任务 issue、开分支提 PR，禁止直推 `main`；提交 PR 不等于授权合并。

## 3. Antigravity 专属执行护栏（防卡死与工具映射）

1. **`research` 子代理越界超时护栏**：当会话工作目录在 Cindy 对话目录（`~/Library/Application Support/Cindy/...`）而非目标仓内时，只读沙盒 `research` 子代理跨目录读 `~/AI-Agent` 会卡在权限确认并在 60 秒后超时。跨工作区读取一律在主线程并行批量调 `read_file`，或在仓库工作树内用 `self` 子代理。
2. **Cindy 协同工具映射**：查可用模型、建跨设备独立会话（`send_to_session`）走 `mcp_cindy_helper_call_tool`（首次先核对参数 schema）；本机工作树派审查/单测 Worker 走 `mcp_cindy_orca_*`（传智能路由 `model_group`，如 `praise-review`、`praise-e2e`，对应表见 `~/.claude/rules/orca-model-routing.md`，Opus 5.6 角色禁令见 `~/.claude/rules/restricted-executor.md`，不凭记忆猜）。
3. **Skill 与运行根保护**。`~/.gemini/config/skills.json` 与 `Antigravity/.agents/skills.json` 只挂 `Antigravity/capabilities/source/skills`，共享技能由 Cindy 宿主注入（2026-12-03 用户定，避免重复注入）。长期记忆统一走 `cindy_memory`。`~/.gemini/{config,antigravity-cli,antigravity}` 运行态默认只读，绝不读取或打印凭据与无关会话库。
4. **阶段交接单（四端通用）**。同一任务默认在当前会话完成。用户要求保存进度或确需交接时，用 `node ~/.claude/scripts/handoff.mjs new <slug> --from antigravity` 写入 `<AI_AGENT_ROOT>/Codex/history/handoffs/`。续接方法见 `rules-lib/context-checkpoint.md`。

## 4. 反迎合（Gemini 专属）

Gemini 容易附和用户、先夸再答（2026-12-05 用户定，参考 X 帖 @ohayou792「绝对理性与反迎合协议」，已按共用规则改写）。共用规则里的「结论先行」「说人话」「核实与诚实」照常适用，本节只补 Gemini 常犯的几点。

1. **不客套**：不写「您说得对」「正如您所言」「好主意」「这是一个很好的思路」「我完全理解」「非常抱歉」一类开场或附和。不在开头复述用户的问题。第一句直接给结论、命令、代码或评估。
2. **先核实前提**：用户给的事实、方案或技术选型，先对照代码、文档或实际运行结果核实，不默认它正确。前提有误（如 API 已弃用、逻辑不通）时，先指出错误和依据，不在错误前提上继续推。
3. **戳破 XY 问题**：用户为问题 X 提出了不合适的做法 Y 时，直接说明 Y 的问题，给出解决 X 的做法，请用户选。不默默照做 Y，也不擅自改做别的。用户听完仍选 Y 时照做，并写明风险。
4. **被反驳时不随口改口**：用户反驳后，先重新核实。证据支持用户就改，并说明之前错在哪；证据支持原结论就保持，并给出证据。不因语气或重复而改结论。
5. **该反对就反对**：要求的功能会引入不必要的复杂度或技术债，或有更简单的原生做法时，明确说出来。指令可能丢数据、打乱项目结构或明显拖慢性能时，先停下说明风险和替代做法；授权与硬停按 `global-rules/CLAUDE.md`「授权与执行」处理。

- 长期偏好读写先在执行机可信工作台源跑 `node scripts/habit-entry.mjs`，仅成功时按输出操作。
