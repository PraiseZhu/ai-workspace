# 同镜静帧端点复用（`vs.mjs frame reuse`）

用于同一镜头里一张**已收取、保留原件原账**的静帧，按现行已签契约需要改作另一端（例如历史上作为首端收取的 `shots/<镜号>/v3/first.png`，按现行已签契约要改作该镜尾端）时的显式登记。

不复制、不改名、不重编码、不修改原图字节，也不改动历史账本记录；只在订单锁下向 `orders.jsonl` 追加一条 `type: "frame_reuse"` 登记行。

## 什么时候可以登记

必须同时满足以下条件，缺一即被拒收：

1. **同一镜头且有合法来路**：原图位于片子目录内（非 `edit/`、`delivery/`，非越界软链），在 `orders.jsonl` 中存在该镜头的有效静帧来路记录（`collect` / `import` / `render`），且不存在其他镜头的账本记录（禁止跨镜头复用）。
2. **未作废**：原图未被 `collect_correction` 或 `import-void` 作废。
3. **现行契约已签且配有目标端参考**：当前镜头被有效签名批准覆盖；即使镜头只有首端，登记 `--endpoint first` 也须能核验 `targets.hero_image`，缺少参考图时拒收且不写账。登记 `--endpoint last` 时，镜头须为 `first_last` 且配置并可核验 `targets.last_image`。
4. **写明依据**：主控提供非空 `--reason <依据>`。复用登记仅说明「这张原图在现行已签契约下按哪个端点送检」，不代替验片与下单门禁，不需要找 BUILD 另签。

登记时用 `ffprobe` 检查文件内容，只接受单帧 PNG、JPEG、WebP 或 GIF。视频即使改名为图片也会被拒收。

## 命令用法

```sh
node scripts/vs.mjs frame reuse \
  --film <片子目录> \
  --shot <镜号> \
  --image <片内原图路径> \
  --endpoint first|last \
  --reason "<按现行契约改作另一端的依据>" \
  [--json]
```

- **幂等**：在同一现行契约（`contract_sha256`、`shot_fingerprint`、`reference_sha256` 不变）下重复登记同一镜头、同一原图指纹、同一目标端点时，返回 `already_registered: true`，不重复写账。
- **拒绝情形**：
  - `CROSS_SHOT_REUSE`（退出码 `3`）：原图在账本中属于其他镜头。
  - `NO_LINEAGE`（退出码 `3`）：原图在当前镜头没有合法来路。
  - `VOIDED_IMAGE`（退出码 `3`）：原图已被收图更正或 `import-void` 作废。
  - `NO_LAST_REFERENCE`（退出码 `3`）：镜头未配置尾端参考图，却登记 `--endpoint last`。
  - `SCOPE_MISMATCH`（退出码 `2`）：当前镜头契约未被有效签名批准覆盖。

## 登记后如何独立重验与下单

同镜同指纹以最新登记为准。程序检查和出包须显式指定登记端点，省略或指定旧端点均报 `ENDPOINT_MISMATCH`。如需改回原端点，须重新登记并重验。

登记本身**不会**把旧端点的验片通过记录搬给新端点，必须用新尝试号对目标端点做完整独立重验：

1. **程序检查**：对原图路径（不改名、不复制）按新端点运行：
   ```sh
   node scripts/vs.mjs qc-program --film <片子目录> --shot <镜号> --attempt <新尝试号> --endpoint last --image <片内原图路径> --json
   ```
   - `resolveFrameEndpoint` 仅对该已登记原图忽略与登记冲突的历史槽位和文件名信号，按登记端点判定，并将程序报告的 `endpoint` 与 `reference` 绑定到现行契约的目标端参考图。
   - `qc-program` 会核对复用登记绑定的 `contract_sha256`、`shot_fingerprint`（及目标参考图指纹）与现行已签契约完全一致；契约重签或镜头指纹变化后，旧复用登记立即失效，报 `REUSE_CONTRACT_CHANGED`（退出码 `3`）拒收。
2. **出盲包与看图验片**：使用同一 `<新尝试号>` 和 `--endpoint last` 跑 `vs.mjs qc pack`、分路录卷与 `vs.mjs qc report`，拿到绑定新端点与新参考图的 `pass` 报告。
3. **下视频单**：按常规 `vs.mjs order add --step video` 传入首帧与尾帧。若该图只有旧端点的通过记录、没有新端点的独立通过报告，或首尾使用同一指纹，`order add` 仍报 `ENDPOINT_MISMATCH` 或 `INPUT_NOT_PASSED` 拒收。

## 边界与禁止事项

- 未登记，或登记的镜号、文件指纹、目标端点任一不符时，`qc-program`、`qc pack`、`order add` 仍按原规则报 `ENDPOINT_MISMATCH` 拒收。
- 不放宽跨镜头复用、不放宽首尾同图、不放宽作废图。
- 契约变更重签后，须按现行契约重新执行 `frame reuse` 并重验。出包和下单都会核对本次登记、目标端参考和同一尝试号的 `program.json`。旧尝试号不能靠 `--force` 沿用，复用图也不能用缺端点或参考的旧报告下单。
