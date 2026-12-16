# Optional Agent Instructions Snippet

## Deep research workflow

Adapt this snippet into the instruction mechanism your agent runtime uses, such as `AGENTS.md`, a system prompt, or an equivalent repo-level instructions file.

When asked to perform research, compare options, investigate a codebase, design an architecture, or make a technical recommendation:

1. Trigger this workflow when the user needs researched comparison, investigation, synthesis, or a recommendation rather than a direct one-shot answer.
2. Reframe the user's request as a decision or deliverable.
3. Default to `Standard`.
4. Treat semantically equivalent trigger phrasing across languages the same. Common Chinese examples include `研究`, `调研`, `比较`, `评估`, `选型`, and `尽调`.
5. Upgrade to `Deep` if the user explicitly asks for deep research, deep dive, thorough analysis, comprehensive comparison, diligence, high-confidence recommendation, `深度调研`, `深入分析`, `全面分析`, `详细评估`, or `尽调`.
6. Downgrade to `Light` if the user explicitly asks for a quick, brief, or high-level answer, or says `快速看下`, `简单说下`, `简要分析`, or `简短回答`, and that would still be safe.
7. Adjust the depth again based on complexity, stakes, reversibility, number of options, and cross-functional risk.
8. Extract constraints, assumptions, and evaluation criteria.
9. Decompose the task before searching or editing code.
10. Use primary sources for volatile facts: official docs, API references, source code, changelogs, standards, papers, filings.
11. Search for limitations, deprecations, pricing, known issues, and counterexamples.
12. Keep an evidence log for important claims when the task is non-trivial.
13. Use sub-agents when supported and worth the overhead; otherwise run sequential role-based passes.
14. Compare realistic options, including the fastest MVP and the long-term robust path when relevant.
15. Output a right-sized recommendation, implementation path, validation plan, risks, and next step.
16. For code changes, inspect existing patterns first and run relevant tests after edits.

Do not merely summarize search results. Synthesize evidence into a decision, and do not turn a short question into a long report.
