# Skill 与跨机习惯配置真源规则

## 当前真源与同步机制（2026-11-22 更新）

Syncthing 与旧 `com.claude.skill-rule-backup` LaunchAgent 已于 2026-11-22 退役卸载，全部 5 台个人设备（`m1-max`、`m2-air`、`m4-pro`、`m3max`、Windows `praise-playstation`）统一由 `m4-pro` 上的 Cindy 伙伴**「工作台同步管家」**（每日 06:30 / 18:30）自动对齐：

1. **Skills（单源 Git 管理：`PraiseZhu/project-skills`）**
   - 唯一真源：`~/AI-Agent/Claude/projects/Project Skills/skills/<name>/`（Codex 专属技能备份在同仓 `codex-skills/`）。
   - 本机入口：`~/.claude/skills` → `~/AI-Agent/Claude/capabilities/source/skills/claude-active` → `~/AI-Agent/Claude/projects/Project Skills/skills`；Codex 与 Pi 经 `~/.agents/skills/*` 读取同一份文件。`~/.gemini/config/skills.json` 与 `Antigravity/.agents/skills.json` 只挂 `Antigravity/capabilities/source/skills`，共享技能由 Cindy 宿主注入（2026-12-03 用户定，避免重复注入）。
   - 修改与跨机同步：改任何技能均在 `Project Skills` 仓开分支、提 PR，CI 通过合并后，由「工作台同步管家」在各设备自动拉齐（Windows 通过增量 `git bundle` 同步）。

2. **全局规则、Rules / Hooks / Scripts 与四个 Harness 共享配置（单源 Git 管理：`PraiseZhu/ai-workspace`）**
   - 唯一真源：`~/AI-Agent/Claude/projects/Project ClaudeHome/`（含 `global-rules/`、`workspace-skeleton/`、`claude/`、`codex/`、`pi/`、`gemini/`、`sync/`）。
   - 本机装配：`node ~/AI-Agent/Claude/projects/Project ClaudeHome/sync/apply-harness-live.mjs` 将共享规则、hooks、scripts、agents、commands 与共享配置字段无损装配到 `~/.claude/`、`~/.codex/`、`~/.pi/`、`~/.gemini/`，绝不触碰各机本地密钥、认证库与会话记录。

## Agent 禁止行为

- ❌ 不要在 `~/AI-Agent/Claude/` 顶层新建 `skills/` 目录（不在 `.workspace-allowlist`，会被 `workspace-root-guard.js` 拦截）。
- ❌ 不要把技能或规则复制成多份孤立副本，不要直接往 `Project Skills` 或 `Project ClaudeHome` 的 `main` 分支裸推提交，也不要重新安装或启动 Syncthing。
