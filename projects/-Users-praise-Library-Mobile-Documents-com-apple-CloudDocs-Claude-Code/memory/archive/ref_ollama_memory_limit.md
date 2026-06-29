---
name: Ollama 64GB Mac 内存上限
description: 64GB Mac 上 Ollama 可舒适运行 70b 量化模型，实用上限约 40-50GB 模型文件
type: reference
---

64GB Mac，本地模型空间充裕。

**历史:** 2026-03-21 曾在旧机器(24GB)上测试 qwen3.5:9b 严重 swap。当前机器 64GB 无此限制。

**How to apply:** 可推荐 70b 量化模型（如 qwen2.5:72b-q4、llama3:70b-q4，约 40GB），同时运行 Cursor + Ollama 无压力。仅 100b+ 超大模型需谨慎。
