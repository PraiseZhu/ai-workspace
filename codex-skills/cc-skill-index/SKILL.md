---
name: "cc-skill-index"
description: "Find migrated Claude skills in Codex by Chinese or English name, alias, tag, dependency, risk level, or installation status."
---

# Codex Skill Index

## Trigger

Use this skill when the user asks which migrated skill to use, asks whether a Claude skill exists in Codex, or searches by Chinese name, service name, domain, tag, dependency, or risk level.

## Workflow

1. Search the indexes under `$HOME/AI-Agent/Codex/ai-infra/skill-index`.
2. Prefer `aliases.json` for exact names and `index.json` for filtering by status, dependency, risk, or tag.
3. Treat the index as a locator, not proof of current activation. Resolve matches against this session’s Skills list and active roots; report the actual path, install status, and whether it is active or reference-only.
4. If a skill is reference-only, do not pretend it is available as a live Codex skill.

## Safety

This skill is read-only. It does not install, remove, enable, or run other skills.
