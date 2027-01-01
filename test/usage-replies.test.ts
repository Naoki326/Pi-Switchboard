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

const cases = [
  { name: 'HTTP 429', status: 'failed', content: null, finish: null },
  { name: '输出前停止', status: 'stopped', content: null, finish: null },
  { name: '流式输出中停止', status: 'stopped', content: '正在整理', finish: null },
  { name: '流式输出中报错', status: 'failed', content: '正在整理', finish: 'network_error' },
  { name: '仅返回空白', status: 'failed', content: '  \n', finish: 'stop' },
]

for (const { name, status, content, finish } of cases) test(`私聊${name}，保留出口和用量但不计模型回复`, { timeout: 15000 }, async t => {
  const received = Promise.withResolvers<void>()
  const requests: unknown[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req))
    received.resolve()
    if (content !== null) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = { id: 'local', object: 'chat.completion.chunk', created: 1, model: 'probe',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: finish }],
        usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      if (finish) res.end('data: [DONE]\n\n')
    } else if (status === 'failed') {
      res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false',
        'retry-after': '30', 'x-ratelimit-remaining-requests': '0' }).end(JSON.stringify({ error: { message: '请求过多' } }))
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const dir = temporaryRoot('usage-replies-')
  const config = join(dir, 'pi-config')
  mkdirSync(config)
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab: {
    api: 'openai-completions', baseUrl, apiKey: 'loopback',
    models: [{ id: 'probe', cost: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }))
  const app = await serve(dir, config, true)
  t.after(async () => {
    try { await app.close() } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  })
  const { id: agentId } = await app.request('/agents', { name: '核对员', role: '核实材料', provider: 'lab', model: 'probe' })
  const { id } = await app.request('/mail', { agentId, requestId: 'probe', question: '请核对报价' })
  await app.request(`/mail/${id}/wake`, {})
  await received.promise
  if (status === 'stopped') {
    if (content !== null) await t.waitFor(async () => {
      assert.equal((await app.request(`/live/mail/${id}`)).text, content)
    }, { timeout: 5000 })
    await app.request(`/mail/${id}/stop`, {})
  }
  await t.waitFor(async () => {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    assert.equal(mail.status, status, mail.error ?? undefined)
    assert.ok(!mail.answer)
  }, { timeout: 8000 })
  const report: UsageReport = await app.request(`/usage/mail/${id}`)
  assert.equal(requests.length, 1)
  assert.match(JSON.stringify(requests[0]), /请核对报价/)
  assert.equal(report.requests.length, 1)
  const [attempt] = report.requests
  if (status === 'stopped') assert.equal(attempt.state, 'unknown')
  else if (content === null) {
    assert.equal(attempt.status, 429)
    assert.equal(attempt.remaining, 0)
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    assert.equal(mail.error, '请求受限（429）。请查看本次用量统计。')
  }
  assert.equal(report.single.recorded, 1)
  assert.equal(report.single.total, content === null ? null : 107)
  assert.equal(report.single.cost, content === null ? null : 0.001)
  assert.equal(report.single.partial, content === null)
  assert.equal(report.single.replies, 0)
  assert.equal(report.session?.replies, 0)
})
