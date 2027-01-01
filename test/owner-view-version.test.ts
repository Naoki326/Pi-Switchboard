import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ownerView } from '../src/owner-view.ts'
import { times } from './owner-dialog.ts'
import { replayBatch, replayLab } from './owner-receipt-fixture.ts'

test('大视图与原完整 JSON 版本一致，凭据及时间窗口变化仍使旧版本失效', async t => {
  const { app, post } = await replayLab()
  t.after(async () => {
    await app.close()
    for (const dir of [app.dir, app.dir + '-samples']) rmSync(dir, { recursive: true, force: true })
  })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const asOf = Date.parse(times[0])
  function read(from: number) {
    const { facts, native, receipts, version } = ownerView(db, 7, { asOf, from })
    const json = JSON.stringify([facts, native, receipts.heads, receipts.current, receipts.changes])
    assert.equal(version, createHash('sha256').update(json).digest('hex'))
    return { version, receipts }
  }
  const before = read(0)
  await post(app.url, replayBatch(true))
  const full = read(0)
  assert.ok(full.receipts.current.length > 250)
  assert.notEqual(full.version, before.version)
  const latest = read(asOf)
  assert.deepEqual(latest.receipts.current, full.receipts.current)
  assert.equal(latest.receipts.changes.length, 0)
  assert.notEqual(latest.version, full.version)
})
