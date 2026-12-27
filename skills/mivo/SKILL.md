---
name: mivo
description: Cindy 对话或画布出图、改图、选稿续作、图生视频、样片升档及回执核验。
---

# 从意图到选稿

按 `rules-lib/visual-creative.md` 的只读入口取本轮依据。图改图走 reference，多图用途不清就停，保留原选稿和下单确认。未启用沿用原流程，拒绝即停。

默认走 Mivo。先读 `rules-lib/mivo.md` 和 `rules-lib/visual-creative.md`。各 Agent 只填原话、图号用途、沿用边界和停点。候选只取 [配置](config/media-routes.json)，建议不写成用户点名。查卡、配方和计划不生成。

1. 对话附件按用户图号绑定原件，核对外层 attachments 与工具 resources 顺序和身份。指定画布、选格、连线、局改或样片走 [画布](references/canvas.md)，不暗换通道。无明确选稿就停。
2. 按 [计划契约](references/media-plan.md) 运行 `node skills/mivo/scripts/media-plan.mjs`。从实际实例取能力和有效参数，缺证据停。MJ 只做概念探索，联用 [Iris](../midjourney/SKILL.md) 与 [回放](references/canvas.md)。只读计划停在 inspect，预览只批当前组，样片后等另行确认。
3. reserve 只允许申请占位。按片授权仅适用于出图和网页图片编辑，图生视频等视频操作须有用户当次授权。出图时先核对用户当次授权或视频主控出示的按片授权核对通过（`vs.mjs standing check`）与持久防重记录。视频也须核对持久防重记录。未知受理只查原单；确认拒单才可转网页配方，图片网页代点同样认用户当次要求或按片授权核对通过。核对成功回执后按 [交付流程](workflows/image-to-video.md) 验原件。禁止自动换插件、换模、重投。
