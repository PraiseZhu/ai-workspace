---
name: Skill 触发词必须扫描
description: 用户消息中含触发词时必须 invoke 对应 skill，不可凭主观判断跳过。"评估"→deep-research 是典型案例。
type: feedback
---

用户发"评估"+ GitHub URL，应触发 `deep-research` skill，但 Agent 凭主观判断"这个够简单"直接用 WebFetch 手动处理，跳过了 skill。

**Why:** skill 文件中已明确定义"评估"为触发词，Agent 的主观判断绕过了已有规则。这是 B1.5 违规（触发词扫描缺失/命中未执行）。

**How to apply:** 每次收到用户消息时，第一步是对照 `rules/skill-trigger-scan.md` 的触发词表扫描。命中则 invoke，不命中才正常处理。绝对不能因为"觉得自己能直接做"而跳过。
