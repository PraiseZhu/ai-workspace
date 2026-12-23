> 子 issue · 总 issue {{repo}}#{{parent}} · 并行组 A · 执行类型 视频 · 对应 1 个 PR（PR 指向 main）

## 目标

按 {{revision}} 制作 {{segment}} 段，时间范围 {{interval}}。

## 原因

定稿依据见 {{references}}。

## 范围（可改）

- `films/{{code}}/shots/{{segment}}/**`：制作记录
- `films/{{code}}/orders.jsonl`：订单账本
- `assets.json`：媒体清单

## 不做

不改其他段，不公开发布。

## 依赖

无，随时可开工

## 界面与交互预期

不涉及：只制作媒体，不改界面。

## 界面稿

不涉及

## 绝不能发生的事

不得跳过确认、覆盖原件或重复下单。

## 真实环境

涉及：外部服务和私有仓。

## 验收标准

- [ ] SC1 480P 草稿获确认后升 1080P，核对两次订单和实测时长，相差不超过一帧。验证：github-live

## 待定问题

无
