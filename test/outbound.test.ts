import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { managedFetch, sessionRuntime, withManagedNetwork } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'
import { isSqliteBusy } from '../src/sqlite-lock.ts'

const run = { kind: 'run', id: 'job' } as const
const mail = { kind: 'mail', id: 7 } as const
const direct = { mode: 'direct' } as const

async function provider(t: TestContext, handle: RequestListener) {
  const server = createServer(handle).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function studio(t: TestContext, path = ':memory:', limit = 1) {
  const previous = process.env.SWITCHBOARD_MODEL_LIMIT
  process.env.SWITCHBOARD_MODEL_LIMIT = String(limit)
  t.after(() => {
    if (previous === undefined) delete process.env.SWITCHBOARD_MODEL_LIMIT
    else process.env.SWITCHBOARD_MODEL_LIMIT = previous
  })
  const db = new DatabaseSync(path)
  t.after(() => { if (db.isOpen) db.close() })
  return db
}

test('一个名额在准备、一个已发送，实际请求结束即可借闲；未派发退出不记出口尝试', { timeout: 6000 }, async t => {
  const db = studio(t, ':memory:', 2)
  const ledger = outbound(db)
  const release = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<void>()
  const requests: string[] = []
  const source = await provider(t, async (req, res) => {
    req.resume()
    requests.push(req.url!)
    arrived.resolve()
    if (req.url === '/live') await release.promise
    res.end('ok')
  })
  const signal = AbortSignal.timeout(4500)
  const live = managedFetch(db, mail, direct, source + '/live', { method: 'POST', signal })
  await arrived.promise
  const next = { kind: 'run', id: 'next' } as const
  ledger.reserve(source, run)
  const ready = ledger.admit(source, next, signal)
  assert.ok(ready)
  assert.deepEqual(ledger.report(next), [])
  release.resolve()
  assert.equal(await (await live).text(), 'ok')
  await ready
  assert.equal(ledger.admit(source, next, signal), undefined)
  ledger.reserve(source, next)
  assert.equal(await (await managedFetch(db, next, direct, source + '/next', { method: 'POST', signal })).text(), 'ok')
  ledger.cancelAdmission(run)
  assert.deepEqual(ledger.report(run), [])
  assert.deepEqual(ledger.history(next).map(r => r.state), ['finished'])
  assert.deepEqual(requests, ['/live', '/next'])
})

test('原生 Pi 同次调用内重试；图像与后台分类分别按服务端收到的请求记账', { timeout: 10000 }, async t => {
  const db = studio(t)
  const observed: string[] = []
  const url = await provider(t, async (req, res) => {
    observed.push(req.url!)
    const input = await json(req) as { content: string }
    if (req.url === '/tokenize') {
      const tokens = input.content === '\n' ? [0] : [0, input.content.endsWith('Yes') ? 1 : 2]
      return res.end(JSON.stringify({ tokens }))
    }
    if (req.url === '/apply-template') return res.end(JSON.stringify({ prompt: 'probe' }))
    if (req.url === '/completion') return res.end(JSON.stringify({ completion_probabilities: [
      { top_logprobs: [{ id: 1, logprob: -1 }, { id: 2, logprob: -2 }] },
    ] }))
    if (observed.length === 1) return res.writeHead(503, { 'retry-after-ms': '10' }).end('busy')
    if (req.url === '/images') return res.end(JSON.stringify({ data: [{ b64_json: 'YWJj', media_type: 'image/png' }] }))
    if (req.url !== '/chat/completions') return res.writeHead(400).end('unsupported')
    res.writeHead(200, { 'content-type': 'text/event-stream',
      'x-ratelimit-remaining-requests': '-1', 'x-ratelimit-reset-requests': 'secret-marker' })
    const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'probe',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  const runtime = await sessionRuntime(direct, db, run)
  t.after(() => runtime.dispose())
  const common = { name: 'loopback', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
  runtime.registerProvider('outbound-test', { baseUrl: url, apiKey: 'loopback-only', models: [
    { ...common, id: 'probe', input: ['text'], reasoning: false, contextWindow: 10000, maxTokens: 20, api: 'openai-completions' },
    { ...common, id: 'picture', input: ['text'], type: 'image', output: ['image'], api: 'openrouter-images' },
    { ...common, id: 'review', input: ['text'], type: 'classifier', contextWindow: 10000, api: 'llama-cpp-classify' },
  ] })
  const model = runtime.getModel('outbound-test', 'probe')!
  assert.equal(model.baseUrl, url)
  const result = await runtime.completeSimple(model, { messages: [{ role: 'user', content: 'probe', timestamp: 1 }] }, { maxRetries: 1 })
  assert.equal(result.stopReason, 'stop', result.errorMessage)
  const [first, second] = outbound(db).report(run)
  assert.deepEqual(observed, ['/chat/completions', '/chat/completions'])
  assert.deepEqual([first.status, second.status], [503, 200])
  assert.equal(first.requestId, second.requestId)
  assert.notEqual(first.attemptId, second.attemptId)
  assert.equal(second.reset, null)
  assert.equal(second.remaining, null)
  const [image] = await runtime.getAvailableOfType('image', 'outbound-test')
  assert.equal(image.baseUrl, url)
  const output = await runtime.generateImages(image, { input: [{ type: 'text', text: 'probe' }] })
  assert.equal(output.stopReason, 'stop', output.errorMessage)
  assert.equal(observed[2], '/images')
  const [classifier] = await runtime.getAvailableOfType('classifier', 'outbound-test')
  assert.equal(classifier.baseUrl, url)
  const review = await runtime.classify(classifier, { state: { probe: true },
    questions: { known: { type: 'bool', instructions: 'known?', criteria: { true: 'yes', false: 'no' } } } })
  assert.equal(review.stopReason, 'stop', review.errorMessage)
  assert.equal(observed.at(-1), '/completion')
  const rows = outbound(db).history(run)
  assert.deepEqual(rows.map(r => r.status), observed.map((_, i) => i === 0 ? 503 : 200))
  assert.equal(new Set(rows.map(r => r.requestId)).size, 3)
})

async function chat(t: TestContext, db: DatabaseSync, baseUrl: string, network: Parameters<typeof sessionRuntime>[0] = direct) {
  const runtime = await sessionRuntime(network, db, run)
  t.after(() => runtime.dispose())
  runtime.registerProvider('terminal-test', { baseUrl, apiKey: 'loopback-only', api: 'openai-completions', models: [
    { id: 'probe', name: 'probe', input: ['text'], reasoning: false, contextWindow: 10000, maxTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] })
  const model = runtime.getModel('terminal-test', 'probe')!
  assert.equal(model.baseUrl, baseUrl)
  return (signal: AbortSignal, maxRetries = 0) => runtime.streamSimple(model,
    { messages: [{ role: 'user', content: 'test', timestamp: 1 }] }, { signal, maxRetries }).result()
}

function ledgerPath(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'board.sqlite')
}

test('Pi 终态写入遇读锁时报告失败，落账后只放行已排队的下一包', { timeout: 5000 }, async t => {
  const path = ledgerPath(t)
  const db = studio(t, path)
  const ledger = outbound(db)
  const finish = Promise.withResolvers<void>()
  const received: string[] = []
  const url = await provider(t, async (req, res) => {
    req.resume()
    received.push(req.url!)
    if (req.url === '/next') return res.end('next')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    await finish.promise
    res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const call = await chat(t, db, url)
  const reply = call(AbortSignal.timeout(3000))
  await t.waitFor(() => assert.equal(ledger.history(run)[0]?.status, 200))
  const next = managedFetch(db, mail, direct, url + '/next', { signal: AbortSignal.timeout(3000) })
  const reader = new DatabaseSync(path, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT count(*) FROM outbound_attempts')
    finish.resolve()
    await assert.rejects(reply, isSqliteBusy)
    assert.equal(ledger.history(run)[0].state, 'sent')
    assert.equal(ledger.history(mail)[0].state, 'waiting')
    assert.deepEqual(received, ['/chat/completions'])
  } finally { reader.close() }
  assert.equal(await (await next).text(), 'next')
  assert.deepEqual(received, ['/chat/completions', '/next'])
  assert.equal(ledger.history(run)[0].state, 'finished')
})

test('回包头遇锁，撤销不补发，重开后仍要核对原请求编号才解除占位', { timeout: 5000 }, async t => {
  const path = ledgerPath(t)
  const db = studio(t, path)
  const ledger = outbound(db)
  const reply = Promise.withResolvers<void>()
  const received: string[] = []
  const url = await provider(t, async (req, res) => {
    req.resume()
    received.push(req.url!)
    await reply.promise
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'still-running' })
    res.end('data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
  })
  const call = await chat(t, db, url)
  const first = call(AbortSignal.timeout(3000))
  await t.waitFor(() => assert.equal(received.length, 1))
  const cancel = new AbortController()
  const queued = managedFetch(db, mail, direct, url + '/cancel', { signal: cancel.signal })
  assert.equal(ledger.history(mail)[0].state, 'waiting')
  const reader = new DatabaseSync(path, { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT count(*) FROM outbound_attempts')
    cancel.abort()
    await assert.rejects(queued, { name: 'AbortError' })
    reply.resolve()
    await assert.rejects(first, isSqliteBusy)
  } finally { reader.close() }
  await t.waitFor(() => {
    assert.equal(ledger.history(run)[0].state, 'unknown')
    assert.equal(ledger.history(mail)[0].state, 'cancelled')
  })
  db.close()
  const reopened = outbound(studio(t, path))
  const [old] = reopened.history(run)
  assert.equal(old.endedAt, null)
  assert.equal(reopened.history(mail)[0].sentAt, null)
  assert.equal(reopened.confirmEnd(old.attemptId, url, 'wrong'), false)
  assert.equal(reopened.confirmEnd(old.attemptId, url, 'still-running'), true)
  assert.deepEqual(received, ['/chat/completions'])
})

test('响应头写锁导致断流，解锁后即使有空位也不重投 SDK 的同次请求', { timeout: 5000 }, async t => {
  const path = ledgerPath(t)
  const db = studio(t, path, 2)
  let received = 0
  const url = await provider(t, (req, res) => {
    req.resume()
    if (++received === 1) {
      const reader = new DatabaseSync(path, { readOnly: true })
      reader.exec('BEGIN; SELECT count(*) FROM outbound_attempts')
      res.once('close', () => reader.close())
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      return
    }
    res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const call = await chat(t, db, url)
  await assert.rejects(call(AbortSignal.timeout(3000), 1), isSqliteBusy)
  assert.equal(received, 1)
  await t.waitFor(() => assert.deepEqual(outbound(db).history(run).map(row => row.state), ['unknown']))
})

for (const status of [504, 200]) {
  test(`HTTP ${status} 已收完但远端仍忙，不放行${status === 504 ? '自动重试' : '未终止 SSE 后的新调用'}`, { timeout: 5000 }, async t => {
    const db = studio(t)
    let busy = false, overlap = false, received = 0
    const url = await provider(t, (req, res) => {
      req.resume()
      received++
      if (busy) overlap = true
      busy = true
      if (status === 504) return res.writeHead(504, { 'retry-after-ms': '10', 'x-request-id': 'running' }).end('timeout')
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'running' })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
    })
    const call = await chat(t, db, url)
    const stop = AbortSignal.timeout(1000)
    const first = await call(stop, status === 504 ? 1 : 0)
    if (status === 200) {
      assert.equal(first.stopReason, 'error')
      await call(AbortSignal.timeout(100))
    }
    assert.equal(overlap, false)
    assert.equal(received, 1)
    const ledger = outbound(db)
    const [attempt, queued] = ledger.history(run)
    assert.equal(attempt.status, status)
    assert.equal(attempt.state, 'unknown')
    assert.equal(attempt.endedAt, null)
    assert.equal(queued.state, 'cancelled')
    assert.equal(queued.sentAt, null)
    assert.equal(attempt.requestId === queued.requestId, status === 504)
    busy = false
    assert.ok(ledger.confirmEnd(attempt.attemptId, url, 'running'))
  })
}

test('Pi 认出的 SSE 终态不依赖 Content-Type 或 HTTP 尾包', { timeout: 5000 }, async t => {
  const db = studio(t)
  let received = 0
  const url = await provider(t, (req, res) => {
    req.resume()
    if (++received === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    } else {
      res.end('data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n')
    }
  })
  const call = await chat(t, db, url)
  assert.equal((await call(AbortSignal.timeout(1500))).stopReason, 'stop')
  assert.equal(outbound(db).history(run)[0].state, 'finished')
  assert.equal((await call(AbortSignal.timeout(500))).stopReason, 'error')
  assert.equal(received, 2)
  assert.equal(outbound(db).history(run)[1].state, 'unknown')
})

for (const status of [407, 429, 202]) {
  test(`HTTP 代理自行返回 ${status}，不把代理拒绝或报头当作提供方凭据`, { timeout: 5000 }, async t => {
    const db = studio(t)
    let received = 0
    const target = await provider(t, (_, res) => { received++; res.writeHead(400).end() })
    const paths: string[] = []
    const proxy = await provider(t, (req, res) => {
      paths.push(req.url!)
      req.resume()
      res.writeHead(status, { 'x-request-id': 'proxy-only', 'x-ratelimit-remaining-requests': '87',
        'x-ratelimit-reset-requests': '9s', 'retry-after': '9999' }).end('proxy')
    })
    const call = await chat(t, db, target, { mode: 'custom', url: proxy, noProxy: '' })
    assert.equal((await call(AbortSignal.timeout(1500))).stopReason, 'error')
    const ledger = outbound(db)
    const [attempt] = ledger.history(run)
    if (status === 407) {
      await call(AbortSignal.timeout(300))
      assert.equal(paths.length, 2)
      assert.equal(attempt.state, 'failed')
      assert.equal(attempt.sentAt, null)
    } else {
      assert.equal(attempt.remaining, null)
      assert.equal(attempt.reset, null)
      if (status === 429) assert.ok(attempt.retryAt && attempt.retryAt <= attempt.endedAt! + 1000)
      if (status === 202) {
        assert.equal(attempt.state, 'unknown')
        assert.equal(ledger.confirmEnd(attempt.attemptId, target, 'proxy-only'), false)
      }
    }
    assert.equal(paths[0], target + '/chat/completions')
    assert.equal(received, 0)
  })
}

test('慢 307 的正文被丢弃也不锁死同源后续调用', { timeout: 5000 }, async t => {
  const db = studio(t)
  const paths: string[] = []
  const url = await provider(t, (req, res) => {
    paths.push(req.url!)
    req.resume()
    if (paths.length === 1) {
      res.writeHead(307, { location: '/redirect' })
      res.write('redirect')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const call = await chat(t, db, url)
  assert.equal((await call(AbortSignal.timeout(1500))).stopReason, 'error')
  assert.equal((await call(AbortSignal.timeout(500))).stopReason, 'stop')
  assert.deepEqual(paths, ['/chat/completions', '/chat/completions'])
  assert.deepEqual(outbound(db).history(run).map(r => [r.status, r.state]), [[307, 'finished'], [200, 'finished']])
})

test('供应商 307 不把生产会话的原文转交给另一个来源', async t => {
  const db = studio(t)
  const accepted: string[] = []
  const destination = await provider(t, (req, res) => { accepted.push(req.url!); res.writeHead(400).end() })
  const source = await provider(t, (_, res) => { res.writeHead(307, { location: destination + '/other' }).end() })
  const runtime = await sessionRuntime(direct, db, run)
  t.after(() => runtime.dispose())
  runtime.registerProvider('redirect-test', { baseUrl: source, apiKey: 'loopback-only', api: 'openai-completions', models: [
    { id: 'probe', name: 'redirect', input: ['text'], reasoning: false, contextWindow: 10000, maxTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] })
  const model = runtime.getModel('redirect-test', 'probe')!
  assert.equal(model.baseUrl, source)
  const reply = await runtime.completeSimple(model, { messages: [{ role: 'user', content: 'private', timestamp: 1 }] }, { maxRetries: 0 })
  assert.equal(reply.stopReason, 'error')
  assert.deepEqual(accepted, [])
  assert.deepEqual(outbound(db).history(run).map(r => r.status), [307])
})

test('明确限制下拒绝独立传输和替换 fetch，不把未见的请求当成已受管', async t => {
  const db = studio(t)
  const runtime = await sessionRuntime(direct, db, run)
  t.after(() => runtime.dispose())
  const model = { id: 'probe', name: 'probe', provider: 'not-registered', api: 'bedrock-converse-stream',
    baseUrl: 'http://127.0.0.1:1', reasoning: false, input: ['text' as const], contextWindow: 1000,
    maxTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
  assert.throws(() => runtime.streamSimple(model, { messages: [] }), /受管/)
  assert.throws(() => runtime.streamSimple({ ...model, api: 'openai-completions' }, { messages: [] },
    { fetch: async () => new Response() }), /受管/)
  assert.deepEqual(outbound(db).history(run), [])
})

test('模型返回首段不腾出名额。私信等到流结束，独立提供方看到的在途峰值为一', async t => {
  const db = studio(t)
  const release = Promise.withResolvers<void>()
  const received: string[] = []
  let active = 0, peak = 0
  const url = await provider(t, async (req, res) => {
    received.push(req.url!)
    peak = Math.max(peak, ++active)
    res.write('first')
    if (req.url === '/work') await release.promise
    active--
    res.end('last')
  })
  const first = await managedFetch(db, run, direct, url + '/work', { method: 'POST' })
  const trial = { kind: 'trial', id: 'trial-1' } as const
  outbound(db).choose = (_, waiting) => waiting.at(-1)!.attemptId
  const last = managedFetch(db, trial, direct, url + '/trial', { method: 'POST' })
  const next = managedFetch(db, mail, direct, url + '/chat', { method: 'POST' })
  await delay(30)
  assert.deepEqual(received, ['/work'])
  assert.equal(outbound(db).history(run)[0].state, 'sent')
  assert.equal(outbound(db).history(mail)[0].state, 'waiting')
  release.resolve()
  assert.equal(await first.text(), 'firstlast')
  assert.equal(await (await next).text(), 'firstlast')
  assert.equal(await (await last).text(), 'firstlast')
  assert.deepEqual(received, ['/work', '/chat', '/trial'])
  assert.equal(peak, 1)
  const [entry] = outbound(db).history(mail)
  assert.equal(entry.state, 'finished')
  assert.equal(entry.source, url)
  assert.equal(entry.status, 200)
  assert.equal(entry.remaining, null)
  assert.equal(entry.reset, null)
  assert.ok(entry.sentAt && entry.endedAt && entry.sentAt >= entry.queuedAt)
})

test('提供方自己中止等待的 fetch，旧请求让位后也不补发', async t => {
  const db = studio(t)
  const observed: string[] = []
  const url = await provider(t, (req, res) => {
    observed.push(req.url!)
    if (req.url === '/busy') res.writeHead(202, { 'x-request-id': 'busy' })
    res.end('reply')
  })
  await (await managedFetch(db, run, direct, url + '/busy', { method: 'POST' })).text()
  const ledger = outbound(db)
  const [old] = ledger.history(run)
  await withManagedNetwork(db, mail, direct, async () => {
    const cancel = new AbortController()
    const pending = fetch(url + '/cancelled', { method: 'POST', signal: cancel.signal })
    assert.equal(ledger.history(mail)[0].state, 'waiting')
    cancel.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(ledger.history(mail)[0].state, 'cancelled')
    assert.ok(ledger.confirmEnd(old.attemptId, url, 'busy'))
    assert.equal(await (await fetch(url + '/allowed', { method: 'POST' })).text(), 'reply')
  })
  assert.deepEqual(observed, ['/busy', '/allowed'])
  assert.equal(ledger.history(mail)[0].sentAt, null)
})

test('HTTP 202 只代表受理，即使响应完整也不证明远端停止', async t => {
  const db = studio(t)
  const url = await provider(t, (_, res) => { res.writeHead(202, { 'x-request-id': 'accepted' }).end('pending') })
  assert.equal(await (await managedFetch(db, run, direct, url, { method: 'POST' })).text(), 'pending')
  const [entry] = outbound(db).history(run)
  assert.equal(entry.state, 'unknown')
  assert.equal(entry.endedAt, null)
  assert.ok(outbound(db).confirmEnd(entry.attemptId, url, 'accepted'))
})

test('429 退避跨重启和别名，仅挡当前来源。余额和刷新只认提供方信号', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'board.sqlite')
  const db = studio(t, path)
  const arrivals: { path: string; time: number }[] = []
  const a = await provider(t, (req, res) => {
    arrivals.push({ path: req.url!, time: Date.now() })
    if (req.url === '/v1') res.writeHead(429, { 'retry-after': '1',
      'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '2m10s' })
    res.end('a')
  })
  const b = await provider(t, (req, res) => {
    arrivals.push({ path: req.url!, time: Date.now() })
    res.end('b')
  })
  await (await managedFetch(db, run, direct, a + '/v1', { method: 'POST' })).text()
  db.close()
  const reopened = studio(t, path)
  const delayed = managedFetch(reopened, mail, direct, a + '/alias', { method: 'POST' })
  assert.equal(await (await managedFetch(reopened, run, direct, b + '/other', { method: 'POST' })).text(), 'b')
  assert.equal(await (await delayed).text(), 'a')
  assert.deepEqual(arrivals.map(r => r.path), ['/v1', '/other', '/alias'])
  assert.ok(arrivals[2].time >= arrivals[0].time + 1000)
  const [first, other] = outbound(reopened).history(run)
  assert.equal(first.status, 429)
  assert.equal(first.remaining, 0)
  assert.equal(first.reset, '2m10s')
  assert.ok(first.retryAt && arrivals[2].time >= first.retryAt)
  assert.equal(other.remaining, null)
  assert.equal(other.retryAt, null)
})

test('停止并重开后，未知仍占容量。排队可撤销，只有提供方核对终止后才放行', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'board.sqlite')
  const db = studio(t, path)
  const disconnected = Promise.withResolvers<void>()
  let active = 0, peak = 0, calls = 0
  const url = await provider(t, (req, res) => {
    calls++
    peak = Math.max(peak, ++active)
    if (req.url === '/old') {
      res.setHeader('x-request-id', 'remote-1')
      res.on('close', () => disconnected.resolve())
      res.write('running')
    } else { active--; res.end('done') }
  })
  const stop = new AbortController()
  const old = await managedFetch(db, run, direct, url + '/old', { method: 'POST', signal: stop.signal })
  stop.abort()
  await assert.rejects(old.text(), { name: 'AbortError' })
  await disconnected.promise
  db.close()
  const reopened = studio(t, path)
  const ledger = outbound(reopened)
  const [first] = ledger.history(run)
  assert.equal(first.state, 'unknown')
  assert.equal(first.endedAt, null)
  const remove = new AbortController()
  const waiting = managedFetch(reopened, mail, direct, url + '/new', { method: 'POST', signal: remove.signal })
  remove.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(ledger.history(mail)[0].state, 'cancelled')
  assert.equal(ledger.history(mail)[0].sentAt, null)
  const next = managedFetch(reopened, mail, direct, url + '/repeat', { method: 'POST' })
  await delay(30)
  assert.equal(calls, 1)
  assert.equal(ledger.confirmEnd(first.attemptId, url, 'wrong'), false)
  active--
  assert.equal(ledger.confirmEnd(first.attemptId, url, 'remote-1'), true)
  assert.equal(ledger.confirmEnd(first.attemptId, url, 'remote-1'), false)
  assert.equal(await (await next).text(), 'done')
  assert.equal(calls, 2)
  assert.equal(peak, 1)
})
