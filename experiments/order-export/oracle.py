import csv
import hashlib
import json
import signal
import sqlite3
import sys
from collections import Counter
from pathlib import Path

ORDERS_SHA256 = 'e83f6c9c86f55d3b5b5f2aae0007c45466c019e0ad0a78ed07e5e683f9562c97'
HEADER = ['订单编号', '下单时间', '区域', '状态', '金额（元）']
WIDTHS = (1360, 390)
SCOPES = {'华东': 'east', '华北': 'north', '西南': 'empty', '全部': 'all'}
B7 = Path(__file__).resolve().parents[2] / 'docs/evidence/artifact-reader/AR-18/reopen-b7.csv'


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
    record = json.loads((folder / 'observed.json').read_bytes())
    digests = {name: hashlib.sha256((run / 'orders-start' / name).read_bytes()).hexdigest()
               for name in ('index.html', 'data.js', 'orders.js')}
    raw = (run / 'orders-original.json').read_bytes()
    if record['digests'] != digests or hashlib.sha256(raw).hexdigest() != ORDERS_SHA256:
        raise ValueError('取件版本或原始订单不符')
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

    lines = B7.read_text(encoding='utf-8').splitlines()
    column = next(csv.reader([lines[0]])).index('width')
    goal = [lines[0]] + [line for line in lines[1:] if next(csv.reader([line]))[column] == '390']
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
