import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { outbound } from '../src/outbound.ts'
import { outboundSource } from '../src/outbound-source.ts'

const run = { kind: 'run', id: 'production' } as const
const mail = { kind: 'mail', id: 1 } as const
const direct = { mode: 'direct' } as const

test('只合并 IPv4 映射字面量。协议、端口、普通 IPv6 和域名仍区分来源', () => {
  assert.equal(outboundSource('https://[0:0:0:0:0:ffff:c000:0201]:443/v1'), 'https://192.0.2.1')
  assert.equal(outboundSource('http://[::ffff:0:1]:8000'), 'http://0.0.0.1:8000')
  for (const origin of ['http://192.0.2.1', 'https://192.0.2.1:8443', 'https://[::c000:201]',
    'https://[64:ff9b::c000:201]', 'https://[::1]', 'https://a.example', 'https://b.example']) {
    assert.equal(outboundSource(origin + '/v1'), origin)
  }
})

function studio(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'outbound-source-'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_MODEL_LIMIT: '1' }
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }) })
  return dir
}

async function endpoint(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const { port } = address
  return { port, ipv4: `http://127.0.0.1:${port}`, mapped: `http://[::ffff:127.0.0.1]:${port}` }
}

test('IPv4 与其映射地址共用一个模型名额，Pi 仍按原地址发出工作与私信', { timeout: 6000 }, async t => {
  const dir = studio(t)
  const db = new DatabaseSync(':memory:')
  const hosts: string[] = []
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let active = 0, peak = 0
  const { ipv4, mapped, port } = await endpoint(t, async (req, res) => {
    req.resume()
    hosts.push(req.headers.host!)
    peak = Math.max(peak, ++active)
    res.once('finish', () => active--)
    if (hosts.length === 1) { started.resolve(); await release.promise }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"id":"local","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const provider = (baseUrl: string) => ({ api: 'openai-completions', baseUrl: baseUrl + '/v1',
    apiKey: 'local-only', models: [{ id: 'probe' }] })
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { local: provider(ipv4), mirror: provider(mapped) } }))
  const { sessionRuntime } = await import('../src/network.ts')
  const work = await sessionRuntime(direct, db, run)
  const chat = await sessionRuntime(direct, db, mail)
  t.after(async () => { release.resolve(); await Promise.all([work.dispose(), chat.dispose()]); db.close() })
  const send = (runtime: typeof work, name: string) => runtime.completeSimple(runtime.getModel(name, 'probe')!,
    { messages: [{ role: 'user', content: 'local', timestamp: 1 }] }, { signal: AbortSignal.timeout(3500) })
  const first = send(work, 'local')
  await started.promise
  const second = send(chat, 'mirror')
  for (let i = 0; i < 100 && hosts.length < 2 && outbound(db).history(mail)[0]?.state !== 'waiting'; i++) await delay(5)
  release.resolve()
  assert.deepEqual((await Promise.all([first, second])).map(reply => reply.stopReason), ['stop', 'stop'])
  assert.deepEqual(hosts, [`127.0.0.1:${port}`, `[::ffff:7f00:1]:${port}`])
  assert.equal(peak, 1)
  assert.equal(outbound(db).history(mail)[0].source, ipv4)
  assert.equal(outbound(db).report(run)[0].source, outbound(db).report(mail)[0].source)
})

test('升级不归还旧映射地址的未知名额，保留原标签并按原来源凭据放行', { timeout: 5000 }, async t => {
  const dir = studio(t)
  const path = join(dir, 'board.sqlite')
  const { managedFetch } = await import('../src/network.ts')
  const arrivals: string[] = []
  const { ipv4, mapped } = await endpoint(t, (req, res) => { arrivals.push(req.url!); res.end('done') })
  const alias = new URL(mapped).origin
  const old = new DatabaseSync(path)
  outbound(old)
  old.prepare('INSERT INTO outbound_sources VALUES(?,?)').run(alias, 'abcdeffedcba')
  old.prepare(`INSERT INTO outbound_attempts(attemptId,requestId,kind,owner,source,state,queuedAt,sentAt,providerRef)
    VALUES('old','previous','run',?,?,'sent',1,2,'external')`).run(run.id, alias)
  old.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF source ON outbound_attempts
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
  old.close()
  const interrupted = new DatabaseSync(path)
  assert.throws(() => outbound(interrupted), /interrupted/)
  assert.equal(interrupted.prepare('SELECT source FROM outbound_sources').get()!.source, alias)
  interrupted.exec('DROP TRIGGER interrupt')
  interrupted.close()
  const upgrade = new DatabaseSync(path)
  outbound(upgrade)
  upgrade.close()
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const ledger = outbound(db)
  const [previous] = ledger.history(run)
  assert.equal(previous.state, 'unknown')
  const next = managedFetch(db, mail, direct, ipv4 + '/new', { method: 'POST', signal: AbortSignal.timeout(2500) })
  await delay(40)
  assert.deepEqual(arrivals, [])
  assert.equal(ledger.history(mail)[0].state, 'waiting')
  assert.equal(ledger.report(run)[0].source, 'abcdeffedcba')
  assert.equal(ledger.report(mail)[0].source, 'abcdeffedcba')
  assert.equal(ledger.confirmEnd(previous.attemptId, alias, 'incorrect'), false)
  assert.equal(ledger.confirmEnd(previous.attemptId, alias + '/v1', 'external'), false)
  assert.equal(ledger.confirmEnd(previous.attemptId, alias, 'external'), true)
  assert.equal(await (await next).text(), 'done')
  assert.deepEqual(arrivals, ['/new'])
})

test('两个旧标签合流后沿用 IPv4 标签，映射地址旧 429 仍限流，其他端口不排队', { timeout: 5000 }, async t => {
  const dir = studio(t)
  const { managedFetch } = await import('../src/network.ts')
  const arrivals: { path: string; at: number }[] = []
  const respond: RequestListener = (req, res) => {
    arrivals.push({ path: req.url!, at: Date.now() })
    res.end('ok')
  }
  const { ipv4, mapped } = await endpoint(t, respond)
  const other = await endpoint(t, respond)
  const path = join(dir, 'board.sqlite')
  const old = new DatabaseSync(path)
  outbound(old)
  const alias = new URL(mapped).origin
  old.prepare('INSERT INTO outbound_sources VALUES(?,?),(?,?)').run(ipv4, '111111111111', alias, '222222222222')
  const until = Date.now() + 400
  old.prepare(`INSERT INTO outbound_attempts(attemptId,requestId,kind,owner,source,state,queuedAt,status,retryAt)
    VALUES('limit','prior','run',?,?,'finished',1,429,?), ('reply','older','run',?,?,'finished',2,200,NULL)`)
    .run(run.id, alias, until, run.id, ipv4)
  old.close()
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const ledger = outbound(db)
  const post = (url: string) => managedFetch(db, mail, direct, url, { method: 'POST', signal: AbortSignal.timeout(2500) })
  const delayed = post(ipv4 + '/limited')
  assert.equal(await (await post(other.mapped + '/other')).text(), 'ok')
  assert.equal(await (await delayed).text(), 'ok')
  assert.deepEqual(arrivals.map(r => r.path), ['/other', '/limited'])
  assert.ok(arrivals[1].at >= until)
  assert.deepEqual(ledger.report(run).map(r => [r.attemptId, r.source, r.retryAt]), [
    ['limit', '111111111111', until], ['reply', '111111111111', null],
  ])
  const [limited, separate] = ledger.report(mail)
  assert.equal(limited.source, '111111111111')
  assert.notEqual(limited.source, separate.source)
})
