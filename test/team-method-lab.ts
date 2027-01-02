import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, posix } from 'node:path'
import { json } from 'node:stream/consumers'
import type { TestContext } from 'node:test'
import { serve } from './fixture.ts'

interface Message {
  role: string
  content: string | { text: string }[]
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
}
type Request = { model: string; messages: Message[] }

// A call counts only once Pi sends its result back to the model.
export function toolResults(dir: string) {
  return readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').flatMap(line => {
    const { model, messages }: Request = JSON.parse(line)
    const result = messages.at(-1)!
    if (result.role !== 'tool') return []
    const call = messages.at(-2)?.tool_calls?.[0]
    assert.ok(call && call.id === result.tool_call_id)
    assert.ok(typeof result.content === 'string')
    const { path }: { path?: string } = JSON.parse(call.function.arguments)
    return [{ model, name: call.function.name, path, result: result.content }]
  })
}

function currentTurn({ model, messages }: Request) {
  const turn = messages.slice(messages.findLastIndex(m => m.role === 'user'))
  const input = turn[0].content
  const prompt = typeof input === 'string' ? input : input.map(part => part.text).join('')
  return { model, prompt, results: turn.filter(m => m.role === 'tool') }
}

function reply({ model, prompt, results }: ReturnType<typeof currentTurn>): string | [string, object] {
  if (model === 'lead') {
    if (results.length) return String(results[0].content)
    if (prompt.includes('本轮回报：')) return ['read', { path: 'stock.ts' }]
    return ['dispatch_team', { developerId: 2, requests: [
      { agentId: 2, question: '修正零库存判断' }, { agentId: 3, question: '独立核对零库存规则' },
    ], nextStep: '从开发版本核对修改与分歧' }]
  }
  const worker = prompt.split('\n')[0].match(/^Read (.+) before anything else\.$/)?.[1]
  if (!worker) return '未收到接手约定'
  const paths = [worker, posix.join(posix.dirname(worker), 'fix.md'), posix.join(posix.dirname(worker), '../verify/SKILL.md'), 'stock.ts']
  if (results.length < paths.length) return ['read', { path: paths[results.length] }]
  if (model === 'review') return `分歧：预订仍需显示零库存，原式 ${results.at(-1)!.content}`
  if (results.length === paths.length) return ['edit', { path: 'stock.ts', edits: [{ oldText: '>= 0', newText: '> 0' }] }]
  if (results.length === paths.length + 1) return ['read', { path: 'stock.ts' }]
  return `现货排除零库存，改为 ${results.at(-1)!.content}`
}

// Only answer model requests. The service owns dispatch, execution and recovery.
export async function methodLab(t: TestContext, dir: string, respond = reply) {
  const agentDir = join(dir, 'pi-config')
  mkdirSync(agentDir)
  const server = createServer(async (req, res) => {
    if (req.method === 'HEAD') return void res.writeHead(204).end()
    const request = await json(req) as Request
    appendFileSync(join(dir, 'requests.jsonl'), JSON.stringify(request) + '\n')
    const response = respond(currentTurn(request))
    const id = crypto.randomUUID()
    const delta = typeof response === 'string' ? { content: response } : { tool_calls: [{ index: 0, id, type: 'function',
      function: { name: response[0], arguments: JSON.stringify(response[1]) } }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', model: request.model, created: 1, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    chunk({ role: 'assistant', ...delta }, null)
    chunk({}, typeof response === 'string' ? 'stop' : 'tool_calls')
    res.end('data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('未取得回环端口')
  const lab = { api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'local-only',
    models: [{ id: 'lead' }, { id: 'scout' }, { id: 'review' }] }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const crash = join(dir, 'crash-at')
  let app: Awaited<ReturnType<typeof serve>>
  async function boot(condition?: string) {
    if (condition) writeFileSync(crash, JSON.stringify({ when: 'after', condition }))
    else rmSync(crash, { force: true })
    app = await serve(dir, agentDir, true, false, undefined, new URL('./team-method-process.mjs', import.meta.url))
    return app
  }
  async function waitForCrash() {
    await t.waitFor(() => assert.rejects(app.request('/desk')), { timeout: process.platform === 'win32' ? 36000 : 18000 })
    await assert.rejects(app.close(), process.platform === 'win32' ? /服务异常退出 1$/ : /SIGKILL/)
    if (process.platform === 'win32') assert.equal(readFileSync(join(dir, 'crashed-after'), 'utf8'), readFileSync(crash, 'utf8'))
  }
  t.after(async () => {
    try { await app?.close().catch(error => assert.match(error.message, process.platform === 'win32' ? /服务异常退出 1$/ : /SIGKILL/)) }
    finally {
      await server[Symbol.asyncDispose]()
      for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
      }
      for (const path of [dir, dir + '-project']) rmSync(path, { recursive: true, force: true })
    }
  })
  return { boot, waitForCrash }
}
