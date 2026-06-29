---
name: project_akb2_loop1_p0_execution_2026-06-29
description: "循环1 P0 执行结果——p0-1 \"强制 0~1 score\" 前提被 p0-6 真跑证伪,改 pass 派生后满仓 5.56% 基线;剩余 repair/admission 调参属 P1"
metadata: 
  node_type: memory
  type: project
  originSessionId: b1174669-1083-47fd-b34e-170fd654cd2e
---

2026-06-29 执行 loop1-content-quality 的 P0(分支 `integration/loop1-content-quality`,commits bfcc104 → 448df00 → 0a4126b → 4af008a)。glm-5.2 写码 + gpt-5.5 异族审 + claude 屏障的双审流水线。

**核心发现(p0-6 真跑实锤,非显然)**:gpt-5.4 真机 grader 吐 `{dimensions(含 pass+defects), interpretation_entailment}` 但**不吐逐维 0~1 score**。p0-1 原方案"schema score-required + prompt 钉 0~1 强制产出"**对真实模型无效**——致 concept parse fail → fallback gemini → 异族拒 → **concept 5/5 全灭 rounds=0**(比 p0-1 前的 rounds=3 repair 更差)。修法(用户裁决 Option A,合宪法原则 8 pass/fail 非连续分数):**concept weighted_score = Σ(weight × (1.0 if pass else 0.0))**,从模型真吐的 pass 派生,撤销 score-required。procedural 仍读 score(零回归)。

**p0-6 基线**:positive_pass_rate 0% → **5.56%(1/18,#4 黄金样张 proposal_passed)**、negative_reject_rate=1.0、无 systematic abort。代码层部署就绪。

**剩余(非代码 bug,属 P1/P2)**:per_segment `{repair_loop:10, admission:7}`。repair 10 = distill_no_converge 9(repair 补不出真机制,P1 语义审计救/调/拒)+ poisoned_trace 1(正确拒)。**admission 7 含 #12/#13/#16 = code.claude.com 官方文档被误拒**——[[project_akb2_loop1_calibration_2026-06-25]] 里 gemini-flash 的同篇误杀,**p0-4 换 deepseek 未解**(deepseek admission 仍误判官方文档为 non_knowledge/how_tendency/novelty),需 admission prompt/参数调参。live 正样本 0/15 符合 handoff §7"90% 可能不可达且不是 bug"。

**raw_verify 副线**:p0-3 命令形态豁免被 gpt 连查 8 轮漏洞(裸小写→单管道→多级管道→字符集→marker绕过→CJK吞命令→excerpt绕过),最终收敛到"命令检测无条件最先、豁免只对非命令 cell"。P3 残留:大写 ASCII/纯 CJK 命令名仍豁免(gpt 判可接受)。

承接 [[project_akb2_loop1_bottleneck_priority_2026-06-28]]。下一步:P1 语义审计(用 ledger 的 trace+lane_reason 逐篇定性)+ admission 调参甄别官方文档误拒(p0-4 遗留)。
