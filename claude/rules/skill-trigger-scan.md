# 技能触发扫描

按本轮用户动作意图匹配技能描述，命中即调用；正文、引用、否定句和宿主注入不触发。开工/收工按当前任务处理。别名与冲突见 `rules-lib/skill-trigger-detail.md`。

优先序：用户明确选择 > 更具体/带 `github` 后缀；`issue 评估` > 通用评估；开头 `nlm` > `deep-research`；研究/评估意图（尽调、全面评估、深入分析）正常触发 `deep-research`。
