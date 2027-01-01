import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import express, { type Response } from 'express'
import type { LiveView } from '../src/live.ts'
import type { UsageReport } from '../src/usage.ts'

const darwin = { skip: process.platform !== 'darwin', timeout: 15000 }
function reply(res: Response, content: string, finish = true) {
  const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: finish ? 'stop' : null }],
    usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } }
  res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (finish) res.end('data: [DONE]\n\n')
}

async function board(t: TestContext, respond: (res: Response, n: number) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'live-pi-'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1' }
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }) })
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE mail(id INTEGER PRIMARY KEY, taskId INTEGER, sessionId TEXT);
    INSERT INTO mail VALUES (7,NULL,NULL)`)
  const { mountLive, observePiExecution } = await import('../src/live.ts')
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const app = express()
  const inputs: string[] = []
  app.use(express.json())
  app.post('/v1/chat/completions', (req, res) => {
    inputs.push(req.body.messages.at(-1).content[0].text)
    res.type('text/event-stream')
    respond(res, inputs.length)
  })
  mountLive(app, db)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const lab = { baseUrl: url + '/v1', api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'probe', contextWindow: 100000, cost: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, t.signal, AbortSignal.timeout(10000)])
  let pi: Awaited<ReturnType<typeof openPiExecution>> | undefined
  t.after(async () => {
    try { await pi?.close() } finally { server.closeAllConnections(); server.close(); db.close() }
  })
  const live = observePiExecution(db, 'mail', 7, signal)
  pi = await openPiExecution({ db, signal, owner: { kind: 'mail', id: 7 }, check() {}, provider: 'lab', model: 'probe',
    systemPrompt: '核对报价', onEvent: live.onEvent })
  async function get<T>(path: string): Promise<T> {
    const res = await fetch(url + '/api/' + path, { signal: AbortSignal.timeout(2000) })
    assert.equal(res.status, 200)
    return res.json()
  }
  return { live, pi, stop, inputs, view: () => get<LiveView>('live/mail/7'), usage: () => get<UsageReport>('usage/mail/7') }
}

test('绑定前的原生历史不计为本次回复，关闭展示不交还会话写权', darwin, async t => {
  const { live, pi, view, usage } = await board(t, (res, n) => reply(res, `报价${n}`))
  await pi.prompt({ text: '旧报价' })
  await live.bind(pi)
  assert.equal((await view()).canSend, false)
  assert.equal((await usage()).single.replies, 0)
  await pi.prompt({ text: '只问运费' })
  const active = await usage()
  assert.equal(active.single.running, 1)
  assert.equal(active.single.replies, 1)
  assert.equal((await view()).text, '报价2')
  await live.close()
  assert.equal((await view()).done, true)
  const { single, session } = await usage()
  assert.equal(single.running, 0)
  assert.equal(single.total, 107)
  assert.equal(single.window, 100000)
  assert.equal(single.context, 107)
  assert.equal(session?.replies, 1)
  const { entries } = await pi.entries()
  assert.equal(entries.filter(e => e.type === 'message' && e.message.role === 'assistant').length, 2)
  await pi.close()
  await live.close()
})
