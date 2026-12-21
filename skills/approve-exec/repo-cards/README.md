# 仓库卡

每个目标仓一份数据文件，文件名 `<owner>__<repo>.json`（全小写）。批准执行的脚本直接读它：验收时放行 `always_allowed`，开工消息带上 `hot_files`、`guards`、`pitfalls`，预审读 `review_rules`。

| 字段 | 含义 |
|---|---|
| `schema` | 固定 `approve-exec/repo-card@1` |
| `repo` | `owner/name` |
| `always_allowed` | glob 数组。任何子 issue 的 PR 改到这些路径都算在范围内；`{pr}` 会换成 PR 号 |
| `hot_files` | `[{path, why}]`。很多 PR 都会改的文件；撞车检查读它，范围外改动命中这里时进 `judgement` 交 lead 判 |
| `guards` | `[{name, rule}]`。仓库里会拦人的检查 |
| `setup` | 可选，非空字符串。`verify-pr.mjs` 在临时工作目录执行本机命令或反证前先跑的装依赖命令（如 `npm ci`） |
| `targeted_test` | 可选，含 `{files}` 占位的非空字符串。`verify-pr.mjs` 做反证时只跑 PR 改过或新加测试的定向命令 |
| `verify` | `[{name, command, ci_check?, source?}]`。常用验证命令；标了 `ci_check` 时 `verify-pr.mjs` 只读 PR 当前版本该 CI 检查的结论不重跑，没标时在临时工作目录本机执行；`source` 写该条在目标仓的出处 |
| `review_rules` | 仓库审查规则文件的路径 |
| `pitfalls` | 常见坑，一句一条 |
| `ready_pending_allowed` | 可选，检查名数组。正式档（`check-pr.mjs --stage ready`）里这些检查还在跑不拦，结果按 `post_ready` 写明谁跟进；失败照样不过。用于转正式后才开始跑的审查（#121） |
| `post_ready` | 可选，唯一有效值为 `session`。原会话跟进到合并或关闭 |

新增或修改一张卡：每一条都要有出处（目标仓的规则文件，或本仓 `evolution/ledger.json` 里的记录），写在条目里；没有出处的不写。改动走 PR，`tests/repo-card.test.mjs` 会校验仓里每张卡。运行笔记里的经验只是候选，确认反复出现后再进卡。

## 直派与维护状态

独立任务的第一条消息保留开工协议，第二条消息附目标仓的热点、检查和常见坑。用 `node --test skills/approve-exec/tests/repo-card.test.mjs` 离线回放 Review-PR、project-iris、project-aegis 和 pr-demos 的已关单，不发送消息。

私有仓卡只列通用说明入口。验证入口文件受版本管理后，仍需在目标仓按当地规则执行实际检查。公开卡片不收录内部实现、运行参数或私有检查输出。

维护状态写在 `pitfalls` 首条。project-skills 已归档，旧 mivo-canvas-plugin 已停用（PraiseZhu/ai-workspace#417）。这表示工作台的维护约定，保留旧卡供历史单查阅，不自动改派。
