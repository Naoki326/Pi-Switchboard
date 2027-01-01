import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { test } from 'node:test'
import type { Mail } from '../src/mail.ts'
import type { UsageReport } from '../src/usage.ts'
import { serve, temporaryRoot } from './fixture.ts'

for (const outcome of ['429', 'stop']) test(`私聊 ${outcome} 未收到回答，保留出口尝试而不计模型回复`, { timeout: 15000 }, async t => {
  const received = Promise.withResolvers<void>()
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req))
    received.resolve()
    if (outcome === '429') res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false',
      'retry-after': '30', 'x-ratelimit-remaining-requests': '0' }).end(JSON.stringify({ error: { message: '请求过多' } }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const dir = temporaryRoot('usage-replies-')
  const config = join(dir, 'pi-config')
  mkdirSync(config)
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab: {
    api: 'openai-completions', baseUrl, apiKey: 'loopback', models: [{ id: 'probe' }],
  } } }))
  const app = await serve(dir, config, true)
  t.after(async () => {
    try { await app.close() } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  })
  const { id: agentId } = await app.request('/agents', { name: '核对员', role: '核实材料', provider: 'lab', model: 'probe' })
  const { id } = await app.request('/mail', { agentId, requestId: 'probe', question: '请核对报价' })
  await app.request(`/mail/${id}/wake`, {})
  await received.promise
  if (outcome === 'stop') await app.request(`/mail/${id}/stop`, {})
  await t.waitFor(async () => {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    assert.equal(mail.status, outcome === 'stop' ? 'stopped' : 'failed', mail.error ?? undefined)
    assert.ok(!mail.answer)
  }, { timeout: 8000 })
  const report: UsageReport = await app.request(`/usage/mail/${id}`)
  assert.equal(requests.length, 1)
  assert.match(JSON.stringify(requests[0]), /请核对报价/)
  assert.equal(report.requests.length, 1)
  const [attempt] = report.requests
  if (outcome === '429') {
    assert.equal(attempt.status, 429)
    assert.equal(attempt.remaining, 0)
  } else assert.equal(attempt.state, 'unknown')
  assert.equal(report.single.recorded, 1)
  assert.equal(report.single.total, null)
  assert.equal(report.single.cost, null)
  assert.equal(report.single.partial, true)
  assert.equal(report.single.replies, 0)
  assert.equal(report.session?.replies, 0)
})
