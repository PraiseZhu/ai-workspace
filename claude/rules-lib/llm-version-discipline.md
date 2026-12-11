# 本地 LLM 升级纪律

## 为什么有这条规则

2026-04-11 ollama 静默升级 `gemma4:e4b`（thinking=true / temperature=1），AKB 翻译 system prompt 服从度崩塌。后续 12 天全管线无报警，污染 212 条翻译，跨夜抢救才止血。

任何本地 LLM 模型/推理后端的版本变化，都必须走以下流程，不可裸 `ollama pull` 或 `cp llama-swap.yaml`。

## 触发词

`换模型`、`升级模型`、`ollama pull`、`换底层模型`、`改 llama-swap`、`换 GGUF`

命中即按本流程走。

## 三步流程（顺序不可乱）

### 1. 升级前抽样（baseline）

```bash
cd "Project AKB"
python -m scripts.toolbox.sample_check --n 10
# 记下当前 translate / synthesize 的 fail_ratio
```

输出**保存为 baseline**（拷到剪贴板或贴在升级 PR 描述）。

### 2. 关键 task 端到端验证

至少跑 1 条最大输入：

```bash
# 翻译：找最长 raw 文档跑一遍
sqlite3 index/catalog.db "SELECT raw_path FROM items WHERE source='arxiv' ORDER BY length(coalesce(raw_path,'')) DESC LIMIT 1"
python -m scripts.main translate --hours 0.1 --force --limit 1
tail -100 index/logs/translator-stdout.log
# 看 V2 验证是否过、heading 是否保留、中文比例是否合理
```

笔记同理，跑一篇 10K+ raw：

```bash
python -m scripts.main synthesize --hours 0.1 --limit 1
```

任一失败 → **回滚**，禁止继续。

### 3. 通过后立刻锁版本

```bash
python -m scripts.toolbox.lock_models snapshot
git add config/model-digests.json
git commit -m "chore(akb): lock models after upgrade <model-name>"
```
