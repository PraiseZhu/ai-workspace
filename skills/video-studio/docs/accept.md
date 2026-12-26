# 交片终验与交付包归档

模块文件：`scripts/lib/accept.mjs`、`scripts/lib/cloud.mjs`、`scripts/commands/{accept,cloud}.mjs`。BUILD 怎么用（关卡卡片、签名、何时跑）见 `build-accept` 技能的「视频」一节。

## 1. 终验（`accept`）

```text
vs.mjs accept --film <目录> [--sessions-closed] [--dry-run] [--json]
vs.mjs accept files --film <目录> [--csv] [--json]
vs.mjs accept waive --film <目录> --shot <镜头号> --attempt <N> --words "<用户原话>"
```

11 项全部从片子目录、批准副本目录和云端记录现算，不读任何缓存状态：

| 项 | 检查 | 不满足时 |
|---|---|---|
| 1 | 关卡 3 批准 `gate verify --check-scope` 通过（签名、副本、指纹、批准范围指纹：签后改 `shots.json`、外传白名单、预算都算没批），且签名覆盖 `accept files` 列出的全部文件：母版 `edit/master.mov`、剪辑表 `edit/edl.json`、交付包、全部 `qc/<镜头>/v<N>/report.json`、全部免检记录 `waiver.json` | 不通过 |
| 2 | 母版交接处验片：至少有一份 `kind: transition` 的 `report.json` 的输入指纹等于当前母版，且这些报告都是 `pass`（或 `needs_human` 有有效免检记录） | 不通过 |
| 3 | `shots.json` 里每一镜最新一份视频验片报告（`kind: video`；做法 A 的关键帧报告不算）是 `pass`，且不是 `valid: false`；`needs_human` 要有有效免检记录；`shots.json` 没有镜头也算不过 | 不通过 |
| 4 | 已签批预算没有超用（`budget.mjs` 同一份余额），批准副本对账无误 | 不通过 |
| 5 | `orders.jsonl` 里没有既没收取也没失败的下单 | 未就绪 |
| 6 | 没有在跑的代码渲染（`tmp/render/<镜头>/chrome-profile-<pid>-*` 目录在、且 pid 还活着） | 未就绪 |
| 7 | 执行会话都已写【已收尾】并归档：命令行查不到会话状态，由 BUILD 用 `get_task_digest` 核对后加 `--sessions-closed` | 未就绪 |
| 8 | 母版、剪辑表、交付版（`edit/delivery*`）都在；sha256（交付包另算 md5）写进终验记录 | 不通过 |
| 9 | 片子 `approvals/` 下每份批准文件和批准副本目录 `<代号>/` 下的同名文件逐字节相同，两边没有多出或缺少的 | 不通过 |
| 10 | 按关卡 3 签名逐个核对交付文件。只留本机时核对 `acceptance/local.jsonl` 最新一批的路径与当前 md5。上云时交付包每个文件在 `acceptance/cloud.jsonl` 都有记录，记录里读回的 md5 等于本机当前 md5 | 没有记录：未就绪；md5 不一致：不通过（`CLOUD_MISMATCH`） |
| 11 | [意图核对](intent.md) g3 逐条重验最新答复、证据指纹或用户改口原话和消息号 | 无清单时未就绪，用 intent add 补登。其他缺项不通过 |

结论：任一项不通过 → 退出码 `2`（`ACCEPT_FAIL`）；否则有未就绪 → 退出码 `3`（`ACCEPT_NOT_READY`）；全部通过 → 退出码 `0`（`ACCEPT_PASS`）。通过或不通过都写 `acceptance/accept-<N>.json`（带 `decided_at`、每项结论和交付物指纹，视频对账据此认为交片验收已有结果）；未就绪不写，`--dry-run` 不写。

**免检记录**（`accept waive`）：只有结论为 `needs_human` 的报告能免检。记录写在 `qc/<镜头>/v<N>/waiver.json`，绑定当前 `report.json` 的 sha256、覆盖它的全部 `needs_human` 项，并记下用户原话。免检记录必须随关卡 3 一起签名（`accept files` 会把它列进去）才算「签名免检记录」；报告重算后旧记录作废，重写时旧的改名为 `waiver-stale-<n>.json` 留底。

**关卡 3 请求**要覆盖第 1 项的全部文件：

```sh
node scripts/vs.mjs gate request --film "$F" --gate g3 --pack <预览包> \
  --file "$(node scripts/vs.mjs accept files --film "$F" --csv)"
```

## 2. 只留本机

用户明确选择只留本机时，BUILD 在关卡 3 的 `gate sign` 命令加 `--archive local`。已有云端签名须新建一版请求再签。签好后运行 `vs.mjs cloud local --film <目录>`，再跑终验。此命令只在原地记录交付包，不复制、不上传。每次追加一行，包含签名版本和每个交付文件的路径、md5。重签后须重新记录。缺记录为未就绪，文件变动或记录不符为不通过。

## 3. 云端归档（`cloud`）

关卡 3 默认签 `--archive cloud`。旧签名没有归档字段也走本节。只留本机的签名不授权上传。

```text
vs.mjs cloud plan --film <目录> [--json]
vs.mjs cloud record --film <目录> --file <交付文件> --drive-id <云端文件 id> --md5 <读回 md5> [--size <读回字节数>] [--json]
```

- **交付包**：默认模式 `edit/delivery*`、`delivery/**`，加上片子外传白名单里「发往 `google-drive` 且 `requires_gate: g3`」的规则匹配到的文件（跳过 `.` 开头的隐藏文件，遇到软链直接报错）。母版、剪辑表和过程文件不上传。`film.json` 没签名，改它只能扩大交付包、不能缩小；交付包发往云端硬盘一律验关卡 3，白名单里的 `requires_gate` 降不下来。`acceptance/cloud.jsonl` 不能是软链或硬链接（`HARDLINK_FORBIDDEN`）。
- **关卡 3 先验签**：`plan` 和 `record` 对每个文件都走 `egress check`（`google-drive`）：关卡 3 没有验签通过的批准（含范围指纹）、这个文件不在关卡 3 签名覆盖的文件里（`reason: NOT_COVERED`）、或路径经过软链（`reason: SYMLINK_FORBIDDEN`），都退出码 `3`（`EGRESS_DENIED`）。
- **不写到片子外**：`acceptance/` 和 `cloud.jsonl` 是软链（含悬空软链）时拒绝写入（`SYMLINK_FORBIDDEN`）；`edit/` 里不进交付包的软链（如预览）不影响，交付包里的软链报 `DELIVERY_UNSAFE`。
- `plan` 列出每个文件的大小、本机 md5、sha256、目标目录 `VideoStudio/片子/<代号>/交付/`，以及是否已有一致的云端记录。
- `record` 比对读回的 md5（和可选的大小）：不一致退出码 `2`（`CLOUD_MISMATCH`），不写记录；一致时向 `acceptance/cloud.jsonl` 追加一行（文件、大小、md5、sha256、`drive_id`、读回 md5、目标目录、时间）。文件不在交付包里退出码 `3`（`NOT_IN_DELIVERY`）；md5 不是 32 位十六进制退出码 `1`（`BAD_MD5`）。

归档步骤：

1. `cloud plan` 列清单。
2. 用 Cindy 的 Google Drive 插件上传到目标目录，再读回 `id,size,md5Checksum`。
3. `cloud record` 逐个比对写入。
4. 上传结果不明时绝不直接重传：先列目标目录查是否已在，在就读回 md5 再 `record`。
5. 全部写完后重跑 `accept`，第 10 项通过。

本模块不连任何外部服务；上传和读回由 BUILD 或导演用插件完成。

## 从本人当前对话送达

发卡前回读本人私聊，按时间从旧到新整理 messages，每条保留 role、sender、private、device、platform（phone、mac 或 windows）。user 取本人身份，segment 为段号字符串，成片则用 BUILD 终验返回的 final。来源不明就停止，禁止猜设备。

运行 `vs.mjs deliver prepare <片子目录> <来源.json>`。默认用手机版视频和参考图的本地路径。若已导入受管媒体，可在来源中提供 `media.video` 和按原顺序等长的 `media.images`（如 `cindy-media://` 引用）。地址必须是非空字符串，禁止内嵌 `data:` 数据。映射仅改变卡片显示地址，保留本地文件和校验字段。

再次核对最新输入设备未变。草稿卡由主控发，成片卡由 BUILD 发。两者都必须在原私聊原样发出 `deliver prepare` 返回的 `cindy_ui` 字符串内容（含起止围栏），禁止回落成纯文字按钮行。发完回读已发消息，确认有「通过」「要改」两个 `button` 节点，逐个核对 `props.send` 与对应 `card.buttons` 的 `send` 原文完全一致，才算发卡成功。无法回读、缺按钮或文字不符都要停止并说明原因。

手机只送压缩版，电脑还将 original 复制到 target.device 的本人目录，禁止换设备。收件侧读回 SHA-256，保存 ok、device、user、sha256 和电脑 original_sha256，运行 `vs.mjs deliver verify <计划.json> <回执.json>`。失败说明原因，仅在同一私聊提供可播放的压缩版，不能记送达。
