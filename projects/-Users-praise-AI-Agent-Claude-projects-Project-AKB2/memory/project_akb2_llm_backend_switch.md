---
name: project-akb2-llm-backend-switch
description: AKB2 自动化链路 LLM 后端 — 主 DeepSeek V4 Pro API,qwen3.6 偶尔兜底(2026-05-26 决策)
metadata: 
  node_type: memory
  type: project
  originSessionId: 3d39f955-7a21-48dc-953b-d6795269ef2b
---

# AKB2 LLM 后端:DeepSeek V4 Pro 为主

**确立日期**:2026-05-26

**Why:** 旧 AKB 简报用本地 qwen3-8b 通过 llama-swap + litellm 生成,再经 NLM Deep Research 综合。产出虚、幻觉严重、无链接、不可溯源。AKB2.0 改用 DeepSeek V4 Pro API 作主模型解决质量问题。用户判断自己的 API 稳定性足够,不需要专门设计降级链路。

**How to apply:**

- AKB2.0 所有需要 LLM 的管线(社交热点日报/GitHub 日报/视频日报/知识综合/过滤判定)统一调 `deepseek/deepseek-v4-pro`
- 反填表门控(HC-11/HC-12)按 DeepSeek V4 Pro 能力上限设计,**不为降级模型放宽阈值**
- qwen3.6 本地保留为偶尔兜底,但**不专门做降级路径设计**(不写降级 schema、不写 fallback 调度);需要时再临时切换
- 不再使用 NLM Deep Research(幻觉严重,已弃)
- 不再使用 qwen3-8b 旧版(被 qwen3.6 替代,作为本地推理栈一部分)

API key 配置:
- DeepSeek key 待配置(env 变量尚未设置)

**关联决策:**
- [[project-akb2-scraper-toolstack]] — 抓取工具栈已锁定
- [[project-akb-ollama-removal]] — Ollama 已移除(被 llama-swap 替代)
- 反填表门控草案见 `docs/anti-boilerplate-gate-draft.md`
- 简报 schema 草案见 `docs/social-trends-briefing-schema.md`
