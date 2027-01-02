import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { Agent, fetch } from 'undici'
import { outbound } from '../../src/outbound.ts'
import { serve } from '../../test/fixture.ts'
import { armBudget, readBudget, stopTrial, trialPreload } from './limit.ts'

function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'order-budget-test-'))
  t.after(() => rmSync(dir, { recursive: true }))
  return dir
}

async function withLedger(t: TestContext, deadline: number, maxAttempts: number) {
  const dir = mkdtempSync(join(tmpdir(), 'order-budget-test-'))
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  const ledger = outbound(db)
  const limit = { deadline, maxAttempts }
  armBudget(dir, limit)
  let hits = 0
  const server = createServer((_req, res) => { hits++; res.end('local') }).listen(0, '127.0.0.1')
  const dispatcher = new Agent()
  t.after(async () => {
    await dispatcher.destroy()
    await server[Symbol.asyncDispose]()
    db.close()
    rmSync(dir, { recursive: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const request = async (id: number) => (await fetch(`http://127.0.0.1:${address.port}`, {
    method: 'POST', dispatcher: ledger.route(dispatcher, { kind: 'run', id }),
  })).text()
  return { request, hits: () => hits, budget: () => readBudget(dir, limit) }
}

test('私库硬预算在 HTTP 之前拦截并行竞争，计数不超过上限', async t => {
  const trial = await withLedger(t, Date.now() + 15000, 2)
  const outcomes = await Promise.allSettled([1, 2, 3, 4].map(trial.request))
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 2)
  for (const result of outcomes) if (result.status === 'rejected') assert.match(String(result.reason.cause), /attempt budget exhausted/)
  assert.equal(trial.hits(), 2)
  assert.partialDeepStrictEqual(trial.budget(), { maxAttempts: 2, attempts: 2 })
})

test('墙钟到期时不开始新的 HTTP 尝试', async t => {
  const trial = await withLedger(t, Date.now() - 1, 10)
  await assert.rejects(trial.request(1), error => error instanceof Error && /order trial deadline/.test(String(error.cause)))
  assert.equal(trial.hits(), 0)
  assert.equal(trial.budget().attempts, 0)
})

test('试验用正常接口停止工作，并关闭临时服务', { timeout: 15000 }, async t => {
  const dir = temporary(t)
  const limit = { deadline: Date.now() + 10_000, maxAttempts: 1 }
  const app = await serve(dir, join(dir, 'empty-pi'), true, false, undefined, trialPreload('codebuddy/glm-5.3-flash', limit))
  try {
    armBudget(dir, limit)
    const { id } = await app.request('/tasks', { goal: '离线停止探针' })
    await stopTrial(app.url, id)
    const [task] = await app.request('/tasks')
    assert.ok(task.canceledAt)
    assert.deepEqual(task.runs, [])
  } finally { await app.close() }
  assert.equal(readBudget(dir, limit).attempts, 0)
  await assert.rejects(fetch(app.url))
})

test('服务长于收尾时间仍会实际退出', { timeout: 15000 }, async t => {
  const dir = temporary(t)
  const limit = { deadline: Date.now() - 6000, maxAttempts: 1 }
  const app = await serve(dir, join(dir, 'empty-pi'), true, false, undefined, trialPreload('codebuddy/glm-5.3-flash', limit))
  try {
    await assert.rejects(new Promise<void>((resolve, reject) => {
      const signal = AbortSignal.timeout(7000)
      const poll = setInterval(() => {
        void fetch(app.url, { signal }).catch(reject)
      }, 200)
      signal.addEventListener('abort', () => { clearInterval(poll); resolve() }, { once: true })
      t.after(() => clearInterval(poll))
    }), TypeError)
  } finally { await assert.rejects(app.close(), /异常退出 124/) }
})
