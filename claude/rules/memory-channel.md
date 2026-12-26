# 记忆渠道

记忆统一用 Cindy 记忆（`cindy_memory` MCP 的 `list_tools` / `call_tool`）。多步骤进度留在宿主 plan/todo，跨会话事实写入 Cindy 记忆。伙伴项目里有 `.cindy/memory/` 的，本项目的事实写那里的文件；在所有项目都成立的习惯和偏好写 `cindy_memory` 的 `user`。

读写长期规则和记忆、压缩或交接时，按 `rules-lib/decision-source.md` 用 `scripts/decision-source.mjs` 对照独立原件，区分本人直接决定、本人明确采纳、代理在授权内决定和未采纳建议。保留脱敏引用、时间、事项、原范围、确认版本、状态与替代关系。换模型、重启或重放旧摘要时重查，本人更正与撤回优先。证据不足标待核，不扩大范围、不产生授权。已有明确授权不重复请示，普通偏好仍走 `node scripts/habit-entry.mjs`，无关日常任务照常进行。
