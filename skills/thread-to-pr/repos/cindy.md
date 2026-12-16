# 仓库：makecindy/cindy

本地主仓 `~/AI-Agent/Claude/projects/Project CINDY`。远端：`origin` = makecindy/cindy（无推送权限），`fork` = PraiseZhu/cindy-fork（推送用）。
下面的命令与路径以仓库当前文件为准；和仓库规则冲突时按仓库规则做，并在汇报里说明。

## 必读规则（准备段第 1 步读完）

- `AGENTS.md`
- `docs/dev-rules/development-workflow.md`
- `docs/dev-rules/engineering-conventions.md`（i18n、测试价值）
- `.github/PULL_REQUEST_TEMPLATE.md`
- 改界面时：`docs/design-rules/DESIGN.md`

## 准备段要做到

- **一起改齐**：文案五种语言（zh-CN、zh-TW、en、ja、ko）同步，桌面和手机的 locale 都要改；改了行为就同步 `docs/design-rules/DESIGN.md`；桌面和手机行为要一致的，两端一起改。
- **验证**：
  - 受影响包的 typecheck；相关单测（`pnpm test:unit:related`，或写明等效的定向测试）。
  - `pnpm check:i18n`、`pnpm check:i18n-glossary`。
  - 界面：按 `ui-evidence.md` 三档判定。对比截图用 `pnpm ui:check --changed --theme all --compare`（改前取 merge-base，概览图里改前/改后成对）；改到手机端，在 iOS 和 Android 模拟器上实际操作并截图，PR 里写明分支/worktree、Metro、build label。
  - 新增或改动的测试文件，按 `engineering-conventions.md` 逐文件填「测试价值」各项，含单独运行的实测耗时。
  - 推送前预检：`bash ~/AI-Agent/Claude/capabilities/source/skills/claude-active/cindy-pr-preflight/preflight.sh`（全量，不加 `--fast`），全绿。
- **自审口径**（准备段第 6 步）：按 `cindy-pr-preflight` 第二段的 Greptile 扣分点审。
- **PR 正文**：以 `.github/PULL_REQUEST_TEMPLATE.md` 为底，每节写实；顶部加 `任务 issue：` 和 `Closes` 两行；在「怎么验证的」下加 `### 验收对照` 表；「引用的设计规范」写到具体章节；「UI 变化」按三档放：不涉及写「不涉及」+ 一句原因；样式档放改前 | 改后对比截图；交互档先放「用户能看到的变化」（`flows.mjs` 打印），再放对比截图和 demo 附贴块（附贴块第一行写明「HTML 模拟，非实机截图」）。issue 明确要求实机截图时另附截图。
- **提交信息**：首行 `<type>(<scope>): 中文描述`，带 `Signed-off-by`（`git commit -s`）。

## 提交段

- issue 建在 `makecindy/cindy`。
- 推送：`git push fork HEAD:<分支名>`。有对比截图的，此时跑 `pnpm ui:check:publish`，把输出的图片链接贴进「UI 变化」。
- 开 PR（正式，不开草稿）：`gh pr create -R makecindy/cindy --base main --head PraiseZhu:<分支名> --title "$(cat .pr-prep/pr-title.txt)" --body-file .pr-prep/pr-body.md`。审查请求由 CODEOWNERS 自动发出，不手动加。

## 跟进

- **必过项**：DCO、verify、Windows unit tests，以及 1 个批准、讨论全部解决（后两项由 maintainer 完成）。
- **Greptile**：自动审；有扣分项按 P0–P3 处理，修完推送后它会重审。
- **Codex**：
  - 当前提交上 Codex 审查失败，或 30 分钟后仍显示进行中：发一条 `@codex review`（`gh pr comment <号> -R makecindy/cindy --body "@codex review"`）。同一个提交只发一次，记在 `.pr-prep/notified.json`。
  - 提出的问题按 P0–P3 处理。
- **推进完成**（通知用户）：必过的 CI 全绿；Greptile 有结论且 P0/P1/P2 已处理；Codex 有结论且问题已处理，或已重请仍无结果（通知里写明「Codex 还没出结果」，出了再补一条）；只差 maintainer 批准和合并。
- **完成后继续跟进**：直到 PR 被合并或关闭。期间 maintainer 或审查提的意见照常处理，需要取舍的通知用户。合并或关闭时通知，然后删除跟进任务。
