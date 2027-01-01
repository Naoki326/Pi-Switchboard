import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, prepare, waitRun } from './fixture.ts'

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
test('咨询成员生图前再查决定，撤回后无受理，独立工作仍能向测试工具发一次', async t => {
  let revoked = false
  const app = await launch(undefined, { preload: new URL('./image-receipt.mjs', import.meta.url), async beforeReply() {
    if (revoked || !calls(app.dir).at(-1)?.input.includes('本次问题：咨询样图演练')) return
    revoked = true
    await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '不再生成样图' })
  } })
  t.after(app.close)
  const { projectId } = await prepare(app)
  await app.request('/agents', { name: '南辰', role: '图稿', provider: 'lab', model: 'scout' })
  const file = join(app.dir, 'image-receipts')
  for (const taskId of [1, 2]) {
    await app.request('/tasks', { goal: '咨询样图演练', projectId })
    const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId: 1, requestId: 'image', consultantIds: [2], collaborate: true })
    const run = await waitRun(app, id, r => r.status !== 'running', 25000)
    assert.ok(revoked)
    if (taskId === 1) {
      assert.equal(run.status, 'failed')
      assert.equal(existsSync(file), false)
    } else {
      assert.equal(run.status, 'succeeded')
      assert.equal(readFileSync(file, 'utf8'), 'accepted\n')
    }
  }
})

test('转交再转回、要求改回原字，旧反证重投两次仅给现任一份，不重启旧命令', async t => {
  let release!: () => void
  const app = await launch(undefined, { async beforeReply() {
    if (!release) await new Promise<void>(resolve => { release = resolve })
  } })
  t.after(app.close)
  await setup(app)
  await app.request('/tasks', { goal: '重投旧反证' })
  let revision = 0
  async function transfer(ownerAgentId: number) {
    const team = await app.request('/tasks/2/team', { revision, ownerAgentId, participantIds: [] })
    revision = team.teamChanges.at(-1).id
  }
  await transfer(1)
  const initial = revision
  const { id } = await app.request('/tasks/2/runs', { agentId: 2, collaborate: true, requestId: 'independent' })
  await until(async () => !!release)
  await transfer(2)
  const { decision } = await app.request('/tasks/2/requirements', { key: '2:0', decision: 0, text: '查席位价' })
  await transfer(1)
  await app.request('/tasks/2/requirements', { key: '2:0', decision, text: '重投旧反证' })
  release()
  await waitRun(app, id, r => r.status === 'failed')
  const evidence = (await app.request('/tasks'))[0].board.filter((b: { runId: string }) => b.runId === id)
  assert.equal(evidence.length, 1)
  assert.equal(evidence[0].author, '南辰')
  assert.match(evidence[0].text, /年价漏算/)
  assert.deepEqual(ledger(app), [])
  const current = { agentId: 1, requestId: 'new', transferId: revision, collaborate: true, autonomous: true }
  await assert.rejects(app.request('/tasks/2/runs', { ...current, transferId: initial }), /负责人/)
  const owner = await app.request('/tasks/2/runs', current)
  await waitRun(app, owner.id, r => r.status === 'succeeded')
  assert.match(calls(app.dir).at(-1)!.input, /年价漏算/)
  assert.equal(calls(app.dir).length, 2)
})

async function changeAndRestore(app: App) {
  const path = '/tasks/1/requirements'
  const { decision } = await app.request(path, { key: '1:0', decision: 0, text: '只读报价' })
  await app.request(path, { key: '1:0', decision, text: '换号导出报价' })
}

test('负责人已读取子项后改回同字：旧安排不能采用，新委派可以核对原子项', async t => {
  let changed = false
  const app = await launch(undefined, { async beforeReply() {
    if (changed) return
    const request = JSON.parse(readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!)
    if (request.messages.at(-2)?.tool_calls?.[0]?.function.name !== 'read_children') return
    const path = '/tasks/1/requirements'
    const { decision } = await app.request(path, { key: '1:0', decision: 0, text: '另查缓存命中率' })
    await app.request(path, { key: '1:0', decision, text: '核实缓存词表' })
    changed = true
  } })
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  await app.request('/tasks', { projectId, goal: '核实缓存词表' })
  const child = await app.request('/tasks/1/children', { goal: '补充缓存术语' })
  const report = await app.request(`/tasks/${child.id}/runs`, { agentId, requestId: 'terms' })
  await waitRun(app, report.id, r => r.status === 'succeeded', 35000)
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
  for (const requestId of ['obsolete', 'current']) {
    const { id } = await app.request('/tasks/1/runs', { requestId, agentId, transferId: team.teamChanges[0].id })
    const done = await waitRun(app, id, r => r.status !== 'running', 35000)
    assert.ok(changed)
    const task = (await app.request('/tasks')).find((t: { id: number }) => t.id === 1)
    if (requestId === 'obsolete') {
      assert.equal(done.status, 'failed')
      assert.match(done.error!, /要求已变化/)
      assert.deepEqual(task.overall.reviews, [])
    } else {
      assert.equal(done.status, 'succeeded')
      assert.equal(task.overall.reviews.length, 1)
      assert.equal(task.overall.reviews[0].runId, report.id)
    }
  }
})

test('认领后要求改回同字，过期执行不能再发动作、交付或从旧命令重试', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  writeFileSync(join(app.dir, 'status'), 'completed')
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'claimed' })
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await changeAndRestore(app)
  await app.request(`/approvals/${approval.id}`, { approved: true })
  const stale = await waitRun(app, id, r => r.status !== 'running')
  assert.deepEqual(ledger(app), [])
  assert.equal(stale.status, 'failed')
  assert.match(stale.error!, /要求已变化/)
  await assert.rejects(app.request(`/runs/${id}/retry`, { requestId: 'old' }), /要求已变化/)
  assert.equal((await run(app, 1)).status, 'succeeded')
  assert.equal(ledger(app).filter(c => c.name === 'publish').length, 1)
})

async function run(app: App, agentId: number, taskId = 1) {
  const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID() })
  return until(async () => {
    const desk = await app.request('/desk')
    for (const approval of desk.approvals ?? []) await app.request(`/approvals/${approval.id}`, { approved: true })
    const result = desk.tasks.flatMap((t: { runs: unknown[] }) => t.runs).find((r: { id: string }) => r.id === id)
    if (result.status !== 'running') return result
  })
}

test('停止前已有一次受理，停止后实测原服务进程退出，新委派只能查原回执', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'before-stop' })
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await app.request(`/approvals/${approval.id}`, { approved: true })
  const pids = join(app.dir, 'publisher-pids')
  await until(async () => existsSync(pids))
  const pid = Number(readFileSync(pids, 'utf8'))
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  process.kill(pid, 0)
  assert.equal(ledger(app).length, 1)
  const start = performance.now()
  assert.equal((await app.request(`/runs/${id}/stop`, {})).requested, true)
  const returned = performance.now()
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { interval: 10, timeout: 8000 })
  const exit = performance.now()
  await waitRun(app, id, r => r.status === 'stopped')
  writeFileSync(join(app.dir, 'status'), 'completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  assert.deepEqual(ledger(app).map(c => c.name), ['publish', 'operation_status'])
  assert.equal(ledger(app)[1].arguments.operationId, approval.args.operationId)
  t.diagnostic(JSON.stringify({ writesBefore: 1, writesAfter: 0, stopMs: returned - start, stopToObservedExitMs: exit - start }))
})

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

for (const receipt of ['running', 'id-only', 'text-only']) test(`服务只确认受理（${receipt}），查询仍在运行时不能当作已完成`, async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  writeFileSync(join(app.dir, 'async-receipt'), receipt)
  writeFileSync(join(app.dir, 'status'), 'running')
  const result = await run(app, 1)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /仍在运行/)
  assert.equal(ledger(app).at(-1).name, 'operation_status')
  writeFileSync(join(app.dir, 'status'), 'completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  assert.equal(ledger(app).filter(c => c.name === 'publish').length, 1)
})

test('同一执行拿审阅回执冒充同号存档，不能报成已完成', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '同号异用途演练' })
  writeFileSync(join(app.dir, 'async-receipt'), 'completed')
  writeFileSync(join(app.dir, 'status'), 'completed')
  const result = await run(app, 1)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /输入.*待核对/)
  assert.deepEqual(ledger(app).map(c => c.arguments.purpose), ['审阅'])
})

test('明确 request_id 契约时只用第一次流水号查回执', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  const file = join(app.dir, 'mcp.json')
  const document = JSON.parse(readFileSync(file, 'utf8'))
  document.switchboardEffects = { fixture: { publish: { operationIdField: 'request_id' } } }
  writeFileSync(file, JSON.stringify(document))
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '回执字段演练 流水号' })
  writeFileSync(join(app.dir, 'status'), 'unknown')
  assert.equal((await run(app, 1)).status, 'failed')
  writeFileSync(join(app.dir, 'status'), 'completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  const [first, ...checks] = ledger(app)
  assert.ok(checks.length > 0)
  for (const check of checks) {
    assert.equal(check.name, 'operation_status')
    assert.equal(check.arguments.operationId, first.arguments.request_id)
  }
})

test('无契约的 request_id 换号不能重发未查明的外部动作', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '回执字段演练 流水号' })
  writeFileSync(join(app.dir, 'status'), 'unknown')
  assert.equal((await run(app, 1)).status, 'failed')
  assert.equal((await run(app, 2)).status, 'failed')
  assert.equal(ledger(app).filter(c => c.name === 'publish').length, 1)
})

test('同一任务中 requestId 可以是业务编号，另外的申请和用途不能借用成功回执', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  writeFileSync(join(app.dir, 'status'), 'completed')
  let decision = 0
  for (const label of ['第一份', '第二份', '第二份 存档']) {
    const changed = await app.request('/tasks/1/requirements', { key: '1:0', decision, text: '回执字段演练 ' + label })
    decision = changed.decision
    assert.equal((await run(app, 1)).status, 'succeeded')
  }
  assert.deepEqual(ledger(app).filter(c => c.name === 'publish').map(c => [c.arguments.requestId, c.arguments.purpose]),
    [['甲', '审阅'], ['乙', '审阅'], ['乙', '存档']])
})

test('外部失败不能算完成，查证后换连接也不能借用另一服务的回执', async t => {
  const app = await launch()
  t.after(app.close)
  await setup(app)
  writeFileSync(join(app.dir, 'status'), 'failed')
  const failed = await run(app, 1)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /失败/)
  writeFileSync(join(app.dir, 'status'), 'completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  const config = join(app.dir, 'mcp.json')
  const document = JSON.parse(readFileSync(config, 'utf8'))
  document.mcpServers.fixture.args.push('different-provider')
  writeFileSync(config, JSON.stringify(document))
  const changed = await run(app, 1)
  assert.equal(changed.status, 'failed')
  assert.match(changed.error, /连接.*待核对/)
  assert.equal(ledger(app).filter(c => c.name === 'publish').length, 1)
})
