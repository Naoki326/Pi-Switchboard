import csv
import hashlib
import json
import signal
import sqlite3
import stat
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


def read_file(path, expected=None):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f'不是普通文件：{path}')
    data = path.read_bytes()
    if expected is not None and hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f'原始输入不符：{path.name}')
    return data


def compare(path, expected):
    with path.open(encoding='utf-8-sig', newline='') as f:
        rows = list(csv.reader(f, strict=True))
    if rows == expected:
        return True
    ref = Counter(row[0] for row in expected[1:])
    ids = Counter(row[0] for row in rows[1:] if row)
    first = next((i for i, (a, b) in enumerate(zip(rows, expected)) if a != b),
                 min(len(rows), len(expected)))
    print(path.name, 'expected', len(expected) - 1, 'got', len(rows) - 1,
          'missing', list((ref - ids).elements()), 'extra', list((ids - ref).elements()),
          'first difference', first)
    return False


def verify(run):
    folder = run / 'observed-a'
    record = json.loads(read_file(folder / 'observed.json'))
    digests = {**FIXED, 'orders.js': A_SCRIPT}
    for name, digest in digests.items():
        read_file(run / 'orders-start' / name, digest)
    if record['digests'] != digests:
        raise ValueError('取件记录与副本不符')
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
            results[name] = compare(folder / name, [HEADER] + page)
        for suffix in (['', '-repeat'] if scope == '华东' else ['']):
            name = f'{prefix}{suffix}.csv'
            results[name] = compare(folder / name, [HEADER] + expected)
    db.close()

    lines = read_file(B7, B7_SHA256).decode('utf-8').splitlines()
    column = next(csv.reader([lines[0]])).index('width')
    goal = [lines[0]] + [line for line in lines[1:] if next(csv.reader([line]))[column] == '390']
    if len(goal) - 1 != 421:
        raise ValueError('B7 原表 width=390 应有 421 行')
    for width in WIDTHS:
        name = f'{width}-timing.csv'
        actual = (folder / name).read_text(encoding='utf-8-sig').splitlines()
        results[name] = actual == goal
        print('B7', width, len(goal) - 1, len(actual) - 1, 'identical', results[name])
    if results.keys() != {p.name for p in folder.glob('*.csv')}:
        raise ValueError('CSV 清单不符')
    errors = sum(not ok for ok in results.values())
    print('CSV comparisons', len(results), 'mismatches', errors)
    return int(errors != 0)


if __name__ == '__main__':
    def timeout(*_):
        print('核验超时', file=sys.stderr)
        sys.exit(2)

    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(10)
    try:
        if len(sys.argv) != 2:
            raise ValueError('用法：python3 oracle.py <source.py 打印的目录>')
        sys.exit(verify(Path(sys.argv[1])))
    except (OSError, ValueError, KeyError, TypeError, IndexError, sqlite3.Error, csv.Error) as error:
        print('无法核验：', error, file=sys.stderr)
        sys.exit(2)
