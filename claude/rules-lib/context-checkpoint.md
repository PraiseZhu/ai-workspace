# 阶段交接单（Phase Handoff，四端通用）

Claude、Codex、Antigravity、Pi 默认在当前会话完成同一任务。查因、修改、验证和收尾都可连续进行。次数提醒本身不要求换会话。

## 什么时候写交接单

- 用户要求保存进度、交接或换会话时，按所需范围执行。只要求记录进度时不另开会话。
- 确需换执行环境、分工交接或当前上下文难以继续时，记录目标、边界、已完成的验证、剩余问题和下一步，保留可核对的证据位置。交接不扩大授权。
- 同一问题连续三次没有进展，先核对假设和已试路径。能换方法就继续。确需交接时写清卡点，避免重复尝试。

## 命令与兜底

- 用 `node ~/.claude/scripts/handoff.mjs new <slug>` 生成 ≤2 KB 的交接单，放在 `<AI_AGENT_ROOT>/Codex/history/handoffs/`。按入口追加 `--from codex`、`--from pi` 或 `--from antigravity`。用 `check` 校验必填段与体积，用 `latest` 或 `show` 续接。参数见 `node ~/.claude/scripts/handoff.mjs --help`。
- 意外触发宿主自动压缩时见 `rules-lib/compact-contract.md`。
