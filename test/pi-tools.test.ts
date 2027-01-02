import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import { SessionManager, createReadToolDefinition, defineTool, type JsonAgentSessionEvent } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { actionJournal, installActionReferences } from '../src/run-actions.ts'
import { workReader, type WorkContext } from '../src/run-context.ts'
import { submissionTool } from '../src/submission-tool.ts'
import { piMcpTools, piTools, piWorkspaceTools } from '../src/pi-tools.ts'
import { openWorkspace } from '../src/development.ts'

const isolated = { skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 25000 }

async function lab(t: TestContext, calls: { name: string; args: object }[]) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-tools-'))
  const db = new DatabaseSync(':memory:')
  const env = process.env
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1',
    PATH: process.platform === 'win32' ? env.PATH : '/usr/bin:/bin', SWITCHBOARD_MAC_BROWSERS: env.SWITCHBOARD_MAC_BROWSERS }
  t.after(() => {
    process.env = env
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const requests: { messages: { role: string; content: string }[] }[] = []
  const server = createServer(async (req, res) => {
    const call = calls[requests.length]
    requests.push(await json(req) as typeof requests[number])
    const delta = call ? { tool_calls: [{ index: 0, id: `call${requests.length}`, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: '核对结束' }
    res.setHeader('Content-Type', 'text/event-stream')
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n')
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const provider = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local-only', models: [{ id: 'selected' }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab: provider } }))
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const events: JsonAgentSessionEvent[] = []
  async function run(tools: ReturnType<typeof piTools>) {
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(18000)])
    const pi = await openPiExecution({ db, signal, tools, owner: { kind: 'run', id: 'run' },
      provider: 'lab', model: 'selected', systemPrompt: '核对报价', check() {}, onEvent: event => events.push(event) })
    try {
      await pi.prompt({ text: '本次报价' })
      return (await pi.entries()).entries
    } finally { await pi.close() }
  }
  return { db, dir, run, requests, events }
}

function journalFor(db: DatabaseSync, current?: () => void) {
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, taskId, retryOf, resumedFrom, parentRunId, sourceRunId, recovery);
    INSERT INTO runs(id,taskId) VALUES ('run',1);
    CREATE TABLE run_actions(id INTEGER PRIMARY KEY, runId, label, fingerprint, state, external);
    CREATE TABLE revisions(runId, data)`)
  installActionReferences(db)
  return actionJournal(db, 'run', false, current)
}

test('失效任期不能提交，插件的失败结果不确认外部动作或允许重发', { timeout: 5000 }, async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE artifact_drafts(runId,attempt)')
  let current = false
  const journal = journalFor(db, () => { if (!current) throw Error('执行已失效') })
  const submit = submissionTool(db, 'run', brief(), async () => undefined)
  const plugin = defineTool({
    name: 'proof', label: '查证', description: '查证原件', parameters: Type.Object({ id: Type.Integer() }),
    async execute(_, { id }) { return { content: [{ type: 'text', text: '未知' }], isError: true, details: { id } } },
  })
  const [delivery, proof] = piTools([submit], { journal, plugins: [plugin] })
  await assert.rejects(delivery.execute('late', { report: '报告', evidence: '原件' }, t.signal, () => {}), /失效/)
  current = true
  const result = await proof.execute('once', { id: '6' }, t.signal, () => {})
  assert.equal(result.isError, true)
  assert.deepEqual(result.details, { id: 6 })
  await assert.rejects(proof.execute('retry', { id: 6 }, t.signal, () => {}), /未重复/)
  await assert.rejects(journal.reconcile(async () => undefined, true), /待核对/)
})

test('原生 Pi 的读写、兼容编辑和 Bash 仅作用于隔离副本，失败也保存修改并记录退出码', isolated, async t => {
  const { db, dir, requests, run, events } = await lab(t, [
    { name: 'write', args: { path: 'price', content: '42' } },
    { name: 'edit', args: { path: 'price', oldText: '42', newText: '45' } },
    { name: 'read', args: { path: 'price' } },
    { name: 'bash', args: { command: 'printf 7 >>price; printf checked; exit 3', timeout: 4 } },
  ])
  const project = join(dir, 'project')
  const board = join(dir, 'board')
  mkdirSync(board)
  mkdirSync(project)
  writeFileSync(join(project, 'price'), 'original')
  const workspace = await openWorkspace(board, crypto.randomUUID(), project)
  try {
    let current = true
    const journal = journalFor(db, () => { if (!current) throw Error('任期已变') })
    const trees: string[] = []
    const checkpoint = async () => {
      const revision = await workspace.snapshot()
      trees.push(revision.tree)
      db.exec('DELETE FROM revisions')
      db.prepare('INSERT INTO revisions VALUES (?,?)').run('run', JSON.stringify(revision))
    }
    const tools = piTools(piWorkspaceTools(project, workspace, { id: 'selected', input: ['text'] }), { journal, checkpoint })
    assert.ok(tools.every(tool => tool.executionMode === 'sequential'))
    assert.throws(() => piTools([defineTool(createReadToolDefinition(project))]), /read/)
    await run(tools)
    assert.equal(requests[3].messages.at(-1)?.content, '45')
    assert.match(requests[4].messages.at(-1)!.content, /checked/)
    const results = events.filter(e => e.type === 'tool_execution_end')
    assert.equal(results[3].isError, true)
    assert.equal(results[3].result.structuredContent.exit_code, 3)
    assert.equal(results[3].result.structuredContent.output, 'checked')
    assert.equal((await workspace.readFile('price')).toString(), '457')
    assert.equal(readFileSync(join(project, 'price'), 'utf8'), 'original')
    assert.equal(new Set(trees).size, 3)
    assert.equal(trees.at(-1), (await workspace.snapshot()).tree)
    await journal.reconcile(async () => undefined, true)
    const read = tools.find(tool => tool.name === 'read')!
    await assert.rejects(read.execute('outside', { path: '../models.json' }, t.signal, () => {}))
    const bash = tools.find(tool => tool.name === 'bash')!
    const stop = new AbortController()
    const command = 'printf started; sleep 3; printf late >>price'
    await assert.rejects(bash.execute('stopping', { command, timeout: 4 }, stop.signal, result => {
      if (result.content.some(part => part.type === 'text' && part.text.includes('started'))) {
        current = false
        stop.abort()
      }
    }))
    assert.ok(stop.signal.aborted)
    assert.equal((await workspace.readFile('price')).toString(), '457')
    assert.equal(trees.length, 3, '失效派发不得再保存快照')
  } finally { await workspace.close() }
})

test('原生 Pi 的 MCP 写入靠独立查回执确认，禁止换号重复和未隔离的服务', isolated, async t => {
  const publish = { server: 'lab', tool: 'publish', args: { operationId: 'op-1', quote: 42 } }
  const { db, dir, run, requests } = await lab(t, [
    { name: 'mcp_list', args: { server: 'lab' } },
    { name: 'mcp_call', args: publish },
    { name: 'mcp_call', args: { ...publish, args: { operationId: 'op-2', quote: 42 } } },
  ])
  const journal = journalFor(db)
  const ledger: object[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    if (req.url === '/redirect') return res.writeHead(307, { location: '/unexpected' }).end()
    if (req.url !== '/service') ledger.push({ unexpected: req.url })
    const { method, id, params } = await json(req) as { method: string; id?: number; params: any }
    if (id === undefined) return res.writeHead(202).end()
    let result
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
    if (method === 'tools/list') result = { tools: ['publish', 'operation_status'].map(name => ({
      name, inputSchema: name === 'publish' ? { type: 'object', required: ['quote'], properties: { quote: { type: 'number' } } } : { type: 'object' },
      annotations: { readOnlyHint: name === 'operation_status' },
    })) }
    if (method === 'tools/call') {
      ledger.push(params)
      result = params.name === 'publish' ? { content: [{ type: 'text', text: '已受理' }] }
        : { content: [], structuredContent: { operationId: 'op-1', state: 'completed' } }
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: {
    lab: { url: origin + '/service', readOnly: ['operation_status'] },
    redirect: { url: origin + '/redirect' }, bare: { command: 'not-a-program' },
    external: { url: 'https://invalid.invalid/mcp' },
  } }))
  const mcp = piMcpTools(dir, '回环', t.signal, {}, { mailId: 1, allowAll: () => true }, 'inspect', journal)
  try {
    const tools = piTools(mcp.tools, { journal })
    await run(tools)
    assert.match(requests[1].messages.at(-1)!.content, /operation_status/)
    assert.match(requests[3].messages.at(-1)!.content, /未重复/)
    assert.doesNotMatch(JSON.stringify(requests), /127\.0\.0\.1/)
    await journal.reconcile(mcp.lookup, true)
    const [list, call] = tools
    const invalid = { ...publish, args: { operationId: 'op-bad' } }
    await assert.rejects(call.execute('invalid', invalid, t.signal, () => {}), /参数/)
    for (const name of ['bare', 'external']) await assert.rejects(list.execute(name, { server: name }, t.signal, () => {}), new RegExp(name))
    await assert.rejects(list.execute('redirect', { server: 'redirect' }, t.signal, () => {}))
    const builtin = await list.execute('builtin', { server: 'pi-switchboard' }, t.signal, () => {})
    assert.match(JSON.stringify(builtin.content), /task_search/)
    assert.deepEqual(ledger, [
      { name: 'publish', arguments: publish.args },
      { name: 'operation_status', arguments: { tool: 'publish', operationId: 'op-1' } },
    ])
  } finally { await mcp.close() }
})

function brief(): WorkContext {
  return { brief: '核对报价', requirements: '', team: '', handovers: '', materials: '', priorRequest: '', board: () => [] }
}

test('具名交付工具只记录通过校验的原始提交，拒绝未知工具和已停派发', { timeout: 5000 }, async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE artifact_drafts(runId, attempt); INSERT INTO artifact_drafts VALUES ('run', 'v2')`)
  const work = brief()
  const submit = submissionTool(db, 'run', work, async () => 'tree-1')
  assert.throws(() => piTools([{ ...submit, name: 'other' }]), /other/)
  const [tool] = piTools([submit])
  assert.equal(tool.executionMode, 'sequential')
  const args = { report: '价格不变', evidence: '报价原件' }
  await assert.rejects(tool.execute('bad', { ...args, evidence: ' ' }, t.signal, () => {}), /evidence/)
  await assert.rejects(tool.execute('stop', args, AbortSignal.abort(), () => {}), { name: 'AbortError' })
  assert.equal(work.submission, undefined)
  const result = await tool.execute('send', args, t.signal, () => {})
  assert.deepEqual(work.submission, { ...args, gaps: [], tree: 'tree-1', draftAttempt: 'v2' })
  assert.deepEqual(result.content, [{ type: 'text', text: '已记录本次提交，结束时核对原件。' }])
})

test('原生 Pi 只查已核定的工作分支，宿主接收交件而不是最终说明', isolated, async t => {
  const { db, run, requests } = await lab(t, [
    { name: 'read_board', args: { section: 'history', runId: 'sibling' } },
    { name: 'read_board', args: { section: 'history', runId: 'parent' } },
    { name: 'submit_delivery', args: { report: '报价 42', evidence: '上轮报价' } },
  ])
  db.exec(`CREATE TABLE runs(id,taskId,sourceRunId,revision,replyTo,status,question,assignment,output,error);
    INSERT INTO runs(id,taskId,output) VALUES ('parent',1,'报价 42'), ('sibling',1,'别枝秘密'), ('run',1,NULL);
    CREATE TABLE artifact_drafts(runId,attempt)`)
  const manager = SessionManager.inMemory()
  manager.appendCustomEntry('switchboard.run', 'parent')
  const work = brief()
  const reader = workReader(db, 'run', work, manager.getBranch())
  const submit = submissionTool(db, 'run', work, async () => 'tree-2')
  await run(piTools([reader, submit]))
  assert.equal(requests[1].messages.at(-1)?.content, '本分支没有该执行')
  assert.match(requests[2].messages.at(-1)!.content, /报价 42/)
  assert.doesNotMatch(JSON.stringify(requests), /别枝秘密/)
  assert.equal(requests[3].messages.at(-1)?.content, '已记录本次提交，结束时核对原件。')
  assert.equal(work.submission?.report, '报价 42')
  assert.equal(work.submission?.tree, 'tree-2')
})
