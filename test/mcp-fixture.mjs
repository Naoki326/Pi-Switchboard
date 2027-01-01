import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { json } from 'node:stream/consumers'

const recovery = process.argv[2] === 'recovery'
function reply({ id, method, params }) {
  if (id === undefined) return
  let result
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
  }
  if (method === 'tools/list') result = { tools: (recovery ? ['operation_status', 'publish'] : ['lookup', 'publish']).map(name => ({
    name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: !recovery || (name === 'operation_status' && process.argv[3] !== 'no-hint') },
  })) }
  if (method === 'tools/call') {
    appendFileSync('calls.jsonl', JSON.stringify(params) + '\n')
    if (params.name === 'publish' && process.argv[3] === 'lost') return
    result = { content: [{ type: 'text', text: params.name === 'lookup' ? (process.argv[2] ?? '查到记录') : '已模拟发布' }] }
  }
  if (recovery && method === 'tools/call') {
    if (params.name === 'publish') {
      if (!existsSync('status')) {
        appendFileSync('publisher-pids', process.pid + '\n')
        return // write committed, no response
      }
      const state = existsSync('async-receipt') ? readFileSync('async-receipt', 'utf8') : null
      if (state === 'text-only') result = { content: [{ type: 'text', text: '已受理' }] }
      else if (state === null) result = { isError: true, content: [{ type: 'text', text: '回执丢失' }] }
      else result = { content: [], structuredContent: { operationId: params.arguments.operationId, state: state === 'id-only' ? undefined : state || 'running' } }
    } else {
      const { operationId } = params.arguments
      const found = readFileSync('calls.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l))
        .some(c => c.name === 'publish' && (c.arguments.operationId ?? c.arguments.request_id) === operationId)
      result = { content: [], structuredContent: { operationId, state: found && existsSync('status') ? readFileSync('status', 'utf8') : 'unknown' } }
    }
  }
  return JSON.stringify({ jsonrpc: '2.0', id, result })
}

if (process.argv[4] === '--http') {
  const statusGate = process.argv[3] === 'hold-status' ? new Promise(resolve => process.once('message', resolve)) : undefined
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    const message = await json(req)
    if (message.id === undefined) return res.writeHead(202).end()
    const response = reply(message)
    if (statusGate && message.params?.name === 'operation_status') await statusGate
    if (response) res.writeHead(200, { 'Content-Type': 'application/json' }).end(response)
  })
  process.on('disconnect', () => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1', () => process.send(`http://127.0.0.1:${server.address().port}/mcp`))
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    const response = reply(JSON.parse(line))
    if (response) console.log(response)
  }
}
