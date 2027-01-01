import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { openWorkspace } from '../src/development.ts'
import { piTools, piWorkspaceTools } from '../src/pi-tools.ts'
import type { PiExecutionTool } from '../src/pi-execution.ts'

const darwin = { skip: process.platform !== 'darwin', timeout: 20000 }

type Request = { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] }

async function lab(t: TestContext, code: string) {
  const home = mkdtempSync(join(tmpdir(), 'pi-codemode-'))
  const db = new DatabaseSync(':memory:')
  const env = process.env
  process.env = { HOME: home, PI_CODING_AGENT_DIR: home, SWITCHBOARD_LAB: '1',
    PATH: '/usr/bin:/bin', SWITCHBOARD_MAC_BROWSERS: env.SWITCHBOARD_MAC_BROWSERS }
  t.after(() => {
    process.env = env
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const requests: Request[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req) as Request)
    const first = requests.length === 1
    const delta = first ? { tool_calls: [{ index: 0, id: 'script', type: 'function',
      function: { name: 'codemode', arguments: JSON.stringify({ code }) } }] } : { content: '核对结束' }
    res.setHeader('Content-Type', 'text/event-stream')
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n')
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local-only', models: [{ id: 'selected' }] }
  writeFileSync(join(home, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const events: JsonAgentSessionEvent[] = []
  async function run(tools: PiExecutionTool[], codemode: boolean) {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(14000)])
    const pi = await openPiExecution({ db, signal, tools, codemode, owner: { kind: 'run', id: 'run' },
      provider: 'lab', model: 'selected', systemPrompt: '核对报价', check() {}, onEvent: event => events.push(event) })
    try {
      await pi.prompt({ text: '读取本次报价' })
      return (await pi.entries()).entries
    } finally { await pi.close() }
  }
  return { db, home, run, requests, events }
}

test('原生 QuickJS 只列本次工具，读取隔离副本后把结果交回同一模型', darwin, async t => {
  const { home, requests, events, run } = await lab(t, `
    return [typeof models, ALL_TOOLS.map(t => t.name), await tools.read({path:'price'})]
  `)
  const project = join(home, 'project')
  const board = join(home, 'board')
  mkdirSync(project)
  mkdirSync(board)
  writeFileSync(join(project, 'price'), 'original')
  const workspace = await openWorkspace(board, crypto.randomUUID(), project)
  try {
    await workspace.write('price', '42')
    const tools = piWorkspaceTools(project, workspace, { id: 'selected', input: ['text'] })
    await run(piTools(tools.filter(tool => tool.name === 'read')), true)
    assert.deepEqual(requests[0].tools?.map(t => t.function.name).sort(), ['codemode', 'read'])
    assert.equal(requests.length, 2)
    assert.match(requests[1].messages.at(-1)!.content, /\["undefined",\["read"\],"42"\]/)
    assert.equal(readFileSync(join(project, 'price'), 'utf8'), 'original')
    const result = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'read')
    assert.ok(result && result.type === 'tool_execution_end')
    assert.equal(result.parentToolCallId, 'script')
    assert.equal(result.isError, false)
    assert.deepEqual(result.result.content, [{ type: 'text', text: '42' }])
  } finally { await workspace.close() }
})
