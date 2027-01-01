"""可丢弃对照。原表只读，所有工程和候选都在临时目录。"""
from contextlib import closing
import csv
from hashlib import sha256
from pathlib import Path
import shutil
import sqlite3
from tempfile import TemporaryDirectory

source = Path(__file__).resolve().parents[2] / 'docs/evidence/artifact-reader/AR-18/reopen-b7.csv'
assert sha256(source.read_bytes()).hexdigest() == 'c3cc3e0c4056d3df92f4694bc35675ee31d750e2684be6e72ce622b368e83b05'
with source.open(encoding='utf8') as f:
    samples = [(str(i), float(r['recover'])) for i, r in enumerate(csv.DictReader(f), 2) if r['width'] == '390']

# 同一份数据的两种可编辑报表。行号只标识固定原表里的来源。
threshold = 'CREATE VIEW report AS SELECT * FROM samples WHERE recover >= 200'
slowest = 'CREATE VIEW report AS SELECT * FROM samples ORDER BY recover DESC, id LIMIT 2'
read = 'SELECT id, recover FROM report ORDER BY recover DESC, id'
with TemporaryDirectory() as temp:
    root = Path(temp)
    with closing(sqlite3.connect(root / 'live', timeout=2)) as editor:
        assert editor.execute('PRAGMA journal_mode=WAL').fetchone()[0] == 'wal'
        editor.execute('PRAGMA wal_autocheckpoint=0')
        editor.execute('CREATE TABLE samples(id TEXT PRIMARY KEY, recover REAL)')
        editor.executemany('INSERT INTO samples VALUES (?,?)', samples)
        editor.execute(threshold)
        editor.commit()
        assert editor.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0] == 0
        editor.executescript('BEGIN; DROP VIEW report; ' + slowest + '; COMMIT;')
        with closing(sqlite3.connect(root / 'live', timeout=2)) as reader:
            reader.execute('BEGIN')
            seen = reader.execute(read).fetchall()
            print('发送时选中', seen[1][0], '所见', seen)
            shutil.copyfile(root / 'live', root / 'main-only')
            # 读者已经发出引用。编辑者随后改回阈值规则，才轮到后台处理消息。
            editor.executescript('BEGIN; DROP VIEW report; ' + threshold + '; COMMIT;')
            for name, connection in [('late', editor), ('pinned', reader)]:
                with closing(sqlite3.connect(root / name, timeout=2)) as dest:
                    connection.backup(dest)

    for name in ['main-only', 'late', 'pinned']:
        with closing(sqlite3.connect(root / name, timeout=2)) as candidate:
            assert candidate.execute('PRAGMA integrity_check').fetchone() == ('ok',)
            assert candidate.execute(read).fetchall() == seen
            rule, = candidate.execute("SELECT sql FROM sqlite_schema WHERE name='report'").fetchone()
            candidate.execute("INSERT INTO samples VALUES ('new', 300)")  # 合成新观测，不是性能数据
            print(name, '旧结果相同，工程规则', rule, '加入样本后', [r[0] for r in candidate.execute(read)])
            candidate.rollback()
