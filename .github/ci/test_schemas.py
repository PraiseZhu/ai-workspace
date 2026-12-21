import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class SchemaTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        shutil.copytree(ROOT / 'schemas', self.root / 'schemas')
        self.routes = Path('sync/model-groups.routes.json')
        self.card = Path('skills/approve-exec/repo-cards/praisezhu__ai-workspace.json')
        for path in (self.routes, self.card):
            (self.root / path).parent.mkdir(parents=True)
            shutil.copyfile(ROOT / path, self.root / path)

    def check(self, error=None):
        result = subprocess.run([sys.executable, ROOT / '.github/ci/check-content.py', 'schemas'],
                                cwd=self.root, capture_output=True, text=True, check=False)
        if error is None:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('1 repository cards', result.stdout)
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)

    def test_required_card_fields(self):
        self.check()
        for key in ('repo', 'verify', 'guards'):
            with self.subTest(key=key):
                card = json.loads((ROOT / self.card).read_text(encoding='utf-8'))
                del card[key]
                (self.root / self.card).write_text(json.dumps(card), encoding='utf-8')
                self.check(f'missing required field {key}')

    def test_route_candidate(self):
        path = self.root / self.routes
        routes = json.loads(path.read_text(encoding='utf-8'))
        routes['routes'][0]['candidates'][0]['model'] = 3
        path.write_text(json.dumps(routes), encoding='utf-8')
        self.check('routes[0].candidates[0].model: expected string')


if __name__ == '__main__':
    unittest.main()
