# Mivo 专项规则

代码 PR 转正式前按 `skills/approve-exec/references/self-check.md` 做四类自查，按执行协议第 6 步单独登记 `self_check`。保持原有审查机和 e2e 流程，自查不增设本地审查席位，也不能抵作审查或测试。

新仓定义与迁移日期见 `global-rules/CLAUDE.md`。

## 插件打包与画布出图

- 只打包时核对目标设备、源码提交和产物完整性。分别报告构建、加载、服务可用性，未验证的阶段标明未验证。只打包不额外出图。
- 打开画布前核对执行设备。提交前在该设备核对实际加载的插件 ID、命名空间、画布和运行版本，优先比对 `sourceCommit`，其次查可追溯的发布标签。检查宿主鉴权状态和目标模型的可用能力，不读取密钥。源码 HEAD、压缩包和模型列表都不能单独证明运行实例可用。
- 设备、实例或指定版本不符、指定版本无法核实或服务不可用时，暂停提交，说明差异。只在用户已授权的范围内切换，切换后重新核对。
- 用本次首个真实任务的回执核对执行实例、画布和结果，再继续批量生成。结合运行端信息报告实际出图来源，无法确认时明确标注。复用首单，避免重复扣费。

## Mivo PR 生命周期门禁

- 新 Mivo 仓的 PR 默认各自直接进 `main`。只有多人协作同一功能、需要先在独立分支整合完善时，才显式选择阶段集成分支 `integration/issue-<总 issue 号>`；是否使用不按同一总 issue 的子 PR 数量强制决定。采用阶段集成方案时，子 PR 指向该集成分支，最后用 1 个阶段 PR 进 `main`（2026-12-12 maintainer-a 决定，见 `rules-lib/pr-discipline.md`「PR 不叠」）。提前开 PR 默认保持 Draft。作者要把当前 head 的 `mivo-policy`、`mivo-verify` 和适用的作者 CI（含 `pr-handoff-gate`）推进到全绿。满足这些检查后，按当次授权转 Ready for review；无需先等 `review-pr` 或代码负责人批准。
- 审查取审查机放行，本地只做 e2e（2026-12-15 用户定，原技能仓 #237）：新仓 PR 当前 head 上 `review-pr` 检查结论为 success、标题不含「自动放行」，且 PR 带 `mivo-review:merge-ready` 标签，就算审查通过；执行会话不做本地预审，合并前也不补本地单审，本地只做 e2e。e2e 在推送后立即派，和 CI 同时跑，不等 `mivo-verify`；`mivo-verify` 失败作废该 head 的 e2e 结论，修完对新 head 重派（2026-12-16，PraiseZhu/ai-workspace#282；做法见 approve-exec `references/owner-protocol.md` 第 5 步）。通过记录写法和两处例外（`review-pr` 标题含「自动放行」、加急 admin 合并，仍要本地审查）见 `rules-lib/pr-discipline.md`「新 Mivo 仓的合并条件」里「审查取审查机放行」一条。老仓照旧本地单审 + e2e。
- 总 issue 验收不通过后的修复 PR 由该总 issue 的 lead 派执行会话做，按所属仓的门禁推到 CI 绿再转 Ready（验收机和它的 prbot 已归档，2026-12-04 起总 issue 验收归 BUILD，见 `global-rules/task-issue-detail.md` 第 7 条）。转 Ready 后按 `rules-lib/pr-discipline.md` 由原会话跟进到底；交接证据（PR 状态和 CI 证据）仍然要报。
- 转 Ready 后继续负责（2026-11-26 用户定，PraiseZhu/vigil#488）：作者 session 转 Ready 后继续负责 CI 失败和确认成立的 P0/P1/P2 意见（含 Greptile / 服务器审查 `review-pr` 的意见），只修这些，作者不为它们转回 Draft。每次推送前跑仓库门禁和受影响的测试；一轮只推一次。只有作者自己决定要大改时，才按仓库规则转回 Draft 收回 PR；改完重新推到 CI 绿、转 Ready，并重新报告交接证据。
- 常驻机接管（2026-11-26，PraiseZhu/vigil#488：离线 15 分钟由用户定，不换回按该 issue 计划默认；停手次数 11 由用户 2026-11-29 定，PraiseZhu/vigil#507）：没有原会话、或原电脑离线满 15 分钟的 PR，由常驻机（`m4-pro`）上的 PR 总管安排专属会话接管，接管后固定由它跟到合并，不再换回原会话。同一个 PR 修复推送满 11 次仍未收敛，总管让跟进方停手并飞书通知用户；中途不再按次数要求核对根因或换人。

## Mivo 服务器操作禁忌（2026-10-20）

来源：服务器管理员 2026-10-19/20 的说明。在 Mivo 服务器上执行任何命令前对照：

1. 不在个人目录安装软件、放缓存或任何内容；硬盘不够，内容一律写到 `/AIGC_Group` 下。
2. mivo-canvas-plugin 与 mivo-canvas 都由服务账号 `mivo-svc` 运行，项目操作一律 `sudo -H -u mivo-svc …`，不再用 maintainer-b / <company-account> 身份。部署：`sudo -H -u mivo-svc /AIGC_Group/mivo-canvas-plugin/scripts/ops/auto-deploy.sh`；重启：`sudo -H -u mivo-svc pm2 restart mivo-canvas-plugin`（网页版换 `mivo-canvas`）；看进程：`sudo -H -u mivo-svc pm2 ls`，日志在 `/AIGC_Group/mivo-canvas-plugin-data/pm2/`、`/AIGC_Group/mivo-canvas-data/pm2/`；装审查工具：`sudo /usr/local/sbin/mivo-review-install`（不带参数）。项目目录用 git 前先 `git config --global --add safe.directory <项目目录>`。
3. 不在服务器上直接改代码或切分支，改代码一律走 GitHub PR。
4. 绝不碰 `/AIGC_Group/mivo-canvas-data/pg`（数据库数据）。
5. 网页版每日自动部署已停；插件每天 9:00 / 17:00 自动部署，不另行手动打乱。
6. 写操作前先确认权限和当次授权；管理员说明或截图不等于部署授权。

## Cindy 媒体动作

统一读 `skills/mivo/SKILL.md`。先用 ghost_info 精确核对 mivo 的命名空间、执行设备、运行版本和用户目标。多个同名实例不能互换，禁用旧画布插件或其他生成入口兜底。只读查能力详情和面板状态，界面控件、模型目录、任务卡都不能证明参数生效。查不到版本、参数锁、逐图角色、原件、回读或防重能力就列缺项停下。

以 media-plan/v1 校验计划、实际参数和原单回执。提交前重新核实费用、可见性、外传许可和阶段授权，跨入口用同一意图编号原子占位。超时只对账，不补发。每个新阶段单独审批。字段一致后仍按 visual-creative.md 验作品。
