import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, launch, waitRun } from './fixture.ts'
import type { Task } from '../src/model.ts'

test('删除成员后保留工作、交接、署名和邮件，旧编号不能再接收委派或唤醒', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const fields = { name: '北辰', role: '分析', provider: 'lab', model: 'scout' }
  const { id } = await request('/agents', fields)
  const other = await request('/agents', { ...fields, name: '林深' })
  await request('/tasks', { goal: '调查离线能力', agentId: id })
  await request('/tasks/1/team', { revision: 0, ownerAgentId: id, participantIds: [id] })
  const run = await request('/tasks/1/runs', { agentId: id, requestId: 'first' })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const letter = await request('/mail', { agentId: id, requestId: 'letter', question: '能否离线？' })
  await request(`/agents/${id}/delete`, {})
  await app.close()

  const next = await launch(app.dir)
  t.after(next.close)
  const { agents, tasks } = await next.request('/desk')
  assert.deepEqual(agents, [other])
  const task: Task = tasks[0]
  assert.equal(task.agentId, id)
  assert.equal(task.owner, fields.name)
  assert.equal(task.teamChanges[0].name, fields.name)
  assert.deepEqual(task.participantIds, [])
  assert.equal(task.runs[0].executor, fields.name)
  assert.equal(task.runs[0].agentDeleted, true)
  assert.deepEqual(await next.request('/mail'), [letter])
  await assert.rejects(next.request(`/mail/${letter.id}/wake`, {}), /收件人/)
  await assert.rejects(next.request('/mail', { agentId: id, requestId: 'new', question: '继续' }), /收件人/)
  await assert.rejects(next.request('/tasks', { goal: '新工作', agentId: id }), /成员/)
  await assert.rejects(next.request('/tasks/1/runs', { requestId: 'second', agentId: id }), /成员/)
  await assert.rejects(next.request('/tasks/1/runs', { requestId: 'third', agentId: other.id, consultantIds: [id] }), /成员/)
  await next.request('/tasks/1/team', { revision: task.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: [] })
  const job = await next.request('/tasks/1/runs', { requestId: 'fourth', agentId: other.id })
  const done = await waitRun(next, job.id, r => r.status === 'succeeded')
  assert.deepEqual(done.consultants, [])
  assert.equal(calls(app.dir).length, 2)
})
