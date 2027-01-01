import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import express, { type Response } from 'express'
import { Type } from 'typebox'
import type { LiveView } from '../src/live.ts'
import type { PiExecutionTool } from '../src/pi-execution.ts'
import type { UsageReport } from '../src/usage.ts'

const darwin = { skip: process.platform !== 'darwin', timeout: 15000 }
function reply(res: Response, content: string, finish = true) {
  const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: finish ? 'stop' : null }],
    usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } }
  res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (finish) res.end('data: [DONE]\n\n')
}

async function board(t: TestContext, respond: (res: Response, n: number) => void,
  options: { kind?: 'run' | 'mail'; structured?: boolean; tools?: PiExecutionTool[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'live-pi-'))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1' }
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }) })
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, taskId INTEGER, sessionId TEXT);
    INSERT INTO runs VALUES ('7',35,NULL);
    CREATE TABLE mail(id INTEGER PRIMARY KEY, taskId INTEGER, sessionId TEXT, status TEXT, sessionLeaf TEXT);
    INSERT INTO mail VALUES (6,NULL,NULL,'succeeded','quote'), (7,NULL,NULL,'running',NULL)`)
  const { mountLive, observePiExecution } = await import('../src/live.ts')
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const app = express()
  const inputs: string[] = []
  app.use(express.json({ limit: '1mb' }))
  app.post('/v1/chat/completions', (req, res) => {
    const content = req.body.messages.at(-1).content
    inputs.push(typeof content === 'string' ? content : content[0].text)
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
  const kind = options.kind ?? 'mail'
  const id = kind === 'run' ? '7' : 7
  const key = `${kind}/${id}`
  const live = observePiExecution(db, kind, id, signal, !options.structured, options.structured)
  pi = await openPiExecution({ db, signal, owner: { kind, id }, check() {}, provider: 'lab', model: 'probe',
    systemPrompt: '核对报价', tools: options.tools, onEvent: live.onEvent })
  async function get<T>(path: string): Promise<T> {
    const res = await fetch(url + '/api/' + path, { signal: AbortSignal.timeout(2000) })
    assert.equal(res.status, 200)
    return res.json()
  }
  function send(mode: 'steer' | 'followUp', requestId: string, text: string) {
    return fetch(`${url}/api/live/${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, requestId, text }), signal: AbortSignal.timeout(2000) })
  }
  const stream = () => fetch(`${url}/api/live/${key}/stream`, { signal: AbortSignal.timeout(5000) })
  return { live, pi, stop, inputs, send, stream, url, view: () => get<LiveView>('live/' + key), usage: () => get<UsageReport>('usage/' + key) }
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
  assert.equal(active.single.context, 107)
  assert.equal(active.single.window, 100000)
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

test('读取初始快照时结束，迟到的绑定不能重开展示或留下运行中的时钟', darwin, async t => {
  const { live, pi, view, usage, inputs } = await board(t, res => reply(res, '不应收到'))
  const binding = live.bind(pi)
  const closing = live.close()
  await binding
  await closing
  assert.equal((await view()).done, true)
  const { single } = await usage()
  assert.equal(single.running, 0)
  assert.equal(single.replies, 0)
  assert.deepEqual(inputs, [])
})

test('流式回复中停止，保留已报告消耗，未送达的补充和远端请求均为未知', darwin, async t => {
  const { live, pi, stop, view, usage, send, inputs } = await board(t, res => reply(res, '还在核对', false))
  await live.bind(pi)
  const result = assert.rejects(pi.prompt({ text: '核对报价' }))
  await t.waitFor(async () => assert.equal((await view()).text, '还在核对'), { timeout: 3000 })
  assert.equal((await send('followUp', 'f', '不重放')).status, 200)
  assert.equal((await view()).notes[0].state, 'waiting')
  stop.abort()
  await result
  await live.close()
  assert.equal((await view()).notes[0].state, 'unknown')
  assert.deepEqual(inputs, ['核对报价'])
  const { single, requests } = await usage()
  assert.equal(requests[0].state, 'unknown')
  assert.equal(single.running, 0)
  assert.equal(single.replies, 0)
  assert.equal(single.total, 107)
  assert.equal(single.cost, 0.001)
})

test('回环报流错误，保留已报消耗而不把片段记成一条回复', darwin, async t => {
  const { live, pi, usage, inputs } = await board(t, res => {
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: '尚未完成' }, finish_reason: 'network_error' }],
      usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  await live.bind(pi)
  await assert.rejects(pi.prompt({ text: '查价' }))
  await live.close()
  const { single } = await usage()
  assert.deepEqual(inputs, ['查价'])
  assert.equal(single.replies, 0)
  assert.equal(single.total, 107)
  assert.equal(single.cost, 0.001)
})

test('下一轮请求到达但输出前停止，不把前一轮的已知数字标为全量', darwin, async t => {
  const received = Promise.withResolvers<void>()
  const { live, pi, stop, usage } = await board(t, (res, n) => {
    if (n === 1) reply(res, '含税')
    else received.resolve()
  })
  await live.bind(pi)
  await pi.prompt({ text: '含税吗' })
  const result = assert.rejects(pi.prompt({ text: '运费呢' }))
  await received.promise
  stop.abort()
  await result
  await live.close()
  const { single } = await usage()
  assert.equal(single.replies, 1)
  assert.equal(single.total, 107)
  assert.equal(single.partial, true)
})

test('原生首段后先排队再纠偏，同号补充只发一次，重连看到实际顺序和用量', darwin, async t => {
  let first: Response
  const { live, pi, view, usage, send, stream, inputs } = await board(t, (res, n) => {
    if (n > 1) return reply(res, `答复${n}`)
    first = res
    reply(res, '核对中', false)
  }, { kind: 'run' })
  await live.bind(pi)
  assert.equal((await send('steer', 's', '迟到')).status, 409)
  const result = pi.prompt({ text: '核对报价' })
  await t.waitFor(async () => assert.equal((await view()).text, '核对中'), { timeout: 3000 })
  const events = (await stream()).text()
  assert.equal((await send('followUp', 'f', '/skill:quote 后续')).status, 200)
  assert.equal((await send('steer', 's', '/skill:quote 纠偏')).status, 200)
  assert.equal((await send('steer', 's', '/skill:quote 纠偏')).status, 200)
  assert.deepEqual((await view()).notes.map(n => n.state), ['waiting', 'waiting'])
  reply(first!, '完成')
  await result
  await live.close()
  assert.match(await events, /核对中/)
  assert.deepEqual(inputs.map(input => input.split('\n').at(-1)), ['核对报价', '/skill:quote 纠偏', '/skill:quote 后续'])
  assert.deepEqual((await view()).notes.filter(n => n.requestId).map(n => n.state), ['sent', 'sent'])
  assert.equal((await send('steer', 's', '迟到')).status, 409)
  const { single, requests, task } = await usage()
  assert.equal(task?.replies, 3)
  assert.equal(requests.length, 3)
  assert.equal(single.replies, 3)
  assert.equal(single.total, 321)
})

test('只有继承选定分支的活动会话消耗压缩安排，摘要计用量但不是回复', darwin, async t => {
  const { live, pi, view, usage, url, inputs } = await board(t, (res, n) => reply(res, `报价${n}`))
  await pi.prompt({ text: '最初报价' })
  await pi.prompt({ text: 'a'.repeat(90000) })
  await live.bind(pi)
  const endpoint = url + '/api/live/mail/6/compact'
  const schedule = async (method: string) => {
    const res = await fetch(endpoint, { method, signal: AbortSignal.timeout(2000) })
    assert.equal(res.status, 200)
    return (await res.json()).scheduled
  }
  assert.equal(await schedule('POST'), true)
  await live.compact(5)
  assert.equal(await schedule('GET'), true)
  await live.compact(6)
  assert.equal(await schedule('GET'), false)
  const compacted = (await usage()).single
  assert.equal(compacted.compactions, 1)
  assert.equal(compacted.replies, 0)
  assert.equal(compacted.context, null)
  assert.ok(inputs.length > 2)
  assert.equal(compacted.total, (inputs.length - 2) * 107)
  assert.ok((await view()).notes.some(n => n.label === '上下文压缩' && n.detail === '已完成'))
  await pi.prompt({ text: '继续' })
  await live.close()
  await pi.close()
  const final = (await usage()).single
  assert.equal(final.compactions, 1)
  assert.equal(final.replies, 1)
  assert.equal(final.total, (inputs.length - 2) * 107)
  assert.equal(await schedule('POST'), true)
  await live.compact(6)
  assert.equal(await schedule('GET'), true)
})

test('具名工具读取的附件只到模型，结构化正文和工具原件不进入实时视图与用量', darwin, async t => {
  const secret = crypto.randomUUID()
  const name = 'read_mail_attachment'
  const { live, pi, view, usage, stream, inputs } = await board(t, (res, n) => {
    if (n > 1) return reply(res, JSON.stringify({ price: secret }))
    const call = { index: 0, id: 'read-price', type: 'function', function: { name, arguments: '{}' } }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] })}\n\n`)
    res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
  }, { structured: true, tools: [{ name, label: '附件', description: '读本次报价', parameters: Type.Object({}),
    async execute() {
      const text = readFileSync(join(process.env.HOME!, 'price.txt'), 'utf8')
      return { content: [{ type: 'text', text }], details: undefined }
    },
  }] })
  writeFileSync(join(process.env.HOME!, 'price.txt'), secret)
  await live.bind(pi)
  const events = (await stream()).text()
  await pi.prompt({ text: '核对附件' })
  assert.deepEqual(inputs, ['核对附件', secret])
  assert.equal((await view()).text, '')
  await live.close()
  const sse = await events
  assert.match(sse, /附件内容保留在原消息/)
  assert.ok(!sse.includes(secret) && !sse.includes('"canSend":true'))
  const report = await usage()
  assert.equal(report.single.replies, 2)
  assert.ok(!JSON.stringify([await view(), report]).includes(secret))
})
