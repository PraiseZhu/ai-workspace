---
name: ollama 默认 num_ctx 导致 GPU OOM 死锁
description: ollama API 不传 options.num_ctx 时使用模型 train context 最大值（qwen3.5:9b=262144），单模型可吞 20GB GPU；多模型 keep_alive=24h 常驻直接 OOM 反复加载死锁
type: lesson
updated: 2026-04-24
originSessionId: 0b9bc0fe-e15b-4100-8f14-a3ac23f26963
---

# 现象

AKB synthesizer 在跑 27K chars 长文章时，POST /api/chat 47 分钟无 200 响应，python 进程 0% CPU 死等。

# 数据

ollama server.log 反复出现：
```
21:35:00  gemma4 加载 num_ctx=262144 GPU free 23.4GB → 实际占 10.1GB
21:37:09  gemma4 重新加载（被驱逐又拉回）
21:53:49  gemma4 第三次重新加载
```

ollama ps 显示 3 模型同时驻留：
```
qwen3.5:9b      20 GB    CONTEXT 262144   24h
qwen3:8b-nothink 11 GB   CONTEXT 40960    24h
gemma4:e2b      10 GB    CONTEXT 131072   24h
合计 41 GB > 23 GB GPU 容量
```

# 根因

1. AKB OllamaClient.chat() **不传 options.num_ctx**
2. ollama 默认用模型 train context 最大值（qwen3.5:9b 训练时 262144）
3. KV cache 按 num_ctx 大小分配 → 单模型 20GB
4. AKB models.json 配 keep_alive: 24h（防冷启动） → 多模型同时常驻
5. M1 Max GPU 共享内存 23.4GB 装不下 → 反复驱逐+重载 → 加载冲突死锁

# 修复

**两处改动**：

```python
# Project AKB/scripts/utils/llm.py
def chat(self, ..., num_ctx: int = 8192) -> Optional[str]:
    payload["options"] = {"temperature": temperature, "num_ctx": num_ctx}

def warmup_model(self, model, keep_alive="5m", num_ctx=8192) -> bool:
    payload["options"] = {"num_ctx": num_ctx}
    payload["keep_alive"] = keep_alive  # 不再硬编码 24h
```

```json
// Project AKB/config/models.json
"S": {"keep_alive": "5m"}  // was 24h
"M": {"keep_alive": "5m"}  // was 24h
"E": {"keep_alive": "5m"}  // was 24h
"L": {"keep_alive": "1h"}  // was 1h（保留，调用频次低）
```

# 验证

修后 dry-run 4h45min 跑 5 篇笔记，0 死锁（出现 3 次 timeout 但程序自动跳过继续）。

# 通用教训

1. **ollama 默认行为是"用尽"** — KV cache size = num_ctx × hidden_size，不限就吃满
2. **keep_alive 不是免费的** — 多模型 24h 常驻 = 内存累加 = OOM
3. **GPU shared memory 有上限** — M1 Max 64GB unified memory 但 GPU 部分约 35GB 可用，留余量后实际能用 ~23GB
4. **死锁前必有重载抖动信号** — ollama server.log "总内存 X GB" 反复出现 = 模型在反复加载

# 关联

- 触发本次发现的会话：0b9bc0fe-e15b-4100-8f14-a3ac23f26963
- 关联 lesson: `lesson_akb_translator_summarize_regression.md`（gemma4:e4b 04-11 升级污染）
- 完整修复 plan: `~/.claude/plans/gemma4-26b-llm-snuggly-crab.md`
