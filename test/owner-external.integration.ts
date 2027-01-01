import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { OutcomeBatch } from '../src/outcome-receipts.ts'
import { ownerView } from '../src/owner-view.ts'
import { launch, prepare } from './fixture.ts'
import { ownerDialog, productionRows, requestCount } from './owner-dialog.ts'
import { receiptSource } from './owner-receipt-fixture.ts'

test('外部调度与内部执行按绑定归组，业务差异不触发接续，转交保留原署名', { timeout: 60000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { request, dir, url } = app
  const { projectId, agentId } = await prepare(app)
  const { id: checker } = await request('/agents', { name: '林深', role: '核对明细', provider: 'lab', model: 'scout' })
  const { id: successor } = await request('/agents', { name: '顾衡', role: '核对整体', provider: 'lab', model: 'scout' })
  const { id: rootId } = await request('/tasks', { projectId, goal: '核对订单批次' })
  const { id: taskId } = await request(`/tasks/${rootId}/children`, { goal: '核对订单明细' })
  const transfer = (ownerAgentId: number, revision: number) => request(`/tasks/${rootId}/team`, {
    ownerAgentId, revision, participantIds: [],
  })
  const team = await transfer(agentId, 0)
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true, timeout: 3000 })
  t.after(() => db.close())
  const read = () => ownerView(db, rootId)

  const workflow = await request('/workflows', { name: '检查批次号', enabled: true, goal: '只核对输入', steps: [{
    id: 'check', kind: 'program', agentId, retries: 0, timeoutSeconds: 15,
    text: `test "$SWITCHBOARD_INPUT" = '{"batch":"orders-17"}'`, verify: 'test "$SWITCHBOARD_ATTEMPT" = 1',
  }] })
  const binding = { workflowId: workflow.id, revision: workflow.revision, projectId }
  await request(`/tasks/${taskId}/organize`, { projectId, parentId: rootId, sources: [], workflows: [binding] })
  const source = await request('/events', { name: '订单批次到达', goal: '核对批次号', enabled: true, projectId,
    workflowId: workflow.id, trigger: { kind: 'webhook', field: '', equals: '' } })
  async function fire() {
    const response = await fetch(`${url}/api/hooks/${source.id}`, { method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Switchboard-Key': source.key, 'Idempotency-Key': 'orders-17' },
      body: JSON.stringify({ batch: 'orders-17' }) })
    assert.equal(response.status, 200)
    return response.json()
  }
  async function finish(runId: string) {
    const record = await t.waitFor(async () => {
      const job = await request(`/runs/${runId}/internal`)
      assert.notEqual(job.status, 'running')
      return job
    }, { timeout: 15000, interval: 50 })
    assert.equal(record.status, 'succeeded', record.error ?? runId)
    return record
  }
  const event = await fire()
  assert.equal(event.taskId, taskId)
  const external = await finish(event.runId)
  assert.partialDeepStrictEqual(external, { ...binding, taskId, agentId, origin: '事件 · 订单批次到达', seq: event.seq })
  assert.equal(requestCount(dir), 0)

  const packet = { requestId: 'check-list', label: '明细核查', agentId: checker, instruction: '检查工具名单，不执行操作', files: {} }
  const start = () => request(`/tasks/${taskId}/internal-runs`, packet)
  const internal = await finish((await start()).runId)
  const { id: other } = await request('/tasks', { projectId, goal: '旁支库存' })
  const { id: unrelated } = await request(`/tasks/${other}/children`, { goal: '库存明细' })
  const outside = await finish((await request(`/tasks/${unrelated}/internal-runs`, { ...packet, agentId })).runId)
  assert.equal(requestCount(dir), 2)
  assert.partialDeepStrictEqual(ownerView(db, other).facts.runs[0], { runId: outside.runId, agentId, taskId: unrelated })
  const before = read()
  assert.deepEqual(before.facts.tasks.map(task => task.id), [rootId, taskId])
  assert.equal(before.facts.counts.total, 2)
  assert.equal(before.facts.counts.selfSuccess, 1)
  for (const job of [external, internal]) {
    assert.partialDeepStrictEqual(before.facts.runs.find(run => run.runId === job.runId), {
      taskId, sourceTaskId: taskId, agentId: job.agentId, mode: 'internal', internalSeq: job.seq,
      status: 'succeeded', delegatedByAgentId: null, parentRunId: null, resumedFrom: null,
    })
  }
  assert.equal(before.receipts.coverage, 'missing')
  assert.deepEqual(before.native.waiting, [])
  assert.deepEqual(before.native.next, [])
  assert.deepEqual(before.native.deliveries, [])

  async function ask(owner: number, self: number, question: string, expected: string[]) {
    const view = read()
    const prior = productionRows(dir)
    const offset = requestCount(dir)
    const { send, page, task } = await ownerDialog(t, app, rootId)
    assert.equal(task.ownerAgentId, owner)
    const { messages, visible, letter } = await send(question)
    assert.equal(letter.agentId, owner)
    assert.equal(letter.context?.taskId, rootId)
    assert.equal(requestCount(dir), offset + 1)
    assert.equal(messages[0].role, 'system')
    const parts = messages[0].content.split('本轮工作事实：')
    assert.equal(parts.length, 2)
    for (const [source, text] of [['模拟提供方请求', parts[1]], ['页面回信', visible]]) {
      for (const value of [`负责人 成员 #${owner}`, '关联执行 2 次', '内部 2', '成功 2，失败 0', `本人署名成功 ${self} 次`,
        '不代表成果或亲自派发', '事件 · 订单批次到达', '非原生分工', '工作台等待 0 项', '尚无已登记安排', '有交件依据 0 份', view.version.slice(0, 12), ...expected]) {
        assert.ok(text.includes(value), `${source}缺少 ${value}\n${text}`)
      }
      assert.doesNotMatch(text, /旁支库存|库存明细|本人派发|我已派发|已安排自动重试|已安排重发|本级已验收/)
      assert.ok(!text.includes(outside.runId))
    }
    assert.deepEqual(productionRows(dir), prior)
    assert.equal(read().version, view.version)
    await page.close()
  }
  await ask(agentId, 1, '整体进展如何？', ['业务结果未知', '当前例外 未知'])

  const post = receiptSource(dir, rootId, projectId)
  const common = { taskId, revision: 'v1', sequence: 1, group: '订单线' }
  const exception = { ...common, eventId: 'batch', runId: event.runId, actorId: agentId, at: Date.parse(external.endedAt),
    kind: '批次核对', objectId: '订单017', status: '差异', exception: true, successfulAttempts: 1, ref: `hook:${event.id}` }
  const success = { ...common, eventId: 'details', runId: internal.runId, actorId: checker, at: Date.parse(internal.endedAt),
    kind: '明细核对', objectId: '明细017', status: '通过', ref: `internal:${internal.seq}` }
  const batch: OutcomeBatch = { source: 'sample', rootId, projectId, coverage: 'complete', watermark: 1, events: [exception, success] }
  const rows = productionRows(dir)
  const requests = requestCount(dir)
  assert.partialDeepStrictEqual(rows, { tasks: 4, runs: 3, internal_runs: 3, event_receipts: 1, outcome_receipts: 0 })
  for (const mismatch of [{ runId: outside.runId }, { actorId: checker }, { taskId: rootId }]) {
    await assert.rejects(post(url, { ...batch, events: [{ ...exception, ...mismatch }] }), /业务凭据或来源无效/)
  }
  assert.equal((await post(url, batch)).inserted, 2)
  const current = read()
  assert.deepEqual(current.facts, before.facts)
  assert.deepEqual(current.native, before.native)
  assert.equal(current.receipts.current.length, 2)
  for (const e of batch.events) assert.partialDeepStrictEqual(current.receipts.current.find(r => r.eventId === e.eventId), e)
  assert.deepEqual(ownerView(db, taskId).receipts.current, current.receipts.current)
  assert.deepEqual(ownerView(db, other).receipts.current, [])
  assert.deepEqual(await fire(), event)
  assert.equal((await start()).runId, internal.runId)
  assert.equal((await post(url, batch)).inserted, 0)
  assert.equal(read().version, current.version)
  assert.deepEqual(productionRows(dir), { ...rows, outcome_receipts: 2 })
  assert.equal(requestCount(dir), requests)

  const question = '整体进展如何，有哪些异常，下一步怎么安排？'
  const outcomes = ['当前例外 1', '批次核对 差异 1 项：订单017（执行成功 1 次）', '明细核对 通过 1', success.ref]
  await ask(agentId, 1, question, [...outcomes, '订单线（1 条线）成功执行：本人 1，林深 1'])
  await transfer(successor, team.teamChanges.at(-1).id)
  const after = read()
  assert.equal(after.facts.ownerAgentId, successor)
  assert.equal(after.facts.counts.selfSuccess, 0)
  assert.deepEqual(after.facts.runs, current.facts.runs)
  assert.deepEqual(after.receipts.current, current.receipts.current)
  assert.deepEqual(after.native.waiting, [])
  assert.deepEqual(after.native.next, [])
  await ask(successor, 0, question, [...outcomes, '订单线（1 条线）成功执行：北辰 1，林深 1'])
  assert.equal(requestCount(dir), requests + 2)
  assert.deepEqual(productionRows(dir), { ...rows, outcome_receipts: 2, team_changes: Number(rows.team_changes) + 1 })
})
