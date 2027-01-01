import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Activity } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'
import { mcpHttp } from './mcp-http.ts'

// Point LEGACY_BASE at a checkout of 1056896 with its test dependencies installed.
const base = process.env.LEGACY_BASE

function oldFixture(): Promise<typeof import('./fixture.ts')> {
  return import(pathToFileURL(join(base!, 'test/fixture.ts')).href)
}

async function interruptOpinion(t: TestContext, old: typeof import('./fixture.ts')) {
  let interrupt = false
  const before = await old.launch(undefined, { beforeReply: async () => {
    if (interrupt) await new Promise(() => {})
  } })
  t.after(before.close)
  const { dir, request } = before
  const { agentId } = await old.prepare(before)
  await request('/tasks', { goal: '核对导出说明', criteria: '原条件' })
  const team = await request('/tasks/1/team', { ownerAgentId: agentId, revision: 0, participantIds: [] })
  const ownerChangeId = team.teamChanges.at(-1).id
  const source = await request('/tasks/1/runs', { requestId: 'source', agentId })
  await old.waitRun(before, source.id, r => r.status === 'succeeded')
  interrupt = true
  const { id } = await request('/tasks/1/runs', { agentId, requestId: 'opinion', question: '修订说明并补上条件',
    sourceRunId: source.id, review: { ownerChangeId, projectId: null, revision: null } })
  await old.waitRun(before, id, () => old.calls(dir).length === 2)
  await before.close()
  const original = () => {
    const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
    try { return db.prepare('SELECT intent FROM runs WHERE id=?').get(id)!.intent } finally { db.close() }
  }
  const intent = original()
  const app = await launch(dir)
  t.after(app.close)
  const lost = await waitRun(app, id, r => r.status === 'interrupted')
  assert.equal(lost.feedback?.id, id)
  assert.equal(lost.promptDeliveryState, 'received')
  assert.equal(calls(dir).length, 2)
  const retry = (body: object) => app.request(`/runs/${id}/retry`, body)
  return { app, id, dir, intent, original, retry, ownerChangeId, source, lost }
}

test('有决定记录的中断意见不能借升级补办绕过改回同文的失效判据', async t => {
  const { app, retry, ownerChangeId, dir } = await interruptOpinion(t, await import('./fixture.ts'))
  const { decision } = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '临时改动' })
  await app.request('/tasks/1/requirements', { key: '1:1', decision, text: '原条件' })
  await assert.rejects(retry({ requestId: 'stale', ownerChangeId }), /要求已变化/)
  assert.equal(calls(dir).length, 2)
})

test('旧版中断意见只由现任显式补办，按原号和当前要求交回，不重投旧会话', { skip: !base }, async t => {
  const { app, id, dir, intent, original, retry, ownerChangeId, source, lost } = await interruptOpinion(t, await oldFixture())
  assert.equal(JSON.parse(String(intent)).decisions, undefined)
  await assert.rejects(retry({ requestId: 'no-owner' }))
  await assert.rejects(retry({ requestId: 'wrong', ownerChangeId: ownerChangeId + 1 }))
  const { decision } = await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '仅核实已付款的两笔' })
  assert.equal(calls(dir).length, 2)
  const order = { requestId: 'manual', ownerChangeId }
  const next = await retry(order)
  assert.equal((await retry(order)).id, next.id)
  const done = await waitRun(app, next.id, r => r.status === 'succeeded')
  assert.equal(done.feedback?.id, id)
  assert.equal(done.sourceRunId, source.id)
  assert.equal(done.feedback?.response?.kind, 'report')
  assert.equal(done.submission?.kind, 'formal')
  assert.equal(done.submission?.requirements.find(i => i.key === '1:1')?.decision, decision)
  assert.equal(done.sessionFrom, null)
  assert.notEqual(done.sessionId, lost.sessionId)
  assert.equal(calls(dir).at(-1)!.messages.filter((m: { role: string }) => m.role === 'user').length, 1)
  assert.match(calls(dir).at(-1)!.input, /仅核实已付款的两笔/)
  assert.equal(calls(dir).length, 3)
  assert.equal(original(), intent)
  assert.equal((await app.request('/tasks'))[0].runs.length, 3)
})

for (const repeat of [false, true]) test(`旧意见先查回执，${repeat ? '再次尝试写入不能猜造旧输入' : '按现行要求只读核实阶段副本后交回'}`, { skip: !base }, async t => {
  const old = await oldFixture()
  const before = await old.launch()
  t.after(before.close)
  const { dir, request } = before
  const { agentId, projectId } = await old.prepare(before)
  await request('/agents', { name: '青禾', role: '核对范围', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal: '核对导出说明', projectId })
  const team = await request('/tasks/1/team', { ownerAgentId: agentId, revision: 0, participantIds: [] })
  const ownerChangeId = team.teamChanges.at(-1).id
  const start = await request('/tasks/1/runs', { requestId: 'source', agentId })
  const report = await old.waitRun(before, start.id, r => r.status === 'succeeded')
  const service = await mcpHttp(t, dir)
  const { id } = await request('/tasks/1/runs', { agentId, requestId: 'edit', question: '核实已写入的范围',
    sourceRunId: report.id, review: { ownerChangeId, projectId, revision: report.revision } })
  const deadline = Date.now() + 20000
  while (!service.calls().length) {
    assert.ok(Date.now() < deadline, '未收到回环操作')
    for (const approval of (await request('/desk')).approvals ?? []) await request(`/approvals/${approval.id}`, { approved: true })
    await delay(80)
  }
  const publish = { name: 'publish', arguments: { operationId: 'export-90' } }
  const check = { name: 'operation_status', arguments: { tool: 'publish', operationId: 'export-90' } }
  assert.deepEqual(service.calls(), [publish])
  const waiting = await old.waitRun(before, id, r => r.status === 'running')
  assert.ok(waiting.revision && waiting.revision !== report.revision)
  const prior = old.calls(dir)
  assert.ok(prior.some(call => call.input.includes('咨询原文仅林深可见')))
  await before.close()
  const app = await launch(dir)
  t.after(app.close)
  const lost = await waitRun(app, id, r => r.status === 'interrupted')
  assert.equal(lost.revision, waiting.revision)
  assert.equal(lost.feedback?.response, undefined)
  assert.equal(calls(dir).length, prior.length)
  assert.deepEqual(service.calls(), [publish])
  if (!repeat) await app.request('/tasks/1/requirements', { key: '1:0', decision: 0, text: '核对导出说明，按回执只读核实旧稿' })
  service.setState('unknown')
  const first = await app.request(`/runs/${id}/retry`, { requestId: 'check', ownerChangeId })
  const blocked = await waitRun(app, first.id, r => r.status === 'failed')
  assert.match(blocked.error!, /publish.*待核对/)
  assert.equal(blocked.feedback?.id, id)
  assert.equal(blocked.promptDeliveryState, 'unsent')
  assert.equal(calls(dir).length, prior.length)
  assert.deepEqual(service.calls(), [publish, check])
  service.setState('completed')
  const next = await app.request(`/runs/${first.id}/retry`, { requestId: 'verified', ownerChangeId })
  const done = await waitRun(app, next.id, r => r.status !== 'running')
  assert.equal(done.feedback?.id, id)
  assert.equal(done.revision, lost.revision)
  assert.deepEqual(service.calls(), [publish, check, check])
  const resumed = calls(dir).slice(prior.length)
  assert.equal(resumed.length, 1)
  const { messages, input } = resumed[0]
  assert.doesNotMatch(JSON.stringify(messages), /咨询原文仅林深可见/)
  for (const expected of [report.id, lost.question!, '清单已核实两笔，等发布回执', 'publish 已核实完成']) assert.ok(input.includes(expected), expected)
  const { changes, events } = await app.request(`/runs/${done.id}/report`)
  assert.match(changes.patch, /已付款的两笔/)
  assert.ok(!events.some((e: Activity) => e.tool === 'write'))
  if (repeat) {
    assert.equal(done.status, 'failed')
    assert.match(done.error!, /无法确认本次输入与原操作的关系/)
    assert.equal(done.feedback?.response, undefined)
    assert.equal(done.submission, undefined)
    assert.ok(events.some((e: Activity) => e.tool === 'mcp_call' && e.failed))
  } else {
    assert.equal(done.status, 'succeeded', done.error ?? undefined)
    assert.ok(events.some((e: Activity) => e.tool === 'read' && e.path === 'export.txt' && !e.failed))
    assert.equal(done.feedback?.response?.kind, 'revision')
    assert.equal(done.submission?.kind, 'formal')
    assert.match(done.feedback!.response!.evidence, /已付款的两笔/)
  }
})
