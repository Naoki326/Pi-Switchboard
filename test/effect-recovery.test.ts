import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { imageReceipt } from './image-receipt.ts'
import { mcpHttp } from './mcp-http.ts'
import { oneShotPublisher } from './mcp-publisher.ts'

type App = Awaited<ReturnType<typeof launch>>
type Service = Awaited<ReturnType<typeof mcpHttp>>

async function setup(t: TestContext, app: App) {
  await prepare(app)
  await app.request('/agents', { name: '南辰', role: '核查报价', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '换号导出报价' })
  return mcpHttp(t, app.dir)
}

function assertOriginalReceipt(ledger: ReturnType<Service['calls']>, offset = 1, field = 'operationId') {
  assert.ok(ledger.length > offset, '未收到新的原号核查')
  assert.equal(ledger[0].name, 'publish')
  const operationId = ledger[0].arguments[field]
  assert.ok(operationId)
  for (const check of ledger.slice(1)) {
    assert.equal(check.name, 'operation_status')
    assert.equal(check.arguments.tool, 'publish')
    assert.equal(check.arguments.operationId, operationId)
  }
  return ledger.length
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
  const app = await launch(undefined, { async beforeReply() {
    if (revoked || !calls(app.dir).at(-1)?.input.includes('本次问题：咨询样图演练')) return
    revoked = true
    await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '不再生成样图' })
  } })
  t.after(app.close)
  const { projectId } = await prepare(app)
  await app.request('/agents', { name: '南辰', role: '图稿', provider: 'lab', model: 'scout' })
  const { file, requests, png, token } = await imageReceipt(t, app.dir)
  for (const taskId of [1, 2]) {
    await app.request('/tasks', { goal: '咨询样图演练', projectId })
    const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId: 1, requestId: 'image', consultantIds: [2], collaborate: true })
    const run = await waitRun(app, id, r => r.status !== 'running', 25000)
    assert.ok(revoked)
    const [letter] = await app.request('/mail')
    assert.equal(letter.runId, id)
    const usage = await app.request(`/usage/mail/${letter.id}`)
    const wire = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8')
    assert.ok(!wire.includes(token))
    const consultations = wire.split('\n').filter(line => line.includes('本次问题：咨询样图演练'))
    const { tools } = JSON.parse(consultations[taskId - 1])
    assert.deepEqual(tools.map((t: { function: { name: string } }) => t.function.name).sort(),
      ['bash', 'codemode', 'edit', 'grep', 'image_gen', 'ls', 'read', 'write'])
    if (taskId === 1) {
      assert.equal(run.status, 'failed')
      assert.equal(letter.status, 'failed')
      assert.equal(existsSync(file), false)
      assert.deepEqual(requests, [])
      assert.equal(usage.requests.length, 1)
    } else {
      assert.equal(run.status, 'succeeded')
      assert.equal(letter.status, 'succeeded')
      assert.deepEqual(requests, ['POST /codex/images/generations'])
      assert.equal(readFileSync(file, 'utf8'), 'accepted\n')
      assert.deepEqual(usage.requests.map((r: { state: string }) => r.state), ['finished', 'finished', 'finished'])
      const replies = wire.split('\n').filter(line => line.includes(png))
      assert.equal(replies.length, 1)
      assert.match(replies[0], /已写入项目副本：generated_images/)
      assert.match(replies[0], /本次问题：咨询样图演练/)
      assert.equal(existsSync(join(app.project, 'generated_images')), false)
    }
  }
})

test('转交再转回、要求改回原字，旧反证重投两次仅给现任一份，不重启旧命令', async t => {
  let release!: () => void
  const app = await launch(undefined, { async beforeReply() {
    if (!release) await new Promise<void>(resolve => { release = resolve })
  } })
  t.after(app.close)
  const service = await setup(t, app)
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
  await app.request('/agents/2', { name: '换名后', role: '核查报价', provider: 'lab', model: 'scout' })
  const { decision } = await app.request('/tasks/2/requirements', { key: '2:0', decision: 0, text: '查席位价' })
  await transfer(1)
  await app.request('/tasks/2/requirements', { key: '2:0', decision, text: '重投旧反证' })
  release()
  const expired = await waitRun(app, id, r => r.status === 'failed')
  assert.match(expired.error!, /现行要求已变化/)
  assert.equal(expired.output, '')
  const evidence = (await app.request('/tasks'))[0].board.filter((b: { runId: string }) => b.runId === id)
  assert.equal(evidence.length, 1)
  assert.equal(evidence[0].author, '南辰')
  assert.equal(evidence[0].agentId, 2)
  assert.equal(evidence[0].kind, 'note')
  assert.match(evidence[0].text, /仅供现任核对.*年价漏算/s)
  assert.deepEqual(service.calls(), [])
  const current = { agentId: 1, requestId: 'new', transferId: revision, collaborate: true, autonomous: true }
  await assert.rejects(app.request('/tasks/2/runs', { ...current, transferId: initial }), /负责人/)
  const owner = await app.request('/tasks/2/runs', current)
  await waitRun(app, owner.id, r => r.status === 'succeeded')
  const received = calls(app.dir).at(-1)!
  assert.match(received.input, /南辰.*年价漏算/s)
  assert.doesNotMatch(JSON.stringify(received.messages), /独立核算底稿|旧安排不能导出/)
  assert.equal(calls(app.dir).length, 2)
})

test('独立核算没有黑板工具，要求失效时不能借旧反证公开材料', async t => {
  const gate = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  const app = await launch(undefined, { async beforeReply() { sent.resolve(); await gate.promise } })
  t.after(() => gate.resolve())
  t.after(app.close)
  const service = await setup(t, app)
  await app.request('/tasks', { goal: '重投旧反证' })
  const { id } = await app.request('/tasks/2/runs', { requestId: 'private', agentId: 2, collaborate: false })
  await sent.promise
  await app.request('/tasks/2/requirements', { key: '2:0', decision: 0, text: '查席位价' })
  gate.resolve()
  const run = await waitRun(app, id, r => r.status === 'failed')
  assert.match(run.error!, /现行要求已变化/)
  assert.doesNotMatch(JSON.stringify((await app.request('/tasks'))[0].board), /年价漏算|独立核算底稿/)
  assert.deepEqual(service.calls(), [])
  assert.equal(calls(app.dir).length, 1)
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
  const service = await setup(t, app)
  service.setState('completed')
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'claimed' })
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await changeAndRestore(app)
  await app.request(`/approvals/${approval.id}`, { approved: true })
  const stale = await waitRun(app, id, r => r.status !== 'running')
  assert.deepEqual(service.calls(), [])
  assert.equal(stale.status, 'failed')
  assert.match(stale.error!, /要求已变化/)
  await assert.rejects(app.request(`/runs/${id}/retry`, { requestId: 'old' }), /要求已变化/)
  assert.equal((await run(app, 1)).status, 'succeeded')
  assertOriginalReceipt(service.calls())
  assert.notEqual(service.calls()[0].arguments.operationId, approval.args.operationId)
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
  const service = await setup(t, app)
  const publisher = await oneShotPublisher(t, app.dir, service.root)
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'before-stop' })
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await app.request(`/approvals/${approval.id}`, { approved: true })
  const pids = join(service.root, 'publisher-pids')
  await until(async () => existsSync(pids))
  const pid = Number(readFileSync(pids, 'utf8'))
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  assert.equal(pid, publisher.pid)
  process.kill(pid, 0)
  assert.deepEqual(service.calls(), [{ name: 'publish', arguments: approval.args }])
  const start = performance.now()
  assert.equal((await app.request(`/runs/${id}/stop`, {})).requested, true)
  const returned = performance.now()
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { interval: 10, timeout: 8000 })
  const exit = performance.now()
  assert.deepEqual(await publisher.exit, [0, null])
  await waitRun(app, id, r => r.status === 'stopped')
  assert.equal(service.calls().length, 1)
  service.setState('completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  assert.deepEqual(service.calls().map(c => c.name), ['publish', 'operation_status'])
  assert.equal(service.calls()[1].arguments.operationId, approval.args.operationId)
  t.diagnostic(JSON.stringify({
    pid, operationId: approval.args.operationId, writesBefore: 1, writesAfter: 0,
    stopMs: returned - start, stopToObservedExitMs: exit - start,
  }))
})

test('独立服务受理后丢回包，重启、换成员和操作号都不能重发，另一份同名报告仍可导出', async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, requestId: 'first' })
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await app.request(`/approvals/${approval.id}`, { approved: true })
  await until(async () => service.calls().length)
  assert.deepEqual(service.calls(), [{ name: 'publish', arguments: approval.args }])
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  await waitRun(next, id, r => r.status === 'interrupted')
  service.setState('unknown')
  const writes = () => service.calls().filter(c => c.name === 'publish')
  const unknown = await run(next, 2)
  assert.equal(writes().length, 1)
  assert.equal(unknown.status, 'failed')
  assert.match(unknown.error, /待核对/)
  const pending = assertOriginalReceipt(service.calls())
  service.setState('completed')
  const known = await run(next, 2)
  assert.equal(known.status, 'succeeded')
  assert.match(known.output, /已核实完成/)
  assert.equal(writes().length, 1)
  const reconciled = assertOriginalReceipt(service.calls(), pending)
  await next.request('/tasks', { goal: '换号导出报价' })
  assert.equal((await run(next, 2, 2)).status, 'succeeded')
  assert.equal(writes().length, 2)
  assert.notEqual(writes()[0].arguments.operationId, writes()[1].arguments.operationId)
  assertOriginalReceipt(service.calls().slice(reconciled))
})

for (const receipt of ['running', 'id-only', 'text-only']) test(`服务只确认受理（${receipt}），查询仍在运行时不能当作已完成`, async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  writeFileSync(join(service.root, 'async-receipt'), receipt)
  service.setState('running')
  const result = await run(app, 1)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /仍在运行/)
  const pending = assertOriginalReceipt(service.calls())
  service.setState('completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  assertOriginalReceipt(service.calls(), pending)
})

test('同一执行拿审阅回执冒充同号存档，不能报成已完成', async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '同号异用途演练' })
  writeFileSync(join(service.root, 'async-receipt'), 'completed')
  service.setState('completed')
  const result = await run(app, 1)
  assert.equal(result.status, 'failed')
  assert.match(result.error, /输入.*待核对/)
  assert.deepEqual(service.calls(), [{ name: 'publish', arguments: { operationId: 'shared', purpose: '审阅' } }])
})

test('明确 request_id 契约时只用第一次流水号查回执', async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  const file = join(app.dir, 'mcp.json')
  const document = JSON.parse(readFileSync(file, 'utf8'))
  document.switchboardEffects = { fixture: { publish: { operationIdField: 'request_id' } } }
  writeFileSync(file, JSON.stringify(document))
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '回执字段演练 流水号' })
  service.setState('unknown')
  assert.equal((await run(app, 1)).status, 'failed')
  const pending = assertOriginalReceipt(service.calls(), 1, 'request_id')
  service.setState('completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  assertOriginalReceipt(service.calls(), pending, 'request_id')
})

test('无契约的 request_id 换号不能重发未查明的外部动作', async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '回执字段演练 流水号' })
  service.setState('unknown')
  assert.equal((await run(app, 1)).status, 'failed')
  assert.equal((await run(app, 2)).status, 'failed')
  assert.deepEqual(service.calls().map(c => c.name), ['publish'])
  assert.ok(service.calls()[0].arguments.request_id)
})

test('同一任务中 requestId 可以是业务编号，另外的申请和用途不能借用成功回执', async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  service.setState('completed')
  let decision = 0
  for (const label of ['第一份', '第二份', '第二份 存档']) {
    const changed = await app.request('/tasks/1/requirements', { key: '1:0', decision, text: '回执字段演练 ' + label })
    decision = changed.decision
    const before = service.calls().length
    assert.equal((await run(app, 1)).status, 'succeeded')
    assertOriginalReceipt(service.calls().slice(before))
  }
  assert.deepEqual(service.calls().filter(c => c.name === 'publish').map(c => [c.arguments.requestId, c.arguments.purpose]),
    [['甲', '审阅'], ['乙', '审阅'], ['乙', '存档']])
})

test('外部失败不能算完成，查证后换连接也不能借用另一服务的回执', async t => {
  const app = await launch()
  t.after(app.close)
  const service = await setup(t, app)
  service.setState('failed')
  const failed = await run(app, 1)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /失败/)
  const pending = assertOriginalReceipt(service.calls())
  service.setState('completed')
  assert.equal((await run(app, 2)).status, 'succeeded')
  const reconciled = assertOriginalReceipt(service.calls(), pending)
  const other = await mcpHttp(t, app.dir, { state: 'completed' })
  const changed = await run(app, 1)
  assert.equal(changed.status, 'failed')
  assert.match(changed.error, /连接.*待核对/)
  assert.equal(service.calls().length, reconciled)
  assert.deepEqual(other.calls(), [])
})
