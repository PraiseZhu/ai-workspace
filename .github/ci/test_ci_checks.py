"""Tests for check-skills.py and run-skill-tests.py.

Run: python3 -B -m unittest discover -s .github/ci -p 'test_*.py'
"""
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), os.path.join(HERE, name + '.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


check_skills = load('check-skills')
run_tests = load('run-skill-tests')

GOOD_SKILL = '---\nname: alpha\ndescription: Does alpha things.\n---\n\n# Alpha\n'


class RepoCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        subprocess.run(['git', 'init', '-q', self.root], check=True)

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, path, text):
        full = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, 'w', encoding='utf-8') as fh:
            fh.write(text)
        subprocess.run(['git', '-C', self.root, 'add', path], check=True)

    def errors(self):
        return check_skills.check(self.root)


class FrontmatterTests(RepoCase):
    def test_clean_skill_passes(self):
        self.write('skills/alpha/SKILL.md', GOOD_SKILL)
        self.assertEqual(self.errors(), [])

    def test_missing_frontmatter(self):
        self.write('skills/alpha/SKILL.md', '# Alpha\n')
        self.assertEqual(self.errors(), ['skills/alpha/SKILL.md: missing YAML frontmatter'])

    def test_empty_description(self):
        self.write('codex-skills/alpha/SKILL.md', '---\nname: alpha\n---\n')
        self.assertEqual(self.errors(), ['codex-skills/alpha/SKILL.md: frontmatter `description` is empty or missing'])

    def test_block_scalar_description_is_read(self):
        text = '---\nname: alpha\ndescription: |\n  line one\n  line two\n---\n'
        self.assertEqual(check_skills.parse_frontmatter(text)['description'], 'line one\nline two')
        self.write('skills/alpha/SKILL.md', text)
        self.assertEqual(self.errors(), [])

    def test_max_desc_is_tightened_to_300(self):
        self.assertEqual(check_skills.MAX_DESC, 300)

    def test_folded_description_length_excludes_the_indicator(self):
        ok = 'x' * check_skills.MAX_DESC
        self.write('skills/a/SKILL.md', f'---\nname: a\ndescription: >-\n  {ok}\n---\n')
        self.write('skills/b/SKILL.md', f'---\nname: b\ndescription: >-\n  {ok}y\n---\n')
        self.assertEqual(
            self.errors(),
            [f'skills/b/SKILL.md: description is {check_skills.MAX_DESC + 1} chars, expected <= {check_skills.MAX_DESC}'],
        )

    def test_empty_keep_block_scalar_is_empty(self):
        self.write('skills/alpha/SKILL.md', '---\nname: alpha\ndescription: |+\n---\n')
        self.assertEqual(self.errors(), ['skills/alpha/SKILL.md: frontmatter `description` is empty or missing'])

    def test_invalid_yaml_is_reported(self):
        self.write('skills/alpha/SKILL.md', '---\nname: alpha\ndescription: [unclosed\n---\n')
        errs = self.errors()
        self.assertEqual(len(errs), 1, errs)
        self.assertTrue(errs[0].startswith('skills/alpha/SKILL.md: frontmatter is not valid YAML: '), errs[0])

    def test_description_too_long(self):
        desc = 'x' * (check_skills.MAX_DESC + 1)
        self.write('skills/alpha/SKILL.md', f'---\nname: alpha\ndescription: {desc}\n---\n')
        self.assertEqual(
            self.errors(),
            [f'skills/alpha/SKILL.md: description is {len(desc)} chars, expected <= {check_skills.MAX_DESC}'],
        )

    def test_check_content_drops_retired_suggest_compact_and_keeps_active_guardrails(self):
        with open(os.path.join(HERE, 'check-content.py'), encoding='utf-8') as fh:
            body = fh.read()
        self.assertNotIn('claude/scripts/hooks/suggest-compact.js', body)
        for required in (
            'claude/scripts/hooks/orca-worker-model-gate.js',
            'sync/apply-harness-live.mjs',
            'sync/sync-fleet.mjs',
        ):
            self.assertIn(required, body)

    def test_duplicate_name_within_tree(self):
        self.write('skills/a/SKILL.md', GOOD_SKILL)
        self.write('skills/b/SKILL.md', GOOD_SKILL)
        self.assertEqual(self.errors(), ["skills/b/SKILL.md: name 'alpha' already used by skills/a/SKILL.md"])

    def test_same_name_in_other_tree_is_allowed(self):
        self.write('skills/a/SKILL.md', GOOD_SKILL)
        self.write('codex-skills/a/SKILL.md', GOOD_SKILL)
        self.assertEqual(self.errors(), [])


class LinkAndPathTests(RepoCase):
    def test_dead_relative_link(self):
        self.write('skills/alpha/SKILL.md', GOOD_SKILL + 'Read [shared](../shared/SKILL.md).\n')
        self.assertEqual(self.errors(), ["skills/alpha/SKILL.md: links to '../shared/SKILL.md', which does not exist"])

    def test_live_link_and_anchor_pass(self):
        self.write('skills/alpha/SKILL.md', GOOD_SKILL + 'See [ref](references/x.md#part).\n')
        self.write('skills/alpha/references/x.md', '# x\n')
        self.assertEqual(self.errors(), [])

    def test_links_in_code_and_urls_are_ignored(self):
        body = 'Example `[a](missing.md)` and [web](https://example.com).\n```\n[b](missing2.md)\n```\n'
        self.write('skills/alpha/SKILL.md', GOOD_SKILL + body)
        self.assertEqual(self.errors(), [])

    def test_machine_specific_home_path(self):
        self.write('README.md', 'Run /Users/someone/bin/tool\n')
        self.assertEqual(self.errors(), ["README.md:1: machine-specific path '/Users/someone'; use ~/ or a repo-relative path"])

    def test_home_path_without_trailing_slash_is_caught(self):
        self.write('README.md', 'cd /home/someone\n')
        self.assertEqual(self.errors(), ["README.md:1: machine-specific path '/home/someone'; use ~/ or a repo-relative path"])

    def test_home_inside_a_url_path_is_not_a_machine_path(self):
        self.write('README.md', 'See https://example.com/home/x/ and https://example.com/Users/x/\n')
        self.assertEqual(self.errors(), [])

    def test_indented_fence_hides_example_links(self):
        body = '1. Example:\n\n   ```md\n   [b](missing.md)\n   ```\n\nAfter [c](gone.md).\n'
        self.write('skills/alpha/SKILL.md', GOOD_SKILL + body)
        self.assertEqual(self.errors(), ["skills/alpha/SKILL.md: links to 'gone.md', which does not exist"])

    def test_link_title_and_angle_brackets(self):
        body = '[t](missing.md "Title") and [s](<no such.md>)\n'
        self.write('skills/alpha/SKILL.md', GOOD_SKILL + body)
        self.assertEqual(self.errors(), ["skills/alpha/SKILL.md: links to 'missing.md', which does not exist",
                                         "skills/alpha/SKILL.md: links to 'no such.md', which does not exist"])

    def test_escaped_and_query_links_resolve(self):
        body = '[a](a%20b.md), [b](<a b.md> "t"), [c](x.md?plain=1#L2), [d](#local)\n'
        self.write('skills/alpha/SKILL.md', GOOD_SKILL + body)
        self.write('skills/alpha/a b.md', '# a\n')
        self.write('skills/alpha/x.md', '# x\n')
        self.assertEqual(self.errors(), [])

    def test_placeholder_home_paths_pass(self):
        self.write('README.md', '/Users/<you>/x and /home/$USER/x and /home/runner/x and $HOME/x\n')
        self.assertEqual(self.errors(), [])

    def test_archive_is_exempt(self):
        self.write('archive/old/SKILL.md', 'Run /Users/someone/x and [d](gone.md)\n')
        self.assertEqual(self.errors(), [])


class RunSkillTestsTests(unittest.TestCase):
    def test_select_tests(self):
        paths = ['skills/a/x.test.mjs', 'skills/a/test_y.py', 'skills/a/z_test.py', 'skills/a/helper.py',
                 'skills/a/node_modules/q.test.js', 'other/b.test.mjs', 'skills/a/notes.md']
        self.assertEqual(run_tests.select_tests(paths),
                         [('python', 'skills/a/test_y.py'), ('node', 'skills/a/x.test.mjs'),
                          ('python', 'skills/a/z_test.py')])

    def test_quarantine_requires_reason(self):
        with self.assertRaisesRegex(ValueError, 'has no reason'):
            run_tests.parse_quarantine('skills/a/x.test.mjs\n')
        self.assertEqual(run_tests.parse_quarantine('# c\nskills/a/x.test.mjs  # flaky import\n'),
                         {'skills/a/x.test.mjs': 'flaky import'})

    def test_judge(self):
        results = {'a': True, 'b': False, 'q1': False, 'q2': True}
        quarantine = {'q1': 'r', 'q2': 'r', 'gone': 'r'}
        self.assertEqual(run_tests.judge(results, quarantine, {'a', 'b', 'q1', 'q2'}), [
            'b: failed',
            'q2: passes now; remove it from test-quarantine.txt',
            'gone: listed in test-quarantine.txt but is not a tracked test file',
        ])

    def test_scoped_entries_are_tolerated_only_in_their_environment(self):
        quarantine = {'c': 'ci-fail: needs PIL', 'l': 'local-fail: lock files', 'gone': 'ci-fail: x'}
        existing = {'c', 'l'}
        missing = 'gone: listed in test-quarantine.txt but is not a tracked test file'
        # In CI: the ci-fail entry may pass or fail; the local-fail entry must pass.
        self.assertEqual(run_tests.judge({'c': False, 'l': True}, quarantine, existing, in_ci=True), [missing])
        self.assertEqual(run_tests.judge({'c': True, 'l': False}, quarantine, existing, in_ci=True),
                         ['l: failed', missing])
        # Outside CI it is the other way round.
        self.assertEqual(run_tests.judge({'c': True, 'l': False}, quarantine, existing, in_ci=False), [missing])
        self.assertEqual(run_tests.judge({'c': False, 'l': True}, quarantine, existing, in_ci=False),
                         ['c: failed', missing])

    def test_quarantine_may_only_shrink(self):
        base = 'skills/a/old.test.mjs  # broken\nskills/a/gone.test.mjs  # broken\n'
        self.assertEqual(run_tests.added_entries({'skills/a/old.test.mjs': 'broken'}, base), [])
        self.assertEqual(run_tests.added_entries(
            {'skills/a/old.test.mjs': 'broken', 'skills/a/new.test.mjs': 'ci-fail: hides a failure'}, base), [
            'skills/a/new.test.mjs: new entry in test-quarantine.txt; fix the test instead (the list may only shrink)',
        ])
        self.assertEqual(run_tests.added_entries({'skills/a/new.test.mjs': 'x'}, None), [])

    def test_child_environment_uses_fake_home_and_network_guard(self):
        fake_home = run_tests.create_fake_home()
        self.addCleanup(run_tests.remove_fake_home, fake_home)
        real_site = tempfile.mkdtemp(prefix='skill-test-user-site-')
        self.addCleanup(shutil.rmtree, real_site)
        with open(os.path.join(real_site, 'user_site_probe.py'), 'w', encoding='utf-8') as fh:
            fh.write("VALUE = 'imported from the real user site'\n")
        env = run_tests.build_child_env(os.environ, fake_home, real_site)
        self.assertEqual(env['HOME'], fake_home)
        self.assertEqual(env['USERPROFILE'], fake_home)
        self.assertEqual(env['XDG_CONFIG_HOME'], os.path.join(fake_home, '.config'))
        self.assertEqual(env['XDG_CACHE_HOME'], os.path.join(fake_home, '.cache'))
        self.assertEqual(env['XDG_DATA_HOME'], os.path.join(fake_home, '.local', 'share'))
        self.assertEqual(env['RUN_SKILL_TESTS_FAKE_HOME'], fake_home)
        self.assertNotIn('RUN_SKILL_TESTS_REAL_HOME', env)
        self.assertIn(real_site, env['PYTHONPATH'].split(os.pathsep))
        self.assertNotEqual(env.get('PYTHONUSERBASE'), real_site)
        self.assertIn('no-network.mjs', env['NODE_OPTIONS'])
        import_probe = "import user_site_probe; assert user_site_probe.VALUE == 'imported from the real user site'"
        proc = subprocess.run(
            [sys.executable, '-B', '-c', import_probe],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        probe = """
import dns from 'node:dns';
import dgram from 'node:dgram';
function expectBlocked(action) {
  try {
    action();
    process.exit(1);
  } catch (error) {
    if (error.code !== 'ERR_TEST_NETWORK_BLOCKED') process.exit(2);
  }
}
async function expectPromiseBlocked(action) {
  try {
    await action();
    process.exit(1);
  } catch (error) {
    if (error.code !== 'ERR_TEST_NETWORK_BLOCKED') process.exit(2);
  }
}
expectBlocked(() => dns.lookup('example.com', () => {}));
expectBlocked(() => dns.resolve4('example.com', () => {}));
expectBlocked(() => dns.lookupService('8.8.8.8', 53, () => {}));
expectBlocked(() => new dns.Resolver().resolve4('example.com', () => {}));
const socket = dgram.createSocket('udp4');
expectBlocked(() => socket.send(Buffer.from('x'), 53, 'example.com'));
expectBlocked(() => socket.send(new Uint8Array([1]), 53, 'example.com'));
expectBlocked(() => socket.send(Buffer.from('x'), 0, 1, 53, 'example.com'));
socket.send(Buffer.from('x'), 9, () => {});
socket.send(Buffer.from('x'), 0, 1, 9, () => {});
socket.close();
const connectSocket = dgram.createSocket('udp4');
expectBlocked(() => connectSocket.connect(53, '203.0.113.1', () => {}));
connectSocket.connect(9, () => {});
connectSocket.close();
await expectPromiseBlocked(() => dns.promises.lookupService('8.8.8.8', 53));
await expectPromiseBlocked(() => new dns.promises.Resolver().resolve4('example.com'));
await expectPromiseBlocked(() => dns.promises.reverse('8.8.8.8'));
if (typeof dns.promises.resolveTlsa === 'function') {
  await expectPromiseBlocked(() => dns.promises.resolveTlsa('example.com'));
}
"""
        proc = subprocess.run(
            ['node', '--input-type=module', '-e', probe],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_fake_home_cleanup_rejects_unexpected_path(self):
        outside = tempfile.mkdtemp(prefix='skill-test-notmine-')
        self.addCleanup(shutil.rmtree, outside)
        with self.assertRaises(ValueError):
            run_tests.remove_fake_home(outside)
        self.assertTrue(os.path.isdir(outside))

    def test_home_snapshot_includes_bounded_nested_entries(self):
        with tempfile.TemporaryDirectory() as home:
            nested = os.path.join(home, '.nested', 'config')
            os.makedirs(nested)
            with open(os.path.join(nested, 'state'), 'w', encoding='utf-8') as fh:
                fh.write('x\n')
            self.assertIn('.nested/config/state', run_tests.home_paths(home))

    def test_real_home_changes_are_reported_without_failing(self):
        repo_root = os.path.dirname(os.path.dirname(HERE))
        real_home = tempfile.mkdtemp(prefix='skill-test-real-home-')
        self.addCleanup(shutil.rmtree, real_home)
        env = {**os.environ, 'RUN_SKILL_TESTS_REAL_HOME': real_home, 'PYTHONUNBUFFERED': '1'}
        proc = subprocess.Popen(
            [sys.executable, '-u', os.path.join(HERE, 'run-skill-tests.py'),
             'skills/approve-exec/tests/config.test.mjs'],
            cwd=repo_root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        output_lines = []
        wrote = False
        sentinel = os.path.join(real_home, 'concurrent-other-program.txt')
        try:
            for line in proc.stdout:
                output_lines.append(line)
                if (not wrote) and 'isolated HOME=' in line:
                    with open(sentinel, 'w', encoding='utf-8') as fh:
                        fh.write('concurrent write\n')
                    wrote = True
            proc.wait(timeout=120)
        except Exception:
            proc.kill()
            proc.wait()
            raise
        output = ''.join(output_lines)
        self.assertTrue(wrote, output)
        self.assertEqual(proc.returncode, 0, output)
        self.assertIn('added: concurrent-other-program.txt', output)
        self.assertIn('this may be the tests, or another concurrent program', output)

    def test_missing_real_home_snapshot_exits_3(self):
        repo_root = os.path.dirname(os.path.dirname(HERE))
        missing = os.path.join(tempfile.gettempdir(), 'skill-test-missing-home-does-not-exist')
        self.assertFalse(os.path.exists(missing))
        env = {**os.environ, 'RUN_SKILL_TESTS_REAL_HOME': missing}
        proc = subprocess.run(
            [sys.executable, os.path.join(HERE, 'run-skill-tests.py'),
             'skills/approve-exec/tests/config.test.mjs'],
            cwd=repo_root,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
        self.assertIn('cannot snapshot real HOME', proc.stderr)


class ChangePathsTests(RepoCase):
    SCRIPT = os.path.join(HERE, 'check-change-paths.py')

    def commit(self, message):
        subprocess.run(['git', '-C', self.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
                        '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], check=True)
        return subprocess.run(['git', '-C', self.root, 'rev-parse', 'HEAD'], capture_output=True,
                              text=True, check=True).stdout.strip()

    def run_check(self, base):
        out = os.path.join(self.root, '.gh-output')
        env = {**os.environ, 'CI_BASE': base, 'GITHUB_OUTPUT': out, 'CI_BACKUP': '0'}
        return subprocess.run([sys.executable, self.SCRIPT], cwd=self.root, env=env, capture_output=True, text=True)

    def test_private_local_files_are_blocked(self):
        self.write('README.md', '# r\n')
        base = self.commit('base')
        for path in ['skills/pr-merge/partner.json', 'skills/wewrite/config.yaml', 'skills/wewrite/style.yaml',
                     'skills/wewrite/writing-config.yaml', 'skills/qa-hifi-demo/evolution/cases/c1/case.json',
                     'local-values.json', 'tools/lethe/config/local-values.json', 'tools/lethe/state/ledger.json']:
            with self.subTest(path=path):
                self.write(path, '{}\n')
                self.commit(path)
                proc = self.run_check(base)
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertIn(path, proc.stdout)
                subprocess.run(['git', '-C', self.root, 'rm', '-q', path], check=True)
                self.commit('drop ' + path)

    def test_ordinary_files_pass(self):
        self.write('README.md', '# r\n')
        base = self.commit('base')
        self.write('skills/wewrite/SKILL.md', '# w\n')
        self.write('skills/wewrite/config.example.yaml', 'a: 1\n')
        self.write('tools/lethe/test/helpers/local-values.fixture.json', '{}\n')
        self.commit('add')
        proc = self.run_check(base)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


    def test_only_flag_filters_markdown_paths_without_skipping_skill_frontmatter(self):
        self.write('claude/legacy.md', 'see /Users/alice/old.md\n')
        self.write('skills/alpha/SKILL.md', '---\nname: alpha\ndescription: ok\n---\n# alpha\n')
        self.commit('add legacy and valid skill')
        proc = subprocess.run(
            [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'check-skills.py'), self.root, '--only', 'skills', 'codex-skills'],
            capture_output=True, text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_only_flag_still_catches_skill_frontmatter_and_selected_md_violations(self):
        self.write('claude/legacy.md', 'see /Users/alice/old.md\n')
        self.write('README.md', '# ok\n')
        self.write('skills/alpha/SKILL.md', '---\nname: alpha\ndescription: ""\n---\n# alpha\n')
        self.commit('add broken skill frontmatter')
        proc = subprocess.run(
            [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'check-skills.py'), self.root, '--only', 'README.md'],
            capture_output=True, text=True,
        )
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn('skills/alpha/SKILL.md', proc.stdout)
        self.assertNotIn('claude/legacy.md', proc.stdout)


if __name__ == '__main__':
    unittest.main()
