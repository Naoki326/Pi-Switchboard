import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { historicalDeliveries } from './historical-deliveries.ts'
import { choices, progress } from './delivery-fixture.ts'
import { launch, prepare, waitRun } from './fixture.ts'
import { cancellationTarget } from '../src/task-state.ts'

test('task_get 区分同一代码的四份交付，交回顺序不同于启动顺序，不用新版替换采用或验收', async t => {
  const app = await launch()
  t.after(app.close)
  const { reading, adopted, latest, accepted, reviewId } = await choices(app)
  const before = await app.request('/tasks')
  const task = await progress(app.request, 2, reading)
  assert.equal(task.readingRunId, reading)
  assert.equal(task.latestDeliveryRunId, latest)
  assert.equal(task.acceptedRunId, accepted)
  assert.deepEqual(task.adoptions, [{ reviewId, parentTaskId: 1, childTaskId: 2, runId: adopted, decision: 'part' }])
  assert.doesNotMatch(JSON.stringify(task), /父任务内部记录|复核旧模板/)
  assert.deepEqual(await app.request('/tasks'), before)
})

test('重开未启动：最近交回仍可查，但起点绑定上次选定的旧版，不能充当新修订验收', async t => {
  const app = await launch()
  t.after(app.close)
  const { accepted, latest } = await choices(app)
  const [child] = await app.request('/tasks')
  await app.request('/tasks/2/archive', { archived: true })
  await app.request('/tasks/2/archive', { archived: false })
  const restored = await progress(app.request, 2)
  assert.equal(restored.cycle, 0)
  assert.equal(restored.acceptedRunId, accepted)
  const receipt = await app.request('/tasks/2/after-accept', { action: 'reopen', requestId: 'again', acceptanceId: child.acceptances[0].id })
  const opened = await progress(app.request, 2)
  assert.equal(opened.cycle, restored.cycle)
  assert.equal(opened.workRevision, receipt.entryId)
  assert.notEqual(opened.workRevision, restored.workRevision)
  assert.equal(opened.startingRunId, accepted)
  assert.equal(opened.acceptedRunId, null)
  assert.equal(opened.lastAcceptedRunId, accepted)
  assert.equal(opened.latestDeliveryRunId, latest)
  assert.ok(opened.summary.includes(`起点为指定交付 ${accepted}，尚未执行`))
  const [current] = await app.request('/tasks')
  assert.equal(current.closedAt, null)
  assert.deepEqual(current.runs, child.runs)
  assert.deepEqual(opened.adoptions, [])
})

test('取消后重新开启、失败后继续仍在原工作修订', async t => {
  let fail = true
  const app = await launch(undefined, { beforeReply: async () => {
    if (fail) { fail = false; throw Error('模拟执行失败') }
  } })
  t.after(app.close)
  await prepare(app)
  const { request } = app
  await request('/tasks', { goal: '检查样本' })
  const { id } = await request('/tasks/1/runs', { agentId: 1, requestId: 'failed' })
  await waitRun(app, id, r => r.status === 'failed')
  const receipt = await request('/tasks/1/cancel', cancellationTarget((await request('/tasks'))[0]))
  await request('/tasks/1/reopen', receipt)
  const reopened = await progress(request, 1)
  assert.equal(reopened.cycle, 0)
  assert.equal(reopened.workRevision, 0)
  assert.equal(reopened.startingRunId, null)
  assert.equal(reopened.latestDeliveryRunId, null)
  const retry = await request(`/runs/${id}/retry`, { requestId: 'retry' })
  await waitRun(app, retry.id, r => r.status === 'succeeded')
  const continued = await progress(request, 1)
  assert.equal(continued.cycle, 0)
  assert.equal(continued.workRevision, reopened.workRevision)
  assert.equal(continued.latestDeliveryRunId, retry.id)
  assert.deepEqual(continued.acceptances, [])
})

test('父任务重新选用后，所读整体候选仍指向交回时的子交付', async t => {
  const app = await launch()
  t.after(app.close)
  const { adopted, latest, reviewId } = await choices(app)
  const parent = crypto.randomUUID(), candidateId = crypto.randomUUID()
  const db = new DatabaseSync(app.dir + '/board.sqlite')
  try {
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO runs(id,requestId,taskId,agentId,executor,startedAt,endedAt,status)
      VALUES (?,?,1,1,'北辰',?,?,'succeeded')`).run(parent, parent, now, now)
    db.prepare('INSERT INTO overall_deliveries VALUES (?,?)').run(parent, JSON.stringify({ candidateId,
      reviewIds: [reviewId], items: [], requirements: [], checks: [], gaps: [] }))
    historicalDeliveries(db, [parent])
  } finally { db.close() }
  await app.request('/tasks/1/child-review', { requirement: '确认导出格式', runId: latest, decision: 'full',
    content: '更新模板', purpose: '核对字段', evidence: '复核通过' })
  const task = await progress(app.request, 1, parent)
  assert.equal(task.adoptions[0].runId, latest)
  assert.equal(task.runs[0].overall.candidateId, candidateId)
  assert.deepEqual(task.runs[0].overall.adoptions, [{ reviewId, parentTaskId: 1, childTaskId: 2, runId: adopted, decision: 'part' }])
})
