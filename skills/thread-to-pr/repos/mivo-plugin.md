# 仓库：xindong/mivo-canvas-plugin（Mivo 插件）

本地主仓 `~/AI-Agent/Claude/projects/Project Mivo Canvas-Plugin`。远端 `origin` = xindong/mivo-canvas-plugin（有推送权限）。
Mivo 网页版（xindong/mivo-canvas）已废弃，不在本 skill 范围内。
下面的命令与路径以仓库当前文件为准；和仓库规则冲突时按仓库规则做，并在汇报里说明。

## 必读规则（准备段第 1 步读完）

- `AGENTS.md`（重点：验证节奏、「PR 与审查」）
- `.github/pull_request_template.md`
- `docs/pr/README.md`（交接文件写法）
- `docs/review/severity.md`（P0–P3 定义）

## 准备段要做到

- **base 分支**：默认 `main`。线程或 issue 写明属于某个阶段改造时，按 AGENTS.md 指向 `integration/<阶段>`。
- **验证**：`npx tsc -b`、`npm run lint`、受影响模块的单测和契约测试（`npm run test:unit -- <测试路径>`）；改到日志、i18n、设计或依赖环时，加跑对应的 `npm run verify:logging` / `verify:i18n` / `verify:design` / `check:cycles`。界面按 `ui-evidence.md` 判定。
- **交接草稿**：在 `.pr-prep/` 写好 `review.md`（给审查：最容易断的地方、故意没做的事、安全与回滚）和 `qa.md`（给测试：用例、期望、失败判据、作者自测、留给独立 QA 的项），写法照 `docs/pr/README.md`。
- **自审口径**：按 `docs/review/severity.md` 定级。
- **PR 正文**：以 `.github/pull_request_template.md` 为底，每节写实（含「Windows 平台证据」那一节要求的风险声明）；顶部加 `任务 issue：` 和 `Closes` 两行；在「怎么验证的」下加 `### 验收对照` 表；「效果展示」按 `ui-evidence.md` 三档放：不涉及写「不涉及」+ 一句原因；样式档放改前 | 改后对比截图；交互档先放「用户能看到的变化」（`flows.mjs` 打印），再放对比截图和 demo 附贴块。

## 提交段

1. issue 建在 `xindong/mivo-canvas-plugin`。
2. 推送：`git push origin HEAD:<分支名>`。仓库的 pre-push 会自动跑全量预检，失败就修完重推，不跳过。
3. 先开草稿拿 PR 号：`gh pr create -R xindong/mivo-canvas-plugin --draft --base <base> --title "$(cat .pr-prep/pr-title.txt)" --body-file .pr-prep/pr-body.md`。
4. `node scripts/pr-handoff/new.mjs <PR号>` 生成 `docs/pr/<PR号>/` 骨架，用 `.pr-prep/` 里的草稿填好，提交并推送；`node scripts/pr-handoff/check.mjs <PR号>` 自查通过。

## 跟进

- 本仓不发 `@codex review`。
- 草稿阶段：等当前提交的 CI 全绿（含 `pr-handoff-gate`）。CI 失败就修、推送、再等。
- CI 全绿后：`bash ~/AI-Agent/Claude/capabilities/source/scripts/check-pr-body.sh --stage ready xindong/mivo-canvas-plugin#<PR号> xindong/mivo-canvas-plugin#<issue号>` 通过，再 `gh pr ready <PR号> -R xindong/mivo-canvas-plugin`。
- **推进完成**（通知用户）：已转正式。通知写明 PR 状态和当前提交的 CI 结果。
- **完成后继续跟进**：通知后保留跟进任务，由本会话继续跟进，直到 PR 被合并或关闭。合并或关闭时先通知，再删除跟进任务。不用 PraiseZhu 账号 Approve，不替用户合并。
