> 子 issue · 总 issue {{repo}}#{{parent}} · 并行组 A · 执行类型 视频 · 对应 1 个 PR（PR 指向 main）

## 目标

按 {{revision}} 制作 {{segment}} 段，时间范围 {{interval}}。制作和验收运行 vs.mjs 时一律用 --film 指向片子工作目录。共享订单账本和素材清单只经 vs.mjs 追加写入，由主控串行汇入。

### 段内验片步骤

1. 关键帧先跑 `vs.mjs qc-program --film <片子目录> --shot <镜头号> --attempt <N> --image <图>`，视频镜先跑 `vs.mjs qc-program --film <片子目录> --shot <镜头号> --attempt <N> --video <片段>`。用同一镜头号和尝试号再跑 `vs.mjs qc pack --film <片子目录> --shot <镜头号> --attempt <N> --kind keyframe --image <图> --stage candidate|final --json`（视频镜改传 `--kind video --video <片段>`）出验片包；本段制作会话不得读取验片包内容，也不得自己答卷。
2. 调用 `vs.mjs dispatch qc`（双路镜头同时调用 `vs.mjs dispatch qc-b`）并传 `--film <片子目录> --shot <镜头号> --attempt <N> --digests <回执>`，取得固定派单正文（含验片包路径、按路由隔离的答卷路径 `out/vision-video-qc.json` / `out/vision-video-qc-b.json` 与 `prompt_sha256`），照原文派给新建验片 Worker，严禁改动派单正文。
3. 新建验片 Worker 后立即跑 `vs.mjs dispatch record --film <片子目录> --role qc|qc-b --receipt <回执> --dispatcher <本段制作会话> --shot <镜头号> --attempt <N> --prompt-file <实际派单正文文件> --digests <回执>`，登记派单方、验片员与实际派单正文指纹（不得仅传裸指纹），确保验片员的模型和运行框架均与本段制作会话不同。
4. 收到答卷后按各自路由的答卷路径跑 `vs.mjs qc record --self-qc --film <片子目录> --shot <镜头号> --attempt <N> --vision <答卷路径> --verifier-model <读回模型> --route video-qc|video-qc-b --digests <回执>` 收卷合成报告。同一包同一路只认第一份有效答卷，重验须新出包（新尝试号），旧卷保留；作废只能由主控按现有作废裁定执行。
5. 结果为 `pass` 直接进入下一步；为 `fail` 直接跑 `vs.mjs repair plan` 返修；仅出现 `needs_human`（含连续两份无效卷升级）、需提交作废请求（`--void-request`，落盘待主控处理）或双路结论相反（收卷结果写明交主控）时，停在本镜交主控裁定。

## 原因

定稿依据见 {{references}}。

## 范围（可改）

{{shotScope}}

## 不做

不改其他段，不公开发布。

## 依赖

无，随时可开工

## 界面与交互预期

不涉及：只制作媒体，不改界面。

## 界面稿

不涉及

## 绝不能发生的事

不得跳过确认、覆盖原件或重复下单；制作会话不得读验片包内容、不得自己答卷、不得改动验片派单正文。

## 真实环境

涉及：外部服务和私有仓。

## 验收标准

按分段实际组成二选一（建单时仅保留适用的一条作为 `SC1`）：

含视频镜段（纯视频镜或视频镜与本机渲染镜混排）：
- [ ] SC1 480P 草稿随本段预览卡获确认后升 1080P（仅针对视频镜），核对两次订单和实测时长，相差不超过一帧；若同段含本机渲染镜，同时核对其渲染记录、文件指纹和实测帧数。验证：github-live

只含本机渲染镜段（无视频镜，建单时用下条替换上方 `SC1`）：
> - [ ] SC1 核对当前版本本机渲染记录、产物文件指纹（SHA-256）和实测帧数，完成双路验片、分段预览卡和本人确认。验证：github-live

## 待定问题

无
