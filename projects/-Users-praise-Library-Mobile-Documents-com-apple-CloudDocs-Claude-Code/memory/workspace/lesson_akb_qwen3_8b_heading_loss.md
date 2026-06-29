---
name: AKB qwen3-8b 翻译丢失 heading 结构
description: 04-24 跨夜 translator 99% 失败根因——qwen3-8b 翻译 figma docs 类页面 heading match ratio 仅 0.17 或 0.00
type: lesson
originSessionId: 588a2bae-2f74-4427-8a0b-c1921616a85d
---
# qwen3-8b 翻译批量丢失 heading 结构

## 现象

2026-04-24 20:45 起 translator 重启后，stats 出现 done=72 / failed=72 / verified=1（99% 失败）。

stderr/stdout 显示：
- L1_structure ✓、L3_anchors ✓ 都过
- **L2_coverage ✗**: `heading match ratio=0.17 (1/6)` 或 `0.00 (0/8)`
- L4_llm 经常 deep verify failed（completeness/accuracy 5/10）
- 集中在 figma plugin docs 类页面（heading 多、列表多）
- 翻译 + 反思 retranslate + targeted retry 都救不回来
- llama-swap HTTP 全 200 OK，不是连接问题

## 已采取行动

- `launchctl unload com.akb.translator.plist` 止血
- sample_check 验证：抽样 5 篇，3 篇 flagged（chinese_ratio 0.00 / 0.02 / heading_keep 0.30）

## 待诊断

1. `qwen3-8b`（litellm 名）背后 GGUF 是 `Qwen3-8B-Q4_K_M.gguf`，跟原计划"翻译 qwen3:8b-nothink"不一定同款 — 需对比 thinking 模式是否关
2. translator SYSTEM_PROMPT 是否强制保留 heading 层级，gemma4:e4b 时代是否有这条
3. L2_coverage 阈值（0.7）是否对 figma docs 这类高 heading 比例文档过严
4. 是否要按计划拆 task_map：synthesize→qwen3.5:9b（笔记质量王）、translate→qwen3:8b-nothink（翻译速度王）；目前全指 qwen3-8b

## 修复路径候选（明早决）

| 路径 | 成本 | 风险 |
|------|------|------|
| llama-swap 加 qwen3-8b-nothink 模型 + task_map.translate 切过去 | 低 | 需重新 snapshot lock |
| SYSTEM_PROMPT 加 "保留所有 ## ### heading 层级" 硬约束 | 低 | 不一定能改善（弱模型不一定听） |
| L2_coverage 阈值放宽到 0.5 | 低 | 治标不治本 |
| 回到原计划 task_map 拆模型方案 | 中 | 需重新评估 qwen3.5:9b 在 llama-swap 下的表现 |

## 关联

- plan: `~/.claude/plans/gemma4-26b-llm-snuggly-crab.md` 计划阶段 8-10
- lock: `Project AKB/config/model-digests.json`（已 snapshot）
- 抽样工具: `scripts/toolbox/sample_check.py`（新增）
