import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ownerReading } from '../src/control-host.ts'
import { ownerView, ownerWindow } from '../src/owner-view.ts'
import { ownerSummary } from '../src/owner-summary.ts'
import { times } from './owner-dialog.ts'
import { replayBatch, replayLab } from './owner-receipt-fixture.ts'

const binding = { taskId: 7, agentId: 1, cycle: 0, transferId: 1 }
test('无工具首答分别提供执行、已核业务、缺口和例外，不把空执行当交件', async t => {
  const { app, post } = await replayLab()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const window = ownerWindow('近三天', Date.parse(times[0]))
  const read = () => ownerReading(db, binding, 'mail:1', window)
  const before = read()
  assert.match(before.text, /业务凭据未接入/)
  assert.doesNotMatch(before.text, /通过 258|912 份|26\/62/)
  await post(app.url, replayBatch(true))
  assert.throws(() => before.page({ category: 'receipts' }), /变化/)
  const { text, page } = read()
  assert.ok(Buffer.byteLength(text) <= 4096)
  for (const needle of ['993 次','本人署名成功 504','本人 492','成员4 405','通过 258','采纳 26/62','连续至 55','回件 5','未占用 1','已占用但结果未知 1','不足三天']) assert.ok(text.includes(needle), needle)
  for (const n of [82,120,121,124,132,138,175,212,249,265,267,279,303,309]) assert.ok(text.includes(String(n)))
  const first = page({ category: 'receipts', kind: '编审', status: '通过' })
  assert.equal(first.total, 258)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 4096)
  const view = ownerView(db, 7, window)
  view.facts.goal = '很长的工作标题📝'.repeat(1000)
  view.native.waiting = Array.from({ length: 1000 }, (_,i) => ({ taskId: 8, text: '验'.repeat(96), ref: 'board:' + i }))
  const limited = ownerSummary(view)
  assert.ok(Buffer.byteLength(limited.text) <= 4096)
  assert.match(JSON.parse(limited.text).footer, /省略/)
  t.diagnostic(JSON.stringify({ bytes: Buffer.byteLength(text), largeBytes: Buffer.byteLength(limited.text), sample: JSON.parse(text) }))
})
