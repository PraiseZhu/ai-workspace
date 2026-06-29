# Memory Index

> 三区分层（2026-04-14）：priority（始终注入）/ workspace（7天过期）/ manual（用户控制）

---

## 🔴 Priority（SOD 始终读取，永不过期）

### 用户画像
- [统一用户画像](priority/USER.md) — 角色/偏好/沟通风格/技术栈集中管理

### 行为纠正（feedback_*）
- [PRD 必须持久化到文件](priority/feedback_prd_persistence.md) — PRD 写入 docs/prd/，不可仅在对话中完成
- [落地版PRD强制ultraplan](priority/feedback_prd_ultrathink.md) — Phase 3-7 强制 /ultraplan；Claudian 强制 max 模型
- [压缩后保持中文](priority/feedback_chinese_after_compaction.md) — compact 后续接也必须中文输出
- [不要被动监控](priority/feedback_no_passive_monitoring.md) — 后台任务不 sleep+tail 循环，设监控后做其他事
- [SOD 待办带项目名](priority/feedback_sod_todo_project_name.md) — 开工简报待办每条标注项目名称
- [能不用MCP就不用](priority/feedback_avoid_mcp.md) — 优先 CLI/SQL/直接文件操作
- [方案以目标和效果驱动](priority/feedback_outcome_driven_proposals.md) — 以目标+效果为核心，不以改动量小为卖点
- [EOD减少审批弹窗](priority/feedback_eod_minimize_prompts.md) — 收工合并写入，目标≤4次工具调用
- [联想不要太发散](priority/feedback_less_divergent.md) — 基于直接证据，不过度推理
- [全局模型路由规则](priority/feedback_model_routing.md) — 方案→Opus，探索→Haiku，构建/安全→Sonnet
- [续接会话必须重新预读AKB](priority/feedback_akb_prefetch_continuation.md) — continuation 也必须重跑 akb-prefetch
- [不确定就搜不搜就别说没有](priority/feedback_search_before_claiming.md) — 问"有没有X工具"先搜 GitHub，不可凭记忆断言
- [用户没说收工时不要催](priority/feedback_no_eod_push.md) — 任务做完只报状态，不等用户说 EOD
- [深度研究默认自动入库](priority/feedback_research_default_ingest.md) — 评估/深度研究 skill 默认 AKB 入库
- [评估必须Skill invoke+Vault门控](priority/feedback_skill_invoke_and_vault_gate.md) — 触发词命中 invoke skill，入库走门控
- [/review必须走Codex watch](priority/feedback_review_codex_watch.md) — cross-review 走 codex-send-wait，不用本地 agent
- [Plan mode不重复输出计划](priority/feedback_plan_mode_no_duplicate.md) — 不写 plan 文件+ExitPlanMode 传同一正文
- [/gd 子agent并发上限2个](priority/feedback_max_parallel_agents.md) — /gd plan/execute 并发 agent 最多 2 个
- [/goal 综合上下文优于忠实复述](priority/feedback_goal_synthesis_over_fidelity.md) — 综合 plan+评审 finding+实测发现
- [子agent派发纪律](priority/feedback_subagent_dispatch_discipline.md) — 单步单发/每波≤2/超3×预期主动kill/必后台,违例$130实录
- [GD bridge child 审查纪律](feedback_gd_bridge_dispatch_discipline.md) — bridge child 只审不修；改 SC verify 命令前必须 grep step 字段 schema；parser 判 degraded 禁止手工构造 mapped JSON（2026-06-12 codex-r2 击穿实例）
- [反馈用通俗易懂方式](priority/feedback_plain_language.md) — 先说人话结论、术语必翻译、用类比、分层不糊、落到可执行下一步；通俗但不省关键技术细节

### 项目决策（project_*）
- [Project GD /gd 升级总计划 v7](priority/project_gd_upgrade_plan.md) — Claude-first 四阶段链路，Codex 收窄为 cross-review sidecar，v7 锁定
- [AKB概念归并 v1](priority/project_akb_concept_consolidation.md) — v1 上线(15群组/24wiki/16概念)，v2 待 Plan agent
- [PRD两阶段拆分](priority/project_prd_two_phase_split.md) — T2a概念版+T2b落地版，10项业界标准增强
- [AKB管线翻译解耦](priority/project_akb_pipeline_decouple.md) — 翻译从前置依赖→独立用户便利层，17文件5Phase
- [AKB视频管线账号统一](priority/project_akb_video_account_unified.md) — video_researcher profile alt→default，根治 notebook bug
- [AKB Ollama 完全移除](priority/project_akb_ollama_removal.md) — OllamaClient全清+Ollama.app卸载，后端 llama-swap+litellm
- [Project Rosetta 设计决策](priority/project_rosetta_design_decisions.md) — Figma 多语言批量插件 MVP 全部锁定
- [Claudian 一键补丁系统](priority/project_claudian_patch_system.md) — 5项自定义补丁统一恢复脚本
- [Project GD + AKB2 review-chain 收口](priority/project_gd_akb2_review_chain_priority.md) — 5 P0 + 2 P1 + 4 P2，拆 Plan A+B
- [Project GD capsule L1+L3 减重](priority/project_gd_l1_l3_capsule_externalization.md) — Target 外置 capsule 75KB→21KB(-72%)
- [AKB2 抓取工具栈锁定](priority/project_akb2_scraper_toolstack.md) — 保留 blog/site scraper+5 pipeline，新引入 Docling/Scrapling/yt-transcript/Firecrawl
- [Sentinel MR 审查工作流](priority/project_sentinel_mr_workflow.md) — 3 skill + commit grep 轻检 + MR 8维度深检
- [L2(/review2) 审查工作流重设计](priority/project_gd_l2_review_workflow_redesign.md) — 三档自动判定+确认、Baseline 收敛、Python controller，spec v3 已锁 MR !8
- [AKB2 loop 工程设计定稿](priority/project_akb2_loops_design.md) — 7循环4Plan、黄金样张体系、五闸自动升格(待修宪)、星级0-3，MR !10
- [AKB2 vault 两机路径不同](project_akb2_vault_syncthing_migration.md) — 主力 `/Users/praise/Obsidian`、mac mini `/Volumes/AKB2`;共享文件(vault.toml/skill)死结,以 mac mini 生产值为准+主力 env 覆盖
- [AKB2 CQL 本机可测 5 卡点+3 计划](project_akb2_cql_mainchain_blockers_2026_06_18.md) — 不是只差 repair:黄金样张缺/intake 14:18 fetch_failed/修宪未应用 vault/repair 4 根因/SC 跑;纠正"80% 通只 repair 撞墙"误报;Plan-A 主攻(5卡点同一闭环)

---

## 🟡 Workspace（7天自动过期，工作区级别）

- [/goal 提示词模板](workspace/ref_goal_prompt_templates.md) — 已升级为 skill（goal + goal-review），保留为参考原文
- [bash 3.2 大小写转换限制](workspace/lesson_bash32_lowercase_no_param_expansion.md) — macOS bash 3.2 不支持 ${var,,}，用 tr 替代
- [Claude Mem + Syncthing 冲突](workspace/lesson_claude_mem_syncthing_conflict.md) — 跨设备同步时 DB 冲突的修复与预防
- [worktree 未提交改动 resume 时丢失](workspace/lesson_worktree_uncommitted_lost_on_resume.md) — worktree 会话恢复被清理，及时 commit 到持久分支；fsck 救 dangling commit

---

## 🟢 Manual（用户手动管理，永不自动清理）

（暂无）

---

## 归档记录

- 归档条目 9 项（见 archive/）