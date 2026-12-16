#!/usr/bin/env python3
"""Mechanical checks for skill packages (replaces prose rules in README/CLAUDE.md).

Checks every tracked skills/*/SKILL.md and codex-skills/*/SKILL.md:
  1. YAML frontmatter exists with non-empty `name` and `description`.
  2. `description` is at most MAX_DESC characters (it is loaded into every session).
  3. `name` is unique within its tree.
  4. Every relative Markdown link target in tracked Markdown outside archive/
     exists (fenced code and inline code spans are ignored, so examples are fine).
  5. No machine-specific absolute home paths (/Users/<name>/, /home/<name>/)
     in tracked Markdown outside archive/.

Bare path mentions such as `scripts/foo.py` are deliberately NOT checked: on
2026-12-03 all 10 such hits were false positives (other repos, examples,
runtime-generated files).

Usage: python3 .github/ci/check-skills.py [repo-root]
Exit 0 = clean, 1 = violations (printed one per line as `path: reason`).
"""
import os
import re
import subprocess
import sys
from urllib.parse import unquote

try:
    import yaml
except ImportError:
    sys.exit('check-skills: needs PyYAML (python3 -m pip install pyyaml)')

MAX_DESC = 1024
# [text](target), [text](target "title"), [text](<target with spaces>)
LINK = re.compile(r'\]\(\s*(?:<([^>\n]*)>|([^)\s]+))(?:\s+(?:"[^"]*"|\'[^\']*\'|\([^)]*\)))?\s*\)')
FENCE_OPEN = re.compile(r'^\s*(`{3,}|~{3,})')
INLINE_CODE = re.compile(r'`[^`\n]*`')
# Not part of a URL or word on the left; placeholder user names used in examples are allowed.
HOME_PATH = re.compile(r'(?<![\w.~-])/(?:Users|home)/(?!(?:<|\$|\{|(?:USER|user|you|me|name|runner|box)\b))[A-Za-z0-9_.-]+')


class FrontmatterError(ValueError):
    pass


def tracked(root, *patterns):
    out = subprocess.run(['git', '-C', root, 'ls-files', '-z', '--', *patterns], capture_output=True, check=True).stdout
    return [p for p in out.decode().split('\0') if p]


def parse_frontmatter(text):
    """Return the frontmatter mapping, None when there is none; raise FrontmatterError if invalid."""
    m = re.match(r'^---\r?\n(.*?)\r?\n---\r?\n', text, re.S)
    if not m:
        return None
    try:
        data = yaml.safe_load(m.group(1))
    except yaml.YAMLError as exc:
        raise FrontmatterError(str(exc).splitlines()[0]) from exc
    if not isinstance(data, dict):
        raise FrontmatterError(f'expected a mapping, got {type(data).__name__}')
    return data


def strip_fences(text):
    """Blank out fenced code blocks (any indentation, ``` or ~~~, closing fence at least as long)."""
    out, fence = [], None
    for line in text.split('\n'):
        if fence is None:
            m = FENCE_OPEN.match(line)
            if m:
                fence = m.group(1)
                out.append('')
            else:
                out.append(line)
            continue
        if re.fullmatch(r'\s*' + re.escape(fence[0]) + '{%d,}\\s*' % len(fence), line):
            fence = None
        out.append('')
    return '\n'.join(out)


def link_targets(prose):
    """Return local link targets: fragment and query removed, %-escapes decoded."""
    targets = set()
    for angled, bare in LINK.findall(prose):
        target = re.split(r'[#?]', angled or bare, maxsplit=1)[0]
        if target:
            targets.add(unquote(target))
    return sorted(targets)


def check(root, md_prefixes=None):
    errors = []
    for tree in ('skills', 'codex-skills'):
        names = {}
        for path in tracked(root, f'{tree}/*/SKILL.md'):
            if path.count('/') != 2:
                continue
            skill_dir = os.path.dirname(path)
            with open(os.path.join(root, path), encoding='utf-8') as fh:
                text = fh.read()
            try:
                fm = parse_frontmatter(text)
            except FrontmatterError as exc:
                errors.append(f'{path}: frontmatter is not valid YAML: {exc}')
                continue
            if fm is None:
                errors.append(f'{path}: missing YAML frontmatter')
                continue
            name, desc = fm.get('name'), fm.get('description')
            name = name.strip() if isinstance(name, str) else ''
            desc = desc if isinstance(desc, str) else ''
            if not name:
                errors.append(f'{path}: frontmatter `name` is empty or missing')
            if not desc.strip():
                errors.append(f'{path}: frontmatter `description` is empty or missing')
            elif len(desc) > MAX_DESC:
                errors.append(f'{path}: description is {len(desc)} chars, expected <= {MAX_DESC}')
            if name:
                if name in names:
                    errors.append(f'{path}: name {name!r} already used by {names[name]}')
                names[name] = path
    for path in tracked(root, '*.md'):
        if path.startswith('archive/'):
            continue
        if md_prefixes is not None and not any(path == p or path.startswith(p.rstrip('/') + '/') for p in md_prefixes):
            continue
        with open(os.path.join(root, path), encoding='utf-8', errors='replace') as fh:
            text = fh.read()
        for no, line in enumerate(text.splitlines(), 1):
            m = HOME_PATH.search(line)
            if m:
                errors.append(f'{path}:{no}: machine-specific path {m.group(0)!r}; use ~/ or a repo-relative path')
        prose = INLINE_CODE.sub('', strip_fences(text))
        for target in link_targets(prose):
            if re.match(r'^[a-zA-Z][\w+.-]*:', target) or target.startswith(('/', '~')):
                continue
            if not os.path.exists(os.path.normpath(os.path.join(root, os.path.dirname(path), target))):
                errors.append(f'{path}: links to {target!r}, which does not exist')
    return errors


if __name__ == '__main__':
    args = sys.argv[1:]
    md_prefixes = None
    if '--only' in args:
        idx = args.index('--only')
        md_prefixes = args[idx + 1:]
        args = args[:idx]
    root = args[0] if args else '.'
    errs = check(root, md_prefixes=md_prefixes)
    for e in errs:
        print(e)
    print(f'check-skills: {len(errs)} violation(s)', file=sys.stderr)
    sys.exit(1 if errs else 0)
