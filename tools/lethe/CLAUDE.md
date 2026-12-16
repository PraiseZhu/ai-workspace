# lethe 开发约定

仅记录读代码看不出来的仓库约束与操作入口。

## SQLite 只读访问

- 读 Cindy 会话库一律走 `scripts/lib/sqlite-readonly.mjs`（`inspectReadOnlySqliteMode` / `openReadOnlyNodeSqlite` / `sqliteReadOnlyLocation` / `verifyReadOnlySqliteSnapshot`）。
- 禁止在其他 `scripts/**/*.mjs` 中直接写 `new DatabaseSync(` 或手拼 `?mode=ro` / `immutable=1` URI；由 `test/sqlite-readonly-guard.test.mjs` 防回归。

## 恢复包核验

- `scripts/cleanup-recovery.mjs verify` 不接受只有分支（branch-only）的回执。
- branch-only 恢复包里的 bundle 用 `git bundle verify <bundle路径>` 核验。

## 测试

- 本地全量测试：`npx vitest run`（若本机 `~/.gitconfig` 开了 GPG 签名导致 git 夹具卡 pinentry，用 `GIT_CONFIG_GLOBAL=/dev/null npx vitest run`）。
- 跨机测试（Windows；Linux 自动化走 GitHub Actions CI）：`bash ~/.claude/scripts/fleet/fleet-pr-test.sh run win --ref <sha> --cmd "npx vitest run"`。
  - 脚本文件不可执行，必须显式用 `bash` 跑。
  - 属于长命令，放前台跑并给足超时（默认远端超时 900s）。

## 部署（5 机同步）

- PR 合入 `main` 后，用 `bash scripts/deploy-fleet.sh` 把 `main` 快进同步到 5 台机器（本机 `m4-pro`、`m1-max`、`m2-air`、`m3max` 与 Windows `praise-playstation`）并打印各机 HEAD；预演先跑 `bash scripts/deploy-fleet.sh --dry-run`。
