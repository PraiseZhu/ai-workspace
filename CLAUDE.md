# Project ClaudeHome（`PraiseZhu/ai-workspace`）

个人工作台与四端（Claude Code / Codex / Pi / Antigravity）全局规则、hooks、脚本与跨机同步引擎的权威仓库。

## 目录导航

| 目录 | 从哪里改 |
|---|---|
| `skills/` | 批准执行看 `skills/approve-exec/`，合并流程看 `skills/pr-merge/` |
| `scripts/` | PR 门禁看 `scripts/gates/`，灰盒验证看 `scripts/e2e/` |
| `sync/` | 跨机分发看 `sync/sync-fleet.mjs`，本机装配看 `sync/apply-harness-live.mjs` |
| `shell/` | 终端命令守卫，按 Git、删除命令或 PR 正文选脚本 |
| `claude/` | 常驻规则看 `claude/rules/`，专题细则看 `claude/rules-lib/`，钩子看 `claude/hooks/` |
| `tools/` | 合并队列与服务看 `tools/praise-merge/` |
| `tests/` | 跨模块回归测试，规则断言看 `tests/rules-facts.test.mjs` |
| `.github/` | 自动检查入口在 `.github/workflows/`，检查脚本在 `.github/ci/` |

**禁碰清单**：不要直接改生效中的主检出，不要提交本机运行数据。不要手改 `global-rules/codex-AGENTS.md`，改共用规则源 `global-rules/CLAUDE.md` 或对应规则后运行 `node sync/build-codex-agents.mjs --write`。

## 协作与变更规则

- 改动一律遵循 `global-rules/task-issue-detail.md` 与 `claude/rules-lib/pr-discipline.md`：先建任务 issue，在 `.worktrees/<分支>/` 开分支提 PR，CI 全绿且满足 `local-review` 档位后合并，禁止直推 `main`。
- 改完合入后，由 `m4-pro` 上「工作台同步管家」运行 `node sync/sync-fleet.mjs` 分发 5 台工作机 + 三台云网关（`praise-cloud`、`bwh-la`、`praise-cloud-sg`）+ `sg-cindy`（本机立即生效可跑 `node sync/apply-harness-live.mjs`）。
- 本仓只存放共享规则、脚本与脱敏配置模板；严禁提交任何密钥、Token、本机 `settings.json`、`auth.json` 或会话日志。
- 版本与提交规范见 [VERSIONING.md](./VERSIONING.md)，目录与常用命令见 [README.md](./README.md)。

## 本地验证命令

```sh
python3 .github/ci/check-content.py backup
node --test tests/*.test.mjs sync/*.test.mjs
node claude/hooks/block-no-verify-scoped.mjs --self-test
```
