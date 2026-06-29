# AKB2 loop1 修复 goal SC 清单（场景B，bug 分诊汇总来源）

> 来源：本会话 ISSUE-1~9 汇总 + worker round-4 review（plans/gd/2026-06-27-loop1-round4-gpt55-review.md）。
> worktree：/Users/praise/AI-Agent/Claude/projects/akb2-integ-wt（integration/loop1-content-quality @ 67bf626）
> 全局验收：满仓 factory_acceptance=true 且 positive_pass_rate≥0.9 且 negative_reject_rate=1.0 且 rounds 出现 key>0。

## SC 清单（按 root-cause 优先级）

- **SC-1【P0，ISSUE-1+3 合并】lane 分类器改 intent-based**
  - 修法：移除 `_classify_content_lane`（admission.py:575-579）的 `operations.count>=2 → procedural` 短路；改 LLM 主判 intent + deterministic 仅作强 procedural 信号（shell command density / imperative step density / 明确 how-to 标题结构）；illustrative code/API/编号机制点不短路。
  - owned：src/akb2/quality/admission.py + tests/test_admission_lane.py
  - 验收：① 3 条 regression 单测——`concept intent + 2 fenced illustrative calls`、`concept intent + 3 numbered mechanism bullets`、`concept intent + API names in prose` 均判 concept（当前判 procedural）；② 不破坏现有 mixed→procedural 测试；③ 满仓 how_tendency 8 + procedural F4 4 清零（批次满仓验）。

- **SC-2【P1，ISSUE-2】compose 空图谱不出占位符行 + dropped meta**
  - 修法：`_build_body`（distill.py:4102-4106）全过滤空时不出 `| （无相关概念） |` 表格行，改输出普通段落/空状态 comment；`_filter_resolvable_graph_edges` 返回 dropped_edges 或 compose meta 写 `graph_edges_dropped=[{target,reason}]` + `graph_empty_after_resolve_filter=true`。
  - owned：src/akb2/quality/distill.py + tests/quality/test_graph_resolvability.py
  - 验收：① 单测覆盖 `_build_body` 空过滤后 self-gate 不报 A4 placeholder；② dropped meta 可见（非静默）；③ 满仓 A4 placeholder 4 条清零。

- **SC-3【P2，ISSUE-4】discovery.py Scrapling 残留**
  - 修法：读 discovery.py:319，若真调 `.fetch` 改 `.get`（classmethod）；若 mypy 误报加 `# type: ignore` + 注释。
  - owned：src/akb2/quality/intake/discovery.py
  - 验收：① `mypy src --explicit-package-bases` 不再报 discovery.py Fetcher.fetch；② discovery 路径不抛 AttributeError。

- **SC-4【P2，ISSUE-7】SG-template-residue 定位+修**
  - 修法：先读满仓 Knowledge Engineering 候选页 + SG-template-residue 检查实现，定位模板残留源，再修。
  - owned：待定位（likely src/akb2/quality/distill.py 或 checks_structural.py）
  - 验收：满仓 SG-template-residue 1 条清零。

- **SC-5【P2，ISSUE-5】SC-5 加 traceability meta**
  - 修法：integrity_floor 空 grounded 豁免时返回/写 `traceability_skipped_no_grounded_anchor=true`。
  - owned：src/akb2/quality/integrity_floor.py + tests/quality/test_integrity_floor.py
  - 验收：① meta 标记可见；② 现有 SC-5 测试绿 + meta 断言。

- **SC-6【P1，ISSUE-9】满仓失败谱回归 fixture**
  - 修法：how_tendency / procedural F4 / A4 placeholder 各保 ≥1 条 recorded candidate 或 fixture。
  - owned：tests/（或 evals/）
  - 验收：3 条回归 fixture 存在 + 绿（依赖 SC-1/2 修通后抓最准）。

- **SC-7【P3 optional，ISSUE-8】SC-4 归一化匹配收紧**
  - worker 评"可接受"，可暂缓。验收：SC-4 现有测试绿 + 满仓 SG-must-cover 不回升。

- **SC-8【hard_stop，ISSUE-6】typecheck.yml 是否并 integration**
  - 需用户拍板（并到 integration 让 PR #7 跑 mypy，或留 main）。**不自驱，停报。**

## 硬边界
- 不写 ~/.claude/**（除 ~/.claude/.goal/ 本清单）。
- 不向 vault 写 .py/.sh（宪法 P5）。
- 不在 main 上改，所有改动在 integration 分支。
- 满仓重跑用 ANTHROPIC_API_KEY（sk-LY7…5V6w，有预算）；quota 不足停报。
- 改 CI 配置（typecheck.yml 并 integration）→ 硬停告知（SC-8）。
- 偏航检测：每轮改完必须批次满仓验（不只离线绿）；发现"改了不涨"停报。

## 轮次预算
N = 8 SC × 3 = 24 轮（上限 30）。到顶或 hard_stop 即停报。
