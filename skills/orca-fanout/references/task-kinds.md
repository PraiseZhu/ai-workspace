# 任务类型与派工路径

任务类型决定路由 id。模型、来源和备选统一定义在 `PraiseZhu/ai-workspace` 的 `sync/model-groups.routes.json`。

## 三层分工

| 层 | 谁定模型 | 取值在哪 |
|---|---|---|
| 主控（lead，含批准执行的 lead） | 有界面或混合直连 US-Google Opus 5.6（high），不可用或额度低于 30% 时用 `praise-decide` 且只派 GPT 写代码，全逻辑用 `praise-decide`：BUILD 开 lead 时由 `build-accept/scripts/start.mjs` 传（M1 MAX 只做交互入口，M3 MAX 主力，M4 PRO 分流） | 路由定义同下，2026-12-05 用户定（PraiseZhu/ai-workspace#85） |
| 执行会话（批准执行，一个子 issue 一个会话，默认 M3 MAX） | 子 issue 首行的执行类型 | Neon、谷歌订阅 Opus 5.5 主控或开工消息限定 GPT 时只用 `praise-write-gpt`（限定时每次 brief 传 `--gpt-only yes`），须核实 GPT 可用。仅未限定的 Opus 5.6 主控按类型派，界面、混合用 `praise-write-ui`，逻辑用 `praise-write-logic` |
| Orca Worker（审查、测试、开发） | 按任务和风险 | [Worker 路由表](../SKILL.md#模型路由) |
| 跨机 PR 测试（Windows 分片/打包/浏览器冒烟 → `praise-playstation`；Linux 自动化走 GitHub CI，Linux 国模桌面手测 → `SG-Cindy`（`cindy-sg-cindy`，走 `domesticOnly` 国模白名单），Linux 测试分担 → `SG-Google`（`praise-cloud-sg`），严禁派往 `praise-cloud`（`US-Google`）或 `bwh-la`（`US-Linux`）） | 受控测试脚本或 `send_to_session` | 测试规范见 `global-rules/testing-standard.md` |
| PR 合并 | 按共用规则「合并」交接（`m4-pro` 合并伙伴或本会话） | 合并规则按仓库和风险指定审查与验证 |
| 子代理 | 当前宿主的原生子代理配置 | 见共用规则「委派」 |

批准执行用 `send_to_session` 传 `model_group` 与目标仓项目 `project_path`，Orca Worker 用 `create_worker` 或 `create_workers` 传 `model_group` 与目标仓在 Worker 所在电脑上已登记的项目目录 `working_dir`（或项目内 worktree），确保自动新建的会话和 Worker 都归到目标仓项目。

## 执行类型怎么判

只看两样：**范围里改哪些文件**、**验收靠什么验**。不看目录名。判定由脚本做：

```sh
node ~/.claude/skills/approve-exec/scripts/batch.mjs classify --repo <owner/repo> --repo-dir <目标仓主目录> (--item <子 issue> | --body-file <正文文件>)
```

- **界面文件**：范围的 glob 用 `git ls-files` 展开后，命中仓库卡 `ui_globs` 的非测试文件。卡里没写用通用表：`**/*.tsx`、`**/*.jsx`、`**/*.vue`、`**/*.css`、`**/*.scss`、`**/*.html`、`**/locales/**`、`**/i18n/**`。Mivo 卡另加 `src/render/**`、`src/canvas/**`、`cindyplugin/DESIGN.md`、`docs/design.md`（画布绘制、交互和设计规范算界面）。
- **逻辑文件**：其余代码与结构化配置。测试、文档不计；认不出的资源（图片、svg 等）不计，要算界面就写进仓库卡。
- **看画面的验收层**：`browser-fixture`、`cindy-mac`、`cindy-windows`、`cindy-linux`。

| 界面文件 | 逻辑文件 | 看画面的验收层 | 类型 | 谁写 |
|---|---|---|---|---|
| 有 | 有 | 任意 | 混合 | `praise-write-ui` |
| 有 | 无 | 任意 | 界面 | `praise-write-ui` |
| 无 | 有 | 有 | 混合 | `praise-write-ui` |
| 无 | 有 | 无 | 逻辑 | `praise-write-logic` |
| 无 | 无 | 任意 | 混合 | `praise-write-ui` |

首行写的类型和判定结果不一致时：写逻辑而判定不是逻辑，批准执行拒绝派发；写界面或混合而判定是逻辑，照写的派并提示；没写走混合。拿不准时保守选混合。

## 混合类先拆

判出混合，且同时满足：逻辑部分自己有 ≥2 条 `unit` 或 `contract` 层验收标准；逻辑部分对外的接口（函数签名、类型、数据格式）能在 issue 里写定。满足就拆成逻辑子 issue（先合）和界面子 issue（依赖它，章程允许时预开工）。不满足保持一个混合子 issue。

## 换家检查

用 `get_task_digest` 读取实际写代码会话，只取 ok、session_id、current_route（harness 和 model），以 JSON 传给 `review-packets.mjs --author-digest <JSON>`。按输出的 `review_route` 派同档审查，Codex 作者用带 `-agy` 的 Antigravity 路由，Antigravity 作者用无后缀的 Codex 路由，备用均为 Pi 国产模型。缺真实型号时停止并补回执。派后及登记前重读双方回执，同模型或同 harness 归档重派。给 `local-review-check.mjs write` 同传 `--author-digest <JSON> --reviewer-digest <JSON>`，不得把回执提交或贴到公开仓。

## 依据

Mivo 仓 2026-11-10~14 合入的 120 个 PR：按旧的目录规则只有 13% 判后端；按本标准 52% 是逻辑、10% 界面、37% 混合（按 PR 实际改动算的上限，不全是批准执行派出的）。是否真的省了订阅额度、少了返工，看批准执行运行报告里按子 issue 写出的类型和模型。
