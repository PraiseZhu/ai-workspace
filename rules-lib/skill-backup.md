# Skill/Rule 备份规则

## 自动机制（已存在，无需手动）

`com.claude.skill-rule-backup.plist` LaunchAgent 自动监听 `~/.claude/skills/**` 和 `~/.claude/rules/**` 的写入，**自动 mirror 到工作区**：

| 源路径 | 自动镜像到 |
|--------|----------|
| `~/.claude/skills/<name>/SKILL.md` | `~/AI-Agent/Claude/capabilities/source/skills/claude-active/<name>/SKILL.md` |
| `~/.claude/rules/*.md` | （由 LaunchAgent 决定，参考 launchd plist） |

## Agent 禁止行为

- ❌ **不要手动 cp 到 `~/AI-Agent/Claude/skills/`** — 该目录不在 `.workspace-allowlist`，是违规位置（顶层只允许 `archive/` `capabilities/` `projects/` `reference/`）
- ❌ 不要手动 cp 到 `~/AI-Agent/Claude/capabilities/source/skills/claude-active/` — LaunchAgent 已处理，重复 cp 浪费 IO
- ❌ 不要假设备份立即生效 — LaunchAgent 有延迟（通常秒级）

## 何时需要手动介入

仅以下场景手动操作：

1. **LaunchAgent 未运行**：`launchctl list | grep com.claude.skill-rule-backup` 无输出 → 手动 `launchctl load ~/Library/LaunchAgents/com.claude.skill-rule-backup.plist`
2. **正确路径仍无 mirror**：写完 skill 等 30 秒后 `ls capabilities/source/skills/claude-active/<name>/` 仍空 → 排查 LaunchAgent 日志
3. **项目专属 skill**：`Project*/skills/` 下的 skill 不在自动备份范围，需手动同步

## 工作区路径

- 主工作区：`~/AI-Agent/Claude/`
- Allowlist 限制顶层目录：`archive/` `capabilities/` `projects/` `reference/`
- 其他子目录会触发 `workspace-root-guard.js` PreToolUse hook

## 历史教训（2026-05-26）

旧版本规则曾写「Skill 备份: `<workspace>/skills/<skill-name>/SKILL.md`」，导致 Agent 按字面理解 cp 到 `~/AI-Agent/Claude/skills/`，污染顶层目录。

实际：
- 正确路径是 `capabilities/source/skills/claude-active/<name>/`
- 已有 LaunchAgent 自动处理
- `workspace-root-guard` PreToolUse hook 未拦截原因：regex 只匹配字面 `/Users/praise/AI-Agent/Claude/` 路径，未识别 `~/AI-Agent/Claude/` 简写 → 是 guard 的已知漏洞（待修）
