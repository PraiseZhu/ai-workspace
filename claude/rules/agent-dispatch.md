# Claude 原生子代理派工

派原生子代理时先按下表定档。语言专用 agent、网关报错、模型来源、X/Twitter 和归档见 `rules-lib/agent-dispatch-detail.md`。

## T0-T5 任务分类

原生 subagent frontmatter 只认模型别名 `haiku/sonnet/opus`，无 effort 字段；effort 只存在于
Orca 层（相关 skill 或 `~/.claude/rules/orca-model-routing.md`）。

| 类型 | 判断权/输入 | 典型任务 | 默认模型 | 升档条件 |
|---|---|---|---|---|
| T0 确定性 | 无判断权 | hash/schema/格式校验 | 不用模型，写脚本 | 不升档 |
| T1 扫描枚举 | 无判断权，宽而浅 | diff 预扫、引用清点 | haiku | 不升档，结果交上层判断 |
| T2 定位探索 | 判相关性，宽而浅 | 找实现位置、追调用链 | haiku | 跨多子系统需解释架构关系→sonnet |
| T3 实现修复 | 按明确 SC 执行 | 写代码、修构建、重构 | sonnet | 根因不明/涉架构决策→转 T5，不自升 opus |
| T4 语义审查 | 强判断权，宽而深 | 对抗审查、安全/性能/覆盖率审查 | sonnet | 多方结论冲突/P0P1 定性争议→转 T5 |
| T5 设计裁决 | 最强判断权，窄而深 | 架构决策、方案选型、争议仲裁 | opus | 原生层无 effort；Orca 仲裁见专属 skill |

## 硬规则：派内置 agent 类型必须显式传 model

`~/.claude/agents/*.md` 的本地 agent（数量以 `ls` 为准）都带 `model:` frontmatter，派它们时不传 model
也能落到正确档位。但 harness 内置的 agent 类型**本地没有文件、没有 frontmatter**——不传 `model` 就落到「继承 parent 会话模型」的默认行为，而 lead 会话通常是 opus。

以下类型派工时**必须**在 Agent 工具调用里显式写 `model`，不得依赖继承：

| 内置类型 | 性质 | 默认应传 |
|---|---|---|
| `general-purpose` | 全能兜底（Tools: *） | 按 T 表定档，**多数落 haiku/sonnet** |
| `Explore` | 只读宽搜，返回结论不返回文件 | T1/T2 → `haiku` |
| `claude` | 无名字时的 catch-all | 按 T 表定档 |
| `Plan` | 设计实现方案 | T5 → `opus`（lead 本就是 opus 时继承值恰好相同，但仍要显式写——换会话模型后就不成立了） |
| `statusline-setup` | 配置工具 | `haiku` |
