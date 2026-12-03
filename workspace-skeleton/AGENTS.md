# AI-Agent Workspace Rules

This is the local AI workspace root. It replaces the old iCloud Claude Code and Codex working roots.

## Roles

- `/Users/praise/AI-Agent/Claude` and `/Users/praise/AI-Agent/Codex` are peer workspaces. Both can independently plan, implement, test, review, and accept work; the user's current assignment and project gates decide the role, without a default handoff.
- Business source remains under `Claude/projects/Project <Name>/`; do not migrate, copy, or create `Codex/projects`. Codex governance artifacts keep their existing routing. The decision in `Codex/references/2026-09-05-dual-workspace-roles.md` supersedes older control-plane-only role descriptions, not paths, runtime protections, or project gates.
- Cindy remains the user's primary workbench. `/Users/praise/AI-Agent/Antigravity` is the Google AI Ultra / Antigravity (`agy`) local engineering and parallel-orchestration workspace: it handles high-quota research/analysis, `run_workflow` Python orchestration, `/swarm` multi-agent tasks, multimodal/browser UI checks, and independent personal experiment projects. Existing business repositories remain shared under `Claude/projects/`; Antigravity does not copy or migrate them. Its rules live in `Antigravity/AGENTS.md` (and `Antigravity/GEMINI.md`).
- Cursor was retired on Pro, Air, and Mini at the user's request on 2026-11-21 (see `Codex/references/2026-11-21-retire-cursor-add-antigravity.md`). Do not recreate `/Users/praise/AI-Agent/Cursor`.
- TRAE was retired on the MacBook Pro at the user's request on 2026-10-04. Do not recreate its workspace or runtime there.
- Syncthing was retired and uninstalled across all devices at the user's request on 2026-11-22. Do not recreate `.stfolder`, `.stignore`, or Syncthing services. Cross-device synchronization across all 5 workstations (`m1-max`, `m2-air`, `m4-pro`, `m3max`, and Windows `praise-playstation`; Linux gateway `bwh-la` / `Praise-VPS` excluded) is managed daily by the Cindy partner **「工作台同步管家」** on `m4-pro`, backed by `PraiseZhu/ai-workspace` (`Claude/projects/Project ClaudeHome`) and `PraiseZhu/project-skills` (`Claude/projects/Project Skills`).
- There is no active `Runtime/` directory under this root. Runtime, cache, temp, raw session, and local app state belong outside `AI-Agent` or inside project-local ignored directories.

## Routing

- Active project source goes under `Claude/projects/Project <Name>/`.
- Reference-only projects go under `Claude/reference/projects/`.
- Archived projects go under `Claude/archive/projects/`.
- Claude capabilities source goes under `Claude/capabilities/source/`.
- Codex plans, reviews, references, templates, and AI infra stay inside `Codex/`.
- Independent personal experiment/automation projects created through Antigravity go under `Antigravity/projects/Project <Name>/`. Reusable `run_workflow` scripts go under `Antigravity/workflows/`. Antigravity task packets go under `Antigravity/tasks/inbox/`, redacted results under `Antigravity/tasks/outbox/`, accepted task summaries under `Antigravity/tasks/done/`. Durable plans, reviews, and governance references retain their existing routing inside `Codex/`.
- Antigravity follows Claude's four core workspace directories (`archive/`, `capabilities/`, `projects/`, `reference/`), plus `.agents/` (native discovery), `workflows/`, and `tasks/`. `~/.gemini/config/skills.json` and `Antigravity/.agents/skills.json` load only `Antigravity/capabilities/source/skills`. The Cindy host injects shared skills to avoid duplicate loading (user decision, 2026-12-03). Antigravity-specific reusable source belongs in `Antigravity/capabilities/source/` and is not automatically live.
- Antigravity runtime belongs under `~/.gemini/config`, `~/.gemini/antigravity-cli`, and `~/.gemini/antigravity`, outside this synced root. For an assigned existing repository under `Claude/projects/`, read its rules and use its existing worktree conventions; writes outside that assignment need matching authorization.

## Shared Working Rules

Rules shared by Claude, Codex, and Pi (communication, authorization, delegation, PR discipline, review severity, Mivo PR lifecycle, task issues) live only in `Claude/capabilities/source/global-rules/CLAUDE.md` (= `~/.claude/CLAUDE.md`). Read it before opening, pushing, readying, or merging a PR, editing issues, dispatching sessions or workers, or working on Mivo. This file does not restate them; on conflict that file wins. (The Mivo rule formerly here was superseded on 2026-10-25: a green CI is enough to convert to Ready; the review-machine entry gate no longer applies.)

## Safety

- Do not recreate active engineering work under iCloud.
- Never create new top-level files or directories on external volumes (`/Volumes/*`), and never write backups, exports, or cleanup artifacts outside this workspace on your own. Before any backup-then-delete or any write outside `AI-Agent/`, stop and ask the user for the location. Editing existing content inside an established vault (e.g. `/Volumes/AKB2/Obsidian`) is unaffected. (2026-09-24, after a 2026-06-29 iCloud cleanup created `/Volumes/AKB2/_icloud-cleanup-backups` unasked.)
- Do not store secrets, API keys, auth databases, sessions, `.env`, caches, `.venv`, `node_modules`, build output, or raw runtime state in synced roots.
- The old iCloud Claude Code and Codex roots have been retired; do not recreate or rebind active work to them.
- The durable constitution is in `Codex/references/2026-05-23-personal-ai-workspace-constitution.md`.
