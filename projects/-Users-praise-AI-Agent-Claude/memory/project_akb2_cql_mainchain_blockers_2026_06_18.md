---
name: project_akb2_cql_mainchain_blockers_2026_06_18
description: AKB2 内容质量循环本机可测的真实阻塞链（5 卡点）+ 修正优先级 + 3 计划拆分，纠正前几轮"只差 repair"误判
metadata:
  node_type: memory
  type: project
  originSessionId: f0e8ae8c-4aa1-438f-8709-221c24c1ea00
---

2026-06-18 全盘调查（2 subagent）后纠正的认知：AKB2 内容质量循环离本机可测，**不是"只差 repair"，是 5 个串联卡点**。

**Why:** 前几轮判断"80% 地基通、只 repair 撞墙"是误报。实测（`reports/calibration/factory.json` 2026-06-13）：`positive_pass_rate: 0.0`，失败分布 `intake_raw 14 / admission 4`——18 正样本 14 个**死在抓取**，根本没走到 repair。repair 空转只是 4 卡点之一。

**5 卡点（顺序锁定，强耦合同一闭环）:**
1. **黄金样张 `addy-osmani-loop-engineering` 不在 vault**——wiki + raw 实物=0，只是 corpus.yaml/loops-design 的契约定义。→ SC-1 无重跑基准 + repair C+ 无标杆爬坡。**必须在 ④ 前**。
2. **intake 抓取对真 URL 大面积失败**——14/18 fetch_failed。→ SC-3 永 0%，repair 摸不到。校准 0% 主因不是 repair。
3. **vault 修宪未应用**——grep `akb2-quality-loop-v1`=0、`star_level`=0；CONTENT-STANDARD 还 `phase: A-finalization`；草案 `foundation-amendments-draft.md`(6-17)+`vault-amendment-draft.md`(6-13)都是 DRAFT。→ progress.md 说"Phase 4 ✅ 应用 vault 6 文件"是**误报**。五闸不生效，过闸只能 proposal。
4. **repair 4 根因全在**（repair.py 347 行）：①location 子串匹配错位(grader.py:218 自由生成 / repair.py:202-212) ②checks_structural.py:176 只认 H2 ③repair.py:53-71 整页重写+:100-132 逐字节 diff+:251-257 continue 整轮丢 ④repair.py:246-248 超时静默吞（`REPAIR_TIMEOUT_S` 定义 0 引用）。范式兑现点：脚本→agent 自驱爬坡（用户目标"agent 自己给 agent 提示词、自动达黄金样张、无需人喂提示词"）。
5. **SC-1/SC-3/SC-9 本机校准跑**——1-4 通了才能跑；修复点。

**修宪应用补充**：promote.py 代码层已加 reviewer:akb2-quality-loop-v1（Phase 6 做的），但 vault 标准文档层没应用——是"代码 ready、vault 未生效"，应用草案就能打通。

**修正后优先级:**
- P0 本机可测前置（顺序）：① 黄金样张入库 → ③ intake 修复 → ② 修宪应用 → ④ repair C+ → ⑤ SC 校准
- P1：Phase 8 收敛口径决断（L4：能到零缺陷→不动宪法；不能→据数据批"足够接近阈值"）
- P2 出货：本机 daemon + 源兜底(69/76) + G1-G4 + 部署 mac mini
- P3 铁律触发式：Plan2(循环2/5,库攒 orphan/共指)+Plan3(检索日志 4-6 周)+Plan4(循环3/4 真数据)
- 技术债：env 覆盖机制(vault.toml) / plist(Volumes/AKB2) vs vault.toml(本机)路径不一致 / pyproject 未锁 litellm+firecrawl-py / SC-4 停链用例缺 3-4 个（现只 3-4，缺满 7 段）

**3 计划拆分（按独立验收+回滚粒度，非按 P 级）:**
- **Plan-A 让循环1 本机测通（主攻）**：① ② ③ ④ ⑤ 五卡点强耦合同一闭环（黄金样张喂 repair、intake 通才到 repair、修宪应用 repair 收敛才有义），共享验收门 SC-3 端到端，**一个计划包+内部分 step**。技术债 env 机制/plist 路径/SC-4 停链补例进 Plan-A。
- **Plan-B 收敛口径+出货**：Phase 8 决断+本机 daemon+源兜底+G1-G4+mac mini 部署。Plan-A 收敛后才有数据决断 L4。
- **Plan-C 运营期循环（铁律触发）**：Plan2/3/4，数据依赖串行，现在写=AI 填表。

**循环1 真实目标（用户 2026-06-18 确认）:** 内容质量自动 loop 达黄金样张标准 + 持续扩 AKB2 wiki 层 + 评分升级机制；**agent 自己给 agent 提示词**把每天抓的内容提炼达黄金样张，**人无需不断喂提示词**。repair C+ 是范式兑现点（脚本→agent 自驱爬坡）。

**git 状态：** `feature/main-pipeline` 领先 origin 34 commits 未 push；工作区 32 modified+6 untracked；近期 commits 未触及 repair。

相关：[[project_akb2_loops_design]] [[project_akb2_vault_syncthing_migration]]
