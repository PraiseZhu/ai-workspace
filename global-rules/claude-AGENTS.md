# Claude 运行根（`~/.claude/`）中的 Agent 规则

适用范围：在 `~/.claude/` 里读写的任何 agent（含 Codex、Pi）。本文件只写这个运行根特有的规则；它不声明宿主会自动加载它，也不改变加载、插件或权限配置。

共用工作规则（沟通、授权、委派、PR、审查分级、Mivo、任务 issue）只在 `~/.claude/CLAUDE.md`（真源 `~/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`）。在这里做任何实质改动前先读它；本文件不复写，冲突以它为准。

## 运行根的性质

- `~/.claude` 是运行根，不是业务项目或 ECC 插件开发仓。改这里的规则、Skill、配置、hook 或软链目标须有对应授权；不能因工具允许或文件可回滚而自动整理运行态。
- 不读取或输出密钥、认证文件（`.credentials.json` 等）内容和无关的原始会话、日志。密钥不得提交，即使用户同意也不行。
- 只清理本任务创建、确认不再需要、且在允许范围内的临时文件；保留验收证据、回滚材料、用户文件、其他会话产物和未知文件。收尾不等于运行根清理授权。

## 改之前先认准哪一份是 live

| 内容 | live（运行时读取） | 权威源与跨机同步方式 |
|------|------------------|-------------|
| `CLAUDE.md`、`AGENTS.md`、设备群与测试标准（`fleet-topology.md`、`testing-standard.md`） | `~/AI-Agent/Claude/capabilities/source/global-rules/`（`~/.claude/{CLAUDE,AGENTS}.md`、`~/.codex/AGENTS.md`、`~/.pi/agent/AGENTS.md`、`~/.gemini/config/AGENTS.md` 软链指向此处） | 唯一真源在 `Project ClaudeHome/global-rules/`（`PraiseZhu/ai-workspace`）；Syncthing 已于 2026-11-22 退役，由 `m4-pro`「工作台同步管家」同步五机 |
| Skills | `~/AI-Agent/Claude/projects/Project ClaudeHome/skills/`（`~/.claude/skills` → `claude-active` → `installed/`，逐个技能软链到此处；review-pr 来自 `capabilities/source/Review-pr`） | 工作台仓 `PraiseZhu/ai-workspace`，skill 改动统一走该仓 PR；review-pr 走 `PraiseZhu/Review-PR` |
| `rules/`、`rules-lib/` | `~/.claude/rules*`（本机） | 唯一真源在 `Project ClaudeHome/claude/rules*`（旧 2 小时 LaunchAgent 已退役），由 `apply-harness-live.mjs` 与同步管家同步五机 |
| hooks、scripts、agents、commands | `~/.claude/<type>/` | 唯一真源在 `Project ClaudeHome/claude/<type>/`；改后同步进 `Project ClaudeHome` 提 PR，或在交付里写明 |
| `settings.json` | `~/.claude/settings.json`（本机） | 共享 hooks 与权限黑名单模板在 `Project ClaudeHome/claude/settings.shared.json`（无损合并）；本机密钥、`env`、账号配置永不同步，改它要用户授权 |

规则怎么分发到其他机器，见 `~/.claude/rules-lib/distribution.md`。改动交付写清：改了哪些文件、哪些机器还没跟上、怎么回滚。
