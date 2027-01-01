import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { Mail } from '../src/mail.ts'
import { calls, launch } from './fixture.ts'
import { poll } from './workbench-fixture.ts'

type App = Awaited<ReturnType<typeof launch>>

async function setup(app: App, mode = 'recovery', readOnly = ['operation_status'], flags: string[] = []) {
  await app.request('/agents', { name: '北辰', role: '核查报价', provider: 'lab', model: 'scout' })
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [resolve('test/mcp-fixture.mjs'), mode, ...flags], readOnly,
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
  assert.ok(!JSON.stringify(calls(next.dir).at(-1)!.messages).includes(original.arguments.operationId))
  assert.deepEqual(await next.request('/tasks'), [])
})

test('独立私聊只收到文本回信，按原号核实；缺少只读约定不查询也不重发', async t => {
  for (const trusted of [true, false]) {
    const app = await launch()
    t.after(app.close)
    await setup(app, 'recovery', trusted ? ['operation_status'] : [])
    writeFileSync(join(app.dir, 'async-receipt'), 'text-only')
    writeFileSync(join(app.dir, 'status'), 'running')
    const held = await finished(app, await send(app))
    assert.equal(held.status, 'failed')
    assert.match(held.error!, trusted ? /仍在运行/ : /结果未知/)
    writeFileSync(join(app.dir, 'status'), 'completed')
    const retry = await app.request(`/mail/${held.id}/continue`, {})
    assert.equal((await finished(app, retry.id)).status, trusted ? 'succeeded' : 'failed')
    const [write, ...checks] = ledger(app)
    assert.equal(write.name, 'publish')
    assert.equal(checks.length > 0, trusted)
    for (const check of checks) {
      assert.equal(check.name, 'operation_status')
      assert.equal(check.arguments.operationId, write.arguments.operationId)
    }
  }
})

test('独立私聊不能拿同号的审阅回执冒充存档', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  writeFileSync(join(app.dir, 'async-receipt'), 'completed')
  writeFileSync(join(app.dir, 'status'), 'completed')
  const held = await finished(app, await send(app, '同号异用途演练'))
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /输入.*待核对/)
  assert.deepEqual(ledger(app).map(c => c.arguments.purpose), ['审阅'])
})

test('默认私聊不能把免确认当成只读凭据，只有单边声明时不自动查询或重发', async t => {
  for (const hint of [true, false]) {
    const app = await launch()
    t.after(app.close)
    await setup(app, 'recovery', hint ? [] : ['operation_status'], hint ? [] : ['no-hint'])
    writeFileSync(join(app.dir, 'status'), 'completed')
    const first = await finished(app, await send(app))
    assert.equal(first.status, 'failed')
    assert.match(first.error!, /结果未知.*待核对/)
    const retry = await app.request(`/mail/${first.id}/continue`, {})
    assert.equal((await finished(app, retry.id)).status, 'failed')
    assert.deepEqual(ledger(app).map(c => c.name), ['publish'])
  }
})

test('私聊停止后接续，即使模型只回复文字，也不能把未查明的写入当作成功', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app, '查到记录', ['lookup'], ['lost'])
  const id = await send(app, '外部操作测试 A')
  await poll(async () => ledger(app).find(c => c.name === 'publish'))
  await app.request(`/mail/${id}/stop`, {})
  assert.equal((await finished(app, id)).status, 'stopped')
  const next = await app.request(`/mail/${id}/continue`, {})
  const held = await finished(app, next.id)
  assert.equal(held.status, 'failed')
  assert.match(held.error!, /待核对/)
  assert.deepEqual(ledger(app).map(c => c.name), ['lookup', 'publish'])
})

test('同话题可重复只读查询，已正常答复后另一条明确请求不借用无操作号的旧回执', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app, '查到记录', ['lookup'])
  const first = await finished(app, await send(app, '外部操作测试 A'))
  const second = await finished(app, await send(app, '外部操作测试 A', first.id))
  assert.equal(second.status, 'succeeded', second.error ?? '')
  assert.deepEqual(ledger(app).map(c => c.name), ['lookup', 'publish', 'lookup', 'publish'])
})
