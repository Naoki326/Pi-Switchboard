import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ownerOutcomes } from '../src/owner-outcomes.ts'
import { ownerFacts } from '../src/owner-facts.ts'
import { feedbackFixture } from './feedback-fixture.ts'
import { advanceFrom } from '../web/work.ts'

export async function commission(app: Awaited<ReturnType<typeof launch>>, goal = '履约演练：复算两种付款的差额') {
  const { request } = app
  const { id } = await request('/tasks', { goal })
  await request(`/tasks/${id}/team`, { ownerAgentId: 1, revision: 0, participantIds: [] })
  const task = (await request('/tasks')).find((t: { id: number }) => t.id === id)
  const transferId = task.teamChanges[0].id
  const run = async (owner: boolean) => {
    const result = await request(`/tasks/${id}/runs`, { requestId: crypto.randomUUID(), agentId: 1,
      ...owner && { transferId, collaborate: true, autonomous: false } })
    return waitRun(app, result.id, r => r.status === 'succeeded')
  }
  return { id, run, transferId, read: async () => (await request('/tasks')).find((t: { id: number }) => t.id === id) }
}

test('负责人核对报告才能完成，不是代替人验收，也不发布；普通委派同一成员只交付', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const task = await commission(app)
  const direct = await task.run(false)
  assert.equal(direct.submission?.kind, 'formal')
  assert.ok(!(await task.read()).completion)
  const run = await task.run(true)
  const state = await task.read()
  assert.equal(state.completion?.runId, run.id)
  assert.equal(state.completion.submissionId, run.submission?.id)
  assert.equal(state.completion.transferId, task.transferId)
  assert.equal(state.completion.conclusion, '已按原报价复算，差额为 60。')
  assert.equal(state.acceptedAt, null)
  assert.deepEqual(state.acceptances, [])
  assert.equal(run.runningService, undefined)
  assert.equal((await progress(app.request, task.id)).phase, '已完成')
  await assert.rejects(task.run(true), /已完成/)
})

test('阶段稿不误结；结束前要求改回同文也不再有效', async t => {
  let app: Awaited<ReturnType<typeof launch>>
  let replies = 0
  app = await launch(undefined, { beforeReply: async () => {
    if (++replies !== 6) return
    const { decision } = await app.request('/tasks/2/requirements', { key: '2:0', text: '临时复算', decision: 0 })
    await app.request('/tasks/2/requirements', { key: '2:0', text: '履约演练：复算两种付款的差额', decision })
  } })
  t.after(app.close)
  await prepare(app)
  const stage = await commission(app, '履约演练：缺件')
  assert.equal((await stage.run(true)).submission?.kind, 'stage')
  assert.ok(!(await stage.read()).completion)
  const changed = await commission(app)
  await assert.rejects(changed.run(true), /要求已变化/)
  assert.ok(!(await changed.read()).completion)
})

test('从指定的早版继续，重投不重复派发，过期修订拒绝，旧完成保持原版', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const task = await commission(app)
  const first = await task.run(false)
  const second = await task.run(true)
  const state = await task.read()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const owner = (at = Date.now()) => ownerOutcomes(db, ownerFacts(db, 1, at), at)
  const completed = Date.parse(state.completion.completedAt)
  assert.equal(owner(completed).phase, '已完成')
  const body = { requestId: 'again', runId: first.id, text: '再核对计税条件', transferId: task.transferId,
    projectId: null, versions: '1:0@0', workRevision: state.workRevision }
  const resume = (input: object) => app.request('/tasks/1/continue', input)
  const result = await resume(body)
  assert.deepEqual(await resume(body), result)
  await assert.rejects(resume({ ...body, text: '换条件' }), /内容不同/)
  const next = await waitRun(app, result.id, r => r.status === 'succeeded')
  assert.equal(next.sourceRunId, first.id)
  assert.equal(next.sessionFrom, first.id)
  assert.match(calls(app.dir).at(-1)!.input, /再核对计税条件/)
  const current = await task.read()
  assert.equal(current.startingRunId, first.id)
  assert.notEqual(current.workRevision, state.workRevision)
  assert.equal(current.cycle, state.cycle)
  assert.equal(current.runs[1].completion.runId, second.id)
  assert.equal(current.runs.length, 3)
  assert.equal(owner(completed).phase, '已完成')
  assert.deepEqual(owner().deliveries.filter(d => d.currentCycle).map(d => d.runId), [next.id])
  await assert.rejects(resume({ ...body, requestId: 'stale' }), /已变化/)
})

test('两条意见只处理一条时，验收原版不能抹去余项', async t => {
  const { app, original, review, run, task } = await feedbackFixture(t, false, '分开交回稿件与说明', '编辑')
  const stage = await run('first', { sourceRunId: original.id, question: '换作清晨\n加上鸟鸣', review })
  assert.deepEqual(stage.feedback?.response?.items?.map(i => i.status), ['verified', 'pending'])
  await assert.rejects(app.request('/tasks/1/accept', { runId: original.id }), /意见/)
  assert.ok(!(await task()).closedAt)
})

test('历史验收保留原判断，但有缺口的旧稿不能被默认接回或当作完整起点', async t => {
  const app = await launch()
  t.after(app.close)
  await prepare(app)
  const task = await commission(app)
  const report = await task.run(false)
  await app.request('/tasks/1/accept', { runId: report.id })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare(`UPDATE delivery_submissions SET fact=json_set(fact,'$.kind','historical','$.gaps',json_array('缺原始凭证')) WHERE runId=?`).run(report.id)
  const state = await task.read()
  assert.equal(state.acceptances[0].runId, report.id)
  assert.equal(advanceFrom(state), undefined)
  assert.equal(ownerOutcomes(db, ownerFacts(db, 1), Date.now()).deliveries[0].status, 'stage')
  const request = { action: 'continue', acceptanceId: state.acceptances[0].id, transferId: task.transferId, projectId: null,
    text: '重算', requestId: 'historical' }
  await assert.rejects(app.request('/tasks/1/after-accept', request), /缺口/)
  assert.deepEqual((await task.read()).acceptances, state.acceptances)
  assert.equal((await task.read()).runs.length, 1)
})
