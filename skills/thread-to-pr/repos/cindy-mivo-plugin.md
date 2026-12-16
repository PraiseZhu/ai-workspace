# 仓库：xindong/cindy-mivo-plugin（Mivo 插件新仓）

按 `origin` 确认目标仓；画布在 `modules/canvas/`，资产库和生成页在 `modules/panel/`，共享能力在 `modules/shared/`，统一 Cindy 插件入口和宿主后台在 `plugin/`。老仓路径不要套到新仓。

## 准备段

- 先读根 `AGENTS.md`、所改模块的 `AGENTS.md`、`docs/team-collaboration.md`、`docs/repository-checks.md`、`.github/pull_request_template.md` 和 `modules/canvas/docs/review/severity.md`。
- **目标分支**：从最新 `main` 开工，PR 指向 `main`。按实际改动声明 `变更范围：canvas`、`mivo`、`joint` 或 `docs`。
- **验证**：从仓根按影响范围使用 `mise run install:canvas`、`mise run test:canvas`、`mise run test:panel`、`mise run test:shared`、`mise run verify:canvas`、`mise run test:design-system`、`mise run verify:design-system`、`mise run check:boundaries`；涉及构建再按范围跑 `mise run build:canvas` 或 `mise run build:plugin`。对照 `mise.toml` 与 `.github/workflows/checks.yml`，不代用户安装缺失的工具。
- **PR 正文**：保留模板的「改动与效果 / 验证 / 风险与回滚」三节、顶部的「变更范围」与任务 issue、Closes、合并顺序行。在「验证」下加验收对照；「效果展示」按 `ui-evidence.md` 分不涉及、样式、交互三档。
- **交接草稿**：`canvas` / `joint` 在 `.pr-prep/` 备好 `review.md` 和 `qa.md`，开 PR 后放入 `modules/canvas/docs/pr/<PR号>/`；`mivo` / `docs` 只提醒。按仓内当前交接说明校验，审查链路未上线时以目标分支实际可用文件为准。

## 提交与跟进

1. issue 和 PR 都指向 `xindong/cindy-mivo-plugin`。跑任务 issue 和 PR 正文检查后，推送当前工作分支，开 Draft PR 拿号；需要交接文件的提交后推回同一 PR。
2. 按仓内现有 CI 和交接检查跟到当前 head 全绿。按当次授权转 Ready，原会话继续跟进到合并或关闭；没收到合并授权不合并、不代发合并请求。
