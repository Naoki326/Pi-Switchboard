import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Run } from '../src/model.ts'
import { calls, launch, messages, prepare, sessionFile, waitRun } from './fixture.ts'
import { mcpHttp } from './mcp-http.ts'
import legacy from './legacy-run-input.json' with { type: 'json' }

type App = Awaited<ReturnType<typeof launch>>

function assertReconciled(service: Awaited<ReturnType<typeof mcpHttp>>, operationId: string, since = 1) {
  const ledger = service.calls()
  const [write, ...checks] = ledger
  assert.equal(write?.name, 'publish')
  assert.equal(write.arguments.operationId, operationId)
  assert.ok(ledger.length > since, '未重新查证外部回执')
  for (const check of checks) {
    assert.equal(check.name, 'operation_status')
    assert.deepEqual(check.arguments, { tool: 'publish', operationId })
  }
}

async function approveWrites(app: App) {
  for (const approval of (await app.request('/desk')).approvals ?? []) {
    await app.request(`/approvals/${approval.id}`, { approved: true })
  }
}

async function until<T>(read: () => Promise<T | undefined>) {
  const limit = Date.now() + 30000
  while (Date.now() < limit) {
    const value = await read()
    if (value) return value
    await setTimeout(70)
  }
  throw Error('未收到预期的工作状态')
}

async function startRound(app: App, goal: string, projectId?: number) {
  await app.request('/agents', { name: '同事', role: '执行', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal, projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  return app.request(path, { ...dispatch, transferId: team.teamChanges[0].id })
}

test('分工回报后打开副本失败，补回历史库后从开发成员版本投递给原负责人', async t => {
  let base = ''
  const app = await launch(undefined, { async beforeReply() {
    if (base && calls(app.dir).length === 2 && existsSync(base)) renameSync(base, base + '.saved')
  } })
  t.after(app.close)
  const { projectId } = await prepare(app)
  writeFileSync(join(app.project, 'start.txt'), '宿主')
  const { id } = await startRound(app, '开发分工起点', projectId)
  base = join(app.dir, 'development', id, 'refs', 'snapshots', 'base')
  const original = await waitRun(app, id, r => r.status === 'succeeded', 40000)
  const blocked = await until(async () => (await app.request('/tasks'))[0].runs.find((r: { status: string }) => r.status === 'failed'))
  assert.match(blocked.error, /接续版本/)
  assert.equal(calls(app.dir).length, 2)
  const [developer] = (await app.request('/tasks'))[0].reviews
  assert.ok(developer.revision)
  renameSync(base + '.saved', base)
  const run = await app.request(`/runs/${blocked.id}/retry`, retry)
  const done = await waitRun(app, run.id, r => r.status === 'succeeded', 40000)
  assert.equal(done.output, '成员版本')
  assert.equal(done.revision, developer.revision)
  assert.equal(done.sessionId, original.sessionId)
})

test('工作流重试不脱离步骤：回执未知时保留失败尝试，核实后关联接续且只写一次', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir, { state: 'unknown' })
  const flow = await app.request('/workflows', { name: '发布', goal: '同轮重复发布', enabled: true,
    steps: [{ id: 'publish', kind: 'agent', agentId: 1, text: '核对结果' }] })
  await app.request(`/workflows/${flow.id}/start`, { requestId: 'start', revision: flow.revision })
  const step = (status: string) => until(async () => {
    await approveWrites(app)
    const [item] = (await app.request('/workflows')).instances
    return item.status === status ? item : undefined
  })
  const original = await step('failed')
  assertReconciled(service, 'repeat')
  const first = service.calls().length
  await assert.rejects(app.request(`/runs/${original.runId}/retry`, retry), /工作流/)
  const resume = (revision: number) => app.request('/workflows/tasks/1', { action: 'retry', revision })
  await resume(original.revision)
  const blocked = await step('failed')
  const [task] = await app.request('/tasks')
  assert.equal(task.runs[0].retryOf, original.runId)
  assert.equal(task.runs[0].id, blocked.runId)
  assert.equal(calls(app.dir).length, 1)
  assertReconciled(service, 'repeat', first)
  const before = service.calls().length
  service.setState('completed')
  await resume(blocked.revision)
  const done = await step('completed')
  const [last] = (await app.request('/tasks'))[0].runs
  assert.equal(last.id, done.previous)
  assert.equal(last.retryOf, blocked.runId)
  assertReconciled(service, 'repeat', before)
})

async function privateToolResults(app: App, runId: string) {
  const [mail] = await app.request('/mail')
  assert.equal(mail.runId, runId)
  assert.equal(mail.fromId, 1)
  assert.equal(mail.agentId, 2)
  assert.equal(mail.question, '私信回执核对：原信标记')
  return messages(app.dir, mail.sessionId).filter(m => m.role === 'toolResult')
}

async function assertPrivateContinuation(app: App) {
  assert.match(calls(app.dir).at(-1)!.input, /原信标记/)
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /private-receipt/)
  const other = await app.request(path, { ...dispatch, requestId: 'unrelated' })
  await waitRun(app, other.id, r => r.status === 'succeeded')
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /原信标记|private-receipt/)
  assert.doesNotMatch(JSON.stringify(await app.request('/tasks')), /原信标记|private-receipt/)
}

test('无项目的本轮私信直调和脚本都不能发布，不登记外部动作或泄露私信', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir, { state: 'unknown' })
  const { id } = await startRound(app, '私信回执核对')
  const resumed = await until(async () => {
    const [run] = (await app.request('/tasks'))[0].runs
    return run.resumedFrom === id && run.status !== 'running' ? run : undefined
  })
  assert.equal(resumed.status, 'succeeded', resumed.error)
  const results = await privateToolResults(app, id)
  assert.deepEqual(results.map(m => [m.toolName, m.isError]), [['mcp_call', true], ['codemode', true]])
  assert.match(JSON.stringify(results[0].content), /Tool mcp_call not found/)
  assert.match(JSON.stringify(results[1].content), /tools\.mcp_call does not exist/)
  await assertPrivateContinuation(app)
  assert.deepEqual(service.calls(), [])
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT 1 FROM run_actions').get(), undefined)
  assert.equal(db.prepare('SELECT 1 FROM mail_actions').get(), undefined)
})

test('项目中本轮私信的写入也要查证，私信正文与回执标识不进共享记录或无关委派', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  const service = await mcpHttp(t, app.dir, { state: 'unknown' })
  const { id } = await startRound(app, '私信回执核对', projectId)
  const blocked = await until(async () => {
    await approveWrites(app)
    const [run] = (await app.request('/tasks'))[0].runs
    return run.resumedFrom === id && run.status !== 'running' ? run : undefined
  })
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error, /定向咨询.*待核对/)
  assert.equal(calls(app.dir).length, 2)
  const results = await privateToolResults(app, id)
  assert.deepEqual(results.map(m => m.toolName), ['codemode'])
  const [call] = results[0].nestedCalls.calls
  assert.equal(call.name, 'mcp_call')
  assert.deepEqual(call.arguments, { server: 'fixture', tool: 'publish', args: { operationId: 'private-receipt' } })
  assert.match(call.error, /回执丢失/)
  assertReconciled(service, 'private-receipt')
  const before = service.calls().length
  service.setState('completed')
  const run = await app.request(`/runs/${blocked.id}/retry`, retry)
  await waitRun(app, run.id, r => r.status === 'succeeded')
  await assertPrivateContinuation(app)
  assertReconciled(service, 'private-receipt', before)
})

test('分工写入后中断，负责人接续和后续重试先查证同轮动作，不把无关委派的回执串进来', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir)
  const { id } = await startRound(app, '分工回执核对')
  await until(async () => {
    await approveWrites(app)
    return service.calls().length
  })
  await app.close()
  service.setState('unknown')
  const next = await launch(app.dir)
  t.after(next.close)
  const resumed = await until(async () => (await next.request('/tasks'))[0].runs.find((r: { resumedFrom: string }) => r.resumedFrom === id))
  await until(async () => service.calls().length > 1 || calls(app.dir).length > 2)
  assert.equal(calls(app.dir).length, 2)
  const blocked = await waitRun(next, resumed.id, r => r.status === 'failed')
  assert.match(blocked.error!, /publish.*待核对/)
  assertReconciled(service, 'round-61')
  const before = service.calls().length
  service.setState('completed')
  const run = await next.request(`/runs/${blocked.id}/retry`, retry)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.match(done.output, /未重复执行/)
  assertReconciled(service, 'round-61', before)
  const other = await next.request(path, { ...dispatch, requestId: 'unrelated' })
  await until(async () => (await next.request('/desk')).approvals?.length)
  await next.request(`/runs/${other.id}/stop`, {})
  await waitRun(next, other.id, r => r.status === 'stopped')
})

test('临时验证副本变更后可复验，复核改动不进入交付', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  writeFileSync(join(app.project, 'start.txt'), '初始版本')
  const { id } = await startRound(app, '验证副本复验', projectId)
  const done = await waitRun(app, id, r => r.status === 'succeeded', 40000)
  assert.equal(done.output.trim(), '已变更')
  assert.equal(done.revision, null)
  assert.equal((await app.request('/tasks'))[0].reviews[0].revision, null)
})

test('同步复核的外部动作仍未核实，发起人不能把失败回报当成交付', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir, { state: 'running' })
  await startRound(app, '复核外部回执')
  const result = await until(async () => {
    await approveWrites(app)
    const [run] = (await app.request('/tasks'))[0].runs
    return run.status !== 'running' ? run : undefined
  })
  assert.equal(result.status, 'failed')
  assert.match(result.error, /publish.*仍在运行/)
  assert.ok(!result.submission)
  assertReconciled(service, 'review-61')
})

test('工作台写操作在执行前被拒绝，不残留结果未知的写入', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '内置管理测试，添加维护员并验证' })
  const { id } = await app.request(path, dispatch)
  const approval = await until(async () => (await app.request('/desk')).approvals?.[0])
  await app.request(`/approvals/${approval.id}`, { approved: false })
  const result = await waitRun(app, id, r => r.status === 'succeeded')
  assert.match(result.output, /拒绝/)
  assert.doesNotMatch(result.recovery ?? '', /待核对/)
  assert.equal((await app.request('/desk')).agents.length, 1)
})

test('并发同一操作只发起一次，收到成功回执后同一执行也不再写', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir, { mode: '查到记录' })
  await app.request('/tasks', { goal: '并发同一操作' })
  const { id } = await app.request(path, dispatch)
  let requests = 0
  const done = await until(async () => {
    const desk = await app.request('/desk')
    for (const approval of desk.approvals ?? []) {
      requests++
      await app.request(`/approvals/${approval.id}`, { approved: true })
    }
    const [run] = desk.tasks[0].runs
    return run.status !== 'running' ? run : undefined
  })
  assert.equal(done.status, 'succeeded')
  assert.match(done.output, /未重复执行/)
  assert.equal(requests, 1)
  assert.deepEqual(service.calls(), [{ name: 'publish', arguments: { operationId: 'parallel' } }])
  assert.match(JSON.stringify((await app.request(`/runs/${id}/report`)).events), /已模拟发布/)
})

test('接续步骤重试与执行恢复沿同一条回执链核对，交接后不能再唤醒旧步骤', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir, { state: 'unknown' })
  await app.request('/tasks', { goal: '汇总' })
  const { id: source } = await app.request('/tasks/1/children', { goal: '调研' })
  const { id: target } = await app.request('/tasks/1/children', { goal: '同轮重复发布', ownerAgentId: 1 })
  const { id: planId } = await app.request('/tasks/1/dependencies', { requestId: 'start', target, step: '核实',
    action: '核实回执', inputs: [{ source, kind: 'delivery' }] })
  await app.request(`/tasks/${source}/runs`, dispatch)
  const task = async () => (await app.request('/tasks')).find((item: { id: number }) => item.id === target)
  const first = await until(async () => {
    await approveWrites(app)
    const [run] = (await task()).runs
    return run?.status === 'failed' ? run : undefined
  })
  assert.match(first.error, /publish.*待核对/)
  await app.request('/tasks/1/dependencies', { requestId: 'retry-step', op: 'retry', planId })
  const [next] = (await task()).runs
  assert.equal(next.retryOf, first.id)
  await waitRun(app, next.id, r => r.status === 'failed')
  const blocked = await app.request(`/runs/${next.id}/retry`, retry)
  await waitRun(app, blocked.id, r => r.status === 'failed')
  assert.ok((await task()).dependencies[1].attempts.includes(blocked.id))
  assertReconciled(service, 'repeat')
  service.setState('completed')
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  await assert.rejects(app.request(`/runs/${blocked.id}/retry`, { requestId: 'late' }), /撤下|交接/)
  assert.equal((await task()).runs.length, 3)
})

test('未核实隔离的 stdio MCP 被拒绝，模型声称发布也没有外部投递或交件', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [join(process.cwd(), 'test/mcp-fixture.mjs'), 'recovery'], readOnly: ['operation_status'],
  } } }))
  await app.request('/tasks', { goal: '同轮重复发布' })
  const { id } = await app.request(path, dispatch)
  const run = await waitRun(app, id, r => r.status !== 'running')
  const { events } = await app.request(`/runs/${id}/report`)
  assert.match(run.output, /声称已经发布/)
  assert.match(JSON.stringify(events), /MCP 服务 fixture 尚未验证隔离/)
  assert.equal(existsSync(join(app.dir, 'calls.jsonl')), false)
  assert.ok(!run.submission)
})

test('同轮重复发布：丢回执后不能再写，未知不能冒充交付，核实后才可继续', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir, { state: 'unknown' })
  await app.request('/tasks', { goal: '同轮重复发布' })
  const { id } = await app.request(path, dispatch)
  const failed = await until(async () => {
    await approveWrites(app)
    return (await app.request('/tasks'))[0].runs.find((r: { status: string }) => r.status !== 'running')
  })
  assertReconciled(service, 'repeat')
  assert.ok(!failed.submission)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error!, /publish.*待核对/)
  await assert.rejects(app.request('/tasks/1/accept', { runId: id }))
  const before = service.calls().length
  service.setState('completed')
  const run = await app.request(`/runs/${id}/retry`, retry)
  await waitRun(app, run.id, r => r.status === 'succeeded')
  assertReconciled(service, 'repeat', before)
})

for (const work of [false, true]) for (const queuedFirst of [false, true])
  test(`首包前等待 MCP 查账时，同源${work ? '工作' : '私信'}借闲；${queuedFirst ? '满载排队后' : '直接'}恢复等出口空闲才发模型请求`, { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const service = await mcpHttp(t, app.dir, { flag: 'hold-status' })
  await app.request('/tasks', { goal: '核对发布回执' })
  const { id } = await app.request(path, { ...dispatch, exclusive: ['设备甲'] })
  await t.waitFor(async () => {
    await approveWrites(app)
    assert.equal(service.calls().length, 1)
  }, { timeout: 6000 })
  await app.close()
  service.setState('completed')
  const releaseBorrower = Promise.withResolvers<void>()
  const releaseBlocker = Promise.withResolvers<void>()
  const received = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  let active = 0, peak = 0
  const next = await launch(app.dir, {
    preload: new URL(`data:text/javascript,process.env.SWITCHBOARD_MODEL_LIMIT='1';process.env.SWITCHBOARD_SLOTS='${work ? 2 : 1}'`),
    async beforeReply() {
      peak = Math.max(peak, ++active)
      await (received().at(-1)!.includes('占用原出口') ? releaseBlocker.promise : releaseBorrower.promise)
      active--
    },
  })
  t.after(async () => { releaseBlocker.resolve(); releaseBorrower.resolve(); await next.close() })
  const { request } = next
  async function send(question: string) {
    const letter = await request('/mail', { requestId: question, agentId, question })
    await request(`/mail/${letter.id}/wake`, {})
    return letter
  }
  if (queuedFirst) {
    await send('占用原出口')
    await t.waitFor(() => assert.equal(active, 1), { timeout: 4000 })
  }
  const before = received().length
  const run = await request(`/runs/${id}/retry`, retry)
  const attempts = async () => (await request(`/usage/run/${run.id}`)).requests
  if (queuedFirst) {
    await t.waitFor(async () => assert.equal((await attempts())[0]?.state, 'waiting'), { timeout: 4000 })
    assert.equal(service.calls().length, 1)
  }
  const initial = await attempts()
  assert.equal(initial.length, Number(queuedFirst))
  if (queuedFirst) assert.equal(initial[0].sentAt, null)
  releaseBlocker.resolve()
  await t.waitFor(() => assertReconciled(service, 'release-61'), { timeout: 5000 })
  async function start(goal: string, device: string) {
    const task = await request('/tasks', { goal })
    return request(`/tasks/${task.id}/runs`, { requestId: goal, agentId, exclusive: [device] })
  }
  const conflict = work && await start('等待同一设备', '设备甲')
  if (conflict) {
    const pending = await waitRun(next, conflict.id, r => !!r.slot?.queued, 3000)
    assert.equal(pending.slot?.busy, 1)
    assert.equal(pending.slot?.limit, 2)
  }
  const label = work ? '普通工作借闲' : '先聊聊借闲'
  const borrower = work ? await start(label, '设备乙') : await send(label)
  const usage = async () => (await request(`/usage/${work ? 'run' : 'mail'}/${borrower.id}`)).requests
  await t.waitFor(async () => {
    assert.equal((await usage())[0]?.state, 'sent')
    assert.equal(active, 1)
  }, { timeout: 4000 })
  assert.equal(received().length, before + 1)
  assert.ok(received()[before].includes(label))
  assert.deepEqual(await attempts(), initial)
  if (conflict) {
    const pending = await waitRun(next, conflict.id, r => !!r.slot?.queued, 3000)
    assert.equal(pending.slot?.busy, 2)
    assert.equal(pending.promptDeliveryState, 'unsent')
    assert.deepEqual((await request(`/usage/run/${conflict.id}`)).requests, [])
    await request(`/runs/${conflict.id}/stop`, {})
    await waitRun(next, conflict.id, r => r.status === 'stopped', 3000)
  }
  const later = queuedFirst && await send('后到的私信')
  const laterState = async () => (await request(`/usage/mail/${later.id}`)).requests[0]?.state
  if (later) await t.waitFor(async () => assert.equal(await laterState(), 'waiting'), { timeout: 4000 })
  service.releaseStatus()
  await waitRun(next, run.id, r => r.promptDeliveryState === 'received', 5000)
  await t.waitFor(async () => assert.equal((await attempts())[0]?.state, 'waiting'), { timeout: 5000 })
  const [queued] = await attempts()
  if (queuedFirst) assert.equal(queued.attemptId, initial[0].attemptId)
  assert.equal(queued.sentAt, null)
  assert.equal(active, 1)
  releaseBorrower.resolve()
  const done = await waitRun(next, run.id, r => r.status === 'succeeded', 7000)
  if (work) await waitRun(next, borrower.id, r => r.status === 'succeeded', 7000)
  assert.match(done.output, /未重复发布/)
  assertReconciled(service, 'release-61')
  const [first] = await attempts()
  assert.equal(first.attemptId, queued.attemptId)
  assert.equal(first.state, 'finished')
  const [borrowed] = await usage()
  assert.equal(borrowed.state, 'finished')
  assert.equal(first.source, borrowed.source)
  assert.ok(first.sentAt >= borrowed.endedAt)
  assert.equal(peak, 1)
  if (later) await t.waitFor(async () => assert.equal(await laterState(), 'finished'), { timeout: 4000 })
  const kind = work ? 'work' : 'mail'
  const order = received().slice(before).map(line => line.includes(label) ? kind : line.includes('后到的私信') ? 'later' : 'run')
  assert.deepEqual(order.slice(0, 2), [kind, 'run'])
  assert.equal(order.filter(item => item === kind).length, (await usage()).length)
  assert.equal(order.filter(kind => kind === 'run').length, (await attempts()).length)
  assert.equal(order.filter(kind => kind === 'later').length, Number(queuedFirst))
  t.diagnostic(JSON.stringify({ mcp: service.calls().map(c => c.name), peak, order }))
})

test('外部写入已生效但无回执：在用或未知时不唤醒，查证后模型再次要求同一操作也只发布一次', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const service = await mcpHttp(t, app.dir)
  await app.request('/tasks', { goal: '核对发布回执' })
  const { id } = await app.request(path, dispatch)
  await until(async () => {
    await approveWrites(app)
    return service.calls().length
  })
  assert.deepEqual(service.calls(), [{ name: 'publish', arguments: { operationId: 'release-61' } }])
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.match(lost.recovery!, /publish.*待核对/)
  let previous = id
  for (const state of ['running', 'unknown', 'completed']) {
    if (state === 'completed') {
      // The first tool call may outlive the host before Pi flushes its session.
      assert.ok(lost.sessionId)
      const sessions = join(app.dir, 'sessions')
      const original = () => readdirSync(sessions).filter(name => name.endsWith(lost.sessionId + '.jsonl'))
      for (const file of original()) unlinkSync(join(sessions, file))
      assert.deepEqual(original(), [])
    }
    const before = service.calls().length
    service.setState(state)
    const run = await next.request(`/runs/${previous}/retry`, { requestId: state })
    const result = await waitRun(next, run.id, r => r.status !== 'running', 7000)
    if (state !== 'completed') {
      assert.equal(result.status, 'failed')
      assert.match(result.error!, /publish.*待核对/)
      assert.equal(calls(app.dir).length, 1)
    } else {
      assert.equal(result.status, 'succeeded')
      assert.match(result.output, /未重复发布/)
      assert.equal(result.sessionMode, 'rebuild')
      assert.match(result.recovery!, /publish.*已核实.*重建/)
      assert.match(calls(app.dir).at(-1)!.input, /release-61/)
    }
    previous = run.id
    assertReconciled(service, 'release-61', before)
  }
})

test('复验变更：编辑缺文件、咨询预校验失败不阻塞恢复；修改后可再次执行相同验证', async t => {
  let turns = 0
  const app = await launch(undefined, { async beforeReply() { if (++turns === 5) await new Promise(() => {}) } })
  t.after(app.close)
  const config = await prepare(app)
  await app.request('/agents', { name: '同事', role: '验证', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { ...config, goal: '复验变更' })
  const { id } = await app.request(path, dispatch)
  await waitRun(app, id, () => turns === 5, 40000)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { events } = await next.request(`/runs/${id}/report`)
  assert.deepEqual(events.map((e: { failed: number }) => e.failed), [1, 1, 0, 0])
  assert.equal(events.at(-1).result.trim(), 'old')
  assert.deepEqual((await next.request('/tasks'))[0].consultations, [])
  const run = await next.request(`/runs/${id}/retry`, retry)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded', 40000)
  assert.equal(done.output.trim(), 'new')
})

test('写入后退出：保留阶段快照，私有过程只在原报告可查，接续读回文件不重复写入', async t => {
  let turns = 0
  const app = await launch(undefined, { async beforeReply() { if (++turns === 3) await new Promise(() => {}) } })
  t.after(app.close)
  const config = await prepare(app)
  writeFileSync(join(app.project, 'private.txt'), '私有选项甲')
  await app.request('/tasks', { ...config, goal: '接续阶段写入' })
  const { id } = await app.request(path, dispatch)
  await waitRun(app, id, () => turns === 3)
  await app.close()
  writeFileSync(join(app.project, 'version.txt'), '错误起点')
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.ok(lost.revision)
  const report = await next.request(`/runs/${id}/report`)
  assert.match(report.changes.patch, /阶段甲/)
  assert.equal(report.events[0].result, '私有选项甲')
  assert.equal(report.events[1].tool, 'write')
  assert.equal(report.events[1].failed, 0)
  await assert.rejects(next.request('/tasks/1/accept', { runId: id, revision: lost.revision }))
  const run = await next.request(`/runs/${id}/retry`, retry)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.equal(done.output, '阶段甲')
  assert.equal(done.revision, lost.revision)
  assert.equal(done.sessionMode, 'rebuild')
  assert.notEqual(done.sessionId, lost.sessionId)
  assert.match(done.recovery!, /写入者状态未知.*重建/)
  const input = calls(app.dir).at(-1)!
  assert.ok(input.input.includes(lost.revision))
  assert.match(input.input, /write 已在当时的副本完成/)
  assert.doesNotMatch(JSON.stringify(input.messages), /私有选项甲|private\.txt/)
  const events = (await next.request(`/runs/${run.id}/report`)).events
  assert.deepEqual(events.map((e: { tool: string; path: string; failed: number }) => [e.tool, e.path, e.failed]),
    [['write', 'version.txt', 1], ['read', 'version.txt', 0]])
  assert.match(events[0].result, /未重复执行/)
  assert.equal(events[1].result, '阶段甲')
  assert.deepEqual(await next.request(`/runs/${id}/report`), report)
})

test('写者占用时只重试恢复；停止不会迟到投递，释放后一次接续', async t => {
  const app = await launch(undefined, { preload: new URL('./busy-session.ts', import.meta.url) })
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const a = await app.request(path, dispatch)
  const first = await waitRun(app, a.id, r => r.status === 'succeeded')
  const busy = join(app.dir, 'busy')
  writeFileSync(busy, '')
  const start = async (requestId: string) => {
    const run = await app.request(path, { ...dispatch, requestId, sourceRunId: a.id, question: requestId })
    return waitRun(app, run.id, r => !!r.lastActivity?.includes('稍后重试'))
  }
  const stopped = await start('不应送达')
  await app.request(`/runs/${stopped.id}/stop`, {})
  await waitRun(app, stopped.id, r => r.status === 'stopped')
  const pending = await start('继续处理')
  assert.equal(calls(app.dir).length, 1)
  unlinkSync(busy)
  assert.ok(!existsSync(busy))
  const done = await waitRun(app, pending.id, r => r.status === 'succeeded')
  assert.equal(done.sessionId, first.sessionId)
  assert.equal(calls(app.dir).length, 2)
  assert.doesNotMatch(JSON.stringify(calls(app.dir)), /不应送达/)
})

test('旧执行缺负责人批次时明确重建，不猜测旧会话；新执行跨批次则独立', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const first = await app.request(path, dispatch)
  await waitRun(app, first.id, r => r.status === 'succeeded')
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const original = await app.request(path, { ...dispatch, requestId: 'owner', question: '旧版私有标记', sourceRunId: first.id })
  const prior = await waitRun(app, original.id, r => r.status === 'succeeded')
  assert.equal(prior.sessionMode, 'separate')
  await app.close()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('UPDATE runs SET ownerChangeId=NULL,sessionLeaf=NULL,promptDeliveryState=NULL WHERE id=?').run(prior.id)
  db.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const follow = await next.request(path, { ...dispatch, requestId: 'legacy-owner', question: '继续', sourceRunId: prior.id })
  const done = await waitRun(next, follow.id, r => r.status === 'succeeded')
  assert.equal(done.sessionMode, 'rebuild')
  assert.match(done.recovery!, /交接.*位置.*重建/)
  assert.notEqual(done.sessionId, prior.sessionId)
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /旧版私有标记/)
})

test('空白、部分 JSONL、循环、内容损坏和旧执行缺定位：保留原证据，仅按共享起点重建', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const source = await app.request(path, dispatch)
  const a = await waitRun(app, source.id, r => r.status === 'succeeded')
  const file = sessionFile(app.dir, a.sessionId!)
  const raw = readFileSync(file, 'utf8')
  const rows = raw.trim().split('\n').map(l => JSON.parse(l))
  for (const [label, data] of [
    ['空白', ''], ['部分 JSONL', raw + '{"type":'],
    ['循环', raw + JSON.stringify({ type: 'custom', id: 'loop', parentId: 'loop' }) + '\n'],
    ['内容损坏', rows.map(r => JSON.stringify(r.message?.role === 'assistant' ? { ...r, message: { role: 'assistant', content: null } } : r)).join('\n') + '\n'],
  ]) {
    writeFileSync(file, data)
    const more = await app.request(path, { ...dispatch, requestId: label, question: label, sourceRunId: a.id })
    const run = await waitRun(app, more.id, r => r.status !== 'running')
    assert.equal(run.sessionMode, 'rebuild', label)
    assert.equal(run.status, 'succeeded')
    assert.equal(readFileSync(file, 'utf8'), data)
  }
  await app.close()
  writeFileSync(file, raw)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare('UPDATE runs SET sessionLeaf=NULL WHERE id=?').run(a.id)
  db.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const more = await next.request(path, { ...dispatch, requestId: 'legacy', question: '旧版补充', sourceRunId: a.id })
  const run = await waitRun(next, more.id, r => r.status === 'succeeded')
  assert.equal(run.sessionMode, 'rebuild')
  assert.match(run.recovery!, /未记录/)
  assert.match(calls(app.dir).at(-1)!.input, /已有成果.*旧版补充/s)
  assert.equal(readFileSync(file, 'utf8'), raw)
})

test('会话丢失后仍从指定旧版重建；历史库也丢失时不投递，补回原库才能接续', async t => {
  const app = await launch()
  t.after(app.close)
  const config = await prepare(app)
  writeFileSync(join(app.project, 'version.txt'), '宿主')
  for (const tag of 'ACXY') writeFileSync(join(app.project, `private-${tag}.txt`), `私有-${tag}`)
  await app.request('/tasks', { ...config, goal: '接续私有尝试' })
  const start = async (question?: string, sourceRunId?: string) => {
    const run = await app.request(path, { ...dispatch, requestId: question ?? 'a', question, sourceRunId })
    return waitRun(app, run.id, r => r.status !== 'running', 40000)
  }
  const a = await start()
  assert.equal((await start('C', a.id)).status, 'succeeded')
  unlinkSync(sessionFile(app.dir, a.sessionId!))
  const x = await start('X', a.id)
  assert.equal(x.sessionMode, 'rebuild')
  assert.match(x.recovery!, /缺失/)
  assert.equal((await app.request(`/runs/${x.id}/report`)).events[1].result, 'A')
  assert.doesNotMatch(JSON.stringify(calls(app.dir).at(-1)!.messages), /私有-C|交付说明 C/)
  const history = join(app.dir, 'development', a.id)
  renameSync(history, history + '.saved')
  const blocked = await start('Y', a.id)
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error!, /历史库缺失/)
  assert.equal(blocked.promptDeliveryState, 'unsent')
  assert.equal(calls(app.dir).length, 3)
  renameSync(history + '.saved', history)
  const run = await app.request(`/runs/${blocked.id}/retry`, retry)
  const done = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(done.sourceRunId, a.id)
  assert.equal((await app.request(`/runs/${run.id}/report`)).events[1].result, 'A')
})

const dispatch = { agentId: 1, requestId: 'original' }
const retry = { requestId: 'retry' }
const path = '/tasks/1/runs'

async function legacyFollow(t: TestContext) {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  await app.close()

  // cfceb1e 合成回环在第二次输入后退出。保留两次原生标记、消息和哈希，去掉本机路径与系统工具说明。
  const [a, interrupted] = legacy.runs
  const { id, sessionId } = interrupted
  const follow = { ...dispatch, requestId: 'follow', sourceRunId: a.id, question: '原意见唯一标记' }
  const file = join(app.dir, 'sessions', `legacy_${sessionId}.jsonl`)
  mkdirSync(join(app.dir, 'sessions'), { recursive: true })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='run_input_receipts'").get(), undefined)
    assert.equal(db.prepare('SELECT 1 FROM session_handoffs').get(), undefined)
    db.exec('DROP TABLE session_handoffs')
    for (const row of legacy.runs) {
      const columns = Object.keys(row)
      const params = columns.map(name => ':' + name)
      db.prepare(`INSERT INTO runs(file,${columns.join(',')}) VALUES (:file,${params.join(',')})`).run({ file, ...row })
    }
    db.prepare('INSERT INTO delivery_submissions(runId,fact) VALUES (?,?)').run(legacy.delivery.runId, legacy.delivery.fact)
  } finally { db.close() }
  const [header, ...entries] = legacy.entries
  const lines = [{ ...header, cwd: app.dir }, ...entries].map(entry => JSON.stringify(entry) + '\n')
  return { dir: app.dir, id, follow, file, lines }
}

test('旧库只写到本次标记：前次输入不能证明本次送达，补回原件并等占用解除后才可接续', async t => {
  const { dir, id, follow, file, lines } = await legacyFollow(t)
  writeFileSync(file, lines.slice(0, -1).join(''))
  const uncertain = await launch(dir)
  t.after(uncertain.close)
  const unknown = await waitRun(uncertain, id, r => r.status === 'interrupted')
  assert.equal(unknown.promptDeliveryState, 'unknown')
  await assert.rejects(uncertain.request(`/runs/${id}/retry`, retry), /送达.*核对/)
  assert.deepEqual(calls(dir), [])
  await uncertain.close()
  const raw = lines.join('')
  writeFileSync(file, raw)
  const busy = join(dir, 'busy')
  writeFileSync(busy, '')
  const next = await launch(dir, { preload: new URL('./busy-session.ts', import.meta.url) })
  t.after(next.close)
  const pending = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(pending.promptDeliveryState, 'unknown')
  unlinkSync(busy)
  assert.ok(!existsSync(busy))
  const lost = await waitRun(next, id, r => r.promptDeliveryState === 'received', 5000)
  assert.equal(lost.status, 'interrupted')
  assert.equal((await next.request(path, follow)).id, id)
  assert.deepEqual(calls(dir), [])
  await retryReceived(next, lost, follow, legacy.runs[0].output)
  assert.equal(readFileSync(file, 'utf8'), raw)
})

test('旧库已写入但回执未到：首次升级按本次消息恢复送达，不自动派发或续写原件', async t => {
  const { dir, id, follow, file, lines } = await legacyFollow(t)
  const raw = lines.join('')
  writeFileSync(file, raw)
  const next = await launch(dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(lost.promptDeliveryState, 'received')
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT sessionLeaf FROM runs WHERE id=?').get(id)?.sessionLeaf, legacy.entries.at(-1)!.id)
  assert.equal((await next.request(path, follow)).id, id)
  assert.deepEqual(calls(dir), [])
  assert.equal(readFileSync(file, 'utf8'), raw)
})

test('原生补充已投递后退出：独立回执证明送达，未收回的会话不能续写', async t => {
  let hold = false
  const app = await launch(undefined, { async beforeReply() { if (hold) await new Promise(() => {}) } })
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const a = await app.request(path, dispatch)
  const first = await waitRun(app, a.id, r => r.status === 'succeeded')
  const file = sessionFile(app.dir, first.sessionId!)
  const raw = readFileSync(file, 'utf8')
  const follow = { ...dispatch, requestId: 'follow', sourceRunId: a.id, question: '原意见唯一标记' }
  hold = true
  const { id } = await app.request(path, follow)
  const running = await waitRun(app, id, () => calls(app.dir).length === 2)
  assert.equal(running.sessionId, first.sessionId)
  await app.close()
  const input = calls(app.dir)[1].input
  assert.match(input, /原意见唯一标记/)
  assert.doesNotMatch(raw, /原意见唯一标记/)
  assert.equal(readFileSync(file, 'utf8'), raw)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const proof = db.prepare('SELECT * FROM run_input_receipts WHERE runId=?').get(id)!
  assert.equal(proof.sessionId, running.sessionId)
  assert.equal(proof.hash, createHash('sha256').update(input).digest('hex'))
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(lost.promptDeliveryState, 'received')
  assert.equal(db.prepare('SELECT sessionLeaf FROM runs WHERE id=?').get(id)?.sessionLeaf, null)
  assert.equal((await next.request(path, follow)).id, id)
  assert.equal(calls(app.dir).length, 2)
  await retryReceived(next, lost, follow, first.output)
  assert.equal(readFileSync(file, 'utf8'), raw)
})

async function retryReceived(app: App, lost: Run, follow: { sourceRunId: string; question: string }, output: string) {
  const before = calls(app.dir).length
  const { id } = lost
  const resume = () => app.request(`/runs/${id}/retry`, retry)
  const run = await resume()
  assert.equal((await resume()).id, run.id)
  const done = await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(done.retryOf, id)
  assert.equal(done.sessionMode, 'rebuild')
  assert.match(done.recovery!, /写入者状态未知.*重建/)
  assert.notEqual(done.sessionId, lost.sessionId)
  assert.equal(done.question, follow.question)
  assert.equal(done.sourceRunId, follow.sourceRunId)
  assert.equal(calls(app.dir).length, before + 1)
  const last = calls(app.dir).at(-1)!
  assert.ok(last.input.includes(`已有成果：${output}`))
  assert.ok(last.input.includes(`补充要求：${follow.question}`))
  assert.ok(last.input.includes(`接续执行 ${id}`))
  assert.equal(JSON.stringify(last.messages).split(follow.question).length - 1, 1)
  assert.doesNotMatch(JSON.stringify(last.messages), /"role":"tool"|已记录本次提交/)
}

test('投递前退出：重发找回原状态，明确继续仅投递一次并关联中断记录', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  await app.request('/tasks', { goal: '检查工具名单' })
  const { id } = await app.request(path, dispatch)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(lost.promptDeliveryState, 'unsent')
  assert.equal((await next.request(path, dispatch)).status, 'interrupted')
  assert.deepEqual(calls(app.dir), [])
  const resume = () => next.request(`/runs/${id}/retry`, retry)
  const run = await resume()
  assert.notEqual(run.id, id)
  assert.equal((await resume()).id, run.id)
  const done = await waitRun(next, run.id, r => r.status === 'succeeded')
  assert.equal(done.retryOf, id)
  assert.equal(done.promptDeliveryState, 'received')
  assert.deepEqual((await next.request('/tasks'))[0].runs, [done, lost])
  assert.equal(calls(app.dir).length, 1)
})
