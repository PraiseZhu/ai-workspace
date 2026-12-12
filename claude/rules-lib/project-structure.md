# Project Structure Convention

## Naming Convention

All new projects MUST be created as `Project <Codename>/` under `projects/` (never at the workspace root, which is allowlist-guarded):

```
~/AI-Agent/Claude/projects/Project <Codename>/
```

- **Codename style**: a short, memorable codename — not a description of the project
  - Good: `Project Kai`, `Project Aurora`, `Project Doki`, `Project Chaku`
  - Bad: `Project Chat Bot`, `Project My Dashboard`, `Project Todo App`
- Title case, single word preferred, max two words
- Must NOT reveal project content (codename, not description)
- Confirm codename with user before creating
- Project description goes in the project's `CLAUDE.md`, not the folder name

## Workspace Root Hygiene

见 `rules/workspace-structure.md` 与 `rules-lib/distribution.md`。

## When to Create a New Project

### Trigger 1: User explicitly says so (immediate)

Keywords: "新项目"、"开个新项目"、"建个 Project XXX"、"new project"、"create project"

Action: Confirm codename → create folder immediately.

### Trigger 2: Agent detects unmatched work (propose, don't create)

When the user starts work that doesn't belong to any existing project:
1. Check all existing `Project */` folders and their `CLAUDE.md` descriptions
2. If no match → ask: "这个看起来不属于现有项目，要开个新项目吗？"
3. Only create after user confirms and provides/approves a codename
4. NEVER auto-create without user confirmation

### Creation Steps

**Creation: ALWAYS via `new-project` skill**. 不再手工创建。

触发词：`新建项目`、`开个新项目`、`建个项目`、`建个 Project XXX`、`new project`、`create project`、`init project`

详见 `~/.claude/skills/new-project/SKILL.md` 和 `~/.claude/rules-lib/project-versioning.md`。

> ❌ 禁止手工 `mkdir + git init + cat > CLAUDE.md` 绕过 skill — 会漏 VERSIONING.md 和 registry 注册。
> 任意失败 → 脚本自动回滚（rm -rf + jq 还原 registry）。
