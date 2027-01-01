import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { calls, launch, waitRun } from './fixture.ts'
import { mcpHttp } from './mcp-http.ts'
import type { Task } from '../src/model.ts'
import { deliveries } from '../web/work.ts'

async function setup(t: TestContext, beforeReply: () => Promise<void>, project = false, goal = '核对导出说明') {
  let handling = false
  const app = await launch(undefined, { beforeReply: async () => { if (handling) await beforeReply() } })
  t.after(app.close)
  const { request } = app
  const agent = (name: string) => request('/agents', { name, role: '核对范围', provider: 'lab', model: 'scout' })
  const lead = await agent('林深'), member = await agent('青禾')
  const projectId = project ? (await request('/projects', { path: app.project })).id : null
  const root = '/tasks/' + (await request('/tasks', { goal, projectId })).id
  const task = async (): Promise<Task> => (await request('/desk')).tasks[0]
  const transfer = async (ownerAgentId: number) => {
    const revision = (await task()).teamChanges.at(-1)?.id ?? 0
    const team = await request(root + '/team', { revision, ownerAgentId, participantIds: [] })
    return team.teamChanges.at(-1).id as number
  }
  const ownerChangeId = await transfer(lead.id)
  const start = await request(root + '/runs', { agentId: lead.id, requestId: 'source' })
  const source = await waitRun(app, start.id, r => r.status === 'succeeded')
  handling = true
  const submit = (question: string, agentId = lead.id, anchor?: object) => request(root + '/runs', { agentId, question, requestId: 'once',
    sourceRunId: source.id, review: { ownerChangeId, projectId, revision: source.revision, anchor } })
  return { app, task, submit, transfer, lead, member, source, ownerChangeId }
}

test('正式意见投递前失败，补回模型后仅首次投递带上补充要求', async t => {
  const { app, submit, source } = await setup(t, async () => {})
  const models = join(app.dir, 'pi-config', 'models.json')
  renameSync(models, models + '.saved')
  const question = '修订说明并补上条件'
  const { id } = await submit(question)
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.equal(failed.promptDeliveryState, 'unsent')
  assert.equal(calls(app.dir).length, 1)
  renameSync(models + '.saved', models)
  const retry = () => app.request(`/runs/${id}/retry`, { requestId: 'continue' })
  const next = await retry()
  assert.equal((await retry()).id, next.id)
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(done.feedback?.id, id)
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.equal(done.sourceRunId, source.id)
  assert.deepEqual(calls(app.dir).slice(1).map(c => c.input.match(/补充要求：.*/g)), [[`补充要求：${question}`]])
})

test('成员处理失败后按已接收的意见继续，不能靠恢复会话交付，修订仍须负责人核对', async t => {
  let fail = false
  const { app, submit, member, task, source } = await setup(t, async () => {
    if (fail) throw Error('导出服务中断')
  })
  fail = true
  const { id } = await submit('修订说明并补上条件，先恢复会话', member.id)
  const failed = await waitRun(app, id, r => r.status === 'failed')
  assert.equal(failed.promptDeliveryState, 'received')
  fail = false
  const retry = (key: string) => app.request(`/runs/${key}/retry`, { requestId: 'continue:' + key })
  const next = await retry(id)
  const resumed = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(resumed.feedback?.id, id)
  assert.equal(resumed.feedback?.response, undefined)
  assert.deepEqual(deliveries(await task()).map(r => r.id), [source.id])
  assert.doesNotMatch(calls(app.dir).at(-1)!.input, /补充要求：/)
  const { input, messages } = calls(app.dir).at(-1)!
  assert.equal(resumed.sessionMode, 'rebuild')
  assert.ok(input.includes(`原交付 ${source.id} 的正式意见：${failed.question}`))
  assert.ok(input.includes(source.output))
  assert.equal(JSON.stringify(messages).split(failed.question!).length, 2)
  assert.doesNotMatch(JSON.stringify(messages), /导出服务中断/)
  const last = await retry(resumed.id)
  const done = await waitRun(app, last.id, r => r.status === 'succeeded')
  assert.equal(done.feedback?.id, id)
  assert.equal(done.sourceRunId, source.id)
  assert.equal(done.feedback?.checked, '已逐句核对状态条件')
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.deepEqual(deliveries(await task()).map(r => r.id), [done.id, source.id])
  await assert.rejects(app.request(`/runs/${done.id}/retry`, { requestId: 'again' }))
})

for (const duringCheck of [false, true]) test(`转交保留单独指定成员的交回，${duringCheck ? '中止在途旧核对' : '不唤醒前任'}，接手人可核对原稿`, async t => {
  const hold = Promise.withResolvers<void>()
  let turn = 0
  const { app, task, submit, member, source, transfer, ownerChangeId: previous } = await setup(t, async () => {
    if (++turn === (duringCheck ? 3 : 1)) await hold.promise
  })
  const successor = await app.request('/agents', { name: '北辰', role: '核对范围', provider: 'lab', model: 'scout' })
  const { id } = await submit('修订说明并补上条件', member.id)
  await waitRun(app, id, () => turn === (duringCheck ? 3 : 1))
  const ownerChangeId = await transfer(successor.id)
  hold.resolve()
  const returned = await waitRun(app, id, r => r.status !== 'running')
  assert.equal(returned.status, 'succeeded')
  assert.equal(returned.agentId, member.id)
  assert.equal(returned.feedback?.ownerChangeId, previous)
  assert.equal(returned.feedback?.pending?.kind, 'report')
  assert.equal(returned.feedback?.response, undefined)
  assert.equal(returned.submission, undefined)
  assert.deepEqual(deliveries(await task()).map(r => r.id), [source.id])
  assert.match(returned.output, /仅导出状态为已付款的两笔订单/)
  assert.deepEqual((await task()).reviews.map(r => r.status), duringCheck ? ['stopped'] : [])
  await assert.rejects(app.request(`/runs/${id}/retry`, { requestId: 'stale', ownerChangeId: previous }), /责任/)
  const next = await app.request(`/runs/${id}/retry`, { requestId: 'check', ownerChangeId })
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(done.executor, '北辰')
  assert.equal(done.sessionMode, 'separate')
  assert.notEqual(done.sessionId, returned.sessionId)
  assert.equal(done.submission?.ownerChangeId, ownerChangeId)
  assert.equal(done.submission?.agentId, successor.id)
  assert.equal(done.feedback?.id, id)
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.match(calls(app.dir).at(-1)!.input, /仅导出状态为已付款的两笔订单/)
  const { input, messages } = calls(app.dir).at(-1)!
  assert.ok(input.includes(member.name) && input.includes(source.id))
  assert.deepEqual(messages.map((m: { role: string }) => m.role), ['system', 'user'])
  assert.deepEqual(deliveries(await task()).map(r => r.id), [done.id, source.id])
})

test('主动停止后只按明确安排继续；处理中转交，新负责人按共享依据核对，不接手旧会话', async t => {
  const hold = Promise.withResolvers<void>()
  let turn = 0
  const { app, task, submit, member, source, transfer, ownerChangeId } = await setup(t, async () => {
    if ([2, 4].includes(++turn)) await hold.promise
  })
  const { id } = await submit('修订说明并补上条件')
  const received = await waitRun(app, id, () => turn === 2)
  await app.request(`/runs/${id}/stop`, {})
  await waitRun(app, id, r => r.status === 'stopped')
  const pending = await app.request(`/runs/${id}/retry`, { requestId: 'explicit' })
  await waitRun(app, pending.id, () => turn === 4)
  const current = await transfer(member.id)
  hold.resolve()
  const old = await waitRun(app, pending.id, r => r.status !== 'running')
  assert.equal(old.status, 'stopped')
  assert.equal(old.feedback?.response, undefined)
  const path = `/runs/${pending.id}/retry`
  await assert.rejects(app.request(path, { requestId: 'old', ownerChangeId }), /责任/)
  await assert.rejects(app.request(path, { requestId: 'stale' }), /责任/)
  const request = { requestId: 'new', ownerChangeId: current }
  const [a, b] = await Promise.all([app.request(path, request), app.request(path, request)])
  assert.equal(a.id, b.id)
  const done = await waitRun(app, a.id, r => r.status === 'succeeded')
  assert.equal(done.feedback?.id, id)
  assert.equal(done.feedback?.owner, '青禾')
  assert.equal(done.executor, '青禾')
  assert.equal(done.sessionMode, 'separate')
  assert.notEqual(done.sessionId, received.sessionId)
  const { input, messages } = calls(app.dir).at(-1)!
  for (const evidence of [source.id, source.output, received.question!, id, pending.id, 'stopped']) assert.ok(input.includes(evidence), evidence)
  assert.equal(messages.filter((m: { role: string }) => m.role === 'user').length, 1)
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.deepEqual((await task()).runs.map(r => r.executor), ['青禾', '林深', '林深', '林深'])
})

for (const change of [false, true]) test(`按答复接续同一意见，不重发已发布进度 · ${change ? '转回也不能唤醒旧安排' : '原负责人'}`, async t => {
  const { app, submit, task, member, lead, transfer } = await setup(t, async () => {})
  const { id } = await submit('核查条件再修订')
  const asked = await waitRun(app, id, r => r.status === 'succeeded')
  const question = (await task()).board.find(e => e.kind === 'question')!
  const answer = (resume: boolean) => app.request(`/board/${question.id}/answer`, { text: '只看已付款', resume })
  let next
  if (change) {
    const earlier = await transfer(member.id)
    const current = await transfer(lead.id)
    await assert.rejects(answer(true), /负责人|责任/)
    await answer(false)
    await assert.rejects(app.request(`/runs/${id}/retry`, { requestId: 'stale', ownerChangeId: earlier }), /责任/)
    assert.equal((await task()).runs.length, 2)
    next = await app.request(`/runs/${id}/retry`, { requestId: 'fresh', ownerChangeId: current })
  } else next = await answer(true)
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  if (change) assert.notEqual(done.sessionId, asked.sessionId)
  assert.match(calls(app.dir).at(-1)!.input, /只看已付款/)
  assert.equal(done.feedback?.id, id)
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.equal((await task()).board.filter(e => e.kind === 'note').length, 1)
})

test('已认领的答复被转交撤回，新任仍能显式接手同一意见', async t => {
  let hold = false
  const { app, submit, task, member, transfer } = await setup(t, async () => {
    if (hold) await new Promise(() => {})
  })
  const { id } = await submit('核查条件再修订')
  await waitRun(app, id, r => r.status === 'succeeded')
  const question = (await task()).board.find(e => e.kind === 'question')!
  hold = true
  const attempt = await app.request(`/board/${question.id}/answer`, { text: '只看已付款', resume: true })
  const old = await waitRun(app, attempt.id, () => calls(app.dir).at(-1)?.input.includes('只看已付款'))
  const ownerChangeId = await transfer(member.id)
  await waitRun(app, attempt.id, r => r.status === 'stopped')
  hold = false
  const retry = `/runs/${attempt.id}/retry`
  await assert.rejects(app.request(retry, { requestId: 'stale' }))
  const next = await app.request(retry, { requestId: 'new', ownerChangeId })
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.notEqual(done.sessionId, old.sessionId)
  assert.match(calls(app.dir).at(-1)!.input, /只看已付款/)
  assert.equal(done.feedback?.id, id)
})

test('已接收答复后失败，重建只带一次原意见和黑板答复', async t => {
  let fail = false
  const { app, submit, task, source } = await setup(t, async () => {
    if (fail) throw Error('处理答复时中断')
  })
  const { id } = await submit('核查条件再修订')
  await waitRun(app, id, r => r.status === 'succeeded')
  const question = (await task()).board.find(e => e.kind === 'question')!
  fail = true
  const attempt = await app.request(`/board/${question.id}/answer`, { text: '只看已付款', resume: true })
  const failed = await waitRun(app, attempt.id, r => r.status === 'failed')
  assert.equal(failed.promptDeliveryState, 'received')
  fail = false
  const next = await app.request(`/runs/${failed.id}/retry`, { requestId: 'continue' })
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(done.feedback?.id, id)
  const { input } = calls(app.dir).at(-1)!
  assert.ok(input.includes(`原交付 ${source.id} 的正式意见：核查条件再修订`))
  assert.equal(input.split('核查条件再修订').length, 2)
  assert.equal(input.split('只看已付款').length, 2)
  assert.doesNotMatch(input, /补充要求：/)
})

test('按答复处理到一半转交：接手人获得已记录的答复，不能丢在前任的接续请求里', async t => {
  let fail = false
  const { app, submit, task, member, transfer } = await setup(t, async () => {
    if (fail) throw Error('处理答复时中断')
  })
  const { id } = await submit('核查条件再修订')
  await waitRun(app, id, r => r.status === 'succeeded')
  const question = (await task()).board.find(e => e.kind === 'question')!
  fail = true
  const attempt = await app.request(`/board/${question.id}/answer`, { text: '只看已付款', resume: true })
  await waitRun(app, attempt.id, r => r.status === 'failed')
  fail = false
  const ownerChangeId = await transfer(member.id)
  const next = await app.request(`/runs/${attempt.id}/retry`, { requestId: 'current', ownerChangeId })
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.match(calls(app.dir).at(-1)!.input, /只看已付款/)
  assert.equal(done.feedback?.id, id)
})

test('补齐阶段交付时失败，接手人仍获得原版问题、已核实项和剩余项', async t => {
  let fail = false
  const { app, submit, lead, member, ownerChangeId, transfer, source } = await setup(t, async () => {
    if (fail) throw Error('补充中断')
  }, false, '改善阅读体验')
  const question = '调大字号\n图片预览\n历史折叠'
  const anchor = { runId: source.id, sectionId: `legacy-${source.id}-L1-0` }
  const first = await submit(question, lead.id, anchor)
  const stage = await waitRun(app, first.id, r => r.status === 'succeeded')
  assert.deepEqual(stage.feedback?.anchor, anchor)
  fail = true
  const pending = await app.request(`/tasks/${stage.taskId}/runs`, { sourceRunId: stage.id, requestId: 'remaining',
    agentId: lead.id, question: '补齐剩余项', review: { ownerChangeId, projectId: null, revision: null, remaining: true } })
  await waitRun(app, pending.id, r => r.status === 'failed')
  assert.match(calls(app.dir).at(-1)!.input, /\n补充要求：补齐剩余项/)
  fail = false
  const current = await transfer(member.id)
  const retry = await app.request(`/runs/${pending.id}/retry`, { requestId: 'recover', ownerChangeId: current })
  const done = await waitRun(app, retry.id, r => r.status === 'succeeded')
  const { input } = calls(app.dir).at(-1)!
  for (const text of [source.id, question, stage.id, '实测正文 18px', '补齐长列表样本']) assert.ok(input.includes(text), text)
  assert.equal(input.split(question).length, 2)
  assert.equal(input.split('补齐剩余项').length, 2)
  assert.doesNotMatch(input, /\n补充要求：/)
  assert.equal(done.feedback?.id, first.id)
  assert.deepEqual(done.feedback?.anchor, anchor)
  assert.ok(input.includes('"excerpt":"阅读页初稿"'))
  assert.equal(done.sourceRunId, stage.id)
  assert.deepEqual(done.feedback?.response?.items?.[0], stage.feedback?.response?.items?.[0])
  assert.equal(done.feedback?.response?.items?.[2].status, 'unchanged')
})

test('中断重启后先查回执；接手人复核实际阶段快照再交回，不重复写入、不转发私聊', async t => {
  const { app, submit, source, member } = await setup(t, async () => {}, true)
  const { dir } = app
  const service = await mcpHttp(t, dir)
  const { id } = await submit('核实已写入的范围')
  const deadline = Date.now() + 40000
  while (!service.calls().length) {
    assert.ok(Date.now() < deadline, '未收到发布操作')
    for (const approval of (await app.request('/desk')).approvals ?? []) await app.request(`/approvals/${approval.id}`, { approved: true })
    await delay(80)
  }
  assert.deepEqual(service.calls(), [{ name: 'publish', arguments: { operationId: 'export-90' } }])
  const waiting = await waitRun(app, id, r => r.status === 'running')
  assert.ok(waiting.revision && waiting.revision !== source.revision)
  await app.close()
  const next = await launch(dir)
  t.after(next.close)
  const lost = await waitRun(next, id, r => r.status === 'interrupted')
  assert.equal(lost.feedback?.response, undefined)
  assert.match(lost.recovery!, /publish.*待核对/)
  const [task]: Task[] = await next.request('/tasks')
  const team = await next.request(`/tasks/${task.id}/team`, { ownerAgentId: member.id, participantIds: [], revision: task.teamChanges.at(-1)!.id })
  const count = calls(dir).length
  service.setState('unknown')
  const retry = await next.request(`/runs/${id}/retry`, { requestId: 'probe', ownerChangeId: team.teamChanges.at(-1).id })
  const blocked = await waitRun(next, retry.id, r => r.status === 'failed')
  assert.equal(blocked.feedback?.id, id)
  assert.match(blocked.error!, /publish.*待核对/)
  assert.equal(calls(dir).length, count)
  assert.deepEqual(service.calls().map(call => call.name), ['publish', 'operation_status'])
  service.setState('completed')
  const last = await next.request(`/runs/${blocked.id}/retry`, { requestId: 'verified' })
  const done = await waitRun(next, last.id, r => r.status === 'succeeded', 40000)
  const { input, messages } = calls(dir).at(-1)!
  assert.doesNotMatch(JSON.stringify(messages), /咨询原文仅林深可见/)
  for (const expected of [source.id, lost.question!, '清单已核实两笔，等发布回执', 'publish 已核实完成', 'write 已在当时的副本完成']) assert.ok(input.includes(expected), expected)
  assert.equal(done.revision, lost.revision)
  assert.equal(done.feedback?.id, id)
  assert.equal(done.feedback?.response?.kind, 'revision')
  const { changes, events } = await next.request(`/runs/${done.id}/report`)
  assert.match(changes.patch, /已付款的两笔/)
  assert.ok(!events.some((e: { tool: string }) => e.tool === 'write'))
  const ledger = service.calls()
  assert.deepEqual(ledger.map(call => call.name), ['publish', 'operation_status', 'operation_status'])
  for (const check of ledger.slice(1)) assert.deepEqual(check.arguments, { tool: 'publish', operationId: 'export-90' })
})
