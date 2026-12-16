#!/usr/bin/env python3
"""Run every tracked skill test file, so no test suite can rot unnoticed.

Discovery (tracked files under skills/ only):
  *.test.mjs / *.test.js / *.test.cjs  -> node --test <file>
  test_*.py / *_test.py                -> python3 -B -m unittest discover (that file only)

Known failures live in .github/ci/test-quarantine.txt, one per line:
  <repo-relative path>  # <reason>
A quarantined file that fails is reported but does not fail the run.
A quarantined file that PASSES fails the run: remove it from the list,
so the quarantine can only shrink. A quarantine entry whose file no
longer exists also fails the run.
Two reason prefixes scope an entry to one environment (CI = GITHUB_ACTIONS=true):
  "ci-fail: ..."    tolerated only in CI (for example a package or local link
                    the runner lacks); outside CI the test must pass.
  "local-fail: ..." tolerated only outside CI (machine-specific failure);
                    in CI the test must pass.
Where a scoped entry is tolerated it may pass or fail; it must still exist.
With --base=<commit> (CI passes the PR base or the previous push), an entry
that the base list does not have fails the run: fix the test instead of
growing the list. Without --base, or when the base has no list, this check
is skipped.

Usage: python3 .github/ci/run-skill-tests.py [--list] [--base=<commit>] [path-prefix ...]
Exit 0 = all non-quarantined tests pass and quarantine is accurate.
Exit 3 = isolation setup failed (cannot snapshot or re-read the real HOME).
HOME entry changes during a run are printed but do not change the exit code.
"""
import os
import pathlib
import re
import site
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
QUARANTINE = os.path.join(ROOT, '.github', 'ci', 'test-quarantine.txt')
NODE_TEST = re.compile(r'\.test\.(mjs|js|cjs)$')
PY_TEST = re.compile(r'(^|/)(test_[^/]*|[^/]*_test)\.py$')
TIMEOUT = 300
FAKE_HOME_PREFIX = 'skill-test-'
EXIT_REAL_HOME_CHANGED = 3
NO_NETWORK = os.path.join(ROOT, '.github', 'ci', 'no-network.mjs')
FAKE_HOME_MARKER = '.skill-test-owner'
# Recurse while depth < 2, so the snapshot records 3 layers. Nested leaks still
# show up in the report; concurrent writes must not fail the run.
HOME_SNAPSHOT_DEPTH = 2
HOME_SNAPSHOT_SKIP = {'.cache', '.claude', '.codex', '.npm', '.local', 'Library', 'node_modules'}


def select_tests(paths):
    """Return (kind, path) pairs for test files among repo-relative paths."""
    out = []
    for p in sorted(paths):
        if not p.startswith('skills/') or '/node_modules/' in p:
            continue
        if NODE_TEST.search(p):
            out.append(('node', p))
        elif PY_TEST.search(p):
            out.append(('python', p))
    return out


def parse_quarantine(text):
    """Return {path: reason}; every entry must carry a reason."""
    entries = {}
    for no, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        path, _, reason = line.partition('#')
        path, reason = path.strip(), reason.strip()
        if not reason:
            raise ValueError(f'test-quarantine.txt:{no}: entry {path!r} has no reason')
        entries[path] = reason
    return entries


def command_for(kind, path):
    if kind == 'node':
        return ['node', '--test', path]
    folder, name = os.path.split(path)
    return [sys.executable, '-B', '-m', 'unittest', 'discover', '-s', folder, '-t', folder, '-p', name]


def user_site_packages():
    """Return the user site-packages path while the real HOME is active."""
    return os.fspath(site.getusersitepackages())


def build_child_env(base_env, fake_home, real_user_site=None):
    """Return the test environment with a disposable home and Node network guard."""
    if real_user_site is None:
        real_user_site = user_site_packages()
    env = dict(base_env)
    env.pop('RUN_SKILL_TESTS_REAL_HOME', None)
    env['HOME'] = fake_home
    env['USERPROFILE'] = fake_home
    env['XDG_CONFIG_HOME'] = os.path.join(fake_home, '.config')
    env['XDG_CACHE_HOME'] = os.path.join(fake_home, '.cache')
    env['XDG_DATA_HOME'] = os.path.join(fake_home, '.local', 'share')
    env['RUN_SKILL_TESTS_FAKE_HOME'] = fake_home
    pythonpath = [entry for entry in (base_env.get('PYTHONPATH'), real_user_site) if entry]
    env['PYTHONPATH'] = os.pathsep.join(pythonpath)
    import_url = pathlib.Path(NO_NETWORK).resolve().as_uri()
    env['NODE_OPTIONS'] = ' '.join(filter(None, [base_env.get('NODE_OPTIONS'), f'--import={import_url}']))
    return env


def create_fake_home():
    """Create one isolated home under the system temporary directory."""
    fake_home = tempfile.mkdtemp(prefix=FAKE_HOME_PREFIX)
    try:
        pathlib.Path(fake_home, FAKE_HOME_MARKER).write_text('run-skill-tests\n', encoding='utf-8')
        for relative in ('.config', '.cache', os.path.join('.local', 'share')):
            os.makedirs(os.path.join(fake_home, relative), exist_ok=True)
    except OSError:
        remove_fake_home(fake_home)
        raise
    return fake_home


def remove_fake_home(fake_home):
    """Remove only a directory created by create_fake_home in tempfile.gettempdir()."""
    fake = os.path.realpath(fake_home)
    tmp_root = os.path.realpath(tempfile.gettempdir())
    if (not os.path.isabs(fake_home)
            or not os.path.basename(fake).startswith(FAKE_HOME_PREFIX)
            or os.path.dirname(fake) != tmp_root
            or not os.path.isfile(os.path.join(fake, FAKE_HOME_MARKER))):
        raise ValueError(f'refusing to remove unexpected fake home: {fake_home}')
    shutil.rmtree(fake)


def home_paths(home):
    """Return bounded relative HOME entries without reading file contents or following links."""
    paths = set()
    pending = [('', home, 0)]
    while pending:
        relative, current, depth = pending.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            if relative == '':
                raise
            continue
        for entry in entries:
            child = os.path.join(relative, entry.name) if relative else entry.name
            paths.add(child)
            if (entry.is_dir(follow_symlinks=False) and depth < HOME_SNAPSHOT_DEPTH
                    and entry.name not in HOME_SNAPSHOT_SKIP):
                pending.append((child, entry.path, depth + 1))
    return paths


def scope(reason):
    """Return 'ci', 'local' or None (unscoped) for a quarantine reason."""
    if reason.startswith('ci-fail:'):
        return 'ci'
    if reason.startswith('local-fail:'):
        return 'local'
    return None


def active_entries(quarantine, in_ci):
    """Entries that apply here: unscoped ones plus those scoped to this environment."""
    here = 'ci' if in_ci else 'local'
    return {p: r for p, r in quarantine.items() if scope(r) in (None, here)}


def judge(results, quarantine, existing, in_ci=False):
    """results: {path: passed}. Return list of error strings."""
    errors = []
    active = active_entries(quarantine, in_ci)
    for path, passed in sorted(results.items()):
        if path in active:
            if passed and scope(active[path]) is None:
                errors.append(f'{path}: passes now; remove it from test-quarantine.txt')
        elif not passed:
            errors.append(f'{path}: failed')
    for path in sorted(quarantine):
        if path not in existing:
            errors.append(f'{path}: listed in test-quarantine.txt but is not a tracked test file')
    return errors


def added_entries(quarantine, base_text):
    """Return errors for entries missing from the base list (None = no base list)."""
    if base_text is None:
        return []
    base = parse_quarantine(base_text)
    return [f'{path}: new entry in test-quarantine.txt; fix the test instead (the list may only shrink)'
            for path in sorted(quarantine) if path not in base]


def read_base_list(ref):
    """Return the base quarantine text, or None when there is no usable base or no list there."""
    if not ref or set(ref) == {'0'}:
        return None
    rel = os.path.relpath(QUARANTINE, ROOT)
    if subprocess.run(['git', 'cat-file', '-e', f'{ref}^{{commit}}'], cwd=ROOT,
                      capture_output=True).returncode != 0:
        raise SystemExit(f'run-skill-tests: --base={ref} is not a commit in this checkout')
    proc = subprocess.run(['git', 'show', f'{ref}:{rel}'], cwd=ROOT, capture_output=True, text=True)
    return proc.stdout if proc.returncode == 0 else None


def main(argv):
    listing = '--list' in argv
    base_ref = next((a.split('=', 1)[1] for a in argv if a.startswith('--base=')), '')
    prefixes = [a for a in argv if not a.startswith('--')]
    tracked = subprocess.run(['git', 'ls-files', '-z', '--', 'skills'], cwd=ROOT,
                             capture_output=True, check=True).stdout.decode().split('\0')
    tests = select_tests(p for p in tracked if p)
    existing = {p for _, p in tests}
    if prefixes:
        tests = [(k, p) for k, p in tests if any(p.startswith(x) for x in prefixes)]
    if listing:
        for kind, path in tests:
            print(kind, path)
        return 0
    with open(QUARANTINE, encoding='utf-8') as fh:
        quarantine = parse_quarantine(fh.read())
    growth = added_entries(quarantine, read_base_list(base_ref))
    in_ci = os.environ.get('GITHUB_ACTIONS') == 'true'
    active = active_entries(quarantine, in_ci)
    results = {}
    runner_errors = []
    real_home = os.environ.get('RUN_SKILL_TESTS_REAL_HOME', os.path.expanduser('~'))
    real_user_site = user_site_packages()
    try:
        before_home = home_paths(real_home)
    except OSError as error:
        print(f'run-skill-tests: cannot snapshot real HOME {real_home}: {error}', file=sys.stderr)
        return EXIT_REAL_HOME_CHANGED
    for kind, path in tests:
        start = time.time()
        fake_home = None
        passed = False
        tail = ''
        runner_error = None
        try:
            fake_home = create_fake_home()
            print(f'isolated HOME={fake_home}', flush=True)
            if os.path.realpath(fake_home) == os.path.realpath(real_home):
                runner_error = f'fake HOME equals real HOME: {fake_home}'
            else:
                proc = subprocess.run(command_for(kind, path), cwd=ROOT, capture_output=True,
                                      text=True, timeout=TIMEOUT,
                                      env=build_child_env(os.environ, fake_home, real_user_site))
                passed = proc.returncode == 0
                tail = (proc.stdout + proc.stderr)[-2000:]
        except subprocess.TimeoutExpired:
            passed, tail = False, f'timed out after {TIMEOUT}s'
        except OSError as error:
            runner_error = f'could not run isolated test: {error}'
        finally:
            if fake_home is not None:
                try:
                    remove_fake_home(fake_home)
                except OSError as error:
                    runner_error = f'could not remove isolated HOME {fake_home}: {error}'
                except ValueError as error:
                    runner_error = str(error)
        if runner_error:
            runner_errors.append(f'{path}: {runner_error}')
            tail = runner_error
            passed = False
        results[path] = passed
        mark = 'ok  ' if passed else ('QUAR' if path in active else 'FAIL')
        if path in active and scope(active[path]):
            mark = 'ENV ' + ('ok  ' if passed else 'fail')
        print(f'{mark} {time.time() - start:6.1f}s {path}', flush=True)
        if not passed and path not in active:
            print(tail, flush=True)
    if prefixes:
        quarantine = {p: r for p, r in quarantine.items() if any(p.startswith(x) for x in prefixes)}
    errors = growth + judge(results, quarantine, existing, in_ci) + runner_errors
    for e in errors:
        print(e)
    try:
        after_home = home_paths(real_home)
    except OSError as error:
        print(f'run-skill-tests: cannot read real HOME after tests {real_home}: {error}', file=sys.stderr)
        return EXIT_REAL_HOME_CHANGED
    added = sorted(after_home - before_home)
    removed = sorted(before_home - after_home)
    if added or removed:
        print(
            f'run-skill-tests: entries under the real HOME ({real_home}) changed during the run; '
            'this may be the tests, or another concurrent program',
            file=sys.stderr,
        )
        for name in added:
            print(f'  added: {name}', file=sys.stderr)
        for name in removed:
            print(f'  removed: {name}', file=sys.stderr)
    print(f'run-skill-tests: {len(results)} files, {len(errors)} problem(s)', file=sys.stderr)
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
