import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PROOF = Path(__file__).with_name('proof.mjs')
A_SHA = '156b4f82e94934ce836d76c43c8971b7e396df10600ad64700c9e038417fba9c'


class Collector(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.source = self.root / 'order-export-copy-test'
        shutil.copytree(self.original / 'orders-start', self.source)
        for path in self.source.iterdir():
            path.chmod(0o400)

    def reject(self, message, *args):
        self.source.chmod(0o500)
        self.addCleanup(self.source.chmod, 0o700)
        env = {'PATH': os.environ['PATH'], 'TMPDIR': str(self.root), 'CHROME': str(self.root / 'no-browser')}
        before = set(self.root.iterdir())
        result = subprocess.run(['node', PROOF, *args], env=env, text=True, capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertEqual(set(self.root.iterdir()), before)

    def test_different_script_digest(self):
        self.reject('摘要不符：orders.js', '--reviewed', self.source, '0' * 64)

    def test_no_inferred_digest_or_caller_supplied_destination(self):
        self.reject('用法', '--reviewed', self.source)
        self.reject('用法', '--reviewed', self.source, A_SHA, self.source)
        self.reject('SHA-256', '--reviewed', self.source, 'abc')

    def test_input_aliases(self):
        alias = self.root / 'order-export-copy-alias'
        alias.symlink_to(self.source)
        self.reject('无链接', '--reviewed', alias, A_SHA)
        self.reject('独立临时目录', '--reviewed', self.source.parent, A_SHA)

    def test_symlink(self):
        path = self.source / 'orders.js'
        path.unlink()
        path.symlink_to((self.original / 'orders-start/orders.js').resolve())
        self.reject('orders.js', '--reviewed', self.source, A_SHA)

    def test_hardlink(self):
        (self.root / 'alias').hardlink_to(self.source / 'orders.js')
        self.reject('独立普通文件', '--reviewed', self.source, A_SHA)

    def test_unexpected_file(self):
        (self.source / 'extra').touch()
        self.reject('三个文件', '--reviewed', self.source, A_SHA)

    def test_writable_file(self):
        (self.source / 'orders.js').chmod(0o600)
        self.reject('只读', '--reviewed', self.source, A_SHA)

    def test_changed_fixed_inputs(self):
        for name in ('index.html', 'data.js'):
            self.source.chmod(0o700)
            path = self.source / name
            path.unlink()
            path.touch(mode=0o400)
            self.reject(f'摘要不符：{name}', '--reviewed', self.source, A_SHA)
            self.source.chmod(0o700)
            path.unlink()
            shutil.copyfile(self.original / 'orders-start' / name, path)
            path.chmod(0o400)

    def test_original_entry_still_requires_a(self):
        start = self.source / 'orders-start'
        shutil.copytree(self.original / 'orders-start', start)
        (start / 'orders.js').unlink()
        (start / 'orders.js').touch()
        self.reject('不是原版 A：orders.js', self.source)

    def test_failed_launch_has_no_completion_record(self):
        self.source.chmod(0o500)
        self.addCleanup(self.source.chmod, 0o700)
        env = {'PATH': os.environ['PATH'], 'TMPDIR': str(self.root), 'CHROME': str(self.root / 'no-browser')}
        result = subprocess.run(['node', PROOF, '--reviewed', self.source, A_SHA], env=env,
                                text=True, capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')
        capture, = self.root.glob('order-export-capture-*')
        self.assertFalse((capture / 'receipt.sha256').exists())
        self.assertFalse((capture / 'observed/observed.json').exists())

    def test_real_capture_of_a_negative_control(self):
        if not self.live:
            self.skipTest('仅 --live 启动 Chrome')
        self.source.chmod(0o500)
        self.addCleanup(self.source.chmod, 0o700)
        env = {'PATH': os.environ['PATH'], 'TMPDIR': str(self.root), 'CHROME': os.environ['CHROME']}
        output = subprocess.check_output(['node', PROOF, '--reviewed', self.source, A_SHA],
                                         env=env, text=True, timeout=70)
        capture = Path(output.strip())
        self.assertEqual(capture.parent, self.root)
        observed = capture / 'observed'
        receipt = capture / 'receipt.sha256'
        checksums = [f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}' for p in observed.iterdir()]
        self.assertEqual(len(checksums), 47)
        self.assertCountEqual(receipt.read_text().splitlines(), checksums)
        result = subprocess.run([sys.executable, '-I', PROOF.with_name('oracle.py'), self.original,
                                 self.source, observed, receipt], text=True, capture_output=True, timeout=12)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('CSV comparisons 44 mismatches 8', result.stdout)


if __name__ == '__main__':
    Collector.original = Path(sys.argv.pop(1))
    Collector.live = '--live' in sys.argv
    if Collector.live:
        sys.argv.remove('--live')
    unittest.main()
