# Agent 派工路由（唯一权威）

本文件是「哪类任务用哪个 agent/模型」的唯一裁决源。任何 agent 的 description、README、plan
文档**禁止复述**这里的裁决内容——只能指向本文件（教训：submit-pr 席位表改过、
references/lens-assignment.md 复述值未同步，派工照旧值填错模型，2026-08-05）。

## T0-T5 任务分类

原生 subagent frontmatter 只认模型别名 `haiku/sonnet/opus`，无 effort 字段；effort 只存在于
Orca 层（各自 skill 的 SKILL.md 或智能路由 `praise-*`，见下）。

| 类型 | 判断权/输入 | 典型任务 | 默认模型 | 升档条件 |
|---|---|---|---|---|
| T0 确定性 | 无判断权 | hash/schema/格式校验 | 不用模型，写脚本 | 不升档 |
| T1 扫描枚举 | 无判断权，宽而浅 | diff 预扫、引用清点 | haiku | 不升档，结果交上层判断 |
| T2 定位探索 | 判相关性，宽而浅 | 找实现位置、追调用链 | haiku | 跨多子系统需解释架构关系→sonnet |
| T3 实现修复 | 按明确 SC 执行 | 写代码、修构建、重构 | sonnet | 根因不明/涉架构决策→转 T5，不自升 opus |
| T4 语义审查 | 强判断权，宽而深 | 对抗审查、安全/性能/覆盖率审查 | sonnet | 多方结论冲突/P0P1 定性争议→转 T5 |
| T5 设计裁决 | 最强判断权，窄而深 | 架构决策、方案选型、争议仲裁 | opus | 原生层无 effort；Orca 仲裁见专属 skill |

## 权威顺序（冲突裁决）

1. 用户当前消息明确点名
2. skill 内明确编排/席位配置
3. 本文件的任务类型与首选规则
4. agent 自身 description 的本地适用边界
5. 无匹配用通用 agent，不猜专用 agent

## 首选规则（消灭同职能抢活）

- **语言专用 reviewer/resolver 优先于通用版**：TS/JS 用 `typescript-reviewer`、Python 用
  `python-reviewer`；无专用版本的语言（Swift/Bash 等）落到 `code-reviewer`/`build-error-resolver` 兜底。
- **同类型内首选优先，备选只在首选明确不适用时派**。
- **点名压过一切自动匹配**（提示词直接点名会跳过 description 竞争）。

## 领域任务偏好（X/Twitter 相关内容）

X/Twitter 相关内容（抓取、下载、读推文、分析链接）默认走 **twitter CLI**
（`x-dl` / `twitter`，见 `~/.claude/CLAUDE.md` 触发词表），**禁止用 WebFetch/curl**
（与 tweet skill 一致，规则：`Never use WebFetch/curl for Twitter/X URLs`）。
需要 LLM 分析/处理 X 内容时，走 **Pi + Art Cindy `grok-4.6`（`provider_id=art-cindy`，effort `low`）**；
twitter CLI 不可用或需要模型兜底时以这条承接，不静默换用其他模型或 Cindy AI 通路。

## 模型配置真相源（禁止复述，只能指向）

| 场景 | 真相源 |
|---|---|
| 原生 subagent（本地文件型） | 各 agent frontmatter 的 `model` 字段本身 |
| 原生 subagent（内置型，无本地文件） | **无真相源**，必须由派工方显式传 `model`，见下 |
| 通用 Orca worker | Cindy 智能路由 `praise-*`：定义在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`，派工规则见 `orca-model-routing.md` |
| Orca worker 权限（bypass vs 自动审批） | Cindy Worker 创建偏好；改法见 `orca-model-routing.md`「Worker 权限默认」。一律 `bypassPermissions`，禁止默认 `auto` |
| PR 审查 | 目标仓当前规则与用户明确选择的流程；见 `pr-submit-gate.md`。本地无全局三审，不默认转入批准执行；`submit-pr` 已归档 |
| review-pr 巡审/预扫 | Review-PR 仓 `SKILL.md` 与 `pr-rules.json`（R1 预扫已落地；巡审会话由 mini schedule 预设跑在 `deepseek/deepseek-v4-pro`，`prescan.enabled` 默认关闭） |

### 硬规则：派内置 agent 类型必须显式传 model

`~/.claude/agents/*.md` 的本地 agent（数量以 `ls` 为准）都带 `model:` frontmatter，派它们时不传 model
也能落到正确档位；例外是 `keel-node`，它只在 KEEL 的 `next.subagent` 点名时用，按 KEEL 给的参数派。但 harness 内置的 agent 类型**本地没有文件、没有 frontmatter**，上表的"真相源"
对它们是空的——不传 `model` 就落到「继承 parent 会话模型」的默认行为，而 lead 会话通常是 opus。

以下类型派工时**必须**在 Agent 工具调用里显式写 `model`，不得依赖继承：

| 内置类型 | 性质 | 默认应传 |
|---|---|---|
| `general-purpose` | 全能兜底（Tools: *） | 按 T 表定档，**多数落 haiku/sonnet** |
| `Explore` | 只读宽搜，返回结论不返回文件 | T1/T2 → `haiku` |
| `claude` | 无名字时的 catch-all | 按 T 表定档 |
| `Plan` | 设计实现方案 | T5 → `opus`（lead 本就是 opus 时继承值恰好相同，但仍要显式写——换会话模型后就不成立了） |
| `statusline-setup` | 配置工具 | `haiku` |

**网关例外（2026-11-01/02 实测，2026-11-22 钩子已适配）**：lead 跑在 Cindy AI 网关（xd）上时，裸 `model: "sonnet"` 会报 400 Invalid model name。
遇到这个错误不要反复重试：T1–T4 任务改派 Orca Worker（按 `orca-model-routing.md` 选智能路由），或在派发说明里写明原因后传完整模型 ID（如 `claude-sonnet-5` / `anthropic/claude-sonnet-5-5`）或改用 `opus`。
`pre-agent-model-tier` hook 现已放行同档完整模型 ID 及 `sonnet` 档在网关上的 `opus` 降级兜底，不会再死锁。

配套自查两条：

1. **先问有没有专用 agent**。职能已有本地专用 agent 的，优先派它（自带 frontmatter model），
   而不是给 `general-purpose` 手动补 model。例：只读定位/追调用链 → `code-explorer`（已 `model: haiku`），
   不要派 `general-purpose` 干同一件事。
2. **没写 model 就等于违规**，即便结果侥幸对档。理由同本文件开头那条教训：靠巧合成立的配置
   在下次改动后会静默失效。

事故记录：2026-08-06 用 `general-purpose` 且未传 model 做 pr-autopilot 仓只读侦查（T2），
继承 lead 的 Opus 5 跑了 6m28s / 279k tokens，本该是 `code-explorer` + haiku。

## 归档与恢复原则

`agents/archived/` 是**可逆归档**，不是废弃：当前无对应技术栈/领域（本机无 C#/Flutter/
Kotlin/C++/PyTorch/医疗/开源发布流程）的专用 agent 移入此处，不参与自动路由竞争。打开对应
项目后直接移回 `agents/` 顶层即可恢复，**恢复前不需要改本文件**——通用 agent 先兜底。
