import ast
import json
import re
import subprocess
from pathlib import Path
import sys

kind = sys.argv[1] if len(sys.argv) > 1 else 'backup'
root = Path('.')

if kind in {'skill', 'idea'}:
    import yaml
    source = (root / 'SKILL.md').read_text(encoding='utf-8')
    assert source.splitlines()[0] == '---', 'SKILL frontmatter missing'
    metadata = yaml.safe_load(source.split('---', 2)[1])
    assert isinstance(metadata, dict) and metadata.get('name') and metadata.get('description'), 'SKILL identity missing'

if kind == 'docs':
    paths = [
        Path(p)
        for p in subprocess.check_output(['git', '-c', 'core.quotePath=false', 'ls-files', '*.md'], text=True).splitlines()
    ]
    assert paths, 'No Markdown source exists'
    for path in paths:
        assert not path.is_symlink(), f'Document symlinks are not followed: {path}'
        assert path.read_text(encoding='utf-8').strip(), f'Empty document: {path}'
    print(f'Validated {len(paths)} UTF-8 Markdown sources; this is not model execution.')

if kind == 'idea':
    for path in (root / 'scripts').glob('*.mjs'):
        assert not path.is_symlink()
        subprocess.run(['node', '--check', str(path)], check=True)
    for path in (root / 'scripts').glob('*.py'):
        assert not path.is_symlink()
        ast.parse(path.read_text(encoding='utf-8'), filename=str(path))
    for path in (root / 'config').glob('*.json'):
        assert not path.is_symlink()
        json.loads(path.read_text(encoding='utf-8'))
    print('Skill metadata and source syntax passed; no session or publishing workflow was executed.')

if kind == 'skill':
    assert (root / 'README.md').read_text(encoding='utf-8').strip()
    print('Skill package metadata passed; live agent protocol remains outside CI.')

if kind == 'syntax':
    tracked = subprocess.check_output(['git', 'ls-files', '-z'], encoding='utf-8').split('\0')
    scripts = [
        Path(rel) for rel in tracked
        if '/tests/fixtures/' not in f'/{rel}' and Path(rel).suffix in {'.js', '.mjs', '.cjs', '.sh', '.py'}
    ]
    if not scripts:
        sys.exit('No tracked scripts found')
    shell, python = [], []
    for path in scripts:
        if path.is_symlink() or not path.is_file():
            sys.exit(f'Expected a regular tracked file: {path}')
        arg = f'./{path}'
        if path.suffix == '.py':
            python.append(arg)
        elif path.suffix == '.sh':
            with path.open('rb') as source:
                shebang = source.readline()
            if re.match(rb'^#!\s*(?:\S*/)?(?:env\s+(?:-S\s+)?)?zsh(?:\s|$)', shebang):
                subprocess.run(['zsh', '-n', arg], check=True)
            else:
                subprocess.run(['bash', '-n', arg], check=True)
                shell.append(arg)
        else:
            subprocess.run(['node', '--check', arg], check=True)
    if shell:
        subprocess.run(['shellcheck', '-S', 'warning', *shell], check=True)
    if python:
        subprocess.run(['ruff', 'check', '--select', 'E9,F', *python], check=True)


# Only the JSON Schema keywords used by the two canonical formats are supported.
# Keep backup usable with the system Python, including on machines without pip.
def validate_schema(value, schema, path):
    types = {'object': dict, 'array': list, 'string': str, 'boolean': bool}
    supported = {'$schema', 'type', 'const', 'enum', 'pattern', 'minLength', 'anyOf',
                 'minItems', 'maxItems', 'items', 'properties', 'required', 'additionalProperties'}
    unknown = schema.keys() - supported
    if unknown:
        raise RuntimeError(f'{path}: unsupported schema keywords: {sorted(unknown)}')
    if 'type' in schema and type(value) is not types[schema['type']]:
        raise ValueError(f"{path}: expected {schema['type']}")
    if 'const' in schema and (type(value) is not type(schema['const']) or value != schema['const']):
        raise ValueError(f"{path}: expected {schema['const']!r}")
    if 'enum' in schema and value not in schema['enum']:
        raise ValueError(f"{path}: expected one of {schema['enum']}")
    if 'anyOf' in schema:
        errors = []
        for alternative in schema['anyOf']:
            try:
                validate_schema(value, alternative, path)
                break
            except ValueError as exc:
                errors.append(str(exc))
        else:
            raise ValueError(' or '.join(errors))
    if isinstance(value, str):
        if len(value) < schema.get('minLength', 0) or not re.search(schema.get('pattern', ''), value):
            raise ValueError(f'{path}: invalid string format')
    elif isinstance(value, list):
        if not schema.get('minItems', 0) <= len(value) <= schema.get('maxItems', len(value)):
            raise ValueError(f'{path}: invalid array length')
        if 'items' in schema:
            for index, item in enumerate(value):
                validate_schema(item, schema['items'], f'{path}[{index}]')
    elif isinstance(value, dict):
        for key in schema.get('required', []):
            if key not in value:
                raise ValueError(f'{path}: missing required field {key}')
        for key, item in value.items():
            rule = schema.get('properties', {}).get(key, schema.get('additionalProperties', True))
            if rule is False:
                raise ValueError(f'{path}: unexpected field {key}')
            if rule is not True:
                validate_schema(item, rule, f'{path}.{key}')


def check_schemas():
    cards = sorted((root / 'skills/approve-exec/repo-cards').glob('*.json'))
    if not cards:
        raise ValueError('No repository cards found')
    for name, paths in [('model-groups.routes', [root / 'sync/model-groups.routes.json']),
                        ('repo-card', cards)]:
        schema = json.loads((root / f'schemas/{name}.schema.json').read_text(encoding='utf-8'))
        for path in paths:
            validate_schema(json.loads(path.read_text(encoding='utf-8')), schema, str(path))
    print(f'Validated route definitions and {len(cards)} repository cards.')


if kind in {'schemas', 'backup'}:
    check_schemas()


if kind == 'backup':
    tracked = subprocess.check_output(['git', '-c', 'core.quotePath=false', 'ls-files'], text=True).splitlines()
    assert tracked, 'Repository has no tracked files'
    for rel in tracked:
        p = root / rel
        assert not p.is_symlink(), f'Tracked symlinks are forbidden in canonical repo: {rel}'

    for json_rel in [
        'claude/settings.shared.json',
        'codex/config.shared.json',
        'pi/settings.shared.json',
        'gemini/config.shared.json',
        'gemini/skills.template.json',
    ]:
        p = root / json_rel
        assert p.is_file(), f'Missing required config template: {json_rel}'
        json.loads(p.read_text(encoding='utf-8'))

    # Discovery cannot detect deletion of a required entry point.
    for required in (
        'claude/scripts/hooks/orca-worker-model-gate.js',
        'sync/apply-harness-live.mjs',
        'sync/sync-fleet.mjs',
    ):
        if required not in tracked or not (root / required).is_file():
            sys.exit(f'Missing required script: {required}')

    # Skill tests under skills/ and codex-skills/ are executed by .github/ci/run-skill-tests.py
    # (which also runs Python unit tests and enforces .github/ci/test-quarantine.txt).
    # tools/lethe/ tests are vitest suites run by the lethe-checks job (npm test in tools/lethe).
    # tools/praise-merge/ tests run in the praise-merge-checks job (npm test in tools/praise-merge),
    # the same way the old PraiseZhu/praise-merge CI ran them (PraiseZhu/ai-workspace#260).
    test_files = sorted(
        {
            rel
            for rel in subprocess.check_output(
                [
                    'git',
                    '-c',
                    'core.quotePath=false',
                    'ls-files',
                    '-z',
                    '--cached',
                    '--others',
                    '--exclude-standard',
                    '--',
                    '*.test.mjs',
                    '*.test.js',
                ],
                text=True,
                encoding='utf-8',
            ).split('\0')
            if rel and not rel.startswith(('skills/', 'codex-skills/', 'tools/lethe/', 'tools/praise-merge/'))
        }
    )
    assert test_files, 'No test files found'
    print(f'collected {len(test_files)} test files', flush=True)
    # Every test runs in a throwaway HOME with outbound network blocked; exit 3 = the real HOME changed.
    subprocess.run(['node', 'scripts/test/run.mjs', *test_files], check=True)
    print('All canonical templates, scripts, and unit tests passed.')
