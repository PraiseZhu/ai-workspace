# Mivo 专项规则

## Mivo PR 生命周期门禁

- Mivo 仓提前开 PR 默认保持 Draft。每个本机 session 必须持续推进到 CI 绿；CI 失败就继续修复、push、重跑。CI 全绿即可转为 Ready for review，不要求先满足服务器审查机进场条件（2026-10-25 定，适用于所有 Mivo PR）；总 issue 验收不通过后的修复 PR 由该总 issue 的 lead 派执行会话做，同样按本条推到 CI 绿再转 Ready（验收机和它的 prbot 没有部署，2026-12-04 起总 issue 验收归 BUILD，见 `global-rules/task-issue-detail.md` 第 7 条）。转 Ready 后按 `rules-lib/pr-discipline.md` 由原会话跟进到底；交接证据（PR 状态和 CI 证据）仍然要报。
- 转 Ready 后继续负责（2026-11-26 用户定，PraiseZhu/vigil#488）：作者 session 转 Ready 后继续负责 CI 失败和确认成立的 P0/P1/P2 意见（含 Greptile / 服务器审查 `review-pr` 的意见），只修这些，作者不为它们转回 Draft。每次推送前跑仓库门禁和受影响的测试；一轮只推一次。只有作者自己决定要大改时，才按仓库规则转回 Draft 收回 PR；改完重新推到 CI 绿、转 Ready，并重新报告交接证据。
- 常驻机接管（2026-11-26，PraiseZhu/vigil#488：离线 15 分钟由用户定，不换回按该 issue 计划默认；停手次数 11 由用户 2026-11-29 定，PraiseZhu/vigil#507）：没有原会话、或原电脑离线满 15 分钟的 PR，由常驻机（`m4-pro`）上的 PR 总管安排专属会话接管，接管后固定由它跟到合并，不再换回原会话。同一个 PR 修复推送满 11 次仍未收敛，总管让跟进方停手并飞书通知用户；中途不再按次数要求核对根因或换人。
- Mivo 每个 PR 按 CODEOWNERS 自动请求 Art Support 团队审查，由新审查机代表（审查机对别人的 PR 没有 P0、也没有未转 issue 的 P1/P2 时以 PraiseZhu 身份 Approve）。agent 不用 PraiseZhu 身份对 Mivo PR 提交 Approve（见 `rules-lib/pr-discipline.md`）：团队成员一 Approve，Art Support 请求就被标为已审，看起来像审查机已经审过。

## Mivo 服务器操作禁忌（2026-10-20）

来源：服务器管理员 2026-10-19/20 的说明。在 Mivo 服务器上执行任何命令前对照：

1. 不在个人目录安装软件、放缓存或任何内容；硬盘不够，内容一律写到 `/AIGC_Group` 下。
2. mivo-canvas-plugin 与 mivo-canvas 都由服务账号 `mivo-svc` 运行，项目操作一律 `sudo -H -u mivo-svc …`，不再用 yanjian / zhuzan 身份。部署：`sudo -H -u mivo-svc /AIGC_Group/mivo-canvas-plugin/scripts/ops/auto-deploy.sh`；重启：`sudo -H -u mivo-svc pm2 restart mivo-canvas-plugin`（网页版换 `mivo-canvas`）；看进程：`sudo -H -u mivo-svc pm2 ls`，日志在 `/AIGC_Group/mivo-canvas-plugin-data/pm2/`、`/AIGC_Group/mivo-canvas-data/pm2/`；装审查工具：`sudo /usr/local/sbin/mivo-review-install`（不带参数）。项目目录用 git 前先 `git config --global --add safe.directory <项目目录>`。
3. 不在服务器上直接改代码或切分支，改代码一律走 GitHub PR。
4. 绝不碰 `/AIGC_Group/mivo-canvas-data/pg`（数据库数据）。
5. 网页版每日自动部署已停；插件每天 9:00 / 17:00 自动部署，不另行手动打乱。
6. 写操作前先确认权限和当次授权；管理员说明或截图不等于部署授权。
