import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { managedFetch } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'

const run = { kind: 'run', id: 'job' } as const
const mail = { kind: 'mail', id: 7 } as const
const direct = { mode: 'direct' } as const

async function provider(t: TestContext, handle: RequestListener) {
  const server = createServer(handle).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function studio(t: TestContext, path = ':memory:') {
  const previous = process.env.SWITCHBOARD_MODEL_LIMIT
  process.env.SWITCHBOARD_MODEL_LIMIT = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.SWITCHBOARD_MODEL_LIMIT
    else process.env.SWITCHBOARD_MODEL_LIMIT = previous
  })
  const db = new DatabaseSync(path)
  t.after(() => { if (db.isOpen) db.close() })
  return db
}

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
