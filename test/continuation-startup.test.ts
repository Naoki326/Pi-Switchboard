import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { calls, launch } from './fixture.ts'

// Hold claims, not submissions. Reopen one slot so this probes discovery, not 100 model sessions.
test('100 条就绪请求在重启开放调度后 6 秒内认领首条，未唤醒的收件不参与', { timeout: 30000 }, async t => {
  const first = await launch()
  t.after(() => rmSync(first.dir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(first.dir, 'board.sqlite'))
  t.after(() => db.close())
  try {
    const { id: agentId } = await first.request('/agents', { name: '林深', role: '核对', model: 'scout', provider: 'lab' })
    db.exec(`CREATE TRIGGER no_slot BEFORE UPDATE OF state ON continuations WHEN new.state='claimed'
      BEGIN SELECT raise(ignore); END`)
    for (let i = 0; i <= 100; i++) {
      const { id } = await first.request('/mail', { agentId, requestId: `letter-${i}`, question: `核对第 ${i} 份清单` })
      if (i) await first.request(`/mail/${id}/wake`, {})
    }
    assert.equal(db.prepare("SELECT count(*) n FROM continuations WHERE state='ready'").get()!.n, 100)
    assert.deepEqual(calls(first.dir), [])
  } finally { await first.close() }
  db.exec(`DROP TRIGGER no_slot;
    CREATE TRIGGER one_slot BEFORE UPDATE OF state ON continuations WHEN new.state='claimed'
      AND EXISTS (SELECT 1 FROM continuations WHERE claimedAt IS NOT NULL) BEGIN SELECT raise(ignore); END`)
  const start = Date.now()
  const app = await launch(first.dir)
  try {
    const claim = db.prepare('SELECT mailId,claimedAt FROM continuations WHERE claimedAt IS NOT NULL').get()!
    const elapsed = Date.parse(String(claim.claimedAt)) - start
    t.diagnostic(`含冷启动至首条认领 ${elapsed} ms`)
    assert.ok(elapsed >= 0 && elapsed <= 6000)
    assert.equal(claim.mailId, 2)
    await t.waitFor(async () => assert.equal((await app.request('/mail')).find((m: {id:number}) => m.id === 2).status, 'succeeded'), { timeout: 9000 })
    assert.equal(calls(app.dir).length, 1)
    assert.match(calls(app.dir)[0].input, /核对第 1 份清单/)
    assert.deepEqual(await app.request('/tasks'), [])
  } finally { await app.close() }
})
