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

const run = { kind: 'run', id: 'production' } as const
const mail = { kind: 'mail', id: 1 } as const
const direct = { mode: 'direct' } as const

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
