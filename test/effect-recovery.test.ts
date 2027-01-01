import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, prepare, waitRun } from './fixture.ts'

type App = Awaited<ReturnType<typeof launch>>
async function setup(app: App) {
  await prepare(app)
  await app.request('/agents', { name: '南辰', role: '核查报价', provider: 'lab', model: 'scout' })
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [resolve('test/mcp-fixture.mjs'), 'recovery'], readOnly: ['operation_status'],
  } } }))
  await app.request('/tasks', { goal: '换号导出报价' })
}
function ledger(app: App) {
  const file = join(app.dir, 'calls.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
}
async function until<T>(read: () => Promise<T>) {
  const end = Date.now() + 8000
  while (Date.now() < end) {
    const value = await read()
    if (value) return value
    await delay(35)
  }
  throw Error('未等到业务回执')
}
async function run(app: App, agentId: number, taskId = 1) {
  const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID() })
  return until(async () => {
    const desk = await app.request('/desk')
    for (const approval of desk.approvals ?? []) await app.request(`/approvals/${approval.id}`, { approved: true })
    const result = desk.tasks.flatMap((t: { runs: unknown[] }) => t.runs).find((r: { id: string }) => r.id === id)
    if (result.status !== 'running') return result
  })
}

test('独立服务受理后丢回包，重启、换成员和操作号都不能重发，另一份同名报告仍可导出', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'first' })
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await app.request(`/approvals/${approval.id}`, { approved: true })
  await until(async () => ledger(app).length)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  await waitRun(next, id, r => r.status === 'interrupted')
  writeFileSync(join(app.dir, 'status'), 'unknown')
  const writes = () => ledger(next).filter(c => c.name === 'publish')
  const unknown = await run(next, 2)
  assert.equal(writes().length, 1)
  assert.equal(unknown.status, 'failed')
  assert.match(unknown.error, /待核对/)
  assert.equal(ledger(next).at(-1).arguments.operationId, approval.args.operationId)
  writeFileSync(join(app.dir, 'status'), 'completed')
  const known = await run(next, 2)
  assert.equal(known.status, 'succeeded')
  assert.match(known.output, /已核实完成/)
  assert.equal(writes().length, 1)
  await next.request('/tasks', { goal: '换号导出报价' })
  assert.equal((await run(next, 2, 2)).status, 'succeeded')
  assert.equal(writes().length, 2)
  assert.notEqual(writes()[0].arguments.operationId, writes()[1].arguments.operationId)
})
