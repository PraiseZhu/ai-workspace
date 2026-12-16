# goal — 按入口消费或提炼 SC → 自驱执行到证据

把盯梢 pr-fix、已批准计划、或 bug 分诊清单，自动执行到每条 SC 都有 PASS 证据。旧批准执行五要素包（场景C）与旧 submit-pr 2c 包（场景D）已停用，命中即停。

- 触发：`/goal`、单独的执行意图消息（`goal` / 「执行计划」等）、或派工包点名「用 goal skill 执行」
- 场景（先匹配先赢）：C、D 已停用（命中即停）/ E 盯梢 pr-fix / A 已批准计划 / B 单文件小修
- hashed 产物（`~/.claude/.goal/<slug>/priority-plan.md` 或 sibling `task-manifest.json`）停跑，指路「开 issue」再「批准执行」（task-priority 已归档）
- 仅在 claude-code 会话生效；codex worker 必须把等价执行契约内联进派工包

## live 与总仓同源

| 路径 | 角色 |
|------|------|
| `~/AI-Agent/Claude/projects/Project ClaudeHome/skills/goal` | 唯一真源（`PraiseZhu/ai-workspace`） |
| `capabilities/source/skills/claude-active/goal` / `~/.claude/skills/goal` | 软链直连本目录（单源无双份，改动走总仓 PR） |

状态：v1.2.1 五场景路由（`.goal` 清单是 forbidden_paths / GD 不写 ~/.claude 的唯一例外）。
