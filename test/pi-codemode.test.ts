import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import type { JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { outbound } from '../src/outbound.ts'
import { actionJournal, installActionReferences } from '../src/run-actions.ts'
import { openWorkspace } from '../src/development.ts'
import { piTools, piWorkspaceTools } from '../src/pi-tools.ts'
import type { PiExecutionTool } from '../src/pi-execution.ts'

const isolated = { skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 20000 }

type Request = { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] }

async function lab(t: TestContext, code: string) {
  const home = mkdtempSync(join(tmpdir(), 'pi-codemode-'))
  const db = new DatabaseSync(':memory:')
  const env = process.env
  process.env = { HOME: home, PI_CODING_AGENT_DIR: home, SWITCHBOARD_LAB: '1',
    PATH: process.platform === 'win32' ? env.PATH : '/usr/bin:/bin', SWITCHBOARD_MAC_BROWSERS: env.SWITCHBOARD_MAC_BROWSERS }
  t.after(() => {
    process.env = env
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const requests: Request[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req) as Request)
    const first = requests.at(-1)!.messages.at(-1)?.role === 'user'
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
  const controller = new AbortController()
  async function run(tools: PiExecutionTool[], codemode: boolean, options: {
    session?: string; observe?(event: JsonAgentSessionEvent): void
  } = {}) {
    const signal = AbortSignal.any([controller.signal, t.signal, AbortSignal.timeout(14000)])
    const pi = await openPiExecution({ db, signal, tools, codemode, session: options.session, owner: { kind: 'run', id: 'run' },
      provider: 'lab', model: 'selected', systemPrompt: '核对报价', check() {},
      onEvent(event) { events.push(event); options.observe?.(event) } })
    try {
      await pi.prompt({ text: '读取本次报价' })
      return (await pi.entries()).entries
    } finally { await pi.close() }
  }
  return { db, home, run, requests, events, controller }
}

test('Pi 安装缺少原生脚本 worker 或 QuickJS 时仅阻断 Codemode，开箱即说明缺失能力', isolated, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-incomplete-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agent = 'node_modules/@earendil-works/pi-coding-agent'
  for (const file of ['src/pi-isolate.ts', 'src/pi-keeper.ts', 'src/pi-launch.ts', 'src/pi-bridge.mjs',
    'src/macos-sandbox-members.ts', `${agent}/package.json`, `${agent}/dist/bundle`, 'node_modules/jiti',
    'node_modules/quickjs-wasi/package.json']) {
    cpSync(join(import.meta.dirname, '..', file), join(root, file), {
      recursive: true, filter: path => !path.endsWith('codemode-worker.js'),
    })
  }
  if (process.platform === 'win32') {
    writeFileSync(join(root, 'src/windows-sandbox.ts'), `export { runWindows } from '${new URL('../src/windows-sandbox.ts', import.meta.url)}'`)
  }
  const entry = pathToFileURL(join(root, 'src/pi-isolate.ts')).href
  const { openPiIsolation } = await import(entry) as typeof import('../src/pi-isolate.ts')
  const start = (codemode: boolean) => openPiIsolation(t.signal, { kind: 'execution', codemode }).then(box => box.close())
  await assert.rejects(start(true), /Codemode.*worker/)
  const worker = `${agent}/dist/bundle/chunks/codemode-worker.js`
  cpSync(join(import.meta.dirname, '..', worker), join(root, worker))
  await assert.rejects(start(true), /Codemode.*QuickJS 运行时/)
  await start(false)
})

test('禁用 Codemode 时不声明工具，也不执行模型沿用的旧调用', isolated, async t => {
  const { home, requests, run } = await lab(t, `store('price', 42); return '已保存报价'`)
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const header = SessionManager.inMemory(home).getHeader()!
  const previous = await run([], true, { session: JSON.stringify(header) + '\n' })
  assert.match(requests[1].messages.at(-1)!.content, /已保存报价/)
  const session = [header, ...previous].map(e => JSON.stringify(e)).join('\n') + '\n'
  const entries = await run([], false, { session })
  assert.deepEqual(requests[2].tools ?? [], [])
  assert.doesNotMatch(requests[3].messages.at(-1)!.content, /已保存报价/)
  assert.equal(entries.filter(e => e.type === 'custom' && e.customType === 'codemode-store').length, 1)
  const result = entries.findLast(e => e.type === 'message' && e.message.role === 'toolResult')
  assert.ok(result?.type === 'message' && result.message.role === 'toolResult' && result.message.isError)
})

async function software(home: string) {
  const project = join(home, 'project')
  const board = join(home, 'board')
  mkdirSync(project)
  mkdirSync(board)
  writeFileSync(join(project, 'price'), 'original')
  const workspace = await openWorkspace(board, crypto.randomUUID(), project)
  return { project, workspace, tools: piWorkspaceTools(project, workspace, { id: 'selected', input: ['text'] }) }
}

test('原生 QuickJS 只列本次工具，读取隔离副本后把结果交回同一模型', isolated, async t => {
  const { db, home, requests, events, run } = await lab(t, `
    return [typeof models, ALL_TOOLS.map(t => t.name), await tools.read({path:'price'})]
  `)
  const { project, workspace, tools } = await software(home)
  try {
    await workspace.write('price', '42')
    await run(piTools(tools.filter(tool => tool.name === 'read')), true)
    assert.deepEqual(requests[0].tools?.map(t => t.function.name).sort(), ['codemode', 'read'])
    assert.equal(requests.length, 2)
    assert.deepEqual(outbound(db).history({ kind: 'run', id: 'run' }).map(attempt => attempt.state), ['finished', 'finished'])
    assert.match(requests[1].messages.at(-1)!.content, /\["undefined",\["read"\],"42"\]/)
    assert.equal(readFileSync(join(project, 'price'), 'utf8'), 'original')
    const result = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'read')
    assert.ok(result && result.type === 'tool_execution_end')
    assert.equal(result.parentToolCallId, 'script')
    assert.equal(result.isError, false)
    assert.deepEqual(result.result.content, [{ type: 'text', text: '42' }])
  } finally { await workspace.close() }
})

test('中途停止脚本取消在途副本命令，不继续写文件或发送模型请求', isolated, async t => {
  const { home, requests, controller, run } = await lab(t, `
    await tools.bash({command:'printf started; sleep 2; printf late >price', timeout:5})
    await tools.write({path:'price', content:'after'})
  `)
  const { workspace, tools } = await software(home)
  try {
    const stopped = Error('本次执行已停止')
    await assert.rejects(run(piTools(tools), true, {
      observe(event) {
        if (event.type === 'tool_execution_update' && event.toolName === 'bash' && event.parentToolCallId === 'script'
          && JSON.stringify(event.partialResult.content).includes('started')) controller.abort(stopped)
      },
    }), error => error === stopped)
    await delay(2100, undefined, { signal: t.signal }) // Observe past the command's scheduled write.
    assert.equal(requests.length, 1)
    assert.equal((await workspace.readFile('price')).toString(), 'original')
  } finally { await workspace.close() }
})

test('脚本的写入和失败命令逐次留存真实检查点、动作回执与原生子调用结果', isolated, async t => {
  const { home, db, requests, events, run } = await lab(t, `
    await tools.write({path:'price', content:'45'})
    const check = await tools.bash({command:'printf 7 >>price; printf checked; exit 3', timeout:4})
    store('status', check.exit_code)
    return [check.exit_code, check.output, await tools.read({path:'price'})]
  `)
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, taskId, retryOf, resumedFrom, parentRunId, sourceRunId, recovery);
    INSERT INTO runs(id,taskId) VALUES ('run',1);
    CREATE TABLE run_actions(id INTEGER PRIMARY KEY, runId, label, fingerprint, state, external);
    CREATE TABLE revisions(runId PRIMARY KEY, data)`)
  installActionReferences(db)
  const journal = actionJournal(db, 'run')
  const { project, workspace, tools } = await software(home)
  try {
    const saved: string[] = []
    const checkpoint = async () => {
      const revision = await workspace.snapshot()
      db.prepare('INSERT OR REPLACE INTO revisions VALUES (?,?)').run('run', JSON.stringify(revision))
      saved.push(revision.tree)
    }
    const entries = await run(piTools(tools, { journal, checkpoint }), true)
    assert.match(requests[1].messages.at(-1)!.content, /\[3,"checked","457"\]/)
    assert.equal(readFileSync(join(project, 'price'), 'utf8'), 'original')
    assert.equal(saved.length, 2)
    assert.notEqual(saved[0], saved[1])
    assert.equal(saved[1], (await workspace.snapshot()).tree)
    await journal.reconcile(async () => undefined, true)
    assert.deepEqual(db.prepare('SELECT label,state FROM run_actions ORDER BY id').all().map(row => [row.label, row.state]),
      [['write', 'completed'], ['bash', 'failed']])
    const end = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'bash')
    assert.ok(end?.type === 'tool_execution_end' && end.isError)
    assert.equal(end.result.structuredContent.exit_code, 3)
    const result = entries.find(e => e.type === 'message' && e.message.role === 'toolResult')
    assert.ok(result?.type === 'message' && result.message.role === 'toolResult')
    assert.deepEqual(result.message.nestedCalls?.calls.map(c => [c.name, c.status]),
      [['write', 'ok'], ['bash', 'error'], ['read', 'ok']])
    assert.ok(entries.some(e => e.type === 'custom' && e.customType === 'codemode-store'))
  } finally { await workspace.close() }
})
