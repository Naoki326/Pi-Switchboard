import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import { serve, temporaryRoot } from './fixture.ts'

type Message = {
  role: string
  content?: string | { text?: string }[] | null
  tool_call_id?: string
  tool_calls?: { id: string; function: { name: string } }[]
}
const questions = ['请列出工作台可用的查询工具。', '刚才查到了什么？', '请用一句话概括。']
const call = { id: 'call_probe', type: 'function', index: 0,
  function: { name: 'mcp_list', arguments: JSON.stringify({ server: 'pi-switchboard' }) } }
const simulatedUsage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
  prompt_tokens_details: { cached_tokens: 40 } }
const text = ({ content }: Message) => typeof content === 'string' ? content : content?.map(p => p.text).join('') ?? ''
let firstResult: string | undefined
let previous: Message[] | undefined
let originalTools: string | undefined
function inspect(messages: Message[], tools: unknown, cacheKey?: string) {
  originalTools ??= JSON.stringify(tools)
  const retained = previous ? previous.every((m,i) => JSON.stringify(m) === JSON.stringify(messages[i])) : null
  previous = messages
  const result = messages.find(m => m.role === 'tool' && m.tool_call_id === call.id)
  const paired = messages.some(m => m.role === 'assistant' && m.tool_calls?.some(c => c.id === call.id && c.function.name === call.function.name))
  if (result && firstResult === undefined) {
    assert.ok(paired)
    firstResult = text(result)
    assert.match(firstResult, /task_search/)
  }
  return {
    retainedRequestPrefix: retained, sameTools: originalTools === JSON.stringify(tools),
    cacheKey: cacheKey ?? null, messageBytes: Buffer.byteLength(JSON.stringify(messages)),
    roles: messages.map(m => m.role), users: messages.filter(m => m.role === 'user').map(m => m.content),
    firstToolCall: paired, exactFirstToolResult: !!result && text(result) === firstResult,
  }
}

async function live(url: string, prefix: string) {
  for (let i = 0; ; i++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) })
    if (response.status === 404) return { status: 404, text: null, visible: false }
    assert.equal(response.status, 200)
    const { text } = await response.json()
    assert.equal(typeof text, 'string')
    if (text.includes(prefix) || i === 40) return { status: 200, text, visible: text.includes(prefix) }
    await delay(25)
  }
}

const dir = temporaryRoot('conversation-probe-')
const agentDir = join(dir, 'pi-config')
let turn: number, liveUrl: string, prefix: string
let sample: Awaited<ReturnType<typeof live>> | undefined
const requests: ReturnType<typeof inspect>[] = []
const provider = createServer(async (req, res) => {
  if (req.method === 'HEAD') return void res.writeHead(204).end()
  const { messages, model, tools, prompt_cache_key } = await json(req) as {
    messages: Message[]; model: string; tools: unknown; prompt_cache_key?: string
  }
  requests.push(inspect(messages, tools, prompt_cache_key))
  const invoke = turn === 1 && requests.length === 1
  const id = `chatcmpl-${turn}-${requests.length}`
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function send(delta: object, finish_reason: string | null = null) {
    res.write(`data: ${JSON.stringify({ id, model, created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }], usage: finish_reason ? simulatedUsage : undefined })}\n\n`)
  }
  if (invoke) send({ role: 'assistant', tool_calls: [call] })
  else {
    send({ role: 'assistant', content: prefix })
    sample = await live(liveUrl, prefix)
    send({ content: '完成。' })
  }
  send({}, invoke ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
})

async function probe() {
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  assert.ok(address && typeof address === 'object')
  mkdirSync(agentDir)
  const lab = { api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'lab-test-key', models: [{ id: 'scout', compat: { promptCacheKeyMode: 'enabled' } }] }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const app = await serve(dir, agentDir, true)
  try {
    const { id: agentId } = await app.request('/agents', { name: '北辰', role: '咨询', provider: 'lab', model: 'scout' })
    const sessions = new Set<string>()
    const turns = []
    let replyTo: number | undefined
    for (const question of questions) {
      turn = turns.length + 1
      prefix = `第${turn}轮回复，`
      sample = undefined
      const { id } = await app.request('/mail', { agentId, question, replyTo, requestId: crypto.randomUUID() })
      liveUrl = `${app.url}/api/live/mail/${id}`
      let mail: Mail = await app.request(`/mail/${id}/wake`, {})
      for (let i = 0; mail.status === 'running' && i < 400; i++) {
        await delay(50)
        mail = (await app.request('/mail')).find((m: Mail) => m.id === id)
      }
      assert.equal(mail.status, 'succeeded', mail.error ?? question)
      assert.equal(mail.taskId, null)
      assert.equal(mail.replyTo, replyTo ?? null)
      assert.equal(mail.answer, prefix + '完成。')
      assert.ok(mail.sessionId && sample && firstResult)
      assert.equal(requests.length, turn === 1 ? 2 : 1)
      assert.ok(requests[0].users.length)
      if (turn === 1) assert.ok(requests[1].exactFirstToolResult)
      for (const request of requests) assert.equal(request.cacheKey, mail.sessionId)
      sessions.add(mail.sessionId)
      turns.push({ turn, id, replyTo: mail.replyTo, question, sessionId: mail.sessionId,
        requests: requests.splice(0), liveBeforeFinish: sample, answer: mail.answer })
      replyTo = id
    }
    const count = turns.flatMap(t => t.requests).length
    return { provider: 'loopback/openai-completions', tool: call, resultMarker: 'task_search',
      simulatedUsagePerRequest: simulatedUsage, actualUsage: { tokens: null, cache: null, cost: null },
      distinctSessions: sessions.size,
      simulatedTotals: { requests: count, promptTokens: count * simulatedUsage.prompt_tokens,
        cachedTokens: count * simulatedUsage.prompt_tokens_details.cached_tokens, outputTokens: count * simulatedUsage.completion_tokens },
      turns }
  } finally { await app.close() }
}

const timeout = setTimeout(() => { throw Error('Conversation probe timed out') }, 60000)
try {
  const report = JSON.stringify(await probe(), null, 2) + '\n'
  if (process.argv[2]) writeFileSync(process.argv[2], report)
  else process.stdout.write(report)
} finally {
  clearTimeout(timeout)
  provider.closeAllConnections()
  await provider[Symbol.asyncDispose]()
  rmSync(dir, { recursive: true, force: true })
}
