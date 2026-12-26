# 概念、选稿、精修、样片

先按 [画布核验](../references/canvas.md) 结合 Iris 对照机位与风格。概念四格预览后停，待用户选第 2 张再取该原件建编辑格。常规改色保留比例，精确局改另绑定批准的遮罩，精确标志沿用原图层。改完再选，不自动把最新一张当首帧。

回执 verified 后把解码原件交 [inspectEdit](../scripts/replay.mjs)。传冻结 plan、批准尺寸 width 和 height、master 与 output（kind 为 original，含 id、实际尺寸和同方向同色彩空间的逐行 RGBA 数组）。可信解码器从 master.bytes 原件字节解出像素，output.role 为 result，output.master 指向原件。精确局改传批准遮罩的逐像素布尔数组 mask，true 表示可改。仅 visual-review 才可继续目检边缘、标志、角色和改色效果。未改到目标也不通过。

选定精修原件后按 [样片流程](kling-sample.md) 绑定 first，先看样片，核对动作、首尾帧和时长。只有用户看过并明确确认的同一样片才可申请升档。另行核价，任何变化重新确认。

经选用后在授权的私有目录分开保留原件、母版指纹、角色绑定、计划和核验结论。核对归档副本与原件字节一致。预览、任务成功和变形标志均不能替代定稿。未获外传许可不上传、不发布。
