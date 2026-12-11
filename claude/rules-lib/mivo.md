# Mivo 专项规则

## 「Mivo 仓」的定义

迁移日期与新仓见 `global-rules/CLAUDE.md`。老仓 `xindong/mivo-canvas-plugin` 自迁移日起停止开发，自动审查已停用。Mini 合并伙伴停止接收老仓的自动和手动交单，已有 `review:merge-ready` 标签的老仓 PR 也不合并。 [迁移决定与验收 SC15](https://github.com/PraiseZhu/Review-PR/issues/265)

迁移前已开启的老仓 PR 继续按老仓的 Draft、CI 和交接路径（`docs/pr/<PR号>/`）门禁推进。剩余审查由维护者接手，合并或关闭也由维护者在老仓处理。

## Mivo PR 生命周期门禁

- 老仓提前开 PR 默认保持 Draft。每个本机 session 必须持续推进到 CI 绿；CI 失败就继续修复、push、重跑。CI 全绿即可转为 Ready for review，不要求先满足服务器审查机进场条件（2026-10-25 定）。
- 新 Mivo 仓的 PR 默认指向 `main`；大功能（同一总 issue 有 3 个及以上子 PR）的子 PR 指向阶段集成分支 `integration/issue-<总 issue 号>`，最后用 1 个阶段 PR 进 `main`（2026-12-11 用户定，见 `rules-lib/pr-discipline.md`「PR 不叠」）。提前开 PR 默认保持 Draft。作者要把当前 head 的 `mivo-policy`、`mivo-verify` 和适用的作者 CI（含 `pr-handoff-gate`）推进到全绿。满足这些检查后，按当次授权转 Ready for review；无需先等 `review-pr` 或代码负责人批准。
- 总 issue 验收不通过后的修复 PR 由该总 issue 的 lead 派执行会话做，按所属仓的门禁推到 CI 绿再转 Ready（验收机和它的 prbot 已归档，2026-12-04 起总 issue 验收归 BUILD，见 `global-rules/task-issue-detail.md` 第 7 条）。转 Ready 后按 `rules-lib/pr-discipline.md` 由原会话跟进到底；交接证据（PR 状态和 CI 证据）仍然要报。
- 转 Ready 后继续负责（2026-11-26 用户定，PraiseZhu/vigil#488）：作者 session 转 Ready 后继续负责 CI 失败和确认成立的 P0/P1/P2 意见（含 Greptile / 服务器审查 `review-pr` 的意见），只修这些，作者不为它们转回 Draft。每次推送前跑仓库门禁和受影响的测试；一轮只推一次。只有作者自己决定要大改时，才按仓库规则转回 Draft 收回 PR；改完重新推到 CI 绿、转 Ready，并重新报告交接证据。
- 常驻机接管（2026-11-26，PraiseZhu/vigil#488：离线 15 分钟由用户定，不换回按该 issue 计划默认；停手次数 11 由用户 2026-11-29 定，PraiseZhu/vigil#507）：没有原会话、或原电脑离线满 15 分钟的 PR，由常驻机（`m4-pro`）上的 PR 总管安排专属会话接管，接管后固定由它跟到合并，不再换回原会话。同一个 PR 修复推送满 11 次仍未收敛，总管让跟进方停手并飞书通知用户；中途不再按次数要求核对根因或换人。
- 老仓 PR 按 CODEOWNERS 自动请求 Art Support 团队审查。自动审查停用前由审查机代表，现由维护者接手。Agent 提交 Approve 仍遵守 `rules-lib/pr-discipline.md` 的授权规则。
- 新仓由 GitHub 按 `.github/CODEOWNERS` 的匹配路径请求审查。Canvas 页端代码、资源和模块文档由 `@xindong/art-support` 审查；Panel、公共模块、根工程和 Canvas 目录内列出的工程例外由 `@xindong/digital-it-oa-dev` 审查。跨职责的 `joint` 改动由受影响的负责人共同审查。
- 新仓服务器审查机在当前 head 无阻断问题且满足维护者确认门后给出通过结论，由 PraiseBuild 打 `mivo-review:merge-ready`。所需的代码负责人批准由负责人提交。接单和合并条件见 `rules-lib/pr-discipline.md`。

## Mivo 服务器操作禁忌（2026-10-20）

来源：服务器管理员 2026-10-19/20 的说明。在 Mivo 服务器上执行任何命令前对照：

1. 不在个人目录安装软件、放缓存或任何内容；硬盘不够，内容一律写到 `/AIGC_Group` 下。
2. mivo-canvas-plugin 与 mivo-canvas 都由服务账号 `mivo-svc` 运行，项目操作一律 `sudo -H -u mivo-svc …`，不再用 yanjian / zhuzan 身份。部署：`sudo -H -u mivo-svc /AIGC_Group/mivo-canvas-plugin/scripts/ops/auto-deploy.sh`；重启：`sudo -H -u mivo-svc pm2 restart mivo-canvas-plugin`（网页版换 `mivo-canvas`）；看进程：`sudo -H -u mivo-svc pm2 ls`，日志在 `/AIGC_Group/mivo-canvas-plugin-data/pm2/`、`/AIGC_Group/mivo-canvas-data/pm2/`；装审查工具：`sudo /usr/local/sbin/mivo-review-install`（不带参数）。项目目录用 git 前先 `git config --global --add safe.directory <项目目录>`。
3. 不在服务器上直接改代码或切分支，改代码一律走 GitHub PR。
4. 绝不碰 `/AIGC_Group/mivo-canvas-data/pg`（数据库数据）。
5. 网页版每日自动部署已停；插件每天 9:00 / 17:00 自动部署，不另行手动打乱。
6. 写操作前先确认权限和当次授权；管理员说明或截图不等于部署授权。
