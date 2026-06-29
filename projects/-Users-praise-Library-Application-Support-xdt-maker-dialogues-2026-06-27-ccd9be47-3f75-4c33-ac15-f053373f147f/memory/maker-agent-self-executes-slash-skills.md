---
name: maker-agent-self-executes-slash-skills
description: "maker 里 agent 能直接自执行斜杠 skill；\"生成提示词让用户粘贴回灌\"的 skill 模式已过时"
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 3838ab8b-d290-4138-b534-f19fe21aeee8
---

在 xdt-maker（本环境）里，agent 可以通过 `Skill` 工具直接触发斜杠命令类 skill：调 `Skill(name="goal")` ≈ 用户手敲 `/goal`。老 Claude Code "AI 不能代替人类输入斜杠命令" 的限制在这里**不存在**。

边界：内置 CLI 命令（`/clear`、`/model`、`/config`、`/help`、`/fast` 等）仍是纯 UI，agent **不能**触发——本结论只对 **skill 类**斜杠命令成立。

**Why:** 过去因为那个限制，一些 skill 被做成"提取信息 → 拼一段提示词 → 让用户复制粘贴回去执行"的反人类流程（旧版 `goal` 就是典型）。限制不在了，粘贴回灌纯属冗余的人工中转。

**How to apply:** 设计/改造 skill 时，凡是"生成提示词给用户粘贴回灌"的模式，一律改成 skill 自己定位上下文 → 提取 → 直接执行。需要防误执行的，用 skill 正文里的**行为门**（先判是不是执行意图、拿不准就问），而不是靠人当中转。已用此思路重做 `goal`（2026-06-27，经三轮 reviewer 审查 APPROVED）。同家族的 `goal-gd` / `goal-review` 仍是老粘贴回灌模式，按用户意愿暂不动。
