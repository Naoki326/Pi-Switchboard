import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { managedFetch } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

function issuer(directory: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    binding: { directory, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
    publish(source: string, token: string, ref: string, state = 'finished') {
      const payload = JSON.stringify(['switchboard.outbound.v1', source, token, ref, state])
      writeFileSync(join(directory, `${token}.sig`), sign(null, Buffer.from(payload), privateKey))
    },
  }
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await delay(30)
  }
  assert.fail('等待工作台状态超时')
}

for (const shared of [false, true]) test(`来源占满及重启后远端未知都让出${shared ? '独占设备' : '唯一工位'}，核实终止才接续`, { timeout: 25000 }, async t => {
  const dir = temporaryRoot('source-full-')
  const signer = issuer(dir)
  const arrivals: string[] = []
  let token = ''
  async function listen(name: string) {
    const server = createServer((req, res) => {
      req.resume()
      arrivals.push(name)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': `remote-${arrivals.length}` })
      if (arrivals.length === 1) {
        token = String(req.headers['x-switchboard-attempt'])
        return res.write(': running\n\n')
      }
      const choices = [{ index: 0, delta: { role: 'assistant', content: name }, finish_reason: 'stop' }]
      res.end(`data: ${JSON.stringify({ object: 'chat.completion.chunk', model: name, choices })}\n\ndata: [DONE]\n\n`)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); server.close() })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const source = await listen('A')
  const models = [{ id: 'A' }, { id: 'B', baseUrl: await listen('B') + '/v1' }]
  const agentDir = join(dir, 'agent')
  mkdirSync(agentDir)
  const lab = { api: 'openai-completions', baseUrl: source + '/v1', apiKey: 'loopback-only', models }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const env = { SWITCHBOARD_SLOTS: shared ? '2' : '1', SWITCHBOARD_MODEL_LIMIT: '1',
    SWITCHBOARD_MODEL_RECEIPTS: JSON.stringify([{ source, ...signer.binding }]) }
  const preload = new URL('data:text/javascript,' + encodeURIComponent(`Object.assign(process.env, ${JSON.stringify(env)})`))
  const open = () => serve(dir, agentDir, true, false, undefined, preload)
  let app = await open()
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const { id } of models) await app.request('/agents', { name: id, role: '核对', provider: 'lab', model: id })
  const { id } = await app.request('/mail', { agentId: 1, requestId: 'first', question: '长请求' })
  await app.request(`/mail/${id}/wake`, {})
  const first = async () => (await app.request(`/usage/mail/${id}`)).requests[0]
  await until(async () => (await first())?.status === 200)
  const start = async (agentId: number, goal: string) => {
    const task = await app.request('/tasks', { goal })
    return (await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: goal, exclusive: shared ? ['录音室'] : undefined })).id
  }
  const usage = async (run: string) => (await app.request(`/usage/run/${run}`)).requests
  const pair = async (phase: string) => {
    const a = await start(1, phase + '甲')
    await waitRun(app, a, run => !!run.modelQueued)
    const b = await start(2, phase + '乙')
    await waitRun(app, b, run => run.status === 'succeeded', 4500)
    const waiting = await waitRun(app, a, run => !!run.modelQueued)
    assert.equal(waiting.slot?.busy, 0)
    assert.deepEqual((await usage(a)).map((r: { sentAt: number | null }) => r.sentAt), [null])
    return a
  }
  const cancel = await pair('满载')
  await app.request(`/runs/${cancel}/stop`, {})
  await waitRun(app, cancel, run => run.status === 'stopped')
  await app.request(`/mail/${id}/stop`, {})
  await until(async () => (await first()).state === 'unknown')
  await app.close()
  app = await open()
  const next = await pair('重启')
  assert.equal((await first()).state, 'unknown')
  assert.match((await usage(next))[0].recheck, /签名终止凭据/)
  assert.deepEqual(arrivals, ['A', 'B', 'B'])
  signer.publish(source, token, 'remote-1')
  await waitRun(app, next, run => run.status === 'succeeded', 6000)
  assert.equal((await first()).state, 'finished')
  assert.deepEqual((await usage(cancel)).map((r: { state: string }) => r.state), ['cancelled'])
  assert.deepEqual((await usage(next)).map((r: { state: string }) => r.state), ['finished'])
  assert.deepEqual(arrivals, ['A', 'B', 'B', 'A'])
  t.diagnostic(JSON.stringify(arrivals))
})

test('重启后同源私信等独立账本确认旧任务结束，已停止的排队项不补发', { timeout: 20000 }, async t => {
  const dir = temporaryRoot('receipts-')
  const signer = issuer(dir)
  const received: string[] = []
  let running = 0, peak = 0
  const provider = createServer((req, res) => {
    req.resume()
    received.push(String(req.headers['x-switchboard-attempt']))
    peak = Math.max(peak, ++running)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': `remote-${received.length}` })
    if (received.length === 1) return res.write(': running\n\n')
    running--
    const part = { id: 'chatcmpl-next', object: 'chat.completion.chunk', created: 1, model: 'scout',
      choices: [{ index: 0, delta: { role: 'assistant', content: '答复到了' }, finish_reason: 'stop' }] }
    res.end(`data: ${JSON.stringify(part)}\n\ndata: [DONE]\n\n`)
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => { provider.closeAllConnections(); provider.close() })
  const source = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
  const agentDir = join(dir, 'agent')
  mkdirSync(agentDir)
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    lab: { api: 'openai-completions', baseUrl: source + '/v1', apiKey: 'loopback-only', models: [{ id: 'scout' }] },
  } }))
  const env = { SWITCHBOARD_MODEL_LIMIT: '1', SWITCHBOARD_MODEL_RECEIPTS: JSON.stringify([{ source, ...signer.binding }]) }
  const preload = new URL('data:text/javascript,' + encodeURIComponent(`Object.assign(process.env, ${JSON.stringify(env)})`))
  const start = () => serve(dir, agentDir, true, false, undefined, preload)
  let app = await start()
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }) })
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核实', provider: 'lab', model: 'scout' })
  async function send(question: string) {
    const { id } = await app.request('/mail', { agentId, requestId: question, question })
    await app.request(`/mail/${id}/wake`, {})
    return id
  }
  const usage = async (id: number) => (await app.request(`/usage/mail/${id}`)).requests[0]
  const wait = (id: number, state: string) => until(async () => (await usage(id))?.state === state)
  const old = await send('长请求')
  await until(async () => (await usage(old))?.status === 200)
  await app.request(`/mail/${old}/stop`, {})
  await wait(old, 'unknown')
  await app.close()
  app = await start()
  const stopped = await send('停止这次')
  await wait(stopped, 'waiting')
  await app.request(`/mail/${stopped}/stop`, {})
  await wait(stopped, 'cancelled')
  const next = await send('继续咨询')
  await wait(next, 'waiting')
  assert.equal(received.length, 1)
  assert.match((await usage(old)).recheck, /签名终止凭据/)
  assert.match((await usage(next)).recheck, /签名终止凭据/)
  assert.ok(!JSON.stringify(await usage(next)).includes(received[0]))
  running--
  signer.publish(source, received[0], 'remote-1')
  await wait(next, 'finished')
  assert.equal((await usage(old)).state, 'finished')
  assert.equal((await usage(old)).recheck, undefined)
  assert.equal((await usage(stopped)).sentAt, null)
  assert.equal(received.length, 2)
  assert.notEqual(received[0], received[1])
  assert.equal(peak, 1)
  await until(async () => (await app.request('/mail')).some((m: { id: number; answer: string }) => m.id === next && m.answer === '答复到了'))
})

test('重启只凭对应尝试的签名终态归还容量，错源、同号、冲突和运行中均不归还', async t => {
  const dir = temporaryRoot('receipt-scope-')
  const signer = issuer(dir)
  const calls: string[] = []
  const tokens = new Map<string, string>()
  const provider = createServer((req, res) => {
    const id = req.url!.slice(1)
    calls.push(id)
    const token = req.headers['x-switchboard-attempt']
    if (typeof token === 'string') tokens.set(id, token)
    if (id !== 'missing') res.setHeader('x-request-id', id.startsWith('repeat') ? 'same' : id)
    if (id === 'conflict') res.setHeader('request-id', 'different')
    res.writeHead(202, { location: '/status' }).end('{"state":"finished"}')
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const source = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
  const settings = JSON.stringify([{ source, ...signer.binding }])
  const original = process.env
  process.env = { ...original, SWITCHBOARD_MODEL_LIMIT: '20', SWITCHBOARD_MODEL_RECEIPTS: settings }
  const path = join(dir, 'board.sqlite')
  let db = new DatabaseSync(path)
  t.after(() => {
    process.env = original
    if (db.isOpen) db.close()
    provider.closeAllConnections()
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const owner = { kind: 'mail', id: 7 } as const
  const ids = ['running', 'missing', 'conflict', 'repeatA', 'repeatB', 'wrongSource', 'wrongRef', 'replay', 'forged', 'absent', 'valid']
  for (const id of ids) {
    const response = await managedFetch(db, owner, { mode: 'direct' }, `${source}/${id}`, { method: 'POST' })
    await response.text()
  }
  assert.equal(new Set(tokens.values()).size, ids.length)
  db.close()
  const token = (id: string) => tokens.get(id)!
  signer.publish(source, token('running'), 'running', 'running')
  signer.publish(source, token('missing'), 'missing')
  signer.publish(source, token('conflict'), 'conflict')
  signer.publish(source, token('repeatA'), 'same')
  signer.publish('http://127.0.0.1:1', token('wrongSource'), 'wrongSource')
  signer.publish(source, token('wrongRef'), 'other')
  signer.publish(source, token('valid'), 'valid')
  copyFileSync(join(dir, `${token('valid')}.sig`), join(dir, `${token('replay')}.sig`))
  issuer(dir).publish(source, token('forged'), 'forged')
  db = new DatabaseSync(path)
  const report = () => outbound(db).report(owner)
  await until(async () => report().at(-1)?.state === 'finished')
  const rows = report()
  assert.deepEqual(ids.filter((_, i) => rows[i].state === 'finished'), ['valid'])
  assert.deepEqual(calls, ids)
  assert.match(rows[1].recheck!, /提供方请求编号/)
  assert.match(rows[2].recheck!, /提供方请求编号/)
  assert.match(rows[3].recheck!, /编号重复/)
  assert.match(rows[4].recheck!, /编号重复/)
  assert.match(rows[9].recheck!, /重启/)
  assert.ok(!JSON.stringify(rows).includes(source))
  assert.ok(!JSON.stringify(rows).includes(token('missing')))
})

test('容量别名不是凭据授权，未绑定的实际来源不附关联码，也不按自报和 Location 释放', async t => {
  const dir = temporaryRoot('receipt-alias-')
  const signer = issuer(dir)
  const calls: string[] = []
  const provider = createServer((req, res) => {
    calls.push(String(req.headers['x-switchboard-attempt']))
    if (req.url === '/status') return res.writeHead(404).end()
    res.writeHead(202, { 'x-request-id': 'remote', location: '/status' }).end('{"state":"finished"}')
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const port = (provider.address() as AddressInfo).port
  const source = `http://127.0.0.1:${port}`
  const alias = `http://[::ffff:7f00:1]:${port}`
  const original = process.env
  process.env = { ...original, SWITCHBOARD_MODEL_LIMIT: '1',
    SWITCHBOARD_MODEL_RECEIPTS: JSON.stringify([{ source, ...signer.binding }]) }
  const db = new DatabaseSync(':memory:')
  t.after(() => {
    process.env = original
    db.close()
    provider.closeAllConnections()
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const owner = { kind: 'mail', id: 19 } as const
  const send = (signal?: AbortSignal) => managedFetch(db, owner, { mode: 'direct' }, alias, { method: 'POST', signal })
  await (await send()).text()
  await assert.rejects(send(AbortSignal.timeout(100)), { name: 'TimeoutError' })
  assert.deepEqual(calls, ['undefined'])
  const [first, stopped] = outbound(db).report(owner)
  assert.equal(first.state, 'unknown')
  assert.match(first.recheck!, /未绑定/)
  assert.equal(stopped.state, 'cancelled')
})
