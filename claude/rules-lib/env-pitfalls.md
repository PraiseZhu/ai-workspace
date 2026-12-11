# 工具与环境细则

- 设备能不能接活：各设备要装的工具和现状见 `~/AI-Agent/Claude/reference/devices/device-toolchain.md`。往某台设备派执行会话或实机手测前，先跑 `bash ~/AI-Agent/Claude/capabilities/source/scripts/device-preflight.sh`（远程 Mac：`ssh <别名> 'bash -s' < device-preflight.sh`），有 MISSING 的项先补齐或换设备，不派过去再卡（2026-11-18 复盘：两台测试机因缺 git/node、gh 没登录、旧格式作品库，测试一项没开始）。
- 二级分派的工具（`cindy_helper`、`cindy_scheduler`、`cindy_memory`、`ghost_call` 调用的插件）第一次调用前，先用 `list_tools` / `ghost_info` 读参数 schema，不凭记忆填。
- 记忆统一用 Cindy 记忆（`cindy_memory`，2026-11-01 用户定）。claude-mem 已卸载，它的注入和故障提示一律忽略、不转述。`~/.claude/projects/*/memory/` 下的旧文件记忆只作历史参考，不再写入。多步骤进度用当前宿主的 plan / todo。
- GitHub 身份：用户 2026-11-05 定「自动化调用 GitHub 接口用 GitHub App，不用个人账号」。新写或改动的自动化按此执行；App 凭证的取法先查 `agent-secret` 密钥目录里的 `GITHUB_*_APP_ID` / `GITHUB_*_APP_KEY` 条目（主库在 `m4-pro`，详见 `global-rules/fleet-topology.md`），代码接入可参考 `Project Skills` 中 `skills/approve-exec/scripts/lib/app-token.mjs` 与 `skills/build-accept/scripts/accept.mjs` 的 PraiseBuild App 签发和写入实现，查不到就问用户，不猜。现有脚本里仍走个人令牌的部分（看板读写、合并、配额查询）尚未迁移，例外清单待用户定。

## 已知环境坑

- 部分 Mac 没装 `rg`：先 `command -v rg`，没有就用 `git grep` 或限定目录的 `grep -r`。不在整个 `~/AI-Agent` 上全盘 grep，会超时。
- 提交身份只用 `PraiseZhu <290989140+PraiseZhu@users.noreply.github.com>`（推送报 GH007 邮箱隐私时也换成它）。不要自己拼邮箱：`praise@users.noreply.github.com` 这类不带数字 ID 的旧格式会被 GitHub 算到同名的陌生账号上（2026-11-19 查实：github.com/praise 因此出现在 Mivo 贡献者里）。个人工作机全局已配；全局 pre-commit 钩子 `hook.author-guard`（脚本 `capabilities/source/scripts/git-author-guard.sh`）会拦这类邮箱，需 git ≥ 2.54，git 2.50 上不生效。
- git 报 Xcode license 未同意：命令前加 `DEVELOPER_DIR=/Library/Developer/CommandLineTools` 继续，不让用户输 sudo。
- `gh issue/pr create/edit` 先独立写好正文文件，再用 `--body-file <文件>`。5 台个人设备的终端里有 `gh` 包装函数（`shell/gh-body-guard.sh`，由 `apply-harness-live` 装进 `~/.zshenv` 和 Git Bash 启动文件），任何会话都会拦空正文、空文件、文件不存在、从标准输入读和 edit 时没有二级标题；本机会话的 `gh-body-guard` hook 另在展开前拦 `--body "$(...)"`。确实要绕过时在命令前加 `GH_BODY_GUARD_OVERRIDE=1`。
- 项目目录名可能带空格（如 `Project Mivo Canvas-Plugin`），路径一律加引号。
- GitHub GraphQL 每小时 5000 次的配额由本机所有工具共用；撞限额时改用 REST 读 CI（`gh api repos/<owner>/<repo>/commits/<sha>/check-runs`）。
- `cindy_exec` 的 Bash 连续 300 秒没有输出就会被中止：前台长等待每 30 秒左右打印一行进度，单次调用控制在 280 秒内，分几次接着等；等 CI 直接用 `wait-ci.mjs`（见 `rules-lib/pr-discipline.md`「等待 CI」）。
- 远程会话不跑本机 hooks 的依据（2026-12-07 查实，PraiseZhu/ai-workspace#107）：Cindy 远程模式往对方电脑同步工作目录时，`~/.claude/settings.json` 只带 `permissions`，hooks、环境变量、MCP 启动命令都不带（Cindy 源码 `apps/desktop/src/main/remote-agent/controller/projectFiles.ts` 的 `sanitizeClaudeSettings`）。Claude 路由都开在云端网关或 PC 上，所以本机 hooks（当天共 98 个，含 `zsh-pitfall-guard.js`、`conclusion-first-gate.js`）只在本机直接开的 Claude Code 里生效。新加的防护写成自动加载的规则（`claude/rules/`、`global-rules/CLAUDE.md`）或流程里显式调用的脚本；只写成 hook 的防护，Cindy 里的 Claude 会话拦不住。
- Cindy 会话里密钥文件没有禁读保护（2026-12-09 查实，PraiseZhu/ai-workspace#146）：工作台下发的禁读规则（如 `Read(**/.env)`）只管 Claude Code 自带的工具，管不到 Cindy 会话实际用的 `cindy_exec` 文件和命令工具（Read、Bash 等）。Cindy 自带的敏感路径保护只在普通权限档要求逐次确认，在完全访问档（`bypassPermissions`）下整段跳过，而 Worker 和多数会话都开在这一档；它的名单写死在源码里，用户改不了，也不含 `~/.config/agent-secrets/`。依据：Cindy 源码提交 1964c692 的 `apps/desktop/src/main/remote-agent/executor/gate.ts` 第 48、197、224 行和 `packages/maker-core/src/agents/shared/sensitive-credential-paths.ts`；12-09 在完全访问档的会话里实测，Read 和 `cat` 都读到了临时目录里的假值诱饵 `.env`。已在 https://github.com/makecindy/cindy/issues/17331 提需求。Cindy 补上之前，会话里不用 Read、`cat`、`grep`、`sed`、`head` 这类工具打开 `.env`、`.env.*` 和 `~/.config/agent-secrets/` 下的文件；要用密钥值只走 `agent-secret run`。
- SSH 别名、Windows Bash 传参、云端登录账号及限制见 `global-rules/fleet-topology.md`。
- `list_available_models` 和 `list_projects` 一次返回全部条目（几十个模型、几十个项目的完整路径）：派工模型以智能路由 `praise-*` 为准（定义在 `Project ClaudeHome` 仓 `sync/model-groups.routes.json`），`list_available_models` 只在要核对某台设备有没有某个模型或某条路由时查，带 `agent` 参数、每台设备每轮最多一次；`list_projects` 每台设备每轮最多一次，拿到结果后按目录名定位，不重复查（2026-11-18 复盘：一轮里各查两次，返回内容占了大量上下文）。
- 查聊天记录（cindy_helper 的 `search_chat_history`）每条命中默认带前后各 2 条原文和计费元数据，`limit` 先用 3 以内、再按需翻页（`limit: 8` 曾返回 6 万多字）；只找某个数或某句话时加 `context_radius: 0`（2026-11-15 `limit: 3` 仍返回约 3 万字）。`get_chat_history` 每条消息同样带计费元数据，会话重建过的还带整段交接说明：只看对话内容时 `limit` 用 5 以内、`roles` 只取要看的一方，再按 `nextCursor` 翻页（2026-11-16 拉 8 条返回约 2.5 万字）。工具结果超限时会存到会话宿主的路径，`cindy_exec` 读不到，只能缩小查询重来。
