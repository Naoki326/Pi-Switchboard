import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync } from 'node:fs'
import { launch, calls } from './fixture.ts'

test('独立建档不执行，归档不验收，重启后仍可查看', async t => {
  const app = await launch()
  t.after(app.close)
  const goal = '比较两种导出方案'
  const { id } = await app.request('/tasks', { goal })
  const [task] = await app.request('/tasks')
  assert.equal(task.id, id)
  assert.equal(task.goal, goal)
  assert.equal(task.owner, '我')
  assert.equal(task.creator, '我')
  assert.equal(task.archivedAt, null)
  assert.deepEqual(task.runs, [])
  await app.request('/tasks/' + id + '/archive', { archived: true })
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const [record] = await next.request('/tasks')
  assert.ok(record.archivedAt)
  assert.deepEqual(record, { ...task, archivedAt: record.archivedAt })
  assert.deepEqual(calls(app.dir), [])
  assert.equal(readdirSync(app.dir).includes('sessions'), false)
})
