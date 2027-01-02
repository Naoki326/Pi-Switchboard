import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'
import type { Task } from '../src/model.ts'
import { agentPeers } from '../src/agent-peers.ts'
import { agentMessage } from '../src/agent-messages.ts'

test('real Pi sends A2A consultation, review and a round that resumes only once after restart', { timeout: 60_000 }, async t => {
  const sends: { text: string; id: string }[] = []
  let polls = 0
  let done = false
  const peer = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    const answer = (data: unknown) => res.end(JSON.stringify(data))
    if (req.url === '/.well-known/agent-card.json') return answer({ name: 'Externally hosted agent', supportedInterfaces: [
      { url: endpoint, protocolVersion: '1.0', protocolBinding: 'JSONRPC' },
    ] })
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
    const result = (value: unknown) => answer({ jsonrpc: '2.0', id, result: value })
    const task = { id: 'peer-task', contextId: 'peer-round', status: { state: 'TASK_STATE_WORKING' } }
    if (method === 'SendMessage') {
      const { messageId, parts } = params.message
      sends.push({ id: messageId, text: parts[0].text })
      return parts[0].text === '异步核对' ? result({ task }) : result({ message: { messageId: `reply-${messageId}`, contextId: 'peer-talk',
        role: 'ROLE_AGENT', parts: [{ text: parts[0].text === '私下核对' ? '不要公开的意见原文' : '对端公开复核' }] } })
    }
    assert.equal(method, 'GetTask')
    assert.equal(params.id, 'peer-task')
    polls++
    result(done ? { ...task, status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ artifactId: 'report', name: 'Peer report', parts: [{ text: 'Independent peer report' }] }] } : task)
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(() => { peer.closeAllConnections(); peer.close() })
  const address = peer.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = `http://127.0.0.1:${address.port}/rpc`
  const dir = temporaryRoot('switchboard-a2a-')
  const lab = await simulator(dir)
  t.after(lab.close)
  let app = await serve(dir, lab.agentDir, true)
  t.after(() => app.close())
  const lead = await app.request('/agents', { name: '负责人', role: '核对协作结果', provider: 'lab', model: 'lead' })
  const worker = await app.request('/agents', { name: '对端成员', role: '只读核对', provider: 'lab', model: 'scout' })
  writeFileSync(join(dir, 'a2a.json'), JSON.stringify({ peers: { [worker.id]: { endpoint } } }))
  const { id: taskId } = await app.request('/tasks', { goal: '回环 A2A 协作' })
  const team = await app.request(`/tasks/${taskId}/team`, { revision: 0, ownerAgentId: lead.id, participantIds: [] })
  const { id: origin } = await app.request(`/tasks/${taskId}/runs`, { agentId: lead.id,
    transferId: team.teamChanges[0].id, consultantIds: [worker.id], requestId: 'first' })
  await waitRun(app, origin, r => r.status === 'succeeded')
  const waiting = AbortSignal.any([t.signal, AbortSignal.timeout(12_000)])
  while (!polls) await wait(40, undefined, { signal: waiting })
  await app.close()
  done = true
  app = await serve(dir, lab.agentDir, true)
  let runs: Task['runs'] = []
  while (!runs.some(r => r.resumedFrom === origin && r.submission?.kind === 'formal')) {
    runs = (await app.request('/tasks'))[0].runs
    await wait(40, undefined, { signal: t.signal })
  }
  assert.equal(runs.length, 2, '远端派发不启动本地等价工作')
  assert.equal(runs.filter(r => r.resumedFrom === origin).length, 1)
  assert.match(runs.find(r => r.resumedFrom === origin)!.output, /见实际产物/)
  assert.deepEqual(sends.map(send => send.text), ['私下核对', '公开复核', '异步核对'])
  assert.equal(new Set(sends.map(send => send.id)).size, 3)
  const { exchanges } = await app.request(`/runs/${origin}/report`)
  assert.deepEqual(exchanges.map((exchange: { state: string }) => exchange.state), ['finished', 'finished', 'TASK_STATE_COMPLETED'])
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const board = db.prepare('SELECT text FROM board').all().map(row => row.text).join('\n')
    assert.match(board, /对端公开复核/)
    assert.doesNotMatch(board, /不要公开的意见原文/)
    assert.equal(db.prepare("SELECT count(*) n FROM run_actions WHERE runId=? AND label LIKE 'A2A %'").get(origin)?.n, 0)
  } finally { db.close() }
})

test('an unknown A2A result blocks an equivalent private request and is checked by Task ID after restart', { timeout: 10_000 }, async t => {
  const previous = process.env.SWITCHBOARD_LAB
  process.env.SWITCHBOARD_LAB = '1'
  t.after(() => { if (previous === undefined) delete process.env.SWITCHBOARD_LAB; else process.env.SWITCHBOARD_LAB = previous })
  const requests: string[] = []
  let cancelPending = false
  let acceptCancel = false
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'GET') return res.end(JSON.stringify({ name: 'Peer', supportedInterfaces: [
      { url: endpoint, protocolVersion: '1.0', protocolBinding: 'JSONRPC' },
    ] }))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { method, id, params } = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(method)
    const task = { id: 'receipt-id', contextId: 'peer-context', status: {
      state: cancelPending ? (acceptCancel ? 'TASK_STATE_CANCELED' : 'TASK_STATE_WORKING')
        : method === 'SendMessage' ? 'TASK_STATE_UNSPECIFIED' : 'TASK_STATE_CANCELED',
    } }
    if (method !== 'SendMessage') assert.equal(params.id, task.id)
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'SendMessage' ? { task } : task }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = `http://127.0.0.1:${address.port}/rpc`
  const dir = temporaryRoot('switchboard-a2a-unknown-')
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  t.after(() => db.close())
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,taskId INTEGER,status TEXT,retryOf TEXT);
    CREATE TABLE pending_rounds(id TEXT PRIMARY KEY);
    INSERT INTO runs VALUES ('a',1,'running',NULL),('b',1,'running','a');`)
  const binding = { endpoint }
  const member = { id: 2, name: '独立成员' }
  const peers = agentPeers(db, dir)
  const id = peers.reserve('a', member, 'consult', binding, agentMessage('a', '核对唯一材料'))
  await assert.rejects(peers.answer(id, 'a', t.signal), /未返回可识别/)
  assert.equal(peers.receipts('a')[0].state, 'unknown')
  await peers.close()
  const restored = agentPeers(db, dir)
  t.after(() => restored.close())
  assert.throws(() => restored.reserve('b', member, 'round-private', binding, agentMessage('b', '核对唯一材料')), /不重新发送/)
  restored.reconcile()
  while (restored.receipts('a')[0].state === 'unknown') await wait(20, undefined, { signal: t.signal })
  assert.deepEqual(requests, ['SendMessage', 'GetTask'])
  assert.equal(restored.receipts('a')[0].state, 'TASK_STATE_CANCELED')

  cancelPending = true
  db.prepare("INSERT INTO pending_rounds VALUES ('b')").run()
  restored.reserve('b', member, 'round-public', binding, agentMessage('b', '另一项核对'))
  restored.reconcile()
  while (!restored.receipts('b')[0].taskId) await wait(20, undefined, { signal: t.signal })
  restored.withdraw('b')
  restored.reconcile()
  while (!requests.includes('CancelTask')) await wait(20, undefined, { signal: t.signal })
  assert.equal(restored.receipts('b')[0].state, 'TASK_STATE_WORKING')
  assert.deepEqual(restored.round('b'), { reports: [], replies: [] })
  acceptCancel = true
  while (restored.receipts('b')[0].state !== 'TASK_STATE_CANCELED') {
    restored.reconcile()
    await wait(20, undefined, { signal: t.signal })
  }
  assert.deepEqual(requests, ['SendMessage', 'GetTask', 'SendMessage', 'CancelTask', 'GetTask'])
})
