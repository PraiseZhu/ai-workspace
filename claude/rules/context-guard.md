# 上下文守卫（Context Guard）

## 新会话开场

首次回复前只做下面两件事，作为内部上下文使用，不输出简报、不打断用户：

1. `~/.claude/state/harvest-pending.json` 存在时，读其中 `cwd_kind` / `recommended_cwd` / `legacy_cwd`（只读，不执行 `sod-check-harvest-pending.sh --consume`）：
   - `cwd_kind: legacy_icloud` → 不用 `legacy_cwd`，改用 `recommended_cwd`。
   - `cwd_kind: outside_ai_agent` → 历史 cwd 和推荐目录只作参考，不覆盖本轮明确的文件或仓库，也不构成写入授权。准备执行的动作无法唯一定位目标、或与本轮授权有实质冲突时，才询问缺少的目标信息。
2. 仅 About Praise 工作区：读 `Gemini 健康记录/baseline.md` 和最近 30 天的日文件。

记忆按 `rules-lib/env-pitfalls.md` 处理：用 Cindy 记忆，`~/.claude/projects/*/memory/` 的旧文件记忆只作历史参考。`~/.claude/history/digest/`、`checkpoints/` 已停更（最新 2026-08/09），`harvest-tracker.json` 不存在，开场不再读取（2026-11-08 统一口径）。

## 按需读取的细则

- 阶段切换（查因→编码、编码→收尾）、要分叉并行、用户说「交接单 / 换新会话 / 存档 / checkpoint / 保存进度」，或同一问题修了 3 次卡壳 → 用 `node ~/.claude/scripts/handoff.mjs` 写 ≤2 KB 交接单开新会话，细则见 `rules-lib/context-checkpoint.md`。
- 发生 compaction → `rules-lib/compact-contract.md`。
- skill/rule 没 mirror 到工作区、LaunchAgent 异常 → `rules-lib/skill-backup.md`。
- 编码风格、不可变性、错误处理、代码质量检查 → `rules-lib/common/coding-style.md`。
- commit message 格式、git 操作规范 → `rules-lib/common/git-workflow.md`。
