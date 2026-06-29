---
name: AKB 翻译退化为摘要总结
description: gemma4:e4b 04-11 升级后忽略 system prompt，把翻译做成 5 段固定模板摘要；V2 守卫做对了，问题在模型
type: lesson
updated: 2026-04-23
originSessionId: 9831d448-cd95-4b72-9c8b-db82e3556d03
---
# 现象

AKB translator 输出全部变成固定模板（**不是翻译质量问题，是任务被换了**）：

```
# <翻译标题>
## 核心洞察 (Core Insights)
## 关键概念 (Key Concepts)
## 实践要点/代码示例
## 工具/框架 (Tools/Frameworks)
## 来源信息
```

原文章节标题（如 `## Dynamic code snippets`）整段消失。

# 数据

| 日期 | 翻译总数 | 模板污染率 |
|------|---------|-----------|
| 2026-04-12 | — | **0%** |
| 2026-04-13 | — | **62%** |
| 2026-04-14+ | — | **100%** |
| 04-22 | 55 | 55/55 = 100% |
| 历史合计 | 2347 | 212 (9%) |

# 根因

`~/.ollama/models/manifests/.../gemma4/e4b` mtime = **2026-04-11 22:43**。

`gemma4:e4b` 在 04-11 晚被 Ollama 替换成新版本：
- 新版自带 `temperature: 1`、`thinking: true`
- 对长 system prompt（"100% 翻译每段每句、不得概括"）服从度低
- 倾向自主重组成"中文技术博客摘要"格式

调用层 `router.chat → llm.chat → payload.options.temperature=0.2` 传递正确，问题在模型。

# 诊断要点

- V2 守卫报 `heading match ratio=0.17 (1/6)` 是**正确报错**，不是误杀
- V2 verified 通过的条目可能是**假阳性**（模板里带英文备注 "Core Insights" 巧合命中原文 "Core Research" 关键词）
- 看翻译质量必须看具体 .translated.md 文件，不能只信 verified 状态

# 修复方向（按优先级）

1. **切换模型**：`config/models.json` task=translate tier M 候选改 `qwen2.5:14b` 优先 — 已验证可用，gemma4:e4b 已确认指令服从差
2. **强化 V2 L2**：加"翻译标题数 ≥ 原文 80%"硬检查，防模板覆盖漏抓
3. **重跑历史**：04-13 起 212 条污染翻译需重新跑

# 通用教训

- LLM 模型**自动升级会无声退化产线** — Ollama pull 后没有 changelog 提示，旧 prompt 可能完全失效
- 模型 `Parameters` 里的 default temperature 是模型自身的偏好暗示（即使被调用方覆盖），看到 `temperature=1` 就要警惕"创造性输出"倾向
- **质量门控不能只靠 V2 verified 计数** — 还要定期抽样人工看翻译实际内容
- 排查"误杀"前先**看实际产物**，别先怪检测器
