import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ownerView, ownerWindow } from '../src/owner-view.ts'
import { replayBatch, replayLab } from './owner-receipt-fixture.ts'
import { times } from './owner-dialog.ts'

const cut = Date.parse(times[0])
for (const full of [false, true]) test(`冻结重放：${full ? '另有容量和连续链' : '只有原始凭据'}`, { timeout: 30000 }, async t => {
  const { app, at, post } = await replayLab()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const read = (asOf = cut, task = 7) => ownerView(db, task, { asOf })
  const before = read()
  assert.equal(before.receipts.coverage, 'missing')
  assert.equal(before.facts.counts.total, 993)
  assert.equal(before.period.selfSuccess, 504)
  assert.equal(before.period.failed, 5)
  const hour = ownerWindow('近一小时', cut)
  assert.equal(hour.from, cut - 3600000)
  assert.equal(ownerView(db, 7, hour).period.failed, 3)
  assert.equal(ownerWindow('今天', cut).from, new Date(2027, 0, 1).getTime())
  const batch = replayBatch(full)
  await post(app.url, batch)
  assert.equal((await post(app.url, batch)).inserted, 0)
  const view = read()
  assert.equal(view.receipts.coverage, 'partial')
  assert.deepEqual(view.facts, before.facts)
  const group = (kind: string) => view.receipts.groups.find(g => g.kind === kind)!
  const signed = group('编审').statuses.find(s => s.status === '通过')!
  assert.equal(signed.count, 258)
  assert.equal(group('编审').statuses.find(s => s.status === '隔离')!.count, 14)
  assert.equal(group('技术接入').through, full ? 55 : undefined)
  assert.equal(group('第56项布局').capacity, full ? 62 : undefined)
  assert.equal(group('第56项布局').statuses[0].count, 26)
  assert.equal(view.receipts.current.filter(e => e.exception).length, 16)
  assert.ok(read(cut,16).receipts.current.every(e => e.taskId === 16))
  at(times[1])
  const later = Date.parse(times[1])
  const link = batch.events.find(e => e.position === 52)!
  const alert = batch.events.find(e => e.status === '未占用')!
  await post(app.url, { ...batch, watermark: 3, events: [link, alert].map(e => ({ ...e,
    eventId: `revoke-${e.eventId}`, sequence: 3, at: cut + 2, withdrawn: true })) })
  await post(app.url, { ...batch, watermark: 2, events: [{ ...alert, eventId: 'late', sequence: 2, at: cut + 1 }] })
  assert.deepEqual(read(), view)
  const after = read(later)
  assert.equal(after.receipts.groups.find(g => g.kind === '技术接入')!.through, undefined)
  assert.equal(after.receipts.current.filter(e => e.exception).length, 15)
  assert.equal(after.receipts.changes.filter(e => e.withdrawn).length, 2)
  assert.equal(after.receipts.heads[0].watermark, 3)
})

test('财务导出：等量替换、迁移、同序冲突和迟到更正', { timeout: 30000 }, async t => {
  const { app, at, post } = await replayLab()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const event = { kind: '对账文件', status: '交回', objectId: 'csv', revision: 'v1', sequence: 1, taskId: 8, ref: 'csv:1', eventId: 'file', at: cut - 500 }
  const batch = { source: 'sample', projectId: 1, rootId: 7, watermark: 1, coverage: 'complete' as const, events: [event] }
  await post(app.url, batch)
  const read = (taskId = 7) => ownerView(db, taskId, { asOf: Date.parse(times[1]) }).receipts
  assert.equal(read(8).current[0].revision, 'v1')
  at(times[1])
  const next = { ...event, revision: 'v2', taskId: 9, sequence: 2, eventId: 'replace', ref: 'csv:2' }
  await post(app.url, { ...batch, watermark: 2, events: [next] })
  assert.equal(read(8).current.length, 0)
  assert.equal(read(9).current.length, 1)
  assert.deepEqual(read().current.map(e => e.revision), ['v2'])
  await post(app.url, { ...batch, watermark: 3, events: [{ ...next, eventId: 'conflict', status: '撤回' }] })
  assert.equal(read().coverage, 'conflict')
  assert.equal(read().current.length, 0)
  await post(app.url, { ...batch, watermark: 4, events: [{ ...next, eventId: 'withdraw', sequence: 3, withdrawn: true }] })
  assert.equal(read().coverage, 'complete')
  assert.equal(read().current.length, 0)
  assert.equal(read().changes.length, 4)
})
