---
name: project-gd-l1-l3-capsule-externalization
description: Project GD bridge capsule 减重决策 — L1 外置 Target Artifact + L3 内容证据 validator，已在 worktree swirling-tickling-flask 实测验证
metadata:
  type: project
---

# Project GD: Capsule Externalization L1+L3 Decision

**决策日期**：2026-05-19
**生效位置**：worktree `Project GD/.claude/worktrees/swirling-tickling-flask/`（尚未合并 main）
**关联文件**：
- `scripts/gd-codex-bridge-review.py:build_capsule_text` — L1 改动
- `scripts/gd-validate-review-content-evidence.py` — L3 validator（新）

## 背景

GD `/gd review plan` 历史 12 轮 Sentinel master-plan review 中频繁出现 transport_failed。根因分析：
- 原 capsule 内联 4 份全文（Goal + Standard + Template + Target）
- Sentinel master-plan 47-55KB inline → 整 capsule 70-75KB
- xhigh reasoning + 大 capsule 触发 codex 写入侧 timeout / OOM

## L1 决策：外置 Target Artifact

**改动**：`build_capsule_text` 移除 `target.read_text()` 全文嵌入，改为 path + hash + MANDATORY READ STEP 强制指令。

**实测效果（worktree 内）**：
- Capsule 大小：75KB → 21KB（**-72%**）
- codex 行为：22 次 exec 触及 target、自跑 `shasum -a 256` 验证 hash
- SC-ID 覆盖：target=21, review=21（**100%**，证明 codex Read 了全文）

## L3 决策：内容证据 validator

**为什么需要**：L1 让 codex 必须 Read 才能 review，但需要"是否 Read"的可验证证据。L3 是 post-hoc 检测：

| 检查 | 拦截的造假模式 |
|------|--------------|
| SC-ID 真实性 | review 引用了 target 中不存在的 SC-ID |
| 行号真实性 | evidence 行号超出 target 行数 |
| APPROVED scope coverage | APPROVED 缺 SCOPE_CHECKED 表 |
| REQUIRES_CHANGES findings | RC verdict 缺 ≥1 finding |

**实测**：5/5 sanity fixture（valid + 4 类造假）+ 真 codex 输出全 PASS。

## 为什么 Target 外置 + Standard/Template **不外置**

| 文件 | 大小 | 外置风险 |
|------|------|---------|
| Target | 50KB | **低** — codex 不 Read 没法 review，内蕴 Read |
| Standard | 12KB | **高** — 规则细则被自信跳过会静默漂移 |
| Template | 2-3KB | **中** — 格式漂移导致 wrapper_schema_fail |

只做 Target 外置拿走 72% 减重，剩 28% 不值得用质量风险换。

## 适用范围

L1 改动通过 `build_capsule_text` 是**所有 4 个 kind 共享**（plan / code_diff / execution_outcome / combined），无 kind 特化代码。L3 validator 用 SC-ID 和行号检测，对所有 kind 也通用。

## 待整合工作（未完成）

1. `cmd_run_bridge` 的 `raw_text` parse 之后调 L3 validator，失败 → `wrapper_schema_fail`（已是 blocking bucket）
2. `gd-final-closure-status.sh` 加 3 条 L3 sanity check
3. 现有 fixtures/review-bridge/v1/*.md 跑 L3 验证历史 review 也合规
4. 评估 timeout 配置（实测 180s 不够 Sentinel 大 plan + xhigh，应升 300-600s）

## 已知风险

- L3 是 fail-closed 但不强制（stand-alone validator），生产路径仍需接入 parse-transport
- codex 在 reasoning effort 降级时可能偷懒，L3 是这类场景的兜底
- "Combined" kind 的 target 是 bundle（多文件），可能需要 RELATED_CONTEXT 同时外置

## 关联

- [[project-gd-akb2-review-chain-priority]]
- [[project-gd-upgrade-plan]]
