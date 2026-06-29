---
name: project_akb2_loops_origin
description: AKB2 7 循环定稿来源 — fable 2026-06-12 设计会话演化轨迹 + 被砍的成本预算循环 + 原始 jsonl 行号锚点
metadata: 
  node_type: memory
  type: project
  originSessionId: 3733add4-ef30-48dc-9c41-1b3682188f04
---

AKB2 7 循环（内容质量/宪法治理/星级/源汰换/图谱/检索/管线修复）+ Ring3 进化的定稿，来源是 2026-06-12 一场和 **claude-fable-5** 的设计会话，落盘在 `docs/loops-design-decisions.md` §7-§8 + §10 + `docs/constitution.md` v1.1.0。定稿文档只记结论，不记演化过程。

## 演化轨迹（不是一步定稿）

1. **三循环**（更早）：内容 / 翻译 / 复利 — fable 在 L951 结尾自述"三循环升级为四环"
2. **四环**（L951，即用户口中"当时零星片段"）：Ring0 内容 / Ring1 治理(含 4 子功能:图谱体检/目录规范/冷热淘汰/星级合成) / Ring2 修复 / Ring3 进化
3. **八循环总表**（L1042，fable 列）：内容质量 / 宪法治理 / 星级 / 源汰换 / 图谱 / 检索 / **成本预算** / 管线修复
4. **七循环**（L1078，用户亲手砍）：去掉成本预算，剩 7 个 — 这就是定稿循环 1-7 的原型
5. **八要素卡**（L1083，fable 展开 7 循环）→ 进 `loops-design-decisions.md` 定稿

## 被砍的成本预算循环（fable L1042 #7，用户 L1078 亲手砍）

- ①标准：月 token ≤ 预算、单篇成本 ≤ X，**前提质量达标率不降**
- ②感知：每节点 token 账本
- ④收敛：模型降档 A/B（pro→flash）、prompt 瘦身
- 痛点：7×24 账单失控，或为省钱悄悄降质
- 去向：没做成独立循环，降格成**宪法原则 4「预算显式/失败可见」**（横切约束，不单独成环）

## 八要素的由来（L1064）

fable 原提五要素（标准/感知/驱动/收敛/裁决），用户追问"够不够"，fable 对账黄金样张后承认只覆盖控制面，补基座面三要素（⑥心跳 ⑦状态 ⑧技能包）= 5 控制面 + 3 基座面。这是第二次用样张抓出缺口（第一次是 skill 包）。

## 原始会话锚点（下次要翻直接用，别整个 Read 5.7MB）

- 文件：`~/.claude/projects/-Users-praise-AI-Agent-Claude/b14ba614-c79b-42d2-bbba-9d6e3b762f68.jsonl`
- 时间：Jun 12 20:56，2679 行 5.7MB，模型 claude-fable-5
- 关键行：L946 用户提问 / L951 四环总图 / L1042 八循环总表 / L1064 八要素升级 / L1078 用户砍成 7 / L1083 七循环八要素卡 / L1102 循环1全链版 / L1121 拆 4 Plan
- 提取方式：python3 逐行 json.loads，按行号切片，不要 Read 整个文件

**Why:** 这场会话是 7 循环 + 4 Plan + 四环 + 八要素的源头，但散在 5.7MB jsonl 里。成本预算循环被砍这件事定稿文档里看不出，只能从 L1042→L1078 对比看出来。用户 2026-06-23 曾让我翻这个记录（claude-mem #P1987），2026-06-25 再次要求，第三次翻就费了。

**How to apply:** 下次问"7 循环怎么来的/成本预算为什么没有/四环怎么演化成 7 循环/当时和 fable 讨论了什么"，先查这个 memory，要原文去 b14ba614.jsonl 按行号提取。星级循环 3 现在暂缓见 [[project_akb2_star_rating_deferred]]；How 重构（循环 1 的 repair 节点）见 [[project_akb2_how_refactor_model_split]]。
