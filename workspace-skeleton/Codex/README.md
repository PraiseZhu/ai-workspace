# Codex 工作区

这个目录用于和 Codex 一起做任务计划、Claude 产出 review、整理和长期参考沉淀。

## 工作区定位

Codex 在这里主要作为计划与验收控制面：

- 先把用户目标拆成可交给 Claude 执行的任务计划、阶段边界、成功标准和验证命令。
- 再 review Claude 的产出，判断是否满足计划、是否存在 P1/P2 风险、是否需要返工。
- 最后把有长期价值的计划、review、handoff、决策和 AI infra 资料归档到正确目录。

完整规则见 `references/codex-plan-review-operating-model.md`。

## 目录约定

- `ai-infra/`：Codex 侧 AI 基建控制面；保存 Claude Code 基建的 source-only 清单、报告、dry-run 同步脚本和缺口 backlog。
- `plugins/`：Codex draft plugin 源目录；默认不 live 启用，不写 `.agents/plugins/marketplace.json`。
- `reviews/`：代码审查、方案审查、PR 反馈、架构点评。
- `plans/`：项目计划、路线图、执行拆解、里程碑安排。
- `references/`：长期有效的背景资料、团队规范、产品原则、架构说明。
- `templates/`：常用审阅、规划、决策记录模板。
- `archive/`：已完成、过期或暂时不用的材料。
- `history/`：历史会话或已有材料，保留原状。

## 使用原则

- `开工`、`收工`、`提交代码` 是本工作区的短触发词；具体协议见 `AGENTS.md`。
- 默认优先做 plan 和 review；只有用户明确要求 Codex 实现，或任务本身是整理本工作区时，才直接改实现产物。
- 重要讨论尽量沉淀为 Markdown，方便之后继续接上上下文。
- 审阅文档放在 `reviews/`，计划文档放在 `plans/`，长期背景放在 `references/`。
- AI 基建相关材料统一从 `ai-infra/README.md` 进入；根目录只保留索引，不散放生成产物。
- `plugins/` 下的插件默认是草案源副本；只有用户明确要求时才考虑 live activation。
- 临时材料可以先放在根目录或对应目录，整理完成后再归档。
- 不建议把大型代码仓库、构建缓存、`node_modules` 或数据库文件长期放在这里。
- 涉及密钥、账号、私密配置的文件不要放入可同步或可分享的文档中。

## 自动整理原则

- Codex 根工作区只管理计划、review、handoff、长期参考和 AI infra source-only 材料；项目归项目自身管理。
- 自动整理不得递归进入独立项目目录，尤其是包含 `.git/` 的目录，例如 `claude-desktop-zh-cn/`。
- 定时清理默认只做 dry-run 报告；移动文件必须有 manifest，删除文件必须单独确认。
- `.env`、`*.log`、`*.jsonl`、数据库、疑似密钥/auth/session、iCloud 冲突副本、同名不同内容文件都属于 hard stop。
- 详细规则和后续实现计划见 `references/codex-plan-review-operating-model.md` 和 `plans/2026-05-15-codex-workspace-auto-organization.md`。

## 命名建议

优先使用日期加主题：

```text
reviews/2026-04-api-review.md
plans/2026-q2-roadmap.md
references/product-principles.md
```
