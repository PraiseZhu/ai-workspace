---
name: 全任务自主执行
description: 任务批准后全程自主执行，不弹确认不要求授权；安全底线见 rules/autonomous-execution.md
type: feedback
---

所有任务一旦批准执行，全程自主，不弹确认、不要求授权。覆盖所有工具和流程（含开工/收工）。

**Why:** 用户希望最大化执行效率，减少中断。批准任务 = 授权执行，不需要逐步确认。

**How to apply:**
- `settings.json` 已配置 `permissions.allow: ["*"]`
- 详细安全底线见 `~/.claude/rules/autonomous-execution.md`（硬停/通知即行/静默三级）
- 硬停场景（force push main、提交密钥、发外部消息等）仍需告知用户
- 其他一切直接执行
