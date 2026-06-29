---
name: feedback-goal-synthesis-over-fidelity
description: /goal 提示词应综合 plan + 评审 finding + 实测发现，不做 plan 的机械派生
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 91d06e93-f13e-48f1-a824-012c984edf81
---

# /goal 提示词：综合上下文优于忠实复述

用户偏好（2026-05-17 确立）：生成 `/goal` 执行提示词时，**应主动综合**当前会话所有相关上下文，包括：

1. 已批准 plan 的字段（SC / NON_GOALS / 硬边界 / closure 路径等）
2. 评审过程中发现但未回灌 plan 的 finding（如 plan §3 写"template 已存在"但实测缺失）
3. 实测发现（如 bridge graceful 处理 missing template）
4. 实施期修正建议（如 "按字面读会少建文件"提醒）

**不要**机械等"先回 plan 改两行再生成 /goal"——执行者拿到 /goal 应能直接落地，不需要自己再走一遍评审。

**Why**：
- plan 是 source of truth，但 plan 经过评审后已经"过时"——评审 finding 是 plan 之上的真实状态
- /goal 是给执行者用的，执行者没参与评审，不知道 plan 哪些地方有矛盾
- 把 finding 嵌进 /goal，执行者按修正后的指令做，不会被 plan 旧措辞误导
- 比"先 patch plan 再发 /goal"省一轮

**How to apply**：
- 生成 /goal 时主动嵌入评审 finding 和实测发现到"执行上下文"或"权威计划"字段
- 在嵌入处明确标出（如"F1 实施期修正"），但不需要等用户许可
- 末尾 `⚠ 推断值` 可以保留，但综合内容不必标为"推断"——它是基于评审证据的修正
- 不要主动建议"先改 plan 再发 /goal"作为唯一选项，那是把综合工作推回用户

**相关**：[[feedback-suggestion-honesty]] — 综合 ≠ 凭空发挥，每条嵌入的修正必须有评审或实测证据；[[project-gd-akb2-review-chain-priority]] — review-chain 任务边界本身就是综合产物
