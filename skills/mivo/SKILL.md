---
name: mivo
description: 离线校验媒体计划与回执，列出逐字段差异和停止原因。
---

# 媒体计划核对

从仓库根目录运行 `node skills/mivo/scripts/media-plan.mjs`，通过标准输入传入一份 JSON。离线核对意图、实例能力、素材绑定和回执，只输出核对结果。缺少证据时停止，保留原始计划供对账。
