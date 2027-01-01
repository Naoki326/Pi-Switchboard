import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const recovery = process.argv[2] === 'recovery'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
  }
  if (method === 'tools/list') result = { tools: (recovery ? ['operation_status', 'publish'] : ['lookup', 'publish']).map(name => ({
    name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: !recovery || (name === 'operation_status' && process.argv[3] !== 'no-hint') },
  })) }
  if (method === 'tools/call') {
    appendFileSync('calls.jsonl', JSON.stringify(params) + '\n')
    if (params.name === 'publish' && process.argv[3] === 'lost') continue
    result = { content: [{ type: 'text', text: params.name === 'lookup' ? (process.argv[2] ?? '查到记录') : '已模拟发布' }] }
  }
  if (recovery && method === 'tools/call') {
    if (params.name === 'publish') {
      if (!existsSync('status')) {
        appendFileSync('publisher-pids', process.pid + '\n')
        continue // write committed, no response
      }
      const state = existsSync('async-receipt') ? readFileSync('async-receipt', 'utf8') : null
      if (state === 'text-only') result = { content: [{ type: 'text', text: '已受理' }] }
      else if (state === null) result = { isError: true, content: [{ type: 'text', text: '回执丢失' }] }
      else result = { content: [], structuredContent: { operationId: params.arguments.operationId, state: state === 'id-only' ? undefined : state || 'running' } }
    } else {
      const { operationId } = params.arguments
      const found = readFileSync('calls.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l))
        .some(c => c.name === 'publish' && (c.arguments.operationId ?? c.arguments.request_id) === operationId)
      result = { content: [], structuredContent: { operationId, state: found ? readFileSync('status', 'utf8') : 'unknown' } }
    }
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}
