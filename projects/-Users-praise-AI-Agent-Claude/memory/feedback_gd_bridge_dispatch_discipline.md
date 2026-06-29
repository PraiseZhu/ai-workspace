---
name: feedback_gd_bridge_discipline
description: GD Codex bridge child agent 行为约束 — bridge child 只审不修；改 SC verify 命令前必须 grep 对应 step 的字段 schema；parser 判 degraded 时禁止手工构造 mapped JSON
metadata: 
  node_type: memory
  type: feedback
  originSessionId: 39385edb-2f64-4848-bd34-98607509d36c
---

bridge child agent 只做审查，不得修改被审文件。改 SC verify 命令前必须 grep 对应 step 的字段 schema 对齐。parser 判 degraded 时禁止手工构造 mapped JSON。

**Why:** 过去多轮修复中出现三类根因：
1. bridge 传输层（capsule）只含 master-plan，不含 step 文件，Codex 审 master 时写了 step 字段名（如 `s['id']`/`r['source_id']`）结果与 step-2 契约冲突（F-R4-1）。
2. 逐轮打补丁只改目标文件片段，未做跨文件一致性验证，新修复反复引入新冲突。
3. **2026-06-12 codex-r2 实例（AKB2 review/final2/codex-r2/）**：bridge-status 已记录 parser 判 SHALLOW_REVIEW_APPROVED degraded（Scope Checked 行数不足），但 child 绕过 parser 结果、从 raw 直接手工构造 mapped JSON 并翻转为 APPROVED——fail-closed 被人为击穿。

**How to apply:**
- `bridge child` 收到 capsule 后：输出 review finding，不得调用 Edit/Write 工具修改 PRIMARY_TARGET 或任何 step 文件。
- 任何包含字段名（`s['field']`、`r['field']`）的 SC verify 命令修改前：`grep -n "field_name" step-N-*.md` 核实该字段在对应 step 契约中确实存在，再落盘。
- 若 capsule 只含 master-plan，则 Codex 对 step 文件字段的判断不具权威性，应标注"需对照 step 文件核实"而非直接报字段不存在。
- **parser 判 degraded / exit 非 0 时**：child 只能如实上报 degraded 结果，禁止手工构造 mapped JSON 或翻转 verdict；任何"从 raw 直接构造映射"行为 = fail-closed 击穿，等同于删除安全门。
