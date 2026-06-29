# 执行完成合约（MANDATORY）

**强规则：仅当本轮是「代码执行任务」时，最终回复必须使用统一的 `## 执行完成` 模板。其他任务（文档/计划/配置/研究/问答）一律用 Claude 默认输出，不套模板。**

模板见 `~/.claude/templates/execution-result-template.md`。

## 任务分类器（决定是否套模板，按文件类型）

由 Stop hook `execution-result-gate.js` → `lib/execution-result-mutation.js` 的 `hasCodeTaskSinceLastComplete()` 自动判定。分类边界（2026-06-25 定，"按文件类型"）：

**用模板 —— 代码执行任务（满足任一）：**
- 用 Edit/Write/MultiEdit/NotebookEdit 改了**源码或构建文件**：`.py .ts .tsx .js .swift .go .rs .java .kt .rb .c .cpp .h .sh .sql` 等源码扩展名，或 `package.json / pyproject.toml / Cargo.toml / go.mod / Makefile / Dockerfile / requirements*.txt` 等构建/依赖清单
- Bash 跑了**改状态的开发操作**：依赖安装（npm/pip/poetry/cargo install）、DB 迁移（alembic/migrate/prisma）、部署或镜像构建（docker build）
- Bash 写入目标是代码文件（`> src/x.py`、`cp a.py b.py`）

**不套模板 —— 非代码任务（Claude 默认输出）：**
- 只改 Markdown / 文档 / 计划 / memory / 规则（`.md .txt` 等）
- 只改纯数据配置（非清单的 `.json .yaml .toml`，如 settings/data）
- 纯研究 / 探索 / 问答 / 只读查询 / git 同步（pull/fetch/status）
- 只跑验证（pytest / build / lint）而没改代码——验证不是交付

**判定按本轮主交付物**：代码任务里顺手改个 `.md` → 仍套模板；文档任务里跑了几条只读/测试命令 → 仍不套。边界模糊时问一句「本轮成果是『让代码改对/跑起来』吗」——是 → 套，否 → 不套。

## 必须填写的字段

- `REVIEW_DOMAIN` / `REVIEW_FOCUS`：从批准计划的 `Review 对齐` 提取；无计划时填 `other` / 当前主要改动类型
- `PLAN_SOURCE`：有批准计划 → `approved_plan`；无计划的临时修复 → `current_user_request`
- `成功标准验收`：逐项验收，状态只允许 `pass|fail|not_run|n_a`，不可空白
- `运行时/持久状态`：无运行时状态时写 `N/A | n_a | no runtime state changed`
- `未执行/延期`：无遗留时写 `none | — | none`
- `代码审查移交`：必须有 `Review command/status:` 行，值为 `APPROVED|REQUIRES_CHANGES|DEGRADED|not_run`
- `残余风险`：无风险写 `none`；P1/P2 必须修复后才可声明完成

## 执行内 Code Review

有批准计划时，执行完成前必须运行 canonical code review：

1. 生成 code review capsule，调用 `review-result-writer.sh --no-stop-marker`
2. `APPROVED` → 进入最终交付，填 `代码审查移交: APPROVED`
3. `REQUIRES_CHANGES` → 修复 finding，重新 review，循环直到 APPROVED
4. `DEGRADED/FAILED/MALFORMED` → 填 `代码审查移交: DEGRADED`，不得声称完成

无批准计划的临时修复：填 `代码审查移交: not_run`，在验证摘要中说明原因。

## 覆盖范围（均限「代码执行任务」内）

- 直接自然语言下的代码实现 / 修复 / 重构
- `/multi-execute` 执行代码改动
- follow-up finding 修复（代码）
- 用户要求"只回复结论"但本轮是代码任务 → 仍必须附模板

## 明确豁免（不套模板，用 Claude 默认输出）

- 计划 / 文档 / README / memory / 规则 / 交接（Markdown 产出）
- 纯数据配置修改（非构建清单的 `.json`/`.yaml`/`.toml`）
- 研究 / 问答 / 只读查询 / git 同步
- 只跑测试 / 构建 / lint 而无代码改动

## 禁止

- 缺模板直接声明完成
- `代码审查移交: REQUIRES_CHANGES` 状态下声明完成
- 模板中有空白状态列（必须是枚举值之一）