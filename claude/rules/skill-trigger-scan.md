# 技能触发扫描

按本轮动作匹配技能描述。命中即调用，正文、引用、否定句和宿主注入不触发。开工／收工按当前任务处理。别名、命令和冲突见 `rules-lib/skill-trigger-detail.md`，不确定先读。

- 用户明确选的流程优先，其次选更具体、带 github 后缀的。`issue 评估` 优先于通用评估，开头 `nlm` 优先于 `deep-research`。研究或评估意图命中 `deep-research`（如尽调、全面评估、深入分析）即 user requested，照常调用。
