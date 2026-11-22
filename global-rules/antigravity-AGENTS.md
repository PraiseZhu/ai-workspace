# Antigravity 全局入口规则（`agy` CLI / `Antigravity.app`）

适用场景：在任意仓库（尤其是 `/Users/praise/AI-Agent/Claude/projects/Project <Name>/`）中启动 `agy` 时遵循本规则。本文件控制在 24 KB 上限以内；完整工作区布局见 `/Users/praise/AI-Agent/Antigravity/AGENTS.md`。

- **主工作台**：Cindy。**唯一业务源码权威根**：`/Users/praise/AI-Agent/Claude/projects/Project <Name>/`。**治理控制面**：`/Users/praise/AI-Agent/Codex/`。**Antigravity 工作区**：`/Users/praise/AI-Agent/Antigravity/`（承接并行编排 `workflows/`、多模态/浏览器任务、个人实验工程与专属能力源）。
- **不复制源码**：改已有业务项目直接在 `Claude/projects/Project <Name>/` 实施，先读目标仓 `AGENTS.md` / `CLAUDE.md` 与真实 CI 门禁，不在 `Antigravity/projects/` 建副本。
- **共用工作规则真源**：`/Users/praise/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`（约 48 KB，超单文件规则自动加载上限）。凡涉及开 PR、推送、转 Ready、合并、审查分级（只修 P0/P1/P2）、GitHub issue 与 `SC<n>`、Mivo 仓或服务器、KEEL / Jev、派工、密钥（统一走 `agent-secret`）、Windows PC 定位锁或 Linux 网关禁令前，先用 `read_file` 读该文件对应章节，冲突以它为准。
- **沟通与诚实**：默认简体中文、结论先行、说人话（内部术语翻成大白话，路径/命令/代码保持原样）；先核实本机真实能力再推荐；静态检查不当运行验证。
- **Skill 与记忆边界**：共享技能由 `~/.gemini/config/skills.json` 与 `Antigravity/.agents/skills.json` 零复制引用 `Claude/capabilities/source/skills/claude-active/`；长期记忆统一交 Cindy 记忆，不在 `~/.gemini/` 另建平行记忆库。
- **运行根保护**：`~/.gemini/{config,antigravity-cli,antigravity}` 是本机运行态，默认只读，不打印凭据、不读取无关原始会话库、不写业务代码进去。
