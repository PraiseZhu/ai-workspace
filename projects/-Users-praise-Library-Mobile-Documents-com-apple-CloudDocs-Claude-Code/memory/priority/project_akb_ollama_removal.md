---
name: AKB Ollama 完全移除
description: 2026-04-26 完成 OllamaClient 全量清理 + Ollama.app 卸载，AKB 后端统一为 llama-swap + litellm
type: project
originSessionId: eb982cbc-9095-42ff-9ef0-cd907e774c94
---
AKB 知识库管线于 2026-04-26 完成 Ollama 全面移除。

**Why:** Ollama 04-11 静默升级 gemma4:e4b 导致翻译污染 212 条，之后 04-24 后端切至 llama-swap + litellm 稳定运行 2 天。代码库仍残留 25+ 个 OllamaClient 引用和 Ollama.app（130MB 内存 + 120GB 磁盘占用）。

**How to apply:**
- AKB 后端唯一路径：LLMRouter → LiteLLMClient → llama-swap :8080
- 代码中不再有 OllamaClient 类（llm.py 已删除）
- router.py 对 backend="ollama" 抛 ValueError 提示已迁移
- config/model-digests.json 保留 ollama 历史审计块（carry forward）
- eval/ 脚本使用 llama-swap 模型 ID（qwen3-32b / qwen3-8b / qwen2.5-14b）
- 默认 LITELLM_BASE_URL = http://localhost:8080（本地 llama-swap）
