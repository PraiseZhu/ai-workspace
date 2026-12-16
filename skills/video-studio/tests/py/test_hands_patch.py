import json
import math
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parents[2]
HANDS_DIR = SKILL_ROOT / 'scripts' / 'repair' / 'hands'
FIXTURE_DIR = SKILL_ROOT / 'tests' / 'fixtures' / 'repair'

try:
    from PIL import Image
    HAS_PIL = True
except ImportError:
    Image = None
    HAS_PIL = False


def _run_script(script_name, args):
    proc = subprocess.run(
        [sys.executable, str(HANDS_DIR / script_name), *args],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc


class HandsScriptsStaticTest(unittest.TestCase):
    def test_scripts_compile_and_have_no_hardcoded_local_paths(self):
        expected = ['register.py', 'patch_opaque.py', 'patch_alpha.py', 'warpdiff.py', 'crops.py']
        for name in expected:
            path = HANDS_DIR / name
            self.assertTrue(path.is_file(), f'missing script: {path}')
            text = path.read_text(encoding='utf-8')
            # Compile in-memory so running tests never pollutes scripts/repair/hands/__pycache__
            compile(text, name, 'exec')
            self.assertNotIn('AI-Agent', text, f'{name} must not contain AI-Agent')
            user_home_prefix = '/' + 'Users/'
            self.assertNotIn(user_home_prefix, text, f'{name} must not contain hardcoded home path')


class HandsPatchTest(unittest.TestCase):
    def setUp(self):
        if not HAS_PIL:
            if os.environ.get('GITHUB_ACTIONS') == 'true':
                self.skipTest('CI 未装 Pillow')
            self.fail('Pillow (PIL) is required to run SC4 hands patch tests')
        self.manifest = json.loads((FIXTURE_DIR / 'manifest.json').read_text(encoding='utf-8'))
        self.roi = self.manifest['hand_roi']

    def _max_corner_error_px(self, true_tf, est_tf, w, h):
        # Measure max Euclidean mapping error across image corners and center
        pts = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1), (w / 2, h / 2)]
        max_err = 0.0
        for x, y in pts:
            tx_true = true_tf['s'] * x + true_tf['tx']
            ty_true = true_tf['s'] * y + true_tf['ty']
            tx_est = est_tf['s'] * x + est_tf['tx']
            ty_est = est_tf['s'] * y + est_tf['ty']
            err = math.hypot(tx_est - tx_true, ty_est - ty_true)
            if err > max_err:
                max_err = err
        return max_err

    def test_sc4_register_warpdiff_and_patch_opaque(self):
        orig_path = FIXTURE_DIR / self.manifest['opaque']['orig']
        edit_path = FIXTURE_DIR / self.manifest['opaque']['edited']
        true_tf = self.manifest['opaque']['true_transform']
        w, h = self.manifest['size']
        cx, cy, r = self.roi

        # 1. register.py aligns within <= 2 pixels
        proc = _run_script('register.py', [str(orig_path), str(edit_path), json.dumps([self.roi])])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        est = json.loads(proc.stdout.strip().splitlines()[-1])
        err_px = self._max_corner_error_px(true_tf, est, w, h)
        self.assertLessEqual(
            err_px,
            2.0,
            f'alignment error {err_px:.3f}px exceeds 2.0px limit (true={true_tf}, est={est})',
        )

        with tempfile.TemporaryDirectory(prefix='vs-hands-opaque-') as td:
            prefix = os.path.join(td, 'hand_opaque')
            # 2. warpdiff.py produces warped image & diff sheet
            wd_proc = _run_script(
                'warpdiff.py',
                [prefix, str(orig_path), str(edit_path), str(est['s']), str(est['tx']), str(est['ty'])],
            )
            self.assertEqual(wd_proc.returncode, 0, wd_proc.stderr)
            warp_path = Path(f'{prefix}_warp.png')
            diff_sheet = Path(f'{prefix}_wd.jpg')
            self.assertTrue(warp_path.is_file())
            self.assertTrue(diff_sheet.is_file())
            with Image.open(diff_sheet) as sheet:
                self.assertEqual(sheet.size, (w * 3 + 20, h))

            # 3. patch_opaque.py patches only the hand region
            out_path = Path(td) / 'fixed_opaque.png'
            patch_proc = _run_script(
                'patch_opaque.py',
                [str(orig_path), str(warp_path), str(out_path), json.dumps([self.roi])],
            )
            self.assertEqual(patch_proc.returncode, 0, patch_proc.stderr)
            mask_path = Path(td) / 'fixed_opaque_mask.png'
            self.assertTrue(out_path.is_file())
            self.assertTrue(mask_path.is_file())

            orig_im = Image.open(orig_path).convert('RGB')
            out_im = Image.open(out_path).convert('RGB')
            mask_im = Image.open(mask_path).convert('L')
            self.assertEqual(out_im.size, orig_im.size)

            orig_px = orig_im.load()
            out_px = out_im.load()
            mask_px = mask_im.load()

            changed_inside = 0
            for y in range(h):
                for x in range(w):
                    if mask_px[x, y] == 0:
                        self.assertEqual(
                            out_px[x, y],
                            orig_px[x, y],
                            f'pixel ({x},{y}) outside hand mask changed: {orig_px[x, y]} -> {out_px[x, y]}',
                        )
                    else:
                        if out_px[x, y] != orig_px[x, y]:
                            changed_inside += 1
                    if (x - cx) ** 2 + (y - cy) ** 2 > (r + 1) ** 2:
                        self.assertEqual(
                            out_px[x, y],
                            orig_px[x, y],
                            f'pixel ({x},{y}) outside hand ROI changed',
                        )

            self.assertGreater(changed_inside, 20, 'hand region should reflect the 5-finger patch')

            # 4. crops.py produces magnified hand comparison sheet
            crops_out = Path(td) / 'crops.jpg'
            spec = [[str(orig_path), cx, cy, 90], [str(out_path), cx, cy, 90]]
            crops_proc = _run_script('crops.py', [str(crops_out), json.dumps(spec)])
            self.assertEqual(crops_proc.returncode, 0, crops_proc.stderr)
            self.assertTrue(crops_out.is_file())

    def test_sc4_patch_alpha_preserves_every_pixel_outside_hand_mask(self):
        orig_path = FIXTURE_DIR / self.manifest['alpha']['orig']
        edit_path = FIXTURE_DIR / self.manifest['alpha']['edited']
        true_tf = self.manifest['alpha']['true_transform']
        w, h = self.manifest['size']
        cx, cy, r = self.roi

        # Register using foreground mode on transparent-background character
        proc = _run_script(
            'register.py',
            [str(orig_path), str(edit_path), json.dumps([self.roi]), 'fg'],
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        est = json.loads(proc.stdout.strip().splitlines()[-1])
        err_px = self._max_corner_error_px(true_tf, est, w, h)
        self.assertLessEqual(
            err_px,
            2.0,
            f'alpha fg alignment error {err_px:.3f}px exceeds 2.0px limit (true={true_tf}, est={est})',
        )

        with tempfile.TemporaryDirectory(prefix='vs-hands-alpha-') as td:
            prefix = os.path.join(td, 'hand_alpha')
            patch_proc = _run_script(
                'patch_alpha.py',
                [
                    prefix,
                    str(orig_path),
                    str(edit_path),
                    str(est['s']),
                    str(est['tx']),
                    str(est['ty']),
                    json.dumps([[cx, cy, r, r]]),
                ],
            )
            self.assertEqual(patch_proc.returncode, 0, patch_proc.stderr)
            info = json.loads(patch_proc.stdout.strip().splitlines()[-1])
            pad = info['pad']

            orig_im = Image.open(orig_path).convert('RGBA')
            fixed_im = Image.open(f'{prefix}_fixed.png').convert('RGBA')
            mask_im = Image.open(f'{prefix}_hmask.png').convert('L')
            self.assertEqual(fixed_im.size, (w + 2 * pad, h))

            orig_px = orig_im.load()
            fixed_px = fixed_im.load()
            mask_px = mask_im.load()

            changed_inside = 0
            for y in range(h):
                for x in range(w):
                    fx = x + pad
                    if mask_px[fx, y] == 0:
                        self.assertEqual(
                            fixed_px[fx, y],
                            orig_px[x, y],
                            f'RGBA pixel ({x},{y}) outside hand mask changed: {orig_px[x, y]} -> {fixed_px[fx, y]}',
                        )
                    else:
                        if fixed_px[fx, y] != orig_px[x, y]:
                            changed_inside += 1
                    if (x - cx) ** 2 + (y - cy) ** 2 > (r + 1) ** 2:
                        self.assertEqual(
                            fixed_px[fx, y],
                            orig_px[x, y],
                            f'RGBA pixel ({x},{y}) outside hand ROI changed',
                        )

            self.assertGreater(changed_inside, 20, 'alpha hand region should reflect the 5-finger patch')


if __name__ == '__main__':
    unittest.main()
