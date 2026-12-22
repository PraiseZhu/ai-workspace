> 子 issue · 总 issue {{repo}}#{{parent}} · 并行组 B · 执行类型 视频 · 对应 1 个 PR（PR 指向 main）

## 目标

按 {{revision}} 和 {{sequence}} 拼接已验收的正片。

## 原因

定稿依据见 {{references}}。

## 范围（可改）

- `films/{{code}}/edit/**`：制作记录
- `films/{{code}}/orders.jsonl`：订单账本
- `assets.json`：媒体清单

## 不做

不改其他段，不公开发布。

## 依赖

等 #{{segmentIssue}} 合进 main 再开工（使用已验收正片）

## 界面与交互预期

不涉及：只制作媒体，不改界面。

## 界面稿

不涉及

## 绝不能发生的事

不得跳过确认、覆盖原件或重复下单。

## 真实环境

涉及：外部服务和私有仓。

## 验收标准

- [ ] SC1 核对成片顺序、音画和时长，记录最终确认、送达和私有附件校验码。验证：github-live

## 待定问题

无
