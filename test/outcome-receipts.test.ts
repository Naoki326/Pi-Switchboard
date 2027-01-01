import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { mountOutcomeReceipts, readOutcomes, type OutcomeBatch, type OutcomeEvent } from '../src/outcome-receipts.ts'

const source = { source: 'ledger', rootId: 1, projectId: 9, secret: 'local-only' }
const event: OutcomeEvent = { eventId: 'e1', objectId: 'document', revision: 'v1', taskId: 2,
  at: 1000, sequence: 1, ref: 'receipt:r3/7-2', kind: '导出', status: '已提交' }
const batch: OutcomeBatch = { source: 'ledger', rootId: 1, projectId: 9, watermark: 3, coverage: 'partial', events: [event] }

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'outcome-test-'))
  const file = join(dir, 'outcome-sources.json')
  const register = (entries: unknown) => writeFileSync(file, JSON.stringify(entries))
  register([source])
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY, parentTaskId INTEGER, projectId INTEGER);
    INSERT INTO tasks VALUES (1,NULL,9),(2,1,9),(3,1,9),(4,NULL,9),(5,1,10),(6,NULL,NULL),(7,NULL,9);
    CREATE TABLE runs(id TEXT PRIMARY KEY, taskId INTEGER, agentId INTEGER);
    INSERT INTO runs VALUES ('other',4,11),('child',3,11),('old',7,11);
    CREATE TABLE internal_history(runId TEXT PRIMARY KEY, sourceId INTEGER, target INTEGER);
    INSERT INTO internal_history VALUES ('old',7,2)`)
  const app = express()
  mountOutcomeReceipts(app, db, dir, write => {
    db.exec('BEGIN IMMEDIATE')
    try { const result = write(); db.exec('COMMIT'); return result }
    catch (error) { db.exec('ROLLBACK'); throw error }
  })
  app.use((err: {status: number}, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.sendStatus(err.status ?? 500))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => { server.close(); db.close(); rmSync(dir, { recursive: true }) })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/api/outcome-receipts`
  async function post(body: unknown, status = 200, auth = 'Bearer local-only') {
    const response = await fetch(url, { method: 'POST',
      body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Authorization: auth }, signal: AbortSignal.timeout(3000) })
    const text = await response.text()
    assert.equal(response.status, status, text)
    if (response.ok) return JSON.parse(text)
  }
  return { post, register, db, read: (task = 1, asOf = Date.now()) => readOutcomes(db, task, asOf) }
}

test('only the registered source, current project and exact effective task of the run may attest', async t => {
  const { post, register, read, db } = await setup(t)
  await post(batch, 403, 'Bearer wrong')
  await post({ ...batch, source: 'other' }, 403)
  await post({ ...batch, rootId: 4 }, 403)
  await post({ ...batch, projectId: null }, 403)
  for (const change of [{ taskId: 4 }, { taskId: 5 }, { taskId: 6 }, { taskId: 99 }, { runId: 'other' },
    { runId: 'missing' }, { runId: 'child' }, { runId: 'old', actorId: 10 }]) {
    await post({ ...batch, events: [{ ...event, ...change }] }, 403)
  }
  for (const invalid of [[], [source, source], [{ ...source, projectId: 10 }], { source }]) {
    register(invalid)
    await post(batch, 403)
  }
  assert.deepEqual(read(), { events: [], batches: [] })
  register([source])
  await post({ ...batch, events: [{ ...event, runId: 'old', actorId: 11 }] })
  assert.equal(read(2).events[0].runId, 'old')
  assert.deepEqual(read(4), { events: [], batches: [] })
  db.exec('UPDATE tasks SET parentTaskId=4 WHERE id=2')
  for (const task of [1, 2, 4]) assert.equal(read(task).events.length, 0)
  db.exec('UPDATE tasks SET projectId=10 WHERE id=1')
  assert.deepEqual(read(), { events: [], batches: [] })
  await post(batch, 403)
})

test('out-of-order watermarks, same-ms movement and withdrawal keep both time axes and independent declarations', async t => {
  const { post, read } = await setup(t)
  const moved = { ...event, eventId: 'e2', taskId: 3, sequence: 2, ref: 'signed-315/ledger:2180',
    successfulAttempts: 0, group: '核对组', capacity: 20, start: 3, position: 8, batch: 'r3' }
  const withdrawn = { ...moved, eventId: 'e3', sequence: 3, withdrawn: true }
  const { receivedAt } = await post({ ...batch, events: [withdrawn, moved] })
  assert.deepEqual(read(1, receivedAt - 1), { events: [], batches: [] })
  await post({ ...batch, watermark: 1, events: [event, { ...event, at: receivedAt + 60000, eventId: 'future' }] })
  const { events, batches } = read()
  assert.deepEqual(batches.map(b => b.watermark), [1, 3])
  assert.deepEqual(events.map(e => e.eventId), ['e1', 'e2', 'e3'])
  assert.deepEqual(events[1], { ...moved, ...batches[1] })
  assert.equal(events[0].successfulAttempts, undefined)
  assert.equal(events[0].group, undefined)
  assert.equal(events[2].withdrawn, true)
  assert.deepEqual(read(2).events.map(e => e.eventId), ['e1'])
  assert.deepEqual(read(3).events.map(e => e.eventId), ['e2', 'e3'])
})

test('distinct complete empty batch on independent work is not missing evidence', async t => {
  const { post, read, register } = await setup(t)
  register([{ ...source, rootId: 6, projectId: null }])
  const empty = { ...batch, rootId: 6, projectId: null, coverage: 'complete', events: [] }
  const result = await post(empty)
  assert.deepEqual(await post(empty), result)
  assert.deepEqual(read(6), { events: [], batches: [{ source: 'ledger', rootId: 6, projectId: null,
    watermark: 3, coverage: 'complete', receivedAt: result.receivedAt }] })
  assert.deepEqual(read(), { events: [], batches: [] })
})

test('canonical replay adds no rows and every conflict rolls back the whole batch', async t => {
  const { post, read } = await setup(t)
  const second = { ...event, eventId: 'second', revision: 'v2' }
  const first = await post({ ...batch, events: [event, second, event] })
  assert.equal(first.inserted, 2)
  const before = read()
  const reordered = Object.fromEntries(Object.entries(event).reverse())
  assert.deepEqual(await post({ ...batch, events: [second, reordered] }), { ...first, inserted: 0 })
  await post({ ...batch, coverage: 'complete' }, 409)
  await post({ ...batch, watermark: 4, events: [{ ...event, eventId: 'new' }, { ...event, sequence: 9 }] }, 409)
  await post({ ...batch, watermark: 4, events: [event, { ...event, revision: 'v3' }] }, 409)
  assert.deepEqual(read(), before)
  assert.equal((await post({ ...batch, watermark: 4 })).inserted, 0)
  assert.equal(read().batches.length, 2)
  assert.deepEqual(read().events, before.events)
})

test('reject instructions, paths, unbounded metadata and invalid numbers; allow a 400-event batch over 100 KiB', async t => {
  const { post, read } = await setup(t)
  for (const ref of ['/tmp/report', '../secret', './file', 'dir/file', 'file:../x', 'C:/x', 'dir\\file', 'https://host/a', 'run.sh']) {
    await post({ ...batch, events: [{ ...event, ref }] }, 400)
  }
  for (const bad of [{ instruction: '启动工作' }, { group: 'x'.repeat(49) }, { kind: 'a\nb' }, { at: -1 },
    { successfulAttempts: -1 }, { sequence: 1.5 }, { capacity: 2 ** 53 }, { withdrawn: 1 }]) {
    await post({ ...batch, events: [{ ...event, ...bad }] }, 400)
  }
  await post({ ...batch, path: '/tmp' }, 400)
  await post({ ...batch, text: 'a'.repeat(1024 * 1024) }, 413)
  const events = Array.from({ length: 400 }, (_, n) => ({ ...event, objectId: 'a'.repeat(120) + n, eventId: 'id-' + n }))
  await post({ ...batch, events: [...events, event] }, 400)
  assert.deepEqual(read(), { events: [], batches: [] })
  assert.equal((await post({ ...batch, events })).inserted, 400)
  assert.equal(read().events.length, 400)
})
