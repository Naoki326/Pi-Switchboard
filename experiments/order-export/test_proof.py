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
        self.reject('orders.js', '--reviewed', self.source, '0' * 64)


if __name__ == '__main__':
    Collector.original = Path(sys.argv.pop(1))
    unittest.main()
