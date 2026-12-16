import ast
import json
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

    for script_rel in [
        'sync/apply-harness-live.mjs',
        'sync/apply-harness-live.test.mjs',
        'sync/sync-fleet.mjs',
        'sync/sync-fleet.test.mjs',
        'claude/scripts/handoff.mjs',
        'claude/scripts/hooks/suggest-compact.js',
        'claude/scripts/tests/handoff.test.mjs',
        'claude/scripts/lib/execution-result-mutation.js',
        'claude/scripts/tests/execution-result-mutation.test.js',
        'claude/scripts/tests/orphan-chrome-check.test.mjs',
        'claude/scripts/hooks/orca-worker-model-gate.js',
        'claude/scripts/tests/orca-worker-model-gate.test.mjs',
        'claude/scripts/tests/handtest-cindy-cloud.test.mjs',
    ]:
        p = root / script_rel
        assert p.is_file(), f'Missing required script: {script_rel}'
        subprocess.run(['node', '--check', script_rel], check=True)

    for gate in sorted((root / 'scripts/gates').iterdir()):
        if gate.suffix == '.sh':
            subprocess.run(['bash', '-n', gate], check=True)
        elif gate.suffix == '.mjs':
            subprocess.run(['node', '--check', gate], check=True)
        elif gate.suffix == '.py':
            compile(gate.read_bytes(), str(gate), 'exec')
    subprocess.run(['bash', '-n', 'claude/scripts/fleet/orphan-chrome-check.sh'], check=True)
    subprocess.run(['bash', '-n', 'claude/scripts/fleet/handtest-cindy-cloud.sh'], check=True)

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
