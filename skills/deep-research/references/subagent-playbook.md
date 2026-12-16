# Sub-agent and Role-pass Playbook

Use sub-agents or role-based passes when the research task spans multiple domains, options, or risk areas.

If sub-agents are unavailable, not authorized, or not worth the coordination cost, run the same roles sequentially in one thread.

## Roles

- Researcher: gather facts and sources.
- Source Verifier: judge source reliability and freshness.
- Technical Investigator: inspect docs, APIs, code, dependencies, logs, tests.
- Product Analyst: assess user workflow and product impact.
- Business Analyst: assess pricing, support, vendor lock-in, operational cost.
- Legal/Compliance Reviewer: assess licensing, privacy, consent, retention, regulatory risk.
- Critic: challenge assumptions and identify failure modes.
- Implementation Planner: convert the answer into phases, tasks, tests, and acceptance criteria.
- Synthesizer: merge results into a final recommendation.

## Invocation Template

```markdown
Role: [role]
Background: [user goal and context]
Task: [specific subtask]
Scope: [include/exclude]
Criteria: [how to judge]
Sources/tools: [allowed or preferred]
Output:
- conclusion
- evidence
- uncertainty
- risks
- recommended action
```

## Integration Rules

- Do not paste sub-agent outputs directly.
- Merge common findings.
- Highlight conflicts that affect the decision.
- Resolve conflicts by source quality, recency, and fit to the user's context.
- Preserve important uncertainty.
- Use the same integration rules whether the work came from true sub-agents or sequential role passes.
