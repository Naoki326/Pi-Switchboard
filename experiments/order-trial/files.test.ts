import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openApfsStorage } from '../../src/apfs-storage.ts'
import { checkSelection, readOrderTree, reviewCopy, writeCopy } from './files.ts'

test('私有 A 树只取三个原始文件，字节不经转换，不读当前工作目录', async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'order-tree-test-')))
  t.after(() => {
    for (const name of readdirSync(temp)) if (name.startsWith('order-export-copy-')) chmodSync(join(temp, name), 0o700)
    rmSync(temp, { recursive: true })
  })
  const run = execFileSync('/usr/bin/python3', ['-I', 'experiments/order-export/source.py'], {
    env: { TMPDIR: temp, PATH: '/usr/bin:/bin' }, timeout: 12000, encoding: 'utf8',
  }).trim()
  const a = join(run, 'orders-start')
  const dir = join(temp, 'workbench')
  mkdirSync(dir)
  const id = crypto.randomUUID()
  const storage = await openApfsStorage(dir, id, a, undefined, '/dev/null')
  const { base } = storage
  try {
    writeFileSync(join(storage.work, 'click.csv'), '')
    const extra = await storage.snapshot()
    assert.notEqual(base, extra.tree)
    const files = await readOrderTree(dir, id, extra.tree, id)
    const copy = mkdtempSync(join(temp, 'copy-'))
    try {
      writeCopy(copy, files)
      assert.deepEqual(readdirSync(copy).sort(), ['data.js', 'index.html', 'orders.js'])
      assert.equal(statSync(copy).mode & 0o777, 0o500)
      for (const name of readdirSync(copy)) {
        const path = join(copy, name)
        assert.equal(statSync(path).mode & 0o777, 0o400)
        assert.equal(statSync(path).nlink, 1)
        assert.deepEqual(readFileSync(path), readFileSync(join(a, name)))
      }
    } finally { chmodSync(copy, 0o700) }
    const input = await readOrderTree(dir, id, base)
    assert.deepEqual(input, files)
    for (const name of ['index.html', 'data.js']) {
      const invalid = new Map(files).set(name, Buffer.alloc(0))
      assert.throws(() => checkSelection(input, invalid), error => error instanceof Error && error.message.includes(name))
      assert.throws(() => checkSelection(invalid, files), /不是原版 A/)
    }
    await assert.rejects(readOrderTree(dir, id, extra.tree, crypto.randomUUID()), /快照/)
    await assert.rejects(readOrderTree(dir, id, extra.tree), /基准/)
    await assert.rejects(reviewCopy(dir, temp, extra, id), /orders\.js 与 A 相同/)
    assert.deepEqual(readdirSync(temp).filter(name => name.startsWith('order-export-copy-')), [])
    t.diagnostic(JSON.stringify({ base, extra: extra.tree }))
  } finally { await storage.close() }
})
