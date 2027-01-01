import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Mail } from '../src/mail.ts'
import { calls, launch } from './fixture.ts'
import { mcpHttp } from './mcp-http.ts'
import { poll } from './workbench-fixture.ts'

type App = Awaited<ReturnType<typeof launch>>

async function setup(t: TestContext, options?: Parameters<typeof mcpHttp>[2]) {
  const app = await launch()
  t.after(app.close)
  await app.request('/agents', { name: '北辰', role: '核查报价', provider: 'lab', model: 'scout' })
  const service = await mcpHttp(t, app.dir, options)
  return { app, service }
}

function clearReadOnly(app: App) {
  const file = join(app.dir, 'mcp.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  config.mcpServers.fixture.readOnly = []
  writeFileSync(file, JSON.stringify(config))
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
  const { app, service } = await setup(t)
  const id = await send(app)
  const original = await poll(async () => service.calls().find(c => c.name === 'publish'))
  const operationId = original.arguments.operationId
  assert.ok(typeof operationId === 'string' && operationId.length > 0)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  assert.equal((await finished(next, id)).status, 'interrupted')
  service.setState('unknown')
  const resume = async (prior: number) => finished(next, (await next.request(`/mail/${prior}/continue`, {})).id)
  const held = await resume(id)
  const writes = () => service.calls().filter(c => c.name === 'publish')
  assert.equal(writes().length, 1)
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /待核对/)
  const check = service.calls().at(-1)!
  assert.equal(check.name, 'operation_status')
  assert.equal(check.arguments.operationId, operationId)
  service.setState('completed')
  const recovered = await resume(held.id)
  assert.equal(recovered.status, 'succeeded', recovered.error ?? '')
  assert.match(recovered.answer!, /已核实完成/)
  assert.equal(writes().length, 1)
  const separate = await finished(next, await send(next))
  assert.equal(separate.status, 'succeeded', separate.error ?? '')
  assert.equal(writes().length, 2)
  assert.notEqual(writes()[1].arguments.operationId, operationId)
  assert.ok(!JSON.stringify(calls(next.dir).at(-1)!.messages).includes(operationId))
  assert.deepEqual(await next.request('/tasks'), [])
})

test('独立私聊只收到文本回信，按原号核实；缺少只读约定不查询也不重发', async t => {
  for (const trusted of [true, false]) {
    const { app, service } = await setup(t, { state: 'running' })
    if (!trusted) clearReadOnly(app)
    writeFileSync(join(service.root, 'async-receipt'), 'text-only')
    const held = await finished(app, await send(app))
    assert.equal(held.status, 'failed')
    assert.match(held.error!, trusted ? /仍在运行/ : /结果未知/)
    service.setState('completed')
    const retry = await app.request(`/mail/${held.id}/continue`, {})
    assert.equal((await finished(app, retry.id)).status, trusted ? 'succeeded' : 'failed')
    const [write, ...checks] = service.calls()
    assert.equal(write.name, 'publish')
    assert.equal(checks.length > 0, trusted)
    for (const check of checks) {
      assert.equal(check.name, 'operation_status')
      assert.equal(check.arguments.operationId, write.arguments.operationId)
    }
  }
})

test('独立私聊不能拿同号的审阅回执冒充存档', async t => {
  const { app, service } = await setup(t, { state: 'completed' })
  writeFileSync(join(service.root, 'async-receipt'), 'completed')
  const held = await finished(app, await send(app, '同号异用途演练'))
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /输入.*待核对/)
  assert.deepEqual(service.calls().map(c => c.arguments.purpose), ['审阅'])
})

test('默认私聊不能把免确认当成只读凭据，只有单边声明时不自动查询或重发', async t => {
  for (const hint of [true, false]) {
    const { app, service } = await setup(t, { flag: hint ? undefined : 'no-hint', state: 'completed' })
    if (hint) clearReadOnly(app)
    const first = await finished(app, await send(app))
    assert.equal(first.status, 'failed')
    assert.match(first.error!, /结果未知.*待核对/)
    const retry = await app.request(`/mail/${first.id}/continue`, {})
    assert.equal((await finished(app, retry.id)).status, 'failed')
    assert.deepEqual(service.calls().map(c => c.name), ['publish'])
  }
})

test('私聊停止后接续，即使模型只回复文字，也不能把未查明的写入当作成功', async t => {
  const { app, service } = await setup(t, { mode: '查到记录', flag: 'lost' })
  const id = await send(app, '外部操作测试 A')
  await poll(async () => service.calls().find(c => c.name === 'publish'))
  await app.request(`/mail/${id}/stop`, {})
  assert.equal((await finished(app, id)).status, 'stopped')
  const next = await app.request(`/mail/${id}/continue`, {})
  const held = await finished(app, next.id)
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /待核对/)
  assert.deepEqual(service.calls().map(c => c.name), ['lookup', 'publish'])
})

test('同话题可重复只读查询，已正常答复后另一条明确请求不借用无操作号的旧回执', async t => {
  const { app, service } = await setup(t, { mode: '查到记录' })
  const first = await finished(app, await send(app, '外部操作测试 A'))
  const second = await finished(app, await send(app, '外部操作测试 A', first.id))
  assert.equal(second.status, 'succeeded', second.error ?? '')
  assert.deepEqual(service.calls().map(c => c.name), ['lookup', 'publish', 'lookup', 'publish'])
})
