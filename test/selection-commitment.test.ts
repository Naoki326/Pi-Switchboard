import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'

async function film(t: TestContext, withSubtitles = false) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  await prepare(app)
  await request('/tasks', { goal: '制作动画' })
  for (const goal of ['样片', '履约演练：制作正片', '字幕']) await request('/tasks/1/children', { goal })
  await request('/tasks/3/team', { ownerAgentId: 1, revision: 0, participantIds: [] })
  const inputs = [{ source: 2, kind: 'selection' }]
  if (withSubtitles) inputs.push({ source: 4, kind: 'delivery' })
  const plan = await request('/tasks/1/dependencies', { target: 3, requestId: 'film', agentId: 1,
    step: '正片', action: '按选定样片制作', inputs })
  const deliver = async (id: number) => {
    const start = await request(`/tasks/${id}/runs`, { requestId: crypto.randomUUID(), agentId: 1 })
    return waitRun(app, start.id, r => r.status === 'succeeded')
  }
  const sample = await deliver(2)
  const choose = () => request('/tasks/3/dependencies', { op: 'choose', planId: plan.id, inputIndex: 0,
    runId: sample.id, submissionId: sample.submission!.id })
  const read = async () => (await request('/tasks')).find((task: { id: number }) => task.id === 3)
  return { app, request, read, sample, choose, deliver }
}

test('正片转交再转回，保留选样但不恢复旧命令，只有重新安排才能继续', async t => {
  const { app, request, read, choose, sample } = await film(t)
  await request('/agents', { name: '南辰', role: '剪辑', provider: 'lab', model: 'scout' })
  async function transfer(ownerAgentId: number) {
    const revision = (await read()).teamChanges.at(-1).id
    const team = await request('/tasks/3/team', { ownerAgentId, revision, participantIds: [] })
    return team.teamChanges.at(-1).id
  }
  async function advance(agentId: number, transferId: number) {
    const { id } = await request('/tasks/3/runs', { agentId, transferId, requestId: crypto.randomUUID() })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const draft = await advance(2, await transfer(2))
  assert.equal(draft.submission?.kind, 'formal')
  assert.equal(draft.completion, undefined)
  await assert.rejects(request('/tasks/3/accept', { runId: draft.id }), /选样|接续/)
  const current = await transfer(1)
  assert.equal((await progress(request, 3)).phase, '待你选择')
  await choose()
  await choose()
  const task = await read()
  assert.equal(task.dependencies[0].inputs[0].selection.runId, sample.id)
  assert.equal(task.runs.length, 1)
  const result = await advance(1, current)
  assert.ok(result.completion)
  assert.equal((await read()).runs.length, 2)
  assert.ok(calls(app.dir).at(-1)!.input.includes(sample.id))
})

test('正片单独验收不能用样稿吞掉选样，按选择制作后仍须单独验收', async t => {
  const { app, request, read, choose, deliver } = await film(t)
  await request('/tasks/3/separate-acceptance', { workRevision: 0, required: true })
  const draft = await deliver(3)
  assert.equal(draft.submission?.kind, 'formal')
  await assert.rejects(request('/tasks/3/accept', { runId: draft.id }), /选样|接续/)
  assert.equal((await read()).acceptedAt, null)
  await choose()
  const plan = (await read()).dependencies[0]
  const result = await waitRun(app, plan.runId, r => r.status === 'succeeded')
  assert.equal(result.completion, undefined)
  await request('/tasks/3/accept', { runId: result.id })
  assert.equal((await read()).acceptedRunId, result.id)
})

test('不能选择或验收已损坏的纯文本报告', async t => {
  const { app, request, sample, choose } = await film(t)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare("UPDATE runs SET output='错版报告' WHERE id=?").run(sample.id)
  db.close()
  await assert.rejects(choose(), /报告原件/)
  await assert.rejects(request('/tasks/2/accept', { runId: sample.id }), /报告原件/)
})

test('选甲后等字幕，报告正文损坏不能把坏内容作为甲送到正片', async t => {
  const { app, read, sample, choose, deliver } = await film(t, true)
  await choose()
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  db.prepare("UPDATE runs SET output='错版报告' WHERE id=?").run(sample.id)
  db.close()
  await deliver(4)
  const plan = (await read()).dependencies[0]
  if (plan.runId) await waitRun(app, plan.runId, r => r.status !== 'running')
  assert.equal(calls(app.dir).some(c => c.input.includes('错版报告')), false)
  assert.match(plan.error, /报告原件/)
  assert.equal(plan.inputs[0].selection.runId, sample.id)
})
