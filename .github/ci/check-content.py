import ast
import json
import subprocess
from pathlib import Path
import sys

kind = sys.argv[1]
root = Path('.')
if kind in {'skill', 'idea'}:
    import yaml
    source = (root / 'SKILL.md').read_text()
    assert source.splitlines()[0] == '---', 'SKILL frontmatter missing'
    metadata = yaml.safe_load(source.split('---', 2)[1])
    assert isinstance(metadata, dict) and metadata.get('name') and metadata.get('description'), 'SKILL identity missing'
if kind == 'docs':
    paths = [Path(p) for p in subprocess.check_output(['git', 'ls-files', '*.md'], text=True).splitlines()]
    assert paths, 'No Markdown source exists'
    for path in paths:
        assert not path.is_symlink(), 'Document symlinks are not followed'
        assert path.read_text().strip(), f'Empty document: {path}'
    print(f'Validated {len(paths)} UTF-8 Markdown sources; this is not model execution.')
if kind == 'idea':
    for path in (root / 'scripts').glob('*.mjs'):
        assert not path.is_symlink()
        subprocess.run(['node', '--check', str(path)], check=True)
    for path in (root / 'scripts').glob('*.py'):
        assert not path.is_symlink()
        ast.parse(path.read_text(), filename=str(path))
    for path in (root / 'config').glob('*.json'):
        assert not path.is_symlink()
        json.loads(path.read_text())
    print('Skill metadata and source syntax passed; no session or publishing workflow was executed.')
if kind == 'skill':
    assert (root / 'README.md').read_text().strip()
    print('Skill package metadata passed; live agent protocol remains outside CI.')
if kind == 'backup':
    for name in ['scripts/lib/execution-result-mutation.js', 'scripts/tests/execution-result-mutation.test.js']:
        path = root / name
        assert path.is_file() and not path.is_symlink(), 'Only regular allowlisted sources are checked'
        subprocess.run(['node', '--check', name], check=True)
    subprocess.run(['node', '--test', 'scripts/tests/execution-result-mutation.test.js'], check=True)
    print('Only the pure mutation module was checked; runtime backups, symlinks, logs and databases were not opened.')
