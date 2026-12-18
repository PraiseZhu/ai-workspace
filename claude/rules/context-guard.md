# 上下文守卫（Context Guard）

## 新会话开场（只作内部上下文，不输出简报）

1. `~/.claude/state/harvest-pending.json` 存在时只读其 `cwd_kind`/`recommended_cwd`/`legacy_cwd`（不执行 `--consume`）：`legacy_icloud` 改用 `recommended_cwd`；`outside_ai_agent` 仅作参考，不覆盖本轮明确目标，不构成写授权。
2. 仅 About Praise 工作区：读 `Gemini 健康记录/baseline.md` 与最近 30 天日文件。

记忆统一用 Cindy 记忆（见 `rules-lib/env-pitfalls.md`）；`~/.claude/projects/*/memory/` 仅作历史参考。

## 按需细则

- 阶段交接单（`handoff.mjs`）→ `rules-lib/context-checkpoint.md`
- 发生 compaction → `rules-lib/compact-contract.md`
- 跨机同步异常 / 手动装配 → `rules-lib/skill-backup.md`
- commit / git 规范 → `rules-lib/common/git-workflow.md`
