# 从选区到草稿

1. 在同一 Mivo 实例用 `canvas_read` 的 selection 读当前选区，再用 snapshot 核对场景、节点和连线。面板关闭、场景变更、上游未完成、选区不唯一时停止，让用户恢复原场景再重读。不能依赖缓存或最近结果。
2. 用 assets/images 区分原件和缩略图。四格中选第 2 张指结果序号 2，按该原件的资产编号和字节指纹锁定。新增独立编辑格，保留四张原件。只在已授权草稿编辑且实际声明支持时用 canvas_write 的 create_node、edit_slot，禁止覆盖源格。主图在首位，其余按图号和角色连线。
3. 调参后重新读取实际参数、主图、连线顺序和预览清单。仅预览本次批准的阶段与格子，禁止连跑下游。读不到锁定值或没有组预览能力就交差异，不以 run_slot 探测。提交和取回分别重核选区及场景，失败保留原件和草稿，受理不明只查原单。

## 离线对照

从 [回放模块](../scripts/replay.mjs) 导入 replay，传入 media（[计划输入](media-plan.md)，actual 独立回读）、canvas 和可选 iris、video。canvas.before 和 after 含 open、scene、originals（按结果顺序的 id 与 sha256）、selected（从 1 起），after 另有 ready 和 preview。draft 含新格 id、created、primary 与按 refs 排序的 links。approved 与 preview 均含 stage 和 cells。样片 video 传 [升档输入](../workflows/kling-sample.md) 的附加字段。

iris 注入可信本地 compileMediaRecipe、完整 ability、权重 options 与独立 readback。图号 number 对 image，composition 对 inspiration，style 保持 style。subject 不推断为编辑图。配方设置单独核对，不塞进计划 settings。无法表达时保留 Iris 给出的本地网页配方，web.ok 和 submitted=false 都不能证明原单未接单。

在仓库根运行 `node --test skills/mivo/tests/replay*.test.mjs`。用 comparePlans 分别对照每个引擎与批准基准，记录用例序号、引擎、差异字段和生成工具调用次数，不记原文或资产地址。inspect 仅供检查，不授权执行。

## 脱敏复现

- 面板关闭时查 selection，返回 PANEL_CLOSED。恢复面板后重选，不能以离线快照替代。
- 对图 1 机位和图 2 风格的概念任务，若实例只声明自由文本生成，缺少可核对的逐图绑定、参数锁或实际设置回读，报告对应字段并停。禁止把两图都当普通参考。
