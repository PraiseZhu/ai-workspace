# Codex Workspace Rules

These rules apply when working in this Codex workspace.

## Workspace Role

Treat this workspace as a **peer workspace** to `/Users/praise/AI-Agent/Claude`. Both can independently plan, implement, test, review, and accept work. Do not default to “Codex only assists Claude” or “plan/review first, then hand off implementation.”

- Source of truth for project code remains `/Users/praise/AI-Agent/Claude/projects/Project <Name>/`. Do not migrate, copy, or create `Codex/projects`.
- This root is **not** a primary code repository. Workspace-role and artifact routing do **not** mean Codex owns implementation or that Claude owns implementation. The user’s current assignment and each project’s gates decide the role.
- When this workspace receives an explicit implement task: locate the target repo under `Claude/projects`, read that repo’s rules, implement there, run related verification plus real project CI / user-specified review, and report the result. Do not default to handing off to Claude. Same-task valid authorization carries; do not re-ask. Evaluate-only stays evaluate-only. Commit, publish, and destructive actions need matching authorization.
- Same-repo concurrent work uses the project’s existing worktree or serializes; do not fight over one working tree; do not force extra agents for a small task.
- Keep durable context, decisions, handoffs, and AI infra notes here. User decision 2026-09-05 (`references/2026-09-05-dual-workspace-roles.md`) supersedes older “Codex is control-plane only” role text in parent AGENTS / 2026-05-23 constitutions. Paths, safety, runtime, and project gates stay. Local rules are not above platform system/developer instructions.

## Artifact Routing

- Task plans and execution packets go under `plans/` and should use `templates/plan-template.md`.
- Reviews, acceptance checks, PR feedback, and final verification notes go under `reviews/` and should use `templates/review-template.md`.
- Stable operating rules, decision records, and durable background notes go under `references/`; use `templates/decision-record-template.md` for explicit decisions.
- Session handoffs and preserved historical context go under `history/`; preserve imported history files rather than rewriting them.
- Completed, obsolete, or superseded workspace materials go under `archive/` when they no longer belong in the active flow.
- AI infra source-only material stays under `ai-infra/` or `plugins/claude-code-ai-infra/`.

## Automatic Organization

Create durable planning, review, or handoff artifacts when requested or needed for a complex/risky task; an adequate response or existing artifact does not require another document. Keep the workspace organized by:

- saving durable artifacts with `YYYY-MM-DD-topic.md` names in the matching directory;
- keeping the root directory as an index/rules surface, not a dumping ground;
- linking related plan -> review -> handoff artifacts where useful;
- recording open follow-ups at the end of the relevant artifact;
- preserving user or Claude outputs as source evidence instead of silently rewriting them.

Automatic organization must not recurse into independent project directories, including any directory that contains its own `.git/`. If a cleanup action would move files, keep a manifest with the original path, new path, reason, timestamp, and checksum, unless the user explicitly authorizes a one-off manual move.

## Short Triggers

普通“开工／继续任务”只恢复当前任务必要上下文；已有明确任务就继续已授权工作，不先输出固定简报并等待再次选择。“收工”总结结果与未完成项；仅在用户要求或任务确需时保存交接，不自动清理、扫描全项目、提交或推送。

`workday-sod`／`workday-eod` 已删除。普通“开工／继续任务／收工”只按当前任务恢复上下文或总结，不要读取这两份 skill。

“提交代码”先定位已授权的目标仓并按仓库规范执行，不把本工作区当作所有项目的提交入口。“提交 PR”不调用已归档 `submit-pr`，不强制三审或默认批准执行；按目标仓当前门禁、工具和匹配授权执行。

共用工作规则入口与阅读索引在 `~/AI-Agent/Claude/capabilities/source/global-rules/CLAUDE.md`（= `~/.claude/CLAUDE.md`）。开 PR、推进 PR 读 `rules-lib/pr-discipline.md`，改 issue 读 `global-rules/task-issue-detail.md`，派独立会话读 `rules-lib/sessions.md`，处理 Mivo 读 `rules-lib/mivo.md`。这些路径相对 `~/AI-Agent/Claude/capabilities/source/`。

其它 Skill 按 `~/.codex/AGENTS.md` 的活动入口规则发现：共享 Claude Skill 经 `~/.agents/skills`；Codex-only/system Skill 走本轮 Skills 清单与 `$CODEX_HOME/skills`（未设置时用 `~/.codex/skills`）的已注册入口。不要复制共享技能或激活未注册旧副本。

## Safety

- Do not modify Claude Code source or `/Users/praise/.claude` unless explicitly requested.
- Do not live-enable Codex plugins, hooks, or MCP servers without explicit user approval.
- Keep generated AI infra material under `ai-infra/` or `plugins/claude-code-ai-infra/`.
- Do not silently delete files during workspace organization. Unknown files, iCloud conflict copies, suspected secrets, runtime files, and project-internal files are hard stops for manual review.
