import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { Type } from 'typebox'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent'

const isolated = { skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 15000 }
function delta(res: ServerResponse, content: string) {
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\n\n')
}
function reply(res: ServerResponse, text: string) {
  delta(res, text)
  res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

async function lab(t: TestContext, respond: (res: ServerResponse, n: number) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-execution-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:')
  const sessions: Awaited<ReturnType<typeof openPiExecution>>[] = []
  t.after(async () => {
    try { for (const pi of sessions) await pi.close() } finally { db.close() }
  })
  const requests: any[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req))
    res.setHeader('Content-Type', 'text/event-stream')
    respond(res, requests.length)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'selected', input: ['text', 'image'], cost: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1', SWITCHBOARD_MODEL_LIMIT: '1' }
  t.after(() => { process.env = env })
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const events: JsonAgentSessionEvent[] = []
  const options = { db, signal: AbortSignal.any([t.signal, AbortSignal.timeout(10000)]), owner: { kind: 'mail', id: 7 } as const,
    provider: 'lab', model: 'selected', systemPrompt: '只核对报价', check() {}, onEvent: (e: JsonAgentSessionEvent) => events.push(e) }
  const open: typeof openPiExecution = async config => {
    const pi = await openPiExecution(config)
    sessions.push(pi)
    return pi
  }
  return { requests, db, options, events, open, baseUrl: provider.baseUrl }
}

function requestTool(res: ServerResponse, name: string, args: object) {
  const call = { index: 0, id: 'call-price', type: 'function', function: { name, arguments: JSON.stringify(args) } }
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] }) + '\n\n')
  res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
}

test('Pi 按声明调用宿主具名工具，读取真实临时文件并把内容、进度和结构化结果交回', isolated, async t => {
  const { open, options, requests, events } = await lab(t, (res, n) => {
    if (n === 1) return requestTool(res, 'read', { path: 'price.txt' })
    reply(res, '报价已核对')
  })
  const price = crypto.randomUUID()
  const file = join(process.env.HOME!, 'price.txt')
  writeFileSync(file, price)
  const calls: string[] = []
  const pi = await open({ ...options, tools: [{ name: 'read', label: '核价', description: '读取本次报价',
    parameters: Type.Object({ path: Type.Literal('price.txt') }), executionMode: 'sequential',
    async execute(id, params, signal, update) {
      calls.push(`${id}:${params.path}`)
      update({ content: [{ type: 'text', text: '正在核对' }], details: undefined })
      const text = await readFile(file, { signal, encoding: 'utf8' })
      return { content: [{ type: 'text', text }], details: { source: '本次报价' }, structuredContent: { size: text.length } }
    },
  }] })
  let receipts = 0
  await pi.prompt({ text: '读取本次报价' }, () => { receipts++ })
  assert.equal(receipts, 1)
  assert.deepEqual(calls, ['call-price:price.txt'])
  assert.deepEqual(requests[0].tools.map((tool: any) => tool.function.name), ['read'])
  assert.equal(requests[1].messages.at(-1).role, 'tool')
  assert.equal(requests[1].messages.at(-1).content, price)
  assert.ok(events.some(e => e.type === 'tool_execution_update' && e.toolCallId === 'call-price'))
  const result = events.find(e => e.type === 'tool_execution_end')
  assert.ok(result && !result.isError)
  assert.deepEqual(result.result.structuredContent, { size: price.length })
  assert.deepEqual(result.result.details, { source: '本次报价' })
})

test('原生执行入口拒绝直接传入的非回环代理，不把凭据写进错误', isolated, async t => {
  const { open, options, requests } = await lab(t, res => reply(res, '不应收到'))
  const network = { mode: 'custom' as const, url: 'http://local:proxy-secret@192.0.2.1:8080', noProxy: '' }
  await assert.rejects(open({ ...options, network }), (error: Error) => {
    assert.match(error.message, /非回环代理/)
    assert.doesNotMatch(error.message, /proxy-secret|192\.0\.2\.1/)
    return true
  })
  assert.deepEqual(requests, [])
})

test('宿主先核实际模型来源，来源变化时不取认证也不发模型请求', isolated, async t => {
  const { open, options, db, requests, baseUrl } = await lab(t, res => reply(res, '不应收到'))
  let arrivals = 0
  const other = createServer((_, res) => { arrivals++; res.end() }).listen(0, '127.0.0.1')
  await once(other, 'listening')
  t.after(() => { other.closeAllConnections(); other.close() })
  const address = other.address()
  assert.ok(address && typeof address !== 'string')
  const changed = `http://127.0.0.1:${address.port}/v1`
  // A missing lab key would mask the mismatch if authentication ran first.
  const labModel = { api: 'openai-completions', baseUrl: changed, models: [{ id: options.model }] }
  writeFileSync(join(process.env.HOME!, 'models.json'), JSON.stringify({ providers: { lab: labModel } }))
  const mismatch = Error('本次选定的模型来源已变更')
  await assert.rejects(open({ ...options, verifyModel(target) {
    assert.equal(target.provider, 'lab')
    assert.equal(target.id, 'selected')
    assert.equal(target.api, 'openai-completions')
    assert.equal(target.baseUrl, changed)
    if (target.baseUrl !== baseUrl) throw mismatch
  } }), error => error === mismatch)
  assert.equal(arrivals, 0)
  assert.equal(requests.length, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM outbound_attempts').get()!.n, 0)
})

test('不支持思考或指定级别的模型不降档、不发包', isolated, async t => {
  const { open, options, requests, baseUrl } = await lab(t, res => reply(res, '不应收到'))
  await assert.rejects(open({ ...options, thinkingLevel: 'high' }), /selected.*不支持.*high/)
  const provider = { baseUrl, api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'selected', reasoning: true, thinkingLevelMap: { high: null } }] }
  writeFileSync(join(process.env.HOME!, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  await assert.rejects(open({ ...options, thinkingLevel: 'high' }), /selected.*不支持.*high/)
  await assert.rejects(open({ ...options, thinkingLevel: 'max' }), /selected.*不支持.*max/)
  assert.equal(requests.length, 0)
})

test('模型声明推理但传输不支持指定强度时，不能静默丢掉高强度请求', isolated, async t => {
  const { open, options, requests, baseUrl } = await lab(t, res => reply(res, '不应收到'))
  const provider = { baseUrl, api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'no-effort', reasoning: true, compat: { supportsReasoningEffort: false } }] }
  writeFileSync(join(process.env.HOME!, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  await assert.rejects(async () => {
    const pi = await open({ ...options, model: 'no-effort', thinkingLevel: 'high' })
    await pi.prompt({ text: '不能按默认强度投递' })
  }, /no-effort.*不支持.*high/)
  assert.equal(requests.length, 0)
})

test('派发不借用试单身份，启动后修改配置不能把账本转给另一封信', isolated, async t => {
  const { open, options, db, requests } = await lab(t, res => reply(res, '收到'))
  await assert.rejects(open({ ...options, owner: { kind: 'trial', id: 'other' } }))
  await assert.rejects(open({ ...options, provider: 'other' }))
  const owner = { kind: 'mail' as const, id: 7 }
  const pi = await open({ ...options, owner })
  owner.id = 9
  await pi.prompt({ text: '核对报价' })
  assert.equal(requests.length, 1)
  assert.equal(db.prepare('SELECT owner FROM outbound_attempts').get()!.owner, '7')
})

test('停止已发模型流立即撤销旧写者，拒绝追加和结束标记，账本保持未知', isolated, async t => {
  const received = Promise.withResolvers<void>()
  const stop = new AbortController()
  const { open, options, db, requests } = await lab(t, res => {
    delta(res, '尚未完成')
    received.resolve()
  })
  const pi = await open({ ...options, signal: AbortSignal.any([options.signal, stop.signal]) })
  const reports: AssistantMessage[] = []
  const result = pi.prompt({ text: '查价' }, undefined, message => reports.push(message))
  await Promise.race([received.promise, result])
  stop.abort(Error('撤回'))
  await assert.rejects(result, error => error === stop.signal.reason)
  await assert.rejects(pi.send({ text: '迟到' }, 'followUp'))
  await assert.rejects(pi.append('switchboard.mail', 7))
  await Promise.all([pi.close(), pi.close()])
  assert.deepEqual(reports, [])
  assert.equal(requests.length, 1)
  assert.equal(db.prepare('SELECT state FROM outbound_attempts').get()!.state, 'unknown')
})

test('停止向工具传递取消并等待工具结束，旧调用不能复用回环', isolated, async t => {
  const entered = Promise.withResolvers<void>()
  const stop = new AbortController()
  let ended = false
  const { open, options, requests } = await lab(t, res => requestTool(res, 'hold', {}))
  const pi = await open({ ...options, signal: AbortSignal.any([options.signal, stop.signal]), tools: [{
    name: 'hold', label: '等待', description: '等待取消', parameters: Type.Object({}),
    async execute(_, __, signal) {
      entered.resolve()
      await once(signal, 'abort')
      ended = true
      throw signal.reason
    },
  }] })
  const result = pi.prompt({ text: '等待' })
  await Promise.race([entered.promise, result])
  stop.abort()
  await assert.rejects(result)
  await pi.close()
  assert.ok(ended)
  assert.equal(requests.length, 1)
})

for (const kind of ['mail', 'run']) test(kind === 'mail'
  ? '变更派发后不能借原位回执继续工具调用'
  : '工作派发失效时交回完整工具请求和失效原因，不执行工具', isolated, async t => {
  let current = true, called = false
  const expired = Error('任期失效')
  const reports: AssistantMessage[] = []
  const order: string[] = []
  const { open, options, requests, db } = await lab(t, res => {
    order.push('HTTP')
    current = false
    requestTool(res, 'hold', {})
  })
  const pi = await open({ ...options, owner: kind === 'mail' ? options.owner : { kind: 'run', id: 'expired' },
    check() { if (!current) throw expired }, tools: [{
      name: 'hold', label: '等待', description: '等待', parameters: Type.Object({}),
      async execute() { called = true; throw Error('工具不应执行') },
    }] })
  await assert.rejects(pi.prompt({ text: '等待' }, () => {
    order.push('Pi')
    return () => {
      const attempt = db.prepare('SELECT status,state FROM outbound_attempts').get()!
      order.push(`${attempt.status} ${attempt.state}`)
    }
  }, (message, cause) => {
    assert.equal(cause, expired)
    reports.push(message)
  }), error => error === expired)
  await pi.close()
  assert.deepEqual(order, ['Pi', 'HTTP', '200 finished'])
  if (kind === 'mail') assert.deepEqual(reports, [])
  else {
    assert.equal(reports.length, 1)
    assert.equal(reports[0].role, 'assistant')
    assert.equal(reports[0].stopReason, 'toolUse')
    assert.deepEqual(reports[0].content, [{ type: 'toolCall', id: 'call-price', name: 'hold', arguments: {} }])
  }
  assert.ok(!called)
  assert.equal(requests.length, 1)
})

test('工作在工具往返后过期，只保留已核实的末条答复，不含工具过程或续写权', isolated, async t => {
  let current = true
  const { open, options, requests } = await lab(t, (res, n) => {
    if (n === 1) return requestTool(res, 'lookup', {})
    current = false
    reply(res, '旧版核算为 42')
  })
  const changed = Error('要求已变')
  const pi = await open({ ...options, owner: { kind: 'run', id: 'report' },
    check() { if (!current) throw changed }, tools: [{
      name: 'lookup', label: '查询', description: '查询', parameters: Type.Object({}),
      async execute() { return { content: [{ type: 'text', text: '内部过程 7×6' }], details: undefined } },
    }] })
  const receipts: string[] = []
  await assert.rejects(pi.prompt({ text: '按甲版核算' }, () => () => { receipts.push('甲版已收') },
    (message, cause) => {
      assert.equal(cause, changed)
      assert.equal(message.role, 'assistant')
      assert.equal(message.stopReason, 'stop')
      assert.equal(message.content.length, 1)
      const [part] = message.content
      assert.equal(part.type, 'text')
      receipts.push(part.text)
    }), error => error === changed)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].messages.at(-1).content, '内部过程 7×6')
  assert.deepEqual(receipts, ['甲版已收', '旧版核算为 42'])
  await assert.rejects(pi.append('switchboard.run', 'report'))
})

test('只在当次请求投影最新职责，原生分支不保存动态查证页', isolated, async t => {
  const { open, options, requests } = await lab(t, res => reply(res, '已核对'))
  let fact = '报价截至周一'
  const pi = await open({ ...options, context(messages) {
    const [system, ...rest] = messages
    if (system.role !== 'system') throw Error('没有职责段')
    return [{ ...system, sections: { ...system.sections, 'switchboard.owner': fact } }, ...rest]
  } })
  await pi.prompt({ text: '查价' })
  fact = '报价截至周三'
  await pi.prompt({ text: '再查' })
  assert.match(JSON.stringify(requests[0]), /报价截至周一/)
  assert.match(JSON.stringify(requests[1]), /报价截至周三/)
  assert.doesNotMatch(JSON.stringify(requests[1]), /报价截至周一/)
  assert.doesNotMatch(JSON.stringify(await pi.entries()), /报价截至/)
})

for (const autoCompaction of [true, false]) test(`自动压缩${autoCompaction ? '开' : '关'}时手动原生压缩也走受管出口，摘要留在分支并能继续下一轮`, isolated, async t => {
  const { open, options, requests, db } = await lab(t, (res, n) => reply(res, `回环${n}`))
  const pi = await open({ ...options, autoCompaction })
  await pi.prompt({ text: '最初报价' })
  await pi.prompt({ text: 'a'.repeat(90000) })
  await pi.compact()
  const snapshot = await pi.entries()
  const summary = snapshot.entries.find(e => e.type === 'compaction')
  assert.ok(summary && summary.summary.includes('回环3'))
  assert.match(JSON.stringify(requests[2].messages), /最初报价/)
  await pi.prompt({ text: '继续核价' })
  assert.match(JSON.stringify(requests.at(-1).messages), /回环3/)
  assert.equal(db.prepare("SELECT count(*) n FROM outbound_attempts WHERE state='finished'").get()!.n, requests.length)
})

test('工作首发前取得当次原生输入凭证，即使随后模型断流也不冒报完成', isolated, async t => {
  const order: string[] = []
  const { open, options, db } = await lab(t, res => {
    order.push('HTTP')
    usageFrame(res, 7, 'network_error')
  })
  const { receivedAttempt } = await import('../src/run-context.ts')
  const id = crypto.randomUUID(), text = '/skill:quote 只引用原文'
  const pi = await open({ ...options, owner: { kind: 'run', id } })
  const hash = createHash('sha256').update(text).digest('hex')
  const marker = await pi.append('switchboard.attempt', { id, hash, changes: {} })
  await assert.rejects(pi.prompt({ text }, ({ entries, leafId }) => {
    assert.ok(entries.some(e => e.id === marker))
    assert.ok(receivedAttempt(entries, id))
    const last = entries.at(-1)
    assert.ok(last?.type === 'message' && last.message.role === 'user')
    assert.equal(leafId, last.id)
    assert.equal(db.prepare('SELECT count(*) n FROM outbound_attempts').get()!.n, 0)
    order.push('Pi')
    return () => { order.push('不应确认收到要求') }
  }), /模型流中断/)
  assert.deepEqual(order, ['Pi', 'HTTP'])
  assert.equal(db.prepare('SELECT state FROM outbound_attempts').get()!.state, 'unknown')
})

for (const fail of ['凭证写入失败', '凭证写入后任期失效']) {
  test(`${fail}时不得发出模型请求`, isolated, async t => {
    const { open, options, db, requests } = await lab(t, res => reply(res, '不应收到'))
    const reason = Error(fail)
    let current = true
    const pi = await open({ ...options, check() { if (!current) throw reason } })
    await assert.rejects(pi.prompt({ text: '核对报价' }, () => {
      if (fail === '凭证写入失败') throw reason
      current = false
    }), error => error === reason)
    await pi.close()
    assert.equal(requests.length, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM outbound_attempts').get()!.n, 0)
  })
}

test('原生标记随已选单枝交还，重开只继承该话题', isolated, async t => {
  const { open, options, requests } = await lab(t, (res, n) => reply(res, `报价${n}`))
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const header = SessionManager.inMemory(process.env.HOME!).getHeader()!
  const pi = await open({ ...options, session: JSON.stringify(header) + '\n' })
  const begin = await pi.append('switchboard.mail.begin', 7)
  await pi.prompt({ text: '核对报价' })
  const end = await pi.append('switchboard.mail', 7)
  const { entries, leafId } = await pi.entries()
  assert.equal(leafId, end)
  assert.ok(entries.some(e => e.id === begin && e.type === 'custom' && e.data === 7))
  await pi.close()
  const session = [header, ...entries].map(e => JSON.stringify(e)).join('\n') + '\n'
  const next = await open({ ...options, session })
  assert.deepEqual((await next.entries()).entries.slice(0, entries.length), entries)
  await next.prompt({ text: '那运费呢' })
  assert.equal(requests[1].messages.at(-2).content, '报价1')
  assert.equal((await next.stats()).sessionId, header.id)
})

const skill = { name: 'quote', content: '---\nname: quote\ndescription: 核对报价\ndisable-model-invocation: true\n---\n核对币种和地区。' }

test('不把冒充图片的附件送达模型，也不改成纯文字继续', isolated, async t => {
  const { open, options, requests } = await lab(t, res => reply(res, '收到'))
  const pi = await open(options)
  await assert.rejects(pi.prompt({ text: '这张图', images: [{ type: 'image', mimeType: 'image/png', data: 'YWJj' }] }))
  assert.equal(requests.length, 0)
})

test('只有本次显式选择展开，引用和重放按原文发送，图片不丢失', isolated, async t => {
  const { open, options, requests } = await lab(t, res => reply(res, '收到'))
  const pi = await open({ ...options, skill })
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } as const
  await pi.prompt({ text: '这张图', skill: 'quote', images: [image] })
  const parts = requests[0].messages.at(-1).content
  assert.match(parts[0].text, /^<skill name="quote" .*核对币种和地区。\n<\/skill>\n\n这张图$/s)
  assert.equal(parts[1].image_url.url, `data:image/png;base64,${image.data}`)
  const text = '/skill:quote 这张图'
  await pi.prompt({ text })
  assert.deepEqual(requests[1].messages.at(-1).content, [{ type: 'text', text }])
  await assert.rejects(pi.prompt({ text, skill: 'other' }))
  assert.equal(requests.length, 2)
})

test('503 后受管模型重试只结算当前 requestId 的成功终态', isolated, async t => {
  const { open, options, db, requests } = await lab(t, (res, n) => {
    if (n === 1) return res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after-ms': '10' }).end('{"error":{"message":"busy"}}')
    reply(res, '可用')
  })
  const pi = await open({ ...options, maxRetries: 1 })
  const answer = await pi.prompt({ text: '查价' })
  assert.equal(answer.stopReason, 'stop')
  assert.equal(requests.length, 2)
  const ledger = db.prepare('SELECT requestId, status, state FROM outbound_attempts ORDER BY rowid').all()
  assert.deepEqual(ledger.map(e => e.status), [503, 200])
  assert.equal(ledger[0].requestId, ledger[1].requestId)
  assert.equal(ledger[1].state, 'finished')
})

test('重试按末次 HTTP 失败归因，不采信前一次限流或正文里的 429', isolated, async t => {
  const { open, options, requests } = await lab(t, (res, n) => {
    res.writeHead(n === 1 ? 429 : 401, { 'Content-Type': 'application/json', 'retry-after-ms': '10' })
    res.end(JSON.stringify({ error: { message: '429: 私有诊断信息' } }))
  })
  const pi = await open({ ...options, maxRetries: 1 })
  await assert.rejects(pi.prompt({ text: '查价' }), { message: '模型请求失败（HTTP 401）。' })
  assert.equal(requests.length, 2)
})

test('504 留下未知占位，停止排队中的原生重试不产生第二次发送', isolated, async t => {
  const stop = new AbortController()
  const { open, options, db, requests } = await lab(t, res => {
    res.writeHead(504, { 'retry-after-ms': '10' }).end('timeout')
  })
  const pi = await open({ ...options, maxRetries: 1, signal: AbortSignal.any([stop.signal, options.signal]) })
  const attempt = pi.prompt({ text: '查价' })
  const ledger = db.prepare('SELECT requestId, state FROM outbound_attempts ORDER BY rowid')
  for (let i = 0; i < 100 && ledger.all().length < 2; i++) await Promise.race([delay(20), attempt])
  stop.abort()
  await assert.rejects(attempt)
  await pi.close()
  const rows = ledger.all()
  assert.deepEqual(rows.map(e => e.state), ['unknown', 'cancelled'])
  assert.equal(rows[0].requestId, rows[1].requestId)
  assert.equal(requests.length, 1)
})

function usageFrame(res: ServerResponse, output: number, finish: 'stop' | 'network_error' | null) {
  const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: '正在整理' }, finish_reason: finish }],
    usage: { prompt_tokens: 100, completion_tokens: output, total_tokens: 100 + output } }
  res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (finish) res.end('data: [DONE]\n\n')
}

test('同帧 network_error 和用量不丢失，也不算作回复或确认远端结束', isolated, async t => {
  const { open, options, requests, db, events } = await lab(t, res => usageFrame(res, 7, 'network_error'))
  const pi = await open(options)
  await assert.rejects(pi.prompt({ text: '核对报价' }), /模型流中断/)
  assert.equal(requests.length, 1)
  assert.equal(db.prepare('SELECT state FROM outbound_attempts').get()!.state, 'unknown')
  assert.ok(!events.some(e => e.type === 'message_end' && e.message.role === 'assistant'))
  assert.equal(pi.failedUsage?.()?.totalTokens, 107)
  assert.equal(pi.failedUsage()?.cost.total, 0.001)
  await pi.close()
  assert.equal(pi.failedUsage()?.totalTokens, 107)
})

test('成功轮次不提供失败用量，下一轮无用量断流不沿用旧账', isolated, async t => {
  const { open, options, db } = await lab(t, (res, n) => {
    if (n === 1) return usageFrame(res, 23, 'stop')
    delta(res, '尚未完成')
    res.end()
  })
  const pi = await open(options)
  assert.equal((await pi.prompt({ text: '第一轮' })).usage.totalTokens, 123)
  assert.equal(pi.failedUsage(), undefined)
  await assert.rejects(pi.prompt({ text: '第二轮' }), /模型流中断/)
  assert.equal(pi.failedUsage(), undefined)
  assert.deepEqual(db.prepare('SELECT state FROM outbound_attempts ORDER BY rowid').all().map(r => r.state), ['finished', 'unknown'])
})

test('停止时只保留最后已收的累计用量，不叠加流式更新和终态', isolated, async t => {
  const stop = new AbortController()
  const seen = Promise.withResolvers<void>()
  const { open, options, db } = await lab(t, res => {
    usageFrame(res, 3, null)
    usageFrame(res, 7, null)
  })
  const pi = await open({ ...options, signal: AbortSignal.any([stop.signal, options.signal]), onEvent(event) {
    if (event.type === 'message_update' && event.usage.totalTokens === 107) seen.resolve()
  } })
  const result = pi.prompt({ text: '请核对' })
  await Promise.race([seen.promise, result])
  assert.equal(pi.failedUsage(), undefined)
  stop.abort()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(pi.failedUsage()?.totalTokens, 107)
  await pi.close()
  assert.equal(pi.failedUsage()?.totalTokens, 107)
  assert.equal(db.prepare('SELECT state FROM outbound_attempts').get()!.state, 'unknown')
})

test('缺少终态的 SSE EOF 不产生交付或自动重发', isolated, async t => {
  const { open, options, db, requests } = await lab(t, res => {
    delta(res, '尚未结束')
    res.end()
  })
  const pi = await open(options)
  await assert.rejects(pi.prompt({ text: '查价' }))
  await pi.close()
  assert.equal(requests.length, 1)
  assert.equal(db.prepare('SELECT state FROM outbound_attempts').get()!.state, 'unknown')
})

test('首段显示后先排队再纠偏，Pi 先消费纠偏再消费队列，收束后不可另起一轮', isolated, async t => {
  const started = Promise.withResolvers<void>()
  let first: ServerResponse
  const { open, options, requests } = await lab(t, (res, n) => {
    if (n > 1) return reply(res, '继续')
    first = res
    delta(res, '首段')
  })
  const pi = await open({ ...options, skill, onEvent(event) {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') started.resolve()
  } })
  const result = pi.prompt({ text: '核对订单' })
  await Promise.race([started.promise, result])
  await pi.send({ text: '/skill:quote 排队' }, 'followUp')
  await pi.send({ text: '/skill:quote 纠偏' }, 'steer')
  reply(first!, '完成')
  await result
  await assert.rejects(pi.send({ text: '迟到' }, 'steer'))
  assert.deepEqual(requests.map(r => r.messages.at(-1).content[0].text), ['核对订单', '/skill:quote 纠偏', '/skill:quote 排队'])
})

test('受管会话把命令字面发往选定回环，第二轮继承原生回答，两次出站均有账本', isolated, async t => {
  const { open, options, requests, db, events } = await lab(t, (res, n) => reply(res, `第${n}次报价`))
  const pi = await open(options)
  const text = '/literal {"text":"不能替换"}\n/skill:quote\u2028原话'
  const first = await pi.prompt({ text })
  assert.equal(first.stopReason, 'stop')
  assert.equal(requests[0].model, 'selected')
  assert.match(requests[0].messages[0].content, /只核对报价/)
  assert.equal(requests[0].tools?.length ?? 0, 0)
  assert.deepEqual(requests[0].messages.at(-1).content, [{ type: 'text', text }])
  await pi.prompt({ text: '/skill:quote 再核对' })
  const history = requests[1].messages
  assert.equal(history.at(-2).content, '第1次报价')
  assert.deepEqual(history.at(-1).content, [{ type: 'text', text: '/skill:quote 再核对' }])
  const { entries, leafId } = await pi.entries()
  assert.equal(entries.at(-1)?.id, leafId)
  assert.equal(entries.filter(e => e.type === 'message' && e.message.role === 'assistant').length, 2)
  assert.equal(events.filter(e => e.type === 'agent_settled').length, 2)
  await pi.close()
  assert.equal(requests.length, 2)
  assert.equal(db.prepare("SELECT count(*) AS n FROM outbound_attempts WHERE kind='mail' AND owner='7' AND state='finished'").get()!.n, 2)
})
