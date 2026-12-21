# Devin 本机入口（Devin.app / Devin CLI）

共用工作规则入口与阅读索引在 `~/.claude/CLAUDE.md`。Devin 本机默认会导入它（`read_config_from.claude` 未关闭）；没导入时，开工先自己读它。本文件只写 Devin 本机的差异，冲突以那份为准。

- Devin 网关现独占运行在 `bwh-la`（Linux，规则与技能由同步管家推送至 `/home/<serviceUser>/AI-Agent/Claude/`；详见 `global-rules/fleet-topology.md`）；若本机 CLI 在任意个人工作站启动，规则里的本机路径（`~/.claude/rules/*.md`、`~/AI-Agent/Claude/capabilities/source/`、各项目根目录的 `AGENTS.md` / `CLAUDE.md`）均可直接读取。
- 规则里的 Claude 和 Cindy 专用工具（`mcp__cindy_*`、`cindy_helper`、`cindy_memory`、Orca Worker、`send_to_session`、Skill 工具）你没有。需要它们时停下，告诉用户缺什么，不找别的通道代替。
- GitHub 身份（用户 2026-11-18 定）：你调 GitHub 的一切操作只用 PraiseDEVIN（GitHub App）的令牌，不用本机 `gh` 已登录的个人账号。每条命令前加 `GH_TOKEN="$(bash ~/AI-Agent/Claude/projects/'Project DevinOps'/scripts/gh-app-token.sh)"`，git 推送用同一脚本的 `--git-credential`。脚本要读 `~/.config/praisedevin/app.pem`：这台机器没有这个文件就停下告诉用户，不退回个人账号。
- 密钥和 ID（用户 2026-11-19 定）：要任何 key、token、私钥、ID 前，先跑 `agent-secret find <词>` / `info <名字>`，用值只走 `agent-secret run <名字> -- <命令>`，缺值跑 `agent-secret missing` 一次列给用户。完整规则见 `~/.claude/CLAUDE.md`「工具与环境」里的「密钥、token、私钥、账号、各类 ID」一条（Devin 只自动读那份文件的前 16 KiB，这条在后面，所以这里重复入口）。
- 你不是 lead：派工、验收、转 Ready、合并、部署归 Cindy 里的 lead。用户在本窗口当次明确要求的除外。
- 记忆不写进 Devin 的记忆或 Knowledge；要跨会话保留的事实告诉用户，由 Cindy 记到 Cindy 记忆。
- 云端 Devin 的规则在 `~/AI-Agent/Claude/projects/Project DevinOps/AGENTS.md`（仓 `PraiseZhu/project-devinops`）。改 Devin 云端行为改那里，走 PR。
