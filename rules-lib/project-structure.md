# Project Structure Convention

## Naming Convention

All new projects MUST be created as `Project <Codename>/` under the working directory:

```
~/AI-Agent/Claude/Project <Codename>/
```

- **Codename style**: a short, memorable codename — not a description of the project
  - Good: `Project Kai`, `Project Aurora`, `Project Doki`, `Project Chaku`
  - Bad: `Project Chat Bot`, `Project My Dashboard`, `Project Todo App`
- Title case, single word preferred, max two words
- Must NOT reveal project content (codename, not description)
- Confirm codename with user before creating
- Project description goes in the project's `CLAUDE.md`, not the folder name

## Workspace Root Hygiene

The workspace root (`Claude Code/`) should only contain:
- `Project <Name>/` folders — user projects
- System directories — `agents/`, `bin/`, `commands/`, `ecc/`, `hooks/`, `mcp/`, `mcp-configs/`, `mcp-servers/`, `history/`, `memory/`, `plans/`, `rules/`, `skills/`, `images/`, `other/`, `_archive/`, `claude_code_bridge/`
- Standalone tools — `About Praise/`, `Claude/`, `Projects/`, `gstack/`

Do NOT create loose files or new top-level folders in the workspace root. If a file belongs to a project, put it in that project's folder.

## Standard Project Internal Structure

When creating a new project, set up this base structure and populate as needed:

```
Project XXX/
├── CLAUDE.md           # Project-specific instructions (always create)
├── README.md           # Project overview
├── src/ or scripts/    # Source code
├── config/             # Configuration files (.env.example, yaml, json)
├── data/               # Data files, datasets, inputs
├── docs/               # Documentation, specs, design docs
├── assets/             # Images, media, static resources
├── history/            # Checkpoints, daily logs (managed by ECC)
│   ├── checkpoints/
│   └── daily/
├── tests/              # Test files
└── <lang-specific>/    # venv/, node_modules/, etc.
```

### Categorization Rules

| File Type | Target Directory | Examples |
|-----------|-----------------|----------|
| Source code | `src/` or project root | .py, .js, .ts, .go, .rs |
| Scripts & CLI tools | `scripts/` | build.sh, deploy.sh, cron jobs |
| Config files | `config/` | .yaml, .json, .toml, .env.example |
| Data & datasets | `data/` | .csv, .jsonl, .sqlite, raw inputs |
| Documentation | `docs/` | specs, guides, architecture docs |
| Images & media | `assets/` | .png, .jpg, .svg, design files |
| Test files | `tests/` | test_*.py, *.test.ts, *_test.go |
| Checkpoints & logs | `history/` | daily logs, session checkpoints |
| Dependencies | language-specific | venv/, node_modules/, vendor/ |

### Exceptions

- Small single-file projects may keep source at project root
- Framework-mandated structures (e.g., Next.js `app/`, Django `manage.py`) take precedence
- Existing projects keep their current structure; apply this convention for new files only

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

详见 `~/.claude/skills/new-project/SKILL.md` 和 `~/.claude/rules/project-versioning.md`。

> ❌ 禁止手工 `mkdir + git init + cat > CLAUDE.md` 绕过 skill — 会漏 VERSIONING.md 和 registry 注册。
> 任意失败 → 脚本自动回滚（rm -rf + jq 还原 registry）。
