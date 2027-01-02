import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openWorkspace } from '../../src/development.ts'
import { checkSelection, original, readOrderTree, reviewCopy, writeCopy } from './files.ts'

function fixture(t: TestContext) {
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
  return { temp, a, dir, id: crypto.randomUUID() }
}

if (process.platform === 'linux') test('Linux 无锁副本内的受管离线浏览器能渲染原版 A', async t => {
  const { a, dir, id } = fixture(t)
  const workspace = await openWorkspace(dir, id, a)
  try {
    const input = await readOrderTree(dir, id, workspace.base)
    for (const [name, digest] of Object.entries(original)) assert.equal(hash('sha256', input.get(name)!), digest)
    // Bubblewrap disables nested user namespaces. Only render the pinned fixture inside this offline box.
    const command = 'test "$CHROME" = /runtime/browser/chrome && ' +
      '"$CHROME" --no-sandbox --disable-dev-shm-usage --dump-dom file:///work/index.html'
    const result = await workspace.command(command, undefined, 15)
    assert.equal(result.code, 0, result.text)
    assert.match(result.text, /<article><strong>DD-\d+<\/strong>/)
  } finally { await workspace.close() }
})

test('无项目锁的 A 副本可写，私有树只取三个原始文件，不读当前工作目录', async t => {
  const { temp, a, dir, id } = fixture(t)
  const workspace = await openWorkspace(dir, id, a)
  const { base } = workspace
  try {
    assert.deepEqual((await workspace.list('.')).trim().split('\n').sort(), ['data.js', 'index.html', 'orders.js'])
    await workspace.write('click.csv', '')
    const extra = await workspace.snapshot()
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
    await assert.rejects(reviewCopy(dir, temp, extra, { runId: id, commit: extra.tree }), /正式交付引用/)
    assert.deepEqual(readdirSync(temp).filter(name => name.startsWith('order-export-copy-')), [])
    const path = join(a, 'orders.js')
    const before = readFileSync(path)
    await workspace.write('orders.js', '// isolated write probe')
    assert.equal(await workspace.read('orders.js'), '// isolated write probe')
    assert.deepEqual(readFileSync(path), before)
    assert.deepEqual(readdirSync(a).sort(), ['data.js', 'index.html', 'orders.js'])
    t.diagnostic(JSON.stringify({ base, extra: extra.tree }))
  } finally { await workspace.close() }
})
