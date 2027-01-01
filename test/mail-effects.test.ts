import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { Mail } from '../src/mail.ts'
import { launch } from './fixture.ts'
import { poll } from './workbench-fixture.ts'

type App = Awaited<ReturnType<typeof launch>>

async function setup(app: App) {
  await app.request('/agents', { name: '北辰', role: '核查报价', provider: 'lab', model: 'scout' })
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [resolve('test/mcp-fixture.mjs'), 'recovery'], readOnly: ['operation_status'],
  } } }))
}

function ledger(app: App) {
  const file = join(app.dir, 'calls.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
}

async function send(app: App, question = '换号导出报价', replyTo?: number) {
  const mail = await app.request('/mail', { agentId: 1, requestId: crypto.randomUUID(), question, replyTo })
  assert.equal(mail.taskId, null)
  assert.equal(mail.runId, null)
  await app.request(`/mail/${mail.id}/wake`, {})
  return mail.id
}

function finished(app: App, id: number) {
  return poll(async () => (await app.request('/mail') as Mail[]).find(m => m.id === id && !['queued', 'running'].includes(m.status)))
}

test('独立私聊写入后失联，重启接续换号不重发，只用原号查回执', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  const id = await send(app)
  const original = await poll(async () => ledger(app).find(c => c.name === 'publish'))
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await finished(next, id)).status, 'interrupted')
  const status = join(next.dir, 'status')
  writeFileSync(status, 'unknown')
  const resume = async (prior: number) => finished(next, (await next.request(`/mail/${prior}/continue`, {})).id)
  const held = await resume(id)
  const writes = () => ledger(next).filter(c => c.name === 'publish')
  assert.equal(writes().length, 1)
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /待核对/)
  assert.equal(ledger(next).at(-1).name, 'operation_status')
  assert.equal(ledger(next).at(-1).arguments.operationId, original.arguments.operationId)
  writeFileSync(status, 'completed')
  const recovered = await resume(held.id)
  assert.equal(recovered.status, 'succeeded', recovered.error ?? '')
  assert.match(recovered.answer!, /已核实完成/)
  assert.equal(writes().length, 1)
  const separate = await finished(next, await send(next))
  assert.equal(separate.status, 'succeeded', separate.error ?? '')
  assert.equal(writes().length, 2)
  assert.notEqual(writes()[1].arguments.operationId, original.arguments.operationId)
  assert.deepEqual(await next.request('/tasks'), [])
})
