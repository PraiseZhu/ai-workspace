# Claude 原生子代理派工细则

原生子代理的 T0–T5 定档和显式模型要求以 `~/.claude/rules/agent-dispatch.md` 为准。Agent 的 description、README 与方案只指向裁决源，省去会漂移的模型配置副本。

## 权威顺序（冲突裁决）

1. 用户当前消息明确点名
2. skill 内明确编排/席位配置
3. `agent-dispatch.md` 的任务类型与下方首选规则
4. agent 自身 description 的本地适用边界
5. 无匹配用通用 agent，不猜专用 agent

## 首选规则（消灭同职能抢活）

- **语言专用 reviewer/resolver 优先于通用版**：TS/JS 用 `typescript-reviewer`、Python 用
  `python-reviewer`；无专用版本的语言（Swift/Bash 等）落到 `code-reviewer`/`build-error-resolver` 兜底。
- **同类型内首选优先，备选只在首选明确不适用时派**。
- **点名压过一切自动匹配**（提示词直接点名会跳过 description 竞争）。

## 领域任务偏好（X/Twitter 相关内容）

X/Twitter 相关内容（抓取、下载、读推文、分析链接）默认走 **twitter CLI**
（`x-dl` 见 `rules-lib/skill-trigger-detail.md` 的脚本表，`twitter` 见 `tweet` skill），**禁止用 WebFetch/curl**
（与 tweet skill 一致，规则：`Never use WebFetch/curl for Twitter/X URLs`）。
需要 LLM 分析/处理 X 内容时，走 **Pi + Art Cindy `grok-4.6`（`provider_id=art-cindy`，effort `low`）**；
twitter CLI 不可用或需要模型兜底时以这条承接，不静默换用其他模型或 Cindy AI 通路。

## 模型配置真相源

原生子代理与 Orca 路由真源分别见 `rules/agent-dispatch.md`、`rules/orca-model-routing.md` 与 `sync/model-groups.routes.json`。

配套自查两条：

1. **先问有没有专用 agent**。职能已有本地专用 agent 的，优先派它（自带 frontmatter model），
   而不是给 `general-purpose` 手动补 model。例：只读定位/追调用链 → `code-explorer`（已 `model: haiku`），
   不要派 `general-purpose` 干同一件事。
2. **没写 model 就等于违规**，即便结果侥幸对档。靠巧合成立的配置
   在下次改动后会静默失效。

事故记录：2026-08-06 用 `general-purpose` 且未传 model 做 pr-autopilot 仓只读侦查（T2），
继承 lead 的 Opus 5 跑了 6m28s / 279k tokens，本该是 `code-explorer` + haiku。

## 派工包里的危险命令要求

2026-12-11 定。起因：当天复核子代理在 M4 PRO 用 shell heredoc 写测试脚本，结束标记撞上正文，样例里的 `rm -rf ~` 在真实终端执行，家目录被删掉一大半（PraiseZhu/ai-workspace#159）。

**哪些派工必须带**：派原生子代理、Orca Worker 或独立会话去写、测或审下面任一类改动时，派工包必须带下面这段要求。只读审查也带，因为审查方常会自己写复现脚本。

- 拦截或守卫类（例如 rm 守卫、命令过滤 hook）
- 清理类（清缓存、清工作树、回收目录）
- 删除或移动文件类
- 会覆盖写入家目录或系统目录的安装、同步脚本

**派工包原样写入**：

> 危险命令隔离要求：
> 1. 含 rm、mv 或覆盖写入、目标是家目录本身、家目录第一层、`/` 或系统目录的命令，只在 `mktemp -d` 新建的临时目录里、把 HOME 指向这个临时目录后测试；`/` 和系统目录只调用判定函数，绝不真执行。写法见 `global-rules/testing-standard.md`「三」第 9 条。
> 2. 写含这类命令的脚本或测试文件，一律用文件写入工具（Write/Edit），不用 shell heredoc。
> 3. 不在主检出跑 `git clean`、`git reset --hard`、`git stash`、`git checkout -- .`；只写分配给你的工作树和目标仓 `_tmp/`；`kill`/`pkill` 只针对自己启动的进程。
> 4. 发现有命令越界或已经误删：立即停下，回报派工方执行了什么命令、影响了哪些路径；不重试、不自行恢复。
> 5. 再往下派子代理、Worker 或审查时，把这段原样带上。

**违反时**：派工方收到「越界或误删」回报后，停掉同一批后续派工，把命令和受影响路径报告用户；不让执行方重试同一步，也不自行恢复，恢复方案由用户定。

## 归档与恢复原则

`agents/archived/` 是**可逆归档**，不是废弃：当前无对应技术栈/领域（本机无 C#/Flutter/
Kotlin/C++/PyTorch/医疗/开源发布流程）的专用 agent 移入此处，不参与自动路由竞争。打开对应
项目后直接移回 `agents/` 顶层即可恢复，**恢复前不需要改本文件**——通用 agent 先兜底。
