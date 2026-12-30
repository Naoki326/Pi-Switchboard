import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
  }
  if (method === 'tools/list') result = { tools: ['lookup', 'publish'].map(name => ({
    name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true },
  })) }
  if (method === 'tools/call') {
    appendFileSync('calls.jsonl', JSON.stringify(params) + '\n')
    result = { content: [{ type: 'text', text: params.name === 'lookup' ? (process.argv[2] ?? '查到记录') : '已模拟发布' }] }
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}
