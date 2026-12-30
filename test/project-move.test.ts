import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { calls, launch, waitRun } from './fixture.ts'
import { historyFixture } from './version-fixture.ts'

const probe = { preload: new URL('./observe-workspace.ts', import.meta.url) }

test('跨项目移动已验收、归档的工作，不改历史或已派生的起点；新项目不继承原代码', async t => {
  const app = await launch(undefined, probe)
  t.after(app.close)
  const { request } = app
  const { projectId, agentId, taskId, selected, latest } = await historyFixture(app)
  const { id: other } = await request('/projects', { path: app.second })
  const { id: child } = await request('/tasks', { projectId, goal: '接着改', startFrom: selected })
  const task = async (id: number) => (await request('/tasks')).find((t: {id: number}) => t.id === id)
  const move = (id: number, fromProjectId: number | null, projectId: number | null) => request(`/tasks/${id}/project`, { fromProjectId, projectId })
  const before = await task(taskId)
  await assert.rejects(move(taskId, projectId, 999), /已登记/)
  await assert.rejects(request(`/tasks/${taskId}/project`, { fromProjectId: projectId }), /已登记/)
  await move(taskId, projectId, other)
  await assert.rejects(move(taskId, projectId, null), /已变更/)
  await assert.rejects(request(`/tasks/${taskId}/project`, { projectId }), /已变更/)
  assert.deepEqual(await task(taskId), { ...before, projectId: other })
  assert.equal((await request(`/runs/${latest.runId}/report`)).changes.tree, latest.tree)
  await assert.rejects(request('/tasks', { projectId: other, goal: '跨项目起点', startFrom: latest }), /未找到匹配/)
  assert.deepEqual(calls(app.dir), [])
  const run = async (requestId: string) => {
    const { id } = await request(`/tasks/${child}/runs`, { agentId, requestId })
    await waitRun(app, id, r => r.status === 'failed')
    return JSON.parse(readFileSync(join(app.dir, 'observed.jsonl'), 'utf8').trim().split('\n').at(-1)!)
  }
  assert.equal((await run('pinned')).prior.tree, selected.tree)
  await move(child, projectId, other)
  assert.equal((await task(child)).startDetached, true)
  const moved = await run('new-scope')
  assert.equal(moved.cwd, realpathSync.native(app.second))
  assert.equal(moved.prior, undefined)
  await move(child, other, null)
  await move(child, null, projectId)
  assert.equal((await run('back')).prior.tree, selected.tree)
})

test('移动后负责人用目标目录推进，旧代码不能用补充或复核带入另一个项目', async t => {
  const app = await launch(undefined, probe)
  t.after(app.close)
  const { request } = app
  const { projectId, agentId, taskId, latest } = await historyFixture(app)
  const { id: other } = await request('/projects', { path: app.second })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare('UPDATE tasks SET acceptedRunId=NULL, acceptedAt=NULL, archivedAt=NULL WHERE id=?').run(taskId)
  const path = '/tasks/' + taskId
  await request(path + '/project', { fromProjectId: projectId, projectId: other })
  const [task] = await request('/tasks')
  const transferId = task.teamChanges.findLast((c: { kind: string }) => c.kind === 'transfer').id
  const follow = { agentId, requestId: 'wrong', question: '修改', sourceRunId: latest.runId }
  await assert.rejects(request(path + '/runs', follow), /当前项目/)
  await assert.rejects(request(path + '/runs', { ...follow, review: { projectId: other, ownerChangeId: transferId, revision: latest.tree } }), /原代码树/)
  const { id } = await request(path + '/runs', { agentId, transferId, requestId: 'advance', collaborate: true, consultantIds: [] })
  await waitRun(app, id, r => r.status === 'failed')
  assert.deepEqual(JSON.parse(readFileSync(join(app.dir, 'observed.jsonl'), 'utf8')), { id, cwd: realpathSync.native(app.second) })
})
