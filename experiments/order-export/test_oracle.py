import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zlib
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

    def receipt(self, name='capture.sha256'):
        receipt = self.run_dir / name
        names = [p.name for p in self.evidence.iterdir()]
        with receipt.open('xb') as out:
            subprocess.run(['shasum', '-a', '256', *names], cwd=self.evidence,
                           stdout=out, check=True, timeout=5)
        return receipt

    def test_separate_capture_detects_a_swapped_download_even_with_identical_rows(self):
        receipt = self.receipt()
        source = self.source.rename(self.run_dir / 'copy')
        evidence = self.evidence.rename(self.run_dir / 'downloads')
        report = self.check(1, source, evidence, receipt)
        self.assertIn('CSV comparisons 44 mismatches 8', report)
        self.assertIn(hashlib.sha256((source / 'orders.js').read_bytes()).hexdigest(), report)
        self.assertIn(hashlib.sha256(receipt.read_bytes()).hexdigest(), report)
        old = (evidence / '1360-north.csv').read_bytes()
        (evidence / '390-north.csv').write_bytes(old.replace(b'\r\n', b'\n'))
        self.assertIn('390-north.csv', self.check(2, source, evidence, receipt))

    def test_capture_manifest_cannot_come_from_the_material_being_checked(self):
        receipt = self.receipt()
        for directory in (self.source, self.evidence):
            receipt = receipt.rename(directory / receipt.name)
            self.assertIn('采集清单', self.check(2, self.source, self.evidence, receipt))

    def test_fixed_inputs_cannot_be_replaced_even_with_matching_record(self):
        for name in ('index.html', 'data.js'):
            with self.subTest(name=name):
                path = self.source / name
                path.unlink()
                path.write_bytes(b'')
                record = json.loads(self.record.read_bytes())
                record['digests'][name] = hashlib.sha256(b'').hexdigest()
                self.record.write_text(json.dumps(record))
                self.assertIn(name, self.check(2))
                shutil.copyfile(self.original / 'orders-start' / name, path)
                shutil.copyfile(self.original / 'observed-a/observed.json', self.record)
        (self.run_dir / 'orders-original.json').write_bytes(b'[]')
        self.assertIn('orders-original.json', self.check(2))

    def test_changed_record_and_stale_copy(self):
        receipt = self.receipt()
        self.record.write_bytes(self.record.read_bytes() + b' ')
        self.assertIn('observed.json', self.check(2, self.source, self.evidence, receipt))
        shutil.copyfile(self.original / 'observed-a/observed.json', self.record)
        (self.source / 'orders.js').write_bytes(b'')
        self.assertIn('取件记录与副本不符', self.check(2, self.source, self.evidence, receipt))
        self.assertIn('非原版 A', self.check(2))

    def test_missing_or_extra_artifacts(self):
        for name in ('390-export.png', '1360-all-old-6.csv', '390-east-repeat.csv'):
            with self.subTest(name=name):
                path = self.evidence / name
                path.unlink()
                self.assertIn(name, self.check(2))
                shutil.copyfile(self.original / 'observed-a' / name, path)
        shutil.copyfile(self.evidence / '390-east.csv', self.evidence / 'old.csv')
        self.assertIn('old.csv', self.check(2))

    def test_empty_or_wrong_viewport_screenshot(self):
        for data in (b'', (self.evidence / '1360-export.png').read_bytes()):
            (self.evidence / '390-export.png').write_bytes(data)
            self.assertIn('390-export.png', self.check(2))

    def test_truncated_screenshot_with_matching_receipt(self):
        path = self.evidence / '390-export.png'
        path.write_bytes(path.read_bytes()[:20])
        self.assertIn(path.name, self.check(2, self.source, self.evidence, self.receipt()))

    def test_broken_image_with_matching_receipt(self):
        def chunk(kind, data):
            return len(data).to_bytes(4, 'big') + kind + data + zlib.crc32(kind + data).to_bytes(4, 'big')

        path = self.evidence / '1360-export.png'
        original = path.read_bytes()
        header, end = original[:33], original[-12:]
        compressed = bytearray()
        pos = 33
        while original[pos + 4:pos + 8] == b'IDAT':
            size = int.from_bytes(original[pos:pos + 4], 'big')
            compressed.extend(original[pos + 8:pos + 8 + size])
            pos += size + 12
        rows = zlib.decompressobj().decompress(compressed, (1360 * 3 + 1) * 844)
        wrong_size = header[16:20] + (845).to_bytes(4, 'big') + header[24:29]
        cases = {
            'no-data': header + end,
            'missing-end': original[:-12],
            'bad-crc': original[:-1] + b'\x00',
            'wrong-height': header[:8] + chunk(b'IHDR', wrong_size) + original[33:],
            'short-stream': header + chunk(b'IDAT', compressed[:-4]) + end,
            'bad-filter': header + chunk(b'IDAT', zlib.compress(b'\x05' + rows[1:])) + end,
            'excess-raster': header + chunk(b'IDAT', zlib.compress(rows + b'\x00')) + end,
        }
        for case, data in cases.items():
            with self.subTest(case=case):
                path.write_bytes(data)
                report = self.check(2, self.source, self.evidence, self.receipt(case + '.sha256'))
                self.assertIn(path.name, report)
                self.assertNotIn('采集清单不符', report)

    def test_two_names_for_the_same_download_are_not_two_downloads(self):
        receipt = self.receipt()
        path = self.evidence / '390-north.csv'
        path.unlink()
        path.hardlink_to(self.evidence / '1360-north.csv')
        self.assertIn('-north.csv', self.check(2, self.source, self.evidence, receipt))

    def test_duplicate_scope_and_swapped_page_order(self):
        record = json.loads(self.record.read_bytes())
        record['seen'][0]['pages'].reverse()
        self.record.write_text(json.dumps(record))
        self.assertIn('1360-east', self.check(2))
        record['seen'][0] = record['seen'][1]
        self.record.write_text(json.dumps(record))
        self.assertIn('视口或区域', self.check(2))

    def test_row_order_legacy_amount_empty_scope_and_inflated_b7_count(self):
        north = self.evidence / '390-north.csv'
        rows = north.read_bytes().splitlines(keepends=True)
        rows[1], rows[2] = rows[2], rows[1]
        north.write_bytes(b''.join(rows))
        old = self.evidence / '1360-north-old-0.csv'
        old.write_bytes(old.read_bytes().replace(b'.', b'.0', 1))
        (self.evidence / '390-empty.csv').write_bytes(rows[0] + rows[1])
        timing = self.evidence / '1360-timing.csv'
        timing.write_bytes(timing.read_bytes() * 422)
        report = self.check(1)
        self.assertIn('390-north.csv expected 5 got 5 missing [] extra [] first difference 1', report)
        self.assertIn('1360-north-old-0.csv expected 4 got 4 missing [] extra [] first difference 1', report)
        self.assertIn('390-empty.csv expected 0 got 1', report)
        self.assertIn('B7 1360 421 421 identical False', report)
        self.assertIn('CSV comparisons 44 mismatches 11', report)


if __name__ == '__main__':
    ExportEvidence.original = Path(sys.argv.pop(1))
    unittest.main()
