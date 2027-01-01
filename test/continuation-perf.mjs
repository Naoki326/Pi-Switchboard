import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch } from './fixture.ts'
import { baseline, oldHost, round } from './continuation-fixture.ts'

if (import.meta.url.endsWith('?observe')) {
  assert.equal(process.env.SWITCHBOARD_LAB, '1')
  const exec = DatabaseSync.prototype.exec
  let last = 0, claimed = 0, from
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql)
    if (sql !== 'COMMIT') return
    const at = performance.now()
    if (!this.prepare("SELECT 1 FROM sqlite_master WHERE name='pending_rounds'").get()) return
    const count = this.prepare("SELECT count(*) n FROM runs WHERE parentRunId IS NOT NULL AND status='succeeded'").get().n
    if (count !== last && count % 2 === 0) from = at
    last = count
    const queue = this.prepare("SELECT 1 FROM sqlite_master WHERE name='continuations'").get()
    const total = this.prepare(queue ? "SELECT count(*) n FROM continuations WHERE kind='round' AND claimedAt IS NOT NULL" :
      'SELECT count(*) n FROM runs WHERE resumedFrom IS NOT NULL').get().n
    if (total > claimed) {
      assert.equal(total, claimed + 1)
      assert.ok(from)
      appendFileSync(join(process.env.SWITCHBOARD_DIR, 'latency'), `${at - from}\n`)
      claimed = total
      from = undefined
    }
  }
} else {
  const old = await oldHost()
  const sides = []
  try {
    for (const boot of [old.launch, launch]) {
      const app = await boot(undefined, { preload: new URL('?observe', import.meta.url) })
      sides.push({ app, elapsed: [] })
    }
    for (let id = 1; id <= 31; id++) for (const { app, elapsed } of sides) {
      const start = performance.now()
      const root = await round(app)
      for (;;) {
        assert.ok(performance.now() - start < 15000, '未等到负责人接续')
        await delay(80)
        const task = (await app.request('/tasks')).find(t => t.id === id)
        if (task.runs.length < 2 || task.runs[0].status === 'running') continue
        assert.equal(task.runs.length, 2)
        assert.equal(task.runs[0].resumedFrom, root)
        assert.equal(task.runs[0].status, 'succeeded')
        assert.match(task.runs[0].output, /LangGraph/)
        assert.deepEqual(task.reviews.map(r => r.status), ['succeeded', 'succeeded'])
        elapsed.push(performance.now() - start)
        break
      }
    }
    const [base, candidate] = sides.map(({ app, elapsed }) => {
      assert.equal(calls(app.dir).length, 31 * 4)
      const values = readFileSync(join(app.dir, 'latency'), 'utf8').trim().split('\n').map(Number).slice(1)
      assert.equal(values.length, 30)
      const sorted = values.toSorted((a, b) => a - b)
      return { values, elapsed: elapsed.slice(1), min: sorted[0], median: sorted[14], p95: sorted[28], max: sorted[29] }
    })
    const limit = base.p95 * 1.2 + 100
    console.log(JSON.stringify({ node: process.version, platform: process.platform, baseline, base, candidate, limit }))
    assert.ok(candidate.p95 <= limit)
  } finally {
    for (const { app } of sides) {
      await app.close()
      rmSync(app.dir, { recursive: true, force: true })
    }
    old.cleanup()
  }
}
