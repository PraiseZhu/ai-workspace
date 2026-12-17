# 下单门禁、只追加账本与来路审计

模块文件：`scripts/lib/orders.mjs`、`scripts/lib/audit.mjs`、`scripts/commands/{order,audit,import}.mjs`。

## `orders.jsonl` 只追加协议

所有下单、收取、失败、手工导入与代码渲染记录统一按行追加到片子根目录的 `orders.jsonl`；任何命令都不得修改或删除历史行。

合法产物来路 `source` 仅认三种：

- `collect`：由 `vs.mjs order collect` 收取的外部生成产物
- `import`：由 `vs.mjs import --source flow|manual` 登记的手工或外部导入产物（`credits: 0`）
- `render`：由做法 C 代码渲染登记的本机渲染产物（`credits: 0`）

其他任意 `source` 值在来路索引中均不被认可。

## 下单必填字段与去重

- 所有 `order add` 必须携带 `--maker-model`（缺省返回退出码 `3`、`MISSING_MAKER_MODEL`）。
- 视频单（`--step video`）必须携带 `--video-model`（缺省返回退出码 `3`、`MISSING_VIDEO_MODEL`）。
- 去重键为 `<shot>|<version>|<step>|<input_sha>`：同键已收取返回 `DUPLICATE_ORDER`（退出码 `3`），同键在途状态未知返回 `CHECK_ORDER_FIRST`（退出码 `3`）；超时补单须显式传 `--supersedes <原单号>`。

## 视频单 8 类输入门禁（均返回退出码 `3`）

| 规则码 | 拦截条件 |
|---|---|
| `INPUT_NOT_PASSED` | 输入图最新关键帧验片 `report.json` 缺失或 `result !== "pass"` |
| `CHAIN_INCOMPLETE` | 输入图来路链缺少 `film.json.required_chain` 中任一步骤 |
| `CONTRACT_CHANGED` | 验片报告记录的 `contract_sha256` 与当前 `vs.mjs contract` 不一致 |
| `NO_LINEAGE` | 输入图在 `orders.jsonl` 中查不到合法来路 |
| `MODEL_LIMIT` | 所选模型不支持当前参数（例如 `minimax-h3` 要求带声音、超过 15 秒或编辑已有视频） |
| `ASPECT_MISMATCH` | 输入关键帧像素画幅与 `film.json` 目标画幅相差超过 1% |
| `REF_LIMIT` | 参考图超过 4 张 |
| `REF_NOT_IN_BIBLE` | 参考图 sha256 不在设定卡 `bible.json` 登记白名单中 |

> 预算余额（`NO_BUDGET`）与本片签批模型（`MODEL_NOT_APPROVED`）由子 3 在 `validateOrderGate` 中接入。

## 范围门（所有 `order add`，退出码 `2`）

`order add` 在其余门禁都过了之后，核对当前范围指纹（镜头、时长、做法、画幅、预算、外传白名单）有没有被有效批准覆盖（最新的带范围批准验签通过、签的就是当前指纹），规则同 `docs/approvals.md`「范围核对」。签后改了 `shots.json` 又没有重签，或片子还没有任何带范围的签名批准，就拒绝下单（`NOT_APPROVED`，`reason: SCOPE_MISMATCH`），不写账本。本地免费的代码渲染单也要过这道门；关卡 1 签名后外传关卡合法重签改了范围，外传批准是最新的、签的是当前指纹，照常下单；退回更早批准签过的范围不行。

## 通道漂移检测（`order collect`）

`order collect` 从 `--route` 或 `--receipt` 读取回执实际通道，并与 `order add` 声明的通道对比：

- 两者不同（例如声明 `mivo.video.seedance-2.5`、回执 `cindy.video.seedance-2.5`）：在 `orders.jsonl` 该收取行写入 `route_drift: true`，退出码 `0`。
- 两者相同：不写 `route_drift` 字段。

## 来路审计（`audit`）

- `vs.mjs audit --film <目录>`：扫描 `shots/` 目录并列出所有查不到合法来路的文件；存在未知来路文件时返回退出码 `2`。
- `vs.mjs audit --film <目录> --sha <sha256或文件>`：沿 `input_sha` 回溯完整来路链并打印（例如 `gen → polish_sunburst → upscale_4k`）；查不到时返回退出码 `3`（`NO_LINEAGE`）。
