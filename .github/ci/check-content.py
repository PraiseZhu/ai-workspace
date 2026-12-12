import json
import subprocess
from pathlib import Path
import sys

kind = sys.argv[1] if len(sys.argv) > 1 else 'backup'
root = Path('.')

if kind == 'backup':
    tracked = subprocess.check_output(['git', 'ls-files'], text=True).splitlines()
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

    test_files = sorted(
        {
            rel
            for rel in subprocess.check_output(
                [
                    'git',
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
            if rel
        }
    )
    assert test_files, 'No test files found'
    print(f'collected {len(test_files)} test files', flush=True)
    # Every test runs in a throwaway HOME with outbound network blocked; exit 3 = the real HOME changed.
    subprocess.run(['node', 'scripts/test/run.mjs', *test_files], check=True)
    print('All canonical templates, scripts, and unit tests passed.')
