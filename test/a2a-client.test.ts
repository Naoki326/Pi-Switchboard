import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type RequestListener, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { discoverA2aClient, TaskState } from '../src/a2a-client.ts'

const wellKnown = '/.well-known/agent-card.json'
const sendInput = { messageId: 'host-persisted-id', parts: [{ content: { $case: 'text' as const, value: 'synthetic' } }] }

async function listen(t: TestContext, handle: RequestListener) {
  const server = createServer(handle).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

function json(response: ServerResponse, body: unknown) {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

function card(url: string, protocolVersion = '1.0', tenant = '') {
  return { name: 'Synthetic local peer', supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion, tenant }] }
}

test('requires the lab gate and an explicit HTTP 127.0.0.1 port before discovery', { timeout: 5_000 }, async t => {
  let hits = 0
  const origin = await listen(t, (req, res) => { hits++; res.writeHead(404).end() })
  const endpoint = origin + '/rpc'
  process.env.SWITCHBOARD_LAB = '0'
  await assert.rejects(discoverA2aClient({ endpoint }, t.signal), /SWITCHBOARD_LAB/)
  process.env.SWITCHBOARD_LAB = '1'
  for (const bad of [endpoint.replace('127.0.0.1', 'localhost'), 'http://127.0.0.1/rpc',
    endpoint.replace('http:', 'https:'), endpoint.replace('http://', 'http://user:pass@'),
    endpoint + '?query', endpoint + '#fragment']) {
    await assert.rejects(discoverA2aClient({ endpoint: bad }, t.signal), /explicitly bound/)
  }
  assert.equal(hits, 0)
})

test('never follows redirects in discovery or in JSON-RPC, even to a local origin', { timeout: 5_000 }, async t => {
  process.env.SWITCHBOARD_LAB = '1'
  let redirected = 0
  let redirectCard = true
  let rpc = 0
  const other = await listen(t, (req, res) => { redirected++; res.writeHead(200).end() })
  const origin = await listen(t, (req, res) => {
    if (req.url === wellKnown && !redirectCard) return json(res, card(origin + '/rpc'))
    if (req.url === '/rpc') {
      rpc++
      return res.writeHead(307, { Location: origin + '/target' }).end()
    }
    if (req.url === '/target') { redirected++; return res.writeHead(200).end() }
    res.writeHead(307, { Location: other + '/target' }).end()
  })
  const binding = { endpoint: origin + '/rpc' }
  await assert.rejects(discoverA2aClient(binding, t.signal))
  redirectCard = false
  const client = await discoverA2aClient(binding, t.signal)
  await assert.rejects(client.send(sendInput, t.signal))
  assert.equal(rpc, 1)
  assert.equal(redirected, 0)
})

test('does not negotiate a different origin, route, tenant or protocol version from the card', { timeout: 5_000 }, async t => {
  process.env.SWITCHBOARD_LAB = '1'
  let foreign = 0
  let requests = 0
  let agentCard: unknown
  const other = await listen(t, (req, res) => { foreign++; res.writeHead(404).end() })
  const origin = await listen(t, (req, res) => {
    if (req.url === wellKnown) return json(res, agentCard)
    requests++
    res.writeHead(404).end()
  })
  const endpoint = origin + '/rpc'
  for (const advertised of [card(other + '/rpc'), card(origin + '/alternate'), card(endpoint, '0.3'), card(endpoint, '1.0', 'other')]) {
    agentCard = advertised
    await assert.rejects(discoverA2aClient({ endpoint }, t.signal), /does not advertise/)
  }
  assert.equal(requests, 0)
  assert.equal(foreign, 0)
})

test('passes through ambiguous sends and cancellation state without an automatic retry or inference', { timeout: 5_000 }, async t => {
  process.env.SWITCHBOARD_LAB = '1'
  const calls: { method: string; params: { id?: string; message?: { messageId: string } } }[] = []
  let replyId = 'remote-task'
  const origin = await listen(t, async (req, res) => {
    assert.equal(req.headers['a2a-version'], '1.0')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    if (req.url === wellKnown) return json(res, card(origin + '/rpc'))
    assert.equal(req.url, '/rpc')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { jsonrpc, id, method, params } = JSON.parse(Buffer.concat(chunks).toString())
    assert.equal(jsonrpc, '2.0')
    calls.push({ method, params })
    if (method === 'SendMessage') return req.socket.destroy()
    json(res, { jsonrpc, id, result: { id: replyId, contextId: 'remote-context', status: { state: 'TASK_STATE_WORKING' } } })
  })
  const client = await discoverA2aClient({ endpoint: origin + '/rpc' }, t.signal)
  await assert.rejects(client.send(sendInput, t.signal))
  assert.deepEqual(calls.map(call => [call.method, call.params.message?.messageId]), [['SendMessage', 'host-persisted-id']])
  assert.equal((await client.cancelTask('remote-task', t.signal)).status.state, TaskState.TASK_STATE_WORKING)
  assert.equal(calls[1].method, 'CancelTask')
  assert.equal(calls[1].params.id, 'remote-task')
  replyId = 'unrelated-task'
  await assert.rejects(client.getTask('remote-task', t.signal), /mismatched Task/)
})
