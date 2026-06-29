---
name: project-akb2-loops-design
description: "AKB2 主链路 loop 工程设计定稿 — 7 循环 4 Plan,黄金样张体系,五闸自动升格(待修宪),星级 0-3"
metadata: 
  node_type: memory
  type: project
  originSessionId: b14ba614-c79b-42d2-bbba-9d6e3b762f68
---

AKB2 loop 工程设计已定稿(2026-06-12),权威记录:`Project AKB2/docs/loops-design-decisions.md` + `docs/main-pipeline-golden-sample.md`(14 步验收基准)。分支 `feature/main-pipeline`,MR !10。

核心决策:
- 黄金样张 = `wiki/sources/addy-osmani-loop-engineering.md`(正样本)+ 2 负样本(Zynd 洗稿、谷歌 I/O 简报必拒);新机制设计必须过样张八要素对账
- 模型:deepseek-v4-pro 提炼 / gpt-5.4 全量复核 / gemini-flash 兜底(拒 -preview;kimi/qwen 移出)
- 取消逐条人批 → 五闸自动升格(gate 10/10+confidence high+real_link+lint 0+复核 PASS),**需修宪**(CONTENT-STANDARD 不变量 3,Plan 1 内执行);入库无上限;score 废除
- 星级 0-3 封顶:同层共现(≥3 篇/30 天/≥5 次)才升格,混层只喂养不升星;翻译只翻 2 星(休眠)
- 架构:脚本骨架+LLM 函数+agent 在外;"自主决定下一步才上 agent"
- 循环模板八要素:标准/感知/驱动/收敛/裁决 + 心跳/状态/技能包
- 7 循环:内容质量(=主链路本体,URL→active 全链七段)/宪法治理(违法执法、法外立法)/星级/源汰换/图谱健康/检索效用(主 KPI)/管线修复(S/B/R 三档)
- 自治:L0-L4 分级,默许制(预告 24h 无否决即放行),L4 红线=价值函数+安全边界+宪法;watchdog 笨脚本兜底
- 4 Plan:①主链路+修宪 ②治理+图谱 ③API+检索 ④复利(等日志 4-6 周)
- 构建用 /goal 驱动,cross-review 走 Codex,并发 agent ≤2

关联:[[project-gd-upgrade-plan]](/gd 链路)、[[feedback-review-codex-watch]]、[[feedback-max-parallel-agents]]
