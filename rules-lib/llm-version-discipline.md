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

## AKB pipeline 启动时的强制校验

`scripts/main.py` 每次入口先跑：

```bash
python -m scripts.toolbox.lock_models verify --strict
```

漂移 → 拒启 + 飞书告警 + 提示 `如确认升级合法，跑 snapshot 重锁`。

## 周抽样自动巡检

`com.akb.curator-daily` 之前接 `sample_check`：

- 时机：每周日 09:00（curator 之前）
- 命令：`python -m scripts.toolbox.sample_check --n 10`
- 退码 ≠ 0 → 飞书告警；连续 2 周 → unload 受影响管线 + 升级到 alert 级

## 例外：紧急回滚

发现新模型质量崩塌时，可跳过本流程直接：

1. 切回 lock 文件中记录的旧 ggufs / 旧 ollama 版本
2. 重启 llama-swap
3. 事后 24h 内补抽样 + 重新 snapshot

## 与 plan 的关联

源自 `~/.claude/plans/gemma4-26b-llm-snuggly-crab.md` 阶段 6 防自动升级护栏。
backend 04-24 切到 litellm/llama-swap 后，本规则同时覆盖 ollama digest + GGUF 文件 + llama-swap 配置三层。
