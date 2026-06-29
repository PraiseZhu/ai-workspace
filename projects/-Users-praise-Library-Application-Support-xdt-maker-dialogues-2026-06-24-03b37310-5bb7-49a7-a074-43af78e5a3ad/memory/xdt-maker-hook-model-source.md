---
name: xdt-maker-hook-model-source
description: xdt-maker 运行时下 UserPromptSubmit hook 拿真实当前模型的唯一可靠来源是 transcript_path
metadata: 
  node_type: memory
  type: reference
  originSessionId: 1c0ede4e-fc65-4c80-92c1-7e4c44c1e7a8
---

在 xdt-maker 魔改 Claude Code 运行时下，想在 UserPromptSubmit hook 里知道"当前真实后端模型"，常规信号都拿不到：

- `settings.json.model` 是**客户端逻辑模型名**，经代理（base_url=llm-proxy.tapsvc.com）会与真实后端模型错位 —— 实测值 `"claude-opus-4-8"` 但真实后端是 `z-ai/glm-5.2`。
- UserPromptSubmit stdin payload 只有 `session_id / transcript_path / cwd / permission_mode / hook_event_name / prompt`，**没有 model 字段**（真实 dump 实证，非推断；官方协议也只保证这几个字段）。
- env 里只有模型**全集** `XDT_MAKER_MODEL_CONTEXT_WINDOWS`，没有"当前激活模型"字段。

唯一可靠来源：stdin 的 `transcript_path` 指向的 jsonl，最后一条 assistant 消息的 `message.model`（harness 自己写入的真实后端模型，实测 `glm-5.2`）。

落地：`/Users/praise/.claude/scripts/hooks/glm-fable-paradigm.js` 的门控即用此法 —— 读 transcript_path 倒序找 `message.model`，含 glm 才注入范式。用法：消费 stdin 拿 transcript_path → readFileSync split('\n') → 倒序找第一条带 `message.model` 的行。

排查方法（可复用）：在 hook 顶部临时加 dump 块把 `stdin` + `process.env`（key 含 model/glm/mode 或 XDT_MAKER_ 开头）写到 `_tmp/debug/*.json`，发条消息触发后读 dump。这次就是靠它推翻了"改读 stdin/env"的死路。

边界：新会话首条消息时 transcript 无 assistant 回复，注入不到，第二条起生效；中途切模型有一轮滞后。

相关：[[glm-fable-paradigm-hook]]
