import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import { progress } from './delivery-fixture.ts'

export async function samples(app: Awaited<ReturnType<typeof launch>>) {
  const { request } = app
  await prepare(app)
  await request('/tasks', { goal: '制作动画' })
  for (const goal of ['样片', '履约演练：制作正片', '独立核对字幕']) await request('/tasks/1/children', { goal })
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
