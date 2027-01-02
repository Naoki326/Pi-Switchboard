import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { sessionRuntime } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'

test('远端收包后返回 504，即使还有同源名额也不自动重发', { timeout: 6000 }, async t => {
  const requests: string[] = []
  const provider = createServer(async (req, res) => {
    requests.push(await text(req))
    if (requests.length === 1) {
      res.writeHead(504, { 'retry-after-ms': '10', 'x-request-id': 'still-running' }).end('gateway timeout')
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"duplicate"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    }
  }).listen(0, '127.0.0.1')
  t.after(() => { provider.closeAllConnections(); provider.close() })
  await once(provider, 'listening')
  const origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
  const before = process.env.SWITCHBOARD_MODEL_LIMIT
  process.env.SWITCHBOARD_MODEL_LIMIT = '2'
  const db = new DatabaseSync(':memory:')
  const owner = { kind: 'run', id: 'interrupted' } as const
  let runtime: Awaited<ReturnType<typeof sessionRuntime>> | undefined
  t.after(async () => {
    try { await runtime?.dispose() } finally {
      db.close()
      if (before === undefined) delete process.env.SWITCHBOARD_MODEL_LIMIT
      else process.env.SWITCHBOARD_MODEL_LIMIT = before
    }
  })
  runtime = await sessionRuntime({ mode: 'direct' }, db, owner)
  runtime.registerProvider('loopback', { baseUrl: origin, api: 'openai-completions', apiKey: 'loopback-only', models: [
    { id: 'probe', name: 'probe', input: ['text'], reasoning: false, contextWindow: 10000, maxTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] })
  const model = runtime.getModel('loopback', 'probe')!
  const result = await runtime.streamSimple(model,
    { messages: [{ role: 'user', content: 'execute once', timestamp: 1 }] },
    { signal: AbortSignal.any([t.signal, AbortSignal.timeout(3000)]), maxRetries: 1 }).result()
  const attempts = outbound(db).history(owner)
  assert.equal(requests.length, 1, `回环实际收到 ${requests.length} 次请求；账本：${JSON.stringify(attempts.map(r => [r.status, r.state]))}`)
  assert.equal(result.stopReason, 'error')
  const [sent, ...other] = attempts
  assert.equal(sent.status, 504)
  assert.ok(sent.sentAt)
  assert.equal(sent.state, 'unknown')
  assert.equal(sent.endedAt, null)
  assert.ok(other.every(row => row.sentAt === null && row.state === 'cancelled'))
})
