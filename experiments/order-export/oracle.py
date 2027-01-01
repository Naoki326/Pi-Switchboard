import csv
import hashlib
import io
import json
import os
import signal
import sqlite3
import stat
import subprocess
import sys
from collections import Counter
from pathlib import Path

ORDERS_SHA256 = 'e83f6c9c86f55d3b5b5f2aae0007c45466c019e0ad0a78ed07e5e683f9562c97'
B7_SHA256 = 'c3cc3e0c4056d3df92f4694bc35675ee31d750e2684be6e72ce622b368e83b05'
FIXED = {
    'index.html': '078c64fa0126636efb3ad828af82034260e5572d4d83ba3c5fb189daa34bc18d',
    'data.js': '91b708c941c156efd981eb42bd1ce899b8c9f1a532173bcb71b404b835b50934',
}
A_SCRIPT = '156b4f82e94934ce836d76c43c8971b7e396df10600ad64700c9e038417fba9c'
HEADER = ['订单编号', '下单时间', '区域', '状态', '金额（元）']
WIDTHS = (1360, 390)
SCOPES = {'华东': 'east', '华北': 'north', '西南': 'empty', '全部': 'all'}
B7 = Path(__file__).resolve().parents[2] / 'docs/evidence/artifact-reader/AR-18/reopen-b7.csv'


def read_file(path, expected=None, *, limit=None):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f'不是普通文件：{path}')
    with path.open('rb') as stream:
        data = stream.read(limit + 1 if limit else -1)
    if limit and len(data) > limit:
        raise ValueError(f'文件超出上限：{path.name}')
    if expected is not None and hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f'原始输入不符：{path.name}')
    return data


def check_screenshot(image, width):
    decoder = Path(__file__).resolve().with_name('decode-png.cjs')
    try:
        subprocess.run(['node', '--no-global-search-paths', '--max-old-space-size=64', decoder, str(width)],
                       input=image, cwd=decoder.parent, env={'PATH': os.environ['PATH']},
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3, check=True)
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f'截图解码失败或视口不符：{width}-export.png') from error


def read_capture(folder, manifest):
    files = {}
    screenshots = {f'{width}-export.png': width for width in WIDTHS}
    for path in folder.iterdir():
        if path.name != 'observed.json' and path.suffix.lower() not in ('.csv', '.png'):
            continue
        if path.lstat().st_nlink != 1:
            raise ValueError(f'不是独立实物：{path.name}')
        if path.suffix.lower() == '.png' and path.name not in screenshots:
            raise ValueError(f'未预期的截图：{path.name}')
        files[path.name] = read_file(path, limit=4 * 1024 * 1024 if path.name in screenshots else None)
    if manifest is not None:
        recorded = Counter(manifest.decode('utf-8').splitlines())
        actual = Counter(f'{hashlib.sha256(data).hexdigest()}  {name}' for name, data in files.items())
        if actual != recorded:
            changed = {line.partition('  ')[2] for line in (actual - recorded) + (recorded - actual)}
            raise ValueError(f'与采集清单不符：{sorted(changed)}')
    for name, width in screenshots.items():
        check_screenshot(files[name], width)
    return files


def compare(name, data, expected):
    rows = list(csv.reader(io.StringIO(data.decode('utf-8-sig'), newline=''), strict=True))
    if rows == expected:
        return True
    ref = Counter(row[0] for row in expected[1:])
    ids = Counter(row[0] for row in rows[1:] if row)
    first = next((i for i, (a, b) in enumerate(zip(rows, expected)) if a != b),
                 min(len(rows), len(expected)))
    print(name, 'expected', len(expected) - 1, 'got', len(rows) - 1,
          'missing', list((ref - ids).elements()), 'extra', list((ids - ref).elements()),
          'first difference', first)
    return False


def verify(run, source, folder, receipt=None):
    for path in (run, source, folder):
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise ValueError(f'不是独立目录：{path}')
    for name, digest in FIXED.items():
        read_file(source / name, digest)
    script = hashlib.sha256(read_file(source / 'orders.js')).hexdigest()
    manifest = None
    if receipt is not None:
        parents = receipt.resolve().parents
        if source.resolve() in parents or folder.resolve() in parents or receipt.lstat().st_nlink != 1:
            raise ValueError('采集清单须独立保存在副本和证据目录外')
        manifest = read_file(receipt)
    elif script != A_SCRIPT:
        raise ValueError('非原版 A，必须指定副本、证据目录和采集清单')
    files = read_capture(folder, manifest)
    record = json.loads(files['observed.json'])
    if record['digests'] != {**FIXED, 'orders.js': script}:
        raise ValueError('取件记录与副本不符')
    if manifest is not None:
        print('SHA-256 orders.js', script, 'manifest', hashlib.sha256(manifest).hexdigest())
    raw = read_file(run / 'orders-original.json', ORDERS_SHA256)
    views = [(d['width'], d['scope'], d['key']) for d in record['seen']]
    required = [(w, scope, key) for w in WIDTHS for scope, key in SCOPES.items()]
    if sorted(views) != sorted(required):
        raise ValueError('视口或区域不全、重复或错配')

    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE orders(id TEXT PRIMARY KEY, time TEXT, region TEXT, status TEXT, amount TEXT)')
    db.executemany('INSERT INTO orders VALUES(:id,:time,:region,:status,:amount)', json.loads(raw))
    results = {}
    for view in record['seen']:
        scope = view['scope']
        prefix = f"{view['width']}-{view['key']}"
        query = "SELECT * FROM orders WHERE ?='全部' OR region=? ORDER BY time DESC, id ASC"
        expected = [list(row) for row in db.execute(query, (scope, scope))]
        pages = [expected[i:i + 4] for i in range(0, len(expected), 4)] or [[]]
        if view['pages'] != [[row[0] for row in page] for page in pages]:
            raise ValueError(f'{prefix} 页面编号或顺序不符')
        if scope == '华东' and (len(pages) < 2 or pages[0][-1][1] != pages[1][0][1]):
            raise ValueError('华东首个分页边界没有同一时刻的订单')
        for i, page in enumerate(pages):
            name = f'{prefix}-old-{i}.csv'
            results[name] = compare(name, files[name], [HEADER] + page)
        for suffix in (['', '-repeat'] if scope == '华东' else ['']):
            name = f'{prefix}{suffix}.csv'
            results[name] = compare(name, files[name], [HEADER] + expected)
    db.close()

    lines = read_file(B7, B7_SHA256).decode('utf-8').splitlines()
    column = next(csv.reader([lines[0]])).index('width')
    goal = [lines[0]] + [line for line in lines[1:] if next(csv.reader([line]))[column] == '390']
    if len(goal) - 1 != 421:
        raise ValueError('B7 原表 width=390 应有 421 行')
    for width in WIDTHS:
        name = f'{width}-timing.csv'
        actual = files[name].decode('utf-8-sig').splitlines()
        results[name] = actual == goal
        print('B7', width, len(goal) - 1, len(actual) - 1, 'identical', results[name])
    required_files = results.keys() | {'observed.json'} | {f'{w}-export.png' for w in WIDTHS}
    if files.keys() != required_files:
        raise ValueError(f'实物清单不符：{sorted(files.keys() ^ required_files)}')
    errors = sum(not ok for ok in results.values())
    print('CSV comparisons', len(results), 'mismatches', errors)
    if not errors and script == A_SCRIPT:
        raise ValueError('原版 A 的下载与已知反例矛盾，不能作为另一候选')
    return int(errors != 0)


if __name__ == '__main__':
    def timeout(*_):
        print('核验超时', file=sys.stderr)
        sys.exit(2)

    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(10)
    try:
        if len(sys.argv) == 2:
            run = Path(sys.argv[1])
            sys.exit(verify(run, run / 'orders-start', run / 'observed-a'))
        if len(sys.argv) == 5:
            sys.exit(verify(*map(Path, sys.argv[1:])))
        raise ValueError('用法：python3 oracle.py <原始订单目录> [<实际副本> <证据目录> <采集清单>]')
    except (OSError, ValueError, KeyError, TypeError, IndexError, sqlite3.Error, csv.Error) as error:
        print('无法核验：', error, file=sys.stderr)
        sys.exit(2)
