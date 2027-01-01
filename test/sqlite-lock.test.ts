import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isSqliteBusy } from '../src/sqlite-lock.ts'
import { calls, launch, waitRun } from './fixture.ts'

async function readLock(dir: string) {
  const reader = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  reader.exec('BEGIN')
  // The provider can receive the body while the host is still committing its send record.
  for (let retries = 0; ; retries++) {
    try {
      reader.exec('SELECT count(*) FROM runs')
      return () => reader.close()
    } catch (error) {
      if (!isSqliteBusy(error) || retries === 10) {
        reader.close()
        throw error
      }
      await delay(1)
    }
  }
}

test('定时事件提交遇读锁先回滚，下次调度只建一项工作', { timeout: 10000 }, async t => {
  const app = await launch()
  t.after(app.close)
  await app.request('/events', { name: '单次', enabled: true, projectId: null, goal: '核查输入',
    trigger: { kind: 'timer', start: new Date().toISOString(), every: null } })
  const release = await readLock(app.dir)
  try {
    await delay(1400)
    assert.equal((await app.request('/events')).history.length, 0)
    assert.equal((await app.request('/tasks')).length, 0)
  } finally { release() }
  for (let n = 0; n < 30 && !(await app.request('/events')).history.length; n++) await delay(100)
  assert.equal((await app.request('/events')).history.length, 1)
  assert.equal((await app.request('/tasks')).length, 1)
})

test('负责人首次回复遇长锁，原执行收尾后不进入自动重发', { timeout: 15000 }, async t => {
  let requests = 0
  const locked = Promise.withResolvers<() => void>()
  const app = await launch(undefined, { async beforeReply() {
    if (++requests === 1) locked.resolve(await readLock(app.dir))
  } })
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', { name: '甲', role: '分析', model: 'scout', provider: 'lab' })
  const input = { agentId, goal: '可独立检查', requestId: crypto.randomUUID() }
  const { runId } = await app.request('/tasks/advance', input)
  const release = await locked.promise
  try {
    await delay(2500)
    const response = await fetch(app.url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: '被锁阻止' }), signal: AbortSignal.timeout(2000) })
    assert.equal(response.status, 503)
  } finally { release() }
  const run = await waitRun(app, runId, r => r.status !== 'running', 5000)
  assert.equal(run.status, 'failed')
  assert.equal(run.supervision?.state, 'blocked')
  assert.equal((await app.request('/tasks/advance', input)).runId, runId)
  assert.equal((await app.request('/tasks')).length, 1)
  assert.equal(requests, 1)
})

test('私聊回信遇长读锁，释放后可以查询，信件不重发', { timeout: 12000 }, async t => {
  let requests = 0
  const locked = Promise.withResolvers<() => void>()
  const app = await launch(undefined, { async beforeReply() {
    if (++requests === 1) locked.resolve(await readLock(app.dir))
  } })
  t.after(app.close)
  const { id: agentId } = await app.request('/agents', { name: '甲', role: '分析', model: 'scout', provider: 'lab' })
  const { id } = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question: '库存快照' })
  await app.request('/mail/' + id + '/wake', {})
  const release = await locked.promise
  try { await delay(3400) } finally { release() }
  for (let n = 0; n < 35; n++) {
    const [mail] = await app.request('/mail')
    if (mail.status !== 'running') {
      assert.equal(mail.status, 'failed')
      assert.equal(requests, 1)
      return
    }
    await delay(80)
  }
  assert.fail('私聊没有收尾')
})

for (const long of [false, true]) {
  test(long ? '读锁超过超时仍可查询，释放后执行明确失败，不重发工具或模型' : '短读锁释放后保留原回复，只投递一次', { timeout: 15000 }, async () => {
    let requests = 0
    const locked = Promise.withResolvers<() => void>()
    const app = await launch(undefined, { async beforeReply() {
      if (++requests !== (long ? 2 : 1)) return
      locked.resolve(await readLock(app.dir))
    } })
    let release: (() => void) | undefined
    let id: string
    try {
      const { id: agentId } = await app.request('/agents', { name: '甲', role: '分析', model: 'scout', provider: 'lab' })
      await app.request('/tasks', { goal: long ? '核查输入' : '可独立检查' })
      const input = { agentId, requestId: crypto.randomUUID(), collaborate: long }
      id = (await app.request('/tasks/1/runs', input)).id
      release = await Promise.race([locked.promise, delay(6000, undefined, { ref: false }).then(() => assert.fail('未收到预期请求'))])
      if (long) {
        await delay(1200)
        const desk = await fetch(app.url + '/api/desk', { signal: AbortSignal.timeout(750) })
        assert.equal(desk.status, 200)
        assert.equal((await app.request('/tasks'))[0].runs[0].status, 'running')
      } else await delay(100)
      release()
      release = undefined
      const run = await waitRun(app, id, r => r.status !== 'running', 5000)
      assert.ok(run.endedAt)
      if (long) {
        assert.equal(run.status, 'failed')
        assert.match(run.error!, /locked|锁/)
        const report = await app.request(`/runs/${id}/report`)
        assert.deepEqual(report.events.map((e: { tool: string }) => e.tool), ['ask_human'])
      } else {
        assert.equal(run.status, 'succeeded')
        assert.equal(run.output, '已核实可用')
        assert.equal(run.promptDeliveryState, 'received')
        const report = await app.request(`/runs/${id}/report`)
        assert.deepEqual(report.events.map((e: { tool: string }) => e.tool), ['submit_delivery'])
      }
      assert.equal((await app.request('/tasks/1/runs', input)).id, id)
      assert.equal(calls(app.dir).length, 1)
      assert.equal(requests, 2)
    } finally {
      release?.()
      await app.close()
    }
    if (!long) return

    // Inspect the closed board before a restart can reconcile unfinished attempts.
    using db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
    const attempts = db.prepare(`SELECT status, state, sentAt, endedAt FROM outbound_attempts
      WHERE kind='run' AND owner=? ORDER BY rowid`).all(id)
    assert.deepEqual(attempts.map(a => a.status), [200, 200])
    const [first, second] = attempts
    assert.equal(first.state, 'finished')
    assert.ok(second.state === 'unknown' || second.state === 'finished')
    for (const attempt of attempts) {
      assert.ok(attempt.sentAt)
      if (attempt.state === 'unknown') assert.equal(attempt.endedAt, null)
      else assert.ok(attempt.endedAt)
    }
    const row = db.prepare("SELECT sample FROM usage_samples WHERE kind='run' AND source=?").get(id)
    assert.ok(row)
    const sample = JSON.parse(String(row.sample))
    assert.equal(sample.finished, true)
    assert.equal(sample.missing, 2)
    assert.equal(sample.reported, 0)
    assert.equal(sample.priced, 0)
    assert.ok(sample.replies === 1 || (second.state === 'finished' && sample.replies === 2))
  })
}
