---
name: project_akb2_grader_tapsvc_env_conflict
description: AKB2 grader/canary 在本机降级 gemini 的根因——外部官方 OPENAI_API_KEY 打 tapsvc 网关 401
metadata: 
  node_type: memory
  type: project
  originSessionId: eaa05b88-a975-484d-b62a-e34c5736e587
---

本机 shell 环境有外部官方 `OPENAI_API_KEY=sk-6nf...`（官方 OpenAI key），而 AKB2 grader 的 gpt-5.4 走 tapsvc 网关（`https://llm-proxy.tapsvc.com/v1`），必须用 `TAPTAP_API_KEY`（tapsvc token，前缀 sk-qvg）当 `OPENAI_API_KEY`。

**根因**：canary env 守卫 `if _v and not os.environ.get(_k):` 不会覆盖已存在的外部官方 key → 打 tapsvc 网关带官方 key → 401「Invalid proxy server token」→ `run_grader_detailed` 静默 except → 降级 `gemini-3.5-flash`。表现为日志里 `model=gemini-3.5-flash` + 「0 缺陷 ✅ 黄金级」的**假通过**。

**验证方法**：强制 `os.environ["OPENAI_API_KEY"]=TAPTAP_API_KEY`（直接赋值，不走守卫）→ `model_used=gpt-5.4`，真实缺陷数才会暴露。

**修复**：canary 守卫改为 `if _v:` 强制覆盖（/tmp/akb2-cql-p0/canary_addy.py 第 31 行已修）。任何在本机直跑 grader 的脚本（不经 canary）也必须强制覆盖 OPENAI_API_KEY。

**教训**：grader 日志的 print 标签「真 API gpt-5.4」只是意图，**实际模型看 `model=` 字段**；gemini 的 0 缺陷不可作为验收口径（用户已固定此结论）。验收必须以 gpt-5.4 强 checker 为准。相关：[[codex-review-infra-unavailable-2026-06-20]]
