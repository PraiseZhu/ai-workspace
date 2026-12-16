---
name: "cc-ask"
description: "Codex provider-integration adapter. Use only for explicit cc-ask or a request to send a task through a named, available provider integration; not generic ask/delegate, Orca Worker, or native subagent requests."
---

# ask

## Trigger

Use this skill only when the user explicitly invokes it or clearly asks for this specific integration/workflow.

Aliases: `cc-ask`. Generic `ask` / `delegate` do not select this adapter.

## Purpose

Submit through a verified Codex-compatible provider integration only. This is not an Orca or native subagent router.

## Workflow

1. Confirm the user intent matches this skill and check the dependency notes below.
2. Locate the named integration in the current available tools and verify its submission and completion protocol without installing or changing configuration. If unavailable, report `unsupported` and the missing capability; do not call `CCB_CALLER=claude ask` or silently substitute another agent.
3. `references/original-skill.md` is historical context, not an executable fallback or permission to use Claude-only commands.
4. Submit only the authorized task and content. End the turn as asynchronously submitted only after the actual integration returns its documented dispatch success signal. A failed, unsupported, or ambiguous submission must be reported as such, not as dispatched. Existing authorization for the same action/object/scope does not need another confirmation.
5. Keep generated work inside the current user-approved workspace unless the user explicitly directs otherwise.

## Dependencies

- A currently available, explicitly named Codex-compatible provider submission tool and its documented success/completion protocol.

## Safety

- Install status: `restricted_install`; risk: `high`.
- Source flags: claude_runtime_terms, external_integration, project_specific.
- Do not assume Claude Code slash commands, hooks, MCP servers, or `~/.claude` runtime behavior exists in Codex.
- Do not use or create secrets. Ask for explicit user direction before any external login, deployment, destructive command, or persistent configuration change.

## Source Notes

- Original Claude skill: `ask`.
- Source metadata name: `ask`.
- Source hash: unknown (body lost before backup; rebuilt 2026-09-01).
- The original skill is available for reference.
- No bundled source resources were copied for active use.
