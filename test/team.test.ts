import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, launch } from './fixture.ts'
import type { Task } from '../src/model.ts'

test('转交、接回及持续参与互不替代，重启和改名保留当时的交接与创建者', async t => {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const member = { name: '北辰', role: '调研', provider: 'lab', model: 'lead' }
  const a = await request('/agents', member)
  const b = await request('/agents', { ...member, name: '林深' })
  await request('/tasks', { goal: '调研本地工作流', agentId: b.id })
  const save = (body: object) => request('/tasks/1/team', body)
  const team = { ownerAgentId: a.id, participantIds: [b.id], note: '先核实离线能力', revision: 0 }
  await assert.rejects(save({ ...team, participantIds: [999] }))
  await save(team)
  await assert.rejects(save({ ...team, ownerAgentId: null }), /刷新/)
  await request('/agents/' + a.id, { ...member, name: '北辰改名' })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const read = async (): Promise<Task> => (await next.request('/desk')).tasks[0]
  const task = await read()
  assert.equal(task.creator, '我')
  assert.equal(task.owner, '北辰改名')
  assert.equal(task.ownerAgentId, a.id)
  assert.equal(task.agentId, b.id)
  assert.deepEqual(task.participantIds, [b.id])
  assert.deepEqual(task.runs, [])
  assert.deepEqual(task.teamChanges.map(c => [c.kind, c.name, c.note]), [['transfer', '北辰', '先核实离线能力'], ['join', '林深', '']])
  await next.request('/tasks/1/team', { revision: task.teamChanges.at(-1)!.id, ownerAgentId: null, participantIds: [a.id] })
  const after = await read()
  assert.equal(after.owner, '我')
  assert.equal(after.ownerAgentId, null)
  assert.deepEqual(after.participantIds, [a.id])
  assert.deepEqual(after.teamChanges.map(c => c.kind), ['transfer', 'join', 'transfer', 'leave', 'join'])
  assert.deepEqual(calls(next.dir), [])
})
