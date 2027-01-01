import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ownerFacts } from '../src/owner-facts.ts'
import { ownerOutcomes } from '../src/owner-outcomes.ts'

export async function samples(app: Awaited<ReturnType<typeof launch>>, targetGoal = '履约演练：制作正片') {
  const { request } = app
  await prepare(app)
  await request('/tasks', { goal: '制作动画' })
  for (const goal of ['样片', targetGoal, '独立核对字幕']) await request('/tasks/1/children', { goal })
  await request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  const plan = await request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1, step: '正片', action: '按选定样片制作',
    inputs: [{ source: 2, kind: 'selection' }] })
  const deliver = async (id: number) => {
    const start = await request(`/tasks/${id}/runs`, { requestId: crypto.randomUUID(), agentId: 1 })
    return waitRun(app, start.id, r => r.status === 'succeeded')
  }
  const a = await deliver(2), b = await deliver(2)
  const choice = { op: 'choose', planId: plan.id, inputIndex: 0, runId: a.id, submissionId: a.submission!.id }
  return { choice, a, b, deliver }
}

test('等我选样只挡正片，拒绝版本错配；指定同文早版只启动一次，不替人验收', async t => {
  const app = await launch()
  t.after(app.close)
  const { choice, a, b, deliver } = await samples(app)
  const tasks = () => app.request('/tasks')
  const film = async () => (await tasks()).find((task: { id: number }) => task.id === 3)
  assert.equal((await film()).runs.length, 0)
  assert.equal((await progress(app.request, 3)).phase, '待你选择')
  assert.equal((await deliver(4)).status, 'succeeded')
  const select = (args: object) => app.request('/tasks/3/dependencies', args)
  await assert.rejects(select({ ...choice, runId: b.id }), /版本/)
  assert.equal((await film()).runs.length, 0)
  await select(choice)
  await select(choice)
  const plan = (await film()).dependencies[0]
  assert.equal(plan.inputs[0].matched.id, a.id)
  assert.equal(plan.inputs[0].selection.submissionId, a.submission?.id)
  assert.equal(plan.inputs[0].selection.versions.document.versionId, a.submission?.versions.document?.versionId)
  const result = await waitRun(app, plan.runId, r => r.status === 'succeeded')
  assert.ok(result.completion)
  assert.ok(calls(app.dir).at(-1)!.input.includes(a.id))
  assert.ok(!calls(app.dir).at(-1)!.input.includes(b.id))
  assert.equal((await film()).runs.length, 1)
  assert.equal((await tasks()).find((task: { id: number }) => task.id === 2).acceptedAt, null)
})

test('作为验收来源的工作不能由负责人抢先结束，指定人验收后才启动约定的那一步', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  await prepare(app)
  await request('/tasks', { goal: '制作动画' })
  for (const goal of ['履约演练：制作正片', '对外展示剪辑']) await request('/tasks/1/children', { goal })
  await request('/tasks/2/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  await request('/tasks/1/dependencies', { target: 3, requestId: 'preview', agentId: 1, step: '展示剪辑', action: '按验收版本制作',
    inputs: [{ source: 2, kind: 'acceptance' }] })
  const task = async (id: number) => (await request('/tasks')).find((x: { id: number }) => x.id === id)
  const transferId = (await task(2)).teamChanges[0].id
  const { id } = await request('/tasks/2/runs', { agentId: 1, transferId, requestId: 'film' })
  const report = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(report.submission?.kind, 'formal')
  assert.ok(!(await task(2)).completion)
  assert.equal((await task(3)).runs.length, 0)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  assert.equal((await progress(request, 2)).phase, '待你选择')
  assert.equal(ownerOutcomes(db, ownerFacts(db, 2), Date.now()).phase, '待你选择')
  await request('/tasks/2/accept', { runId: id, versions: '2:0@0' })
  const plan = (await task(3)).dependencies[0]
  assert.equal(plan.inputs[0].matched.id, id)
  await waitRun(app, plan.runId, r => r.status === 'succeeded')
  assert.ok(!(await task(2)).completion)
  assert.equal((await task(2)).acceptances[0].runId, id)
})

test('正片负责人不能自行撤掉用户从父工作保留的选样，再以交付替代选择', async t => {
  const app = await launch()
  t.after(app.close)
  await samples(app, '履约演练：制作正片，尝试撤下选样')
  const film = async () => (await app.request('/tasks')).find((task: { id: number }) => task.id === 3)
  const { id } = await app.request('/tasks/3/runs', { requestId: 'bypass', transferId: (await film()).teamChanges[0].id, agentId: 1 })
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(run.submission?.kind, 'formal')
  assert.equal((await film()).dependencies[0].withdrawn, undefined)
  assert.equal(run.completion, undefined)
})

test('子项负责人查询也能读到父项安排的保留选择，同号改用途拒绝', async t => {
  const app = await launch()
  t.after(app.close)
  await samples(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const view = ownerOutcomes(db, ownerFacts(db, 3), Date.now())
  assert.equal(view.phase, '待你选择')
  assert.equal(view.waiting.length, 1)
  await app.request('/tasks/2/separate-acceptance', { workRevision: 0, required: true })
  assert.equal((await progress(app.request, 2)).phase, '待你选择')
  const source = ownerOutcomes(db, ownerFacts(db, 2), Date.now())
  assert.equal(source.phase, '待你选择')
  assert.ok(source.waiting.some(w => w.text.includes('验收')))
  await assert.rejects(app.request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1, step: '正片', action: '按选定样片制作',
    inputs: [{ source: 2, kind: 'delivery' }] }), /内容不同/)
})
