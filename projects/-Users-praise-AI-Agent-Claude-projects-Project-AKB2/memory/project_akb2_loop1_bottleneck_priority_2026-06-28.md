---
name: project_akb2_loop1_bottleneck_priority_2026-06-28
description: AKB2循环1满仓0/18根因定型(代码/机制/参数/数据4类判据)+P0-P4执行阶段;加权分=0实锤、repair补不出真机制是12篇主因、12篇缺陷分布;90%可能不可达(源真薄则该拒)
metadata: 
  node_type: memory
  type: project
  originSessionId: 735d1afe-cdc7-45ae-8d02-020923cd9b42
---

# AKB2 循环1 满仓 0/18 — 根因定型 + P0-P4 阶段(2026-06-28 定,7 worker 盘查后)

承接 [[project_akb2_content_lane_plan_split]](超越其执行排序)、[[project_akb2_loop1_calibration_2026-06-25]]、[[project_akb2_reliability_bugfix_2026-06-25]]。

## 当前状态(2026-06-28)
- 分支 `integration/loop1-content-quality`(worktree `projects/akb2-integ-wt`),HEAD=5dde324,独占。
- 本会话已提交 4 个修(离线 1633 绿):R1 命令判定 76007d4 / R2 grader concept prompt 6f7f04a / B1 repair透传 3c0c107 / wA#3 PASS证据链 5dde324。
- **满仓重跑仍 0/18 正样本**(负样本 2/2 正确拒)。但失败从"上游"移到了"评分+修复":R1+R2 把原来死在命令误判(5)/grader(7)的 12 篇全推进到了 repair。per_segment={repair_loop:13, integrity_floor:2, admission:2, distill_compose:1};rounds={3:12,2:1,0:7}。
- **重大再诊断**:上轮报"grader 环境不可用"是误判——gpt-5.4 实际在线,是 concept prompt bug(R2 已修,live 实测直出)。grader env 不是问题。

## 4 类问题定型判据
- **代码 bug**:能指到函数/行 + "正确行为"明确(行为≠设计意图)。改代码,有单测。
- **机制问题**:没哪行写错,是某环节结构上没能力达成目标。改设计,代价大。
- **参数问题**:逻辑对,只是阈值/权重/轮数/尺度数值要校准(改 rubric.yaml/配置,不动判定代码)。
- **数据/源问题**:管线判定正确,是源文档本身不达标。换源/拒收/改 corpus 预期,不改管线。
- 关键:有些问题现在定不了型,因缺观测——必须先补 `repair trace 落地` + `admission lane_reason 日志`,才能定 lane 误判根因 + 12 篇该救该拒。

## 全问题主表(类型/定位/影响/确信/阶段)
| 问题 | 类型 | 证据 | 影响 | 阶段 |
|------|------|------|------|------|
| 加权分=0(grader 不吐逐维 score) | 代码 | gap3本地复现;weighted_score.py:105-118,grader.py:360/399 | 全 concept | P0 |
| score 尺度没钉死(0-1 vs 0-10,阈值6.5会漂) | 代码+参数 | gap3 | 全 concept | P0 |
| must-cover 字面量渲染不进"操作步骤" | 代码 | gap1 trace:#0/2/8/17 反复同字面量未渲染 | 4篇 | P0 |
| #16 命令残留(单字`和`/表格碎片当命令) | 代码 | raw_verify denylist 不全 | 1篇 | P0 |
| lane 误判 concept→procedural(#6/15) | 代码or参数(待定) | factory确证,但缺 lane_reason 日志定不了根 | 2篇 | P0补观测→P2 |
| repair 补不出 raw 没有的真机制 | **机制** | gap2能力矩阵+gap1:#1/3/5/9/10/14 B层发散 | 6-7篇 | P1定性→P2 |
| A/B拉扯+diff锁死跨节修复 | 机制 | gap2;repair.py:1692-1722 | 部分12篇 | P1看trace |
| 图谱resolve repair够不到(known/pending不进prompt) | 机制 | gap2 | 6篇 | P2 |
| B层语义缺陷该救vs该拒 | **参数or数据(未决)** | gap1明说ledger判不了,需语义审计 | 6-7篇 | P1审计 |
| admission误杀官方文档(#12/13 non_knowledge) | 代码/参数(gemini-flash) | factory | 2篇 | P2 |
| promote默认proposal非active(AKB2_AUTO_PROMOTE≠1) | 参数 | gap3 | 全部 | P1确认 |
| reject后门(wA)+测试诚实债(wB) | 代码 | wA/wB审查 | 隐患 | P2 |
| 流程过复杂/重叠门(每道能单独否决) | 机制(架构债) | 全程 | 全局脆弱 | P3绿后 |

## 执行阶段(按依赖,先补观测再定性再分类处理)
- **P0 确定性代码修+补观测**:①加权分=0+score尺度钉死0~1 ②must-cover渲染 ③#16命令 ④【观测】repair trace默认落地+admission lane_reason日志。出口:离线绿→重跑满仓。
- **P1 重跑+定性未决**:看代码修完动到几篇;【语义审计】派worker对B层卡死篇做raw vs候选 vs grader指控的独立裁决→定"grader太苛(参数)"还是"源真薄(数据该拒)";看trace定A/B拉扯/location锁;确认active vs proposal。出口:12篇逐篇定性。
- **P2 据定性分类处理**(内容由P1决定):太苛→调rubric参数;机制可修(location/拉扯)→改repair;源该拒→改corpus expected/换源;顺带修lane/admission/reject后门/测试债。出口:满仓到"可达上限"+负样本100%拒。
- **P3 收尾合并**:Codex异族审→合main。
- **P4 绿后(可选)**:架构收敛(合并重叠门、显式契约、砍重复命令逻辑)。

## 关键实锤事实(资源锚点)
- ledger 路径:`/Volumes/AKB2/.../staging/quality-ledger.jsonl`(实际 `~/Obsidian/Praise Space/AKB2.0/staging/`);本轮 abort 行带 `details.final_defects` + `repair_trace_paths`(3个round-*.json)。12篇缺陷全可读。
- 加权公式:`Σ(score×weight)` 不归一化;concept 7维权重和10.0,阈值6.5。score 0~1制则6.5=平均0.65合理;若模型吐0~10则阈值形同虚设(误放风险)→P0必须钉死0~1。
- 12篇聚类:A层(must-cover/how-density)5篇(#0/2/8/11/17);图谱resolve+B层实现机制H2 6-7篇(#1/3/5/9/10/14);entailment/解读分离1篇(#7)。命令重查在最终残留中为0(R1有效)。
- repair=5个确定性回填器+deepseek只改"已存在且location命中的H2/H3小节";不改frontmatter/不补缺失H2/不改raw/known/pending。
- integrity_floor 在评分之前(不是之后);concept F4要≥3命名机制组件+因果边。

## 诚实前提(必须先讲清)
**90%/17篇可能本身不可达,且不是bug**:若P1语义审计发现部分源真没足够"概念机制",分层标准正确拒了它们,问题在corpus把薄文档标成expected=ingest。那种情况"达标"应改为"够格的都过+该拒的都拒",不硬凑18。此判断P1才能下,不预设。

## 护栏(改任何东西不得破)
concept F4不放宽 / novelty不豁免 / 负样本必拒 / fail-closed / operations.scan不收窄 / Maker-Checker异族分离(grader保留interpretation_entailment硬判) / 二值地板不可用加权补偿 / 不靠造假绿测试。判定级改动改完过Codex异族审再合。

## v2 目标架构:多源提炼+概念图谱锚定(2026-06-28 与用户对齐,spec 已落 specs/multi-source-distill/spec.md)
解决"源真薄单篇成不了页"的根。锁定决策:
1. **准入用 deepseek**,砍 gemini-flash(准入判源不判产物,不破异族;回到 maker=deepseek/checker=gpt-5.4 两模型)。注:gemini-flash 做准入是 2026-06-13 起的旧代码漂移,非本会话加;宪法里 gemini 本是"兜底",用户原以为准入用 deepseek。
2. **raw 门清晰但不严**:只确定性挡"不可用"(抽取成功/非噪音/去重/领域相关);how密度/机制/新颖/车道全挪到提炼阶段判→顺带简化准入。
3. **概念图谱锚定路由,不用 embedding 聚类**(相似≠同一概念,会混):提不出页的 raw→deepseek 判讲哪个概念→挂 pending 槽(复用 known_concepts+pending_queue+图谱边);embedding 仅降级做新概念去重召回。
4. **触发**:某概念槽 ≥K 个不同源料够→只对该概念 N:1 合成出页;单篇够厚走 1:1 快路径;超时标"源不足"告警。
5. **不混保证(双保险)**:输入只喂挂该概念的料、不卷图谱邻居 + F4 因果边连通兜底(混了连不起来自动拒)。
6. **v1 只做 create(攒够出新页),不碰已有页**;update(新 raw 并入已有页+重评分+版本)留 v2;升星(wiki→wiki 无新料深化推高How)独立未来,与多源提炼正交。
7. **强依赖 P0**:N:1 出来照样过 grader/加权门,加权分=0 不修(P0)则合成多好也是0分。**P0 先于 v2**。eval harness 需从 1:1 改 N:1。
已确认参数:concept 阈值 6.5→6.0;满仓走 active e2e(AKB2_AUTO_PROMOTE=1,不只 proposal);score 尺度钉死 0~1(否则阈值形同虚设)。
8. **GD plan 路径 = B(用户已授权,待执行)**:走完整 `/gd plan` 机器但把 GOAL_SOURCE 从 GD v7 反填表目标换成 AKB2 自己目标(宪法+content-lane spec)——偏离 gd.md 硬编码 GOAL_SOURCE,用户已授权此偏离;注意 GD anti-fill 红线(不生成 generic 改进 token、目标链锚 AKB2)。

## 交接档(冷启动操作层,2026-06-28)
完整交接(状态/命令/决策/待办/安全)落 `projects/akb2-integ-wt/plans/gd/2026-06-28-loop1-handoff.md`(worktree,随 integration/loop1-content-quality 分支);执行计划落同目录 `2026-06-28-loop1-execution-plan.md`。接手先读交接档第1节(环境)+第6节(下一步)。
