# goal — 按入口消费或提炼 SC → 自驱执行到证据

按已批准计划、单文件修复或明确派发的 PR 反馈逐项验收。按任务来源识别已停用的旧协议，字段齐全本身不代表旧协议或有效授权。

- 触发：`/goal`、单独的执行意图消息（`goal` / 「执行计划」等）、或派工包点名「用 goal skill 执行」
- 场景（先匹配先赢）：C、D 已停用（命中即停）/ E 盯梢 pr-fix / A 已批准计划 / B 单文件小修
- hashed 产物（`~/.claude/.goal/<slug>/priority-plan.md` 或 sibling `task-manifest.json`）停跑，指路「开 issue」再「批准执行」（task-priority 已归档）
- Claude Code、Codex、Pi 按已注册入口使用。派工须给出执行边界和验证要求，详见 [SKILL.md](./SKILL.md)。

## live 与总仓同源

| 路径 | 角色 |
|------|------|
| `~/AI-Agent/Claude/projects/Project ClaudeHome/skills/goal` | 唯一真源（`PraiseZhu/ai-workspace`） |
| `capabilities/source/skills/claude-active/goal` / `~/.claude/skills/goal` | 软链直连本目录（单源无双份，改动走总仓 PR） |

只有本技能的工作清单可按约定写入 `.goal`。其他运行目录保护仍然生效。
