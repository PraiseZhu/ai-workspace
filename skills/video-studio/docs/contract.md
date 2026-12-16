# 镜头契约

模块文件：`scripts/lib/contract.mjs`、`scripts/commands/contract.mjs`。

## 合并来源

`vs.mjs contract --film <目录> --shot <镜头号> [--bible <设定卡.json>] [--json]` 按以下顺序合并生成单一镜头契约：

1. 系列设定卡（`--bible`、片子内 `bible.json` 或资料库 `data/series/<series>/bible.json`）中的特征与禁止项
2. `film.json` 中的片子铁律（`style.iron_rules`、`style.must`、`style.never`）与角色铁律
3. `shots.json` 中该镜头的 `must_keep`、`never`、`hands_visible`、`face_closeup`、`props`、`targets` 与片子 `required_chain`

## 输出结构

每条检查项固定包含：

- `id`：检查项唯一标识
- `kind`：`must` 或 `never`
- `detector`：`program` 或 `vision`
- `text`：规则描述
- `question`：可直接供验片或程序核对的提问句

顶层字段包含：

- `shot`、`mode`、`frames`、`duration_sec`
- `action_by_sec`：关键动作完成时间上限（未显式指定时按 `duration_sec × 1.25` 计算）
- `props`：跨镜服饰与道具列表
- `targets`：参考帧与亮度/冷暖/色板目标
- `expected_events`：做法 C 镜头附带的设计内短时事件帧号范围数组
- `contract_sha256`：规范化 JSON 的 SHA-256 摘要

## 一致性保证

- 相同输入多次运行生成的 `contract_sha256` 完全一致。
- 改动 `film.json` 铁律、设定卡或镜头字段中的任意 1 个字符，`contract_sha256` 立即变化；旧验片报告在视频下单门禁中会触发 `CONTRACT_CHANGED`（退出码 `3`）。
