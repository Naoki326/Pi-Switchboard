import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ORACLE = Path(__file__).with_name('oracle.py')


class ExportEvidence(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.run_dir = Path(tmp.name)
        self.source = self.run_dir / 'orders-start'
        self.evidence = self.run_dir / 'observed-a'
        self.record = self.evidence / 'observed.json'
        shutil.copytree(self.original / 'orders-start', self.source)
        shutil.copytree(self.original / 'observed-a', self.evidence)
        shutil.copyfile(self.original / 'orders-original.json', self.run_dir / 'orders-original.json')

    def check(self, code, *args):
        result = subprocess.run([sys.executable, '-I', ORACLE, self.run_dir, *args],
                                timeout=12, capture_output=True, text=True)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_real_downloads_disprove_equal_counts(self):
        report = self.check(1)
        for width in (1360, 390):
            self.assertIn(f"{width}-all.csv expected 27 got 27 missing ['DD-0927'] extra ['DD-0904']", report)
            self.assertIn(f'B7 {width} 421 0 identical False', report)
        self.assertIn('CSV comparisons 44 mismatches 8', report)

    def test_replacing_index_and_its_recorded_digest_is_not_a_valid_trial(self):
        path = self.source / 'index.html'
        path.write_bytes(b'')
        record = json.loads(self.record.read_bytes())
        record['digests'][path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
        self.record.write_text(json.dumps(record))
        self.assertIn(path.name, self.check(2))


if __name__ == '__main__':
    ExportEvidence.original = Path(sys.argv.pop(1))
    unittest.main()
