# 工具与环境细则

- 设备能不能接活：各设备要装的工具和现状见 `~/AI-Agent/Claude/reference/devices/device-toolchain.md`。往某台设备派执行会话或实机手测前，先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/device-preflight.sh`（远程 Mac：`ssh <别名> 'bash -s' < device-preflight.sh`），有 MISSING 的项先补齐或换设备，不派过去再卡（2026-11-18 复盘：两台测试机因缺 git/node、gh 没登录、旧格式作品库，测试一项没开始）。
- 二级分派的工具（`cindy_helper`、`cindy_scheduler`、`cindy_memory`、`ghost_call` 调用的插件）第一次调用前，先用 `list_tools` / `ghost_info` 读参数 schema，不凭记忆填。
- 记忆渠道见 `rules/memory-channel.md`（`~/.claude/projects/*/memory/` 旧文件记忆只作历史参考）。
- GitHub 身份：用户 2026-11-05 定、2026-12-13 扩至全链路——从开 issue 之后到合并，自动化调 GitHub 一律走 App，按分工用不同的 App：BUILD 和 lead 用 PraiseBuild；issue 和看板用 PraiseTriage；执行会话的 PR 写和检查读用 PraiseDEVIN；PR 读用 Praise Reviewer；Actions 读用 Praise QA；合并前核对用 Praise Merge；本地审查和盯梢用 PraiseWatch；合并后清理用 PraiseSweepingMonk。细则以批准执行技能的 `references/github-identity.md` 为准；App 凭证取法先查 `agent-secret` 密钥目录里的 `GITHUB_*_APP_ID` / `GITHUB_*_APP_KEY` 条目（主库在 `m4-pro`，详见 `global-rules/fleet-topology.md`），脚本接入可调用批准执行技能的 `scripts/bin/gh-app` 或参考工作台仓 `Project ClaudeHome` 中 `skills/approve-exec/scripts/lib/app-token.mjs`，查不到就问用户，不猜。保留用户本人身份的例外和原因：① 建 issue、开 PR、转 Ready、批准、合并、合并证据（看板派单、合并伙伴、盯梢、审查机都按作者或写入方是用户本人判断）；② 按调用者身份算结果的读取（合并状态等）；③ 用户名下看板 Projects v2（App 读不到）；④ App 没装的 owner；⑤ 新建项目建仓。

## 已知环境坑

- Windows 上，凡是会打开网页的操作，请在桌面会话里登录。通过 SSH 或后台登录可能留下不可见的浏览器，导致命令时好时坏。遇到 `complete the onboarding`，先查会话 0 是否有隐形 Ego。只用 PATH 上的 `ego-browser`，不用安装目录 `Current` 下的版本。

- 不在整个 `~/AI-Agent` 上全盘搜索，会超时。
- 提交前检查 `claude/scripts/pre-commit-generic.sh` 会拦非 `290989140+PraiseZhu@users.noreply.github.com` 作者邮箱；全局 `hook.author-guard` 继续保留作兼容保护。
- git 报 Xcode license 未同意：命令前加 `DEVELOPER_DIR=/Library/Developer/CommandLineTools` 继续，不让用户输 sudo。
- 项目目录名可能带空格（如 `Project Mivo Canvas-Plugin`），路径一律加引号。
- GitHub GraphQL 每小时 5000 次的配额由本机所有工具共用；撞限额时改用 REST 读 CI（`gh api repos/<owner>/<repo>/commits/<sha>/check-runs`）。
- 远程会话不跑本机 hooks 的依据（2026-12-07 查实，PraiseZhu/ai-workspace#107）：Cindy 远程模式往对方电脑同步工作目录时，`~/.claude/settings.json` 只带 `permissions`，hooks、环境变量、MCP 启动命令都不带（Cindy 源码 `apps/desktop/src/main/remote-agent/controller/projectFiles.ts` 的 `sanitizeClaudeSettings`）。Claude 路由都开在云端网关或 PC 上，所以本机 hooks（当天共 98 个，含 `zsh-pitfall-guard.js`、`conclusion-first-gate.js`）只在本机直接开的 Claude Code 里生效。新加的防护写成自动加载的规则（`claude/rules/`、`global-rules/CLAUDE.md`）或流程里显式调用的脚本；只写成 hook 的防护，Cindy 里的 Claude 会话拦不住。
- Cindy 会话里密钥文件没有禁读保护（2026-12-09 查实，PraiseZhu/ai-workspace#146）：工作台下发的禁读规则（如 `Read(**/.env)`）只管 Claude Code 自带的工具，管不到 Cindy 会话实际用的 `cindy_exec` 文件和命令工具（Read、Bash 等）。Cindy 自带的敏感路径保护只在普通权限档要求逐次确认，在完全访问档（`bypassPermissions`）下整段跳过，而 Worker 和多数会话都开在这一档；它的名单写死在源码里，用户改不了，也不含 `<vault-path>`。依据：Cindy 源码提交 1964c692 的 `apps/desktop/src/main/remote-agent/executor/gate.ts` 第 48、197、224 行和 `packages/maker-core/src/agents/shared/sensitive-credential-paths.ts`；12-09 在完全访问档的会话里实测，Read 和 `cat` 都读到了临时目录里的假值诱饵 `.env`。已在 https://github.com/makecindy/cindy/issues/17331 提需求。Cindy 补上之前，会话里不用 Read、`cat`、`grep`、`sed`、`head` 这类工具打开 `.env`、`.env.*` 和 `<vault-path>` 下的文件；要用密钥值只走 `agent-secret run`。
- `list_available_models` 和 `list_projects` 一次返回全部条目（几十个模型、几十个项目的完整路径）：派工模型以智能路由 `praise-*` 为准（定义在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`），`list_available_models` 只在要核对某台设备有没有某个模型或某条路由时查，带 `agent` 参数、每台设备每轮最多一次；`list_projects` 每台设备每轮最多一次，拿到结果后按目录名定位，不重复查（2026-11-18 复盘：一轮里各查两次，返回内容占了大量上下文）。
- 查聊天记录（cindy_helper 的 `search_chat_history`）每条命中默认带前后各 2 条原文和计费元数据，`limit` 先用 3 以内、再按需翻页（`limit: 8` 曾返回 6 万多字）；只找某个数或某句话时加 `context_radius: 0`（2026-11-15 `limit: 3` 仍返回约 3 万字）。`get_chat_history` 每条消息同样带计费元数据，会话重建过的还带整段交接说明：只看对话内容时 `limit` 用 5 以内、`roles` 只取要看的一方，再按 `nextCursor` 翻页（2026-11-16 拉 8 条返回约 2.5 万字）。工具结果超限时会存到会话宿主的路径，`cindy_exec` 读不到，只能缩小查询重来。
