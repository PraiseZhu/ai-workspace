#!/usr/bin/env python3
"""Check GitHub Actions workflows for unsafe triggers or runners on a public repo.

Fails closed when any workflow file under .github/workflows/:
- cannot be read or parsed as a YAML mapping;
- uses the `pull_request_target` trigger;
- schedules any job on `self-hosted` runners (directly, in a list/dict, or via matrix).
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

try:
    import yaml
except ImportError as exc:  # pragma: no cover - fail closed if PyYAML is missing
    print(f'ERROR: PyYAML is required for workflow trigger checks: {exc}', file=sys.stderr)
    sys.exit(1)

FORBIDDEN_TRIGGER = 'pull_request_target'
FORBIDDEN_RUNNER_RE = re.compile(r'(?<![a-z0-9_-])self-hosted(?![a-z0-9_-])', re.IGNORECASE)
PURE_MATRIX_EXPR_RE = re.compile(
    r'^\s*\$\{\{\s*matrix(?:\.[A-Za-z_][A-Za-z0-9_-]*|\[\s*(?:\'[^\']*\'|"[^"]*"|[0-9]+)\s*\])+\s*\}\}\s*$',
    re.IGNORECASE,
)


def _extract_triggers(on_value) -> list[str]:
    if isinstance(on_value, str):
        return [on_value]
    if isinstance(on_value, list):
        out = []
        for item in on_value:
            if isinstance(item, str):
                out.append(item)
            elif isinstance(item, dict):
                out.extend(str(k) for k in item.keys())
        return out
    if isinstance(on_value, dict):
        return [str(k) for k in on_value.keys()]
    return []


def _walk_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from _walk_strings(item)
    elif isinstance(value, dict):
        for k, v in value.items():
            if isinstance(k, str):
                yield k
            yield from _walk_strings(v)


def _contains_self_hosted(value) -> bool:
    return any(FORBIDDEN_RUNNER_RE.search(s) for s in _walk_strings(value))


def _contains_expr(value) -> bool:
    return any('${{' in s for s in _walk_strings(value))


def check_workflow_file(path: Path, rel: str | None = None) -> list[str]:
    label = rel or str(path)
    errors: list[str] = []
    if path.is_symlink():
        return [f'{label}: symlinks are forbidden in .github/workflows/']
    try:
        raw = path.read_text(encoding='utf-8')
    except OSError as exc:
        return [f'{label}: failed to read workflow file: {exc}']
    try:
        doc = yaml.safe_load(raw)
    except yaml.YAMLError as exc:
        return [f'{label}: invalid YAML: {exc}']
    if not isinstance(doc, dict):
        return [f'{label}: workflow root must be a YAML mapping']

    # PyYAML 1.1 parses bare unquoted `on:` as boolean True; check both keys.
    has_on = 'on' in doc or True in doc
    if not has_on:
        errors.append(f'{label}: missing `on` trigger definition')
    else:
        triggers: list[str] = []
        if 'on' in doc:
            triggers.extend(_extract_triggers(doc['on']))
        if True in doc:
            triggers.extend(_extract_triggers(doc[True]))
        for trigger in triggers:
            if trigger.strip().lower() == FORBIDDEN_TRIGGER:
                errors.append(f'{label}: forbidden trigger `{FORBIDDEN_TRIGGER}` is not allowed in a public repo')

    jobs = doc.get('jobs')
    if not isinstance(jobs, dict) or not jobs:
        errors.append(f'{label}: missing or invalid `jobs` mapping')
        return errors

    for job_name, job in jobs.items():
        if not isinstance(job, dict):
            errors.append(f'{label}: job `{job_name}` must be a mapping')
            continue
        runs_on = job.get('runs-on')
        if runs_on is not None and _contains_self_hosted(runs_on):
            errors.append(f'{label}: job `{job_name}` uses forbidden `self-hosted` runner in `runs-on`')
            continue
        if runs_on is not None:
            expr_strings = [s for s in _walk_strings(runs_on) if '${{' in s]
            if expr_strings:
                if not all(PURE_MATRIX_EXPR_RE.match(s) for s in expr_strings):
                    errors.append(
                        f'{label}: job `{job_name}` 动态 runs-on 无法静态确认不是 self-hosted'
                    )
                    continue
                strategy = job.get('strategy')
                matrix = strategy.get('matrix') if isinstance(strategy, dict) else None
                if not isinstance(matrix, dict) or _contains_expr(matrix):
                    errors.append(
                        f'{label}: job `{job_name}` 动态 runs-on 无法静态确认不是 self-hosted（strategy.matrix 缺失或含动态表达式）'
                    )
                    continue
                if _contains_self_hosted(matrix):
                    errors.append(
                        f'{label}: job `{job_name}` references matrix in `runs-on` containing forbidden `self-hosted` runner'
                    )

    return errors


def check_workflows(root: str | Path = '.') -> list[str]:
    root_path = Path(root)
    wf_dir = root_path / '.github' / 'workflows'
    if not wf_dir.is_dir():
        return [f'{wf_dir}: workflows directory not found']
    files = sorted(p for p in wf_dir.iterdir() if p.suffix.lower() in {'.yml', '.yaml'})
    if not files:
        return [f'{wf_dir}: no workflow files found']
    errors: list[str] = []
    for path in files:
        try:
            rel = path.relative_to(root_path).as_posix()
        except ValueError:
            rel = str(path)
        errors.extend(check_workflow_file(path, rel=rel))
    return errors


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    root = args[0] if args else '.'
    errors = check_workflows(root)
    if errors:
        for err in errors:
            print(f'ERROR: {err}', file=sys.stderr)
        return 1
    wf_dir = Path(root) / '.github' / 'workflows'
    count = len([p for p in wf_dir.iterdir() if p.suffix.lower() in {'.yml', '.yaml'}])
    print(f'Checked {count} workflow file(s): no pull_request_target or self-hosted runners found.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
